import { zlibSync } from 'fflate';
import { quantizeToPalette } from './palette-png.ts';

/**
 * Écriture d'un GeoTIFF optimisé pour le nuage (COG) : image en palette de 256 couleurs au plus
 * (comme le PDF image), tuiles de 512 px compressées en Deflate, aperçus réduits de moitié en
 * moitié (moyenne des couleurs ramenée à la palette), géoréférencement
 * GeoTIFF 1.0 dans la projection de la feuille. Les répertoires (IFD) sont tous en tête du
 * fichier et les tuiles des aperçus précèdent celles de la pleine résolution : un logiciel SIG
 * lit l'en-tête puis seulement les tuiles dont il a besoin.
 */

export interface GeoTiffProjection {
  /** Code EPSG d'un système projeté connu (UTM, Web Mercator), sinon 0. */
  epsg: number;
  /** Transverse de Mercator définie par ses paramètres (feuille DTM), quand `epsg` vaut 0. */
  tmerc?: { lon0: number; lat0: number; k: number; x0: number; y0: number };
  /** Libellé lisible du système (citation GeoTIFF). */
  citation: string;
}

export interface GeoTiffInput {
  width: number;
  height: number;
  /** Pixels RVB entrelacés, ligne par ligne depuis le haut (réduits ici à une palette). */
  rgb: Uint8Array;
  /** Coordonnées projetées du coin haut gauche du premier pixel. */
  originX: number;
  originY: number;
  /** Taille d'un pixel en unités de la projection (mètres). */
  pixelSizeX: number;
  pixelSizeY: number;
  projection: GeoTiffProjection;
  /** Résolution d'impression (pixels par pouce), pour la taille papier. */
  dpi: number;
  description?: string;
}

const TILE = 512;

// Types TIFF.
const ASCII = 2;
const SHORT = 3;
const LONG = 4;
const RATIONAL = 5;
const DOUBLE = 12;
const TYPE_SIZE: Record<number, number> = { [ASCII]: 1, [SHORT]: 2, [LONG]: 4, [RATIONAL]: 8, [DOUBLE]: 8 };

interface Tag {
  id: number;
  type: number;
  values: number[] | string;
}

interface Level {
  width: number;
  height: number;
  /** Indices de palette, un octet par pixel. */
  indices: Uint8Array;
  tiles: Uint8Array[];
}

/** Réduction de moitié (moyenne de 2 × 2 pixels). */
export function halveRgb(rgb: Uint8Array, width: number, height: number): { rgb: Uint8Array; width: number; height: number } {
  const w = Math.max(1, Math.ceil(width / 2));
  const h = Math.max(1, Math.ceil(height / 2));
  const out = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    const y0 = 2 * y;
    const y1 = Math.min(height - 1, y0 + 1);
    for (let x = 0; x < w; x++) {
      const x0 = 2 * x;
      const x1 = Math.min(width - 1, x0 + 1);
      const a = (y0 * width + x0) * 3;
      const b = (y0 * width + x1) * 3;
      const c = (y1 * width + x0) * 3;
      const d = (y1 * width + x1) * 3;
      const o = (y * w + x) * 3;
      for (let k = 0; k < 3; k++) out[o + k] = (rgb[a + k] + rgb[b + k] + rgb[c + k] + rgb[d + k] + 2) >> 2;
    }
  }
  return { rgb: out, width: w, height: h };
}

/** Tuile 512 × 512 d'indices (bords complétés par `fill`), compressée en Deflate. */
function encodeTile(indices: Uint8Array, width: number, height: number, tx: number, ty: number, fill: number): Uint8Array {
  const tile = new Uint8Array(TILE * TILE).fill(fill);
  const x0 = tx * TILE;
  const y0 = ty * TILE;
  const w = Math.min(TILE, width - x0);
  const h = Math.min(TILE, height - y0);
  for (let y = 0; y < h; y++) {
    const src = (y0 + y) * width + x0;
    tile.set(indices.subarray(src, src + w), y * TILE);
  }
  return zlibSync(tile, { level: 6 });
}

/** Indice de la couleur de palette la plus proche, mis en cache par case de 5 bits. */
function nearestIndexer(palette: Uint8Array): (r: number, g: number, b: number) => number {
  const cache = new Int16Array(1 << 15).fill(-1);
  const n = palette.length / 3;
  return (r, g, b) => {
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    let idx = cache[key];
    if (idx >= 0) return idx;
    let best = Infinity;
    for (let i = 0; i < n; i++) {
      const dr = palette[i * 3] - r;
      const dg = palette[i * 3 + 1] - g;
      const db = palette[i * 3 + 2] - b;
      const d = 2 * dr * dr + 4 * dg * dg + 3 * db * db;
      if (d < best) {
        best = d;
        idx = i;
      }
    }
    cache[key] = idx;
    return idx;
  };
}

function geoTags(input: GeoTiffInput): Tag[] {
  const { projection: p } = input;
  // GeoKeyDirectory : en-tête puis clés (identifiant, emplacement, nombre, valeur ou indice).
  const keys: Array<[number, number, number, number]> = [];
  const doubles: number[] = [];
  let ascii = '';
  const shortKey = (id: number, v: number) => keys.push([id, 0, 1, v]);
  const doubleKey = (id: number, v: number) => {
    keys.push([id, 34736, 1, doubles.length]);
    doubles.push(v);
  };
  const asciiKey = (id: number, s: string) => {
    keys.push([id, 34737, s.length + 1, ascii.length]);
    ascii += `${s}|`;
  };
  shortKey(1024, 1); // GTModelType : projeté
  shortKey(1025, 1); // GTRasterType : PixelIsArea
  asciiKey(1026, p.citation);
  if (p.epsg > 0) {
    shortKey(3072, p.epsg); // ProjectedCSType
  } else if (p.tmerc) {
    shortKey(2048, 4326); // GeographicType : WGS 84
    shortKey(2054, 9102); // unités angulaires : degré
    shortKey(3072, 32767); // ProjectedCSType : défini ici
    shortKey(3074, 32767); // Projection : définie ici
    shortKey(3075, 1); // ProjCoordTrans : Transverse de Mercator
    shortKey(3076, 9001); // unités : mètre
    doubleKey(3080, p.tmerc.lon0);
    doubleKey(3081, p.tmerc.lat0);
    doubleKey(3082, p.tmerc.x0);
    doubleKey(3083, p.tmerc.y0);
    doubleKey(3092, p.tmerc.k);
  }
  keys.sort((a, b) => a[0] - b[0]);
  const dir = [1, 1, 0, keys.length, ...keys.flat()];
  const tags: Tag[] = [
    { id: 33550, type: DOUBLE, values: [input.pixelSizeX, input.pixelSizeY, 0] },
    { id: 33922, type: DOUBLE, values: [0, 0, 0, input.originX, input.originY, 0] },
    { id: 34735, type: SHORT, values: dir },
  ];
  if (doubles.length) tags.push({ id: 34736, type: DOUBLE, values: doubles });
  tags.push({ id: 34737, type: ASCII, values: ascii });
  return tags;
}

function levelTags(level: Level, overview: boolean, extra: Tag[], offsets: number[], dpi: number, colorMap: number[]): Tag[] {
  const tags: Tag[] = [];
  if (overview) tags.push({ id: 254, type: LONG, values: [1] }); // NewSubfileType : image réduite
  tags.push(
    { id: 256, type: LONG, values: [level.width] },
    { id: 257, type: LONG, values: [level.height] },
    { id: 258, type: SHORT, values: [8] },
    { id: 259, type: SHORT, values: [8] }, // Deflate
    { id: 262, type: SHORT, values: [3] }, // palette
    { id: 277, type: SHORT, values: [1] },
  );
  if (!overview) {
    tags.push(
      { id: 282, type: RATIONAL, values: [Math.round(dpi), 1] },
      { id: 283, type: RATIONAL, values: [Math.round(dpi), 1] },
    );
  }
  tags.push({ id: 284, type: SHORT, values: [1] });
  if (!overview) tags.push({ id: 296, type: SHORT, values: [2] }); // pouces
  tags.push(
    { id: 320, type: SHORT, values: colorMap }, // table des couleurs (16 bits, R puis V puis B)
    { id: 322, type: SHORT, values: [TILE] },
    { id: 323, type: SHORT, values: [TILE] },
    { id: 324, type: LONG, values: offsets },
    { id: 325, type: LONG, values: level.tiles.map((t) => t.length) },
    { id: 339, type: SHORT, values: [1] },
    ...extra,
  );
  return tags.sort((a, b) => a.id - b.id);
}

function tagCount(t: Tag): number {
  return typeof t.values === 'string' ? t.values.length + 1 : t.type === RATIONAL ? t.values.length / 2 : t.values.length;
}

/** Taille d'un IFD et de ses valeurs hors ligne. */
function ifdSize(tags: Tag[]): number {
  let size = 2 + tags.length * 12 + 4;
  for (const t of tags) {
    const bytes = tagCount(t) * TYPE_SIZE[t.type];
    if (bytes > 4) size += bytes + (bytes & 1);
  }
  return size;
}

function writeIfd(view: DataView, at: number, tags: Tag[], next: number): void {
  view.setUint16(at, tags.length, true);
  let extra = at + 2 + tags.length * 12 + 4;
  tags.forEach((t, i) => {
    const e = at + 2 + i * 12;
    const count = tagCount(t);
    const bytes = count * TYPE_SIZE[t.type];
    view.setUint16(e, t.id, true);
    view.setUint16(e + 2, t.type, true);
    view.setUint32(e + 4, count, true);
    let p = e + 8;
    if (bytes > 4) {
      view.setUint32(e + 8, extra, true);
      p = extra;
      extra += bytes + (bytes & 1);
    }
    if (typeof t.values === 'string') {
      for (let k = 0; k < t.values.length; k++) view.setUint8(p + k, t.values.charCodeAt(k));
      view.setUint8(p + t.values.length, 0);
      return;
    }
    t.values.forEach((v, k) => {
      if (t.type === SHORT) view.setUint16(p + 2 * k, v, true);
      else if (t.type === LONG || t.type === RATIONAL) view.setUint32(p + 4 * k, v, true);
      else view.setFloat64(p + 8 * k, v, true);
    });
  });
  view.setUint32(at + 2 + tags.length * 12, next, true);
}

/** Encode l'image en GeoTIFF (COG). `onProgress` reçoit la part des tuiles déjà compressées. */
export function encodeGeoTiff(input: GeoTiffInput, onProgress?: (ratio: number) => void): Uint8Array {
  // Palette commune à toute l'image (256 couleurs au plus), puis aperçus : moyenne RVB de 2 × 2
  // pixels ramenée à la couleur de palette la plus proche, jusqu'à tenir dans une tuile.
  const indexed = quantizeToPalette({ width: input.width, height: input.height, data: input.rgb }, 3);
  const palette = indexed.palette;
  const levels: Level[] = [{ width: input.width, height: input.height, indices: indexed.indices, tiles: [] }];
  const nearest = nearestIndexer(palette);
  let rgb = input.rgb;
  let w = input.width;
  let h = input.height;
  while (w > TILE || h > TILE) {
    const half = halveRgb(rgb, w, h);
    rgb = half.rgb;
    w = half.width;
    h = half.height;
    const indices = new Uint8Array(w * h);
    for (let i = 0; i < indices.length; i++) indices[i] = nearest(rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2]);
    levels.push({ width: w, height: h, indices, tiles: [] });
  }
  const white = nearest(255, 255, 255);
  const colorMap = new Array<number>(3 * 256).fill(0);
  for (let i = 0; i < palette.length / 3; i++) {
    for (let c = 0; c < 3; c++) colorMap[c * 256 + i] = palette[i * 3 + c] * 257;
  }
  const totalTiles = levels.reduce((n, l) => n + Math.ceil(l.width / TILE) * Math.ceil(l.height / TILE), 0);
  let done = 0;
  for (const level of levels) {
    const cols = Math.ceil(level.width / TILE);
    const rows = Math.ceil(level.height / TILE);
    for (let ty = 0; ty < rows; ty++) {
      for (let tx = 0; tx < cols; tx++) {
        level.tiles.push(encodeTile(level.indices, level.width, level.height, tx, ty, white));
        done++;
      }
      onProgress?.(done / totalTiles);
    }
  }

  // Répertoires en tête (tailles connues : les décalages ne changent pas la taille des IFD).
  const geo = geoTags(input);
  // Description en UTF-8, un caractère par octet : l'usage pour les accents dans une étiquette
  // ASCII, et l'encodage que GDAL et QGIS attendent.
  const utf8 = String.fromCharCode(...new TextEncoder().encode(input.description ?? ''));
  const description: Tag[] = utf8 ? [{ id: 270, type: ASCII, values: utf8 }] : [];
  const software: Tag[] = [{ id: 305, type: ASCII, values: 'Graticule' }];
  const extraOf = (i: number) => (i === 0 ? [...description, ...software, ...geo] : []);
  const dummy = (l: Level) => l.tiles.map(() => 0);
  const sizes = levels.map((l, i) => ifdSize(levelTags(l, i > 0, extraOf(i), dummy(l), input.dpi, colorMap)));
  const ifdStart = 8;
  const ifdOffsets: number[] = [];
  let pos = ifdStart;
  for (const s of sizes) {
    ifdOffsets.push(pos);
    pos += s;
  }
  // Données : aperçu le plus petit d'abord, pleine résolution à la fin.
  const tileOffsets: number[][] = levels.map(() => []);
  for (let i = levels.length - 1; i >= 0; i--) {
    for (const t of levels[i].tiles) {
      tileOffsets[i].push(pos);
      pos += t.length;
    }
  }
  if (pos > 0xffffffff) throw new Error('GeoTIFF trop volumineux (plus de 4 Go) : réduisez la résolution.');

  const out = new Uint8Array(pos);
  const view = new DataView(out.buffer);
  out[0] = 0x49;
  out[1] = 0x49;
  view.setUint16(2, 42, true);
  view.setUint32(4, ifdStart, true);
  levels.forEach((l, i) => {
    const tags = levelTags(l, i > 0, extraOf(i), tileOffsets[i], input.dpi, colorMap);
    writeIfd(view, ifdOffsets[i], tags, i + 1 < levels.length ? ifdOffsets[i + 1] : 0);
  });
  levels.forEach((l, i) => l.tiles.forEach((t, k) => out.set(t, tileOffsets[i][k])));
  return out;
}

/** Système de coordonnées GeoTIFF d'après le code et la définition proj4 de la projection. */
export function geoTiffProjectionOf(code: string, proj4Definition: string): GeoTiffProjection {
  const epsg = /^EPSG:(\d+)$/.exec(code);
  if (epsg) return { epsg: Number(epsg[1]), citation: code };
  const param = (name: string, fallback: number) => {
    const m = new RegExp(`\\+${name}=(-?[\\d.]+)`).exec(proj4Definition);
    return m ? Number(m[1]) : fallback;
  };
  if (!/\+proj=tmerc\b/.test(proj4Definition)) throw new Error(`Projection non prise en charge pour le GeoTIFF : ${code}`);
  const tmerc = { lon0: param('lon_0', 0), lat0: param('lat_0', 0), k: param('k', param('k_0', 1)), x0: param('x_0', 0), y0: param('y_0', 0) };
  return { epsg: 0, tmerc, citation: `WGS 84 / Transverse Mercator ${tmerc.lon0}` };
}
