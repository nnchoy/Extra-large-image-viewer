'use strict';
/*
 * 真实时间 CDP 探针。
 * 用 Edge headless + remote-debugging-port，通过原生 WebSocket 驱动，
 * 不使用 virtual-time-budget，等待与截图都按真实时钟进行。
 *
 * 用法:
 *   node tools/probe.js "<url>" [waitMs] [outPng]
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const url = process.argv[2];
const waitMs = Number(process.argv[3] || 15000);
const outPng = process.argv[4] || '';

if (!url) {
  console.error('usage: node tools/probe.js "<url>" [waitMs] [outPng]');
  process.exit(1);
}

const port = 9300 + Math.floor(Math.random() * 400);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'liv-probe-'));

const proc = spawn(EDGE, [
  '--headless=new',
  '--disable-gpu',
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
    ws.addEventListener('error', e => reject(new Error('ws error')));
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

// 在页面内执行的诊断脚本
const DIAG = `(() => {
  const v = window.__viewer;
  const out = {};
  if (!v) return { error: 'no viewer' };
  const item = v.world.getItemAt(0);
  out.zoom = v.viewport.getZoom(true);
  out.home = v.viewport.getHomeZoom();
  out.bounds = v.viewport.getBounds(true);
  const ttd = item.getTilesToDraw();
  out.drawCount = ttd.length;
  const byLevel = {};
  for (const info of ttd) {
    const k = info.level;
    byLevel[k] = byLevel[k] || { n: 0, loaded: 0, opacity: [] };
    byLevel[k].n++;
    if (info.tile && info.tile.loaded) byLevel[k].loaded++;
    byLevel[k].opacity.push(Math.round((info.levelOpacity || 0) * 100) / 100);
  }
  for (const k in byLevel) byLevel[k].opacity = byLevel[k].opacity.slice(0, 6);
  out.byLevel = byLevel;
  out.rawTilesToDraw = {};
  for (const k in item._tilesToDraw) {
    const arr = item._tilesToDraw[k];
    if (arr) out.rawTilesToDraw[k] = arr.length;
  }
  out.tilesLoading = item._tilesLoading;
  out.fullyLoaded = item.getFullyLoaded();
  out.cached = item.getTileCacheSize ? item.getTileCacheSize() : -1;

  // 画布高频能量：相邻像素平均绝对差（0-255）
  const canvases = v.drawer.canvas.tagName === 'CANVAS'
    ? [v.drawer.canvas]
    : Array.from(v.drawer.canvas.querySelectorAll('canvas'));
  out.canvases = [];
  for (const c of canvases) {
    const ctx = c.getContext('2d');
    let e = null;
    try {
      const w = Math.min(c.width, 600), h = Math.min(c.height, 400);
      const d = ctx.getImageData(0, 0, w, h).data;
      let sum = 0, n = 0;
      for (let y = 0; y < h; y++) {
        for (let x = 1; x < w; x++) {
          const i = (y * w + x) * 4, j = i - 4;
          sum += Math.abs(d[i] - d[j]) + Math.abs(d[i+1] - d[j+1]) + Math.abs(d[i+2] - d[j+2]);
          n += 3;
        }
      }
      e = Math.round((sum / n) * 100) / 100;
    } catch (err) { e = 'ERR ' + err.message; }
    out.canvases.push({ w: c.width, h: c.height, energy: e, style: c.style.cssText.slice(0, 120) });
  }
  const ul = document.getElementById('underlay');
  if (ul) {
    out.underlay = {
      display: ul.style.display,
      visibility: ul.style.visibility,
      w: ul.style.width, h: ul.style.height,
      bg: ul.style.backgroundImage.slice(0, 60), bgSize: ul.style.backgroundSize, bgPos: ul.style.backgroundPosition,
      complete: ul.complete
    };
  }
  // 画布左上角对应的原图像素坐标（用于像素级对比）
  try {
    const topLeft = v.viewport.pointFromPixel(new OpenSeadragon.Point(0, 0), true);
    const imgPt = item.viewportToImageCoordinates(topLeft);
    out.canvasImageOrigin = { x: imgPt.x, y: imgPt.y };
    out.pixelRatio = v.viewport.viewportToImageZoom(v.viewport.getZoom(true));
    out.imageSize = { w: item.source.dimensions.x, h: item.source.dimensions.y };
    const cv = v.drawer.canvas.tagName === 'CANVAS' ? v.drawer.canvas : v.drawer.canvas.querySelector('canvas');
    out.canvasDataUrl = cv.toDataURL('image/png');
  } catch (err) { out.canvasErr = err.message; }

  // 空洞检测：画布中"应被图像覆盖"的区域内，完全透明像素的占比
  try {
    const cv = v.drawer.canvas.tagName === 'CANVAS' ? v.drawer.canvas : v.drawer.canvas.querySelector('canvas');
    const r = v.viewport.viewportToViewerElementRectangle(item.getBounds());
    const x0 = Math.max(0, Math.round(r.x)), y0 = Math.max(0, Math.round(r.y));
    const x1 = Math.min(cv.width, Math.round(r.x + r.width));
    const y1 = Math.min(cv.height, Math.round(r.y + r.height));
    const w = x1 - x0, h = y1 - y0;
    if (w > 0 && h > 0) {
      const d = cv.getContext('2d').getImageData(x0, y0, w, h).data;
      let tr = 0;
      const total = w * h;
      for (let i = 3; i < d.length; i += 4) if (d[i] < 8) tr++;
      out.holes = { region: [x0, y0, w, h], transparentPct: +(tr / total * 100).toFixed(3) };
    }
  } catch (err) { out.holesErr = err.message; }

  // 布局与导航取样框
  const rect = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: +r.x.toFixed(1), y: +r.y.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1) };
  };
  out.layout = {
    header: rect(document.querySelector('header')),
    main: rect(document.querySelector('main')),
    footer: rect(document.querySelector('footer')),
    viewer: rect(document.getElementById('viewer')),
    bodyScroll: document.documentElement.scrollHeight + 'x' + window.innerHeight
  };
  try {
    const nav = v.navigator;
    const navEl = nav && nav.element;
    const dr = nav && nav.displayRegion;
    out.navigator = {
      navRect: rect(navEl),
      region: dr ? { left: dr.style.left, top: dr.style.top, width: dr.style.width, height: dr.style.height } : null,
      regionRect: rect(dr)
    };
    // 期望：视口在整图中的相对位置
    const b = v.viewport.getBounds(true);
    const ib = item.getBounds();
    out.navigator.expected = {
      left: +((b.x - ib.x) / ib.width * 100).toFixed(3) + '%',
      top: +((b.y - ib.y) / ib.height * 100).toFixed(3) + '%',
      width: +(b.width / ib.width * 100).toFixed(3) + '%',
      height: +(b.height / ib.height * 100).toFixed(3) + '%'
    };
  } catch (err) { out.navigatorErr = err.message; }
  return out;
})()`;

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

    const errors = [];
    cdp.on(msg => {
      if (msg.method === 'Runtime.exceptionThrown') {
        errors.push(msg.params.exceptionDetails.text + ' ' +
          ((msg.params.exceptionDetails.exception || {}).description || ''));
      }
    });

    await cdp.send('Page.navigate', { url });

    // 真实时间等待，期间每 3 秒采样一次
    const samples = [];
    const t0 = Date.now();
    while (Date.now() - t0 < waitMs) {
      await sleep(3000);
      const r = await cdp.send('Runtime.evaluate', { expression: DIAG, returnByValue: true });
      if (r.exceptionDetails) {
        samples.push({ t: Math.round((Date.now() - t0) / 1000), error: r.exceptionDetails.text });
      } else {
        samples.push({ t: Math.round((Date.now() - t0) / 1000), ...r.result.value });
      }
    }

    for (const s of samples) {
      if (s.canvasDataUrl) {
        if (outPng) {
          const b64 = s.canvasDataUrl.replace(/^data:image\/png;base64,/, '');
          fs.writeFileSync(outPng, Buffer.from(b64, 'base64'));
          console.log('canvas ->', outPng);
        }
        delete s.canvasDataUrl;
      }
      console.log(JSON.stringify(s));
    }
    if (errors.length) console.log('PAGE ERRORS:', JSON.stringify(errors, null, 1));

    if (outPng) {
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      const pageOut = outPng.replace(/\.png$/i, '.page.png');
      fs.writeFileSync(pageOut, Buffer.from(shot.data, 'base64'));
      console.log('screenshot ->', pageOut);
    }
  } catch (e) {
    console.error('PROBE FAILED:', e.message);
  } finally {
    try { cdp && cdp.close(); } catch {}
    try { proc.kill(); } catch {}
    await sleep(500);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
    process.exit(0);
  }
})();
