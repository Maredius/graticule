/**
 * Habillage hors-cadre des cartes topographiques militaires (gabarit inspiré des séries
 * AMS / NGA V7xx, L7xxx et des cartes OTAN au 1:50 000).
 *
 * Le module produit une « liste d'affichage » de primitives exprimées en millimètres dans
 * le repère de la feuille (origine au coin supérieur gauche). La même liste est peinte sur
 * l'aperçu écran (Canvas 2D) et dans le PDF vectoriel (jsPDF, Web Worker) : le rendu est
 * donc strictement identique entre la prévisualisation et l'export.
 */
import { forward as toMgrs } from 'mgrs';
import * as geomagnetism from 'geomagnetism';

import type { PrintLayoutConfig } from '../types.ts';
import type { LegendEntry } from './carto-furniture.ts';
import { formatScaleDenominator } from './paper-math.ts';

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
}

export type MgPrim = MgPath | MgText | MgCircle;

export const PT_TO_MM = 25.4 / 72;

// ============================================================================
// Mesure du texte (Helvetica / Times, identique aux polices PDF standard)
// ============================================================================

let measureCtx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null;

function getMeasureCtx(): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null {
  if (measureCtx) return measureCtx;
  if (typeof OffscreenCanvas !== 'undefined') {
    measureCtx = new OffscreenCanvas(8, 8).getContext('2d');
  } else if (typeof document !== 'undefined') {
    measureCtx = document.createElement('canvas').getContext('2d');
  }
  return measureCtx;
}

export function cssFontFor(t: Pick<MgText, 'font' | 'bold' | 'italic'>, px: number): string {
  const family =
    t.font === 'serif'
      ? '"Times New Roman", Times, "Liberation Serif", serif'
      : 'Helvetica, Arial, "Liberation Sans", sans-serif';
  return `${t.italic ? 'italic ' : ''}${t.bold ? '700' : '400'} ${px}px ${family}`;
}

export function measureTextMm(
  s: string,
  pt: number,
  opts: Pick<MgText, 'font' | 'bold' | 'italic'> = {},
): number {
  const ctx = getMeasureCtx();
  const sizeMm = pt * PT_TO_MM;
  if (!ctx) return s.length * sizeMm * 0.55;
  ctx.font = cssFontFor(opts, 100);
  return (ctx.measureText(s).width / 100) * sizeMm;
}

function truncateToWidth(
  s: string,
  pt: number,
  maxMm: number,
  opts: Pick<MgText, 'font' | 'bold' | 'italic'> = {},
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
  opts: Pick<MgText, 'font' | 'bold' | 'italic'> = {},
): string[] {
  const lines: string[] = [];
  for (const para of s.split(/\r?\n/)) {
    const words = para.split(/\s+/).filter(Boolean);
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
  projection: { isUtm: boolean; zone: number | null; hemisphere: 'N' | 'S' | null };
  legendEntries: LegendEntry[];
  basemapCredits: string;
  date: Date;
}

const INK = '#1a1a1a';
const INK_SOFT = '#3d3d3d';
const RED = '#b3261e';
const BROWN = '#8a4b14';
const BLUE = '#1f5fa8';

// ============================================================================
// Outils géodésiques
// ============================================================================

const DEG = Math.PI / 180;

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

  text(x: number, y: number, s: string, pt: number, o: Omit<MgText, 'k' | 'x' | 'y' | 's' | 'pt'> = {}): void {
    if (!s) return;
    this.prims.push({ k: 'text', x, y, s, pt: pt * this.fs, color: INK, ...o });
  }

  /** Largeur (mm) d'un texte au corps `pt` (déjà multiplié par formatScale en interne). */
  w(s: string, pt: number, o: Pick<MgText, 'font' | 'bold' | 'italic'> = {}): number {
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

  circle(cx: number, cy: number, r: number, o: { stroke?: string; fill?: string; lw?: number; fa?: number; sa?: number }): void {
    this.prims.push({ k: 'circle', cx, cy, r, stroke: o.stroke, fill: o.fill, fa: o.fa, sa: o.sa, lw: (o.lw ?? 0.2) * this.fs });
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

function drawGraticuleTicks(p: Painter, ctx: MarginaliaContext): void {
  const { mapLeftMm: L, mapTopMm: T, mapWidthMm: W, mapHeightMm: H } = ctx.sheet;
  const fs = p.fs;

  type Edge = { axis: 'lon' | 'lat'; a: MmPt; b: MmPt; inward: MmPt; labelSide: 'top' | 'bottom' | 'left' | 'right' };
  const edges: Edge[] = [
    { axis: 'lon', a: [L, T], b: [L + W, T], inward: [0, 1], labelSide: 'top' },
    { axis: 'lon', a: [L, T + H], b: [L + W, T + H], inward: [0, -1], labelSide: 'bottom' },
    { axis: 'lat', a: [L, T], b: [L, T + H], inward: [1, 0], labelSide: 'left' },
    { axis: 'lat', a: [L + W, T], b: [L + W, T + H], inward: [-1, 0], labelSide: 'right' },
  ];

  for (const e of edges) {
    const N = 240;
    const samples: Array<{ pos: MmPt; v: number }> = [];
    for (let i = 0; i <= N; i++) {
      const t = i / N;
      const pos: MmPt = [e.a[0] + (e.b[0] - e.a[0]) * t, e.a[1] + (e.b[1] - e.a[1]) * t];
      const ll = ctx.sheetMmToLonLat(pos[0], pos[1]);
      if (!ll) continue;
      samples.push({ pos, v: e.axis === 'lon' ? ll[0] : ll[1] });
    }
    if (samples.length < 2) continue;

    const lenMm = Math.hypot(e.b[0] - e.a[0], e.b[1] - e.a[1]);
    const span = Math.abs(samples[samples.length - 1].v - samples[0].v);
    if (span <= 0) continue;
    const degPerMm = span / lenMm;
    const tickStep = ANGLE_STEPS_DEG.find((s) => s / degPerMm >= 5.5 * fs) ?? 10;
    const labelStep =
      ANGLE_STEPS_DEG.find((s) => s >= tickStep * 3 && Math.abs(s / tickStep - Math.round(s / tickStep)) < 1e-6 && s / degPerMm >= 24 * fs) ??
      tickStep * 5;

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
        // Évite les graduations collées aux angles (coordonnées d'angle déjà inscrites)
        const distA = Math.hypot(x - e.a[0], y - e.a[1]);
        const distB = Math.hypot(x - e.b[0], y - e.b[1]);
        if (distA < 3 * fs || distB < 3 * fs) continue;

        const isLabel = Math.abs(val / labelStep - Math.round(val / labelStep)) < 1e-6;
        const len = (isLabel ? 2.6 : 1.4) * fs;
        p.line([[x, y], [x + e.inward[0] * len, y + e.inward[1] * len]], isLabel ? 0.25 : 0.18);

        if (isLabel) {
          const label = formatTickAngle(val, labelStep);
          const off = len + 0.6 * fs;
          const tx = x + e.inward[0] * off;
          const ty = y + e.inward[1] * off;
          const align = e.labelSide === 'left' ? 'left' : e.labelSide === 'right' ? 'right' : 'center';
          const base = e.labelSide === 'top' ? 'top' : e.labelSide === 'bottom' ? 'bottom' : 'middle';
          p.text(tx, ty, label, 5.2, { align, base, halo: '#ffffff', color: INK_SOFT, italic: true });
        }
      }
    }
  }
}

function drawCornerCoordinates(p: Painter, ctx: MarginaliaContext): void {
  const { mapLeftMm: L, mapTopMm: T, mapWidthMm: W, mapHeightMm: H } = ctx.sheet;
  const fs = p.fs;
  const corners: Array<{ x: number; y: number; h: 'l' | 'r'; v: 't' | 'b' }> = [
    { x: L, y: T, h: 'l', v: 't' },
    { x: L + W, y: T, h: 'r', v: 't' },
    { x: L, y: T + H, h: 'l', v: 'b' },
    { x: L + W, y: T + H, h: 'r', v: 'b' },
  ];
  for (const c of corners) {
    const ll = ctx.sheetMmToLonLat(c.x + (c.h === 'l' ? 0.01 : -0.01), c.y + (c.v === 't' ? 0.01 : -0.01));
    if (!ll) continue;
    const lonTxt = formatDms(ll[0], 'E', 'O');
    const latTxt = formatDms(ll[1], 'N', 'S');
    // Longitude : dans la marge, dans le prolongement vertical de l'angle
    const ly = c.v === 't' ? c.y - 7.2 * fs : c.y + 7.2 * fs;
    p.text(c.x, ly, lonTxt, 5.6, {
      align: 'center',
      base: c.v === 't' ? 'bottom' : 'top',
      bold: true,
    });
    // Latitude : dans la marge latérale, dans le prolongement horizontal de l'angle
    const lx = c.h === 'l' ? c.x - 1.2 * fs : c.x + 1.2 * fs;
    p.text(lx, c.y + (c.v === 't' ? -1.0 : 1.0) * fs, latTxt, 5.6, {
      align: c.h === 'l' ? 'right' : 'left',
      base: c.v === 't' ? 'bottom' : 'top',
      bold: true,
    });
    // Repère d'angle : court prolongement du filet dans la marge
    const dx = c.h === 'l' ? -1 : 1;
    const dy = c.v === 't' ? -1 : 1;
    p.line([[c.x, c.y], [c.x + dx * 4 * fs, c.y]], 0.2);
    p.line([[c.x, c.y], [c.x, c.y + dy * 4 * fs]], 0.2);
  }
}

// ============================================================================
// 2. Bandeau supérieur et pied de feuille
// ============================================================================

function sheetIdentity(cfg: PrintLayoutConfig): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  if (cfg.milEdition.trim()) out.push(['ÉDITION', cfg.milEdition.trim()]);
  if (cfg.milSeries.trim()) out.push(['SÉRIE', cfg.milSeries.trim()]);
  if (cfg.milSheetNumber.trim()) out.push(['FEUILLE', cfg.milSheetNumber.trim()]);
  return out;
}

function drawHeader(p: Painter, ctx: MarginaliaContext): void {
  const { config: cfg, sheet } = ctx;
  const fs = p.fs;
  const L = sheet.mapLeftMm;
  const R = sheet.mapLeftMm + sheet.mapWidthMm;
  const yBase = 9.5 * fs;

  const classification = cfg.milClassification.trim().toUpperCase();
  if (classification) {
    p.text(sheet.widthMm / 2, 2.6 * fs, classification, 7, { align: 'center', base: 'top', bold: true, color: RED });
  }

  // Gauche : pays / région + échelle
  const country = cfg.milCountry.trim().toUpperCase();
  const scaleTxt = formatScaleDenominator(cfg.scaleDenominator).replace(' : ', ':');
  let x = L;
  if (country) {
    p.text(x, yBase, country, 9, { bold: true, base: 'alphabetic' });
    x += p.w(country, 9, { bold: true }) + 3 * fs;
  }
  p.text(x, yBase, scaleTxt, 9, { bold: true, base: 'alphabetic' });
  const leftEnd = x + p.w(scaleTxt, 9, { bold: true });

  // Droite : édition, série, feuille
  let xr = R;
  const ids = sheetIdentity(cfg);
  for (let i = ids.length - 1; i >= 0; i--) {
    const [lab, val] = ids[i];
    p.text(xr, yBase, val, 9, { bold: true, align: 'right', base: 'alphabetic' });
    xr -= p.w(val, 9, { bold: true }) + 1.2 * fs;
    p.text(xr, yBase, lab, 5.5, { align: 'right', base: 'alphabetic', color: INK_SOFT });
    xr -= p.w(lab, 5.5) + 4 * fs;
  }

  // Centre : nom de la feuille (romain gras espacé, réduit si nécessaire)
  const title = (cfg.mapTitle.trim() || 'SANS TITRE').toUpperCase();
  const spaced = title.split(' ').map((w) => w.split('').join(' ')).join('   ');
  const room = Math.max(30 * fs, 2 * Math.min(sheet.widthMm / 2 - leftEnd, xr - sheet.widthMm / 2) - 6 * fs);
  let pt = 22;
  while (pt > 9 && p.w(spaced, pt, { font: 'serif', bold: true }) > room) pt -= 1;
  p.text(sheet.widthMm / 2, 12 * fs, spaced, pt, { font: 'serif', bold: true, align: 'center', base: 'alphabetic' });
}

function drawFooter(p: Painter, ctx: MarginaliaContext): void {
  const { config: cfg, sheet } = ctx;
  const fs = p.fs;
  const y = sheet.heightMm - 3.4 * fs;
  const L = sheet.mapLeftMm;
  const R = sheet.mapLeftMm + sheet.mapWidthMm;

  const parts = [
    [cfg.mapTitle.trim().toUpperCase(), cfg.milCountry.trim().toUpperCase()].filter(Boolean).join(', '),
    cfg.milSheetNumber.trim(),
    cfg.milSeries.trim(),
    cfg.milEdition.trim() ? `ÉDITION ${cfg.milEdition.trim()}` : '',
  ].filter(Boolean);
  const leftTxt = parts.join('   ');
  p.text(L, y, leftTxt, 7.5, { bold: true, base: 'alphabetic' });
  const leftEnd = L + p.w(leftTxt, 7.5, { bold: true });

  const classification = cfg.milClassification.trim().toUpperCase();
  let centerHalf = 0;
  if (classification) {
    p.text(sheet.widthMm / 2, y, classification, 7, { align: 'center', base: 'alphabetic', bold: true, color: RED });
    centerHalf = p.w(classification, 7, { bold: true }) / 2 + 4 * fs;
  }

  const d = ctx.date;
  const dateTxt = `Édité le ${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()} — Graticule`;
  const rightStart = classification ? sheet.widthMm / 2 + centerHalf : leftEnd + 6 * fs;
  const maxW = Math.max(20 * fs, R - rightStart);
  p.text(R, y, truncateToWidth(dateTxt, 5.5 * fs, maxW), 5.5, { align: 'right', base: 'alphabetic', color: INK_SOFT });
}

// ============================================================================
// 3. Blocs de la bande inférieure
// ============================================================================

interface MarginBlock {
  id: string;
  /** Rang de suppression : plus il est élevé, plus le bloc est retiré tôt faute de place. */
  dropRank: number;
  width: number;
  draw: (x: number, y: number, w: number, h: number) => void;
}

function blockTitle(p: Painter, x: number, y: number, w: number, s: string): number {
  p.text(x + w / 2, y, s, 6.2, { bold: true, align: 'center', base: 'top' });
  return y + 6.2 * PT_TO_MM * p.fs + 1.4 * p.fs;
}

// ----- Légende + producteur ---------------------------------------------------

function makeLegendBlock(p: Painter, ctx: MarginaliaContext, inlineNotes: () => boolean): MarginBlock {
  const fs = p.fs;
  const cfg = ctx.config;
  const drawInlineNotes = (x: number, top: number, w: number, bottom: number) => {
    const lh = 4.8 * PT_TO_MM * fs + 0.6 * fs;
    const lines = notesParagraphs(ctx).flatMap((para) => wrapText(para, 4.8 * fs, w));
    const fit = Math.max(0, Math.floor((bottom - top - 1.5 * fs) / lh));
    if (fit < 1) return;
    let cy = bottom - Math.min(fit, lines.length) * lh;
    p.line([[x, cy - 0.9 * fs], [x + w, cy - 0.9 * fs]], 0.12, '#9a9a9a');
    for (const l of lines.slice(0, fit)) {
      p.text(x, cy, l, 4.8, { base: 'top', color: INK_SOFT });
      cy += lh;
    }
  };
  return {
    id: 'legend',
    dropRank: 1,
    width: 54 * fs,
    draw: (x, y, w, h) => {
      let cy = y;
      const issuer = cfg.mapIssuer.trim();
      if (issuer) {
        p.text(x, cy, 'Préparé et publié par', 5.2, { base: 'top', italic: true, color: INK_SOFT });
        cy += 5.2 * PT_TO_MM * fs + 0.6 * fs;
        p.text(x, cy, truncateToWidth(issuer.toUpperCase(), 6.4 * fs, w, { bold: true }), 6.4, { base: 'top', bold: true });
        cy += 6.4 * PT_TO_MM * fs + 0.8 * fs;
      }
      const info = cfg.milInfoDate.trim();
      if (info) {
        p.text(x, cy, truncateToWidth(`INFORMATIONS CARTOGRAPHIQUES À JOUR DE ${info.toUpperCase()}`, 5 * fs, w), 5, { base: 'top', color: INK_SOFT });
        cy += 5 * PT_TO_MM * fs + 1.6 * fs;
      }

      if (!cfg.milBlocks.legend) {
        if (inlineNotes()) drawInlineNotes(x, cy, w, y + h);
        return;
      }
      p.line([[x, cy], [x + w, cy]], 0.15);
      cy += 1.2 * fs;
      p.text(x, cy, 'LÉGENDE', 6.2, { bold: true, base: 'top' });
      cy += 6.2 * PT_TO_MM * fs + 1.2 * fs;

      const rowH = 3.4 * fs;
      const entries = ctx.legendEntries;
      // Notes reportées sous la légende quand leur bloc n'a pas trouvé place
      const notesReserve = inlineNotes() ? Math.min(h * 0.4, 14 * fs) : 0;
      const legendBottom = y + h - notesReserve;
      if (notesReserve > 0) drawInlineNotes(x, legendBottom, w, y + h);
      if (entries.length === 0) {
        p.text(x, cy, 'Aucun objet dessiné dans l’emprise.', 5, { base: 'top', italic: true, color: INK_SOFT });
        return;
      }
      const colW = w / 2 - 1.5 * fs;
      const rowsPerCol = Math.max(1, Math.floor((legendBottom - cy) / rowH));
      const cols = entries.length > rowsPerCol ? 2 : 1;
      const cw = cols === 2 ? colW : w;
      const capacity = rowsPerCol * cols;
      const shown = entries.slice(0, entries.length > capacity ? capacity - 1 : capacity);
      shown.forEach((entry, i) => {
        const col = Math.floor(i / rowsPerCol);
        const row = i % rowsPerCol;
        const ex = x + col * (colW + 3 * fs);
        const ey = cy + row * rowH;
        drawLegendSwatch(p, entry, ex, ey + 0.2 * fs, 7 * fs, rowH - 0.8 * fs);
        p.text(ex + 8.5 * fs, ey + rowH / 2 - 0.2 * fs, truncateToWidth(entry.displayLabel, 5.6 * fs, cw - 9 * fs), 5.6, { base: 'middle' });
      });
      if (shown.length < entries.length) {
        const i = shown.length;
        const col = Math.floor(i / rowsPerCol);
        const row = i % rowsPerCol;
        p.text(x + col * (colW + 3 * fs), cy + row * rowH + rowH / 2, `… et ${entries.length - shown.length} autre(s)`, 5.2, { base: 'middle', italic: true, color: INK_SOFT });
      }
    },
  };
}

function drawLegendSwatch(p: Painter, entry: LegendEntry, x: number, y: number, w: number, h: number): void {
  const pr = entry.props;
  const stroke = pr.color;
  const sa = Math.max(0, Math.min(1, pr.opacity / 100));
  const fa = Math.max(0, Math.min(1, pr.fillOpacity / 100));
  const lw = Math.max(0.15, Math.min(0.9, pr.weight * 0.18)) / p.fs;
  const dash = pr.dash === 'dash' ? [1.2 * p.fs, 0.7 * p.fs] : pr.dash === 'dot' ? [0.3 * p.fs, 0.5 * p.fs] : undefined;
  if (entry.geomType === 'Point') {
    p.circle(x + w / 2, y + h / 2, Math.min(h / 2, Math.max(0.6, pr.pointRadius * 0.16)) , {
      fill: pr.fillColor,
      fa,
      stroke: pr.weight > 0 ? stroke : undefined,
      sa,
      lw,
    });
  } else if (entry.geomType === 'LineString') {
    p.prims.push({
      k: 'path',
      pts: [
        [x, y + h * 0.75],
        [x + w * 0.35, y + h * 0.25],
        [x + w * 0.65, y + h * 0.7],
        [x + w, y + h * 0.25],
      ],
      stroke,
      sa,
      lw: lw * p.fs,
      dash,
    });
  } else if (entry.geomType === 'Circle') {
    p.circle(x + w / 2, y + h / 2, h / 2, { fill: pr.fillColor, fa, stroke: pr.weight > 0 ? stroke : undefined, sa, lw });
  } else {
    p.poly(
      [
        [x, y],
        [x + w, y],
        [x + w, y + h],
        [x, y + h],
      ],
      { fill: pr.fillColor, fa, stroke: pr.weight > 0 ? stroke : undefined, sa, lw, dash },
    );
  }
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

function makeScaleBlock(p: Painter, ctx: MarginaliaContext): MarginBlock {
  const fs = p.fs;
  const cfg = ctx.config;
  const scale = cfg.scaleDenominator;
  const target = 62 * fs;
  const bars = [
    chooseBar('Kilomètres', 1000, scale, target, fs, 'km'),
    chooseBar('Miles terrestres', 1609.344, scale, target, fs, 'mi'),
    chooseBar('Milles nautiques', 1852, scale, target, fs, 'NM'),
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
      const scaleTxt = `ÉCHELLE ${formatScaleDenominator(scale).replace(' : ', ':')}`;
      p.text(x + w / 2, y, scaleTxt, 8.5, { bold: true, align: 'center', base: 'top' });
      let cy = y + 8.5 * PT_TO_MM * fs + 4.2 * fs;
      const barsW = maxExt + maxMain + nameW + 2.2 * fs;
      const x0 = x + (w - barsW) / 2 + maxExt;
      if (cfg.milBlocks.scaleBars) {
        for (const bar of bars) {
          drawScaleBar(p, bar, x0, cy);
          cy += 4.6 * fs;
        }
      }

      cy += 0.6 * fs;
      if (cfg.milContourInterval > 0) {
        p.text(x + w / 2, cy, `ÉQUIDISTANCE DES COURBES : ${cfg.milContourInterval} MÈTRES`, 6.2, { bold: true, align: 'center', base: 'top', color: BROWN });
        cy += 6.2 * PT_TO_MM * fs + 0.8 * fs;
      }
      p.text(x + w / 2, cy, 'ALTITUDES EN MÈTRES', 5.6, { bold: true, align: 'center', base: 'top', color: RED });
      cy += 5.6 * PT_TO_MM * fs + 1.6 * fs;

      if (!showGeo) return;
      const proj = ctx.projection;
      const rows: Array<[string, string]> = [
        ['ELLIPSOÏDE', 'WGS 84'],
        ['SYSTÈME GÉODÉSIQUE', 'WORLD GEODETIC SYSTEM 1984 (WGS 84)'],
        ['PROJECTION', proj.isUtm ? 'MERCATOR TRANSVERSE (UTM)' : 'MERCATOR SPHÉRIQUE (EPSG:3857)'],
        [
          'CARROYAGE',
          proj.isUtm
            ? `${cfg.gridType === 'mgrs' ? 'MGRS / ' : ''}UTM FUSEAU ${proj.zone}${proj.hemisphere === 'S' ? ' SUD' : ''}`
            : 'GÉOGRAPHIQUE WGS 84',
        ],
        ['RÉFÉRENCE ALTIMÉTRIQUE', (cfg.milVerticalDatum.trim() || 'NIVEAU MOYEN DES MERS').toUpperCase()],
      ];
      const labW = Math.max(...rows.map(([l]) => p.w(l, 5, { bold: true })));
      const rowH = 5 * PT_TO_MM * fs + 0.9 * fs;
      const tx = x + 2 * fs;
      for (const [lab, val] of rows) {
        p.text(tx, cy, lab, 5, { bold: true, base: 'top' });
        const dotsX0 = tx + labW + 1 * fs;
        p.line([[dotsX0, cy + 1.5 * fs], [dotsX0 + 4 * fs, cy + 1.5 * fs]], 0.12, INK_SOFT, [0.3 * fs, 0.6 * fs]);
        p.text(dotsX0 + 5 * fs, cy, truncateToWidth(val, 5 * fs, x + w - dotsX0 - 6 * fs), 5, { base: 'top' });
        cy += rowH;
      }
    },
  };
}

// ----- Diagramme de déclinaison (Nord géographique / quadrillage / magnétique) -----

function makeDeclinationBlock(p: Painter, ctx: MarginaliaContext): MarginBlock | null {
  const fs = p.fs;
  const { sheet } = ctx;
  const center = ctx.sheetMmToLonLat(sheet.mapLeftMm + sheet.mapWidthMm / 2, sheet.mapTopMm + sheet.mapHeightMm / 2);
  if (!center) return null;
  const [lon, lat] = center;
  const conv = gridConvergenceDeg(lon, lat, ctx.projection.isUtm ? ctx.projection.zone : null);
  const mag = declinationDeg(lon, lat, ctx.date);

  return {
    id: 'declination',
    dropRank: 2,
    width: 42 * fs,
    draw: (x, y, w, h) => {
      const year = ctx.date.getFullYear();
      let cy = blockTitle(p, x, y, w, `DÉCLINAISON ${year}`);
      const textLines: string[] = [];
      if (mag) {
        const gm = mag.decl - conv;
        textLines.push(`Nm/NG : ${formatAngleShort(mag.decl)} ${mag.decl >= 0 ? 'E' : 'O'} (${toMils(mag.decl)} ‰)`);
        if (ctx.projection.isUtm) {
          textLines.push(`Nq/NG : ${formatAngleShort(conv)} ${conv >= 0 ? 'E' : 'O'} (${toMils(conv)} ‰)`);
          textLines.push(`Nm/Nq : ${formatAngleShort(gm)} ${gm >= 0 ? 'E' : 'O'} (${toMils(gm)} ‰)`);
        }
        const ann = mag.annual * 60;
        textLines.push(`Variation annuelle : ${ann >= 0 ? '+' : '-'}${Math.abs(ann).toFixed(1).replace('.', ',')}' ${ann >= 0 ? 'E' : 'O'}`);
        textLines.push(`Modèle ${mag.model.replace('WMM-', 'WMM ')} au centre de la feuille`);
      } else {
        textLines.push('Déclinaison indisponible');
      }

      const lineH = 5 * PT_TO_MM * fs + 0.7 * fs;
      const textH = textLines.length * lineH;
      const diagH = Math.max(8 * fs, h - (cy - y) - textH - 1.5 * fs);
      const baseX = x + w / 2;
      const baseY = cy + diagH;
      const len = diagH - 3.2 * fs;

      // Angles exagérés pour la lisibilité lorsqu'ils sont trop faibles
      const minSep = 7;
      const show = (a: number) => (Math.abs(a) < 0.02 ? 0 : Math.sign(a) * Math.max(Math.abs(a), minSep));
      let aGrid = ctx.projection.isUtm ? show(conv) : 0;
      let aMag = mag ? show(mag.decl) : 0;
      if (mag && ctx.projection.isUtm && Math.abs(aMag - aGrid) < minSep) {
        aMag = aGrid + (mag.decl - conv >= 0 ? minSep : -minSep);
      }
      if (aGrid === 0 && ctx.projection.isUtm && Math.abs(conv) >= 0.02) aGrid = Math.sign(conv) * minSep;
      const exaggerated =
        (mag && Math.abs(Math.abs(aMag) - Math.abs(mag.decl)) > 0.5) || Math.abs(Math.abs(aGrid) - Math.abs(conv)) > 0.5;

      const tip = (a: number, l: number): MmPt => [baseX + Math.sin(a * DEG) * l, baseY - Math.cos(a * DEG) * l];

      // Nord géographique : filet + étoile
      const tTop = tip(0, len);
      p.line([[baseX, baseY], tTop], 0.25);
      drawStar(p, tTop[0], tTop[1] - 1.3 * fs, 1.2 * fs);
      p.text(tTop[0], tTop[1] - 2.9 * fs, 'NG', 5, { align: 'center', base: 'bottom', bold: true });

      if (ctx.projection.isUtm) {
        const g = tip(aGrid, len * 0.92);
        p.line([[baseX, baseY], g], 0.25, BLUE);
        p.text(g[0] + (aGrid >= 0 ? 0.8 : -0.8) * fs, g[1] - 0.4 * fs, 'Nq', 5, { align: aGrid >= 0 ? 'left' : 'right', base: 'bottom', bold: true, color: BLUE });
      }
      if (mag) {
        const m = tip(aMag, len * 0.84);
        p.line([[baseX, baseY], m], 0.25);
        // Demi-flèche magnétique
        const back = tip(aMag, len * 0.84 - 2.4 * fs);
        const perp: MmPt = [Math.cos(aMag * DEG) * 0.9 * fs, Math.sin(aMag * DEG) * 0.9 * fs];
        p.poly([m, back, [back[0] + perp[0] * (aMag >= 0 ? -1 : 1), back[1] + perp[1] * (aMag >= 0 ? -1 : 1)]], { fill: INK, stroke: INK, lw: 0.1 });
        p.text(m[0] + (aMag >= 0 ? 0.8 : -0.8) * fs, m[1], 'Nm', 5, { align: aMag >= 0 ? 'left' : 'right', base: 'middle', bold: true });
      }
      if (exaggerated) {
        p.text(x + w / 2, baseY + 0.5 * fs, '(angles non à l’échelle)', 4.4, { align: 'center', base: 'top', italic: true, color: INK_SOFT });
      }

      let ty = baseY + 2.6 * fs;
      for (const l of textLines) {
        p.text(x + w / 2, ty, truncateToWidth(l, 5 * fs, w), 5, { align: 'center', base: 'top' });
        ty += lineH;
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

// ----- Référence de carroyage MGRS ---------------------------------------------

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
  const precision = cfg.scaleDenominator <= 15000 ? 4 : cfg.scaleDenominator <= 150000 ? 3 : 2;
  const center = ctx.sheetMmToLonLat(sheet.mapLeftMm + sheet.mapWidthMm / 2, sheet.mapTopMm + sheet.mapHeightMm / 2);
  if (!center) return null;
  let sample: ReturnType<typeof parseMgrs> = null;
  try {
    sample = parseMgrs(toMgrs(center, precision));
  } catch {
    sample = null;
  }
  if (!sample) return null;

  // Inventaire des zones et carrés de 100 km présents dans l'emprise
  const squares = new Map<string, Set<string>>();
  for (let i = 0; i <= 6; i++) {
    for (let j = 0; j <= 6; j++) {
      const ll = ctx.sheetMmToLonLat(
        sheet.mapLeftMm + (sheet.mapWidthMm * i) / 6,
        sheet.mapTopMm + (sheet.mapHeightMm * j) / 6,
      );
      if (!ll) continue;
      try {
        const r = parseMgrs(toMgrs(ll, 0));
        if (!r) continue;
        if (!squares.has(r.gzd)) squares.set(r.gzd, new Set());
        squares.get(r.gzd)!.add(r.sq);
      } catch {
        /* hors domaine MGRS */
      }
    }
  }

  const unitLabel = precision === 4 ? '10 m' : precision === 3 ? '100 m' : '1 km';
  return {
    id: 'gridref',
    dropRank: 3,
    width: 54 * fs,
    draw: (x, y, w, h) => {
      let cy = blockTitle(p, x, y, w, 'RÉFÉRENCE DE CARROYAGE');
      const lh = 5 * PT_TO_MM * fs + 0.75 * fs;

      // Désignation des zones et carrés de 100 000 m (cases encadrées)
      p.text(x, cy, 'Zone et carrés de 100 000 m :', 5, { base: 'top', italic: true, color: INK_SOFT });
      cy += lh;
      let bx = x;
      const boxH = 4.2 * fs;
      for (const [gzd, sqs] of squares) {
        const gw = p.w(gzd, 7, { bold: true }) + 2.4 * fs;
        p.rect(bx, cy, gw, boxH, { stroke: INK, lw: 0.2 });
        p.text(bx + gw / 2, cy + boxH / 2, gzd, 7, { bold: true, align: 'center', base: 'middle' });
        bx += gw + 1 * fs;
        for (const sq of [...sqs].sort()) {
          const sw = p.w(sq, 7, { bold: true }) + 2.4 * fs;
          if (bx + sw > x + w) break;
          p.rect(bx, cy, sw, boxH, { stroke: INK, lw: 0.2, fill: '#ececec' });
          p.text(bx + sw / 2, cy + boxH / 2, sq, 7, { bold: true, align: 'center', base: 'middle' });
          bx += sw + 1 * fs;
        }
        bx += 2 * fs;
      }
      cy += boxH + 1.6 * fs;

      // Exemple de lecture (point au centre de la feuille)
      p.text(x, cy, `EXEMPLE — centre de la feuille, précision ${unitLabel} :`, 5, { base: 'top', bold: true });
      cy += lh;
      const steps = [
        `1. Abscisse (ligne verticale à gauche + estimation) : ${sample.e}`,
        `2. Ordonnée (ligne horizontale au-dessous + estimation) : ${sample.n}`,
        `3. Référence dans le carré : ${sample.sq} ${sample.e} ${sample.n}`,
      ];
      for (const s of steps) {
        if (cy + lh > y + h - lh * 1.4) break;
        p.text(x, cy, truncateToWidth(s, 5 * fs, w), 5, { base: 'top' });
        cy += lh;
      }
      const full = `${sample.gzd} ${sample.sq} ${sample.e} ${sample.n}`;
      const fw = p.w(full, 7, { bold: true }) + 3 * fs;
      p.rect(x, cy + 0.2 * fs, fw, 4.2 * fs, { stroke: INK, lw: 0.25 });
      p.text(x + fw / 2, cy + 2.3 * fs, full, 7, { bold: true, align: 'center', base: 'middle' });
      p.text(x + fw + 1.5 * fs, cy + 2.3 * fs, 'référence complète', 4.8, { base: 'middle', italic: true, color: INK_SOFT });
    },
  };
}

// ----- Guide des pentes ------------------------------------------------------

function makeSlopeBlock(p: Painter, ctx: MarginaliaContext): MarginBlock | null {
  const cfg = ctx.config;
  if (!(cfg.milContourInterval > 0)) return null;
  const fs = p.fs;
  const CI = cfg.milContourInterval;
  const scale = cfg.scaleDenominator;
  const distMm = (deg: number) => ((CI / Math.tan(deg * DEG)) * 1000) / scale;
  const candidates = [0.5, 1, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 25, 30, 35, 40, 45];

  return {
    id: 'slope',
    dropRank: 4,
    width: 40 * fs,
    draw: (x, y, w, h) => {
      let cy = blockTitle(p, x, y, w, 'GUIDE DES PENTES');
      p.text(x + w / 2, cy, 'écart entre deux courbes consécutives', 4.6, { align: 'center', base: 'top', italic: true, color: INK_SOFT });
      cy += 4.6 * PT_TO_MM * fs + 3.2 * fs;
      const bottomPad = 6.2 * fs;
      const maxH = y + h - cy - bottomPad;
      const slopes = candidates.filter((d) => distMm(d) <= maxH && distMm(d) >= 0.5 * fs).slice(0, 10);
      if (slopes.length < 2) {
        p.text(x + w / 2, cy + 2 * fs, 'Non représentable à cette échelle', 5, { align: 'center', base: 'top', italic: true });
        return;
      }
      const baseY = cy + maxH;
      const x0 = x + 4 * fs;
      const step = (w - 8 * fs) / (slopes.length - 1);
      const tops: MmPt[] = [];
      slopes.forEach((d, i) => {
        const lx = x0 + i * step;
        const top = baseY - distMm(d);
        p.line([[lx, baseY], [lx, top]], 0.18);
        tops.push([lx, top]);
        p.text(lx, baseY + 0.8 * fs, `${String(d).replace('.', ',')}°`, 4.6, { align: 'center', base: 'top' });
        const pct = Math.round(Math.tan(d * DEG) * 100);
        p.text(lx, baseY + 3.2 * fs, `${pct}%`, 4.2, { align: 'center', base: 'top', color: INK_SOFT });
      });
      p.line([[x0, baseY], [x0 + step * (slopes.length - 1), baseY]], 0.25);
      p.line(tops, 0.2, BROWN);
    },
  };
}

// ----- Tableau d'assemblage ---------------------------------------------------

function makeAdjoiningBlock(p: Painter, ctx: MarginaliaContext): MarginBlock {
  const fs = p.fs;
  const cfg = ctx.config;
  return {
    id: 'adjoining',
    dropRank: 5,
    width: 30 * fs,
    draw: (x, y, w, h) => {
      const cy = blockTitle(p, x, y, w, 'ASSEMBLAGE');
      const cell = Math.min((w - 2 * fs) / 3, (h - (cy - y) - 1 * fs) / 3);
      const gx = x + (w - cell * 3) / 2;
      const order = [0, 1, 2, 3, -1, 4, 5, 6, 7];
      order.forEach((idx, k) => {
        const r = Math.floor(k / 3);
        const c = k % 3;
        const cx = gx + c * cell;
        const cyy = cy + r * cell;
        const isCenter = idx === -1;
        p.rect(cx, cyy, cell, cell, { stroke: INK, lw: isCenter ? 0.35 : 0.18, fill: isCenter ? '#d9d9d9' : undefined });
        const label = isCenter ? cfg.milSheetNumber.trim() : (cfg.milAdjoining[idx] ?? '').trim();
        if (label) {
          const pt = isCenter ? 5.6 : 5;
          p.text(cx + cell / 2, cyy + cell / 2, truncateToWidth(label, pt * fs, cell - 0.8 * fs, { bold: isCenter }), pt, {
            align: 'center',
            base: 'middle',
            bold: isCenter,
          });
        }
      });
    },
  };
}

// ----- Notes et sources --------------------------------------------------------

function notesParagraphs(ctx: MarginaliaContext): string[] {
  const cfg = ctx.config;
  const paras: string[] = [];
  if (cfg.milNotes.trim()) paras.push(cfg.milNotes.trim());
  if (cfg.mapCredits.trim()) paras.push(cfg.mapCredits.trim());
  paras.push(`Fond cartographique : ${ctx.basemapCredits}.`);
  paras.push('Les limites représentées ne font pas autorité.');
  return paras;
}

function makeNotesBlock(p: Painter, ctx: MarginaliaContext): MarginBlock {
  const fs = p.fs;
  return {
    id: 'notes',
    dropRank: 6,
    width: 44 * fs,
    draw: (x, y, w, h) => {
      let cy = blockTitle(p, x, y, w, 'NOTES');
      const lh = 5 * PT_TO_MM * fs + 0.7 * fs;
      for (const para of notesParagraphs(ctx)) {
        for (const l of wrapText(para, 5 * fs, w)) {
          if (cy + lh > y + h) return;
          p.text(x, cy, l, 5, { base: 'top' });
          cy += lh;
        }
        cy += 0.6 * fs;
      }
    },
  };
}

// ============================================================================
// Point d'entrée
// ============================================================================

export function buildMilitaryMarginalia(ctx: MarginaliaContext): MgPrim[] {
  const { sheet, config: cfg } = ctx;
  const fs = sheet.formatScale;
  const p = new Painter(fs);
  const L = sheet.mapLeftMm;
  const T = sheet.mapTopMm;
  const W = sheet.mapWidthMm;
  const H = sheet.mapHeightMm;

  // Filet du cadre (neatline) noir
  p.rect(L, T, W, H, { stroke: INK, lw: 0.35 });

  if (cfg.milBlocks.graticuleTicks) drawGraticuleTicks(p, ctx);
  if (cfg.milBlocks.cornerCoords) drawCornerCoordinates(p, ctx);
  drawHeader(p, ctx);
  drawFooter(p, ctx);

  // Bande inférieure : sélection des blocs selon la place disponible
  const bandTop = T + H + 10.5 * fs;
  const bandBottom = sheet.heightMm - 7.2 * fs;
  const bandH = bandBottom - bandTop;
  if (bandH < 12 * fs) return p.prims;

  let notesDropped = false;
  const candidates: Array<MarginBlock | null> = [
    makeLegendBlock(p, ctx, () => notesDropped),
    makeScaleBlock(p, ctx),
    cfg.milBlocks.declination ? makeDeclinationBlock(p, ctx) : null,
    cfg.milBlocks.gridReference ? makeGridRefBlock(p, ctx) : null,
    cfg.milBlocks.slopeGuide ? makeSlopeBlock(p, ctx) : null,
    cfg.milBlocks.adjoiningSheets ? makeAdjoiningBlock(p, ctx) : null,
    cfg.milBlocks.notes ? makeNotesBlock(p, ctx) : null,
  ];
  let blocks = candidates.filter((b): b is MarginBlock => b !== null);
  const minGap = 3.5 * fs;
  const avail = W;
  const totalWidth = (bs: MarginBlock[]) => bs.reduce((s, b) => s + b.width, 0) + minGap * (bs.length - 1);
  while (blocks.length > 1 && totalWidth(blocks) > avail) {
    const worst = blocks.reduce((a, b) => (b.dropRank > a.dropRank ? b : a));
    blocks = blocks.filter((b) => b !== worst);
  }

  notesDropped = cfg.milBlocks.notes && !blocks.some((b) => b.id === 'notes');

  const used = blocks.reduce((s, b) => s + b.width, 0);
  const gap = blocks.length > 1 ? Math.max(minGap, (avail - used) / (blocks.length - 1)) : 0;
  let x = L;
  blocks.forEach((b, i) => {
    b.draw(x, bandTop, b.width, bandH);
    x += b.width;
    if (i < blocks.length - 1) {
      // Filet vertical discret entre deux blocs
      const sepX = x + gap / 2;
      p.line([[sepX, bandTop], [sepX, bandBottom]], 0.12, '#9a9a9a');
      x += gap;
    }
  });

  return p.prims;
}

// ============================================================================
// Peinture Canvas 2D (aperçu écran)
// ============================================================================

export function paintMarginaliaOnCanvas(
  ctx: CanvasRenderingContext2D,
  prims: MgPrim[],
  originX: number,
  originY: number,
  pxPerMm: number,
): void {
  const X = (v: number) => originX + v * pxPerMm;
  const Y = (v: number) => originY + v * pxPerMm;
  ctx.save();
  ctx.lineCap = 'butt';
  ctx.lineJoin = 'miter';
  for (const pr of prims) {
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
    } else if (pr.k === 'circle') {
      ctx.beginPath();
      ctx.arc(X(pr.cx), Y(pr.cy), Math.max(0.5, pr.r * pxPerMm), 0, Math.PI * 2);
      if (pr.fill) {
        ctx.globalAlpha = pr.fa ?? 1;
        ctx.fillStyle = pr.fill;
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
      if (pr.halo) {
        ctx.strokeStyle = pr.halo;
        ctx.lineWidth = Math.max(1, px * 0.22);
        ctx.lineJoin = 'round';
        ctx.strokeText(pr.s, X(pr.x), Y(pr.y));
        ctx.lineJoin = 'miter';
      }
      ctx.fillStyle = pr.color ?? INK;
      ctx.fillText(pr.s, X(pr.x), Y(pr.y));
    }
  }
  ctx.restore();
}
