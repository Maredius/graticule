/**
 * Obstacles à la navigation aérienne du SIA (AIP France, ENR 5.4) pour le simili DTM50.
 *
 * Catalogue DTM50 (DGIWG 252-2), § 2.2.2 : tout ouvrage de 46 m ou plus est un obstacle vertical
 * (VO). Son symbole ordinaire est remplacé par un symbole d'obstacle bleu 072, et il est écrit
 * avec son nom, l'altitude de son sommet (ZVH) et sa hauteur au-dessus du sol (HGT, entre
 * parenthèses). Les points du Plan IGN n'ont pas de hauteur : la liste du SIA (obstacles de
 * plus de 50 m hors agglomération et 100 m en agglomération, hors zones de dégagement des
 * aérodromes) fournit les obstacles, leurs hauteurs et leur nature.
 *
 * Doublons : un point du Plan IGN (éolienne, antenne, cheminée, château d'eau, clocher…) qui
 * correspond à un obstacle du SIA n'est pas dessiné ; seul le symbole d'obstacle l'est.
 *
 * Le fichier `public/dtm50/obstacles-sia.json` est produit par `scripts/sia-obstacles.py` à
 * partir du fichier xlsx publié à chaque cycle AIRAC.
 */

import Feature from 'ol/Feature.js';
import Point from 'ol/geom/Point.js';
import { fromLonLat, toLonLat, type ProjectionLike } from 'ol/proj.js';
import type { FeatureLike } from 'ol/Feature.js';
import type RenderFeature from 'ol/render/Feature.js';

/** Nature d'un obstacle, ramenée à quelques familles (nom écrit et symbole). */
export type ObstacleKind =
  | 'eolienne'
  | 'pylone'
  | 'mat'
  | 'antenne'
  | 'chateau_eau'
  | 'cheminee'
  | 'torchere'
  | 'phare'
  | 'eglise'
  | 'grue'
  | 'silo'
  | 'centrale'
  | 'pile_pont'
  | 'cable'
  | 'terril'
  | 'tour'
  | 'batiment'
  | 'autre';

/** Nom écrit (singulier, pluriel) de chaque nature (catalogue § 2.2.2.1). */
export const OBSTACLE_NAMES: Record<ObstacleKind, [string, string]> = {
  eolienne: ['éolienne', 'éoliennes'],
  pylone: ['pylône', 'pylônes'],
  mat: ['mât', 'mâts'],
  antenne: ['antenne', 'antennes'],
  chateau_eau: ["château d'eau", "châteaux d'eau"],
  cheminee: ['cheminée', 'cheminées'],
  torchere: ['torchère', 'torchères'],
  phare: ['phare', 'phares'],
  eglise: ['église', 'églises'],
  grue: ['grue', 'grues'],
  silo: ['silo', 'silos'],
  centrale: ['centrale', 'centrales'],
  pile_pont: ['pile de pont', 'piles de pont'],
  cable: ['câble', 'câbles'],
  terril: ['terril', 'terrils'],
  tour: ['tour', 'tours'],
  batiment: ['bâtiment', 'bâtiments'],
  autre: ['', ''],
};

export interface SiaObstacle {
  id: string;
  lon: number;
  lat: number;
  /** Hauteur au-dessus du sol (m). */
  hgt: number;
  /** Altitude du sommet (m). */
  zvh: number;
  kind: ObstacleKind;
  /** Balisage lumineux. */
  lit: boolean;
}

export interface SiaObstacleFile {
  /** Date du cycle AIRAC (AAAA-MM-JJ). */
  cycle: string;
  fields: string[];
  /** [id, lon, lat, hgt, zvh, kind, lit (0/1)] */
  data: [string, number, number, number, number, ObstacleKind, number][];
}

/** Seuil du catalogue (§ 2.2.2). */
export const VO_MIN_HEIGHT_M = 46;

/** Propriété posée sur un objet du Plan IGN représenté par un obstacle du SIA. */
export const COVERED_BY_SIA = 'dtm50_obstacle_sia';

/** Distance au sol en dessous de laquelle un point du Plan IGN est l'obstacle du SIA. */
const MATCH_DISTANCE_M = 120;

/** Points du Plan IGN susceptibles d'être des obstacles (couche `bati_ponc`). */
const IGN_OBSTACLE_POINTS: Record<string, 'eolienne' | 'other'> = {
  EOLIENNE: 'eolienne',
  ANTENNE: 'other',
  TOUR_HERTZIENNE: 'other',
  PYLONE_METEO: 'other',
  TOUR_GUET: 'other',
  CHEMINEE: 'other',
  TORCHERE: 'other',
  CHATEAU_EAU_PONC: 'other',
  CLOCHER: 'other',
  EGLISE: 'other',
  TOUR_MOULIN_PONC: 'other',
  SILO_PONC: 'other',
  PHARE: 'other',
};

/** Bâtiments du Plan IGN dont le pictogramme est remplacé (couche `bati_surf`). */
const IGN_OBSTACLE_BUILDINGS = new Set([
  'CHATEAU_EAU_SURF',
  'TOUR_MOULIN_SURF',
  'EGLISE_SURF',
  'CHAPELLE_SURF',
  'CHRETIEN_SURF',
  'MONUMENT_SURF',
  'SILO_SURF',
]);

let obstacles: SiaObstacle[] = [];
let cycle = '';
let loading: Promise<void> | null = null;
/** Index par mailles de 0,01° (environ 1 km). */
const grid = new Map<string, SiaObstacle[]>();

function cellKey(lon: number, lat: number): string {
  return `${Math.floor(lon * 100)}|${Math.floor(lat * 100)}`;
}

/** Charge (une fois) la liste des obstacles ; jamais en échec (liste vide si indisponible). */
export function loadSiaObstacles(): Promise<void> {
  if (!loading) {
    loading = (async () => {
      try {
        const res = await fetch(`${import.meta.env.BASE_URL}dtm50/obstacles-sia.json`);
        if (!res.ok) return;
        const file = (await res.json()) as SiaObstacleFile;
        cycle = file.cycle ?? '';
        obstacles = file.data
          .map(([id, lon, lat, hgt, zvh, kind, lit]) => ({
            id,
            lon,
            lat,
            hgt,
            zvh,
            kind: kind in OBSTACLE_NAMES ? kind : 'autre',
            lit: lit === 1,
          }))
          .filter((o) => o.hgt >= VO_MIN_HEIGHT_M);
        for (const o of obstacles) {
          const key = cellKey(o.lon, o.lat);
          const list = grid.get(key);
          if (list) list.push(o);
          else grid.set(key, [o]);
        }
      } catch (err) {
        console.warn('[SIG-Graticule] Obstacles SIA indisponibles :', err);
      }
    })();
  }
  return loading;
}

/** Date du cycle AIRAC des obstacles (AAAA-MM-JJ), vide tant qu'ils ne sont pas chargés. */
export function siaCycle(): string {
  return cycle;
}

/** Mention de source exigée par la licence du SIA. */
export function siaAttribution(): string {
  if (!obstacles.length) return '';
  const [y, m, d] = cycle.split('-');
  return `obstacles : Service de l'Information Aéronautique (SIA), mise à jour du ${d}/${m}/${y}`;
}

function distanceM(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const kx = 111_320 * Math.cos((((lat1 + lat2) / 2) * Math.PI) / 180);
  return Math.hypot((lon2 - lon1) * kx, (lat2 - lat1) * 110_574);
}

/** Obstacle du SIA le plus proche d'un point (lon/lat), dans la distance de correspondance. */
function nearestObstacle(lon: number, lat: number, windTurbine: boolean | null): SiaObstacle | null {
  const cx = Math.floor(lon * 100);
  const cy = Math.floor(lat * 100);
  let best: SiaObstacle | null = null;
  let bestD = MATCH_DISTANCE_M;
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (const o of grid.get(`${cx + dx}|${cy + dy}`) ?? []) {
        // Une éolienne du Plan IGN ne correspond qu'à une éolienne du SIA, et inversement.
        if (windTurbine !== null && (o.kind === 'eolienne') !== windTurbine) continue;
        const d = distanceM(lon, lat, o.lon, o.lat);
        if (d < bestD) {
          bestD = d;
          best = o;
        }
      }
    }
  }
  return best;
}

/**
 * Marque les objets d'une tuile du Plan IGN représentés par un obstacle du SIA (doublons) : le
 * style ne dessine pas leur pictogramme. À appeler une fois la liste chargée.
 */
export function markSiaDuplicates(features: FeatureLike[], projection: ProjectionLike): void {
  if (!obstacles.length) return;
  for (const f of features) {
    const rf = f as RenderFeature;
    const layer = rf.get('layer');
    const symbo = String(rf.get('symbo') ?? '');
    let flat: number[] | null = null;
    let windTurbine: boolean | null = null;
    if (layer === 'bati_ponc' && symbo in IGN_OBSTACLE_POINTS) {
      flat = rf.getFlatCoordinates();
      windTurbine = IGN_OBSTACLE_POINTS[symbo] === 'eolienne';
    } else if (layer === 'bati_surf' && IGN_OBSTACLE_BUILDINGS.has(symbo)) {
      flat = typeof rf.getFlatInteriorPoint === 'function' ? rf.getFlatInteriorPoint() : null;
      windTurbine = false;
    }
    if (!flat || flat.length < 2) continue;
    const [lon, lat] = toLonLat([flat[0], flat[1]], projection);
    if (nearestObstacle(lon, lat, windTurbine)) rf.getProperties()[COVERED_BY_SIA] = true;
  }
}

/** Objets OpenLayers des obstacles, dans la projection de la vue. */
export function siaObstacleFeatures(projection: ProjectionLike): Feature<Point>[] {
  return obstacles.map((o) => {
    const f = new Feature(new Point(fromLonLat([o.lon, o.lat], projection)));
    f.setId(o.id);
    f.set('obstacle', o);
    return f;
  });
}
