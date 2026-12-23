// A small QR code encoder (ISO/IEC 18004): byte mode, versions 1 to 20, error correction M, or L when M does not fit.
// Ours, so the page that shows an invite runs no third-party code. rdvQr(text) returns rows of 0/1, or null if too long.
(function (root) {
  'use strict';
  // Per version (index 1 to 20): check codewords per block, and blocks, for levels L and M.
  var CHECK = {
    L: [0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28],
    M: [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26]
  };
  var BLOCKS = {
    L: [0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8],
    M: [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16]
  };
  var LEVEL_BITS = { L: 1, M: 0 };

  // Modules left for data and check codewords, in bits.
  function rawBits(v) {
    var n = (16 * v + 128) * v + 64;
    if (v >= 2) {
      var a = Math.floor(v / 7) + 2;
      n -= (25 * a - 10) * a - 55;
      if (v >= 7) n -= 36;
    }
    return n;
  }
  function dataBytes(v, level) { return Math.floor(rawBits(v) / 8) - CHECK[level][v] * BLOCKS[level][v]; }

  // GF(256) with 0x11d.
  function mul(x, y) {
    var z = 0;
    for (var i = 7; i >= 0; i--) {
      z = (z << 1) ^ ((z >>> 7) * 0x11d);
      z ^= ((y >>> i) & 1) * x;
    }
    return z;
  }
  function divisor(degree) {
    var r = [];
    for (var i = 0; i < degree; i++) r.push(i === degree - 1 ? 1 : 0);
    var rootValue = 1;
    for (i = 0; i < degree; i++) {
      for (var j = 0; j < degree; j++) {
        r[j] = mul(r[j], rootValue);
        if (j + 1 < degree) r[j] ^= r[j + 1];
      }
      rootValue = mul(rootValue, 2);
    }
    return r;
  }
  function remainder(data, div) {
    var r = div.map(function () { return 0; });
    data.forEach(function (b) {
      var f = b ^ r.shift();
      r.push(0);
      div.forEach(function (c, i) { r[i] ^= mul(c, f); });
    });
    return r;
  }

  // The data codewords: mode, length, bytes, terminator, padding.
  function dataWords(bytes, v, level) {
    var bits = [];
    function put(value, n) { for (var i = n - 1; i >= 0; i--) bits.push((value >>> i) & 1); }
    put(4, 4);
    put(bytes.length, v < 10 ? 8 : 16);
    for (var i = 0; i < bytes.length; i++) put(bytes[i], 8);
    var cap = dataBytes(v, level) * 8;
    put(0, Math.min(4, cap - bits.length));
    put(0, (8 - (bits.length % 8)) % 8);
    for (var pad = 0xec; bits.length < cap; pad ^= 0xec ^ 0x11) put(pad, 8);
    var out = [];
    for (i = 0; i < bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8).join(''), 2));
    return out;
  }

  // Split into blocks, add each block's check codewords, interleave.
  function codewords(data, v, level) {
    var blocks = BLOCKS[level][v], check = CHECK[level][v], raw = Math.floor(rawBits(v) / 8);
    var shortBlocks = blocks - (raw % blocks), shortData = Math.floor(raw / blocks) - check;
    var div = divisor(check), parts = [], at = 0;
    for (var i = 0; i < blocks; i++) {
      var d = data.slice(at, at + shortData + (i < shortBlocks ? 0 : 1));
      at += d.length;
      parts.push({ d: d, c: remainder(d, div) });
    }
    var out = [];
    for (i = 0; i <= shortData; i++) parts.forEach(function (p) { if (i < p.d.length) out.push(p.d[i]); });
    for (i = 0; i < check; i++) parts.forEach(function (p) { out.push(p.c[i]); });
    return out;
  }

  function alignment(v) {
    if (v === 1) return [];
    var n = Math.floor(v / 7) + 2, size = v * 4 + 17;
    var step = Math.ceil((size - 13) / (n * 2 - 2)) * 2, out = [6];
    for (var pos = size - 7; out.length < n; pos -= step) out.splice(1, 0, pos);
    return out;
  }

  function bch(value, poly, n) {
    var r = value;
    for (var i = 0; i < n; i++) r = (r << 1) ^ ((r >>> (n - 1)) * poly);
    return (value << n) | r;
  }

  var MASKS = [
    function (x, y) { return (x + y) % 2; },
    function (x, y) { return y % 2; },
    function (x) { return x % 3; },
    function (x, y) { return (x + y) % 3; },
    function (x, y) { return (Math.floor(x / 3) + Math.floor(y / 2)) % 2; },
    function (x, y) { return ((x * y) % 2) + ((x * y) % 3); },
    function (x, y) { return (((x * y) % 2) + ((x * y) % 3)) % 2; },
    function (x, y) { return (((x + y) % 2) + ((x * y) % 3)) % 2; }
  ];

  function build(words, v, level) {
    var size = v * 4 + 17, m = [], fixed = [], x, y, i;
    for (y = 0; y < size; y++) { m.push(new Array(size).fill(0)); fixed.push(new Array(size).fill(false)); }
    function set(px, py, dark) {
      if (px < 0 || py < 0 || px >= size || py >= size) return;
      m[py][px] = dark ? 1 : 0;
      fixed[py][px] = true;
    }
    for (i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
    [[3, 3], [size - 4, 3], [3, size - 4]].forEach(function (c) {
      for (var dy = -4; dy <= 4; dy++) for (var dx = -4; dx <= 4; dx++) {
        var r = Math.max(Math.abs(dx), Math.abs(dy));
        set(c[0] + dx, c[1] + dy, r !== 2 && r !== 4);
      }
    });
    var al = alignment(v), last = al.length - 1;
    al.forEach(function (ax, a) {
      al.forEach(function (ay, b) {
        if ((a === 0 && b === 0) || (a === 0 && b === last) || (a === last && b === 0)) return;
        for (var dy = -2; dy <= 2; dy++) for (var dx = -2; dx <= 2; dx++) set(ax + dx, ay + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      });
    });
    if (v >= 7) {
      var vb = bch(v, 0x1f25, 12);
      for (i = 0; i < 18; i++) {
        var p = size - 11 + (i % 3), q = Math.floor(i / 3);
        set(p, q, (vb >>> i) & 1);
        set(q, p, (vb >>> i) & 1);
      }
    }
    function format(mask) {
      var f = bch((LEVEL_BITS[level] << 3) | mask, 0x537, 10) ^ 0x5412;
      function bit(n) { return (f >>> n) & 1; }
      for (var k = 0; k <= 5; k++) set(8, k, bit(k));
      set(8, 7, bit(6)); set(8, 8, bit(7)); set(7, 8, bit(8));
      for (k = 9; k < 15; k++) set(14 - k, 8, bit(k));
      for (k = 0; k < 8; k++) set(size - 1 - k, 8, bit(k));
      for (k = 8; k < 15; k++) set(8, size - 15 + k, bit(k));
      set(8, size - 8, 1);
    }
    format(0);
    var n = 0;
    for (var right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (var vert = 0; vert < size; vert++) {
        for (var j = 0; j < 2; j++) {
          x = right - j;
          y = ((right + 1) & 2) === 0 ? size - 1 - vert : vert;
          if (!fixed[y][x] && n < words.length * 8) {
            m[y][x] = (words[n >>> 3] >>> (7 - (n & 7))) & 1;
            n++;
          }
        }
      }
    }
    function flip(mask) {
      for (var fy = 0; fy < size; fy++) for (var fx = 0; fx < size; fx++) if (!fixed[fy][fx] && MASKS[mask](fx, fy) === 0) m[fy][fx] ^= 1;
    }
    var best = 0, low = Infinity;
    for (i = 0; i < 8; i++) {
      flip(i); format(i);
      var score = penalty(m, size);
      if (score < low) { low = score; best = i; }
      flip(i);
    }
    flip(best); format(best);
    return m;
  }

  // The standard's four penalties: runs, 2x2 blocks, finder look-alikes, dark balance.
  function penalty(m, size) {
    var score = 0, dark = 0, x, y;
    function line(s) {
      (s.match(/0{5,}|1{5,}/g) || []).forEach(function (run) { score += run.length - 2; });
      for (var i = 0; i + 11 <= size; i++) {
        var w = s.substr(i, 11);
        if (w === '10111010000' || w === '00001011101') score += 40;
      }
    }
    for (y = 0; y < size; y++) {
      var row = '', col = '';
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

  root.rdvQr = function (text) {
    var bytes = new TextEncoder().encode(text);
    for (var l = 0; l < 2; l++) {
      var level = l ? 'L' : 'M';
      for (var v = 1; v <= 20; v++) {
        if (4 + (v < 10 ? 8 : 16) + bytes.length * 8 <= dataBytes(v, level) * 8) {
          return build(codewords(dataWords(bytes, v, level), v, level), v, level);
        }
      }
    }
    return null;
  };
})(typeof window !== 'undefined' ? window : globalThis);
