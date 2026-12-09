'use strict';
/*
 * 生成"清晰度测试图"：包含 1px 级别的极限细节（条纹、棋盘格、细文字、斜线），
 * 用于量化对比"屏幕上实际显示"与"原图最近邻放大"之间的差异。
 *
 * 用法: node tools/make-sharp-test.js [输出路径] [宽] [高]
 * 默认: testdata/sharp-4000x3000.png
 *
 * 布局（以 4000x3000 为例，按比例缩放）：
 *   行1 y 0-1000      : 1px 竖条纹 | 1px 棋盘格 | 1px 横条纹 | 2px 竖条纹
 *   行2 y 1000-2000   : 细文字     | 斜线与圆   | 1px 网格  | 3px 棋盘格
 *   行3 y 2000-3000   : 渐变 + 1px 细线 + 随机噪点
 */
const path = require('path');
const fs = require('fs');
const sharp = require('sharp');

const out = process.argv[2] || path.join(__dirname, '..', 'testdata', 'sharp-4000x3000.png');
const W = Number(process.argv[3] || 4000);
const H = Number(process.argv[4] || 3000);

const buf = Buffer.alloc(W * H * 3);

// 可复现的伪随机
let seed = 12345;
function rnd() {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
}

function set(x, y, r, g, b) {
  if (x < 0 || y < 0 || x >= W || y >= H) return;
  const i = (y * W + x) * 3;
  buf[i] = r; buf[i + 1] = g; buf[i + 2] = b;
}

const cell = Math.floor(W / 4);      // 每个测试区块的边长
const rowH = Math.floor(H / 3);

console.log(`生成 ${W}x${H} ...`);

// ---------- 行1：极限频率条纹 ----------
for (let y = 0; y < rowH; y++) {
  for (let x = 0; x < W; x++) {
    const cx = Math.floor(x / cell);
    let v;
    if (cx === 0) v = (x % 2 === 0) ? 0 : 255;                       // 1px 竖条纹
    else if (cx === 1) v = ((x + y) % 2 === 0) ? 0 : 255;             // 1px 棋盘格
    else if (cx === 2) v = (y % 2 === 0) ? 0 : 255;                   // 1px 横条纹
    else v = (Math.floor(x / 2) % 2 === 0) ? 0 : 255;                 // 2px 竖条纹
    set(x, y, v, v, v);
  }
}

// ---------- 行2：网格 / 3px 棋盘 / 渐变底 ----------
for (let y = rowH; y < rowH * 2; y++) {
  for (let x = 0; x < W; x++) {
    const cx = Math.floor(x / cell);
    const lx = x - cx * cell, ly = y - rowH;
    let v;
    if (cx === 2) {
      // 1px 网格线，间距 16px
      v = (lx % 16 === 0 || ly % 16 === 0) ? 0 : 255;
    } else if (cx === 3) {
      v = ((Math.floor(lx / 3) + Math.floor(ly / 3)) % 2 === 0) ? 0 : 255;  // 3px 棋盘
    } else {
      v = 200;  // 留给后面叠加文字 / 斜线
    }
    set(x, y, v, v, v);
  }
}

// ---------- 行3：渐变 + 噪点 + 1px 细线 ----------
for (let y = rowH * 2; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const ly = y - rowH * 2;
    const g = Math.round((x / W) * 255);
    const n = Math.round((rnd() - 0.5) * 24);       // 轻微噪点
    let r = Math.max(0, Math.min(255, g + n));
    let gg = Math.max(0, Math.min(255, 255 - g + n));
    let b = Math.max(0, Math.min(255, 128 + n));
    if (ly % 64 === 0) { r = 0; gg = 0; b = 0; }     // 1px 细横线
    if (x % 64 === 0) { r = 0; gg = 0; b = 0; }      // 1px 细竖线
    set(x, y, r, gg, b);
  }
}

// ---------- 叠加 SVG：细文字、斜线、圆 ----------
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
  <g font-family="Arial, Helvetica, sans-serif" fill="#000">
    ${Array.from({ length: 12 }, (_, i) => {
      const size = 6 + i * 4;
      return `<text x="20" y="${rowH + 30 + i * 78}" font-size="${size}" font-weight="normal">` +
        `清晰度测试 Sharpness ${size}px 0123456789 ABCDEFG xyz 像素边缘细节</text>`;
    }).join('\n')}
  </g>
  <g stroke="#000" stroke-width="1" fill="none">
    ${Array.from({ length: 40 }, (_, i) => {
      const x0 = cell + (i * 25);
      return `<line x1="${x0}" y1="${rowH + 20}" x2="${x0 + 800}" y2="${rowH + 980}" />`;
    }).join('\n')}
    ${Array.from({ length: 20 }, (_, i) => {
      const r = 10 + i * 22;
      return `<circle cx="${cell * 1.5}" cy="${rowH + 500}" r="${r}" />`;
    }).join('\n')}
  </g>
</svg>`;

(async () => {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const img = sharp(buf, { raw: { width: W, height: H, channels: 3 } });
  await img
    .composite([{ input: Buffer.from(svg), top: 0, left: 0 }])
    .png({ compressionLevel: 6 })
    .toFile(out);
  const st = fs.statSync(out);
  console.log(`完成: ${out}  ${(st.size / 1024 / 1024).toFixed(2)} MB`);
  console.log(`区块边长 cell=${cell}  行高 rowH=${rowH}`);
  console.log('测试点（图像像素坐标）:');
  console.log(`  1px 竖条纹  : x=${Math.round(cell * 0.5)} y=${Math.round(rowH * 0.5)}`);
  console.log(`  1px 棋盘格  : x=${Math.round(cell * 1.5)} y=${Math.round(rowH * 0.5)}`);
  console.log(`  细文字      : x=${Math.round(cell * 0.5)} y=${rowH + 200}`);
  console.log(`  1px 网格    : x=${Math.round(cell * 2.5)} y=${rowH + 500}`);
  console.log(`  噪点渐变    : x=${Math.round(W * 0.5)} y=${rowH * 2 + 500}`);
})();
