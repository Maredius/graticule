/**
 * Interruption du quadrillage sous les écritures (catalogue DTM50, § 4.5) pour le PDF image.
 *
 * Le quadrillage y est vectoriel, posé sur un fond en image : l'ordre des couches ne suffit pas à
 * le faire passer sous les écritures. Ses lignes sont donc coupées là où la couche des écritures
 * (lettres, halo et symboles) est opaque, bloc par bloc pendant le rendu du fond.
 */

import type { PdfGridPolylineMm } from './pdf-types.ts';

/** Pas d'échantillonnage le long des lignes (mm) : le halo le plus étroit en fait 0,2. */
const STEP_MM = 0.05;
/** Demi-largeur du trait examinée de part et d'autre de l'axe (mm). */
const HALF_WIDTH_MM = 0.12;
const OPAQUE = 128;

/** Image de la couche des écritures : RVBA, placée sur la feuille. */
export interface LabelMask {
  data: Uint8ClampedArray;
  width: number;
  height: number;
  xMm: number;
  yMm: number;
  /** Pixels par millimètre de papier. */
  pxPerMm: number;
}

interface SampledLine {
  isMajor: boolean;
  /** Points de la ligne : x, y, puis normale (x, y). */
  points: Float64Array;
  hidden: Uint8Array;
}

function sample(line: PdfGridPolylineMm): SampledLine {
  const out: number[] = [];
  const pts = line.ptsMm;
  for (let i = 1; i < pts.length; i++) {
    const [ax, ay] = pts[i - 1];
    const [bx, by] = pts[i];
    const length = Math.hypot(bx - ax, by - ay);
    if (length === 0) continue;
    const nx = -(by - ay) / length;
    const ny = (bx - ax) / length;
    const n = Math.max(1, Math.ceil(length / STEP_MM));
    for (let k = out.length ? 1 : 0; k <= n; k++) {
      const t = k / n;
      out.push(ax + (bx - ax) * t, ay + (by - ay) * t, nx, ny);
    }
  }
  return { isMajor: line.isMajor, points: Float64Array.from(out), hidden: new Uint8Array(out.length / 4) };
}

/** Lignes du quadrillage, à masquer bloc par bloc (`hide`) puis à découper (`visible`). */
export function createGridGaps(lines: PdfGridPolylineMm[]): {
  hide: (mask: LabelMask) => void;
  visible: () => PdfGridPolylineMm[];
} {
  const sampled = lines.map(sample);
  return {
    hide(mask) {
      const opaque = (xMm: number, yMm: number): boolean => {
        const x = Math.floor((xMm - mask.xMm) * mask.pxPerMm);
        const y = Math.floor((yMm - mask.yMm) * mask.pxPerMm);
        return x >= 0 && y >= 0 && x < mask.width && y < mask.height && mask.data[(y * mask.width + x) * 4 + 3] >= OPAQUE;
      };
      for (const { points, hidden } of sampled) {
        for (let i = 0; i < hidden.length; i++) {
          if (hidden[i]) continue;
          const x = points[i * 4];
          const y = points[i * 4 + 1];
          const nx = points[i * 4 + 2];
          const ny = points[i * 4 + 3];
          for (const d of [0, HALF_WIDTH_MM, -HALF_WIDTH_MM]) {
            if (opaque(x + nx * d, y + ny * d)) {
              hidden[i] = 1;
              break;
            }
          }
        }
      }
    },
    visible() {
      const out: PdfGridPolylineMm[] = [];
      for (const { isMajor, points, hidden } of sampled) {
        let start = -1;
        for (let i = 0; i <= hidden.length; i++) {
          if (i < hidden.length && !hidden[i]) {
            if (start < 0) start = i;
            continue;
          }
          if (start >= 0 && i - start > 1) {
            // Points intermédiaires gardés seulement où la ligne change de direction.
            const ptsMm: Array<[number, number]> = [];
            for (let k = start; k < i; k++) {
              const bend = k + 1 < i && points[k * 4 + 2] !== points[(k + 1) * 4 + 2];
              if (k === start || k === i - 1 || bend) ptsMm.push([points[k * 4], points[k * 4 + 1]]);
            }
            out.push({ isMajor, ptsMm });
          }
          start = -1;
        }
      }
      return out;
    },
  };
}
