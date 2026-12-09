'use strict';
/*
 * 瓦片编码方案对比：在真实照片区域上，比较不同编码的
 *   - 体积
 *   - 编码耗时
 *   - 与原图区域的像素误差（越低越清晰）
 *
 * 用法: node tools/bench-tile-encode.js <图片> [x] [y]
 */
const sharp = require('sharp');

const imgPath = process.argv[2];
const X = Number(process.argv[3] || 12000);
const Y = Number(process.argv[4] || 9000);
const S = 512;

const variants = [
  { name: 'JPEG q92 4:2:0 (当前)', fn: i => i.jpeg({ quality: 92, mozjpeg: true }) },
  { name: 'JPEG q95 4:4:4', fn: i => i.jpeg({ quality: 95, mozjpeg: true, chromaSubsampling: '4:4:4' }) },
  { name: 'JPEG q100 4:4:4', fn: i => i.jpeg({ quality: 100, mozjpeg: true, chromaSubsampling: '4:4:4' }) },
  { name: 'WebP q100', fn: i => i.webp({ quality: 100 }) },
  { name: 'WebP 无损', fn: i => i.webp({ lossless: true }) },
  { name: 'PNG 无损', fn: i => i.png({ compressionLevel: 6 }) }
];

(async () => {
  const meta = await sharp(imgPath, { limitInputPixels: false }).metadata();
  console.log(`源图 ${meta.width}x${meta.height} ${meta.format} 有透明通道=${meta.hasAlpha}`);
  console.log(`取样区域 (${X},${Y}) ${S}x${S}\n`);

  const orig = await sharp(imgPath, { limitInputPixels: false })
    .extract({ left: X, top: Y, width: S, height: S })
    .removeAlpha().raw().toBuffer({ resolveWithObject: true });

  console.log('方案'.padEnd(26) + '体积'.padStart(10) + '编码耗时'.padStart(10) +
    '平均误差'.padStart(10) + '最大误差'.padStart(10) + '超16%'.padStart(9) + '超32%'.padStart(9));
  console.log('-'.repeat(86));

  for (const v of variants) {
    // 实际编码（单独计时，含从原图解码该区域）
    const tStart = process.hrtime.bigint();
    const out = await v.fn(sharp(imgPath, { limitInputPixels: false })
      .extract({ left: X, top: Y, width: S, height: S })).toBuffer();
    const tEnd = process.hrtime.bigint();
    const ms = Number(tEnd - tStart) / 1e6;

    const dec = await sharp(out).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    let sum = 0, max = 0, o16 = 0, o32 = 0, cnt = 0;
    const n = Math.min(dec.data.length, orig.data.length);
    for (let i = 0; i < n; i++) {
      const d = Math.abs(dec.data[i] - orig.data[i]);
      sum += d; cnt++;
      if (d > max) max = d;
      if (d > 16) o16++;
      if (d > 32) o32++;
    }
    console.log(
      v.name.padEnd(26) +
      (out.length / 1024).toFixed(0).padStart(8) + 'KB' +
      ms.toFixed(0).padStart(8) + 'ms' +
      (sum / cnt).toFixed(3).padStart(10) +
      String(max).padStart(10) +
      (o16 / cnt * 100).toFixed(2).padStart(9) +
      (o32 / cnt * 100).toFixed(2).padStart(9)
    );
  }
})();
