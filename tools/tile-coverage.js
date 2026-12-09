'use strict';
/**
 * 瓦片完整性校验：枚举某张图片每一层的全部瓦片，逐个请求并校验尺寸。
 * 用法: node tools/tile-coverage.js <图片路径> [基准地址] [最大并发]
 */
const sharp = require('sharp');

const file = process.argv[2];
const BASE = process.argv[3] || 'http://127.0.0.1:8731';
const CONC = Number(process.argv[4] || 12);
if (!file) { console.error('用法: node tools/tile-coverage.js <图片路径>'); process.exit(1); }

(async () => {
  const r = await fetch(BASE + '/api/open', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: file })
  });
  const info = await r.json();
  if (!r.ok) { console.error('打开失败', info); process.exit(1); }
  console.log(`${info.name} ${info.width}x${info.height} maxLevel=${info.maxLevel} tile=${info.tileSize}`);

  // 等待金字塔
  for (;;) {
    const s = await (await fetch(`${BASE}/api/status/${info.id}`)).json();
    if (s.done) { console.log(`金字塔 ${s.ready}/${s.total}，失败 ${s.failed}，加速缓存=${s.proxy.status}`); break; }
    await new Promise(res => setTimeout(res, 500));
  }

  const T = info.tileSize, L = info.maxLevel;
  const jobs = [];
  for (let lv = 0; lv <= L; lv++) {
    const scale = Math.pow(2, L - lv);
    const lw = Math.max(1, Math.ceil(info.width / scale));
    const lh = Math.max(1, Math.ceil(info.height / scale));
    const nx = Math.ceil(lw / T), ny = Math.ceil(lh / T);
    for (let x = 0; x < nx; x++) {
      for (let y = 0; y < ny; y++) {
        jobs.push({ lv, x, y, w: Math.min(T, lw - x * T), h: Math.min(T, lh - y * T) });
      }
    }
  }
  console.log(`待校验瓦片总数: ${jobs.length}`);

  const bad = [];
  let done = 0, bytes = 0;
  const t0 = Date.now();
  let idx = 0;
  async function worker() {
    while (idx < jobs.length) {
      const j = jobs[idx++];
      try {
        const res = await fetch(`${BASE}/api/tile/${info.id}/${j.lv}/${j.x}/${j.y}`);
        if (res.status !== 200) { bad.push({ ...j, why: 'HTTP ' + res.status }); continue; }
        const buf = Buffer.from(await res.arrayBuffer());
        const m = await sharp(buf).metadata();
        if (m.width !== j.w || m.height !== j.h) bad.push({ ...j, why: `尺寸 ${m.width}x${m.height} ≠ ${j.w}x${j.h}` });
        bytes += buf.length;
      } catch (e) { bad.push({ ...j, why: String(e.message || e) }); }
      done++;
      if (done % 500 === 0) process.stdout.write(`\r${done}/${jobs.length}`);
    }
  }
  await Promise.all(Array.from({ length: CONC }, worker));
  const sec = (Date.now() - t0) / 1000;
  console.log(`\n完成: ${done} 个瓦片，${(bytes / 1048576).toFixed(0)}MB，用时 ${sec.toFixed(1)}s（${(done / sec).toFixed(0)} 瓦片/秒）`);
  if (bad.length) {
    console.log(`❌ 异常 ${bad.length} 个：`);
    for (const b of bad.slice(0, 20)) console.log(`   L${b.lv} (${b.x},${b.y}) ${b.why}`);
    process.exit(1);
  }
  console.log('✅ 所有瓦片均完整返回，尺寸正确');
})();
