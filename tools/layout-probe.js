#!/usr/bin/env node
/**
 * 布局自适应探针：在多种屏幕尺寸/宽高比下实测界面是否溢出、被裁或互相遮挡。
 *
 * 用法：node tools/layout-probe.js [输出目录]
 *
 * 覆盖的显示模式：
 *   1920x1080  16:9 标准
 *   2560x1080  21:9 带鱼屏
 *   3440x1440  21:9 带鱼屏（高分辨率）
 *   5120x1440  32:9 超宽屏
 *   1280x800   16:10 小屏
 *   1024x768   4:3 老屏 / 小窗口
 *   1080x1920  竖屏
 *
 * 每种尺寸检查：
 *   - 顶栏按钮是否全部可见（不被裁、不溢出到窗口外）
 *   - 状态栏各字段是否可见（换行后是否被 overflow:hidden 裁掉）
 *   - 调整面板是否完整落在窗口内、是否遮住过多画面
 *   - 导航缩略图是否完整可见
 *   - 欢迎页卡片是否完整可见
 *   - 画布容器是否仍为整数像素（1:1 无损的前提）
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

const outDir = path.resolve(process.argv[2] || 'shots/layout');
const imgPath = path.resolve('testdata/big-30000x20000.jpg');
const PORT = 8731, CDP_PORT = 9361;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SIZES = [
  { name: '1920x1080-16:9', w: 1920, h: 1080 },
  { name: '2560x1080-21:9', w: 2560, h: 1080 },
  { name: '3440x1440-21:9', w: 3440, h: 1440 },
  { name: '5120x1440-32:9', w: 5120, h: 1440 },
  { name: '1280x800-16:10', w: 1280, h: 800 },
  { name: '1024x768-4:3', w: 1024, h: 768 },
  { name: '800x600-小窗', w: 800, h: 600 },
  { name: '640x480-极窄', w: 640, h: 480 },
  { name: '1080x1920-竖屏', w: 1080, h: 1920 }
];

let pass = 0, fail = 0;
const problems = [];
const ok = (cond, name, extra) => {
  if (cond) { pass++; }
  else { fail++; problems.push(name + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : '')); console.log('    ✗', name, extra !== undefined ? JSON.stringify(extra) : ''); }
};

/* 在页面里执行的度量脚本 */
const MEASURE = `(() => {
  const W = window.innerWidth, H = window.innerHeight;
  const r = (el) => { const b = el.getBoundingClientRect(); return { l: Math.round(b.left), t: Math.round(b.top), r: Math.round(b.right), b: Math.round(b.bottom), w: Math.round(b.width), h: Math.round(b.height) }; };
  const visible = (el) => { const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0 && b.right > 0 && b.bottom > 0 && b.left < W && b.top < H; };

  // 顶栏：每个可点元素是否完整落在窗口内
  const hdr = document.querySelector('header');
  const hdrBox = r(hdr);
  const hdrBtns = [...hdr.querySelectorAll('button, select')].filter(visible);
  const hdrClipped = hdrBtns.filter(el => { const b = el.getBoundingClientRect(); return b.right > W + 0.5 || b.left < -0.5; })
                           .map(el => el.id || el.textContent.trim());
  const hdrScroll = hdr.scrollWidth - hdr.clientWidth;

  // 状态栏：字段是否被 overflow:hidden 裁掉（换行到第二行的会被裁）
  const ftr = document.querySelector('footer');
  const ftrBox = r(ftr);
  const ftrItems = [...ftr.querySelectorAll('span.k, span.v, .pill')].filter(visible);
  const ftrClipped = ftrItems.filter(el => { const b = el.getBoundingClientRect(); return b.bottom > ftrBox.b + 0.5 || b.top < ftrBox.t - 0.5; })
                            .map(el => el.textContent.trim() || el.id || el.className);

  // 调整面板
  const panel = document.getElementById('adjustPanel');
  const panelOpen = panel.classList.contains('open');
  const pb = panelOpen ? r(panel) : null;
  const panelOut = pb ? (pb.r > W + 0.5 || pb.b > H + 0.5 || pb.l < -0.5 || pb.t < -0.5) : false;
  const panelRows = [...document.querySelectorAll('#adjBody .ap-row')].map(row => {
    const lb = row.querySelector('label').getBoundingClientRect();
    const ob = row.querySelector('output').getBoundingClientRect();
    const ib = row.querySelector('input').getBoundingClientRect();
    return { label: row.querySelector('label').textContent.trim(),
             overlap: lb.right > ib.left + 0.5 || ob.left < ib.right - 0.5 };
  });
  const rowsOverlapping = panelRows.filter(x => x.overlap).map(x => x.label);

  // 导航缩略图
  const nav = window.__viewer && window.__viewer.navigator;
  const navEl = nav && nav.element;
  const nb = navEl ? r(navEl) : null;
  const navOut = nb ? (nb.r > W + 0.5 || nb.b > H + 0.5 || nb.l < -0.5 || nb.t < -0.5) : false;

  // 画布整数像素
  const vw = document.getElementById('viewer');
  const vbox = r(vw);
  const intCanvas = Number.isInteger(vw.clientWidth) && Number.isInteger(vw.clientHeight) &&
                    Math.abs(vbox.w - vw.clientWidth) < 0.01 && Math.abs(vbox.h - vw.clientHeight) < 0.01;

  return {
    W, H, hdrBox, hdrCount: hdrBtns.length, hdrClipped, hdrScroll,
    ftrBox, ftrCount: ftrItems.length, ftrClipped,
    panelOpen, pb, panelOut, rowsOverlapping,
    nb, navOut,
    vbox, intCanvas,
    // 面板占画面比例（打开时）
    panelRatio: pb ? (pb.w * pb.h) / (W * H) : 0
  };
})()`;

/* 欢迎页度量 */
const MEASURE_WELCOME = `(() => {
  const W = window.innerWidth, H = window.innerHeight;
  const wl = document.getElementById('welcome');
  if (!wl || wl.style.display === 'none') return null;
  const card = wl.querySelector('.card');
  const cb = card.getBoundingClientRect();
  const clipped = cb.right > W + 0.5 || cb.bottom > H + 0.5 || cb.left < -0.5 || cb.top < -0.5;
  const scrollable = card.scrollHeight > card.clientHeight + 1;
  // 快捷键提示行是否溢出卡片
  const keys = card.querySelector('.keys');
  const kb = keys.getBoundingClientRect();
  const keysOverflow = kb.right > cb.right + 0.5;
  return { cardW: Math.round(cb.width), cardH: Math.round(cb.height), clipped, scrollable, keysOverflow };
})()`;

(async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'liv-layout-'));
  const url = `http://127.0.0.1:${PORT}/`;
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
    if (!wsUrl) throw new Error('浏览器未能连接');
    ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    let id = 0; const pend = new Map();
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pend.has(m.id)) {
        const p = pend.get(m.id); pend.delete(m.id);
        m.error ? p.rej(new Error(m.error.message)) : p.res(m.result);
      }
    };
    const send = (method, pr = {}) => new Promise((res, rej) => {
      const i = ++id; pend.set(i, { res, rej });
      ws.send(JSON.stringify({ id: i, method, params: pr }));
    });
    const ev = async (e) => {
      const r = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    };
    const shot = async (file) => {
      const s = await send('Page.captureScreenshot', { format: 'png' });
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.from(s.data, 'base64'));
    };
    await send('Page.enable'); await send('Runtime.enable');

    /* ---------- 第一部分：欢迎页（未打开图片）---------- */
    console.log('\n[1] 欢迎页');
    for (const s of SIZES) {
      await send('Emulation.setDeviceMetricsOverride', { width: s.w, height: s.h, deviceScaleFactor: 1, mobile: false });
      await sleep(450);
      const m = await ev(MEASURE_WELCOME);
      console.log(`  ${s.name}`);
      if (!m) { ok(false, `${s.name} 欢迎页未显示`); continue; }
      ok(!m.clipped, `${s.name} 欢迎卡片完整落在窗口内`, m);
      ok(!m.keysOverflow, `${s.name} 快捷键提示未溢出卡片`, m);
      console.log(`    卡片 ${m.cardW}x${m.cardH}${m.scrollable ? '（内部可滚动）' : ''}`);
      await shot(path.join(outDir, `welcome-${s.name}.png`));
    }

    /* ---------- 第二部分：打开图片 + 展开调整面板 ---------- */
    console.log('\n[2] 查看器（含调整面板展开）');
    await send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false });
    await ev(`location.href = ${JSON.stringify(url + '?open=' + encodeURIComponent(imgPath) + '&x=1500&y=1200&zoom=1')}`);
    await sleep(1500);
    for (let i = 0; i < 160; i++) {
      if (await ev(`(()=>{const v=window.__viewer;if(!v)return false;const it=v.world.getItemAt(0);return !!(it&&it.getFullyLoaded()&&it._tilesLoading===0);})()`)) break;
      await sleep(500);
    }
    await ev(`document.getElementById('btnAdjust').click()`);
    await sleep(400);

    for (const s of SIZES) {
      await send('Emulation.setDeviceMetricsOverride', { width: s.w, height: s.h, deviceScaleFactor: 1, mobile: false });
      await sleep(900);
      // 触发 resize 后 OSD 需要重新计算
      await ev(`(()=>{try{window.__viewer.viewport.resize();}catch(e){}})()`);
      await sleep(500);
      // 窄屏下 app.js 会自动收起面板（遮挡过大），这里强制展开以测量面板本身
      await ev(`(()=>{const p=document.getElementById('adjustPanel');if(!p.classList.contains('open'))p.classList.add('open');})()`);
      await sleep(250);
      const m = await ev(MEASURE);
      console.log(`  ${s.name}  顶栏${m.hdrCount}个控件 面板占比${(m.panelRatio * 100).toFixed(1)}%`);

      ok(m.hdrClipped.length === 0, `${s.name} 顶栏控件全部在窗口内`, m.hdrClipped);
      ok(m.hdrScroll <= 0, `${s.name} 顶栏无横向溢出`, { scroll: m.hdrScroll });
      ok(m.ftrClipped.length === 0, `${s.name} 状态栏字段未被裁切`, m.ftrClipped);
      ok(!m.panelOut, `${s.name} 调整面板完整在窗口内`, m.pb);
      ok(m.rowsOverlapping.length === 0, `${s.name} 调整面板标签/滑块/数值无重叠`, m.rowsOverlapping);
      ok(!m.navOut, `${s.name} 导航缩略图完整可见`, m.nb);
      ok(m.intCanvas, `${s.name} 画布保持整数像素`, m.vbox);
      if (m.panelRatio > 0.25) {
        console.log(`    ⚠ 调整面板占画面 ${(m.panelRatio * 100).toFixed(1)}%，偏大`);
      }
      await shot(path.join(outDir, `viewer-${s.name}.png`));
    }

    /* ---------- 第三部分：窄屏自动收起面板 ---------- */
    console.log('\n[3] 窄屏自动收起调整面板');
    await send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(700);
    await ev(`(()=>{const p=document.getElementById('adjustPanel');if(!p.classList.contains('open'))document.getElementById('btnAdjust').click();})()`);
    await sleep(300);
    const openWide = await ev(`document.getElementById('adjustPanel').classList.contains('open')`);
    ok(openWide, '宽屏下调整面板保持展开', openWide);
    await send('Emulation.setDeviceMetricsOverride', { width: 640, height: 480, deviceScaleFactor: 1, mobile: false });
    await sleep(1200);
    const openNarrow = await ev(`document.getElementById('adjustPanel').classList.contains('open')`);
    ok(!openNarrow, '缩到 640x480 后调整面板自动收起（遮挡过大）', openNarrow);
    await send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(900);
    // 回到宽屏后仍可手动展开
    await ev(`document.getElementById('btnAdjust').click()`);
    await sleep(300);
    const reopened = await ev(`document.getElementById('adjustPanel').classList.contains('open')`);
    ok(reopened, '回到宽屏后可手动重新展开', reopened);

    console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
    if (fail) {
      console.log('\n问题清单：');
      for (const p of problems) console.log('  -', p);
    }
  } finally {
    try { ws && ws.close(); } catch { /* ignore */ }
    try { proc.kill(); } catch { /* ignore */ }
    await sleep(400);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('出错:', e.message); process.exit(1); });
