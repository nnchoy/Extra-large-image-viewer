#!/usr/bin/env node
/**
 * 多语言（i18n）验证探针：真实浏览器 + CDP，逐项核对界面文案。
 *
 * 用法：node tools/i18n-probe.js [输出目录]
 *
 * 检查内容：
 *   1) 默认语言（跟随浏览器）下静态文案已填充、无 key 泄漏
 *   2) ?lang=en / ?lang=zh 强制切换生效，<html lang> 与 <title> 同步
 *   3) 工具栏下拉框可切换语言，且已打开的图片信息 / 调整面板 / 最近列表随之重画
 *   4) 切换语言不破坏 1:1 像素显示与调整面板滑块状态
 *   5) 两套词条 key 集合完全一致（离线静态校验）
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

const outDir = path.resolve(process.argv[2] || 'shots/i18n');
const imgPath = path.resolve('testdata/big-30000x20000.jpg');
const PORT = 8731, CDP_PORT = 9351;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
const ok = (cond, name, extra) => {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; console.log('  ✗', name, extra !== undefined ? '-> ' + JSON.stringify(extra) : ''); }
};

/* ---------------- 离线：词条 key 集合一致性 ---------------- */
/** 用花括号配对取出某语言词条块的正文（避免正则把语言标记本身当成 key） */
function dictBody(src, lang) {
  const start = src.indexOf(`'${lang}': {`);
  if (start < 0) return '';
  const open = src.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(open + 1, i); }
  }
  return '';
}

function checkDictionaries() {
  console.log('\n[1] 词条完整性（静态校验）');
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'i18n.js'), 'utf8');
  const keysOf = (lang) => new Set([...dictBody(src, lang).matchAll(/^\s*'([^']+)':/gm)].map((m) => m[1]));
  const zh = keysOf('zh-CN'), en = keysOf('en-US');
  const diff = (a, b) => [...a].filter((k) => !b.has(k));
  ok(zh.size > 0 && en.size > 0, '两套词条都能解析', { zh: zh.size, en: en.size });
  ok(diff(zh, en).length === 0, 'zh-CN 没有 en-US 缺失的 key', diff(zh, en));
  ok(diff(en, zh).length === 0, 'en-US 没有 zh-CN 缺失的 key', diff(en, zh));

  // HTML 与 app.js 引用的 key 必须都存在
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const used = new Set();
  for (const m of html.matchAll(/data-i18n(?:-html|-title|-placeholder|-aria)?="([^"]+)"/g)) used.add(m[1]);
  for (const m of app.matchAll(/\bt\('([a-zA-Z0-9_.]+)'/g)) used.add(m[1]);
  for (const m of app.matchAll(/label: '(adj\.[a-zA-Z]+)'/g)) used.add(m[1]);
  for (const m of app.matchAll(/title: '(adj\.[a-zA-Z]+)'/g)) used.add(m[1]);
  const missing = [];
  for (const k of used) {
    if (zh.has(k)) continue;
    if (k.endsWith('.')) {
      // 动态拼接的前缀，例如 t('oc.mode.' + m)：字面量本身不是 key，
      // 改为校验"该前缀下两套语言的词条齐全且数量一致"。
      const zhN = [...zh].filter((x) => x.startsWith(k)).length;
      const enN = [...en].filter((x) => x.startsWith(k)).length;
      if (zhN >= 2 && zhN === enN) continue;
      missing.push(`${k}（动态前缀 zh=${zhN} en=${enN}）`);
      continue;
    }
    missing.push(k);
  }
  ok(missing.length === 0, `代码引用的 ${used.size} 个 key 全部有词条`, missing);

  // 超频（实验性）词条必须齐全：模式 3 个 + 状态 4 个
  const ocKeys = ['oc.mode.off', 'oc.mode.smooth', 'oc.mode.enhance',
    'oc.status.smooth', 'oc.status.enhance', 'oc.status.standby', 'oc.status.compare', 'oc.sel.title'];
  const ocMissing = ocKeys.filter((k) => !zh.has(k) || !en.has(k));
  ok(ocMissing.length === 0, '超频词条两套语言齐全', ocMissing);

  // 英文词条里不应残留中文（漏翻）
  const cjk = [...dictBody(src, 'en-US').matchAll(/[一-鿿]/g)].map((m) => m[0]);
  ok(cjk.length === 0, 'en-US 词条里没有残留中文', cjk.join(''));
}

/* ---------------- 浏览器：真实渲染 ---------------- */
async function withPage(url, fn) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'liv-i18n-'));
  const proc = spawn(EDGE, ['--headless=new', `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${profile}`, '--window-size=1600,900', '--hide-scrollbars', '--no-first-run',
    '--lang=zh-CN', url], { stdio: 'ignore' });
  let ws;
  try {
    let wsUrl;
    for (let i = 0; i < 80 && !wsUrl; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
        const p = list.find((t) => t.type === 'page' && t.url.includes(`:${PORT}`));
        if (p) wsUrl = p.webSocketDebuggerUrl;
      } catch { /* 等浏览器起来 */ }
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
    await send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false });
    return await fn({ ev, shot, send });
  } finally {
    try { ws && ws.close(); } catch { /* ignore */ }
    try { proc.kill(); } catch { /* ignore */ }
    await sleep(400);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

/** 打开图片、等瓦片就绪，并展开调整面板（面板标签是懒构建的） */
async function waitReady(ev, openPanel) {
  for (let i = 0; i < 160; i++) {
    if (await ev(`(()=>{const v=window.__viewer;if(!v)return false;const it=v.world.getItemAt(0);return !!(it&&it.getFullyLoaded()&&it._tilesLoading===0);})()`)) break;
    await sleep(500);
  }
  await sleep(600);
  if (openPanel) {
    await ev(`document.getElementById('btnAdjust').click()`);
    await sleep(350);
  }
}

const base = `http://127.0.0.1:${PORT}/`;
const openArg = `open=${encodeURIComponent(imgPath)}&x=1500&y=1200&zoom=1`;

/* 抓取界面当前文案快照 */
const SNAP = `(() => {
  const g = (id) => { const e = document.getElementById(id); return e ? e.textContent.trim() : null; };
  const title = (id) => { const e = document.getElementById(id); return e ? (e.getAttribute('title') || '') : null; };
  return {
    lang: document.documentElement.lang,
    docTitle: document.title,
    open: g('btnOpen'), openTitle: title('btnOpen'),
    fit: g('btnFit'), adjust: g('btnAdjust'),
    full: g('btnFull'), cache: g('btnCache'), quit: g('btnQuit'),
    welcomeH1: document.querySelector('#welcome h1') ? document.querySelector('#welcome h1').textContent.trim() : null,
    adjTitle: document.querySelector('#adjustPanel .ttl').textContent.trim(),
    adjReset: g('adjReset'), adjCompare: g('adjCompare'),
    loading: g('loadingText'),
    stSize: g('stSize'), stLevel: g('stLevel'),
    kSize: document.querySelector('footer .k').textContent.trim(),
    build: g('stBuildText'),
    adjLabels: [...document.querySelectorAll('#adjBody .ap-row label')].map(e => e.textContent.trim()),
    adjGroups: [...document.querySelectorAll('#adjBody .ap-group')].map(e => e.textContent.trim()),
    selValue: g('langSel') ? document.getElementById('langSel').value : null,
    selOpts: [...document.querySelectorAll('#langSel option')].map(o => o.textContent),
    // 是否还有 i18n key 直接漏到界面上（形如 a.b.c）
    leaked: [...document.querySelectorAll('body *')].map(e => (e.children.length ? '' : e.textContent)).filter(s => /^[a-z]+\.[a-zA-Z.]+$/.test(s.trim()))
  };
})()`;

(async () => {
  checkDictionaries();

  /* ---- 默认语言（浏览器 zh-CN）---- */
  console.log('\n[2] 默认语言（浏览器 zh-CN）');
  await withPage(`${base}?${openArg}`, async ({ ev, shot }) => {
    await waitReady(ev, true);
    const s = await ev(SNAP);
    ok(s.lang === 'zh-CN', '<html lang> 为 zh-CN', s.lang);
    ok(s.docTitle === '超大图片查看器', '标题为中文', s.docTitle);
    ok(s.open === '打开图片', '工具栏按钮已填充中文', s.open);
    ok(s.openTitle === '打开图片 (Ctrl+O)', '悬停提示已填充中文', s.openTitle);
    ok(s.adjLabels.length === 10, '调整面板 10 个滑块标签齐全', s.adjLabels);
    ok(s.adjLabels[0] === '曝光' && s.adjLabels[9] === '色相', '调整面板标签为中文', s.adjLabels);
    ok(s.adjGroups.join('/') === '光线/色彩', '分组标题为中文', s.adjGroups);
    ok(s.leaked.length === 0, '界面上没有泄漏的 i18n key', s.leaked);
    ok(s.selOpts.length === 2 && s.selValue === 'zh-CN', '语言下拉框已生成并选中当前语言', s.selOpts);
    await shot(path.join(outDir, 'zh.png'));
  });

  /* ---- ?lang=en 强制英文 ---- */
  console.log('\n[3] ?lang=en 强制英文');
  await withPage(`${base}?${openArg}&lang=en`, async ({ ev, shot }) => {
    await waitReady(ev, true);
    const s = await ev(SNAP);
    ok(s.lang === 'en-US', '<html lang> 为 en-US', s.lang);
    ok(s.docTitle === 'Extra-large Image Viewer', '标题为英文', s.docTitle);
    ok(s.open === 'Open Image', '工具栏按钮为英文', s.open);
    ok(s.openTitle === 'Open image (Ctrl+O)', '悬停提示为英文', s.openTitle);
    ok(s.adjLabels[0] === 'Exposure' && s.adjLabels[9] === 'Hue', '调整面板标签为英文', s.adjLabels);
    ok(s.adjGroups.join('/') === 'Light/Colour', '分组标题为英文', s.adjGroups);
    ok(/Page 1\//.test(s.stSize) || !/页/.test(s.stSize), '状态栏图片信息为英文', s.stSize);
    ok(!/[一-鿿]/.test([s.open, s.fit, s.adjust, s.full, s.cache, s.quit, s.adjTitle, s.adjReset, s.adjCompare, s.kSize].join('')),
      '可见文案里没有残留中文', [s.open, s.fit, s.adjust, s.full, s.cache, s.quit, s.adjTitle, s.adjReset, s.adjCompare, s.kSize]);
    ok(s.leaked.length === 0, '界面上没有泄漏的 i18n key', s.leaked);
    await shot(path.join(outDir, 'en.png'));
  });

  /* ---- 运行中用下拉框切换：不丢状态 ---- */
  console.log('\n[4] 运行中用下拉框切换语言');
  await withPage(`${base}?${openArg}&lang=zh`, async ({ ev, shot }) => {
    await waitReady(ev);
    const before = await ev(SNAP);
    ok(before.lang === 'zh-CN', '初始为中文', before.lang);

    // 先把两个滑块调离默认值，确认切换语言后数值不丢
    await ev(`document.getElementById('btnAdjust').click()`);
    await sleep(250);
    await ev(`(()=>{for(const [k,v] of [['exposure',60],['saturation',-40]]){const r=document.querySelector('#adjBody .ap-row[data-key="'+k+'"]');const i=r.querySelector('input');i.value=v;i.dispatchEvent(new Event('input',{bubbles:true}));}})()`);
    await sleep(400);
    const st1 = await ev(`(()=>{const o=(k)=>document.querySelector('#adjBody .ap-row[data-key="'+k+'"] output').textContent;return {exp:o('exposure'),sat:o('saturation'),filter:(window.__viewer.drawer.canvas.style.filter||'')};})()`);
    ok(st1.exp === '+1.20 EV' && st1.sat === '-40', '切换前滑块数值已生效', st1);

    // 切到英文
    await ev(`(()=>{const s=document.getElementById('langSel');s.value='en-US';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await sleep(700);
    const after = await ev(SNAP);
    ok(after.lang === 'en-US', '下拉框切换后 <html lang> 变为 en-US', after.lang);
    ok(after.adjLabels[0] === 'Exposure', '调整面板标签即时重画为英文', after.adjLabels);
    ok(after.adjGroups.join('/') === 'Light/Colour', '分组标题即时重画为英文', after.adjGroups);
    ok(after.open === 'Open Image', '工具栏即时重画为英文', after.open);
    ok(/Page|px/.test(after.stSize) && !/页/.test(after.stSize), '状态栏图片信息重画为英文', after.stSize);

    const st2 = await ev(`(()=>{const o=(k)=>document.querySelector('#adjBody .ap-row[data-key="'+k+'"] output').textContent;return {exp:o('exposure'),sat:o('saturation'),filter:(window.__viewer.drawer.canvas.style.filter||'')};})()`);
    ok(st2.exp === st1.exp && st2.sat === st1.sat, '切换语言后滑块数值未丢失', st2);
    ok(st2.filter === st1.filter && /livAdjFilter/.test(st2.filter), '切换语言后调整滤镜仍然挂载', st2.filter);

    // 切回中文
    await ev(`(()=>{const s=document.getElementById('langSel');s.value='zh-CN';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await sleep(600);
    const back = await ev(SNAP);
    ok(back.lang === 'zh-CN' && back.adjLabels[0] === '曝光', '可切回中文', back.adjLabels);

    // 选择被记住
    const stored = await ev(`(()=>{try{return localStorage.getItem('liv.lang');}catch(e){return 'ERR';}})()`);
    ok(stored === 'zh-CN', '语言选择已写入 localStorage', stored);
    await shot(path.join(outDir, 'switched.png'));
  });

  /* ---- 英文环境下 1:1 像素无损回归 ---- */
  console.log('\n[5] 英文环境下的 1:1 像素显示');
  await withPage(`${base}?${openArg}&lang=en`, async ({ ev, shot }) => {
    await waitReady(ev);
    const d = await ev(`(()=>{const v=window.__viewer;const c=v.drawer.canvas.tagName==='CANVAS'?v.drawer.canvas:v.drawer.canvas.querySelector('canvas');return {filter:c.style.filter||'', smoothing:v.drawer._imageSmoothingEnabled};})()`);
    ok(d.filter === '', '默认参数下滤镜未挂载（不影响无损显示）', d.filter);
    ok(d.smoothing === false, '1:1 时插值平滑已关闭', d.smoothing);
    await shot(path.join(outDir, 'en-1to1.png'));
  });

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('出错:', e.message); process.exit(1); });
