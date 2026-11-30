// qr-svg.mjs: Zero-dependency ISO/IEC 18004 QR Code encoder (Versions 1-10, Byte mode, ECC Level L)
// Renders crisp, self-contained <svg> strings compatible with strict `default-src 'none'` CSP.

// Level L table for Versions 1..10:
// [totalDataCodewords, ecCodewordsPerBlock, numBlocksGroup1, dataCwGroup1, numBlocksGroup2, dataCwGroup2, alignmentCenters]
const VERSION_TABLE_L = [
  null,
  [19, 7, 1, 19, 0, 0, []],
  [34, 10, 1, 34, 0, 0, [6, 18]],
  [55, 15, 1, 55, 0, 0, [6, 22]],
  [80, 20, 1, 80, 0, 0, [6, 26]],
  [108, 26, 1, 108, 0, 0, [6, 30]],
  [136, 18, 2, 68, 0, 0, [6, 34]],
  [156, 20, 2, 78, 0, 0, [6, 22, 38]],
  [194, 24, 2, 97, 0, 0, [6, 24, 42]],
  [232, 30, 2, 116, 0, 0, [6, 26, 46]],
  [274, 18, 2, 68, 2, 69, [6, 28, 50]],
];

// GF(256) log/exp tables with primitive polynomial 0x11d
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
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data, degree) {
  const gen = rsGeneratorPoly(degree);
  const rem = new Uint8Array(degree);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[degree - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < degree; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

class BitBuffer {
  constructor() {
    this.bytes = [];
    this.bitLen = 0;
  }
  put(num, length) {
    for (let i = length - 1; i >= 0; i--) {
      this.putBit(((num >>> i) & 1) === 1);
    }
  }
  putBit(bit) {
    const bufIndex = this.bitLen >>> 3;
    if (this.bytes.length <= bufIndex) this.bytes.push(0);
    if (bit) this.bytes[bufIndex] |= 0x80 >>> (this.bitLen & 7);
    this.bitLen++;
  }
}

function pickVersion(byteLength) {
  for (let v = 1; v <= 10; v++) {
    const totalDataCw = VERSION_TABLE_L[v][0];
    const countBits = v <= 9 ? 8 : 16;
    const neededBits = 4 + countBits + byteLength * 8;
    if (neededBits <= totalDataCw * 8) return v;
  }
  throw new RangeError(`QR payload too long (${byteLength} bytes; max 271 bytes)`);
}

function encodeCodewords(payloadBytes, version) {
  const [totalDataCw, ecCwPerBlock, g1Blocks, g1DataCw, g2Blocks, g2DataCw] = VERSION_TABLE_L[version];
  const bb = new BitBuffer();
  bb.put(0b0100, 4); // Byte mode
  bb.put(payloadBytes.length, version <= 9 ? 8 : 16);
  for (let i = 0; i < payloadBytes.length; i++) bb.put(payloadBytes[i], 8);

  const maxBits = totalDataCw * 8;
  const terminator = Math.min(4, maxBits - bb.bitLen);
  bb.put(0, terminator);
  while ((bb.bitLen & 7) !== 0) bb.putBit(false);

  const pads = [0xec, 0x11];
  let padIdx = 0;
  while (bb.bytes.length < totalDataCw) {
    bb.put(pads[padIdx & 1], 8);
    padIdx++;
  }

  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let i = 0; i < g1Blocks; i++) {
    const slice = Uint8Array.from(bb.bytes.slice(offset, offset + g1DataCw));
    offset += g1DataCw;
    dataBlocks.push(slice);
    ecBlocks.push(rsRemainder(slice, ecCwPerBlock));
  }
  for (let i = 0; i < g2Blocks; i++) {
    const slice = Uint8Array.from(bb.bytes.slice(offset, offset + g2DataCw));
    offset += g2DataCw;
    dataBlocks.push(slice);
    ecBlocks.push(rsRemainder(slice, ecCwPerBlock));
  }

  const out = [];
  const maxDataLen = Math.max(g1DataCw, g2DataCw);
  for (let col = 0; col < maxDataLen; col++) {
    for (let b = 0; b < dataBlocks.length; b++) {
      if (col < dataBlocks[b].length) out.push(dataBlocks[b][col]);
    }
  }
  for (let col = 0; col < ecCwPerBlock; col++) {
    for (let b = 0; b < ecBlocks.length; b++) {
      out.push(ecBlocks[b][col]);
    }
  }
  return out;
}

function formatInfoBits(mask) {
  // Level L = 01
  const data = (0b01 << 3) | mask;
  let rem = data << 10;
  for (let bit = 14; bit >= 10; bit--) {
    if ((rem >>> bit) & 1) rem ^= 0x537 << (bit - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function versionInfoBits(version) {
  let rem = version << 12;
  for (let bit = 17; bit >= 12; bit--) {
    if ((rem >>> bit) & 1) rem ^= 0x1f25 << (bit - 12);
  }
  return (version << 12) | rem;
}

function placeFunctionPatterns(version) {
  const size = version * 4 + 17;
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunc = (r, c, dark) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    modules[r][c] = dark ? 1 : 0;
    isFunc[r][c] = 1;
  };

  const drawFinder = (topR, leftC) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const inside = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const ring = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const core = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunc(topR + dr, leftC + dc, inside && (ring || core));
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  const centers = VERSION_TABLE_L[version][6];
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      const cr = centers[i];
      const cc = centers[j];
      if (
        (cr === 6 && cc === 6) ||
        (cr === 6 && cc === size - 7) ||
        (cr === size - 7 && cc === 6)
      ) {
        continue;
      }
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(cr + dr, cc + dc, dist !== 1);
        }
      }
    }
  }

  // Reserve format info & dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, size - 1 - i, false);
    setFunc(size - 1 - i, 8, false);
  }
  setFunc(size - 8, 8, true); // Dark module

  if (version >= 7) {
    const vBits = versionInfoBits(version);
    for (let i = 0; i < 18; i++) {
      const dark = ((vBits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(b, a, dark);
      setFunc(a, b, dark);
    }
  }

  return { size, modules, isFunc };
}

function writeFormatBits(modules, size, mask) {
  const bits = formatInfoBits(mask);
  for (let i = 0; i <= 5; i++) modules[8][i] = (bits >>> i) & 1;
  modules[8][7] = (bits >>> 6) & 1;
  modules[8][8] = (bits >>> 7) & 1;
  modules[7][8] = (bits >>> 8) & 1;
  for (let i = 9; i < 15; i++) modules[14 - i][8] = (bits >>> i) & 1;

  for (let i = 0; i < 8; i++) modules[8][size - 1 - i] = (bits >>> i) & 1;
  for (let i = 8; i < 15; i++) modules[size - 15 + i][8] = (bits >>> i) & 1;
  modules[size - 8][8] = 1;
}

function maskBit(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function penaltyScore(modules, size) {
  let score = 0;
  // Rule 1: adjacent runs in rows & cols
  for (let r = 0; r < size; r++) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c++) {
    let runColor = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  // Rule 2: 2x2 blocks
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
        score += 3;
      }
    }
  }
  return score;
}

export function encodeQrMatrix(text) {
  const payload = Buffer.from(String(text || ''), 'utf8');
  const version = pickVersion(payload.length);
  const codewords = encodeCodewords(payload, version);
  const { size, modules: baseModules, isFunc } = placeFunctionPatterns(version);

  // Place data bits in upward/downward 2-column zig-zag
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (isFunc[r][c]) continue;
        let dark = false;
        if (bitIdx < totalBits) {
          dark = ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) === 1;
          bitIdx++;
        }
        baseModules[r][c] = dark ? 1 : 0;
      }
    }
    upward = !upward;
  }

  let bestMatrix = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = baseModules.map((row) => Uint8Array.from(row));
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!isFunc[r][c] && maskBit(mask, r, c)) {
          candidate[r][c] ^= 1;
        }
      }
    }
    writeFormatBits(candidate, size, mask);
    const s = penaltyScore(candidate, size);
    if (s < bestScore) {
      bestScore = s;
      bestMatrix = candidate;
    }
  }

  return { version, size, modules: bestMatrix };
}

export function renderQrSvg(text, { margin = 3, darkColor = '#0F172A', lightColor = '#FFFFFF', pixelSize = 240 } = {}) {
  const { size, modules } = encodeQrMatrix(text);
  const total = size + margin * 2;
  const parts = [];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) {
        parts.push(`M${c + margin} ${r + margin}h1v1h-1z`);
      }
    }
  }
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${pixelSize}" height="${pixelSize}" shape-rendering="crispEdges" role="img" aria-label="QR Code">`,
    `<rect width="${total}" height="${total}" rx="2" fill="${lightColor}"/>`,
    `<path d="${parts.join('')}" fill="${darkColor}"/>`,
    `</svg>`,
  ].join('');
}
