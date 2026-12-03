import { jsPDF, GState } from 'jspdf';
import type { CornerPosition, DashStyle, LabelFont } from '../types.ts';
import type { BorderSide } from '../layout/grid-engine.ts';
import {
  computeExactScaleBarSpec,
  type OccupiedCornerBox,
} from '../layout/carto-furniture.ts';
import { formatScaleDenominator, type ScreenBox } from '../layout/paper-math.ts';
import { computeLabelPlacementOffsets, hexToRgbTuple } from '../map/styles.ts';
import type {
  PdfVectorFeature,
  PdfWorkerPayload,
  PdfWorkerResponse,
} from './pdf-types.ts';
import { paintMarginaliaOnPdf } from './pdf-marginalia.ts';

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

function getDashMm(dash: DashStyle, lineWidthMm: number): number[] {
  const w = Math.max(0.2, lineWidthMm);
  if (dash === 'dash') return [w * 4, w * 2.5];
  if (dash === 'dot') return [w * 1.2, w * 2.2];
  return [];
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

function truncatePdfText(doc: jsPDF, text: string, maxWidthMm: number): string {
  if (doc.getTextWidth(text) <= maxWidthMm) return text;
  let clipped = text;
  while (clipped.length > 1 && doc.getTextWidth(`${clipped}…`) > maxWidthMm) {
    clipped = clipped.slice(0, -1);
  }
  return `${clipped}…`;
}

function wrapPdfTextLines(
  doc: jsPDF,
  text: string,
  maxWidthMm: number,
  maxLines = 2,
): string[] {
  if (maxWidthMm <= 5 || doc.getTextWidth(text) <= maxWidthMm) {
    return [text];
  }
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = '';

  for (let i = 0; i < words.length; i++) {
    const candidate = current ? `${current} ${words[i]}` : words[i];
    if (doc.getTextWidth(candidate) <= maxWidthMm || !current) {
      current = candidate;
    } else {
      lines.push(current);
      if (lines.length === maxLines - 1) {
        const rest = words.slice(i).join(' ');
        lines.push(truncatePdfText(doc, rest, maxWidthMm));
        return lines;
      }
      current = words[i];
    }
  }
  if (current) lines.push(current);
  return lines.slice(0, maxLines);
}

function stackPdfCornerMm(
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

function drawVectorFeaturesOnPdf(
  doc: jsPDF,
  features: PdfVectorFeature[],
  marginMm: number,
  mapWidthMm: number,
  mapHeightMm: number,
  formatScale: number,
): void {
  if (features.length === 0) return;

  const pxToMmScaled = CSS_PX_TO_MM * formatScale;

  doc.saveGraphicsState();
  applyMapClip(doc, marginMm, mapWidthMm, mapHeightMm);
  doc.setLineCap('round');
  doc.setLineJoin('round');

  for (const f of features) {
    const p = f.props;
    if (!p.visible || p.isFreeLabel) continue;

    const [sr, sg, sb] = hexToRgbTuple(p.color);
    const [fr, fg, fb] = hexToRgbTuple(p.fillColor);
    const strokeAlpha = (p.opacity ?? 100) / 100;
    const fillAlpha = (p.fillOpacity ?? 20) / 100;
    const lwMm = Math.max(0, p.weight * pxToMmScaled);
    const hasStroke = lwMm > 0 && strokeAlpha > 0;
    const hasFill = fillAlpha > 0;

    doc.setDrawColor(sr, sg, sb);
    doc.setFillColor(fr, fg, fb);
    doc.setLineWidth(Math.max(0.05, lwMm));

    if (f.geomType === 'Point' && f.pointMm) {
      doc.setLineDashPattern([], 0);
      setAlpha(doc, fillAlpha, strokeAlpha);
      const radMm = Math.max(0.5, p.pointRadius * pxToMmScaled);
      const styleMode = hasFill && hasStroke ? 'FD' : hasFill ? 'F' : hasStroke ? 'S' : null;
      if (styleMode) {
        doc.circle(f.pointMm[0], f.pointMm[1], radMm, styleMode);
      }
      continue;
    }

    const dashPattern = getDashMm(p.dash, lwMm);
    doc.setLineDashPattern(dashPattern, 0);
    setAlpha(doc, fillAlpha, strokeAlpha);

    if (f.geomType === 'LineString' && f.lineMm && f.lineMm.length >= 2) {
      if (!hasStroke) continue;
      const [startX, startY] = f.lineMm[0];
      const deltas: Array<[number, number]> = [];
      for (let i = 1; i < f.lineMm.length; i++) {
        deltas.push([
          f.lineMm[i][0] - f.lineMm[i - 1][0],
          f.lineMm[i][1] - f.lineMm[i - 1][1],
        ]);
      }
      doc.lines(deltas, startX, startY, [1, 1], 'S', false);
    } else if (f.geomType === 'Circle' && f.circleMm) {
      const styleMode = hasFill && hasStroke ? 'FD' : hasFill ? 'F' : hasStroke ? 'S' : null;
      if (styleMode) {
        doc.ellipse(
          f.circleMm.cx,
          f.circleMm.cy,
          f.circleMm.rx,
          f.circleMm.ry,
          styleMode,
        );
      }
    } else if (f.geomType === 'Polygon' && f.ringsMm && f.ringsMm.length > 0) {
      const ring = f.ringsMm[0];
      if (!ring || ring.length < 3) continue;
      const [startX, startY] = ring[0];
      const deltas: Array<[number, number]> = [];
      for (let i = 1; i < ring.length; i++) {
        deltas.push([ring[i][0] - ring[i - 1][0], ring[i][1] - ring[i - 1][1]]);
      }
      const styleMode = hasFill && hasStroke ? 'FD' : hasFill ? 'F' : hasStroke ? 'S' : null;
      if (styleMode) {
        doc.lines(deltas, startX, startY, [1, 1], styleMode, true);
      }
    }
  }

  doc.restoreGraphicsState();
}

function boxesIntersectMm(a: ScreenBox, b: ScreenBox, padMm = 0.6): boolean {
  return !(
    a.right + padMm < b.left ||
    a.left - padMm > b.right ||
    a.bottom + padMm < b.top ||
    a.top - padMm > b.bottom
  );
}

function drawVectorLabelsOnPdf(
  doc: jsPDF,
  features: PdfVectorFeature[],
  marginMm: number,
  mapWidthMm: number,
  mapHeightMm: number,
  formatScale: number,
  declutter: boolean,
): void {
  if (features.length === 0) return;

  const pxToMmScaled = CSS_PX_TO_MM * formatScale;
  const placedBoxes: ScreenBox[] = [];

  // En cas d'anti-collision (`declutter`), les entités de premier plan (`zIndex` supérieur) sont prioritaires
  const ordered = declutter ? [...features].reverse() : features;
  const labelsToRender: Array<{
    feat: PdfVectorFeature;
    lines: string[];
    tx: number;
    ty: number;
    textAlign: 'left' | 'center' | 'right';
    fontMm: number;
    lineHeightMm: number;
    rotDeg: number;
    boxW: number;
    boxH: number;
    padMm: number;
    padXMm: number;
  }> = [];

  // Réserve aussi l'emprise des figurés ponctuels pour éviter qu'un texte ne recouvre un point
  if (declutter) {
    for (const f of ordered) {
      if (!f.props.visible || f.props.isFreeLabel || f.geomType !== 'Point' || !f.pointMm) continue;
      const r = Math.max(0.8, f.props.pointRadius * pxToMmScaled);
      placedBoxes.push({
        left: f.pointMm[0] - r,
        top: f.pointMm[1] - r,
        right: f.pointMm[0] + r,
        bottom: f.pointMm[1] + r,
        width: r * 2,
        height: r * 2,
      });
    }
  }

  for (const feat of ordered) {
    const p = feat.props;
    if (!p.visible) continue;
    const rawText = p.isFreeLabel
      ? p.labelText.trim() || p.name.trim() || 'Étiquette'
      : p.labelText;
    if (!rawText || !rawText.trim()) continue;

    const lines = rawText.split(/\r?\n/);
    const isPoint = feat.geomType === 'Point';
    const fontMm = Math.max(1.8, p.labelSize * pxToMmScaled);
    const lineHeightMm = fontMm * 1.24;

    setFontMm(doc, p.labelFont, p.labelBold, p.labelItalic, fontMm);
    let maxLineW = 0;
    for (const line of lines) {
      const w = doc.getTextWidth(line);
      if (w > maxLineW) maxLineW = w;
    }

    const padMm = Math.max(0, p.labelPadding) * pxToMmScaled;
    const padXMm = (Math.max(0, p.labelPadding) + 2) * pxToMmScaled;
    const totalTextH = lines.length * lineHeightMm;
    const boxW = maxLineW + (p.labelBg || p.labelStroke ? padXMm * 2 : 1.2);
    const boxH = totalTextH + (p.labelBg || p.labelStroke ? padMm * 2 : 0.8);

    const { offsetX, offsetY, textAlign } = computeLabelPlacementOffsets(
      p,
      isPoint,
      pxToMmScaled,
    );
    const rotDeg = p.isFreeLabel || isPoint ? p.rotation : 0;
    const tx = feat.labelAnchorMm[0] + offsetX;
    const ty = feat.labelAnchorMm[1] + offsetY;

    const alignMode: 'left' | 'center' | 'right' =
      textAlign === 'left' ? 'left' : textAlign === 'right' ? 'right' : 'center';

    const cx =
      alignMode === 'left' ? tx + boxW / 2 : alignMode === 'right' ? tx - boxW / 2 : tx;
    const aabb: ScreenBox = {
      left: cx - boxW / 2,
      top: ty - boxH / 2,
      right: cx + boxW / 2,
      bottom: ty + boxH / 2,
      width: boxW,
      height: boxH,
    };

    if (declutter && placedBoxes.some((b) => boxesIntersectMm(aabb, b, 0.4))) {
      continue;
    }
    placedBoxes.push(aabb);

    labelsToRender.push({
      feat,
      lines,
      tx,
      ty,
      textAlign: alignMode,
      fontMm,
      lineHeightMm,
      rotDeg,
      boxW,
      boxH,
      padMm,
      padXMm,
    });
  }

  // Remet dans l'ordre croissant de zIndex pour le rendu pictural
  if (declutter) {
    labelsToRender.reverse();
  }

  doc.saveGraphicsState();
  applyMapClip(doc, marginMm, mapWidthMm, mapHeightMm);
  doc.setLineCap('round');
  doc.setLineJoin('round');
  doc.setLineDashPattern([], 0);

  for (const item of labelsToRender) {
    const p = item.feat.props;
    setFontMm(doc, p.labelFont, p.labelBold, p.labelItalic, item.fontMm);

    const rad = (item.rotDeg * Math.PI) / 180;
    const vx = -Math.sin(rad);
    const vy = Math.cos(rad);

    // 1. Boîte de fond et contour éventuels (non tournée ou pour angle nul)
    if ((p.labelBg || (p.labelStroke && p.labelStrokeWidth > 0)) && Math.abs(item.rotDeg) < 1) {
      const bx =
        item.textAlign === 'left'
          ? item.tx - item.padXMm
          : item.textAlign === 'right'
            ? item.tx - item.boxW + item.padXMm
            : item.tx - item.boxW / 2;
      const by = item.ty - item.boxH / 2;

      const [br, bgc, bb] = hexToRgbTuple(p.labelBgColor);
      const [sr, sgc, sb] = hexToRgbTuple(p.labelStrokeColor);
      const fillA = p.labelBg ? p.labelBgOpacity / 100 : 0;
      const strokeA = p.labelStroke && p.labelStrokeWidth > 0 ? p.labelStrokeOpacity / 100 : 0;

      doc.setFillColor(br, bgc, bb);
      doc.setDrawColor(sr, sgc, sb);
      doc.setLineWidth(Math.max(0.1, p.labelStrokeWidth * pxToMmScaled));
      setAlpha(doc, fillA, strokeA);

      const rectMode = fillA > 0 && strokeA > 0 ? 'FD' : fillA > 0 ? 'F' : strokeA > 0 ? 'S' : null;
      if (rectMode) {
        doc.roundedRect(bx, by, item.boxW, item.boxH, 0.7 * formatScale, 0.7 * formatScale, rectMode);
      }
    }

    // 2. Halo vectoriel du texte (stroke arrière arrondi) + Remplissage vectoriel net
    setAlpha(doc, 1, 1);
    const [tr, tg, tb] = hexToRgbTuple(p.labelColor);
    const [hr, hg, hb] = hexToRgbTuple(p.labelHaloColor);
    const haloMm = p.labelHaloWidth > 0 ? p.labelHaloWidth * pxToMmScaled : 0;

    const firstLineOffset = -((item.lines.length - 1) * item.lineHeightMm) / 2;

    if (haloMm > 0) {
      doc.setDrawColor(hr, hg, hb);
      doc.setLineWidth(haloMm);
      for (let i = 0; i < item.lines.length; i++) {
        const dy = firstLineOffset + i * item.lineHeightMm;
        const lx = item.tx + dy * vx;
        const ly = item.ty + dy * vy;
        drawRotatedVectorText(
          doc,
          item.lines[i],
          lx,
          ly,
          item.fontMm * 0.72,
          item.rotDeg,
          item.textAlign,
          'stroke',
        );
      }
    }

    doc.setTextColor(tr, tg, tb);
    for (let i = 0; i < item.lines.length; i++) {
      const dy = firstLineOffset + i * item.lineHeightMm;
      const lx = item.tx + dy * vx;
      const ly = item.ty + dy * vy;
      drawRotatedVectorText(
        doc,
        item.lines[i],
        lx,
        ly,
        item.fontMm * 0.72,
        item.rotDeg,
        item.textAlign,
        'fill',
      );
    }
  }

  doc.restoreGraphicsState();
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

function drawVectorCartoucheOnPdf(
  doc: jsPDF,
  mapBox: ScreenBox,
  payload: PdfWorkerPayload,
  occupied: OccupiedCornerBox[],
): void {
  const { cartouche: meta, formatScale: fScale } = payload;
  const u = CSS_PX_TO_MM * fScale;
  const scaleSpec = computeExactScaleBarSpec(meta.scaleDenominator, fScale);

  const margin = 12 * u;
  const gap = 7 * u;
  const padX = 10 * u;
  const padY = 7.5 * u;

  const kickerMm = 7.2 * u;
  const titleMm = 11.8 * u;
  const scaleMm = 8.4 * u;
  const scaleTickMm = scaleMm * 0.88;
  const metaMm = 7.6 * u;

  const barW = scaleSpec.barWidthMm;
  const barH = 5.6 * u;

  const cleanIssuer = (meta.mapIssuer.trim() || 'SERVICE CARTOGRAPHIQUE').toUpperCase();
  const cleanTitle = meta.mapTitle.trim() || 'Document cartographique';
  const numericScaleStr = `${formatScaleDenominator(meta.scaleDenominator)} • ${meta.formatLabel}`;
  const crsLine = `Projection : ${meta.crsLabel}`;
  const footerLine = `${meta.dateLabel} • ${meta.creditsLabel}`;

  setFontMm(doc, 'Inter', true, false, titleMm);
  const titleW = doc.getTextWidth(cleanTitle);
  setFontMm(doc, 'Inter', true, false, scaleMm);
  const scaleRowW = barW + 14 * u + doc.getTextWidth(numericScaleStr);
  setFontMm(doc, 'Inter', false, false, metaMm);
  const crsW = doc.getTextWidth(crsLine);
  const creditsTargetW = Math.min(doc.getTextWidth(footerLine), 108 * fScale);
  setFontMm(doc, 'Inter', true, false, kickerMm);
  const kickerW = 24 * u + doc.getTextWidth(cleanIssuer);

  const desiredContentW = Math.max(titleW, scaleRowW, crsW, creditsTargetW, kickerW);
  const maxCardW = Math.min(mapBox.width - margin * 2, 122 * fScale);
  const minCardW = Math.min(maxCardW, barW + padX * 2 + 44 * u);
  const cardW = Math.max(minCardW, Math.min(maxCardW, desiredContentW + padX * 2 + 4 * u));
  const innerW = Math.max(20, cardW - padX * 2);

  setFontMm(doc, 'Inter', false, false, metaMm);
  const wrappedCredits = wrapPdfTextLines(doc, footerLine, innerW, 2);

  const rowGap = 3.2 * u;
  const sepSpace = 5.6 * u;
  const scaleBlockH = scaleTickMm + 2.5 * u + barH;
  const creditsBlockH =
    wrappedCredits.length * metaMm + (wrappedCredits.length - 1) * (2 * u);

  const cardH =
    padY * 2 +
    kickerMm +
    rowGap +
    titleMm +
    sepSpace +
    scaleBlockH +
    sepSpace * 0.8 +
    metaMm +
    rowGap * 0.9 +
    creditsBlockH;

  const x = mapBox.right - margin - cardW;
  const y = stackPdfCornerMm(mapBox, 'bottom-right', cardH, margin, gap, occupied);
  const radius = 0.9 * fScale;

  doc.saveGraphicsState();
  setAlpha(doc, 0.97, 0.30);
  doc.setFillColor(255, 255, 255);
  doc.setDrawColor(22, 22, 22);
  doc.setLineWidth(0.25 * fScale);
  doc.setLineDashPattern([], 0);
  doc.roundedRect(x, y, cardW, cardH, radius, radius, 'FD');

  // Liseré supérieur accent Graticule
  setAlpha(doc, 1, 1);
  doc.setFillColor(27, 73, 101);
  doc.rect(x + 0.15, y, cardW - 0.3, 0.65 * fScale, 'F');

  let cursorY = y + padY + 1.2 * u;

  // 1. Repère graphique Graticule vectoriel + Émetteur
  const flagW = 16 * u;
  const flagH = kickerMm * 0.88;
  const stripeW = flagW / 3;
  const flagY = cursorY + (kickerMm - flagH) / 2;
  doc.setFillColor(27, 73, 101);
  doc.rect(x + padX, flagY, stripeW, flagH, 'F');
  doc.setFillColor(111, 147, 168);
  doc.rect(x + padX + stripeW, flagY, stripeW, flagH, 'F');
  doc.setFillColor(232, 241, 245);
  doc.rect(x + padX + stripeW * 2, flagY, stripeW, flagH, 'F');
  doc.setDrawColor(160, 160, 170);
  doc.setLineWidth(0.14 * fScale);
  doc.rect(x + padX, flagY, flagW, flagH, 'S');

  setFontMm(doc, 'Inter', true, false, kickerMm);
  doc.setTextColor(22, 22, 22);
  drawRotatedVectorText(
    doc,
    truncatePdfText(doc, cleanIssuer, innerW - flagW - 5.5 * u),
    x + padX + flagW + 5 * u,
    cursorY + kickerMm / 2,
    kickerMm * 0.72,
    0,
    'left',
    'fill',
  );
  cursorY += kickerMm + rowGap;

  // 2. Titre
  setFontMm(doc, 'Inter', true, false, titleMm);
  doc.setTextColor(22, 22, 22);
  drawRotatedVectorText(
    doc,
    truncatePdfText(doc, cleanTitle, innerW),
    x + padX,
    cursorY + titleMm / 2,
    titleMm * 0.72,
    0,
    'left',
    'fill',
  );
  cursorY += titleMm + sepSpace * 0.5;

  doc.setDrawColor(210, 210, 218);
  doc.setLineWidth(0.20 * fScale);
  doc.line(x + padX, cursorY, x + cardW - padX, cursorY);
  cursorY += sepSpace * 0.5;

  // 3. Échelle graphique vectorielle exacte (`barW` mm) + Échelle numérique
  const barX = x + padX;
  const barTopLabelY = cursorY;
  const barY = barTopLabelY + scaleTickMm + 2.2 * u;

  setFontMm(doc, 'Inter', true, false, scaleTickMm);
  doc.setTextColor(22, 22, 22);
  const wZero = doc.getTextWidth('0');
  const wMid = doc.getTextWidth(scaleSpec.labelMid);
  const wMax = doc.getTextWidth(scaleSpec.labelMax);
  const midFrac = scaleSpec.segments === 5 ? 2 / 5 : 0.5;
  const midX = barX + barW * midFrac;
  const canFitMid =
    midX - wMid / 2 > barX + wZero + 1.2 * fScale &&
    midX + wMid / 2 < barX + barW - wMax - 1.2 * fScale;

  drawRotatedVectorText(doc, '0', barX, barTopLabelY + scaleTickMm / 2, scaleTickMm * 0.72, 0, 'left', 'fill');
  if (canFitMid) {
    drawRotatedVectorText(
      doc,
      scaleSpec.labelMid,
      midX,
      barTopLabelY + scaleTickMm / 2,
      scaleTickMm * 0.72,
      0,
      'center',
      'fill',
    );
  }
  drawRotatedVectorText(
    doc,
    scaleSpec.labelMax,
    barX + barW,
    barTopLabelY + scaleTickMm / 2,
    scaleTickMm * 0.72,
    0,
    'right',
    'fill',
  );

  const segW = barW / scaleSpec.segments;
  for (let i = 0; i < scaleSpec.segments; i++) {
    const sx = barX + i * segW;
    if (i % 2 === 0) {
      doc.setFillColor(27, 73, 101);
    } else {
      doc.setFillColor(255, 255, 255);
    }
    doc.rect(sx, barY, segW, barH, 'F');
  }
  doc.setDrawColor(22, 22, 22);
  doc.setLineWidth(0.24 * fScale);
  doc.rect(barX, barY, barW, barH, 'S');

  const tickUp = 0.5 * fScale;
  doc.line(barX, barY - tickUp, barX, barY);
  if (canFitMid) {
    doc.line(midX, barY - tickUp, midX, barY);
  }
  doc.line(barX + barW, barY - tickUp, barX + barW, barY);

  const numAvailW = innerW - barW - 8 * u;
  if (numAvailW > 12 * fScale) {
    setFontMm(doc, 'Inter', true, false, scaleMm);
    doc.setTextColor(27, 73, 101);
    drawRotatedVectorText(
      doc,
      truncatePdfText(doc, numericScaleStr, numAvailW),
      x + cardW - padX,
      barY + barH / 2,
      scaleMm * 0.72,
      0,
      'right',
      'fill',
    );
  }

  cursorY = barY + barH + sepSpace * 0.8;

  // 4. Système de coordonnées + Crédits légaux complets sur 1 à 2 lignes
  setFontMm(doc, 'Inter', false, false, metaMm);
  doc.setTextColor(58, 58, 58);
  drawRotatedVectorText(
    doc,
    truncatePdfText(doc, crsLine, innerW),
    x + padX,
    cursorY + metaMm / 2,
    metaMm * 0.72,
    0,
    'left',
    'fill',
  );
  cursorY += metaMm + rowGap * 0.9;

  doc.setTextColor(85, 85, 85);
  for (const line of wrappedCredits) {
    drawRotatedVectorText(
      doc,
      line,
      x + padX,
      cursorY + metaMm / 2,
      metaMm * 0.72,
      0,
      'left',
      'fill',
    );
    cursorY += metaMm + 2 * u;
  }

  doc.restoreGraphicsState();

  occupied.push({
    pos: 'bottom-right',
    rect: { left: x, top: y, right: x + cardW, bottom: y + cardH, width: cardW, height: cardH },
  });
}

function drawVectorNorthArrowOnPdf(
  doc: jsPDF,
  mapBox: ScreenBox,
  payload: PdfWorkerPayload,
  occupied: OccupiedCornerBox[],
): void {
  const { north, formatScale: fScale } = payload;
  if (!north.enabled) return;

  const u = CSS_PX_TO_MM * fScale;
  const h = north.sizeUnits * u;
  const w = h * 0.78;
  const margin = 12 * u;
  const gap = 7 * u;
  const padX = 6 * u;
  const padY = 6.5 * u;

  const cardW = w + padX * 2;
  const cardH = h + padY * 2;

  const x =
    north.position === 'top-left' || north.position === 'bottom-left'
      ? mapBox.left + margin
      : mapBox.right - margin - cardW;
  const y = stackPdfCornerMm(mapBox, north.position, cardH, margin, gap, occupied);

  doc.saveGraphicsState();
  setAlpha(doc, 0.96, 0.28);
  doc.setFillColor(255, 255, 255);
  doc.setDrawColor(22, 22, 22);
  doc.setLineWidth(0.24 * fScale);
  doc.setLineDashPattern([], 0);
  doc.roundedRect(x, y, cardW, cardH, 0.9 * fScale, 0.9 * fScale, 'FD');

  setAlpha(doc, 1, 1);
  const cx = x + cardW / 2;
  const nFontMm = h * 0.25;
  setFontMm(doc, 'Inter', true, false, nFontMm);
  doc.setTextColor(22, 22, 22);
  drawRotatedVectorText(doc, 'N', cx, y + 4 * u + nFontMm / 2, nFontMm * 0.72, 0, 'center', 'fill');

  const arrowTop = y + 5 * u + nFontMm + 2 * u;
  const arrowBottom = y + cardH - 5 * u;
  const arrowH = Math.max(3, arrowBottom - arrowTop);
  const halfW = w * 0.34;

  doc.setLineJoin('round');
  doc.setLineCap('round');

  if (north.style === 'classic') {
    const notchY = arrowBottom - arrowH * 0.22;
    doc.setLineWidth(0.28 * fScale);
    doc.setDrawColor(22, 22, 22);

    doc.setFillColor(27, 73, 101);
    doc.lines(
      [
        [-halfW, arrowBottom - arrowTop],
        [halfW, notchY - arrowBottom],
      ],
      cx,
      arrowTop,
      [1, 1],
      'FD',
      true,
    );

    doc.setFillColor(255, 255, 255);
    doc.lines(
      [
        [halfW, arrowBottom - arrowTop],
        [-halfW, notchY - arrowBottom],
      ],
      cx,
      arrowTop,
      [1, 1],
      'FD',
      true,
    );
  } else if (north.style === 'minimal') {
    doc.setDrawColor(22, 22, 22);
    doc.setLineWidth(0.52 * fScale);
    doc.line(cx, arrowBottom, cx, arrowTop);
    doc.line(cx - halfW * 0.78, arrowTop + arrowH * 0.36, cx, arrowTop);
    doc.line(cx, arrowTop, cx + halfW * 0.78, arrowTop + arrowH * 0.36);

    const crossY = arrowTop + arrowH * 0.64;
    doc.setDrawColor(27, 73, 101);
    doc.setLineWidth(0.35 * fScale);
    doc.line(cx - halfW * 0.65, crossY, cx + halfW * 0.65, crossY);
  } else {
    const midY = (arrowTop + arrowBottom) / 2;
    const radius = Math.min(halfW * 0.95, arrowH * 0.44);
    const sw = 0.25 * fScale;

    doc.setDrawColor(90, 90, 95);
    doc.setLineWidth(sw);
    doc.circle(cx, midY, radius * 0.78, 'S');

    doc.setDrawColor(22, 22, 22);
    doc.line(cx - radius, midY, cx + radius, midY);

    const starW = radius * 0.28;
    doc.setFillColor(255, 255, 255);
    doc.lines(
      [
        [-starW, -radius * 1.08],
        [starW * 2, 0],
      ],
      cx,
      midY + radius * 1.08,
      [1, 1],
      'FD',
      true,
    );

    doc.setFillColor(27, 73, 101);
    doc.lines(
      [
        [-starW, radius * 1.12],
        [starW * 2, 0],
      ],
      cx,
      midY - radius * 1.12,
      [1, 1],
      'FD',
      true,
    );
  }

  doc.restoreGraphicsState();

  occupied.push({
    pos: north.position,
    rect: { left: x, top: y, right: x + cardW, bottom: y + cardH, width: cardW, height: cardH },
  });
}

function drawVectorLegendOnPdf(
  doc: jsPDF,
  mapBox: ScreenBox,
  payload: PdfWorkerPayload,
  occupied: OccupiedCornerBox[],
): void {
  const { legend, formatScale: fScale } = payload;
  if (!legend.enabled) return;

  const u = CSS_PX_TO_MM * fScale;
  const margin = 12 * u;
  const gap = 7 * u;
  const padX = 10 * u;
  const padY = 8 * u;
  const titleMm = 10.5 * u;
  const itemMm = 9.8 * u;
  const rowH = 17 * u;
  const swatchW = 22 * u;
  const gapSwatch = 8 * u;

  const trimmedTitle = legend.title.trim();
  const hasTitle = trimmedTitle.length > 0;
  const cleanTitle = trimmedTitle.toUpperCase();
  setFontMm(doc, 'Inter', true, false, titleMm);
  let maxTextW = hasTitle ? doc.getTextWidth(cleanTitle) : 0;

  setFontMm(doc, 'Inter', false, false, itemMm);
  if (legend.entries.length === 0) {
    maxTextW = Math.max(maxTextW, doc.getTextWidth('Aucune entité dans l’emprise'));
  } else {
    for (const e of legend.entries) {
      const w = swatchW + gapSwatch + doc.getTextWidth(e.displayLabel);
      if (w > maxTextW) maxTextW = w;
    }
  }

  const maxAllowedW = Math.min(mapBox.width * 0.42, mapBox.width - margin * 2);
  const cardW = Math.min(maxAllowedW, maxTextW + padX * 2 + 4 * u);
  const rowsCount = Math.max(1, legend.entries.length);
  const headerH = hasTitle ? titleMm + 8 * u : 0;
  const cardH = padY * 2 + headerH + rowsCount * rowH;

  const x =
    legend.position === 'top-left' || legend.position === 'bottom-left'
      ? mapBox.left + margin
      : mapBox.right - margin - cardW;
  const y = stackPdfCornerMm(mapBox, legend.position, cardH, margin, gap, occupied);

  doc.saveGraphicsState();
  setAlpha(doc, 0.96, 0.28);
  doc.setFillColor(255, 255, 255);
  doc.setDrawColor(22, 22, 22);
  doc.setLineWidth(0.24 * fScale);
  doc.setLineDashPattern([], 0);
  doc.roundedRect(x, y, cardW, cardH, 0.9 * fScale, 0.9 * fScale, 'FD');

  setAlpha(doc, 1, 1);
  if (hasTitle) {
    setFontMm(doc, 'Inter', true, false, titleMm);
    doc.setTextColor(22, 22, 22);
    drawRotatedVectorText(
      doc,
      cleanTitle,
      x + padX,
      y + padY + titleMm / 2,
      titleMm * 0.72,
      0,
      'left',
      'fill',
    );

    const sepY = y + padY + titleMm + 4 * u;
    const blueLineEnd = x + padX + Math.min(cardW - padX * 2, 28 * u);
    doc.setDrawColor(27, 73, 101);
    doc.setLineWidth(0.42 * fScale);
    doc.line(x + padX, sepY, blueLineEnd, sepY);

    doc.setDrawColor(215, 215, 222);
    doc.setLineWidth(0.22 * fScale);
    doc.line(blueLineEnd, sepY, x + cardW - padX, sepY);
  }

  const listStartY = y + padY + headerH;

  if (legend.entries.length === 0) {
    setFontMm(doc, 'Inter', false, true, itemMm);
    doc.setTextColor(102, 102, 102);
    drawRotatedVectorText(
      doc,
      'Aucune entité dans l’emprise',
      x + padX,
      listStartY + rowH / 2,
      itemMm * 0.72,
      0,
      'left',
      'fill',
    );
  } else {
    for (let i = 0; i < legend.entries.length; i++) {
      const entry = legend.entries[i];
      const cy = listStartY + i * rowH + rowH / 2;
      const sx = x + padX;
      const sh = rowH * 0.68;

      // Symbole vectoriel fidèle
      const p = entry.props;
      const [sr, sg, sb] = hexToRgbTuple(p.color);
      const [fr, fg, fb] = hexToRgbTuple(p.fillColor);
      const lw = Math.max(0.25, Math.min(0.9 * fScale, p.weight * 0.85 * u));
      doc.saveGraphicsState();
      doc.setDrawColor(sr, sg, sb);
      doc.setFillColor(fr, fg, fb);
      doc.setLineWidth(lw);
      doc.setLineCap('round');
      doc.setLineJoin('round');
      setAlpha(doc, p.fillOpacity / 100, p.opacity / 100);

      if (entry.geomType === 'Point') {
        doc.setLineDashPattern([], 0);
        const r = Math.max(0.7, Math.min(sh * 0.45, p.pointRadius * 0.65 * u));
        doc.circle(sx + swatchW / 2, cy, r, p.weight > 0 ? 'FD' : 'F');
      } else if (entry.geomType === 'LineString') {
        doc.setLineDashPattern(getDashMm(p.dash, lw), 0);
        const p0x = sx + 0.3;
        const p0y = cy + sh * 0.25;
        doc.lines(
          [
            [swatchW * 0.34, -sh * 0.5],
            [swatchW * 0.30, sh * 0.45],
            [swatchW * 0.32, -sh * 0.45],
          ],
          p0x,
          p0y,
          [1, 1],
          'S',
          false,
        );
      } else if (entry.geomType === 'Circle') {
        doc.setLineDashPattern(getDashMm(p.dash, lw), 0);
        const r = Math.min(swatchW, sh) * 0.45;
        doc.circle(sx + swatchW / 2, cy, r, p.weight > 0 ? 'FD' : 'F');
      } else {
        doc.setLineDashPattern(getDashMm(p.dash, lw), 0);
        const rectH = sh * 0.78;
        doc.rect(sx + 0.3, cy - rectH / 2, swatchW - 0.6, rectH, p.weight > 0 ? 'FD' : 'F');
      }
      doc.restoreGraphicsState();

      setAlpha(doc, 1, 1);
      setFontMm(doc, 'Inter', false, false, itemMm);
      doc.setTextColor(22, 22, 22);
      const labelX = sx + swatchW + gapSwatch;
      const availTextW = Math.max(10, x + cardW - padX - labelX);
      drawRotatedVectorText(
        doc,
        truncatePdfText(doc, entry.displayLabel, availTextW),
        labelX,
        cy,
        itemMm * 0.72,
        0,
        'left',
        'fill',
      );
    }
  }

  doc.restoreGraphicsState();

  occupied.push({
    pos: legend.position,
    rect: { left: x, top: y, right: x + cardW, bottom: y + cardH, width: cardW, height: cardH },
  });
}

function buildPdfArrayBuffer(payload: PdfWorkerPayload): { buffer: ArrayBuffer; timings: NonNullable<PdfWorkerResponse['timings']> } {
  const tStart = performance.now();
  const {
    orientation,
    scaleDenominator,
    widthMm,
    heightMm,
    marginMm,
    mapWidthMm,
    mapHeightMm,
    formatScale,
    blocks,
    features,
    labelDeclutter,
    cartouche,
    mapTopMm,
  } = payload;
  currentMapTopMm = mapTopMm;
  const isMilitary = payload.sheetTemplate === 'military';

  // `compress: false` empêche jsPDF de relancer pako.deflate sur les flux JPEG déjà compressés DCTDecode
  // Le format MTM est calculé : l'orientation suit les dimensions réelles de la feuille.
  const doc = new jsPDF({
    orientation: widthMm > heightMm ? 'landscape' : widthMm < heightMm ? 'portrait' : orientation,
    unit: 'mm',
    format: [widthMm, heightMm],
    compress: false,
  });

  // La police PDF standard Helvetica est utilisée sans ressource externe : le pipeline
  // raster/vectoriel et la géométrie de la planche restent inchangés.
  doc.setProperties({
    title: cartouche.mapTitle,
    subject: `Carte 1:${scaleDenominator} (${payload.format} ${orientation}) — ${payload.dpi} DPI Vectoriel — ${payload.epsgCode}`,
    creator: 'Application SIG Web — Graticule',
  });

  // 1. Fond blanc ISO
  doc.setFillColor(255, 255, 255);
  doc.rect(0, 0, widthMm, heightMm, 'F');
  const tFonts = performance.now();

  // 2. Mosaïque 300 DPI du fond cartographique uniquement (flux JPEG purs `/DCTDecode`)
  for (const b of blocks) {
    doc.addImage(b.jpegBytes, 'JPEG', b.xMm, b.yMm, b.wMm, b.hMm, undefined, 'NONE');
  }
  const tImages = performance.now();

  // 3. Géométries vectorielles natives clippées au cadre utile
  drawVectorFeaturesOnPdf(doc, features, marginMm, mapWidthMm, mapHeightMm, formatScale);

  // 4. Carroyage MGRS / UTM / WGS84 vectoriel intérieur + étiquettes de bordure & angles vectoriels
  drawVectorGridOnPdf(doc, payload);

  // 5. Étiquettes d'entités et étiquettes libres avec halos vectoriels (et anti-collision optionnelle)
  drawVectorLabelsOnPdf(
    doc,
    features,
    marginMm,
    mapWidthMm,
    mapHeightMm,
    formatScale,
    labelDeclutter,
  );

  // 6. Habillage cartographique 100 % vectoriel (Cartouche Graticule, Flèche du Nord, Légende dynamique)
  const mapBoxMm: ScreenBox = {
    left: marginMm,
    top: mapTopMm,
    right: marginMm + mapWidthMm,
    bottom: mapTopMm + mapHeightMm,
    width: mapWidthMm,
    height: mapHeightMm,
  };
  const occupied: OccupiedCornerBox[] = [];
  if (!isMilitary) {
    drawVectorCartoucheOnPdf(doc, mapBoxMm, payload, occupied);
  }
  drawVectorNorthArrowOnPdf(doc, mapBoxMm, payload, occupied);
  if (!isMilitary) {
    drawVectorLegendOnPdf(doc, mapBoxMm, payload, occupied);
  }

  // 6 bis. Habillage hors-cadre de la feuille militaire (bandeau, graduations, bloc inférieur)
  if (isMilitary && payload.marginalia) {
    paintMarginaliaOnPdf(doc, payload.marginalia, payload.marginFonts ?? null);
  }

  // 7. Filet de cadre vectoriel (accent Graticule ou noir militaire) et hirondelles de coupe ISO
  doc.saveGraphicsState();
  setAlpha(doc, 1, 1);
  doc.setLineDashPattern([], 0);
  if (isMilitary) {
    doc.setDrawColor(26, 26, 26);
    doc.setLineWidth(0.35 * formatScale);
  } else {
    doc.setDrawColor(27, 73, 101);
    doc.setLineWidth(0.45 * formatScale);
  }
  if (!payload.neatlineInMarginalia) {
    doc.rect(marginMm, mapTopMm, mapWidthMm, mapHeightMm, 'S');
  }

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
