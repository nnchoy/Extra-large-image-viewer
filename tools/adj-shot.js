#!/usr/bin/env node
/**
 * 截图工具：打开图片 + 展开调整面板 + 应用一组参数，输出界面截图。
 * 用法：node tools/adj-shot.js <图片路径> <输出png> [参数JSON]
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

const imgPath = path.resolve(process.argv[2] || 'testdata/big-30000x20000.jpg');
const outPng = path.resolve(process.argv[3] || 'shots/adj/panel.png');
const params = process.argv[4] ? JSON.parse(process.argv[4]) : {};
const PORT = 8731, CDP_PORT = 9346;
const URL = `http://127.0.0.1:${PORT}/?open=${encodeURIComponent(imgPath)}&x=1500&y=1200&zoom=1`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'liv-shot-'));
  const proc = spawn(EDGE, ['--headless=new', `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${profile}`, '--window-size=1600,900', '--hide-scrollbars', '--no-first-run', URL],
    { stdio: 'ignore' });
  let ws;
  try {
    let wsUrl;
    for (let i = 0; i < 60 && !wsUrl; i++) {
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
    for (let i = 0; i < 120; i++) {
      if (await ev(`(()=>{const v=window.__viewer;if(!v)return false;const it=v.world.getItemAt(0);return !!(it&&it.getFullyLoaded()&&it._tilesLoading===0);})()`)) break;
      await sleep(500);
    }
    await sleep(600);
    await ev(`document.getElementById('btnAdjust').click()`);
    await sleep(300);
    for (const [k, v] of Object.entries(params)) {
      await ev(`(()=>{const r=document.querySelector('#adjBody .ap-row[data-key="${k}"]');const i=r.querySelector('input');i.value=${v};i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
      await sleep(200);
    }
    await sleep(900);
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    fs.mkdirSync(path.dirname(outPng), { recursive: true });
    fs.writeFileSync(outPng, Buffer.from(shot.data, 'base64'));
    console.log('截图 ->', outPng);
  } finally {
    try { ws && ws.close(); } catch { /* ignore */ }
    try { proc.kill(); } catch { /* ignore */ }
    await sleep(400);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  process.exit(0);
})().catch((e) => { console.error('出错:', e.message); process.exit(1); });
