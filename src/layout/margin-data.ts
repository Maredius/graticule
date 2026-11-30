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
}

export interface MarginData {
  elevation: ElevationGrid | null;
  boundaries: BoundaryFeature[] | null;
  regions?: BoundaryRegions | null;
}

export interface LonLatBox {
  west: number;
  south: number;
  east: number;
  north: number;
}

const TERRARIUM_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium';
/** Serveurs Overpass publics (CORS) essayés dans l'ordre ; le premier qui répond est retenu. */
const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

/** Signal d'abandon après `ms` millisecondes (repli si `AbortSignal.timeout` est absent). */
function timeoutSignal(ms: number): AbortSignal {
  if (typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(), ms);
  return ctrl.signal;
}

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
    const res = await fetch(`${TERRARIUM_URL}/${z}/${x}/${y}.png`, { signal: signal ?? timeoutSignal(15000), mode: 'cors' });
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
const boundaryCache: Array<{ box: LonLatBox; data: BoundaryFeature[]; regions: BoundaryRegions | null }> = [];

export async function loadAdminBoundaries(
  box: LonLatBox,
  signal?: AbortSignal,
): Promise<{ features: BoundaryFeature[]; regions: BoundaryRegions | null } | null> {
  const hit = boundaryCache.find(
    (c) => c.box.west <= box.west && c.box.east >= box.east && c.box.south <= box.south && c.box.north >= box.north,
  );
  if (hit) return { features: hit.data, regions: hit.regions };
  // Zone élargie de 40 % : les petits déplacements de la feuille réutilisent la même réponse.
  const pad = Math.max(box.east - box.west, box.north - box.south) * 0.4;
  const s = (box.south - pad).toFixed(5);
  const w = (box.west - pad).toFixed(5);
  const n = (box.north + pad).toFixed(5);
  const e = (box.east + pad).toFixed(5);
  const query =
    `[out:json][timeout:40];` +
    `relation["boundary"="administrative"]["admin_level"~"^(2|4|6)$"](${s},${w},${n},${e});` +
    `out geom(${s},${w},${n},${e});`;

  for (const url of OVERPASS_ENDPOINTS) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        body: new URLSearchParams({ data: query }),
        // Un serveur muet ne doit pas bloquer : au-delà de 45 s, on passe au serveur suivant.
        signal: signal ?? timeoutSignal(45000),
      });
      if (!res.ok) continue;
      const json = (await res.json()) as { elements?: OverpassElement[]; remark?: string };
      // Délai dépassé ou mémoire insuffisante côté serveur : réponse incomplète, serveur suivant.
      if (json.remark && /error|timed out|timeout/i.test(json.remark)) continue;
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
      const padded = { west: box.west - pad, east: box.east + pad, south: box.south - pad, north: box.north + pad };
      let regions: BoundaryRegions | null = null;
      try {
        regions = await nameRegions(buildRegions(out, padded), url, signal);
      } catch {
        regions = null;
      }
      boundaryCache.unshift({ box: padded, data: out, regions });
      boundaryCache.length = Math.min(boundaryCache.length, 8);
      return { features: out, regions };
    } catch (err) {
      // Abandon demandé par l'appelant : on s'arrête ; délai dépassé : serveur suivant.
      if (signal?.aborted) return null;
    }
  }
  return null;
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

/**
 * Nomme chaque zone d'après l'entité administrative la plus fine qui contient son point
 * représentatif (une seule requête Overpass `is_in`, résultats séparés par des marqueurs).
 */
async function nameRegions(
  r: ReturnType<typeof buildRegions>,
  url: string,
  signal?: AbortSignal,
): Promise<BoundaryRegions> {
  const names = r.seeds.map(() => '');
  const valid = r.seeds.map((s, k) => ({ s, k })).filter(({ s }) => Number.isFinite(s[0])).slice(0, 40);
  if (valid.length) {
    const body =
      '[out:json][timeout:25];' +
      valid
        .map(
          ({ s, k }) =>
            `make pt n="${k}";out;is_in(${s[1].toFixed(5)},${s[0].toFixed(5)})->.a;` +
            `area.a["boundary"="administrative"]["admin_level"~"^(2|4|6)$"];out tags;`,
        )
        .join('');
    const res = await fetch(url, { method: 'POST', body: new URLSearchParams({ data: body }), signal: signal ?? timeoutSignal(30000) });
    if (res.ok) {
      const json = (await res.json()) as { elements?: Array<{ type: string; tags?: Record<string, string> }> };
      let current = -1;
      let bestLevel = -1;
      for (const el of json.elements ?? []) {
        if (el.type === 'pt') {
          current = parseInt(el.tags?.n ?? '-1', 10);
          bestLevel = -1;
          continue;
        }
        if (current < 0 || !el.tags) continue;
        const level = parseInt(el.tags.admin_level ?? '', 10);
        const name = el.tags['name:fr'] || el.tags.name || '';
        if (name && Number.isFinite(level) && level > bestLevel) {
          bestLevel = level;
          names[current] = name;
        }
      }
    }
  }
  return { box: r.box, cols: r.cols, rows: r.rows, ids: r.ids, names };
}

// ---------------------------------------------------------------------------
// Cache partagé aperçu / export
// ---------------------------------------------------------------------------

const cache = new Map<string, MarginData>();
const pending = new Map<string, Promise<MarginData>>();
/**
 * Échecs récents (serveur saturé, réseau) : la réponse incomplète est conservée jusqu'à
 * l'échéance de la prochaine tentative (15 s, 30 s, 60 s, 120 s), puis la requête est relancée.
 */
const failures = new Map<string, { data: MarginData; until: number; count: number }>();
const MAX_RETRIES = 4;

export function getCachedMarginData(key: string): MarginData | null {
  const hit = cache.get(key);
  if (hit) return hit;
  const f = failures.get(key);
  return f && Date.now() < f.until ? f.data : null;
}

/** Délai (ms) avant la prochaine tentative pour une emprise en échec, sinon `null`. */
export function marginDataRetryIn(key: string): number | null {
  const f = failures.get(key);
  if (!f || !Number.isFinite(f.until)) return null;
  return Math.max(0, f.until - Date.now());
}

export function ensureMarginData(
  key: string,
  sample: (u: number, v: number) => [number, number] | null,
  box: LonLatBox,
  want: { elevation: boolean; boundaries: boolean },
  aspect: number,
): Promise<MarginData> {
  const hit = getCachedMarginData(key);
  if (hit) return Promise.resolve(hit);
  const running = pending.get(key);
  if (running) return running;

  const cols = Math.max(24, Math.round(Math.sqrt(4200 * aspect)));
  const rows = Math.max(24, Math.round(4200 / cols));
  const job = Promise.all([
    want.elevation ? loadElevationGrid(sample, cols, rows) : Promise.resolve(null),
    want.boundaries ? loadAdminBoundaries(box) : Promise.resolve(null),
  ]).then(([elevation, b]) => {
    const data: MarginData = { elevation, boundaries: b ? b.features : null, regions: b ? b.regions : null };
    pending.delete(key);
    const incomplete = (want.elevation && !elevation) || (want.boundaries && !b);
    if (incomplete) {
      // Échec : pas de mise en cache définitive, nouvelle tentative différée et espacée.
      const count = (failures.get(key)?.count ?? 0) + 1;
      failures.set(key, {
        data,
        count,
        until: count > MAX_RETRIES ? Infinity : Date.now() + 15000 * 2 ** (count - 1),
      });
      if (failures.size > 24) {
        const first = failures.keys().next().value;
        if (first !== undefined) failures.delete(first);
      }
      return data;
    }
    failures.delete(key);
    cache.set(key, data);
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
