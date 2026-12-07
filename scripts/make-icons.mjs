/**
 * Flat PNG icons for the extension: rounded square, letter P.
 * zlib deflate for IDAT, zlib crc32 for chunk checksums. No extra dependencies.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const BLUE = [0x00, 0x00, 0xf2, 0xff];
const WHITE = [0xff, 0xff, 0xff, 0xff];
const GLYPH = [
  '1111110',
  '1100011',
  '1100011',
  '1111110',
  '1100000',
  '1100000',
  '1100000'
];

function chunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
  return Buffer.concat([length, typeBuf, data, sum]);
}

function inRoundRect(x, y, size) {
  const margin = Math.max(1, Math.round(size * 0.08));
  const radius = Math.max(2, Math.round(size * 0.22));
  const x0 = margin;
  const y0 = margin;
  const x1 = size - 1 - margin;
  const y1 = size - 1 - margin;
  if (x < x0 || y < y0 || x > x1 || y > y1) return false;
  let cx = x;
  let cy = y;
  if (x < x0 + radius && y < y0 + radius) {
    cx = x0 + radius;
    cy = y0 + radius;
  } else if (x > x1 - radius && y < y0 + radius) {
    cx = x1 - radius;
    cy = y0 + radius;
  } else if (x < x0 + radius && y > y1 - radius) {
    cx = x0 + radius;
    cy = y1 - radius;
  } else if (x > x1 - radius && y > y1 - radius) {
    cx = x1 - radius;
    cy = y1 - radius;
  } else {
    return true;
  }
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= radius * radius;
}

function inGlyph(x, y, size) {
  const width = Math.max(5, Math.round(size * 0.46));
  const height = Math.max(7, Math.round(size * 0.58));
  const left = Math.round((size - width) / 2);
  const top = Math.round((size - height) / 2);
  if (x < left || y < top || x >= left + width || y >= top + height) return false;
  const col = Math.floor(((x - left) * GLYPH[0].length) / width);
  const row = Math.floor(((y - top) * GLYPH.length) / height);
  return GLYPH[row][col] === '1';
}

export function renderIcon(size) {
  const stride = size * 4;
  const rgba = Buffer.alloc(size * stride);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!inRoundRect(x, y, size)) continue;
      const color = inGlyph(x, y, size) ? WHITE : BLUE;
      const at = (y * size + x) * 4;
      rgba[at] = color[0];
      rgba[at + 1] = color[1];
      rgba[at + 2] = color[2];
      rgba[at + 3] = color[3];
    }
  }
  const raw = Buffer.alloc(size * (stride + 1));
  for (let y = 0; y < size; y++) {
    const dest = y * (stride + 1);
    raw[dest] = 0;
    rgba.copy(raw, dest + 1, y * stride, y * stride + stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    PNG_SIG,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

export function makeIcons(dir = join(repoRoot, 'extension', 'icons')) {
  mkdirSync(dir, { recursive: true });
  const written = [];
  for (const size of [16, 32, 48, 128]) {
    const file = join(dir, `icon-${size}.png`);
    writeFileSync(file, renderIcon(size));
    written.push(file);
  }
  return written;
}

function isDirectRun() {
  const arg = process.argv[1];
  if (!arg) return false;
  try { return import.meta.url === pathToFileURL(arg).href; } catch { return false; }
}

if (isDirectRun()) {
  for (const file of makeIcons()) console.log(file);
}
