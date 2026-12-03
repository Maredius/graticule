/**
 * Bâtiments de la symbologie « simili DTM50 ».
 *
 * Les tuiles du Plan IGN au niveau du 1:50 000 ne gardent que les gros bâtiments (hangars,
 * silos, serres) : maisons, fermes, églises et châteaux d'eau n'apparaissent qu'au niveau
 * suivant. Le fond DTM50 lit donc la seule couche des bâtiments (et la zone bâtie, pour la
 * sélection) dans ce niveau plus détaillé, et applique les règles du catalogue (DGIWG 252-2) :
 *
 * - hors zone bâtie, chaque bâtiment est représenté : carré noir de 0,5 mm (PO_7188, P00050,
 *   « environ 25 × 25 m au sol au 1:50 000 »), ou forme réelle en noir s'il est plus grand
 *   (PO_7173) ;
 * - dans la zone bâtie, seuls les bâtiments remarquables sont retenus (§ 2.2.1.1) : édifices
 *   religieux, châteaux d'eau, châteaux, tours et moulins, monuments, gares, silos, ainsi que
 *   les plus grands bâtiments.
 *
 * Chaque tuile est analysée à son chargement : pour chaque bâtiment, sa position par rapport
 * aux zones bâties de la tuile et ses dimensions au sol sont mémorisées dans ses attributs.
 */

import type { FeatureLike } from 'ol/Feature.js';
import type RenderFeature from 'ol/render/Feature.js';
import { linearRingssContainsXY } from 'ol/geom/flat/contains.js';
import { inflateEnds } from 'ol/geom/flat/orient.js';

/** Attribut posé sur chaque bâtiment : situé dans une zone bâtie de la tuile. */
export const IN_BUILT_UP = 'dtm50_dans_zone_batie';
/** Attribut posé sur chaque bâtiment : plus grand que le carré de 0,5 mm au 1:50 000. */
export const LARGER_THAN_SYMBOL = 'dtm50_grand';
/** Attribut posé sur chaque bâtiment : emprise au sol supérieure à 2 500 m². */
export const VERY_LARGE = 'dtm50_tres_grand';

/** Dimension au sol couverte par le carré de 0,5 mm au 1:50 000 (catalogue, § 1). */
const SYMBOL_GROUND_SIZE_M = 25;
/** Emprise au-delà de laquelle un bâtiment ordinaire est retenu dans une zone bâtie. */
const LARGE_BUILDING_AREA_M2 = 2500;

const EARTH_RADIUS = 6378137;

function mercatorScale(y: number): number {
  const lat = Math.atan(Math.sinh(y / EARTH_RADIUS));
  return Math.cos(lat);
}

function polygonArea(flat: number[], ends: number[]): number {
  // Somme des aires signées : contours et trous sont d'orientations opposées.
  let area = 0;
  let start = 0;
  for (const end of ends) {
    let a = 0;
    for (let i = start; i < end - 2; i += 2) a += flat[i] * flat[i + 3] - flat[i + 2] * flat[i + 1];
    a += flat[end - 2] * flat[start + 1] - flat[start] * flat[end - 1];
    area += a / 2;
    start = end;
  }
  return Math.abs(area);
}

/**
 * Annote les bâtiments d'une tuile (coordonnées Web Mercator) : appartenance à une zone bâtie
 * et dimensions au sol. À appeler sur les objets d'une tuile fraîchement décodée.
 */
export function annotateBuildings(features: FeatureLike[]): void {
  const zones: { flat: number[]; endss: number[][]; extent: number[] }[] = [];
  const buildings: RenderFeature[] = [];
  for (const f of features) {
    const rf = f as RenderFeature;
    const layer = rf.get('layer');
    if (layer === 'bati_zone_surf' && rf.getType() === 'Polygon') {
      const flat = rf.getFlatCoordinates();
      zones.push({ flat, endss: inflateEnds(flat, rf.getEnds() as number[]), extent: rf.getExtent() });
    }
    else if (layer === 'bati_surf') buildings.push(rf);
  }
  for (const b of buildings) {
    const props = b.getProperties();
    const type = b.getType();
    if (type !== 'Polygon') continue;
    const extent = b.getExtent();
    const k = mercatorScale((extent[1] + extent[3]) / 2);
    const w = (extent[2] - extent[0]) * k;
    const h = (extent[3] - extent[1]) * k;
    props[LARGER_THAN_SYMBOL] = Math.max(w, h) > SYMBOL_GROUND_SIZE_M;
    const flat = b.getFlatCoordinates();
    const ends = b.getEnds() as number[];
    props[VERY_LARGE] = polygonArea(flat, ends) * k * k > LARGE_BUILDING_AREA_M2;
    const p = b.getFlatInteriorPoint();
    let inside = false;
    for (const z of zones) {
      const e = z.extent;
      if (p[0] < e[0] || p[0] > e[2] || p[1] < e[1] || p[1] > e[3]) continue;
      if (linearRingssContainsXY(z.flat, 0, z.endss, 2, p[0], p[1])) {
        inside = true;
        break;
      }
    }
    props[IN_BUILT_UP] = inside;
  }
}

/** Édifices religieux chrétiens : croix P00075 (PO_7175) ou P00013 sur le bâtiment (PO_7174). */
export const CHRISTIAN_BUILDINGS = new Set(['EGLISE_SURF', 'CHAPELLE_SURF', 'CHRETIEN_SURF']);

/** Bâtiments remarquables, retenus même dans une zone bâtie (§ 2.2.1.1). */
export const LANDMARK_BUILDINGS = new Set([
  ...CHRISTIAN_BUILDINGS,
  'MOSQUEE_SURF',
  'SYNAGOGUE_SURF',
  'AUTRE_CULTE_SURF',
  'RELIGIEUX_QQUE',
  'CHATEAU_SURF',
  'FORTIF_SURF',
  'MONUMENT_SURF',
  'ARC_TRIOMPHE_SURF',
  'ARENE_THEATRE',
  'TOUR_MOULIN_SURF',
  'CHATEAU_EAU_SURF',
  'SILO_SURF',
  'RESERVOIR_INDUS_SURF',
  'BATI_GARE',
  'BARRAGE_SURF',
]);

/** Bâtiments ordinaires (maisons, hangars, bâtiments d'activité ou publics). */
export const ORDINARY_BUILDINGS = new Set([
  'BATI_QQUE',
  'BATI_INDUSTRIEL',
  'BATI_COMMERCIAL',
  'HANGAR',
  'HANGAR_COMMERCIAL',
  'HANGAR_INDUSTRIEL',
  'HANGAR_PUBLIC',
  'MAIRIE',
  'MAIRIE_ANNEXE',
  'BATI_PUBLIC',
  'BATI_PEAGE',
  'BATI_SPORTIF',
]);
