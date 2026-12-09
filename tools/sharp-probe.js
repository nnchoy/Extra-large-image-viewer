'use strict';
/*
 * 清晰度探针：量化"屏幕上真实显示的像素"与"原图最近邻放大"之间的差距。
 *
 * 与 tools/probe.js 的区别：
 *   - 等待条件是"瓦片全部加载完成并稳定"，不是固定时长；
 *   - 评价依据是 Page.captureScreenshot（用户真正看到的合成结果），
 *     而不是 canvas.toDataURL（绕过 CSS 缩放与合成）；
 *   - 直接和原图做像素级对比，输出多个清晰度指标。
 *
 * 用法:
 *   node tools/sharp-probe.js <url> <原图路径> [输出前缀] [最长等待ms]
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const url = process.argv[2];
const imgPath = process.argv[3];
const outPrefix = process.argv[4] || path.join(os.tmpdir(), 'sharp');
const maxWait = Number(process.argv[5] || 60000);

if (!url || !imgPath) {
  console.error('usage: node tools/sharp-probe.js "<url>" "<image>" [outPrefix] [maxWaitMs]');
  process.exit(1);
}

const port = 9300 + Math.floor(Math.random() * 400);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'liv-sharp-'));

const proc = spawn(EDGE, [
  '--headless=new',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-extensions',
  '--hide-scrollbars',
  '--force-device-scale-factor=1',
  '--window-size=1600,900',
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${profile}`,
  'about:blank'
], { stdio: 'ignore' });

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function getWsUrl() {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`);
      const list = await r.json();
      const page = list.find(x => x.type === 'page');
      if (page) return page.webSocketDebuggerUrl;
    } catch {}
    await sleep(250);
  }
  throw new Error('CDP 未就绪');
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const pending = new Map();
    const listeners = [];
    ws.addEventListener('open', () => resolve({
      send(method, params = {}) {
        const mid = ++id;
        ws.send(JSON.stringify({ id: mid, method, params }));
        return new Promise((res, rej) => pending.set(mid, { res, rej }));
      },
      on(fn) { listeners.push(fn); },
      close() { try { ws.close(); } catch {} }
    }));
    ws.addEventListener('error', () => reject(new Error('ws error')));
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.rej(new Error(msg.error.message));
        else p.res(msg.result);
      } else {
        for (const fn of listeners) fn(msg);
      }
    });
  });
}

const DIAG = `(() => {
  const v = window.__viewer;
  if (!v) return { error: 'no viewer' };
  const item = v.world.getItemAt(0);
  if (!item) return { error: 'no item' };
  const out = {};
  const cv = v.drawer.canvas.tagName === 'CANVAS'
    ? v.drawer.canvas
    : v.drawer.canvas.querySelector('canvas');
  const cr = cv.getBoundingClientRect();
  out.canvasRect = { x: cr.x, y: cr.y, w: cr.width, h: cr.height };
  out.canvasBacking = { w: cv.width, h: cv.height };
  out.dpr = window.devicePixelRatio;
  out.osdPixelDensityRatio = OpenSeadragon.pixelDensityRatio;
  out.drawerName = v.drawer.constructor && v.drawer.constructor.name;
  out.drawerIsWebGL = !!(v.drawer && v.drawer._glContext) || /webgl/i.test(out.drawerName || '');
  try { out.smoothingFlag = v.drawer._imageSmoothingEnabled; } catch { out.smoothingFlag = null; }

  const tl = v.viewport.pointFromPixel(new OpenSeadragon.Point(0, 0), true);
  const ip = item.viewportToImageCoordinates(tl);
  out.origin = { x: ip.x, y: ip.y };
  out.pixelRatio = v.viewport.viewportToImageZoom(v.viewport.getZoom(true));
  out.imageSize = { w: item.source.dimensions.x, h: item.source.dimensions.y };
  out.maxLevel = item.source.maxLevel;

  const ttd = item.getTilesToDraw();
  const byLevel = {};
  for (const info of ttd) byLevel[info.level] = (byLevel[info.level] || 0) + 1;
  out.byLevel = byLevel;
  out.tilesLoading = item._tilesLoading;
  out.fullyLoaded = item.getFullyLoaded();

  // 导航面板盖在画面上，采样时必须排除，否则会把"遮挡"误判成"模糊"
  try {
    const ne = v.navigator && v.navigator.element;
    if (ne) {
      const r = ne.getBoundingClientRect();
      out.navRect = { x: r.x, y: r.y, w: r.width, h: r.height };
    }
  } catch { out.navRect = null; }
  return out;
})()`;

function energy(data, w, h, ch) {
  let sum = 0, n = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 1; x < w; x++) {
      const i = (y * w + x) * ch, j = i - ch;
      for (let c = 0; c < 3; c++) { sum += Math.abs(data[i + c] - data[j + c]); n++; }
    }
  }
  return n ? sum / n : 0;
}

(async () => {
  let cdp;
  try {
    const wsUrl = await getWsUrl();
    cdp = await connect(wsUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1600, height: 900, deviceScaleFactor: 1, mobile: false
    });
    await cdp.send('Page.navigate', { url });

    // 等待：item 存在 -> 全部瓦片加载完成 -> 再稳定 1.2s
    let diag = null;
    const t0 = Date.now();
    let stableSince = 0;
    while (Date.now() - t0 < maxWait) {
      await sleep(400);
      const r = await cdp.send('Runtime.evaluate', { expression: DIAG, returnByValue: true });
      if (r.exceptionDetails || !r.result.value || r.result.value.error) continue;
      diag = r.result.value;
      if (diag.fullyLoaded && !diag.tilesLoading) {
        if (!stableSince) stableSince = Date.now();
        if (Date.now() - stableSince > 1200) break;
      } else {
        stableSince = 0;
      }
    }
    if (!diag) throw new Error('未能取得诊断数据');
    console.log('DIAG ' + JSON.stringify(diag));

    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const shotBuf = Buffer.from(shot.data, 'base64');
    const shotPath = outPrefix + '.page.png';
    fs.writeFileSync(shotPath, shotBuf);

    const Z = diag.pixelRatio;
    const rect = diag.canvasRect;
    const cw = Math.round(rect.w), chh = Math.round(rect.h);
    const iw = diag.imageSize.w, ih = diag.imageSize.h;
    // 画布左上角对应的图像坐标可能为负（视口超出图片边界），需要裁到图像范围内
    const oxRaw = diag.origin.x, oyRaw = diag.origin.y;
    const ox = Math.max(0, Math.round(oxRaw)), oy = Math.max(0, Math.round(oyRaw));
    const sx0 = Math.round(ox - oxRaw), sy0 = Math.round(oy - oyRaw);

    const result = {
      drawer: diag.drawerName,
      isWebGL: diag.drawerIsWebGL,
      smoothing: diag.smoothingFlag,
      dpr: diag.dpr,
      osdPixelDensityRatio: diag.osdPixelDensityRatio,
      canvasBacking: diag.canvasBacking,
      canvasCss: { w: cw, h: chh },
      backingMatchesCss: diag.canvasBacking.w === cw && diag.canvasBacking.h === chh,
      zoom: +Z.toFixed(4),
      origin: { x: +oxRaw.toFixed(3), y: +oyRaw.toFixed(3) },
      originIsInteger: Math.abs(oxRaw - Math.round(oxRaw)) < 2e-3 && Math.abs(oyRaw - Math.round(oyRaw)) < 2e-3,
      levelsDrawn: diag.byLevel,
      maxLevel: diag.maxLevel
    };

    if (Math.abs(Z - Math.round(Z)) < 0.01 && Z >= 1) {
      const zi = Math.round(Z);
      const rw = Math.min(Math.floor((cw - sx0) / zi), iw - ox);
      const rh = Math.min(Math.floor((chh - sy0) / zi), ih - oy);
      if (rw < 8 || rh < 8) throw new Error(`可视取样区过小 rw=${rw} rh=${rh}`);

      const { data: shotData } = await sharp(shotBuf)
        .extract({ left: Math.round(rect.x) + sx0, top: Math.round(rect.y) + sy0, width: rw * zi, height: rh * zi })
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

      const refRaw = await sharp(imgPath, { limitInputPixels: false })
        .extract({ left: ox, top: oy, width: rw, height: rh })
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      const ref = await sharp(refRaw.data, { raw: { width: rw, height: rh, channels: refRaw.info.channels } })
        .resize(rw * zi, rh * zi, { kernel: 'nearest' })
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

      const sw = rw * zi, sh = rh * zi;
      const a = shotData, b = ref.data;
      // 导航面板在页面中的矩形 -> 换算到本次采样区域内的局部坐标，命中则跳过
      let mask = null;
      if (diag.navRect && diag.navRect.w > 0) {
        const nx0 = Math.round(diag.navRect.x) - (Math.round(rect.x) + sx0);
        const ny0 = Math.round(diag.navRect.y) - (Math.round(rect.y) + sy0);
        mask = { x0: nx0, y0: ny0, x1: nx0 + Math.round(diag.navRect.w), y1: ny0 + Math.round(diag.navRect.h) };
      }
      const inMask = (x, y) => mask && x >= mask.x0 && x < mask.x1 && y >= mask.y0 && y < mask.y1;

      const n = Math.min(a.length, b.length);
      let sum = 0, max = 0, over16 = 0, over32 = 0, cnt = 0, exact = 0;
      const eShotData = [], eRefData = [];
      for (let y = 0; y < sh; y++) {
        for (let x = 0; x < sw; x++) {
          if (inMask(x, y)) continue;
          const i = (y * sw + x) * 3;
          let rowExact = true;
          for (let c = 0; c < 3; c++) {
            const d = Math.abs(a[i + c] - b[i + c]);
            sum += d; cnt++;
            if (d > max) max = d;
            if (d > 16) over16++;
            if (d > 32) over32++;
            if (d !== 0) rowExact = false;
          }
          if (rowExact) exact++;
        }
      }
      result.sample = { imgX: ox, imgY: oy, w: rw, h: rh, zoom: zi, maskedNav: !!mask };
      result.pixel = {
        meanAbsDiff: +(sum / cnt).toFixed(3),
        maxDiff: max,
        exactPct: +(exact / (cnt / 3) * 100).toFixed(2),
        over16Pct: +(over16 / cnt * 100).toFixed(3),
        over32Pct: +(over32 / cnt * 100).toFixed(3)
      };
      // 能量：逐行跳过导航区域
      let es = 0, er = 0, en = 0;
      for (let y = 0; y < sh; y++) {
        for (let x = 1; x < sw; x++) {
          if (inMask(x, y) || inMask(x - 1, y)) continue;
          const i = (y * sw + x) * 3, j = i - 3;
          for (let c = 0; c < 3; c++) {
            es += Math.abs(a[i + c] - a[j + c]);
            er += Math.abs(b[i + c] - b[j + c]);
            en++;
          }
        }
      }
      result.energy = {
        screen: +(es / en).toFixed(3),
        reference: +(er / en).toFixed(3),
        ratio: +(es / er).toFixed(4)
      };
    } else {
      const { data: shotData } = await sharp(shotBuf)
        .extract({ left: Math.round(rect.x), top: Math.round(rect.y), width: cw, height: chh })
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      result.pixel = '非整数倍率或缩小，跳过像素对比';
      result.energy = { screen: +energy(shotData, cw, chh, 3).toFixed(3) };
    }

    console.log(JSON.stringify(result, null, 1));
    console.log('screenshot ->', shotPath);
  } catch (e) {
    console.error('SHARP PROBE FAILED:', e.message);
  } finally {
    try { cdp && cdp.close(); } catch {}
    try { proc.kill(); } catch {}
    await sleep(500);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
    process.exit(0);
  }
})();
