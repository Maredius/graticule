/**
 * Objets du Plan IGN corrigés d'après la BD TOPO, au chargement des tuiles (Web Mercator, avant
 * reprojection) : la tuile du fichier `bdtopo.pmtiles` qui couvre la tuile du Plan IGN est lue
 * en même temps que les autres données dont le chargement a besoin.
 *
 * - Fossés (Ditch BH030) : le Plan IGN les verse dans ses cours d'eau. Les tronçons du Plan IGN
 *   qui suivent un fossé de la BD TOPO sont retirés, le fossé étant dessiné par la couche
 *   BD TOPO (PO_1488 / PO_1487, voir `bdtopo.ts`).
 * - Dépôts (Storage Depot AM010, PO_1242) : une zone « Divers industriel » du Plan IGN que la
 *   BD TOPO dit entrepôt ou dépôt d'hydrocarbures est marquée (`DEPOT`) et écrite « dépôt ».
 * - Épaves : le Plan IGN les verse dans ses amers ; l'amer est retiré, l'épave étant dessinée par
 *   la couche BD TOPO (PO_1703).
 * - Récifs : le Plan IGN n'en écrit que le nom, centré sur le point ; il est marqué (`REEF_NAME`)
 *   pour être écrit à droite du symbole de la roche (PO_1696).
 */

import RenderFeature from 'ol/render/Feature.js';
import type { FeatureLike } from 'ol/Feature.js';
import type { TileCoord } from 'ol/tilecoord.js';
import { inflateEnds } from 'ol/geom/flat/orient.js';
import { linearRingssContainsXY } from 'ol/geom/flat/contains.js';
import { AGRI_TILES_MAX_ZOOM, AGRI_TILES_MIN_ZOOM, readAgriTileFeatures } from './agri-tiles.ts';

/** Attribut posé sur les objets BD TOPO (même nom que `KIND` dans `bdtopo.ts`). */
const KIND = 'dtm50_bdtopo';

/** Attribut posé sur une zone d'activité du Plan IGN reconnue comme dépôt. */
export const DEPOT = 'dtm50_depot';

/** Attribut posé sur le nom d'un récif dont le symbole est dessiné. */
export const REEF_NAME = 'dtm50_reef_name';

/** Écart au-delà duquel deux points ne sont pas le même objet (mètres au sol). */
const SAME_POINT_M = 10;

/** Écart au-delà duquel un tronçon du Plan IGN n'est pas pris pour le fossé (mètres au sol). */
export const DITCH_MATCH_M = 10;

/**
 * Niveau du Plan IGN à partir duquel les fossés sont retirés des cours d'eau : celui du
 * 1:50 000 (tuiles déclarées en 256 px). Aux petites échelles, où la couche BD TOPO n'est
 * plus dessinée, le cours d'eau reste entier plutôt que de laisser un trou.
 */
export const DITCH_CUT_MIN_ZOOM = 13;

export interface BdtopoOverlay {
  /** Fossés : coordonnées à plat de chaque ligne. */
  ditches: number[][];
  /** Dépôts : anneaux de chaque emprise. */
  depots: { flat: number[]; endss: number[][]; extent: number[] }[];
  /** Épaves et récifs : [x, y]. */
  wrecks: number[][];
  reefs: number[][];
}

const EMPTY: BdtopoOverlay = { ditches: [], depots: [], wrecks: [], reefs: [] };

function lines(rf: RenderFeature): number[][] {
  const flat = rf.getFlatCoordinates();
  const ends = rf.getType() === 'MultiLineString' ? (rf.getEnds() as number[]) : [flat.length];
  const out: number[][] = [];
  let start = 0;
  for (const end of ends) {
    if (end - start >= 4) out.push(flat.slice(start, end));
    start = end;
  }
  return out;
}

/** Objets BD TOPO utiles à la tuile `tileCoord` du Plan IGN (niveau ramené à ceux du fichier). */
export async function loadBdtopoOverlay(tileCoord: TileCoord): Promise<BdtopoOverlay> {
  const [z, x, y] = tileCoord;
  if (z < AGRI_TILES_MIN_ZOOM) return EMPTY;
  const zb = Math.min(z, AGRI_TILES_MAX_ZOOM);
  const shift = z - zb;
  const features = await readAgriTileFeatures('bdtopo', zb, x >> shift, y >> shift);
  return overlayFromFeatures(features);
}

/** Tri des objets d'une tuile BD TOPO (séparé pour les tests). */
export function overlayFromFeatures(features: FeatureLike[]): BdtopoOverlay {
  const out: BdtopoOverlay = { ditches: [], depots: [], wrecks: [], reefs: [] };
  for (const f of features) {
    const kind = f.get(KIND);
    const rf = f as RenderFeature;
    if (kind === 'ditch' || kind === 'ditchDry') {
      if (rf.getType() === 'LineString' || rf.getType() === 'MultiLineString') out.ditches.push(...lines(rf));
    } else if (kind === 'wreck' || kind === 'reef') {
      if (rf.getType() === 'Point') out[kind === 'wreck' ? 'wrecks' : 'reefs'].push(rf.getFlatCoordinates().slice(0, 2));
    } else if (kind === 'depot') {
      if (rf.getType() !== 'Polygon') continue;
      const flat = rf.getFlatCoordinates();
      out.depots.push({ flat, endss: inflateEnds(flat, rf.getEnds() as number[]), extent: rf.getExtent() });
    }
  }
  return out;
}

function segmentDistance2(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const qx = ax + t * dx - px;
  const qy = ay + t * dy - py;
  return qx * qx + qy * qy;
}

function nearDitch(x: number, y: number, ditches: number[][], tol2: number): boolean {
  for (const d of ditches) {
    for (let i = 0; i + 3 < d.length; i += 2) {
      if (segmentDistance2(x, y, d[i], d[i + 1], d[i + 2], d[i + 3]) <= tol2) return true;
    }
  }
  return false;
}

/** Mètres au sol par unité Web Mercator à l'ordonnée `y`. */
function groundPerUnit(y: number): number {
  const lat = 2 * Math.atan(Math.exp(y / 6_378_137)) - Math.PI / 2;
  return Math.cos(lat);
}

/**
 * Retire des cours d'eau du Plan IGN les segments qui suivent un fossé : un segment dont les
 * deux bouts et le milieu sont à moins de `DITCH_MATCH_M` d'un fossé. Les objets touchés sont
 * remplacés dans `features` (un objet entièrement fossé est retiré).
 */
export function cutDitches(features: FeatureLike[], ditches: number[][]): number {
  if (!ditches.length) return 0;
  const dExtents = ditches.map((d) => {
    const e = [Infinity, Infinity, -Infinity, -Infinity];
    for (let i = 0; i < d.length; i += 2) {
      e[0] = Math.min(e[0], d[i]);
      e[1] = Math.min(e[1], d[i + 1]);
      e[2] = Math.max(e[2], d[i]);
      e[3] = Math.max(e[3], d[i + 1]);
    }
    return e;
  });
  let cut = 0;
  for (let n = features.length - 1; n >= 0; n--) {
    const rf = features[n] as RenderFeature;
    const layer = rf.get('layer');
    if (layer !== 'hydro_reseau' && layer !== 'hydro_reseau_sup') continue;
    const type = rf.getType();
    if (type !== 'LineString' && type !== 'MultiLineString') continue;
    const fe = rf.getExtent();
    const tol = DITCH_MATCH_M / groundPerUnit((fe[1] + fe[3]) / 2);
    const near = ditches.filter((_, i) => {
      const e = dExtents[i];
      return e[0] - tol <= fe[2] && e[2] + tol >= fe[0] && e[1] - tol <= fe[3] && e[3] + tol >= fe[1];
    });
    if (!near.length) continue;
    const tol2 = tol * tol;
    const kept: number[][] = [];
    let changed = false;
    for (const l of lines(rf)) {
      let run: number[] = [];
      const pointNear = l.map((_, i) => (i % 2 === 0 ? nearDitch(l[i], l[i + 1], near, tol2) : false));
      for (let i = 0; i + 3 < l.length; i += 2) {
        const drop =
          pointNear[i] && pointNear[i + 2] && nearDitch((l[i] + l[i + 2]) / 2, (l[i + 1] + l[i + 3]) / 2, near, tol2);
        if (drop) {
          changed = true;
          if (run.length >= 4) kept.push(run);
          run = [];
        } else {
          if (!run.length) run.push(l[i], l[i + 1]);
          run.push(l[i + 2], l[i + 3]);
        }
      }
      if (run.length >= 4) kept.push(run);
    }
    if (!changed) continue;
    cut++;
    if (!kept.length) {
      features.splice(n, 1);
      continue;
    }
    const flat: number[] = [];
    const ends: number[] = [];
    for (const k of kept) {
      flat.push(...k);
      ends.push(flat.length);
    }
    features[n] = new RenderFeature(
      kept.length === 1 ? 'LineString' : 'MultiLineString',
      flat,
      ends,
      2,
      rf.getProperties(),
      rf.getId(),
    );
  }
  return cut;
}

/** Retire les amers du Plan IGN qui sont des épaves, et marque les noms de récifs. */
export function matchMarinePoints(features: FeatureLike[], overlay: Pick<BdtopoOverlay, 'wrecks' | 'reefs'>): void {
  if (!overlay.wrecks.length && !overlay.reefs.length) return;
  const near = (rf: RenderFeature, points: number[][]) => {
    const [x, y] = rf.getFlatCoordinates();
    const tol = SAME_POINT_M / groundPerUnit(y);
    return points.some((p) => Math.hypot(p[0] - x, p[1] - y) <= tol);
  };
  for (let n = features.length - 1; n >= 0; n--) {
    const rf = features[n] as RenderFeature;
    if (rf.getType() !== 'Point') continue;
    const layer = rf.get('layer');
    if (layer === 'bati_ponc' && rf.get('symbo') === 'AMER' && near(rf, overlay.wrecks)) features.splice(n, 1);
    else if (layer === 'toponyme_oro_ponc' && near(rf, overlay.reefs)) rf.getProperties()[REEF_NAME] = true;
  }
}

/** Natures du Plan IGN qu'un dépôt de la BD TOPO précise. */
const DEPOT_NATURES = new Set(['Divers industriel']);

/**
 * Marque les zones d'activité du Plan IGN qui sont des dépôts selon la BD TOPO : le centre des
 * sommets du dépôt est dans la zone, ou celui de la zone dans le dépôt.
 */
export function markDepots(features: FeatureLike[], depots: BdtopoOverlay['depots']): number {
  if (!depots.length) return 0;
  let marked = 0;
  for (const f of features) {
    const rf = f as RenderFeature;
    if (rf.get('layer') !== 'bati_zai' || !DEPOT_NATURES.has(String(rf.get('nature')))) continue;
    const type = rf.getType();
    if (type !== 'Polygon') continue;
    const flat = rf.getFlatCoordinates();
    const endss = inflateEnds(flat, rf.getEnds() as number[]);
    const e = rf.getExtent();
    const [cx, cy] = vertexMean(flat);
    for (const d of depots) {
      if (d.extent[0] > e[2] || d.extent[2] < e[0] || d.extent[1] > e[3] || d.extent[3] < e[1]) continue;
      const [dx, dy] = vertexMean(d.flat);
      if (linearRingssContainsXY(flat, 0, endss, 2, dx, dy) || linearRingssContainsXY(d.flat, 0, d.endss, 2, cx, cy)) {
        rf.getProperties()[DEPOT] = true;
        marked++;
        break;
      }
    }
  }
  return marked;
}

function vertexMean(flat: number[]): [number, number] {
  let x = 0;
  let y = 0;
  const n = flat.length / 2;
  for (let i = 0; i < flat.length; i += 2) {
    x += flat[i];
    y += flat[i + 1];
  }
  return [x / n, y / n];
}
