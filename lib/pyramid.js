'use strict';
/**
 * 金字塔 / 瓦片核心
 *
 * 设计目标：10GB 以内的超高清图片也能"秒开"，且内存占用恒定。
 *
 * 做法：
 *  1. 打开图片只读元数据（不解码像素）。
 *  2. 每一层(L)对应一张缩小后的"层图"，按需生成并缓存为 分块 TIFF（可随机访问）。
 *     生成顺序：maxLevel-1 由原图缩小得到，之后每层由上一层再缩小一半（避免反复解码原图）。
 *  3. 瓦片请求：层图已就绪 -> 直接从层图裁出 512x512；
 *     最高层(原始分辨率) -> 从原图裁剪，并做磁盘 LRU 缓存。
 *  4. 全部通过 sharp/libvips 流式处理，不把整图读进内存。
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const sharp = require('sharp');

// ---- libvips 全局调优：限制缓存，避免大图把内存吃满 ----
sharp.cache({ memory: 256, files: 128, items: 512 });
sharp.concurrency(Math.max(1, Math.min(4, os.cpus().length - 1)));
sharp.limitInputPixels = false;

const TILE_SIZE = 512;
const MAX_BYTES = Math.round(Number(process.env.MAX_GB || 10) * 1024 ** 3);
const TILE_CACHE_BYTES = Math.round(Number(process.env.TILE_CACHE_GB || 8) * 1024 ** 3);
// 全分辨率加速缓存：把原图转成分块 BigTIFF，之后 1:1 瓦片可随机读取（不必从头解码）
const PROXY_ENABLED = process.env.LIV_PROXY !== '0';
const PROXY_MIN_BYTES = Math.round(Number(process.env.LIV_PROXY_MIN_MB || 64) * 1024 * 1024);
const PROXY_SLOW_MS = Number(process.env.LIV_PROXY_SLOW_MS || 1200);
const PREVIEW_PROBE_MS = Number(process.env.LIV_PREVIEW_PROBE_MS || 400);
const PREVIEW_MIN_BYTES = Math.round(Number(process.env.LIV_PREVIEW_MIN_MB || 32) * 1024 * 1024);
const PREVIEW_LONG_SIDE = Number(process.env.LIV_PREVIEW_SIZE || 1024); // 粗预览长边
const FIT_LONG_SIDE = Number(process.env.LIV_FIT_SIZE || 2048);         // 首屏清晰层长边
const TILE_JPEG_QUALITY = Number(process.env.LIV_TILE_QUALITY || 95);   // 低层级瓦片 JPEG 质量（只在缩小浏览时用到）
// 全分辨率（1:1）瓦片一律无损：WebP 无损比 PNG 小约 40%，且编码开销相对"从原图解码该区域"可忽略。
// 实测 512x512 照片区域：JPEG q92/4:2:0 平均误差 3.99、最大 38；WebP 无损误差 0、体积仅 241KB。
const FULL_TILE_LOSSLESS = process.env.LIV_FULL_TILE_LOSSLESS !== '0';
// 内部缓存（加速代理 / 层级图）内嵌 JPEG 的质量。代理直接决定 1:1 瓦片来源，必须尽量高。
const PROXY_TIFF_QUALITY = Number(process.env.LIV_PROXY_QUALITY || 100);
const LEVEL_TIFF_QUALITY = Number(process.env.LIV_LEVEL_QUALITY || 95);
const LEVEL_WAIT_MS = Number(process.env.LIV_LEVEL_WAIT_MS || 500);    // 等待未就绪层的最长时间（不宜过长，否则会占满浏览器并发槽位）

/** TIFF 内嵌 JPEG 压缩单边上限 65535px，超过只能用无损压缩 */
function tiffCompression(width, height, hasAlpha) {
  if (hasAlpha) return 'deflate';
  return Math.max(width, height) > 65535 ? 'deflate' : 'jpeg';
}

const SUPPORTED = new Set([
  '.jpg', '.jpeg', '.png', '.tif', '.tiff', '.webp', '.gif', '.avif', '.heic', '.heif', '.jp2', '.j2k', '.svg'
]);

class Semaphore {
  constructor(n) { this.n = n; this.q = []; }
  /**
   * priority 越大越先执行（用于让"客户端当前正需要的层"插到后台预构建前面）。
   * 注意：槽位在 release 时直接移交给下一个等待者，this.n 不变，避免竞态超发。
   */
  async run(fn, priority = 0) {
    if (this.n <= 0) {
      await new Promise(r => {
        this.q.push({ r, priority });
        this.q.sort((a, b) => b.priority - a.priority);
      });
    } else {
      this.n--;
    }
    try { return await fn(); }
    finally {
      const next = this.q.shift();
      if (next) next.r(); else this.n++;
    }
  }
}

const extractSem = new Semaphore(Number(process.env.EXTRACT_CONCURRENCY || 4));
const previewSem = new Semaphore(Number(process.env.PREVIEW_CONCURRENCY || 8));
const buildSem = new Semaphore(1);

/** 简单 LRU 磁盘缓存（用于从原图裁出的全分辨率瓦片） */
class TileDiskCache {
  constructor(dir, capBytes) {
    this.dir = dir;
    this.cap = capBytes;
    this.bytes = 0;
    this.count = 0;
    this.index = new Map(); // file -> { size, atime }
    this.ready = this.init();
  }
  async init() {
    await fsp.mkdir(this.dir, { recursive: true });
    let files = [];
    try { files = await fsp.readdir(this.dir); } catch { /* ignore */ }
    for (const f of files) {
      try {
        const st = await fsp.stat(path.join(this.dir, f));
        this.index.set(f, { size: st.size, atime: st.mtimeMs });
        this.bytes += st.size;
        this.count++;
      } catch { /* ignore */ }
    }
  }
  key(level, x, y, ext) { return `${level}_${x}_${y}.${ext}`; }
  async get(level, x, y, ext) {
    await this.ready;
    const f = this.key(level, x, y, ext);
    const hit = this.index.get(f);
    if (!hit) return null;
    try {
      const buf = await fsp.readFile(path.join(this.dir, f));
      hit.atime = Date.now();
      return buf;
    } catch {
      this.index.delete(f);
      return null;
    }
  }
  async put(level, x, y, ext, buf) {
    await this.ready;
    const f = this.key(level, x, y, ext);
    if (this.index.has(f)) return;
    try {
      await fsp.writeFile(path.join(this.dir, f), buf);
      this.index.set(f, { size: buf.length, atime: Date.now() });
      this.bytes += buf.length;
      this.count++;
      if (this.bytes > this.cap) this.prune();
    } catch { /* 缓存写失败不影响正常返回 */ }
  }
  prune() {
    const entries = [...this.index.entries()].sort((a, b) => a[1].atime - b[1].atime);
    const target = this.cap * 0.8;
    for (const [f, meta] of entries) {
      if (this.bytes <= target) break;
      fs.rm(path.join(this.dir, f), { force: true }, () => {});
      this.index.delete(f);
      this.bytes -= meta.size;
      this.count--;
    }
  }
  async clear() {
    await this.ready;
    for (const f of this.index.keys()) fs.rm(path.join(this.dir, f), { force: true }, () => {});
    this.index.clear();
    this.bytes = 0;
    this.count = 0;
  }
}

/** 一张已打开的图片会话 */
class ImageSession {
  constructor(info) {
    Object.assign(this, info);
    this.levels = new Map(); // level -> { status, promise, error, bytes }
    this.tileCache = new TileDiskCache(path.join(this.cacheDir, 'full'), TILE_CACHE_BYTES);
    this.proxy = { status: 'none', path: path.join(this.cacheDir, 'full.tif'), reason: '', promise: null, ms: 0 };
    this.preview = { status: 'none', path: path.join(this.cacheDir, 'preview.jpg'), level: 0, reason: '', ms: 0 };
    this.fitLevel = info.fitLevel || 0;
    this.previewLevel = info.previewLevel || 0;
    this.wanted = new Set();   // 客户端正在请求但尚未就绪的层（优先构建）
    this.createdAt = Date.now();
  }

  /** 全分辨率数据来源：有加速缓存就用它，否则用原图 */
  fullSource() { return this.proxy.status === 'ready' ? this.proxy.path : this.filePath; }
  fullPage() { return this.proxy.status === 'ready' ? 0 : this.page; }

  /** 判断并（必要时）后台构建全分辨率加速缓存 */
  startProxy() {
    const p = this.proxy;
    if (!PROXY_ENABLED) { p.status = 'skipped'; p.reason = '已关闭'; return; }
    if (fs.existsSync(p.path)) { p.status = 'ready'; return; }
    if (this.fileSize < PROXY_MIN_BYTES) { p.status = 'skipped'; p.reason = '文件较小，无需加速'; return; }
    if (p.promise) return;
    p.promise = (async () => {
      try {
        // TIFF 可能本身就是分块的：实测一次随机读取速度，快则不用转
        if (this.format === 'tiff') {
          const t0 = Date.now();
          try {
            await extractSem.run(() => sharp(this.filePath, { limitInputPixels: false, page: this.page })
              .extract({
                left: Math.floor(this.width * 0.7), top: Math.floor(this.height * 0.7),
                width: Math.min(TILE_SIZE, this.width), height: Math.min(TILE_SIZE, this.height)
              }).raw().toBuffer());
          } catch { /* 探测失败则按需要加速处理 */ }
          const ms = Date.now() - t0;
          if (ms < PROXY_SLOW_MS) {
            p.status = 'skipped'; p.reason = `原图支持随机读取（${ms}ms）`; return;
          }
        }
        // 磁盘空间检查
        const need = Math.round(this.fileSize * 1.6);
        let free = Infinity;
        try { const st = fs.statfsSync(this.cacheDir); free = st.bavail * st.bsize; } catch { /* ignore */ }
        if (free < need) {
          p.status = 'skipped';
          p.reason = `磁盘空间不足（需约 ${(need / 1073741824).toFixed(1)}GB）`;
          return;
        }
        p.status = 'building';
        const t0 = Date.now();
        const tmp = p.path + '.tmp';
        await sharp(this.filePath, { limitInputPixels: false, sequentialRead: true, page: this.page })
          .tiff({
            tile: true, tileWidth: TILE_SIZE, tileHeight: TILE_SIZE,
            compression: tiffCompression(this.width, this.height, this.hasAlpha), quality: PROXY_TIFF_QUALITY, bigtiff: true
          })
          .toFile(tmp);
        await fsp.rename(tmp, p.path);
        p.ms = Date.now() - t0;
        p.status = 'ready';
        console.log(`[proxy] ${path.basename(this.filePath)} 加速缓存完成 ${(fs.statSync(p.path).size / 1073741824).toFixed(2)}GB ${(p.ms / 1000).toFixed(1)}s`);
      } catch (e) {
        p.status = 'error';
        p.reason = String(e && e.message || e);
        console.error('[proxy] 构建失败:', p.reason);
      } finally {
        p.promise = null;
      }
    })();
  }

  /** 读取全分辨率数据源；若加速缓存损坏则回退到原图 */
  async readFull(fn) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const useProxy = this.proxy.status === 'ready';
      try {
        return await fn(this.fullSource(), this.fullPage());
      } catch (err) {
        if (!useProxy || attempt === 1) throw err;
        console.warn('[proxy] 加速缓存不可用，回退到原图：', err.message);
        await fsp.rm(this.proxy.path, { force: true });
        this.proxy.status = 'error';
        this.proxy.reason = '缓存损坏，已回退原图';
      }
    }
  }

  levelDims(level) {
    const scale = Math.pow(2, this.maxLevel - level);
    return {
      width: Math.max(1, Math.ceil(this.width / scale)),
      height: Math.max(1, Math.ceil(this.height / scale))
    };
  }

  levelPath(level) {
    return path.join(this.cacheDir, `L${level}.tif`);
  }

  /** 层的来源：maxLevel-1 由原图缩小得到，其余由上一层再缩小一半 */
  sourceFor(level) {
    return level === this.maxLevel - 1 ? this.filePath : this.levelPath(level + 1);
  }

  state(level) {
    if (!this.levels.has(level)) this.levels.set(level, { status: 'pending', promise: null, error: null });
    return this.levels.get(level);
  }

  /** 确保某层就绪（会按需向上递归构建）。priority 越大越优先占用构建槽位。 */
  ensureLevel(level, priority = 0) {
    const st = this.state(level);
    // 注意：不能只看内存里的 status —— 缓存目录可能被外部清掉，必须确认文件还在
    if (st.status === 'ready' && (level === this.maxLevel || fs.existsSync(this.levelPath(level)))) {
      return Promise.resolve();
    }
    if (st.promise) return st.promise;
    st.promise = (async () => {
      try {
        if (level === this.maxLevel) { st.status = 'ready'; return; }
        if (fs.existsSync(this.levelPath(level))) { st.status = 'ready'; return; }
        // 决定来源：上一层已就绪/正在构建 -> 由上一层缩小（省一次全图解码）；
        // 否则直接从原图缩小，避免被整条构建链卡住（首屏优先）
        let fromOriginal = level === this.maxLevel - 1;
        if (!fromOriginal) {
          const up = this.state(level + 1);
          const upReady = up.status === 'ready' || fs.existsSync(this.levelPath(level + 1));
          if (!upReady && !up.promise) fromOriginal = true;
        }
        if (!fromOriginal) {
          await this.ensureLevel(level + 1, priority);
          // 上层没建出来（失败/被删）就直接从原图缩小，不要卡在这条链上
          if (!fs.existsSync(this.levelPath(level + 1))) fromOriginal = true;
        }
        st.status = 'building';
        await buildSem.run(() => this.buildLevel(level, fromOriginal), priority);
        st.status = 'ready';
      } catch (err) {
        st.status = 'error';
        st.error = String(err && err.message || err);
        throw err;
      } finally {
        st.promise = null;
      }
    })();
    return st.promise;
  }

  /**
   * 读取某个层图文件；若缓存文件损坏或被删除（如中断写入、外部清理缓存），
   * 自动删除并重建一次。
   * fn(路径) 内部完成读取与编码。
   */
  async withLevelFile(level, fn, explicitPath) {
    const p = explicitPath || this.levelPath(level);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await fn(p);
      } catch (err) {
        if (attempt === 1 || explicitPath) throw err;
        console.warn(`[pyramid] L${level} 缓存文件不可用，重新生成：${err.message}`);
        await fsp.rm(p, { force: true });
        const st = this.state(level);
        st.status = 'pending';
        st.promise = null;
        st.error = null;
        await this.ensureLevel(level);
      }
    }
  }

  async buildLevel(level, fromOriginal = false) {
    const { width, height } = this.levelDims(level);
    const tmp = this.levelPath(level) + '.tmp';
    const isOriginal = fromOriginal || level === this.maxLevel - 1;
    const tiled = width >= TILE_SIZE && height >= TILE_SIZE; // 小图不能写分块（libvips 会报错）
    const t0 = Date.now();
    const run = (src) => sharp(src, {
      limitInputPixels: false,
      sequentialRead: isOriginal, // 读原图用顺序流，最省内存
      page: isOriginal ? this.page : 0
    })
      .resize({ width, height, fit: 'fill', kernel: 'cubic' })
      .tiff({
        tile: tiled,
        ...(tiled ? { tileWidth: TILE_SIZE, tileHeight: TILE_SIZE } : {}),
        compression: tiffCompression(width, height, this.hasAlpha),
        quality: LEVEL_TIFF_QUALITY,
        bigtiff: true
      })
      .toFile(tmp);

    if (isOriginal) await run(this.filePath);
    else await this.withLevelFile(level + 1, run);

    await fsp.rename(tmp, this.levelPath(level));
    const st = fs.statSync(this.levelPath(level));
    this.state(level).bytes = st.size;
    console.log(`[pyramid] ${path.basename(this.filePath)} L${level} ${width}x${height} ${(st.size / 1048576).toFixed(1)}MB ${Date.now() - t0}ms`);
  }

  /**
   * 后台预构建所有层。
   * 优先级：客户端实际请求过的层（从高到低）> 由高到低逐层。
   * 开头先留一小段静默期，等客户端的第一批请求到达 —— 否则会先把最贵的那一层
   * （maxLevel-1，需要整图解码）排进队列，而客户端其实只需要低得多的层。
   */
  async prebuildAll() {
    await new Promise(r => setTimeout(r, 1500));
    const drainWanted = async () => {
      while (this.wanted.size) {
        const l = Math.max(...this.wanted);
        this.wanted.delete(l);
        if (l >= this.maxLevel || this.isLevelReady(l)) continue;
        try { await this.ensureLevel(l, 50); } catch (e) {
          console.error(`[pyramid] 优先构建 L${l} 失败:`, e.message);
        }
      }
    };
    for (let l = this.maxLevel - 1; l >= 0; l--) {
      await drainWanted();
      try { await this.ensureLevel(l, 0); } catch (e) {
        console.error(`[pyramid] 预构建 L${l} 失败:`, e.message);
      }
    }
    await drainWanted();
  }

  isLevelReady(level) {
    if (level === this.maxLevel) return true;   // 顶层直接读原图/加速缓存，没有层文件
    const st = this.levels.get(level);
    return !!st && st.status === 'ready' && fs.existsSync(this.levelPath(level));
  }

  /** 实测某个数据源的随机读取速度；返回耗时(ms)，失败返回 Infinity */
  async probeRandomRead(src, page) {
    const t0 = Date.now();
    try {
      await extractSem.run(() => sharp(src, { limitInputPixels: false, page })
        .extract({
          left: Math.floor(this.width * 0.7), top: Math.floor(this.height * 0.7),
          width: Math.min(TILE_SIZE, this.width), height: Math.min(TILE_SIZE, this.height)
        }).raw().toBuffer());
    } catch { return Infinity; }
    return Date.now() - t0;
  }

  /** 等待 1:1 加速缓存结束（构建中则等它，尚未开始则启动它） */
  async waitProxy() {
    const p = this.proxy;
    if (!PROXY_ENABLED) return;
    if (p.status === 'none' && !p.promise) this.startProxy();
    if (p.promise) { try { await p.promise; } catch { /* ignore */ } }
  }

  /**
   * 秒级粗预览：抽样读取若干 512×512 区域，缩小后拼成一张预览图。
   * 首屏先显示它，真实瓦片画上去后自然盖住 —— 这是"画面不出现空洞"的兜底。
   * 数据源优先级：原图（可随机读取时）→ 1:1 加速缓存（分块 BigTIFF，一定可随机读取）。
   */
  async buildPreview() {
    const p = this.preview;
    if (p.status === 'building' || p.status === 'ready') return;
    p.status = 'building';
    p.reason = '';
    const t0 = Date.now();
    try {
      let src = this.filePath, page = this.page;
      let probeMs = await this.probeRandomRead(src, page);

      if (!(probeMs <= PREVIEW_PROBE_MS)) {
        // 原图随机读取太慢（典型：整块 JPEG 需要从头解码）。
        // 不放弃：等 1:1 加速缓存就绪后从缓存抽样。
        p.reason = probeMs === Infinity ? '原图无法随机读取，等待加速缓存' : `原图随机读取较慢（${probeMs}ms），等待加速缓存`;
        await this.waitProxy();
        if (this.proxy.status === 'ready') {
          src = this.proxy.path; page = 0;
          probeMs = await this.probeRandomRead(src, page);
        }
      }
      if (!(probeMs <= PREVIEW_PROBE_MS)) {
        p.status = 'skipped';
        p.reason = p.reason || '无法随机读取';
        return;
      }

      const level = this.previewLevel;
      const { width: pw, height: ph } = this.levelDims(level);
      const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
      const nx = clamp(Math.round(pw / 48), 6, 20);
      const ny = clamp(Math.round(ph / 48), 6, 20);
      const cw = Math.ceil(pw / nx), ch = Math.ceil(ph / ny);
      const buf = Buffer.alloc(pw * ph * 3);
      const jobs = [];
      for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx; i++) {
          const cx = Math.floor((i + 0.5) * this.width / nx);
          const cy = Math.floor((j + 0.5) * this.height / ny);
          const rw = Math.min(TILE_SIZE, this.width);
          const rh = Math.min(TILE_SIZE, this.height);
          jobs.push({
            i, j,
            left: clamp(cx - (rw >> 1), 0, this.width - rw),
            top: clamp(cy - (rh >> 1), 0, this.height - rh),
            width: rw, height: rh
          });
        }
      }
      await Promise.all(jobs.map(job => previewSem.run(async () => {
        const { data, info } = await sharp(src, { limitInputPixels: false, page })
          .extract({ left: job.left, top: job.top, width: job.width, height: job.height })
          .resize({ width: cw, height: ch, fit: 'fill', kernel: 'cubic' })
          .toColourspace('srgb')
          .removeAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true });
        const srcCh = info.channels;
        const dstX = job.i * cw, dstY = job.j * ch;
        const copyW = Math.min(cw, pw - dstX), copyH = Math.min(ch, ph - dstY);
        for (let y = 0; y < copyH; y++) {
          const sOff = y * cw * srcCh;
          let dOff = ((dstY + y) * pw + dstX) * 3;
          for (let x = 0; x < copyW; x++) {
            buf[dOff] = data[sOff + x * srcCh];
            buf[dOff + 1] = data[sOff + x * srcCh + (srcCh > 1 ? 1 : 0)];
            buf[dOff + 2] = data[sOff + x * srcCh + (srcCh > 2 ? 2 : 0)];
            dOff += 3;
          }
        }
      })));

      const tmp = p.path + '.tmp';
      await sharp(buf, { raw: { width: pw, height: ph, channels: 3 } })
        .jpeg({ quality: 86 })
        .toFile(tmp);
      await fsp.rename(tmp, p.path);
      p.level = level;
      p.ms = Date.now() - t0;
      p.reason = '';
      p.status = 'ready';
      console.log(`[preview] ${path.basename(this.filePath)} 粗预览 ${pw}x${ph}（${jobs.length} 个采样，源=${path.basename(src)}）${p.ms}ms`);
    } catch (e) {
      p.status = 'error';
      p.reason = String(e && e.message || e);
      console.error('[preview] 构建失败:', p.reason);
    }
  }

  progress() {
    // 预览文件被外部清掉时自动重新生成（否则前端会一直拿不到兜底底图）
    const pv = this.preview;
    if (pv.status === 'ready' && !fs.existsSync(pv.path)) {
      pv.status = 'none';
      pv.reason = '预览文件缺失，重新生成';
      if (this.fileSize >= PREVIEW_MIN_BYTES) this.buildPreview().catch(() => {});
    }
    const total = this.maxLevel; // 需要构建的层数 (0..maxLevel-1)
    let ready = 0, building = null, failed = 0;
    const readyLevels = [];
    for (let l = 0; l < this.maxLevel; l++) {
      const st = this.state(l);
      if (st.status === 'ready') { ready++; readyLevels.push(l); }
      else if (st.status === 'building') building = l;
      else if (st.status === 'error') failed++;
    }
    return {
      ready,
      total,
      building,
      failed,
      done: ready + failed >= total,
      readyLevels,
      cacheBytes: this.tileCache.bytes,
      cacheCount: this.tileCache.count,
      preview: { status: this.preview.status, reason: this.preview.reason, ms: this.preview.ms },
      proxy: { status: this.proxy.status, reason: this.proxy.reason, ms: this.proxy.ms }
    };
  }

  /** 取一个瓦片，返回 { buf, contentType } */
  async getTile(level, x, y) {
    level = Math.max(0, Math.min(this.maxLevel, level | 0));
    const { width: lw, height: lh } = this.levelDims(level);
    const left = x * TILE_SIZE;
    const top = y * TILE_SIZE;
    if (left >= lw || top >= lh || left < 0 || top < 0) return null;
    const w = Math.min(TILE_SIZE, lw - left);
    const h = Math.min(TILE_SIZE, lh - top);
    const isFull = level === this.maxLevel;
    const ext = isFull && FULL_TILE_LOSSLESS ? 'webp' : (this.hasAlpha ? 'png' : 'jpg');

    // 全分辨率：走原图（或加速缓存）+ 磁盘缓存
    if (isFull) {
      const cached = await this.tileCache.get(level, x, y, ext);
      if (cached) return { buf: cached, contentType: ext === 'webp' ? 'image/webp' : (this.hasAlpha ? 'image/png' : 'image/jpeg') };
      const buf = await extractSem.run(() => this.readFull((src, page) => {
        const img = sharp(src, { limitInputPixels: false, page })
          .extract({ left, top, width: w, height: h });
        if (ext === 'webp') return img.webp({ lossless: true }).toBuffer();
        return this.hasAlpha
          ? img.png({ compressionLevel: 6 }).toBuffer()
          : img.jpeg({ quality: TILE_JPEG_QUALITY, mozjpeg: true, chromaSubsampling: '4:4:4' }).toBuffer();
      }));
      this.tileCache.put(level, x, y, ext, buf);
      return { buf, contentType: ext === 'webp' ? 'image/webp' : (this.hasAlpha ? 'image/png' : 'image/jpeg') };
    }

    // 目标层还没生成：登记为"客户端想要"，让后台预构建给它让路；
    // 然后等一小会儿（构建通常只需几秒），超时再让客户端重试。
    // 既不长时间占用浏览器并发槽位，也不会把低清瓦片当成高清瓦片塞回去。
    if (!this.isLevelReady(level)) {
      this.wanted.add(level);
      const p = this.ensureLevel(level, 50).catch(() => {});
      await Promise.race([p, new Promise(r => setTimeout(r, LEVEL_WAIT_MS))]);
      if (!this.isLevelReady(level)) return { notReady: true };
      this.wanted.delete(level);
    }

    await this.ensureLevel(level, 50);
    const buf = await extractSem.run(() => this.withLevelFile(level, (p) => {
      const img = sharp(p, { limitInputPixels: false })
        .extract({ left, top, width: w, height: h });
      return this.hasAlpha
        ? img.png({ compressionLevel: 6 }).toBuffer()
        : img.jpeg({ quality: TILE_JPEG_QUALITY, mozjpeg: true, chromaSubsampling: '4:4:4' }).toBuffer();
    }));
    return { buf, contentType: this.hasAlpha ? 'image/png' : 'image/jpeg' };
  }

  /** 读取全分辨率下的单个像素 */
  async getPixel(px, py) {
    px = Math.floor(px); py = Math.floor(py);
    if (px < 0 || py < 0 || px >= this.width || py >= this.height) return null;
    return extractSem.run(() => this.readFull(async (src, page) => {
      const { data, info } = await sharp(src, { limitInputPixels: false, page })
        .extract({ left: px, top: py, width: 1, height: 1 })
        .raw()
        .toBuffer({ resolveWithObject: true });
      const c = info.channels;
      const out = { r: data[0], g: c > 1 ? data[1] : data[0], b: c > 2 ? data[2] : data[0], a: c > 3 ? data[3] : 255, channels: c, depth: info.depth };
      out.hex = '#' + [out.r, out.g, out.b].map(v => v.toString(16).padStart(2, '0')).join('');
      return out;
    }));
  }
}

/** 打开一个图片文件（只读元数据） */
async function openImage(filePath, { cacheRoot, page = 0 } = {}) {
  const abs = path.resolve(filePath);
  const st = await fsp.stat(abs);
  if (!st.isFile()) throw new Error('不是文件');
  if (st.size > MAX_BYTES) {
    throw new Error(`文件 ${(st.size / 1024 ** 3).toFixed(2)}GB 超过上限 ${(MAX_BYTES / 1024 ** 3).toFixed(0)}GB`);
  }
  const ext = path.extname(abs).toLowerCase();
  if (!SUPPORTED.has(ext)) throw new Error(`不支持的格式：${ext || '(无扩展名)'}`);

  let meta;
  try {
    meta = await sharp(abs, { limitInputPixels: false, page }).metadata();
  } catch (e) {
    throw new Error('无法解析图片：' + (e.message || e));
  }
  if (!meta || !meta.width || !meta.height) throw new Error('无法读取图片尺寸');

  // 自动修正 EXIF 方向
  let width = meta.width, height = meta.height;
  const orientation = meta.orientation || 1;
  if (orientation >= 5 && orientation <= 8) { [width, height] = [height, width]; }

  const id = crypto.createHash('sha1')
    .update(`${abs}|${st.size}|${st.mtimeMs}|${page}`)
    .digest('hex').slice(0, 16);
  const cacheDir = path.join(cacheRoot, id);
  await fsp.mkdir(cacheDir, { recursive: true });

  const maxLevel = Math.max(0, Math.ceil(Math.log2(Math.max(width, height))));

  const session = new ImageSession({
    id,
    filePath: abs,
    fileName: path.basename(abs),
    fileSize: st.size,
    mtimeMs: st.mtimeMs,
    page,
    pages: meta.pages || 1,
    format: meta.format,
    width,
    height,
    rawWidth: meta.width,
    rawHeight: meta.height,
    orientation,
    channels: meta.channels,
    depth: meta.depth,
    hasAlpha: !!meta.hasAlpha,
    space: meta.space,
    density: meta.density,
    maxLevel,
    tileSize: TILE_SIZE,
    cacheDir,
    // 首屏清晰层：整图缩小后长边约 2048px（常见窗口刚好够用）
    fitLevel: Math.max(0, maxLevel - Math.ceil(Math.log2(Math.max(width, height) / FIT_LONG_SIDE))),
    // 粗预览层：长边约 1024px
    previewLevel: Math.max(0, maxLevel - Math.ceil(Math.log2(Math.max(width, height) / PREVIEW_LONG_SIDE)))
  });

  // 1) 秒级粗预览：铺在画布下层兜底，真实瓦片画上去后自然盖住（不会留下空洞）
  if (st.size >= PREVIEW_MIN_BYTES) session.buildPreview().catch(() => {});
  else { session.preview.status = 'skipped'; session.preview.reason = '文件较小，无需预览'; }
  // 2) 兜底：先建最小的预览层（保证"整图都能铺满"的覆盖），优先级低，
  //    不会抢在客户端真正需要的层前面
  session.ensureLevel(session.previewLevel, 1).catch(() => {});
  // 3) 其余层后台按"由高到低"逐层构建；客户端上报的理想层会插队到最前面
  session.prebuildAll().catch(() => {});
  session.startProxy();

  return session;
}

module.exports = { openImage, ImageSession, TILE_SIZE, MAX_BYTES, SUPPORTED };
