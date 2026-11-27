// png-squeeze entry: a lossless PNG re-encoder for 1280x720 RGBA screenshots.
//
// Strategy (all code below is original, written for this entry):
//  1. Decode the input PNG (stored, colour type 6) to raw RGBA.
//  2. Analyse the pixels: opaque? grey? how many distinct colours? one transparent key?
//  3. Try the lossless forms that can hold the image exactly:
//       - palette (type 3) when at most 256 colours, ordered by count and by luminance
//       - grey (type 0) / grey+alpha (type 4) when every pixel is grey
//       - RGB (type 2, plus a tRNS key when one transparent value exists) / RGBA (type 6)
//  4. For each form, filter every row with each of the five PNG filters plus the
//     minimum-sum and fewest-distinct-pairs per-row heuristics, rank the filtered
//     streams by a zero-order entropy estimate, and deflate the best few with
//     zlib level 9 (default and filtered strategies), keeping the smallest file.
//  5. Deterministic: no clock, no randomness; identical input gives identical bytes.
//
// Usage: node main.ts  (reads $MAKEFUN_INPUT_DIR or /input, writes
// $MAKEFUN_OUTPUT_DIR or /output, one image.png per instance id).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, createDeflate, deflateSync, inflateSync } from 'node:zlib';

const DEBUG = process.env.PNGS_DEBUG === '1';
const dbg = (...a) => { if (DEBUG) console.error(...a); };

// ---------------------------------------------------------------- PNG writing
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------- PNG reading
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Decode any 8-bit non-interlaced PNG of colour type 0/2/3/4/6 to RGBA.
function decodePng(bytes) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(`bad CRC in ${type}`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], interlace: data[12] };
      if (header.depth !== 8 || header.interlace !== 0) throw new Error('unsupported IHDR');
      if (!(header.colourType in CHANNELS)) throw new Error('unsupported colour type');
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error(`unsupported chunk ${type}`);
  }
  if (!header || idat.length === 0 || !ended) throw new Error('incomplete PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('IDAT inflates to wrong size');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error(`row ${y} filter ${ft}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i] * 3;
      rgba[d] = palette[e]; rgba[d + 1] = palette[e + 1]; rgba[d + 2] = palette[e + 2];
      rgba[d + 3] = trns !== null && samples[i] < trns.length ? trns[samples[i]] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- analysis
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0; i < n; i++) {
    const d = i * 4;
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}

// The one fully transparent value the image may key by tRNS: every non-opaque
// pixel is that exact value at alpha 0, and no opaque pixel shares the value.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

// Palette form: transparent entries first (by alpha), then by `order`.
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// ---------------------------------------------------------------- filtering
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    if (prev === null) { out.set(cur); return; }
    for (let i = 0; i < n; i++) out[i] = cur[i] - prev[i];
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

// Filter `samples` per row by `choice`: a fixed type 0-4, 'minsum', 'pairs' or
// 'brute' (each filter tried and weighed by a level-4 deflate of the row after
// the 32 KiB written before it, the smallest kept). Returns the filtered
// stream (filter byte + row, per row).
function filterImage(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const trialB = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    if (choice === 'brute') {
      const before = raw.subarray(Math.max(0, at - 32768), at);
      const opts = before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before };
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trial[t]);
        trialB[t].set(trial[t], 1);
        const cost = deflateSync(trialB[t], opts).length;
        if (cost < best) { best = cost; type = t; }
      }
      raw[at] = type;
      raw.set(trial[type], at + 1);
      continue;
    }
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const cost = choice === 'minsum' ? signedSum(trial[t]) : pairsOf(trial[t], seen, ++stamp);
      if (cost < best) { best = cost; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// Zero-order entropy estimate of a byte stream, in bytes (Huffman-ish cost).
function entropyBytes(data) {
  const freq = new Uint32Array(256);
  for (let i = 0; i < data.length; i++) freq[data[i]]++;
  let bits = 0;
  const total = data.length;
  for (let f = 0; f < 256; f++) {
    const c = freq[f];
    if (c !== 0) bits += c * Math.log2(total / c);
  }
  return bits / 8;
}

// ---------------------------------------------------------------- encoding
// Deflate `data` at level 9, ending the current deflate block every `blockSize`
// bytes (a sync flush starts a fresh block with fresh Huffman tables) when
// blockSize > 0; a plain one-shot deflate otherwise.
function deflateBlocked(data, blockSize, strategy) {
  if (blockSize <= 0) return Promise.resolve(deflateSync(data, { level: 9, memLevel: 9, strategy }));
  return new Promise((resolve, reject) => {
    const d = createDeflate({ level: 9, memLevel: 9, strategy });
    const chunks = [];
    d.on('data', (c) => chunks.push(c));
    d.on('error', reject);
    d.on('end', () => resolve(Buffer.concat(chunks)));
    let at = 0;
    const step = () => {
      while (at < data.length) {
        const end = Math.min(data.length, at + blockSize);
        d.write(data.subarray(at, end));
        at = end;
        if (at < data.length) {
          d.flush(constants.Z_SYNC_FLUSH, step);
          return;
        }
      }
      d.end();
    };
    step();
  });
}

// ---------------------------------------------------------------- my DEFLATE
// An optimal-parsing DEFLATE compressor written from first principles
// (RFC 1951), used as an extra candidate alongside zlib: hash-chain LZ77
// match finding (best match per distance band), a dynamic-programming
// optimal parse iterated against the Huffman costs it produces, and
// per-block dynamic/fixed Huffman encoding, measured exactly. Every output
// is verified by inflating it and comparing byte-for-byte before use.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_CODE = new Uint16Array(259);
const LEN_RANGE_MAX = []; // [maxLenInRange, code] pairs, ascending
const LEN_RANGE_MAX_ONLY = []; // flat range maxima, for the hot DP loop
{
  for (let c = 0; c < 29; c++) {
    const base = LEN_BASE[c];
    const next = c === 28 ? 259 : LEN_BASE[c + 1];
    for (let l = base; l < next && l <= 258; l++) LEN_CODE[l] = 257 + c;
    LEN_RANGE_MAX.push([Math.min(next - 1, 258), 257 + c]);
    LEN_RANGE_MAX_ONLY.push(Math.min(next - 1, 258));
  }
}
const DIST_CODE = new Uint8Array(32769);
{
  for (let c = 0; c < 30; c++) {
    const base = DIST_BASE[c];
    const next = c === 29 ? 32769 : DIST_BASE[c + 1];
    for (let d = base; d < next; d++) DIST_CODE[d] = c;
  }
}

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// Huffman code lengths from frequencies (heap + zlib-style length-limit fix).
function huffmanLengths(freq, maxLen) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const heap = [];
  const push = (w, s) => {
    heap.push([w, s]);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p][0] <= heap[i][0]) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    return top;
  };
  let symbols = 0;
  for (let s = 0; s < n; s++) if (freq[s] > 0) { push(freq[s], s); symbols++; }
  if (symbols === 0) return lengths;
  if (symbols === 1) { lengths[heap[0][1]] = 1; return lengths; }
  const parent = new Int32Array(2 * n).fill(-1);
  const weight = new Float64Array(2 * n);
  for (let s = 0; s < n; s++) if (freq[s] > 0) weight[s] = freq[s];
  heap.length = 0;
  for (let s = 0; s < n; s++) if (freq[s] > 0) push(freq[s], s);
  let next = n;
  while (heap.length > 1) {
    const a = pop(), b = pop();
    weight[next] = a[0] + b[0];
    parent[a[1]] = next;
    parent[b[1]] = next;
    push(weight[next], next);
    next++;
  }
  const root = heap[0][1];
  for (let s = 0; s < n; s++) {
    if (freq[s] === 0) continue;
    let d = 0, x = s;
    while (x !== root) { x = parent[x]; d++; }
    lengths[s] = d;
  }
  const bits = new Uint32Array(maxLen + 1);
  let overflow = 0;
  for (let s = 0; s < n; s++) {
    const l = lengths[s];
    if (l === 0) continue;
    if (l > maxLen) { overflow++; bits[maxLen]++; }
    else bits[l]++;
  }
  if (overflow > 0) {
    while (overflow > 0) {
      let m = maxLen - 1;
      while (bits[m] === 0) m--;
      bits[m]--;
      bits[m + 1] += 2;
      bits[maxLen]--;
      overflow -= 2;
    }
    const order = [];
    for (let s = 0; s < n; s++) if (freq[s] > 0) order.push(s);
    order.sort((a, b) => freq[b] - freq[a] || a - b);
    let idx = 0;
    for (let l = 1; l <= maxLen; l++) {
      for (let k = 0; k < bits[l]; k++) lengths[order[idx++]] = l;
    }
  }
  return lengths;
}

// Canonical codes from lengths; codes are bit-reversed for LSB-first emission.
function canonicalCodes(lengths) {
  const n = lengths.length;
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Uint32Array(maxLen + 1);
  for (let s = 0; s < n; s++) if (lengths[s] > 0) blCount[lengths[s]]++;
  const nextCode = new Uint32Array(maxLen + 1);
  let code = 0;
  for (let l = 1; l <= maxLen; l++) {
    code = (code + blCount[l - 1]) << 1;
    nextCode[l] = code;
  }
  const codes = new Uint32Array(n);
  for (let s = 0; s < n; s++) {
    const l = lengths[s];
    if (l === 0) continue;
    const c = nextCode[l]++;
    let r = 0;
    for (let i = 0; i < l; i++) r = (r << 1) | ((c >> i) & 1);
    codes[s] = r;
  }
  return { codes, lengths };
}

class BitWriter {
  constructor(capacity) {
    this.out = new Uint8Array(capacity);
    this.pos = 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  write(value, len) {
    this.bitBuf |= (value & ((len === 32 ? 0xffffffff : (1 << len) - 1))) << this.bitCnt;
    this.bitCnt += len;
    while (this.bitCnt >= 8) {
      this.out[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  align() {
    if (this.bitCnt > 0) {
      this.out[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }
  bytes() { return this.out.subarray(0, this.pos); }
}

// Distance bands: the best match in each band is a DP candidate. A shorter
// match nearby is often cheaper than a long one far away, and the longest
// match alone hides it.
const BANDS = [32, 512, 4096, 32768];
function findMatches(data, maxChain) {
  const n = data.length;
  const bandLen = BANDS.map(() => new Uint16Array(n));
  const bandDist = BANDS.map(() => new Uint16Array(n));
  const HASH_BITS = 15;
  const head = new Int32Array(1 << HASH_BITS).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const hashAt = (i) => (((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & ((1 << HASH_BITS) - 1));
  const read32 = (p) => data[p] | (data[p + 1] << 8) | (data[p + 2] << 16) | (data[p + 3] << 24);
  const maxLen = Math.min(258, n);
  for (let i = 0; i < n; i++) {
    if (i + 2 < n) {
      const h = hashAt(i);
      let cur = head[h];
      prev[i] = cur;
      head[h] = i;
      if (cur !== -1 && i + 3 <= n) {
        const bests = [2, 2, 2, 2];
        const bestDists = [0, 0, 0, 0];
        let chain = maxChain;
        const limit = i - 32768;
        while (cur >= limit && cur !== -1 && chain-- > 0) {
          if (data[cur] === data[i] && data[cur + 1] === data[i + 1] && data[cur + bests[3]] === data[i + bests[3]]) {
            let len = 3;
            const cap = Math.min(maxLen, n - i);
            while (len + 4 <= cap && cur + len + 4 <= n && read32(cur + len) === read32(i + len)) len += 4;
            while (len < cap && data[cur + len] === data[i + len]) len++;
            const dist = i - cur;
            for (let b = 0; b < BANDS.length; b++) {
              if (dist <= BANDS[b] && len > bests[b]) { bests[b] = len; bestDists[b] = dist; }
            }
            if (len >= cap) break;
            if (bests[3] >= 32) chain = Math.min(chain, 64);
          }
          cur = prev[cur];
        }
        for (let b = 0; b < BANDS.length; b++) {
          if (bests[b] >= 3) { bandLen[b][i] = bests[b]; bandDist[b][i] = bestDists[b]; }
        }
      }
    }
  }
  return { matchLen: bandLen[3], matchDist: bandDist[3], matchLen2: bandLen[1], matchDist2: bandDist[1], bandLen, bandDist };
}

// Optimal-parsing DP: minimum-cost tokenisation of `data` given per-symbol
// bit costs. For each match candidate it tries the longest length of every
// length-code range up to the match length (only the range maxima can be
// optimal for a fixed distance cost).
function optimalParse(data, matchLen, matchDist, litCost, lenCost, distCost, matchLen2, matchDist2, bandLen, bandDist) {
  const n = data.length;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const prevPos = new Int32Array(n + 1);
  const tokLen = new Uint16Array(n + 1); // 0 = literal, else match length
  const tokDist = new Uint16Array(n + 1);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const c = cost[i];
    if (c === Infinity) continue;
    const lc = c + litCost[data[i]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; prevPos[i + 1] = i; tokLen[i + 1] = 0; tokDist[i + 1] = 0; }
    // Try each band's best match (deduped by distance), without allocating
    // a candidate list per position: the DP is the hot loop.
    for (let b = 0; b < BANDS.length; b++) {
      const L = bandLen[b][i];
      if (L < 3) continue;
      const D = bandDist[b][i];
      let dup = false;
      for (let b2 = 0; b2 < b; b2++) if (bandDist[b2][i] === D) { dup = true; break; }
      if (dup) continue;
      const dc = distCost[D];
      let prevMax = 2;
      for (let r = 0; r < LEN_RANGE_MAX_ONLY.length; r++) {
        const rangeMax = LEN_RANGE_MAX_ONLY[r];
        if (rangeMax <= prevMax) continue;
        const l = L < rangeMax ? L : rangeMax;
        if (l <= prevMax) continue;
        const mc = c + lenCost[l] + dc;
        if (mc < cost[i + l]) { cost[i + l] = mc; prevPos[i + l] = i; tokLen[i + l] = l; tokDist[i + l] = D; }
        prevMax = l;
        if (l >= L) break;
      }
    }
  }
  const tokens = [];
  let i = n;
  while (i > 0) {
    const p = prevPos[i];
    const l = tokLen[i];
    if (l === 0) tokens.push([0, data[p], 0]);
    else tokens.push([1, l, tokDist[i]]);
    i = p;
  }
  tokens.reverse();
  return tokens;
}

function fixedCosts() {
  const litCost = new Float64Array(286);
  for (let s = 0; s < 144; s++) litCost[s] = 8;
  for (let s = 144; s < 256; s++) litCost[s] = 9;
  for (let s = 256; s < 280; s++) litCost[s] = 7;
  for (let s = 280; s < 286; s++) litCost[s] = 8;
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenCost[l] = litCost[LEN_CODE[l]] + LEN_EXTRA[LEN_CODE[l] - 257];
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) distCost[d] = 5 + DIST_EXTRA[DIST_CODE[d]];
  return { litCost, lenCost, distCost };
}

function costsFromLengths(litLengths, distLengths) {
  // A symbol the previous parse never used has length 0; pricing it at 0
  // would make the DP chase it. Floor unused symbols at their fixed-Huffman
  // cost, so the DP only uses them when they really pay.
  const litCost = new Float64Array(286);
  for (let s = 0; s < 286; s++) {
    const fixed = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
    litCost[s] = litLengths[s] > 0 ? litLengths[s] : fixed;
  }
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) {
    const code = LEN_CODE[l];
    lenCost[l] = litCost[code] + LEN_EXTRA[code - 257];
  }
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const code = DIST_CODE[d];
    distCost[d] = (distLengths[code] > 0 ? distLengths[code] : 5) + DIST_EXTRA[code];
  }
  return { litCost, lenCost, distCost };
}

function tokenFrequencies(tokens) {
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  for (const [m, v, d] of tokens) {
    if (m === 0) litFreq[v]++;
    else { litFreq[LEN_CODE[v]]++; distFreq[DIST_CODE[d]]++; }
  }
  litFreq[256]++; // end of block
  return { litFreq, distFreq };
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function writeDynamicBlock(bw, tokens, litLengths, distLengths) {
  const { codes: litCodes } = canonicalCodes(litLengths);
  const { codes: distCodes } = canonicalCodes(distLengths);
  let hlit = 286;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  const all = new Uint8Array(hlit + hdist);
  all.set(litLengths.subarray(0, hlit), 0);
  all.set(distLengths.subarray(0, hdist), hlit);
  const rle = []; // [symbol, extraBits, extraValue]
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) { const take = Math.min(left, 138); rle.push([18, 7, take - 11]); left -= take; }
      if (left >= 3) { rle.push([17, 3, left - 3]); left = 0; }
      while (left > 0) { rle.push([0, 0, 0]); left--; }
    } else {
      rle.push([v, 0, 0]);
      let left = run - 1;
      while (left >= 3) { const take = Math.min(left, 6); rle.push([16, 2, take - 3]); left -= take; }
      while (left > 0) { rle.push([v, 0, 0]); left--; }
    }
    i += run;
  }
  const clFreq = new Uint32Array(19);
  for (const [s] of rle) clFreq[s]++;
  const clLengths = huffmanLengths(clFreq, 7);
  const { codes: clCodes } = canonicalCodes(clLengths);
  let hclen = 19;
  while (hclen > 4 && clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;
  bw.write(hlit - 257, 5);
  bw.write(hdist - 1, 5);
  bw.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.write(clLengths[CL_ORDER[k]], 3);
  for (const [s, eb, ev] of rle) {
    bw.write(clCodes[s], clLengths[s]);
    if (eb > 0) bw.write(ev, eb);
  }
  for (const [m, v, d] of tokens) {
    if (m === 0) {
      bw.write(litCodes[v], litLengths[v]);
    } else {
      const code = LEN_CODE[v];
      bw.write(litCodes[code], litLengths[code]);
      const eb = LEN_EXTRA[code - 257];
      if (eb > 0) bw.write(v - LEN_BASE[code - 257], eb);
      const dc = DIST_CODE[d];
      bw.write(distCodes[dc], distLengths[dc]);
      const deb = DIST_EXTRA[dc];
      if (deb > 0) bw.write(d - DIST_BASE[dc], deb);
    }
  }
  bw.write(litCodes[256], litLengths[256]);
}

const FIXED_LIT = new Uint8Array(286);
const FIXED_DIST = new Uint8Array(30);
{
  for (let s = 0; s < 144; s++) FIXED_LIT[s] = 8;
  for (let s = 144; s < 256; s++) FIXED_LIT[s] = 9;
  for (let s = 256; s < 280; s++) FIXED_LIT[s] = 7;
  for (let s = 280; s < 286; s++) FIXED_LIT[s] = 8;
  FIXED_DIST.fill(5);
}
function fixedBlockBits(tokens) {
  let bits = 3; // header
  for (const [m, v, d] of tokens) {
    if (m === 0) bits += FIXED_LIT[v];
    else {
      const code = LEN_CODE[v];
      bits += FIXED_LIT[code] + LEN_EXTRA[code - 257];
      bits += 5 + DIST_EXTRA[DIST_CODE[d]];
    }
  }
  bits += 7; // end block
  return bits;
}
function writeFixedBlock(bw, tokens) {
  const { codes: litCodes } = canonicalCodes(FIXED_LIT);
  const { codes: distCodes } = canonicalCodes(FIXED_DIST);
  for (const [m, v, d] of tokens) {
    if (m === 0) bw.write(litCodes[v], FIXED_LIT[v]);
    else {
      const code = LEN_CODE[v];
      bw.write(litCodes[code], FIXED_LIT[code]);
      const eb = LEN_EXTRA[code - 257];
      if (eb > 0) bw.write(v - LEN_BASE[code - 257], eb);
      const dc = DIST_CODE[d];
      bw.write(distCodes[dc], 5);
      const deb = DIST_EXTRA[dc];
      if (deb > 0) bw.write(d - DIST_BASE[dc], deb);
    }
  }
  bw.write(litCodes[256], 7);
}

// Deflate `data` with optimal parsing. `blockBytes` splits the token stream
// into blocks by input bytes (each block gets its own Huffman tables);
// each block is encoded dynamically or fixed, whichever is smaller exactly.
function deflateOptimal(data, { maxChain = 256, blockBytes = 500000, iters = 2 } = {}) {
  const n = data.length;
  const { matchLen, matchDist, matchLen2, matchDist2, bandLen, bandDist } = findMatches(data, maxChain);
  let { litCost, lenCost, distCost } = fixedCosts();
  let tokens;
  for (let iter = 0; iter < iters; iter++) {
    tokens = optimalParse(data, matchLen, matchDist, litCost, lenCost, distCost, matchLen2, matchDist2, bandLen, bandDist);
    const { litFreq, distFreq } = tokenFrequencies(tokens);
    const litLengths = huffmanLengths(litFreq, 15);
    const distLengths = huffmanLengths(distFreq, 15);
    ({ litCost, lenCost, distCost } = costsFromLengths(litLengths, distLengths));
  }
  const blocks = [];
  let cur = [];
  let curBytes = 0;
  for (const tok of tokens) {
    const b = tok[0] === 0 ? 1 : tok[1];
    if (curBytes + b > blockBytes && cur.length > 0) { blocks.push(cur); cur = []; curBytes = 0; }
    cur.push(tok);
    curBytes += b;
  }
  if (cur.length > 0) blocks.push(cur);
  const bw = new BitWriter(n + 1024);
  bw.write(0x78, 8); bw.write(0x9c, 8); // zlib header
  for (let bi = 0; bi < blocks.length; bi++) {
    const blk = blocks[bi];
    const last = bi === blocks.length - 1;
    const { litFreq, distFreq } = tokenFrequencies(blk);
    const litLengths = huffmanLengths(litFreq, 15);
    const distLengths = huffmanLengths(distFreq, 15);
    if (distLengths.every((l) => l === 0)) distLengths[0] = 1; // no matches: still need one distance code
    const scratch = new BitWriter(n + 1024);
    scratch.write(last ? 1 : 0, 1);
    scratch.write(2, 2);
    writeDynamicBlock(scratch, blk, litLengths, distLengths);
    const dynBits = scratch.bitCnt + scratch.pos * 8;
    const fixBits = fixedBlockBits(blk);
    bw.write(last ? 1 : 0, 1);
    if (dynBits <= fixBits) {
      bw.write(2, 2);
      writeDynamicBlock(bw, blk, litLengths, distLengths);
    } else {
      bw.write(1, 2);
      writeFixedBlock(bw, blk);
    }
  }
  bw.align();
  const body = bw.bytes();
  const out = new Uint8Array(body.length + 4);
  out.set(body, 0);
  const ad = adler32(data);
  out[body.length] = (ad >>> 24) & 0xff;
  out[body.length + 1] = (ad >>> 16) & 0xff;
  out[body.length + 2] = (ad >>> 8) & 0xff;
  out[body.length + 3] = ad & 0xff;
  return out;
}

const BRUTE = process.env.PNGS_BRUTE === '1';
const OPT = process.env.PNGS_OPT !== '0'; // my optimal deflater on/off (dev switch)
const FLUSH = parseInt(process.env.PNGS_FLUSH ?? '0', 10) || 0;
const TOPN = parseInt(process.env.PNGS_TOP ?? '2', 10) || 2;
const CHANNEL_FILTERS = BRUTE ? [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'] : [0, 1, 2, 3, 4, 'minsum', 'pairs'];
const PALETTE_FILTERS = BRUTE ? [0, 'minsum', 'pairs', 'brute'] : [0, 'minsum', 'pairs'];

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// Encode one image; returns the smallest PNG bytes found.
async function encodeImage(rgba, width, height) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters: PALETTE_FILTERS });
    }
    if (!grey) {
      // Palette is at most a third of the bytes of RGB: no channel form is tried.
      return bestOfForms(forms, width, height);
    }
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: grey ? [...CHANNEL_FILTERS, 'brute'] : CHANNEL_FILTERS });
  return bestOfForms(forms, width, height);
}

async function bestOfForms(forms, width, height) {
  let best = null;
  for (const form of forms) {
    const overhead = chunkBytes(form) + 8 + 25 + 12; // signature + IHDR + IEND
    // Filter every choice, rank by a level-1 deflate (cheap, LZ77-aware),
    // deflate the best few at level 9. Filter 0 is always tried: on flat
    // images its long runs of identical bytes beat every predictor.
    const ranked = [];
    for (const choice of form.filters) {
      const data = filterImage(form.samples, width, height, form.bpp, choice);
      ranked.push({ choice, data, l1: deflateSync(data, { level: 1 }).length });
    }
    ranked.sort((a, b) => a.l1 - b.l1);
    // Small forms (palette/grey, ~1 MB streams) get one extra candidate: on
    // them the level-1 ranking sometimes misleads (i004's winner ranks 3rd),
    // and an extra level-9 deflate there costs ~0.3 s. Large channel forms
    // keep TOPN to protect the 60 s budget.
    const topN = form.bpp >= 3 ? TOPN : Math.max(TOPN, 3);
    const top = ranked.slice(0, topN);
    if (!top.some((r) => r.choice === 0)) {
      const zero = ranked.find((r) => r.choice === 0);
      if (zero !== undefined) top.push(zero);
    }
    for (const [ti, { choice, data, l1 }] of top.entries()) {
      for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED]) {
        const zlib = await deflateBlocked(data, FLUSH, strategy);
        const total = zlib.length + overhead;
        dbg(`  ct=${form.colourType} filter=${choice} strat=${strategy} L1=${l1} zlib=${zlib.length} total=${total}`);
        if (best === null || total < best.total) {
          best = { total, png: pngOfForm(width, height, form, new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length)) };
        }
      }
      // My optimal-parsing deflater, on the best-ranked candidate only, and
      // only for large streams (the 1280x720 channel forms): on small palette
      // streams it saves little and its cost is not worth the seconds. The
      // output is verified by inflating it and comparing byte-for-byte;
      // anything invalid or larger is discarded.
      if (OPT && ti === 0 && data.length > 2000000) {
        try {
          const opt = deflateOptimal(data, { maxChain: 256, blockBytes: 500000, iters: 2 });
          const back = inflateSync(opt, { maxOutputLength: data.length + 1 });
          // inflateSync already checks the adler32 of the decompressed data;
          // the native memcmp below confirms the bytes, not just the checksum.
          const ok = back.length === data.length && Buffer.from(back).equals(Buffer.from(data.buffer, data.byteOffset, data.length));
          const total = opt.length + overhead;
          dbg(`  ct=${form.colourType} filter=${choice} optimal L1=${l1} opt=${opt.length} total=${total} rt=${ok}`);
          if (ok && (best === null || total < best.total)) {
            best = { total, png: pngOfForm(width, height, form, opt) };
          }
        } catch (e) {
          dbg(`  ct=${form.colourType} filter=${choice} optimal failed: ${e.message}`);
        }
      }
    }
  }
  return best.png;
}

// ---------------------------------------------------------------- main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
async function main() {
  const t0 = Date.now();
  for (const id of readdirSync(I).sort()) {
    const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
    const png = await encodeImage(image.rgba, image.width, image.height);
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'image.png'), png);
    dbg(`${id}: ${png.length} bytes in ${Date.now() - t0}ms`);
  }
  dbg(`total ${Date.now() - t0}ms`);
}
await main();

export { decodePng, analyse, transparentKey, samplesOf, paletteForm, filterImage, entropyBytes, encodeImage };
