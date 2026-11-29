/**
 * Données externes de l'habillage militaire, chargées de façon asynchrone et mises en cache :
 *
 * - **Altitudes** : tuiles « Terrarium » du jeu ouvert *Terrain Tiles* (AWS Open Data,
 *   accès public avec CORS), échantillonnées sur une grille régulière du cadre utile ;
 * - **Limites administratives** : relations OpenStreetMap `boundary=administrative` des
 *   niveaux 2, 4 et 6, interrogées via l'API Overpass et découpées à l'emprise.
 *
 * Toutes les fonctions échouent « proprement » (résultat `null`) : l'habillage affiche alors
 * une mention « données indisponibles » au lieu de bloquer l'aperçu ou l'export.
 */

export interface ElevationGrid {
  cols: number;
  rows: number;
  /** Altitudes en mètres, ligne 0 en haut de la feuille, NaN si inconnue. */
  values: Float32Array;
  min: number;
  max: number;
}

export interface BoundaryFeature {
  level: number;
  name: string;
  /** Polylignes [lon, lat] (géométrie limitée à l'emprise demandée). */
  lines: Array<Array<[number, number]>>;
}

export interface MarginData {
  elevation: ElevationGrid | null;
  boundaries: BoundaryFeature[] | null;
}

export interface LonLatBox {
  west: number;
  south: number;
  east: number;
  north: number;
}

const TERRARIUM_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium';
const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

// ---------------------------------------------------------------------------
// Altitudes (Terrarium)
// ---------------------------------------------------------------------------

function lonLatToTilePx(lon: number, lat: number, z: number): [number, number] {
  const n = 2 ** z;
  const x = ((lon + 180) / 360) * n;
  const latR = (Math.max(-85.0511, Math.min(85.0511, lat)) * Math.PI) / 180;
  const y = ((1 - Math.log(Math.tan(latR) + 1 / Math.cos(latR)) / Math.PI) / 2) * n;
  return [x * 256, y * 256];
}

/** Tuiles décodées mises en cache : un déplacement de la feuille ne recharge que les tuiles nouvelles. */
const tileCache = new Map<string, Promise<Uint8ClampedArray | null>>();
const TILE_CACHE_MAX = 300;

function getTerrariumTile(z: number, x: number, y: number): Promise<Uint8ClampedArray | null> {
  const key = `${z}/${x}/${y}`;
  const hit = tileCache.get(key);
  if (hit) return hit;
  const job = fetchTerrariumTile(z, x, y).then((d) => {
    // Une tuile en échec n'est pas conservée : elle sera redemandée plus tard.
    if (!d) tileCache.delete(key);
    return d;
  });
  tileCache.set(key, job);
  if (tileCache.size > TILE_CACHE_MAX) {
    const first = tileCache.keys().next().value;
    if (first !== undefined) tileCache.delete(first);
  }
  return job;
}

async function fetchTerrariumTile(z: number, x: number, y: number, signal?: AbortSignal): Promise<Uint8ClampedArray | null> {
  try {
    const res = await fetch(`${TERRARIUM_URL}/${z}/${x}/${y}.png`, { signal, mode: 'cors' });
    if (!res.ok) return null;
    const bmp = await createImageBitmap(await res.blob());
    const canvas = new OffscreenCanvas(256, 256);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(bmp, 0, 0);
    bmp.close();
    return ctx.getImageData(0, 0, 256, 256).data;
  } catch {
    return null;
  }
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
  const pts: Array<[number, number] | null> = [];
  let west = Infinity;
  let east = -Infinity;
  let south = Infinity;
  let north = -Infinity;
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const ll = sample((i + 0.5) / cols, (j + 0.5) / rows);
      pts.push(ll);
      if (!ll) continue;
      west = Math.min(west, ll[0]);
      east = Math.max(east, ll[0]);
      south = Math.min(south, ll[1]);
      north = Math.max(north, ll[1]);
    }
  }
  if (!Number.isFinite(west)) return null;

  const span = Math.max(1e-4, east - west, (north - south) * 1.3);
  const z = Math.max(1, Math.min(13, Math.floor(Math.log2((2 * 360) / span))));
  const [x0px, y0px] = lonLatToTilePx(west, north, z);
  const [x1px, y1px] = lonLatToTilePx(east, south, z);
  const tx0 = Math.floor(x0px / 256);
  const ty0 = Math.floor(y0px / 256);
  const tx1 = Math.floor(x1px / 256);
  const ty1 = Math.floor(y1px / 256);
  if ((tx1 - tx0 + 1) * (ty1 - ty0 + 1) > 36) return null;

  const tiles = new Map<string, Uint8ClampedArray | null>();
  const jobs: Array<Promise<void>> = [];
  for (let ty = ty0; ty <= ty1; ty++) {
    for (let tx = tx0; tx <= tx1; tx++) {
      jobs.push(
        getTerrariumTile(z, tx, ty).then((d) => {
          tiles.set(`${tx}/${ty}`, d);
        }),
      );
    }
  }
  await Promise.all(jobs);
  if ([...tiles.values()].every((t) => t === null)) return null;

  const values = new Float32Array(cols * rows);
  let min = Infinity;
  let max = -Infinity;
  pts.forEach((ll, k) => {
    if (!ll) {
      values[k] = NaN;
      return;
    }
    const [px, py] = lonLatToTilePx(ll[0], ll[1], z);
    const tx = Math.floor(px / 256);
    const ty = Math.floor(py / 256);
    const data = tiles.get(`${tx}/${ty}`);
    if (!data) {
      values[k] = NaN;
      return;
    }
    const ix = Math.min(255, Math.max(0, Math.floor(px - tx * 256)));
    const iy = Math.min(255, Math.max(0, Math.floor(py - ty * 256)));
    const o = (iy * 256 + ix) * 4;
    const h = data[o] * 256 + data[o + 1] + data[o + 2] / 256 - 32768;
    values[k] = h;
    if (h < min) min = h;
    if (h > max) max = h;
  });
  if (!Number.isFinite(min)) return null;
  return { cols, rows, values, min, max };
}

// ---------------------------------------------------------------------------
// Limites administratives (OSM / Overpass)
// ---------------------------------------------------------------------------

interface OverpassMember {
  type: string;
  role?: string;
  geometry?: Array<{ lat: number; lon: number } | null>;
}

interface OverpassElement {
  type: string;
  tags?: Record<string, string>;
  members?: OverpassMember[];
}

/** Réponses Overpass récentes, réutilisées tant que la feuille reste dans la zone déjà chargée. */
const boundaryCache: Array<{ box: LonLatBox; data: BoundaryFeature[] }> = [];

export async function loadAdminBoundaries(box: LonLatBox, signal?: AbortSignal): Promise<BoundaryFeature[] | null> {
  const hit = boundaryCache.find(
    (c) => c.box.west <= box.west && c.box.east >= box.east && c.box.south <= box.south && c.box.north >= box.north,
  );
  if (hit) return hit.data;
  // Zone élargie de 40 % : les petits déplacements de la feuille réutilisent la même réponse.
  const pad = Math.max(box.east - box.west, box.north - box.south) * 0.4;
  const s = (box.south - pad).toFixed(5);
  const w = (box.west - pad).toFixed(5);
  const n = (box.north + pad).toFixed(5);
  const e = (box.east + pad).toFixed(5);
  const query =
    `[out:json][timeout:25];` +
    `relation["boundary"="administrative"]["admin_level"~"^(2|4|6)$"](${s},${w},${n},${e});` +
    `out geom(${s},${w},${n},${e});`;

  for (const url of OVERPASS_ENDPOINTS) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        body: new URLSearchParams({ data: query }),
        signal,
      });
      if (!res.ok) continue;
      const json = (await res.json()) as { elements?: OverpassElement[] };
      const out: BoundaryFeature[] = [];
      for (const el of json.elements ?? []) {
        if (el.type !== 'relation' || !el.tags) continue;
        const level = parseInt(el.tags.admin_level ?? '', 10);
        if (!Number.isFinite(level)) continue;
        const name = el.tags['name:fr'] || el.tags.name || '';
        const lines: Array<Array<[number, number]>> = [];
        for (const m of el.members ?? []) {
          if (m.type !== 'way' || !m.geometry) continue;
          let cur: Array<[number, number]> = [];
          for (const g of m.geometry) {
            if (!g) {
              if (cur.length > 1) lines.push(cur);
              cur = [];
              continue;
            }
            cur.push([g.lon, g.lat]);
          }
          if (cur.length > 1) lines.push(cur);
        }
        out.push({ level, name, lines });
      }
      boundaryCache.unshift({
        box: { west: box.west - pad, east: box.east + pad, south: box.south - pad, north: box.north + pad },
        data: out,
      });
      boundaryCache.length = Math.min(boundaryCache.length, 8);
      return out;
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return null;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Cache partagé aperçu / export
// ---------------------------------------------------------------------------

const cache = new Map<string, MarginData>();
const pending = new Map<string, Promise<MarginData>>();

export function getCachedMarginData(key: string): MarginData | null {
  return cache.get(key) ?? null;
}

export function ensureMarginData(
  key: string,
  sample: (u: number, v: number) => [number, number] | null,
  box: LonLatBox,
  want: { elevation: boolean; boundaries: boolean },
  aspect: number,
): Promise<MarginData> {
  const hit = cache.get(key);
  if (hit) return Promise.resolve(hit);
  const running = pending.get(key);
  if (running) return running;

  const cols = Math.max(24, Math.round(Math.sqrt(4200 * aspect)));
  const rows = Math.max(24, Math.round(4200 / cols));
  const job = Promise.all([
    want.elevation ? loadElevationGrid(sample, cols, rows) : Promise.resolve(null),
    want.boundaries ? loadAdminBoundaries(box) : Promise.resolve(null),
  ]).then(([elevation, boundaries]) => {
    const data: MarginData = { elevation, boundaries };
    cache.set(key, data);
    pending.delete(key);
    if (cache.size > 12) {
      const first = cache.keys().next().value;
      if (first !== undefined) cache.delete(first);
    }
    return data;
  });
  pending.set(key, job);
  return job;
}

/** Clé de cache des données d'une emprise (identique à l'écran et à l'export). */
export function marginDataKey(extent: number[], projCode: string, want: { elevation: boolean; boundaries: boolean }): string {
  return [projCode, ...extent.map((v) => Math.round(v / 10)), want.elevation ? 'E' : '', want.boundaries ? 'B' : ''].join('|');
}
