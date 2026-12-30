/**
 * Symbologie « simili DTM50 » appliquée aux tuiles vectorielles du Plan IGN (Géoplateforme).
 *
 * Chaque objet des tuiles (couche + code `symbo`, `txt_typo` ou `nature`) est rattaché à un
 * objet du catalogue de représentation DTM50 (DGIWG 252-2) selon la table de correspondance
 * établie avec le catalogue : couleurs (annexe C), épaisseurs, tirets et motifs (annexes E à I),
 * corps et couleurs des textes (annexe D), halos des écritures (annexe J).
 *
 * Les dimensions sont des millimètres papier, rendus avec le pixel normalisé de 0,28 mm : à
 * l'écran comme dans le PDF, un trait de 0,5 mm mesure 0,5 mm à l'échelle de la carte. Jusqu'au
 * 1:75 000 les symboles gardent leur taille papier ; au-delà (vue d'ensemble), ils sont réduits
 * et les détails masqués, pour que la carte reste lisible.
 */

import Fill from 'ol/style/Fill.js';
import Icon from 'ol/style/Icon.js';
import Stroke from 'ol/style/Stroke.js';
import Style, { type RenderFunction, type StyleFunction } from 'ol/style/Style.js';
import Text, { type Options as TextOptions } from 'ol/style/Text.js';
import Point from 'ol/geom/Point.js';
import MultiPoint from 'ol/geom/MultiPoint.js';
import LineString from 'ol/geom/LineString.js';
import MultiLineString from 'ol/geom/MultiLineString.js';
import type SimpleGeometry from 'ol/geom/SimpleGeometry.js';
import { douglasPeucker } from 'ol/geom/flat/simplify.js';
import type { FeatureLike } from 'ol/Feature.js';
import type RenderFeature from 'ol/render/Feature.js';
import { DTM50, DTM50_REFERENCE_SCALE, dtm50SymbolFactor, mm, pt } from './palette.ts';
import { featureLength, isClosedLine, isNarrowStrip } from './measure.ts';
import { getPattern, getPicto, getRouteMarker, type PatternName, type PictoName, type RouteMarkerKind } from './pictos.ts';
import { COVERED_BY_SIA } from './obstacles.ts';
import { DEPOT, REEF_NAME } from './bdtopo-overlay.ts';
import { SEA_ROCK } from './tidal.ts';
import { POPULATION_RANK } from './communes.ts';
import {
  STREET,
  BRIDGE_INFO,
  type BridgeInfo,
  CEMETERY_RELIGION,
  IN_BUILT_UP,
  LANDMARK_BUILDINGS,
  LARGER_THAN_SYMBOL,
  ORDINARY_BUILDINGS,
  VERY_LARGE,
} from './buildings.ts';
import {
  LABEL_ANCHOR,
  SPOT_SPACING_MM,
  SPOT_THINNED,
  LOCALITY_THINNED,
  SMALL_POND,
  mainWaterName,
  WATER_DOWNSTREAM,
  SPRING_PERENNIAL,
  WATER_AREA_CUT,
  WATER_AREA_NAME_LAYER,
  WATER_AREA_SIZE,
  WATER_LINE_NAME_LAYER,
  WATER_MAJOR,
  WATER_NAME_REPLACED,
  WATER_POINT_BUILT_UP,
  WATER_SURFACE_WIDTH,
  spotValue,
  type LabelAnchor,
} from './labels.ts';

export interface Dtm50StyleOptions {
  /** Rapport de pixels du rendu (écran : `devicePixelRatio`, export : facteur de détail). */
  pixelRatio: () => number;
  /** Dénominateur d'échelle de la carte pour une résolution de vue donnée. */
  scaleDenominator: (resolution: number) => number;
  /**
   * Effet loupe (affichage écran) : plus grand que le 1:50 000, la carte au 1:50 000 est
   * agrandie (symboles et écritures grossissent, contenu figé). Sans loupe (export), les
   * symboles gardent leur taille papier à toutes les grandes échelles.
   */
  loupe?: boolean;
  /** Part de la carte dessinée par la couche (toute la carte par défaut). */
  role?: Dtm50StyleRole;
  /** Couches principales : vrai quand les bâtiments viennent du niveau de tuiles détaillé. */
  buildingsBelow?: (resolution: number) => boolean;
}

/**
 * Le fond est fait de plusieurs couches OpenLayers, dessinées chacune en entier avant la
 * suivante : on intercale ainsi les bâtiments du niveau détaillé dans l'ordre du catalogue.
 * - `main` : toute la carte, dans un seul niveau de tuiles ;
 * - `mainSurfaces` : zone bâtie, végétation et sols, sous les haies de la BD HAIE (le Plan IGN
 *   verse les haies de la BD TOPO dans ses bois, qui recouvraient celles de la BD HAIE) ;
 * - `mainBelow` / `mainAbove` : la carte sous / à partir du rang des bâtiments (eau, courbes
 *   et cours d'eau dessous ; réseaux et limites dessus), sans les surfaces de `mainSurfaces`
 *   quand ce rôle est employé ;
 * - `mainSymbols` : symboles ponctuels et écritures, à part des réseaux de `mainAbove` pour
 *   que les écritures des autres sources (BD TOPO, Shom, cultures) s'intercalent entre les
 *   deux : au-dessus des routes, mais après celles du Plan IGN au dégroupage ;
 * - `zones` : zone bâtie du niveau détaillé ;
 * - `buildings` : bâtiments du niveau détaillé (formes et carrés) ;
 * - `buildingSymbols` : pictogrammes des bâtiments (croix des églises, châteaux d'eau…),
 *   au-dessus des routes ;
 * - `townLabels` : noms des villes et villages (communes), seuls, tout en haut. OpenLayers trie
 *   les écritures couche par couche, de la plus haute à la plus basse, et tuile par tuile : sur
 *   leur propre couche, ces noms passent avant les pictogrammes (croix d'église au centre du
 *   bourg…), les obstacles et toutes les autres écritures, quelle que soit la tuile. Le rôle
 *   `mainSymbols` n'écrit alors plus ces noms.
 */
export type Dtm50StyleRole =
  | 'main'
  | 'mainSurfaces'
  | 'mainBelow'
  | 'mainAbove'
  | 'mainSymbols'
  | 'zones'
  | 'buildings'
  | 'buildingSymbols'
  | 'townLabels';

/** Garde les styles d'une couche selon leur rang (`zIndex`) et la part de la carte voulue. */
function keepForRole(styles: Style[] | null | undefined, role: Dtm50StyleRole): Style[] | null {
  if (!styles) return null;
  if (role === 'main' || role === 'zones') return styles;
  const kept = styles.filter((st) => {
    const z = st.getZIndex() ?? Infinity;
    switch (role) {
      case 'mainSurfaces':
        return z < Z.sea;
      case 'mainBelow':
        return z >= Z.sea && z < Z.building;
      case 'mainAbove':
        return z >= Z.building && z < Z.point;
      case 'mainSymbols':
        return z >= Z.point;
      case 'buildings':
        return z < Z.point;
      case 'buildingSymbols':
        return z >= Z.point;
      case 'townLabels':
        return false;
    }
  });
  return kept.length ? kept : null;
}

/**
 * Sépare une fonction de style en deux couches : tracés de rang inférieur à `zIndex`, dessinés
 * sous les routes, et symboles et écritures à partir de ce rang, dessinés au-dessus. Chaque
 * couche étant dessinée en entier avant la suivante, une écriture restée dans la couche de ses
 * tracés serait recouverte par les bâtiments et les routes.
 */
export function splitStyleFunction(style: StyleFunction, zIndex: number): { below: StyleFunction; above: StyleFunction } {
  const keep =
    (test: (z: number) => boolean): StyleFunction =>
    (feature, resolution) => {
      const out = style(feature, resolution);
      if (!out) return undefined;
      const kept = (Array.isArray(out) ? out : [out]).filter((st) => test(st.getZIndex() ?? 0));
      return kept.length ? kept : undefined;
    };
  return { below: keep((z) => z < zIndex), above: keep((z) => z >= zIndex) };
}

/** Longueur au sol en dessous de laquelle un pont n'a pas de traits d'extrémité. */
const MIN_BRIDGE_LENGTH_M = 40;

/** Distance minimale (mm sur la carte) entre deux cartouches du même numéro de route. */
const ROUTE_MARKER_SPACING_MM = 80;

/**
 * Distance minimale entre deux écritures d'un même objet linéaire (cours d'eau, canal,
 * vallée…) : le catalogue (§ 3.8.1) répète un nom tous les 150 à 300 mm.
 */
const LINEAR_NAME_SPACING_MM = 150;

/**
 * Choisit les morceaux d'un objet linéaire qui portent son écriture : géométrie à écrire,
 * `null` si aucun (trop près d'une écriture identique, ou trop court), `undefined` si l'objet
 * n'est pas linéaire. `abovePx` : écart au-dessus de la ligne (noms seulement).
 */
type LinearPlacer = (
  text: string,
  feature: FeatureLike,
  kind: 'marker' | 'line' | 'contour' | 'cable',
  textWidthPx: number,
  abovePx?: number,
) => SimpleGeometry | null | undefined;

/** Point situé à la distance `d` le long d'une ligne (coordonnées à plat, de `start` à `end`). */
function pointAt(flat: number[], start: number, end: number, d: number): { x: number; y: number; i: number } {
  let rest = d;
  for (let i = start + 2; i < end; i += 2) {
    const seg = Math.hypot(flat[i] - flat[i - 2], flat[i + 1] - flat[i - 1]);
    if (seg >= rest) {
      const t = seg > 0 ? rest / seg : 0;
      return { x: flat[i - 2] + (flat[i] - flat[i - 2]) * t, y: flat[i - 1] + (flat[i + 1] - flat[i - 1]) * t, i };
    }
    rest -= seg;
  }
  return { x: flat[end - 2], y: flat[end - 1], i: end };
}

/**
 * Tronçon d'une ligne de longueur `window` (toute la ligne si elle est plus courte ou si
 * `window` vaut 0) : le plus rectiligne, à rectitude égale le plus proche du milieu.
 */
function bestWindow(
  flat: number[],
  start: number,
  end: number,
  window: number,
): { coords: number[]; mid: [number, number]; partLength: number; from: number } {
  let length = 0;
  for (let i = start + 2; i < end; i += 2) length += Math.hypot(flat[i] - flat[i - 2], flat[i + 1] - flat[i - 1]);
  if (window <= 0 || length <= window) {
    const m = pointAt(flat, start, end, length / 2);
    return { coords: flat.slice(start, end), mid: [m.x, m.y], partLength: length, from: 0 };
  }
  const step = window / 3;
  let best = { score: -Infinity, from: (length - window) / 2 };
  for (let from = 0; from + window <= length + 1e-9; from += step) {
    const a = pointAt(flat, start, end, from);
    const b = pointAt(flat, start, end, from + window);
    const straightness = Math.hypot(b.x - a.x, b.y - a.y) / window;
    const centrality = 1 - Math.abs(from + window / 2 - length / 2) / length;
    const score = straightness + 0.05 * centrality;
    if (score > best.score) best = { score, from };
  }
  const m = pointAt(flat, start, end, best.from + window / 2);
  return { coords: windowAt(flat, start, end, best.from, window), mid: [m.x, m.y], partLength: length, from: best.from };
}

/** Tronçon de longueur `window` commençant à la distance `from`. */
function windowAt(flat: number[], start: number, end: number, from: number, window: number): number[] {
  const a = pointAt(flat, start, end, from);
  const b = pointAt(flat, start, end, from + window);
  return [a.x, a.y, ...flat.slice(a.i, Math.max(a.i, b.i)), b.x, b.y];
}

/**
 * Ligne parallèle à `offset` au-dessus d'un tronçon. L'écriture suit cette ligne : décalée lettre à
 * lettre du tronçon lui-même, elle se resserrerait dans les creux et s'étirerait sur les bosses.
 */
function parallelAbove(flat: number[], offset: number): number[] {
  if (offset <= 0) return flat;
  const n = flat.length;
  // Au-dessus : à gauche d'un tronçon qui va vers l'est, à droite de celui qui va vers l'ouest.
  const side = flat[n - 2] >= flat[0] ? offset : -offset;
  const out: number[] = [];
  for (let i = 0; i < n; i += 2) {
    let nx = 0;
    let ny = 0;
    for (const j of [i, i + 2]) {
      if (j < 2 || j >= n) continue;
      const dx = flat[j] - flat[j - 2];
      const dy = flat[j + 1] - flat[j - 1];
      const d = Math.hypot(dx, dy) || 1;
      nx -= dy / d;
      ny += dx / d;
    }
    const len = Math.hypot(nx, ny) || 1;
    out.push(flat[i] + (nx / len) * side, flat[i + 1] + (ny / len) * side);
  }
  return out;
}

function lengthOf(flat: number[]): number {
  let length = 0;
  for (let i = 2; i < flat.length; i += 2) length += Math.hypot(flat[i] - flat[i - 2], flat[i + 1] - flat[i - 1]);
  return length;
}

/**
 * Courbe douce qui suit un tronçon : points tous les `step`, chacun remplacé (deux fois) par la
 * moyenne de ses voisins à quatre pas au plus. Un coude se répartit ainsi sur plusieurs lettres, qui
 * gardent leur espacement. Les extrémités ne bougent pas.
 */
function smoothed(flat: number[], step: number): number[] {
  const length = lengthOf(flat);
  const n = Math.min(400, Math.round(length / step));
  if (flat.length <= 4 || n < 3) return flat;
  let points: { x: number; y: number }[] = [];
  for (let i = 0; i <= n; i++) points.push(pointAt(flat, 0, flat.length, (length * i) / n));
  for (let pass = 0; pass < 2; pass++) {
    points = points.map((_, i) => {
      const half = Math.min(4, i, n - i);
      let x = 0;
      let y = 0;
      for (let j = i - half; j <= i + half; j++) {
        x += points[j].x;
        y += points[j].y;
      }
      return { x: x / (2 * half + 1), y: y / (2 * half + 1) };
    });
  }
  return points.flatMap(({ x, y }) => [x, y]);
}

/**
 * Positions de repli d'une écriture sur une ligne, si la meilleure est prise par une autre
 * écriture au dégroupage : tronçons décalés de 0,3 et 0,6 fois la longueur de l'écriture.
 * Tous chevauchent la position retenue et se chevauchent entre eux : OpenLayers en écrit au
 * plus un (le premier qui a la place), jamais deux côte à côte.
 */
function alternateWindows(flat: number[], start: number, end: number, from: number, window: number, need: number, length: number): number[][] {
  const out: number[][] = [];
  for (const shift of [0.3, -0.3, 0.6, -0.6]) {
    if (out.length === 3) break;
    const f = from + shift * need;
    // Au plus trois : +0,6 et -0,6 ne se chevauchent pas, un seul des deux est gardé.
    if (f < 0 || f + window > length) continue;
    out.push(windowAt(flat, start, end, f, window));
  }
  return out;
}

/** Distance minimale entre deux noms d'un même lac, que chaque tuile traversée pourrait écrire (mm). */
const CUT_LAKE_SPACING_MM = 300;

/** Distance minimale entre deux cotes d'une même courbe (séries tous les 100 à 150 mm, § 3.11.3). */
const CONTOUR_LABEL_SPACING_MM = 120;

/** Distance minimale entre deux écritures de câble (mm) : une par câble, sauf câbles voisins. */
const CABLE_LABEL_SPACING_MM = 25;

/** Agrandissement maximal de l'effet loupe (1:6 250 pour une carte au 1:50 000). */
export const DTM50_LOUPE_MAX = 8;

/** Ordre de superposition (du fond vers le dessus). */
const Z = {
  builtUp: 10,
  vegetation: 11,
  vegetationPattern: 12,
  soil: 13,
  sea: 14,
  water: 15,
  areaFeature: 16,
  runway: 17,
  band: 18,
  contour: 20,
  talus: 22,
  hydro: 25,
  coast: 27,
  building: 30,
  outline: 31,
  network: 35,
  tunnel: 38,
  roadCasing: 45,
  roadFill: 52,
  rail: 56,
  bridge: 60,
  boundary: 70,
  point: 80,
} as const;

/** Unité du tireté pointé d'un espace protégé (PO_0185) : tiret de 7 mm et intervalle de 3,4 mm. */
const CONSERVATION_UNIT_MM = 10.4;

export const FONT_FAMILY = '"Graticule Condensed", "Roboto Condensed", "Arial Narrow", sans-serif';

export interface Ctx {
  k: number;
  pr: number;
  s: number;
}

function quantize(k: number): number {
  return Math.round(k * 20) / 20;
}

function width(ctx: Ctx, wMm: number): number {
  return Math.max(0.5, mm(wMm) * ctx.k);
}

function dash(ctx: Ctx, pattern?: number[]): number[] | undefined {
  return pattern?.map((d) => Math.max(0.5, mm(d) * ctx.k));
}

export function line(
  ctx: Ctx,
  color: string,
  wMm: number,
  zIndex: number,
  pattern?: number[],
  cap: CanvasLineCap = 'butt',
): Style {
  return new Style({
    zIndex,
    stroke: new Stroke({
      color,
      width: width(ctx, wMm),
      lineDash: dash(ctx, pattern),
      lineCap: cap,
      lineJoin: 'round',
    }),
  });
}

function area(color: string | CanvasPattern, zIndex: number, outline?: Stroke): Style {
  return new Style({ zIndex, fill: new Fill({ color }), stroke: outline });
}

function patternArea(ctx: Ctx, name: PatternName, zIndex: number): Style {
  return new Style({ zIndex, fill: new Fill({ color: getPattern(name, ctx.pr, ctx.k) }) });
}

export function outline(ctx: Ctx, color: string, wMm: number, pattern?: number[]): Stroke {
  return new Stroke({ color, width: width(ctx, wMm), lineDash: dash(ctx, pattern), lineJoin: 'round' });
}

export function picto(
  ctx: Ctx,
  name: PictoName,
  zIndex: number = Z.point,
  atInterior = false,
  declutterMode: 'obstacle' | 'none' = 'obstacle',
): Style {
  const { canvas, anchor } = getPicto(name, ctx.pr, ctx.k);
  return new Style({
    zIndex,
    geometry: atInterior ? interiorPoint : undefined,
    image: new Icon({
      img: canvas,
      scale: 1 / ctx.pr,
      anchor,
      // `none` : dessiné avec la couche (sous les routes de la carte), hors du tri des écritures.
      declutterMode,
    }),
  });
}

/**
 * Pictogramme dessiné dans l'image de la tuile, avec les surfaces et les lignes de la couche, au
 * lieu d'être redessiné à chaque image de la carte comme une icône : pour les symboles très
 * nombreux et hors du tri des écritures (petits bâtiments, PO_7188). Même image, même ancre et
 * même taille que `picto`. Voir le correctif d'OpenLayers dans `vite.config.ts`.
 */
function pictoInTile(ctx: Ctx, name: PictoName, zIndex: number): Style {
  const { canvas, anchor } = getPicto(name, ctx.pr, ctx.k);
  return new Style({
    zIndex,
    geometry: interiorPoint,
    renderer: (coords, state) => {
      const [x, y] = coords as number[];
      const scale = state.pixelRatio / ctx.pr;
      const w = canvas.width * scale;
      const h = canvas.height * scale;
      state.context.drawImage(canvas, x - anchor[0] * w, y - anchor[1] * h, w, h);
    },
  });
}

/**
 * Bâtiments (couche détaillée) selon le catalogue : hors zone bâtie, carré de 0,5 mm (PO_7188)
 * ou forme réelle s'il est plus grand (PO_7173) ; dans la zone bâtie, seulement les bâtiments
 * remarquables et les très grands (§ 2.2.1.1). Retourne `undefined` pour les objets de
 * `bati_surf` qui ne sont pas des bâtiments (serres, cimetières, terrains de sport…).
 */
function buildingStyles(
  ctx: Ctx,
  symbo: string,
  inBuiltUp: boolean,
  larger: boolean,
  veryLarge: boolean,
): Style[] | null | undefined {
  const landmark = LANDMARK_BUILDINGS.has(symbo);
  if (!landmark && !ORDINARY_BUILDINGS.has(symbo)) return undefined;
  if (ctx.s > 110_000) return null;
  if (inBuiltUp && !landmark && !veryLarge) return null;
  // Symboles ponctuels propres : château d'eau (P00142), moulin ou tour (P00144), monument (P00136).
  if (symbo === 'CHATEAU_EAU_SURF') return [picto(ctx, 'waterTower', Z.point, true)];
  if (symbo === 'TOUR_MOULIN_SURF') return [picto(ctx, 'windmill', Z.point, true)];
  if (symbo === 'MONUMENT_SURF' || symbo === 'ARC_TRIOMPHE_SURF') return [picto(ctx, 'monument', Z.point, true)];
  // Fortification (AH050) : contour L00009 et P00108 au centre (PO_0884), P00108 seul en point (PO_0889).
  if (symbo === 'FORTIF_SURF') {
    const sym = picto(ctx, 'fortified', Z.point, true);
    return larger ? [new Style({ zIndex: Z.building, stroke: outline(ctx, DTM50.black, 0.2) }), sym] : [sym];
  }
  // Amphithéâtre (AK164) : arènes et théâtres antiques, contour L00009 (PO_2671) ou carré plein
  // P00006 (PO_2673), et « Amphitheatre ».
  if (symbo === 'ARENE_THEATRE') {
    const text = ctx.s <= 60_000 ? [descriptiveLabel(ctx, 'amphithéâtre')] : [];
    return larger
      ? [new Style({ zIndex: Z.building, stroke: outline(ctx, DTM50.black, 0.2) }), ...text]
      : [picto(ctx, 'building08', Z.building, true), ...text];
  }
  const label = symbo in BUILDING_LABELS && ctx.s <= 60_000 ? [descriptiveLabel(ctx, BUILDING_LABELS[symbo])] : [];
  const worship = WORSHIP_SYMBOLS[symbo];
  if (!larger) {
    // En point : P00075, P00076, P00077 pour les lieux de culte, P00006 pour les autres cultes
    // (PO_7183), sinon P00050.
    if (worship) return [picto(ctx, worship.point, Z.point, true), ...label];
    if (OTHER_WORSHIP.has(symbo)) return [picto(ctx, 'building08', Z.building, true), ...label];
    return [pictoInTile(ctx, 'building', Z.building), ...label];
  }
  const out = [area(DTM50.black, Z.building), ...label];
  if (worship) out.push(northPicto(ctx, worship.edge));
  return out;
}

/** Classe de surface d'un espace vert public (coordonnées en mètres de la projection de la vue). */
function parkSize(feature: FeatureLike): 'small' | 'park' | 'large' {
  const rf = feature as RenderFeature;
  const flat = rf.getFlatCoordinates?.();
  const ends = (rf as unknown as { getEnds?: () => number[] }).getEnds?.();
  if (!flat || !ends) return 'park';
  let a = 0;
  let start = 0;
  for (const end of ends) {
    let ring = 0;
    for (let i = start; i < end - 2; i += 2) ring += flat[i] * flat[i + 3] - flat[i + 2] * flat[i + 1];
    ring += flat[end - 2] * flat[start + 1] - flat[start] * flat[end - 1];
    a += ring / 2;
    start = end;
  }
  const m2 = Math.abs(a);
  return m2 < PARK_MIN_AREA_M2 ? 'small' : m2 < PARK_LABEL_MIN_AREA_M2 ? 'park' : 'large';
}

/**
 * Milieu du côté le plus au nord du contour extérieur d'une surface (le côté dont le milieu est
 * le plus haut), où se pose le pied du symbole d'un lieu de culte (PO_7174, PO_7176, PO_7276).
 */
export function northEdgePoint(feature: FeatureLike): Point | undefined {
  const geom = feature.getGeometry() as unknown as {
    getFlatCoordinates?: () => number[];
    getEnds?: () => number[];
    getEndss?: () => number[][];
    getStride?: () => number;
  } | undefined;
  const flat = geom?.getFlatCoordinates?.();
  if (!flat || flat.length < 6) return interiorPoint(feature);
  const stride = geom?.getStride?.() ?? 2;
  const end = geom?.getEnds?.()?.[0] ?? geom?.getEndss?.()?.[0]?.[0] ?? flat.length;
  let best: [number, number] | undefined;
  for (let i = 0; i + stride < end; i += stride) {
    const x = (flat[i] + flat[i + stride]) / 2;
    const y = (flat[i + 1] + flat[i + stride + 1]) / 2;
    if (!best || y > best[1]) best = [x, y];
  }
  return best ? new Point(best) : interiorPoint(feature);
}

/**
 * Symboles des lieux de culte (AL013) : sur l'édifice dessiné à sa forme, posé sur son bord nord
 * (croix P00013, croissant P00014, « T » P00017) ; en point, sur un carré plein (P00075, P00076,
 * P00077). Les autres cultes n'ont pas de symbole (PO_7182/PO_7183 : bâtiment, carré P00006).
 */
export const WORSHIP_SYMBOLS: Record<string, { edge: PictoName; point: PictoName }> = {
  EGLISE_SURF: { edge: 'churchCross', point: 'church' },
  CHAPELLE_SURF: { edge: 'churchCross', point: 'church' },
  CHRETIEN_SURF: { edge: 'churchCross', point: 'church' },
  MOSQUEE_SURF: { edge: 'mosqueCrescent', point: 'mosque' },
  SYNAGOGUE_SURF: { edge: 'synagogueT', point: 'synagogue' },
};

/** Symbole posé sur le bord nord d'un édifice. */
function northPicto(ctx: Ctx, name: PictoName): Style {
  const st = picto(ctx, name, Z.point);
  st.setGeometry(northEdgePoint);
  return st;
}

/** Point intérieur d'une surface des tuiles (pour y poser un pictogramme). */
export function interiorPoint(feature: FeatureLike): Point | undefined {
  const rf = feature as RenderFeature;
  const geom = feature.getGeometry();
  const type = geom?.getType();
  // Point : la géométrie de l'objet elle-même (OpenLayers dessine aussi un point de tuile).
  if (type === 'Point' || type === 'MultiPoint') return geom as unknown as Point;
  // Objet lu sur le WFS (`ol/Feature`) : point intérieur de sa géométrie.
  if (geom && typeof (geom as { getInteriorPoint?: unknown }).getInteriorPoint === 'function') {
    const c = (geom as unknown as { getInteriorPoint: () => Point }).getInteriorPoint().getCoordinates();
    return new Point([c[0], c[1]]);
  }
  if (geom && typeof (geom as { getInteriorPoints?: unknown }).getInteriorPoints === 'function') {
    const c = (geom as unknown as { getInteriorPoints: () => MultiPoint }).getInteriorPoints().getFirstCoordinate();
    return new Point([c[0], c[1]]);
  }
  const p = typeof rf.getFlatInteriorPoint === 'function' && type !== 'MultiPolygon' ? rf.getFlatInteriorPoint() : null;
  if (p) return new Point([p[0], p[1]]);
  const ps = typeof rf.getFlatInteriorPoints === 'function' ? rf.getFlatInteriorPoints() : null;
  return ps && ps.length >= 2 ? new Point([ps[0], ps[1]]) : undefined;
}

// ---------------------------------------------------------------------------------------------
// Marques répétées le long des lignes (traverses, haies, murs, clôtures, conduites…)
// ---------------------------------------------------------------------------------------------

type MarkKind =
  | 'tick'
  | 'doubleTick'
  | 'oneSide'
  | 'altSide'
  | 'outward'
  | 'elec'
  | 'cross'
  | 'dot'
  | 'ring'
  | 'block'
  | 'image'
  | 'bridgeEnds'
  | 'footbridgeEnds'
  | 'tunnelEnds';

export interface MarkSpec {
  kind: MarkKind;
  color: string;
  /** Pas entre deux marques (mm). */
  spacing: number;
  /** Décalage de la première marque (mm), par défaut la moitié du pas. */
  offset?: number;
  /** Longueur perpendiculaire à la ligne (mm). */
  length: number;
  /** Épaisseur du trait (mm). */
  lw: number;
  /** `image` : pictogramme posé le long de la ligne, non tourné. */
  picto?: PictoName;
  /** `bridgeEnds`, `tunnelEnds` : demi-largeur du tablier ou de la tête de tunnel (mm). */
  halfWidth?: number;
}

type Coords = number[][];

/** Toutes les polylignes (lignes ou contours de surfaces) d'une géométrie en pixels. */
function polylines(coords: unknown): Coords[] {
  const out: Coords[] = [];
  const walk = (c: unknown): void => {
    if (!Array.isArray(c) || c.length === 0) return;
    if (typeof c[0] === 'number') return;
    if (Array.isArray(c[0]) && typeof c[0][0] === 'number') {
      out.push(c as Coords);
      return;
    }
    c.forEach(walk);
  };
  walk(coords);
  return out;
}

function signedArea(pts: Coords): number {
  let a = 0;
  for (let i = 1; i < pts.length; i++) a += pts[i - 1][0] * pts[i][1] - pts[i][0] * pts[i - 1][1];
  return a;
}

function marksRenderer(ctx: Ctx, spec: MarkSpec): RenderFunction {
  return (coords, state) => {
    const g = state.context;
    const f = mm(1) * ctx.k * state.pixelRatio;
    const lw = Math.max(0.5, spec.lw * f);
    g.save();
    g.strokeStyle = spec.color;
    g.fillStyle = spec.color;
    g.lineWidth = lw;
    g.lineCap = 'butt';
    const lines = polylines(coords);
    if (spec.kind === 'tunnelEnds') {
      // Tête de tunnel (PO_2419, P00073) : base perpendiculaire à l'extrémité du tunnel,
      // ailes à 45° tournées vers la voie à l'air libre.
      const hw = (spec.halfWidth ?? 0.8) * f;
      const len = spec.length * f;
      const info = state.feature?.get(BRIDGE_INFO) as BridgeInfo | undefined;
      lines.forEach((pts, part) => {
        if (pts.length < 2) return;
        if (info && (info.length[part] ?? Infinity) < MIN_BRIDGE_LENGTH_M) return;
        const ends: [number[], number[]][] = [];
        if (!info || info.free[2 * part] !== false) ends.push([pts[0], pts[1]]);
        if (!info || info.free[2 * part + 1] !== false) ends.push([pts[pts.length - 1], pts[pts.length - 2]]);
        for (const [p, q] of ends) {
          const d = Math.hypot(p[0] - q[0], p[1] - q[1]) || 1;
          const ux = (p[0] - q[0]) / d;
          const uy = (p[1] - q[1]) / d;
          const nx = -uy;
          const ny = ux;
          g.beginPath();
          g.moveTo(p[0] - nx * hw + (ux - nx) * len * Math.SQRT1_2, p[1] - ny * hw + (uy - ny) * len * Math.SQRT1_2);
          g.lineTo(p[0] - nx * hw, p[1] - ny * hw);
          g.lineTo(p[0] + nx * hw, p[1] + ny * hw);
          g.lineTo(p[0] + nx * hw + (ux + nx) * len * Math.SQRT1_2, p[1] + ny * hw + (uy + ny) * len * Math.SQRT1_2);
          g.stroke();
        }
      });
      g.restore();
      return;
    }
    if (spec.kind === 'footbridgeEnds') {
      // P00105 : pointe du « V » (branches à 45° de l'axe) sur l'extrémité de la passerelle.
      const d45 = spec.length * f * Math.SQRT1_2;
      const info = state.feature?.get(BRIDGE_INFO) as BridgeInfo | undefined;
      lines.forEach((pts, part) => {
        if (pts.length < 2) return;
        const ends: [number[], number[]][] = [];
        if (!info || info.free[2 * part] !== false) ends.push([pts[0], pts[1]]);
        if (!info || info.free[2 * part + 1] !== false) ends.push([pts[pts.length - 1], pts[pts.length - 2]]);
        for (const [p, q] of ends) {
          const d = Math.hypot(p[0] - q[0], p[1] - q[1]) || 1;
          const ux = (p[0] - q[0]) / d;
          const uy = (p[1] - q[1]) / d;
          g.beginPath();
          g.moveTo(p[0] + (ux - uy) * d45, p[1] + (uy + ux) * d45);
          g.lineTo(p[0], p[1]);
          g.lineTo(p[0] + (ux + uy) * d45, p[1] + (uy - ux) * d45);
          g.stroke();
        }
      });
      g.restore();
      return;
    }
    if (spec.kind === 'bridgeEnds') {
      // Quatre traits de 0,75 mm à 45° vers l'extérieur, aux extrémités du tablier (PO_2376).
      const hw = (spec.halfWidth ?? 0.5) * f;
      const len = spec.length * f;
      const info = state.feature?.get(BRIDGE_INFO) as BridgeInfo | undefined;
      lines.forEach((pts, part) => {
        if (pts.length < 2) return;
        // Très petits ouvrages (sous 40 m) : pas de traits d'extrémité.
        if (info && (info.length[part] ?? Infinity) < MIN_BRIDGE_LENGTH_M) return;
        const ends: [number[], number[]][] = [];
        if (!info || info.free[2 * part] !== false) ends.push([pts[0], pts[1]]);
        if (!info || info.free[2 * part + 1] !== false) ends.push([pts[pts.length - 1], pts[pts.length - 2]]);
        for (const [p, q] of ends) {
          const d = Math.hypot(p[0] - q[0], p[1] - q[1]) || 1;
          const ux = (p[0] - q[0]) / d;
          const uy = (p[1] - q[1]) / d;
          for (const side of [-1, 1]) {
            const nx = -uy * side;
            const ny = ux * side;
            const x = p[0] + nx * hw;
            const y = p[1] + ny * hw;
            g.beginPath();
            g.moveTo(x, y);
            g.lineTo(x + (ux + nx) * len * Math.SQRT1_2, y + (uy + ny) * len * Math.SQRT1_2);
            g.stroke();
          }
        }
      });
      g.restore();
      return;
    }
    const step = spec.spacing * f;
    const half = (spec.length * f) / 2;
    if (step < 2) {
      g.restore();
      return;
    }
    const img = spec.kind === 'image' && spec.picto ? getPicto(spec.picto, state.pixelRatio, ctx.k) : null;
    for (const pts of lines) {
      const outwardSign = spec.kind === 'outward' ? (signedArea(pts) > 0 ? -1 : 1) : 1;
      let next = (spec.offset ?? spec.spacing / 2) * f;
      let run = 0;
      let index = 0;
      for (let i = 1; i < pts.length; i++) {
        const [x1, y1] = pts[i - 1];
        const [x2, y2] = pts[i];
        const len = Math.hypot(x2 - x1, y2 - y1);
        if (len === 0) continue;
        const ux = (x2 - x1) / len;
        const uy = (y2 - y1) / len;
        while (next <= run + len) {
          const t = next - run;
          const x = x1 + ux * t;
          const y = y1 + uy * t;
          const nx = -uy;
          const ny = ux;
          g.beginPath();
          switch (spec.kind) {
            case 'tick':
              g.moveTo(x - nx * half, y - ny * half);
              g.lineTo(x + nx * half, y + ny * half);
              break;
            case 'doubleTick': {
              const d = 0.65 * f;
              for (const o of [-d / 2, d / 2]) {
                g.moveTo(x + ux * o - nx * half, y + uy * o - ny * half);
                g.lineTo(x + ux * o + nx * half, y + uy * o + ny * half);
              }
              break;
            }
            case 'oneSide':
              g.moveTo(x, y);
              g.lineTo(x + nx * half * 2, y + ny * half * 2);
              break;
            case 'outward':
              g.moveTo(x, y);
              g.lineTo(x + nx * half * 2 * outwardSign, y + ny * half * 2 * outwardSign);
              break;
            case 'altSide': {
              const sgn = index % 2 === 0 ? 1 : -1;
              g.moveTo(x, y);
              g.lineTo(x + nx * half * 2 * sgn, y + ny * half * 2 * sgn);
              break;
            }
            case 'elec': {
              // P00280 : trait de 1,5 mm surmonté d'un retour de 0,7 mm côté nord.
              const north = ny > 0 ? -1 : 1;
              const tx = x + nx * half * north;
              const ty = y + ny * half * north;
              g.moveTo(x - nx * half * north, y - ny * half * north);
              g.lineTo(tx, ty);
              g.lineTo(tx + ux * 0.7 * f, ty + uy * 0.7 * f);
              break;
            }
            case 'cross': {
              const a = half * 0.7;
              g.moveTo(x - a, y - a);
              g.lineTo(x + a, y + a);
              g.moveTo(x + a, y - a);
              g.lineTo(x - a, y + a);
              break;
            }
            case 'dot':
              g.arc(x, y, half, 0, Math.PI * 2);
              g.fill();
              break;
            case 'ring':
              // Cercle ouvert (P00287) : intérieur couleur papier, la ligne ne le traverse pas.
              g.arc(x, y, Math.max(0.5, half - lw / 2), 0, Math.PI * 2);
              g.fillStyle = DTM50.paper;
              g.fill();
              break;
            case 'block':
              g.moveTo(x - ux * (lw / 2) - nx * half, y - uy * (lw / 2) - ny * half);
              g.lineTo(x - ux * (lw / 2) + nx * half, y - uy * (lw / 2) + ny * half);
              break;
            case 'image':
              if (img) {
                const w = img.canvas.width;
                const h = img.canvas.height;
                g.drawImage(img.canvas, x - img.anchor[0] * w, y - img.anchor[1] * h);
              }
              break;
          }
          if (spec.kind !== 'dot' && spec.kind !== 'image') g.stroke();
          next += step;
          index += 1;
        }
        run += len;
      }
    }
    g.restore();
  };
}

export function marks(ctx: Ctx, spec: MarkSpec, zIndex: number): Style {
  return new Style({ zIndex, renderer: marksRenderer(ctx, spec) });
}

/** Points posés dans les intervalles d'un tireté (pas = tiret + intervalle). */
function gapDots(ctx: Ctx, color: string, dashMm: number, gapMm: number, diameter: number, zIndex: number): Style {
  return gapDotAt(ctx, color, dashMm, gapMm, gapMm / 2, diameter, zIndex);
}

/** Un point par intervalle d'un tireté, à `atMm` de la fin de chaque tiret. */
function gapDotAt(ctx: Ctx, color: string, dashMm: number, gapMm: number, atMm: number, diameter: number, zIndex: number): Style {
  return new Style({
    zIndex,
    stroke: new Stroke({
      color,
      width: Math.max(0.5, mm(diameter) * ctx.k),
      lineCap: 'round',
      lineDash: [0.01, mm(dashMm + gapMm) * ctx.k],
      lineDashOffset: -mm(dashMm + atMm) * ctx.k,
    }),
  });
}

/**
 * Limite administrative de 2e ordre (département ; PO_0182, SO_0184) : tiret noir de 0,3 mm de
 * 7 mm (L00448, intervalle de 5,3 mm), deux points de 0,4 mm (P00082) dans chaque intervalle,
 * à 1,5 mm des tirets et l'un de l'autre. Pas de bande, contrairement au 1er ordre.
 */
export const SECOND_ORDER_BOUNDARY = { lw: 0.3, dash: 7.0, gap: 5.3, dot: 0.4, dotsAt: [1.7, 3.6] } as const;

function secondOrderBoundary(ctx: Ctx, zIndex: number): Style[] {
  const b = SECOND_ORDER_BOUNDARY;
  return [
    line(ctx, DTM50.black, b.lw, zIndex, [b.dash, b.gap]),
    ...b.dotsAt.map((at) => gapDotAt(ctx, DTM50.black, b.dash, b.gap, at, b.dot, zIndex)),
  ];
}

// ---------------------------------------------------------------------------------------------
// Routes et chemins (catalogue : PO_2359, PO_2301, PO_2297, PO_2276, PO_2283, PO_2261…)
// ---------------------------------------------------------------------------------------------

interface RoadDef {
  casing: number;
  fill: number;
  fillColor: string;
  rank: number;
  maxScale: number;
  center?: boolean;
  loose?: boolean;
}

const ROADS: Record<string, RoadDef> = {
  motorway: { casing: 1.1, fill: 0.8, fillColor: DTM50.brown, rank: 5, maxScale: Infinity, center: true },
  lanes4: { casing: 0.9, fill: 0.6, fillColor: DTM50.brown, rank: 4, maxScale: Infinity },
  lanes2: { casing: 0.7, fill: 0.5, fillColor: DTM50.brown, rank: 3, maxScale: 1_500_000 },
  lane1: { casing: 0.5, fill: 0.3, fillColor: DTM50.brown, rank: 2, maxScale: 400_000 },
  loose: { casing: 0.5, fill: 0.3, fillColor: DTM50.paper, rank: 1, maxScale: 150_000, loose: true },
  fair: { casing: 0.5, fill: 0.3, fillColor: DTM50.paper, rank: 1, maxScale: 150_000 },
};

function roadClass(base: string): { def: RoadDef; constr: boolean } | null {
  const constr = base.endsWith('_CONSTR');
  if (base.startsWith('AUTOROU_')) return { def: ROADS.motorway, constr };
  if (base.startsWith('BRET_AUTO_')) return { def: ROADS.lanes2, constr };
  if (/_4$/.test(base)) return { def: ROADS.lanes4, constr };
  if (/^(PRINCIPALE|REGIONALE|LOCALE)_[23]$/.test(base)) return { def: ROADS.lanes2, constr };
  if (base === 'PRINCIPALE_CONSTR') return { def: ROADS.lanes2, constr: true };
  if (
    /^(PRINCIPALE|REGIONALE|LOCALE)_1$/.test(base) ||
    /^BRET_(PRINCIPALE|REGIONALE|LOCALE)$/.test(base) ||
    base === 'NON_CLASSEE' ||
    base === 'NON_CLASSEE_RESTREINT' ||
    constr
  ) {
    return { def: ROADS.lane1, constr };
  }
  if (base.startsWith('NON_REVETUE_CARRO')) return { def: ROADS.loose, constr };
  if (base === 'RUE_PIETONNE') return { def: ROADS.fair, constr };
  return null;
}

type Level = 'surface' | 'tunnel' | 'bridge';

function splitLevel(symbo: string): { base: string; level: Level } {
  if (symbo.endsWith('_SOU')) return { base: symbo.slice(0, -4), level: 'tunnel' };
  if (symbo.endsWith('_SUP')) return { base: symbo.slice(0, -4), level: 'bridge' };
  return { base: symbo, level: 'surface' };
}

/** Ouvrage d'art : deux traits noirs de 0,3 mm de part et d'autre du symbole (L00019). */
function bridgeStyles(ctx: Ctx, innerWidth: number): Style[] {
  return [
    line(ctx, DTM50.black, innerWidth + 1.0, Z.bridge),
    line(ctx, DTM50.paper, innerWidth + 0.4, Z.bridge + 0.1),
    marks(
      ctx,
      { kind: 'bridgeEnds', color: DTM50.black, spacing: 1, length: 0.75, lw: 0.15, halfWidth: (innerWidth + 0.7) / 2 },
      Z.bridge + 0.1,
    ),
  ];
}

function roadStyles(ctx: Ctx, def: RoadDef, constr: boolean, level: Level): Style[] {
  const r = def.rank / 10;
  if (level === 'tunnel') {
    return [
      line(ctx, DTM50.black, def.casing, Z.tunnel + r, [1.0, 0.5]),
      line(ctx, DTM50.paper, def.casing - 0.2, Z.tunnel + 0.5 + r),
    ];
  }
  const zc = level === 'bridge' ? Z.bridge + 0.2 + r : Z.roadCasing + r;
  const zf = level === 'bridge' ? Z.bridge + 0.6 + r : Z.roadFill + r;
  const styles: Style[] = level === 'bridge' ? bridgeStyles(ctx, def.casing) : [];
  if (constr) {
    styles.push(line(ctx, DTM50.black, def.casing, zc, [2.0, 1.0]), line(ctx, DTM50.paper, def.fill, zf));
    return styles;
  }
  styles.push(line(ctx, DTM50.black, def.casing, zc), line(ctx, def.fillColor, def.fill, zf));
  if (def.loose) styles.push(line(ctx, DTM50.brown, def.fill, zf + 0.01, [3.5, 1.5]));
  if (def.center) styles.push(line(ctx, DTM50.black, 0.1, zf + 0.02));
  return styles;
}

/**
 * Rue d'une zone bâtie (§ 2.1.1.1, figure 1) : voie blanche bordée de noir, sans la teinte des
 * routes ; rue non revêtue : tireté brun dans la voie blanche (symbole de voie non revêtue).
 */
function streetStyles(ctx: Ctx, loose: boolean, level: Level): Style[] {
  if (level === 'tunnel') return [line(ctx, DTM50.black, 0.2, Z.tunnel, [1.0, 0.5])];
  const bridge = level === 'bridge';
  const zc = bridge ? Z.bridge + 0.2 : Z.roadCasing;
  const zf = bridge ? Z.bridge + 0.6 : Z.roadFill;
  const out: Style[] = bridge ? bridgeStyles(ctx, 0.45) : [];
  out.push(line(ctx, DTM50.black, 0.45, zc), line(ctx, DTM50.paper, 0.27, zf));
  if (loose) out.push(line(ctx, DTM50.brown, 0.27, zf + 0.01, [3.5, 1.5]));
  return out;
}

function pathStyles(ctx: Ctx, base: string, level: Level): Style[] | null {
  let wMm: number;
  let pattern: number[];
  if (base === 'CHEMIN') {
    wMm = 0.25;
    pattern = [3.5, 0.5];
  } else if (base === 'SENTIER' || base === 'PISTE_CYCLABLE' || base === 'VOIE_VERTE') {
    wMm = 0.2;
    pattern = [1.5, 0.5];
  } else if (base === 'RUE_PIETONNE') {
    const def = ROADS.fair;
    return roadStyles(ctx, def, false, level);
  } else {
    return null;
  }
  if (level === 'tunnel') return [line(ctx, DTM50.black, 0.2, Z.tunnel, [1.0, 0.5])];
  if (level === 'bridge') return [...bridgeStyles(ctx, wMm), line(ctx, DTM50.black, wMm, Z.bridge + 0.3, pattern)];
  return [line(ctx, DTM50.black, wMm, Z.roadCasing - 1, pattern)];
}

/**
 * Largeur (mm) du symbole d'une voie de surface ou sur pont dessinée à l'échelle `s`, sinon
 * `null` (voie en tunnel, non dessinée). Sert à effacer les haies qui empiètent sur les routes
 * et les chemins (SPO_025, SPO_055), voir `bua-mask.ts`.
 */
export function transportSymbolWidthMm(layer: string, symbo: string, s: number): number | null {
  const { base, level } = splitLevel(symbo);
  if (level === 'tunnel' || layer.endsWith('_sou')) return null;
  if (layer === 'routier_route' || layer === 'routier_route_sup') {
    const rc = roadClass(base);
    return rc && s <= rc.def.maxScale ? rc.def.casing : null;
  }
  if (layer === 'routier_chemin' || layer === 'routier_chemin_sup') {
    if (s > 110_000) return null;
    if (base === 'CHEMIN') return 0.25;
    if (base === 'SENTIER' || base === 'PISTE_CYCLABLE' || base === 'VOIE_VERTE') return 0.2;
    if (base === 'RUE_PIETONNE') return ROADS.fair.casing;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Voies ferrées (PO_2053, PO_2050, PO_2054, PO_2011, PO_7172, PO_2003, PO_1992…)
// ---------------------------------------------------------------------------------------------

function railStyles(ctx: Ctx, base: string, level: Level): Style[] | null {
  if (level === 'tunnel') return [line(ctx, DTM50.black, 0.2, Z.tunnel, [1.0, 0.5])];
  const z = level === 'bridge' ? Z.bridge + 1 : Z.rail;
  const pre = level === 'bridge' ? bridgeStyles(ctx, 1.5) : [];
  const ticks = (length: number, kind: MarkKind = 'tick', spacing = 6.4, offset = 3.2) =>
    marks(ctx, { kind, color: DTM50.black, spacing, offset, length, lw: 0.15 }, z + 0.1);
  if (/^VF_ELEC_1$/.test(base)) {
    // PO_2054 : P00280 tous les 12,8 mm (à 3,2 mm), P00044 tous les 12,8 mm (à 9,6 mm).
    return [...pre, line(ctx, DTM50.black, 0.3, z), ticks(1.5, 'elec', 12.8, 3.2), ticks(1.5, 'tick', 12.8, 9.6)];
  }
  if (/^VF_ELEC_[234]$/.test(base)) {
    return [...pre, line(ctx, DTM50.black, 0.3, z), ticks(1.5, 'elec', 12.8, 3.2), ticks(1.5, 'doubleTick', 12.8, 9.6)];
  }
  if (base === 'VF_1' || base === 'VF_FERRO_ROUTIER') return [...pre, line(ctx, DTM50.black, 0.3, z), ticks(1.5)];
  if (/^VF_[234]$/.test(base)) return [...pre, line(ctx, DTM50.black, 0.3, z), ticks(1.5, 'doubleTick')];
  if (base.startsWith('VF_ETROITE')) return [...pre, line(ctx, DTM50.black, 0.3, z), ticks(0.75, 'altSide')];
  if (base === 'VF_SERVICE') return [...pre, line(ctx, DTM50.black, 0.15, z), ticks(1.5)];
  if (base === 'VF_NON_EXPLOITEE') return [...pre, line(ctx, DTM50.black, 0.3, z, [2.0, 0.5])];
  if (base === 'VF_EN_CONSTR') return [...pre, line(ctx, DTM50.black, 0.3, z, [2.0, 1.0])];
  // Carline (PO_1992, SO_0202) : tramway, métro, funiculaire, crémaillère. Trait L00008 et
  // traverses P00044 tous les 3,8 mm, la première à 1,9 mm.
  if (base === 'TRANSPORT_URBAIN' || base === 'FUNI_CREMAILLERE') {
    return [...pre, line(ctx, DTM50.black, 0.15, z), ticks(1.5, 'tick', 3.8, 1.9)];
  }
  return null;
}

function railMaxScale(base: string): number {
  if (base === 'TRANSPORT_URBAIN' || base === 'VF_SERVICE' || base === 'FUNI_CREMAILLERE') return 110_000;
  return 3_000_000;
}

// ---------------------------------------------------------------------------------------------
// Tables de correspondance par couche
// ---------------------------------------------------------------------------------------------

const BLACK_BUILDINGS = new Set([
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
  'EGLISE_SURF',
  'CHAPELLE_SURF',
  'CHRETIEN_SURF',
  'MOSQUEE_SURF',
  'SYNAGOGUE_SURF',
  'AUTRE_CULTE_SURF',
  'RELIGIEUX_QQUE',
  'CHATEAU_SURF',
  'MONUMENT_SURF',
  'ARC_TRIOMPHE_SURF',
  'TOUR_MOULIN_SURF',
  'SILO_SURF',
  'RESERVOIR_INDUS_SURF',
  'CHATEAU_EAU_SURF',
  'BATI_GARE',
  'BATI_PEAGE',
  'BATI_SPORTIF',
  'BARRAGE_SURF',
]);

/** Autres cultes du Plan IGN : religion non distinguée (PO_7182, PO_7183). */
const OTHER_WORSHIP = new Set(['AUTRE_CULTE_SURF', 'RELIGIEUX_QQUE']);

const SPORTS = new Set([
  'TENNIS_SURF',
  'FOOT_SURF',
  'MULTI_SPORT_SURF',
  'PISTE_SPORT_SURF',
  'SPORT_INDIF_SURF',
]);

/** Échelle jusqu'à laquelle les haies de la BD HAIE sont dessinées (voir `hedges.ts`). */
const HEDGE_STRIP_MAX_SCALE = 110_000;
/** Largeur moyenne (mm sur la carte) sous laquelle une bande boisée allongée est une haie (25 m au 1:50 000). */
const HEDGE_STRIP_MAX_WIDTH_MM = 0.5;
const FOREST_SYMBOS = new Set([
  'ZONE_BOISEE',
  'ZONE_FORET_FERMEE_FEUIL',
  'ZONE_FORET_FERMEE_CONI',
  'ZONE_FORET_FERMEE_MIXTE',
  'ZONE_PEUPLERAIE',
]);

/** Échelle jusqu'à laquelle sources, fontaines et petites mares sont dessinées et nommées. */
const WATER_POINT_MAX_SCALE = 60_000;

const POINT_PICTOS: Record<string, { picto: PictoName; maxScale: number }> = {
  ABRI: { picto: 'hut', maxScale: 110_000 },
  REFUGE: { picto: 'hut', maxScale: 110_000 },
  REFUGE_GARDE: { picto: 'hut', maxScale: 110_000 },
  AERODROME_PONC: { picto: 'aeroBeacon', maxScale: 1_000_000 },
  AERODROME_IMPORT_PONC: { picto: 'aeroBeacon', maxScale: 1_000_000 },
  AEROPORT_PONC: { picto: 'aeroBeacon', maxScale: 2_000_000 },
  AMER: { picto: 'beacon', maxScale: 110_000 },
  BALISE: { picto: 'beacon', maxScale: 110_000 },
  FEU: { picto: 'beacon', maxScale: 110_000 },
  FEU_PONC: { picto: 'beacon', maxScale: 110_000 },
  TOURELLE: { picto: 'beacon', maxScale: 110_000 },
  TOURELLE_LUMINEUSE: { picto: 'beacon', maxScale: 110_000 },
  ANTENNE: { picto: 'commTower', maxScale: 150_000 },
  TOUR_HERTZIENNE: { picto: 'commTower', maxScale: 150_000 },
  CHATEAU_EAU_PONC: { picto: 'waterTower', maxScale: 110_000 },
  // Moins de 46 m (PO_1063, PO_0290) ; au-delà, l'obstacle du SIA les remplace.
  CHEMINEE: { picto: 'smokestack', maxScale: 110_000 },
  TORCHERE: { picto: 'flarePipe', maxScale: 110_000 },
  CHEVALEMENT: { picto: 'mine', maxScale: 110_000 },
  CITERNE: { picto: 'cistern', maxScale: 60_000 },
  RESERVOIR_EAU_PONC: { picto: 'cistern', maxScale: 60_000 },
  ECLUSE_PONC: { picto: 'lock', maxScale: 110_000 },
  EOLIENNE: { picto: 'windTurbine', maxScale: 250_000 },
  GARE_VOYAGEURS: { picto: 'station', maxScale: 400_000 },
  HOPITAL_PONC: { picto: 'hospital', maxScale: 110_000 },
  PHARE: { picto: 'lighthouse', maxScale: 400_000 },
  PUITS: { picto: 'well', maxScale: 60_000 },
  PUITS_GAZ: { picto: 'nonWaterWell', maxScale: 110_000 },
  PUITS_PETROLE: { picto: 'nonWaterWell', maxScale: 110_000 },
  PYLONE_METEO: { picto: 'tower', maxScale: 110_000 },
  TOUR_GUET: { picto: 'tower', maxScale: 110_000 },
  RESERVOIR_PONC: { picto: 'tank', maxScale: 110_000 },
  TRANSFORMATEUR: { picto: 'substation', maxScale: 60_000 },
  // hydro_ponc
  // Source : Natural Pool, que le catalogue nomme « natural pools (springs) » : cercle ouvert si la
  // permanence est inconnue (PO_7080) ; voir `orientedWaterPoint` pour les autres.
  SOURCE: { picto: 'poolOpen', maxScale: WATER_POINT_MAX_SCALE },
  SOURCE_CAPTEE: { picto: 'poolOpen', maxScale: WATER_POINT_MAX_SCALE },
  RESURGENCE: { picto: 'poolOpen', maxScale: WATER_POINT_MAX_SCALE },
  POINT_D_EAU: { picto: 'poolOpen', maxScale: WATER_POINT_MAX_SCALE },
  CASCADE: { picto: 'waterfall', maxScale: 110_000 },
  FONTAINE: { picto: 'fountain', maxScale: WATER_POINT_MAX_SCALE },
  // Mare nommée plus petite que ce symbole (Inland Waterbody en point, PO_1552).
  [SMALL_POND]: { picto: 'pond', maxScale: WATER_POINT_MAX_SCALE },
  PERTE: { picto: 'sink', maxScale: 60_000 },
  // routier_ponc
  BARRIERE: { picto: 'gate', maxScale: 40_000 },
  PEAGE_PONC: { picto: 'checkpoint', maxScale: 150_000 },
  // Stèle : monument commémoratif (PO_0985, P00136).
  STELE: { picto: 'monument', maxScale: 60_000 },
};

/**
 * Écriture descriptive d'un objet (annexe D, caractéristiques 1 et 5 : noir, 6 pt, casse normale),
 * à 0,5 mm à droite du point d'ancrage, pied de l'écriture sur son axe horizontal (LPO_036).
 */
export function descriptiveLabel(ctx: Ctx, text: string): Style {
  return new Style({
    zIndex: LABEL_Z.other,
    text: new Text({
      text,
      font: `400 ${(pt(6) * ctx.k).toFixed(2)}px ${FONT_FAMILY}`,
      fill: new Fill({ color: DTM50.black }),
      stroke: new Stroke({ color: DTM50.paper, width: mm(0.4) * ctx.k }),
      textAlign: 'left',
      textBaseline: 'bottom',
      offsetX: mm(0.5) * ctx.k,
      placement: 'point',
    }),
  });
}

/** Ajoute les têtes de tunnel (PO_2419) aux voies souterraines, jusqu'au 1:110 000. */
function withTunnelMouths(ctx: Ctx, styles: Style[] | null, level: string): Style[] | null {
  if (!styles || level !== 'tunnel' || ctx.s > 110_000) return styles;
  return [...styles, marks(ctx, { kind: 'tunnelEnds', color: DTM50.black, spacing: 1, length: 0.5, lw: 0.2, halfWidth: 0.8 }, Z.bridge)];
}

/** Écriture descriptive centrée dans une emprise (LPO_037), mêmes caractères que ci-dessus. */
export function areaLabel(ctx: Ctx, text: string): Style {
  return new Style({
    zIndex: LABEL_Z.other,
    text: new Text({
      text,
      font: `400 ${(pt(6) * ctx.k).toFixed(2)}px ${FONT_FAMILY}`,
      fill: new Fill({ color: DTM50.black }),
      stroke: new Stroke({ color: DTM50.paper, width: mm(0.4) * ctx.k }),
      placement: 'point',
      overflow: true,
    }),
  });
}

/**
 * Installations dessinées par leur emprise (symbole SO_0022 : contour tireté L00210) et une
 * écriture de nature (LO_0198, LO_0210, LO_0683, LO_0712, LO_0019, LO_0900).
 * - Usines et zones industrielles : Facility (AL010), installations « Plant » (PO_7202) ;
 * - zones commerciales, marchés : Shopping Complex (AG030, PO_0240) ;
 * - préfectures, hôtels de département et de région : Government Facility (PO_0720) ;
 * - gendarmeries : Police Facility (PO_0732), contour seul : l'écriture « gendarmerie » vient déjà du
 *   nom de l'IGN (voir `GENDARMERIE`) ; établissements pénitentiaires : Prison Facility (PO_0733) ;
 * - vestiges archéologiques : Archaeological Site (AL012, PO_0922).
 */
export const FACILITY_LABELS: Record<string, string> = {
  Déchèterie: 'déchèterie',
  "Station d'épuration": "station d'épuration",
  'Aire de repos ou de service': 'aire de repos',
  'Parc de loisirs': 'parc de loisirs',
  'Parc zoologique': 'zoo',
  Usine: 'usine',
  'Zone industrielle': 'zone industrielle',
  'Divers industriel': 'site industriel',
  // Storage Depot (AM010, PO_1242) : « Storage depot », sans le produit stocké.
  Dépôt: 'dépôt',
  'Divers commercial': 'zone commerciale',
  Marché: 'marché',
  'Parc des expositions': 'parc des expositions',
  Préfecture: 'préfecture',
  'Préfecture de région': 'préfecture de région',
  'Sous-préfecture': 'sous-préfecture',
  'Hôtel de département': 'hôtel du département',
  'Hôtel de région': 'hôtel de région',
  'Hôtel de collectivité': 'hôtel de collectivité',
  Gendarmerie: '',
  'Etablissement pénitentiaire': 'prison',
  'Vestige archéologique': 'site archéologique',
  // Établissements d'enseignement : Other Important Facility (AL010, PO_7222), « [featureFunction] ».
  // Le fanion P00016 (PO_0478) irait sur le bâtiment scolaire, que les tuiles ne désignent pas.
  'Enseignement primaire': 'école',
  Collège: 'collège',
  Lycée: 'lycée',
  'Enseignement supérieur': 'enseignement supérieur',
  Université: 'université',
  "Autre établissement d'enseignement": 'établissement scolaire',
  // Police Facility (PO_0732), Courthouse Facility (PO_7208), poste (PO_7222, postalActivities),
  // piscine (PO_7222, sportsCentre : le bassin est dessiné à part, PO_1177).
  Police: 'police',
  'Palais de justice': 'palais de justice',
  Poste: 'poste',
  Piscine: 'piscine',
};

/** Hippodromes et circuits (Racetrack AK130, PO_1167) : trait L00013 et « Racetrack ». */
export const RACETRACK_LABELS: Record<string, string> = {
  Hippodrome: 'hippodrome',
  'Sports mécaniques': 'circuit',
};

/** Surface au-delà de laquelle un espace vert public est un parc (AK120), et celle au-delà de laquelle il est écrit. */
export const PARK_MIN_AREA_M2 = 10_000;
export const PARK_LABEL_MIN_AREA_M2 = 40_000;

/**
 * Bâtiments remarquables écrits (bâtiment A00006 et écriture) : château (Castle, AL013, PO_1601,
 * « Castle ») et silo (Silo, AM020, PO_0109, « Silo »). Les centrales électriques sont dessinées
 * avec les objets de la BD TOPO (`bdtopo.ts`), qui distinguent leur source d'énergie.
 */
export const BUILDING_LABELS: Record<string, string> = {
  CHATEAU_SURF: 'château',
  SILO_SURF: 'silo',
};

/**
 * Stations de pompage du Plan IGN (Pumping Station AQ116, PO_1989) : carré plein de 0,8 mm
 * (P00006) et nature écrite. Les stations d'épuration et usines d'eau ponctuelles ne sont pas
 * reprises : leur emprise l'est déjà (zones d'activité), avec la même écriture.
 */
export const POINT_FACILITIES: Record<string, string> = {
  STATION_DE_POMPAGE: 'station de pompage',
  USINE_ELEVATRICE: 'station de pompage',
};

/** Styles géométriques (hors textes) d'un objet, ou `null` s'il n'est pas représenté. */
function geometryStyles(
  ctx: Ctx,
  layer: string,
  symbo: string,
  nature: string,
  geomType: string,
): Style[] | null {
  const s = ctx.s;
  const isLine = geomType === 'LineString' || geomType === 'MultiLineString';
  const isArea = geomType === 'Polygon' || geomType === 'MultiPolygon';
  switch (layer) {
    case 'bati_zone_surf':
      return isArea ? [area(DTM50.brown21, Z.builtUp, s <= 400_000 ? outline(ctx, DTM50.black, 0.1) : undefined)] : null;

    case 'ocs_vegetation_surf': {
      if (!isArea) return null;
      const detail = s <= 150_000;
      const forest = (pattern: PatternName | null): Style[] => {
        const out = [area(DTM50.green31, Z.vegetation)];
        if (pattern && detail) out.push(patternArea(ctx, pattern, Z.vegetationPattern));
        return out;
      };
      switch (symbo) {
        case 'ZONE_FORET_FERMEE_FEUIL':
        case 'ZONE_PEUPLERAIE':
          return forest('deciduous');
        case 'ZONE_FORET_FERMEE_CONI':
          return forest('evergreen');
        case 'ZONE_FORET_FERMEE_MIXTE':
          return forest('mixed');
        case 'ZONE_BOISEE':
          return forest(null);
        case 'ZONE_FORET_OUVERTE':
          return detail ? [patternArea(ctx, 'scattered', Z.vegetationPattern)] : null;
        case 'ZONE_LANDE_LIGNEUSE':
          return detail ? [patternArea(ctx, 'scrub', Z.vegetationPattern)] : null;
        case 'ZONE_VIGNE':
          return detail ? [patternArea(ctx, 'vineyard', Z.vegetationPattern)] : null;
        case 'ZONE_VERGER':
          return detail ? [patternArea(ctx, 'orchard', Z.vegetationPattern)] : null;
        case 'ZONE_CANNE_BANANE':
          return detail ? [patternArea(ctx, 'cane', Z.vegetationPattern)] : null;
        case 'ZONE_MARAIS':
        case 'ZONE_MANGROVE':
          return detail ? [patternArea(ctx, 'marsh', Z.vegetationPattern)] : null;
        case 'ZONE_MARAIS_SALANT':
          return detail ? [area(getPattern('salt', ctx.pr, ctx.k), Z.vegetationPattern, outline(ctx, DTM50.cyan, 0.2))] : null;
        default:
          return null;
      }
    }

    case 'ocs_nature_sol_surf':
    case 'oro_relief': {
      if (!isArea || s > 400_000) return null;
      switch (symbo) {
        case 'ZONE_ROCHEUSE':
        case 'ZONE_ROCHER_HYDRO':
          return [
            new Style({ zIndex: Z.soil, stroke: outline(ctx, DTM50.brown, 0.2) }),
            marks(ctx, { kind: 'outward', color: DTM50.brown, spacing: 1.5, length: 1.0, lw: 0.2 }, Z.soil),
          ];
        case 'ZONE_SABLE_SEC':
          return [patternArea(ctx, 'sand', Z.soil)];
        case 'ZONE_SABLE_HUMIDE':
        case 'FOND_CUVETTE_HUMIDE':
          return [patternArea(ctx, 'inundation', Z.soil)];
        case 'GRAVIERS_GALETS_SEC':
        case 'GRAVIERS_GALETS_HUM':
          return [patternArea(ctx, 'gravel', Z.soil)];
        case 'ZONE_GLACIER':
        case 'GLACIER':
          return [area(getPattern('glacier', ctx.pr, ctx.k), Z.soil, outline(ctx, DTM50.cyan, 0.2, [2.0, 0.5]))];
        default:
          return null;
      }
    }

    case 'hydro_surf': {
      if (!isArea) return null;
      switch (symbo) {
        case 'SURFACE_D_EAU':
        case 'BASSIN':
          return [area(DTM50.cyan31, Z.water, outline(ctx, DTM50.cyan, 0.2))];
        case 'SURFACE_D_EAU_TEMP':
          return [area(getPattern('dryWater', ctx.pr, ctx.k), Z.water, outline(ctx, DTM50.cyan, 0.2, [2.0, 0.5]))];
        case 'ZONE_MARINE':
          return [area(DTM50.cyan31, Z.sea)];
        case 'ZONE_D_ESTRAN':
          // PO_1764 : trame noire à 12 % (A00048) sur l'eau de marée (A00007), qu'elle ne doit pas
          // masquer. Les points du pourtour suivent la laisse de basse mer (`hydro_laisse`).
          return [area(DTM50.foreshore, Z.sea + 0.5)];
        case 'ZONE_MARAIS':
          return s <= 150_000 ? [patternArea(ctx, 'marsh', Z.water)] : null;
        default:
          return null;
      }
    }

    case 'hydro_laisse':
      if (!isLine) return null;
      // Trait de côte (Land Water Boundary BA010, PO_1763) : L00015.
      if (symbo === 'LAISSE_HAUTES_MERS') return [line(ctx, DTM50.cyan, 0.2, Z.coast)];
      // Pourtour de l'estran (PO_1764) : P00047, points de 0,25 mm tous les 0,8 mm.
      if (symbo === 'LAISSE_BASSES_MERS') {
        return s <= 150_000 ? [marks(ctx, { kind: 'dot', color: DTM50.black, spacing: 0.8, length: 0.25, lw: 0.1 }, Z.sea + 0.6)] : null;
      }
      return null;

    case 'oro_courbe': {
      if (!isLine) return null;
      const glacier = symbo.includes('GLACIER');
      const color = glacier ? DTM50.cyan : DTM50.brown;
      if (symbo.includes('BATHYMETRIQUE')) return s <= 150_000 ? [line(ctx, DTM50.cyan, 0.1, Z.contour)] : null;
      if (symbo.includes('MAITRESSE')) return s <= 250_000 ? [line(ctx, color, 0.2, Z.contour + 0.1)] : null;
      if (symbo.includes('NORMALE')) return s <= 80_000 ? [line(ctx, color, 0.1, Z.contour)] : null;
      if (symbo.includes('INTERCAL')) return s <= 30_000 ? [line(ctx, color, 0.1, Z.contour, [3.0, 0.5])] : null;
      return null;
    }

    case 'oro_lin':
      // Levée de terre : remblai sans voie (PO_1775), P00067 de 0,8 mm tous les 1,5 mm.
      if (symbo === 'LEVEE') {
        return s <= 75_000
          ? [
              line(ctx, DTM50.brown, 0.15, Z.talus),
              marks(ctx, { kind: 'tick', color: DTM50.brown, spacing: 1.5, offset: 0.75, length: 0.8, lw: 0.15 }, Z.talus),
            ]
          : null;
      }
      if (symbo !== 'TALUS' || s > 60_000) return null;
      return [
        line(ctx, DTM50.brown, 0.15, Z.talus),
        marks(ctx, { kind: 'oneSide', color: DTM50.brown, spacing: 1.0, length: 0.5, lw: 0.15 }, Z.talus),
      ];

    case 'hydro_reseau':
    case 'hydro_reseau_sup': {
      if (!isLine) return null;
      switch (symbo.replace(/_SUP$/, '')) {
        case 'COURS_D_EAU':
          return s <= 400_000 ? [line(ctx, DTM50.cyan, 0.2, Z.hydro, undefined, 'round')] : null;
        case 'COURS_D_EAU_MOY':
          return s <= 1_500_000 ? [line(ctx, DTM50.cyan, 0.3, Z.hydro + 0.1, undefined, 'round')] : null;
        case 'COURS_D_EAU_LAR':
          return [line(ctx, DTM50.cyan, 0.4, Z.hydro + 0.2, undefined, 'round')];
        case 'COURS_D_EAU_TEMP':
        case 'COURS_D_EAU_TEMP_MOY':
          return s <= 150_000 ? [line(ctx, DTM50.cyan, 0.2, Z.hydro, [2.0, 0.5])] : null;
        case 'CANAL':
          return s <= 1_500_000 ? [line(ctx, DTM50.cyan, 0.4, Z.hydro + 0.2)] : null;
        case 'AQUEDUC_AU_SOL':
        case 'AQUEDUC':
          return s <= 150_000 ? [line(ctx, DTM50.cyan, 0.3, Z.hydro)] : null;
        default:
          return null;
      }
    }

    case 'hydro_reseau_sou':
      if (!isLine || s > 150_000) return null;
      return [line(ctx, DTM50.cyan, symbo === 'AQUEDUC_SOU' ? 0.3 : 0.2, Z.hydro, [1.0, 0.5])];

    case 'routier_route':
    case 'routier_route_sou':
    case 'routier_route_sup': {
      if (!isLine) return null;
      const { base, level } = splitLevel(symbo);
      const rc = roadClass(base);
      if (!rc || s > rc.def.maxScale) return null;
      return withTunnelMouths(ctx, roadStyles(ctx, rc.def, rc.constr, level), level);
    }

    case 'routier_chemin':
    case 'routier_chemin_sou':
    case 'routier_chemin_sup': {
      if (!isLine || s > 110_000) return null;
      const { base, level } = splitLevel(symbo);
      return withTunnelMouths(ctx, pathStyles(ctx, base, level), level);
    }

    case 'routier_liaison':
      if (!isLine) return null;
      if (symbo === 'PONT_LIN' || symbo === 'PONT_MOBILE_LIN') return s <= 150_000 ? bridgeStyles(ctx, 0.3) : null;
      // Passerelle (PO_7024, SO_0070) : trait L00011, un « V » P00105 ouvert vers l'extérieur à chaque bout.
      if (symbo === 'PONT_PASSERELLE') {
        return s <= 60_000
          ? [
              line(ctx, DTM50.black, 0.3, Z.bridge),
              marks(ctx, { kind: 'footbridgeEnds', color: DTM50.black, spacing: 1, length: 0.8, lw: 0.15 }, Z.bridge + 0.1),
            ]
          : null;
      }
      if (symbo.startsWith('BAC') || symbo === 'LIAISON_MARITIME') {
        return s <= 400_000 ? [line(ctx, DTM50.black, 0.2, Z.network, [1.0, 0.5])] : null;
      }
      // Gué (PO_2133) : pas de symbole, écriture LO_0376 « Ford » (« gué »), caractéristique 5.
      if (symbo === 'GUE_ROUTE' || symbo === 'GUE_CHEMIN') return s <= 75_000 ? [descriptiveLabel(ctx, 'gué')] : null;
      return null;

    case 'ferre':
    case 'ferre_sou':
    case 'ferre_sup': {
      if (!isLine) return null;
      const { base, level } = splitLevel(symbo);
      if (s > railMaxScale(base)) return null;
      return withTunnelMouths(ctx, railStyles(ctx, base, level), level);
    }

    case 'bati_surf': {
      if (!isArea) return null;
      if (BLACK_BUILDINGS.has(symbo)) {
        if (s > 110_000) return null;
        const out = [area(DTM50.black, Z.building)];
        // PO_7174, PO_7176, PO_7276 : croix, croissant ou « T » sur le bord nord ; PO_0985 : monument P00136.
        const worship = WORSHIP_SYMBOLS[symbo];
        if (worship && s <= 75_000) out.push(northPicto(ctx, worship.edge));
        if (symbo === 'MONUMENT_SURF' && s <= 60_000) out.push(picto(ctx, 'monument', Z.point, true));
        if (symbo in BUILDING_LABELS && s <= 60_000) out.push(descriptiveLabel(ctx, BUILDING_LABELS[symbo]));
        return out;
      }
      if (s > 150_000) return null;
      // PO_0116 : trame Vert 362 à 42 % (A00059), hachures croisées A00124, contour noir L00007.
      if (symbo === 'SERRE_SURF') {
        return [
          area(DTM50.green42, Z.areaFeature),
          area(getPattern('greenhouse', ctx.pr, ctx.k), Z.areaFeature, outline(ctx, DTM50.black, 0.1)),
        ];
      }
      if (symbo.startsWith('CIMETIERE') || symbo === 'NECROPOLE_NATIONALE') {
        // PO_0209 : contour tireté L00210, croix P00253 au centre ; cimetière juif (PO_0211, « T »
        // P00255) ou musulman (PO_0210, croissant P00254) quand son nom le dit.
        const sym = nature === 'jewish' ? 'cemeteryT' : nature === 'islamic' ? 'cemeteryCrescent' : 'cemeteryCross';
        return [
          new Style({ zIndex: Z.areaFeature, stroke: outline(ctx, DTM50.black, 0.1, [1.0, 0.5]) }),
          picto(ctx, sym, Z.point, true),
        ];
      }
      if (symbo === 'RESERVOIR_EAU_SURF') return [area(DTM50.cyan31, Z.water, outline(ctx, DTM50.cyan, 0.2))];
      if (symbo === 'FORTIF_SURF') {
        // PO_0884 : contour L00009 (noir 0,2 mm) et bâtiment fortifié P00108 au centre.
        return s <= 110_000 ? [new Style({ zIndex: Z.building, stroke: outline(ctx, DTM50.black, 0.2) }), picto(ctx, 'fortified', Z.point, true)] : null;
      }
      if (symbo === 'ARENE_THEATRE') {
        // PO_2671 : contour L00009 (noir 0,2 mm), « Amphitheatre ».
        if (s > 110_000) return null;
        const out = [new Style({ zIndex: Z.building, stroke: outline(ctx, DTM50.black, 0.2) })];
        if (s <= 60_000) out.push(areaLabel(ctx, 'amphithéâtre'));
        return out;
      }
      if (symbo === 'NATATION_SURF') {
        // Swimming Pool (AK170, PO_1177) : contour L00007 (noir 0,1 mm), fond A00007 (Cyan 31 %).
        return [area(DTM50.cyan31, Z.areaFeature, outline(ctx, DTM50.black, 0.1))];
      }
      if (symbo === 'POSTE_ELEC_SURF') return [new Style({ zIndex: Z.outline, stroke: outline(ctx, DTM50.black, 0.1, [1.0, 0.5]) })];
      if (SPORTS.has(symbo)) {
        // PO_1175 : trame Vert 362 à 12 %, contour vert, « S » centré (texte 115).
        const out = [area(DTM50.green12, Z.areaFeature, outline(ctx, DTM50.green362, 0.15))];
        if (s <= 60_000) {
          out.push(
            new Style({
              zIndex: Z.point,
              text: new Text({ text: 'S', font: `400 ${(pt(8) * ctx.k).toFixed(2)}px ${FONT_FAMILY}`, fill: new Fill({ color: DTM50.green355 }) }),
            }),
          );
        }
        return out;
      }
      // Pistes en dur ou en herbe : même aplat A00002 (PO_0054, PO_0055). La trame à 42 % est
      // celle d'une piste hors service.
      if (symbo === 'PISTE_DUR' || symbo === 'PISTE_HERBE') return [area(DTM50.blue072, Z.runway)];
      // Pêcherie en surface : contour L00013 et écriture, comme la pêcherie linéaire (PO_1686).
      if (symbo === 'PECHERIE_SURF') {
        return s <= 60_000
          ? [new Style({ zIndex: Z.network, stroke: outline(ctx, DTM50.black, 0.4) }), descriptiveLabel(ctx, 'pêcherie')]
          : null;
      }
      if (symbo === 'ECLUSE_SURF') return [new Style({ zIndex: Z.outline, stroke: outline(ctx, DTM50.black, 0.25) })];
      return null;
    }

    case 'bati_zai': {
      if (!isArea || s > 60_000) return null;
      const dashed = (pattern: number[], w = 0.1) =>
        [new Style({ zIndex: Z.outline, stroke: outline(ctx, DTM50.black, w, pattern) })];
      if (nature === 'Caserne') {
        return [
          line(ctx, DTM50.black42, 1.0, Z.band),
          ...dashed([3.0, 2.0], 0.15),
          gapDots(ctx, DTM50.black, 3.0, 2.0, 0.25, Z.outline),
        ];
      }
      if (nature === 'Parking') {
        // PO_9120 : contour tireté et « P » centré.
        return [
          ...dashed([1.0, 0.5]),
          new Style({
            zIndex: Z.point,
            text: new Text({ text: 'P', font: `700 ${(pt(8) * ctx.k).toFixed(2)}px ${FONT_FAMILY}`, fill: new Fill({ color: DTM50.black }) }),
          }),
        ];
      }
      if (nature === 'Carrière') return [...dashed([1.0, 0.5]), picto(ctx, 'mine', Z.point, true)];
      if (nature in FACILITY_LABELS) {
        const label = FACILITY_LABELS[nature];
        return label ? [...dashed([1.0, 0.5]), areaLabel(ctx, label)] : dashed([1.0, 0.5]);
      }
      if (nature === 'Camping') {
        // PO_7031 : contour L00210, tente P00005 au centre et « Campsite ».
        const tent = picto(ctx, 'tent', Z.point, true);
        const label = descriptiveLabel(ctx, 'camping');
        label.setGeometry(interiorPoint);
        return [...dashed([1.0, 0.5]), tent, label];
      }
      if (nature in RACETRACK_LABELS) {
        return [new Style({ zIndex: Z.outline, stroke: outline(ctx, DTM50.black, 0.4) }), areaLabel(ctx, RACETRACK_LABELS[nature])];
      }
      if (nature.startsWith('Espace public Vert#')) {
        // Park (AK120, PO_7085) : contour L00368 (Vert 362, tireté 1,0/0,5 mm), fond A00101 (Vert 362 à 12 %).
        const size = nature.slice('Espace public Vert#'.length);
        if (size === 'small') return null;
        const out = [area(DTM50.green12, Z.areaFeature, outline(ctx, DTM50.green362, 0.15, [1.0, 0.5]))];
        if (size === 'large') out.push(areaLabel(ctx, 'parc'));
        return out;
      }
      if (['Aérodrome', 'Aéroport'].includes(nature)) return dashed([1.0, 0.5]);
      if (['Stade', 'Golf'].includes(nature)) {
        return [area(DTM50.green12, Z.areaFeature, outline(ctx, DTM50.green362, 0.15))];
      }
      return null;
    }

    case 'bati_lin': {
      if (!isLine) return null;
      switch (symbo) {
        // Mur de soutènement : pas d'objet propre au catalogue, représenté en mur (PO_0904).
        case 'MUR':
        case 'MUR_SOUTENEMENT':
          return s <= 60_000
            ? [
                line(ctx, DTM50.black, 0.15, Z.network),
                marks(ctx, { kind: 'block', color: DTM50.black, spacing: 2.0, offset: 1.0, length: 0.45, lw: 0.35 }, Z.network),
              ]
            : null;
        case 'LIGNE_ELECTRIQUE':
          return s <= 150_000
            ? [
                line(ctx, DTM50.blue072, 0.4, Z.network + 0.5),
                marks(ctx, { kind: 'image', picto: 'pylon', color: DTM50.blue072, spacing: 20, offset: 10, length: 0, lw: 0 }, Z.network + 0.6),
              ]
            : null;
        case 'CABLE':
        case 'REMONTEE_MEC':
          // Cableway de moins de 46 m (PO_0908, SO_0189) : tireté L00032, nature écrite le long du
          // trait (voir `cableLabel`). Le trait bleu L00006 est réservé aux obstacles (46 m et plus),
          // et le Plan IGN ne donne pas la hauteur du câble.
          return s <= 150_000 ? [line(ctx, DTM50.black, 0.2, Z.network + 0.5, [2.0, 0.5])] : null;
        case 'HYDROCARBURES':
        case 'CONDUITE_MATIERES_P':
          return s <= 150_000
            ? [
                line(ctx, DTM50.black, 0.2, Z.network),
                marks(ctx, { kind: 'dot', color: DTM50.black, spacing: 10, offset: 0.5, length: 0.7, lw: 0.1 }, Z.network),
              ]
            : null;
        case 'DIGUE':
          return s <= 75_000
            ? [
                line(ctx, DTM50.brown, 0.15, Z.talus),
                marks(ctx, { kind: 'tick', color: DTM50.brown, spacing: 1.5, offset: 0.75, length: 0.8, lw: 0.15 }, Z.talus),
              ]
            : null;
        case 'QUAI':
          return s <= 150_000 ? [line(ctx, DTM50.black, 0.2, Z.network)] : null;
        // Pêcherie (Fish Weir, PO_1686) : L00013, trait noir de 0,4 mm ; écriture LO_0365.
        case 'PECHERIE_LIN':
          return s <= 60_000 ? [line(ctx, DTM50.black, 0.4, Z.network), descriptiveLabel(ctx, 'pêcherie')] : null;
        case 'BARRAGE_LIN':
          return s <= 400_000 ? [line(ctx, DTM50.black, 0.4, Z.network)] : null;
        case 'RUINE_LIN':
          return s <= 60_000 ? [line(ctx, DTM50.black, 0.1, Z.network, [1.0, 0.5])] : null;
        case 'FORTIF_LIN':
          return s <= 110_000 ? [line(ctx, DTM50.black, 0.4, Z.network)] : null;
        case 'PISTE_AERO_LIN':
          return s <= 400_000 ? [line(ctx, DTM50.blue072, 0.4, Z.runway)] : null;
        default:
          return null;
      }
    }

    case 'limite_lin': {
      if (!isLine) return null;
      switch (symbo) {
        case 'LIM_ETAT':
        case 'LIM_ETAT_ETRANGER':
          return [
            line(ctx, DTM50.brown54, 2.0, Z.band),
            line(ctx, DTM50.black, 0.5, Z.boundary + 1, [7.0, 1.0, 2.0, 1.0, 2.0, 1.0]),
          ];
        case 'LIM_REGION':
          // PO_0181 : tirets de 7 mm, point de 0,4 mm au milieu de chaque intervalle (1,5 mm de
          // part et d'autre), bande Brun 1815 à 42 % de 1 mm.
          if (s > 2_000_000) return null;
          return [
            line(ctx, DTM50.brown42, 1.0, Z.band),
            line(ctx, DTM50.black, 0.3, Z.boundary + 0.5, [7.0, 3.4]),
            gapDots(ctx, DTM50.black, 7.0, 3.4, 0.4, Z.boundary + 0.5),
          ];
        case 'LIM_DEPARTEMENT':
          // Le Plan IGN type chaque tronçon d'après la plus haute limite qu'il porte : une limite
          // de département qui suit une limite de région est déjà en LIM_REGION (SPO_017).
          return s <= 1_000_000 ? secondOrderBoundary(ctx, Z.boundary + 0.4) : null;
        case 'LIM_PARC_NATUREL':
        case 'LIM_PARC_NATUREL_ILE':
        case 'LIM_PARC_NATUREL_MARIN':
        case 'LIM_RESERVE_NATURELLE':
        case 'LIM_ZONE_NATURELLE':
        case 'LIM_ZONE_NATURELLE_ILE':
          // PO_0185 : même tireté pointé que la limite administrative, bande verte.
          return s <= 400_000
            ? [
                line(ctx, DTM50.green42, 2.0, Z.band),
                line(ctx, DTM50.black, 0.3, Z.boundary, [7.0, 3.4]),
                gapDots(ctx, DTM50.black, 7.0, 3.4, 0.4, Z.boundary),
              ]
            : null;
        case 'LIM_ENCEINTE_MILITAIRE':
        case 'LIM_ENCEINTE_MILI':
        case 'LIM_CHAMP_TIR':
        case 'LIM_ZONE_REGLEMENTEE':
          // PO_1611 : tirets de 3 mm, point de 0,25 mm dans chaque intervalle, bande noire à 42 %.
          return s <= 400_000
            ? [
                line(ctx, DTM50.black42, 1.0, Z.band),
                line(ctx, DTM50.black, 0.15, Z.boundary, [3.0, 2.0]),
                gapDots(ctx, DTM50.black, 3.0, 2.0, 0.25, Z.boundary),
              ]
            : null;
        case 'LIM_COTE':
          return [line(ctx, DTM50.cyan, 0.2, Z.coast)];
        case 'CLOTURE':
          return s <= 40_000
            ? [
                line(ctx, DTM50.black, 0.15, Z.network, [3.0, 1.0]),
                marks(ctx, { kind: 'cross', color: DTM50.black, spacing: 4.0, offset: 3.5, length: 1.0, lw: 0.15 }, Z.network),
              ]
            : null;
        // LAYON : Cleared Way (EC040), que le catalogue ne représente pas (« NO SYMBOL »).
        default:
          return null;
      }
    }

    case 'bati_ponc':
    case 'hydro_ponc':
    case 'routier_ponc': {
      if (symbo in POINT_FACILITIES) {
        return s <= 60_000 ? [picto(ctx, 'building08'), descriptiveLabel(ctx, POINT_FACILITIES[symbo])] : null;
      }
      // Silo en point (PO_0112) : objet localisé P00010 et « Silo ».
      if (symbo === 'SILO_PONC') {
        if (s > 110_000) return null;
        return s <= 60_000 ? [picto(ctx, 'located'), descriptiveLabel(ctx, 'silo')] : [picto(ctx, 'located')];
      }
      const def = POINT_PICTOS[symbo];
      if (!def || s > def.maxScale) return null;
      return [picto(ctx, def.picto)];
    }

    default:
      return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Écritures (annexe D) : corps en points, couleurs « lecture en lumière rouge »
// ---------------------------------------------------------------------------------------------

interface LabelDef {
  size: number;
  color: string;
  upper?: boolean;
  weight?: number;
  /** Italique (annexe D : noms d'eau, cotes de courbes…). */
  italic?: boolean;
  maxScale: number;
  minScale?: number;
  placement?: 'point' | 'line';
  /** Halo plus large (cotes de courbes : masque de 0,5 mm). */
  wideHalo?: boolean;
  /** Cartouche de numéro de route. */
  marker?: RouteMarkerKind;
  /** Priorité au dégroupage (zIndex du style), voir `LABEL_Z`. */
  z?: number;
}

/**
 * Priorités des écritures quand elles se chevauchent (OpenLayers garde l'écriture de plus fort
 * zIndex). Catalogue de représentation § 3.5 : la préséance se juge d'après la lisibilité et
 * l'ordre d'importance ; § 3.1.4 : dans les régions tempérées très peuplées, les lieux habités
 * passent en premier. Les villes et villages (communes, chefs-lieux) l'emportent donc sur les
 * cartouches de route et sur les hameaux, et les hameaux sur les autres noms. Sans cela, toutes
 * les écritures étant au même rang, l'ordre des objets dans la tuile décidait : un hameau ou
 * un numéro de route pouvait masquer le nom du bourg.
 */
export const LABEL_Z = {
  contour: Z.point + 0.5,
  /** Points cotés : cèdent la place aux noms (§ 2.4.4.5 : jamais au hasard d'une pente). */
  spot: Z.point + 0.8,
  other: Z.point + 1,
  /** Noms des cours d'eau et plans d'eau (le réseau hydrographique doit rester nommé). */
  water: Z.point + 1.2,
  /** Écarts et fermes (6 pt). */
  farm: Z.point + 1.4,
  hamlet: Z.point + 1.5,
  /**
   * Cours d'eau et plans d'eau importants : devant les hameaux. Le catalogue (§ 3.1.4) fait
   * passer les lieux habités d'abord, mais dans un bocage aux hameaux serrés les rivières et
   * étangs principaux n'auraient sinon jamais de nom ; villes et villages restent devant.
   */
  majorWater: Z.point + 1.7,
  routeMarker: Z.point + 2,
  /** Communes, du rang 5 (village) au rang 1 (grande ville) : `town - rang / 10`. */
  town: Z.point + 4,
} as const;
const townZ = (rank: number) => LABEL_Z.town - rank / 10;
/** Écriture d'une ville ou d'un village (rôle `townLabels`). */
const isTownLabel = (def: LabelDef) => (def.z ?? 0) >= townZ(5);

const LOCALITY: Record<string, LabelDef> = {};
const defLoc = (keys: string[], def: LabelDef) => keys.forEach((k) => (LOCALITY[k] = def));
defLoc(['TYPO_A_1', 'BAT_COMMUNE_1', 'BAT_COMMUNE_1_T', 'commune 1'], { size: 14, color: DTM50.black, upper: true, weight: 700, maxScale: 6_000_000, z: townZ(1) });
defLoc(['TYPO_A_2', 'BAT_COMMUNE_2', 'BAT_COMMUNE_2_T', 'BAT_COMMUNE-2', 'commune 2'], { size: 10, color: DTM50.black, upper: true, weight: 700, maxScale: 2_500_000, z: townZ(2) });
defLoc(['TYPO_A_3', 'BAT_COMMUNE_3', 'BAT_COMMUNE_3_T', 'commune 3'], { size: 10, color: DTM50.black, weight: 700, maxScale: 1_000_000, z: townZ(3) });
defLoc(['TYPO_A_4', 'BAT_COMMUNE_4', 'BAT_COMMUNE_4_T'], { size: 10, color: DTM50.black, maxScale: 400_000, z: townZ(4) });
defLoc(
  [
    'TYPO_A_5',
    'TYPO_A_6',
    'BAT_COMMUNE_5',
    'BAT_COMMUNE_5_T',
    'BAT_CHEF_LIEU_COM',
    'BAT_CHEF_LIEU_COM_T',
    'BAT_CHEF_LIEU_COM-T',
    'BAT_ANCIENNE_COM',
    'BAT_ANCIENNE_COM_T',
    'BAT_COMMUNE_ASSOCIEE',
    'BAT_COMMUNE_ASSOCIEE_T',
    'Commune très petite',
  ],
  { size: 8, color: DTM50.black, maxScale: 150_000, z: townZ(5) },
);
// Hameaux : petits lieux habités figurés par des bâtiments, écrits dans le style du 5e rang
// (PC § 3.6.2 : « Built-Up Area 5th class » pour les petits villages en bâtiments isolés).
defLoc(['TYPO_A_7', 'TYPO_A_8', 'BAT_HAMEAU', 'BAT_HAMEAU_T'], {
  size: 8,
  color: DTM50.black,
  maxScale: 75_000,
  z: LABEL_Z.hamlet,
});
// Écarts et fermes (lieux-dits habités des plus bas niveaux de l'IGN) : caractéristique 113,
// 6 pt maigre, casse normale (PC § 3.6.3.1).
defLoc(['TYPO_A_9', 'TYPO_A_10', 'TYPO_E_GE'], {
  size: 6,
  color: DTM50.black,
  weight: 300,
  maxScale: 75_000,
  z: LABEL_Z.farm,
});

/** Styles des noms de villes du 1er au 5e rang (annexe D, caractéristiques 47 à 50 et 42). */
const TOWN_BY_RANK: LabelDef[] = ['TYPO_A_1', 'TYPO_A_2', 'TYPO_A_3', 'TYPO_A_4', 'TYPO_A_5'].map((k) => LOCALITY[k]);

const WATER = DTM50.dkBlue662;
const HYDRO_LINE: Record<string, LabelDef> = {};
const defHl = (keys: string[], def: LabelDef) => keys.forEach((k) => (HYDRO_LINE[k] = def));
defHl(['OCEAN_MER'], { size: 14, color: WATER, italic: true, upper: true, maxScale: 6_000_000, placement: 'line' });
defHl(['HYD-LIN-1', 'HYD_LIN_1', 'TYPO_D_1', 'TYPO_D_2', 'TYPO_D_LIN_1', 'TYPO_D_3_T', 'TYPO_D_4_T'], { size: 9, color: WATER, italic: true, maxScale: 2_000_000, placement: 'line' });
defHl(['HYD_SURF_1', 'HYD_SURF_1_T'], { size: 10, color: WATER, italic: true, upper: true, maxScale: 2_000_000, placement: 'line' });
defHl(['HYD_LIN_2', 'TYPO_D_4', 'TYPO_D_LIN_2'], { size: 8, color: WATER, italic: true, maxScale: 600_000, placement: 'line' });
defHl(['HYD_SURF_2', 'HYD_SURF_2_T'], { size: 9, color: WATER, italic: true, upper: true, maxScale: 600_000, placement: 'line' });
defHl(['HYD_LIN_3', 'HYD_LIN_4', 'HYD_LIN_5', 'TYPO_D_LIN_3', 'TYPO_D_LIN_4', 'TYPO_D_5', 'TYPO_D_7'], { size: 7, color: WATER, italic: true, maxScale: 150_000, placement: 'line' });
defHl(['HYD_SURF_3', 'HYD_SURF_3_T', 'HYD_SURF_4', 'HYD_SURF_4_T', 'HYD_SURF_5', 'HYD_SURF_5_T'], { size: 7, color: WATER, italic: true, upper: true, maxScale: 150_000, placement: 'line' });
// Caractéristique 58 (cours d'eau, ligne) : 7 à 9 pt.
defHl(['TYPO_D_6', 'TYPO_D_8', 'TYPO_D_9', 'TYPO_D_10'], { size: 7, color: WATER, italic: true, maxScale: 110_000, placement: 'line' });
defHl(['ORO_GLACIER_1', 'ORO_GLACIER_2'], { size: 8, color: WATER, italic: true, maxScale: 400_000, placement: 'line' });

const HYDRO_POINT: Record<string, LabelDef> = {};
const defHp = (keys: string[], def: LabelDef) => keys.forEach((k) => (HYDRO_POINT[k] = def));
defHp(['ocean', 'mer', 'grand', 'HYD_SURF_1', 'TYPO_D_1'], { size: 12, color: WATER, italic: true, upper: true, maxScale: 6_000_000 });
defHp(['moyen', 'HYD_SURF_2', 'TYPO_D_2'], { size: 10, color: WATER, italic: true, upper: true, maxScale: 2_000_000 });
defHp(['TYPO_D_3', 'TYPO_D_4'], { size: 9, color: WATER, italic: true, upper: true, maxScale: 600_000 });
defHp(['HYD_SURF_3', 'TYPO_D_5', 'TYPO_D_6', 'TYPO_D_7'], { size: 8, color: WATER, italic: true, upper: true, maxScale: 250_000 });
defHp(['HYD_SURF_4', 'HYD_SURF_4_T', 'HYD_SURF_5', 'HYD_SURF_5_T', 'SOURCE', 'TYPO_D_8'], { size: 7, color: WATER, italic: true, maxScale: 110_000 });
defHp(['TYPO_D_9', 'TYPO_D_10', 'TYPO_E_1_cyan'], { size: 6, color: WATER, italic: true, maxScale: 60_000 });
/** Canal en ligne : caractéristique 16 (6 pt, casse normale). */
const CANAL_NAME: LabelDef = { size: 6, color: WATER, italic: true, maxScale: 150_000, placement: 'line' };
defHp(['ORO_GLACIER_2'], { size: 8, color: WATER, italic: true, maxScale: 400_000 });

/**
 * Noms des objets d'eau ponctuels (sources, fontaines, cascades, petites mares), par `symbo` : 6 pt,
 * casse normale (caractéristique 16, italique ; fontaine : caractéristique 1, noir et romain),
 * à 0,5 mm à droite du symbole, pied de l'écriture sur son axe horizontal (LPO_036). Un nom n'est
 * écrit que si son symbole est dessiné. `half` : demi-largeur du symbole, en mm.
 */
const WATER_POINT_NAMES: Record<string, { def: LabelDef; half: number }> = {};
for (const [symbo, half] of [
  ['SOURCE', 0.4],
  ['SOURCE_CAPTEE', 0.4],
  ['RESURGENCE', 0.4],
  ['POINT_D_EAU', 0.4],
  ['CASCADE', 0.75],
  ['FONTAINE', 0.625],
  [SMALL_POND, 0.5],
] as const) {
  const style = symbo === 'FONTAINE' ? { color: DTM50.black } : { color: WATER, italic: true };
  WATER_POINT_NAMES[symbo] = { def: { size: 6, ...style, maxScale: POINT_PICTOS[symbo].maxScale }, half };
}

/** Noms du Plan IGN qui désignent une surface d'eau douce ou de marais, et une eau de marée. */
const WETLAND_NAMES = new Set(['MARAIS', 'TOURBIERE', 'PLAN_D_EAU']);
const TIDAL_NAMES = new Set(['BAIE', 'EMBOUCHURE', 'ESPACE_MARITIME']);

const ORO: Record<string, LabelDef> = {};
const defOro = (keys: string[], def: LabelDef) => keys.forEach((k) => (ORO[k] = def));
defOro(['ORO_RELIEF_1', 'ORO_RELIEF_1_T', 'TYPO_G_1', 'ORO_ILE_1'], { size: 16, color: DTM50.black, upper: true, maxScale: 3_000_000 });
defOro(['ORO_RELIEF_2', 'ORO_RELIEF_2_T', 'TYPO_G_2', 'TYPO_G_3'], { size: 12, color: DTM50.black, upper: true, maxScale: 1_000_000 });
defOro(['ORO_SOMMET_1', 'ORO_CAP_1', 'ORO_COL_1', 'ORO_ILE_2', 'TYPO_G_4', 'TYPO_G_5'], { size: 9, color: DTM50.black, maxScale: 300_000 });
defOro(
  [
    'ORO_RELIEF_3',
    'ORO_RELIEF_3_T',
    'ORO_RELIEF_4',
    'ORO_RELIEF_4_T',
    'ORO_SOMMET_2',
    'ORO_SOMMET_3',
    'ORO_CAP_2',
    'ORO_CAP_3',
    'ORO_COL_2',
    'ORO_GORGE_1',
    'ORO_GORGE-1',
    'ORO_GORGE_2',
    'GORGE',
    'GROTTE',
    'ORO_ILE_3',
    'TYPO_G_6',
    'TYPO_G_7',
    'TYPO_G_8',
    'TYPO_G_9',
  ],
  { size: 7, color: DTM50.black, maxScale: 110_000 },
);
defOro(['ORO_COURBE', 'ORO_COURBE_ROCHER'], { size: 7, color: DTM50.brown, italic: true, maxScale: 80_000, wideHalo: true });
defOro(['ORO_COURBE_GLACIER'], { size: 7, color: WATER, italic: true, maxScale: 80_000, wideHalo: true });
for (const k of ['Basin', 'Depression', 'Desert', 'Geoarea', 'Gorge', 'Island', 'Island group', 'Isthmus', 'Lake', 'Lowland', 'Pen/cape', 'Plain', 'Plateau', 'Range/mtn', 'Tundra', 'Valley']) {
  ORO[k] = { size: 10, color: DTM50.black, upper: true, maxScale: 12_000_000, minScale: 1_000_000 };
}

/**
 * Échelle au-delà de laquelle (en zoomant) reviennent les noms écartés à l'échelle de la feuille :
 * hameaux et fermes trop serrés, lieux-dits non habités, sources et fontaines en zone bâtie.
 */
const THINNED_NAMES_MAX_SCALE = 40_000;

const OCS: Record<string, LabelDef> = {};
const defOcs = (keys: string[], def: LabelDef) => keys.forEach((k) => (OCS[k] = def));
defOcs(['OCS_FORET_1'], { size: 12, color: DTM50.black, maxScale: 1_000_000 });
defOcs(['OCS_FORET_2', 'TYPO_F_2', 'TYPO_F_3'], { size: 10, color: DTM50.black, maxScale: 400_000 });
defOcs(['TYPO_F_4', 'TYPO_F_5'], { size: 9, color: DTM50.black, maxScale: 250_000 });
defOcs(['OCS_FORET_3', 'TYPO_F_6', 'TYPO_F_7', 'TYPO_F_8'], { size: 8, color: DTM50.black, maxScale: 110_000 });
defOcs(['TYPO_F_9', 'TYPO_F_10'], { size: 7, color: DTM50.black, maxScale: 60_000 });
defOcs(['TYPO_B_4', 'TYPO_B_5'], { size: 8, color: DTM50.black, upper: true, weight: 300, maxScale: 150_000 });
// Lieux-dits non habités : noms de localité (§ 3.15.2), écrits seulement si le projet le
// demande. Ils n'apparaissent qu'en zoomant au-delà de l'échelle de la feuille.
defOcs(['TYPO_B_7', 'TYPO_B_8', 'TYPO_B_9'], { size: 7, color: DTM50.black, upper: true, weight: 300, maxScale: THINNED_NAMES_MAX_SCALE });
defOcs(['TYPO_B_10', 'TYPO_B_11'], { size: 6, color: DTM50.black, upper: true, weight: 300, maxScale: 40_000 });

const ROUTE_NUMBER: Record<string, LabelDef> = {
  // Texte 1 de l'annexe D (6 pt) pour les trois cartouches (PO_1641 à PO_1643).
  Autoroute: { size: 6, color: DTM50.black, maxScale: 2_000_000, marker: 'motorway' },
  Nationale: { size: 6, color: DTM50.black, maxScale: 1_000_000, marker: 'national' },
  Départementale: { size: 6, color: DTM50.black, maxScale: 150_000, marker: 'local' },
};

function labelDef(layer: string, typo: string, symbo: string): LabelDef | null {
  switch (layer) {
    case 'toponyme_localite_ponc':
      if (typo === 'TYPO_E_GE' && symbo !== 'LIEU-DIT-HABITE') return null;
      return LOCALITY[typo] ?? null;
    case 'toponyme_hydro_lin':
      return HYDRO_LINE[typo] ?? null;
    case WATER_LINE_NAME_LAYER:
      return symbo === 'CANAL' ? CANAL_NAME : (HYDRO_LINE[typo] ?? HYDRO_LINE.TYPO_D_8);
    case WATER_AREA_NAME_LAYER:
      return waterAreaDef(typo);
    case 'toponyme_hydro_ponc': {
      // Point d'eau nommé : son symbole est dessiné, son nom aussi, quelle que soit sa classe IGN.
      const point = WATER_POINT_NAMES[symbo]?.def;
      if (point) return point;
      const def = HYDRO_POINT[typo];
      if (!def) return null;
      // Marais (PO_2429) et plan d'eau : caractéristique 37 (capitales, 7 pt au moins) ; eau de marée
      // (PO_1711) : caractéristique 59 (capitales, 8 pt au moins).
      if (WETLAND_NAMES.has(symbo)) return { ...def, size: Math.max(7, def.size), upper: true };
      if (TIDAL_NAMES.has(symbo)) return { ...def, size: Math.max(8, def.size), upper: true };
      return def;
    }
    case 'toponyme_oro_ponc':
      return ORO[typo] ?? null;
    case 'toponyme_oro_lin': {
      const d = ORO[typo];
      return d ? { ...d, placement: 'line' } : null;
    }
    case 'toponyme_ocs_ponc':
      return OCS[typo] ?? null;
    case 'toponyme_ocs_lin': {
      const d = OCS[typo];
      return d ? { ...d, placement: 'line' } : null;
    }
    case 'toponyme_routier_numero_lin':
      return ROUTE_NUMBER[typo] ?? null;
    case 'toponyme_limite_ponc':
      if (typo.startsWith('LIM_MILI_')) {
        const n = Number(typo.slice(-1));
        return { size: n <= 1 ? 10 : n === 2 ? 8 : 7, color: DTM50.black, upper: true, maxScale: 400_000 };
      }
      return { size: 7, color: DTM50.green355, maxScale: 400_000 };
    case 'toponyme_bati_ponc':
      if (/^AER(OPORT|ODROME)/.test(typo) || symbo === 'AEROPORT' || symbo === 'AERODROME') {
        return { size: 7, color: DTM50.blue072, maxScale: 400_000 };
      }
      return { size: 6, color: DTM50.black, maxScale: 60_000 };
    default:
      return null;
  }
}

/**
 * Nom d'un lac ou d'un étang écrit dans l'eau : caractéristique 37 (« river & inland water
 * (area/surface) »), capitales de 7 à 16 pt, corps selon la classe IGN du nom.
 */
function waterAreaDef(typo: string): LabelDef {
  const p = HYDRO_POINT[typo];
  return { size: Math.max(7, p?.size ?? 7), color: WATER, italic: true, upper: true, maxScale: Math.max(p?.maxScale ?? 0, 150_000) };
}

/** Corps et casse d'un nom de lieu habité, pour son placement au chargement (voir `labels.ts`). */
export function localityLabelSize(feature: FeatureLike): { size: number; upper?: boolean } | null {
  const def = localityDef(feature);
  return def ? { size: def.size, upper: def.upper } : null;
}

/** Corps d'un nom d'eau (ligne ou plan d'eau) de classe IGN `typo`, voir `labels.ts`. */
export function waterNameSize(typo: string, area: boolean): number {
  return area ? waterAreaDef(typo).size : (HYDRO_LINE[typo] ?? HYDRO_LINE.TYPO_D_8).size;
}

/** Style d'un nom de lieu habité : classe IGN, ou rang du catalogue si la population est connue. */
function localityDef(feature: FeatureLike): LabelDef | null {
  const def = labelDef('toponyme_localite_ponc', String(feature.get('txt_typo') ?? ''), String(feature.get('symbo') ?? ''));
  // Ville ou village dont la population est connue : rang du catalogue (§ 3.6.1.1).
  const rank = def ? Number(feature.get(POPULATION_RANK)) : NaN;
  return rank >= 1 && rank <= 5 ? TOWN_BY_RANK[rank - 1] : def;
}

const isWaterLayer = (layer: string) =>
  layer === 'toponyme_hydro_lin' || layer === 'toponyme_hydro_ponc' || layer === WATER_LINE_NAME_LAYER || layer === WATER_AREA_NAME_LAYER;

function fontFor(def: LabelDef, ctx: Ctx): string {
  return `${def.italic ? 'italic ' : ''}${def.weight ?? 400} ${(pt(def.size) * ctx.k).toFixed(2)}px ${FONT_FAMILY}`;
}

function textOf(feature: FeatureLike): string {
  const raw = feature.get('texte') ?? feature.get('designation') ?? '';
  return String(raw).trim();
}

/**
 * Noms d'édifices et d'emprises : seuls les noms utiles au terrain sont gardés (catalogue,
 * § 2.2.1 : bâtiments importants par leur intérêt militaire, culturel ou leur aspect).
 * Écoles, maisons de retraite, gymnases, services administratifs… ne sont pas écrits.
 */
const USEFUL_SITE_SYMBO = new Set(['CHATEAU', 'CHATEAU_FORT', 'PHARE', 'CENTRALE_ELECTRIQUE', 'AERODROME', 'AEROPORT', 'AEROGARE']);
const USEFUL_SITE_TYPO = new Set(['BAT_FORTIF', 'BAT_VILLAGE_DETRUIT', 'PHARE', 'BARRAGE_PONC']);
const USEFUL_SITE_NAME =
  /^(ch[âa]teau|fort|citadelle|ruines?|abbaye|prieur[ée]|commanderie|[ée]cluse|barrage|gare(?! routi)|camp|caserne(?! (des |de )?pompiers)|quartier militaire|base a[ée]rienne|a[ée]ro(drome|port)|terrain militaire|champ de tir|d[ée]p[ôo]t de munitions|centrale|poste de transformation|phare)\b/i;

/**
 * Gendarmeries (bâtiment de police, PO_0613) : force militaire, retenues au titre du § 2.2.1.
 * Le symbole du catalogue est un carré de bâtiment ordinaire ; seule l'écriture les signale.
 * Elle est descriptive (annexe D, caractéristique 22 : noir, 6 pt, minuscules) et en toutes
 * lettres, le catalogue déconseillant les abréviations (§ 3.4.6) et la marge n'ayant pas de
 * glossaire pour les définir.
 */
const GENDARMERIE = /gendarmerie/i;

/** Nom administratif d'une commune (« Commune de… »), et non d'un lieu habité. */
const ADMIN_COMMUNE_NAME = /^communes?\s+(nouvelle\s+)?(de\s|du\s|des\s|d['’])/i;

function isUsefulSiteName(typo: string, symbo: string, text: string): boolean {
  if (USEFUL_SITE_SYMBO.has(symbo) || USEFUL_SITE_TYPO.has(typo)) return true;
  return USEFUL_SITE_NAME.test(text);
}

let measureContext: CanvasRenderingContext2D | null | undefined;

/** Largeur (mm papier) d'un numéro de route au corps `size` (pt). */
function markerTextWidthMm(text: string, size: number): number {
  if (measureContext === undefined) {
    measureContext = typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d');
  }
  const em = (size * 25.4) / 72;
  if (!measureContext?.measureText) return text.length * em * 0.5;
  measureContext.font = `400 100px ${FONT_FAMILY}`;
  return (measureContext.measureText(text).width / 100) * em;
}

/**
 * Col : les tuiles du 1:50 000 classent les noms de relief par taille (`TYPO_G_*`), sans dire ce
 * qu'ils désignent ; seules celles des petites échelles ont un type `ORO_COL_*`. Le nom tranche.
 */
const PASS_NAME = /^cols?\s/i;

/** Style d'écriture d'un objet toponymique (ou `null`). */
function labelStyle(
  ctx: Ctx,
  layer: string,
  feature: FeatureLike,
  placeLinear: LinearPlacer,
  reservePoint: (text: string, feature: FeatureLike) => boolean,
  role: Dtm50StyleRole,
): Style | Style[] | null {
  const typo = String(feature.get('txt_typo') ?? '');
  const symbo = String(feature.get('symbo') ?? '');
  const locality = layer === 'toponyme_localite_ponc';
  const base = locality ? localityDef(feature) : labelDef(layer, typo, symbo);
  const waterPoint =
    base && (layer === 'toponyme_hydro_ponc' || layer === WATER_AREA_NAME_LAYER) ? WATER_POINT_NAMES[symbo] : undefined;
  let def = waterPoint?.def ?? base;
  if (!def || ctx.s > def.maxScale || (def.minScale && ctx.s < def.minScale)) return null;
  // Cours d'eau dessiné en surface : capitales de 7 pt au moins (caractéristique 37, LPO_001).
  const surfaceWidth = layer === WATER_LINE_NAME_LAYER ? Number(feature.get(WATER_SURFACE_WIDTH) ?? NaN) : NaN;
  if (surfaceWidth >= 0) def = { ...def, size: Math.max(7, def.size), upper: true };
  // Plan d'eau : corps selon son étendue (LPO_032), calculée au 1:50 000.
  const areaSize = Number(feature.get(WATER_AREA_SIZE));
  if (areaSize > 0 && !waterPoint && ctx.s <= 75_000) def = { ...def, size: areaSize };
  // Hameau ou ferme écarté par l'espacement des noms (`labels.ts`), à l'échelle de la feuille.
  if (locality && ctx.s > THINNED_NAMES_MAX_SCALE && feature.get(LOCALITY_THINNED) === true) return null;
  // Objet d'eau ponctuel dont le symbole est supprimé en zone bâtie (SPO_052) : pas de nom non plus.
  if (waterPoint && hiddenInBuiltUp(ctx, feature)) return null;
  // Nom d'eau du Plan IGN repris sur le tracé du cours d'eau ou dans le plan d'eau.
  if (feature.get(WATER_NAME_REPLACED) === true) return null;
  // Noms des villes et villages : sur leur couche à part quand le fond en a une.
  if (role === 'townLabels' ? !isTownLabel(def) : role === 'mainSymbols' && isTownLabel(def)) return null;
  let text = layer === 'toponyme_hydro_lin' || layer === 'toponyme_hydro_ponc' ? mainWaterName(feature.get('texte')) : textOf(feature);
  if (!text) return null;
  // « Commune de Caumont-sur-Aure » : nom administratif d'une commune nouvelle, posé au milieu
  // de son territoire. Ce n'est pas un lieu habité (§ 3.6) : seuls les noms de bourgs sont écrits.
  if (layer === 'toponyme_localite_ponc' && ADMIN_COMMUNE_NAME.test(text)) return null;
  if (layer === 'toponyme_bati_ponc') {
    if (GENDARMERIE.test(text)) text = 'gendarmerie';
    else if (!isUsefulSiteName(typo, symbo, text)) return null;
  }
  if (def.upper) text = text.toLocaleUpperCase('fr-FR');
  // Objets linéaires : écriture sur les seuls morceaux retenus (cartouches tous les 80 mm,
  // noms tous les 150 mm au moins, catalogue § 3.8.1).
  let geometry: SimpleGeometry | undefined;
  // Cours d'eau : nom à 0,5 mm au-dessus du trait et parallèle à lui (LPO_007, LPO_039). En surface,
  // il est entre les rives s'il y tient, sinon à 0,5 mm au-dessus de la rive (LPO_001).
  let aboveMm = 0;
  if (layer === WATER_LINE_NAME_LAYER || layer === 'toponyme_hydro_lin') {
    const widthMm = surfaceWidth >= 0 ? (surfaceWidth * 1000) / ctx.s : 0;
    const heightMm = (def.size * CAP_HEIGHT * 25.4) / 72;
    // Écart jusqu'au milieu des lettres : posées sur la ligne par leur pied, elles se toucheraient en
    // haut dans les creux.
    if (widthMm < heightMm + 2 * BANK_GAP_MM) aboveMm = LABEL_GAP_MM + (widthMm + heightMm) / 2;
  }
  if (def.marker || def.placement === 'line') {
    const fontPx = pt(def.size) * ctx.k;
    const widthPx = def.marker ? 0 : text.length * fontPx * (def.upper ? 0.5 : 0.45);
    const g = placeLinear(text, feature, def.marker ? 'marker' : 'line', widthPx, mm(aboveMm) * ctx.k);
    if (g === null) return null;
    geometry = g;
  }
  // Lac à cheval sur plusieurs tuiles : un seul nom.
  if (feature.get(WATER_AREA_CUT) === true && !reservePoint(text, feature)) return null;
  const halo = new Stroke({ color: DTM50.paper, width: mm(def.wideHalo ? 1.0 : 0.4) * ctx.k });
  const rotation = Number(feature.get('rotation'));
  if (def.marker) {
    // P00158, P00268 ou P00160, élargi au besoin du numéro (LPO_011), qu'il porte en son centre.
    const font = fontFor(def, ctx);
    const { canvas, anchor } = getRouteMarker(def.marker, markerTextWidthMm(text, def.size), ctx.pr, ctx.k);
    return new Style({
      zIndex: LABEL_Z.routeMarker,
      geometry,
      image: new Icon({ img: canvas, scale: 1 / ctx.pr, anchor }),
      text: new Text({ text, font, fill: new Fill({ color: DTM50.black }), placement: 'point', overflow: true }),
    });
  }
  // Position calculée au chargement de la tuile (voir `labels.ts`) : nom d'un lieu habité en
  // haut à droite de sa zone bâtie ou de ses bâtiments (§ 3.6.2, figure 21), nom d'un plan
  // d'eau trop petit à sa droite (figure 18). Sans position, centré sur le point.
  let textAlign: CanvasTextAlign | undefined;
  let textBaseline: CanvasTextBaseline | undefined;
  let offsetX = 0;
  let offsetY = 0;
  const anchor = geometry ? undefined : (feature.get(LABEL_ANCHOR) as LabelAnchor | undefined);
  if (anchor === 'ne') {
    textAlign = 'left';
    textBaseline = 'bottom';
    offsetX = mm(LABEL_GAP_MM) * ctx.k;
    offsetY = -offsetX;
  }
  if (waterPoint) {
    textAlign = 'left';
    textBaseline = 'bottom';
    offsetX = mm(waterPoint.half + LABEL_GAP_MM) * ctx.k;
  }
  // Col (PO_1751) : symbole P00029 sur le point, nom à droite (LPO_036). Les tuiles ne donnent
  // pas l'axe de la route : le symbole reste droit, ouvertures vers le haut et le bas.
  let image: Icon | undefined;
  if (layer === 'toponyme_oro_ponc' && (typo.startsWith('ORO_COL') || PASS_NAME.test(text)) && ctx.s <= 110_000) {
    const { canvas, anchor } = getPicto('pass', ctx.pr, ctx.k);
    image = new Icon({ img: canvas, scale: 1 / ctx.pr, anchor });
    textAlign = 'left';
    textBaseline = 'bottom';
    offsetX = mm(2.0) * ctx.k;
  }
  // Nom d'un récif : à droite du symbole de la roche (PO_1696), dessiné par la couche BD TOPO.
  if (feature.get(REEF_NAME) === true && ctx.s <= 60_000) {
    textAlign = 'left';
    textBaseline = 'bottom';
    offsetX = mm(0.8 + LABEL_GAP_MM) * ctx.k;
  }
  // Noms d'eau importants (voir `WATER_MAJOR`) devant les hameaux, les autres devant les fermes.
  const majorWater = def.size >= 8 || feature.get(WATER_MAJOR) === true;
  const zIndex = def.z ?? (isWaterLayer(layer) ? (majorWater ? LABEL_Z.majorWater : LABEL_Z.water) : LABEL_Z.other);
  const styleAt = (at: Pick<TextOptions, 'textAlign' | 'textBaseline' | 'offsetX' | 'offsetY'>) => new Style({
    zIndex,
    geometry,
    image,
    text: new Text({
      text,
      font: fontFor(def, ctx),
      fill: new Fill({ color: def.color }),
      stroke: halo,
      ...at,
      placement: def.placement ?? 'point',
      overflow: def.placement !== 'line',
      // Noms d'eau : le texte peut suivre une courbe (§ 3.8), un peu plus que les autres.
      maxAngle: isWaterLayer(layer) ? Math.PI / 4 : Math.PI / 5,
      rotation: Number.isFinite(rotation) && def.wideHalo ? (rotation * Math.PI) / 180 : 0,
      padding: [1, 1, 1, 1],
    }),
  });
  const preferred = styleAt({ textAlign, textBaseline, offsetX, offsetY });
  if (!locality || anchor !== 'ne' || isTownLabel(def)) return preferred;
  // Hameaux et fermes : positions de repli (§ 3.5.4, LPO_005) quand la première est occupée. Elles
  // se recouvrent toutes au-dessus à droite du point : le dégroupage, qui les essaie dans l'ordre,
  // n'en garde donc jamais qu'une.
  return [
    preferred,
    styleAt({ textAlign: 'left', textBaseline: 'middle', offsetX, offsetY: 0 }),
    styleAt({ textAlign: 'center', textBaseline: 'bottom', offsetX: 0, offsetY }),
    styleAt({ textAlign: 'right', textBaseline: 'bottom', offsetX: 3 * offsetX, offsetY }),
  ];
}

/** Objet d'eau ponctuel en zone bâtie, supprimé à l'échelle de la feuille (il revient en zoomant). */
const hiddenInBuiltUp = (ctx: Ctx, feature: FeatureLike): boolean =>
  ctx.s > THINNED_NAMES_MAX_SCALE && feature.get(WATER_POINT_BUILT_UP) === true;

/** Hauteur d'une capitale de Roboto Condensed, en fraction du corps, et marge laissée à chaque rive. */
const CAP_HEIGHT = 0.71;
const BANK_GAP_MM = 0.15;

/**
 * Source ou cascade rattachée à un cours d'eau (voir `orientWaterPoints`). Source : rond plein si le
 * cours d'eau est permanent (PO_7077, P00026), cercle ouvert s'il est temporaire (PO_7080, P00032),
 * queue tournée vers l'aval. Cascade : trait en travers du cours d'eau (PO_1597).
 */
function orientedWaterPoint(ctx: Ctx, name: 'pool' | 'poolOpen' | 'waterfall', downstream: number): Style {
  const style = picto(ctx, name);
  // La source est dessinée queue vers le bas (sud), la cascade à l'horizontale (cours d'eau nord-sud).
  style.getImage()?.setRotation(name === 'waterfall' ? downstream : downstream - Math.PI);
  return style;
}

/** Écart entre un nom et l'objet (zone bâtie, bâtiments, plan d'eau) qu'il désigne (mm papier). */
const LABEL_GAP_MM = 0.5;

/** Nature écrite le long d'un câble (LO_0111 « Cableway »). */
const CABLE_LABELS: Record<string, string> = { CABLE: 'câble', REMONTEE_MEC: 'remontée mécanique' };

/** Écriture d'un câble : 6 pt noir, à 0,5 mm au-dessus du trait et parallèle à lui (LPO_007, LPO_039). */
function cableLabel(ctx: Ctx, symbo: string, feature: FeatureLike, placeLinear: LinearPlacer): Style | null {
  if (ctx.s > 60_000) return null;
  const text = CABLE_LABELS[symbo];
  const fontPx = pt(6) * ctx.k;
  const geometry = placeLinear(text, feature, 'cable', text.length * fontPx * 0.45);
  if (!geometry) return null;
  return new Style({
    zIndex: LABEL_Z.other,
    geometry,
    text: new Text({
      text,
      font: `400 ${fontPx.toFixed(2)}px ${FONT_FAMILY}`,
      fill: new Fill({ color: DTM50.black }),
      stroke: new Stroke({ color: DTM50.paper, width: mm(0.4) * ctx.k }),
      placement: 'line',
      textBaseline: 'bottom',
      offsetY: -mm(LABEL_GAP_MM) * ctx.k,
      overflow: false,
      maxAngle: Math.PI / 6,
    }),
  });
}

/** Courbe maîtresse : symbole IGN, ou altitude multiple de 50 m (équidistance de 10 m). */
function isIndexContour(symbo: string, feature: FeatureLike): boolean {
  if (symbo.includes('BATHYMETRIQUE') || symbo.includes('CUVETTE')) return false;
  if (symbo.includes('MAITRESSE')) return true;
  const z = Number(feature.get('texte'));
  return Number.isFinite(z) && z > 0 && z % 50 === 0;
}

/** Cote d'une courbe maîtresse, posée sur la courbe (fond masqué sur 0,5 mm, § 3.11.4). */
function contourLabel(ctx: Ctx, feature: FeatureLike, placeLinear: LinearPlacer): Style | null {
  if (ctx.s > 80_000) return null;
  const z = Math.round(Number(feature.get('texte')));
  if (!Number.isFinite(z) || z <= 0) return null;
  const text = String(z);
  const fontPx = pt(7) * ctx.k;
  const geometry = placeLinear(text, feature, 'contour', text.length * fontPx * 0.5 + fontPx);
  if (!geometry) return null;
  return new Style({
    // Priorité au tri plus faible que celle des noms : une cote cède la place à un nom.
    zIndex: LABEL_Z.contour,
    geometry,
    text: new Text({
      text,
      // Annexe D, caractéristique 20 : cote de courbe 7 pt italique, brun 1815
      font: fontFor({ size: 7, color: DTM50.brown, italic: true, maxScale: 0 }, ctx),
      fill: new Fill({ color: DTM50.brown }),
      stroke: new Stroke({ color: DTM50.paper, width: mm(1.0) * ctx.k }),
      placement: 'line',
      overflow: false,
      maxAngle: Math.PI / 6,
    }),
  });
}

/**
 * Points cotés, points géodésiques et blocs rocheux (`oro_ponc`).
 *
 * - Point coté (P00205, PO_1773) : rond noir et cote au sud-est (§ 3.10.1), texte 25 (8 pt).
 *   Symbole et cote forment un seul objet au dégroupage : une cote masquée par un nom emporte
 *   son rond (pas de point sans valeur). Espacement minimal de 25 mm, les plus hauts d'abord
 *   (§ 2.4.4.6 et § 2.4.4.7, voir `labels.ts`).
 * - Point géodésique (P00179) : toujours dessiné (§ 2.4.4.1), cote au sud-est (§ 3.9.1).
 * - Bloc rocheux isolé : symbole P00071 (rocher), P00095 dans l'eau de marée, nom à droite (texte 5, 6 pt). Ce n'est pas
 *   un point coté : il n'a pas de cote.
 */
function spotStyle(ctx: Ctx, feature: FeatureLike, symbo: string, reserveSpot: (x: number, y: number) => boolean): Style[] | null {
  if (ctx.s > 110_000) return null;
  const font = fontFor({ size: 8, color: DTM50.black, maxScale: 0 }, ctx);
  const halo = new Stroke({ color: DTM50.paper, width: mm(0.4) * ctx.k });
  if (symbo === 'BLOC_ROCHEUX_ISOLE') {
    // En mer ou sur l'estran : roche dangereuse (PO_1696, voir `tidal.ts`).
    const { canvas, anchor } = getPicto(feature.get(SEA_ROCK) === true ? 'hazardousRock' : 'rock', ctx.pr, ctx.k);
    const name = textOf(feature);
    return [
      new Style({
        zIndex: LABEL_Z.other,
        image: new Icon({ img: canvas, scale: 1 / ctx.pr, anchor }),
        text: name
          ? new Text({
              text: name,
              font: fontFor({ size: 6, color: DTM50.black, maxScale: 0 }, ctx),
              fill: new Fill({ color: DTM50.black }),
              stroke: halo,
              textAlign: 'left',
              offsetX: mm(1.2) * ctx.k,
            })
          : undefined,
      }),
    ];
  }
  const z = spotValue(feature);
  // Sud-est du symbole : à droite, sous le point.
  const southEast = (dx: number) =>
    z === null
      ? undefined
      : new Text({
          text: String(z),
          font,
          fill: new Fill({ color: DTM50.black }),
          stroke: halo,
          textAlign: 'left',
          textBaseline: 'top',
          offsetX: mm(dx) * ctx.k,
          offsetY: mm(0.1) * ctx.k,
        });
  if (symbo === 'POINT_RBF') {
    const out = [picto(ctx, 'geodetic')];
    const text = southEast(1.0);
    if (text) out.push(new Style({ zIndex: LABEL_Z.spot, text }));
    return out;
  }
  if (z === null || feature.get(SPOT_THINNED) === true) return null;
  const flat = (feature as RenderFeature).getFlatCoordinates?.();
  if (!flat || flat.length < 2 || !reserveSpot(flat[0], flat[1])) return null;
  const { canvas, anchor } = getPicto('spot', ctx.pr, ctx.k);
  return [
    new Style({
      zIndex: LABEL_Z.spot,
      image: new Icon({ img: canvas, scale: 1 / ctx.pr, anchor }),
      text: southEast(0.4),
    }),
  ];
}

// ---------------------------------------------------------------------------------------------
// Fonction de style
// ---------------------------------------------------------------------------------------------

/**
 * Échelle de rendu (seuils d'affichage), facteur des symboles et rapport de pixels pour une
 * résolution de vue, effet loupe compris.
 */
export function dtm50RenderContext(
  options: Pick<Dtm50StyleOptions, 'pixelRatio' | 'scaleDenominator' | 'loupe'>,
  resolution: number,
): { s: number; k: number; pr: number; real: number } {
  const real = options.scaleDenominator(resolution);
  // Effet loupe : plus grand que le 1:50 000, on agrandit la carte au 1:50 000 (contenu et
  // seuils figés au 1:50 000, symboles et écritures grossis d'autant).
  const loupe = options.loupe === true && real < DTM50_REFERENCE_SCALE;
  const s = loupe ? DTM50_REFERENCE_SCALE : real;
  const k = loupe ? Math.min(DTM50_LOUPE_MAX, DTM50_REFERENCE_SCALE / real) : dtm50SymbolFactor(real);
  return { s, k: quantize(k), pr: options.pixelRatio(), real };
}

/** Fonction de style OpenLayers des tuiles Plan IGN, symbologie « simili DTM50 ». */
export function createDtm50StyleFunction(options: Dtm50StyleOptions): StyleFunction {
  const cache = new Map<string, Style[] | null>();
  let cacheKey = '';
  // Écritures des objets linéaires (cours d'eau, numéros de route…) déjà placées, par texte.
  // Une tuile, et souvent chaque morceau d'un objet dans la tuile, porterait sinon sa propre
  // écriture : la répétition est limitée aux intervalles du catalogue.
  // Un registre par échelle : pendant un chargement, OpenLayers peut styler en alternance des
  // tuiles de deux niveaux (tuiles provisoires) ; vider le registre à chaque changement
  // laisserait se répéter les écritures. On garde les registres des dernières échelles.
  const placedByScale = new Map<string, Map<string, number[][]>>();
  let placed = new Map<string, number[][]>();
  let currentResolution = 1;
  let currentK = 1;
  const reserve = (key: string, x: number, y: number, min: number): boolean => {
    const list = placed.get(key) ?? [];
    // Même morceau restylé (tuile redessinée) : déjà retenu.
    if (list.some(([px, py]) => Math.abs(px - x) < 1e-6 && Math.abs(py - y) < 1e-6)) return true;
    if (list.some(([px, py]) => Math.hypot(px - x, py - y) < min)) return false;
    list.push([x, y]);
    placed.set(key, list);
    return true;
  };
  // Points cotés : espacement minimal aussi entre tuiles voisines (le tri dans la tuile est fait
  // au chargement, voir `labels.ts`).
  const reserveSpot = (x: number, y: number) => reserve('spot', x, y, mm(SPOT_SPACING_MM) * currentK * currentResolution);
  // Nom d'un lac coupé par les tuiles : une seule fois, même si le lac traverse la moitié de la feuille.
  const reservePoint = (text: string, feature: FeatureLike) => {
    const [x, y] = (feature as RenderFeature).getFlatCoordinates();
    return reserve(`point|${text}`, x, y, mm(CUT_LAKE_SPACING_MM) * currentK * currentResolution);
  };
  const placeLinear: LinearPlacer = (text, feature, kind, textWidthPx, abovePx = 0) => {
    const rf = feature as RenderFeature;
    const type = rf.getType();
    if (type !== 'LineString' && type !== 'MultiLineString') return undefined;
    let flat = rf.getFlatCoordinates();
    let ends = type === 'MultiLineString' ? (rf.getEnds() as number[]) : [flat.length];
    // Noms : tracé simplifié à 1 mm près, pour que l'écriture suive l'allure d'un cours d'eau
    // sinueux au lieu de ses méandres (§ 3.8 : de préférence sur les parties droites ; OpenLayers
    // n'écrit pas un texte dont les lettres tourneraient trop).
    if (kind === 'line') {
      const tol = mm(1) * currentK * currentResolution;
      const simplified: number[] = [];
      const simplifiedEnds: number[] = [];
      let start = 0;
      for (const end of ends) {
        const n = douglasPeucker(flat, start, end, 2, tol * tol, simplified, simplified.length);
        simplified.length = n;
        simplifiedEnds.push(n);
        start = end;
      }
      flat = simplified;
      ends = simplifiedEnds;
    }
    const spacingMm =
      kind === 'marker'
        ? ROUTE_MARKER_SPACING_MM
        : kind === 'contour'
          ? CONTOUR_LABEL_SPACING_MM
          : kind === 'cable'
            ? CABLE_LABEL_SPACING_MM
            : LINEAR_NAME_SPACING_MM;
    const min = mm(spacingMm) * currentK * currentResolution;
    const need = textWidthPx * currentResolution;
    // Morceaux du plus long au plus court : l'écriture va d'abord sur le plus long. Sur chaque
    // morceau, on ne garde qu'un tronçon de la longueur de l'écriture, le plus rectiligne
    // (§ 3.8) : OpenLayers écrirait sinon le nom une fois par tuile de rendu traversée.
    const parts: { coords: number[]; length: number; mid: [number, number]; alternates: number[][] }[] = [];
    let offset = 0;
    for (const end of ends) {
      // Noms : fenêtre plus courte, pour laisser de la place aux positions de repli.
      const window = kind === 'marker' ? 0 : need * (kind === 'line' ? 1.3 : 1.5);
      const piece = end - offset >= 4 ? bestWindow(flat, offset, end, window) : null;
      if (piece && piece.partLength >= need) {
        const alternates =
          kind === 'line' && piece.partLength > window ? alternateWindows(flat, offset, end, piece.from, window, need, piece.partLength) : [];
        const step = mm(0.5) * currentK * currentResolution;
        const shape = (c: number[]) => (kind === 'line' ? parallelAbove(smoothed(c, step), abovePx * currentResolution) : c);
        const coords = shape(piece.coords);
        // La courbe adoucie est plus courte que le tracé : trop courte pour le nom, elle ne doit pas
        // non plus empêcher de l'écrire sur la tuile voisine.
        if (kind === 'line' && lengthOf(coords) < need * 1.05) {
          offset = end;
          continue;
        }
        parts.push({ coords, length: piece.partLength, mid: piece.mid, alternates: alternates.map(shape) });
      }
      offset = end;
    }
    parts.sort((a, b) => b.length - a.length);
    const kept = parts.filter((p) => reserve(`${kind}|${text.toLocaleLowerCase('fr-FR')}`, p.mid[0], p.mid[1], min));
    if (!kept.length) return null;
    if (kind === 'marker') {
      return kept.length === 1 ? new Point(kept[0].mid) : new MultiPoint(kept.map((p) => p.mid));
    }
    if (kept.length === 1 && !kept[0].alternates.length) return new LineString(kept[0].coords, 'XY');
    const coords: number[] = [];
    const partEnds: number[] = [];
    for (const p of kept) {
      for (const c of [p.coords, ...p.alternates]) {
        coords.push(...c);
        partEnds.push(coords.length);
      }
    }
    return new MultiLineString(coords, 'XY', partEnds);
  };
  return (feature, resolution) => {
    const { real, ...ctx } = dtm50RenderContext(options, resolution);
    // Le cache vaut pour une échelle donnée (les seuils d'affichage en dépendent).
    const scaleKey = `${Math.round(real / 500)}|${ctx.pr}`;
    if (scaleKey !== cacheKey) {
      cache.clear();
      cacheKey = scaleKey;
      let registry = placedByScale.get(scaleKey);
      if (!registry) {
        registry = new Map();
        placedByScale.set(scaleKey, registry);
        if (placedByScale.size > 6) placedByScale.delete(placedByScale.keys().next().value as string);
      }
      placed = registry;
    }
    const layer = String(feature.get('layer') ?? '');
    const role = options.role ?? 'main';
    const detailedRole = role === 'zones' || role === 'buildings' || role === 'buildingSymbols';
    if (detailedRole) {
      if (layer !== (role === 'zones' ? 'bati_zone_surf' : 'bati_surf')) return undefined;
    } else if ((layer === 'bati_surf' || layer === 'bati_zone_surf') && options.buildingsBelow?.(resolution)) {
      return undefined;
    }
    currentResolution = resolution;
    currentK = ctx.k;
    // Rôles sans symbole ni écriture : tracés et surfaces seulement.
    const linework = role === 'mainSurfaces' || role === 'mainBelow' || role === 'mainAbove';
    if (layer.startsWith('toponyme_')) {
      return linework ? undefined : (labelStyle(ctx, layer, feature, placeLinear, reservePoint, role) ?? undefined);
    }
    if (role === 'townLabels') return undefined;
    const symbo = String(feature.get('symbo') ?? '');
    if (layer === 'oro_ponc') return linework ? undefined : (spotStyle(ctx, feature, symbo, reserveSpot) ?? undefined);
    if ((layer === 'hydro_ponc' || layer === 'bati_ponc') && hiddenInBuiltUp(ctx, feature)) return undefined;
    if (layer === 'hydro_ponc' && !linework && ctx.s <= (POINT_PICTOS[symbo]?.maxScale ?? 0) && feature.get(WATER_DOWNSTREAM) !== undefined) {
      const downstream = Math.round((Number(feature.get(WATER_DOWNSTREAM)) * 180) / Math.PI / 5) * 5;
      const name = symbo === 'CASCADE' ? 'waterfall' : feature.get(SPRING_PERENNIAL) === true ? 'pool' : 'poolOpen';
      const springKey = `${name}|${downstream}`;
      let spring = cache.get(springKey);
      if (!spring) {
        spring = [orientedWaterPoint(ctx, name, (downstream * Math.PI) / 180)];
        cache.set(springKey, spring);
      }
      return spring;
    }
    let nature = layer === 'bati_zai' ? String(feature.get('nature') ?? '') : '';
    if (nature === 'Espace public Vert') nature += `#${parkSize(feature)}`;
    // Entrepôt ou dépôt d'hydrocarbures selon la BD TOPO (voir `bdtopo-overlay.ts`).
    if (layer === 'bati_zai' && feature.get(DEPOT)) nature = 'Dépôt';
    // Cimetière que son nom dit israélite ou musulman (voir `annotateCemeteries`).
    if (layer === 'bati_surf' && feature.get(CEMETERY_RELIGION)) nature = String(feature.get(CEMETERY_RELIGION));
    const geomType = feature.getGeometry()?.getType() ?? '';
    // Haies de la BD TOPO : le Plan IGN les verse dans ses zones boisées, en bandes étroites qui
    // recouvraient les haies de la BD HAIE. Une haie est un objet Hedgerow (EA020), pas une
    // forêt (EC015) : ces bandes ne sont pas dessinées là où les haies le sont.
    if (
      layer === 'ocs_vegetation_surf' &&
      ctx.s <= HEDGE_STRIP_MAX_SCALE &&
      FOREST_SYMBOS.has(symbo) &&
      isNarrowStrip(feature, mm(HEDGE_STRIP_MAX_WIDTH_MM) * ctx.k * resolution)
    ) {
      return undefined;
    }
    // Cotes des courbes maîtresses (§ 2.4.2.1.1, § 3.11) : sur la courbe, en brun, par séries
    // espacées de 100 à 150 mm.
    if (layer === 'oro_courbe' && !linework && isIndexContour(symbo, feature)) {
      const label = contourLabel(ctx, feature, placeLinear);
      if (role === 'mainSymbols') return label ? [label] : undefined;
      const lines = keepForRole(geometryStyles(ctx, layer, symbo, nature, geomType), role) ?? [];
      return label ? [...lines, label] : lines;
    }
    if (layer === 'bati_lin' && symbo in CABLE_LABELS && !linework) {
      const label = cableLabel(ctx, symbo, feature, placeLinear);
      const lines = keepForRole(geometryStyles(ctx, layer, symbo, nature, geomType), role) ?? [];
      return label ? [...lines, label] : lines;
    }
    let key = `${layer}|${symbo}|${nature}|${geomType}`;
    // Rue d'une zone bâtie (§ 2.1.1.1) : symbole de rue au lieu du symbole de route.
    if (layer === 'routier_route' && feature.get(STREET) === true) {
      key += '|rue';
      let styles = cache.get(key);
      if (styles === undefined) {
        const { base, level } = splitLevel(symbo);
        styles = keepForRole(ctx.s <= 150_000 ? streetStyles(ctx, base.startsWith('NON_REVETUE'), level) : null, role);
        cache.set(key, styles);
      }
      return styles ?? undefined;
    }
    // Point du Plan IGN représenté par un obstacle du SIA : seul le symbole d'obstacle est dessiné.
    if (feature.get(COVERED_BY_SIA) === true) {
      if (layer === 'bati_ponc') return undefined;
      key += '|sia';
    }
    if (detailedRole && layer === 'bati_surf') {
      const inBuiltUp = feature.get(IN_BUILT_UP) === true;
      const larger = feature.get(LARGER_THAN_SYMBOL) === true;
      const veryLarge = feature.get(VERY_LARGE) === true;
      key += `|${inBuiltUp}|${larger}|${veryLarge}`;
      let cached = cache.get(key);
      if (cached === undefined) {
        const b = buildingStyles(ctx, symbo, inBuiltUp, larger, veryLarge);
        let all = b === undefined ? geometryStyles(ctx, layer, symbo, nature, geomType) : b;
        // Bâtiment représenté par un obstacle du SIA : sa forme reste, son pictogramme non.
        if (all && feature.get(COVERED_BY_SIA) === true) all = all.filter((st) => (st.getZIndex() ?? 0) < Z.point);
        cached = keepForRole(all, role);
        cache.set(key, cached);
      }
      return cached ?? undefined;
    }
    // Espace protégé réduit à un îlot : son pourtour ne contient pas une unité du tireté pointé
    // (PO_0185), qui en ferait un anneau noir plein. La bande verte, continue, suffit.
    const islet =
      layer === 'limite_lin' &&
      /^LIM_(PARC|RESERVE|ZONE)_NATUREL/.test(symbo) &&
      isClosedLine(feature) &&
      featureLength(feature) < mm(CONSERVATION_UNIT_MM) * ctx.k * resolution;
    if (islet) key += '|ilot';
    let styles = cache.get(key);
    if (styles === undefined) {
      let all = geometryStyles(ctx, layer, symbo, nature, geomType);
      if (all && islet) all = all.filter((st) => st.getZIndex() === Z.band);
      if (all && feature.get(COVERED_BY_SIA) === true) all = all.filter((st) => (st.getZIndex() ?? 0) < Z.point);
      styles = keepForRole(all, role);
      cache.set(key, styles);
    }
    return styles ?? undefined;
  };
}
