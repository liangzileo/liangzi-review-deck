/**
 * Minimal zero-dependency QR Code generator (Byte mode, ECC Level M, Versions 1..6)
 * Produces clean inline SVG for local LAN URLs (up to 106 UTF-8 bytes).
 */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  return (a === 0 || b === 0) ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(deg) {
  let poly = [1];
  for (let i = 0; i < deg; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsEncode(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const res = new Uint8Array(data.length + ecLen);
  res.set(data);
  for (let i = 0; i < data.length; i++) {
    const coef = res[i];
    if (coef !== 0) {
      for (let j = 1; j < gen.length; j++) {
        res[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  return res.slice(data.length);
}

// Level M specs for Versions 1..6: [version, dataCodewords, ecPerBlock, blocks, alignmentCenters]
const VERSION_SPECS = [
  { v: 1, totalData: 16,  ecPerBlock: 10, blocks: 1, align: [] },
  { v: 2, totalData: 28,  ecPerBlock: 16, blocks: 1, align: [6, 18] },
  { v: 3, totalData: 44,  ecPerBlock: 26, blocks: 1, align: [6, 22] },
  { v: 4, totalData: 64,  ecPerBlock: 18, blocks: 2, align: [6, 26] },
  { v: 5, totalData: 86,  ecPerBlock: 24, blocks: 2, align: [6, 30] },
  { v: 6, totalData: 108, ecPerBlock: 16, blocks: 4, align: [6, 34] },
];

function formatBits(mask) {
  // ECC Level M = 00
  const data = (0b00 << 3) | mask;
  let d = data << 10;
  const poly = 0b10100110111;
  for (let i = 14; i >= 10; i--) {
    if ((d >> i) & 1) d ^= poly << (i - 10);
  }
  return ((data << 10) | d) ^ 0b101010000010010;
}

function generateQRMatrix(text) {
  const bytes = Buffer.from(text, 'utf8');
  const spec = VERSION_SPECS.find((s) => bytes.length + 2 <= s.totalData);
  if (!spec) throw new Error('Text too long for compact QR encoder');

  // Build bitstream: mode 0100 (byte), 8-bit length, payload, terminator, pad bytes
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);
  const maxBits = spec.totalData * 8;
  for (let i = 0; i < 4 && bits.length < maxBits; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const dataCW = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
    dataCW.push(byte);
  }
  const padBytes = [0xec, 0x11];
  let pi = 0;
  while (dataCW.length < spec.totalData) {
    dataCW.push(padBytes[pi % 2]);
    pi++;
  }

  // Split into blocks & interleave
  const blockSize = Math.floor(spec.totalData / spec.blocks);
  const dataBlocks = [];
  const ecBlocks = [];
  for (let b = 0; b < spec.blocks; b++) {
    const slice = Uint8Array.from(dataCW.slice(b * blockSize, (b + 1) * blockSize));
    dataBlocks.push(slice);
    ecBlocks.push(rsEncode(slice, spec.ecPerBlock));
  }
  const finalCW = [];
  for (let i = 0; i < blockSize; i++) {
    for (let b = 0; b < spec.blocks; b++) finalCW.push(dataBlocks[b][i]);
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (let b = 0; b < spec.blocks; b++) finalCW.push(ecBlocks[b][i]);
  }

  const size = 17 + 4 * spec.v;
  const grid = Array.from({ length: size }, () => new Int8Array(size).fill(-1));
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));

  const setMod = (r, c, val, isFunc = true) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    grid[r][c] = val ? 1 : 0;
    if (isFunc) reserved[r][c] = 1;
  };

  // Finder patterns + separators
  const placeFinder = (r0, c0) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const rr = r0 + r, cc = c0 + c;
        if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
        const inOuter = r >= 0 && r <= 6 && c >= 0 && c <= 6;
        const onBorder = r === 0 || r === 6 || c === 0 || c === 6;
        const inCore = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        setMod(rr, cc, inOuter && (onBorder || inCore), true);
      }
    }
  };
  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setMod(6, i, i % 2 === 0, true);
    setMod(i, 6, i % 2 === 0, true);
  }

  // Alignment patterns
  for (const r of spec.align) {
    for (const c of spec.align) {
      if (reserved[r][c]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const val = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setMod(r + dr, c + dc, val, true);
        }
      }
    }
  }

  // Reserve format info & dark module
  for (let i = 0; i < 9; i++) {
    if (i !== 6) {
      reserved[8][i] = 1;
      reserved[i][8] = 1;
    }
  }
  for (let i = 0; i < 8; i++) {
    reserved[8][size - 1 - i] = 1;
    reserved[size - 1 - i][8] = 1;
  }
  setMod(size - 8, 8, true, true);

  // Place data bits in zigzag
  const allBits = [];
  for (const cw of finalCW) {
    for (let i = 7; i >= 0; i--) allBits.push((cw >> i) & 1);
  }
  let bitIdx = 0;
  let upward = true;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (let step = 0; step < size; step++) {
      const r = upward ? (size - 1 - step) : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (!reserved[r][c]) {
          grid[r][c] = bitIdx < allBits.length ? allBits[bitIdx++] : 0;
        }
      }
    }
    upward = !upward;
  }

  // Pick mask 0..7 with lowest simple penalty
  const maskFns = [
    (r, c) => (r + c) % 2 === 0,
    (r, c) => r % 2 === 0,
    (r, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
    (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
    (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
  ];

  let bestGrid = null;
  let bestScore = Infinity;
  for (let m = 0; m < 8; m++) {
    const g = grid.map((row) => Int8Array.from(row));
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!reserved[r][c] && maskFns[m](r, c)) g[r][c] ^= 1;
      }
    }
    // Write format info
    const fb = formatBits(m);
    const bit = (i) => (fb >> i) & 1;
    // Top-left horizontal & vertical
    const coordsA = [
      [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
      [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
    ];
    for (let i = 0; i < 15; i++) {
      const [r, c] = coordsA[i];
      g[r][c] = bit(14 - i);
    }
    for (let i = 0; i < 8; i++) g[8][size - 1 - i] = bit(i);
    for (let i = 0; i < 7; i++) g[size - 1 - i][8] = bit(14 - i);

    // Balance & run-length penalty
    let score = 0;
    let dark = 0;
    for (let r = 0; r < size; r++) {
      let run = 1;
      for (let c = 0; c < size; c++) {
        if (g[r][c]) dark++;
        if (c > 0 && g[r][c] === g[r][c - 1]) {
          run++;
          if (run === 5) score += 3;
          else if (run > 5) score += 1;
        } else run = 1;
      }
    }
    for (let c = 0; c < size; c++) {
      let run = 1;
      for (let r = 1; r < size; r++) {
        if (g[r][c] === g[r - 1][c]) {
          run++;
          if (run === 5) score += 3;
          else if (run > 5) score += 1;
        } else run = 1;
      }
    }
    const pct = (dark * 100) / (size * size);
    score += Math.floor(Math.abs(pct - 50) / 5) * 10;
    if (score < bestScore) {
      bestScore = score;
      bestGrid = g;
    }
  }
  return bestGrid;
}

function generateQRSvg(text, modulePx = 8, margin = 4) {
  const mat = generateQRMatrix(text);
  const n = mat.length;
  const dim = (n + margin * 2) * modulePx;
  let rects = '';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (mat[r][c]) {
        rects += `<rect x="${(c + margin) * modulePx}" y="${(r + margin) * modulePx}" width="${modulePx}" height="${modulePx}"/>`;
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="${dim}" height="${dim}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#ffffff"/><g fill="#111111">${rects}</g></svg>`;
}

module.exports = { generateQRMatrix, generateQRSvg };
