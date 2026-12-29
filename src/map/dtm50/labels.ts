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
 * `ne` : écriture au nord-est du point (en haut à droite, position préférée des figures 18 et 21).
 * Sans attribut : centrée sur le point.
 */
export type LabelAnchor = 'ne';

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

/**
 * Écart minimal (mm) d'un lieu qui donne son nom à une zone bâtie encore sans nom : il échappe à
 * l'espacement ci-dessus (§ 3.6.2 : le nom d'un petit lieu habité est écrit à côté de lui), sauf
 * tout contre un nom déjà retenu, où les deux se chevaucheraient.
 */
const ZONE_NAME_SPACING_MM = 5;

/** Source, fontaine… située dans une zone bâtie, où son symbole est supprimé (SPO_052) (attribut). */
export const WATER_POINT_BUILT_UP = 'dtm50_eau_en_zone_batie';

/**
 * Plan d'eau nommé plus petit que le symbole ponctuel du catalogue (Inland Waterbody en point,
 * PO_1552, P00261 de 1 mm) : `symbo` du point ajouté et de son nom.
 */
export const SMALL_POND = 'PETIT_PLAN_D_EAU';
const SMALL_POND_MM = 1;

/**
 * Source d'où part un cours d'eau du réseau, ou cascade sur ce cours d'eau : direction de l'aval
 * (radians, sens horaire depuis le nord). Pour une source, permanence du cours d'eau ; sans ces
 * attributs, elle est inconnue.
 */
export const WATER_DOWNSTREAM = 'dtm50_aval';
export const SPRING_PERENNIAL = 'dtm50_source_permanente';
/** Distance de rattachement d'une source au départ d'un cours d'eau, et longueur de sa queue (m). */
const SPRING_SNAP_M = 45;
const SPRING_TAIL_M = 100;
const ORIENTED = new Set(['SOURCE', 'SOURCE_CAPTEE', 'RESURGENCE', 'CASCADE']);

/**
 * Nom d'un cours d'eau dessiné en surface : largeur moyenne de la surface (m au sol). Il s'écrit en
 * capitales, dans les rives s'il y tient (LPO_001). Sans attribut : cours d'eau en ligne.
 */
export const WATER_SURFACE_WIDTH = 'dtm50_largeur_eau';
/** Largeur à partir de laquelle un cours d'eau est une surface (annexe B.5 de l'AC : 25 m). */
const SURFACE_RIVER_MIN_WIDTH_M = 25;
/** Longueur (m) en dessous de laquelle un élargissement ou un étranglement ne coupe pas le nom. */
const SURFACE_RIVER_MIN_RUN_M = 500;

/** Plan d'eau coupé par le bord de la tuile : son nom peut aussi venir de la tuile voisine (attribut). */
export const WATER_AREA_CUT = 'dtm50_plan_eau_coupe';
/** Corps (points) du nom d'un plan d'eau selon son étendue au 1:50 000 (attribut, LPO_032). */
export const WATER_AREA_SIZE = 'dtm50_corps_plan_eau';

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
  // Lieux rangés par cases du rayon : seuls ceux des 9 cases voisines peuvent être assez près
  // (même résultat qu'en les parcourant tous, à égalité le premier dans l'ordre l'emporte).
  const cellOf = (v: number) => Math.floor(v / radius);
  const cells = new Map<string, number[]>();
  labels.forEach((l, i) => {
    const key = `${cellOf(l.x)}|${cellOf(l.y)}`;
    const list = cells.get(key);
    if (list) list.push(i);
    else cells.set(key, [i]);
  });
  const near: number[] = [];
  for (const e of extents) {
    const cx = (e[0] + e[2]) / 2;
    const cy = (e[1] + e[3]) / 2;
    let best = -1;
    let bestD = radius;
    near.length = 0;
    const ci = cellOf(cx);
    const cj = cellOf(cy);
    for (let di = -1; di <= 1; di++) {
      for (let dj = -1; dj <= 1; dj++) {
        const list = cells.get(`${ci + di}|${cj + dj}`);
        if (list) near.push(...list);
      }
    }
    near.sort((a, b) => a - b);
    for (const i of near) {
      const l = labels[i];
      const d = Math.hypot(l.x - cx, l.y - cy);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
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
 *
 * Une zone bâtie dessinée ne reste pas sans nom : le premier lieu de la zone est gardé même si
 * l'espacement l'écarterait (`ZONE_NAME_SPACING_MM`).
 */
export function thinLocalityNames(features: FeatureLike[], detailedZones: FeatureLike[] = []): void {
  const zones = [...polygonsOf(features, 'bati_zone_surf'), ...polygonsOf(detailedZones, 'bati_zone_surf')].map((p) => p.zone);
  const names: { rf: RenderFeature; own: Zone[]; order: number; spacing: number; x: number; y: number }[] = [];
  for (const f of features) {
    const rf = f as RenderFeature;
    if (rf.get('layer') !== 'toponyme_localite_ponc' || rf.getType() !== 'Point') continue;
    const flat = rf.getFlatCoordinates();
    if (flat.length < 2) continue;
    const typo = String(rf.get('txt_typo') ?? '');
    const cls = LOCALITY_ORDER[typo] ?? 0;
    const own = cls > 0 ? zones.filter((z) => zoneContains(z, flat[0], flat[1])) : [];
    const built = own.length > 0;
    names.push({ rf, own, order: cls === 0 ? 0 : built ? cls : cls + 10, spacing: LOCALITY_SPACING_MM[typo] ?? 0, x: flat[0], y: flat[1] });
  }
  names.sort((a, b) => a.order - b.order || b.y - a.y || a.x - b.x);
  const kept: { x: number; y: number }[] = [];
  for (const n of names) {
    const unnamedZone = n.own.length > 0 && !kept.some((p) => n.own.some((z) => zoneContains(z, p.x, p.y)));
    const spacing = unnamedZone ? Math.min(n.spacing, ZONE_NAME_SPACING_MM) : n.spacing;
    const min = (spacing * GROUND_M_PER_MM) / groundPerUnit(n.y);
    if (min > 0 && kept.some((p) => Math.hypot(p.x - n.x, p.y - n.y) < min)) n.rf.getProperties()[LOCALITY_THINNED] = true;
    else kept.push(n);
  }
}

/** Cascades et pertes : SPO_052 ne les concerne pas (PO_1597, PO_1577). */
const KEPT_IN_BUILT_UP = new Set(['CASCADE', 'PERTE']);

/** Puits et citernes, que le Plan IGN range avec les bâtiments ponctuels. */
const BUILT_WATER_POINTS = new Set(['PUITS', 'CITERNE', 'RESERVOIR_EAU_PONC']);

/**
 * Sources, fontaines, puits, citernes, petites mares et leurs noms : marqués quand ils sont dans une
 * zone bâtie (`detailedZones` : celles qui sont dessinées ; à défaut, celles de la tuile), où le
 * catalogue supprime leur symbole (SPO_052). Le nom, qui ne désignerait plus rien, le suit.
 */
export function markWaterPoints(features: FeatureLike[], detailedZones: FeatureLike[] = []): void {
  const zones = polygonsOf(detailedZones.length ? detailedZones : features, 'bati_zone_surf').map((p) => p.zone);
  if (!zones.length) return;
  for (const f of features) {
    const rf = f as RenderFeature;
    const layer = rf.get('layer');
    const water = layer === 'hydro_ponc' || (layer === 'bati_ponc' && BUILT_WATER_POINTS.has(String(rf.get('symbo')))) || layer === 'toponyme_hydro_ponc' || (layer === WATER_AREA_NAME_LAYER && rf.get('symbo') === SMALL_POND);
    if (!water || KEPT_IN_BUILT_UP.has(String(rf.get('symbo'))) || rf.getType() !== 'Point') continue;
    const [x, y] = rf.getFlatCoordinates();
    if (zones.some((z) => zoneContains(z, x, y))) rf.getProperties()[WATER_POINT_BUILT_UP] = true;
  }
}

/**
 * Sources : le Plan IGN n'en dit pas la permanence. Une source d'où part un cours d'eau prend la
 * sienne, et la direction de l'aval, vers laquelle le catalogue tourne la queue du symbole (PO_7077).
 * Une cascade prend la direction du cours d'eau, que son trait coupe à angle droit (PO_1597).
 * À appeler avant tout retrait de tronçons du réseau.
 */
export function orientWaterPoints(features: FeatureLike[]): void {
  const springs: { rf: RenderFeature; x: number; y: number; best: number; fall: boolean }[] = [];
  for (const f of features) {
    const rf = f as RenderFeature;
    if (rf.get('layer') !== 'hydro_ponc' || rf.getType() !== 'Point' || !ORIENTED.has(String(rf.get('symbo') ?? ''))) continue;
    const [x, y] = rf.getFlatCoordinates();
    springs.push({ rf, x, y, best: SPRING_SNAP_M / groundPerUnit(y), fall: rf.get('symbo') === 'CASCADE' });
  }
  if (!springs.length) return;
  for (const f of features) {
    const rf = f as RenderFeature;
    if (rf.get('layer') !== 'hydro_reseau') continue;
    // L'IGN numérise les tronçons vers l'aval : la source est au départ de la ligne.
    for (const line of partsOf(rf)) {
      for (const s of springs) {
        if (s.fall) {
          for (let i = 2; i < line.length; i += 2) {
            const d = segmentDistance(s.x, s.y, line[i - 2], line[i - 1], line[i], line[i + 1]);
            if (d >= s.best) continue;
            s.best = d;
            s.rf.getProperties()[WATER_DOWNSTREAM] = Math.atan2(line[i] - line[i - 2], line[i + 1] - line[i - 1]);
          }
          continue;
        }
        const d = Math.hypot(line[0] - s.x, line[1] - s.y);
        if (d >= s.best) continue;
        s.best = d;
        const tail = SPRING_TAIL_M / groundPerUnit(s.y);
        let i = 2;
        while (i < line.length - 2 && Math.hypot(line[i] - line[0], line[i + 1] - line[1]) < tail) i += 2;
        const props = s.rf.getProperties();
        props[WATER_DOWNSTREAM] = Math.atan2(line[i] - line[0], line[i + 1] - line[1]);
        props[SPRING_PERENNIAL] = !String(rf.get('symbo') ?? '').includes('_TEMP');
      }
    }
  }
}

/** Morceaux d'un objet linéaire (aucun pour un autre type de géométrie). */
function partsOf(rf: RenderFeature): number[][] {
  const type = rf.getType();
  if (type !== 'LineString' && type !== 'MultiLineString') return [];
  const flat = rf.getFlatCoordinates();
  if (type === 'LineString') return flat.length >= 4 ? [flat] : [];
  const out: number[][] = [];
  let offset = 0;
  for (const end of rf.getEnds() as number[]) {
    if (end - offset >= 4) out.push(flat.slice(offset, end));
    offset = end;
  }
  return out;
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

/** Emprise [minx, miny, maxx, maxy] d'une suite de coordonnées x, y. */
function flatExtent(flat: number[]): [number, number, number, number] {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (let i = 0; i < flat.length; i += 2) {
    if (flat[i] < x0) x0 = flat[i];
    if (flat[i] > x1) x1 = flat[i];
    if (flat[i + 1] < y0) y0 = flat[i + 1];
    if (flat[i + 1] > y1) y1 = flat[i + 1];
  }
  return [x0, y0, x1, y1];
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
  // Emprises écartées de plus de `tol` : aucun sommet ne peut être assez près (même résultat,
  // sans le calcul de toutes les distances).
  const a = flatExtent(line);
  const b = flatExtent(ref);
  if (a[0] - tol > b[2] || b[0] - tol > a[2] || a[1] - tol > b[3] || b[1] - tol > a[3]) return false;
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

function perimeter(flat: number[], ends: number[]): number {
  let start = 0;
  let sum = 0;
  for (const end of ends) {
    sum += lineLength(flat.slice(start, end));
    start = end;
  }
  return sum;
}

/** Corps (points) d'un nom de plan d'eau selon son étendue sur la carte, en mm² (LPO_032, annexe J). */
export function waterAreaSize(areaMm2: number): number {
  const steps: [number, number][] = [[2300, 7], [3600, 8], [5200, 9], [9800, 10], [16_650, 12], [25_000, 14]];
  // La règle descend à 6 pt, mais la caractéristique 37 de l'annexe D va de 7 à 16 pt.
  return steps.find(([max]) => areaMm2 <= max)?.[1] ?? 16;
}

/**
 * Nom d'eau à écrire : le nom principal seul. Le Plan IGN joint les variantes par une barre
 * (« la Pierre Bure/Ruisseau de la Pierre Bure »), que la carte ne doit pas donner (§ 3.3.4), et
 * ajoute à des homonymes la nature de l'objet (« Marchais Noir (Mare) »), que le symbole dit déjà.
 */
export function mainWaterName(raw: unknown): string {
  return String(raw ?? '')
    .split('/')[0]
    .replace(/\s*\([^)]*\)\s*$/, '')
    .trim();
}

/** Surface en eau que traverse un cours d'eau : `width` en unités de tuile, `name` si c'est un lac. */
interface WaterSurface {
  zone: Zone;
  width: number;
  name: string;
}

const RIVER_SURFACES = new Set(['SURFACE_D_EAU', 'SURFACE_D_EAU_TEMP', 'BASSIN', 'ZONE_D_ESTRAN', 'ZONE_MARINE']);

/**
 * Découpe le tracé d'un cours d'eau selon ce qui le figure : `line` (trait, ou surface trop étroite),
 * `surface` (surface en eau d'au moins 25 m) ou `lake` (plan d'eau d'un autre nom, qui a le sien).
 * Un morceau de moins de `minRun` suit son voisin : un étang de moulin ne change pas la casse du nom.
 */
function splitBySurface(
  flat: number[],
  name: string,
  surfaces: WaterSurface[],
  minWidth: number,
  minRun: number,
): { kind: 'line' | 'surface' | 'lake'; flat: number[]; width: number }[] {
  type Run = { kind: 'line' | 'surface' | 'lake'; from: number; to: number; length: number; width: number };
  const runs: Run[] = [];
  for (let i = 2; i < flat.length; i += 2) {
    const mx = (flat[i - 2] + flat[i]) / 2;
    const my = (flat[i - 1] + flat[i + 1]) / 2;
    const length = Math.hypot(flat[i] - flat[i - 2], flat[i + 1] - flat[i - 1]);
    const s = surfaces.find((w) => zoneContains(w.zone, mx, my));
    const lake = s !== undefined && s.name !== '' && s.name !== name;
    const kind = lake ? 'lake' : s && s.width >= minWidth ? 'surface' : 'line';
    const last = runs[runs.length - 1];
    const width = kind === 'surface' && s ? s.width * length : 0;
    if (last?.kind === kind) {
      last.to = i;
      last.length += length;
      last.width += width;
    } else runs.push({ kind, from: i - 2, to: i, length, width });
  }
  while (runs.length > 1) {
    let k = 0;
    runs.forEach((r, i) => {
      if (r.length < runs[k].length) k = i;
    });
    if (runs[k].length >= minRun) break;
    // Le plus court rejoint le plus long de ses voisins, puis les voisins de même nature se joignent.
    const into = k === 0 ? 1 : k === runs.length - 1 ? k - 1 : runs[k - 1].length >= runs[k + 1].length ? k - 1 : k + 1;
    const joined: Run = { ...runs[into], from: Math.min(runs[k].from, runs[into].from), to: Math.max(runs[k].to, runs[into].to) };
    // Largeur : moyenne pondérée, étendue à la longueur ajoutée.
    joined.width = (joined.width / joined.length) * (joined.length + runs[k].length);
    joined.length += runs[k].length;
    const at = Math.min(k, into);
    runs.splice(at, 2, joined);
    for (const i of [at + 1, at]) {
      if (i > 0 && runs[i]?.kind === runs[i - 1].kind) {
        const [a, b] = [runs[i - 1], runs[i]];
        runs.splice(i - 1, 2, { kind: a.kind, from: a.from, to: b.to, length: a.length + b.length, width: a.width + b.width });
      }
    }
  }
  return runs.map((r) => ({ kind: r.kind, flat: flat.slice(r.from, r.to + 2), width: r.length > 0 ? r.width / r.length : 0 }));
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
 * Un cours d'eau large y est dessiné en surface : son nom passe en capitales sur cette partie, dans
 * les rives s'il y tient (LPO_001), et ne s'écrit pas dans un lac qui a le sien.
 *
 * De même, les lacs et étangs nommés (`hydro_surf` avec `toponyme`) reçoivent leur nom dans
 * l'eau, au point intérieur du plus grand morceau de la tuile (couche `toponyme_dtm50_eau_surf`),
 * ou au nord-est du plan d'eau s'il est trop petit pour le porter (LPO_006, LPO_005).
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
  const surfaces: WaterSurface[] = [];
  const canals = new Set<string>();
  for (const f of features) {
    const rf = f as RenderFeature;
    const layer = rf.get('layer');
    if (layer === 'toponyme_hydro_lin') {
      const name = mainWaterName(rf.get('texte'));
      if (!name) continue;
      if (!lineTypo.has(name)) lineTypo.set(name, String(rf.get('txt_typo') ?? ''));
      const list = ignLines.get(name) ?? [];
      list.push(rf.getFlatCoordinates());
      ignLines.set(name, list);
    } else if (layer === 'toponyme_hydro_ponc') {
      const name = mainWaterName(rf.get('texte'));
      if (name && !pointTypo.has(name)) pointTypo.set(name, String(rf.get('txt_typo') ?? ''));
    } else if (layer === 'hydro_reseau') {
      const name = mainWaterName(rf.get('toponyme'));
      const parts = partsOf(rf);
      if (!parts.length) continue;
      const list = name ? (lines.get(name) ?? []) : unnamed;
      list.push(...parts);
      if (name) lines.set(name, list);
      if (name && rf.get('symbo') === 'CANAL') canals.add(name);
    } else if (layer === 'hydro_surf' && rf.getType() === 'Polygon') {
      const name = mainWaterName(rf.get('toponyme'));
      const flat = rf.getFlatCoordinates();
      const ringEnds = rf.getEnds() as number[];
      const area = polygonArea(flat, ringEnds);
      if (RIVER_SURFACES.has(String(rf.get('symbo') ?? ''))) {
        const zone: Zone = { flat, endss: inflateEnds(flat, ringEnds), extent: rf.getExtent() };
        // Largeur moyenne d'une surface allongée : deux fois son aire sur son pourtour.
        surfaces.push({ zone, width: (2 * area) / Math.max(perimeter(flat, ringEnds), 1), name });
      }
      if (!name) continue;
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
    const typo = lineTypo.get(name) ?? '';
    const k = groundPerUnit((tileExtent[1] + tileExtent[3]) / 2);
    const lengthM = merged.reduce((sum, l) => sum + lineLength(l), 0) * k;
    const pieces = merged.flatMap((l) => splitBySurface(l, name, surfaces, SURFACE_RIVER_MIN_WIDTH_M / k, SURFACE_RIVER_MIN_RUN_M / k));
    for (const kind of ['line', 'surface'] as const) {
      const kept = pieces.filter((p) => p.kind === kind);
      if (!kept.length) continue;
      const flat: number[] = [];
      const ends: number[] = [];
      let widthSum = 0;
      let lengthSum = 0;
      for (const p of kept) {
        flat.push(...p.flat);
        ends.push(flat.length);
        const length = lineLength(p.flat);
        widthSum += p.width * length;
        lengthSum += length;
      }
      const props: Record<string, unknown> = {
        layer: WATER_LINE_NAME_LAYER,
        texte: name,
        txt_typo: typo,
        [WATER_MAJOR]: lengthM >= MAJOR_RIVER_LENGTH_M || sizeOf(typo, false) >= 8,
      };
      if (canals.has(name)) props.symbo = 'CANAL';
      if (kind === 'surface') props[WATER_SURFACE_WIDTH] = lengthSum > 0 ? (widthSum / lengthSum) * k : 0;
      features.push(new RenderFeature(kept.length === 1 ? 'LineString' : 'MultiLineString', flat, ends, 2, props, undefined));
    }
    replaced.add(name);
  }
  for (const [name, { rf, area }] of areas) {
    // Un plan d'eau nommé comme un cours d'eau de la tuile (rivière large) : nom déjà sur le tracé.
    if (lines.has(name)) continue;
    const typo = pointTypo.get(name) ?? lineTypo.get(name) ?? '';
    const e = rf.getExtent();
    const k = groundPerUnit((e[1] + e[3]) / 2);
    const mmToUnits = GROUND_M_PER_MM / k;
    // Corps selon l'étendue (LPO_032) ; celle d'un lac coupé par la tuile est inconnue : au moins le
    // corps de sa classe IGN.
    const whole = e[0] > tileExtent[0] && e[1] > tileExtent[1] && e[2] < tileExtent[2] && e[3] < tileExtent[3];
    const byArea = waterAreaSize(area / mmToUnits ** 2);
    const size = whole ? byArea : Math.max(byArea, sizeOf(typo, true));
    const textW = (name.length * size * PT_MM * CONDENSED_CHAR_WIDTH + 1) * mmToUnits;
    const textH = (size * PT_MM + 0.5) * mmToUnits;
    const ip = rf.getFlatInteriorPoint();
    const flat = rf.getFlatCoordinates();
    const endss = inflateEnds(flat, rf.getEnds() as number[]);
    const zone: Zone = { flat, endss, extent: e };
    const [x, y] = ip;
    // Mare plus petite que son symbole ponctuel, entière dans la tuile : point et nom de point.
    const pondMax = SMALL_POND_MM * mmToUnits;
    if (whole && e[2] - e[0] < pondMax && e[3] - e[1] < pondMax) {
      features.push(
        new RenderFeature('Point', [x, y], [], 2, { layer: 'hydro_ponc', symbo: SMALL_POND }, undefined),
        new RenderFeature('Point', [x, y], [], 2, { layer: WATER_AREA_NAME_LAYER, symbo: SMALL_POND, texte: name, txt_typo: typo }, undefined),
      );
      replaced.add(name);
      continue;
    }
    const fitsAt = (cx: number, cy: number) =>
      inside(tileExtent, cx, cy) &&
      [-0.5, -0.25, 0, 0.25, 0.5].every((dx) => [-0.5, 0.5].every((dy) => zoneContains(zone, cx + dx * textW, cy + dy * textH)));
    // Dans l'eau, à la place la plus proche du point intérieur où le nom tient en entier.
    const spot = fitsAt(x, y) ? [0, 0] : fitCandidates(mmToUnits).find(([dx, dy]) => fitsAt(x + dx, y + dy));
    const props: Record<string, unknown> = {
      layer: WATER_AREA_NAME_LAYER,
      texte: name,
      txt_typo: typo,
      [WATER_AREA_SIZE]: size,
      [WATER_MAJOR]: area * k * k >= MAJOR_LAKE_AREA_M2 || size >= 8,
    };
    if (!whole) props[WATER_AREA_CUT] = true;
    if (spot) features.push(new RenderFeature('Point', [x + spot[0], y + spot[1]], [], 2, props, undefined));
    else {
      // Hors du plan d'eau, au nord-est : point de la rive le plus au nord-est.
      props[LABEL_ANCHOR] = 'ne';
      let at = 0;
      for (let i = 2; i < endss[0][0]; i += 2) if (flat[i] + flat[i + 1] > flat[at] + flat[at + 1]) at = i;
      const margin = (tileExtent[2] - tileExtent[0]) * 0.002;
      const px = Math.min(Math.max(flat[at], tileExtent[0] + margin), tileExtent[2] - margin);
      const py = Math.min(Math.max(flat[at + 1], tileExtent[1] + margin), tileExtent[3] - margin);
      features.push(new RenderFeature('Point', [px, py], [], 2, props, undefined));
    }
    replaced.add(name);
  }
  if (!replaced.size) return;
  for (const f of features) {
    const rf = f as RenderFeature;
    const layer = rf.get('layer');
    if ((layer === 'toponyme_hydro_lin' || layer === 'toponyme_hydro_ponc') && replaced.has(mainWaterName(rf.get('texte')))) {
      rf.getProperties()[WATER_NAME_REPLACED] = true;
    }
  }
}
