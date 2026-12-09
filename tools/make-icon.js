'use strict';
/** 生成应用图标 icon.ico（内含 32/64/128/256 四个 PNG 条目） */
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const svg = `
<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#2a3b63"/>
      <stop offset="1" stop-color="#141a29"/>
    </linearGradient>
    <linearGradient id="lens" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#8fc0ff"/>
      <stop offset="1" stop-color="#4c8dff"/>
    </linearGradient>
  </defs>
  <rect width="256" height="256" rx="52" fill="url(#bg)"/>
  <g opacity="0.95">
    <rect x="42" y="52" width="172" height="120" rx="10" fill="#0f1422" stroke="#3d4a6b" stroke-width="4"/>
    <path d="M46 158 L92 104 L128 140 L158 112 L210 158 Z" fill="#4c8dff" opacity="0.85"/>
    <circle cx="92" cy="84" r="13" fill="#ffd166"/>
    <g stroke="#2c3550" stroke-width="2">
      <line x1="42" y1="92" x2="214" y2="92"/>
      <line x1="42" y1="132" x2="214" y2="132"/>
      <line x1="98" y1="52" x2="98" y2="172"/>
      <line x1="156" y1="52" x2="156" y2="172"/>
    </g>
  </g>
  <circle cx="168" cy="168" r="42" fill="none" stroke="url(#lens)" stroke-width="14"/>
  <line x1="198" y1="198" x2="226" y2="226" stroke="url(#lens)" stroke-width="16" stroke-linecap="round"/>
</svg>`;

(async () => {
  const sizes = [32, 64, 128, 256];
  const pngs = [];
  for (const s of sizes) {
    pngs.push(await sharp(Buffer.from(svg)).resize(s, s).png().toBuffer());
  }
  const count = sizes.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);
  const entries = [];
  let offset = 6 + count * 16;
  for (let i = 0; i < count; i++) {
    const e = Buffer.alloc(16);
    e.writeUInt8(sizes[i] === 256 ? 0 : sizes[i], 0);
    e.writeUInt8(sizes[i] === 256 ? 0 : sizes[i], 1);
    e.writeUInt8(0, 2);
    e.writeUInt8(0, 3);
    e.writeUInt16LE(1, 4);
    e.writeUInt16LE(32, 6);
    e.writeUInt32LE(pngs[i].length, 8);
    e.writeUInt32LE(offset, 12);
    offset += pngs[i].length;
    entries.push(e);
  }
  const out = path.join(__dirname, '..', 'icon.ico');
  fs.writeFileSync(out, Buffer.concat([header, ...entries, ...pngs]));
  console.log('icon ->', out, fs.statSync(out).size, 'bytes');
})();
