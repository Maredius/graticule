import { fromLonLat } from 'ol/proj.js';
import { getMetersPerMapUnit } from './paper-math.ts';
import type { DtmSheet } from './sheet-index.ts';

/**
 * Cadre utile d'une feuille DTM dans la projection `code` (Mercator transverse locale de la
 * feuille) : rectangle circonscrit au quadrilatère géographique (bords densifiés, les parallèles
 * y sont courbes), son centre, et ses dimensions papier à l'échelle `scale`, en mm (mètres du
 * quadrillage, voir `getMetersPerMapUnit`).
 */
export function dtmSheetFrame(
  sheet: Pick<DtmSheet, 'west' | 'east' | 'south' | 'north'>,
  scale: number,
  code: string,
): { centerProjected: [number, number]; frameMm: { w: number; h: number } } {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const N = 16;
  for (let i = 0; i <= N; i++) {
    const t = i / N;
    for (const [lo, la] of [
      [sheet.west + (sheet.east - sheet.west) * t, sheet.north],
      [sheet.west + (sheet.east - sheet.west) * t, sheet.south],
      [sheet.west, sheet.south + (sheet.north - sheet.south) * t],
      [sheet.east, sheet.south + (sheet.north - sheet.south) * t],
    ]) {
      const c = fromLonLat([lo, la], code);
      minX = Math.min(minX, c[0]);
      maxX = Math.max(maxX, c[0]);
      minY = Math.min(minY, c[1]);
      maxY = Math.max(maxY, c[1]);
    }
  }
  const centerProjected: [number, number] = [(minX + maxX) / 2, (minY + maxY) / 2];
  const k = getMetersPerMapUnit(centerProjected, code);
  return {
    centerProjected,
    frameMm: {
      w: (((maxX - minX) * k) / scale) * 1000,
      h: (((maxY - minY) * k) / scale) * 1000,
    },
  };
}
