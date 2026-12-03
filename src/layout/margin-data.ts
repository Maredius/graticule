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

/** Hydrographie principale (schémas des limites, d'assemblage et guide des altitudes). */
export interface HydroData {
  /** Grands cours d'eau (waterway=river) de plus de 6 km, avec leur longueur dans la zone. */
  rivers: Array<{ km: number; line: Array<[number, number]> }>;
  /** Plans d'eau et surfaces en eau des grands fleuves (contours fermés). */
  water: Array<Array<[number, number]>>;
  /** Trait de côte. */
  coast: Array<Array<[number, number]>>;
  /** Frontières (niveau 2) sur la zone de l'assemblage. */
  frontiers: Array<Array<[number, number]>>;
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

/** Écart entre les départs des requêtes vers les serveurs Overpass successifs. */
const OVERPASS_STAGGER_MS = 4000;
const OVERPASS_REQUEST_TIMEOUT_MS = 30000;

/**
 * Interroge les serveurs Overpass « en relais » : le premier part tout de suite, les suivants
 * partent toutes les 4 s tant qu'aucun n'a répondu (ou aussitôt après un échec). La première
 * réponse valide l'emporte et les autres requêtes sont annulées. Un serveur saturé ne coûte
 * donc plus 45 s d'attente avant de passer au suivant.
 */
/** Dernier serveur ayant répondu : interrogé en premier à la requête suivante. */
let preferredEndpoint: string | null = null;

async function overpassRace<T>(query: string, signal?: AbortSignal): Promise<{ json: T; url: string } | null> {
  return new Promise((resolve) => {
    const ctrls: AbortController[] = [];
    let finished = false;
    let failures = 0;
    let started = 0;
    let staggerTimer = 0;
    const finish = (v: { json: T; url: string } | null) => {
      if (finished) return;
      finished = true;
      window.clearTimeout(staggerTimer);
      ctrls.forEach((c) => c.abort());
      resolve(v);
    };
    signal?.addEventListener('abort', () => finish(null), { once: true });
    const order = preferredEndpoint
      ? [preferredEndpoint, ...OVERPASS_ENDPOINTS.filter((u) => u !== preferredEndpoint)]
      : OVERPASS_ENDPOINTS;
    const launchNext = () => {
      if (finished || started >= order.length) return;
      const url = order[started++];
      window.clearTimeout(staggerTimer);
      staggerTimer = window.setTimeout(launchNext, OVERPASS_STAGGER_MS);
      const ctrl = new AbortController();
      ctrls.push(ctrl);
      const timer = window.setTimeout(() => ctrl.abort(), OVERPASS_REQUEST_TIMEOUT_MS);
      void (async () => {
        try {
          const res = await fetch(url, { method: 'POST', body: new URLSearchParams({ data: query }), signal: ctrl.signal });
          if (!res.ok) throw new Error(String(res.status));
          const json = (await res.json()) as T & { remark?: string };
          // Délai dépassé ou mémoire insuffisante côté serveur : réponse incomplète.
          if (json.remark && /error|timed out|timeout/i.test(json.remark)) throw new Error(json.remark);
          preferredEndpoint = url;
          finish({ json, url });
        } catch {
          failures++;
          if (failures >= OVERPASS_ENDPOINTS.length) finish(null);
          else launchNext();
        } finally {
          window.clearTimeout(timer);
        }
      })();
    };
    launchNext();
  });
}

interface OverpassMember {
  type: string;
  role?: string;
  geometry?: Array<{ lat: number; lon: number } | null>;
}

interface OverpassElement {
  type: string;
  id?: number;
  tags?: Record<string, string>;
  members?: OverpassMember[];
}

/** Réponses Overpass récentes, réutilisées tant que la feuille reste dans la zone déjà chargée. */
const boundaryCache: Array<{ box: LonLatBox; data: BoundaryFeature[]; regions: BoundaryRegions | null }> = [];
const hydroCache: Array<{ box: LonLatBox; data: HydroData }> = [];

/**
 * Limites administratives (niveaux 2, 4, 6) de l'emprise. La requête ne renvoie que les
 * chemins des limites situés dans la zone (et non la géométrie complète des relations : la
 * frontière de la France seule compte des dizaines de milliers de points), ce qui la rend
 * rapide côté serveur. `onFeatures` est appelé dès les tracés reçus, avant le nommage des zones.
 */
export async function loadAdminBoundaries(
  box: LonLatBox,
  signal?: AbortSignal,
  onFeatures?: (features: BoundaryFeature[]) => void,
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
  const bbox = `${s},${w},${n},${e}`;
  const query =
    `[out:json][timeout:25];` +
    `rel["boundary"="administrative"]["admin_level"~"^(2|4|6)$"](${bbox});` +
    `foreach->.x(.x out tags;way(r.x)(${bbox});out geom;);`;

  const answer = await overpassRace<{ elements?: Array<OverpassElement & { geometry?: Array<{ lat: number; lon: number } | null> }> }>(query, signal);
  if (!answer) return null;
  const out: BoundaryFeature[] = [];
  let current: BoundaryFeature | null = null;
  for (const el of answer.json.elements ?? []) {
    if (el.type === 'relation') {
      const level = parseInt(el.tags?.admin_level ?? '', 10);
      current = Number.isFinite(level)
        ? { level, name: el.tags?.['name:fr'] || el.tags?.name || '', lines: [] }
        : null;
      if (current) out.push(current);
      continue;
    }
    if (el.type !== 'way' || !current || !el.geometry) continue;
    let cur: Array<[number, number]> = [];
    for (const g of el.geometry) {
      if (!g) {
        if (cur.length > 1) current.lines.push(cur);
        cur = [];
        continue;
      }
      cur.push([g.lon, g.lat]);
    }
    if (cur.length > 1) current.lines.push(cur);
  }
  onFeatures?.(out);
  const padded = { west: box.west - pad, east: box.east + pad, south: box.south - pad, north: box.north + pad };
  let regions: BoundaryRegions | null = null;
  try {
    regions = await nameRegions(buildRegions(out, padded), signal);
  } catch {
    regions = null;
  }
  boundaryCache.unshift({ box: padded, data: out, regions });
  boundaryCache.length = Math.min(boundaryCache.length, 8);
  return { features: out, regions };
}

/**
 * Hydrographie principale et frontières sur la zone de l'assemblage (la feuille et une feuille
 * de chaque côté) : requête distincte, lancée en parallèle des limites pour ne pas les ralentir.
 */
export async function loadHydroContext(box: LonLatBox, signal?: AbortSignal): Promise<HydroData | null> {
  const hit = hydroCache.find(
    (c) => c.box.west <= box.west && c.box.east >= box.east && c.box.south <= box.south && c.box.north >= box.north,
  );
  if (hit) return hit.data;
  const pad = Math.max(box.east - box.west, box.north - box.south) * 1.05;
  const padded = { west: box.west - pad, east: box.east + pad, south: box.south - pad, north: box.north + pad };
  const bbox = `${padded.south.toFixed(5)},${padded.west.toFixed(5)},${padded.north.toFixed(5)},${padded.east.toFixed(5)}`;
  const query =
    `[out:json][timeout:25];` +
    `way["waterway"="river"](${bbox});out geom;` +
    `way["natural"="water"]["water"~"^(lake|reservoir|river|lagoon|basin)$"](if:length()>3000)(${bbox});out geom;` +
    `way["natural"="coastline"](${bbox});out geom;` +
    `make frontiere;out;` +
    `rel["boundary"="administrative"]["admin_level"="2"](${bbox});way(r)(${bbox});out geom;`;
  const answer = await overpassRace<{ elements?: Array<OverpassElement & { geometry?: Array<{ lat: number; lon: number } | null> }> }>(query, signal);
  if (!answer) return null;
  const hydro: HydroData = { rivers: [], water: [], coast: [], frontiers: [] };
  const riverParts = new Map<string, { len: number; lines: Array<Array<[number, number]>> }>();
  const toLine = (geom: Array<{ lat: number; lon: number } | null>) =>
    geom.filter((g): g is { lat: number; lon: number } => g !== null).map((g) => [g.lon, g.lat] as [number, number]);
  const lengthKm = (line: Array<[number, number]>) => {
    let d = 0;
    for (let k = 1; k < line.length; k++) {
      const dx = (line[k][0] - line[k - 1][0]) * 111.32 * Math.cos((line[k][1] * Math.PI) / 180);
      const dy = (line[k][1] - line[k - 1][1]) * 110.57;
      d += Math.hypot(dx, dy);
    }
    return d;
  };
  let frontier = false;
  for (const el of answer.json.elements ?? []) {
    if ((el.type as string) === 'frontiere') {
      frontier = true;
      continue;
    }
    if (el.type !== 'way' || !el.geometry) continue;
    const line = toLine(el.geometry);
    if (line.length < 2) continue;
    if (frontier) {
      hydro.frontiers.push(line);
    } else if (el.tags?.waterway === 'river') {
      const key = el.tags?.name || `#${el.id}`;
      const part = riverParts.get(key) ?? { len: 0, lines: [] };
      part.len += lengthKm(line);
      part.lines.push(line);
      riverParts.set(key, part);
    } else if (el.tags?.natural === 'coastline') {
      hydro.coast.push(line);
    } else {
      hydro.water.push(line);
    }
  }
  // Cours d'eau trop courts pour figurer dans les schémas (< 125 mm au 1:50 000, soit ~6 km)
  for (const part of riverParts.values()) {
    if (part.len >= 6) for (const line of part.lines) hydro.rivers.push({ km: part.len, line });
  }
  hydroCache.unshift({ box: padded, data: hydro });
  hydroCache.length = Math.min(hydroCache.length, 6);
  return hydro;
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
  signal?: AbortSignal,
): Promise<BoundaryRegions> {
  const names = r.seeds.map(() => '');
  const hierarchy: Array<Record<number, string>> = r.seeds.map(() => ({}));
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
    const answer = await overpassRace<{ elements?: Array<{ type: string; tags?: Record<string, string> }> }>(body, signal);
    if (answer) {
      const json = answer.json;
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
        if (name && Number.isFinite(level) && !hierarchy[current][level]) hierarchy[current][level] = name;
        if (name && Number.isFinite(level) && level > bestLevel) {
          bestLevel = level;
          names[current] = name;
        }
      }
    }
  }
  return { box: r.box, cols: r.cols, rows: r.rows, ids: r.ids, names, hierarchy };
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
 * (quelques tuiles, ~1 s) s'affiche sans attendre la réponse, plus lente, des serveurs
 * OpenStreetMap. En cas d'échec, nouvel essai différé (15 s, 30 s, 60 s, 120 s).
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
  want: { elevation: boolean; boundaries: boolean } = { elevation: true, boundaries: true },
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
      hydro: want.boundaries && isLoading(getPart('hydro', key)),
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
  want: { elevation: boolean; boundaries: boolean },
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
  if (want.boundaries && needsLoad(getPart('hydro', key))) {
    runPart<HydroData>('hydro', key, () => loadHydroContext(box));
  }
  return new Promise((resolve) => {
    const check = () => {
      const data = getCachedMarginData(key, want);
      onUpdate?.(data);
      const settled = (!want.elevation || !getPart('elevation', key)?.running) &&
        (!want.boundaries || (!getPart('boundaries', key)?.running && !getPart('hydro', key)?.running));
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
export function marginDataKey(extent: number[], projCode: string, want: { elevation: boolean; boundaries: boolean }): string {
  void want; // le relief et les limites ont chacun leur cache sous la même clé d'emprise
  return [projCode, ...extent.map((v) => Math.round(v / 10))].join('|');
}
