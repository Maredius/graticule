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
/** Emprise en deçà de laquelle une fortification est un point (SPO_072). */
const FORT_OUTLINE_MIN_M2 = 62_500;
/** Demi-côté au sol du symbole P00108 (1,6 mm au 1:50 000), et portée d'un mur d'enceinte autour. */
const FORT_SYMBOL_M = 40;
const FORT_WALL_M = 75;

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
    const area = polygonArea(flat, ends) * k * k;
    props[VERY_LARGE] = area > LARGE_BUILDING_AREA_M2;
    // Fortification : contour seulement à partir de 62 500 m² (PO_0884), sinon symbole seul (PO_0889).
    if (props.symbo === 'FORTIF_SURF') props[LARGER_THAN_SYMBOL] = area >= FORT_OUTLINE_MIN_M2;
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

/**
 * Retire les murs et bâtiments ordinaires que recouvre le symbole d'un petit fort (PO_0889) : ils
 * en font partie, et leurs symboles agrandis au minimum lisible le rendraient illisible.
 * À appeler sur chaque tuile (Web Mercator), murs et bâtiments n'étant pas dans la même.
 */
export function hideUnderForts(features: FeatureLike[]): void {
  const forts: number[][] = [];
  for (const f of features) {
    const rf = f as RenderFeature;
    if (rf.get('layer') !== 'bati_surf' || rf.get('symbo') !== 'FORTIF_SURF' || rf.getType() !== 'Polygon') continue;
    const k = mercatorScale(rf.getExtent()[1]);
    if (polygonArea(rf.getFlatCoordinates(), rf.getEnds() as number[]) * k * k < FORT_OUTLINE_MIN_M2) {
      forts.push(rf.getFlatInteriorPoint());
    }
  }
  if (!forts.length) return;
  const under = (flat: number[], stride: number, distance: number) => {
    const d = distance / mercatorScale(flat[1]);
    return forts.some(([x, y]) => {
      for (let i = 0; i + 1 < flat.length; i += stride) {
        if (Math.abs(flat[i] - x) > d || Math.abs(flat[i + 1] - y) > d) return false;
      }
      return true;
    });
  };
  for (let n = features.length - 1; n >= 0; n--) {
    const rf = features[n] as RenderFeature;
    const layer = rf.get('layer');
    const symbo = String(rf.get('symbo'));
    const covered =
      layer === 'bati_lin'
        ? symbo.startsWith('MUR') && under(rf.getFlatCoordinates(), 2, FORT_WALL_M)
        : layer === 'bati_surf' &&
          ORDINARY_BUILDINGS.has(symbo) &&
          rf.getType() === 'Polygon' &&
          under(rf.getFlatInteriorPoint().slice(0, 2), 2, FORT_SYMBOL_M);
    if (covered) features.splice(n, 1);
  }
}

/** Attribut posé sur un cimetière dont le nom dit la religion : `jewish` ou `islamic`. */
export const CEMETERY_RELIGION = 'dtm50_religion';

/**
 * Cimetières que leur nom dans la BD TOPO (`cimetiere.toponyme`) dit israélites, juifs ou
 * musulmans : la BD TOPO et le Plan IGN n'ont pas d'attribut de religion (relevé du 21/12/2026).
 * Les autres gardent la croix (PO_0209), choix du projet.
 */
export const NAMED_CEMETERIES: { lon: number; lat: number; religion: 'jewish' | 'islamic'; name: string }[] = [
  { lon: 7.13039, lat: 49.13296, religion: 'jewish', name: 'Cimetière Juif de Frauenberg' },
  { lon: 7.75405, lat: 48.54359, religion: 'islamic', name: 'Cimetière Musulman Public (Strasbourg)' },
  { lon: -1.25421, lat: 43.42844, religion: 'jewish', name: 'Ancien Cimetière Juif (Peyrehorade)' },
  { lon: 5.05959, lat: 44.06293, religion: 'jewish', name: 'Cimetière Juif de Carpentras' },
  { lon: 2.37329, lat: 48.88663, religion: 'jewish', name: 'Cimetière Israélite de la Villette' },
  { lon: 2.43344, lat: 48.90093, religion: 'islamic', name: 'Cimetière Musulman de Bobigny' },
  { lon: 7.25991, lat: 48.76085, religion: 'jewish', name: 'Cimetière Israélite' },
  { lon: 7.45439, lat: 48.2751, religion: 'jewish', name: 'Cimetière Israélite' },
  { lon: 7.43246, lat: 48.50105, religion: 'jewish', name: 'Cimetière Israélite' },
  { lon: 7.65556, lat: 48.41381, religion: 'jewish', name: 'Cimetière Israélite' },
  { lon: 7.24043, lat: 47.62873, religion: 'jewish', name: 'Cimetière Juif' },
  { lon: 7.28381, lat: 47.65144, religion: 'jewish', name: 'Cimetière Juif' },
  { lon: 7.19629, lat: 47.88288, religion: 'jewish', name: 'Cimetière Israélite de Jungholtz' },
];

const NAMED_CEMETERIES_3857 = NAMED_CEMETERIES.map((c) => ({
  x: (c.lon * Math.PI * EARTH_RADIUS) / 180,
  y: EARTH_RADIUS * Math.log(Math.tan(Math.PI / 4 + (c.lat * Math.PI) / 360)),
  religion: c.religion,
}));

/** Distance (m au sol) en deçà de laquelle le centre relevé désigne l'emprise du cimetière. */
const NAMED_CEMETERY_SLACK_M = 100;

/** Annote les cimetières d'une tuile (coordonnées Web Mercator) dont le nom dit la religion. */
export function annotateCemeteries(features: FeatureLike[]): void {
  for (const f of features) {
    const rf = f as RenderFeature;
    if (rf.get('layer') !== 'bati_surf') continue;
    const symbo = String(rf.get('symbo') ?? '');
    if (!symbo.startsWith('CIMETIERE')) continue;
    const e = rf.getExtent();
    const pad = NAMED_CEMETERY_SLACK_M / mercatorScale((e[1] + e[3]) / 2);
    const hit = NAMED_CEMETERIES_3857.find((c) => c.x >= e[0] - pad && c.x <= e[2] + pad && c.y >= e[1] - pad && c.y <= e[3] + pad);
    if (hit) rf.getProperties()[CEMETERY_RELIGION] = hit.religion;
  }
}

// ---------------------------------------------------------------------------------------------
// Rues des zones bâties (§ 2.1.1.1)
// ---------------------------------------------------------------------------------------------

/** Attribut posé sur une voie : rue, entièrement comprise dans une zone bâtie de la tuile. */
export const STREET = 'dtm50_rue';

/** Voies non classées (rues) ; les routes classées traversent la zone bâtie (« through-routes »). */
const STREET_CANDIDATES = /^(NON_CLASSEE|NON_CLASSEE_RESTREINT|NON_REVETUE_CARRO\w*)(_SUP|_SOU)?$/;

/**
 * Catalogue § 2.1.1.1 : une voie entièrement comprise dans une zone bâtie, qui n'est pas un
 * axe de traversée, prend le symbole de rue ; les autres gardent leur symbole de route. Les
 * voies non classées du Plan IGN dont le début, le milieu et la fin sont dans une zone bâtie de
 * la tuile sont marquées comme rues.
 */
export function annotateStreets(features: FeatureLike[]): void {
  const zones: { flat: number[]; endss: number[][]; extent: number[] }[] = [];
  const roads: RenderFeature[] = [];
  for (const f of features) {
    const rf = f as RenderFeature;
    const layer = rf.get('layer');
    if (layer === 'bati_zone_surf' && rf.getType() === 'Polygon') {
      const flat = rf.getFlatCoordinates();
      zones.push({ flat, endss: inflateEnds(flat, rf.getEnds() as number[]), extent: rf.getExtent() });
    } else if (layer === 'routier_route' && STREET_CANDIDATES.test(String(rf.get('symbo') ?? ''))) {
      roads.push(rf);
    }
  }
  if (!zones.length) return;
  const inside = (x: number, y: number) =>
    zones.some(
      (z) =>
        x >= z.extent[0] &&
        x <= z.extent[2] &&
        y >= z.extent[1] &&
        y <= z.extent[3] &&
        linearRingssContainsXY(z.flat, 0, z.endss, 2, x, y),
    );
  for (const r of roads) {
    const flat = r.getFlatCoordinates();
    if (flat.length < 4) continue;
    const ends = r.getType() === 'MultiLineString' ? (r.getEnds() as number[]) : [flat.length];
    let all = true;
    let offset = 0;
    for (const end of ends) {
      const m = offset + 2 * Math.floor((end - offset) / 4);
      if (!inside(flat[offset], flat[offset + 1]) || !inside(flat[m], flat[m + 1]) || !inside(flat[end - 2], flat[end - 1])) {
        all = false;
        break;
      }
      offset = end;
    }
    if (all) r.getProperties()[STREET] = true;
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

// ---------------------------------------------------------------------------------------------
// Ponts : extrémités libres et longueur des tabliers
// ---------------------------------------------------------------------------------------------

/**
 * Attribut posé sur chaque tronçon de pont : pour chaque partie, extrémités libres (début, fin)
 * et longueur au sol du pont entier (tronçons bout à bout).
 */
export const BRIDGE_INFO = 'dtm50_pont';

export interface BridgeInfo {
  /** Deux booléens par partie : début libre, fin libre. */
  free: boolean[];
  /** Longueur au sol (m) du pont auquel appartient chaque partie. */
  length: number[];
}

// Les tunnels sont traités de même : seules leurs extrémités libres reçoivent une tête (PO_2419).
const BRIDGE_LAYERS = new Set(['routier_route_sup', 'routier_chemin_sup', 'ferre_sup', 'routier_route_sou', 'routier_chemin_sou', 'ferre_sou']);

function isBridgeFeature(rf: RenderFeature): boolean {
  const layer = rf.get('layer');
  if (BRIDGE_LAYERS.has(layer)) return true;
  if (layer === 'routier_liaison') {
    const symbo = rf.get('symbo');
    return symbo === 'PONT_LIN' || symbo === 'PONT_MOBILE_LIN' || symbo === 'PONT_PASSERELLE';
  }
  return false;
}

/**
 * IGN découpe souvent un pont en plusieurs tronçons : sans précaution, les traits d'extrémité
 * (PO_2376) se répètent au milieu du tablier. Les tronçons d'une tuile qui se touchent sont
 * regroupés ; seules les extrémités libres du groupe reçoivent les traits, et la longueur du
 * pont entier est mémorisée pour ignorer les très petits ouvrages.
 */
export function annotateBridges(features: FeatureLike[]): void {
  interface Part {
    feature: RenderFeature;
    start: string;
    end: string;
    length: number;
  }
  const parts: Part[] = [];
  const count = new Map<string, number>();
  for (const f of features) {
    const rf = f as RenderFeature;
    if (!isBridgeFeature(rf)) continue;
    const flat = rf.getFlatCoordinates();
    const ends = rf.getType() === 'MultiLineString' ? (rf.getEnds() as number[]) : [flat.length];
    let offset = 0;
    for (const end of ends) {
      if (end - offset < 4) {
        offset = end;
        continue;
      }
      let len = 0;
      for (let i = offset + 2; i < end; i += 2) len += Math.hypot(flat[i] - flat[i - 2], flat[i + 1] - flat[i - 1]);
      const k = mercatorScale(flat[offset + 1]);
      const start = `${flat[offset]},${flat[offset + 1]}`;
      const last = `${flat[end - 2]},${flat[end - 1]}`;
      parts.push({ feature: rf, start, end: last, length: len * k });
      count.set(start, (count.get(start) ?? 0) + 1);
      count.set(last, (count.get(last) ?? 0) + 1);
      offset = end;
    }
  }
  // Regroupement des tronçons qui se touchent (union-find sur les extrémités).
  const parent = parts.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const byPoint = new Map<string, number>();
  parts.forEach((p, i) => {
    for (const key of [p.start, p.end]) {
      const j = byPoint.get(key);
      if (j === undefined) byPoint.set(key, i);
      else parent[find(i)] = find(j);
    }
  });
  const total = new Map<number, number>();
  parts.forEach((p, i) => total.set(find(i), (total.get(find(i)) ?? 0) + p.length));
  const infos = new Map<RenderFeature, BridgeInfo>();
  parts.forEach((p, i) => {
    let info = infos.get(p.feature);
    if (!info) {
      info = { free: [], length: [] };
      infos.set(p.feature, info);
    }
    info.free.push(count.get(p.start) === 1, count.get(p.end) === 1);
    info.length.push(total.get(find(i)) ?? p.length);
  });
  infos.forEach((info, rf) => {
    rf.getProperties()[BRIDGE_INFO] = info;
  });
}
