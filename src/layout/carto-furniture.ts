import type Feature from 'ol/Feature.js';
import type { Geometry } from 'ol/geom.js';
import Point from 'ol/geom/Point.js';
import LineString from 'ol/geom/LineString.js';
import Polygon, { fromCircle } from 'ol/geom/Polygon.js';
import Circle from 'ol/geom/Circle.js';
import type { Extent } from 'ol/extent.js';
import { intersects as extentsIntersect } from 'ol/extent.js';
import { toLonLat, transformExtent } from 'ol/proj.js';
import {
  bboxPolygon,
  booleanIntersects,
  lineString as turfLineString,
  point as turfPoint,
  polygon as turfPolygon,
} from '@turf/turf';

import type {
  CornerPosition,
  DashStyle,
  FeatureStyleProps,
  NorthArrowStyle,
} from '../types.ts';
import { CSS_DPI, formatScaleDenominator, type ScreenBox } from './paper-math.ts';
import { drawRoundedRectPath, extractStyleProps, hexToRgba } from '../map/styles.ts';
import { getGeometryLabelFr } from '../map/geometry-utils.ts';

export interface OccupiedCornerBox {
  pos: CornerPosition;
  rect: ScreenBox;
}

export interface FurnitureRenderOptions {
  /** Pixels par millimètre papier */
  pxPerMm: number;
  /** Coefficient d'échelle progressif selon le format ISO (A3=1.0 .. A0=1.75) */
  formatScale?: number;
}

export interface ExactScaleBarSpec {
  totalMeters: number;
  segments: number;
  barWidthMm: number;
  labelMid: string;
  labelMax: string;
}

export interface CartoucheMeta {
  mapIssuer: string;
  mapTitle: string;
  scaleDenominator: number;
  formatLabel: string;
  crsLabel: string;
  dateLabel: string;
  creditsLabel: string;
}

export interface LegendEntry {
  signature: string;
  geomType: string;
  count: number;
  props: FeatureStyleProps;
  autoLabel: string;
  displayLabel: string;
}

/**
 * Filtre topologique précis (via `@turf/turf` `booleanIntersects` en WGS84) ne retenant
 * que les entités visibles qui intersectent réellement le cadre imprimable de la feuille.
 *
 * `sheetExtent3857` est l'emprise canonique de la feuille (EPSG:3857). `sourceProjection`
 * est la projection dans laquelle sont exprimées les géométries des entités (projection
 * active de la vue : EPSG:3857 ou fuseau UTM/MGRS). Les coordonnées sont converties dans le
 * bon CRS pour le pré-filtre d'emprise comme pour le test topologique WGS84.
 */
export function filterFeaturesInSheetExtent(
  features: Feature<Geometry>[],
  sheetExtent3857?: Extent | null,
  sourceProjection = 'EPSG:3857',
): Feature<Geometry>[] {
  if (!sheetExtent3857) return features;

  const sheetExtent =
    sourceProjection === 'EPSG:3857'
      ? sheetExtent3857
      : transformExtent(sheetExtent3857, 'EPSG:3857', sourceProjection);
  const [minLon, minLat] = toLonLat([sheetExtent3857[0], sheetExtent3857[1]]);
  const [maxLon, maxLat] = toLonLat([sheetExtent3857[2], sheetExtent3857[3]]);
  const sheetPolyWgs84 = bboxPolygon([
    Math.min(minLon, maxLon),
    Math.min(minLat, maxLat),
    Math.max(minLon, maxLon),
    Math.max(minLat, maxLat),
  ]);

  return features.filter((feat) => {
    const geom = feat.getGeometry();
    if (!geom) return false;
    if (!extentsIntersect(geom.getExtent(), sheetExtent)) {
      return false;
    }

    try {
      if (geom instanceof Point) {
        const [lon, lat] = toLonLat(geom.getCoordinates(), sourceProjection);
        return booleanIntersects(turfPoint([lon, lat]), sheetPolyWgs84);
      }
      if (geom instanceof LineString) {
        const coords = geom.getCoordinates().map((c) => toLonLat(c, sourceProjection));
        if (coords.length < 2) return true;
        return booleanIntersects(turfLineString(coords), sheetPolyWgs84);
      }
      if (geom instanceof Polygon) {
        const rings = geom
          .getCoordinates()
          .map((ring) => ring.map((c) => toLonLat(c, sourceProjection)));
        if (!rings[0] || rings[0].length < 4) return true;
        return booleanIntersects(turfPolygon(rings), sheetPolyWgs84);
      }
      if (geom instanceof Circle) {
        const approx = fromCircle(geom, 32);
        const rings = approx
          .getCoordinates()
          .map((ring) => ring.map((c) => toLonLat(c, sourceProjection)));
        return booleanIntersects(turfPolygon(rings), sheetPolyWgs84);
      }
    } catch {
      return true;
    }
    return true;
  });
}

/**
 * Génère dynamiquement les entrées de légende à partir des symboles et styles
 * distincts présents et visibles dans l'emprise retenue.
 */
export function extractLegendEntries(
  features: Feature<Geometry>[],
  customLabels: ReadonlyMap<string, string>,
  filterExtent3857?: Extent | null,
  sourceProjection = 'EPSG:3857',
): LegendEntry[] {
  const candidates = filterExtent3857
    ? filterFeaturesInSheetExtent(features, filterExtent3857, sourceProjection)
    : features;

  const groups = new Map<
    string,
    { geomType: string; props: FeatureStyleProps; names: string[]; count: number }
  >();

  for (const feat of candidates) {
    const props = extractStyleProps(feat);
    if (!props.visible || props.isFreeLabel) continue;
    const geomType = feat.getGeometry()?.getType() ?? 'Polygon';

    let signature: string;
    if (geomType === 'Point') {
      signature = [
        'Point',
        props.color.toLowerCase(),
        props.opacity,
        props.weight,
        props.fillColor.toLowerCase(),
        props.fillOpacity,
        props.pointRadius,
      ].join('|');
    } else if (geomType === 'LineString') {
      signature = [
        'LineString',
        props.color.toLowerCase(),
        props.opacity,
        props.weight,
        props.dash,
      ].join('|');
    } else {
      signature = [
        geomType,
        props.color.toLowerCase(),
        props.opacity,
        props.weight,
        props.dash,
        props.fillColor.toLowerCase(),
        props.fillOpacity,
      ].join('|');
    }

    const displayName =
      props.name.trim() ||
      props.labelText.split('\n')[0]?.trim() ||
      getGeometryLabelFr(geomType);

    const existing = groups.get(signature);
    if (existing) {
      existing.count += 1;
      existing.names.push(displayName);
    } else {
      groups.set(signature, {
        geomType,
        props,
        names: [displayName],
        count: 1,
      });
    }
  }

  const entries: LegendEntry[] = [];
  for (const [signature, g] of groups.entries()) {
    const typeLabelPlural =
      g.geomType === 'Point'
        ? 'Points'
        : g.geomType === 'LineString'
          ? 'Lignes'
          : g.geomType === 'Circle'
            ? 'Cercles'
            : 'Polygones';

    const autoLabel =
      g.count === 1 ? g.names[0] : `${typeLabelPlural} (${g.count})`;

    const custom = customLabels.get(signature);
    const displayLabel = custom !== undefined && custom.trim() !== '' ? custom : autoLabel;

    entries.push({
      signature,
      geomType: g.geomType,
      count: g.count,
      props: g.props,
      autoLabel,
      displayLabel,
    });
  }

  return entries;
}

/**
 * Retire de la légende les entrées dont la signature a été volontairement masquée.
 * Les entités restent rendues sur la carte et dans le PDF ; seule leur ligne de légende
 * disparaît de l'aperçu de la feuille et de l'export.
 */
export function filterHiddenLegendEntries(
  entries: LegendEntry[],
  hiddenSignatures: readonly string[] | undefined,
): LegendEntry[] {
  if (!hiddenSignatures || hiddenSignatures.length === 0) return entries;
  const hidden = new Set(hiddenSignatures);
  return entries.filter((entry) => !hidden.has(entry.signature));
}

/**
 * Applique l'ordre personnalisé mémorisé (signatures) aux entrées de légende.
 * Les entrées non listées conservent leur ordre d'apparition à la suite.
 */
export function applyLegendOrder(
  entries: LegendEntry[],
  order: readonly string[] | undefined,
): LegendEntry[] {
  if (!order || order.length === 0 || entries.length < 2) return entries;

  const rank = new Map<string, number>();
  for (const signature of order) {
    if (!rank.has(signature)) rank.set(signature, rank.size);
  }
  if (rank.size === 0) return entries;

  return entries
    .map((entry, index) => ({
      entry,
      index,
      rank: rank.get(entry.signature) ?? Number.MAX_SAFE_INTEGER,
    }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ entry }) => entry);
}

export function createLegendSwatchSvg(entry: LegendEntry): string {
  const p = entry.props;
  const stroke = hexToRgba(p.color, p.opacity);
  const fill = hexToRgba(p.fillColor, p.fillOpacity);
  const dashAttr =
    p.dash === 'dash'
      ? 'stroke-dasharray="5,3"'
      : p.dash === 'dot'
        ? 'stroke-dasharray="2,2.5"'
        : '';
  const sw = Math.max(1, Math.min(3.5, p.weight));

  if (entry.geomType === 'Point') {
    const r = Math.max(3.5, Math.min(8, p.pointRadius * 0.75));
    return `<svg width="28" height="20" viewBox="0 0 28 20" aria-hidden="true">
      <circle cx="14" cy="10" r="${r}" fill="${fill}" stroke="${p.weight > 0 ? stroke : 'none'}" stroke-width="${sw}" />
    </svg>`;
  }

  if (entry.geomType === 'LineString') {
    return `<svg width="28" height="20" viewBox="0 0 28 20" aria-hidden="true">
      <line x1="3" y1="14" x2="11" y2="6" stroke="${stroke}" stroke-width="${sw}" ${dashAttr} stroke-linecap="round" />
      <line x1="11" y1="6" x2="18" y2="13" stroke="${stroke}" stroke-width="${sw}" ${dashAttr} stroke-linecap="round" />
      <line x1="18" y1="13" x2="25" y2="6" stroke="${stroke}" stroke-width="${sw}" ${dashAttr} stroke-linecap="round" />
    </svg>`;
  }

  if (entry.geomType === 'Circle') {
    return `<svg width="28" height="20" viewBox="0 0 28 20" aria-hidden="true">
      <circle cx="14" cy="10" r="7.5" fill="${fill}" stroke="${p.weight > 0 ? stroke : 'none'}" stroke-width="${sw}" ${dashAttr} />
    </svg>`;
  }

  return `<svg width="28" height="20" viewBox="0 0 28 20" aria-hidden="true">
    <rect x="3.5" y="3.5" width="21" height="13" rx="1.5" fill="${fill}" stroke="${p.weight > 0 ? stroke : 'none'}" stroke-width="${sw}" ${dashAttr} />
  </svg>`;
}

export function getNorthArrowPreviewSvg(style: NorthArrowStyle): string {
  if (style === 'classic') {
    return `<svg width="24" height="28" viewBox="0 0 24 28" aria-hidden="true">
      <text x="12" y="7" text-anchor="middle" font-size="7.5" font-weight="800" fill="currentColor">N</text>
      <polygon points="12,9 6.5,25 12,21" fill="currentColor" stroke="currentColor" stroke-width="0.9" stroke-linejoin="round"/>
      <polygon points="12,9 17.5,25 12,21" fill="none" stroke="currentColor" stroke-width="0.9" stroke-linejoin="round"/>
    </svg>`;
  }
  if (style === 'minimal') {
    return `<svg width="24" height="28" viewBox="0 0 24 28" aria-hidden="true">
      <text x="12" y="7" text-anchor="middle" font-size="7.5" font-weight="800" fill="currentColor">N</text>
      <line x1="12" y1="10" x2="12" y2="25" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
      <polyline points="7.5,15.5 12,10 16.5,15.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
      <line x1="8.5" y1="19.5" x2="15.5" y2="19.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>
    </svg>`;
  }
  return `<svg width="24" height="28" viewBox="0 0 24 28" aria-hidden="true">
    <text x="12" y="6.5" text-anchor="middle" font-size="6.8" font-weight="800" fill="currentColor">N</text>
    <circle cx="12" cy="17.5" r="7.2" fill="none" stroke="currentColor" stroke-width="1"/>
    <polygon points="12,8.5 14,17.5 12,16 10,17.5" fill="currentColor"/>
    <polygon points="12,26.5 13.6,17.5 12,19 10.4,17.5" fill="none" stroke="currentColor" stroke-width="0.8"/>
    <line x1="3.8" y1="17.5" x2="20.2" y2="17.5" stroke="currentColor" stroke-width="0.9"/>
  </svg>`;
}

/**
 * Dessine l'aperçu WYSIWYG de la feuille ISO complète :
 * - masque semi-opaque extérieur à la feuille ISO,
 * - marge blanche ISO périphérique accueillant les coordonnées tournées à ±90°,
 * - filet accent Graticule du cadre cartographique utile (`box`), hirondelles de coupe et réticule 1:1.
 */
export function drawSheetMaskAndFrame(
  ctx: CanvasRenderingContext2D,
  viewportW: number,
  viewportH: number,
  box: ScreenBox,
  options: {
    marginPx: number;
    /** Marges asymétriques (gabarit militaire) ; à défaut, `marginPx` sur les 4 côtés. */
    marginsPx?: { top: number; right: number; bottom: number; left: number };
    /** Couleur du filet du cadre utile (accent Graticule par défaut). */
    frameColor?: string;
    extentLocked: boolean;
    loupeScreenBox: ScreenBox | null;
  },
): void {
  const m = Math.max(2, options.marginPx);
  const mg = options.marginsPx ?? { top: m, right: m, bottom: m, left: m };
  const paperLeft = box.left - Math.max(2, mg.left);
  const paperTop = box.top - Math.max(2, mg.top);
  const paperW = box.width + Math.max(2, mg.left) + Math.max(2, mg.right);
  const paperH = box.height + Math.max(2, mg.top) + Math.max(2, mg.bottom);
  const paperRight = paperLeft + paperW;
  const paperBottom = paperTop + paperH;

  // 1. Masque sombre extérieur à la feuille ISO complète
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, viewportW, viewportH);
  ctx.rect(paperLeft, paperTop, paperW, paperH);
  ctx.fillStyle = options.extentLocked
    ? 'rgba(14, 18, 36, 0.58)'
    : 'rgba(18, 22, 38, 0.52)';
  ctx.fill('evenodd');

  // 2. Bande de marge blanche ISO périphérique (WYSIWYG fidèle avec la feuille PDF)
  ctx.beginPath();
  ctx.rect(paperLeft, paperTop, paperW, paperH);
  ctx.rect(box.left, box.top, box.width, box.height);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.94)';
  ctx.fill('evenodd');

  // Ombre légère / contour externe de la feuille de papier ISO
  ctx.strokeStyle = options.extentLocked ? '#b42318' : 'rgba(22, 22, 22, 0.45)';
  ctx.lineWidth = options.extentLocked ? 1.6 : 1;
  if (options.extentLocked) {
    ctx.setLineDash([6, 4]);
  }
  ctx.strokeRect(paperLeft, paperTop, paperW, paperH);
  ctx.setLineDash([]);
  ctx.restore();

  // 3. Réticule discret de la zone 5x5 cm observée par la loupe 1:1 (clippé au cadre utile)
  if (options.loupeScreenBox && options.loupeScreenBox.width >= 4) {
    const lb = options.loupeScreenBox;
    ctx.save();
    ctx.beginPath();
    ctx.rect(box.left, box.top, box.width, box.height);
    ctx.clip();

    ctx.strokeStyle = 'rgba(27, 73, 101, 0.65)';
    ctx.lineWidth = 1.15;
    ctx.setLineDash([4, 3]);
    ctx.strokeRect(lb.left, lb.top, lb.width, lb.height);
    ctx.setLineDash([]);

    const cLen = Math.min(6, lb.width * 0.25);
    if (cLen >= 2.5) {
      ctx.strokeStyle = '#1b4965';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(lb.left, lb.top + cLen);
      ctx.lineTo(lb.left, lb.top);
      ctx.lineTo(lb.left + cLen, lb.top);
      ctx.moveTo(lb.right - cLen, lb.top);
      ctx.lineTo(lb.right, lb.top);
      ctx.lineTo(lb.right, lb.top + cLen);
      ctx.moveTo(lb.right, lb.bottom - cLen);
      ctx.lineTo(lb.right, lb.bottom);
      ctx.lineTo(lb.right - cLen, lb.bottom);
      ctx.moveTo(lb.left + cLen, lb.bottom);
      ctx.lineTo(lb.left, lb.bottom);
      ctx.lineTo(lb.left, lb.bottom - cLen);
      ctx.stroke();
    }

    if (lb.width >= 30 && lb.height >= 24) {
      ctx.font = '700 8.5px Inter, sans-serif';
      const tagW = 20;
      const tagH = 11;
      const tx = lb.right - tagW;
      const ty = lb.bottom - tagH;
      ctx.fillStyle = 'rgba(27, 73, 101, 0.78)';
      ctx.fillRect(tx, ty, tagW, tagH);
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('1:1', tx + tagW / 2, ty + tagH / 2 + 0.5);
    }

    ctx.restore();
  }

  // 4. Filet cartographique accent Graticule du cadre utile + hirondelles de coupe ISO
  ctx.save();
  ctx.strokeStyle = options.frameColor ?? '#1b4965';
  ctx.lineWidth = options.extentLocked ? 1.8 : 1.4;
  ctx.strokeRect(box.left, box.top, box.width, box.height);

  const cm = Math.max(1.5, m * 0.2);
  const cl = Math.max(3, m * 0.34);
  ctx.strokeStyle = 'rgba(110, 110, 125, 0.85)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  // HG
  ctx.moveTo(paperLeft + cm, paperTop + cm);
  ctx.lineTo(paperLeft + cm + cl, paperTop + cm);
  ctx.moveTo(paperLeft + cm, paperTop + cm);
  ctx.lineTo(paperLeft + cm, paperTop + cm + cl);
  // HD
  ctx.moveTo(paperRight - cm - cl, paperTop + cm);
  ctx.lineTo(paperRight - cm, paperTop + cm);
  ctx.moveTo(paperRight - cm, paperTop + cm);
  ctx.lineTo(paperRight - cm, paperTop + cm + cl);
  // BD
  ctx.moveTo(paperRight - cm - cl, paperBottom - cm);
  ctx.lineTo(paperRight - cm, paperBottom - cm);
  ctx.moveTo(paperRight - cm, paperBottom - cm - cl);
  ctx.lineTo(paperRight - cm, paperBottom - cm);
  // BG
  ctx.moveTo(paperLeft + cm, paperBottom - cm);
  ctx.lineTo(paperLeft + cm + cl, paperBottom - cm);
  ctx.moveTo(paperLeft + cm, paperBottom - cm - cl);
  ctx.lineTo(paperLeft + cm, paperBottom - cm);
  ctx.stroke();

  ctx.restore();
}

/**
 * Échelle WYSIWYG exacte en millimètres papier affectée du coefficient progressif du format ISO.
 */
export function computeFurnitureScale(opts: FurnitureRenderOptions): number {
  const fScale = opts.formatScale ?? 1;
  const cssPxPerMm = CSS_DPI / 25.4; // 3.779527559
  return (opts.pxPerMm / cssPxPerMm) * fScale;
}

export function stackCornerY(
  box: ScreenBox,
  position: CornerPosition,
  cardH: number,
  margin: number,
  gap: number,
  occupied: readonly OccupiedCornerBox[],
): number {
  let y =
    position === 'top-left' || position === 'top-right'
      ? box.top + margin
      : box.bottom - margin - cardH;

  for (const item of occupied) {
    if (item.pos !== position) continue;
    if (position === 'top-left' || position === 'top-right') {
      y = Math.max(y, item.rect.bottom + gap);
    } else {
      y = Math.min(y, item.rect.top - gap - cardH);
    }
  }
  return y;
}

/**
 * Calcule une échelle graphique mathématiquement exacte (`barWidthMm = (totalMeters / N) * 1000`),
 * proportionnée au format ISO choisi via `formatScale`.
 */
export function computeExactScaleBarSpec(
  scaleDenominator: number,
  formatScale = 1,
): ExactScaleBarSpec {
  const safeScale = Math.max(100, scaleDenominator);
  const idealMm = 40 * formatScale;
  const minMm = 18 * formatScale;
  const maxMm = 48 * formatScale;

  const candidates: Array<{ totalMeters: number; segments: number }> = [];
  for (let exp = 0; exp <= 6; exp++) {
    const base = Math.pow(10, exp);
    candidates.push(
      { totalMeters: 1 * base, segments: 4 },
      { totalMeters: 2 * base, segments: 4 },
      { totalMeters: 4 * base, segments: 4 },
      { totalMeters: 5 * base, segments: 5 },
    );
  }

  let chosen = candidates[0];
  let bestScore = Infinity;

  for (const c of candidates) {
    const widthMm = (c.totalMeters / safeScale) * 1000;
    if (widthMm < minMm || widthMm > maxMm) continue;
    const distScore = Math.abs(widthMm - idealMm) + (c.segments === 5 ? 2.5 * formatScale : 0);
    if (distScore < bestScore) {
      bestScore = distScore;
      chosen = c;
    }
  }

  if (bestScore === Infinity) {
    const targetM = (idealMm / 1000) * safeScale;
    let closest = candidates[0];
    let minRatio = Infinity;
    for (const c of candidates) {
      const ratio = Math.abs(Math.log(c.totalMeters / Math.max(1, targetM)));
      if (ratio < minRatio) {
        minRatio = ratio;
        closest = c;
      }
    }
    chosen = closest;
  }

  const barWidthMm = (chosen.totalMeters / safeScale) * 1000;
  const formatScaleDist = (m: number): string => {
    if (chosen.totalMeters >= 1000) {
      const km = m / 1000;
      const str = Number.isInteger(km)
        ? String(km).replace(/\B(?=(\d{3})+(?!\d))/g, ' ')
        : km.toLocaleString('fr', { maximumFractionDigits: 2 }).replace(/\u202f/g, ' ');
      return `${str} km`;
    }
    const grouped = String(Math.round(m)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
    return `${grouped} m`;
  };

  const midMeters =
    chosen.segments === 5 ? (chosen.totalMeters * 2) / 5 : chosen.totalMeters / 2;

  return {
    totalMeters: chosen.totalMeters,
    segments: chosen.segments,
    barWidthMm,
    labelMid: formatScaleDist(midMeters).replace(/\s*(km|m)$/, ''),
    labelMax: formatScaleDist(chosen.totalMeters),
  };
}

export function drawNorthArrowOnCanvas(
  ctx: CanvasRenderingContext2D,
  box: ScreenBox,
  style: NorthArrowStyle,
  position: CornerPosition,
  sizeUnits: number,
  occupied: readonly OccupiedCornerBox[],
  opts: FurnitureRenderOptions,
): ScreenBox | null {
  if (box.width < 4 || box.height < 4) return null;

  const sheetScale = computeFurnitureScale(opts);
  const h = sizeUnits * sheetScale;
  const w = h * 0.78;
  const margin = 12 * sheetScale;
  const gap = 7 * sheetScale;
  const padX = 6 * sheetScale;
  const padY = 6.5 * sheetScale;

  const cardW = w + padX * 2;
  const cardH = h + padY * 2;

  const x =
    position === 'top-left' || position === 'bottom-left'
      ? box.left + margin
      : box.right - margin - cardW;
  const y = stackCornerY(box, position, cardH, margin, gap, occupied);

  ctx.save();
  ctx.beginPath();
  ctx.rect(box.left, box.top, box.width, box.height);
  ctx.clip();

  drawRoundedRectPath(ctx, x, y, cardW, cardH, 3.5 * sheetScale);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.95)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(22, 22, 22, 0.25)';
  ctx.lineWidth = 0.9 * sheetScale;
  ctx.stroke();

  const cx = x + cardW / 2;
  const fontSize = h * 0.25;
  ctx.font = `800 ${fontSize}px Inter, Georgia, sans-serif`;
  ctx.fillStyle = '#161616';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.fillText('N', cx, y + 4 * sheetScale);

  const arrowTop = y + 5 * sheetScale + fontSize + 2 * sheetScale;
  const arrowBottom = y + cardH - 5 * sheetScale;
  const arrowH = Math.max(0, arrowBottom - arrowTop);
  const halfW = w * 0.34;

  if (style === 'classic') {
    const notchY = arrowBottom - arrowH * 0.22;
    const strokeW = 1.05 * sheetScale;

    ctx.beginPath();
    ctx.moveTo(cx, arrowTop);
    ctx.lineTo(cx - halfW, arrowBottom);
    ctx.lineTo(cx, notchY);
    ctx.closePath();
    ctx.fillStyle = '#1b4965';
    ctx.fill();
    ctx.strokeStyle = '#161616';
    ctx.lineWidth = strokeW;
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(cx, arrowTop);
    ctx.lineTo(cx + halfW, arrowBottom);
    ctx.lineTo(cx, notchY);
    ctx.closePath();
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.strokeStyle = '#161616';
    ctx.lineWidth = strokeW;
    ctx.stroke();
  } else if (style === 'minimal') {
    ctx.strokeStyle = '#161616';
    ctx.lineWidth = sheetScale * 2;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    ctx.beginPath();
    ctx.moveTo(cx, arrowBottom);
    ctx.lineTo(cx, arrowTop);
    ctx.moveTo(cx - halfW * 0.78, arrowTop + arrowH * 0.36);
    ctx.lineTo(cx, arrowTop);
    ctx.lineTo(cx + halfW * 0.78, arrowTop + arrowH * 0.36);
    ctx.stroke();

    const crossY = arrowTop + arrowH * 0.64;
    ctx.lineWidth = sheetScale * 1.3;
    ctx.strokeStyle = '#1b4965';
    ctx.beginPath();
    ctx.moveTo(cx - halfW * 0.65, crossY);
    ctx.lineTo(cx + halfW * 0.65, crossY);
    ctx.stroke();
  } else {
    const midY = (arrowTop + arrowBottom) / 2;
    const radius = Math.min(halfW * 0.95, arrowH * 0.44);
    const strokeW = 0.95 * sheetScale;

    ctx.strokeStyle = 'rgba(22, 22, 22, 0.55)';
    ctx.lineWidth = strokeW;
    ctx.beginPath();
    ctx.arc(cx, midY, radius * 0.78, 0, Math.PI * 2);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(cx - radius, midY);
    ctx.lineTo(cx + radius, midY);
    ctx.strokeStyle = '#161616';
    ctx.lineWidth = strokeW * 1.05;
    ctx.stroke();

    const starW = radius * 0.28;
    ctx.beginPath();
    ctx.moveTo(cx, midY + radius * 1.08);
    ctx.lineTo(cx - starW, midY);
    ctx.lineTo(cx + starW, midY);
    ctx.closePath();
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.strokeStyle = '#161616';
    ctx.lineWidth = strokeW;
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(cx, midY - radius * 1.12);
    ctx.lineTo(cx - starW, midY);
    ctx.lineTo(cx + starW, midY);
    ctx.closePath();
    ctx.fillStyle = '#1b4965';
    ctx.fill();
    ctx.stroke();
  }

  ctx.restore();

  return {
    left: x,
    top: y,
    right: x + cardW,
    bottom: y + cardH,
    width: cardW,
    height: cardH,
  };
}

export function drawLegendOnCanvas(
  ctx: CanvasRenderingContext2D,
  box: ScreenBox,
  title: string,
  position: CornerPosition,
  entries: LegendEntry[],
  occupied: readonly OccupiedCornerBox[],
  opts: FurnitureRenderOptions,
): ScreenBox | null {
  if (box.width < 4 || box.height < 4) return null;

  const sheetScale = computeFurnitureScale(opts);
  const margin = 12 * sheetScale;
  const gap = 7 * sheetScale;
  const padX = 10 * sheetScale;
  const padY = 8 * sheetScale;
  // Tailles physiques exactes : aucune butée en pixels, afin que la prévisualisation
  // reproduise au millimètre près l'habillage du PDF quelle que soit l'échelle de la feuille.
  const titleFontPx = 10.5 * sheetScale;
  const itemFontPx = 9.8 * sheetScale;
  const rowH = 17 * sheetScale;
  const swatchW = 22 * sheetScale;
  const gapSwatch = 8 * sheetScale;

  ctx.save();
  ctx.beginPath();
  ctx.rect(box.left, box.top, box.width, box.height);
  ctx.clip();

  const trimmedTitle = title.trim();
  const hasTitle = trimmedTitle.length > 0;
  const cleanTitle = trimmedTitle.toUpperCase();
  ctx.font = `700 ${titleFontPx}px Inter, system-ui, sans-serif`;
  let maxTextW = hasTitle ? ctx.measureText(cleanTitle).width : 0;

  ctx.font = `500 ${itemFontPx}px Inter, system-ui, sans-serif`;
  if (entries.length === 0) {
    const emptyMsg = 'Aucune entité dans l’emprise';
    maxTextW = Math.max(maxTextW, ctx.measureText(emptyMsg).width);
  } else {
    for (const e of entries) {
      const w = swatchW + gapSwatch + ctx.measureText(e.displayLabel).width;
      if (w > maxTextW) maxTextW = w;
    }
  }

  const maxAllowedW = Math.min(box.width * 0.42, box.width - margin * 2);
  const cardW = Math.min(maxAllowedW, Math.ceil(maxTextW + padX * 2 + 4 * sheetScale));
  const rowsCount = Math.max(1, entries.length);
  const headerH = hasTitle ? titleFontPx + 8 * sheetScale : 0;
  const cardH = padY * 2 + headerH + rowsCount * rowH;

  const x =
    position === 'top-left' || position === 'bottom-left'
      ? box.left + margin
      : box.right - margin - cardW;

  const y = stackCornerY(box, position, cardH, margin, gap, occupied);

  drawRoundedRectPath(ctx, x, y, cardW, cardH, 3.5 * sheetScale);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.95)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(22, 22, 22, 0.24)';
  ctx.lineWidth = 0.9 * sheetScale;
  ctx.stroke();

  if (hasTitle) {
    ctx.font = `700 ${titleFontPx}px Inter, system-ui, sans-serif`;
    ctx.fillStyle = '#161616';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(cleanTitle, x + padX, y + padY);

    const accentEnd = x + padX + Math.min(cardW - padX * 2, 28 * sheetScale);
    const sepY = y + padY + titleFontPx + 4 * sheetScale;
    ctx.beginPath();
    ctx.moveTo(x + padX, sepY);
    ctx.lineTo(accentEnd, sepY);
    ctx.strokeStyle = '#1b4965';
    ctx.lineWidth = 1.5 * sheetScale;
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(accentEnd, sepY);
    ctx.lineTo(x + cardW - padX, sepY);
    ctx.strokeStyle = 'rgba(22, 22, 22, 0.14)';
    ctx.lineWidth = 0.85 * sheetScale;
    ctx.stroke();
  }

  const listStartY = y + padY + headerH;

  if (entries.length === 0) {
    ctx.font = `italic 400 ${itemFontPx}px Inter, system-ui, sans-serif`;
    ctx.fillStyle = '#666666';
    ctx.textBaseline = 'middle';
    ctx.fillText('Aucune entité dans l’emprise', x + padX, listStartY + rowH / 2);
  } else {
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const cy = listStartY + i * rowH + rowH / 2;
      const sx = x + padX;

      drawLegendEntrySymbol(ctx, entry, sx, cy, swatchW, rowH * 0.68, sheetScale);

      ctx.font = `500 ${itemFontPx}px Inter, system-ui, sans-serif`;
      ctx.fillStyle = '#161616';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';

      const labelX = sx + swatchW + gapSwatch;
      const availTextW = Math.max(4, x + cardW - padX - labelX);
      ctx.fillText(truncateCanvasText(ctx, entry.displayLabel, availTextW), labelX, cy + 0.4 * sheetScale);
    }
  }

  ctx.restore();

  return {
    left: x,
    top: y,
    right: x + cardW,
    bottom: y + cardH,
    width: cardW,
    height: cardH,
  };
}

/**
 * Découpe un texte long en au plus `maxLines` lignes sans tronquer les attributions légales.
 */
export function wrapCanvasTextLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines = 2,
): string[] {
  if (maxWidth <= 10 || ctx.measureText(text).width <= maxWidth) {
    return [text];
  }
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = '';

  for (let i = 0; i < words.length; i++) {
    const candidate = current ? `${current} ${words[i]}` : words[i];
    if (ctx.measureText(candidate).width <= maxWidth || !current) {
      current = candidate;
    } else {
      lines.push(current);
      if (lines.length === maxLines - 1) {
        const rest = words.slice(i).join(' ');
        lines.push(truncateCanvasText(ctx, rest, maxWidth));
        return lines;
      }
      current = words[i];
    }
  }
  if (current) {
    lines.push(current);
  }
  return lines.slice(0, maxLines);
}

/**
 * Dessine le cartouche sobre conforme à la charte Graticule (en bas à droite),
 * strictement WYSIWYG avec le PDF final, anti-collision sur les étiquettes d'échelle
 * et retour à la ligne automatique sur 2 lignes pour ne jamais tronquer les sources légales.
 */
export function drawCartoucheOnCanvas(
  ctx: CanvasRenderingContext2D,
  box: ScreenBox,
  meta: CartoucheMeta,
  occupied: readonly OccupiedCornerBox[],
  opts: FurnitureRenderOptions,
): ScreenBox | null {
  if (box.width < 4 || box.height < 4) return null;

  const fScale = opts.formatScale ?? 1;
  const sheetScale = computeFurnitureScale(opts);
  const scaleSpec = computeExactScaleBarSpec(meta.scaleDenominator, fScale);

  const margin = 12 * sheetScale;
  const gap = 7 * sheetScale;
  const padX = 10 * sheetScale;
  const padY = 7.5 * sheetScale;

  const kickerFontPx = 7.2 * sheetScale;
  const titleFontPx = 11.8 * sheetScale;
  const scaleFontPx = 8.4 * sheetScale;
  const scaleTickFontPx = scaleFontPx * 0.88;
  const metaFontPx = 7.6 * sheetScale;

  const barPx = scaleSpec.barWidthMm * opts.pxPerMm;
  const barH = 5.6 * sheetScale;

  const cleanIssuer = (meta.mapIssuer.trim() || 'SERVICE CARTOGRAPHIQUE').toUpperCase();
  const cleanTitle = meta.mapTitle.trim() || 'Document cartographique';
  const numericScaleStr = `${formatScaleDenominator(meta.scaleDenominator)} • ${meta.formatLabel}`;
  const crsLine = `Projection : ${meta.crsLabel}`;
  const footerLine = `${meta.dateLabel} • ${meta.creditsLabel}`;

  ctx.save();
  ctx.beginPath();
  ctx.rect(box.left, box.top, box.width, box.height);
  ctx.clip();

  ctx.font = `700 ${titleFontPx}px Inter, system-ui, sans-serif`;
  const titleW = ctx.measureText(cleanTitle).width;
  ctx.font = `700 ${scaleFontPx}px Inter, system-ui, sans-serif`;
  const scaleRowW = barPx + 14 * sheetScale + ctx.measureText(numericScaleStr).width;
  ctx.font = `500 ${metaFontPx}px Inter, system-ui, sans-serif`;
  const crsW = ctx.measureText(crsLine).width;
  ctx.font = `400 ${metaFontPx}px Inter, system-ui, sans-serif`;
  // Vise une largeur confortable permettant aux mentions de tenir sur 1 ou 2 lignes sans couper
  const creditsTargetW = Math.min(ctx.measureText(footerLine).width, 108 * opts.pxPerMm * fScale);
  ctx.font = `700 ${kickerFontPx}px Inter, system-ui, sans-serif`;
  const kickerW = 24 * sheetScale + ctx.measureText(cleanIssuer).width;

  const desiredContentW = Math.max(titleW, scaleRowW, crsW, creditsTargetW, kickerW);
  const maxCardW = Math.min(box.width - margin * 2, 122 * opts.pxPerMm * fScale);
  const minCardW = Math.min(maxCardW, Math.ceil(barPx + padX * 2 + 44 * sheetScale));
  const cardW = Math.max(minCardW, Math.min(maxCardW, Math.ceil(desiredContentW + padX * 2 + 4 * sheetScale)));
  const innerW = Math.max(20 * opts.pxPerMm, cardW - padX * 2);

  ctx.font = `400 ${metaFontPx}px Inter, system-ui, sans-serif`;
  const wrappedCredits = wrapCanvasTextLines(ctx, footerLine, innerW, 2);

  const rowGap = 3.2 * sheetScale;
  const sepSpace = 5.6 * sheetScale;
  const scaleBlockH = scaleTickFontPx + 2.5 * sheetScale + barH;
  const creditsBlockH = wrappedCredits.length * metaFontPx + (wrappedCredits.length - 1) * (2 * sheetScale);

  const cardH =
    padY * 2 +
    kickerFontPx +
    rowGap +
    titleFontPx +
    sepSpace +
    scaleBlockH +
    sepSpace * 0.8 +
    metaFontPx +
    rowGap * 0.9 +
    creditsBlockH;

  const position: CornerPosition = 'bottom-right';
  const x = box.right - margin - cardW;
  const y = stackCornerY(box, position, cardH, margin, gap, occupied);

  const radius = 3.2 * sheetScale;
  drawRoundedRectPath(ctx, x, y, cardW, cardH, radius);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.96)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(22, 22, 22, 0.28)';
  ctx.lineWidth = 0.95 * sheetScale;
  ctx.stroke();

  // Bandeau supérieur accent Graticule (#1b4965)
  ctx.save();
  drawRoundedRectPath(ctx, x, y, cardW, cardH, radius);
  ctx.clip();
  ctx.fillStyle = '#1b4965';
  ctx.fillRect(x, y, cardW, 2.2 * sheetScale);
  ctx.restore();

  let cursorY = y + padY + 1.2 * sheetScale;

  // 1. Repère graphique Graticule + émetteur sobre
  const flagW = 16 * sheetScale;
  const flagH = kickerFontPx * 0.88;
  const stripeW = flagW / 3;
  const flagY = cursorY + (kickerFontPx - flagH) / 2;
  ctx.fillStyle = '#1b4965';
  ctx.fillRect(x + padX, flagY, stripeW, flagH);
  ctx.fillStyle = '#6f93a8';
  ctx.fillRect(x + padX + stripeW, flagY, stripeW, flagH);
  ctx.fillStyle = '#e8f1f5';
  ctx.fillRect(x + padX + stripeW * 2, flagY, stripeW, flagH);
  ctx.strokeStyle = 'rgba(22, 22, 22, 0.22)';
  ctx.lineWidth = 0.5 * sheetScale;
  ctx.strokeRect(x + padX, flagY, flagW, flagH);

  ctx.font = `700 ${kickerFontPx}px Inter, system-ui, sans-serif`;
  ctx.fillStyle = '#161616';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillText(
    truncateCanvasText(ctx, cleanIssuer, innerW - flagW - 5.5 * sheetScale),
    x + padX + flagW + 5 * sheetScale,
    cursorY,
  );
  cursorY += kickerFontPx + rowGap;

  // 2. Titre de la carte
  ctx.font = `700 ${titleFontPx}px Inter, system-ui, sans-serif`;
  ctx.fillStyle = '#161616';
  ctx.fillText(truncateCanvasText(ctx, cleanTitle, innerW), x + padX, cursorY);
  cursorY += titleFontPx + sepSpace * 0.5;

  ctx.beginPath();
  ctx.moveTo(x + padX, cursorY);
  ctx.lineTo(x + cardW - padX, cursorY);
  ctx.strokeStyle = 'rgba(22, 22, 22, 0.14)';
  ctx.lineWidth = 0.75 * sheetScale;
  ctx.stroke();
  cursorY += sepSpace * 0.5;

  // 3. Échelle graphique exacte (avec anti-collision garantie des libellés) + Échelle numérique
  const barX = x + padX;
  const barTopLabelY = cursorY;
  const barY = barTopLabelY + scaleTickFontPx + 2.2 * sheetScale;

  ctx.font = `700 ${scaleTickFontPx}px Inter, system-ui, sans-serif`;
  ctx.fillStyle = '#161616';
  ctx.textBaseline = 'top';

  const wZero = ctx.measureText('0').width;
  const wMid = ctx.measureText(scaleSpec.labelMid).width;
  const wMax = ctx.measureText(scaleSpec.labelMax).width;
  const midFrac = scaleSpec.segments === 5 ? 2 / 5 : 0.5;
  const midX = barX + barPx * midFrac;

  const canFitMaxAtEnd = barPx >= wZero + wMax + 6 * sheetScale;
  const canFitMid =
    canFitMaxAtEnd &&
    midX - wMid / 2 > barX + wZero + 4 * sheetScale &&
    midX + wMid / 2 < barX + barPx - wMax - 4 * sheetScale;

  ctx.textAlign = 'left';
  ctx.fillText('0', barX, barTopLabelY);

  if (canFitMid) {
    ctx.textAlign = 'center';
    ctx.fillText(scaleSpec.labelMid, midX, barTopLabelY);
  }

  if (canFitMaxAtEnd) {
    ctx.textAlign = 'right';
    ctx.fillText(scaleSpec.labelMax, barX + barPx, barTopLabelY);
  } else {
    ctx.textAlign = 'left';
    ctx.fillText(scaleSpec.labelMax, barX + Math.max(barPx, wZero + 6 * sheetScale), barTopLabelY);
  }

  const segW = barPx / scaleSpec.segments;
  for (let i = 0; i < scaleSpec.segments; i++) {
    const sx = barX + i * segW;
    ctx.fillStyle = i % 2 === 0 ? '#1b4965' : '#ffffff';
    ctx.fillRect(sx, barY, segW, barH);
  }
  ctx.strokeStyle = '#161616';
  ctx.lineWidth = 0.85 * sheetScale;
  ctx.strokeRect(barX, barY, barPx, barH);

  const tickUp = 1.7 * sheetScale;
  ctx.beginPath();
  ctx.moveTo(barX, barY - tickUp);
  ctx.lineTo(barX, barY);
  if (canFitMid) {
    ctx.moveTo(midX, barY - tickUp);
    ctx.lineTo(midX, barY);
  }
  ctx.moveTo(barX + barPx, barY - tickUp);
  ctx.lineTo(barX + barPx, barY);
  ctx.stroke();

  const numScaleAvailW = innerW - barPx - 8 * sheetScale;
  if (numScaleAvailW > 30 * sheetScale) {
    ctx.font = `700 ${scaleFontPx}px Inter, system-ui, sans-serif`;
    ctx.fillStyle = '#1b4965';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText(
      truncateCanvasText(ctx, numericScaleStr, numScaleAvailW),
      x + cardW - padX,
      barY + barH / 2,
    );
  }

  cursorY = barY + barH + sepSpace * 0.8;

  // 4. Système de coordonnées + Sources complètes sur 1 à 2 lignes
  ctx.font = `500 ${metaFontPx}px Inter, system-ui, sans-serif`;
  ctx.fillStyle = '#3a3a3a';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillText(truncateCanvasText(ctx, crsLine, innerW), x + padX, cursorY);
  cursorY += metaFontPx + rowGap * 0.9;

  ctx.font = `400 ${metaFontPx}px Inter, system-ui, sans-serif`;
  ctx.fillStyle = '#555555';
  for (let i = 0; i < wrappedCredits.length; i++) {
    ctx.fillText(wrappedCredits[i], x + padX, cursorY);
    cursorY += metaFontPx + 2 * sheetScale;
  }

  ctx.restore();

  return {
    left: x,
    top: y,
    right: x + cardW,
    bottom: y + cardH,
    width: cardW,
    height: cardH,
  };
}

function drawLegendEntrySymbol(
  ctx: CanvasRenderingContext2D,
  entry: LegendEntry,
  x: number,
  cy: number,
  w: number,
  h: number,
  sheetScale: number,
): void {
  const p = entry.props;
  const strokeColor = hexToRgba(p.color, p.opacity);
  const fillColor = hexToRgba(p.fillColor, p.fillOpacity);
  const lw = Math.max(0.8, Math.min(3.2 * sheetScale, p.weight * 0.85 * sheetScale));

  ctx.save();
  ctx.setLineDash(getCanvasDash(p.dash, lw));
  ctx.lineWidth = lw;
  ctx.strokeStyle = strokeColor;
  ctx.fillStyle = fillColor;

  if (entry.geomType === 'Point') {
    ctx.setLineDash([]);
    const r = Math.max(2, Math.min(h * 0.46, p.pointRadius * 0.65 * sheetScale));
    ctx.beginPath();
    ctx.arc(x + w / 2, cy, r, 0, Math.PI * 2);
    ctx.fill();
    if (p.weight > 0) ctx.stroke();
  } else if (entry.geomType === 'LineString') {
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(x + 1, cy + h * 0.25);
    ctx.lineTo(x + w * 0.36, cy - h * 0.25);
    ctx.lineTo(x + w * 0.66, cy + h * 0.2);
    ctx.lineTo(x + w - 1, cy - h * 0.25);
    ctx.stroke();
  } else if (entry.geomType === 'Circle') {
    const r = Math.min(w, h) * 0.45;
    ctx.beginPath();
    ctx.arc(x + w / 2, cy, r, 0, Math.PI * 2);
    ctx.fill();
    if (p.weight > 0) ctx.stroke();
  } else {
    const rectH = Math.max(4, h * 0.78);
    ctx.beginPath();
    ctx.rect(x + 1, cy - rectH / 2, w - 2, rectH);
    ctx.fill();
    if (p.weight > 0) ctx.stroke();
  }

  ctx.restore();
}

function getCanvasDash(dash: DashStyle, lw: number): number[] {
  if (dash === 'dash') return [lw * 3.2, lw * 2];
  if (dash === 'dot') return [lw * 1.1, lw * 1.8];
  return [];
}

function truncateCanvasText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let clipped = text;
  while (clipped.length > 1 && ctx.measureText(`${clipped}…`).width > maxWidth) {
    clipped = clipped.slice(0, -1);
  }
  return `${clipped}…`;
}
