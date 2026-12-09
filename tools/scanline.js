'use strict';
const sharp = require('sharp');
const shot = process.argv[2];
const img = process.argv[3];
const [SL, ST, W, H, IX, IY] = process.argv.slice(4).map(Number);

(async () => {
  const { data: a } = await sharp(shot).extract({ left: SL, top: ST, width: W, height: H })
    .removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const refRaw = await sharp(img).extract({ left: IX, top: IY, width: W, height: H })
    .removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const b = refRaw.data;
  const SW = W, SH = H;

  const sx0 = Number(process.argv[10] || 1000);
  const sx1 = Number(process.argv[11] || 1016);
  for (const sy of [410, 411]) {
    const out = [];
    for (let x = sx0; x < sx1; x++) {
      const i = (sy * SW + x) * 3;
      out.push(a[i] + '/' + b[i]);
    }
    console.log(`sy=${sy} x[${sx0},${sx1}) 屏幕/参考: ` + out.join(' '));
  }

  let sum = 0, cnt = 0, exact = 0;
  for (let y = 0; y < SH; y++) {
    for (let x = sx0; x < Math.min(sx1 + 284, SW); x++) {
      const i = (y * SW + x) * 3;
      const d = Math.abs(a[i] - b[i]);
      sum += d; cnt++;
      if (d === 0) exact++;
    }
  }
  console.log(`该区域 平均误差 ${(sum / cnt).toFixed(2)}  完全一致像素 ${(exact / cnt * 100).toFixed(1)}%`);
})();
