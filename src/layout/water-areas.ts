/**
 * Mer, estran et plans d'eau des schémas de la marge (limites, assemblage, guide des altitudes),
 * lus dans les tuiles vectorielles du Plan IGN.
 */

import type RenderFeature from 'ol/render/Feature.js';
import { inflateEnds } from 'ol/geom/flat/orient.js';
import { douglasPeucker } from 'ol/geom/flat/simplify.js';
import { toLonLat } from 'ol/proj.js';

/** Surface en eau : contour puis trous (îles), en [lon, lat]. */
export interface WaterArea {
  rings: Array<Array<[number, number]>>;
  /** Morceau d'une surface coupée par le bord de sa tuile (sa taille n'est pas celle de la surface). */
  cut: boolean;
}

/** Surface approximative (km²) d'un contour lon/lat. */
function ringAreaKm2(ring: Array<[number, number]>): number {
  let a = 0;
  const kx = 111.32 * Math.cos((ring[0][1] * Math.PI) / 180);
  for (let k = 0, n = ring.length, j = n - 1; k < n; j = k++) {
    a += (ring[j][0] * kx) * (ring[k][1] * 110.57) - (ring[k][0] * kx) * (ring[j][1] * 110.57);
  }
  return Math.abs(a) / 2;
}

/** Écart toléré à la simplification des surfaces en eau (mètres Mercator ; moins de 0,1 mm sur les schémas). */
const WATER_SIMPLIFY_M = 50;
/** Surface minimale (km²) d'une étendue d'eau, et d'un morceau coupé par sa tuile ou d'estran. */
const WATER_MIN_KM2 = 0.5;
const WATER_PIECE_MIN_KM2 = 0.05;

/**
 * Aux petits niveaux, le Plan IGN type la mer comme un plan d'eau et l'estran en sable humide et en
 * rochers couvrants, sans quoi le fond d'une baie paraît à terre.
 */
export function isWaterArea(layer: string, symbo: string): boolean {
  return layer === 'hydro_surf'
    ? symbo === 'SURFACE_D_EAU' || symbo === 'ZONE_MARINE' || symbo === 'ZONE_D_ESTRAN'
    : layer === 'ocs_nature_sol_surf' && (symbo === 'ZONE_SABLE_HUMIDE' || symbo === 'ZONE_ROCHER_HYDRO');
}

/**
 * Surfaces d'eau d'un objet de tuile, simplifiées (Douglas-Peucker : les coins de la découpe en
 * tuiles sont gardés, sinon la mer se réduit à des triangles).
 */
export function waterAreas(f: RenderFeature, tileExtent: number[], foreshore: boolean): WaterArea[] {
  if (f.getType() !== 'Polygon') return [];
  const flat = f.getFlatCoordinates();
  const out: WaterArea[] = [];
  let start = 0;
  for (const ends of inflateEnds(flat, f.getEnds() as number[])) {
    let cut = false;
    const rings: WaterArea['rings'] = [];
    ends.forEach((end, n) => {
      const from = start;
      start = end;
      if (n > 0 && !rings.length) return;
      if (n === 0) {
        for (let k = from; k < end && !cut; k += 2) {
          cut = flat[k] <= tileExtent[0] || flat[k] >= tileExtent[2] || flat[k + 1] <= tileExtent[1] || flat[k + 1] >= tileExtent[3];
        }
      }
      const simple: number[] = [];
      simple.length = douglasPeucker(flat, from, end, 2, WATER_SIMPLIFY_M ** 2, simple, 0);
      const ring: Array<[number, number]> = [];
      for (let k = 0; k < simple.length; k += 2) {
        const ll = toLonLat([simple[k], simple[k + 1]]);
        ring.push([ll[0], ll[1]]);
      }
      const min = n > 0 || (!cut && !foreshore) ? WATER_MIN_KM2 : WATER_PIECE_MIN_KM2;
      if (ring.length > 3 && ringAreaKm2(ring) >= min) rings.push(ring);
    });
    if (rings.length) out.push({ rings, cut: cut || foreshore });
  }
  return out;
}
