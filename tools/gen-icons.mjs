// 零依赖图标生成：4x 超采样绘制 → 降采样抗锯齿 → 手工编码 PNG（RGBA）
// 图形：圆角方形底 + 白色翻开的书 + 金色书签（书童/PageSquire）
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';

const OUT_DIR = path.resolve(import.meta.dirname, '..', 'public', 'icons');
const SIZES = [16, 48, 128];
const SS = 4; // supersample

const BG = [0x4f, 0x46, 0xe5]; // 靛蓝
const PAGE = [0xfd, 0xfd, 0xfe]; // 近白
const MARK = [0xf5, 0x9e, 0x0b]; // 琥珀

// 多边形（单位坐标）
const LEFT_PAGE = [
  [0.13, 0.28], [0.475, 0.21], [0.475, 0.79], [0.13, 0.72],
];
const RIGHT_PAGE = [
  [0.87, 0.28], [0.525, 0.21], [0.525, 0.79], [0.87, 0.72],
];
const BOOKMARK = [
  [0.685, 0.235], [0.755, 0.235], [0.755, 0.60], [0.72, 0.535], [0.685, 0.60],
];
const SPINE_SHADOW = [
  [0.475, 0.21], [0.525, 0.21], [0.525, 0.79], [0.475, 0.79],
];

function inPoly(pts, x, y) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i];
    const [xj, yj] = pts[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function roundedRectCover(x, y, r) {
  // 圆角矩形覆盖度（二值 + 依赖降采样抗锯齿）
  const cx = Math.min(Math.max(x, r), 1 - r);
  const cy = Math.min(Math.max(y, r), 1 - r);
  const dx = x - cx, dy = y - cy;
  return dx * dx + dy * dy <= r * r;
}

function render(size) {
  const w = size * SS;
  const rgba = new Uint8Array(size * size * 4);
  const radius = 0.22;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let bgN = 0, pageN = 0, markN = 0, spineN = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const x = (px * SS + sx + 0.5) / w;
          const y = (py * SS + sy + 0.5) / w;
          if (!roundedRectCover(x, y, radius)) continue;
          bgN++;
          if (inPoly(BOOKMARK, x, y)) markN++;
          else if (inPoly(LEFT_PAGE, x, y) || inPoly(RIGHT_PAGE, x, y)) pageN++;
          else if (inPoly(SPINE_SHADOW, x, y)) spineN++;
        }
      }
      const total = SS * SS;
      const i = (py * size + px) * 4;
      if (bgN === 0) { rgba[i + 3] = 0; continue; }
      // 混合：书签 > 页面 > 书脊阴影 > 底色
      let mix = (a, b, t) => a.map((v, k) => v + (b[k] - v) * t);
      let c = BG;
      if (spineN) c = mix(c, [0x2f, 0x2a, 0x9c], 0.35);
      if (pageN) c = mix(c, PAGE, pageN / total);
      if (markN) c = mix(c, MARK, markN / total);
      rgba[i] = c[0]; rgba[i + 1] = c[1]; rgba[i + 2] = c[2];
      rgba[i + 3] = Math.round((bgN / total) * 255);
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
for (const s of SIZES) {
  fs.writeFileSync(path.join(OUT_DIR, `icon${s}.png`), encodePng(s, render(s)));
  console.log(`icons/icon${s}.png`);
}
