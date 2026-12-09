'use strict';
/**
 * 超大图片查看器 —— 本地服务端
 * 只监听 127.0.0.1，不对外网暴露。
 */

const express = require('express');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { openImage, SUPPORTED, TILE_SIZE } = require('./lib/pyramid');

const APP_DIR = __dirname;
const CACHE_ROOT = process.env.LIV_CACHE || path.join(APP_DIR, 'cache');
const RECENT_FILE = path.join(CACHE_ROOT, 'recent.json');
const PORT = Number(process.env.LIV_PORT || 8731);
const HOST = '127.0.0.1';

fs.mkdirSync(CACHE_ROOT, { recursive: true });

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));

// 防 DNS 重绑定：只接受本机 Host
app.use((req, res, next) => {
  const h = (req.headers.host || '').split(':')[0];
  if (h !== '127.0.0.1' && h !== 'localhost') return res.status(403).send('forbidden');
  next();
});

const sessions = new Map();

/* ------------------------------ 最近文件 ------------------------------ */
async function readRecent() {
  try { return JSON.parse(await fsp.readFile(RECENT_FILE, 'utf8')); } catch { return []; }
}
async function pushRecent(entry) {
  let list = await readRecent();
  list = list.filter(i => i.path !== entry.path);
  list.unshift(entry);
  list = list.slice(0, 30);
  try { await fsp.writeFile(RECENT_FILE, JSON.stringify(list, null, 2)); } catch { /* ignore */ }
}

/* ------------------------------ API ------------------------------ */
app.get('/api/health', (req, res) => {
  res.json({ ok: true, version: require('./package.json').version, sessions: sessions.size, port: PORT });
});

// 打开图片（只读元数据，秒回）
app.post('/api/open', async (req, res) => {
  try {
    const p = req.body && req.body.path;
    const page = Number((req.body && req.body.page) || 0);
    if (!p || typeof p !== 'string') return res.status(400).json({ error: '缺少 path' });
    let s = sessions.get(p + '|' + page);
    if (!s) {
      s = await openImage(p, { cacheRoot: CACHE_ROOT, page });
      sessions.set(p + '|' + page, s);
    }
    await pushRecent({
      path: s.filePath, name: s.fileName, size: s.fileSize,
      width: s.width, height: s.height, format: s.format, at: Date.now()
    });
    res.json({
      id: s.id, path: s.filePath, name: s.fileName, size: s.fileSize,
      width: s.width, height: s.height, maxLevel: s.maxLevel, tileSize: s.tileSize,
      format: s.format, channels: s.channels, depth: s.depth, hasAlpha: s.hasAlpha,
      space: s.space, density: s.density, page: s.page, pages: s.pages,
      orientation: s.orientation, progress: s.progress()
    });
  } catch (e) {
    res.status(400).json({ error: String(e.message || e) });
  }
});

// 重新打开（多页 TIFF 翻页）
app.get('/api/session/:id', (req, res) => {
  const s = [...sessions.values()].find(x => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: '会话不存在' });
  res.json({
    id: s.id, path: s.filePath, name: s.fileName, size: s.fileSize,
    width: s.width, height: s.height, maxLevel: s.maxLevel, tileSize: s.tileSize,
    format: s.format, pages: s.pages, page: s.page, progress: s.progress()
  });
});

// 瓦片
app.get('/api/tile/:id/:level/:x/:y', async (req, res) => {
  const s = sessions.get(req.params.id) || [...sessions.values()].find(x => x.id === req.params.id);
  if (!s) return res.status(404).end();
  const t0 = Date.now();
  const LOG = process.env.LIV_LOG_TILES === '1';
  try {
    const out = await s.getTile(Number(req.params.level), Number(req.params.x), Number(req.params.y));
    if (!out) { if (LOG) console.log(`[req] L${req.params.level} ${req.params.x},${req.params.y} -> 404`); return res.status(404).end(); }
    if (out.notReady) {
      // 该层还在生成：让客户端稍后重试（OSD 会按 tileRetryMax 自动重试）
      res.setHeader('Retry-After', '1');
      if (LOG) console.log(`[req] L${req.params.level} ${req.params.x},${req.params.y} -> 503 ${Date.now() - t0}ms`);
      return res.status(503).end();
    }
    res.setHeader('Content-Type', out.contentType);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (LOG) console.log(`[req] L${req.params.level} ${req.params.x},${req.params.y} -> 200 ${out.buf.length}B ${Date.now() - t0}ms`);
    res.end(out.buf);
  } catch (e) {
    console.error('[tile]', req.params, e.message);
    res.status(500).end();
  }
});

// 整图粗预览（秒级生成，客户端铺在画布下层当底图，真实瓦片画上去后自然覆盖）
app.get('/api/preview/:id', (req, res) => {
  const s = sessions.get(req.params.id) || [...sessions.values()].find(x => x.id === req.params.id);
  if (!s || s.preview.status !== 'ready') return res.status(404).end();
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Cache-Control', 'no-store');
  // 注意：createReadStream 的 'error' 事件如果没有监听，会直接让整个进程崩溃。
  // 缓存目录被外部清理时必须能优雅降级为 404，而不是拖垮服务。
  const stream = fs.createReadStream(s.preview.path);
  stream.on('error', (err) => {
    console.error('[preview] 读取失败:', err.message);
    s.preview.status = 'none';   // 允许下次打开时重新生成
    s.preview.reason = '预览文件缺失，将重新生成';
    if (!res.headersSent) res.status(404).end(); else res.destroy();
  });
  stream.pipe(res);
});

// 单像素取色
app.get('/api/pixel/:id', async (req, res) => {
  const s = sessions.get(req.params.id) || [...sessions.values()].find(x => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: 'no session' });
  try {
    const px = await s.getPixel(Number(req.query.x), Number(req.query.y));
    if (!px) return res.status(400).json({ error: 'out of range' });
    res.json(px);
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// 构建进度
app.get('/api/status/:id', (req, res) => {
  const s = sessions.get(req.params.id) || [...sessions.values()].find(x => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: 'no session' });
  res.json(s.progress());
});

// 最近文件
app.get('/api/recent', async (req, res) => {
  const list = await readRecent();
  const alive = [];
  for (const it of list) {
    try {
      const st = await fsp.stat(it.path);
      if (st.isFile()) alive.push({ ...it, size: st.size, missing: false });
    } catch { alive.push({ ...it, missing: true }); }
  }
  res.json(alive);
});
app.delete('/api/recent', async (req, res) => {
  try { await fsp.writeFile(RECENT_FILE, '[]'); } catch { /* ignore */ }
  res.json({ ok: true });
});

// 目录浏览（内置文件浏览器）
app.get('/api/browse', async (req, res) => {
  try {
    let dir = req.query.dir ? String(req.query.dir) : os.homedir();
    dir = path.resolve(dir);
    const st = await fsp.stat(dir);
    if (!st.isDirectory()) dir = path.dirname(dir);
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    const items = [];
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        items.push({ name: e.name, path: full, dir: true });
      } else if (SUPPORTED.has(path.extname(e.name).toLowerCase())) {
        let size = 0;
        try { size = (await fsp.stat(full)).size; } catch { /* ignore */ }
        items.push({ name: e.name, path: full, dir: false, size });
      }
    }
    items.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, 'zh-CN') : a.dir ? -1 : 1));
    const parent = path.dirname(dir);
    res.json({
      dir,
      parent: parent !== dir ? parent : null,
      items,
      drives: 'win32' === process.platform ? 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(d => `${d}:\\`).filter(d => fs.existsSync(d)) : ['/']
    });
  } catch (e) {
    res.status(400).json({ error: String(e.message || e) });
  }
});

// 系统原生文件选择框（Windows）
app.get('/api/dialog', (req, res) => {
  if (process.platform !== 'win32') return res.status(400).json({ error: '仅支持 Windows' });
  const ps = [
    '$ErrorActionPreference="Stop"',
    'Add-Type -AssemblyName System.Windows.Forms',
    '$f=New-Object System.Windows.Forms.OpenFileDialog',
    '$f.Title="选择要打开的图片"',
    '$f.Filter="图片文件|*.jpg;*.jpeg;*.png;*.tif;*.tiff;*.webp;*.gif;*.avif;*.heic;*.heif;*.jp2;*.j2k;*.svg|所有文件|*.*"',
    '$f.Multiselect=$false',
    '$o=New-Object System.Windows.Forms.Form',
    '$o.TopMost=$true;$o.ShowInTaskbar=$false;$o.StartPosition="Manual";$o.Location="-2000,-2000";$o.Size="1,1"',
    '$o.Show()',
    '$r=$f.ShowDialog($o)',
    '$o.Close()',
    '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
    'if($r -eq "OK"){Write-Output $f.FileName}'
  ].join(';');
  execFile('powershell.exe', ['-NoProfile', '-STA', '-Command', ps],
    { windowsHide: true, maxBuffer: 1 << 20, encoding: 'utf8' },
    (err, stdout) => {
      if (err) return res.status(500).json({ error: String(err.message || err) });
      const p = (stdout || '').trim();
      if (!p) return res.json({ path: null });
      res.json({ path: p });
    });
});

// 缓存信息 / 清理
app.get('/api/cache', async (req, res) => {
  res.json({ root: CACHE_ROOT, ...(await dirSize(CACHE_ROOT)) });
});
app.delete('/api/cache', async (req, res) => {
  try {
    for (const s of sessions.values()) await s.tileCache.clear();
    const entries = await fsp.readdir(CACHE_ROOT);
    for (const e of entries) {
      if (e === 'recent.json') continue;
      await fsp.rm(path.join(CACHE_ROOT, e), { recursive: true, force: true });
    }
    for (const s of sessions.values()) {
      s.levels.clear();
      s.proxy.status = 'none';
      s.proxy.reason = '';
      s.startProxy();
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// 退出服务（桌面应用"退出"按钮）
app.post('/api/quit', (req, res) => {
  res.json({ ok: true });
  setTimeout(() => process.exit(0), 150);
});

async function dirSize(dir) {
  let bytes = 0, files = 0;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let ents = [];
    try { ents = await fsp.readdir(d, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else { try { bytes += (await fsp.stat(p)).size; files++; } catch { /* ignore */ } }
    }
  }
  return { bytes, files };
}

/* ------------------------------ 静态资源 ------------------------------ */
app.use('/osd', express.static(path.join(APP_DIR, 'node_modules', 'openseadragon', 'build', 'openseadragon'), { maxAge: '7d' }));
app.use(express.static(path.join(APP_DIR, 'public')));

/* ------------------------------ 启动 ------------------------------ */
const server = app.listen(PORT, HOST, () => {
  console.log(`[viewer] http://${HOST}:${PORT}  (cache: ${CACHE_ROOT})`);
});
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`[viewer] 端口 ${PORT} 已被占用`);
    process.exit(1);
  }
  throw e;
});
