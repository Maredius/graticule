import { GState, type jsPDF } from 'jspdf';
import type { MgPrim } from '../layout/military-marginalia.ts';

/** Remplace les rares glyphes absents du codage WinAnsi des polices PDF standard. */
function toWinAnsi(s: string): string {
  return s
    .replace(/[\u2009\u202f\u00a0]/g, ' ')
    .replace(/[\u2212\u2013]/g, '-')
    .replace(/\u2192/g, '>');
}

/**
 * Peint l'habillage hors-cadre pré-calculé (primitives en millimètres) dans le PDF :
 * filets, aplats, cercles et textes vectoriels sélectionnables (Helvetica / Times standard).
 */
const CONDENSED = 'GratCondensed';
const CONDENSED_MEDIUM = 'GratCondensedMedium';
const CONDENSED_LIGHT = 'GratCondensedLight';
type FontFiles = Partial<Record<'normal' | 'medium' | 'bold' | 'italic' | 'bolditalic' | 'light' | 'lightitalic' | 'mediumitalic', string>>;

/**
 * Incorpore la police étroite de l'habillage ; renvoie vrai si elle est utilisable. Sans effet si
 * elle l'est déjà (le fond vectoriel l'enregistre avant l'habillage).
 */
export function registerCondensed(doc: jsPDF, fonts: FontFiles | null): boolean {
  if (!fonts) return false;
  if ((doc.getFontList() as Record<string, string[]>)[CONDENSED]?.includes('bolditalic')) return true;
  try {
    for (const style of ['normal', 'bold', 'italic', 'bolditalic'] as const) {
      const file = `GratCondensed-${style}.ttf`;
      const data = fonts[style];
      if (!data) return false;
      doc.addFileToVFS(file, data);
      doc.addFont(file, CONDENSED, style);
    }
    const extra: Array<[keyof FontFiles, string, string]> = [
      ['light', CONDENSED_LIGHT, 'normal'],
      ['lightitalic', CONDENSED_LIGHT, 'italic'],
      ['medium', CONDENSED_MEDIUM, 'normal'],
      ['mediumitalic', CONDENSED_MEDIUM, 'italic'],
    ];
    for (const [key, family, style] of extra) {
      const data = fonts[key];
      if (!data) continue;
      doc.addFileToVFS(`GratCondensed-${key}.ttf`, data);
      doc.addFont(`GratCondensed-${key}.ttf`, family, style);
    }
    return true;
  } catch {
    return false;
  }
}

export function paintMarginaliaOnPdf(
  doc: jsPDF,
  prims: MgPrim[],
  fonts: FontFiles | null = null,
): void {
  const condensed = registerCondensed(doc, fonts);
  const setAlpha = (fill: number, stroke: number) =>
    doc.setGState(new GState({ opacity: fill, 'stroke-opacity': stroke }));

  doc.saveGraphicsState();
  doc.setLineCap('butt');
  doc.setLineJoin('miter');

  for (const pr of prims) {
    if (pr.k === 'path') {
      if (pr.pts.length < 2) continue;
      const [sx, sy] = pr.pts[0];
      const deltas: Array<[number, number]> = [];
      for (let i = 1; i < pr.pts.length; i++) {
        deltas.push([pr.pts[i][0] - pr.pts[i - 1][0], pr.pts[i][1] - pr.pts[i - 1][1]]);
      }
      const style = pr.fill && pr.stroke ? 'FD' : pr.fill ? 'F' : 'S';
      if (pr.fill) doc.setFillColor(pr.fill);
      if (pr.stroke) {
        doc.setDrawColor(pr.stroke);
        doc.setLineWidth(pr.lw ?? 0.2);
      }
      doc.setLineDashPattern(pr.dash ?? [], 0);
      setAlpha(pr.fa ?? 1, pr.sa ?? 1);
      doc.lines(deltas, sx, sy, [1, 1], style, Boolean(pr.closed));
    } else if (pr.k === 'image') {
      setAlpha(1, 1);
      doc.addImage(pr.src, 'PNG', pr.x, pr.y, pr.w, pr.h, pr.key, 'FAST');
    } else if (pr.k === 'circle') {
      const style = pr.fill && pr.stroke ? 'FD' : pr.fill ? 'F' : 'S';
      if (pr.fill) doc.setFillColor(pr.fill);
      if (pr.stroke) {
        doc.setDrawColor(pr.stroke);
        doc.setLineWidth(pr.lw ?? 0.2);
      }
      doc.setLineDashPattern([], 0);
      setAlpha(pr.fa ?? 1, pr.sa ?? 1);
      doc.circle(pr.cx, pr.cy, pr.r, style);
    } else {
      // Graisses maigre et medium, droites ou italiques, quand leur fichier est incorporé
      const medium = condensed && pr.medium && !pr.bold && Boolean(pr.italic ? fonts?.mediumitalic : fonts?.medium);
      const light = condensed && pr.light && !pr.bold && Boolean(pr.italic ? fonts?.lightitalic : fonts?.light);
      const family =
        pr.font === 'serif' ? 'times' : light ? CONDENSED_LIGHT : medium ? CONDENSED_MEDIUM : condensed ? CONDENSED : 'helvetica';
      const style = medium || light
        ? pr.italic ? 'italic' : 'normal'
        : pr.bold && pr.italic ? 'bolditalic' : pr.bold ? 'bold' : pr.italic ? 'italic' : 'normal';
      doc.setFont(family, style);
      doc.setFontSize(pr.pt);
      setAlpha(1, 1);
      doc.setLineDashPattern([], 0);
      const opts = {
        align: pr.align ?? 'left',
        baseline: pr.base ?? 'alphabetic',
      } as const;
      if (pr.halo) {
        doc.setDrawColor(pr.halo);
        doc.setLineJoin('round');
        doc.setLineWidth(pr.pt * 0.0794); // ≈ 22 % du corps, en mm
        doc.text(condensed ? pr.s : toWinAnsi(pr.s), pr.x, pr.y, { ...opts, angle: pr.rot ?? 0, renderingMode: 'stroke' });
        doc.setLineJoin('miter');
      }
      doc.setTextColor(pr.color ?? '#1a1a1a');
      doc.text(condensed ? pr.s : toWinAnsi(pr.s), pr.x, pr.y, { ...opts, angle: pr.rot ?? 0, renderingMode: 'fill' });
    }
  }

  setAlpha(1, 1);
  doc.restoreGraphicsState();
}
