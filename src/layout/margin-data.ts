/**
 * Données externes de l'habillage militaire, chargées de façon asynchrone et mises en cache.
 * Toutes proviennent de la Géoplateforme de l'IGN (données souveraines) :
 *
 * - **Altitudes** : RGE ALTI® (service WMS raster `ELEVATION.ELEVATIONGRIDCOVERAGE.HIGHRES`
 *   au format BIL 32 bits ; repli sur le service de calcul altimétrique), échantillonnées sur
 *   une grille régulière du cadre utile ;
 * - **Limites administratives** : ADMIN EXPRESS (WFS, départements et régions), complétées par
 *   la limite d'État des tuiles vectorielles Plan IGN ;
 * - **Hydrographie des schémas** : cours d'eau principaux, plans d'eau, trait de côte et
 *   frontières lus dans les tuiles vectorielles Plan IGN.
 *
 * Toutes les fonctions échouent « proprement » (résultat `null`) : l'habillage affiche alors
 * une mention « données indisponibles » au lieu de bloquer l'aperçu ou l'export.
 */

import MVT from 'ol/format/MVT.js';
import GeoJSON from 'ol/format/GeoJSON.js';
import type RenderFeature from 'ol/render/Feature.js';
import type Feature from 'ol/Feature.js';
import type Geometry from 'ol/geom/Geometry.js';
import type Polygon from 'ol/geom/Polygon.js';
import type MultiPolygon from 'ol/geom/MultiPolygon.js';
import { toLonLat, fromLonLat } from 'ol/proj.js';
import { PLAN_IGN_TILES_URL } from '../map/basemaps.ts';
import { readPlanIgnTile } from '../map/dtm50/plan-ign-tiles.ts';
import type { NetworkLine } from './objectives.ts';
import { isWaterArea, waterAreas, type WaterArea } from './water-areas.ts';
import { GEOPF_WFS_URL } from '../map/dtm50/wfs.ts';

export interface ElevationGrid {
  cols: number;
  rows: number;
  /** Altitudes en mètres, ligne 0 en haut de la feuille, NaN si inconnue. */
  values: Float32Array;
  min: number;
  max: number;
}

/** Hydrographie principale (schémas des limites, d'assemblage et guide des altitudes). */
export interface HydroData {
  /** Cours d'eau principaux, avec une longueur indicative servant au tri par importance. */
  rivers: Array<{ km: number; line: Array<[number, number]> }>;
  /** Mer, estran, plans d'eau et surfaces en eau des grands fleuves. */
  water: WaterArea[];
  /** Trait de côte. */
  coast: Array<Array<[number, number]>>;
  /** Le trait de côte passe dans la feuille : elle porte de l'eau de marée. */
  tidal: boolean;
  /** Limites d'État sur la zone de l'assemblage. */
  frontiers: Array<Array<[number, number]>>;
  /** Grands axes et voies ferrées autour de la feuille (objectifs, AC § 3.9). */
  network?: NetworkLine[];
}

export interface BoundaryFeature {
  level: number;
  name: string;
  /** Polylignes [lon, lat]. */
  lines: Array<Array<[number, number]>>;
}

/**
 * Découpage de l'emprise en zones séparées par les limites (raster lon/lat) et nom de chaque
 * zone (entité administrative la plus fine la contenant), pour étiqueter le schéma des limites.
 */
export interface BoundaryRegions {
  box: LonLatBox;
  cols: number;
  rows: number;
  /** Numéro de zone par cellule (ligne 0 au nord), -1 sur une limite. */
  ids: Int16Array;
  /** Nom de chaque zone (chaîne vide si inconnu). */
  names: string[];
  /** Noms de chaque zone par niveau administratif (2 : pays, 4 : région, 6 : département). */
  hierarchy?: Array<Record<number, string>>;
}

export interface MarginData {
  elevation: ElevationGrid | null;
  boundaries: BoundaryFeature[] | null;
  regions?: BoundaryRegions | null;
  hydro?: HydroData | null;
  /** Parties encore en cours de chargement (indicateur animé au lieu de « indisponible »). */
  loading?: { elevation?: boolean; boundaries?: boolean; hydro?: boolean };
}

/** Parties demandées : relief, limites (et hydrographie), réseau des objectifs (Plan IGN). */
export interface MarginWant {
  elevation: boolean;
  boundaries: boolean;
  network?: boolean;
}

export interface LonLatBox {
  west: number;
  south: number;
  east: number;
  north: number;
}

/** WMS raster de la Géoplateforme (MNT RGE ALTI® au format BIL). */
const GEOPF_WMS_R_URL = 'https://data.geopf.fr/wms-r/wms';
const RGE_ALTI_LAYER = 'ELEVATION.ELEVATIONGRIDCOVERAGE.HIGHRES';
/** Service de calcul altimétrique (repli : altitudes ponctuelles RGE ALTI®). */
const ALTI_REST_URL = 'https://data.geopf.fr/altimetrie/1.0/calcul/alti/rest/elevation.json';
const ALTI_REST_MAX_POINTS = 5000;
/** Altitude « sans donnée » des services IGN. */
const NODATA_BELOW = -1000;

/** Signal d'abandon après `ms` millisecondes (repli si `AbortSignal.timeout` est absent). */
function timeoutSignal(ms: number): AbortSignal {
  if (typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(), ms);
  return ctrl.signal;
}

function anySignal(a: AbortSignal | undefined, b: AbortSignal): AbortSignal {
  if (!a) return b;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([a, b]);
  return a;
}

// ---------------------------------------------------------------------------
// Altitudes (RGE ALTI®)
// ---------------------------------------------------------------------------

/** Points d'échantillonnage du cadre utile et leur emprise lon/lat. */
function samplePoints(
  sample: (u: number, v: number) => [number, number] | null,
  cols: number,
  rows: number,
): { pts: Array<[number, number] | null>; box: LonLatBox } | null {
  const pts: Array<[number, number] | null> = [];
  const box = { west: Infinity, east: -Infinity, south: Infinity, north: -Infinity };
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const ll = sample((i + 0.5) / cols, (j + 0.5) / rows);
      pts.push(ll);
      if (!ll) continue;
      box.west = Math.min(box.west, ll[0]);
      box.east = Math.max(box.east, ll[0]);
      box.south = Math.min(box.south, ll[1]);
      box.north = Math.max(box.north, ll[1]);
    }
  }
  return Number.isFinite(box.west) ? { pts, box } : null;
}

function toGrid(cols: number, rows: number, values: Float32Array): ElevationGrid | null {
  let min = Infinity;
  let max = -Infinity;
  for (let k = 0; k < values.length; k++) {
    const h = values[k];
    if (!Number.isFinite(h) || h < NODATA_BELOW) {
      values[k] = NaN;
      continue;
    }
    if (h < min) min = h;
    if (h > max) max = h;
  }
  return Number.isFinite(min) ? { cols, rows, values, min, max } : null;
}

/** MNT RGE ALTI® en une requête WMS (flottants 32 bits petit-boutistes, ligne 0 au nord). */
async function elevationFromWms(pts: Array<[number, number] | null>, box: LonLatBox): Promise<Float32Array | null> {
  const pad = Math.max(box.east - box.west, box.north - box.south) * 0.01;
  const west = box.west - pad;
  const east = box.east + pad;
  const south = box.south - pad;
  const north = box.north + pad;
  const kmX = (east - west) * 111.32 * Math.cos((((south + north) / 2) * Math.PI) / 180);
  const kmY = (north - south) * 110.57;
  // Le guide échantillonne environ 65 × 65 points : un raster de 256 px de côté (environ 4 pixels
  // par intervalle) suffit, pour 0,25 Mo au lieu de 2,1 Mo à 768 px.
  const scale = 256 / Math.max(kmX, kmY);
  const width = Math.max(16, Math.round(kmX * scale));
  const height = Math.max(16, Math.round(kmY * scale));
  const params = new URLSearchParams({
    SERVICE: 'WMS',
    VERSION: '1.3.0',
    REQUEST: 'GetMap',
    LAYERS: RGE_ALTI_LAYER,
    STYLES: '',
    CRS: 'EPSG:4326',
    // WMS 1.3.0 en EPSG:4326 : axes latitude, longitude
    BBOX: [south, west, north, east].map((v) => v.toFixed(6)).join(','),
    WIDTH: String(width),
    HEIGHT: String(height),
    FORMAT: 'image/x-bil;bits=32',
  });
  const res = await fetch(`${GEOPF_WMS_R_URL}?${params.toString()}`, { signal: timeoutSignal(30000) });
  if (!res.ok) return null;
  const buf = await res.arrayBuffer();
  if (buf.byteLength !== width * height * 4) return null; // exception XML du service
  const raster = new DataView(buf);
  const out = new Float32Array(pts.length);
  pts.forEach((ll, k) => {
    if (!ll) {
      out[k] = NaN;
      return;
    }
    const i = Math.min(width - 1, Math.max(0, Math.floor(((ll[0] - west) / (east - west)) * width)));
    const j = Math.min(height - 1, Math.max(0, Math.floor(((north - ll[1]) / (north - south)) * height)));
    out[k] = raster.getFloat32((j * width + i) * 4, true);
  });
  return out;
}

/** Repli : altitudes ponctuelles du service de calcul altimétrique, par lots. */
async function elevationFromRest(pts: Array<[number, number] | null>): Promise<Float32Array | null> {
  const out = new Float32Array(pts.length).fill(NaN);
  const idx = pts.map((ll, k) => (ll ? k : -1)).filter((k) => k >= 0);
  for (let s = 0; s < idx.length; s += ALTI_REST_MAX_POINTS) {
    const batch = idx.slice(s, s + ALTI_REST_MAX_POINTS);
    const res = await fetch(ALTI_REST_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        lon: batch.map((k) => (pts[k] as [number, number])[0].toFixed(6)).join('|'),
        lat: batch.map((k) => (pts[k] as [number, number])[1].toFixed(6)).join('|'),
        resource: 'ign_rge_alti_wld',
        delimiter: '|',
        indent: 'false',
        measures: 'false',
        zonly: 'true',
      }),
      signal: timeoutSignal(45000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { elevations?: Array<number | { z?: number }> };
    const z = json.elevations ?? [];
    if (z.length !== batch.length) return null;
    batch.forEach((k, n) => {
      const v = z[n];
      out[k] = typeof v === 'number' ? v : Number(v?.z);
    });
  }
  return out;
}

/**
 * Échantillonne l'altitude sur `cols × rows` points répartis dans le cadre utile.
 * `sample(u, v)` renvoie le [lon, lat] du point de coordonnées normalisées (0..1, origine en haut à gauche).
 */
export async function loadElevationGrid(
  sample: (u: number, v: number) => [number, number] | null,
  cols: number,
  rows: number,
): Promise<ElevationGrid | null> {
  const s = samplePoints(sample, cols, rows);
  if (!s) return null;
  let values: Float32Array | null = null;
  try {
    values = await elevationFromWms(s.pts, s.box);
  } catch {
    values = null;
  }
  const grid = values ? toGrid(cols, rows, values) : null;
  if (grid) return grid;
  try {
    values = await elevationFromRest(s.pts);
  } catch {
    values = null;
  }
  return values ? toGrid(cols, rows, values) : null;
}

// ---------------------------------------------------------------------------
// Tuiles vectorielles Plan IGN (limites d'État, côte, hydrographie principale)
// ---------------------------------------------------------------------------

const WEB_MERCATOR_HALF = 20037508.342789244;
const PLAN_IGN_LAYERS = [
  'limite_lin',
  'hydro_reseau',
  'hydro_reseau_sup',
  'hydro_surf',
  // Trait de côte (note de navigation, à partir du niveau 12)
  'hydro_laisse',
  'ocs_nature_sol_surf',
  // Réseau des objectifs en bord de cadre (AC § 3.9)
  'routier_route',
  'routier_route_sou',
  'routier_route_sup',
  'ferre',
  'ferre_sou',
  'ferre_sup',
];
const planIgnFormat = new MVT({ layers: PLAN_IGN_LAYERS });
const planIgnTileCache = new Map<string, Promise<RenderFeature[] | null>>();
const PLAN_IGN_TILE_CACHE_MAX = 200;
const PLAN_IGN_MAX_TILES = 49;

function planIgnTile(z: number, x: number, y: number, signal?: AbortSignal): Promise<RenderFeature[] | null> {
  const key = `${z}/${x}/${y}`;
  const hit = planIgnTileCache.get(key);
  if (hit) return hit;
  const job = (async (): Promise<RenderFeature[] | null> => {
    try {
      // Copie servie avec le site d'abord (tiles/plan-ign.pmtiles), data.geopf.fr sinon.
      let buf = await readPlanIgnTile('plan-ign', z, x, y);
      if (!buf) {
        const url = PLAN_IGN_TILES_URL.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y));
        const res = await fetch(url, { signal: anySignal(signal, timeoutSignal(20000)) });
        // Tuile absente (mer, hors couverture) : vide, pas un échec
        if (res.status === 404 || res.status === 204) return [];
        if (!res.ok) return null;
        buf = await res.arrayBuffer();
      }
      if (buf.byteLength === 0) return [];
      const size = (2 * WEB_MERCATOR_HALF) / 2 ** z;
      const extent = [-WEB_MERCATOR_HALF + x * size, WEB_MERCATOR_HALF - (y + 1) * size, -WEB_MERCATOR_HALF + (x + 1) * size, WEB_MERCATOR_HALF - y * size];
      return planIgnFormat.readFeatures(buf, { extent, featureProjection: 'EPSG:3857' }) as RenderFeature[];
    } catch {
      return null;
    }
  })().then((d) => {
    if (!d) planIgnTileCache.delete(key);
    return d;
  });
  planIgnTileCache.set(key, job);
  if (planIgnTileCache.size > PLAN_IGN_TILE_CACHE_MAX) {
    const first = planIgnTileCache.keys().next().value;
    if (first !== undefined) planIgnTileCache.delete(first);
  }
  return job;
}

/** Niveau de tuile adapté à l'emprise (au plus `PLAN_IGN_MAX_TILES` tuiles). */
function planIgnTileRange(box: LonLatBox): { z: number; x0: number; x1: number; y0: number; y1: number } | null {
  const [mx0, my1] = fromLonLat([box.west, box.north]);
  const [mx1, my0] = fromLonLat([box.east, box.south]);
  for (let z = 11; z >= 6; z--) {
    const size = (2 * WEB_MERCATOR_HALF) / 2 ** z;
    const x0 = Math.floor((mx0 + WEB_MERCATOR_HALF) / size);
    const x1 = Math.floor((mx1 + WEB_MERCATOR_HALF) / size);
    const y0 = Math.floor((WEB_MERCATOR_HALF - my1) / size);
    const y1 = Math.floor((WEB_MERCATOR_HALF - my0) / size);
    if ((x1 - x0 + 1) * (y1 - y0 + 1) <= PLAN_IGN_MAX_TILES) return { z, x0, x1, y0, y1 };
  }
  return null;
}

/** Polylignes [lon, lat] d'un objet de tuile (lignes, ou contours des surfaces). */
function renderFeatureLines(f: RenderFeature): Array<Array<[number, number]>> {
  const flat = f.getFlatCoordinates();
  const stride = f.getStride();
  const type = f.getType();
  const ends: number[] = type === 'LineString' || type === 'Point' ? [flat.length] : (f.getEnds() as number[]).flat();
  const out: Array<Array<[number, number]>> = [];
  let start = 0;
  for (const end of ends) {
    const line: Array<[number, number]> = [];
    for (let k = start; k < end; k += stride) {
      const ll = toLonLat([flat[k], flat[k + 1]]);
      line.push([ll[0], ll[1]]);
    }
    if (line.length > 1) out.push(line);
    start = end;
  }
  return out;
}

interface PlanIgnContext {
  /** Grands axes routiers et voies ferrées (objectifs en bord de cadre, AC § 3.9). */
  network: NetworkLine[];
  frontiers: Array<Array<[number, number]>>;
  coast: Array<Array<[number, number]>>;
  rivers: Array<{ km: number; line: Array<[number, number]> }>;
  water: WaterArea[];
}

/** Longueur indicative par classe de cours d'eau (tri des schémas, pas une mesure). */
const RIVER_CLASS_KM: Record<string, number> = { COURS_D_EAU_LAR: 100, CANAL: 60, COURS_D_EAU_MOY: 40 };

/**
 * Rang d'un tronçon pour les objectifs (AC § 3.9.4.1) : voies ferrées exploitées, autoroutes,
 * routes à plusieurs voies ou numérotées (principales, régionales) ; `null` sinon.
 */
function networkRank(kind: 'rail' | 'road', base: string): number | null {
  if (kind === 'rail') return /^VF_[1-4]$|^VF_FERRO_ROUTIER$/.test(base) ? 0 : null;
  if (base.startsWith('AUTOROU_')) return 0;
  if (base.startsWith('BRET_AUTO_') || /_4$/.test(base)) return 1;
  if (/^PRINCIPALE_[1-3]$/.test(base) || base === 'BRET_PRINCIPALE') return 2;
  if (/^REGIONALE_[1-3]$/.test(base) || base === 'BRET_REGIONALE' || /^LOCALE_[23]$/.test(base)) return 3;
  return null;
}

async function loadPlanIgnContext(box: LonLatBox, signal?: AbortSignal): Promise<PlanIgnContext | null> {
  const range = planIgnTileRange(box);
  if (!range) return null;
  const jobs: Array<Promise<RenderFeature[] | null>> = [];
  const extents: number[][] = [];
  const size = (2 * WEB_MERCATOR_HALF) / 2 ** range.z;
  for (let y = range.y0; y <= range.y1; y++) {
    for (let x = range.x0; x <= range.x1; x++) {
      jobs.push(planIgnTile(range.z, x, y, signal));
      extents.push([-WEB_MERCATOR_HALF + x * size, WEB_MERCATOR_HALF - (y + 1) * size, -WEB_MERCATOR_HALF + (x + 1) * size, WEB_MERCATOR_HALF - y * size]);
    }
  }
  const tiles = await Promise.all(jobs);
  if (tiles.every((t) => t === null)) return null;
  const ctx: PlanIgnContext = { network: [], frontiers: [], coast: [], rivers: [], water: [] };
  for (const [n, features] of tiles.entries()) {
    for (const f of features ?? []) {
      const layer = String(f.get('layer') ?? '');
      const symbo = String(f.get('symbo') ?? '').replace(/_SUP$/, '');
      if (layer === 'limite_lin') {
        if (symbo === 'LIM_ETAT' || symbo === 'LIM_ETAT_ETRANGER') ctx.frontiers.push(...renderFeatureLines(f));
        else if (symbo === 'LIM_COTE') ctx.coast.push(...renderFeatureLines(f));
      } else if (layer === 'hydro_reseau' || layer === 'hydro_reseau_sup') {
        const km = RIVER_CLASS_KM[symbo];
        if (km) for (const line of renderFeatureLines(f)) ctx.rivers.push({ km, line });
      } else if (/^routier_route(_sou|_sup)?$/.test(layer) || /^ferre(_sou|_sup)?$/.test(layer)) {
        const base = String(f.get('symbo') ?? '').replace(/_(SOU|SUP)$/, '');
        const rank = networkRank(layer.startsWith('ferre') ? 'rail' : 'road', base);
        if (rank !== null) {
          const kind = layer.startsWith('ferre') ? 'rail' : 'road';
          for (const line of renderFeatureLines(f)) ctx.network.push({ kind, rank, line });
        }
      } else if (isWaterArea(layer, symbo)) {
        ctx.water.push(...waterAreas(f, extents[n], layer === 'ocs_nature_sol_surf' || symbo === 'ZONE_D_ESTRAN'));
      }
    }
  }
  return ctx;
}

// ---------------------------------------------------------------------------
// Limites administratives (ADMIN EXPRESS)
// ---------------------------------------------------------------------------

const ADMIN_EXPRESS = 'ADMINEXPRESS-COG-CARTO.LATEST';

interface AdminUnit {
  level: number;
  name: string;
  /** Code de la région (départements et régions). */
  region: string;
  /** Polygones [lon, lat] : contours extérieurs et trous. */
  polygons: Array<Array<Array<[number, number]>>>;
}

function prop(f: Feature<Geometry>, ...keys: string[]): string {
  for (const k of keys) {
    const v = f.get(k) ?? f.get(k.toUpperCase());
    if (v !== undefined && v !== null && String(v) !== '') return String(v);
  }
  return '';
}

async function loadAdminUnits(typeName: string, level: number, box: LonLatBox, signal?: AbortSignal): Promise<AdminUnit[] | null> {
  const [x0, y0] = fromLonLat([box.west, box.south]);
  const [x1, y1] = fromLonLat([box.east, box.north]);
  const params = new URLSearchParams({
    SERVICE: 'WFS',
    VERSION: '2.0.0',
    REQUEST: 'GetFeature',
    TYPENAMES: `${ADMIN_EXPRESS}:${typeName}`,
    OUTPUTFORMAT: 'application/json',
    SRSNAME: 'EPSG:3857',
    BBOX: `${[x0, y0, x1, y1].map((v) => v.toFixed(1)).join(',')},EPSG:3857`,
    COUNT: '500',
  });
  try {
    const res = await fetch(`${GEOPF_WFS_URL}?${params.toString()}`, { signal: anySignal(signal, timeoutSignal(30000)) });
    if (!res.ok) return null;
    const json = await res.json();
    const features = new GeoJSON().readFeatures(json, { dataProjection: 'EPSG:3857', featureProjection: 'EPSG:3857' }) as Feature<Geometry>[];
    const out: AdminUnit[] = [];
    for (const f of features) {
      const g = f.getGeometry();
      if (!g) continue;
      const coords =
        g.getType() === 'Polygon'
          ? [(g as Polygon).getCoordinates()]
          : g.getType() === 'MultiPolygon'
            ? (g as MultiPolygon).getCoordinates()
            : [];
      const polygons = coords.map((poly) =>
        poly.map((ring) =>
          ring.map((c) => {
            const ll = toLonLat(c);
            return [ll[0], ll[1]] as [number, number];
          }),
        ),
      );
      // ADMIN EXPRESS 3.2 et suivants : `nom_officiel`, `code_insee_de_la_region` (départements),
      // `code_insee` (régions). Anciens noms d'attributs gardés en repli.
      const region = level === 4 ? prop(f, 'code_insee', 'insee_reg') : prop(f, 'code_insee_de_la_region', 'insee_reg');
      out.push({ level, name: prop(f, 'nom_officiel', 'nom', 'nom_m'), region, polygons });
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Limites servies avec le site (`dtm50/admin/`, fabriquées par `scripts/admin-boundaries.py`
 * à chaque mise en ligne) : un fichier par département, mêmes sommets qu'ADMIN EXPRESS. Les
 * limites de région y sont les tronçons des contours de départements qui bordent une autre
 * région (`e`). `null` si les fichiers manquent (développement local) : lecture en WFS.
 */
interface StaticAdminIndex {
  regions: Record<string, string>;
  departements: Array<{ c: string; b: [number, number, number, number] }>;
}
interface StaticAdminDep {
  c: string;
  n: string;
  r: string;
  p: Array<Array<Array<[number, number]>>>;
  e: Array<Array<[number, number]>>;
}

let staticAdminIndex: Promise<StaticAdminIndex | null> | null = null;
const staticAdminDeps = new Map<string, Promise<StaticAdminDep | null>>();
const ADMIN_BASE = `${import.meta.env.BASE_URL}dtm50/admin/`;

async function fetchJson<T>(url: string, signal?: AbortSignal): Promise<T | null> {
  try {
    const res = await fetch(url, { signal: anySignal(signal, timeoutSignal(30000)) });
    if (!res.ok || !(res.headers.get('content-type') ?? '').includes('json')) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

async function loadStaticAdmin(box: LonLatBox, signal?: AbortSignal): Promise<{ deps: AdminUnit[]; regs: AdminUnit[] } | null> {
  staticAdminIndex ??= fetchJson<StaticAdminIndex>(`${ADMIN_BASE}index.json`).then((i) => {
    if (!i?.departements?.length) staticAdminIndex = null;
    return i?.departements?.length ? i : null;
  });
  const index = await staticAdminIndex;
  if (!index) return null;
  const codes = index.departements
    .filter(({ b }) => b[0] <= box.east && b[2] >= box.west && b[1] <= box.north && b[3] >= box.south)
    .map((d) => d.c);
  const files = await Promise.all(
    codes.map((c) => {
      let job = staticAdminDeps.get(c);
      if (!job) {
        job = fetchJson<StaticAdminDep>(`${ADMIN_BASE}${c}.json`, signal).then((d) => {
          if (!d) staticAdminDeps.delete(c);
          return d;
        });
        staticAdminDeps.set(c, job);
      }
      return job;
    }),
  );
  if (files.some((f) => !f)) return null;
  const deps: AdminUnit[] = [];
  const regLines = new Map<string, Array<Array<[number, number]>>>();
  for (const d of files as StaticAdminDep[]) {
    deps.push({ level: 6, name: d.n, region: d.r, polygons: d.p });
    const lines = regLines.get(d.r) ?? [];
    lines.push(...d.e);
    regLines.set(d.r, lines);
  }
  // Régions : tracés seuls (un « polygone » par tronçon), le nom vient de l'index.
  const regs: AdminUnit[] = [...regLines].map(([r, lines]) => ({ level: 4, name: index.regions[r] ?? '', region: r, polygons: lines.map((l) => [l]) }));
  return { deps, regs };
}

function pointInRing(lon: number, lat: number, ring: Array<[number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function unitContains(u: AdminUnit, lon: number, lat: number): boolean {
  return u.polygons.some((poly) => poly.length > 0 && pointInRing(lon, lat, poly[0]) && !poly.slice(1).some((h) => pointInRing(lon, lat, h)));
}

/** Réponses récentes, réutilisées tant que la feuille reste dans la zone déjà chargée. */
const boundaryCache: Array<{ box: LonLatBox; data: BoundaryFeature[]; regions: BoundaryRegions | null }> = [];
const hydroCache: Array<{ box: LonLatBox; data: Omit<HydroData, 'tidal'> }> = [];

const covers = (c: LonLatBox, box: LonLatBox) => c.west <= box.west && c.east >= box.east && c.south <= box.south && c.north >= box.north;

/**
 * Limites administratives (État, régions, départements) de l'emprise : contours ADMIN EXPRESS
 * des départements (niveau 6) et des régions (niveau 4), limite d'État des tuiles Plan IGN
 * (niveau 2). `onFeatures` est appelé dès les tracés reçus, avant le nommage des zones.
 */
export async function loadAdminBoundaries(
  box: LonLatBox,
  signal?: AbortSignal,
  onFeatures?: (features: BoundaryFeature[]) => void,
): Promise<{ features: BoundaryFeature[]; regions: BoundaryRegions | null } | null> {
  const hit = boundaryCache.find((c) => covers(c.box, box));
  if (hit) return { features: hit.data, regions: hit.regions };
  // Zone élargie de 40 % : les petits déplacements de la feuille réutilisent la même réponse.
  const pad = Math.max(box.east - box.west, box.north - box.south) * 0.4;
  const padded = { west: box.west - pad, east: box.east + pad, south: box.south - pad, north: box.north + pad };
  const [local, plan] = await Promise.all([loadStaticAdmin(padded, signal), loadPlanIgnContext(padded, signal)]);
  const [deps, regs] = local
    ? [local.deps, local.regs]
    : await Promise.all([loadAdminUnits('departement', 6, padded, signal), loadAdminUnits('region', 4, padded, signal)]);
  if (!deps || !regs) return null;
  const out: BoundaryFeature[] = [];
  if (plan?.frontiers.length) out.push({ level: 2, name: '', lines: plan.frontiers });
  for (const u of [...regs, ...deps]) {
    out.push({ level: u.level, name: u.name, lines: u.polygons.flat().filter((r) => r.length > 1) });
  }
  onFeatures?.(out);

  const raw = buildRegions(out, padded);
  const regionName = new Map(regs.map((r) => [r.region, r.name]));
  const names = raw.seeds.map(() => '');
  const hierarchy: Array<Record<number, string>> = raw.seeds.map(() => ({}));
  raw.seeds.forEach(([lon, lat], k) => {
    if (!Number.isFinite(lon)) return;
    const dep = deps.find((d) => unitContains(d, lon, lat));
    if (!dep) return; // hors du territoire national : zone non nommée
    const reg = regionName.get(dep.region) ?? regs.find((r) => unitContains(r, lon, lat))?.name ?? '';
    hierarchy[k] = { 2: 'France', 6: dep.name };
    if (reg) hierarchy[k][4] = reg;
    names[k] = dep.name;
  });
  const regions: BoundaryRegions = { box: raw.box, cols: raw.cols, rows: raw.rows, ids: raw.ids, names, hierarchy };
  boundaryCache.unshift({ box: padded, data: out, regions });
  boundaryCache.length = Math.min(boundaryCache.length, 8);
  return { features: out, regions };
}

/** Niveau à partir duquel le Plan IGN porte la laisse de haute mer. */
const COAST_ZOOM = 12;
const COAST_BATCH = 6;

/**
 * Vrai si la laisse de haute mer passe dans la feuille. Aux niveaux lus pour les schémas, rien ne
 * distingue la mer d'un lac : les tuiles du niveau 12 sont lues là où une étendue d'eau est coupée
 * par sa tuile (mer, grand lac, estran), en s'arrêtant à la première laisse trouvée.
 */
async function crossesCoast(box: LonLatBox, water: WaterArea[], signal?: AbortSignal): Promise<boolean> {
  const inside = ([lon, lat]: [number, number]) => lon >= box.west && lon <= box.east && lat >= box.south && lat <= box.north;
  const tiles = new Map<string, [number, number]>();
  const size = (2 * WEB_MERCATOR_HALF) / 2 ** COAST_ZOOM;
  for (const w of water) {
    if (!w.cut) continue;
    for (const p of w.rings.flat()) {
      if (!inside(p)) continue;
      const [mx, my] = fromLonLat(p);
      const x = Math.floor((mx + WEB_MERCATOR_HALF) / size);
      const y = Math.floor((WEB_MERCATOR_HALF - my) / size);
      tiles.set(`${x}/${y}`, [x, y]);
    }
  }
  const list = [...tiles.values()];
  for (let i = 0; i < list.length; i += COAST_BATCH) {
    const read = await Promise.all(list.slice(i, i + COAST_BATCH).map(([x, y]) => planIgnTile(COAST_ZOOM, x, y, signal)));
    const found = read.some((features) =>
      features?.some(
        (f) =>
          f.get('layer') === 'hydro_laisse' &&
          /^LAISSES?_HAUTES_MERS$/.test(String(f.get('symbo'))) &&
          renderFeatureLines(f).some((line) => line.some(inside)),
      ),
    );
    if (found) return true;
  }
  return false;
}

/**
 * Hydrographie principale et frontières sur la zone de l'assemblage (la feuille et une feuille
 * de chaque côté), lues dans les tuiles vectorielles Plan IGN.
 */
export async function loadHydroContext(box: LonLatBox, signal?: AbortSignal): Promise<HydroData | null> {
  const pad = Math.max(box.east - box.west, box.north - box.south) * 1.05;
  // Réutilisable si le réseau couvre encore une demi-feuille autour (destinations au-delà du cadre)
  const need = { west: box.west - pad / 2, east: box.east + pad / 2, south: box.south - pad / 2, north: box.north + pad / 2 };
  const hit = hydroCache.find((c) => covers(c.box, need));
  if (hit) return { ...hit.data, tidal: await crossesCoast(box, hit.data.water, signal) };
  const padded = { west: box.west - pad, east: box.east + pad, south: box.south - pad, north: box.north + pad };
  const plan = await loadPlanIgnContext(padded, signal);
  if (!plan) return null;
  const hydro = { rivers: plan.rivers, water: plan.water, coast: plan.coast, frontiers: plan.frontiers, network: plan.network };
  hydroCache.unshift({ box: padded, data: hydro });
  hydroCache.length = Math.min(hydroCache.length, 6);
  return { ...hydro, tidal: await crossesCoast(box, hydro.water, signal) };
}

/** Découpe l'emprise en zones (remplissage 4-connexe) séparées par les limites rasterisées. */
function buildRegions(features: BoundaryFeature[], box: LonLatBox): {
  box: LonLatBox;
  cols: number;
  rows: number;
  ids: Int16Array;
  seeds: Array<[number, number]>;
} {
  const cols = 120;
  const rows = 120;
  const ids = new Int16Array(cols * rows).fill(-2);
  const toCell = (lon: number, lat: number): [number, number] => [
    Math.floor(((lon - box.west) / (box.east - box.west)) * cols),
    Math.floor(((box.north - lat) / (box.north - box.south)) * rows),
  ];
  const wall = (i: number, j: number) => {
    if (i >= 0 && j >= 0 && i < cols && j < rows) ids[j * cols + i] = -1;
  };
  for (const f of features) {
    for (const line of f.lines) {
      for (let k = 1; k < line.length; k++) {
        const [i0, j0] = toCell(line[k - 1][0], line[k - 1][1]);
        const [i1, j1] = toCell(line[k][0], line[k][1]);
        const n = Math.max(Math.abs(i1 - i0), Math.abs(j1 - j0), 1);
        for (let t = 0; t <= n; t++) {
          wall(Math.round(i0 + ((i1 - i0) * t) / n), Math.round(j0 + ((j1 - j0) * t) / n));
        }
      }
    }
  }
  // Distance aux limites (BFS multi-sources) pour placer le point représentatif au cœur de la zone
  const dist = new Int16Array(cols * rows).fill(32767);
  const queue: number[] = [];
  for (let k = 0; k < ids.length; k++) {
    if (ids[k] === -1) {
      dist[k] = 0;
      queue.push(k);
    }
  }
  for (let h = 0; h < queue.length; h++) {
    const k = queue[h];
    const i = k % cols;
    const j = (k - i) / cols;
    for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const ni = i + di;
      const nj = j + dj;
      if (ni < 0 || nj < 0 || ni >= cols || nj >= rows) continue;
      const nk = nj * cols + ni;
      if (dist[nk] > dist[k] + 1) {
        dist[nk] = dist[k] + 1;
        queue.push(nk);
      }
    }
  }
  const seeds: Array<[number, number]> = [];
  let next = 0;
  for (let start = 0; start < ids.length; start++) {
    if (ids[start] !== -2) continue;
    const id = next++;
    const stack = [start];
    ids[start] = id;
    let best = start;
    let count = 0;
    while (stack.length) {
      const k = stack.pop() as number;
      count++;
      if (dist[k] > dist[best]) best = k;
      const i = k % cols;
      const j = (k - i) / cols;
      for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const ni = i + di;
        const nj = j + dj;
        if (ni < 0 || nj < 0 || ni >= cols || nj >= rows) continue;
        const nk = nj * cols + ni;
        if (ids[nk] === -2) {
          ids[nk] = id;
          stack.push(nk);
        }
      }
    }
    const bi = best % cols;
    const bj = (best - bi) / cols;
    // Zones minuscules (artefacts de rasterisation) : pas de requête de nom
    seeds.push(
      count >= 12
        ? [box.west + ((bi + 0.5) / cols) * (box.east - box.west), box.north - ((bj + 0.5) / rows) * (box.north - box.south)]
        : [NaN, NaN],
    );
  }
  return { box, cols, rows, ids, seeds };
}

// ---------------------------------------------------------------------------
// Cache partagé aperçu / export
// ---------------------------------------------------------------------------

type PartName = 'elevation' | 'boundaries' | 'hydro';

interface PartState<T> {
  value: T | null;
  /** Chargement en cours. */
  running: boolean;
  /** Résultat obtenu (valeur définitive). */
  ok: boolean;
  /** Échecs successifs et échéance de la prochaine tentative. */
  failures: number;
  retryAt: number;
}

interface BoundaryValue {
  features: BoundaryFeature[];
  regions: BoundaryRegions | null;
}

/**
 * Le relief et les limites sont chargés et mis en cache séparément : le guide du relief
 * (une seule requête RGE ALTI) s’affiche sans attendre la réponse, plus lente, des
 * services de la Géoplateforme (WFS ADMIN EXPRESS). En cas d’échec, nouvel essai différé (15 s, 30 s, 60 s, 120 s).
 */
const parts: Record<PartName, Map<string, PartState<unknown>>> = {
  elevation: new Map(),
  boundaries: new Map(),
  hydro: new Map(),
};
const waiters = new Map<string, Array<() => void>>();
const MAX_RETRIES = 4;
const PART_CACHE_MAX = 24;

function getPart<T>(name: PartName, key: string): PartState<T> | undefined {
  return parts[name].get(key) as PartState<T> | undefined;
}

function setPart<T>(name: PartName, key: string, state: PartState<T>): void {
  const map = parts[name];
  map.delete(key);
  map.set(key, state as PartState<unknown>);
  if (map.size > PART_CACHE_MAX) {
    const first = map.keys().next().value;
    if (first !== undefined) map.delete(first);
  }
}

/** La partie doit-elle être (re)chargée ? */
function needsLoad(state: PartState<unknown> | undefined): boolean {
  if (!state) return true;
  if (state.running || state.ok) return false;
  return state.failures <= MAX_RETRIES && Date.now() >= state.retryAt;
}

function isLoading(state: PartState<unknown> | undefined): boolean {
  return !state || state.running || needsLoad(state);
}

/**
 * Données connues pour l'emprise (éventuellement partielles), avec l'état de chargement de
 * chaque partie demandée.
 */
export function getCachedMarginData(
  key: string,
  want: MarginWant = { elevation: true, boundaries: true },
): MarginData {
  const e = getPart<ElevationGrid>('elevation', key);
  const b = getPart<BoundaryValue>('boundaries', key);
  return {
    elevation: e?.value ?? null,
    boundaries: b?.value?.features ?? null,
    regions: b?.value?.regions ?? null,
    hydro: getPart<HydroData>('hydro', key)?.value ?? null,
    loading: {
      elevation: want.elevation && isLoading(e),
      boundaries: want.boundaries && isLoading(b),
      hydro: (want.boundaries || Boolean(want.network)) && isLoading(getPart('hydro', key)),
    },
  };
}

/** Délai (ms) avant la prochaine tentative pour une emprise en échec, sinon `null`. */
export function marginDataRetryIn(key: string): number | null {
  let best: number | null = null;
  for (const name of ['elevation', 'boundaries', 'hydro'] as PartName[]) {
    const st = getPart(name, key);
    if (!st || st.ok || st.running || st.failures > MAX_RETRIES) continue;
    const d = Math.max(0, st.retryAt - Date.now());
    best = best === null ? d : Math.min(best, d);
  }
  return best;
}

function notify(key: string): void {
  (waiters.get(key) ?? []).forEach((fn) => fn());
}

function runPart<T>(name: PartName, key: string, loader: () => Promise<T | null>): void {
  const prev = getPart<T>(name, key);
  setPart<T>(name, key, {
    value: prev?.value ?? null,
    running: true,
    ok: false,
    failures: prev?.failures ?? 0,
    retryAt: 0,
  });
  void loader()
    .catch(() => null)
    .then((value) => {
      const st = getPart<T>(name, key) ?? { value: null, running: true, ok: false, failures: 0, retryAt: 0 };
      if (value !== null) {
        setPart<T>(name, key, { value, running: false, ok: true, failures: 0, retryAt: 0 });
      } else {
        const failures = st.failures + 1;
        setPart<T>(name, key, {
          value: st.value,
          running: false,
          ok: false,
          failures,
          retryAt: failures > MAX_RETRIES ? Infinity : Date.now() + 15000 * 2 ** (failures - 1),
        });
      }
      notify(key);
    });
}

/**
 * Lance le chargement des parties manquantes. `onUpdate` est appelé à chaque étape (relief
 * prêt, tracés des limites reçus, zones nommées) ; la promesse est résolue quand toutes les
 * parties demandées sont réglées (succès ou échec).
 */
export function ensureMarginData(
  key: string,
  sample: (u: number, v: number) => [number, number] | null,
  box: LonLatBox,
  want: MarginWant,
  aspect: number,
  onUpdate?: (data: MarginData) => void,
): Promise<MarginData> {
  if (want.elevation && needsLoad(getPart('elevation', key))) {
    const cols = Math.max(24, Math.round(Math.sqrt(4200 * aspect)));
    const rows = Math.max(24, Math.round(4200 / cols));
    runPart('elevation', key, () => loadElevationGrid(sample, cols, rows));
  }
  if (want.boundaries && needsLoad(getPart('boundaries', key))) {
    runPart<BoundaryValue>('boundaries', key, () =>
      loadAdminBoundaries(box, undefined, (features) => {
        // Tracés reçus : affichés tout de suite, les noms des zones suivront.
        const st = getPart<BoundaryValue>('boundaries', key);
        if (st) {
          st.value = { features, regions: null };
          notify(key);
        }
      }),
    );
  }
  // Hydrographie et frontières de l'assemblage : en parallèle, sans retarder les limites
  if ((want.boundaries || want.network) && needsLoad(getPart('hydro', key))) {
    runPart<HydroData>('hydro', key, () => loadHydroContext(box));
  }
  return new Promise((resolve) => {
    const check = () => {
      const data = getCachedMarginData(key, want);
      onUpdate?.(data);
      const settled = (!want.elevation || !getPart('elevation', key)?.running) &&
        (!want.boundaries || !getPart('boundaries', key)?.running) &&
        (!(want.boundaries || want.network) || !getPart('hydro', key)?.running);
      if (!settled) return;
      const list = (waiters.get(key) ?? []).filter((fn) => fn !== check);
      if (list.length) waiters.set(key, list);
      else waiters.delete(key);
      resolve(data);
    };
    waiters.set(key, [...(waiters.get(key) ?? []), check]);
    check();
  });
}

/** Clé de cache des données d'une emprise (identique à l'écran et à l'export). */
export function marginDataKey(extent: number[], projCode: string, want: MarginWant): string {
  void want; // le relief et les limites ont chacun leur cache sous la même clé d'emprise
  return [projCode, ...extent.map((v) => Math.round(v / 10))].join('|');
}
