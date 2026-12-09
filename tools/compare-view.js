'use strict';
/*
 * 像素级校验：把截图/画布与原图对应区域做 1:1 对比。
 * 用法: node tools/compare-view.js <image> <x0> <y0> <w> <h> <png> [pngOffsetX] [pngOffsetY]
 */
const sharp = require('sharp');
const path = require('path');

(async () => {
  const [img, x0, y0, w, h, png, ox = '0', oy = '0'] = process.argv.slice(2);
  const X = +x0, Y = +y0, W = +w, H = +h, OX = +ox, OY = +oy;

  const a = await sharp(img, { limitInputPixels: false })
    .extract({ left: X, top: Y, width: W, height: H })
    .removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const b = await sharp(png)
    .extract({ left: OX, top: OY, width: W, height: H })
    .removeAlpha().raw().toBuffer({ resolveWithObject: true });

  const da = a.data, db = b.data;
  const ch = a.info.channels;
  let diff = 0, maxd = 0, n = 0, big = 0;
  for (let i = 0; i < da.length; i++) {
    const d = Math.abs(da[i] - db[i]);
    diff += d; n++;
    if (d > maxd) maxd = d;
    if (d > 24) big++;
  }
  // 各自的相邻像素平均绝对差（高频能量）
  const energy = (d) => {
    let s = 0, c = 0;
    for (let y = 0; y < H; y++) {
      for (let x = 1; x < W; x++) {
        const i = (y * W + x) * ch, j = i - ch;
        s += Math.abs(d[i] - d[j]) + Math.abs(d[i + 1] - d[j + 1]) + Math.abs(d[i + 2] - d[j + 2]);
        c += 3;
      }
    }
    return s / c;
  };
  console.log(JSON.stringify({
    region: { X, Y, W, H },
    meanAbsDiff: +(diff / n).toFixed(3),
    maxDiff: maxd,
    pctOver24: +(big / n * 100).toFixed(2),
    energyOriginal: +energy(da).toFixed(2),
    energyScreen: +energy(db).toFixed(2),
    ratio: +(energy(db) / energy(da)).toFixed(3)
  }, null, 1));
})();
