'use strict';
/*
 * 误差分布分析：对比屏幕截图与原图最近邻参考，找出误差集中在哪些列/行，
 * 用于判断是"整体亚像素偏移"还是"瓦片接缝错位"。
 *
 * 用法:
 *   node tools/sharp-map.js <截图> <原图> <imgX> <imgY> <w> <h> <zoom> <screenLeft> <screenTop>
 */
const sharp = require('sharp');

const [shotPath, imgPath, ix, iy, w, h, zoom, sl, st] = process.argv.slice(2);
const IX = +ix, IY = +iy, W = +w, H = +h, Z = +zoom, SL = +sl, ST = +st;

(async () => {
  const { data: a } = await sharp(shotPath)
    .extract({ left: SL, top: ST, width: W * Z, height: H * Z })
    .removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const refRaw = await sharp(imgPath)
    .extract({ left: IX, top: IY, width: W, height: H })
    .removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const { data: b } = await sharp(refRaw.data, { raw: { width: W, height: H, channels: refRaw.info.channels } })
    .resize(W * Z, H * Z, { kernel: 'nearest' })
    .removeAlpha().raw().toBuffer({ resolveWithObject: true });

  const SW = W * Z, SH = H * Z;
  const colErr = new Float64Array(SW), rowErr = new Float64Array(SH);
  let total = 0, cnt = 0;
  for (let y = 0; y < SH; y++) {
    for (let x = 0; x < SW; x++) {
      const i = (y * SW + x) * 3;
      let d = 0;
      for (let c = 0; c < 3; c++) d += Math.abs(a[i + c] - b[i + c]);
      d /= 3;
      colErr[x] += d; rowErr[y] += d; total += d; cnt++;
    }
  }
  console.log(`整体平均误差 ${(total / cnt).toFixed(3)}  采样 ${SW}x${SH}`);

  // 按"到瓦片边界的距离"分组（图像坐标 512 为瓦片边界）
  const byTileCol = {};
  for (let x = 0; x < SW; x++) {
    const imgX = IX + Math.floor(x / Z);
    const m = ((imgX % 512) + 512) % 512;
    const key = m === 0 ? '边界(0)' : m === 511 ? '边界(511)' : m < 4 ? '近边界' : '内部';
    byTileCol[key] = byTileCol[key] || { sum: 0, n: 0 };
    byTileCol[key].sum += colErr[x];
    byTileCol[key].n += SH;
  }
  console.log('按瓦片列位置分组的平均误差:');
  for (const k of Object.keys(byTileCol)) {
    console.log(`  ${k.padEnd(10)} ${(byTileCol[k].sum / byTileCol[k].n).toFixed(3)}`);
  }

  // 误差最大的 12 列
  const cols = Array.from({ length: SW }, (_, x) => ({ x, e: colErr[x] / SH }))
    .sort((p, q) => q.e - p.e).slice(0, 12);
  console.log('误差最大的列 (屏幕x / 图像x / 平均误差):');
  for (const c of cols) {
    console.log(`  sx=${String(c.x).padStart(5)}  imgX=${String(IX + Math.floor(c.x / Z)).padStart(5)}  err=${c.e.toFixed(2)}`);
  }
  const rows = Array.from({ length: SH }, (_, y) => ({ y, e: rowErr[y] / SW }))
    .sort((p, q) => q.e - p.e).slice(0, 8);
  console.log('误差最大的行 (屏幕y / 图像y / 平均误差):');
  for (const r of rows) {
    console.log(`  sy=${String(r.y).padStart(5)}  imgY=${String(IY + Math.floor(r.y / Z)).padStart(5)}  err=${r.e.toFixed(2)}`);
  }

  // 打印一小段扫描线，直观看到是否错位
  const sy = Math.floor(SH / 2);
  const line = [];
  for (let x = 0; x < 24; x++) {
    const i = (sy * SW + x) * 3;
    line.push(`${a[i]}/${b[i]}`);
  }
  console.log(`扫描线 y=${sy} 前24列 (屏幕/参考 灰度):`);
  console.log('  ' + line.join(' '));
})();
