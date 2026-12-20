import { jsPDF, GState } from 'jspdf';
import type { LabelFont } from '../types.ts';
import type { BorderSide } from '../layout/grid-engine.ts';
import { hexToRgbTuple } from '../map/color.ts';
import type { PdfWorkerPayload, PdfWorkerResponse } from './pdf-types.ts';
import { paintMarginaliaOnPdf, registerCondensed } from './pdf-marginalia.ts';
import { placeVectorMap } from './pdf-vector-body.ts';

/** 1 pixel CSS nominal (96 DPI) en millimètres papier */
const CSS_PX_TO_MM = 25.4 / 96; // 0.264583333 mm
/** 1 millimètre en points typographiques PDF (72 pt / pouce) */
const MM_TO_PT = 72 / 25.4; // 2.834645669 pt

function resolvePdfFont(
  font: LabelFont,
  bold: boolean,
  italic: boolean,
): { family: string; style: string } {
  const style = bold && italic ? 'bolditalic' : bold ? 'bold' : italic ? 'italic' : 'normal';
  switch (font) {
    case 'Arial':
      return { family: 'helvetica', style };
    case 'Courier New':
      return { family: 'courier', style };
    case 'Georgia':
      return { family: 'times', style };
    case 'Inter':
    default:
      return { family: 'helvetica', style };
  }
}

function setFontMm(
  doc: jsPDF,
  font: LabelFont,
  bold: boolean,
  italic: boolean,
  sizeMm: number,
): void {
  const { family, style } = resolvePdfFont(font, bold, italic);
  doc.setFont(family, style);
  doc.setFontSize(Math.max(2, sizeMm * MM_TO_PT));
}

function setAlpha(doc: jsPDF, fillAlpha: number, strokeAlpha: number): void {
  doc.setGState(
    new GState({
      opacity: Math.max(0, Math.min(1, fillAlpha)),
      'stroke-opacity': Math.max(0, Math.min(1, strokeAlpha)),
    }),
  );
}

/** Origine verticale du cadre utile (marges asymétriques du gabarit militaire). */
let currentMapTopMm: number | null = null;

function applyMapClip(
  doc: jsPDF,
  marginMm: number,
  mapWidthMm: number,
  mapHeightMm: number,
): void {
  doc.rect(marginMm, currentMapTopMm ?? marginMm, mapWidthMm, mapHeightMm, null);
  doc.clip();
  doc.discardPath();
}

/**
 * Trace une chaîne vectorielle à l'angle horaire `cwDeg` exact autour du centre `(cxMm, cyMm)`
 * (ou avec alignement horizontal `align` relatif au point `(cxMm, cyMm)`).
 */
function drawRotatedVectorText(
  doc: jsPDF,
  text: string,
  anchorX: number,
  anchorY: number,
  fontCapMm: number,
  cwDeg: number,
  align: 'left' | 'center' | 'right',
  mode: 'fill' | 'stroke',
): void {
  const wMm = doc.getTextWidth(text);
  const dxLocal = align === 'center' ? -wMm / 2 : align === 'right' ? -wMm : 0;
  const dyLocal = fontCapMm * 0.35;

  const rad = (cwDeg * Math.PI) / 180;
  const ux = Math.cos(rad);
  const uy = Math.sin(rad);
  const vx = -Math.sin(rad);
  const vy = Math.cos(rad);

  const bx = anchorX + dxLocal * ux + dyLocal * vx;
  const by = anchorY + dxLocal * uy + dyLocal * vy;

  doc.text(text, bx, by, {
    align: 'left',
    baseline: 'alphabetic',
    angle: -cwDeg,
    renderingMode: mode,
  });
}


function drawVectorGridOnPdf(doc: jsPDF, payload: PdfWorkerPayload): void {
  const { grid, marginMm, mapWidthMm, mapHeightMm, formatScale } = payload;
  if (!grid.enabled) return;

  const pxToMmScaled = CSS_PX_TO_MM * formatScale;
  const [gr, gg, gb] = hexToRgbTuple(grid.color);
  const isLightGrid = 0.299 * gr + 0.587 * gg + 0.114 * gb > 165;

  // 1. Lignes intérieures vectorielles clippées au cadre utile
  doc.saveGraphicsState();
  applyMapClip(doc, marginMm, mapWidthMm, mapHeightMm);
  doc.setLineCap('butt');
  doc.setLineJoin('miter');

  const baseAlpha = Math.max(0.08, Math.min(1, grid.opacity / 100));
  const majorAlpha = Math.min(1, baseAlpha + 0.28);

  for (const pl of grid.polylines) {
    if (pl.ptsMm.length < 2) continue;
    const [sx, sy] = pl.ptsMm[0];
    const deltas: Array<[number, number]> = [];
    for (let i = 1; i < pl.ptsMm.length; i++) {
      deltas.push([pl.ptsMm[i][0] - pl.ptsMm[i - 1][0], pl.ptsMm[i][1] - pl.ptsMm[i - 1][1]]);
    }

    const dashMm =
      grid.lineStyle === 'dash' && !pl.isMajor
        ? [1.6 * formatScale, 1.1 * formatScale]
        : [];
    doc.setLineDashPattern(dashMm, 0);

    // Double filet / halo contrasté sous le quadrillage pour lisibilité sur orthophoto sombre
    if (grid.haloEnabled) {
      if (isLightGrid) {
        doc.setDrawColor(18, 22, 32);
      } else {
        doc.setDrawColor(255, 255, 255);
      }
      setAlpha(doc, 1, baseAlpha * 0.58);
      doc.setLineWidth((pl.isMajor ? 0.85 : 0.62) * formatScale);
      doc.lines(deltas, sx, sy, [1, 1], 'S', false);
    }

    doc.setDrawColor(gr, gg, gb);
    setAlpha(doc, 1, pl.isMajor ? majorAlpha : baseAlpha);
    doc.setLineWidth((pl.isMajor ? 0.40 : 0.25) * formatScale);
    doc.lines(deltas, sx, sy, [1, 1], 'S', false);
  }

  doc.restoreGraphicsState();

  if (!grid.labelsEnabled) return;

  // 2. Étiquettes de bordure vectorielles hiérarchisées + repères d'angles dans la marge blanche ISO
  doc.saveGraphicsState();
  setAlpha(doc, 1, 1);
  doc.setLineDashPattern([], 0);

  const mainFontMm = Math.max(2.0, grid.labelSizePx * pxToMmScaled);
  const subFontMm = mainFontMm * 0.78;
  const pillColorHex = isLightGrid ? '#1b4965' : grid.color;
  const [pr, pg, pb] = hexToRgbTuple(pillColorHex);
  const tickLenMm = 1.1 * formatScale;

  const mapLeft = marginMm;
  const mapTop = payload.mapTopMm;
  const mapRight = marginMm + mapWidthMm;
  const mapBottom = mapTop + mapHeightMm;

  // 2a. Repères complets de zone MGRS / UTM dans les angles de la marge (ex. "31T DM")
  let topLeftReservedRight = mapLeft + 5 * formatScale;
  for (const badge of grid.cornerBadges) {
    setFontMm(doc, grid.font, true, false, subFontMm);
    const bw = doc.getTextWidth(badge.text) + 2.2 * formatScale;
    const bh = subFontMm + 1.3 * formatScale;
    const bx = badge.corner === 'top-left' ? mapLeft : mapRight - bw;
    const by =
      badge.corner === 'top-left'
        ? mapTop - tickLenMm - bh - 0.5 * formatScale
        : mapBottom + tickLenMm + 0.5 * formatScale;

    doc.setFillColor(27, 73, 101);
    doc.roundedRect(bx, by, bw, bh, 0.7 * formatScale, 0.7 * formatScale, 'F');
    doc.setTextColor(255, 255, 255);
    drawRotatedVectorText(doc, badge.text, bx + bw / 2, by + bh / 2, subFontMm * 0.72, 0, 'center', 'fill');

    if (badge.corner === 'top-left') {
      topLeftReservedRight = Math.max(topLeftReservedRight, bx + bw + 2.2 * formatScale);
    }
  }

  const placedBySide: Record<BorderSide, number[]> = {
    top: [],
    bottom: [],
    left: [],
    right: [],
  };

  const sortedTicks = [...grid.ticks].sort((a, b) => Number(b.isMajor) - Number(a.isMajor));

  for (const tick of sortedTicks) {
    const { xMm, yMm } = tick;

    if (tick.side === 'top') {
      if (xMm < topLeftReservedRight || xMm > mapRight - 5 * formatScale) continue;
    } else if (tick.side === 'bottom') {
      const rightGuard = grid.cornerBadges.some((b) => b.corner === 'bottom-right')
        ? 14 * formatScale
        : 5 * formatScale;
      if (xMm < mapLeft + 5 * formatScale || xMm > mapRight - rightGuard) continue;
    } else {
      if (yMm < mapTop + 5.5 * formatScale || yMm > mapBottom - 5.5 * formatScale) continue;
    }

    setFontMm(doc, grid.font, true, false, mainFontMm);
    const mainW = doc.getTextWidth(tick.label);
    let prefixW = 0;
    if (tick.prefixLabel) {
      setFontMm(doc, grid.font, false, false, subFontMm);
      prefixW = doc.getTextWidth(tick.prefixLabel) + 0.9 * formatScale;
    }

    const pillW = prefixW + mainW + 2.2 * formatScale;
    const pillH = mainFontMm + 1.35 * formatScale;
    const isHorizontal = tick.side === 'top' || tick.side === 'bottom';
    const axisVal = isHorizontal ? xMm : yMm;
    const minSpacing = pillW + 2.2 * formatScale;

    if (placedBySide[tick.side].some((p) => Math.abs(p - axisVal) < minSpacing)) {
      continue;
    }
    placedBySide[tick.side].push(axisVal);

    // Amorce vectorielle
    doc.setDrawColor(pr, pg, pb);
    doc.setLineWidth((tick.isMajor ? 0.38 : 0.26) * formatScale);
    if (tick.side === 'top') {
      doc.line(xMm, mapTop, xMm, mapTop - tickLenMm);
    } else if (tick.side === 'bottom') {
      doc.line(xMm, mapBottom, xMm, mapBottom + tickLenMm);
    } else if (tick.side === 'left') {
      doc.line(mapLeft, yMm, mapLeft - tickLenMm, yMm);
    } else {
      doc.line(mapRight, yMm, mapRight + tickLenMm, yMm);
    }

    // Centre de la pastille dans la marge blanche ISO
    let cx = xMm;
    let cy = yMm;
    let cwDeg = 0;
    let rectW = pillW;
    let rectH = pillH;

    if (tick.side === 'top') {
      cy = mapTop - tickLenMm - 0.45 * formatScale - pillH / 2;
    } else if (tick.side === 'bottom') {
      cy = mapBottom + tickLenMm + 0.45 * formatScale + pillH / 2;
    } else if (tick.side === 'left') {
      cx = mapLeft - tickLenMm - 0.45 * formatScale - pillH / 2;
      cwDeg = -90;
      rectW = pillH;
      rectH = pillW;
    } else {
      cx = mapRight + tickLenMm + 0.45 * formatScale + pillH / 2;
      cwDeg = 90;
      rectW = pillH;
      rectH = pillW;
    }

    if (tick.isMajor) {
      doc.setFillColor(238, 240, 255);
      setAlpha(doc, 1, 0.85);
      doc.setLineWidth(0.30 * formatScale);
    } else {
      doc.setFillColor(255, 255, 255);
      setAlpha(doc, 0.98, 0.45);
      doc.setLineWidth(0.22 * formatScale);
    }
    doc.setDrawColor(pr, pg, pb);
    doc.roundedRect(
      cx - rectW / 2,
      cy - rectH / 2,
      rectW,
      rectH,
      0.7 * formatScale,
      0.7 * formatScale,
      'FD',
    );

    setAlpha(doc, 1, 1);
    doc.setTextColor(pr, pg, pb);

    const rad = (cwDeg * Math.PI) / 180;
    const ux = Math.cos(rad);
    const uy = Math.sin(rad);
    const totalContentW = prefixW + mainW;
    const startOffset = -totalContentW / 2;

    if (tick.prefixLabel) {
      setFontMm(doc, grid.font, false, false, subFontMm);
      const px = cx + startOffset * ux;
      const py = cy + startOffset * uy;
      drawRotatedVectorText(doc, tick.prefixLabel, px, py, subFontMm * 0.72, cwDeg, 'left', 'fill');
    }

    setFontMm(doc, grid.font, true, false, mainFontMm);
    const mx = cx + (startOffset + prefixW) * ux;
    const my = cy + (startOffset + prefixW) * uy;
    drawRotatedVectorText(doc, tick.label, mx, my, mainFontMm * 0.72, cwDeg, 'left', 'fill');
  }

  doc.restoreGraphicsState();
}

function buildPdfArrayBuffer(payload: PdfWorkerPayload): { buffer: ArrayBuffer; timings: NonNullable<PdfWorkerResponse['timings']> } {
  const tStart = performance.now();
  const {
    orientation,
    scaleDenominator,
    widthMm,
    heightMm,
    formatScale,
    blocks,
    mapTopMm,
  } = payload;
  currentMapTopMm = mapTopMm;

  // Raster : flux de page non compressés (les images ont leur propre filtre). Fond vectoriel : le
  // flux de la page porte toute la carte (plusieurs dizaines de Mo de texte), compressé.
  // Le format DTM est calculé : l'orientation suit les dimensions réelles de la feuille.
  const doc = new jsPDF({
    orientation: widthMm > heightMm ? 'landscape' : widthMm < heightMm ? 'portrait' : orientation,
    unit: 'mm',
    format: [widthMm, heightMm],
    compress: Boolean(payload.vectorMap),
  });

  doc.setProperties({
    title: payload.title,
    subject: `Carte topographique 1:${scaleDenominator} — ${payload.vectorMap ? 'fond vectoriel' : `${payload.dpi} DPI`} — ${payload.epsgCode}`,
    creator: 'Graticule — générateur de cartes DTM50 / DTM100',
  });

  // 1. Fond blanc
  doc.setFillColor(255, 255, 255);
  doc.rect(0, 0, widthMm, heightMm, 'F');
  const tFonts = performance.now();

  // 2. Mosaïque du fond cartographique. PNG (indexé 256 couleurs ou RVB sans perte) : décodé par
  // jsPDF puis recompressé en `/FlateDecode` (prédicteur Paeth, niveau 9 ; une image indexée reste
  // en `/Indexed`, un octet par pixel). JPEG : flux `/DCTDecode` tel quel.
  for (const b of blocks) {
    if (b.format === 'PNG') doc.addImage(b.bytes, 'PNG', b.xMm, b.yMm, b.wMm, b.hMm, undefined, 'SLOW');
    else doc.addImage(b.bytes, 'JPEG', b.xMm, b.yMm, b.wMm, b.hMm, undefined, 'NONE');
  }
  // Fond vectoriel : écrit dans la page, couche par couche, découpé au cadre utile (polices de
  // l'habillage enregistrées d'abord, pour les écritures de la carte).
  if (payload.vectorMap) {
    const condensed = registerCondensed(doc, payload.marginFonts ?? null);
    placeVectorMap(doc, payload.vectorMap, { x: payload.marginMm, y: mapTopMm, w: payload.mapWidthMm, h: payload.mapHeightMm }, condensed);
  }
  const tImages = performance.now();

  // 3. Quadrillage kilométrique vectoriel
  drawVectorGridOnPdf(doc, payload);

  // 4. Habillage hors-cadre (bandeau, filet du cadre, graduations, bloc inférieur)
  paintMarginaliaOnPdf(doc, payload.marginalia, payload.marginFonts ?? null);

  // 5. Hirondelles de coupe
  doc.saveGraphicsState();
  setAlpha(doc, 1, 1);
  doc.setLineDashPattern([], 0);
  doc.setDrawColor(120, 120, 130);
  doc.setLineWidth(0.18 * formatScale);
  const cm = 2.0 * formatScale;
  const cl = 3.2 * formatScale;
  doc.line(cm, cm, cm + cl, cm);
  doc.line(cm, cm, cm, cm + cl);
  doc.line(widthMm - cm - cl, cm, widthMm - cm, cm);
  doc.line(widthMm - cm, cm, widthMm - cm, cm + cl);
  doc.line(widthMm - cm - cl, heightMm - cm, widthMm - cm, heightMm - cm);
  doc.line(widthMm - cm, heightMm - cm - cl, widthMm - cm, heightMm - cm);
  doc.line(cm, heightMm - cm, cm + cl, heightMm - cm);
  doc.line(cm, heightMm - cm - cl, cm, heightMm - cm);
  doc.restoreGraphicsState();
  const tVectors = performance.now();

  const buffer = doc.output('arraybuffer');
  const tEnd = performance.now();

  return {
    buffer,
    timings: {
      fontsMs: Math.round(tFonts - tStart),
      imagesMs: Math.round(tImages - tFonts),
      vectorsMs: Math.round(tVectors - tImages),
      outputMs: Math.round(tEnd - tVectors),
      totalMs: Math.round(tEnd - tStart),
    },
  };
}

self.onmessage = (evt: MessageEvent<PdfWorkerPayload>) => {
  try {
    const { buffer: pdfBuffer, timings } = buildPdfArrayBuffer(evt.data);
    const res: PdfWorkerResponse = { ok: true, pdfBuffer, timings };
    (self as unknown as Worker).postMessage(res, [pdfBuffer]);
  } catch (err) {
    const res: PdfWorkerResponse = {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
    (self as unknown as Worker).postMessage(res);
  }
};
