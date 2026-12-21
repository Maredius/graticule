/**
 * Placement des écritures calculé au chargement des tuiles (coordonnées Web Mercator, avant la
 * reprojection de la tuile dans la projection de la feuille).
 *
 * Les positions sont écrites dans la géométrie des objets (point d'ancrage déplacé, objets
 * ajoutés) et jamais gardées à part en coordonnées : la tuile est ensuite reprojetée dans la
 * projection transverse de Mercator de la feuille (voir `tile-projection.ts`), et seules les
 * géométries suivent.
 *
 * - noms des lieux habités (catalogue de représentation § 3.6.2, figure 21) : dans la zone
 *   bâtie s'ils y tiennent, sinon à côté, en haut à droite ; pour un hameau figuré par des
 *   bâtiments, à côté du groupe de bâtiments, en haut à droite ;
 * - points cotés (§ 2.4.4.6) : espacement minimal, les plus hauts d'abord (§ 2.4.4.7) ;
 * - noms des cours d'eau, lacs et étangs (§ 3.8.1, § 3.8.3) : sur le tracé du réseau
 *   hydrographique et dans les plans d'eau, et non sur les seuls bouts de ligne du Plan IGN.
 */

import type { FeatureLike } from 'ol/Feature.js';
import RenderFeature from 'ol/render/Feature.js';
import { linearRingssContainsXY } from 'ol/geom/flat/contains.js';
import { inflateEnds } from 'ol/geom/flat/orient.js';
import { DTM50_REFERENCE_SCALE } from './palette.ts';

/** Position d'une écriture par rapport à son point d'ancrage (attribut des objets). */
export const LABEL_ANCHOR = 'dtm50_ancrage';
/**
 * - `ne` : écriture au nord-est du point (en haut à droite, position préférée des figures 18
 *   et 21) ;
 * - `e` : à droite du point, centrée en hauteur (nom d'un plan d'eau trop petit pour le porter).
 * Sans attribut : centrée sur le point.
 */
export type LabelAnchor = 'ne' | 'e';

/** Point coté écarté par l'espacement minimal (attribut des objets `oro_ponc`). */
export const SPOT_THINNED = 'dtm50_cote_ecartee';

/** Nom de hameau ou de ferme écarté par l'espacement minimal (attribut des noms de lieux). */
export const LOCALITY_THINNED = 'dtm50_nom_ecarte';

/**
 * Espacement minimal (mm sur la carte au 1:50 000) entre un nom de hameau ou de ferme et les noms
 * de lieux plus importants ou déjà retenus, par classe IGN. Les bourgs et les villages (classes
 * plus fortes) sont toujours gardés. Le catalogue n'a pas de quota (§ 3.1.4) : ce choix du projet
 * garde environ 420 lieux habités sur les 1 630 d'une feuille du bocage limousin (sans
 * espacement, le dégroupage en écrivait déjà une bonne partie, serrés au point de se toucher).
 */
export const LOCALITY_SPACING_MM: Record<string, number> = {
  TYPO_A_7: 20,
  BAT_HAMEAU: 20,
  BAT_HAMEAU_T: 20,
  TYPO_A_8: 25,
  TYPO_A_9: 30,
  TYPO_A_10: 30,
  TYPO_E_GE: 30,
};
/** Ordre de sélection : les hameaux de la plus forte classe passent avant les autres. */
const LOCALITY_ORDER: Record<string, number> = {
  TYPO_A_7: 1,
  BAT_HAMEAU: 1,
  BAT_HAMEAU_T: 1,
  TYPO_A_8: 2,
  TYPO_A_9: 3,
  TYPO_A_10: 3,
  TYPO_E_GE: 3,
};

/** Nom d'eau du Plan IGN déjà porté par le tracé du réseau ou le plan d'eau (attribut). */
export const WATER_NAME_REPLACED = 'dtm50_nom_eau_remplace';

/**
 * Nom d'eau important (attribut des objets ajoutés) : cours d'eau long de plus de 2 km dans la
 * tuile, ou plan d'eau de plus de 2 ha, ou classe IGN au corps de 8 pt et plus. Il passe avant
 * les noms de hameaux au dégroupage (voir `Dtm50StyleRole`).
 */
export const WATER_MAJOR = 'dtm50_eau_importante';
const MAJOR_RIVER_LENGTH_M = 2000;
const MAJOR_LAKE_AREA_M2 = 20_000;

/** Couches ajoutées aux tuiles : noms d'eau sur le tracé des cours d'eau et dans les plans d'eau. */
export const WATER_LINE_NAME_LAYER = 'toponyme_dtm50_eau_lin';
export const WATER_AREA_NAME_LAYER = 'toponyme_dtm50_eau_surf';

/**
 * Espacement minimal des points cotés, en mm sur la carte. Le catalogue (§ 2.4.4.6) demande au
 * moins 20 mm, et 25 à 75 cotes par feuille en terrain peu accidenté, 50 à 150 en relief marqué.
 * Le Plan IGN en donne près de 400 sur une feuille du Limousin : à 25 mm, il en reste environ
 * 160, dont une partie cède encore la place aux noms au dégroupage.
 */
export const SPOT_SPACING_MM = 25;

const EARTH_RADIUS = 6378137;
/** Mètres au sol par mm de carte au 1:50 000. */
const GROUND_M_PER_MM = DTM50_REFERENCE_SCALE / 1000;
/** Corps d'un point typographique, en mm. */
const PT_MM = 25.4 / 72;
/** Largeur moyenne d'un caractère de Roboto Condensed, en fraction du corps. */
const CONDENSED_CHAR_WIDTH = 0.5;

/** Mètres au sol par unité Web Mercator à l'ordonnée `y`. */
function groundPerUnit(y: number): number {
  return Math.cos(Math.atan(Math.sinh(y / EARTH_RADIUS)));
}

const inside = (e: number[], x: number, y: number) => x >= e[0] && x <= e[2] && y >= e[1] && y <= e[3];

interface Zone {
  flat: number[];
  endss: number[][];
  extent: number[];
}

function zoneContains(z: Zone, x: number, y: number): boolean {
  return inside(z.extent, x, y) && linearRingssContainsXY(z.flat, 0, z.endss, 2, x, y);
}

function polygonsOf(features: FeatureLike[], layer: string): { feature: RenderFeature; zone: Zone }[] {
  const out: { feature: RenderFeature; zone: Zone }[] = [];
  for (const f of features) {
    const rf = f as RenderFeature;
    if (rf.get('layer') !== layer || rf.getType() !== 'Polygon') continue;
    const flat = rf.getFlatCoordinates();
    out.push({ feature: rf, zone: { flat, endss: inflateEnds(flat, rf.getEnds() as number[]), extent: rf.getExtent() } });
  }
  return out;
}

/** Copie d'un objet ponctuel à un autre point (les autres traitements gardent l'objet d'origine). */
function movedPoint(rf: RenderFeature, x: number, y: number, anchor?: LabelAnchor): RenderFeature {
  const props: Record<string, unknown> = { ...rf.getProperties() };
  if (anchor) props[LABEL_ANCHOR] = anchor;
  else delete props[LABEL_ANCHOR];
  return new RenderFeature('Point', [x, y], [], 2, props, rf.getId());
}

/** Écart maximal entre le point de l'IGN et un nom déplacé dans sa zone bâtie (mm). */
const TOWN_LABEL_MAX_INNER_SHIFT_MM = 8;

/** Décalages (unités de tuile) à essayer dans la zone, du plus proche au plus lointain, pas de 1 mm. */
function fitCandidates(mmToUnits: number): [number, number][] {
  const out: [number, number, number][] = [];
  const n = TOWN_LABEL_MAX_INNER_SHIFT_MM;
  for (let i = -n; i <= n; i++) {
    for (let j = -n; j <= n; j++) {
      const d = Math.hypot(i, j);
      if (d > 0 && d <= n) out.push([i * mmToUnits, j * mmToUnits, d]);
    }
  }
  return out.sort((a, b) => a[2] - b[2]).map(([dx, dy]) => [dx, dy]);
}

/** Taille d'une écriture (corps en points, capitales) ; `null` si elle n'est pas écrite. */
export type LabelSize = (feature: RenderFeature) => { size: number; upper?: boolean } | null;

/** Rayon autour du point d'un lieu habité dans lequel ses bâtiments sont cherchés (m au sol). */
const HAMLET_RADIUS_M = 250;

/**
 * Noms des lieux habités (`toponyme_localite_ponc`), catalogue § 3.6.2 et figure 21.
 *
 * - Le point de l'IGN est dans une zone bâtie : le nom y reste, centré, s'il y tient ; sinon il
 *   va à la place la plus proche (8 mm au plus) où il tient en entier dans la zone ; à défaut, il
 *   est écrit en haut à droite du point de l'IGN, en partie sur la zone (choix du projet : la
 *   figure 21 le met à côté du bourg).
 * - Sinon, le lieu est figuré par des bâtiments : le nom est posé en haut à droite du groupe des
 *   bâtiments les plus proches (dans un rayon de 250 m), et non sur eux. Sans bâtiment connu,
 *   en haut à droite du point.
 *
 * Les tuiles principales n'ont que les gros bâtiments : `buildings` donne les emprises de ceux
 * du niveau détaillé (maisons, fermes), en plus des bâtiments de la tuile. Le point d'ancrage
 * reste dans la tuile : OpenLayers n'écrit pas un texte ancré hors de la tuile qui le porte.
 */
export function placeLocalityLabels(
  features: FeatureLike[],
  tileExtent: number[],
  sizeOf: LabelSize,
  buildings: number[][] = [],
  detailedZones: FeatureLike[] = [],
): void {
  const labels: { index: number; rf: RenderFeature; x: number; y: number }[] = [];
  features.forEach((f, index) => {
    const rf = f as RenderFeature;
    if (rf.get('layer') !== 'toponyme_localite_ponc' || rf.getType() !== 'Point') return;
    const flat = rf.getFlatCoordinates();
    labels.push({ index, rf, x: flat[0], y: flat[1] });
  });
  if (!labels.length) return;
  // Zones de la tuile et zones du niveau détaillé (seules à porter les petits hameaux).
  const zones = [...polygonsOf(features, 'bati_zone_surf'), ...polygonsOf(detailedZones, 'bati_zone_surf')].map((p) => p.zone);
  // Bâtiments : chacun rattaché au lieu habité le plus proche dans le rayon.
  const radius = HAMLET_RADIUS_M / groundPerUnit((tileExtent[1] + tileExtent[3]) / 2);
  const groups = new Map<number, number[]>();
  const extents = [...buildings];
  for (const f of features) {
    const rf = f as RenderFeature;
    if (rf.get('layer') === 'bati_surf') extents.push(rf.getExtent());
  }
  for (const e of extents) {
    const cx = (e[0] + e[2]) / 2;
    const cy = (e[1] + e[3]) / 2;
    let best = -1;
    let bestD = radius;
    labels.forEach((l, i) => {
      const d = Math.hypot(l.x - cx, l.y - cy);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    if (best < 0) continue;
    const g = groups.get(best);
    if (g) {
      g[0] = Math.min(g[0], e[0]);
      g[1] = Math.min(g[1], e[1]);
      g[2] = Math.max(g[2], e[2]);
      g[3] = Math.max(g[3], e[3]);
    } else groups.set(best, [e[0], e[1], e[2], e[3]]);
  }
  // Marge intérieure de la tuile pour le point d'ancrage.
  const margin = (tileExtent[2] - tileExtent[0]) * 0.002;
  const clampToTile = (x: number, y: number): [number, number] => [
    Math.min(Math.max(x, tileExtent[0] + margin), tileExtent[2] - margin),
    Math.min(Math.max(y, tileExtent[1] + margin), tileExtent[3] - margin),
  ];
  labels.forEach((l, i) => {
    const size = sizeOf(l.rf);
    if (!size) return;
    const k = groundPerUnit(l.y);
    const mmToUnits = GROUND_M_PER_MM / k;
    const text = String(l.rf.get('texte') ?? '').trim();
    const zone = zones.find((z) => zoneContains(z, l.x, l.y));
    if (zone) {
      const halfW = ((text.length * size.size * PT_MM * CONDENSED_CHAR_WIDTH) / 2 + 0.5) * mmToUnits;
      const halfH = ((size.size * PT_MM) / 2 + 0.5) * mmToUnits;
      // Le nom tient-il dans la zone, centré en (x, y) ? Hors de la tuile, la zone est inconnue :
      // on la suppose là. Une zone voisine accolée compte avec la zone du bourg.
      const fitsAt = (x: number, y: number) =>
        inside(tileExtent, x, y) &&
        [
          [x - halfW, y - halfH],
          [x, y - halfH],
          [x + halfW, y - halfH],
          [x - halfW, y + halfH],
          [x, y + halfH],
          [x + halfW, y + halfH],
          [x - halfW, y],
          [x + halfW, y],
        ].every(([px, py]) => !inside(tileExtent, px, py) || zones.some((z) => zoneContains(z, px, py)));
      if (fitsAt(l.x, l.y)) return;
      // Sinon, la place la plus proche du point dans la zone bâtie où le nom tient en entier.
      const spot = fitCandidates(mmToUnits).find(([dx, dy]) => fitsAt(l.x + dx, l.y + dy));
      if (spot) {
        features[l.index] = movedPoint(l.rf, l.x + spot[0], l.y + spot[1]);
        return;
      }
      // À défaut, en haut à droite du point de l'IGN, en partie sur la zone (choix du projet).
      const [px, py] = clampToTile(l.x, l.y);
      features[l.index] = movedPoint(l.rf, px, py, 'ne');
      return;
    }
    const g = groups.get(i);
    const [px, py] = clampToTile(g ? Math.max(g[2], l.x) : l.x, g ? Math.max(g[3], l.y) : l.y);
    features[l.index] = movedPoint(l.rf, px, py, 'ne');
  });
}

/** Valeur d'un point coté, arrondie à l'entier (§ 2.4.4), ou `null` si ce n'est pas une cote. */
export function spotValue(feature: FeatureLike): number | null {
  const raw = String(feature.get('texte') ?? '').trim();
  if (!/^-?\d+([.,]\d+)?$/.test(raw)) return null;
  return Math.round(Number(raw.replace(',', '.')));
}

/**
 * Points cotés (`oro_ponc`, POINT_COTE) : espacement minimal de `SPOT_SPACING_MM` dans la
 * tuile, les plus hauts gardés d'abord (§ 2.4.4.7 : « high elevations »). Les cotes écartées
 * sont marquées ; le style complète le tri entre tuiles voisines.
 */
export function thinSpotHeights(features: FeatureLike[]): void {
  const spots: { rf: RenderFeature; z: number; x: number; y: number }[] = [];
  for (const f of features) {
    const rf = f as RenderFeature;
    if (rf.get('layer') !== 'oro_ponc' || rf.get('symbo') !== 'POINT_COTE') continue;
    const z = spotValue(rf);
    const flat = rf.getFlatCoordinates();
    if (z === null || flat.length < 2) continue;
    spots.push({ rf, z, x: flat[0], y: flat[1] });
  }
  spots.sort((a, b) => b.z - a.z);
  const kept: { x: number; y: number }[] = [];
  for (const s of spots) {
    const min = (SPOT_SPACING_MM * GROUND_M_PER_MM) / groundPerUnit(s.y);
    if (kept.some((p) => Math.hypot(p.x - s.x, p.y - s.y) < min)) s.rf.getProperties()[SPOT_THINNED] = true;
    else kept.push(s);
  }
}

/**
 * Noms des hameaux et des fermes (`toponyme_localite_ponc`) : un nom est écarté s'il est à moins
 * de `LOCALITY_SPACING_MM` d'un nom de lieu plus important ou déjà retenu dans la tuile. Les
 * villes et villages servent de points fixes. Viennent ensuite les lieux qui ont une zone bâtie
 * (`zones` : celles du niveau détaillé, seules à porter les petits hameaux), puis les autres ;
 * dans chaque groupe, la plus forte classe IGN d'abord, puis les plus au nord-ouest.
 */
export function thinLocalityNames(features: FeatureLike[], detailedZones: FeatureLike[] = []): void {
  const zones = [...polygonsOf(features, 'bati_zone_surf'), ...polygonsOf(detailedZones, 'bati_zone_surf')].map((p) => p.zone);
  const names: { rf: RenderFeature; order: number; spacing: number; x: number; y: number }[] = [];
  for (const f of features) {
    const rf = f as RenderFeature;
    if (rf.get('layer') !== 'toponyme_localite_ponc' || rf.getType() !== 'Point') continue;
    const flat = rf.getFlatCoordinates();
    if (flat.length < 2) continue;
    const typo = String(rf.get('txt_typo') ?? '');
    const cls = LOCALITY_ORDER[typo] ?? 0;
    const built = cls > 0 && zones.some((z) => zoneContains(z, flat[0], flat[1]));
    names.push({ rf, order: cls === 0 ? 0 : built ? cls : cls + 10, spacing: LOCALITY_SPACING_MM[typo] ?? 0, x: flat[0], y: flat[1] });
  }
  names.sort((a, b) => a.order - b.order || b.y - a.y || a.x - b.x);
  const kept: { x: number; y: number }[] = [];
  for (const n of names) {
    const min = (n.spacing * GROUND_M_PER_MM) / groundPerUnit(n.y);
    if (min > 0 && kept.some((p) => Math.hypot(p.x - n.x, p.y - n.y) < min)) n.rf.getProperties()[LOCALITY_THINNED] = true;
    else kept.push(n);
  }
}

/** Raccorde bout à bout les lignes qui se touchent (tronçons d'un même cours d'eau). */
export function mergeLines(lines: number[][]): number[][] {
  const key = (x: number, y: number) => `${x},${y}`;
  const pool = lines.filter((l) => l.length >= 4).map((l) => l.slice());
  const out: number[][] = [];
  while (pool.length) {
    let line = pool.pop() as number[];
    let grown = true;
    while (grown) {
      grown = false;
      const head = key(line[0], line[1]);
      const tail = key(line[line.length - 2], line[line.length - 1]);
      for (let i = 0; i < pool.length; i++) {
        const p = pool[i];
        const ph = key(p[0], p[1]);
        const pt = key(p[p.length - 2], p[p.length - 1]);
        let joined: number[] | null = null;
        if (tail === ph) joined = [...line, ...p.slice(2)];
        else if (tail === pt) joined = [...line, ...reversePairs(p).slice(2)];
        else if (head === pt) joined = [...p, ...line.slice(2)];
        else if (head === ph) joined = [...reversePairs(p), ...line.slice(2)];
        if (joined) {
          line = joined;
          pool.splice(i, 1);
          grown = true;
          break;
        }
      }
    }
    out.push(line);
  }
  return out;
}

function lineLength(flat: number[]): number {
  let len = 0;
  for (let i = 2; i < flat.length; i += 2) len += Math.hypot(flat[i] - flat[i - 2], flat[i + 1] - flat[i - 1]);
  return len;
}

/** Distance d'un point à un segment. */
function segmentDistance(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/** Un sommet de l'une des deux lignes est-il à moins de `tol` de l'autre ? */
function nearLine(line: number[], ref: number[], tol: number): boolean {
  const vertexNear = (a: number[], b: number[]) => {
    for (let i = 0; i < a.length; i += 2) {
      for (let j = 0; j + 3 < b.length; j += 2) {
        if (segmentDistance(a[i], a[i + 1], b[j], b[j + 1], b[j + 2], b[j + 3]) < tol) return true;
      }
    }
    return false;
  };
  return vertexNear(line, ref) || vertexNear(ref, line);
}

/** Morceaux d'une ligne dont les sommets sont dans l'emprise. */
function clipToExtent(flat: number[], e: number[]): number[][] {
  const out: number[][] = [];
  let run: number[] = [];
  for (let i = 0; i < flat.length; i += 2) {
    if (inside(e, flat[i], flat[i + 1])) run.push(flat[i], flat[i + 1]);
    else {
      if (run.length >= 4) out.push(run);
      run = [];
    }
  }
  if (run.length >= 4) out.push(run);
  return out;
}

function reversePairs(flat: number[]): number[] {
  const out: number[] = [];
  for (let i = flat.length - 2; i >= 0; i -= 2) out.push(flat[i], flat[i + 1]);
  return out;
}

function polygonArea(flat: number[], ends: number[]): number {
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

/** Classe IGN d'un nom d'eau (`txt_typo`), relevée sur les écritures du Plan IGN de la tuile. */
type TypoByName = Map<string, string>;

/**
 * Noms des cours d'eau et des plans d'eau.
 *
 * Le Plan IGN n'écrit les noms des cours d'eau que sur de courts bouts de ligne
 * (`toponyme_hydro_lin`), calculés pour son propre rendu : au 1:50 000, la plupart sont trop
 * courts pour porter le nom, d'où des rivières sans nom. Le réseau hydrographique
 * (`hydro_reseau`) porte le nom de chaque tronçon (`toponyme`) : les tronçons d'un même nom
 * sont raccordés et le nom est écrit sur ce tracé (couche `toponyme_dtm50_eau_lin`), répété
 * par le style tous les 150 mm au moins (§ 3.8.1).
 *
 * De même, les lacs et étangs nommés (`hydro_surf` avec `toponyme`) reçoivent leur nom dans
 * l'eau, au point intérieur du plus grand morceau de la tuile (couche `toponyme_dtm50_eau_surf`),
 * ou à droite du plan d'eau s'il est trop petit pour le porter (§ 3.8.3, figure 18).
 *
 * Les écritures du Plan IGN de même nom sont alors écartées.
 */
export function placeWaterNames(
  features: FeatureLike[],
  tileExtent: number[],
  sizeOf: (typo: string, area: boolean) => number,
): void {
  const lineTypo: TypoByName = new Map();
  const pointTypo: TypoByName = new Map();
  const lines = new Map<string, number[][]>();
  // Tronçons sans nom et écritures du Plan IGN, pour rattacher les noms qui manquent au réseau.
  const unnamed: number[][] = [];
  const ignLines = new Map<string, number[][]>();
  const areas = new Map<string, { rf: RenderFeature; area: number }>();
  for (const f of features) {
    const rf = f as RenderFeature;
    const layer = rf.get('layer');
    if (layer === 'toponyme_hydro_lin') {
      const name = String(rf.get('texte') ?? '').trim();
      if (!name) continue;
      if (!lineTypo.has(name)) lineTypo.set(name, String(rf.get('txt_typo') ?? ''));
      const list = ignLines.get(name) ?? [];
      list.push(rf.getFlatCoordinates());
      ignLines.set(name, list);
    } else if (layer === 'toponyme_hydro_ponc') {
      const name = String(rf.get('texte') ?? '').trim();
      if (name && !pointTypo.has(name)) pointTypo.set(name, String(rf.get('txt_typo') ?? ''));
    } else if (layer === 'hydro_reseau') {
      const name = String(rf.get('toponyme') ?? '').trim();
      const type = rf.getType();
      if (type !== 'LineString' && type !== 'MultiLineString') continue;
      const flat = rf.getFlatCoordinates();
      const ends = type === 'MultiLineString' ? (rf.getEnds() as number[]) : [flat.length];
      const list = name ? (lines.get(name) ?? []) : unnamed;
      let offset = 0;
      for (const end of ends) {
        list.push(flat.slice(offset, end));
        offset = end;
      }
      if (name) lines.set(name, list);
    } else if (layer === 'hydro_surf' && rf.getType() === 'Polygon') {
      const name = String(rf.get('toponyme') ?? '').trim();
      if (!name) continue;
      const area = polygonArea(rf.getFlatCoordinates(), rf.getEnds() as number[]);
      const prev = areas.get(name);
      // Point intérieur hors de la tuile (morceau dans la marge) : la tuile voisine l'écrit.
      const ip = rf.getFlatInteriorPoint();
      if (!inside(tileExtent, ip[0], ip[1])) continue;
      if (!prev || area > prev.area) areas.set(name, { rf, area });
    }
  }
  // Cours d'eau nommé par le Plan IGN mais dont les tronçons n'ont pas de `toponyme` : les
  // tronçons sans nom que l'écriture longe (sommets à moins de 40 m de sa ligne) prennent son
  // nom, s'ils sont plus longs que l'écriture. Sinon (rivière large, dessinée en surface), les
  // bouts d'écriture du Plan IGN, souvent bout à bout, sont raccordés.
  const tol = 40 / groundPerUnit((tileExtent[1] + tileExtent[3]) / 2);
  const total = (ls: number[][]) => ls.reduce((sum, l) => sum + lineLength(l), 0);
  for (const [name, labels] of ignLines) {
    const named = lines.get(name) ?? [];
    // Tronçons nommés assez longs : le nom est sur le tracé.
    if (total(named) >= total(labels)) continue;
    const taken = [...named, ...unnamed.filter((l) => labels.some((label) => nearLine(l, label, tol)))];
    lines.set(name, total(taken) >= total(labels) ? taken : labels);
  }
  const replaced = new Set<string>();
  for (const [name, list] of lines) {
    // Tracé coupé à la tuile : une écriture placée dans la marge serait perdue (OpenLayers
    // n'écrit pas un texte hors de sa tuile) et empêcherait celle de la tuile voisine.
    const merged = mergeLines(list).flatMap((l) => clipToExtent(l, tileExtent));
    if (!merged.length) continue;
    const flat: number[] = [];
    const ends: number[] = [];
    for (const l of merged) {
      flat.push(...l);
      ends.push(flat.length);
    }
    const typo = lineTypo.get(name) ?? '';
    const k = groundPerUnit((tileExtent[1] + tileExtent[3]) / 2);
    const lengthM = merged.reduce((sum, l) => sum + lineLength(l), 0) * k;
    features.push(
      new RenderFeature(
        merged.length === 1 ? 'LineString' : 'MultiLineString',
        flat,
        ends,
        2,
        {
          layer: WATER_LINE_NAME_LAYER,
          texte: name,
          txt_typo: typo,
          [WATER_MAJOR]: lengthM >= MAJOR_RIVER_LENGTH_M || sizeOf(typo, false) >= 8,
        },
        undefined,
      ),
    );
    replaced.add(name);
  }
  for (const [name, { rf, area }] of areas) {
    // Un plan d'eau nommé comme un cours d'eau de la tuile (rivière large) : nom déjà sur le tracé.
    if (lines.has(name)) continue;
    const typo = pointTypo.get(name) ?? lineTypo.get(name) ?? '';
    const size = sizeOf(typo, true);
    const e = rf.getExtent();
    const k = groundPerUnit((e[1] + e[3]) / 2);
    const mmToUnits = GROUND_M_PER_MM / k;
    const textW = (name.length * size * PT_MM * CONDENSED_CHAR_WIDTH + 1) * mmToUnits;
    const textH = (size * PT_MM + 0.5) * mmToUnits;
    const ip = rf.getFlatInteriorPoint();
    const flat = rf.getFlatCoordinates();
    const endss = inflateEnds(flat, rf.getEnds() as number[]);
    const zone: Zone = { flat, endss, extent: e };
    const [x, y] = ip;
    const fits = [
      [x - textW / 2, y],
      [x + textW / 2, y],
      [x, y - textH / 2],
      [x, y + textH / 2],
    ].every(([px, py]) => zoneContains(zone, px, py));
    const props: Record<string, unknown> = {
      layer: WATER_AREA_NAME_LAYER,
      texte: name,
      txt_typo: typo,
      [WATER_MAJOR]: area * k * k >= MAJOR_LAKE_AREA_M2 || size >= 8,
    };
    if (fits) features.push(new RenderFeature('Point', [x, y], [], 2, props, undefined));
    else {
      // À droite du plan d'eau, à la hauteur de son point intérieur.
      props[LABEL_ANCHOR] = 'e';
      const margin = (tileExtent[2] - tileExtent[0]) * 0.002;
      features.push(new RenderFeature('Point', [Math.min(e[2], tileExtent[2] - margin), y], [], 2, props, undefined));
    }
    replaced.add(name);
  }
  if (!replaced.size) return;
  for (const f of features) {
    const rf = f as RenderFeature;
    const layer = rf.get('layer');
    if ((layer === 'toponyme_hydro_lin' || layer === 'toponyme_hydro_ponc') && replaced.has(String(rf.get('texte') ?? '').trim())) {
      rf.getProperties()[WATER_NAME_REPLACED] = true;
    }
  }
}
