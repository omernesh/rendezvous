// An invite link as a QR code image (NOTES 126), for hosts that show or send pictures: byte mode, versions 1 to 20,
// error correction M, or L when M does not fit. The same encoder as the site's /qr page (site/qr-encode.js), which
// runs with no build step; invite-page.test.ts checks that the two draw the same code.
import { deflateSync } from 'node:zlib';

type Level = 'L' | 'M';

// Per version (index 1 to 20): check codewords per block, and blocks, for levels L and M.
const CHECK: Record<Level, number[]> = {
  L: [0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28],
  M: [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26]
};
const BLOCKS: Record<Level, number[]> = {
  L: [0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8],
  M: [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16]
};
const LEVEL_BITS: Record<Level, number> = { L: 1, M: 0 };

// Modules left for data and check codewords, in bits.
function rawBits(v: number): number {
  let n = (16 * v + 128) * v + 64;
  if (v >= 2) {
    let a = Math.floor(v / 7) + 2;
    n -= (25 * a - 10) * a - 55;
    if (v >= 7) n -= 36;
  }
  return n;
}
function dataBytes(v: number, level: Level): number { return Math.floor(rawBits(v) / 8) - CHECK[level][v] * BLOCKS[level][v]; }

// GF(256) with 0x11d.
function mul(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}
function divisor(degree: number): number[] {
  const r: number[] = [];
  for (let i = 0; i < degree; i++) r.push(i === degree - 1 ? 1 : 0);
  let rootValue = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      r[j] = mul(r[j], rootValue);
      if (j + 1 < degree) r[j] ^= r[j + 1];
    }
    rootValue = mul(rootValue, 2);
  }
  return r;
}
function remainder(data: number[], div: number[]): number[] {
  let r = div.map(() => 0);
  data.forEach((b) => {
    const f = b ^ r.shift()!;
    r.push(0);
    div.forEach((c, i) => { r[i] ^= mul(c, f); });
  });
  return r;
}

// The data codewords: mode, length, bytes, terminator, padding.
function dataWords(bytes: Uint8Array, v: number, level: Level): number[] {
  const bits: number[] = [];
  function put(value: number, n: number): void { for (let i = n - 1; i >= 0; i--) bits.push((value >>> i) & 1); }
  put(4, 4);
  put(bytes.length, v < 10 ? 8 : 16);
  for (let i = 0; i < bytes.length; i++) put(bytes[i], 8);
  let cap = dataBytes(v, level) * 8;
  put(0, Math.min(4, cap - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < cap; pad ^= 0xec ^ 0x11) put(pad, 8);
  const out: number[] = [];
  for (let i = 0; i < bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  return out;
}

// Split into blocks, add each block's check codewords, interleave.
function codewords(data: number[], v: number, level: Level): number[] {
  let blocks = BLOCKS[level][v], check = CHECK[level][v], raw = Math.floor(rawBits(v) / 8);
  let shortBlocks = blocks - (raw % blocks), shortData = Math.floor(raw / blocks) - check;
  const div = divisor(check);
  const parts: Array<{ d: number[]; c: number[] }> = [];
  let at = 0;
  for (let i = 0; i < blocks; i++) {
    let d = data.slice(at, at + shortData + (i < shortBlocks ? 0 : 1));
    at += d.length;
    parts.push({ d: d, c: remainder(d, div) });
  }
  const out: number[] = [];
  for (let i = 0; i <= shortData; i++) parts.forEach((p) => { if (i < p.d.length) out.push(p.d[i]); });
  for (let i = 0; i < check; i++) parts.forEach((p) => { out.push(p.c[i]); });
  return out;
}

function alignment(v: number): number[] {
  if (v === 1) return [];
  let n = Math.floor(v / 7) + 2, size = v * 4 + 17;
  let step = Math.ceil((size - 13) / (n * 2 - 2)) * 2, out = [6];
  for (let pos = size - 7; out.length < n; pos -= step) out.splice(1, 0, pos);
  return out;
}

function bch(value: number, poly: number, n: number): number {
  let r = value;
  for (let i = 0; i < n; i++) r = (r << 1) ^ ((r >>> (n - 1)) * poly);
  return (value << n) | r;
}

const MASKS: Array<(x: number, y: number) => number> = [
  (x, y) => (x + y) % 2,
  (x, y) => y % 2,
  (x) => x % 3,
  (x, y) => (x + y) % 3,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2,
  (x, y) => ((x * y) % 2) + ((x * y) % 3),
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2
];

function build(words: number[], v: number, level: Level): number[][] {
  const size = v * 4 + 17;
  const m: number[][] = [];
  const fixed: boolean[][] = [];
  let x: number;
  let y: number;
  let i: number;
  for (y = 0; y < size; y++) { m.push(new Array(size).fill(0)); fixed.push(new Array(size).fill(false)); }
  function set(px: number, py: number, dark: boolean | number): void {
    if (px < 0 || py < 0 || px >= size || py >= size) return;
    m[py][px] = dark ? 1 : 0;
    fixed[py][px] = true;
  }
  for (i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  [[3, 3], [size - 4, 3], [3, size - 4]].forEach((c) => {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      let r = Math.max(Math.abs(dx), Math.abs(dy));
      set(c[0] + dx, c[1] + dy, r !== 2 && r !== 4);
    }
  });
  let al = alignment(v), last = al.length - 1;
  al.forEach((ax, a) => {
    al.forEach((ay, b) => {
      if ((a === 0 && b === 0) || (a === 0 && b === last) || (a === last && b === 0)) return;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(ax + dx, ay + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    });
  });
  if (v >= 7) {
    let vb = bch(v, 0x1f25, 12);
    for (i = 0; i < 18; i++) {
      let p = size - 11 + (i % 3), q = Math.floor(i / 3);
      set(p, q, (vb >>> i) & 1);
      set(q, p, (vb >>> i) & 1);
    }
  }
  function format(mask: number): void {
    let f = bch((LEVEL_BITS[level] << 3) | mask, 0x537, 10) ^ 0x5412;
    function bit(n: number): number { return (f >>> n) & 1; }
    for (let k = 0; k <= 5; k++) set(8, k, bit(k));
    set(8, 7, bit(6)); set(8, 8, bit(7)); set(7, 8, bit(8));
    for (let k = 9; k < 15; k++) set(14 - k, 8, bit(k));
    for (let k = 0; k < 8; k++) set(size - 1 - k, 8, bit(k));
    for (let k = 8; k < 15; k++) set(8, size - 15 + k, bit(k));
    set(8, size - 8, 1);
  }
  format(0);
  let n = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        x = right - j;
        y = ((right + 1) & 2) === 0 ? size - 1 - vert : vert;
        if (!fixed[y][x] && n < words.length * 8) {
          m[y][x] = (words[n >>> 3] >>> (7 - (n & 7))) & 1;
          n++;
        }
      }
    }
  }
  function flip(mask: number): void {
    for (let fy = 0; fy < size; fy++) for (let fx = 0; fx < size; fx++) if (!fixed[fy][fx] && MASKS[mask](fx, fy) === 0) m[fy][fx] ^= 1;
  }
  let best = 0, low = Infinity;
  for (i = 0; i < 8; i++) {
    flip(i); format(i);
    let score = penalty(m, size);
    if (score < low) { low = score; best = i; }
    flip(i);
  }
  flip(best); format(best);
  return m;
}

// The standard's four penalties: runs, 2x2 blocks, finder look-alikes, dark balance.
function penalty(m: number[][], size: number): number {
  let score = 0;
  let dark = 0;
  let x: number;
  let y: number;
  function line(s: string): void {
    for (const run of s.match(/0{5,}|1{5,}/g) ?? []) { score += run.length - 2; }
    for (let i = 0; i + 11 <= size; i++) {
      let w = s.slice(i, i + 11);
      if (w === '10111010000' || w === '00001011101') score += 40;
    }
  }
  for (y = 0; y < size; y++) {
    let row = '', col = '';
    for (x = 0; x < size; x++) {
      row += m[y][x];
      col += m[x][y];
      dark += m[y][x];
      if (x && y && m[y][x] === m[y - 1][x] && m[y][x] === m[y][x - 1] && m[y][x] === m[y - 1][x - 1]) score += 3;
    }
    line(row);
    line(col);
  }
  return score + Math.floor(Math.abs((dark * 20) / (size * size) - 10)) * 10;
}

/** The code's modules, rows of 0 (light) and 1 (dark), or null when the text is too long. */
export function qrModules(text: string): number[][] | null {
  const bytes = new TextEncoder().encode(text);
  for (const level of ['M', 'L'] as const) {
    for (let v = 1; v <= 20; v++) {
      if (4 + (v < 10 ? 8 : 16) + bytes.length * 8 <= dataBytes(v, level) * 8) return build(codewords(dataWords(bytes, v, level), v, level), v, level);
    }
  }
  return null;
}

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of data) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ ((c & 1) * 0xedb88320);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

/**
 * The text as a QR code PNG, black on white in any theme, with the standard's
 * quiet zone of 4 modules; at least 600 pixels wide, so a chat app that
 * recompresses it keeps it readable. Null when the text is too long.
 */
export function qrPng(text: string): Uint8Array | null {
  const rows = qrModules(text);
  if (!rows) return null;
  const n = rows.length + 8;
  const px = Math.ceil(600 / n);
  const size = n * px;
  const raw = Buffer.alloc((size + 1) * size, 255);
  for (let y = 0; y < size; y++) {
    const at = y * (size + 1);
    raw[at] = 0; // no filter
    const row = rows[Math.floor(y / px) - 4];
    if (row) row.forEach((dark, x) => dark && raw.fill(0, at + 1 + (x + 4) * px, at + 1 + (x + 5) * px));
  }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head[8] = 8; // bits per pixel; the rest is 0: grayscale, not interlaced
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', head), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** The same code as an SVG file, sharp at any size: for print. Null when the text is too long. */
export function qrSvg(text: string): string | null {
  const rows = qrModules(text);
  if (!rows) return null;
  const n = rows.length + 8;
  let d = '';
  rows.forEach((row, y) => row.forEach((dark, x) => dark && (d += `M${x + 4} ${y + 4}h1v1h-1z`)));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" width="600" height="600" shape-rendering="crispEdges"><rect width="${n}" height="${n}" fill="#fff"/><path d="${d}"/></svg>\n`;
}
