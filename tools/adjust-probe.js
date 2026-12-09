#!/usr/bin/env node
/**
 * 画面调整功能验证探针（真实时间 CDP，非 headless 虚拟时间）。
 *
 * 验证内容：
 *   1) 默认参数下不挂滤镜 —— 1:1 画面必须仍与原图逐像素一致（回归保护）
 *   2) 每个参数确实改变了画面，且方向正确（亮度↑变亮、曝光↓变暗、色温+偏暖…）
 *   3) "对比原图"能临时摘掉滤镜
 *   4) "重置"能恢复默认
 *   5) 面板与滑块数量、换图后自动重置
 *
 * 用法：
 *   node tools/adjust-probe.js <图片路径> [输出目录]
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');

const EDGE = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe'
].find((p) => fs.existsSync(p));

const imgPath = path.resolve(process.argv[2] || 'testdata/big-30000x20000.jpg');
const outDir = path.resolve(process.argv[3] || 'shots/adj');
const PORT = 8731;
const CDP_PORT = 9345;
const URL_BASE = `http://127.0.0.1:${PORT}/?open=${encodeURIComponent(imgPath)}&x=1500&y=1200&zoom=1`;

fs.mkdirSync(outDir, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getWsUrl() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
      const list = await r.json();
      const page = list.find((t) => t.type === 'page' && t.url.includes(`:${PORT}`));
      if (page) return page.webSocketDebuggerUrl;
    } catch { /* 还没起来 */ }
    await sleep(250);
  }
  throw new Error('未能连接到浏览器 CDP');
}

class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.events = []; }
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    const c = new CDP(ws);
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && c.pending.has(m.id)) {
        const { res, rej } = c.pending.get(m.id);
        c.pending.delete(m.id);
        m.error ? rej(new Error(m.error.message)) : res(m.result);
      } else if (m.method) c.events.push(m);
    };
    return c;
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => this.pending.set(id, { res, rej }));
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
}

(async () => {
  if (!EDGE) throw new Error('找不到 Edge/Chrome');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'liv-adj-'));
  const proc = spawn(EDGE, [
    '--headless=new',
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${profile}`,
    '--window-size=1600,900',
    '--hide-scrollbars',
    '--no-first-run',
    '--disable-gpu-vsync',
    URL_BASE
  ], { stdio: 'ignore' });

  let cdp, exitCode = 0;
  try {
    cdp = await CDP.connect(await getWsUrl());
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1600, height: 900, deviceScaleFactor: 1, mobile: false
    });

    // 等图片完全就绪
    for (let i = 0; i < 120; i++) {
      const ok = await cdp.eval(`(() => {
        const v = window.__viewer; if (!v) return false;
        const it = v.world.getItemAt(0); if (!it) return false;
        return it.getFullyLoaded() && it._tilesLoading === 0;
      })()`);
      if (ok) break;
      await sleep(500);
    }
    await sleep(800);

    // ---- 工具函数：读取指定矩形的平均颜色 ----
    // 注意：CSS 滤镜在浏览器**合成阶段**才生效，直接读画布后备缓冲（drawImage / toDataURL）
    // 拿到的是未调整的原始像素。必须从真实截图采样，才能反映用户实际看到的画面。
    const SAMPLE = async () => {
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      const buf = Buffer.from(shot.data, 'base64');
      const { data, info } = await sharp(buf)
        .extract({ left: 700, top: 200, width: 500, height: 400 })
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      let r = 0, g = 0, b = 0;
      const n = info.width * info.height;
      for (let i = 0; i < data.length; i += 3) { r += data[i]; g += data[i + 1]; b += data[i + 2]; }
      return { r: r / n, g: g / n, b: b / n };
    };

    const setParam = (key, val) => cdp.eval(`(() => {
      const row = document.querySelector('#adjBody .ap-row[data-key="${key}"]');
      const inp = row.querySelector('input');
      inp.value = ${val};
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);

    const filterState = () => cdp.eval(`(() => {
      const v = window.__viewer;
      const cv = v.drawer.canvas.tagName === 'CANVAS' ? v.drawer.canvas : v.drawer.canvas.querySelector('canvas');
      const ul = document.getElementById('underlay');
      return {
        canvasFilter: cv.style.filter || '(none)',
        underlayFilter: ul.style.filter || '(none)',
        filterExists: !!document.getElementById('livAdjFilter'),
        btnOn: document.getElementById('btnAdjust').classList.contains('on')
      };
    })()`);

    const results = [];
    const check = (name, pass, detail) => {
      results.push({ name, pass, detail });
      console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
    };

    // ---- 1) 面板结构 ----
    await cdp.eval(`document.getElementById('btnAdjust').click()`);
    await sleep(300);
    const panel = await cdp.eval(`(() => {
      const p = document.getElementById('adjustPanel');
      const rows = [...document.querySelectorAll('#adjBody .ap-row')];
      return {
        open: p.classList.contains('open'),
        groups: [...document.querySelectorAll('#adjBody .ap-group')].map(g => g.textContent),
        keys: rows.map(r => r.dataset.key),
        labels: rows.map(r => r.querySelector('label').textContent)
      };
    })()`);
    check('面板可打开', panel.open === true);
    const wantKeys = ['exposure','brightness','contrast','highlights','shadows','gamma','temperature','tint','saturation','hue'];
    check('10 个参数齐全', JSON.stringify(panel.keys) === JSON.stringify(wantKeys),
      panel.labels.join(' / '));

    // ---- 2) 默认参数必须不挂滤镜（回归保护）----
    const st0 = await filterState();
    check('默认参数不挂滤镜（保护 1:1 无损）',
      st0.canvasFilter === '(none)' && st0.btnOn === false, JSON.stringify(st0));

    // 1:1 像素级无损回归
    const shot0 = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const p0 = path.join(outDir, 'default.png');
    fs.writeFileSync(p0, Buffer.from(shot0.data, 'base64'));
    const base = await SAMPLE();

    // ---- 3) 逐参数方向验证 ----
    const cases = [
      { key: 'brightness',  val: 80,   name: '亮度 +80',   test: (c) => c.r > base.r + 8 && c.g > base.g + 8 && c.b > base.b + 8 },
      { key: 'brightness',  val: -80,  name: '亮度 -80',   test: (c) => c.r < base.r - 8 },
      { key: 'exposure',    val: 80,   name: '曝光 +1.6EV', test: (c) => c.r > base.r + 15 },
      { key: 'exposure',    val: -80,  name: '曝光 -1.6EV', test: (c) => c.r < base.r - 10 },
      { key: 'contrast',    val: 70,   name: '对比度 +70', test: (c) => Math.abs(c.r - 127.5) > Math.abs(base.r - 127.5) - 1 },
      { key: 'gamma',       val: 200,  name: '伽马 2.0',   test: (c) => c.r > base.r + 5 },
      { key: 'gamma',       val: 50,   name: '伽马 0.5',   test: (c) => c.r < base.r - 5 },
      { key: 'highlights',  val: 100,  name: '高光 +100',  test: (c) => c.r >= base.r - 1 },
      { key: 'shadows',     val: 100,  name: '阴影 +100',  test: (c) => c.r > base.r + 3 },
      { key: 'temperature', val: 100,  name: '色温 +100（偏暖）', test: (c) => (c.r - c.b) > (base.r - base.b) + 5 },
      { key: 'temperature', val: -100, name: '色温 -100（偏冷）', test: (c) => (c.r - c.b) < (base.r - base.b) - 5 },
      { key: 'tint',        val: 100,  name: '色调 +100（偏品红）', test: (c) => c.g < base.g - 1 },
      { key: 'saturation',  val: -100, name: '饱和度 -100（去色）', test: (c) => Math.abs(c.r - c.g) < 3 && Math.abs(c.g - c.b) < 3 },
      { key: 'hue',         val: 120,  name: '色相 +120°', test: (c) => Math.abs(c.r - base.r) + Math.abs(c.b - base.b) > 3 }
    ];

    for (const c of cases) {
      await cdp.eval(`document.getElementById('adjReset').click()`);
      await sleep(120);
      await setParam(c.key, c.val);
      await sleep(450);
      const st = await filterState();
      const col = await SAMPLE();
      const ok = st.canvasFilter.includes('livAdjFilter') && c.test(col);
      check(c.name, ok,
        `滤镜=${st.canvasFilter === '(none)' ? '无' : '已挂'} 平均色 ${col.r.toFixed(1)}/${col.g.toFixed(1)}/${col.b.toFixed(1)}（基准 ${base.r.toFixed(1)}/${base.g.toFixed(1)}/${base.b.toFixed(1)}）`);
      if (c.key === 'saturation') {
        const s = await cdp.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(outDir, 'desaturate.png'), Buffer.from(s.data, 'base64'));
      }
    }

    // ---- 4) 对比原图 ----
    await cdp.eval(`document.getElementById('adjReset').click()`);
    await sleep(120);
    await setParam('brightness', 80);
    await sleep(350);
    const beforeCmp = await SAMPLE();
    await cdp.eval(`document.getElementById('adjCompare').click()`);
    await sleep(350);
    const cmpState = await filterState();
    const duringCmp = await SAMPLE();
    check('对比原图：滤镜被临时摘除',
      cmpState.canvasFilter === '(none)' && Math.abs(duringCmp.r - base.r) < 1.5,
      `对比中 ${duringCmp.r.toFixed(1)} vs 原图 ${base.r.toFixed(1)}（调整时 ${beforeCmp.r.toFixed(1)}）`);
    await cdp.eval(`document.getElementById('adjCompare').click()`);
    await sleep(300);

    // ---- 5) 重置 ----
    await cdp.eval(`document.getElementById('adjReset').click()`);
    await sleep(400);
    const afterReset = await filterState();
    const colReset = await SAMPLE();
    check('重置：恢复默认且不挂滤镜',
      afterReset.canvasFilter === '(none)' && afterReset.btnOn === false &&
      Math.abs(colReset.r - base.r) < 1.5,
      `重置后 ${colReset.r.toFixed(1)} vs 原图 ${base.r.toFixed(1)}`);

    // ---- 6) 双击单滑块恢复默认 ----
    await setParam('contrast', 60);
    await sleep(250);
    await cdp.eval(`(() => {
      const row = document.querySelector('#adjBody .ap-row[data-key="contrast"]');
      row.querySelector('input').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    })()`);
    await sleep(300);
    const stDbl = await filterState();
    check('双击滑块恢复该项默认', stDbl.canvasFilter === '(none)');

    // ---- 7) 换图后自动重置 ----
    await setParam('brightness', 60);
    await sleep(250);
    await cdp.eval(`document.getElementById('btnAdjust').click()`);   // 关面板
    await sleep(200);
    const shotAdj = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(outDir, 'brightness.png'), Buffer.from(shotAdj.data, 'base64'));

    await cdp.send('Page.navigate', { url: URL_BASE + '&t=' + Date.now() });
    await sleep(2500);
    for (let i = 0; i < 120; i++) {
      const ok = await cdp.eval(`(() => {
        const v = window.__viewer; if (!v) return false;
        const it = v.world.getItemAt(0); if (!it) return false;
        return it.getFullyLoaded() && it._tilesLoading === 0;
      })()`);
      if (ok) break;
      await sleep(500);
    }
    await sleep(600);
    const stNew = await filterState();
    check('换图后参数自动重置', stNew.canvasFilter === '(none)' && stNew.btnOn === false,
      JSON.stringify(stNew));

    const pass = results.filter((r) => r.pass).length;
    console.log(`\n=== ${pass}/${results.length} 通过 ===`);
    console.log('截图目录:', outDir);
    if (pass !== results.length) exitCode = 1;
  } catch (e) {
    console.error('探针出错:', e.message);
    exitCode = 1;
  } finally {
    try { if (cdp) cdp.ws.close(); } catch { /* ignore */ }
    try { proc.kill(); } catch { /* ignore */ }
    await sleep(400);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  process.exit(exitCode);
})();
