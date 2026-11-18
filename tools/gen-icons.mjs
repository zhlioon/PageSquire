// 零依赖图标生成：SVG 与 PNG 共用同一组几何参数。
// 图形：朱砂双页（书童 LOGO，2026-11-18 验收，源 design-demos/2026-10-29/assets/logo-a2.svg）。
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';

const OUT_DIR = path.resolve(import.meta.dirname, '..', 'public', 'icons');
const SIZES = [16, 48, 128];
const SS = 8;
const VERMILION = [0xb8, 0x3c, 0x36]; // 朱砂 #B83C36

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" role="img" aria-label="书童 PageSquire 图标">
  <g id="icon" fill="#B83C36"><path d="M80 100h76c30 0 58 11 80 30v268c-22-19-50-30-80-30H80V100Z"/><path d="M276 130c22-19 50-30 80-30h76v260l-80 60v-52h-76V130Z"/></g>
</svg>
`;

// ---- 几何：把两条页形 path 离散成多边形 ----
function cubic(p0, p1, p2, p3, t) {
  const u = 1 - t;
  return [
    u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
    u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1],
  ];
}

// 左页：M80 100 h76 c30 0 58 11 80 30 v268 c-22-19 -50-30 -80-30 H80 V100 Z
const LEFT_PAGE = (() => {
  const pts = [[80, 100], [156, 100]];
  const SEGS = 24;
  for (let i = 1; i <= SEGS; i++) pts.push(cubic([156, 100], [186, 100], [214, 111], [236, 130], i / SEGS));
  pts.push([236, 398]);
  for (let i = 1; i <= SEGS; i++) pts.push(cubic([236, 398], [214, 379], [186, 368], [156, 368], i / SEGS));
  pts.push([80, 368]);
  return pts;
})();

// 右页（右下折角）：M276 130 c22-19 50-30 80-30 h76 v260 l-80 60 v-52 h-76 V130 Z
const RIGHT_PAGE = (() => {
  const pts = [[276, 130]];
  const SEGS = 24;
  for (let i = 1; i <= SEGS; i++) pts.push(cubic([276, 130], [298, 111], [326, 100], [356, 100], i / SEGS));
  pts.push([432, 100], [432, 360], [352, 420], [352, 368], [276, 368]);
  return pts;
})();

function inPoly(pts, x, y) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i];
    const [xj, yj] = pts[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function cover(x, y) {
  return inPoly(LEFT_PAGE, x, y) || inPoly(RIGHT_PAGE, x, y);
}

function render(size) {
  const rgba = new Uint8Array(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let covered = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const x = ((px * SS + sx + 0.5) * 512) / (size * SS);
          const y = ((py * SS + sy + 0.5) * 512) / (size * SS);
          if (cover(x, y)) covered++;
        }
      }
      if (!covered) continue;
      const i = (py * size + px) * 4;
      rgba[i] = VERMILION[0];
      rgba[i + 1] = VERMILION[1];
      rgba[i + 2] = VERMILION[2];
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
