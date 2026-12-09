'use strict';
/**
 * 生成测试用超大图片（可验证像素对齐）
 * 用法: node tools/make-test-image.js <输出.jpg> <宽> <高> [质量]
 * 图案：1024px 网格，每格颜色 = 调色板[(cx + 3*cy) % 8]，格内带噪点，格边 2px 黑线。
 */
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const out = process.argv[2] || 'test.jpg';
const W = Number(process.argv[3] || 30000);
const H = Number(process.argv[4] || 20000);
const Q = Number(process.argv[5] || 85);
const NOISE = Number(process.argv[6] || 30); // 噪点幅度，越大文件越大
const CELL = 1024;

const PALETTE = [
  [220, 60, 60], [60, 180, 75], [60, 110, 220], [230, 190, 50],
  [160, 80, 200], [50, 200, 200], [230, 130, 50], [140, 140, 150]
];

function buildCell(variant) {
  const buf = Buffer.alloc(CELL * CELL * 3);
  const [r, g, b] = PALETTE[variant];
  let seed = 1234567 + variant * 9973;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  for (let y = 0; y < CELL; y++) {
    for (let x = 0; x < CELL; x++) {
      const i = (y * CELL + x) * 3;
      const n = Math.floor((rnd() - 0.5) * 2 * NOISE); // 噪点，增大文件体积
      const edge = (x < 2 || y < 2) ? -200 : 0;  // 网格线
      buf[i] = Math.max(0, Math.min(255, r + n + edge));
      buf[i + 1] = Math.max(0, Math.min(255, g + n + edge));
      buf[i + 2] = Math.max(0, Math.min(255, b + n + edge));
    }
  }
  return buf;
}

(async () => {
  const cells = PALETTE.map((_, i) => buildCell(i));
  const cols = Math.ceil(W / CELL);
  const rows = Math.ceil(H / CELL);
  const rawPath = out + '.raw';
  const fd = fs.openSync(rawPath, 'w');
  const rowBuf = Buffer.alloc(W * 3);
  let written = 0;
  const t0 = Date.now();
  for (let cy = 0; cy < rows; cy++) {
    // 预生成这一行格子的行条带
    const strips = [];
    for (let cx = 0; cx < cols; cx++) {
      const v = (cx + 3 * cy) % 8;
      strips.push(cells[v]);
    }
    const yEnd = Math.min(CELL, H - cy * CELL);
    for (let ly = 0; ly < yEnd; ly++) {
      let off = 0;
      for (let cx = 0; cx < cols; cx++) {
        const src = strips[cx];
        const from = ly * CELL * 3;
        const len = Math.min(CELL, W - cx * CELL) * 3;
        src.copy(rowBuf, off, from, from + len);
        off += len;
      }
      fs.writeSync(fd, rowBuf, 0, off);
      written += off;
    }
    if (cy % 4 === 0) {
      process.stdout.write(`\r行块 ${cy + 1}/${rows}  ${(written / 1048576).toFixed(0)}MB  ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    }
  }
  fs.closeSync(fd);
  console.log(`\n原始数据写入完成 ${(written / 1073741824).toFixed(2)}GB，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s，开始编码 JPEG…`);

  const t1 = Date.now();
  const inst = sharp({ raw: { width: W, height: H, channels: 3 }, limitInputPixels: false, sequentialRead: true });
  const isTiff = /\.tiff?$/i.test(out);
  if (isTiff) {
    // JPEG 压缩（TIFF 内嵌）单边上限 65535px，超过则用 deflate
    const comp = Math.max(W, H) > 65535 ? 'deflate' : 'jpeg';
    inst.tiff({ tile: true, tileWidth: 512, tileHeight: 512, compression: comp, quality: Q, bigtiff: true });
  } else if (Math.max(W, H) > 65535) {
    throw new Error('JPEG 单边上限 65535px，请改用 .tif 输出');
  } else {
    inst.jpeg({ quality: Q, mozjpeg: false });
  }
  const done = inst.toFile(out);
  fs.createReadStream(rawPath).pipe(inst);
  await done;
  console.log(`编码完成 ${(fs.statSync(out).size / 1073741824).toFixed(2)}GB，用时 ${((Date.now() - t1) / 1000).toFixed(1)}s`);
  fs.rmSync(rawPath, { force: true });
  console.log('输出:', path.resolve(out), `${W}x${H}`);
})();
