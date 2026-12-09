'use strict';
/**
 * 端到端自检：
 *   node tools/selftest.js <图片路径> [基准地址]
 * 校验：元数据、瓦片尺寸、像素对齐（针对 tools/make-test-image.js 生成的图案）、各层耗时
 */
const sharp = require('sharp');

const file = process.argv[2];
const BASE = process.argv[3] || 'http://127.0.0.1:8731';
if (!file) { console.error('用法: node tools/selftest.js <图片路径>'); process.exit(1); }

const PALETTE = [
  [220, 60, 60], [60, 180, 75], [60, 110, 220], [230, 190, 50],
  [160, 80, 200], [50, 200, 200], [230, 130, 50], [140, 140, 150]
];
const CELL = 1024;
const TOL = Number(process.env.SELFTEST_TOL || 45); // 噪点容差

async function j(url, opts) {
  const r = await fetch(BASE + url, opts);
  const t = await r.text();
  try { return { status: r.status, data: JSON.parse(t) }; } catch { return { status: r.status, data: t }; }
}
async function tile(id, level, x, y) {
  const t0 = Date.now();
  const r = await fetch(`${BASE}/api/tile/${id}/${level}/${x}/${y}`);
  const buf = Buffer.from(await r.arrayBuffer());
  const meta = await sharp(buf).metadata();
  return { status: r.status, ms: Date.now() - t0, w: meta.width, h: meta.height, bytes: buf.length, buf };
}
const near = (v, target, tol) => Math.abs(v - target) <= tol;

(async () => {
  const fail = [];
  const ok = (cond, msg) => { console.log((cond ? '  ✔ ' : '  ✘ ') + msg); if (!cond) fail.push(msg); };

  console.log('1) 打开图片（只读元数据）');
  let t0 = Date.now();
  const o = await j('/api/open', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: file })
  });
  const openMs = Date.now() - t0;
  if (o.status !== 200) { console.error('打开失败:', o.data); process.exit(1); }
  const info = o.data;
  console.log(`   ${info.name} ${info.width}x${info.height} ${info.format} ${(info.size / 1048576).toFixed(1)}MB  maxLevel=${info.maxLevel}  用时 ${openMs}ms`);
  ok(openMs < 3000, `打开耗时 ${openMs}ms（应 < 3s，不解码像素）`);

  console.log('2) 等待金字塔构建');
  t0 = Date.now();
  let st;
  for (;;) {
    st = (await j('/api/status/' + info.id)).data;
    if (st.done || Date.now() - t0 > 600000) break;
    await new Promise(r => setTimeout(r, 500));
  }
  console.log(`   构建完成 ${st.ready}/${st.total} 层，失败 ${st.failed}，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  ok(st.done && st.failed === 0, '金字塔全部构建成功');

  console.log('3) 顶层（原始分辨率）瓦片');
  const L = info.maxLevel;
  const tiles = [[0, 0], [10, 5], [Math.floor(info.width / 512) - 1, Math.floor(info.height / 512) - 1]];
  for (const [x, y] of tiles) {
    const t = await tile(info.id, L, x, y);
    ok(t.status === 200 && t.w === 512 && t.h === 512, `L${L} (${x},${y}) -> ${t.w}x${t.h} ${(t.bytes / 1024).toFixed(0)}KB ${t.ms}ms`);
  }
  const again = await tile(info.id, L, tiles[1][0], tiles[1][1]);
  ok(again.status === 200, `重复请求（命中磁盘缓存）${again.ms}ms`);

  console.log('3b) 全分辨率加速缓存');
  {
    let s;
    for (let i = 0; i < 240; i++) {
      s = (await j('/api/status/' + info.id)).data;
      if (!s.proxy || s.proxy.status !== 'building') break;
      await new Promise(r => setTimeout(r, 500));
    }
    console.log(`   状态=${s.proxy.status} ${s.proxy.reason || ''} ${s.proxy.ms ? '(' + (s.proxy.ms / 1000).toFixed(1) + 's)' : ''}`);
    if (s.proxy.status === 'ready') {
      const far = [Math.floor(info.width / 512) - 2, Math.floor(info.height / 512) - 2];
      const t = await tile(info.id, L, far[0], far[1]);
      ok(t.status === 200 && t.ms < 1500, `加速后远端瓦片 (${far}) ${t.ms}ms`);
    } else {
      console.log('   （本次未构建加速缓存，跳过该项）');
    }
  }

  console.log('4) 低层级瓦片（从层图读取）');
  for (const lv of [0, Math.floor(L / 2), L - 1]) {
    const t = await tile(info.id, lv, 0, 0);
    const scale = Math.pow(2, L - lv);
    const expW = Math.min(512, Math.ceil(info.width / scale));
    const expH = Math.min(512, Math.ceil(info.height / scale));
    ok(t.status === 200 && t.w === expW && t.h === expH, `L${lv} (0,0) -> ${t.w}x${t.h}（期望 ${expW}x${expH}）${t.ms}ms`);
  }

  console.log('5) 像素对齐校验（对照生成图案）');
  const pts = [[5000, 5000], [1500, 2500], [25000, 12000], [29999, 19999]];
  for (const [x, y] of pts) {
    const p = (await j(`/api/pixel/${info.id}?x=${x}&y=${y}`)).data;
    const cx = Math.floor(x / CELL), cy = Math.floor(y / CELL);
    const v = (cx + 3 * cy) % 8;
    const [r, g, b] = PALETTE[v];
    const lx = x % CELL, ly = y % CELL;
    const edge = lx < 2 || ly < 2;
    const good = edge ? (p.r < 60 && p.g < 60 && p.b < 60) : (near(p.r, r, TOL) && near(p.g, g, TOL) && near(p.b, b, TOL));
    ok(good, `(${x},${y}) 期望格色 ${r},${g},${b}${edge ? '（网格线）' : ''} 实际 ${p.r},${p.g},${p.b} ${p.hex}`);
  }

  console.log('6) 瓦片内容与像素一致性（顶层瓦片左上角 vs 像素接口）');
  {
    const x = 4608, y = 2560;
    const t = await tile(info.id, L, 9, 5);
    const px = await sharp(t.buf).extract({ left: 0, top: 0, width: 1, height: 1 }).raw().toBuffer();
    const p = (await j(`/api/pixel/${info.id}?x=${x}&y=${y}`)).data;
    // 瓦片是 JPEG 重编码，高噪点图上会有几个色阶的差异
    const tol = Math.max(12, Math.round(TOL / 3));
    ok(Math.abs(px[0] - p.r) <= tol && Math.abs(px[1] - p.g) <= tol && Math.abs(px[2] - p.b) <= tol,
      `瓦片(9,5)左上角 ${px[0]},${px[1]},${px[2]} vs 像素接口 ${p.r},${p.g},${p.b}（容差 ${tol}）`);
  }

  console.log('7) 并发压测（16 个瓦片并发）');
  t0 = Date.now();
  const jobs = [];
  for (let i = 0; i < 16; i++) jobs.push(tile(info.id, L - 1, i % 8, Math.floor(i / 8)));
  const rs = await Promise.all(jobs);
  const ms = Date.now() - t0;
  ok(rs.every(r => r.status === 200), `16 个并发瓦片全部成功，总耗时 ${ms}ms，平均 ${(ms / 16).toFixed(0)}ms`);

  console.log('\n' + (fail.length ? `❌ 有 ${fail.length} 项失败` : '✅ 全部通过'));
  process.exit(fail.length ? 1 : 0);
})();
