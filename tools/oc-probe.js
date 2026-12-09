#!/usr/bin/env node
/**
 * 超频（实验性）功能验证探针。
 *
 * 验证内容：
 *   1) 默认关闭：无超频滤镜、状态栏隐藏、下拉框为 off
 *   2) 只在超过 1:1 时生效：1:1 / 缩小状态下任何模式都不挂滤镜、不改插值
 *   3) 平滑：超过 1:1 后打开插值，但不挂 SVG 滤镜
 *   4) 显示增强：平滑 + 挂载 livOcFilter（核矩阵正确、只挂一份）
 *   5) 导航缩略图不挂超频滤镜
 *   6) 按住空格（对比原图）时滤镜被摘除，松开后恢复
 *   7) 调整滤镜与超频滤镜共存，且重置调整不影响超频
 *   8) 选择记在 localStorage，重新加载后保持
 *   9) 关闭后 1:1 画面逐像素无损（回归保护）
 *  10) 同缩放下：平滑确实改变画面、显示增强确实更锐
 *
 * 用法：
 *   node tools/oc-probe.js <图片路径> [输出目录]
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

const imgPath = path.resolve(process.argv[2] || 'testdata/oc-test-12000x8000.jpg');
const outDir = path.resolve(process.argv[3] || 'shots/oc');
const PORT = 8731;
const CDP_PORT = 9371;
const URL_BASE = `http://127.0.0.1:${PORT}/?open=${encodeURIComponent(imgPath)}&x=1500&y=1200&zoom=1`;

// 画面采样区（避开顶栏、状态栏、右侧面板与左下导航器）
const AREA = { left: 700, top: 200, width: 500, height: 400 };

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
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); }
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
      }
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

/** 画面区灰度拉普拉斯能量，作为"锐度"指标（越大越锐） */
async function sharpness(buf) {
  const { data, info } = await sharp(buf)
    .extract(AREA).removeAlpha().greyscale().raw()
    .toBuffer({ resolveWithObject: true });
  const w = info.width, h = info.height;
  let e = 0, n = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const lap = 4 * data[i] - data[i - 1] - data[i + 1] - data[i - w] - data[i + w];
      e += Math.abs(lap); n++;
    }
  }
  return e / n;
}

async function diffStats(bufA, bufB) {
  const a = await sharp(bufA).extract(AREA).removeAlpha().raw().toBuffer();
  const b = await sharp(bufB).extract(AREA).removeAlpha().raw().toBuffer();
  const n = Math.min(a.length, b.length);
  let sum = 0, max = 0;
  for (let i = 0; i < n; i++) { const d = Math.abs(a[i] - b[i]); sum += d; if (d > max) max = d; }
  return { meanAbs: sum / n, max };
}

(async () => {
  if (!EDGE) throw new Error('找不到 Edge/Chrome');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'liv-oc-'));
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
  const results = [];
  const check = (name, pass, detail) => {
    results.push({ name, pass });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
  };

  try {
    cdp = await CDP.connect(await getWsUrl());
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false });

    const waitReady = async () => {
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
    };
    await waitReady();

    const state = () => cdp.eval(`(() => {
      const v = window.__viewer;
      const d = v.drawer;
      const nd = v.navigator && v.navigator.drawer;
      const ul = document.getElementById('underlay');
      const OC = /url\\(["']?#livOcFilter["']?\\)/g;
      const ADJ = /url\\(["']?#livAdjFilter["']?\\)/g;
      const count = (s, re) => ((s || '').match(re) || []).length;
      const mainF = (d && d.canvas && d.canvas.style.filter) || '';
      const navF = (nd && nd.canvas && nd.canvas.style.filter) || '';
      const ulF = (ul && ul.style.filter) || '';
      const st = document.getElementById('stOc');
      return {
        zoom: v.viewport.viewportToImageZoom(v.viewport.getZoom()),
        // OSD 6 的 drawer 可能是 WebGL 实现：插值开关只体现在内部状态上
        //（WebGL 走纹理过滤，2D 输出 context 的 imageSmoothingEnabled 不代表画面插值）
        smoothed: d ? !!d._imageSmoothingEnabled : null,
        drawerKind: d && d._gl ? 'webgl' : 'canvas',
        ocMain: count(mainF, OC),
        ocNav: count(navF, OC),
        ocUnderlay: count(ulF, OC),
        adjMain: count(mainF, ADJ),
        filterExists: !!document.getElementById('livOcFilter'),
        kernel: document.getElementById('ocSharp') ? document.getElementById('ocSharp').getAttribute('kernelMatrix') : null,
        divisor: document.getElementById('ocSharp') ? document.getElementById('ocSharp').getAttribute('divisor') : null,
        edgeMode: document.getElementById('ocSharp') ? document.getElementById('ocSharp').getAttribute('edgeMode') : null,
        sel: (document.getElementById('ocSel') || {}).value || null,
        selOptions: [...document.querySelectorAll('#ocSel option')].map(o => o.value),
        stored: (() => { try { return localStorage.getItem('liv.oc'); } catch { return null; } })(),
        stDisplay: st ? st.style.display : null,
        stText: (document.getElementById('stOcText') || {}).textContent || null,
        stHasDot: !!(st && st.querySelector('.dot')),
        stHasTextBox: !!document.getElementById('stOcText')
      };
    })()`);

    const setZoom = (z) => cdp.eval(`(() => {
      const v = window.__viewer;
      v.viewport.zoomTo(v.viewport.imageToViewportZoom(${z}), null, true);
      v.viewport.applyConstraints(true);
      return true;
    })()`);
    const setMode = (m) => cdp.eval(`(() => {
      const s = document.getElementById('ocSel');
      s.value = '${m}';
      s.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    const shot = async (name) => {
      const s = await cdp.send('Page.captureScreenshot', { format: 'png' });
      const buf = Buffer.from(s.data, 'base64');
      if (name) fs.writeFileSync(path.join(outDir, name), buf);
      return buf;
    };

    // ---- 1) 默认状态 ----
    const s0 = await state();
    check('默认模式为关闭', s0.sel === 'off' && s0.stored === null, `sel=${s0.sel} stored=${s0.stored}`);
    check('下拉框含 3 个模式', JSON.stringify(s0.selOptions) === JSON.stringify(['off', 'smooth', 'enhance']), s0.selOptions.join('/'));
    check('关闭时不挂超频滤镜', s0.ocMain === 0 && s0.ocUnderlay === 0 && s0.filterExists === false);
    check('关闭时状态栏隐藏', s0.stDisplay === 'none');
    check('1:1 时不插值（真实像素）', s0.zoom > 0.99 && s0.zoom < 1.01 && s0.smoothed === false,
      `zoom=${s0.zoom.toFixed(3)} smoothed=${s0.smoothed} drawer=${s0.drawerKind}`);

    const baseShot = await shot('off-1to1.png');

    // ---- 2) 1:1 下切到 enhance 也不得生效 ----
    await setMode('enhance'); await sleep(400);
    const s1 = await state();
    check('1:1 下"显示增强"不生效（不挂滤镜、不插值）',
      s1.zoom < 1.0001 && s1.ocMain === 0 && s1.smoothed === false,
      `zoom=${s1.zoom.toFixed(3)} oc=${s1.ocMain} smoothed=${s1.smoothed}`);
    check('1:1 下状态栏显示"待命"', /待命|idle/i.test(s1.stText || ''), s1.stText);
    check('状态栏结构完好（圆点 + 文本容器）', s1.stHasDot === true && s1.stHasTextBox === true);
    const shot1 = await shot();
    const d1 = await diffStats(baseShot, shot1);
    check('1:1 画面不受超频影响', d1.meanAbs < 0.5 && d1.max <= 2, `meanAbs=${d1.meanAbs.toFixed(4)} max=${d1.max}`);

    // ---- 3) 缩小状态（0.5）也不得挂滤镜 ----
    await setZoom(0.5); await sleep(900);
    const s2 = await state();
    check('缩小状态下不挂超频滤镜', s2.zoom < 0.999 && s2.ocMain === 0, `zoom=${s2.zoom.toFixed(3)} oc=${s2.ocMain}`);
    check('缩小时保持平滑（原有行为）', s2.smoothed === true);

    // ---- 4) 超过 1:1：三种模式的画面差异 ----
    await setMode('off'); await sleep(300);
    await setZoom(1.6); await sleep(1200);
    const sOff = await state();
    const shotOff = await shot('off-1.6x.png');
    const sharpOff = await sharpness(shotOff);
    check('关闭：超过 1:1 仍为最近邻（不插值）', sOff.zoom > 1.0001 && sOff.smoothed === false,
      `zoom=${sOff.zoom.toFixed(3)} smoothed=${sOff.smoothed}`);

    await setMode('smooth'); await sleep(700);
    const sSmooth = await state();
    const shotSmooth = await shot('smooth-1.6x.png');
    const sharpSmooth = await sharpness(shotSmooth);
    check('平滑：超过 1:1 后打开插值', sSmooth.zoom > 1.0001 && sSmooth.smoothed === true,
      `zoom=${sSmooth.zoom.toFixed(3)} smoothed=${sSmooth.smoothed}`);
    check('平滑：不挂 SVG 滤镜', sSmooth.ocMain === 0 && sSmooth.filterExists === false);
    const dOffSmooth = await diffStats(shotOff, shotSmooth);
    check('平滑确实改变了画面（≠ 关闭）', dOffSmooth.meanAbs > 0.3, `meanAbs=${dOffSmooth.meanAbs.toFixed(3)} max=${dOffSmooth.max}`);

    await setMode('enhance'); await sleep(700);
    const sEnh = await state();
    const shotEnh = await shot('enhance-1.6x.png');
    const sharpEnh = await sharpness(shotEnh);
    check('显示增强：挂载超频滤镜且只有一份', sEnh.ocMain === 1 && sEnh.ocUnderlay === 1 && sEnh.filterExists === true,
      `main=${sEnh.ocMain} underlay=${sEnh.ocUnderlay}`);
    check('显示增强：同时保持插值', sEnh.smoothed === true);
    check('锐化核为 3x3 拉普拉斯补偿且和为 1',
      sEnh.kernel === '0 -0.6 0 -0.6 3.4 -0.6 0 -0.6 0' && sEnh.divisor === '1',
      `kernel=${sEnh.kernel} divisor=${sEnh.divisor}`);
    check('边缘模式为 duplicate（避免四周暗边）', sEnh.edgeMode === 'duplicate');
    check('状态栏显示当前模式', /增强|enhance/i.test(sEnh.stText || ''), sEnh.stText);
    check('导航缩略图不挂超频滤镜', sEnh.ocNav === 0, `nav=${sEnh.ocNav}`);
    const dSmoothEnh = await diffStats(shotSmooth, shotEnh);
    check('显示增强确实改变了画面（≠ 平滑）', dSmoothEnh.meanAbs > 0.3, `meanAbs=${dSmoothEnh.meanAbs.toFixed(3)} max=${dSmoothEnh.max}`);
    check('显示增强比平滑更锐（补偿双线性低通）', sharpEnh > sharpSmooth * 1.02,
      `锐度 关闭=${sharpOff.toFixed(2)} 平滑=${sharpSmooth.toFixed(2)} 增强=${sharpEnh.toFixed(2)}`);

    // ---- 5) 反复调用不叠加 ----
    for (let i = 0; i < 5; i++) { await cdp.eval(`window.dispatchEvent(new Event('resize'))`); await sleep(120); }
    await sleep(500);
    const sRepeat = await state();
    check('反复触发重挂后仍只有一份滤镜', sRepeat.ocMain === 1 && sRepeat.ocUnderlay === 1,
      `main=${sRepeat.ocMain} underlay=${sRepeat.ocUnderlay}`);

    // ---- 6) 按住空格看真实像素 ----
    await cdp.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }))`);
    await sleep(500);
    const s5 = await state();
    check('按住空格：超频滤镜被完全摘除', s5.ocMain === 0 && s5.ocUnderlay === 0, `main=${s5.ocMain} underlay=${s5.ocUnderlay}`);
    check('按住空格：插值也关掉（真正看到原始像素）', s5.smoothed === false, `smoothed=${s5.smoothed}`);
    check('按住空格：状态栏显示对比', /对比|compar/i.test(s5.stText || ''), s5.stText);
    await cdp.eval(`window.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', code: 'Space', bubbles: true }))`);
    await sleep(500);
    const s6 = await state();
    check('松开空格：超频滤镜恢复且只有一份', s6.ocMain === 1 && s6.ocUnderlay === 1, `main=${s6.ocMain}`);
    check('松开空格：插值恢复', s6.smoothed === true, `smoothed=${s6.smoothed}`);

    // ---- 7) 调整滤镜与超频滤镜共存 ----
    await cdp.eval(`document.getElementById('btnAdjust').click()`);
    await sleep(300);
    await cdp.eval(`(() => {
      const row = document.querySelector('#adjBody .ap-row[data-key="brightness"]');
      const inp = row.querySelector('input');
      inp.value = 60; inp.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(500);
    const s7 = await state();
    check('调整滤镜与超频滤镜串在同一个 filter 里共存',
      s7.adjMain === 1 && s7.ocMain === 1, `adj=${s7.adjMain} oc=${s7.ocMain}`);
    await cdp.eval(`document.getElementById('adjReset').click()`);
    await sleep(400);
    await cdp.eval(`document.getElementById('btnAdjust').click()`);
    await sleep(300);
    const s7b = await state();
    check('重置调整后：调整滤镜摘除、超频滤镜保留',
      s7b.adjMain === 0 && s7b.ocMain === 1, `adj=${s7b.adjMain} oc=${s7b.ocMain}`);

    // ---- 8) 持久化 ----
    const stored = await cdp.eval(`(() => { try { return localStorage.getItem('liv.oc'); } catch { return null; } })()`);
    check('选择写入 localStorage', stored === 'enhance', `stored=${stored}`);

    await cdp.send('Page.navigate', { url: URL_BASE + '&t=' + Date.now() });
    await sleep(2500);
    await waitReady();
    await setZoom(1.6); await sleep(1200);
    const s8 = await state();
    check('重新加载后保持"显示增强"并生效', s8.sel === 'enhance' && s8.ocMain === 1,
      `sel=${s8.sel} oc=${s8.ocMain} zoom=${s8.zoom.toFixed(3)}`);

    // ---- 9) 关闭后 1:1 回归 ----
    await setMode('off'); await sleep(400);
    await setZoom(1); await sleep(1400);
    const s9 = await state();
    check('关闭后回到真实像素', s9.ocMain === 0 && s9.ocUnderlay === 0 && s9.smoothed === false && s9.stDisplay === 'none',
      `oc=${s9.ocMain} smoothed=${s9.smoothed} display=${s9.stDisplay}`);
    const offShot = await shot('off-1to1-after.png');
    const d9 = await diffStats(baseShot, offShot);
    check('关闭后 1:1 画面与基准逐像素一致', d9.meanAbs < 0.5 && d9.max <= 2,
      `meanAbs=${d9.meanAbs.toFixed(4)} max=${d9.max}`);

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
