/**
 * Export vectoriel du fond de carte : un « canevas enregistreur » prend la place du contexte
 * Canvas 2D de chaque couche OpenLayers et traduit les appels de dessin en opérateurs PDF.
 *
 * OpenLayers dessine donc la carte exactement comme à l'écran (même style, même placement et
 * même dégroupage des écritures), mais chaque trait, aplat et texte devient un objet PDF :
 *
 * - tracés (`moveTo`, `lineTo`, `arc`, courbes) et peinture (`fill`, `stroke`, `clip`) en
 *   opérateurs de chemin, coordonnées ramenées en points PDF de la page ;
 * - textes (`fillText`, `strokeText`) en vrais textes PDF, dans la police incorporée ;
 * - pictogrammes retracés en vecteur d'après leur dessin d'origine (`pictoSourceOf`) ;
 * - motifs du catalogue (forêts, vergers…) en motifs PDF répétés, à la résolution de leur
 *   tuile d'origine (`patternSourceOf`) ;
 * - effacements (`destination-out`, masques des zones bâties) en masque de transparence PDF ;
 * - toute autre image en image PDF (repli raster).
 *
 * Le module ne dépend que de l'API Canvas 2D : il est testé sans navigateur.
 */

import { patternSourceOf, pictoSourceOf } from '../map/dtm50/pictos.ts';
import type { VecImage, VecItem, VecMask, VecPattern, VectorMapBody } from './pdf-types.ts';

/** Matrice affine [a, b, c, d, e, f] : x' = a·x + c·y + e, y' = b·x + d·y + f. */
export type Mat = [number, number, number, number, number, number];

const IDENTITY: Mat = [1, 0, 0, 1, 0, 0];

/** Écart minimal entre deux sommets écrits (points PDF ; 0,14 pt = 0,05 mm). */
const MIN_STEP_PT = 0.14;

/**
 * Débord du découpage de chaque tuile (points PDF ; 0,36 pt = 0,13 mm). Des découpages exactement
 * jointifs laissent, à l'écran, une couture claire entre deux tuiles dans les lecteurs qui les
 * lissent (PDFium : Chrome, Android). Les tuiles voisines portent le même dessin de part et
 * d'autre de leur bord : le recouvrement ne change pas la carte.
 */
const CLIP_OVERLAP_PT = 0.36;

/** Rectangle droit de quatre sommets non fermé (découpage de tuile d'OpenLayers), élargi. */
function widenTileClip(path: string[]): string[] {
  if (path.length !== 4 || !path[0].endsWith(' m\n') || path.slice(1).some((p) => !p.endsWith(' l\n'))) return path;
  const pts = path.map((p) => p.split(' ').slice(0, 2).map(Number));
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const near = (a: number, b: number) => Math.abs(a - b) < 0.02;
  if (pts.some(([x, y]) => !(near(x, x0) || near(x, x1)) || !(near(y, y0) || near(y, y1)))) return path;
  const d = CLIP_OVERLAP_PT;
  return pts.map(([x, y], i) => `${num(near(x, x0) ? x0 - d : x1 + d)} ${num(near(y, y0) ? y0 - d : y1 + d)} ${i ? 'l' : 'm'}\n`);
}

/** Composition : `mul(A, B)` applique B puis A. */
export function mul(A: Mat, B: Mat): Mat {
  return [
    A[0] * B[0] + A[2] * B[1],
    A[1] * B[0] + A[3] * B[1],
    A[0] * B[2] + A[2] * B[3],
    A[1] * B[2] + A[3] * B[3],
    A[0] * B[4] + A[2] * B[5] + A[4],
    A[1] * B[4] + A[3] * B[5] + A[5],
  ];
}

function apply(m: Mat, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

/** Facteur d'échelle moyen d'une matrice (épaisseurs de traits, tirets). */
function linearScale(m: Mat): number {
  return Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
}

/** Nombre PDF : deux décimales (1/100 pt ≈ 3,5 µm sur le papier), sans zéros inutiles. */
export function num(n: number): string {
  const r = Math.round(n * 100) / 100;
  return Object.is(r, -0) ? '0' : String(r);
}

/** Composantes PDF (0–1) et opacité d'une couleur CSS. */
export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

const colorCache = new Map<string, Rgba | null>();
let colorProbe: CanvasRenderingContext2D | null | undefined;

/** Couleur CSS → RVB + alpha. Formes courantes lues directement, le reste par un canevas. */
export function parseColor(input: string): Rgba | null {
  const cached = colorCache.get(input);
  if (cached !== undefined) return cached;
  let out: Rgba | null = null;
  const s = input.trim().toLowerCase();
  let m: RegExpMatchArray | null;
  if ((m = s.match(/^#([0-9a-f]{3,8})$/))) {
    const h = m[1];
    const full = h.length === 3 || h.length === 4 ? h.split('').map((c) => c + c).join('') : h;
    if (full.length === 6 || full.length === 8) {
      out = {
        r: parseInt(full.slice(0, 2), 16) / 255,
        g: parseInt(full.slice(2, 4), 16) / 255,
        b: parseInt(full.slice(4, 6), 16) / 255,
        a: full.length === 8 ? parseInt(full.slice(6, 8), 16) / 255 : 1,
      };
    }
  } else if ((m = s.match(/^rgba?\(([^)]+)\)$/))) {
    const parts = m[1].split(/[\s,/]+/).filter(Boolean);
    if (parts.length >= 3) {
      const ch = (p: string) => (p.endsWith('%') ? (parseFloat(p) / 100) * 255 : parseFloat(p));
      const alpha = parts[3] === undefined ? 1 : parts[3].endsWith('%') ? parseFloat(parts[3]) / 100 : parseFloat(parts[3]);
      out = { r: ch(parts[0]) / 255, g: ch(parts[1]) / 255, b: ch(parts[2]) / 255, a: alpha };
    }
  } else if (s === 'transparent') {
    out = { r: 0, g: 0, b: 0, a: 0 };
  } else {
    if (colorProbe === undefined) {
      colorProbe = typeof document !== 'undefined' ? document.createElement('canvas').getContext('2d') : null;
    }
    if (colorProbe) {
      colorProbe.fillStyle = '#000000';
      colorProbe.fillStyle = input;
      const norm = String(colorProbe.fillStyle);
      if (norm !== input) out = parseColor(norm);
    }
  }
  if (out && [out.r, out.g, out.b, out.a].some((v) => !Number.isFinite(v))) out = null;
  if (out) {
    out.r = Math.min(1, Math.max(0, out.r));
    out.g = Math.min(1, Math.max(0, out.g));
    out.b = Math.min(1, Math.max(0, out.b));
    out.a = Math.min(1, Math.max(0, out.a));
  }
  colorCache.set(input, out);
  return out;
}

/** Police CSS d'OpenLayers (« italic 700 12.5px "Famille", … ») : graisse, style, corps. */
export interface ParsedFont {
  weight: number;
  italic: boolean;
  sizePx: number;
}

const fontCache = new Map<string, ParsedFont>();

export function parseFont(font: string): ParsedFont {
  const hit = fontCache.get(font);
  if (hit) return hit;
  const size = font.match(/(\d+(?:\.\d+)?)px/);
  const before = size ? font.slice(0, size.index) : font;
  const italic = /\b(italic|oblique)\b/i.test(before);
  const w = before.match(/\b([1-9]00)\b/);
  const weight = w ? Number(w[1]) : /\bbold\b/i.test(before) ? 700 : /\blighter\b/i.test(before) ? 300 : 400;
  const out = { weight, italic, sizePx: size ? Number(size[1]) : 10 };
  fontCache.set(font, out);
  return out;
}

/** Mesure des textes : largeur et position de la ligne de base alphabétique. */
export interface TextMeasurer {
  width(text: string, font: string): number;
  /** Distance (vers le bas) de la ligne `baseline` à la ligne de base alphabétique. */
  baselineShift(font: string, baseline: CanvasTextBaseline): number;
}

/** Mesures par un canevas du document (mêmes polices que le rendu OpenLayers). */
export function canvasTextMeasurer(): TextMeasurer {
  const ctx = document.createElement('canvas').getContext('2d');
  const shifts = new Map<string, number>();
  return {
    width(text, font) {
      if (!ctx) return text.length * parseFont(font).sizePx * 0.45;
      ctx.font = font;
      return ctx.measureText(text).width;
    },
    baselineShift(font, baseline) {
      if (baseline === 'alphabetic') return 0;
      const key = `${font}|${baseline}`;
      const hit = shifts.get(key);
      if (hit !== undefined) return hit;
      let shift = 0;
      if (ctx) {
        ctx.font = font;
        ctx.textBaseline = 'alphabetic';
        const ref = ctx.measureText('Hg').fontBoundingBoxAscent;
        ctx.textBaseline = baseline;
        // Hauteur au-dessus de la ligne demandée : la ligne de base alphabétique est d'autant
        // plus bas que cette hauteur est petite (« middle » : moitié du cadratin plus bas…).
        shift = ref - ctx.measureText('Hg').fontBoundingBoxAscent;
        ctx.textBaseline = 'alphabetic';
      }
      if (!Number.isFinite(shift)) shift = 0;
      shifts.set(key, shift);
      return shift;
    },
  };
}

/** Ressources partagées par tous les canevas enregistrés (images, motifs, opacités, masques). */
export class VectorResources {
  readonly images: VecImage[] = [];
  readonly patterns: VecPattern[] = [];
  readonly alphas = new Map<string, { name: string; ca: number; CA: number }>();
  readonly masks: VecMask[] = [];
  private imageNames = new Map<unknown, Map<string, string>>();
  private patternImages = new Map<HTMLImageElement, Map<string, string>>();
  private patternNames = new Map<string, string>();
  /** Objets non traduits (repli raster, opérations ignorées), pour le bilan de l'export. */
  readonly stats = { paths: 0, texts: 0, pictos: 0, rasterImages: 0, patternFills: 0, masks: 0, ignored: 0 };

  alpha(ca: number, CA: number): string {
    const key = `${ca.toFixed(3)}|${CA.toFixed(3)}`;
    let entry = this.alphas.get(key);
    if (!entry) {
      entry = { name: `Ga${this.alphas.size + 1}`, ca: Number(ca.toFixed(3)), CA: Number(CA.toFixed(3)) };
      this.alphas.set(key, entry);
    }
    return entry.name;
  }

  /** Image raster (repli) : pixels RVBA de la source, une seule fois par source et cadrage. */
  image(source: CanvasImageSource, sx: number, sy: number, sw: number, sh: number): string | null {
    const key = `${sx}|${sy}|${sw}|${sh}`;
    let bySource = this.imageNames.get(source);
    const known = bySource?.get(key);
    if (known) return known;
    const w = Math.max(1, Math.round(sw));
    const h = Math.max(1, Math.round(sh));
    const rgba = readPixels(source, sx, sy, sw, sh, w, h);
    if (!rgba) return null;
    const name = `Im${this.images.length + 1}`;
    this.images.push({ name, w, h, rgba, color: null });
    if (!bySource) {
      bySource = new Map();
      this.imageNames.set(source, bySource);
    }
    bySource.set(key, name);
    this.stats.rasterImages += 1;
    return name;
  }

  /**
   * Motif du catalogue : tuile d'origine en masque alpha (pleine résolution), teinte du motif,
   * cellule de `cellW × cellH` unités de l'espace du motif, placée par `m` dans la page.
   */
  pattern(img: HTMLImageElement, color: string, cellW: number, cellH: number, m: Mat): string | null {
    // Petites cellules (vergers, vignes : 1 à 4 mm) répétées dans une cellule d'environ 1 cm :
    // le lecteur PDF dessine la cellule à chaque répétition, cent fois moins souvent ainsi.
    const scale = linearScale(m);
    const nx = Math.max(1, Math.floor(PATTERN_CELL_PT / (cellW * scale)));
    const ny = Math.max(1, Math.floor(PATTERN_CELL_PT / (cellH * scale)));
    const imageKey = `${color}|${nx}|${ny}`;
    let byColor = this.patternImages.get(img);
    let imageName = byColor?.get(imageKey);
    if (!imageName) {
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      const rgba = readPixels(img, 0, 0, w, h, w * nx, h * ny, nx, ny);
      const rgb = parseColor(color);
      if (!rgba || !rgb) return null;
      imageName = `Im${this.images.length + 1}`;
      this.images.push({ name: imageName, w: w * nx, h: h * ny, rgba, color: [rgb.r, rgb.g, rgb.b] });
      if (!byColor) {
        byColor = new Map();
        this.patternImages.set(img, byColor);
      }
      byColor.set(imageKey, imageName);
    }
    const cw = cellW * nx;
    const ch = cellH * ny;
    const key = `${imageName}|${cw}|${ch}|${m.map((v) => v.toFixed(4)).join(',')}`;
    let name = this.patternNames.get(key);
    if (!name) {
      name = `Pt${this.patterns.length + 1}`;
      this.patterns.push({ name, image: imageName, cellW: cw, cellH: ch, matrix: m });
      this.patternNames.set(key, name);
    }
    return name;
  }
}

/** Taille visée d'une cellule de motif dans le PDF (points, ≈ 1 cm). */
const PATTERN_CELL_PT = 28.35;

/** Pixels RVBA d'une source (cadrée), répétée `nx × ny` fois (cellules de motifs). */
function readPixels(
  source: CanvasImageSource,
  sx: number,
  sy: number,
  sw: number,
  sh: number,
  w: number,
  h: number,
  nx = 1,
  ny = 1,
): Uint8Array | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  try {
    const cw = w / nx;
    const ch = h / ny;
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) ctx.drawImage(source, sx, sy, sw, sh, i * cw, j * ch, cw, ch);
    }
    const data = ctx.getImageData(0, 0, w, h).data;
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  } catch {
    return null;
  }
}

interface DrawState {
  m: Mat;
  fillStyle: string | CanvasGradient | CanvasPattern;
  strokeStyle: string | CanvasGradient | CanvasPattern;
  lineWidth: number;
  lineCap: CanvasLineCap;
  lineJoin: CanvasLineJoin;
  miterLimit: number;
  dash: number[];
  dashOffset: number;
  globalAlpha: number;
  composite: GlobalCompositeOperation;
  font: string;
  textAlign: CanvasTextAlign;
  textBaseline: CanvasTextBaseline;
  imageSmoothingEnabled: boolean;
  imageSmoothingQuality: ImageSmoothingQuality;
}

/** État graphique PDF déjà émis (évite de répéter couleurs, épaisseurs, opacités). */
interface PdfState {
  fill: string;
  stroke: string;
  lw: string;
  cap: string;
  join: string;
  miter: string;
  dash: string;
  gs: string;
}

const EMPTY_PDF_STATE: PdfState = { fill: '', stroke: '', lw: '', cap: '', join: '', miter: '', dash: '', gs: '' };

const CAPS: Record<CanvasLineCap, string> = { butt: '0', round: '1', square: '2' };
const JOINS: Record<CanvasLineJoin, string> = { miter: '0', round: '1', bevel: '2' };

function defaultState(): DrawState {
  return {
    m: IDENTITY,
    fillStyle: '#000000',
    strokeStyle: '#000000',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    miterLimit: 10,
    dash: [],
    dashOffset: 0,
    globalAlpha: 1,
    composite: 'source-over',
    font: '10px sans-serif',
    textAlign: 'start',
    textBaseline: 'alphabetic',
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'low',
  };
}

/**
 * Contexte Canvas 2D enregistreur. `base` passe des pixels du canevas aux points PDF de la
 * page (origine en bas à gauche) ; les tracés sont émis directement dans cet espace.
 */
export class RecordingContext2D {
  /** Canevas réel de la couche (OpenLayers lit et règle sa taille). */
  readonly canvas: HTMLCanvasElement;
  /** Enregistrement actif : hors enregistrement, l'état est suivi mais rien n'est émis. */
  active = false;
  /** Contenu PDF émis : opérateurs (chaînes) et textes à encoder dans la police incorporée. */
  items: VecItem[] = [];
  /** Masque des effacements (`destination-out`) de ce canevas, s'il y en a. */
  mask: VecMask | null = null;

  private base: Mat = IDENTITY;
  private st: DrawState = defaultState();
  private stack: DrawState[] = [];
  private pdf: PdfState = { ...EMPTY_PDF_STATE };
  /**
   * Niveaux de `save()` : le `q` PDF n'est émis qu'au premier découpage (`clip`) du niveau, le
   * reste de l'état (couleurs, épaisseurs) étant suivi ici. `pdfAtQ` : état PDF que rétablit `Q`.
   */
  private levels: Array<{ q: boolean; pdfAtQ: PdfState | null }> = [];
  /** Remplissages par motif en attente, regroupés par motif (voir `flushPatterns`). */
  private pending = new Map<string, string[]>();
  /** Dernière peinture émise, pour la prolonger d'un tracé de même style. */
  private last: { key: string; end: number } | null = null;
  private path: string[] = [];
  private cur: [number, number] | null = null;
  private start: [number, number] | null = null;
  /** Dernier point écrit et point sauté (trop proche), à écrire s'il termine le sous-chemin. */
  private written: [number, number] | null = null;
  private skipped: [number, number] | null = null;

  private res: VectorResources;
  private measure: TextMeasurer;

  constructor(canvas: HTMLCanvasElement, res: VectorResources, measure: TextMeasurer) {
    this.canvas = canvas;
    this.res = res;
    this.measure = measure;
  }

  /** Remet l'état à zéro et vide l'enregistrement (début d'une image). */
  begin(base: Mat): void {
    this.base = base;
    this.st = defaultState();
    this.stack = [];
    this.pdf = { ...EMPTY_PDF_STATE };
    this.levels = [];
    this.pending.clear();
    this.last = null;
    this.items = [];
    this.mask = null;
    this.path = [];
    this.cur = null;
    this.start = null;
    this.active = true;
  }

  // -------------------------------------------------------------------------------------------
  // Propriétés de style
  // -------------------------------------------------------------------------------------------

  get fillStyle() {
    return this.st.fillStyle;
  }
  set fillStyle(v) {
    this.st.fillStyle = v;
  }
  get strokeStyle() {
    return this.st.strokeStyle;
  }
  set strokeStyle(v) {
    this.st.strokeStyle = v;
  }
  get lineWidth() {
    return this.st.lineWidth;
  }
  set lineWidth(v: number) {
    if (Number.isFinite(v) && v > 0) this.st.lineWidth = v;
  }
  get lineCap() {
    return this.st.lineCap;
  }
  set lineCap(v: CanvasLineCap) {
    if (v in CAPS) this.st.lineCap = v;
  }
  get lineJoin() {
    return this.st.lineJoin;
  }
  set lineJoin(v: CanvasLineJoin) {
    if (v in JOINS) this.st.lineJoin = v;
  }
  get miterLimit() {
    return this.st.miterLimit;
  }
  set miterLimit(v: number) {
    if (Number.isFinite(v) && v > 0) this.st.miterLimit = v;
  }
  get lineDashOffset() {
    return this.st.dashOffset;
  }
  set lineDashOffset(v: number) {
    if (Number.isFinite(v)) this.st.dashOffset = v;
  }
  get globalAlpha() {
    return this.st.globalAlpha;
  }
  set globalAlpha(v: number) {
    if (Number.isFinite(v) && v >= 0 && v <= 1) this.st.globalAlpha = v;
  }
  get globalCompositeOperation() {
    return this.st.composite;
  }
  set globalCompositeOperation(v: GlobalCompositeOperation) {
    this.st.composite = v;
  }
  get font() {
    return this.st.font;
  }
  set font(v: string) {
    this.st.font = v;
  }
  get textAlign() {
    return this.st.textAlign;
  }
  set textAlign(v: CanvasTextAlign) {
    this.st.textAlign = v;
  }
  get textBaseline() {
    return this.st.textBaseline;
  }
  set textBaseline(v: CanvasTextBaseline) {
    this.st.textBaseline = v;
  }
  get imageSmoothingEnabled() {
    return this.st.imageSmoothingEnabled;
  }
  set imageSmoothingEnabled(v: boolean) {
    this.st.imageSmoothingEnabled = v;
  }
  get imageSmoothingQuality() {
    return this.st.imageSmoothingQuality;
  }
  set imageSmoothingQuality(v: ImageSmoothingQuality) {
    this.st.imageSmoothingQuality = v;
  }
  setLineDash(segments: number[]): void {
    this.st.dash = Array.isArray(segments) ? segments.filter((v) => Number.isFinite(v) && v >= 0) : [];
  }
  getLineDash(): number[] {
    return [...this.st.dash];
  }

  // -------------------------------------------------------------------------------------------
  // État et transformations
  // -------------------------------------------------------------------------------------------

  save(): void {
    this.stack.push({ ...this.st, dash: [...this.st.dash] });
    this.levels.push({ q: false, pdfAtQ: null });
  }

  restore(): void {
    const prev = this.stack.pop();
    if (!prev) return;
    this.st = prev;
    const level = this.levels.pop();
    if (level?.q) {
      this.raw('Q\n');
      this.pdf = level.pdfAtQ ?? { ...EMPTY_PDF_STATE };
    }
  }

  setTransform(a: number | DOMMatrix2DInit = 1, b = 0, c = 0, d = 1, e = 0, f = 0): void {
    if (typeof a === 'object') {
      const m = a as DOMMatrix2DInit;
      this.st.m = [m.a ?? m.m11 ?? 1, m.b ?? m.m12 ?? 0, m.c ?? m.m21 ?? 0, m.d ?? m.m22 ?? 1, m.e ?? m.m41 ?? 0, m.f ?? m.m42 ?? 0];
    } else {
      this.st.m = [a, b, c, d, e, f];
    }
  }
  resetTransform(): void {
    this.st.m = IDENTITY;
  }
  getTransform(): DOMMatrix {
    const [a, b, c, d, e, f] = this.st.m;
    return typeof DOMMatrix !== 'undefined' ? new DOMMatrix([a, b, c, d, e, f]) : ({ a, b, c, d, e, f } as DOMMatrix);
  }
  transform(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.st.m = mul(this.st.m, [a, b, c, d, e, f]);
  }
  translate(x: number, y: number): void {
    this.st.m = mul(this.st.m, [1, 0, 0, 1, x, y]);
  }
  scale(x: number, y: number): void {
    this.st.m = mul(this.st.m, [x, 0, 0, y, 0, 0]);
  }
  rotate(angle: number): void {
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    this.st.m = mul(this.st.m, [c, s, -s, c, 0, 0]);
  }

  // -------------------------------------------------------------------------------------------
  // Chemins
  // -------------------------------------------------------------------------------------------

  private pt(x: number, y: number): [number, number] {
    return apply(mul(this.base, this.st.m), x, y);
  }

  beginPath(): void {
    this.path = [];
    this.cur = null;
    this.start = null;
    this.written = null;
    this.skipped = null;
  }

  moveTo(x: number, y: number): void {
    const p = this.pt(x, y);
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) return;
    this.flushSkip();
    this.written = p;
    this.path.push(`${num(p[0])} ${num(p[1])} m\n`);
    this.cur = p;
    this.start = p;
  }

  lineTo(x: number, y: number): void {
    const p = this.pt(x, y);
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) return;
    if (!this.cur) {
      this.flushSkip();
      this.path.push(`${num(p[0])} ${num(p[1])} m\n`);
      this.start = p;
      this.written = p;
    } else if (this.written && Math.abs(p[0] - this.written[0]) < MIN_STEP_PT && Math.abs(p[1] - this.written[1]) < MIN_STEP_PT) {
      // Sommet à moins de 0,05 mm du précédent : invisible à l'impression, coûteux à l'affichage.
      this.skipped = p;
    } else {
      this.path.push(`${num(p[0])} ${num(p[1])} l\n`);
      this.written = p;
      this.skipped = null;
    }
    this.cur = p;
  }

  /** Écrit le dernier sommet sauté : un sous-chemin garde toujours son extrémité. */
  private flushSkip(): void {
    if (this.skipped) {
      this.path.push(`${num(this.skipped[0])} ${num(this.skipped[1])} l\n`);
      this.written = this.skipped;
      this.skipped = null;
    }
  }

  closePath(): void {
    if (!this.cur) return;
    this.skipped = null;
    this.path.push('h\n');
    this.cur = this.start;
  }

  bezierCurveTo(x1: number, y1: number, x2: number, y2: number, x: number, y: number): void {
    if (!this.cur) this.moveTo(x1, y1);
    const a = this.pt(x1, y1);
    const b = this.pt(x2, y2);
    const p = this.pt(x, y);
    this.flushSkip();
    this.path.push(`${num(a[0])} ${num(a[1])} ${num(b[0])} ${num(b[1])} ${num(p[0])} ${num(p[1])} c\n`);
    this.cur = p;
    this.written = p;
  }

  quadraticCurveTo(cx: number, cy: number, x: number, y: number): void {
    if (!this.cur) this.moveTo(cx, cy);
    // Point courant dans l'espace local : on repasse par l'inverse de la matrice.
    const inv = invert(mul(this.base, this.st.m));
    const [x0, y0] = inv && this.cur ? apply(inv, this.cur[0], this.cur[1]) : [cx, cy];
    this.bezierCurveTo(x0 + (2 / 3) * (cx - x0), y0 + (2 / 3) * (cy - y0), x + (2 / 3) * (cx - x), y + (2 / 3) * (cy - y), x, y);
  }

  rect(x: number, y: number, w: number, h: number): void {
    this.moveTo(x, y);
    this.lineTo(x + w, y);
    this.lineTo(x + w, y + h);
    this.lineTo(x, y + h);
    this.closePath();
  }

  arc(x: number, y: number, r: number, a0: number, a1: number, ccw = false): void {
    this.ellipse(x, y, r, r, 0, a0, a1, ccw);
  }

  ellipse(x: number, y: number, rx: number, ry: number, rotation: number, a0: number, a1: number, ccw = false): void {
    if (!(rx >= 0 && ry >= 0)) return;
    const TAU = Math.PI * 2;
    let sweep: number;
    if (!ccw) sweep = a1 - a0 >= TAU ? TAU : ((((a1 - a0) % TAU) + TAU) % TAU);
    else sweep = a0 - a1 >= TAU ? -TAU : -((((a0 - a1) % TAU) + TAU) % TAU);
    const cosR = Math.cos(rotation);
    const sinR = Math.sin(rotation);
    const at = (t: number): [number, number] => {
      const ex = rx * Math.cos(t);
      const ey = ry * Math.sin(t);
      return [x + ex * cosR - ey * sinR, y + ex * sinR + ey * cosR];
    };
    const deriv = (t: number): [number, number] => {
      const ex = -rx * Math.sin(t);
      const ey = ry * Math.cos(t);
      return [ex * cosR - ey * sinR, ex * sinR + ey * cosR];
    };
    const p0 = at(a0);
    if (this.cur) this.lineTo(p0[0], p0[1]);
    else this.moveTo(p0[0], p0[1]);
    if (sweep === 0) return;
    const n = Math.max(1, Math.ceil(Math.abs(sweep) / (Math.PI / 2) - 1e-9));
    const delta = sweep / n;
    const k = (4 / 3) * Math.tan(delta / 4);
    for (let i = 0; i < n; i++) {
      const t0 = a0 + i * delta;
      const t1 = t0 + delta;
      const s = at(t0);
      const e = at(t1);
      const d0 = deriv(t0);
      const d1 = deriv(t1);
      this.bezierCurveTo(s[0] + k * d0[0], s[1] + k * d0[1], e[0] - k * d1[0], e[1] - k * d1[1], e[0], e[1]);
    }
  }

  roundRect(x: number, y: number, w: number, h: number): void {
    this.rect(x, y, w, h);
  }

  // -------------------------------------------------------------------------------------------
  // Peinture
  // -------------------------------------------------------------------------------------------

  /** Émission brute : les motifs en attente passent d'abord, la peinture suivante repart. */
  private raw(...parts: VecItem[]): void {
    if (!this.active) return;
    this.flushPatterns();
    for (const p of parts) if (p !== '') this.items.push(p);
    this.last = null;
  }

  /**
   * Peinture du chemin courant. Un tracé opaque de même style que la peinture précédente, sans
   * rien entre les deux, la prolonge (un seul chemin à plusieurs sous-chemins) : les lecteurs
   * PDF paient chaque opération de peinture, et le fond en compte des centaines de milliers.
   */
  private paint(state: string, key: string, op: string): void {
    this.flushPatterns();
    const last = this.last;
    if (!state && this.pdf.gs === '' && last && last.key === key && last.end === this.items.length && this.items[this.items.length - 1] === op) {
      this.items.pop();
    } else if (state) {
      this.items.push(state);
    }
    for (const p of this.path) this.items.push(p);
    this.items.push(op);
    this.last = { key, end: this.items.length };
  }

  /**
   * Remplissages par motif : une suite de remplissages (sans trait, aplat ni texte entre eux) est
   * regroupée par motif, chaque motif en un seul remplissage. Le lecteur ne prépare ainsi la
   * cellule du motif qu'une fois par suite, au lieu d'une fois par morceau de parcelle.
   */
  private flushPatterns(): void {
    if (!this.pending.size) return;
    for (const [key, paths] of this.pending) {
      const [gs, name, rule] = key.split('|');
      // Pas de `push(...paths)` : une grande suite dépasserait la pile d'appels.
      this.items.push('q\n');
      if (gs) this.items.push(`/${gs} gs\n`);
      this.items.push(`/Pattern cs /${name} scn\n`);
      for (const p of paths) this.items.push(p);
      this.items.push(`${rule}\nQ\n`);
    }
    this.pending.clear();
    this.last = null;
  }

  /** Fin d'image : vide les remplissages en attente. */
  finish(): void {
    this.flushPatterns();
  }

  private get erasing(): boolean {
    return this.st.composite === 'destination-out';
  }

  /** Opérateurs de couleur, d'opacité et de trait nécessaires, d'après l'état PDF courant. */
  private paintState(kind: 'fill' | 'stroke', color: Rgba): string {
    let out = '';
    const alpha = Math.min(1, color.a * this.st.globalAlpha);
    const c = `${num3(color.r)} ${num3(color.g)} ${num3(color.b)}`;
    if (kind === 'fill') {
      if (this.pdf.fill !== c) {
        out += `${c} rg\n`;
        this.pdf.fill = c;
      }
    } else if (this.pdf.stroke !== c) {
      out += `${c} RG\n`;
      this.pdf.stroke = c;
    }
    const gs = alpha >= 0.999 ? '' : this.res.alpha(alpha, alpha);
    if (this.pdf.gs !== gs) {
      out += `/${gs || this.res.alpha(1, 1)} gs\n`;
      this.pdf.gs = gs;
    }
    if (kind === 'stroke') {
      const scale = linearScale(mul(this.base, this.st.m));
      const lw = num(this.st.lineWidth * scale);
      if (this.pdf.lw !== lw) {
        out += `${lw} w\n`;
        this.pdf.lw = lw;
      }
      const cap = CAPS[this.st.lineCap];
      if (this.pdf.cap !== cap) {
        out += `${cap} J\n`;
        this.pdf.cap = cap;
      }
      const join = JOINS[this.st.lineJoin];
      if (this.pdf.join !== join) {
        out += `${join} j\n`;
        this.pdf.join = join;
      }
      const miter = num(Math.max(1, this.st.miterLimit));
      if (this.st.lineJoin === 'miter' && this.pdf.miter !== miter) {
        out += `${miter} M\n`;
        this.pdf.miter = miter;
      }
      const dashOn = this.st.dash.length > 0 && this.st.dash.some((v) => v > 0);
      const segs = dashOn ? (this.st.dash.length % 2 ? [...this.st.dash, ...this.st.dash] : this.st.dash) : [];
      const dash = dashOn ? `[${segs.map((v) => num(v * scale)).join(' ')}] ${num(this.st.dashOffset * scale)} d` : '[] 0 d';
      if (this.pdf.dash !== dash) {
        out += `${dash}\n`;
        this.pdf.dash = dash;
      }
    }
    return out;
  }

  /** Effacement : la forme est ajoutée au masque du canevas (noir = effacé). */
  private erase(kind: 'fill' | 'stroke'): void {
    if (!this.active || !this.path.length) return;
    if (!this.mask) {
      this.mask = { name: '', items: [] };
      this.res.stats.masks += 1;
    }
    const items = this.mask.items;
    items.push('q\n');
    if (kind === 'fill') {
      items.push('0 g\n', ...this.path, 'f\n');
    } else {
      const scale = linearScale(mul(this.base, this.st.m));
      items.push(
        '0 G\n',
        `${num(this.st.lineWidth * scale)} w ${CAPS[this.st.lineCap]} J ${JOINS[this.st.lineJoin]} j\n`,
        ...this.path,
        'S\n',
      );
    }
    items.push('Q\n');
  }

  fill(a?: Path2D | CanvasFillRule, b?: CanvasFillRule): void {
    if (typeof a === 'object' && a !== null) {
      this.res.stats.ignored += 1;
      return;
    }
    const rule = (a ?? b) === 'evenodd' ? 'f*' : 'f';
    this.flushSkip();
    if (!this.active || !this.path.length) return;
    if (this.erasing) {
      this.erase('fill');
      return;
    }
    const style = this.st.fillStyle;
    if (typeof style === 'string') {
      const color = parseColor(style);
      if (!color || color.a * this.st.globalAlpha <= 0.001) return;
      this.paint(this.paintState('fill', color), `fill|${rule}`, `${rule}\n`);
      this.res.stats.paths += 1;
      return;
    }
    const src = typeof CanvasPattern !== 'undefined' && style instanceof CanvasPattern ? patternSourceOf(style) : undefined;
    if (src) {
      // Motif : espace du motif = espace courant du canevas (comme `createPattern`).
      const m = mul(this.base, this.st.m);
      const name = this.res.pattern(src.img, src.color, src.cellW, src.cellH, m);
      if (!name) return;
      const gsAlpha = this.st.globalAlpha >= 0.999 ? '' : this.res.alpha(this.st.globalAlpha, this.st.globalAlpha);
      const key = `${gsAlpha}|${name}|${rule}`;
      const paths = this.pending.get(key);
      if (paths) for (const p of this.path) paths.push(p);
      else this.pending.set(key, [...this.path]);
      this.res.stats.patternFills += 1;
      return;
    }
    this.res.stats.ignored += 1;
  }

  stroke(p?: Path2D): void {
    if (p) {
      this.res.stats.ignored += 1;
      return;
    }
    this.flushSkip();
    if (!this.active || !this.path.length) return;
    if (this.erasing) {
      this.erase('stroke');
      return;
    }
    const style = this.st.strokeStyle;
    const color = typeof style === 'string' ? parseColor(style) : null;
    if (!color) {
      this.res.stats.ignored += 1;
      return;
    }
    if (color.a * this.st.globalAlpha <= 0.001) return;
    this.paint(this.paintState('stroke', color), 'stroke', 'S\n');
    this.res.stats.paths += 1;
  }

  clip(a?: Path2D | CanvasFillRule, b?: CanvasFillRule): void {
    if (typeof a === 'object' && a !== null) return;
    this.flushSkip();
    if (!this.path.length) return;
    if (!this.active) return;
    // Le découpage dure jusqu'au `restore` du niveau : c'est lui qui ouvre le `q` PDF.
    const level = this.levels[this.levels.length - 1];
    if (level && !level.q) {
      this.raw('q\n');
      level.q = true;
      level.pdfAtQ = { ...this.pdf };
    }
    this.raw(widenTileClip(this.path).join(''), (a ?? b) === 'evenodd' ? 'W* n\n' : 'W n\n');
  }

  fillRect(x: number, y: number, w: number, h: number): void {
    const saved = { path: this.path, cur: this.cur, start: this.start, written: this.written, skipped: this.skipped };
    this.beginPath();
    this.rect(x, y, w, h);
    this.fill();
    this.path = saved.path;
    this.cur = saved.cur;
    this.start = saved.start;
    this.written = saved.written;
    this.skipped = saved.skipped;
  }

  strokeRect(x: number, y: number, w: number, h: number): void {
    const saved = { path: this.path, cur: this.cur, start: this.start, written: this.written, skipped: this.skipped };
    this.beginPath();
    this.rect(x, y, w, h);
    this.stroke();
    this.path = saved.path;
    this.cur = saved.cur;
    this.start = saved.start;
    this.written = saved.written;
    this.skipped = saved.skipped;
  }

  /** Effacement complet du canevas (début d'image d'OpenLayers) : l'enregistrement repart. */
  clearRect(x: number, y: number, w: number, h: number): void {
    if (x <= 0 && y <= 0 && x + w >= this.canvas.width && y + h >= this.canvas.height && this.active) {
      this.items = [];
      this.mask = null;
      this.pending.clear();
      this.last = null;
      this.pdf = { ...EMPTY_PDF_STATE };
    }
  }

  // -------------------------------------------------------------------------------------------
  // Textes
  // -------------------------------------------------------------------------------------------

  fillText(text: string, x: number, y: number): void {
    this.text(String(text), x, y, 0);
  }

  strokeText(text: string, x: number, y: number): void {
    this.text(String(text), x, y, 1);
  }

  measureText(text: string): TextMetrics {
    return { width: this.measure.width(text, this.st.font) } as TextMetrics;
  }

  private text(text: string, x: number, y: number, mode: 0 | 1): void {
    if (!this.active || !text.trim() || this.erasing) return;
    const style = mode === 0 ? this.st.fillStyle : this.st.strokeStyle;
    const color = typeof style === 'string' ? parseColor(style) : null;
    if (!color || color.a * this.st.globalAlpha <= 0.001) return;
    const font = parseFont(this.st.font);
    const width = this.measure.width(text, this.st.font);
    const align = this.st.textAlign;
    const dx = align === 'center' ? -width / 2 : align === 'right' || align === 'end' ? -width : 0;
    const dy = this.measure.baselineShift(this.st.font, this.st.textBaseline);
    const s = font.sizePx;
    // Espace du glyphe (y vers le haut) → canevas (y vers le bas) → page.
    const m = mul(mul(this.base, this.st.m), [s, 0, 0, -s, x + dx, y + dy]);
    this.raw(this.paintState(mode === 0 ? 'fill' : 'stroke', color), { k: 't', s: text, weight: font.weight, italic: font.italic, m, mode });
    this.res.stats.texts += 1;
  }

  // -------------------------------------------------------------------------------------------
  // Images
  // -------------------------------------------------------------------------------------------

  drawImage(image: CanvasImageSource, ...args: number[]): void {
    if (!this.active || this.erasing) return;
    const iw = (image as { width: number }).width;
    const ih = (image as { height: number }).height;
    let sx = 0;
    let sy = 0;
    let sw = iw;
    let sh = ih;
    let dx: number;
    let dy: number;
    let dw: number;
    let dh: number;
    if (args.length >= 8) [sx, sy, sw, sh, dx, dy, dw, dh] = args;
    else if (args.length >= 4) [dx, dy, dw, dh] = args;
    else {
      [dx, dy] = args;
      dw = iw;
      dh = ih;
    }
    if (!(sw > 0 && sh > 0 && dw !== 0 && dh !== 0)) return;
    // Espace de l'image (pixels de la source) → canevas.
    const local: Mat = [dw / sw, 0, 0, dh / sh, dx - (sx * dw) / sw, dy - (sy * dh) / sh];

    const picto = pictoSourceOf(image);
    if (picto) {
      this.save();
      this.st.m = mul(mul(this.st.m, local), [iw / picto.w, 0, 0, ih / picto.h, 0, 0]);
      // Le pictogramme est découpé comme le serait l'image source.
      const clipRect = sx !== 0 || sy !== 0 || sw < iw || sh < ih;
      if (clipRect) {
        this.beginPath();
        this.rect((sx * picto.w) / iw, (sy * picto.h) / ih, (sw * picto.w) / iw, (sh * picto.h) / ih);
        this.clip();
      }
      this.beginPath();
      picto.draw(this as unknown as CanvasRenderingContext2D);
      this.beginPath();
      this.restore();
      this.res.stats.pictos += 1;
      return;
    }

    const name = this.res.image(image, sx, sy, sw, sh);
    if (!name) {
      this.res.stats.ignored += 1;
      return;
    }
    // Carré unité de l'image PDF (rangée 0 en haut) → rectangle de destination.
    const m = mul(mul(this.base, this.st.m), [dw, 0, 0, -dh, dx, dy + dh]);
    const gs = this.st.globalAlpha >= 0.999 ? '' : this.res.alpha(this.st.globalAlpha, this.st.globalAlpha);
    this.raw(`q\n${gs ? `/${gs} gs\n` : ''}${m.map(num4).join(' ')} cm\n/${name} Do\nQ\n`);
  }

  // Méthodes sans effet sur l'export, présentes pour qu'OpenLayers ne les trouve pas manquantes.
  createPattern(): CanvasPattern | null {
    return null;
  }
  getImageData(_x: number, _y: number, w: number, h: number): ImageData {
    return { width: w, height: h, data: new Uint8ClampedArray(Math.max(0, w * h * 4)) } as ImageData;
  }
  putImageData(): void {
    this.res.stats.ignored += 1;
  }
  isPointInPath(): boolean {
    return false;
  }
  getContextAttributes(): CanvasRenderingContext2DSettings {
    return {};
  }
}

function num3(n: number): string {
  return String(Math.round(n * 1000) / 1000);
}

function num4(n: number): string {
  const r = Math.round(n * 10000) / 10000;
  return Object.is(r, -0) ? '0' : String(r);
}

export function invert(m: Mat): Mat | null {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!det) return null;
  return [
    m[3] / det,
    -m[1] / det,
    -m[2] / det,
    m[0] / det,
    (m[2] * m[5] - m[3] * m[4]) / det,
    (m[1] * m[4] - m[0] * m[5]) / det,
  ];
}

/**
 * Assemble le contenu des canevas enregistrés, dans l'ordre d'empilement des couches. Un
 * canevas qui porte des effacements est peint sous son masque de transparence.
 */
export function collectVectorBody(
  recorders: RecordingContext2D[],
  res: VectorResources,
  widthPt: number,
  heightPt: number,
  /** Rang du premier canevas d'écritures (aucun par défaut). */
  firstLabels = recorders.length,
): VectorMapBody {
  // Chaînes consécutives regroupées : moins d'objets à copier vers le worker.
  const items: VecItem[] = [];
  let buf: string[] = [];
  const flush = () => {
    if (buf.length) items.push(buf.join(''));
    buf = [];
  };
  const push = (it: VecItem) => {
    if (typeof it === 'string') buf.push(it);
    else {
      flush();
      items.push(it);
    }
  };
  let labelsAt = -1;
  for (const [i, rec] of recorders.entries()) {
    if (i === firstLabels) {
      flush();
      labelsAt = items.length;
    }
    rec.finish();
    if (!rec.items.length) continue;
    if (rec.mask && rec.mask.items.length) {
      rec.mask.name = `Mk${res.masks.length + 1}`;
      rec.mask.items = [rec.mask.items.join('')];
      res.masks.push(rec.mask);
      push(`q\n/${rec.mask.name} gs\n`);
    } else {
      push('q\n');
    }
    for (const it of rec.items) push(it);
    push('Q\n');
  }
  flush();
  return {
    widthPt,
    heightPt,
    items,
    labelsAt: labelsAt < 0 ? items.length : labelsAt,
    images: res.images,
    patterns: res.patterns,
    alphas: [...res.alphas.values()],
    masks: res.masks,
    stats: { ...res.stats },
  };
}
