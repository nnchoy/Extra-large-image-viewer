#!/usr/bin/env node
/**
 * 导航缩略图定位诊断：确认窗口尺寸变化后 navigator 是否重新定位。
 * 用法：node tools/nav-diag.js
 */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EDGE = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe'
].find((p) => fs.existsSync(p));

const imgPath = path.resolve('testdata/big-30000x20000.jpg');
const PORT = 8731, CDP_PORT = 9362;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const NAV = `(() => {
  const v = window.__viewer;
  const nav = v && v.navigator;
  const el = nav && nav.element;
  const b = el ? el.getBoundingClientRect() : null;
  const vb = document.getElementById('viewer').getBoundingClientRect();
  return {
    win: { w: window.innerWidth, h: window.innerHeight },
    viewer: { w: Math.round(vb.width), h: Math.round(vb.height), l: Math.round(vb.left), t: Math.round(vb.top) },
    nav: b ? { l: Math.round(b.left), t: Math.round(b.top), r: Math.round(b.right), b: Math.round(b.bottom), w: Math.round(b.width), h: Math.round(b.height) } : null,
    navSize: v && v.navigator ? { w: v.navigator.width, h: v.navigator.height } : null,
    outOfWindow: b ? (b.right > window.innerWidth + 0.5 || b.bottom > window.innerHeight + 0.5) : null
  };
})()`;

(async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'liv-nav-'));
  const url = `http://127.0.0.1:${PORT}/?open=${encodeURIComponent(imgPath)}&x=1500&y=1200&zoom=1`;
  const proc = spawn(EDGE, ['--headless=new', `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${profile}`, '--hide-scrollbars', '--no-first-run', '--lang=zh-CN', url], { stdio: 'ignore' });
  let ws;
  try {
    let wsUrl;
    for (let i = 0; i < 80 && !wsUrl; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
        const p = list.find((t) => t.type === 'page' && t.url.includes(`:${PORT}`));
        if (p) wsUrl = p.webSocketDebuggerUrl;
      } catch { /* 等 */ }
      if (!wsUrl) await sleep(250);
    }
    ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    let id = 0; const pend = new Map();
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pend.has(m.id)) { const p = pend.get(m.id); pend.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); }
    };
    const send = (method, pr = {}) => new Promise((res, rej) => { const i = ++id; pend.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params: pr })); });
    const ev = async (e) => {
      const r = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    };
    await send('Page.enable'); await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false });
    for (let i = 0; i < 160; i++) {
      if (await ev(`(()=>{const v=window.__viewer;if(!v)return false;const it=v.world.getItemAt(0);return !!(it&&it.getFullyLoaded()&&it._tilesLoading===0);})()`)) break;
      await sleep(500);
    }
    await sleep(800);

    const steps = [
      { w: 1600, h: 900, label: '基准 1600x900' },
      { w: 1280, h: 800, label: '缩到 1280x800' },
      { w: 1024, h: 768, label: '缩到 1024x768' },
      { w: 800, h: 600, label: '缩到 800x600' },
      { w: 640, h: 480, label: '缩到 640x480' },
      { w: 1080, h: 1920, label: '竖屏 1080x1920' },
      { w: 3440, h: 1440, label: '带鱼屏 3440x1440' },
      { w: 5120, h: 1440, label: '超宽 5120x1440' },
      { w: 1600, h: 900, label: '回到 1600x900' }
    ];

    for (const s of steps) {
      await send('Emulation.setDeviceMetricsOverride', { width: s.w, height: s.h, deviceScaleFactor: 1, mobile: false });
      await sleep(1200);
      const before = await ev(NAV);
      // 显式触发 resize 后再看
      await ev(`(()=>{try{window.__viewer.viewport.resize();}catch(e){}window.dispatchEvent(new Event('resize'));})()`);
      await sleep(1200);
      const after = await ev(NAV);
      console.log(`\n${s.label}`);
      console.log('  窗口', JSON.stringify(after.win), '| viewer', JSON.stringify(after.viewer));
      console.log('  nav(自动)', JSON.stringify(before.nav), before.outOfWindow ? '❌ 出界' : '✔');
      console.log('  nav(触发resize后)', JSON.stringify(after.nav), after.outOfWindow ? '❌ 出界' : '✔');
      if (after.nav) {
        const expR = after.viewer.l + after.viewer.w, expB = after.viewer.t + after.viewer.h;
        console.log('  期望右下角', expR, expB, '| 实际', after.nav.r, after.nav.b,
          (after.nav.r === expR && after.nav.b === expB) ? '✔ 贴右下角' : '❌ 未贴右下角');
      }
    }
  } finally {
    try { ws && ws.close(); } catch { /* ignore */ }
    try { proc.kill(); } catch { /* ignore */ }
    await sleep(400);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  process.exit(0);
})().catch((e) => { console.error('出错:', e.message); process.exit(1); });
