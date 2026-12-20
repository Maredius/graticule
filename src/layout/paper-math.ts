import type Map from 'ol/Map.js';
import type { Extent } from 'ol/extent.js';
import { getPointResolution } from 'ol/proj.js';
import type { PaperFormat, PaperOrientation, SheetGeometry } from '../types.ts';

export type SheetGeometryArg = SheetGeometry;

function geomOf(arg: SheetGeometryArg | undefined): SheetGeometry {
  return arg ?? {};
}

/** Coefficient typographique des feuilles calées sur une coupure DTM (format calculé). */
export const DTM_FORMAT_SCALE = 1.1;

/** Dimensions ISO 216 [petit côté, grand côté] en millimètres */
const PAPER_ISO_MM: Record<PaperFormat, readonly [number, number]> = {
  A4: [210, 297],
  A3: [297, 420],
  A2: [420, 594],
  A1: [594, 841],
  A0: [841, 1189],
};

/**
 * Coefficient d'échelle typographique et d'habillage progressif selon le format ISO
 * (adapté à la distance de lecture réelle d'une planche A3 sur table jusqu'à une carte murale A0).
 */
export const FORMAT_PRINT_SCALE: Record<PaperFormat, number> = {
  A4: 0.85,
  A3: 1.0,
  A2: 1.2,
  A1: 1.45,
  A0: 1.75,
};

export const PDF_DPI = 300;
export const CSS_DPI = 96;

/** Extrait physique de la loupe : 5 cm x 5 cm (50 mm x 50 mm) */
const LOUPE_EXTRACT_MM = 50;
/** Taille CSS 1:1 exacte d'un carré de 5 cm à 96 DPI (~189 px) */
export const LOUPE_CSS_PX = Math.round((LOUPE_EXTRACT_MM / 25.4) * CSS_DPI); // 189 px
/** Taille native 300 DPI exacte d'un carré de 5 cm (~591 px) */
export const LOUPE_DEVICE_PX = Math.round((LOUPE_EXTRACT_MM / 25.4) * PDF_DPI); // 591 px
/** Ratio de pixels 300 DPI / 96 DPI (3.125) */
export const LOUPE_PIXEL_RATIO = PDF_DPI / CSS_DPI;

export interface PrintableSheetMetricsMm {
  widthMm: number;
  heightMm: number;
  /** Marge gauche (conservée pour compatibilité : égale à `marginLeftMm`). */
  marginMm: number;
  marginTopMm: number;
  marginRightMm: number;
  marginBottomMm: number;
  marginLeftMm: number;
  /** Origine du cadre utile dans le repère de la feuille (coin supérieur gauche). */
  mapLeftMm: number;
  mapTopMm: number;
  mapWidthMm: number;
  mapHeightMm: number;
  formatScale: number;
}

export interface ScreenBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export function getPaperSizeMm(
  format: PaperFormat,
  orientation: PaperOrientation,
): { widthMm: number; heightMm: number } {
  const [shortSide, longSide] = PAPER_ISO_MM[format];
  return orientation === 'landscape'
    ? { widthMm: longSide, heightMm: shortSide }
    : { widthMm: shortSide, heightMm: longSide };
}

/**
 * Marges de la feuille militaire (type série AMS/NGA V7xx, M7xx) à l'échelle A3 (×formatScale) :
 * bandeau de titre en tête, marges latérales accueillant les coordonnées de bordure et
 * large bande inférieure d'habillage (échelles, déclinaison, carroyage, légende…).
 */
const MILITARY_MARGINS_MM = { top: 21, right: 14, bottom: 60, left: 14 } as const;
/** Bande inférieure plus haute pour les feuilles DTM (format libre, habillage complet). */
const DTM_BOTTOM_MM = 96;
/** Format papier préféré des feuilles DTM50 (DPS § 7.2.4, figure 10). */
export const DTM_PAPER_MM = { w: 570, h: 750 } as const;
/**
 * Hauteur du papier d'une feuille à habillage bilingue : l'AC annexe B.2 admet d'agrandir les
 * limites de travail (jusqu'à 870 × 980 mm) pour un habillage traduit ; la bande inférieure
 * gagne ainsi la place des traductions.
 */
export const DTM_BILINGUAL_PAPER_H_MM = 780;

export function getSheetMarginsMm(
  format: PaperFormat,
  orientation: PaperOrientation,
  template: SheetGeometryArg = {},
): { top: number; right: number; bottom: number; left: number } {
  const g = geomOf(template);
  const r = (v: number) => Math.round(v * 10) / 10;
  if (g.frameMm) {
    const fs = DTM_FORMAT_SCALE;
    return {
      top: r(MILITARY_MARGINS_MM.top * fs),
      right: r(MILITARY_MARGINS_MM.right * fs),
      bottom: r(DTM_BOTTOM_MM * fs),
      left: r(MILITARY_MARGINS_MM.left * fs),
    };
  }
  const fs = FORMAT_PRINT_SCALE[format];
  const { heightMm } = getPaperSizeMm(format, orientation);
  // La bande inférieure ne dépasse jamais 27 % de la hauteur (A4 paysage notamment).
  const bottom = Math.min(MILITARY_MARGINS_MM.bottom * fs, heightMm * 0.27);
  return {
    top: r(MILITARY_MARGINS_MM.top * fs),
    right: r(MILITARY_MARGINS_MM.right * fs),
    bottom: r(bottom),
    left: r(MILITARY_MARGINS_MM.left * fs),
  };
}

/**
 * Source unique de vérité géométrique entre l'écran (cadre & cadenas) et l'export PDF :
 * distingue la feuille ISO complète (`widthMm × heightMm`) et le cadre utile imprimé
 * (`mapWidthMm × mapHeightMm` = feuille moins les marges portant coordonnées et habillage).
 */
export function getPrintableSheetMetricsMm(
  format: PaperFormat,
  orientation: PaperOrientation,
  template: SheetGeometryArg = {},
): PrintableSheetMetricsMm {
  const g = geomOf(template);
  const m = getSheetMarginsMm(format, orientation, g);
  let widthMm: number;
  let heightMm: number;
  let mapWidthMm: number;
  let mapHeightMm: number;
  let formatScale: number;
  if (g.frameMm) {
    // Feuille DTM : le cadre utile est imposé par la coupure, le papier en découle.
    mapWidthMm = Math.round(g.frameMm.w * 10) / 10;
    mapHeightMm = Math.round(g.frameMm.h * 10) / 10;
    // Format papier DPS § 7.2.4 : 570 × 750 mm de préférence, 900 × 1 000 mm au plus. Le
    // surplus de largeur élargit les marges latérales, celui de hauteur la bande inférieure.
    widthMm = Math.round(Math.max(DTM_PAPER_MM.w, mapWidthMm + m.left + m.right) * 10) / 10;
    heightMm = Math.round(Math.max(g.paperHeightMm ?? DTM_PAPER_MM.h, mapHeightMm + m.top + m.bottom) * 10) / 10;
    const side = Math.round(((widthMm - mapWidthMm) / 2) * 10) / 10;
    m.left = side;
    m.right = Math.round((widthMm - mapWidthMm - side) * 10) / 10;
    m.bottom = Math.round((heightMm - mapHeightMm - m.top) * 10) / 10;
    formatScale = DTM_FORMAT_SCALE;
  } else {
    ({ widthMm, heightMm } = getPaperSizeMm(format, orientation));
    mapWidthMm = Math.round((widthMm - m.left - m.right) * 10) / 10;
    mapHeightMm = Math.round((heightMm - m.top - m.bottom) * 10) / 10;
    formatScale = FORMAT_PRINT_SCALE[format];
  }
  return {
    widthMm,
    heightMm,
    marginMm: m.left,
    marginTopMm: m.top,
    marginRightMm: m.right,
    marginBottomMm: m.bottom,
    marginLeftMm: m.left,
    mapLeftMm: m.left,
    mapTopMm: m.top,
    mapWidthMm,
    mapHeightMm,
    formatScale,
  };
}

export function getPaperPixelsAtDpi(
  format: PaperFormat,
  orientation: PaperOrientation,
  dpi: number,
  template: SheetGeometryArg = {},
): { widthPx: number; heightPx: number; mapWidthPx: number; mapHeightPx: number } {
  const { widthMm, heightMm, mapWidthMm, mapHeightMm } = getPrintableSheetMetricsMm(
    format,
    orientation,
    template,
  );
  return {
    widthPx: Math.round((widthMm / 25.4) * dpi),
    heightPx: Math.round((heightMm / 25.4) * dpi),
    mapWidthPx: Math.round((mapWidthMm / 25.4) * dpi),
    mapHeightPx: Math.round((mapHeightMm / 25.4) * dpi),
  };
}

/**
 * Dimensions terrain exactes (en mètres) couvertes par le cadre cartographique utile
 * (`mapWidthMm × mapHeightMm`) à l'échelle `1 : scaleDenominator`.
 */
export function getGroundSizeMeters(
  format: PaperFormat,
  orientation: PaperOrientation,
  scaleDenominator: number,
  template: SheetGeometryArg = {},
): { widthM: number; heightM: number } {
  const { mapWidthMm, mapHeightMm } = getPrintableSheetMetricsMm(format, orientation, template);
  const safeScale = Math.max(100, scaleDenominator);
  return {
    widthM: (mapWidthMm / 1000) * safeScale,
    heightM: (mapHeightMm / 1000) * safeScale,
  };
}

/**
 * Projections en mètres du quadrillage (Mercator transverses : fuseaux UTM, projection locale
 * d'une feuille DTM). L'échelle nominale d'une telle carte s'applique aux coordonnées projetées :
 * 10 000 m du quadrillage mesurent exactement 20 cm au 1:50 000, comme l'annonce la note
 * d'échelle de la marge.
 */
export function isGridMetersProjection(projection: string): boolean {
  return /^DTM-TM:/.test(projection) || /^EPSG:32[67]\d\d$/.test(projection);
}

/**
 * Mètres par unité cartographique au point considéré, au sens de l'échelle de la carte : 1 en
 * Mercator transverse (mètres du quadrillage, voir `isGridMetersProjection`), facteur d'échelle
 * ponctuel sinon (Web Mercator par défaut).
 *
 * `getPointResolution` d'OpenLayers mesure sur une sphère : en Mercator transverse, il s'écartait
 * de 0,1 à 0,15 % des mètres du quadrillage en France et outre-mer (cadre de 0,7 mm trop étroit,
 * carreaux de 10 km de 199,7 mm au lieu de 200 mm).
 */
export function getMetersPerMapUnit(
  coord: [number, number],
  projection = 'EPSG:3857',
): number {
  if (isGridMetersProjection(projection)) return 1;
  const k = getPointResolution(projection, 1, coord);
  return Number.isFinite(k) && k > 0.02 ? k : 1;
}

/**
 * Calcule l'emprise exacte du cadre utile (`mapWidthMm × mapHeightMm`) à l'échelle cible
 * autour du centre donné, exprimée dans la projection `projection`. Strictement identique
 * à l'écran (cadre & cadenas) et dans le PDF.
 */
export function computeSheetExtent(
  center: [number, number],
  projection: string,
  format: PaperFormat,
  orientation: PaperOrientation,
  scaleDenominator: number,
  template: SheetGeometryArg = {},
): Extent {
  const { widthM, heightM } = getGroundSizeMeters(format, orientation, scaleDenominator, template);
  const k = getMetersPerMapUnit(center, projection);
  const halfSpanX = widthM / (2 * k);
  const halfSpanY = heightM / (2 * k);
  return [
    center[0] - halfSpanX,
    center[1] - halfSpanY,
    center[0] + halfSpanX,
    center[1] + halfSpanY,
  ];
}

/**
 * Projette une emprise (exprimée dans la projection de la vue) en boîte écran
 * (pixels CSS dans le viewport de la carte).
 */
export function extentToScreenBox(map: Map, extent: Extent): ScreenBox | null {
  const topLeft = map.getPixelFromCoordinate([extent[0], extent[3]]);
  const bottomRight = map.getPixelFromCoordinate([extent[2], extent[1]]);
  if (!topLeft || !bottomRight) return null;

  const left = Math.min(topLeft[0], bottomRight[0]);
  const right = Math.max(topLeft[0], bottomRight[0]);
  const top = Math.min(topLeft[1], bottomRight[1]);
  const bottom = Math.max(topLeft[1], bottomRight[1]);

  return {
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
  };
}

/**
 * Calcule le centre en pixels du corridor libre entre les panneaux flottants ouverts
 * et la barre flottante supérieure.
 */
export function computeFreeCorridorCenterPx(
  viewportWidth: number,
  viewportHeight: number,
  leftSafeInset = 360,
  rightSafeInset = 340,
  topSafeInset = 54,
): [number, number] {
  const left = Math.min(viewportWidth * 0.42, leftSafeInset);
  const right = Math.max(left + 120, viewportWidth - Math.min(viewportWidth * 0.42, rightSafeInset));
  const top = Math.min(viewportHeight * 0.2, topSafeInset);
  const bottom = Math.max(top + 120, viewportHeight - 16);
  return [(left + right) / 2, (top + bottom) / 2];
}

/**
 * Calcule la résolution idéale pour que la feuille ISO complète (cadre + marges blanches)
 * occupe confortablement le corridor libre entre les panneaux flottants.
 */
export function computeFitResolutionForSheet(
  viewportWidth: number,
  viewportHeight: number,
  sheetExtent3857: Extent,
  format: PaperFormat = 'A3',
  orientation: PaperOrientation = 'landscape',
  leftSafeInset = 360,
  rightSafeInset = 340,
  fillRatio = 0.84,
  template: SheetGeometryArg = {},
): number {
  const { widthMm, heightMm, mapWidthMm, mapHeightMm } = getPrintableSheetMetricsMm(
    format,
    orientation,
    template,
  );
  const corridorW = Math.max(220, viewportWidth - leftSafeInset - rightSafeInset);
  const corridorH = Math.max(180, viewportHeight - 84);
  const availPaperW = Math.max(160, corridorW * fillRatio);
  const availPaperH = Math.max(140, corridorH * fillRatio);

  // Convertit la place disponible pour la feuille complète en place disponible pour le cadre utile
  const availMapW = availPaperW * (mapWidthMm / widthMm);
  const availMapH = availPaperH * (mapHeightMm / heightMm);

  const spanX = Math.max(1, sheetExtent3857[2] - sheetExtent3857[0]);
  const spanY = Math.max(1, sheetExtent3857[3] - sheetExtent3857[1]);
  return Math.max(spanX / availMapW, spanY / availMapH);
}

/**
 * Calcule l'emprise géographique exacte (5 cm x 5 cm papier) et la résolution 300 DPI réelle
 * de la loupe PDF, totalement indépendante du zoom de la carte principale.
 */
export function computeLoupeViewParams(
  sheetExtent: Extent,
  normalizedOffset: [number, number],
  scaleDenominator: number,
  projection = 'EPSG:3857',
): {
  center: [number, number];
  extent: Extent;
  resolutionCss: number;
  resolution300Dpi: number;
  groundSpanMeters: number;
} {
  const sheetSpanX = sheetExtent[2] - sheetExtent[0];
  const sheetSpanY = sheetExtent[3] - sheetExtent[1];
  const sheetCenterX = (sheetExtent[0] + sheetExtent[2]) / 2;
  const sheetCenterY = (sheetExtent[1] + sheetExtent[3]) / 2;

  const safeScale = Math.max(100, scaleDenominator);
  const groundSpanMeters = (LOUPE_EXTRACT_MM / 1000) * safeScale;

  const k = getMetersPerMapUnit([sheetCenterX, sheetCenterY], projection);
  const loupeSpan = groundSpanMeters / k;

  const maxOffsetX = Math.max(0, (sheetSpanX - loupeSpan) / 2);
  const maxOffsetY = Math.max(0, (sheetSpanY - loupeSpan) / 2);

  const rawOffsetX = normalizedOffset[0] * sheetSpanX;
  const rawOffsetY = normalizedOffset[1] * sheetSpanY;

  const clampedOffsetX = Math.max(-maxOffsetX, Math.min(maxOffsetX, rawOffsetX));
  const clampedOffsetY = Math.max(-maxOffsetY, Math.min(maxOffsetY, rawOffsetY));

  const cx = sheetCenterX + clampedOffsetX;
  const cy = sheetCenterY + clampedOffsetY;
  const half = loupeSpan / 2;

  return {
    center: [cx, cy],
    extent: [cx - half, cy - half, cx + half, cy + half],
    resolutionCss: loupeSpan / LOUPE_CSS_PX,
    resolution300Dpi: loupeSpan / LOUPE_DEVICE_PX,
    groundSpanMeters,
  };
}

/**
 * Formate le dénominateur d'échelle avec une espace standard lisible (évite le collage
 * visuel de U+202F en police Inter dans Canvas 2D et PDF).
 */
export function formatScaleDenominator(scale: number): string {
  const grouped = String(Math.round(scale)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return `1 : ${grouped}`;
}
