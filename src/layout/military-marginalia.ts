/**
 * Habillage hors-cadre des cartes topographiques militaires (gabarit inspiré des séries
 * AMS / NGA V7xx, L7xxx et des cartes OTAN au 1:50 000).
 *
 * Le module produit une « liste d'affichage » de primitives exprimées en millimètres dans
 * le repère de la feuille (origine au coin supérieur gauche). La même liste est peinte sur
 * l'aperçu écran (Canvas 2D) et dans le PDF vectoriel (jsPDF, Web Worker) : le rendu est
 * donc strictement identique entre la prévisualisation et l'export.
 */
import { toMgrs } from '../map/mgrs.ts';
import * as geomagnetism from 'geomagnetism';
import { fromLonLat, toLonLat } from 'ol/proj.js';

import type { PrintLayoutConfig } from '../types.ts';
import { DTM50, PX_PER_MM } from '../map/dtm50/palette.ts';
import { PICTOS, type PictoName, type PatternName, type RouteMarkerKind, getPattern, getPicto, getRouteMarker, routeMarkerShape } from '../map/dtm50/pictos.ts';
import { DTM_FORMAT_SCALE, formatScaleDenominator } from './paper-math.ts';
import type { DtmSheet } from './sheet-index.ts';
import type { MarginData } from './margin-data.ts';
import { MARGIN_FONT_FAMILY, loadMarginFonts } from './margin-fonts.ts';
import { code39Bars } from './barcode39.ts';
import { type NetworkLine, type Objective, computeObjectives, formatObjectiveKm } from './objectives.ts';
import { communesIn } from '../map/dtm50/communes.ts';

// ============================================================================
// Primitives
// ============================================================================

export type MmPt = [number, number];

export interface MgPath {
  k: 'path';
  pts: MmPt[];
  closed?: boolean;
  stroke?: string;
  lw?: number;
  fill?: string;
  dash?: number[];
  /** Opacité du trait (0..1) */
  sa?: number;
  /** Opacité du remplissage (0..1) */
  fa?: number;
}

export interface MgText {
  k: 'text';
  x: number;
  y: number;
  s: string;
  /** Corps en points typographiques (1 pt = 0,3528 mm) */
  pt: number;
  font?: 'sans' | 'serif';
  bold?: boolean;
  italic?: boolean;
  align?: 'left' | 'center' | 'right';
  base?: 'top' | 'middle' | 'alphabetic' | 'bottom';
  color?: string;
  /** Halo clair sous le texte (lisibilité sur le fond cartographique) */
  halo?: string;
  /** Graisse medium (500) de la police étroite, prescrite pour certaines notes DTM50. */
  medium?: boolean;
  /** Graisse maigre (300), avec l'italique uniquement. */
  light?: boolean;
  /** Rotation en degrés, sens trigonométrique (texte le long d'un bord vertical). */
  rot?: number;
}

export interface MgCircle {
  k: 'circle';
  cx: number;
  cy: number;
  r: number;
  stroke?: string;
  fill?: string;
  lw?: number;
  sa?: number;
  fa?: number;
  /**
   * Point de l'indicateur de chargement (0, 1 ou 2) : à l'écran, le point actif est choisi à la
   * peinture (`paintMarginaliaOnCanvas`), sans reconstruire l'habillage à chaque phase.
   */
  blink?: number;
}

/**
 * Image matricielle (pictogramme ou motif de la légende), en PNG haute définition. `key`
 * retrouve le canevas d'origine pour l'aperçu ; `src` sert au PDF.
 */
export interface MgImage {
  k: 'image';
  x: number;
  y: number;
  w: number;
  h: number;
  key: string;
  src: string;
}

export type MgPrim = MgPath | MgText | MgCircle | MgImage;

/** Canevas des images de l'habillage, par clé (aperçu écran). */
const imageCanvases = new Map<string, { canvas: HTMLCanvasElement; src: string }>();

export const PT_TO_MM = 25.4 / 72;

// ============================================================================
// Mesure du texte : police étroite de l'habillage (identique à l'aperçu et au PDF)
// ============================================================================

let measureCtx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null;

function getMeasureCtx(): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null {
  if (measureCtx) return measureCtx;
  // Canvas du document de préférence : il voit les polices chargées dans `document.fonts`.
  if (typeof document !== 'undefined') {
    measureCtx = document.createElement('canvas').getContext('2d');
  } else if (typeof OffscreenCanvas !== 'undefined') {
    measureCtx = new OffscreenCanvas(8, 8).getContext('2d');
  }
  return measureCtx;
}

export function cssFontFor(t: Pick<MgText, 'font' | 'bold' | 'italic' | 'medium' | 'light'>, px: number): string {
  const family =
    t.font === 'serif'
      ? '"Times New Roman", Times, "Liberation Serif", serif'
      : `"${MARGIN_FONT_FAMILY}", "Roboto Condensed", "Arial Narrow", sans-serif`;
  return `${t.italic ? 'italic ' : ''}${t.bold ? '700' : t.medium ? '500' : t.light ? '300' : '400'} ${px}px ${family}`;
}

/**
 * Largeurs déjà mesurées (police à 100 px), par police et texte : l'habillage remesure les mêmes
 * milliers de textes à chaque reconstruction (changement de feuille, données reçues). Vidé
 * quand une police finit de charger, la largeur changeant alors.
 */
const textWidths = new Map<string, number>();
const TEXT_WIDTHS_MAX = 50_000;
if (typeof document !== 'undefined') {
  document.fonts?.addEventListener?.('loadingdone', () => textWidths.clear());
  // Police de l'habillage ajoutée par l'API FontFace (sans « loadingdone ») : vidé dès son
  // arrivée, avant que l'aperçu ne reconstruise l'habillage avec elle.
  void loadMarginFonts().then(() => textWidths.clear());
}

export function measureTextMm(
  s: string,
  pt: number,
  opts: Pick<MgText, 'font' | 'bold' | 'italic' | 'medium' | 'light'> = {},
): number {
  const ctx = getMeasureCtx();
  const sizeMm = pt * PT_TO_MM;
  if (!ctx) return s.length * sizeMm * 0.55;
  const font = cssFontFor(opts, 100);
  const key = `${font}|${s}`;
  let w = textWidths.get(key);
  if (w === undefined) {
    ctx.font = font;
    w = ctx.measureText(s).width;
    if (textWidths.size >= TEXT_WIDTHS_MAX) textWidths.clear();
    textWidths.set(key, w);
  }
  return (w / 100) * sizeMm;
}

function truncateToWidth(
  s: string,
  pt: number,
  maxMm: number,
  opts: Pick<MgText, 'font' | 'bold' | 'italic' | 'medium' | 'light'> = {},
): string {
  if (measureTextMm(s, pt, opts) <= maxMm) return s;
  let out = s;
  while (out.length > 1 && measureTextMm(`${out}…`, pt, opts) > maxMm) {
    out = out.slice(0, -1);
  }
  return `${out.trimEnd()}…`;
}

function wrapText(
  s: string,
  pt: number,
  maxMm: number,
  opts: Pick<MgText, 'font' | 'bold' | 'italic' | 'medium' | 'light'> = {},
): string[] {
  const lines: string[] = [];
  for (const para of s.split(/\r?\n/)) {
    // L'espace insécable ne coupe pas la ligne.
    const words = para.split(/[^\S\u00a0]+/).filter(Boolean);
    if (words.length === 0) {
      lines.push('');
      continue;
    }
    let cur = '';
    for (const w of words) {
      const next = cur ? `${cur} ${w}` : w;
      if (measureTextMm(next, pt, opts) <= maxMm || !cur) {
        cur = next;
      } else {
        lines.push(cur);
        cur = w;
      }
    }
    if (cur) lines.push(cur);
  }
  return lines;
}

// ============================================================================
// Contexte de calcul
// ============================================================================

export interface MarginaliaSheet {
  widthMm: number;
  heightMm: number;
  mapLeftMm: number;
  mapTopMm: number;
  mapWidthMm: number;
  mapHeightMm: number;
  formatScale: number;
}

export interface MarginaliaContext {
  config: PrintLayoutConfig;
  sheet: MarginaliaSheet;
  /** Convertit un point du repère feuille (mm), situé dans le cadre utile, en [lon, lat]. */
  sheetMmToLonLat: (xMm: number, yMm: number) => [number, number] | null;
  /** Inverse : [lon, lat] → point du repère feuille (mm). */
  lonLatToSheetMm: (lon: number, lat: number) => MmPt | null;
  /** Coordonnées projetées (mètres de la projection active) d'un point de la feuille. */
  sheetMmToProjected: (xMm: number, yMm: number) => [number, number];
  /** Inverse : coordonnées du quadrillage (E, N) → point de la feuille (mm). */
  projectedToSheetMm: (e: number, n: number) => MmPt;
  projection: { isUtm: boolean; zone: number | null; hemisphere: 'N' | 'S' | null };
  /** Feuille DTM sur laquelle la mise en page est calée (sinon cadre rectangulaire libre). */
  dtm: { sheet: DtmSheet; adjoining: string[] } | null;
  /** Données d'altitude et de limites ; `null` tant que le chargement est en cours. */
  data: MarginData | null;
  /** Phase de l'animation d'actualisation (points défilants) pendant le chargement. */
  loadingPhase?: number;
  basemapCredits: string;
  /** Années des données du fond (note d'actualité), quand l'utilisateur n'en impose pas. */
  sourceYears: string;
  date: Date;
}

/**
 * Fonctions de passage feuille (mm) ↔ terrain pour une emprise exprimée dans la projection
 * `projCode` et un cadre utile `metrics` (identiques à l'écran et à l'export).
 */
export function createSheetTransforms(
  extent: [number, number, number, number] | number[],
  metrics: { mapLeftMm: number; mapTopMm: number; mapWidthMm: number; mapHeightMm: number },
  projCode: string,
  /** Fuseau UTM du quadrillage, si différent de la projection d'affichage. */
  gridCode?: string,
): Pick<MarginaliaContext, 'sheetMmToLonLat' | 'lonLatToSheetMm' | 'sheetMmToProjected' | 'projectedToSheetMm'> {
  const spanX = extent[2] - extent[0];
  const spanY = extent[3] - extent[1];
  const toProj = (xMm: number, yMm: number): [number, number] => [
    extent[0] + ((xMm - metrics.mapLeftMm) / metrics.mapWidthMm) * spanX,
    extent[3] - ((yMm - metrics.mapTopMm) / metrics.mapHeightMm) * spanY,
  ];
  const fromProj = (c: number[]): MmPt => [
    metrics.mapLeftMm + ((c[0] - extent[0]) / spanX) * metrics.mapWidthMm,
    metrics.mapTopMm + ((extent[3] - c[1]) / spanY) * metrics.mapHeightMm,
  ];
  const foreignGrid = gridCode && gridCode !== projCode ? gridCode : null;
  return {
    sheetMmToProjected: (xMm, yMm) => {
      const c = toProj(xMm, yMm);
      if (!foreignGrid) return c;
      const g = fromLonLat(toLonLat(c, projCode), foreignGrid);
      return [g[0], g[1]];
    },
    projectedToSheetMm: (e, n) => {
      const c = foreignGrid ? fromLonLat(toLonLat([e, n], foreignGrid), projCode) : [e, n];
      return fromProj(c);
    },
    sheetMmToLonLat: (xMm, yMm) => {
      const ll = toLonLat(toProj(xMm, yMm), projCode);
      return Number.isFinite(ll[0]) && Number.isFinite(ll[1]) ? [ll[0], ll[1]] : null;
    },
    lonLatToSheetMm: (lon, lat) => {
      const c = fromLonLat([lon, lat], projCode);
      if (!Number.isFinite(c[0]) || !Number.isFinite(c[1])) return null;
      return fromProj(c);
    },
  };
}

function sheetNumberOf(ctx: MarginaliaContext): string {
  return ctx.dtm?.sheet.number ?? ctx.config.milSheetNumber.trim();
}

const INK = '#1a1a1a';
const INK_SOFT = '#3d3d3d';
/** « Dk-Brown 1815 » (brun-rouge) de la DTM50 : classification, système géodésique. */
const DK_BROWN = '#7c2529';

// ============================================================================
// Outils géodésiques
// ============================================================================

const DEG = Math.PI / 180;

/**
 * Corps prescrit par la DTM50 (annexe A), en points, ramené au repère des primitives : les
 * corps y sont multipliés par `formatScale`, qui vaut DTM_FORMAT_SCALE sur une feuille DTM.
 * Sur une feuille DTM, le texte imprimé a donc exactement le corps de la norme.
 */
const S = (pt: number): number => pt / DTM_FORMAT_SCALE;

function formatDms(deg: number, posHem: string, negHem: string, withSeconds = false): string {
  const hem = deg < 0 ? negHem : posHem;
  const abs = Math.abs(deg);
  let d = Math.floor(abs);
  let m = Math.floor((abs - d) * 60);
  let s = Math.round(((abs - d) * 60 - m) * 60);
  if (!withSeconds) {
    m = Math.round((abs - d) * 60);
    s = 0;
  }
  if (s === 60) {
    s = 0;
    m += 1;
  }
  if (m === 60) {
    m = 0;
    d += 1;
  }
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return withSeconds ? `${d}°${mm}'${ss}" ${hem}` : `${d}°${mm}' ${hem}`;
}

function formatAngleShort(deg: number): string {
  const abs = Math.abs(deg);
  const d = Math.floor(abs);
  const m = Math.round((abs - d) * 60);
  return m === 60 ? `${d + 1}°00'` : `${d}°${String(m).padStart(2, '0')}'`;
}

/** Millièmes OTAN (6 400 par tour). */
function toMils(deg: number): number {
  return Math.round((Math.abs(deg) * 6400) / 360);
}

/** Convergence des méridiens (angle Nord du quadrillage / Nord géographique), en degrés. */
function gridConvergenceDeg(lon: number, lat: number, zone: number | null): number {
  if (!zone) return 0;
  const lon0 = (zone - 1) * 6 - 180 + 3;
  return Math.atan(Math.tan((lon - lon0) * DEG) * Math.sin(lat * DEG)) / DEG;
}

function declinationDeg(lon: number, lat: number, date: Date): { decl: number; annual: number; model: string } | null {
  try {
    const m = geomagnetism.model(date, { allowOutOfBoundsModel: true });
    const d0 = m.point([lat, lon]).decl;
    const next = new Date(date.getTime() + 365.25 * 86400000);
    const m1 = geomagnetism.model(next, { allowOutOfBoundsModel: true });
    const d1 = m1.point([lat, lon]).decl;
    return { decl: d0, annual: d1 - d0, model: m.name || 'WMM' };
  } catch {
    return null;
  }
}

// ============================================================================
// Constructeur de primitives
// ============================================================================

class Painter {
  prims: MgPrim[] = [];
  fs: number;
  constructor(fs: number) {
    this.fs = fs;
  }

  /** Image matricielle `make` (dessinée en mm à `pxPerMm`), mise en cache sous `key`. */
  image(x: number, y: number, w: number, h: number, key: string, make: () => HTMLCanvasElement | null): void {
    if (typeof document === 'undefined') return;
    let img = key.endsWith(':pending') ? undefined : imageCanvases.get(key);
    if (!img) {
      const canvas = make();
      if (!canvas) return;
      img = { canvas, src: canvas.toDataURL('image/png') };
      imageCanvases.set(key, img);
    }
    this.prims.push({ k: 'image', x, y, w, h, key, src: img.src });
  }

  text(x: number, y: number, s: string, pt: number, o: Omit<MgText, 'k' | 'x' | 'y' | 's' | 'pt'> = {}): void {
    if (!s) return;
    this.prims.push({ k: 'text', x, y, s, pt: pt * this.fs, color: INK, ...o });
  }

  /** Largeur (mm) d'un texte au corps `pt` (déjà multiplié par formatScale en interne). */
  w(s: string, pt: number, o: Pick<MgText, 'font' | 'bold' | 'italic' | 'medium' | 'light'> = {}): number {
    return measureTextMm(s, pt * this.fs, o);
  }

  line(pts: MmPt[], lw: number, stroke = INK, dash?: number[]): void {
    this.prims.push({ k: 'path', pts, stroke, lw: lw * this.fs, dash });
  }

  rect(x: number, y: number, w: number, h: number, o: { stroke?: string; fill?: string; lw?: number; fa?: number } = {}): void {
    this.prims.push({
      k: 'path',
      pts: [
        [x, y],
        [x + w, y],
        [x + w, y + h],
        [x, y + h],
      ],
      closed: true,
      stroke: o.stroke,
      fill: o.fill,
      fa: o.fa,
      lw: (o.lw ?? 0.2) * this.fs,
    });
  }

  poly(pts: MmPt[], o: { stroke?: string; fill?: string; lw?: number; fa?: number; sa?: number; dash?: number[] }): void {
    this.prims.push({ k: 'path', pts, closed: true, stroke: o.stroke, fill: o.fill, fa: o.fa, sa: o.sa, dash: o.dash, lw: (o.lw ?? 0.2) * this.fs });
  }

  circle(cx: number, cy: number, r: number, o: { stroke?: string; fill?: string; lw?: number; fa?: number; sa?: number; blink?: number }): void {
    this.prims.push({ k: 'circle', cx, cy, r, stroke: o.stroke, fill: o.fill, fa: o.fa, sa: o.sa, lw: (o.lw ?? 0.2) * this.fs, blink: o.blink });
  }
}

// ============================================================================
// 1. Graduations géographiques et coordonnées des coins
// ============================================================================

const ANGLE_STEPS_DEG = [
  5 / 3600, 10 / 3600, 15 / 3600, 30 / 3600,
  1 / 60, 2 / 60, 5 / 60, 10 / 60, 15 / 60, 30 / 60,
  1, 2, 5, 10,
];

function formatTickAngle(val: number, step: number): string {
  const abs = Math.abs(val);
  const totalSec = Math.round(abs * 3600);
  const d = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (step >= 1 || (m === 0 && s === 0)) return `${d}°`;
  if (step < 1 / 60 && s !== 0) return `${s}"`;
  return `${m}'`;
}

type Side = 'top' | 'bottom' | 'left' | 'right';

interface NeatEdges {
  top: MmPt[];
  right: MmPt[];
  bottom: MmPt[];
  left: MmPt[];
}

/**
 * Filet (neatline) : rectangle du cadre utile, ou quadrilatère géographique (méridiens et
 * parallèles) de la coupure DTM. Les bords sont orientés O→E (haut, bas) et N→S (gauche, droite).
 */
function neatlineEdges(ctx: MarginaliaContext): NeatEdges {
  const { mapLeftMm: L, mapTopMm: T, mapWidthMm: W, mapHeightMm: H } = ctx.sheet;
  const N = 48;
  if (ctx.dtm) {
    const s = ctx.dtm.sheet;
    const along = (f: (t: number) => [number, number]) => {
      const out: MmPt[] = [];
      for (let i = 0; i <= N; i++) {
        const [lon, lat] = f(i / N);
        const pt = ctx.lonLatToSheetMm(lon, lat);
        if (pt) out.push(pt);
      }
      return out;
    };
    return {
      top: along((t) => [s.west + (s.east - s.west) * t, s.north]),
      bottom: along((t) => [s.west + (s.east - s.west) * t, s.south]),
      left: along((t) => [s.west, s.north - (s.north - s.south) * t]),
      right: along((t) => [s.east, s.north - (s.north - s.south) * t]),
    };
  }
  const seg = (a: MmPt, b: MmPt) => {
    const out: MmPt[] = [];
    for (let i = 0; i <= N; i++) out.push([a[0] + ((b[0] - a[0]) * i) / N, a[1] + ((b[1] - a[1]) * i) / N]);
    return out;
  };
  return {
    top: seg([L, T], [L + W, T]),
    bottom: seg([L, T + H], [L + W, T + H]),
    left: seg([L, T], [L, T + H]),
    right: seg([L + W, T], [L + W, T + H]),
  };
}

function drawNeatlineAndMask(p: Painter, ctx: MarginaliaContext, e: NeatEdges): void {
  const { mapLeftMm: L, mapTopMm: T, mapWidthMm: W, mapHeightMm: H } = ctx.sheet;
  if (ctx.dtm && e.top.length > 1 && e.bottom.length > 1 && e.left.length > 1 && e.right.length > 1) {
    // Masque blanc entre le cadre rectangulaire et le quadrilatère géographique de la coupure
    const pad = 0.05;
    const rTL: MmPt = [L - pad, T - pad];
    const rTR: MmPt = [L + W + pad, T - pad];
    const rBR: MmPt = [L + W + pad, T + H + pad];
    const rBL: MmPt = [L - pad, T + H + pad];
    const white = { fill: '#ffffff', lw: 0 };
    p.poly([rTL, rTR, ...[...e.top].reverse()], white);
    p.poly([rBL, ...e.bottom, rBR], white);
    p.poly([rTL, ...e.left, rBL], white);
    p.poly([rTR, rBR, ...[...e.right].reverse()], white);
    p.poly([...e.top, ...e.right.slice(1), ...[...e.bottom].reverse().slice(1), ...[...e.left].reverse().slice(1)], { stroke: INK, lw: 0.35 });
    return;
  }
  p.rect(L, T, W, H, { stroke: INK, lw: 0.35 });
}

function drawGraticuleTicks(p: Painter, ctx: MarginaliaContext, e: NeatEdges): void {
  const fs = p.fs;
  const defs: Array<{ side: Side; pts: MmPt[]; axis: 'lon' | 'lat'; inward: MmPt }> = [
    { side: 'top', pts: e.top, axis: 'lon', inward: [0, 1] },
    { side: 'bottom', pts: e.bottom, axis: 'lon', inward: [0, -1] },
    { side: 'left', pts: e.left, axis: 'lat', inward: [1, 0] },
    { side: 'right', pts: e.right, axis: 'lat', inward: [-1, 0] },
  ];

  for (const d of defs) {
    const samples: Array<{ pos: MmPt; v: number }> = [];
    for (const pos of d.pts) {
      const ll = ctx.sheetMmToLonLat(pos[0], pos[1]);
      if (ll) samples.push({ pos, v: d.axis === 'lon' ? ll[0] : ll[1] });
    }
    if (samples.length < 2) continue;
    const a = samples[0].pos;
    const b = samples[samples.length - 1].pos;
    const lenMm = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const span = Math.abs(samples[samples.length - 1].v - samples[0].v);
    if (span <= 0) continue;
    const degPerMm = span / lenMm;
    // Coupure DTM (DTM50 § 3.3.1.5.1) : graduations à la minute, valeurs toutes les 5′ au
    // 1:50 000 et toutes les 10′ au 1:100 000. Cadre libre : pas adapté à la longueur du bord.
    const dtm = Boolean(ctx.dtm);
    const tickStep = dtm ? 1 / 60 : (ANGLE_STEPS_DEG.find((s) => s / degPerMm >= 5.5 * fs) ?? 10);
    const labelStep = dtm
      ? (ctx.config.scaleDenominator >= 100000 ? 10 : 5) / 60
      : (ANGLE_STEPS_DEG.find(
          (s) => s >= tickStep * 3 && Math.abs(s / tickStep - Math.round(s / tickStep)) < 1e-6 && s / degPerMm >= 24 * fs,
        ) ?? tickStep * 5);

    for (let i = 1; i < samples.length; i++) {
      const s0 = samples[i - 1];
      const s1 = samples[i];
      const lo = Math.min(s0.v, s1.v);
      const hi = Math.max(s0.v, s1.v);
      const k0 = Math.ceil(lo / tickStep - 1e-9);
      const k1 = Math.floor(hi / tickStep + 1e-9);
      for (let k = k0; k <= k1; k++) {
        const val = k * tickStep;
        if (val < lo || val >= hi) continue;
        const t = (val - s0.v) / (s1.v - s0.v);
        const x = s0.pos[0] + (s1.pos[0] - s0.pos[0]) * t;
        const y = s0.pos[1] + (s1.pos[1] - s0.pos[1]) * t;
        if (Math.hypot(x - a[0], y - a[1]) < 3 * fs || Math.hypot(x - b[0], y - b[1]) < 3 * fs) continue;

        const isLabel = Math.abs(val / labelStep - Math.round(val / labelStep)) < 1e-6;
        const len = (isLabel ? 2.6 : 1.4) * fs;
        if (dtm) {
          // Les graduations géographiques chevauchent le filet (petite partie à l'intérieur),
          // ce qui les distingue des amorces du quadrillage UTM, entièrement extérieures.
          const inLen = (isLabel ? 1.1 : 0.7) * fs;
          const outLen = (isLabel ? 1.9 : 1.2) * fs;
          p.line([[x - d.inward[0] * outLen, y - d.inward[1] * outLen], [x + d.inward[0] * inLen, y + d.inward[1] * inLen]], isLabel ? 0.25 : 0.18);
        } else {
          p.line([[x, y], [x + d.inward[0] * len, y + d.inward[1] * len]], isLabel ? 0.25 : 0.18);
        }
        if (isLabel) {
          const off = (dtm ? 1.1 * fs : len) + 0.6 * fs;
          p.text(x + d.inward[0] * off, y + d.inward[1] * off, formatTickAngle(val, labelStep), 5.2, {
            align: d.side === 'left' ? 'left' : d.side === 'right' ? 'right' : 'center',
            base: d.side === 'top' ? 'top' : d.side === 'bottom' ? 'bottom' : 'middle',
            halo: '#ffffff',
            color: INK_SOFT,
            italic: true,
          });
        }
      }
    }
  }
}

function drawCornerCoordinates(p: Painter, ctx: MarginaliaContext, e: NeatEdges): void {
  const fs = p.fs;
  const corners: Array<{ pt: MmPt | undefined; h: 'l' | 'r'; v: 't' | 'b'; ll: [number, number] | null }> = [
    { pt: e.top[0], h: 'l', v: 't', ll: null },
    { pt: e.top[e.top.length - 1], h: 'r', v: 't', ll: null },
    { pt: e.bottom[0], h: 'l', v: 'b', ll: null },
    { pt: e.bottom[e.bottom.length - 1], h: 'r', v: 'b', ll: null },
  ];
  const s = ctx.dtm?.sheet;
  for (const c of corners) {
    if (!c.pt) continue;
    c.ll = s
      ? [c.h === 'l' ? s.west : s.east, c.v === 't' ? s.north : s.south]
      : ctx.sheetMmToLonLat(c.pt[0] + (c.h === 'l' ? 0.01 : -0.01), c.pt[1] + (c.v === 't' ? 0.01 : -0.01));
    if (!c.ll) continue;
    const [x, y] = c.pt;
    const ly = c.v === 't' ? y - 7.2 * fs : y + 7.2 * fs;
    p.text(x, ly, formatDms(c.ll[0], 'E', 'O'), 5.6, { align: 'center', base: c.v === 't' ? 'bottom' : 'top', bold: true });
    const lx = c.h === 'l' ? x - 1.2 * fs : x + 1.2 * fs;
    p.text(lx, y + (c.v === 't' ? -1.0 : 1.0) * fs, formatDms(c.ll[1], 'N', 'S'), 5.6, {
      align: c.h === 'l' ? 'right' : 'left',
      base: c.v === 't' ? 'bottom' : 'top',
      bold: true,
    });
    const dx = c.h === 'l' ? -1 : 1;
    const dy = c.v === 't' ? -1 : 1;
    p.line([[x, y], [x + dx * 4 * fs, y]], 0.2);
    p.line([[x, y], [x, y + dy * 4 * fs]], 0.2);
  }
}

/** Valeur kilométrique « principale » (2 chiffres) et préfixe en exposant (centaines de km). */
function gridKmParts(meters: number): { prefix: string; main: string } {
  const km = Math.floor(Math.round(meters) / 1000);
  return { prefix: String(Math.floor(km / 100)), main: String(km % 100).padStart(2, '0') };
}

/**
 * Étiquettes du quadrillage UTM au droit du filet géographique (feuilles DTM), façon NGA :
 * deux chiffres principaux, valeur complète (exposant + « 000m E./N. ») sur la première ligne.
 */
function drawGridNeatLabels(p: Painter, ctx: MarginaliaContext, e: NeatEdges, stepM = 1000): void {
  const fs = p.fs;
  const defs: Array<{ side: Side; pts: MmPt[]; axis: 0 | 1 }> = [
    { side: 'top', pts: e.top, axis: 0 },
    { side: 'bottom', pts: e.bottom, axis: 0 },
    { side: 'left', pts: [...e.left].reverse(), axis: 1 },
    { side: 'right', pts: [...e.right].reverse(), axis: 1 },
  ];
  for (const d of defs) {
    const vals = d.pts.map((pt) => ctx.sheetMmToProjected(pt[0], pt[1])[d.axis]);
    let first = true;
    for (let i = 1; i < d.pts.length; i++) {
      const v0 = vals[i - 1];
      const v1 = vals[i];
      const lo = Math.min(v0, v1);
      const hi = Math.max(v0, v1);
      for (let k = Math.ceil(lo / stepM); k * stepM < hi; k++) {
        const v = k * stepM;
        const t = (v - v0) / (v1 - v0);
        const x = d.pts[i - 1][0] + (d.pts[i][0] - d.pts[i - 1][0]) * t;
        const y = d.pts[i - 1][1] + (d.pts[i][1] - d.pts[i - 1][1]) * t;
        const out: MmPt = d.side === 'top' ? [0, -1] : d.side === 'bottom' ? [0, 1] : d.side === 'left' ? [-1, 0] : [1, 0];
        p.line([[x, y], [x + out[0] * 1.6 * fs, y + out[1] * 1.6 * fs]], 0.2);
        const { prefix, main } = gridKmParts(v);
        const bigPt = 7.2;
        const smallPt = 4.6;
        const bigW = p.w(main, bigPt, { bold: true });
        if (d.side === 'top' || d.side === 'bottom') {
          const ty = d.side === 'top' ? y - 2 * fs : y + 2 * fs;
          const base = d.side === 'top' ? 'bottom' : 'top';
          p.text(x, ty, main, bigPt, { bold: true, align: 'center', base });
          if (first) {
            p.text(x - bigW / 2 - 0.2 * fs, ty + (d.side === 'top' ? -1.4 : 0) * fs, prefix, smallPt, { align: 'right', base });
            p.text(x + bigW / 2 + 0.2 * fs, ty + (d.side === 'top' ? -1.4 : 0) * fs, '000m E.', smallPt, { base });
          }
        } else {
          const tx = d.side === 'left' ? x - 2.1 * fs : x + 2.1 * fs;
          const align = d.side === 'left' ? 'right' : 'left';
          if (first) {
            // Valeur complète en ligne : exposant, chiffres principaux, « 000m N. »
            const suf = '000m N.';
            const sufW = p.w(suf, smallPt);
            const preW = p.w(prefix, smallPt);
            const total = preW + 0.2 * fs + bigW + 0.3 * fs + sufW;
            const x0 = d.side === 'left' ? tx - total : tx;
            p.text(x0, y - 1.2 * fs, prefix, smallPt, { base: 'middle' });
            p.text(x0 + preW + 0.2 * fs, y, main, bigPt, { bold: true, base: 'middle' });
            p.text(x0 + preW + 0.5 * fs + bigW, y + 0.4 * fs, suf, smallPt, { base: 'middle' });
          } else {
            p.text(tx, y, main, bigPt, { bold: true, align, base: 'middle' });
          }
        }
        first = false;
      }
    }
  }
}

/** Longueur (m) d'une seconde de latitude et de longitude à la latitude `lat` (WGS 84). */
function secondLengths(lat: number): { lat: number; lon: number } {
  const f = lat * DEG;
  const mPerDegLat = 111132.954 - 559.822 * Math.cos(2 * f) + 1.175 * Math.cos(4 * f);
  const mPerDegLon = 111412.84 * Math.cos(f) - 93.5 * Math.cos(3 * f);
  return { lat: mPerDegLat / 3600, lon: mPerDegLon / 3600 };
}

/** Texte d'une note d'équivalence (annexe A), anglais puis traduction sur la même ligne. */
function equivalencyText(ctx: MarginaliaContext, kind: 'lat' | 'lon', m: number): string {
  const en = `One second of ${kind === 'lat' ? 'latitude' : 'longitude'} equals ${m.toFixed(1)}m`;
  const fr = `Une seconde de ${kind === 'lat' ? 'latitude' : 'longitude'} égale ${m.toFixed(1).replace('.', ',')} m`;
  const sub = trSub(ctx, fr);
  return sub ? `${en}   ·   ${sub}` : tr(ctx, en, fr);
}

/**
 * Notes d'équivalence (DTM50 § 3.3.1.6) sur les quatre côtés du filet : longueur d'une
 * seconde de latitude (côtés est et ouest, texte vertical) et de longitude (nord et sud).
 */
/** Intervalles déjà occupés le long de chaque bord du cadre (mm feuille). */
type EdgeSpans = Record<'N' | 'S' | 'E' | 'W', Array<[number, number]>>;

/**
 * Centre le plus proche de `pref` où un texte de demi-longueur `r` ne chevauche aucun
 * intervalle de `spans` et reste entre `lo` et `hi`.
 */
function slideClear(pref: number, r: number, spans: Array<[number, number]>, lo: number, hi: number): number {
  const ok = (c: number) => c - r >= lo && c + r <= hi && !spans.some(([a, b]) => c + r > a && c - r < b);
  if (ok(pref)) return pref;
  const cands = spans.flatMap(([a, b]) => [a - r - 0.5, b + r + 0.5]).filter(ok);
  cands.sort((x, y) => Math.abs(x - pref) - Math.abs(y - pref));
  return cands.length ? cands[0] : pref;
}

/** Cadre d'un texte (mm feuille). */
type TextBox = { x0: number; x1: number; y0: number; y1: number };

/** Notes d'équivalence ; renvoie le cadre de celle du bas (la branche GN du diagramme l'évite). */
function drawEquivalencyNotes(p: Painter, ctx: MarginaliaContext, e: NeatEdges, taken?: EdgeSpans): TextBox | null {
  const s = ctx.dtm?.sheet;
  if (!s || e.left.length < 2 || e.top.length < 2) return null;
  const fs = p.fs;
  // Annexe A : 6 pt maigre italique, casse normale
  const pt = S(6);
  const tOpt = { italic: true, light: true } as const;
  const capH = pt * PT_TO_MM * fs * 0.72;
  const midLat = (s.north + s.south) / 2;
  // Annexe A « Latitude / Longitude Equivalency Note » et leur traduction, sur une même ligne
  const eq = (kind: 'lat' | 'lon', m: number): string => equivalencyText(ctx, kind, m);
  const latTxt = eq('lat', secondLengths(midLat).lat);
  // Largeur occupée par les étiquettes du quadrillage le long des bords est et ouest
  const gridLabW = 2.1 * fs + p.w('00', 7.2, { bold: true });
  const latW = p.w(latTxt, pt, tOpt);

  const sh = ctx.sheet;
  const yLo = sh.mapTopMm;
  const yHi = sh.mapTopMm + sh.mapHeightMm;
  const xLo = sh.mapLeftMm;
  const xHi = sh.mapLeftMm + sh.mapWidthMm;
  // Les objectifs (AC § 3.9) passent en premier : la note glisse le long du bord pour les éviter
  const lMid = e.left[Math.floor(e.left.length / 2)];
  const rMid = e.right[Math.floor(e.right.length / 2)];
  const wy = slideClear(lMid[1], latW / 2 + fs, taken?.W ?? [], yLo, yHi);
  const ey = slideClear(rMid[1], latW / 2 + fs, taken?.E ?? [], yLo, yHi);
  // Ouest : texte montant, glyphes vers l'extérieur de la feuille
  p.text(lMid[0] - gridLabW - 1.2 * fs, wy + latW / 2, latTxt, pt, { ...tOpt, rot: 90 });
  // Est : texte descendant
  p.text(rMid[0] + gridLabW + 1.2 * fs, ey - latW / 2, latTxt, pt, { ...tOpt, rot: -90 });

  const gridLabH = 2 * fs + 7.2 * PT_TO_MM * fs;
  const at = (pts: MmPt[], t: number) => pts[Math.min(pts.length - 1, Math.round(t * (pts.length - 1)))];
  const top = at(e.top, 0.75);
  const topY = Math.min(...e.top.map((q) => q[1])) - gridLabH - 0.8 * fs;
  if (topY - capH > 12.6 * fs) {
    const txt = eq('lon', secondLengths(s.north).lon);
    const x = slideClear(top[0], p.w(txt, pt, tOpt) / 2 + fs, taken?.N ?? [], xLo, xHi);
    p.text(x, topY, txt, pt, { ...tOpt, align: 'center' });
  }
  const bottom = at(e.bottom, 0.75);
  const botY = Math.max(...e.bottom.map((q) => q[1])) + gridLabH + 0.8 * fs + capH;
  if (botY < ctx.sheet.mapTopMm + ctx.sheet.mapHeightMm + 10 * fs) {
    const txt = eq('lon', secondLengths(s.south).lon);
    const tw = p.w(txt, pt, tOpt);
    const x = slideClear(bottom[0], tw / 2 + fs, taken?.S ?? [], xLo, xHi);
    p.text(x, botY, txt, pt, { ...tOpt, align: 'center' });
    return { x0: x - tw / 2, x1: x + tw / 2, y0: botY - capH - 0.3 * fs, y1: botY + 0.4 * fs };
  }
  return null;
}

// ----- Objectifs routiers et ferroviaires (AC § 3.9) ----------------------------

const objectivesMemo = new WeakMap<NetworkLine[], Map<string, Objective[]>>();

function objectivesOf(ctx: MarginaliaContext): Objective[] {
  const network = ctx.data?.hydro?.network;
  const s = ctx.dtm?.sheet;
  if (!network || !s) return [];
  const key = `${s.west},${s.east},${s.south},${s.north}`;
  let byKey = objectivesMemo.get(network);
  if (!byKey) objectivesMemo.set(network, (byKey = new Map()));
  let list = byKey.get(key);
  if (!list) {
    const dx = s.east - s.west;
    const dy = s.north - s.south;
    const places = communesIn(s.west - 1.5 * dx, s.south - 1.5 * dy, s.east + 1.5 * dx, s.north + 1.5 * dy);
    list = computeObjectives(network, places, s);
    byKey.set(key, list);
  }
  return list;
}

/**
 * Objectifs en bord de cadre (AC § 3.9.5, annexe B) : flèche prolongeant l'axe au-delà du
 * filet et « NOM 12 km. » à 7 mm du filet, type 24 (5 pt medium).
 */
function drawObjectives(p: Painter, ctx: MarginaliaContext): EdgeSpans {
  const placed: EdgeSpans = { N: [], S: [], E: [], W: [] };
  const list = objectivesOf(ctx);
  if (!list.length) return placed;
  const fs = p.fs;
  const PT = 5;
  const sheet = ctx.sheet;
  const L = sheet.mapLeftMm;
  const T = sheet.mapTopMm;
  const Rr = L + sheet.mapWidthMm;
  const B = T + sheet.mapHeightMm;
  const sorted = [...list].sort((a, b) => a.km - b.km);
  for (const o of sorted) {
    const out: MmPt = o.edge === 'N' ? [0, -1] : o.edge === 'S' ? [0, 1] : o.edge === 'W' ? [-1, 0] : [1, 0];
    const horiz = o.edge === 'N' || o.edge === 'S';
    // Une flèche par axe (§ 3.9.5.2 : objectif commun à plusieurs axes voisins)
    const arrows: Array<{ pt: MmPt; d: MmPt }> = [];
    for (const a of [{ lon: o.lon, lat: o.lat, toward: o.toward }, ...(o.also ?? [])]) {
      const at = ctx.lonLatToSheetMm(a.lon, a.lat);
      const nx = ctx.lonLatToSheetMm(a.toward[0], a.toward[1]);
      if (!at || !nx) continue;
      // Point de sortie ramené sur le filet rectangulaire de la carte
      const pt: MmPt = o.edge === 'N' ? [at[0], T] : o.edge === 'S' ? [at[0], B] : o.edge === 'W' ? [L, at[1]] : [Rr, at[1]];
      // Direction de l'axe, toujours sortante
      let d: MmPt = [nx[0] - at[0], nx[1] - at[1]];
      const n = Math.hypot(d[0], d[1]) || 1;
      d = [d[0] / n, d[1] / n];
      const dot = d[0] * out[0] + d[1] * out[1];
      if (dot < 0.5) {
        d = [d[0] + out[0] * (0.5 - dot) * 2, d[1] + out[1] * (0.5 - dot) * 2];
        const m = Math.hypot(d[0], d[1]);
        d = [d[0] / m, d[1] / m];
      }
      arrows.push({ pt, d });
    }
    if (!arrows.length) continue;
    const alongs = arrows.map((a) => (horiz ? a.pt[0] : a.pt[1]));
    const along = (Math.min(...alongs) + Math.max(...alongs)) / 2;
    const label = `${o.name.toUpperCase()} ${formatObjectiveKm(o.km)}`;
    const half = p.w(label, PT, { medium: true }) / 2 + 1.5 * fs;
    const lo = horiz ? L : T;
    const hi = horiz ? Rr : B;
    // L'écriture peut glisser le long du bord (au plus 12 mm) pour éviter un autre objectif
    const free = (c: number) =>
      c - half >= lo && c + half <= hi && !placed[o.edge].some(([a, b]) => c + half > a && c - half < b);
    let lab = Number.NaN;
    if (free(along)) lab = along;
    else {
      const edgesOf = placed[o.edge].flatMap(([a, b]) => [a - half - 0.01, b + half + 0.01]);
      const cands = edgesOf.filter((c) => Math.abs(c - along) <= 12 * fs && free(c));
      cands.sort((a, b) => Math.abs(a - along) - Math.abs(b - along));
      if (cands.length) lab = cands[0];
    }
    if (Number.isNaN(lab)) continue;
    placed[o.edge].push([Math.min(lab - half, ...alongs), Math.max(lab + half, ...alongs)]);

    const len = 4.2 * fs;
    const hw = 0.45 * fs;
    const hl = 1.1 * fs;
    for (const { pt, d } of arrows) {
      const tip: MmPt = [pt[0] + d[0] * len, pt[1] + d[1] * len];
      p.line([pt, tip], 0.15);
      const base: MmPt = [tip[0] - d[0] * hl, tip[1] - d[1] * hl];
      p.poly(
        [tip, [base[0] - d[1] * hw, base[1] + d[0] * hw], [base[0] + d[1] * hw, base[1] - d[0] * hw]],
        { fill: INK, lw: 0 },
      );
    }
    // Écriture à 7 mm du filet, parallèle au bord
    const off = 7 * fs;
    if (o.edge === 'N') p.text(lab, T - off, label, PT, { medium: true, align: 'center', base: 'alphabetic' });
    else if (o.edge === 'S') p.text(lab, B + off, label, PT, { medium: true, align: 'center', base: 'top' });
    else if (o.edge === 'W') p.text(L - off, lab + half - 1.5 * fs, label, PT, { medium: true, base: 'alphabetic', rot: 90 });
    else p.text(Rr + off, lab - half + 1.5 * fs, label, PT, { medium: true, base: 'alphabetic', rot: -90 });
  }
  return placed;
}

// ============================================================================
// 2. Bandeau supérieur et pied de feuille
// ============================================================================

/**
 * Langues de l'habillage (DPS § 3.10, AC § 2.2) : l'anglais est toujours présent et vient en
 * premier ; la traduction française, si demandée, suit (arrangement B).
 */
function langTexts(ctx: MarginaliaContext, en: string, fr: string): Array<{ s: string; translated: boolean }> {
  const lang = ctx.config.milLanguage;
  if (lang === 'fr') return [{ s: fr, translated: false }];
  if (lang === 'en') return [{ s: en, translated: false }];
  return [
    { s: en, translated: false },
    { s: fr, translated: true },
  ];
}

/** Style des traductions : italique si demandé (l'AC annexe A les prévoit en romain). */
function trIt(ctx: MarginaliaContext): { italic?: true } {
  return ctx.config.milTranslatedItalic ? { italic: true } : {};
}

/** Texte principal : anglais, sauf habillage tout en français. */
function tr(ctx: MarginaliaContext, en: string, fr: string): string {
  return ctx.config.milLanguage === 'fr' ? fr : en;
}

/** Traduction française affichée sous le texte anglais (arrangement B), sinon `undefined`. */
function trSub(ctx: MarginaliaContext, fr: string): string | undefined {
  return ctx.config.milLanguage === 'en-fr' ? fr : undefined;
}

/** Nombre décimal à la mode de la langue principale (point en anglais, virgule en français). */
function num(ctx: MarginaliaContext, v: number, digits = 1): string {
  const t = v.toFixed(digits);
  return ctx.config.milLanguage === 'fr' ? t.replace('.', ',') : t;
}

/** Désignation d'édition (DPS § 3.14.3.1) « 1-GRT » : numéro sur 3 chiffres et code du producteur. */
export function parseEdition(edition: string): { number: string; agency: string } | null {
  const m = /^\s*(?:EDITION\s+|ÉDITION\s+)?(\d{1,3})\s*-\s*([A-Z0-9]+)/i.exec(edition);
  if (!m) return null;
  return { number: m[1].padStart(3, '0'), agency: m[2].toUpperCase() };
}

/**
 * Numéro de référence (DPS § 3.14.5) : la série sur 5 caractères (« X » en 5e position pour une
 * série de 4), puis le numéro de feuille sans tiret. Ex. série P773, feuille 4779-3 : P773X47793.
 */
export function referenceNumber(series: string, sheet: string): string | null {
  const ser = series.toUpperCase().replace(/[^0-9A-Z]/g, '');
  const sh = sheet.toUpperCase().replace(/[^0-9A-Z]/g, '');
  if (!ser || !sh || ser.length > 5) return null;
  const rn = (ser.length === 4 ? `${ser}X` : ser) + sh;
  return rn.length <= 15 ? rn : null;
}

function sheetIdentity(ctx: MarginaliaContext): Array<[string, string, string | undefined]> {
  const cfg = ctx.config;
  const out: Array<[string, string, string | undefined]> = [];
  if (cfg.milEdition.trim()) out.push([tr(ctx, 'EDITION', 'ÉDITION'), cfg.milEdition.trim(), trSub(ctx, 'ÉDITION')]);
  if (cfg.milSeries.trim()) out.push([tr(ctx, 'SERIES', 'SÉRIE'), cfg.milSeries.trim(), trSub(ctx, 'SÉRIE')]);
  const n = sheetNumberOf(ctx);
  if (n) out.push([tr(ctx, 'SHEET', 'FEUILLE'), n, trSub(ctx, 'FEUILLE')]);
  return out;
}

/**
 * Mention de protection (DTM50 § 3.2) : aucune pour une carte non protégée ; mention de
 * diffusion restreinte en bas à droite seulement ; classification (confidentiel et au-delà)
 * en haut à droite et en bas à droite. Toujours en brun-rouge (« Dk-Brown 1815 »).
 */
function classificationOf(ctx: MarginaliaContext): { text: string; classified: boolean } | null {
  const t = ctx.config.milClassification.trim().toUpperCase();
  if (!t || /^(NON[\s-]*PROT[ÉE]G[ÉE]|NON[\s-]*CLASSIFI[ÉE]E?|UNCLASSIFIED|NP)$/.test(t)) return null;
  return { text: t, classified: /SECRET|CONFIDENTI/.test(t) };
}

function drawHeader(p: Painter, ctx: MarginaliaContext): void {
  const { config: cfg, sheet } = ctx;
  const fs = p.fs;
  const L = sheet.mapLeftMm;
  const R = sheet.mapLeftMm + sheet.mapWidthMm;
  const yBase = 9.5 * fs;

  // Gauche : nom de la série (pays / région), nom du produit et échelle (AC § 3.1.2 :
  // « [série] DEFENCE TOPOGRAPHIC MAP 1:50,000 ») ; annexe A : 16 pt gras, en capitales
  const country = cfg.milCountry.trim().toUpperCase();
  const scaleTxt = tr(ctx, `1:${cfg.scaleDenominator.toLocaleString('en-US')}`, formatScaleDenominator(cfg.scaleDenominator).replace(' : ', ':'));
  const seriesTxt = [country, tr(ctx, 'DEFENCE TOPOGRAPHIC MAP', 'CARTE TOPOGRAPHIQUE DE DÉFENSE'), scaleTxt].filter(Boolean).join(' ');
  p.text(L, yBase, seriesTxt, S(16), { bold: true, base: 'alphabetic' });
  const leftEnd = L + p.w(seriesTxt, S(16), { bold: true });

  // Droite : libellés 9 pt medium, valeurs 16 pt gras (« Edition / Series / Sheet »)
  let xr = R;
  const ids = sheetIdentity(ctx);
  for (let i = ids.length - 1; i >= 0; i--) {
    const [lab, val, labTr] = ids[i];
    p.text(xr, yBase, val, S(16), { bold: true, align: 'right', base: 'alphabetic' });
    xr -= p.w(val, S(16), { bold: true }) + 1.2 * fs;
    // Libellé 9 pt medium ; sa traduction (annexe A « … Label (Translated) ») juste dessous
    p.text(xr, labTr ? yBase - S(6) * PT_TO_MM * fs : yBase, lab, S(9), { medium: true, align: 'right', base: 'alphabetic' });
    if (labTr) p.text(xr, yBase + 0.4 * fs, labTr, S(6), { light: true, align: 'right', base: 'alphabetic', ...trIt(ctx) });
    xr -= Math.max(p.w(lab, S(9), { medium: true }), labTr ? p.w(labTr, S(6), { light: true }) : 0) + 4 * fs;
  }

  // Classification (20 pt gras, brun-rouge) : entre le nom de la feuille et l'édition
  const cls = classificationOf(ctx);
  const clsW = cls?.classified ? p.w(cls.text, S(20), { bold: true }) + 6 * fs : 0;

  // Centre : nom de la feuille, 24 pt gras en capitales (réduit seulement si la place manque)
  const title = (cfg.mapTitle.trim() || sheetNumberOf(ctx) || 'SANS TITRE').toUpperCase();
  const room = Math.max(30 * fs, 2 * Math.min(sheet.widthMm / 2 - leftEnd, xr - clsW - sheet.widthMm / 2) - 6 * fs);
  let pt = S(24);
  while (pt > S(10) && p.w(title, pt, { bold: true }) > room) pt -= 0.5;
  p.text(sheet.widthMm / 2, 12 * fs, title, pt, { bold: true, align: 'center', base: 'alphabetic' });

  if (cls?.classified) {
    const titleRight = sheet.widthMm / 2 + p.w(title, pt, { bold: true }) / 2;
    p.text((titleRight + xr) / 2, yBase, cls.text, S(20), { bold: true, align: 'center', base: 'alphabetic', color: DK_BROWN });
  }
}

function drawFooter(p: Painter, ctx: MarginaliaContext): void {
  const { config: cfg, sheet } = ctx;
  const fs = p.fs;
  const y = sheet.heightMm - 3.4 * fs;
  const L = sheet.mapLeftMm;
  const R = sheet.mapLeftMm + sheet.mapWidthMm;

  // Bandeau inférieur (annexe A « Lower Left Identification Banner », 16 pt gras) :
  // « [nom], [pays] [feuille] [série] ÉDITION [édition] »
  const num = sheetNumberOf(ctx);
  const parts = [
    [cfg.mapTitle.trim().toUpperCase(), cfg.milCountry.trim().toUpperCase()].filter(Boolean).join(', '),
    num,
    cfg.milSeries.trim(),
    cfg.milEdition.trim() ? `${tr(ctx, 'EDITION', 'ÉDITION')} ${cfg.milEdition.trim()}` : '',
  ].filter(Boolean);
  const leftTxt = parts.join('   ');
  p.text(L, y, leftTxt, S(16), { bold: true, base: 'alphabetic' });
  const leftEnd = L + p.w(leftTxt, S(16), { bold: true });

  // Mention de protection ou classification : en bas à droite, brun-rouge
  const cls = classificationOf(ctx);
  let right = R;
  if (cls) {
    const clsPt = cls.classified ? S(20) : S(14);
    p.text(R, y, cls.text, clsPt, { align: 'right', base: 'alphabetic', bold: true, color: DK_BROWN });
    right = R - p.w(cls.text, clsPt, { bold: true }) - 5 * fs;
  }

  const d = ctx.date;
  const dd = `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
  const dateTxt = `${tr(ctx, 'Printed', 'Édité le')} ${dd} — Graticule`;
  const maxW = Math.max(20 * fs, right - leftEnd - 6 * fs);
  p.text(right, y, truncateToWidth(dateTxt, 5.5 * fs, maxW), 5.5, { align: 'right', base: 'alphabetic', color: INK_SOFT });
}

// ============================================================================
// 3. Blocs de la bande inférieure
// ============================================================================

interface MarginBlock {
  id: string;
  /** Rang de suppression : plus il est élevé, plus le bloc est retiré tôt faute de place. */
  dropRank: number;
  width: number;
  /** Dessine le bloc ; peut renvoyer l'ordonnée de son pied (blocs empilés en flot). */
  draw: (x: number, y: number, w: number, h: number) => number | void;
}

/** Titre de bloc (annexe A : 9 pt gras, en capitales). */
function blockTitle(p: Painter, x: number, y: number, w: number, s: string, sTr?: string, italicTr = false): number {
  p.text(x + w / 2, y, s, S(9), { bold: true, align: 'center', base: 'top' });
  let cy = y + S(9) * PT_TO_MM * p.fs;
  // Titre traduit (annexe A « … Title (Translated) ») : 9 pt medium
  if (sTr) {
    cy += 0.4 * p.fs;
    p.text(x + w / 2, cy, sTr, S(9), { medium: true, align: 'center', base: 'top', ...(italicTr ? { italic: true } : {}) });
    cy += S(9) * PT_TO_MM * p.fs;
  }
  return cy + 1.6 * p.fs;
}

// ----- Légende + producteur ---------------------------------------------------

/** Producteur des données du fond, déduit de ses crédits (note de publication). */
function dataProducerOf(credits: string, lang: 'en' | 'fr'): string {
  const out: string[] = [];
  if (/IGN/i.test(credits)) out.push(lang === 'en' ? 'IGN' : 'l’IGN');
  if (/SIA/i.test(credits)) out.push(lang === 'en' ? 'SIA' : 'le SIA');
  return out.join(lang === 'en' ? ' and ' : ' et ');
}

/**
 * Note de publication, note d'actualité et légende. `tall` (bande haute, disposition des
 * feuilles MGCP bilingues et de l'AC annexe B.2) : légende sur `cols` colonnes, note de
 * vérification de l'échelle encadrée en tête de la dernière colonne, notes encadrées (anglais et
 * français côte à côte) au pied des colonnes.
 */
function makeLegendBlock(
  p: Painter,
  ctx: MarginaliaContext,
  inlineNotes: () => boolean,
  tall?: { verif: boolean; notes: boolean; cols: number },
): MarginBlock {
  const fs = p.fs;
  const cfg = ctx.config;
  const drawInlineNotes = (x: number, top: number, w: number, bottom: number) => {
    const lh = 4.8 * PT_TO_MM * fs + 0.6 * fs;
    const lines = notesParagraphs(ctx).flatMap((para) => wrapText(para, 4.8 * fs, w));
    const fit = Math.max(0, Math.floor((bottom - top - 1.5 * fs) / lh));
    if (fit < 1) return;
    let cy = bottom - Math.min(fit, lines.length) * lh;
    for (const l of lines.slice(0, fit)) {
      p.text(x, cy, l, 4.8, { base: 'top', color: INK_SOFT });
      cy += lh;
    }
  };
  return {
    id: 'legend',
    dropRank: 1,
    width: 50 * fs,
    draw: (x, y, w, h) => {
      let cy = y;
      const colGap = 4 * fs;
      // Bande haute : note de publication sur les deux premiers tiers, encadré à droite
      const colW = tall ? (w - colGap) / 2 : w;
      // Note de vérification de l'échelle (AC annexe B.2 : encadré de 52 mm entre la note de
      // publication et les échelles), en tête de la seconde colonne
      let verifBottom = y;
      if (tall?.verif) {
        const vw = Math.min(colW, 52 * fs);
        verifBottom = drawScaleVerification(p, ctx, x + w - vw, y, vw, true);
      }
      const pw = tall ? (tall.verif ? colW + Math.max(0, colW - Math.min(colW, 52 * fs) - colGap) : w) : w;
      // Note de publication (DTM50 § 3.1.7.1, annexe A : 8 pt medium, casse normale)
      const issuer = cfg.mapIssuer.trim();
      const d = ctx.date;
      const when = `${String(d.getMonth() + 1).padStart(2, '0')}-${d.getFullYear()}`;
      const prodEn = dataProducerOf(ctx.basemapCredits, 'en');
      const prodFr = dataProducerOf(ctx.basemapCredits, 'fr');
      const pubEn = `Prepared and published in ${when}${issuer ? ` by ${issuer}` : ''}${prodEn ? ` using data produced by ${prodEn}` : ''}.`;
      const pubFr = `Préparé et publié en ${when}${issuer ? ` par ${issuer}` : ''}${prodFr ? ` à partir de données produites par ${prodFr}` : ''}.`;
      const pubLh = S(8) * PT_TO_MM * fs + 0.5 * fs;
      // Note de publication 8 pt medium ; traduction 8 pt maigre (annexe A « Publication Note »)
      for (const t of langTexts(ctx, pubEn, pubFr)) {
        const o = t.translated ? { light: true as const, ...trIt(ctx) } : { medium: true as const };
        for (const l of wrapText(t.s, S(8) * fs, pw, o)) {
          p.text(x, cy, l, S(8), { base: 'top', ...o });
          cy += pubLh;
        }
      }
      cy += 0.6 * fs;
      // Note d'actualité (annexe A « Standard Currency Note » : 7 pt gras, capitales)
      const info = cfg.milInfoDate.trim() || ctx.sourceYears;
      if (info) {
        const curLh = S(7) * PT_TO_MM * fs + 0.5 * fs;
        for (const t of langTexts(ctx, `MAP INFORMATION AS OF ${info.toUpperCase()}`, `INFORMATIONS CARTOGRAPHIQUES À JOUR DE ${info.toUpperCase()}`)) {
          const o = t.translated ? { medium: true as const, ...trIt(ctx) } : { bold: true as const };
          for (const l of wrapText(t.s, S(7) * fs, pw, o)) {
            p.text(x, cy, l, S(7), { base: 'top', ...o });
            cy += curLh;
          }
        }
        cy += 1.2 * fs;
      }

      if (!cfg.milBlocks.legend) {
        if (inlineNotes()) drawInlineNotes(x, cy, w, y + h);
        return;
      }
      cy = Math.max(cy, verifBottom + 1.2 * fs);
      cy += 1.2 * fs;
      p.text(x, cy, tr(ctx, 'LEGEND', 'LÉGENDE'), S(9), { bold: true, base: 'top' });
      const legTr = trSub(ctx, 'LÉGENDE');
      // Titre traduit : à côté, ou au-dessus de la colonne du français (légende sur une ligne)
      const legColW = tall ? (w - 3 * fs * (tall.cols - 1)) / tall.cols : w;
      const legTrX = tall && legColW >= 50 * fs ? x + (legColW - 12 * fs - 1.2 * fs) * 0.5 : x + p.w('LEGEND', S(9), { bold: true }) + 2 * fs;
      if (legTr) p.text(legTrX, cy, legTr, S(9), { medium: true, base: 'top', ...trIt(ctx) });
      cy += S(9) * PT_TO_MM * fs + 1.4 * fs;

      if (tall) {
        // Notes encadrées au pied de la légende, sur ses deux colonnes
        let colBottoms: number[] | undefined;
        if (tall.notes) {
          // Sur toute la largeur de la légende, anglais et français côte à côte
          const nh = Math.min(notesBoxHeight(p, ctx, w), (y + h - cy) * 0.35);
          drawNotesBox(p, ctx, x, y + h - nh, w, nh);
          colBottoms = Array.from({ length: tall.cols }, () => y + h - nh - 2 * fs);
        }
        drawLegendEntries(p, ctx, x, cy, w, y + h - cy, { maxCols: tall.cols, colBottoms });
        return;
      }

      // Notes reportées sous la légende quand leur bloc n'a pas trouvé place
      const notesReserve = inlineNotes() ? Math.min(h * 0.4, 14 * fs) : 0;
      const legendBottom = y + h - notesReserve;
      if (notesReserve > 0) drawInlineNotes(x, legendBottom, w, y + h);
      drawLegendEntries(p, ctx, x, cy, w, legendBottom - cy);
    },
  };
}

// ----- Légende des symboles (AC § 3.5, annexe B.5 « Master Legend ») -----------

/** Entrée de la légende : symbole du catalogue DTM50 dessiné à sa taille papier. */
interface LegendItem {
  /** Libellé français (traduction, ou texte seul en habillage tout en français). */
  label: string;
  /** Libellé anglais (annexe B.5). */
  en: string;
  /** Masquée au-delà de cette échelle (détail absent de la vue allégée). */
  maxScale?: number;
  draw: LegendDraw;
}

/** Tracé d'un symbole de légende ; `natH` : hauteur propre (mm, avant formatScale) des pictogrammes. */
type LegendDraw = ((p: Painter, x: number, y: number, w: number, h: number, ctx: MarginaliaContext) => void) & { natH?: number };

/** Section de la légende (titres de l'annexe B.5). */
interface LegendSection {
  en: string;
  fr: string;
  items: LegendItem[];
}

/** Trait horizontal centré dans la case du symbole (épaisseurs en mm papier). */
function legendLine(p: Painter, x: number, y: number, w: number, h: number, lw: number, color: string, dash?: number[]): void {
  p.prims.push({ k: 'path', pts: [[x, y + h / 2], [x + w, y + h / 2]], stroke: color, lw, dash });
}

/** Traits perpendiculaires réguliers le long d'un trait horizontal (traverses, haies…). */
function legendTicks(p: Painter, x: number, y: number, w: number, h: number, o: { spacing: number; len: number; lw: number; color: string; double?: boolean }): void {
  for (let t = o.spacing / 2; t < w; t += o.spacing) {
    for (const dx of o.double ? [-0.3, 0.3] : [0]) {
      p.prims.push({ k: 'path', pts: [[x + t + dx, y + h / 2 - o.len / 2], [x + t + dx, y + h / 2 + o.len / 2]], stroke: o.color, lw: o.lw });
    }
  }
}

/** Route à bord noir et âme colorée (catalogue § 2.1.1). */
function legendRoad(casing: number, fill: number, fillColor: string, extra?: 'center' | 'loose'): LegendItem['draw'] {
  return (p, x, y, w, h) => {
    legendLine(p, x, y, w, h, casing, DTM50.black);
    legendLine(p, x, y, w, h, fill, fillColor);
    if (extra === 'center') legendLine(p, x, y, w, h, 0.1, DTM50.black);
    if (extra === 'loose') legendLine(p, x, y, w, h, fill, DTM50.brown, [3.5, 1.5]);
  };
}

function legendArea(fill: string, outline?: { color: string; lw: number; dash?: number[] }): LegendItem['draw'] {
  return (p, x, y, w, h) => {
    p.prims.push({
      k: 'path',
      pts: [[x, y], [x + w, y], [x + w, y + h], [x, y + h]],
      closed: true,
      fill,
      stroke: outline?.color,
      lw: outline?.lw ?? 0,
      dash: outline?.dash,
    });
  };
}

/** Résolution des images de la légende (pictogrammes et motifs), en pixels par mm. */
const LEGEND_PX_PER_MM = 24;

/** Pictogrammes côte à côte, centrés dans la case, à leur taille papier. */
function legendPictos(...names: PictoName[]): LegendItem['draw'] {
  const draw: LegendDraw = (p, x, y, w, h) => {
    const gap = 1.2 * p.fs;
    const sizes = names.map((n) => [PICTOS[n].w * p.fs, PICTOS[n].h * p.fs] as const);
    const total = sizes.reduce((a, [sw]) => a + sw, 0) + gap * (names.length - 1);
    let cx = x + Math.max(0, (w - total) / 2);
    names.forEach((n, i) => {
      const [sw, sh] = sizes[i];
      p.image(cx, y + (h - sh) / 2, sw, sh, `picto:${n}`, () => getPicto(n, LEGEND_PX_PER_MM / PX_PER_MM, 1).canvas);
      cx += sw + gap;
    });
  };
  draw.natH = Math.max(...names.map((n) => PICTOS[n].h));
  return draw;
}

/**
 * Case remplie d'une trame et d'un motif de l'annexe I (forêts, cultures…). Les arbres des
 * forêts, espacés de plusieurs mm, tomberaient hors d'une petite case : `centers` donne les
 * points du motif (mm depuis son origine) à centrer, chacun dans une part égale de la case.
 */
function legendPattern(
  pattern: PatternName | null,
  tint: string | null,
  outline?: { color: string; lw: number; dash?: number[] },
  centers: MmPt[] = [],
): LegendItem['draw'] {
  return (p, x, y, w, h) => {
    const key = `pattern:${pattern}:${tint}:${centers.join('/')}:${w.toFixed(2)}x${h.toFixed(2)}`;
    // Tuiles des motifs pas encore chargées : trame seule, sans mise en cache
    const ready = !pattern || typeof getPattern(pattern, LEGEND_PX_PER_MM / PX_PER_MM, 1) !== 'string';
    p.image(x, y, w, h, ready ? key : `${key}:pending`, () => {
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(w * LEGEND_PX_PER_MM));
      c.height = Math.max(1, Math.round(h * LEGEND_PX_PER_MM));
      const g = c.getContext('2d');
      if (!g) return null;
      if (tint) {
        g.fillStyle = tint;
        g.fillRect(0, 0, c.width, c.height);
      }
      if (pattern) {
        g.fillStyle = getPattern(pattern, LEGEND_PX_PER_MM / PX_PER_MM, 1);
        const parts: (MmPt | null)[] = centers.length ? centers : [null];
        const pw = c.width / parts.length;
        parts.forEach((center, i) => {
          g.save();
          g.beginPath();
          g.rect(i * pw, 0, pw, c.height);
          g.clip();
          const dx = center ? Math.round((i + 0.5) * pw - center[0] * LEGEND_PX_PER_MM) : 0;
          const dy = center ? Math.round(c.height / 2 - center[1] * LEGEND_PX_PER_MM) : 0;
          g.translate(dx, dy);
          g.fillRect(i * pw - dx, -dy, pw, c.height);
          g.restore();
        });
      }
      return c;
    });
    if (outline) {
      p.prims.push({
        k: 'path',
        pts: [[x, y], [x + w, y], [x + w, y + h], [x, y + h]],
        closed: true,
        stroke: outline.color,
        lw: outline.lw,
        dash: outline.dash,
      });
    }
  };
}

/** Plusieurs symboles côte à côte dans la case (entrées « A ; B »). */
function legendSplit(...draws: LegendItem['draw'][]): LegendItem['draw'] {
  const draw: LegendDraw = (p, x, y, w, h, ctx) => {
    const gap = 1 * p.fs;
    const sw = (w - gap * (draws.length - 1)) / draws.length;
    draws.forEach((d, i) => d(p, x + i * (sw + gap), y, sw, h, ctx));
  };
  const nat = draws.map((d) => d.natH ?? 0);
  if (Math.max(...nat) > 0) draw.natH = Math.max(...nat);
  return draw;
}

/** Cartouches de numéro de route, comme sur la carte (P00158, P00268, P00160). */
function legendMarkers(...items: [RouteMarkerKind, string][]): LegendItem['draw'] {
  const pt = 6;
  const shapeOf = (kind: RouteMarkerKind, text: string) => routeMarkerShape(kind, measureTextMm(text, pt));
  const draw: LegendDraw = (p, x, y, w, h) => {
    const gap = 0.8 * p.fs;
    const shapes = items.map(([kind, text]) => shapeOf(kind, text));
    let cx = x + (w - shapes.reduce((a, d) => a + d.w * p.fs, 0) - gap * (items.length - 1)) / 2;
    items.forEach(([kind, text], i) => {
      const [sw, sh] = [shapes[i].w * p.fs, shapes[i].h * p.fs];
      p.image(cx, y + (h - sh) / 2, sw, sh, `route:${kind}:${shapes[i].w}`, () => getRouteMarker(kind, measureTextMm(text, pt), LEGEND_PX_PER_MM / PX_PER_MM, 1).canvas);
      p.text(cx + sw / 2, y + h / 2, text, pt, { align: 'center', base: 'middle' });
      cx += sw + gap;
    });
  };
  draw.natH = Math.max(...items.map(([kind, text]) => shapeOf(kind, text).h));
  return draw;
}

/**
 * Tireté coté (AC § 3.5.1) : longueur au sol de `lengthMm` de symbole (tiret et intervalle), en
 * 3 pt gras entre deux repères au-dessus du trait, à l'échelle de la feuille.
 */
function legendMeasured(symbol: LegendDraw, lengthMm: number, symbolHalfMm: number): LegendItem['draw'] {
  const draw: LegendDraw = (p, x, y, w, h, ctx) => {
    // Le trait descend dans la case pour laisser la cote au-dessus.
    const cy = y + h / 2 + 0.75 * p.fs;
    symbol(p, x, cy - h / 2, w, h, ctx);
    const bottom = cy - (symbolHalfMm + 0.15) * p.fs;
    const top = bottom - 1.1 * p.fs;
    for (const tx of [x, x + lengthMm]) p.line([[tx, top], [tx, bottom]], 0.1);
    const metres = Math.round((lengthMm * ctx.config.scaleDenominator) / 1000);
    p.text(x + lengthMm / 2, (top + bottom) / 2, `${metres} m`, 3, { align: 'center', base: 'middle', bold: true });
  };
  draw.natH = 2.6;
  return draw;
}

/**
 * Points cotés : le plus haut de la feuille (valeur réelle, AC § 3.5.1.4 ; annexe D : 10 pt
 * gras) puis un point courant (8 pt, altitude moyenne de la feuille), alignés à droite.
 */
function legendSpots(): LegendItem['draw'] {
  return (p, x, y, w, h, ctx) => {
    const el = ctx.data?.elevation;
    const real = el && Number.isFinite(el.max) && Number.isFinite(el.min);
    // Point courant : une altitude moyenne de la feuille, toujours sous la plus haute.
    const parts = [
      { v: real ? String(Math.round(el.max)) : '0000', pt: 10, bold: true },
      { v: real ? String(Math.round((el.min + el.max) / 2)) : '210', pt: 8, bold: false },
    ];
    const pw = PICTOS.spot.w * p.fs;
    const gap = 0.6 * p.fs;
    const widths = parts.map((q) => pw + gap + p.w(q.v, q.pt, { bold: q.bold }));
    let cx = x + w - widths.reduce((a, b) => a + b, 0) - 1.5 * p.fs;
    parts.forEach((q, i) => {
      legendPictos('spot')(p, cx, y, pw, h, ctx);
      p.text(cx + pw + gap, y + h / 2, q.v, q.pt, { base: 'middle', bold: q.bold });
      cx += widths[i] + 1.5 * p.fs;
    });
  };
}

/** Voie ferrée : trait de `lw` mm et traverses. */
function legendRail(o: { lw?: number; spacing?: number; len?: number; double?: boolean; kind?: 'tick' | 'elec' | 'altSide' }): LegendItem['draw'] {
  return (p, x, y, w, h) => {
    const cy = y + h / 2;
    const len = o.len ?? 1.5;
    const spacing = o.spacing ?? w / 2;
    legendLine(p, x, y, w, h, o.lw ?? 0.3, DTM50.black);
    const stroke = (pts: MmPt[]) => p.prims.push({ k: 'path', pts, stroke: DTM50.black, lw: 0.15 });
    let i = 0;
    for (let t = spacing / 2; t < w; t += spacing, i++) {
      const tx = x + t;
      if (o.kind === 'elec' && i % 2 === 0) {
        // P00280 : traverse surmontée d'un retour de 0,7 mm.
        stroke([[tx, cy + len / 2], [tx, cy - len / 2], [tx + 0.7, cy - len / 2]]);
        continue;
      }
      for (const dx of o.double ? [-0.325, 0.325] : [0]) {
        if (o.kind === 'altSide') stroke([[tx + dx, cy], [tx + dx, cy + (i % 2 ? len : -len)]]);
        else stroke([[tx + dx, cy - len / 2], [tx + dx, cy + len / 2]]);
      }
    }
  };
}

/** Route d'une voie ou voie ferrée unique, au milieu de la case, sur toute sa largeur. */
function legendWay(p: Painter, x0: number, x1: number, cy: number, way: 'road' | 'rail'): void {
  const at = (lw: number, color: string) => p.prims.push({ k: 'path', pts: [[x0, cy], [x1, cy]], stroke: color, lw });
  if (way === 'road') {
    at(0.5, DTM50.black);
    at(0.3, DTM50.brown);
  } else {
    at(0.3, DTM50.black);
  }
}

/** Pont (PO_2376) : tablier bordé de noir, quatre traits d'extrémité de 0,75 mm à 45°. */
function legendBridge(way: 'road' | 'rail'): LegendItem['draw'] {
  return (p, x, y, w, h) => {
    const cy = y + h / 2;
    const bx0 = x + w * 0.25;
    const bx1 = x + w * 0.75;
    const inner = way === 'road' ? 0.5 : 1.0;
    p.prims.push({ k: 'path', pts: [[bx0, cy], [bx1, cy]], stroke: DTM50.black, lw: inner + 1.0 });
    p.prims.push({ k: 'path', pts: [[bx0, cy], [bx1, cy]], stroke: DTM50.paper, lw: inner + 0.4 });
    legendWay(p, x, x + w, cy, way);
    const half = (inner + 0.7) / 2;
    const d = 0.75 * Math.SQRT1_2;
    for (const [ex, dir] of [[bx0, -1], [bx1, 1]] as const) {
      for (const side of [-1, 1]) {
        p.prims.push({ k: 'path', pts: [[ex, cy + side * half], [ex + dir * d, cy + side * (half + d)]], stroke: DTM50.black, lw: 0.15 });
      }
    }
  };
}

/** Passerelle (PO_7024) : trait de 0,3 mm, un « V » P00105 ouvert vers l'extérieur à chaque bout. */
function legendFootbridge(): LegendItem['draw'] {
  return (p, x, y, w, h) => {
    const cy = y + h / 2;
    const half = Math.min(1, w / 2 - 0.6);
    const d = 0.8 * Math.SQRT1_2;
    const cx = x + w / 2;
    p.prims.push({ k: 'path', pts: [[cx - half, cy], [cx + half, cy]], stroke: DTM50.black, lw: 0.3 });
    for (const dir of [-1, 1]) {
      const ex = cx + dir * half;
      p.prims.push({ k: 'path', pts: [[ex + dir * d, cy - d], [ex, cy], [ex + dir * d, cy + d]], stroke: DTM50.black, lw: 0.15 });
    }
  };
}

/** Tunnel : tireté comme sur la carte, têtes P00073 (PO_2419) et voie à l'air libre de part et d'autre. */
function legendTunnel(way: 'road' | 'rail'): LegendItem['draw'] {
  return (p, x, y, w, h) => {
    const cy = y + h / 2;
    const bx0 = x + w * 0.25;
    const bx1 = x + w * 0.75;
    legendWay(p, x, bx0, cy, way);
    legendWay(p, bx1, x + w, cy, way);
    p.prims.push({ k: 'path', pts: [[bx0, cy], [bx1, cy]], stroke: DTM50.black, lw: way === 'road' ? 0.5 : 0.2, dash: [1.0, 0.5] });
    if (way === 'road') p.prims.push({ k: 'path', pts: [[bx0, cy], [bx1, cy]], stroke: DTM50.paper, lw: 0.3 });
    const hw = 0.8;
    const d = 0.5 * Math.SQRT1_2;
    for (const [ex, dir] of [[bx0, -1], [bx1, 1]] as const) {
      p.prims.push({
        k: 'path',
        pts: [[ex + dir * d, cy - hw - d], [ex, cy - hw], [ex, cy + hw], [ex + dir * d, cy + hw + d]],
        stroke: DTM50.black,
        lw: 0.2,
      });
    }
  };
}

/** Obstacle vertical écrit comme sur la carte : altitude du sommet, hauteur entre parenthèses. */
function legendObstacleValues(): LegendItem['draw'] {
  const draw: LegendDraw = (p, x, y, w, h, ctx) => {
    const pw = PICTOS.obstruction.w * p.fs;
    const top = '430';
    const height = ' (70)';
    const topW = p.w(top, 6, { bold: true });
    const tw = topW + p.w(height, 6);
    const gap = 0.8 * p.fs;
    const x0 = x + (w - pw - gap - tw) / 2;
    legendPictos('obstruction')(p, x0, y, pw, h, ctx);
    p.text(x0 + pw + gap, y + h / 2, top, 6, { base: 'middle', bold: true, color: DTM50.blue072 });
    p.text(x0 + pw + gap + topW, y + h / 2, height, 6, { base: 'middle', color: DTM50.blue072 });
  };
  draw.natH = PICTOS.obstruction.h;
  return draw;
}

const DTM50_LEGEND: LegendSection[] = [
  {
    en: 'POPULATED PLACES',
    fr: 'LIEUX HABITÉS',
    items: [
      {
        // A00121 : le Plan IGN ne donne pas la densité des zones bâties.
        label: 'Zone bâtie : dispersée ou moyenne',
        en: 'Built-up areas: Sparse or moderate',
        draw: legendArea(DTM50.brown21, { color: DTM50.black, lw: 0.1 }),
      },
      {
        label: 'Bâtiments',
        en: 'Buildings',
        maxScale: 110_000,
        draw: (p, x, y, w, h) => {
          for (const t of [0.3, 0.5, 0.7]) p.rect(x + w * t - 0.25, y + h / 2 - 0.25, 0.5, 0.5, { fill: DTM50.black, lw: 0 });
        },
      },
    ],
  },
  {
    en: 'ROADS',
    fr: 'ROUTES',
    items: [
      {
        label: 'Autoroute, chaussées séparées',
        en: 'Divided highway: Narrow separation',
        draw: legendRoad(1.1, 0.8, DTM50.brown, 'center'),
      },
      {
        label: 'Quatre voies et plus',
        en: 'Four or more lanes wide',
        draw: legendRoad(0.9, 0.6, DTM50.brown),
      },
      {
        label: 'Deux ou trois voies',
        en: 'Two or three lanes wide',
        draw: legendRoad(0.7, 0.5, DTM50.brown),
      },
      {
        label: 'Une voie',
        en: 'One lane wide',
        draw: legendRoad(0.5, 0.3, DTM50.brown),
      },
      {
        label: 'Route non revêtue',
        en: 'All-weather, loose surface',
        maxScale: 150_000,
        draw: legendMeasured(legendRoad(0.5, 0.3, DTM50.paper, 'loose'), 5, 0.25),
      },
      {
        label: 'Route de beau temps ; rue',
        en: 'Fair-weather road/Street',
        maxScale: 150_000,
        draw: legendRoad(0.45, 0.27, DTM50.paper),
      },
      {
        label: 'Route en construction',
        en: 'Not intact (construction)',
        maxScale: 400_000,
        draw: (p, x, y, w, h) => {
          legendLine(p, x, y, w, h, 0.5, DTM50.black, [2.0, 1.0]);
          legendLine(p, x, y, w, h, 0.3, DTM50.paper);
        },
      },
      {
        label: 'Chemin ; sentier',
        en: 'Cart track; Trail',
        maxScale: 110_000,
        draw: legendSplit(
          legendMeasured((p, x, y, w, h) => legendLine(p, x, y, w, h, 0.25, DTM50.black, [3.5, 0.5]), 4, 0.125),
          legendMeasured((p, x, y, w, h) => legendLine(p, x, y, w, h, 0.2, DTM50.black, [1.5, 0.5]), 4, 0.1),
        ),
      },
      {
        label: 'Numéros : nationale ; autoroute',
        en: 'Route markers: National; National motorway',
        draw: legendMarkers(['national', 'N7'], ['motorway', 'A71']),
      },
      {
        label: 'Numéro : départementale',
        en: 'Route marker: Local',
        maxScale: 150_000,
        draw: legendMarkers(['local', 'D21'], ['local', 'D943']),
      },
      {
        label: 'Bac',
        en: 'Ferry',
        maxScale: 400_000,
        draw: (p, x, y, w, h) => legendLine(p, x, y, w, h, 0.2, DTM50.black, [1.0, 0.5]),
      },
    ],
  },
  {
    en: 'RAILWAYS',
    fr: 'VOIES FERRÉES',
    items: [
      {
        label: 'Voie normale : unique ; multiple',
        en: 'Standard gauge >= 1.44m: Single; Multi-track',
        draw: legendSplit(
          legendRail({}),
          legendRail({ double: true }),
        ),
      },
      {
        // P00277 de 0,75 mm, d’un côté puis de l’autre.
        label: 'Voie étroite',
        en: 'Narrow < 1.44m',
        draw: legendRail({ kind: 'altSide', len: 0.75, spacing: 3 }),
      },
      {
        label: 'Voie électrifiée : unique ; multiple',
        en: 'Electrified: Single; Multi-track',
        draw: legendSplit(
          legendRail({ kind: 'elec' }),
          legendRail({ kind: 'elec', double: true }),
        ),
      },
      {
        // PO_1992 (P00044 tous les 3,8 mm) ; voie de service.
        label: 'Tramway ; voie de service',
        en: 'Carline; Sidetrack',
        maxScale: 110_000,
        draw: legendSplit(
          legendRail({ lw: 0.15, spacing: 3.8 }),
          legendRail({ lw: 0.15, spacing: 5.5 }),
        ),
      },
      {
        label: 'Non exploitée ; en construction',
        en: 'Not in use; Under construction',
        draw: legendSplit(
          (p, x, y, w, h) => legendLine(p, x, y, w, h, 0.3, DTM50.black, [2.0, 0.5]),
          (p, x, y, w, h) => legendLine(p, x, y, w, h, 0.3, DTM50.black, [2.0, 1.0]),
        ),
      },
      {
        label: 'Gare',
        en: 'Station',
        draw: (p, x, y, w, h, ctx) => {
          legendLine(p, x, y, w, h, 0.3, DTM50.black);
          legendTicks(p, x, y, w, h, { spacing: w / 2, len: 1.5, lw: 0.15, color: DTM50.black });
          legendPictos('station')(p, x, y, w, h, ctx);
        },
      },
    ],
  },
  {
    en: 'BOUNDARIES',
    fr: 'LIMITES',
    items: [
      {
        label: 'Frontière d’État',
        en: 'International',
        draw: (p, x, y, w, h) => {
          legendLine(p, x, y, w, h, 2.0, DTM50.brown54);
          legendLine(p, x, y, w, h, 0.5, DTM50.black, [7.0, 1.0, 2.0, 1.0, 2.0, 1.0]);
        },
      },
      {
        label: 'Limite de région',
        en: 'First-order administrative',
        draw: (p, x, y, w, h) => {
          legendLine(p, x, y, w, h, 1.0, DTM50.brown42);
          legendLine(p, x, y, w, h, 0.3, DTM50.black, [7.0, 3.4]);
          p.circle(x + 7.0 + 1.7, y + h / 2, 0.2, { fill: DTM50.black, lw: 0 });
        },
      },
      {
        // PO_0182 : tirets de 7 mm, deux points de 0,4 mm dans chaque intervalle de 5,3 mm.
        label: 'Limite de département',
        en: 'Second-order administrative',
        draw: (p, x, y, w, h) => {
          legendLine(p, x, y, w, h, 0.3, DTM50.black, [7.0, 5.3]);
          for (const at of [1.7, 3.6]) p.circle(x + 7.0 + at, y + h / 2, 0.2, { fill: DTM50.black, lw: 0 });
        },
      },
      {
        // PO_1611 : tirets de 3 mm, point de 0,25 mm dans chaque intervalle, bande noire à 42 %.
        label: 'Terrain militaire, champ de tir',
        en: 'Military installation',
        draw: (p, x, y, w, h) => {
          legendLine(p, x, y, w, h, 1.0, DTM50.black42);
          legendLine(p, x, y, w, h, 0.15, DTM50.black, [3.0, 2.0]);
          for (let t = 4.0; t < w; t += 5.0) p.circle(x + t, y + h / 2, 0.125, { fill: DTM50.black, lw: 0 });
        },
      },
      {
        // PO_0185 : tireté pointé de la limite administrative sur bande verte.
        label: 'Parc, réserve naturelle',
        en: 'Conservation area',
        draw: (p, x, y, w, h) => {
          legendLine(p, x, y, w, h, 2.0, DTM50.green42);
          legendLine(p, x, y, w, h, 0.3, DTM50.black, [7.0, 3.4]);
          p.circle(x + 7.0 + 1.7, y + h / 2, 0.2, { fill: DTM50.black, lw: 0 });
        },
      },
    ],
  },
  {
    en: 'CULTURAL FEATURES',
    fr: 'ÉLÉMENTS CULTURELS',
    items: [
      {
        // P00075, P00076, P00077.
        label: 'Édifice : chrétien ; musulman ; israélite',
        en: 'Building: Christian; Islam; Judaism',
        maxScale: 75_000,
        draw: legendPictos('church', 'mosque', 'synagogue'),
      },
      {
        label: 'Hôpital ; station-service',
        en: 'Building: Hospital; Motor vehicle',
        maxScale: 110_000,
        draw: legendPictos('hospital', 'fuelStation'),
      },
      {
        // P00010 (objet localisé, PO_0112) ; P00006.
        label: 'Tour de contrôle, silo ; station de pompage',
        en: 'Control tower, Silo; Pumping station',
        maxScale: 60_000,
        draw: legendPictos('located', 'building08'),
      },
      {
        label: 'Bâtiment fortifié ; monument ; abri',
        en: 'Fortified building; Monument; Hut',
        maxScale: 110_000,
        draw: legendPictos('fortified', 'monument', 'hut'),
      },
      {
        label: 'Ruines ; amphithéâtre',
        en: 'Ruins; Amphitheatre',
        maxScale: 110_000,
        draw: legendSplit(
          legendArea(DTM50.paper, { color: DTM50.black, lw: 0.1, dash: [1.0, 0.5] }),
          legendArea(DTM50.paper, { color: DTM50.black, lw: 0.2 }),
        ),
      },
      {
        // SO_0022 (L00210) : emprise, avec sa nature écrite sur la carte.
        label: 'Installation (école…)',
        en: 'Facility (school, plant…)',
        maxScale: 60_000,
        draw: legendArea(DTM50.paper, { color: DTM50.black, lw: 0.1, dash: [1.0, 0.5] }),
      },
      {
        label: 'Serre',
        en: 'Greenhouse: Surface',
        maxScale: 150_000,
        draw: legendPattern('greenhouse', DTM50.green42, { color: DTM50.black, lw: 0.1 }),
      },
      {
        label: 'Cimetière : chrétien ; musulman ; israélite',
        en: 'Cemetery: Christian; Islam; Judaism',
        maxScale: 75_000,
        draw: legendPictos('cemeteryCross', 'cemeteryCrescent', 'cemeteryT'),
      },
      {
        label: 'Tombeau ; camping',
        en: 'Tomb; Campsite',
        maxScale: 60_000,
        draw: legendPictos('tomb', 'tent'),
      },
      {
        label: 'Tour : antenne ; autre ; château d’eau',
        en: 'Tower: Communication; Other; Water',
        maxScale: 110_000,
        draw: legendPictos('commTower', 'tower', 'waterTower'),
      },
      {
        label: 'Phare ; moulin ; éolienne',
        en: 'Lighthouse; Windmill; Wind turbine',
        draw: legendPictos('lighthouse', 'windmill', 'windTurbine'),
      },
      {
        label: 'Cheminée ; torchère',
        en: 'Smokestack; Flare pipe',
        maxScale: 110_000,
        draw: legendPictos('smokestack', 'flarePipe'),
      },
      {
        label: 'Péage, contrôle ; poste électrique',
        en: 'Checkpoint; Power substation',
        maxScale: 150_000,
        draw: legendPictos('checkpoint', 'substation'),
      },
      {
        label: 'Réservoir ; puits hors eau',
        en: 'Storage tank; Non-water well',
        maxScale: 110_000,
        draw: legendPictos('tank', 'nonWaterWell'),
      },
      {
        label: 'Carrière, mine',
        en: 'Extraction mine',
        draw: legendPictos('mine'),
      },
      {
        label: 'Barrage ; écluse',
        en: 'Dam: Hard; Lock',
        draw: legendSplit(
          (p, x, y, w, h, ctx) => {
            legendArea(DTM50.cyan31)(p, x, y + h * 0.15, w / 2, h * 0.7, ctx);
            p.prims.push({ k: 'path', pts: [[x + w / 2, y + h * 0.1], [x + w / 2, y + h * 0.9]], stroke: DTM50.black, lw: 0.4 });
            legendLine(p, x + w / 2, y, w / 2, h, 0.2, DTM50.cyan);
          },
          (p, x, y, w, h, ctx) => {
            legendLine(p, x, y, w, h, 0.3, DTM50.cyan);
            legendPictos('lock')(p, x, y, w, h, ctx);
          },
        ),
      },
      {
        label: 'Tunnel : route ; voie ferrée',
        en: 'Tunnel: Road; Railway',
        maxScale: 110_000,
        draw: legendSplit(
          legendTunnel('road'),
          legendTunnel('rail'),
        ),
      },
      {
        label: 'Passerelle',
        en: 'Bridge: Pedestrian',
        maxScale: 60_000,
        draw: legendFootbridge(),
      },
      {
        label: 'Pont : route ; voie ferrée',
        en: 'Bridge: Road; Railway',
        maxScale: 150_000,
        draw: legendSplit(
          legendBridge('road'),
          legendBridge('rail'),
        ),
      },
      {
        label: 'Mur ; conduite',
        en: 'Wall; Pipeline: Surface, Not water',
        maxScale: 60_000,
        draw: legendSplit(
          (p, x, y, w, h) => {
            legendLine(p, x, y, w, h, 0.15, DTM50.black);
            for (let t = 1.0; t < w; t += 2.0) {
              p.prims.push({ k: 'path', pts: [[x + t - 0.225, y + h / 2], [x + t + 0.225, y + h / 2]], stroke: DTM50.black, lw: 0.35 });
            }
          },
          (p, x, y, w, h) => {
            legendLine(p, x, y, w, h, 0.2, DTM50.black);
            p.circle(x + w / 2, y + h / 2, 0.35, { fill: DTM50.black, lw: 0 });
          },
        ),
      },
      {
        label: 'Clôture ; barrière',
        en: 'Fence; Gate',
        maxScale: 40_000,
        draw: legendSplit(
          (p, x, y, w, h) => {
            legendLine(p, x, y, w, h, 0.15, DTM50.black, [3.0, 1.0]);
            const cx = x + w / 2;
            const cy = y + h / 2;
            for (const d of [-1, 1]) p.prims.push({ k: 'path', pts: [[cx - 0.35, cy - 0.35 * d], [cx + 0.35, cy + 0.35 * d]], stroke: DTM50.black, lw: 0.15 });
          },
          legendPictos('gate'),
        ),
      },
      {
        label: 'Terrain de sport ; parking',
        en: 'Sports ground; Vehicle lot',
        maxScale: 60_000,
        draw: legendSplit(
          (p, x, y, w, h, ctx) => {
            legendArea(DTM50.green12, { color: DTM50.green362, lw: 0.15 })(p, x, y, w, h, ctx);
            p.text(x + w / 2, y + h / 2, 'S', 8, { align: 'center', base: 'middle', color: DTM50.green355 });
          },
          (p, x, y, w, h) => {
            p.poly([[x, y], [x + w, y], [x + w, y + h], [x, y + h], [x, y]], { stroke: DTM50.black, lw: 0.1, dash: [1.0, 0.5] });
            p.text(x + w / 2, y + h / 2, 'P', 8, { align: 'center', base: 'middle', bold: true });
          },
        ),
      },
      {
        // Swimming Pool (PO_1177 : L00007, A00007) ; Park (PO_7085 : L00368, A00101).
        label: 'Piscine ; parc',
        en: 'Swimming pool; Park',
        maxScale: 60_000,
        draw: legendSplit(
          legendArea(DTM50.cyan31, { color: DTM50.black, lw: 0.1 }),
          legendArea(DTM50.green12, { color: DTM50.green362, lw: 0.15, dash: [1.0, 0.5] }),
        ),
      },
      {
        // PO_1167 (L00013).
        label: 'Hippodrome',
        en: 'Racetrack',
        maxScale: 60_000,
        draw: (p, x, y, w, h) => legendLine(p, x, y, w, h, 0.4, DTM50.black),
      },
    ],
  },
  {
    en: 'VERTICAL OBSTRUCTIONS (VO) (>=46m)',
    fr: 'OBSTACLES VERTICAUX',
    items: [
      {
        label: 'Isolé ; groupe',
        en: 'Single; Group',
        draw: legendPictos('obstruction', 'obstructionMultiple'),
      },
      {
        label: 'Altitude du sommet ; (hauteur)',
        en: 'Top above sea level; (Above ground level)',
        draw: legendObstacleValues(),
      },
      {
        label: 'Éolienne : isolée ; groupe',
        en: 'Wind turbine VO: Single; Multiple',
        draw: legendPictos('windTurbineObstruction', 'windTurbineObstructionMultiple'),
      },
    ],
  },
  {
    en: 'CABLES',
    fr: 'LIGNES',
    items: [
      {
        label: 'Ligne électrique ; pylône',
        en: 'Power transmission line; Pylon',
        maxScale: 150_000,
        draw: (p, x, y, w, h, ctx) => {
          legendLine(p, x, y, w, h, 0.4, DTM50.blue072);
          legendPictos('pylon')(p, x, y, w, h, ctx);
        },
      },
      {
        label: 'Ligne de distribution',
        en: 'Communication/power distribution line',
        maxScale: 110_000,
        draw: (p, x, y, w, h) => {
          legendLine(p, x, y, w, h, 0.25, DTM50.blue072);
          for (const t of [0.3, 0.7]) p.circle(x + w * t, y + h / 2, 0.275, { fill: DTM50.paper, stroke: DTM50.blue072, lw: 0.25 / p.fs });
        },
      },
      {
        // PO_0908 (L00032).
        label: 'Remontée mécanique, câble',
        en: 'Cableway',
        maxScale: 150_000,
        draw: (p, x, y, w, h) => legendLine(p, x, y, w, h, 0.2, DTM50.black, [2.0, 0.5]),
      },
    ],
  },
  {
    // AC § 3.5.1 : thème de base de la légende ; légende type de la série (§ 3.5.1.1).
    en: 'AERONAUTICAL FEATURES',
    fr: 'AÉRONAUTIQUE',
    items: [
      {
        label: 'Piste ; balise d’aérodrome',
        en: 'Intact runway; Aerodrome beacon',
        maxScale: 400_000,
        draw: legendSplit(
          (p, x, y, w, h) => p.rect(x, y + h / 2 - 0.5, w, 1.0, { fill: DTM50.blue072, lw: 0 }),
          legendPictos('aeroBeacon'),
        ),
      },
    ],
  },
  {
    en: 'HYDROGRAPHIC FEATURES',
    fr: 'HYDROGRAPHIE',
    items: [
      {
        label: 'Cours d’eau : permanent ; intermittent',
        en: 'River: Perennial; Intermittent/Dry',
        draw: legendSplit(
          (p, x, y, w, h) => legendLine(p, x, y, w, h, 0.2, DTM50.cyan),
          (p, x, y, w, h) => legendLine(p, x, y, w, h, 0.2, DTM50.cyan, [2.0, 0.5]),
        ),
      },
      {
        // BH030 : fossé pérenne L00108 (PO_1488) ; intermittent ou à sec L00246 (PO_1487).
        label: 'Fossé : permanent ; intermittent',
        en: 'Ditch: Perennial; Intermittent/Dry',
        maxScale: 110_000,
        draw: legendSplit(
          (p, x, y, w, h) => legendLine(p, x, y, w, h, 0.1, DTM50.cyan),
          (p, x, y, w, h) => legendLine(p, x, y, w, h, 0.1, DTM50.cyan, [2.0, 0.5]),
        ),
      },
      {
        label: 'Plan d’eau : permanent ; intermittent',
        en: 'Inland waterbody: Perennial; Intermittent/Dry',
        draw: legendSplit(
          legendArea(DTM50.cyan31, { color: DTM50.cyan, lw: 0.2 }),
          legendPattern('dryWater', null, { color: DTM50.cyan, lw: 0.2, dash: [2.0, 0.5] }),
        ),
      },
      {
        label: 'Souterrain : cours d’eau ; aqueduc',
        en: 'Underground: River; Aqueduct',
        maxScale: 150_000,
        draw: legendSplit(
          (p, x, y, w, h) => legendLine(p, x, y, w, h, 0.2, DTM50.cyan, [1.0, 0.5]),
          (p, x, y, w, h) => legendLine(p, x, y, w, h, 0.3, DTM50.cyan, [1.0, 0.5]),
        ),
      },
      {
        label: 'Perte ; cascade',
        en: 'River: Disappearing; Waterfall',
        maxScale: 110_000,
        draw: legendPictos('sink', 'waterfall'),
      },
      {
        // P00026 (PO_7077) ; P00032 (PO_7080) si elle est temporaire ou si sa permanence est inconnue.
        label: 'Source : permanente ; autre',
        en: 'Natural pool: Perennial; Other',
        maxScale: 60_000,
        draw: legendPictos('pool', 'poolOpen'),
      },
      {
        label: 'Fontaine ; puits ; citerne',
        en: 'Fountain; Water well; Cistern',
        maxScale: 60_000,
        draw: legendPictos('fountain', 'well', 'cistern'),
      },
      {
        // L00009 (PO_1884).
        label: 'Quai, cale de mise à l’eau',
        en: 'Wharf, Slipway',
        maxScale: 150_000,
        draw: (p, x, y, w, h) => legendLine(p, x, y, w, h, 0.2, DTM50.black),
      },
      {
        label: 'Marais salant ; rizière',
        en: 'Salt evaporator; Rice',
        maxScale: 150_000,
        draw: legendSplit(
          legendPattern('salt', null, { color: DTM50.cyan, lw: 0.2 }),
          legendPattern('rice', null),
        ),
      },
      {
        label: 'Terrain inondable ; marais',
        en: 'Land subject to inundation; Bog/Marsh',
        maxScale: 150_000,
        draw: legendSplit(
          legendPattern('inundation', null),
          legendPattern('marsh', null),
        ),
      },
    ],
  },
  {
    en: 'COASTAL HYDROGRAPHIC FEATURES',
    fr: 'HYDROGRAPHIE CÔTIÈRE',
    items: [
      {
        // P00266 (PO_1853), P00095 (PO_1696), P00206 (PO_1703).
        label: 'Mouillage ; roche ; épave',
        en: 'Anchorage; Rock (exposed); Wreck',
        maxScale: 110_000,
        draw: legendPictos('anchorage', 'hazardousRock', 'wreck'),
      },
      {
        // BA023 : trame noire à 12 % sur l'eau de marée, points P00047 (PO_1764).
        label: 'Estran',
        en: 'Foreshore',
        maxScale: 60_000,
        draw: (p, x, y, w, h, ctx) => {
          legendArea(DTM50.foreshore)(p, x, y, w, h, ctx);
          const nx = Math.max(1, Math.round(w / 0.8));
          const ny = Math.max(1, Math.round(h / 0.8));
          const dot = (cx: number, cy: number) => p.circle(cx, cy, 0.125, { fill: DTM50.black, lw: 0 });
          for (let i = 0; i <= nx; i++) for (const e of [y, y + h]) dot(x + (i * w) / nx, e);
          for (let j = 1; j < ny; j++) for (const e of [x, x + w]) dot(e, y + (j * h) / ny);
        },
      },
      {
        label: 'Balise, feu, amer',
        en: 'Beacon, Light, Landmark',
        maxScale: 110_000,
        draw: legendPictos('beacon'),
      },
    ],
  },
  {
    en: 'VEGETATION',
    fr: 'VÉGÉTATION',
    items: [
      {
        // Arbres repérés sur les tuiles A00011, A00012 et A00013.
        label: 'Forêt : feuillus ; résineux ; mixte',
        en: 'Forest: Deciduous; Evergreen; Mixed',
        draw: legendSplit(
          legendPattern('deciduous', DTM50.green31, undefined, [[14.15, 5.6]]),
          legendPattern('evergreen', DTM50.green31, undefined, [[6.95, 9.0]]),
          legendPattern('mixed', DTM50.green31, undefined, [[7.3, 5.7], [14.5, 8.7]]),
        ),
      },
      {
        label: 'Indéterminée ; arbres épars ; fourrés',
        en: 'Unknown; Scattered trees; Brush/Thicket',
        maxScale: 150_000,
        draw: legendSplit(
          legendArea(DTM50.green31),
          legendPattern('scattered', null),
          legendPattern('scrub', null),
        ),
      },
      { label: 'Vigne ; verger', en: 'Vineyard; Orchard', maxScale: 150_000, draw: legendSplit(legendPattern('vineyard', null), legendPattern('orchard', null)) },
      { label: 'Cultures ; prairies', en: 'Cropland; Grassland', maxScale: 150_000, draw: legendSplit(legendPattern('cropland', DTM50.brown07), legendPattern('grassland', null)) },
      {
        label: 'Haie',
        en: 'Hedgerow',
        maxScale: 75_000,
        draw: (p, x, y, w, h) => {
          legendLine(p, x, y, w, h, 0.15, DTM50.green362);
          legendTicks(p, x, y, w, h, { spacing: 2.0, len: 0.35, lw: 0.45, color: DTM50.green362 });
        },
      },
    ],
  },
  {
    en: 'HYPSOGRAPHIC FEATURES',
    fr: 'RELIEF',
    items: [
      { label: 'Point coté : le plus haut ; courant', en: 'Spot elevation: Highest; Normal', maxScale: 110_000, draw: legendSpots() },
      { label: 'Point géodésique', en: 'Survey point: Geodetic', maxScale: 110_000, draw: legendPictos('geodetic') },
      {
        label: 'Grotte ; col',
        en: 'Cave mouth; Mountain pass',
        maxScale: 110_000,
        draw: legendPictos('cave', 'pass'),
      },
      {
        label: 'Bloc rocheux ; zone rocheuse',
        en: 'Rock formation: Point; Surface',
        draw: legendSplit(
          legendPictos('rock'),
          (p, x, y, w, h) => {
            legendLine(p, x, y, w, h, 0.2, DTM50.brown);
            for (let t = 0.75; t < w; t += 1.5) {
              p.prims.push({ k: 'path', pts: [[x + t, y + h / 2], [x + t, y + h / 2 - 1.0]], stroke: DTM50.brown, lw: 0.2 });
            }
          },
        ),
      },
      {
        label: 'Talus',
        en: 'Fill',
        maxScale: 60_000,
        draw: (p, x, y, w, h) => {
          legendLine(p, x, y, w, h, 0.15, DTM50.brown);
          for (let t = 0.5; t < w; t += 1.0) {
            p.prims.push({ k: 'path', pts: [[x + t, y + h / 2], [x + t, y + h / 2 + 0.5]], stroke: DTM50.brown, lw: 0.15 });
          }
        },
      },
      {
        label: 'Digue',
        en: 'Levee/Dyke',
        maxScale: 75_000,
        draw: (p, x, y, w, h) => {
          legendLine(p, x, y, w, h, 0.15, DTM50.brown);
          for (let t = 0.75; t < w; t += 1.5) {
            p.prims.push({ k: 'path', pts: [[x + t, y + h / 2 - 0.4], [x + t, y + h / 2 + 0.4]], stroke: DTM50.brown, lw: 0.15 });
          }
        },
      },
      {
        label: 'Sable ; gravier, moraine',
        en: 'Sand; Gravel/Moraine',
        maxScale: 400_000,
        draw: legendSplit(
          legendPattern('sand', null),
          legendPattern('gravel', null),
        ),
      },
    ],
  },
  {
    en: 'FROZEN REGION FEATURES',
    fr: 'RÉGIONS GLACÉES',
    items: [
      {
        label: 'Glacier',
        en: 'Glacier',
        maxScale: 400_000,
        draw: legendPattern('glacier', null, { color: DTM50.cyan, lw: 0.2, dash: [2.0, 0.5] }),
      },
    ],
  },
];

/** Corps unique des entrées et des rubriques de la légende (AC annexe B.5 : 6 pt, rubriques en gras). */
const LEGEND_PT = 6;

/**
 * Entrées de la légende par section (AC annexe B.5) : libellé à gauche, symbole à droite ; en
 * habillage bilingue, la traduction française sous le libellé anglais, ou sur la même ligne
 * quand les colonnes sont assez larges (libellé anglais, traduction, symbole, reliés par des
 * filets comme sur la feuille de style AC annexe B.2). Plusieurs colonnes si la largeur le
 * permet. Tous les textes ont le même corps, 6 pt : un libellé trop long passe à la ligne, comme
 * à l'annexe B.5. Si la hauteur manque, les interlignes se resserrent ; en dernier recours, le
 * corps diminue pour toute la légende à la fois. `colBottoms` borne chaque colonne séparément.
 */
function drawLegendEntries(
  p: Painter,
  ctx: MarginaliaContext,
  x: number,
  top: number,
  w: number,
  avail: number,
  o: { maxCols?: number; colBottoms?: number[] } = {},
): void {
  const fs = p.fs;
  const cfg = ctx.config;
  const lang = cfg.milLanguage;
  const sections = DTM50_LEGEND.map((s) => ({ ...s, items: s.items.filter((e) => !e.maxScale || cfg.scaleDenominator <= e.maxScale) })).filter(
    (s) => s.items.length,
  );
  const symW = 12 * fs;
  const colGap = 3 * fs;
  const cols = Math.max(1, Math.min(o.maxCols ?? 3, Math.floor((w + colGap) / (40 * fs + colGap))));
  const colW = (w - colGap * (cols - 1)) / cols;
  const bilingual = lang === 'en-fr';
  // Anglais et français sur la même ligne quand la colonne le permet
  const inline = bilingual && colW >= 50 * fs;
  const availOf = (c: number) => (o.colBottoms?.[c] !== undefined ? Math.min(avail, o.colBottoms[c] - top) : avail);
  const labW = colW - symW - 1.2 * fs;
  const frO = { light: true as const, ...trIt(ctx) };
  const textGap = 1.2 * fs;

  /** Textes d'une entrée au corps `pt` : lignes des deux langues et début du français. */
  interface EntryText {
    main: string[];
    fr: string[];
    frX: number;
  }
  const entryText = (item: LegendItem, pt: number): EntryText => {
    const main = lang === 'fr' ? item.label : item.en;
    // Le deux-points et le point-virgule français restent avec le mot qui les précède.
    const wrap = (txt: string, maxW: number, opts = {}) =>
      wrapText(txt.replace(/ ([;:])/g, '\u00a0$1'), pt * fs, maxW, opts).map((l) => l.replace(/\u00a0/g, ' '));
    if (!bilingual) return { main: wrap(main, labW), fr: [], frX: 0 };
    if (!inline) return { main: wrap(main, labW), fr: wrap(item.label, labW, frO), frX: 0 };
    // Le français commence au milieu ; il se décale quand les deux textes tiennent ainsi sur une ligne.
    const [wEn, wFr] = [p.w(main, pt), p.w(item.label, pt, frO)];
    if (wEn + textGap + wFr <= labW) {
      return { main: [main], fr: [item.label], frX: Math.min(Math.max(labW / 2, wEn + textGap), labW - wFr) };
    }
    // Sinon, la coupure qui demande le moins de lignes, au plus près du milieu.
    let best: EntryText | null = null;
    for (const shift of [0, 0.04, -0.04, 0.08, -0.08, 0.12, -0.12]) {
      const frX = labW * (0.5 + shift);
      const t = { main: wrap(main, frX - textGap), fr: wrap(item.label, labW - frX, frO), frX };
      if (!best || Math.max(t.main.length, t.fr.length) < Math.max(best.main.length, best.fr.length)) best = t;
    }
    return best as EntryText;
  };

  /** Mise en page au corps `pt`, avec `gap` mm entre deux entrées. */
  const layout = (pt: number, gap: number) => {
    const lineH = pt * PT_TO_MM * 1.08 * fs;
    // Blanc au-dessus du titre (sauf en tête de colonne), pour le rattacher à ses entrées
    const headH = lineH * (bilingual && !inline ? 2 : 1) + (0.8 + gap) * fs;
    const headTop = 0.6 * fs;
    return {
      pt,
      lineH,
      headH,
      headTop,
      sections: sections.map((sec) => ({
        sec,
        rows: sec.items.map((item) => {
          const text = entryText(item, pt);
          const lines = inline ? Math.max(text.main.length, text.fr.length) : text.main.length + text.fr.length;
          return { item, text, h: Math.max(lines * lineH, (item.draw.natH ?? 0) * fs) + gap * fs };
        }),
      })),
    };
  };
  type Layout = ReturnType<typeof layout>;
  /**
   * Colonne de chaque entrée si aucune colonne ne dépasse `limit` (ni la place disponible), sinon
   * `null`. Un titre reste avec sa première entrée.
   */
  const pack = (l: Layout, limit: number): number[][] | null => {
    let c = 0;
    let yy = 0;
    const out: number[][] = [];
    for (const { rows } of l.sections) {
      const at: number[] = [];
      rows.forEach((row, i) => {
        const need = (i === 0 ? l.headH : 0) + row.h;
        if (yy > 0 && yy + need > Math.min(limit, availOf(c))) {
          c++;
          yy = 0;
        }
        yy += need;
        at.push(c);
      });
      if (c >= cols || yy > availOf(c) + 1e-6) return null;
      out.push(at);
    }
    return out;
  };
  const MIN_GAP = 0.3;
  let chosen = layout(LEGEND_PT, MIN_GAP);
  for (let pt = LEGEND_PT - 0.1; pt >= 4 && !pack(chosen, Infinity); pt -= 0.1) chosen = layout(pt, MIN_GAP);
  // Place restante : lignes aérées, sans grossir les textes
  for (let gap = MIN_GAP + 0.05; gap <= 2; gap += 0.05) {
    const airy = layout(chosen.pt, gap);
    if (!pack(airy, Infinity)) break;
    chosen = airy;
  }
  // Colonnes équilibrées : la plus petite hauteur commune où tout tient
  const total = chosen.sections.reduce((a, s) => a + chosen.headH + s.rows.reduce((h, r) => h + r.h, 0), 0);
  let columns: number[][] | null = null;
  for (let limit = total / cols; !columns && limit < avail; limit += 0.5 * fs) columns = pack(chosen, limit);
  columns ??= pack(chosen, Infinity);
  if (!columns) return;

  const { pt, lineH, headH, headTop } = chosen;
  /** Filet de rappel entre deux textes (AC annexe B.2), au pied des lettres. */
  const leader = (x0: number, x1: number, yy: number) => {
    if (x1 - x0 > 1.2 * fs) p.line([[x0 + 0.5 * fs, yy], [x1 - 0.6 * fs, yy]], 0.05, INK_SOFT);
  };
  let col = 0;
  let cy = top;
  chosen.sections.forEach(({ sec, rows }, si) => {
    rows.forEach(({ item, text, h }, ri) => {
      const c = (columns as number[][])[si][ri];
      if (c !== col) {
        col = c;
        cy = top;
      }
      const ex = x + col * (colW + colGap);
      if (ri === 0) {
        if (cy > top) cy += headTop;
        const head = lang === 'fr' ? sec.fr : sec.en;
        p.text(ex, cy, head, pt, { bold: true, base: 'top' });
        const frHead = { medium: true as const, base: 'top' as const, ...trIt(ctx) };
        // Titre traduit dans la colonne du français, décalé si le titre anglais la déborde
        if (inline) p.text(ex + Math.max(labW / 2, p.w(head, pt, { bold: true }) + 1.5 * fs), cy, sec.fr, pt, frHead);
        else if (bilingual) p.text(ex, cy + lineH, sec.fr, pt, frHead);
        cy += headH - headTop;
      }
      // Libellés centrés sur le symbole ; filets depuis la dernière ligne de chaque texte
      const mid = cy + h / 2;
      const sh = Math.min(h - 0.3 * fs, 3.2 * fs);
      const base = (n: number, count: number) => mid + (n - (count - 1) / 2) * lineH;
      const foot = pt * PT_TO_MM * fs * 0.36;
      const write = (lx: number, lines: string[], from: number, count: number, opts: { light?: true; italic?: true }) => {
        lines.forEach((l, i) => p.text(lx, base(from + i, count), l, pt, { base: 'middle', ...opts }));
        return lx + p.w(lines[lines.length - 1], pt, opts);
      };
      const symX = ex + colW - symW;
      if (inline) {
        const [nEn, nFr] = [text.main.length, text.fr.length];
        const enEnd = write(ex, text.main, 0, nEn, {});
        leader(enEnd, ex + text.frX, base(nEn - 1, nEn) + foot);
        const frEnd = write(ex + text.frX, text.fr, 0, nFr, frO);
        leader(frEnd, symX, base(nFr - 1, nFr) + foot);
      } else {
        const count = text.main.length + text.fr.length;
        write(ex, text.main, 0, count, {});
        if (text.fr.length) write(ex, text.fr, text.main.length, count, frO);
      }
      item.draw(p, symX, mid - sh / 2, symW, sh, ctx);
      cy += h;
    });
  });
}

// ----- Échelles graphiques, équidistance, notes géodésiques -----------------

interface BarSpec {
  name: string;
  unitMeters: number;
  unitLabel: (n: number) => string;
  unitMm: number;
  n: number;
  subdiv: number;
}

const NICE_UNITS = [0.05, 0.1, 0.2, 0.25, 0.5, 1, 2, 2.5, 5, 10, 20, 25, 50, 100];

function chooseBar(name: string, metersPerUnit: number, scale: number, targetMm: number, fs: number, suffix: string): BarSpec {
  // Unité « nice » dont la longueur papier est comprise entre ~11 et ~26 mm
  let best = NICE_UNITS[0];
  for (const u of NICE_UNITS) {
    const mm = (u * metersPerUnit * 1000) / scale;
    if (mm >= 11 * fs) {
      best = u;
      break;
    }
    best = u;
  }
  const unitMm = (best * metersPerUnit * 1000) / scale;
  const n = Math.max(1, Math.min(10, Math.floor(targetMm / unitMm)));
  const fmt = (v: number) => {
    const r = Math.round(v * 1000) / 1000;
    return String(r).replace('.', ',');
  };
  return {
    name,
    unitMeters: best * metersPerUnit,
    unitLabel: (k) => `${fmt(k * best)}${k === n && suffix ? '' : ''}`,
    unitMm,
    n,
    subdiv: best === 2.5 || best === 25 ? 5 : best >= 1 && Number.isInteger(best) && best % 2 === 0 ? 4 : 5,
  };
}

function drawScaleBar(p: Painter, bar: BarSpec, x0: number, y: number): void {
  const fs = p.fs;
  const bh = 1.15 * fs;
  // Talon de gauche subdivisé (une unité)
  for (let i = 0; i < bar.subdiv; i++) {
    const sx = x0 - bar.unitMm + (i * bar.unitMm) / bar.subdiv;
    const sw = bar.unitMm / bar.subdiv;
    p.rect(sx, y, sw, bh / 2, { fill: i % 2 === 0 ? INK : '#ffffff', stroke: INK, lw: 0.12 });
    p.rect(sx, y + bh / 2, sw, bh / 2, { fill: i % 2 === 0 ? '#ffffff' : INK, stroke: INK, lw: 0.12 });
  }
  // Corps principal
  for (let i = 0; i < bar.n; i++) {
    p.rect(x0 + i * bar.unitMm, y, bar.unitMm, bh, { fill: i % 2 === 0 ? INK : '#ffffff', stroke: INK, lw: 0.15 });
  }
  const lblY = y - 0.6 * fs;
  p.text(x0 - bar.unitMm, lblY, bar.unitLabel(1), 5.2, { align: 'center', base: 'bottom' });
  for (let i = 0; i <= bar.n; i++) {
    p.text(x0 + i * bar.unitMm, lblY, bar.unitLabel(i), 5.2, { align: 'center', base: 'bottom' });
  }
  p.text(x0 + bar.n * bar.unitMm + 2.2 * fs, y + bh / 2, bar.name, 5.4, { base: 'middle', italic: true });
}

/** Nom d'une échelle graphique, suivi de sa traduction (annexe A « Bar Scale (Translated) »). */
function barName(ctx: MarginaliaContext, en: string, fr: string): string {
  const sub = trSub(ctx, fr);
  return sub ? `${en} / ${sub}` : tr(ctx, en, fr);
}

/** Texte de la note de vérification de l'échelle d'impression (annexe A, anglais seul). */
function scaleVerificationText(ctx: MarginaliaContext): string {
  const scale = ctx.config.scaleDenominator;
  const cm = (10000 / scale) * 100;
  const cmTxt = Number.isInteger(cm) ? String(cm) : num(ctx, cm);
  const inches = (cm / 2.54).toFixed(2);
  return tr(
    ctx,
    `TO ENSURE THAT THIS MAP WAS PRINTED AT THE CORRECT SCALE, 10,000 METERS (10 UTM GRID SQUARES) SHOULD MEASURE EXACTLY ${cmTxt} CENTIMETERS (${inches} INCHES).`,
    `POUR VÉRIFIER QUE LA CARTE EST IMPRIMÉE À LA BONNE ÉCHELLE : 10 000 M (10 CARRÉS DU QUADRILLAGE) DOIVENT MESURER EXACTEMENT ${cmTxt} CM, HORIZONTALEMENT ET VERTICALEMENT.`,
  );
}

/**
 * Note de vérification de l'échelle (DTM50 § 3.3.2.3 ; annexe A : 6 pt medium, capitales),
 * centrée sur la largeur `w` ; `boxed` : encadrée comme sur la feuille de style AC annexe B.2
 * (52 mm de large, à gauche des échelles). Renvoie l'ordonnée sous la note.
 */
function drawScaleVerification(p: Painter, ctx: MarginaliaContext, x: number, y: number, w: number, boxed: boolean): number {
  const fs = p.fs;
  const pad = boxed ? 1.5 * fs : 0;
  const vLh = S(6) * PT_TO_MM * fs + 0.4 * fs;
  const lines = wrapText(scaleVerificationText(ctx), S(6) * fs, w - 2 * pad, { medium: true });
  let cy = y + pad;
  for (const l of lines) {
    p.text(x + w / 2, cy, l, S(6), { align: 'center', base: 'top', medium: true });
    cy += vLh;
  }
  if (boxed) {
    cy += pad - 0.4 * fs;
    p.rect(x, y, w, cy - y, { stroke: INK, lw: 0.2 });
  }
  return cy;
}

/**
 * Échelle, échelles graphiques, unité des altitudes, équidistance et note géodésique.
 * `verif: false` : note de vérification dessinée ailleurs ; `split` : en habillage bilingue,
 * anglais à gauche et français à droite (feuilles MGCP bilingues) au lieu de l'un sous
 * l'autre. Le tracé renvoie l'ordonnée de son pied.
 */
function makeScaleBlock(p: Painter, ctx: MarginaliaContext, o: { verif?: boolean; split?: boolean; barsCx?: number } = {}): MarginBlock {
  const fs = p.fs;
  const cfg = ctx.config;
  const scale = cfg.scaleDenominator;
  const target = 56 * fs;
  const bars = [
    chooseBar(barName(ctx, 'Kilometers', 'Kilomètres'), 1000, scale, target, fs, 'km'),
    chooseBar(barName(ctx, 'Statute Miles', 'Miles terrestres'), 1609.344, scale, target, fs, 'mi'),
    chooseBar(barName(ctx, 'Nautical Miles', 'Milles nautiques'), 1852, scale, target, fs, 'NM'),
  ];
  const maxExt = Math.max(...bars.map((b) => b.unitMm));
  const maxMain = Math.max(...bars.map((b) => b.n * b.unitMm));
  const nameW = Math.max(...bars.map((b) => p.w(b.name, 5.4, { italic: true })));
  const showGeo = cfg.milBlocks.geodetic;
  const width = Math.max(maxExt + maxMain + nameW + 5 * fs, showGeo ? 84 * fs : 60 * fs);

  return {
    id: 'scale',
    dropRank: 0,
    width,
    draw: (x, y, w) => {
      // Note d'échelle (annexe A : « Scale 1:50 000 », 9 pt gras, casse normale)
      const scaleFr = `Échelle ${formatScaleDenominator(scale).replace(' : ', ':')}`;
      const scaleTxt = tr(ctx, `Scale 1:${scale.toLocaleString('en-US')}`, scaleFr);
      // Échelle et échelles graphiques centrées sous la carte (§ 3.3.2.1), même si le reste du
      // bloc occupe une colonne décalée
      const bcx = o.barsCx ?? x + w / 2;
      p.text(bcx, y, scaleTxt, S(9), { bold: true, align: 'center', base: 'top' });
      let cy = y + S(9) * PT_TO_MM * fs;
      const scaleSub = trSub(ctx, scaleFr);
      if (scaleSub) {
        p.text(bcx, cy + 0.4 * fs, scaleSub, S(9), { medium: true, align: 'center', base: 'top', ...trIt(ctx) });
        cy += S(9) * PT_TO_MM * fs + 0.4 * fs;
      }
      cy += 4.2 * fs;
      const barsW = maxExt + maxMain + nameW + 2.2 * fs;
      const x0 = bcx - barsW / 2 + maxExt;
      if (cfg.milBlocks.scaleBars) {
        for (const bar of bars) {
          drawScaleBar(p, bar, x0, cy);
          cy += 4.6 * fs;
        }
      }

      // Note de vérification de l'échelle d'impression (DTM50 § 3.3.2.3), sous les échelles
      // sauf quand la bande haute l'encadre à gauche (AC annexe B.2)
      if (cfg.milBlocks.scaleBars && o.verif !== false) {
        cy = drawScaleVerification(p, ctx, bcx - Math.min(w, barsW + 10 * fs) / 2, cy, Math.min(w, barsW + 10 * fs), false) + 0.6 * fs;
      }

      // Unité des altitudes, puis équidistance juste en dessous (DTM50 § 3.3.3 et 3.3.4)
      cy += 0.4 * fs;
      // Anglais et français côte à côte (feuilles MGCP bilingues) quand la place le permet
      const split = !!o.split && cfg.milLanguage === 'en-fr' && w >= 120 * fs;
      const halfW = (w - 6 * fs) / 2;
      /** Centres des textes : toute la largeur, ou la moitié gauche (anglais) / droite (français). */
      const cxOf = (translated: boolean) => (split ? (translated ? x + w - halfW / 2 : x + halfW / 2) : x + w / 2);
      // Annexe A : unité des altitudes 10 pt medium brun-rouge, équidistance 9 pt gras noir
      const elevTxt = langTexts(ctx, 'ELEVATIONS IN METERS', 'ALTITUDES EN MÈTRES');
      const ci = cfg.milContourInterval;
      const ciTxt = ci > 0 ? langTexts(ctx, `CONTOUR INTERVAL ${ci} METERS`, `ÉQUIDISTANCE DES COURBES ${ci} MÈTRES`) : [];
      if (split) {
        const lineE = S(10) * PT_TO_MM * fs + 0.9 * fs;
        const lineC = S(9) * PT_TO_MM * fs + 0.4 * fs;
        for (const t of elevTxt) {
          p.text(cxOf(t.translated), cy, t.s, S(10), { ...(t.translated ? { light: true, ...trIt(ctx) } : { medium: true }), align: 'center', base: 'top', color: DK_BROWN });
        }
        for (const t of ciTxt) {
          p.text(cxOf(t.translated), cy + lineE, t.s, S(9), { ...(t.translated ? { medium: true, ...trIt(ctx) } : { bold: true }), align: 'center', base: 'top' });
        }
        cy += lineE + (ciTxt.length ? lineC + 1.2 * fs : 0.4 * fs);
      } else {
        for (const t of elevTxt) {
          p.text(x + w / 2, cy, t.s, S(10), { ...(t.translated ? { light: true, ...trIt(ctx) } : { medium: true }), align: 'center', base: 'top', color: DK_BROWN });
          cy += S(10) * PT_TO_MM * fs + (t.translated ? 0.9 : 0.4) * fs;
        }
        for (const t of ciTxt) {
          p.text(x + w / 2, cy, t.s, S(9), { ...(t.translated ? { medium: true, ...trIt(ctx) } : { bold: true }), align: 'center', base: 'top' });
          cy += S(9) * PT_TO_MM * fs + 0.4 * fs;
        }
        cy += ciTxt.length ? 1.2 * fs : 0.8 * fs;
      }

      if (!showGeo) return cy;
      // Note géodésique groupée (DTM50 § 3.3.1.1, annexe A « Composite Note Box ») : encadré,
      // Zurich Condensed 6 pt medium en capitales, noir, points de conduite.
      const proj = ctx.projection;
      const vd = cfg.milVerticalDatum.trim().toUpperCase();
      // Annexe A « Composite Note Box » : ELLIPSOID, GRID, PROJECTION, VERTICAL DATUM,
      // HORIZONTAL DATUM ; la version traduite suit dans un second encadré.
      const geoRows = (fr: boolean): Array<[string, string]> => [
        [fr ? 'ELLIPSOÏDE' : 'ELLIPSOID', 'WORLD GEODETIC SYSTEM 1984'],
        [
          fr ? 'CARROYAGE' : 'GRID',
          proj.isUtm
            ? fr
              ? `1 000 M UTM FUSEAU ${proj.zone}${proj.hemisphere === 'S' ? ' SUD' : ''}`
              : `1,000 METER UTM ZONE ${proj.zone}${proj.hemisphere === 'S' ? ' SOUTH' : ''}`
            : fr
              ? 'GÉOGRAPHIQUE WGS 84'
              : 'GEOGRAPHIC WGS 84',
        ],
        ['PROJECTION', proj.isUtm ? (fr ? 'MERCATOR TRANSVERSE' : 'TRANSVERSE MERCATOR') : fr ? 'MERCATOR SPHÉRIQUE' : 'SPHERICAL MERCATOR'],
        [
          fr ? 'RÉFÉRENCE ALTIMÉTRIQUE' : 'VERTICAL DATUM',
          fr
            ? !vd || /NIVEAU MOYEN/.test(vd) ? vd || 'NIVEAU MOYEN DES MERS' : `NIVEAU MOYEN DES MERS (${vd})`
            : !vd || /NIVEAU MOYEN|MEAN SEA/.test(vd) ? 'MEAN SEA LEVEL' : `MEAN SEA LEVEL (${vd})`,
        ],
        [fr ? 'SYSTÈME GÉODÉSIQUE' : 'HORIZONTAL DATUM', 'WORLD GEODETIC SYSTEM 1984'],
      ];
      // Note de préparation du fichier (AC § 3.1.7.3), au bas de la note groupée
      const edi = parseEdition(cfg.milEdition);
      const d = ctx.date;
      const prepDate = `${String(d.getMonth() + 1).padStart(2, '0')}-${d.getFullYear()}`;
      const prep = [edi?.agency, prepDate].filter(Boolean).join(' ');
      const primary: Array<[string, string]> = [
        ...geoRows(cfg.milLanguage === 'fr'),
        [cfg.milLanguage === 'fr' ? 'FICHIER PRÉPARÉ PAR' : 'FILE PREPARED BY', prep],
      ];
      const translated: Array<[string, string]> = cfg.milLanguage === 'en-fr' ? [...geoRows(true), ['FICHIER PRÉPARÉ PAR', prep]] : [];
      const PT = S(6);
      const tOpt = { medium: true } as const;
      const pad = 1.4 * fs;
      const minDots = 4 * fs;
      const rowH = PT * PT_TO_MM * fs + 1 * fs;
      const dotW = p.w('.', PT, tOpt);
      /** Encadré de lignes « libellé ....... valeur », centré sur `cx`, largeur au plus `maxW`. */
      const box = (rows: Array<[string, string]>, nPrimary: number, cx: number, top: number, maxW: number): number => {
        const natural = Math.max(...rows.map(([l, v]) => p.w(l, PT, tOpt) + p.w(v, PT, tOpt))) + minDots + 2 * pad;
        const bw = Math.min(maxW, natural);
        const bx = cx - bw / 2;
        const bh = rows.length * rowH + 2 * pad - 1 * fs;
        p.rect(bx, top, bw, bh, { stroke: INK, lw: 0.2 });
        let ry = top + pad;
        for (const [ri, [lab, val]] of rows.entries()) {
          // Copie française du cartouche (arrangement B) : style des traductions
          const ro = ri >= nPrimary ? { ...tOpt, ...trIt(ctx) } : tOpt;
          const labW = p.w(lab, PT, tOpt);
          const valTxt = truncateToWidth(val, PT * fs, bw - 2 * pad - labW - minDots, tOpt);
          const valW = p.w(valTxt, PT, tOpt);
          p.text(bx + pad, ry, lab, PT, { ...ro, base: 'top' });
          p.text(bx + bw - pad, ry, valTxt, PT, { ...ro, base: 'top', align: 'right' });
          const gap = bw - 2 * pad - labW - valW - 1.2 * fs;
          const n = Math.max(0, Math.floor(gap / dotW));
          if (n > 0) p.text(bx + pad + labW + 0.6 * fs, ry, '.'.repeat(n), PT, { ...ro, base: 'top' });
          ry += rowH;
        }
        return top + bh;
      };
      if (split) {
        const b1 = box(primary, primary.length, cxOf(false), cy, halfW);
        const b2 = box(translated, 0, cxOf(true), cy, halfW);
        return Math.max(b1, b2);
      }
      return box([...primary, ...translated], primary.length, x + w / 2, cy, w - 2 * fs);
    },
  };
}

// ----- Diagramme de déclinaison (façon NGA) -------------------------------------

function arcPts(cx: number, cy: number, r: number, a0: number, a1: number): MmPt[] {
  const out: MmPt[] = [];
  const n = Math.max(4, Math.ceil(Math.abs(a1 - a0) / 2));
  for (let i = 0; i <= n; i++) {
    const a = (a0 + ((a1 - a0) * i) / n) * DEG;
    out.push([cx + Math.sin(a) * r, cy - Math.cos(a) * r]);
  }
  return out;
}

function eastWest(deg: number, fr = false): string {
  return deg >= 0 ? (fr ? 'EST' : 'EAST') : fr ? 'OUEST' : 'WEST';
}

function makeDeclinationBlock(p: Painter, ctx: MarginaliaContext): MarginBlock | null {
  const fs = p.fs;
  const { sheet } = ctx;
  const center = ctx.sheetMmToLonLat(sheet.mapLeftMm + sheet.mapWidthMm / 2, sheet.mapTopMm + sheet.mapHeightMm / 2);
  if (!center) return null;
  const [lon, lat] = center;
  const isUtm = ctx.projection.isUtm;
  const conv = isUtm ? gridConvergenceDeg(lon, lat, ctx.projection.zone) : 0;
  const mag = declinationDeg(lon, lat, ctx.date);

  return {
    id: 'declination',
    dropRank: 3,
    width: 72 * fs,
    draw: (x, y, w, h) => {
      const year = ctx.date.getFullYear();
      // Angles affichés : exagérés lorsqu'ils sont trop faibles pour être lisibles
      const minSep = 9;
      const show = (a: number) => (Math.abs(a) < 0.02 ? 0 : Math.sign(a) * Math.max(Math.abs(a), minSep));
      let aGrid = isUtm ? show(conv) : 0;
      let aMag = mag ? show(mag.decl) : 0;
      if (isUtm && Math.abs(conv) >= 0.02 && aGrid === 0) aGrid = Math.sign(conv) * minSep;
      if (mag && isUtm && Math.abs(aMag - aGrid) < minSep) aMag = aGrid + (mag.decl - conv >= 0 ? minSep : -minSep);
      const exaggerated =
        (mag !== null && Math.abs(Math.abs(aMag) - Math.abs(mag.decl)) > 0.5) || Math.abs(Math.abs(aGrid) - Math.abs(conv)) > 0.5;

      // Mise en page du diagramme : largeur partagée entre les deux côtés du nord géographique
      // selon les flèches présentes ; chaque valeur d'angle est rangée à l'extérieur, au-delà des
      // flèches, et reliée à son arc par un trait de rappel. La longueur des flèches est bornée
      // pour qu'aucune étiquette n'atteigne la colonne de texte.
      const dw = 32 * fs;
      const angles = [aGrid, aMag].filter((v) => v !== 0);
      const valueW = Math.max(p.w('00°00\'', 4.4), p.w('000 MILS', 4.4)) + 1.8 * fs;
      const nameW = p.w('Nm', 5.6, { bold: true }) + 1.4 * fs;
      const ngW = p.w('NG', 5, { bold: true }) + 2.4 * fs;
      const sinSide = (side: number) =>
        Math.max(0, ...angles.filter((v) => Math.sign(v) === side).map((v) => Math.abs(Math.sin(v * DEG))));
      const sinL = sinSide(-1);
      const sinR = sinSide(1);
      const padL = sinL > 0 ? Math.max(nameW, valueW) : ngW;
      const padR = sinR > 0 ? Math.max(nameW, valueW) : ngW;
      const len = Math.max(10 * fs, Math.min(h - 7 * fs, sinL + sinR > 0 ? (dw - padL - padR) / (sinL + sinR) : h));
      const baseX = x + sinL * len + padL;
      const baseY = y + h - 1.5 * fs;
      const tip = (a: number, l: number): MmPt => [baseX + Math.sin(a * DEG) * l, baseY - Math.cos(a * DEG) * l];
      const halo = '#ffffff';
      /** Abscisse de la flèche la plus extérieure du côté `side` à l'ordonnée `yy`. */
      const outerX = (side: number, yy: number) =>
        baseX + side * Math.max(0, ...angles.filter((v) => Math.sign(v) === side).map((v) => Math.abs(Math.tan(v * DEG)) * (baseY - yy)));
      const angleValue = (arc: MmPt[], a0: number, a1: number, deg: number) => {
        const mid = arc[Math.floor(arc.length / 2)];
        const midA = (a0 + a1) / 2;
        const side = midA >= 0 ? 1 : -1;
        const lx = outerX(side, mid[1]) + side * 1.2 * fs;
        p.line([mid, [lx - side * 0.3 * fs, mid[1]]], 0.12, INK_SOFT);
        const align = side > 0 ? 'left' : 'right';
        p.text(lx, mid[1] - 0.15 * fs, formatAngleShort(deg), 4.4, { align, base: 'bottom', halo });
        p.text(lx, mid[1] + 0.15 * fs, `${toMils(deg)} MILS`, 4.4, { align, base: 'top', halo });
      };
      const ngSide = sinL === 0 ? -1 : sinR === 0 ? 1 : 0;

      // Nord géographique (étoile)
      const tTop = tip(0, len);
      p.line([[baseX, baseY], tTop], 0.3);
      drawStar(p, tTop[0], tTop[1] - 1.4 * fs, 1.3 * fs);
      if (ngSide === 0) {
        p.text(tTop[0], tTop[1] - 3 * fs, ctx.config.milLanguage === 'fr' ? 'NG' : 'TN', 5, { align: 'center', base: 'bottom', bold: true, halo });
      } else {
        p.text(tTop[0] + ngSide * 1.8 * fs, tTop[1] - 1.4 * fs, ctx.config.milLanguage === 'fr' ? 'NG' : 'TN', 5, { align: ngSide > 0 ? 'left' : 'right', base: 'middle', bold: true, halo });
      }

      // Nord du quadrillage
      if (isUtm) {
        const g = tip(aGrid, len * 0.95);
        p.line([[baseX, baseY], g], 0.3);
        p.text(g[0], g[1] - 0.6 * fs, ctx.config.milLanguage === 'fr' ? 'Nq' : 'GN', 5.6, { align: 'center', base: 'bottom', bold: true, halo });
        const arc = arcPts(baseX, baseY, len * 0.32, 0, aGrid);
        p.line(arc, 0.15);
        angleValue(arc, 0, aGrid, conv);
      }

      // Nord magnétique (demi-flèche)
      if (mag) {
        const m = tip(aMag, len * 0.8);
        p.line([[baseX, baseY], m], 0.3);
        const back = tip(aMag, len * 0.8 - 2.6 * fs);
        const s = aMag >= 0 ? -1 : 1;
        const perp: MmPt = [Math.cos(aMag * DEG) * 1 * fs * s, Math.sin(aMag * DEG) * 1 * fs * s];
        p.poly([m, back, [back[0] + perp[0], back[1] + perp[1]]], { fill: INK, stroke: INK, lw: 0.1 });
        p.text(m[0] + (aMag >= 0 ? 0.9 : -0.9) * fs, m[1] + 0.6 * fs, ctx.config.milLanguage === 'fr' ? 'Nm' : 'MN', 5.6, { align: aMag >= 0 ? 'left' : 'right', base: 'middle', bold: true, halo });
        const gm = mag.decl - conv;
        const arc = arcPts(baseX, baseY, len * 0.58, isUtm ? aGrid : 0, aMag);
        p.line(arc, 0.15);
        angleValue(arc, isUtm ? aGrid : 0, aMag, isUtm ? gm : mag.decl);
      }

      // Texte explicatif et règles de conversion
      const tx = x + dw + 2 * fs;
      const tw = x + w - tx;
      const lh = 4.8 * PT_TO_MM * fs + 0.55 * fs;
      let cy = y;
      const para = (s: string, opts: Omit<MgText, 'k' | 'x' | 'y' | 's' | 'pt'> = {}) => {
        for (const l of wrapText(s, 4.8 * fs, tw, { bold: opts.bold })) {
          p.text(tx, cy, l, 4.8, { base: 'top', ...opts });
          cy += lh;
        }
        cy += 0.6 * fs;
      };
      const FR = ctx.config.milLanguage === 'fr';
      if (!mag) {
        para(FR ? 'DÉCLINAISON MAGNÉTIQUE INDISPONIBLE POUR CETTE DATE.' : 'MAGNETIC DECLINATION NOT AVAILABLE FOR THIS DATE.');
        return;
      }
      const gm = mag.decl - conv;
      const ref = isUtm ? (FR ? 'Nq' : 'G-M') : FR ? 'NG' : 'T-M';
      const ann = mag.annual * 60;
      const annTxt = num(ctx, Math.abs(ann));
      // Notes du diagramme de déclinaison (AC annexe B.6), en anglais seul
      para(
        FR
          ? `DÉCLINAISON MAGNÉTIQUE ${year} AU CENTRE DE LA FEUILLE : ${formatAngleShort(mag.decl)} ${eastWest(mag.decl, true)} (${toMils(mag.decl)} ‰). ` +
              `VARIATION ANNUELLE : ${annTxt}' ${eastWest(ann, true)}.`
          : `${year} MAGNETIC DECLINATION FOR CENTER OF SHEET: ${formatAngleShort(mag.decl)} ${eastWest(mag.decl)} (${toMils(mag.decl)} MILS). ` +
              `ANNUAL CHANGE: ${annTxt}' ${eastWest(ann)}.`,
        { bold: true },
      );
      if (isUtm) {
        para(
          FR
            ? `CONVERGENCE DU QUADRILLAGE AU CENTRE DE LA FEUILLE : ${formatAngleShort(conv)} ${eastWest(conv, true)} (${toMils(conv)} ‰).`
            : `GRID CONVERGENCE FOR CENTER OF SHEET: ${formatAngleShort(conv)} ${eastWest(conv)} (${toMils(conv)} MILS).`,
        );
        para(
          FR
            ? `ANGLE Nq-Nm : ${formatAngleShort(gm)} ${eastWest(gm, true)} (${toMils(gm)} ‰).`
            : `${year} G-M ANGLE: ${formatAngleShort(gm)} ${eastWest(gm)} (${toMils(gm)} MILS).`,
          { bold: true },
        );
      }
      const add = (isUtm ? gm : mag.decl) >= 0;
      const boxes = FR
        ? [
            `POUR CONVERTIR UN AZIMUT MAGNÉTIQUE EN ${isUtm ? 'GISEMENT' : 'AZIMUT GÉOGRAPHIQUE'}, ${add ? 'AJOUTER' : 'RETRANCHER'} L'ANGLE ${ref}-Nm.`,
            `POUR CONVERTIR ${isUtm ? 'UN GISEMENT' : 'UN AZIMUT GÉOGRAPHIQUE'} EN AZIMUT MAGNÉTIQUE, ${add ? 'RETRANCHER' : 'AJOUTER'} L'ANGLE ${ref}-Nm.`,
          ]
        : [
            `TO CONVERT A MAGNETIC AZIMUTH TO A ${isUtm ? 'GRID' : 'TRUE'} AZIMUTH ${add ? 'ADD' : 'SUBTRACT'} ${ref} ANGLE.`,
            `TO CONVERT A ${isUtm ? 'GRID' : 'TRUE'} AZIMUTH TO A MAGNETIC AZIMUTH ${add ? 'SUBTRACT' : 'ADD'} ${ref} ANGLE.`,
          ];
      for (const b of boxes) {
        const lines = wrapText(b, 4.6 * fs, tw - 2 * fs);
        const bh = lines.length * (4.6 * PT_TO_MM * fs + 0.5 * fs) + 1.2 * fs;
        if (cy + bh > y + h - 3 * fs) break;
        p.rect(tx, cy, tw, bh, { stroke: INK, lw: 0.2 });
        let ly = cy + 0.7 * fs;
        for (const l of lines) {
          p.text(tx + tw / 2, ly, l, 4.6, { align: 'center', base: 'top' });
          ly += 4.6 * PT_TO_MM * fs + 0.5 * fs;
        }
        cy += bh + 1 * fs;
      }
      const model = mag.model.replace('WMM-', 'WMM ');
      const foot = FR
        ? `Modèle ${model}${exaggerated ? ' — angles non à l’échelle' : ''}.`
        : `${model} model${exaggerated ? ' — angles not to scale' : ''}.`;
      p.text(tx, y + h, truncateToWidth(foot, 4.2 * fs, tw), 4.2, { base: 'bottom', italic: true, color: INK_SOFT });
    },
  };
}

/**
 * Diagramme de déclinaison de la bande haute, disposé comme l'AC annexe B.6 et les feuilles MGCP
 * bilingues : branche du nord du quadrillage verticale (B.6 : prolongement d'une ligne de
 * quadrillage), nord géographique (étoile) et nord magnétique (demi-flèche) de part et d'autre,
 * nom de chaque nord écrit le long de sa branche ; de chaque côté du diagramme, convergence,
 * angle G-M et règles de conversion (en bilingue : anglais à gauche, français à droite) ;
 * dessous, déclinaison, variation annuelle et modèle.
 */
function makeDeclinationDiagramBlock(p: Painter, ctx: MarginaliaContext, edges: NeatEdges, avoid: TextBox | null): MarginBlock | null {
  const fs = p.fs;
  const { sheet } = ctx;
  const center = ctx.sheetMmToLonLat(sheet.mapLeftMm + sheet.mapWidthMm / 2, sheet.mapTopMm + sheet.mapHeightMm / 2);
  if (!center || !ctx.projection.isUtm) return makeDeclinationBlock(p, ctx);
  const [lon, lat] = center;
  const conv = gridConvergenceDeg(lon, lat, ctx.projection.zone);
  const mag = declinationDeg(lon, lat, ctx.date);
  if (!mag) return makeDeclinationBlock(p, ctx);
  const lang = ctx.config.milLanguage;
  const gm = mag.decl - conv;
  const PT = 4.8;
  const lh = PT * PT_TO_MM * fs + 0.5 * fs;
  const it = trIt(ctx);

  return {
    id: 'declination',
    dropRank: 3,
    width: 80 * fs,
    draw: (x, y, w, h) => {
      const d = ctx.date;
      const pad2 = (n: number) => String(n).padStart(2, '0');
      const ann = mag.annual * 60;
      const annTxt = (fr: boolean) => `${Math.abs(ann).toFixed(1).replace('.', fr ? ',' : '.')}'`;
      const model = mag.model.replace('WMM-', 'WMM ');
      const ang = (v: number, _fr: boolean) => `${formatAngleShort(Math.abs(v))} (${Math.abs(toMils(v))} MILS)`;
      // Notes du pied : anglais, puis traduction en italique dessous
      type Para = { en: string; fr: string };
      const foot: Para[] = [
        {
          en: `APPROXIMATE MEAN MAGNETIC DECLINATION ${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}\nFOR CENTER OF SHEET: ${ang(mag.decl, false)} ${eastWest(mag.decl)}`,
          fr: `VALEUR MOYENNE DE LA DÉCLINAISON MAGNÉTIQUE\nAU CENTRE DE LA FEUILLE AU ${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()} : ${ang(mag.decl, true)} ${eastWest(mag.decl, true)}`,
        },
        {
          en: `THE ANNUAL CHANGE FOR MAGNETIC DECLINATION EQUALS ${annTxt(false)} ${ann >= 0 ? 'EASTERLY' : 'WESTERLY'}`,
          fr: `VARIATION ANNUELLE DE LA DÉCLINAISON MAGNÉTIQUE ${annTxt(true)} VERS L'${ann >= 0 ? 'EST' : 'OUEST'}`,
        },
        { en: `VALUE FROM THE ${model} MODEL`, fr: `VALEURS ISSUES DU MODÈLE ${model}` },
      ];
      const footLines: Array<{ s: string; tr: boolean }> = [];
      for (const para of foot) {
        if (lang !== 'fr') for (const l of wrapText(para.en, PT * fs, w)) footLines.push({ s: l, tr: false });
        if (lang !== 'en') for (const l of wrapText(para.fr, PT * fs, w, { italic: true })) footLines.push({ s: l, tr: lang === 'en-fr' });
        footLines.push({ s: '', tr: false });
      }
      footLines.pop();
      const footH = footLines.reduce((a, l) => a + (l.s ? lh : 1.2 * fs), 0);
      let fy = y + h - footH;
      for (const l of footLines) {
        if (!l.s) {
          fy += 1.2 * fs;
          continue;
        }
        p.text(x + w / 2, fy, l.s, PT, { align: 'center', base: 'top', ...(l.tr ? it : {}) });
        fy += lh;
      }

      // Diagramme : angles exagérés pour la lisibilité des noms écrits le long des branches
      const dTop = y + 1 * fs;
      const dBottom = y + h - footH - 4 * fs;
      const len = dBottom - dTop - 2.5 * fs;
      if (len < 15 * fs) return;
      const minGap = 9;
      const truth = [
        { key: 'TN', v: -conv },
        { key: 'MN', v: gm },
      ];
      const disp = new Map<string, number>();
      for (const side of [1, -1]) {
        let prev = 0;
        for (const t of truth.filter((q) => (side > 0 ? q.v >= 0 : q.v < 0)).sort((a, b) => Math.abs(a.v) - Math.abs(b.v))) {
          const a = Math.max(Math.abs(t.v), prev + minGap);
          disp.set(t.key, side * a);
          prev = a;
        }
      }
      const aT = disp.get('TN') ?? 0;
      const aM = disp.get('MN') ?? 0;
      const sinR = Math.max(0, Math.sin(aT * DEG), Math.sin(aM * DEG));
      const sinL = Math.max(0, -Math.sin(aT * DEG), -Math.sin(aM * DEG));
      const fan = (sinR + sinL) * len;
      const baseY = dBottom;
      // Branche GN : prolongement d'une ligne verticale du quadrillage, depuis le filet du cadre
      // (AC annexe B.6), interrompue à 0,5 mm de la valeur du quadrillage et des lettres « GN »
      const ideal = x + w / 2 - fan / 2 + sinL * len;
      const yIn = ctx.sheet.mapTopMm + ctx.sheet.mapHeightMm - 1;
      const [e0, n0] = ctx.sheetMmToProjected(ideal, yIn);
      const E = Math.round(e0 / 1000) * 1000;
      const P1 = ctx.projectedToSheetMm(E, n0);
      const P2 = ctx.projectedToSheetMm(E, n0 - 5000);
      const dx = (P2[0] - P1[0]) / (P2[1] - P1[1]);
      const xAt = (yy: number) => P1[0] + (yy - P1[1]) * dx;
      const baseX = xAt(baseY);
      // Inclinaison de la ligne du quadrillage (degrés, sens horaire depuis la verticale)
      const tilt = Math.atan(-dx) / DEG;
      // Ordonnée du filet du cadre sous la ligne
      const bot = edges.bottom;
      let yNeat = yIn + 1;
      for (let i = 1; i < bot.length; i++) {
        const [ax, ay] = bot[i - 1];
        const [bx, by] = bot[i];
        const xl = xAt(ay);
        if ((ax - xl) * (bx - xl) <= 0 && bx !== ax) {
          yNeat = ay + ((by - ay) * (xl - ax)) / (bx - ax);
          break;
        }
      }
      const gap = 0.5 * fs;
      const labTop = yNeat + 2 * fs - gap;
      const labBot = yNeat + 2 * fs + 7.2 * PT_TO_MM * fs + gap;
      const gnPt = 5.6;
      const gnY = labBot + Math.max(3 * fs, (baseY - labBot) * 0.16);
      const gnH = gnPt * PT_TO_MM * fs * 0.75;
      const cuts: Array<[number, number]> = [
        [labTop, labBot],
        [gnY - gnH - gap, gnY + gap],
      ];
      const lx = xAt(yNeat + 4 * fs);
      if (avoid && lx >= avoid.x0 - gap && lx <= avoid.x1 + gap) cuts.push([avoid.y0 - gap, avoid.y1 + gap]);
      cuts.sort((a, b) => a[0] - b[0]);
      let segTop = yNeat;
      for (const [c0, c1] of cuts) {
        if (c0 > segTop) p.line([[xAt(segTop), segTop], [xAt(c0), c0]], 0.15);
        segTop = Math.max(segTop, c1);
      }
      if (baseY > segTop) p.line([[xAt(segTop), segTop], [baseX, baseY]], 0.15);
      p.text(xAt(gnY), gnY, lang === 'fr' ? 'NQ' : 'GN', gnPt, { align: 'center', base: 'alphabetic', medium: true });
      const tip = (a: number, l: number): MmPt => [baseX + Math.sin((a + tilt) * DEG) * l, baseY - Math.cos((a + tilt) * DEG) * l];
      const tTip = tip(aT, len * 0.92);
      p.line([[baseX, baseY], tTip], 0.15);
      drawStar(p, ...tip(aT, len * 0.92 + 1.3 * fs), 1.3 * fs);
      const mTip = tip(aM, len * 0.97);
      p.line([[baseX, baseY], mTip], 0.15);
      const back = tip(aM, len * 0.97 - 3 * fs);
      const sgn = aM >= 0 ? -1 : 1;
      const perp: MmPt = [Math.cos((aM + tilt) * DEG) * 1.1 * fs * sgn, Math.sin((aM + tilt) * DEG) * 1.1 * fs * sgn];
      p.poly([mTip, back, [back[0] + perp[0], back[1] + perp[1]]], { fill: INK, stroke: INK, lw: 0.1 });
      // Arcs des angles, centrés sur la base
      p.line(arcPts(baseX, baseY, len * 0.16, tilt, aT + tilt), 0.12);
      p.line(arcPts(baseX, baseY, len * 0.22, tilt, aM + tilt), 0.12);

      // Noms le long des branches, lus de bas en haut, du côté gauche de chaque branche
      const prongLabel = (a0: number, en: string, fr: string) => {
        const a = a0 + tilt;
        const parts: Array<{ s: string; o: { italic?: true; medium?: true } }> = [];
        if (lang !== 'fr') parts.push({ s: en, o: { medium: true } });
        if (lang === 'en-fr') parts.push({ s: ' - ', o: { medium: true } });
        if (lang !== 'en') parts.push({ s: fr, o: { medium: true, ...(lang === 'en-fr' ? it : {}) } });
        let pt = 5.4;
        const total = () => parts.reduce((acc, q) => acc + p.w(q.s, pt, q.o), 0);
        while (pt > 4 && total() > len * 0.8) pt -= 0.2;
        const dir: MmPt = [Math.sin(a * DEG), -Math.cos(a * DEG)];
        const nrm: MmPt = [-Math.cos(a * DEG), -Math.sin(a * DEG)];
        let t = len * 0.5 - total() / 2;
        for (const q of parts) {
          const px = baseX + dir[0] * t + nrm[0] * 0.6 * fs;
          const py = baseY + dir[1] * t + nrm[1] * 0.6 * fs;
          p.text(px, py, q.s, pt, { ...q.o, align: 'left', base: 'alphabetic', rot: 90 - a });
          t += p.w(q.s, pt, q.o);
        }
      };
      prongLabel(0, 'GRID NORTH', 'NORD DU QUADRILLAGE');
      prongLabel(aT, 'TRUE NORTH', 'NORD GÉOGRAPHIQUE');
      prongLabel(aM, 'MAGNETIC NORTH', 'NORD MAGNÉTIQUE');

      // Textes de part et d'autre : groupes centrés dans chaque colonne latérale
      const leftEdge = Math.min(baseX, baseX - sinL * len) - 3 * fs;
      const rightEdge = Math.max(baseX, baseX + sinR * len) + 3 * fs;
      const colL = { x0: x, x1: leftEdge };
      const colR = { x0: rightEdge, x1: x + w };
      type Group = Array<{ s: string; u?: string }>;
      const add = gm >= 0;
      const en = {
        conv: [`GRID\nCONVERGENCE\n${ang(conv, false)} ${eastWest(conv)}\nFOR CENTER\nOF SHEET`],
        gm: [`${d.getFullYear()} G-M ANGLE\n(grid magnetic angle)\n${ang(gm, false)} ${eastWest(gm)}`],
        c1: { s: `TO CONVERT A\nMAGNETIC AZIMUTH\nTO A GRID AZIMUTH\n${add ? 'ADD' : 'SUBTRACT'} G-M ANGLE`, u: add ? 'ADD' : 'SUBTRACT' },
        c2: { s: `TO CONVERT A\nGRID AZIMUTH TO A\nMAGNETIC AZIMUTH\n${add ? 'SUBTRACT' : 'ADD'} G-M ANGLE`, u: add ? 'SUBTRACT' : 'ADD' },
      };
      const fr = {
        conv: [`CONVERGENCE\nDU QUADRILLAGE\n${ang(conv, true)} VERS L'${eastWest(conv, true)}\nAU CENTRE\nDE LA FEUILLE`],
        gm: [`DMR ${d.getFullYear()}\n(déclinaison magnétique\nrapportée)\n${ang(gm, true)} ${eastWest(gm, true)}`],
        c1: { s: `POUR CONVERTIR\nL'AZIMUT MAGNÉTIQUE\nEN AZIMUT DU QUADRILLAGE,\n${add ? 'AJOUTER' : 'SOUSTRAIRE'} L'ANGLE DMR`, u: add ? 'AJOUTER' : 'SOUSTRAIRE' },
        c2: { s: `POUR CONVERTIR\nL'AZIMUT DU QUADRILLAGE\nEN AZIMUT MAGNÉTIQUE,\n${add ? 'SOUSTRAIRE' : 'AJOUTER'} L'ANGLE DMR`, u: add ? 'SOUSTRAIRE' : 'AJOUTER' },
      };
      const drawGroup = (col: { x0: number; x1: number }, items: Group, top: number, italic: boolean): number => {
        const cw = col.x1 - col.x0;
        const cx = (col.x0 + col.x1) / 2;
        const o = italic ? it : {};
        let gy = top;
        for (const item of items) {
          for (const l of wrapText(item.s, PT * fs, cw, o)) {
            p.text(cx, gy, l, PT, { align: 'center', base: 'top', ...o });
            // Mot souligné (ADD / SUBTRACT)
            const k = item.u ? l.indexOf(item.u) : -1;
            if (item.u && k >= 0) {
              const lw0 = p.w(l, PT, o);
              const ux = cx - lw0 / 2 + p.w(l.slice(0, k), PT, o);
              const uy = gy + PT * PT_TO_MM * fs + 0.15 * fs;
              p.line([[ux, uy], [ux + p.w(item.u, PT, o), uy]], 0.1);
            }
            gy += lh;
          }
          gy += 1.6 * fs;
        }
        return gy;
      };
      const H = dBottom - dTop;
      const slots = [dTop + H * 0.18, dTop + H * 0.42, dTop + H * 0.64];
      const column = (col: { x0: number; x1: number }, t: typeof en, italic: boolean, groups: Array<'conv' | 'gm' | 'conv-only' | 'rules'>) => {
        let prev = dTop;
        groups.forEach((g, i) => {
          const top = Math.max(prev, slots[Math.min(i, slots.length - 1)]);
          if (g === 'conv' || g === 'conv-only') prev = drawGroup(col, t.conv.map((s) => ({ s })), top, italic);
          else if (g === 'gm') prev = drawGroup(col, t.gm.map((s) => ({ s })), top, italic);
          else prev = drawGroup(col, [t.c1, t.c2], top, italic);
        });
      };
      if (lang === 'en-fr') {
        column(colL, en, false, ['conv', 'gm', 'rules']);
        column(colR, fr, true, ['conv', 'gm', 'rules']);
      } else {
        const t = lang === 'fr' ? fr : en;
        // Une seule langue (AC B.6) : convergence d'un côté, angle G-M et règles de l'autre
        column(colR, t, false, ['conv-only']);
        column(colL, t, false, ['gm', 'rules']);
      }
    },
  };
}

function drawStar(p: Painter, cx: number, cy: number, r: number): void {
  const pts: MmPt[] = [];
  for (let i = 0; i < 10; i++) {
    const a = (i * Math.PI) / 5 - Math.PI / 2;
    const rr = i % 2 === 0 ? r : r * 0.42;
    pts.push([cx + Math.cos(a) * rr, cy + Math.sin(a) * rr]);
  }
  p.poly(pts, { fill: INK, stroke: INK, lw: 0.05 });
}

// ----- Référence de carroyage (encadré NGA) -------------------------------------

function parseMgrs(s: string): { gzd: string; sq: string; e: string; n: string } | null {
  const m = /^(\d{1,2}[C-X])([A-Z]{2})(\d*)$/.exec(s.replace(/\s+/g, ''));
  if (!m) return null;
  const digits = m[3];
  const half = digits.length / 2;
  return { gzd: m[1], sq: m[2], e: digits.slice(0, half), n: digits.slice(half) };
}

function makeGridRefBlock(p: Painter, ctx: MarginaliaContext): MarginBlock | null {
  if (!ctx.projection.isUtm) return null;
  const fs = p.fs;
  const { sheet, config: cfg } = ctx;
  const precision = cfg.scaleDenominator <= 15000 ? 4 : 3;
  const L = sheet.mapLeftMm;
  const T = sheet.mapTopMm;
  const W = sheet.mapWidthMm;
  const H = sheet.mapHeightMm;
  const center = ctx.sheetMmToLonLat(L + W / 2, T + H / 2);
  if (!center) return null;
  let sample: ReturnType<typeof parseMgrs> = null;
  try {
    sample = parseMgrs(toMgrs(center, precision));
  } catch {
    sample = null;
  }
  if (!sample) return null;
  const smp = sample;

  // Limites de carrés de 100 km traversant le cadre et lettres de chaque sous-cellule
  const cornersEN = [
    ctx.sheetMmToProjected(L, T),
    ctx.sheetMmToProjected(L + W, T),
    ctx.sheetMmToProjected(L, T + H),
    ctx.sheetMmToProjected(L + W, T + H),
  ];
  const eMin = Math.min(...cornersEN.map((c) => c[0]));
  const eMax = Math.max(...cornersEN.map((c) => c[0]));
  const nMin = Math.min(...cornersEN.map((c) => c[1]));
  const nMax = Math.max(...cornersEN.map((c) => c[1]));
  const eLines: number[] = [];
  const nLines: number[] = [];
  for (let v = Math.ceil(eMin / 100000) * 100000; v < eMax; v += 100000) eLines.push(v);
  for (let v = Math.ceil(nMin / 100000) * 100000; v < nMax; v += 100000) nLines.push(v);
  const eCuts = [eMin, ...eLines, eMax];
  const nCuts = [nMax, ...[...nLines].reverse(), nMin];
  const cells: Array<{ c: number; r: number; sq: string }> = [];
  for (let r = 0; r < nCuts.length - 1; r++) {
    for (let c = 0; c < eCuts.length - 1; c++) {
      const xm = L + (((eCuts[c] + eCuts[c + 1]) / 2 - eMin) / (eMax - eMin)) * W;
      const ym = T + ((nMax - (nCuts[r] + nCuts[r + 1]) / 2) / (nMax - nMin)) * H;
      const ll = ctx.sheetMmToLonLat(xm, ym);
      let sq = '';
      try {
        sq = ll ? (parseMgrs(toMgrs(ll, 0))?.sq ?? '') : '';
      } catch {
        sq = '';
      }
      cells.push({ c, r, sq });
    }
  }

  const unit = precision === 4 ? '10 M' : '100 M';
  return {
    id: 'gridref',
    dropRank: 4,
    width: 80 * fs,
    draw: (x, y, w, h) => {
      p.rect(x, y, w, h, { stroke: INK, lw: 0.3 });
      // Cellules d'exemple à gauche (au plus 50 mm : le reste au mode opératoire)
      const lw = Math.min(w * 0.4, 50 * fs);
      p.line([[x + lw, y], [x + lw, y + h]], 0.3);
      const h1 = h * 0.44;
      const h2 = h * 0.34;
      p.line([[x, y + h1], [x + lw, y + h1]], 0.2);
      p.line([[x, y + h1 + h2], [x + lw, y + h1 + h2]], 0.2);
      const titleStyle = { bold: true, align: 'center' as const, base: 'top' as const };
      // Boîte traduite (annexe A « Grid Reference Box Graphic (Translated) ») : titres « EN / FR »
      const gr = (en: string, fr: string): string => {
        const sub = trSub(ctx, fr);
        return sub ? `${en} / ${sub}` : tr(ctx, en, fr);
      };
      /** Titre de cellule centré, sur deux lignes au besoin ; renvoie l'ordonnée sous le titre. */
      const cellTitle = (ty: number, txt: string): number => {
        const lines = wrapText(txt, 4.2 * fs, lw - 2 * fs, { bold: true });
        lines.forEach((l, i) => p.text(x + lw / 2, ty + i * (4.2 * PT_TO_MM * fs + 0.4 * fs), l, 4.2, titleStyle));
        return ty + lines.length * (4.2 * PT_TO_MM * fs + 0.4 * fs);
      };

      // 1. Exemple de carré de 1 000 m
      const sqTop = cellTitle(y + 0.9 * fs, gr('SAMPLE 1,000 METER SQUARE', 'EXEMPLE DE CARRÉ DE 1 000 M')) + 2 * fs;
      const sqSize = Math.max(4 * fs, Math.min(lw * 0.5, y + h1 - sqTop - 4.4 * fs));
      const sqX = x + (lw - sqSize) / 2 - 1.5 * fs;
      const ext = 1.4 * fs;
      p.line([[sqX - ext, sqTop], [sqX + sqSize + ext, sqTop]], 0.2);
      p.line([[sqX - ext, sqTop + sqSize], [sqX + sqSize + ext, sqTop + sqSize]], 0.2);
      p.line([[sqX, sqTop - ext], [sqX, sqTop + sqSize + ext]], 0.2);
      p.line([[sqX + sqSize, sqTop - ext], [sqX + sqSize, sqTop + sqSize + ext]], 0.2);
      const e2 = parseInt(smp.e.slice(0, 2), 10);
      const n2 = parseInt(smp.n.slice(0, 2), 10);
      const fx = parseInt(smp.e.slice(2) || '5', 10) / 10 ** Math.max(1, smp.e.length - 2);
      const fy = parseInt(smp.n.slice(2) || '5', 10) / 10 ** Math.max(1, smp.n.length - 2);
      const ptx = sqX + fx * sqSize;
      const pty = sqTop + sqSize - fy * sqSize;
      p.text(ptx, pty, '×', 6, { align: 'center', base: 'middle', bold: true });
      p.text(ptx + 1.4 * fs, pty - 0.6 * fs, 'Point', 4.4, { base: 'bottom', italic: true });
      const two = (v: number) => String(((v % 100) + 100) % 100).padStart(2, '0');
      p.text(sqX, sqTop + sqSize + ext + 0.4 * fs, two(e2), 5, { align: 'center', base: 'top' });
      p.text(sqX + sqSize, sqTop + sqSize + ext + 0.4 * fs, two(e2 + 1), 5, { align: 'center', base: 'top' });
      p.text(sqX + sqSize + ext + 0.6 * fs, sqTop + sqSize, two(n2), 5, { base: 'middle' });
      p.text(sqX + sqSize + ext + 0.6 * fs, sqTop, two(n2 + 1), 5, { base: 'middle' });

      // 2. Identification des carrés de 100 000 m
      const y2 = y + h1;
      const by = cellTitle(y2 + 0.9 * fs, gr('100,000 M SQUARE IDENTIFICATION', 'IDENTIFICATION DU CARRÉ DE 100 000 M')) + 0.8 * fs;
      const boxW = lw * 0.62;
      const boxH = Math.max(3 * fs, y2 + h2 - by - 3 * fs);
      const bx = x + (lw - boxW) / 2;
      const cxOf = (e: number) => bx + ((e - eMin) / (eMax - eMin)) * boxW;
      const cyOf = (n: number) => by + ((nMax - n) / (nMax - nMin)) * boxH;
      for (const ev of eLines) {
        const lx = cxOf(ev);
        p.line([[lx, by], [lx, by + boxH]], 0.3);
        const { prefix, main } = gridKmParts(ev);
        p.text(lx, by + boxH + 0.4 * fs, main, 5, { align: 'left', base: 'top' });
        p.text(lx - 0.2 * fs, by + boxH + 0.1 * fs, prefix, 3.8, { align: 'right', base: 'top' });
      }
      for (const nv of nLines) {
        const ly = cyOf(nv);
        p.line([[bx, ly], [bx + boxW, ly]], 0.3);
        const { prefix, main } = gridKmParts(nv);
        // Notation NGA : centaines de km en exposant, chiffres principaux en gros (ex. ⁵³00)
        const preX = bx + boxW + 0.6 * fs;
        p.text(preX, ly - 0.8 * fs, prefix, 3.8, { base: 'middle' });
        p.text(preX + p.w(prefix, 3.8) + 0.15 * fs, ly, main, 5, { base: 'middle' });
      }
      for (const cell of cells) {
        const cx0 = cxOf(eCuts[cell.c]);
        const cx1 = cxOf(eCuts[cell.c + 1]);
        const cy0 = cyOf(nCuts[cell.r]);
        const cy1 = cyOf(nCuts[cell.r + 1]);
        if (cx1 - cx0 < 3 * fs || cy1 - cy0 < 2.5 * fs) continue;
        p.text((cx0 + cx1) / 2, (cy0 + cy1) / 2, cell.sq, 7.5, { align: 'center', base: 'middle', bold: true });
      }

      // 3. Désignation de la zone
      const y3 = y + h1 + h2;
      const h3 = h - h1 - h2;
      cellTitle(y3 + 0.9 * fs, gr('GRID ZONE DESIGNATION', 'DÉSIGNATION DE LA ZONE'));
      p.text(x + lw / 2, y3 + h3 / 2 + 1.6 * fs, smp.gzd, 8.5, { align: 'center', base: 'middle', bold: true });

      // Colonne droite : mode opératoire. En habillage bilingue et assez large, anglais et
      // français dans deux colonnes séparées (feuilles MGCP bilingues), sinon l'un sous l'autre.
      const rx = x + lw + 2 * fs;
      const rw = w - lw - 4 * fs;
      const split = ctx.config.milLanguage === 'en-fr' && rw >= 70 * fs;
      const colW = split ? (rw - 4 * fs) / 2 : rw;
      const frX = rx + colW + 4 * fs;
      const lh = 4.6 * PT_TO_MM * fs + 0.5 * fs;
      let cy = y + 0.9 * fs;
      const titleEn = `TO GIVE A STANDARD REFERENCE ON THIS SHEET TO NEAREST ${unit === '10 M' ? '10' : '100'} METERS`;
      const titleFr = `RÉFÉRENCE À ${unit === '10 M' ? '10' : '100'} MÈTRES`;
      const titleBlock = (tx: number, txt: string, ty: number, o: { bold?: true; medium?: true; italic?: true }): number => {
        for (const l of wrapText(txt, 5 * fs, colW, o)) {
          p.text(tx + colW / 2, ty, l, 5, { align: 'center', base: 'top', ...o });
          ty += 5 * PT_TO_MM * fs + 0.4 * fs;
        }
        return ty;
      };
      if (split) {
        cy = Math.max(titleBlock(rx, titleEn, cy, { bold: true }), titleBlock(frX, titleFr, cy, { medium: true, ...trIt(ctx) }));
        p.line([[rx + colW + 2 * fs, y], [rx + colW + 2 * fs, y + h]], 0.2);
      } else {
        cy = titleBlock(rx, tr(ctx, titleEn, `RÉFÉRENCE À ${unit}`), cy, { bold: true });
      }
      p.line([[rx, cy], [rx + rw, cy]], 0.15);
      cy += 1 * fs;
      /** Paragraphe dans une colonne ; renvoie l'ordonnée sous le texte. */
      const para = (tx: number, txt: string, ty: number, o: { light?: true; italic?: true }, indent: number): number => {
        for (const l of wrapText(txt, 4.6 * fs, colW - indent, o)) {
          p.text(tx + indent, ty, l, 4.6, { base: 'top', ...o });
          ty += lh;
        }
        return ty;
      };
      // Consigne en anglais, puis sa traduction en maigre (à côté, ou dessous)
      const write = (en: string, fr: string, num?: string) => {
        const indent = num ? 2.6 * fs : 0;
        if (split) {
          if (num) {
            p.text(rx, cy, num, 4.6, { base: 'top' });
            p.text(frX, cy, num, 4.6, { base: 'top', light: true, ...trIt(ctx) });
          }
          cy = Math.max(para(rx, en, cy, {}, indent), para(frX, fr, cy, { light: true, ...trIt(ctx) }, indent));
          return;
        }
        if (num) p.text(rx, cy, num, 4.6, { base: 'top' });
        for (const t of langTexts(ctx, en, fr)) cy = para(rx, t.s, cy, t.translated ? { light: true, ...trIt(ctx) } : {}, indent);
      };
      const example = (s: string) => {
        if (split) {
          p.text(rx + colW / 2, cy + 0.2 * fs, `Example: ${s}`, 5.2, { align: 'center', base: 'top', bold: true });
          p.text(frX + colW / 2, cy + 0.2 * fs, `Exemple : ${s}`, 5.2, { align: 'center', base: 'top', medium: true, ...trIt(ctx) });
        } else {
          p.text(rx + rw / 2, cy + 0.2 * fs, `${tr(ctx, 'Example', 'Exemple')}${trSub(ctx, ' / Exemple') ?? ''} : ${s}`.replace(' : ', tr(ctx, ': ', ' : ')), 5.2, { align: 'center', base: 'top', bold: true });
        }
        cy += 5.2 * PT_TO_MM * fs + 1.2 * fs;
      };
      const rule = () => {
        p.line([[rx, cy], [rx + rw, cy]], 0.2);
        cy += 1 * fs;
      };
      const tenths = precision === 4 ? 'centièmes' : 'dixièmes';
      const tenthsEn = precision === 4 ? 'hundredths' : 'tenths';
      write(
        `Read large numbers labeling the VERTICAL grid line left of point and estimate ${tenthsEn} from grid line to point.`,
        `Lire le nombre principal de la ligne VERTICALE à gauche du point et estimer les ${tenths} jusqu’au point.`,
        '1.',
      );
      write(
        `Read large numbers labeling the HORIZONTAL grid line below point and estimate ${tenthsEn} from grid line to point.`,
        `Lire le nombre principal de la ligne HORIZONTALE au-dessous du point et estimer les ${tenths} jusqu’au point.`,
        '2.',
      );
      example(`${smp.e}${smp.n}`);
      rule();
      write(
        'If reporting beyond the 100,000 m square, prefix the 100,000 m square identification.',
        'Au-delà d’une limite de carré de 100 000 m, préfixer l’identification du carré dans lequel se trouve le point.',
      );
      example(`${smp.sq}${smp.e}${smp.n}`);
      rule();
      write('If reporting beyond the grid zone, prefix the grid zone designation.', 'Hors de la zone de désignation, préfixer la désignation de zone.');
      example(`${smp.gzd}${smp.sq}${smp.e}${smp.n}`);
    },
  };
}

// ----- Guide des pentes (façon NGA) ---------------------------------------------

/** Hauteur réservée au rappel du système géodésique sous le guide des pentes. */
function datumNoteHeight(fs: number): number {
  return S(20) * PT_TO_MM * fs + 2.4 * fs;
}

/**
 * Rappel du système géodésique horizontal (DTM50 § 3.3.1.2) : en gros caractères brun-rouge,
 * en bas à droite, sous le guide des pentes.
 */
function drawDatumNote(p: Painter, x: number, bottom: number, w: number): void {
  const fs = p.fs;
  // Annexe A « Horizontal Datum Banner (Abbreviation) » : « WGS 84 », 20 pt gras, brun-rouge
  void fs;
  p.text(x + w / 2, bottom, 'WGS 84', S(20), { bold: true, align: 'center', base: 'bottom', color: DK_BROWN });
}

/**
 * Guide des pentes (DTM50 § 3.3.5) : 11 lignes de 5 % (2,9°) à 15 % (8,5°) et 6 verticales
 * couvrant 6 courbes (5 équidistances), calculé d'après l'échelle et l'équidistance.
 */
/**
 * `centered` (bande haute) : guide symétrique centré, comme l’AC annexe B.2 : titre
 * « SLOPE GUIDE - GUIDE DES PENTES » sur une ligne, pourcentages à gauche et degrés à droite de
 * chaque ligne, légendes AB / AC traduites.
 */
function makeSlopeBlock(p: Painter, ctx: MarginaliaContext, withDatum: boolean, centered = false): MarginBlock | null {
  const cfg = ctx.config;
  if (!(cfg.milContourInterval > 0)) return null;
  const fs = p.fs;
  const CI = cfg.milContourInterval;
  const scale = cfg.scaleDenominator;
  /** Écart papier (mm) entre deux courbes maîtresses (5 équidistances) pour une pente en %. */
  const widthAC = (pct: number) => ((5 * CI) / (pct / 100) / scale) * 1000;
  const rows = [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
  const graphW = widthAC(rows[0]);
  const tooWide = graphW > 90 * fs;
  const width = Math.max(40 * fs, tooWide ? 40 * fs : graphW + 14 * fs);
  const lang = cfg.milLanguage;
  const it = trIt(ctx);

  const drawCenteredSlope = (x: number, y: number, w: number, h: number) => {
    // Titre sur une ligne : anglais, tiret, traduction en italique
    const tPt = S(9);
    const enT = lang === 'fr' ? 'GUIDE DES PENTES' : 'SLOPE GUIDE';
    const frT = lang === 'en-fr' ? 'GUIDE DES PENTES' : '';
    const sep = frT ? ' - ' : '';
    const wEn = p.w(enT + sep, tPt, { medium: true });
    const tx0 = x + (w - wEn - (frT ? p.w(frT, tPt, { medium: true, ...it }) : 0)) / 2;
    p.text(tx0, y, enT + sep, tPt, { medium: true, base: 'top' });
    if (frT) p.text(tx0 + wEn, y, frT, tPt, { medium: true, base: 'top', ...it });
    let cy = y + tPt * PT_TO_MM * fs + 2.2 * fs;
    // Têtes de colonnes : pourcentage à gauche, degré à droite (anglais puis traduction)
    const hPt = 4.8;
    const hl = hPt * PT_TO_MM * fs + 0.4 * fs;
    const cx = x + w / 2;
    const half = Math.min(graphW / 2 + 4 * fs, w / 2 - 1 * fs);
    const heads: Array<[string, string]> = [
      [lang === 'fr' ? 'POURCENTAGE' : 'PERCENTAGE', lang === 'en-fr' ? 'POURCENTAGE' : ''],
      [lang === 'fr' ? 'DEGRÉ' : 'DEGREE', lang === 'en-fr' ? 'DEGRÉ' : ''],
    ];
    heads.forEach(([a, b], i) => {
      const hx = i === 0 ? cx - half : cx + half;
      const align = i === 0 ? 'left' : 'right';
      p.text(hx, cy, a, hPt, { align, base: 'top' });
      if (b) p.text(hx, cy + hl, b, hPt, { align, base: 'top', ...it });
    });
    cy += hl * (lang === 'en-fr' ? 2 : 1) + 1.6 * fs;
    // Légendes AB / AC sous le guide
    const caps: Array<[string, string]> = [
      ['AB-HORIZONTAL DISTANCE BETWEEN CONTOURS', 'AB-DISTANCE HORIZONTALE ENTRE LES COURBES'],
      ['AC-HORIZONTAL DISTANCE BETWEEN INDEX CONTOURS', 'AC-DISTANCE HORIZONTALE ENTRE COURBES MAÎTRESSES'],
    ];
    const capLines: Array<{ s: string; tr: boolean }> = [];
    for (const [a, b] of caps) {
      if (lang !== 'fr') capLines.push({ s: a, tr: false });
      if (lang !== 'en') capLines.push({ s: b, tr: lang === 'en-fr' });
    }
    const cPt = 4;
    const cl = cPt * PT_TO_MM * fs + 0.35 * fs;
    let capY = y + h - capLines.length * cl;
    for (const c of capLines) {
      p.text(cx, capY, truncateToWidth(c.s, cPt * fs, w, c.tr ? { italic: true } : {}), cPt, { align: 'center', base: 'top', ...(c.tr ? it : {}) });
      capY += cl;
    }
    const yb = y + h - capLines.length * cl - 5.2 * fs;
    if (tooWide || yb - cy < 8 * fs) {
      p.text(cx, cy + 2 * fs, tr(ctx, 'Not representable at this scale', 'Non représentable à cette échelle'), 4.6, { align: 'center', base: 'top', italic: true });
      return;
    }
    const rowY = (i: number) => yb - (i * (yb - cy)) / (rows.length - 1);
    const xL = (i: number) => cx - widthAC(rows[i]) / 2;
    const xR = (i: number) => cx + widthAC(rows[i]) / 2;
    const dec = (v: number) => (lang === 'fr' ? v.toFixed(1).replace('.', ',') : v.toFixed(1));
    rows.forEach((pct, i) => {
      const ry = rowY(i);
      p.line([[xL(i), ry], [xR(i), ry]], 0.12);
      p.text(xL(i) - 0.8 * fs, ry - 0.3 * fs, `${pct}%`, 4.2, { align: 'right', base: 'bottom' });
      p.text(xR(i) + 0.8 * fs, ry - 0.3 * fs, `${dec(Math.atan(pct / 100) / DEG)}°`, 4.2, { base: 'bottom' });
    });
    // Bords (courbes AC) et divisions intérieures en cinquièmes
    for (let k = 0; k <= 5; k++) {
      p.line(rows.map((pct, i) => [xL(i) + (widthAC(pct) * k) / 5, rowY(i)] as MmPt), k === 0 || k === 5 ? 0.2 : 0.12);
    }
    // Repères A, B, C au pied, en tirets
    const y0 = rowY(0);
    const marks: Array<[string, number]> = [
      ['A', xL(0)],
      ['B', xL(0) + graphW / 5],
      ['C', xR(0)],
    ];
    for (const [lab, mx] of marks) {
      p.line([[mx, y0 + 0.4 * fs], [mx, y0 + 2.4 * fs]], 0.12, INK, [0.6, 0.4]);
      p.text(mx, y0 + 2.8 * fs, lab, 4.4, { align: 'center', base: 'top' });
    }
  };

  return {
    id: 'slope',
    dropRank: 6,
    width,
    draw: (x, y, w, h) => {
      if (withDatum) {
        drawDatumNote(p, x, y + h, w);
        h -= datumNoteHeight(fs);
      }
      // Hauteur du guide bornée (AC annexe B.8) : la bande haute ne l'étire pas
      h = Math.min(h, 80 * fs);
      if (centered) {
        drawCenteredSlope(x, y, w, h);
        return;
      }
      let cy = blockTitle(p, x, y, w, tr(ctx, 'SLOPE GUIDE', 'GUIDE DES PENTES'), trSub(ctx, 'GUIDE DES PENTES'), !!ctx.config.milTranslatedItalic);
      p.text(x + 1 * fs, cy, tr(ctx, 'PERCENTAGE', 'POURCENTAGE'), 3.8, { base: 'top' });
      p.text(x + w - 1 * fs, cy, tr(ctx, 'DEGREE', 'DEGRÉ'), 3.8, { base: 'top', align: 'right' });
      cy += 3.8 * PT_TO_MM * fs + 1.6 * fs;
      const gx = x + 7 * fs;
      const yb = y + h - 7.6 * fs;
      if (tooWide || yb - cy < 8 * fs) {
        p.text(x + w / 2, cy + 2 * fs, tr(ctx, 'Not representable at this scale', 'Non représentable à cette échelle'), 4.6, { align: 'center', base: 'top', italic: true });
        return;
      }
      const rowY = (i: number) => yb - (i * (yb - cy)) / (rows.length - 1);
      rows.forEach((pct, i) => {
        const ry = rowY(i);
        const wr = widthAC(pct);
        p.line([[gx, ry], [gx + wr, ry]], 0.15);
        p.text(gx - 1 * fs, ry, `${pct}%`, 4.2, { align: 'right', base: 'middle' });
        const deg = Math.atan(pct / 100) / DEG;
        p.text(gx + graphW + 1 * fs, ry, `${deg.toFixed(1).replace('.', ',')}°`, 4.2, { base: 'middle' });
      });
      p.line([[gx, rowY(0)], [gx, rowY(rows.length - 1)]], 0.2);
      for (let k = 1; k <= 5; k++) {
        p.line(rows.map((pct, i) => [gx + (widthAC(pct) * k) / 5, rowY(i)] as MmPt), k === 5 ? 0.22 : 0.12);
      }
      const lblY = yb + 0.7 * fs;
      p.text(gx, lblY, 'A', 4.4, { align: 'center', base: 'top', bold: true });
      p.text(gx + graphW / 5, lblY, 'B', 4.4, { align: 'center', base: 'top', bold: true });
      p.text(gx + graphW, lblY, 'C', 4.4, { align: 'center', base: 'top', bold: true });
      p.text(x, y + h - 2.6 * fs, tr(ctx, 'AB-HORIZONTAL DISTANCE BETWEEN CONTOURS', 'AB : écart horizontal entre deux courbes'), 3.8, { base: 'bottom' });
      p.text(x, y + h, tr(ctx, 'AC-HORIZONTAL DISTANCE BETWEEN INDEX CONTOURS', 'AC : écart horizontal entre deux courbes maîtresses'), 3.8, { base: 'bottom' });
    },
  };
}

// ----- Guide des altitudes ------------------------------------------------------

function niceStep(raw: number): number {
  const pow = 10 ** Math.floor(Math.log10(Math.max(1e-6, raw)));
  for (const m of [1, 2, 2.5, 5, 10]) if (raw <= m * pow) return m * pow;
  return 10 * pow;
}

/** Segments d'isoligne (marching squares) chaînés en polylignes. */
function contourPolylines(
  values: Float32Array,
  cols: number,
  rows: number,
  t: number,
  at: (i: number, j: number) => MmPt,
): MmPt[][] {
  const v = (i: number, j: number) => values[j * cols + i];
  const lerp = (p0: MmPt, p1: MmPt, a: number, b: number): MmPt => {
    const k = a === b ? 0.5 : (t - a) / (b - a);
    return [p0[0] + (p1[0] - p0[0]) * k, p0[1] + (p1[1] - p0[1]) * k];
  };
  const segs: Array<[MmPt, MmPt]> = [];
  for (let j = 0; j < rows - 1; j++) {
    for (let i = 0; i < cols - 1; i++) {
      const a = v(i, j);
      const b = v(i + 1, j);
      const c = v(i + 1, j + 1);
      const d = v(i, j + 1);
      if (Number.isNaN(a) || Number.isNaN(b) || Number.isNaN(c) || Number.isNaN(d)) continue;
      const idx = (a >= t ? 8 : 0) | (b >= t ? 4 : 0) | (c >= t ? 2 : 0) | (d >= t ? 1 : 0);
      if (idx === 0 || idx === 15) continue;
      const pa = at(i, j);
      const pb = at(i + 1, j);
      const pc = at(i + 1, j + 1);
      const pd = at(i, j + 1);
      const top = () => lerp(pa, pb, a, b);
      const right = () => lerp(pb, pc, b, c);
      const bottom = () => lerp(pd, pc, d, c);
      const left = () => lerp(pa, pd, a, d);
      switch (idx) {
        case 1: case 14: segs.push([left(), bottom()]); break;
        case 2: case 13: segs.push([bottom(), right()]); break;
        case 3: case 12: segs.push([left(), right()]); break;
        case 4: case 11: segs.push([top(), right()]); break;
        case 6: case 9: segs.push([top(), bottom()]); break;
        case 7: case 8: segs.push([left(), top()]); break;
        case 5: segs.push([left(), top()], [bottom(), right()]); break;
        case 10: segs.push([top(), right()], [left(), bottom()]); break;
      }
    }
  }
  // Chaînage des segments par extrémités communes
  const key = (q: MmPt) => `${q[0].toFixed(3)},${q[1].toFixed(3)}`;
  const byEnd = new Map<string, number[]>();
  segs.forEach((s, k) => {
    for (const q of s) {
      const kk = key(q);
      const arr = byEnd.get(kk);
      if (arr) arr.push(k);
      else byEnd.set(kk, [k]);
    }
  });
  const used = new Uint8Array(segs.length);
  const lines: MmPt[][] = [];
  for (let k = 0; k < segs.length; k++) {
    if (used[k]) continue;
    used[k] = 1;
    const line: MmPt[] = [segs[k][0], segs[k][1]];
    for (const dir of [1, -1]) {
      for (;;) {
        const endPt = dir === 1 ? line[line.length - 1] : line[0];
        const next = (byEnd.get(key(endPt)) ?? []).find((n) => !used[n]);
        if (next === undefined) break;
        used[next] = 1;
        const s = segs[next];
        const other = key(s[0]) === key(endPt) ? s[1] : s[0];
        if (dir === 1) line.push(other);
        else line.unshift(other);
      }
    }
    lines.push(line);
  }
  return lines;
}

function miniBox(ctx: MarginaliaContext, x: number, y: number, w: number, h: number): { bx: number; by: number; bw: number; bh: number } {
  const aspect = ctx.sheet.mapWidthMm / ctx.sheet.mapHeightMm;
  let bw = w;
  let bh = bw / aspect;
  if (bh > h) {
    bh = h;
    bw = bh * aspect;
  }
  return { bx: x + (w - bw) / 2, by: y, bw, bh };
}

/** Indicateur d'actualisation : libellé et trois points dont l'un s'allume à tour de rôle. */
const LOADING_DOT_IDLE = '#c4c4c4';

function drawLoadingIndicator(p: Painter, cx: number, cy: number, label: string, phase: number): void {
  const fs = p.fs;
  p.text(cx, cy - 1.2 * fs, label, 4.6, { align: 'center', base: 'bottom', italic: true, color: INK_SOFT });
  const active = ((phase % 3) + 3) % 3;
  for (let i = 0; i < 3; i++) {
    p.circle(cx + (i - 1) * 2.2 * fs, cy + 0.9 * fs, 0.55 * fs, { fill: i === active ? INK : LOADING_DOT_IDLE, blink: i });
  }
}

function makeElevationBlock(p: Painter, ctx: MarginaliaContext): MarginBlock {
  const fs = p.fs;
  const { sheet } = ctx;
  return {
    id: 'elevation',
    dropRank: 5,
    width: 54 * fs,
    draw: (x, y, w, h) => {
      const cy = blockTitle(p, x, y, w, tr(ctx, 'ELEVATION GUIDE', 'GUIDE DES ALTITUDES'), trSub(ctx, 'GUIDE DES ALTITUDES'), !!ctx.config.milTranslatedItalic);
      // Index des teintes à gauche du schéma (DTM50 § 3.3.6.3.2.3)
      const idxW = 11 * fs;
      const { bx, by, bw, bh } = miniBox(ctx, x + idxW + 4.6 * fs, cy, w - idxW - 5.6 * fs, h - (cy - y) - 3.6 * fs);
      const g = ctx.data?.elevation ?? null;
      if (!g) {
        p.rect(bx, by, bw, bh, { stroke: INK, lw: 0.25 });
        if (ctx.data && !ctx.data.loading?.elevation) {
          p.text(bx + bw / 2, by + bh / 2, tr(ctx, 'Elevation data unavailable', 'Altitudes indisponibles'), 4.6, { align: 'center', base: 'middle', italic: true, color: INK_SOFT });
        } else {
          drawLoadingIndicator(p, bx + bw / 2, by + bh / 2, 'Actualisation', ctx.loadingPhase ?? 0);
        }
        return;
      }

      // Classes haut / moyen / bas (seuils arrondis aux tertiles)
      const sorted = Array.from(g.values).filter((v) => !Number.isNaN(v) && v > 0).sort((a, b) => a - b);
      const q = (f: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(f * sorted.length))] : 0);
      const step = niceStep(Math.max(1, (g.max - Math.max(0, g.min)) / 12));
      let t1 = Math.round(q(1 / 3) / step) * step;
      let t2 = Math.round(q(2 / 3) / step) * step;
      if (t2 <= t1) t2 = t1 + step;
      if (t1 <= 0) t1 = step;
      // Relief insignifiant (< 100 m) : ni teintes ni index, seulement points cotés et réseau
      // hydrographique (DTM50 § 3.3.6.3.4)
      const flat = g.max - Math.max(0, g.min) < 100;
      // Altitude nulle ou négative : l'eau vient des surfaces du Plan IGN ; à défaut seulement, du
      // MNT (un polder sous le niveau de la mer n'est pas en eau).
      const waterFromDem = !ctx.data?.hydro;
      const cls = (v: number) => (Number.isNaN(v) ? -1 : v <= 0 && waterFromDem ? 3 : flat ? 2 : v >= t2 ? 0 : v >= t1 ? 1 : 2);
      const fills = ['#9a9a9a', '#d4d4d4', '#ffffff', '#9fc4e6'];
      const cw = bw / g.cols;
      const ch = bh / g.rows;
      for (let j = 0; j < g.rows; j++) {
        let i = 0;
        while (i < g.cols) {
          const k = cls(g.values[j * g.cols + i]);
          let i2 = i + 1;
          while (i2 < g.cols && cls(g.values[j * g.cols + i2]) === k) i2++;
          if (k === 0 || k === 1 || k === 3) {
            p.rect(bx + i * cw, by + j * ch, (i2 - i) * cw + 0.02, ch + 0.02, { fill: fills[k], lw: 0 });
          }
          i = i2;
        }
      }
      const at = (i: number, j: number): MmPt => [bx + (i + 0.5) * cw, by + (j + 0.5) * ch];
      if (!flat) {
        for (const t of [t1, t2]) {
          for (const line of contourPolylines(g.values, g.cols, g.rows, t, at)) {
            if (line.length > 1) p.line(line, 0.18);
          }
        }
      }
      // Hydrographie (au moins celle du schéma des limites, DTM50 § 3.3.6.3.1)
      drawHydro(
        p,
        ctx,
        (lon, lat) => {
          const q = ctx.lonLatToSheetMm(lon, lat);
          return q ? [bx + ((q[0] - sheet.mapLeftMm) / sheet.mapWidthMm) * bw, by + ((q[1] - sheet.mapTopMm) / sheet.mapHeightMm) * bh] : null;
        },
        { bx, by, bw, bh },
        2.5,
      );

      // Quadrillage kilométrique de 10 km (UTM), incliné le cas échéant
      if (ctx.projection.isUtm) {
        const cEN = [
          ctx.sheetMmToProjected(sheet.mapLeftMm, sheet.mapTopMm),
          ctx.sheetMmToProjected(sheet.mapLeftMm + sheet.mapWidthMm, sheet.mapTopMm),
          ctx.sheetMmToProjected(sheet.mapLeftMm, sheet.mapTopMm + sheet.mapHeightMm),
          ctx.sheetMmToProjected(sheet.mapLeftMm + sheet.mapWidthMm, sheet.mapTopMm + sheet.mapHeightMm),
        ];
        const eMin = Math.min(...cEN.map((c) => c[0]));
        const eMax = Math.max(...cEN.map((c) => c[0]));
        const nMin = Math.min(...cEN.map((c) => c[1]));
        const nMax = Math.max(...cEN.map((c) => c[1]));
        const gstep = eMax - eMin > 60000 ? 20000 : 10000;
        const toBox = (e: number, n: number): MmPt => {
          const q = ctx.projectedToSheetMm(e, n);
          return [bx + ((q[0] - sheet.mapLeftMm) / sheet.mapWidthMm) * bw, by + ((q[1] - sheet.mapTopMm) / sheet.mapHeightMm) * bh];
        };
        const drawClipped = (a0: MmPt, b0: MmPt): [MmPt, MmPt] | null => {
          const c = clipSegment(a0, b0, bx, by, bx + bw, by + bh);
          if (c) p.line([c[0], c[1]], 0.2);
          return c;
        };
        for (let e = Math.ceil(eMin / gstep) * gstep; e < eMax; e += gstep) {
          const c = drawClipped(toBox(e, nMin), toBox(e, nMax));
          if (!c) continue;
          const bottom = c[0][1] > c[1][1] ? c[0] : c[1];
          const { prefix, main } = gridKmParts(e);
          p.text(bottom[0], by + bh + 0.5 * fs, main, 4.8, { align: 'left', base: 'top' });
          p.text(bottom[0] - 0.1 * fs, by + bh + 0.2 * fs, prefix, 3.6, { align: 'right', base: 'top' });
        }
        for (let n = Math.ceil(nMin / gstep) * gstep; n < nMax; n += gstep) {
          const c = drawClipped(toBox(eMin, n), toBox(eMax, n));
          if (!c) continue;
          const left = c[0][0] < c[1][0] ? c[0] : c[1];
          const { prefix, main } = gridKmParts(n);
          p.text(bx - 0.6 * fs, left[1], main, 4.8, { align: 'right', base: 'middle' });
          p.text(bx - 0.6 * fs - p.w(main, 4.8), left[1] - 0.9 * fs, prefix, 3.6, { align: 'right', base: 'middle' });
        }
      }

      // Points cotés : maxima locaux bien répartis
      const blocks = 5;
      const maxima: Array<{ i: number; j: number; v: number }> = [];
      for (let bj = 0; bj < blocks; bj++) {
        for (let bi = 0; bi < blocks; bi++) {
          let best: { i: number; j: number; v: number } | null = null;
          for (let j = Math.floor((bj * g.rows) / blocks); j < Math.floor(((bj + 1) * g.rows) / blocks); j++) {
            for (let i = Math.floor((bi * g.cols) / blocks); i < Math.floor(((bi + 1) * g.cols) / blocks); i++) {
              const v = g.values[j * g.cols + i];
              if (!Number.isNaN(v) && (!best || v > best.v)) best = { i, j, v };
            }
          }
          if (best) maxima.push(best);
        }
      }
      maxima.sort((a, b) => b.v - a.v);
      const chosen: typeof maxima = [];
      for (const m of maxima) {
        if (chosen.length >= 6) break;
        const [mx, my] = at(m.i, m.j);
        if (chosen.every((c) => Math.hypot(at(c.i, c.j)[0] - mx, at(c.i, c.j)[1] - my) > bw * 0.2)) chosen.push(m);
      }
      for (const m of chosen) {
        const [mx, my] = at(m.i, m.j);
        p.circle(mx, my, 0.32 * fs, { fill: INK });
        p.text(mx + 0.6 * fs, my, String(Math.round(m.v)), 4.2, { base: 'middle', italic: true, bold: true, halo: '#ffffff' });
      }
      p.rect(bx, by, bw, bh, { stroke: INK, lw: 0.3 });

      // Index des teintes : haut, moyen, bas, avec les altitudes des limites entre teintes
      if (!flat) {
        const boxW = 3.4 * fs;
        const boxH = 4.2 * fs;
        const labW = Math.max(p.w(`${t1} m`, S(6), { medium: true }), p.w(`${t2} m`, S(6), { medium: true }));
        // Juste à gauche du schéma, au-delà des valeurs du quadrillage
        const ix = Math.max(x + 0.4 * fs, bx - 5.2 * fs - labW - 0.8 * fs - boxW);
        const iy = by + bh / 2 - 1.5 * boxH;
        for (let k = 0; k < 3; k++) {
          p.rect(ix, iy + k * boxH, boxW, boxH, { fill: fills[k], stroke: INK, lw: 0.2 });
        }
        p.text(ix + boxW + 0.8 * fs, iy + boxH, `${t2} m`, S(6), { base: 'middle', medium: true });
        p.text(ix + boxW + 0.8 * fs, iy + 2 * boxH, `${t1} m`, S(6), { base: 'middle', medium: true });
      }
    },
  };
}

// ----- Hydrographie des schémas ------------------------------------------------

const WATER_FILL = '#b5d6ef';
const WATER_LINE = '#2f7bbf';

/** Découpe d'un polygone par un rectangle (Sutherland–Hodgman). */
function clipPolygon(pts: MmPt[], x0: number, y0: number, x1: number, y1: number): MmPt[] {
  let out = pts;
  const edges: Array<[(q: MmPt) => boolean, (a: MmPt, b: MmPt) => MmPt]> = [
    [(q) => q[0] >= x0, (a, b) => [x0, a[1] + ((b[1] - a[1]) * (x0 - a[0])) / (b[0] - a[0])]],
    [(q) => q[0] <= x1, (a, b) => [x1, a[1] + ((b[1] - a[1]) * (x1 - a[0])) / (b[0] - a[0])]],
    [(q) => q[1] >= y0, (a, b) => [a[0] + ((b[0] - a[0]) * (y0 - a[1])) / (b[1] - a[1]), y0]],
    [(q) => q[1] <= y1, (a, b) => [a[0] + ((b[0] - a[0]) * (y1 - a[1])) / (b[1] - a[1]), y1]],
  ];
  for (const [inside, cut] of edges) {
    const res: MmPt[] = [];
    for (let i = 0; i < out.length; i++) {
      const cur = out[i];
      const prev = out[(i + out.length - 1) % out.length];
      if (inside(cur)) {
        if (!inside(prev)) res.push(cut(prev, cur));
        res.push(cur);
      } else if (inside(prev)) {
        res.push(cut(prev, cur));
      }
    }
    out = res;
    if (out.length < 3) return [];
  }
  return out;
}

/**
 * Hydrographie principale d'un schéma (DTM50 § 3.3.6.1.1, 3.3.6.2.7, 3.3.6.3.1) : plans
 * d'eau assez étendus pour être lisibles, grands cours d'eau et trait de côte, généralisés.
 */
function drawHydro(
  p: Painter,
  ctx: MarginaliaContext,
  toBox: (lon: number, lat: number) => MmPt | null,
  box: { bx: number; by: number; bw: number; bh: number },
  minWaterMm: number,
  /** Schéma très réduit (assemblage) : seuls les plus grands cours d'eau, trait fin et clair. */
  opts: { minRiverKm?: number; lw?: number; color?: string } = {},
): void {
  const hydro = ctx.data?.hydro;
  if (!hydro) return;
  const { bx, by, bw, bh } = box;
  const project = (line: Array<[number, number]>, step: number) => {
    const out: MmPt[] = [];
    for (let k = 0; k < line.length; k += step) {
      const q = toBox(line[k][0], line[k][1]);
      if (q) out.push(q);
    }
    const last = line[line.length - 1];
    const q = toBox(last[0], last[1]);
    if (q) out.push(q);
    return out;
  };
  const color = opts.color ?? WATER_LINE;
  const lw = opts.lw ?? 0.2;
  const drawLine = (line: Array<[number, number]>) => {
    const pts = project(line, Math.max(1, Math.floor(line.length / 60)));
    for (let k = 1; k < pts.length; k++) {
      const c = clipSegment(pts[k - 1], pts[k], bx, by, bx + bw, by + bh);
      if (c) p.line([c[0], c[1]], lw, color);
    }
  };
  for (const r of hydro.rivers) if (r.km >= (opts.minRiverKm ?? 0)) drawLine(r.line);
  for (const line of hydro.coast) drawLine(line);

  // Surfaces en eau par-dessus les axes des cours d'eau : une rivière large se lit à ses rives.
  // Mer et estran sont découpés en tuiles : tous les contours d'abord, puis tous les aplats, qui
  // recouvrent les contours intérieurs. Seule la moitié extérieure du trait de côte reste visible.
  const areas: MmPt[][] = [];
  for (const { rings, cut } of hydro.water) {
    const outer = project(rings[0], 1);
    if (outer.length < 3) continue;
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const [qx, qy] of outer) {
      x0 = Math.min(x0, qx);
      y0 = Math.min(y0, qy);
      x1 = Math.max(x1, qx);
      y1 = Math.max(y1, qy);
    }
    if (x1 < bx || x0 > bx + bw || y1 < by || y0 > by + bh) continue;
    if (!cut && Math.min(x1 - x0, y1 - y0) < minWaterMm) continue;
    // Îles reliées au contour par un aller-retour : un seul tracé, découpable au cadre.
    const pts = [...outer];
    for (const hole of rings.slice(1)) pts.push(...project(hole, 1), outer[outer.length - 1]);
    const clipped = clipPolygon(pts, bx, by, bx + bw, by + bh);
    if (clipped.length >= 3) areas.push(clipped);
  }
  // Rives sans les bords ajoutés par la découpe au cadre (leurs angles dépasseraient du schéma).
  const shores = areas.flatMap((pts) => {
    const onFrame = (a: MmPt, b: MmPt) =>
      [bx, bx + bw].some((v) => Math.abs(a[0] - v) < 1e-6 && Math.abs(b[0] - v) < 1e-6) ||
      [by, by + bh].some((v) => Math.abs(a[1] - v) < 1e-6 && Math.abs(b[1] - v) < 1e-6);
    const runs: MmPt[][] = [];
    let run: MmPt[] = [];
    pts.forEach((a, k) => {
      const b = pts[(k + 1) % pts.length];
      if (!run.length) run.push(a);
      if (onFrame(a, b)) {
        if (run.length > 1) runs.push(run);
        run = [];
      } else {
        run.push(b);
      }
    });
    if (run.length > 1) runs.push(run);
    return runs;
  });
  for (const pts of shores) p.line(pts, 0.28, WATER_LINE);
  for (const pts of areas) p.poly(pts, { fill: WATER_FILL, lw: 0 });
  for (const pts of shores) p.line(pts, 0.1, WATER_FILL);
}

// ----- Schéma des limites -----------------------------------------------------

function clipSegment(a: MmPt, b: MmPt, x0: number, y0: number, x1: number, y1: number): [MmPt, MmPt] | null {
  let t0 = 0;
  let t1 = 1;
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const checks: Array<[number, number]> = [
    [-dx, a[0] - x0],
    [dx, x1 - a[0]],
    [-dy, a[1] - y0],
    [dy, y1 - a[1]],
  ];
  for (const [pp, qq] of checks) {
    if (pp === 0) {
      if (qq < 0) return null;
      continue;
    }
    const r = qq / pp;
    if (pp < 0) {
      if (r > t1) return null;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return null;
      if (r < t1) t1 = r;
    }
  }
  return [
    [a[0] + t0 * dx, a[1] + t0 * dy],
    [a[0] + t1 * dx, a[1] + t1 * dy],
  ];
}

const BOUNDARY_STYLE: Record<number, { lw: number; dash: number[]; label: string; en: string }> = {
  2: { lw: 0.55, dash: [1.8, 0.5, 0.4, 0.5], label: 'Frontière d’État', en: 'International boundary' },
  4: { lw: 0.35, dash: [1.4, 0.6], label: 'Limite de région / province', en: 'First-order administrative boundary' },
  6: { lw: 0.25, dash: [0.5, 0.5], label: 'Limite de département / district', en: 'Second-order administrative boundary' },
};

function makeBoundariesBlock(p: Painter, ctx: MarginaliaContext): MarginBlock {
  const fs = p.fs;
  const { sheet } = ctx;
  return {
    id: 'boundaries',
    dropRank: 7,
    width: 38 * fs,
    draw: (x, y, w, h) => {
      const cy = blockTitle(p, x, y, w, tr(ctx, 'BOUNDARIES', 'LIMITES'), trSub(ctx, 'LIMITES'), !!ctx.config.milTranslatedItalic);
      const list = ctx.data?.boundaries ?? null;
      // Note de non-garantie sous le schéma (DTM50 § 3.4.1.1)
      // Annexe A : 6 pt medium, casse normale, sous le schéma
      // Annexe A (200806) : traduction 6 pt maigre
      const discLines = langTexts(ctx, BOUNDARY_DISCLAIMER_EN, BOUNDARY_DISCLAIMER_FR).flatMap((t) => {
        const o = t.translated ? { light: true as const, ...trIt(ctx) } : { medium: true as const };
        return wrapText(t.s, S(6) * fs, w, o).map((l) => ({ l, o }));
      });
      const discLh = S(6) * PT_TO_MM * fs + 0.4 * fs;
      const discH = discLines.length * discLh + 0.8 * fs;
      discLines.forEach(({ l, o }, i) => {
        p.text(x + w / 2, y + h - (discLines.length - 1 - i) * discLh, l, S(6), { align: 'center', base: 'bottom', ...o });
      });
      h -= discH;
      const legendH = list && list.length ? 9 * fs : 0;
      const { bx, by, bw, bh } = miniBox(ctx, x + 1 * fs, cy, w - 2 * fs, h - (cy - y) - legendH - 1 * fs);
      p.rect(bx, by, bw, bh, { stroke: INK, lw: 0.25 });
      if (!list) {
        if (ctx.data && !ctx.data.loading?.boundaries) {
          p.text(bx + bw / 2, by + bh / 2 - 1 * fs, 'Service ADMIN EXPRESS (IGN)', 4.2, { align: 'center', base: 'middle', italic: true, color: INK_SOFT });
          p.text(bx + bw / 2, by + bh / 2 + 1.2 * fs, tr(ctx, 'unavailable — retrying automatically', 'indisponible — nouvel essai auto.'), 4.2, { align: 'center', base: 'middle', italic: true, color: INK_SOFT });
        } else {
          drawLoadingIndicator(p, bx + bw / 2, by + bh / 2, 'Actualisation', ctx.loadingPhase ?? 0);
        }
        return;
      }
      const toBox = (lon: number, lat: number): MmPt | null => {
        const q = ctx.lonLatToSheetMm(lon, lat);
        if (!q) return null;
        return [bx + ((q[0] - sheet.mapLeftMm) / sheet.mapWidthMm) * bw, by + ((q[1] - sheet.mapTopMm) / sheet.mapHeightMm) * bh];
      };
      drawHydro(p, ctx, toBox, { bx, by, bw, bh }, 1.2 * fs);
      p.rect(bx, by, bw, bh, { stroke: INK, lw: 0.25 });
      const areas: Array<{ name: string; sx: number; sy: number; n: number; level: number }> = [];
      const levels = new Set<number>();
      for (const f of [...list].sort((a, b) => b.level - a.level)) {
        const st = BOUNDARY_STYLE[f.level];
        if (!st) continue;
        let sx = 0;
        let sy = 0;
        let n = 0;
        for (const line of f.lines) {
          // Tracé découpé au cadre du schéma. La continuité est suivie sur la géométrie source
          // (et non sur les seuls points conservés) : les limites ADMIN EXPRESS restent
          // continues malgré la simplification à ~0,25 mm.
          let run: MmPt[] = [];
          let prev: MmPt | null = null;
          let lastEnd: MmPt | null = null;
          let lastKept: MmPt | null = null;
          const flush = () => {
            if (run.length && lastEnd && lastKept !== lastEnd) run.push(lastEnd);
            if (run.length > 1) {
              p.prims.push({ k: 'path', pts: run, stroke: INK, lw: st.lw * fs, dash: st.dash.map((d) => d * fs) });
              levels.add(f.level);
            }
            run = [];
            lastEnd = null;
            lastKept = null;
          };
          for (const [lon, lat] of line) {
            const q = toBox(lon, lat);
            if (!q) continue;
            if (prev) {
              const c = clipSegment(prev, q, bx, by, bx + bw, by + bh);
              if (c) {
                const continuous = lastEnd !== null && Math.hypot(lastEnd[0] - c[0][0], lastEnd[1] - c[0][1]) < 0.01;
                if (!continuous) {
                  flush();
                  run.push(c[0]);
                  lastKept = c[0];
                }
                const ref = lastKept ?? c[0];
                if (Math.hypot(ref[0] - c[1][0], ref[1] - c[1][1]) > 0.25) {
                  run.push(c[1]);
                  lastKept = c[1];
                }
                lastEnd = c[1];
                sx += c[1][0];
                sy += c[1][1];
                n++;
              } else {
                flush();
              }
            }
            prev = q;
          }
          flush();
        }
        if (n > 0 && f.name) areas.push({ name: f.name, sx, sy, n, level: f.level });
      }
      // Noms inscrits au cœur de chaque zone (comme sur les cartes NGA) lorsqu'ils sont connus
      const regions = ctx.data?.regions ?? null;
      let labelledInside = false;
      if (regions && regions.names.some((n) => n)) {
        const acc = new Map<string, { pts: MmPt[]; sx: number; sy: number; hier: Record<number, string> }>();
        const NX = 36;
        const NY = Math.max(8, Math.round((NX * bh) / bw));
        for (let j = 0; j < NY; j++) {
          for (let i = 0; i < NX; i++) {
            const px = bx + ((i + 0.5) / NX) * bw;
            const py = by + ((j + 0.5) / NY) * bh;
            const ll = ctx.sheetMmToLonLat(
              sheet.mapLeftMm + ((px - bx) / bw) * sheet.mapWidthMm,
              sheet.mapTopMm + ((py - by) / bh) * sheet.mapHeightMm,
            );
            if (!ll) continue;
            const ci = Math.floor(((ll[0] - regions.box.west) / (regions.box.east - regions.box.west)) * regions.cols);
            const cj = Math.floor(((regions.box.north - ll[1]) / (regions.box.north - regions.box.south)) * regions.rows);
            if (ci < 0 || cj < 0 || ci >= regions.cols || cj >= regions.rows) continue;
            const id = regions.ids[cj * regions.cols + ci];
            const name = id >= 0 ? regions.names[id] : '';
            if (!name) continue;
            const a = acc.get(name) ?? { pts: [], sx: 0, sy: 0, hier: regions.hierarchy?.[id] ?? {} };
            a.pts.push([px, py]);
            a.sx += px;
            a.sy += py;
            acc.set(name, a);
          }
        }
        const minCells = NX * NY * 0.025;
        // Pays en capitales s'il y en a plusieurs ; région (1er ordre) quand elle n'est pas
        // séparée par une limite visible ou qu'une seule zone couvre la feuille (DTM50
        // § 3.3.6.2.1) : noms dans l'ordre d'importance décroissante.
        const zonesList = [...acc.values()];
        const countries = new Set(zonesList.map((z) => z.hier[2]).filter(Boolean));
        const firstOrder = new Set(zonesList.map((z) => z.hier[4]).filter(Boolean));
        const single = acc.size === 1;
        const labelLines = (name: string, hier: Record<number, string>): Array<{ s: string; caps: boolean }> => {
          const out: Array<{ s: string; caps: boolean }> = [];
          if (countries.size > 1 && hier[2] && hier[2] !== name) out.push({ s: hier[2].toUpperCase(), caps: true });
          if ((single || firstOrder.size > 1) && hier[4] && hier[4] !== name) out.push({ s: hier[4].toUpperCase(), caps: true });
          out.push({ s: countries.size > 1 && hier[2] === name ? name.toUpperCase() : name, caps: false });
          return out;
        };
        const placed: Array<{ x0: number; y0: number; x1: number; y1: number }> = [];
        // Les plus grandes zones sont nommées d'abord ; un nom qui en chevaucherait un autre est omis.
        for (const [name, a] of [...acc].sort((u, v) => v[1].pts.length - u[1].pts.length)) {
          if (a.pts.length < minCells) continue;
          const cx = a.sx / a.pts.length;
          const cy0 = a.sy / a.pts.length;
          // Point de la zone le plus proche de son barycentre (zones en croissant)
          const anchor = a.pts.reduce((b, q) => (Math.hypot(q[0] - cx, q[1] - cy0) < Math.hypot(b[0] - cx, b[1] - cy0) ? q : b));
          const lines = labelLines(name, a.hier).flatMap((l) => wrapText(l.s, 4.6 * fs, bw * 0.9).slice(0, 2));
          const lh2 = 4.6 * PT_TO_MM * fs + 0.3 * fs;
          // Nom maintenu à l'intérieur du cadre du schéma
          const half = Math.max(...lines.map((l) => p.w(l, 4.6, { bold: true }))) / 2 + 0.6 * fs;
          const ax = Math.min(bx + bw - half, Math.max(bx + half, anchor[0]));
          const halfH = (lines.length * lh2) / 2 + 0.4 * fs;
          const ay = Math.min(by + bh - halfH, Math.max(by + halfH, anchor[1]));
          const rect = { x0: ax - half, y0: ay - halfH, x1: ax + half, y1: ay + halfH };
          if (placed.some((r) => r.x0 < rect.x1 && rect.x0 < r.x1 && r.y0 < rect.y1 && rect.y0 < r.y1)) continue;
          placed.push(rect);
          lines.forEach((l, k) => {
            p.text(ax, ay + (k - (lines.length - 1) / 2) * lh2, l, 4.6, { align: 'center', base: 'middle', bold: true, halo: '#ffffff' });
          });
          labelledInside = true;
        }
      }

      // À défaut de noms localisés : numérotation des entités du niveau le plus fin présent
      const finest = Math.max(...areas.map((a) => a.level), 0);
      const named = labelledInside ? [] : areas.filter((a) => a.level === finest).slice(0, 6);
      named.forEach((a, k) => {
        const px = Math.min(bx + bw - 1.5 * fs, Math.max(bx + 1.5 * fs, a.sx / a.n));
        const py = Math.min(by + bh - 1.5 * fs, Math.max(by + 1.5 * fs, a.sy / a.n));
        p.text(px, py, String(k + 1), 5, { align: 'center', base: 'middle', bold: true, halo: '#ffffff' });
      });
      let ly = by + bh + 1.4 * fs;
      const lh = 4 * PT_TO_MM * fs + 0.45 * fs;
      for (const lvl of [2, 4, 6]) {
        if (!levels.has(lvl)) continue;
        const st = BOUNDARY_STYLE[lvl];
        p.prims.push({ k: 'path', pts: [[x + 1 * fs, ly + lh / 2], [x + 6 * fs, ly + lh / 2]], stroke: INK, lw: st.lw * fs, dash: st.dash.map((d) => d * fs) });
        p.text(x + 7 * fs, ly, truncateToWidth(tr(ctx, st.en, st.label), 4 * fs, w - 7 * fs), 4, { base: 'top' });
        ly += lh;
      }
      for (let k = 0; k < named.length && ly + lh <= y + h + 0.5 * fs; k++) {
        p.text(x + 1 * fs, ly, truncateToWidth(`${k + 1}  ${named[k].name.toUpperCase()}`, 4 * fs, w - 1 * fs), 4, { base: 'top' });
        ly += lh;
      }
    },
  };
}

// ----- Tableau d'assemblage ---------------------------------------------------

function makeAdjoiningBlock(p: Painter, ctx: MarginaliaContext): MarginBlock {
  const fs = p.fs;
  const cfg = ctx.config;
  const adjoining = ctx.dtm?.adjoining ?? cfg.milAdjoining;
  return {
    id: 'adjoining',
    dropRank: 7,
    width: 30 * fs,
    draw: (x, y, w, h) => {
      const cy = blockTitle(p, x, y, w, tr(ctx, 'ADJOINING SHEETS', 'ASSEMBLAGE'), trSub(ctx, 'FEUILLES ADJACENTES'), !!ctx.config.milTranslatedItalic);
      // Note sous le schéma (annexe A « Adjoining Sheets Diagram ») : 5 pt, casse normale
      const idxNote = langTexts(
        ctx,
        'For index purposes only - not necessarily an indication of published maps.',
        'Pour repérage seulement - n’indique pas nécessairement des cartes publiées.',
      ).flatMap((t) => {
        // Annexe A (202604, 202605) : note medium, traduction maigre
        const o = t.translated ? { light: true as const, ...trIt(ctx) } : { medium: true as const };
        return wrapText(t.s, 4.4 * fs, w, o).map((l) => ({ l, o }));
      });
      const noteLh = 4.4 * PT_TO_MM * fs + 0.3 * fs;
      const noteH = idxNote.length * noteLh + 0.8 * fs;
      idxNote.forEach(({ l, o }, i) => p.text(x + w / 2, y + h - (idxNote.length - i) * noteLh, l, 4.4, { align: 'center', base: 'top', ...o }));
      const cell = Math.min((w - 2 * fs) / 3, (h - (cy - y) - 1 * fs - noteH) / 3);
      const gx = x + (w - cell * 3) / 2;

      // Hydrographie et frontières sur l'emprise des 9 feuilles (DTM50 § 3.3.6.1.1), généralisées
      const dtm = ctx.dtm?.sheet;
      if (dtm) {
        const dLon = dtm.east - dtm.west;
        const dLat = dtm.north - dtm.south;
        const west = dtm.west - dLon;
        const north = dtm.north + dLat;
        const toCell = (lon: number, lat: number): MmPt => [gx + ((lon - west) / (3 * dLon)) * 3 * cell, cy + ((north - lat) / (3 * dLat)) * 3 * cell];
        const box = { bx: gx, by: cy, bw: 3 * cell, bh: 3 * cell };
        // Seuls les plus grands cours d'eau de la zone (au moins 40 % du plus long, et 20 km),
        // en trait fin et clair pour ne pas gêner la lecture des numéros
        const rivers = ctx.data?.hydro?.rivers ?? [];
        const longest = rivers.reduce((m, r) => Math.max(m, r.km), 0);
        drawHydro(p, ctx, toCell, box, 2 * fs, { minRiverKm: Math.max(20, longest * 0.4), lw: 0.12, color: '#8dbbe3' });
        {
          const st = BOUNDARY_STYLE[2];
          for (const line of ctx.data?.hydro?.frontiers ?? []) {
            for (let k = 1; k < line.length; k++) {
              const c = clipSegment(toCell(line[k - 1][0], line[k - 1][1]), toCell(line[k][0], line[k][1]), box.bx, box.by, box.bx + box.bw, box.by + box.bh);
              if (c) p.prims.push({ k: 'path', pts: [c[0], c[1]], stroke: INK, lw: st.lw * fs, dash: st.dash.map((d) => d * fs) });
            }
          }
        }
      }

      const order = [0, 1, 2, 3, -1, 4, 5, 6, 7];
      order.forEach((idx, k) => {
        const r = Math.floor(k / 3);
        const c = k % 3;
        const cx = gx + c * cell;
        const cyy = cy + r * cell;
        const isCenter = idx === -1;
        if (!isCenter) p.rect(cx, cyy, cell, cell, { stroke: INK, lw: 0.18 });
        const label = isCenter ? sheetNumberOf(ctx) : (adjoining[idx] ?? '').trim();
        if (label) {
          // Corps réduit jusqu'à ce que le numéro tienne dans la case (sans troncature)
          let pt = isCenter ? 5.4 : 4.8;
          while (pt > 3 && p.w(label, pt, { bold: isCenter }) > cell - 0.8 * fs) pt -= 0.2;
          p.text(cx + cell / 2, cyy + cell / 2, truncateToWidth(label, pt * fs, cell - 0.6 * fs, { bold: isCenter }), pt, {
            align: 'center',
            base: 'middle',
            bold: isCenter,
            halo: '#ffffff',
          });
        }
      });
      // Feuille courante cerclée d'un trait épais (DTM50 § 3.3.6.1)
      p.rect(gx + cell, cy + cell, cell, cell, { stroke: INK, lw: 0.6 });
    },
  };
}

/** Empile verticalement plusieurs petits blocs dans une même colonne. */
/** Blocs côte à côte, la largeur répartie selon leurs largeurs propres. */
function rowBlocks(id: string, blocks: MarginBlock[], dropRank: number, gap = 4): MarginBlock {
  const sum = blocks.reduce((a, b) => a + b.width, 0);
  return {
    id,
    dropRank,
    width: sum + gap * (blocks.length - 1),
    draw: (x, y, w, h) => {
      const k = (w - gap * (blocks.length - 1)) / sum;
      let cx = x;
      for (const b of blocks) {
        b.draw(cx, y, b.width * k, h);
        cx += b.width * k + gap;
      }
    },
  };
}

function stackBlocks(id: string, blocks: MarginBlock[], dropRank: number, weights?: number[]): MarginBlock {
  return {
    id,
    dropRank,
    width: Math.max(...blocks.map((b) => b.width)),
    draw: (x, y, w, h) => {
      const gap = 2.5;
      const ws = weights ?? blocks.map(() => 1);
      const total = ws.reduce((a, b) => a + b, 0);
      const avail = h - gap * (blocks.length - 1);
      let cy = y;
      blocks.forEach((b, i) => {
        const bh = (avail * ws[i]) / total;
        b.draw(x, cy, w, bh);
        cy += bh + gap;
      });
    },
  };
}

// ----- Notes et sources --------------------------------------------------------

const BOUNDARY_DISCLAIMER_EN = 'Boundary representation is not necessarily authoritative.';
const BOUNDARY_DISCLAIMER_FR = 'La représentation des limites ne fait pas nécessairement autorité.';

/** Avertissement sur les limites (AC § 3.4.1.1) dans la ou les langues de l'habillage. */
function boundaryDisclaimer(ctx: MarginaliaContext): string[] {
  return langTexts(ctx, BOUNDARY_DISCLAIMER_EN, BOUNDARY_DISCLAIMER_FR).map((t) => t.s);
}

function notesParagraphs(ctx: MarginaliaContext): string[] {
  const cfg = ctx.config;
  const paras: string[] = [];
  if (cfg.milNotes.trim()) paras.push(cfg.milNotes.trim());
  if (cfg.mapCredits.trim()) paras.push(cfg.mapCredits.trim());
  paras.push(`${tr(ctx, 'Base map data', 'Fond cartographique')} : ${ctx.basemapCredits}.`.replace(' : ', tr(ctx, ': ', ' : ')));
  // Sous le schéma des limites quand il est affiché (DTM50 § 3.4.1.1), sinon dans les notes
  if (!cfg.milBlocks.boundaries) paras.push(...boundaryDisclaimer(ctx));
  return paras;
}

/**
 * Notes standard obligatoires (AC § 3.7.1 et annexe A « Miscellaneous Notes Box ») : 6 pt
 * medium en capitales, traduction en 6 pt maigre. Écartement normal des voies en France :
 * 1,435 m (voie normale).
 */
const STANDARD_NOTES: Array<[string, string]> = [
  ['A LANE ON THIS MAP IS CONSIDERED TO BE AT LEAST 2.5 METERS (8.2 FEET) WIDE.', 'UNE VOIE DE CIRCULATION EST CONSIDÉRÉE SUR CETTE CARTE COMME LARGE D’AU MOINS 2,5 MÈTRES (8,2 PIEDS).'],
  ['ROAD CLASSIFICATION SHOULD BE REFERRED TO WITH CAUTION.', 'LA CLASSIFICATION DES ROUTES EST À UTILISER AVEC PRUDENCE.'],
  ['SEE LEGEND FOR LINEAR MEASUREMENTS ALONG SOME SYMBOLS.', 'VOIR LA LÉGENDE POUR LES MESURES LINÉAIRES LE LONG DE CERTAINS SYMBOLES.'],
  ['ONLY FORDS ALONG ROADS CROSSING PERENNIAL DRAINAGE ARE SHOWN.', 'SEULS LES GUÉS DES ROUTES FRANCHISSANT DES COURS D’EAU PERMANENTS SONT REPRÉSENTÉS.'],
  ['ONLY THROUGH ROUTES ARE CLASSIFIED IN BUILT-UP AREAS.', 'DANS LES ZONES BÂTIES, SEULS LES ITINÉRAIRES DE TRANSIT SONT CLASSÉS.'],
  ['CAUTION: NOT ALL COMMUNICATION AND POWER DISTRIBUTION LINES ARE SHOWN.', 'ATTENTION : LES LIGNES DE TÉLÉCOMMUNICATION ET DE DISTRIBUTION ÉLECTRIQUE NE SONT PAS TOUTES REPRÉSENTÉES.'],
  ['THE NORMAL RAILWAY GAUGE IS 1.435 METERS (4\' 8½").', 'L’ÉCARTEMENT NORMAL DES VOIES FERRÉES EST DE 1,435 MÈTRE (4\' 8½").'],
  ['TO CONVERT METERS TO FEET USE THIS FACTOR: 1 METER = 3.28 FEET.', 'POUR CONVERTIR LES MÈTRES EN PIEDS, UTILISER CE FACTEUR : 1 MÈTRE = 3,28 PIEDS.'],
];

/** Note des feuilles qui portent de l'eau de marée (AC § 3.7.2). */
export const TIDAL_WATER_NOTE: [string, string] = [
  'NOT TO BE USED FOR SURFACE OR SUBSURFACE MARITIME NAVIGATION.',
  'NE PAS UTILISER POUR LA NAVIGATION MARITIME DE SURFACE OU SOUS-MARINE.',
];

/** Lignes des notes standard, langue par langue (l'anglais d'abord). */
export function standardNoteLines(ctx: Pick<MarginaliaContext, 'config' | 'data'>): Array<{ s: string; translated: boolean }> {
  const out: Array<{ s: string; translated: boolean }> = [];
  const lang = ctx.config.milLanguage;
  const notes = ctx.data?.hydro?.tidal ? [...STANDARD_NOTES, TIDAL_WATER_NOTE] : STANDARD_NOTES;
  if (lang !== 'fr') for (const [en] of notes) out.push({ s: en, translated: false });
  if (lang !== 'en') for (const [, fr] of notes) out.push({ s: fr, translated: lang === 'en-fr' });
  return out;
}

/**
 * Notes standard (anglais puis traduction) et sources, à partir de `y` sur la largeur `w`, sans
 * dépasser `bottom`. Renvoie l'ordonnée sous la dernière ligne ; `draw` faux : mesure seulement.
 */
function layoutNotes(p: Painter, ctx: MarginaliaContext, x: number, y: number, w: number, bottom: number, draw = true, split = false): number {
  const fs = p.fs;
  let cy = y;
  const PT = S(6);
  const lh = PT * PT_TO_MM * fs + 0.45 * fs;
  const notes = standardNoteLines(ctx);
  // Anglais à gauche, traduction à droite (feuilles MGCP bilingues)
  if (split && notes.some((n) => n.translated) && notes.some((n) => !n.translated)) {
    const cw = (w - 4 * fs) / 2;
    const column = (xx: number, translated: boolean): number => {
      let yy = y;
      const o = translated ? { light: true as const, ...trIt(ctx) } : { medium: true as const };
      for (const n of notes.filter((m) => m.translated === translated)) {
        for (const l of wrapText(n.s, PT * fs, cw, o)) {
          if (yy + lh > bottom) return yy;
          if (draw) p.text(xx, yy, l, PT, { ...o, base: 'top' });
          yy += lh;
        }
      }
      return yy;
    };
    cy = Math.max(column(x, false), column(x + cw + 4 * fs, true));
    notes.length = 0;
  }
  let prevTranslated = false;
  for (const n of notes) {
    if (n.translated && !prevTranslated) cy += 0.9 * fs;
    prevTranslated = n.translated;
    const o = n.translated ? { light: true as const, ...trIt(ctx) } : { medium: true as const };
    for (const l of wrapText(n.s, PT * fs, w, o)) {
      if (cy + lh > bottom) return cy;
      if (draw) p.text(x, cy, l, PT, { ...o, base: 'top' });
      cy += lh;
    }
  }
  cy += 1.2 * fs;
  const lh5 = 5 * PT_TO_MM * fs + 0.7 * fs;
  for (const para of notesParagraphs(ctx)) {
    for (const l of wrapText(para, 5 * fs, w)) {
      if (cy + lh5 > bottom) return cy;
      if (draw) p.text(x, cy, l, 5, { base: 'top' });
      cy += lh5;
    }
    cy += 0.6 * fs;
  }
  return cy - 0.6 * fs;
}

function makeNotesBlock(p: Painter, ctx: MarginaliaContext): MarginBlock {
  const fs = p.fs;
  return {
    id: 'notes',
    dropRank: 3,
    width: 50 * fs,
    draw: (x, y, w, h) => {
      const cy = blockTitle(p, x, y, w, 'NOTES');
      layoutNotes(p, ctx, x, cy, w, y + h);
    },
  };
}

/**
 * Notes encadrées sous la première colonne de la légende (disposition des feuilles MGCP
 * bilingues) : titre NOTES, notes standard et sources. Renvoie la hauteur occupée (0 si rien).
 */
function notesBoxHeight(p: Painter, ctx: MarginaliaContext, w: number, split = true): number {
  const fs = p.fs;
  const pad = 1.6 * fs;
  const titleH = S(9) * PT_TO_MM * fs + 1.6 * fs;
  const body = layoutNotes(p, ctx, 0, 0, w - 2 * pad, Infinity, false, split);
  return body + titleH + 2 * pad;
}

function drawNotesBox(p: Painter, ctx: MarginaliaContext, x: number, y: number, w: number, h: number, split = true): void {
  const fs = p.fs;
  const pad = 1.6 * fs;
  p.rect(x, y, w, h, { stroke: INK, lw: 0.2 });
  const cy = blockTitle(p, x, y + pad, w, 'NOTES');
  layoutNotes(p, ctx, x + pad, cy, w - 2 * pad, y + h - pad + 0.5 * fs, true, split);
}

// ----- Glossaire (AC § 3.6) ----------------------------------------------------------

/**
 * Glossaire standard des termes génériques français (AC § 3.6.1 : un glossaire commun à la
 * série est admis, tous ses termes n'apparaissant pas forcément sur chaque feuille). Tout
 * écoulement naturel se traduit par « river » (§ 3.6.1.3). Ordre alphabétique (§ 3.6.2).
 */
const GLOSSARY_FR_EN: Array<[string, string]> = [
  ['Abbaye', 'abbey'],
  ['Aérodrome', 'airfield'],
  ['Bois', 'woods'],
  ['Butte', 'hill'],
  ['Canal', 'canal'],
  ['Carrière', 'quarry'],
  ['Chapelle', 'chapel'],
  ['Château', 'castle'],
  ['Cimetière', 'cemetery'],
  ['Col', 'pass'],
  ['Côte', 'hill, slope'],
  ['Croix', 'cross'],
  ['Église', 'church'],
  ['Étang', 'pond'],
  ['Ferme', 'farm'],
  ['Fontaine', 'spring'],
  ['Forêt', 'forest'],
  ['Gare', 'railway station'],
  ['Grange', 'barn'],
  ['Lac', 'lake'],
  ['Marais', 'marsh'],
  ['Mare', 'pond'],
  ['Mont, Montagne', 'mountain'],
  ['Moulin', 'mill'],
  ['Plaine', 'plain'],
  ['Plateau', 'plateau'],
  ['Pointe', 'point'],
  ['Pont', 'bridge'],
  ['Puy', 'hill'],
  ['Ravin', 'ravine'],
  ['Rivière', 'river'],
  ['Rocher, Roche', 'rock'],
  ['Ruisseau', 'river'],
  ['Source', 'spring'],
  ['Tour', 'tower'],
  ['Usine', 'factory'],
  ['Val, Vallée', 'valley'],
];

/** Tri « selon les règles anglaises » (AC § 3.6.2) : accents ignorés. */
const glossaryKey = (t: string): string => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/** Hauteur du glossaire complet sur la largeur `w` (titre sur une ligne). */
function glossaryHeight(p: Painter, w: number): number {
  const fs = p.fs;
  const gap = 3 * fs;
  const nCols = Math.max(2, Math.min(4, Math.floor((w + gap) / (38 * fs + gap))));
  const lh = S(6) * PT_TO_MM * fs + 0.45 * fs;
  return S(9) * PT_TO_MM * fs + 1.6 * fs + Math.ceil(GLOSSARY_FR_EN.length / nCols) * lh;
}

/** `oneLineTitle` : « GLOSSARY - GLOSSAIRE » sur une ligne (feuilles MGCP bilingues). */
function makeGlossaryBlock(p: Painter, ctx: MarginaliaContext, oneLineTitle = false): MarginBlock | null {
  // Feuille tout en français : pas de terme étranger à traduire
  if (ctx.config.milLanguage === 'fr') return null;
  const fs = p.fs;
  const terms = [...GLOSSARY_FR_EN].sort((a, b) => glossaryKey(a[0]).localeCompare(glossaryKey(b[0])));
  return {
    id: 'glossary',
    dropRank: 5,
    width: 50 * fs,
    draw: (x, y, w, h) => {
      const sub = trSub(ctx, 'GLOSSAIRE');
      let cy: number;
      if (oneLineTitle && sub) {
        const tIt = ctx.config.milTranslatedItalic ? { italic: true as const } : {};
        const en = 'GLOSSARY - ';
        const wEn = p.w(en, S(9), { bold: true });
        const tx = x + (w - wEn - p.w(sub, S(9), { medium: true, ...tIt })) / 2;
        p.text(tx, y, en, S(9), { bold: true, base: 'top' });
        p.text(tx + wEn, y, sub, S(9), { medium: true, base: 'top', ...tIt });
        cy = y + S(9) * PT_TO_MM * fs + 1.6 * fs;
      } else {
        cy = blockTitle(p, x, y, w, 'GLOSSARY', sub, !!ctx.config.milTranslatedItalic);
      }
      // Annexe A « Glossary » : 6 pt, terme en medium, traduction en maigre, points de conduite
      const PT = S(6);
      const lh = PT * PT_TO_MM * fs + 0.45 * fs;
      // Deux colonnes, davantage si la largeur le permet (colonne centrale de la bande haute)
      const gap = 3 * fs;
      const nCols = Math.max(2, Math.min(4, Math.floor((w + gap) / (38 * fs + gap))));
      const colW = (w - gap * (nCols - 1)) / nCols;
      const maxRows = Math.max(0, Math.floor((y + h - cy) / lh));
      const perCol = Math.min(Math.ceil(terms.length / nCols), maxRows);
      const dotW = p.w('.', PT, { light: true });
      terms.slice(0, perCol * nCols).forEach(([fr, en], i) => {
        const col = Math.floor(i / Math.max(1, perCol));
        const row = i - col * perCol;
        if (row >= maxRows || col >= nCols) return;
        const tx = x + col * (colW + gap);
        const ty = cy + row * lh;
        const fw = p.w(fr, PT, { medium: true });
        const ew = p.w(en, PT, { light: true });
        p.text(tx, ty, fr, PT, { medium: true, base: 'top' });
        p.text(tx + colW, ty, en, PT, { light: true, base: 'top', align: 'right' });
        const n = Math.floor((colW - fw - ew - 1.2 * fs) / dotW);
        if (n > 0) p.text(tx + fw + 0.6 * fs, ty, '.'.repeat(n), PT, { light: true, base: 'top' });
      });
    },
  };
}

// ----- Boîte des codes-barres (AC § 3.1.5) et note lumière rouge (AC § 3.8.1) -----

/** Module étroit des codes-barres Code 39 (mm). */
const BAR_X_MM = 0.19;
const BAR_H_MM = 5;

function drawBarcode(p: Painter, text: string, cx: number, y: number): number {
  const { bars, width } = code39Bars(text, BAR_X_MM);
  const x0 = cx - width / 2;
  for (const b of bars) p.rect(x0 + b.x, y, b.w, BAR_H_MM, { fill: INK, lw: 0 });
  return BAR_H_MM;
}

/**
 * Note lumière rouge (AC § 3.8.1 ; annexe A : 8 pt gras, Dk-Brown 1815 ; traduction en medium),
 * centrée sur `cx`. Renvoie l'ordonnée sous la note.
 */
function drawRedLightCaution(p: Painter, ctx: MarginaliaContext, cx: number, y: number): number {
  const fs = p.fs;
  let cy = y;
  for (const r of langTexts(ctx, 'CAUTION: VERIFY RED-LIGHT READABILITY', 'ATTENTION : VÉRIFIER LA LISIBILITÉ EN LUMIÈRE ROUGE')) {
    p.text(cx, cy, r.s, S(8), { base: 'top', align: 'center', color: DK_BROWN, ...(r.translated ? { medium: true, ...trIt(ctx) } : { bold: true }) });
    cy += S(8) * PT_TO_MM * fs + 0.5 * fs;
  }
  return cy;
}

function makeBarcodeBlock(p: Painter, ctx: MarginaliaContext, withCaution = true): MarginBlock {
  const fs = p.fs;
  const cfg = ctx.config;
  const nsn = cfg.milNsn.replace(/\D/g, '');
  const ed = parseEdition(cfg.milEdition);
  const rn = referenceNumber(cfg.milSeries, sheetNumberOf(ctx));
  const nsnW = nsn ? code39Bars(nsn, BAR_X_MM).width : 0;
  const red = langTexts(ctx, 'CAUTION: VERIFY RED-LIGHT READABILITY', 'ATTENTION : VÉRIFIER LA LISIBILITÉ EN LUMIÈRE ROUGE');
  const redW = Math.max(...red.map((r) => p.w(r.s, S(8), r.translated ? { medium: true, ...trIt(ctx) } : { bold: true })));
  return {
    id: 'barcode',
    dropRank: 2,
    width: Math.max(34 * fs, nsnW + 4 * fs, withCaution ? redW : 0),
    draw: (x, y, w, h) => {
      const cx = x + w / 2;
      const pad = 1.5 * fs;
      const lh6 = S(6) * PT_TO_MM * fs;
      const lh9 = S(9) * PT_TO_MM * fs;
      // Boîte calée en bas à droite de la marge (AC § 3.1.5, annexe B), notes au-dessus
      const nsnH = nsn ? BAR_H_MM + 0.6 * fs + lh9 + 1.2 * fs : 0;
      const rowH = Math.max(lh6 + 0.5 * fs + lh9, ed ? BAR_H_MM + 0.5 * fs + lh9 + 0.4 * fs : 0);
      const boxH = 2 * pad + nsnH + rowH;
      const top = y + h - boxH;
      const redH = red.length * (S(8) * PT_TO_MM * fs + 0.5 * fs);
      if (withCaution) drawRedLightCaution(p, ctx, cx, Math.max(y, top - 2 * fs - redH));

      // Boîte : NSN (code-barres + « NSN … » 9 pt medium), REF. NO. et ED. NO.
      p.rect(x, top, w, boxH, { stroke: INK, lw: 0.2 });
      let cy = top + pad;
      if (nsn) {
        cy += drawBarcode(p, nsn, cx, cy) + 0.6 * fs;
        p.text(cx, cy, `NSN ${nsn}`, S(9), { medium: true, align: 'center', base: 'top' });
        cy += lh9 + 1.2 * fs;
      }
      const half = (w - 2 * pad) / 2;
      // Gauche : REF. NO. (6 pt) puis le numéro (9 pt)
      p.text(x + pad, cy, 'REF. NO.', S(6), { medium: true, base: 'top' });
      p.text(x + pad, cy + lh6 + 0.5 * fs, rn ?? '—', S(9), { medium: true, base: 'top' });
      // Droite : code-barres de l'édition, « ED. NO. » et le numéro sur 3 chiffres
      if (ed) {
        const ex = x + pad + half * 1.5;
        const ry = cy + drawBarcode(p, ed.number, ex, cy) + 0.5 * fs;
        const lab = 'ED. NO. ';
        const lw = p.w(lab, S(6), { medium: true });
        const nw = p.w(ed.number, S(9), { medium: true });
        const sx = ex - (lw + nw) / 2;
        p.text(sx, ry + lh9, lab, S(6), { medium: true, base: 'alphabetic' });
        p.text(sx + lw, ry + lh9, ed.number, S(9), { medium: true, base: 'alphabetic' });
      }
    },
  };
}

// ============================================================================
// Point d'entrée
// ============================================================================

/**
 * Bande inférieure haute, en colonnes de gauche à droite (AC annexe B.2, arrangement B, et
 * feuilles MGCP bilingues) :
 * 1. note de publication, légende sur trois colonnes (note de vérification de l'échelle encadrée
 *    en tête de la dernière), notes encadrées dessous, anglais et français côte à côte ;
 * 2. colonne centrée sur l'échelle, elle-même centrée sous la carte (§ 3.3.2.1) : échelles,
 *    altitudes, équidistance et note géodésique (anglais et français côte à côte), référence de
 *    carroyage, note lumière rouge, glossaire ;
 * 3. diagramme de déclinaison, guide des pentes et « WGS 84 » ;
 * 4. limites et assemblage côte à côte, guide des altitudes, codes-barres.
 */
function layoutTallBand(p: Painter, ctx: MarginaliaContext, L: number, top: number, W: number, H: number, edges: NeatEdges, avoid: TextBox | null): void {
  const cfg = ctx.config;
  const fs = p.fs;
  const gap = 4 * fs;
  const bottom = top + H;
  // Colonne centrale centrée sous la carte
  const wB = Math.max(124 * fs, W * 0.26);
  const xB = L + W / 2 - wB / 2;
  // À gauche : légende sur trois colonnes, notes dessous ; à droite : déclinaison puis index et guides
  const wA = xB - gap - L;
  const xC = xB + wB + gap;
  const rightW = L + W - xC;
  // Déclinaison : diagramme encadré de ses textes (AC annexe B.6), d'où une colonne plus large
  const wC = Math.max(64 * fs, rightW * 0.46);
  const xD = xC + wC + gap;
  const wD = L + W - xD;

  // 1. Légende sur trois colonnes (AC annexe B.2), vérification de l'échelle en tête de la
  // dernière, notes encadrées au pied
  makeLegendBlock(p, ctx, () => false, { verif: cfg.milBlocks.scaleBars, notes: cfg.milBlocks.notes, cols: 3 }).draw(L, top, wA, H);

  // 2. Colonne centrale, centrée sur l'échelle
  let cy = makeScaleBlock(p, ctx, { verif: false, split: true }).draw(xB, top, wB, H) ?? top + H * 0.4;
  const glossary = makeGlossaryBlock(p, ctx, true);
  const gridRef = cfg.milBlocks.gridReference ? makeGridRefBlock(p, ctx) : null;
  // Place laissée par le carroyage et le glossaire, répartie en respirations entre les blocs
  const glossH = glossary ? glossaryHeight(p, wB) : 0;
  const cautionH = 2 * (S(8) * PT_TO_MM * fs + 0.5 * fs);
  const gh = gridRef ? Math.min(40 * fs, Math.max(30 * fs, bottom - cy - glossH - cautionH - 8 * fs)) : 0;
  const spare = Math.max(0, bottom - cy - gh - cautionH - glossH);
  const breath = Math.min(12 * fs, spare / 4);
  cy += breath;
  if (gridRef && gh >= 30 * fs) {
    gridRef.draw(xB, cy, wB, gh);
    cy += gh + breath;
  }
  cy = drawRedLightCaution(p, ctx, xB + wB / 2, cy) + breath;
  if (glossary && bottom - cy > 12 * fs) glossary.draw(xB, cy, wB, bottom - cy);

  // 3. Déclinaison puis guide des pentes (et « WGS 84 » dessous, AC annexe B.2)
  const decl = cfg.milBlocks.declination ? makeDeclinationDiagramBlock(p, ctx, edges, avoid) : null;
  const slope = cfg.milBlocks.slopeGuide ? makeSlopeBlock(p, ctx, cfg.milBlocks.geodetic, true) : null;
  const declH = slope ? H * 0.56 : H;
  if (decl) decl.draw(xC, top, wC, declH);
  if (slope) slope.draw(xC, decl ? top + declH + 6 * fs : top, wC, decl ? H - declH - 6 * fs : H);
  else if (cfg.milBlocks.geodetic) drawDatumNote(p, xC, bottom, wC);

  // 4. Limites et assemblage, guide des altitudes, codes-barres
  const small: MarginBlock[] = [];
  if (cfg.milBlocks.boundaries) small.push(makeBoundariesBlock(p, ctx));
  if (cfg.milBlocks.adjoiningSheets) small.push(makeAdjoiningBlock(p, ctx));
  const index = small.length > 1 ? rowBlocks('limits', small, 7, 4 * fs) : (small[0] ?? null);
  const elevation = cfg.milBlocks.elevationGuide ? makeElevationBlock(p, ctx) : null;
  const barcode = makeBarcodeBlock(p, ctx, false);
  const right = [index, elevation, barcode].filter((b): b is MarginBlock => b !== null);
  stackBlocks('right', right, 2, right.map((b) => (b === barcode ? 0.4 : b === elevation ? 1.25 : 1))).draw(xD, top, wD, H);
}

export function buildMilitaryMarginalia(ctx: MarginaliaContext): MgPrim[] {
  const { sheet, config: cfg } = ctx;
  const fs = sheet.formatScale;
  const p = new Painter(fs);
  const T = sheet.mapTopMm;
  const H = sheet.mapHeightMm;
  const L = sheet.mapLeftMm;
  const W = sheet.mapWidthMm;

  // Filet (rectangle ou quadrilatère géographique DTM) et masque hors coupure
  const edges = neatlineEdges(ctx);
  drawNeatlineAndMask(p, ctx, edges);
  if (cfg.milBlocks.graticuleTicks) drawGraticuleTicks(p, ctx, edges);
  if (ctx.dtm && ctx.projection.isUtm) drawGridNeatLabels(p, ctx, edges, 1000);
  if (cfg.milBlocks.cornerCoords) drawCornerCoordinates(p, ctx, edges);
  const taken = cfg.milBlocks.objectives ? drawObjectives(p, ctx) : undefined;
  const eqBottom = ctx.dtm && ctx.projection.isUtm ? drawEquivalencyNotes(p, ctx, edges, taken) : null;
  drawHeader(p, ctx);
  drawFooter(p, ctx);

  // Bande inférieure : sélection des blocs selon la place disponible
  const bandTop = T + H + 10.5 * fs;
  const bandBottom = sheet.heightMm - 10 * fs;
  const bandH = bandBottom - bandTop;
  if (bandH < 12 * fs) return p.prims;

  // Bande haute (format papier DPS § 7.2.4) : quatre colonnes, comme l'arrangement B de la
  // feuille de style AC annexe B.2 et les feuilles MGCP qui le suivent
  if (bandH >= 120 * fs && W >= 300 * fs) {
    layoutTallBand(p, ctx, L, bandTop, W, bandH, edges, eqBottom);
    return p.prims;
  }

  const small: MarginBlock[] = [];
  if (cfg.milBlocks.boundaries) small.push(makeBoundariesBlock(p, ctx));
  if (cfg.milBlocks.adjoiningSheets) small.push(makeAdjoiningBlock(p, ctx));

  let notesDropped = false;
  const legend = makeLegendBlock(p, ctx, () => notesDropped);
  const scale = makeScaleBlock(p, ctx);
  const decl = cfg.milBlocks.declination ? makeDeclinationBlock(p, ctx) : null;
  const gridRef = cfg.milBlocks.gridReference ? makeGridRefBlock(p, ctx) : null;
  const slope = cfg.milBlocks.slopeGuide ? makeSlopeBlock(p, ctx, cfg.milBlocks.geodetic) : null;
  const elevation = cfg.milBlocks.elevationGuide ? makeElevationBlock(p, ctx) : null;
  const notes = cfg.milBlocks.notes ? makeNotesBlock(p, ctx) : null;
  const barcode = makeBarcodeBlock(p, ctx);

  const candidates: Array<MarginBlock | null> = [
    legend,
    scale,
    decl,
    gridRef,
    slope,
    elevation,
    small.length > 1 ? stackBlocks('stack', small, 7, [2, 1]) : (small[0] ?? null),
    notes,
    barcode,
  ];
  let blocks = candidates.filter((b): b is MarginBlock => b !== null);
  const minGap = 3 * fs;
  const avail = W;
  const totalWidth = (bs: MarginBlock[]) => bs.reduce((s2, b) => s2 + b.width, 0) + minGap * (bs.length - 1);
  while (blocks.length > 1 && totalWidth(blocks) > avail) {
    const worst = blocks.reduce((a, b) => (b.dropRank > a.dropRank ? b : a));
    blocks = blocks.filter((b) => b !== worst);
  }

  notesDropped = cfg.milBlocks.notes && !blocks.some((b) => b.id === 'notes');

  const scaleBlock = blocks.find((b) => b.id === 'scale');
  if (scaleBlock) {
    // Échelles centrées sous la carte (DTM50 § 3.3.2.1), ou au plus près du centre quand la
    // place manque d'un côté. Légende et notes à gauche, diagrammes à droite ; si la droite
    // est trop chargée, ses premiers blocs passent à gauche de l'échelle.
    const sideWidth = (bs: MarginBlock[]) => bs.reduce((s2, b) => s2 + b.width, 0) + minGap * bs.length;
    const half = avail / 2 - scaleBlock.width / 2;
    const left = blocks.filter((b) => b.id === 'legend' || b.id === 'notes');
    const right = blocks.filter((b) => b !== scaleBlock && !left.includes(b));
    const imbalance = () => Math.abs(Math.max(sideWidth(left), Math.min(half, avail - sideWidth(right) - scaleBlock.width)) - half);
    while (right.length > 1 && sideWidth(right) > half) {
      const before = imbalance();
      left.push(right.shift() as MarginBlock);
      if (imbalance() > before) {
        right.unshift(left.pop() as MarginBlock);
        break;
      }
    }
    const scaleX = Math.min(Math.max(half, sideWidth(left)), avail - sideWidth(right) - scaleBlock.width);
    scaleBlock.draw(L + scaleX, bandTop, scaleBlock.width, bandH);
    const spanL = scaleX;
    const spanR = avail - scaleX - scaleBlock.width;
    const gapL = left.length ? Math.max(minGap, (spanL - left.reduce((a, b) => a + b.width, 0)) / left.length) : 0;
    let xl = L;
    for (const b of left) {
      b.draw(xl, bandTop, b.width, bandH);
      xl += b.width + gapL;
    }
    const gapR = right.length ? Math.max(minGap, (spanR - right.reduce((a, b) => a + b.width, 0)) / right.length) : 0;
    let xr = L + W;
    for (const b of [...right].reverse()) {
      xr -= b.width;
      b.draw(xr, bandTop, b.width, bandH);
      xr -= gapR;
    }
    return p.prims;
  }

  // Sans bloc d'échelle : blocs répartis sur toute la largeur
  const used = blocks.reduce((s2, b) => s2 + b.width, 0);
  const gap = blocks.length > 1 ? Math.max(minGap, (avail - used) / (blocks.length - 1)) : 0;
  let x = L;
  blocks.forEach((b, i) => {
    b.draw(x, bandTop, b.width, bandH);
    x += b.width;
    if (i < blocks.length - 1) x += gap;
  });

  return p.prims;
}

// ============================================================================
// Peinture Canvas 2D (aperçu écran)
// ============================================================================

/** Emprise (mm) d'un élément de l'habillage, large pour les textes (sans mesure). */
const primBounds = new WeakMap<MgPrim, [number, number, number, number]>();
function primBoundsMm(pr: MgPrim): [number, number, number, number] {
  let b = primBounds.get(pr);
  if (b) return b;
  if (pr.k === 'path') {
    b = [Infinity, Infinity, -Infinity, -Infinity];
    for (const [x, y] of pr.pts) {
      if (x < b[0]) b[0] = x;
      if (y < b[1]) b[1] = y;
      if (x > b[2]) b[2] = x;
      if (y > b[3]) b[3] = y;
    }
    const m = (pr.lw ?? 0.2) / 2;
    b = [b[0] - m, b[1] - m, b[2] + m, b[3] + m];
  } else if (pr.k === 'image') {
    b = [pr.x, pr.y, pr.x + pr.w, pr.y + pr.h];
  } else if (pr.k === 'circle') {
    const r = pr.r + (pr.lw ?? 0.2);
    b = [pr.cx - r, pr.cy - r, pr.cx + r, pr.cy + r];
  } else {
    // Majorant : chaque caractère tient dans un carré du corps, quel que soit l'alignement.
    const size = pr.pt * PT_TO_MM;
    const r = size * (pr.s.length + 2);
    b = [pr.x - r, pr.y - r, pr.x + r, pr.y + r];
  }
  primBounds.set(pr, b);
  return b;
}

function intersectsMm(a: [number, number, number, number], b: [number, number, number, number]): boolean {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

export function paintMarginaliaOnCanvas(
  ctx: CanvasRenderingContext2D,
  prims: MgPrim[],
  originX: number,
  originY: number,
  pxPerMm: number,
  /** Phase de l'indicateur de chargement (point actif), à défaut celle de la construction. */
  loadingPhase?: number,
  /** Partie visible de la feuille (mm) : les éléments hors de cette zone ne sont pas peints. */
  visibleMm?: [number, number, number, number],
): void {
  const X = (v: number) => originX + v * pxPerMm;
  const Y = (v: number) => originY + v * pxPerMm;
  ctx.save();
  ctx.lineCap = 'butt';
  ctx.lineJoin = 'miter';
  for (const pr of prims) {
    if (visibleMm && !intersectsMm(primBoundsMm(pr), visibleMm)) continue;
    if (pr.k === 'path') {
      if (pr.pts.length < 2) continue;
      ctx.beginPath();
      ctx.moveTo(X(pr.pts[0][0]), Y(pr.pts[0][1]));
      for (let i = 1; i < pr.pts.length; i++) ctx.lineTo(X(pr.pts[i][0]), Y(pr.pts[i][1]));
      if (pr.closed) ctx.closePath();
      if (pr.fill) {
        ctx.globalAlpha = pr.fa ?? 1;
        ctx.fillStyle = pr.fill;
        ctx.fill();
      }
      if (pr.stroke) {
        ctx.globalAlpha = pr.sa ?? 1;
        ctx.strokeStyle = pr.stroke;
        ctx.lineWidth = Math.max(0.5, (pr.lw ?? 0.2) * pxPerMm);
        ctx.setLineDash(pr.dash ? pr.dash.map((d) => d * pxPerMm) : []);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.globalAlpha = 1;
    } else if (pr.k === 'image') {
      const img = imageCanvases.get(pr.key);
      if (img) ctx.drawImage(img.canvas, X(pr.x), Y(pr.y), pr.w * pxPerMm, pr.h * pxPerMm);
    } else if (pr.k === 'circle') {
      ctx.beginPath();
      ctx.arc(X(pr.cx), Y(pr.cy), Math.max(0.5, pr.r * pxPerMm), 0, Math.PI * 2);
      if (pr.fill) {
        ctx.globalAlpha = pr.fa ?? 1;
        ctx.fillStyle =
          pr.blink !== undefined && loadingPhase !== undefined
            ? pr.blink === ((loadingPhase % 3) + 3) % 3
              ? INK
              : LOADING_DOT_IDLE
            : pr.fill;
        ctx.fill();
      }
      if (pr.stroke) {
        ctx.globalAlpha = pr.sa ?? 1;
        ctx.strokeStyle = pr.stroke;
        ctx.lineWidth = Math.max(0.5, (pr.lw ?? 0.2) * pxPerMm);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    } else {
      const px = pr.pt * PT_TO_MM * pxPerMm;
      if (px < 1.1) continue;
      ctx.font = cssFontFor(pr, px);
      ctx.textAlign = pr.align ?? 'left';
      ctx.textBaseline = pr.base ?? 'alphabetic';
      let tx = X(pr.x);
      let ty = Y(pr.y);
      if (pr.rot) {
        ctx.save();
        ctx.translate(tx, ty);
        ctx.rotate((-pr.rot * Math.PI) / 180);
        tx = 0;
        ty = 0;
      }
      if (pr.halo) {
        ctx.strokeStyle = pr.halo;
        ctx.lineWidth = Math.max(1, px * 0.22);
        ctx.lineJoin = 'round';
        ctx.strokeText(pr.s, tx, ty);
        ctx.lineJoin = 'miter';
      }
      ctx.fillStyle = pr.color ?? INK;
      ctx.fillText(pr.s, tx, ty);
      if (pr.rot) ctx.restore();
    }
  }
  ctx.restore();
}
