// 零依赖图标生成：SVG 与 PNG 共用同一组几何参数。
// 图形：深墨色底、暖白网页卡片、珊瑚橙对话气泡。
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';

const OUT_DIR = path.resolve(import.meta.dirname, '..', 'public', 'icons');
const SIZES = [16, 48, 128];
const SS = 8;
const INK = [0x18, 0x30, 0x3a];
const PAPER = [0xff, 0xf8, 0xf0];
const CORAL = [0xff, 0x79, 0x63];

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" role="img" aria-label="书童 PageSquire 页面问答图标">
  <g id="icon">
    <rect x="24" y="24" width="464" height="464" rx="112" fill="#18303A"/>
    <rect x="86" y="88" width="340" height="308" rx="42" fill="#FFF8F0"/>
    <rect x="122" y="130" width="268" height="32" rx="16" fill="#18303A"/>
    <path d="M244 224h154c25 0 44 19 44 44v70c0 25-19 44-44 44h-72l-54 43v-43h-28c-25 0-44-19-44-44v-70c0-25 19-44 44-44Z" fill="#FF7963"/>
  </g>
</svg>
`;

function inPoly(pts, x, y) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i];
    const [xj, yj] = pts[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function roundedRectCover(x, y, left, top, width, height, r) {
  if (x < left || x > left + width || y < top || y > top + height) return false;
  const cx = Math.min(Math.max(x, left + r), left + width - r);
  const cy = Math.min(Math.max(y, top + r), top + height - r);
  const dx = x - cx, dy = y - cy;
  return dx * dx + dy * dy <= r * r;
}

function render(size) {
  const rgba = new Uint8Array(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let covered = 0, red = 0, green = 0, blue = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const x = ((px * SS + sx + 0.5) * 512) / (size * SS);
          const y = ((py * SS + sy + 0.5) * 512) / (size * SS);
          if (!roundedRectCover(x, y, 24, 24, 464, 464, 112)) continue;
          let color = INK;
          if (roundedRectCover(x, y, 86, 88, 340, 308, 42)) color = PAPER;
          if (roundedRectCover(x, y, 122, 130, 268, 32, 16)) color = INK;
          if (roundedRectCover(x, y, 200, 224, 242, 158, 44) ||
              inPoly([[272, 382], [272, 425], [326, 382]], x, y)) color = CORAL;
          covered++;
          red += color[0]; green += color[1]; blue += color[2];
        }
      }
      const i = (py * size + px) * 4;
      if (!covered) continue;
      rgba[i] = Math.round(red / covered);
      rgba[i + 1] = Math.round(green / covered);
      rgba[i + 2] = Math.round(blue / covered);
      rgba[i + 3] = Math.round((covered / (SS * SS)) * 255);
    }
  }
  return rgba;
}

// ---- PNG 编码 ----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function encodePng(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filter none
    Buffer.from(rgba.buffer, y * size * 4, size * 4).copy(raw, y * (size * 4 + 1) + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(path.join(OUT_DIR, 'icon.svg'), SVG);
for (const s of SIZES) {
  fs.writeFileSync(path.join(OUT_DIR, `icon${s}.png`), encodePng(s, render(s)));
  console.log(`icons/icon${s}.png`);
}
