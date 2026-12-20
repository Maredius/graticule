import { zlibSync } from 'fflate';

/**
 * Réduction d'un bloc du fond à une palette de 256 couleurs au plus, encodée en PNG indexé.
 *
 * Une carte DTM50 est faite d'un petit nombre d'encres en aplats : 256 couleurs suffisent à
 * les rendre toutes, avec un lissage des bords à peine simplifié. Pas de tramage (il ajouterait
 * du bruit sur les traits fins et nuirait à la compression). Un pixel tient sur un octet au lieu
 * de trois, et les aplats se compressent bien mieux : le PDF est trois à quatre fois plus léger
 * qu'en PNG sans perte, sans les artefacts du JPEG autour des traits et des écritures.
 *
 * Si le bloc compte 256 couleurs exactes ou moins, la palette est exacte (aucune perte).
 */

const MAX_COLORS = 256;
/** Histogramme sur 5 bits par composante (32 768 cases). */
const BITS = 5;
const SHIFT = 8 - BITS;
const SIDE = 1 << BITS;

interface Box {
  /** Indices des cases non vides de l'histogramme. */
  bins: number[];
  count: number;
  lo: [number, number, number];
  hi: [number, number, number];
}

function binKey(r: number, g: number, b: number): number {
  return ((r >> SHIFT) << (2 * BITS)) | ((g >> SHIFT) << BITS) | (b >> SHIFT);
}

function binAxis(key: number, axis: number): number {
  return axis === 0 ? key >> (2 * BITS) : axis === 1 ? (key >> BITS) & (SIDE - 1) : key & (SIDE - 1);
}

function makeBox(bins: number[], counts: Uint32Array): Box {
  const lo: [number, number, number] = [SIDE, SIDE, SIDE];
  const hi: [number, number, number] = [-1, -1, -1];
  let count = 0;
  for (const k of bins) {
    count += counts[k];
    for (let a = 0; a < 3; a++) {
      const v = binAxis(k, a);
      if (v < lo[a]) lo[a] = v;
      if (v > hi[a]) hi[a] = v;
    }
  }
  return { bins, count, lo, hi };
}

/** Partage une boîte en deux à la médiane pondérée de son axe le plus long. */
function splitBox(box: Box, counts: Uint32Array): [Box, Box] | null {
  let axis = 0;
  let len = -1;
  for (let a = 0; a < 3; a++) {
    const l = box.hi[a] - box.lo[a];
    if (l > len) {
      len = l;
      axis = a;
    }
  }
  if (len <= 0) return null;
  const sorted = box.bins.slice().sort((p, q) => binAxis(p, axis) - binAxis(q, axis));
  const half = box.count / 2;
  let acc = 0;
  let cut = 1;
  for (let i = 0; i < sorted.length - 1; i++) {
    acc += counts[sorted[i]];
    cut = i + 1;
    if (acc >= half) break;
  }
  // Ne pas couper au milieu d'une même valeur d'axe
  const cutVal = binAxis(sorted[cut - 1], axis);
  while (cut < sorted.length && binAxis(sorted[cut], axis) === cutVal) cut++;
  if (cut >= sorted.length) {
    cut = sorted.length - 1;
    while (cut > 0 && binAxis(sorted[cut - 1], axis) === binAxis(sorted[cut], axis)) cut--;
    if (cut === 0) return null;
  }
  return [makeBox(sorted.slice(0, cut), counts), makeBox(sorted.slice(cut), counts)];
}

function priority(box: Box): number {
  const vol = (box.hi[0] - box.lo[0] + 1) * (box.hi[1] - box.lo[1] + 1) * (box.hi[2] - box.lo[2] + 1);
  return vol > 1 ? box.count * Math.cbrt(vol) : -1;
}

export interface IndexedImage {
  width: number;
  height: number;
  /** Palette RGB (3 octets par entrée). */
  palette: Uint8Array;
  /** Un indice de palette par pixel. */
  indices: Uint8Array;
  /** Vrai si la palette reproduit exactement toutes les couleurs du bloc. */
  exact: boolean;
}

/** Palette exacte si le bloc a au plus 256 couleurs, sinon `null`. */
function exactPalette(px: ArrayLike<number>, n: number, step: number): IndexedImage['palette'] | null {
  const seen = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    const o = i * step;
    const c = (px[o] << 16) | (px[o + 1] << 8) | px[o + 2];
    if (!seen.has(c)) {
      if (seen.size >= MAX_COLORS) return null;
      seen.set(c, seen.size);
    }
  }
  const pal = new Uint8Array(seen.size * 3);
  for (const [c, i] of seen) {
    pal[i * 3] = c >> 16;
    pal[i * 3 + 1] = (c >> 8) & 255;
    pal[i * 3 + 2] = c & 255;
  }
  return pal;
}

/**
 * Réduit une image opaque à 256 couleurs au plus (coupe médiane, sans tramage). Pixels RVBA
 * (`ImageData`, par défaut) ou RVB (`channels` = 3).
 */
export function quantizeToPalette(
  img: { width: number; height: number; data: ArrayLike<number> },
  channels: 3 | 4 = 4,
): IndexedImage {
  const { width, height, data: px } = img;
  const step = channels;
  const n = width * height;
  const indices = new Uint8Array(n);

  const exact = exactPalette(px, n, step);
  if (exact) {
    const lookup = new Map<number, number>();
    for (let i = 0; i < exact.length / 3; i++) {
      lookup.set((exact[i * 3] << 16) | (exact[i * 3 + 1] << 8) | exact[i * 3 + 2], i);
    }
    for (let i = 0; i < n; i++) {
      const o = i * step;
      indices[i] = lookup.get((px[o] << 16) | (px[o + 1] << 8) | px[o + 2]) ?? 0;
    }
    return { width, height, palette: exact, indices, exact: true };
  }

  const cells = SIDE * SIDE * SIDE;
  const counts = new Uint32Array(cells);
  // Sommes exactes par case : la couleur de palette est la moyenne vraie des pixels, si bien
  // qu'une encre en aplat seule dans sa boîte garde sa valeur exacte.
  const sumR = new Float64Array(cells);
  const sumG = new Float64Array(cells);
  const sumB = new Float64Array(cells);
  for (let i = 0; i < n; i++) {
    const o = i * step;
    const r = px[o];
    const g = px[o + 1];
    const b = px[o + 2];
    const k = binKey(r, g, b);
    counts[k]++;
    sumR[k] += r;
    sumG[k] += g;
    sumB[k] += b;
  }
  const used: number[] = [];
  for (let k = 0; k < cells; k++) if (counts[k]) used.push(k);

  const boxes: Box[] = [makeBox(used, counts)];
  while (boxes.length < MAX_COLORS) {
    let best = -1;
    let bestP = 0;
    for (let i = 0; i < boxes.length; i++) {
      const p = priority(boxes[i]);
      if (p > bestP) {
        bestP = p;
        best = i;
      }
    }
    if (best < 0) break;
    const parts = splitBox(boxes[best], counts);
    if (!parts) break;
    boxes.splice(best, 1, parts[0], parts[1]);
  }

  // Les cases isolées dans leur boîte (aplat d'une encre) gardent leur moyenne exacte ; sinon
  // moyenne pondérée de la boîte.
  const lut = new Uint8Array(cells);
  const palette = new Uint8Array(boxes.length * 3);
  boxes.forEach((box, idx) => {
    let r = 0;
    let g = 0;
    let b = 0;
    for (const k of box.bins) {
      r += sumR[k];
      g += sumG[k];
      b += sumB[k];
      lut[k] = idx;
    }
    palette[idx * 3] = Math.round(r / box.count);
    palette[idx * 3 + 1] = Math.round(g / box.count);
    palette[idx * 3 + 2] = Math.round(b / box.count);
  });

  for (let i = 0; i < n; i++) {
    const o = i * step;
    indices[i] = lut[binKey(px[o], px[o + 1], px[o + 2])];
  }
  return { width, height, palette, indices, exact: false };
}

let crcTable: Uint32Array | null = null;
function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/**
 * PNG indexé 8 bits. Compression rapide : jsPDF décode le PNG puis recompresse les indices
 * lui-même dans le PDF, la compression d'ici ne sert qu'au transfert vers le worker.
 */
export function encodeIndexedPng(img: IndexedImage): Uint8Array {
  const { width, height, palette, indices } = img;
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8; // profondeur
  ihdr[9] = 3; // couleurs indexées
  const raw = new Uint8Array((width + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width + 1)] = 0; // filtre « None »
    raw.set(indices.subarray(y * width, (y + 1) * width), y * (width + 1) + 1);
  }
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('PLTE', palette),
    chunk('IDAT', zlibSync(raw, { level: 1 })),
    chunk('IEND', new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}
