/*
 * Cache local des tuiles PMTiles du site (tiles/*.pmtiles : Plan IGN, bâtiments, cultures,
 * haies, lignes HTA, objets rares de la BD TOPO, objets maritimes).
 *
 * Les tuiles sont lues par plages d'octets (requêtes « Range »). Chrome sous Windows ne les
 * garde pas en cache (la bibliothèque PMTiles le lui interdit, pour contourner un défaut du
 * navigateur) : chaque visite retéléchargeait toute la zone. Ce service worker garde chaque
 * plage déjà lue dans le Cache Storage du navigateur, rangée sous l'ETag du fichier : un
 * fichier régénéré (nouvel ETag) n'est jamais mélangé avec l'ancien, dont les plages sont
 * effacées.
 *
 * L'en-tête du fichier (plage qui commence à l'octet 0) est toujours relu sur le réseau : c'est
 * lui qui donne l'ETag en vigueur. Hors ligne, la dernière version connue est servie.
 *
 * Aucune donnée n'est transformée : les octets servis sont ceux reçus du site.
 */

const CACHE = 'graticule-pmtiles-v1';
/** Au-delà, les plages les plus anciennes sont effacées (environ 1 à 2 Go au plus). */
const MAX_ENTRIES = 30000;
const etags = new Map();
let writes = 0;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) {
        if (name.startsWith('graticule-pmtiles-') && name !== CACHE) await caches.delete(name);
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || !url.pathname.endsWith('.pmtiles')) return;
  const range = req.headers.get('range');
  if (!range || !/^bytes=\d+-\d+$/.test(range)) return;
  event.respondWith(serve(event, url.pathname, range, req));
});

const etagKey = (path) => new URL(`/__pmtiles__/etag${path}`, self.location.origin).toString();
const rangeKey = (path, etag, range) =>
  new URL(`/__pmtiles__/range${path}?etag=${encodeURIComponent(etag)}&r=${range.slice(6)}`, self.location.origin).toString();

async function currentEtag(cache, path) {
  if (etags.has(path)) return etags.get(path);
  const hit = await cache.match(etagKey(path));
  const etag = hit ? await hit.text() : null;
  if (etag) etags.set(path, etag);
  return etag;
}

/** Réponse partielle rebâtie à partir d'une plage gardée (stockée en 200 : le cache refuse 206). */
function partial(stored) {
  const h = new Headers();
  for (const k of ['content-range', 'content-type', 'etag', 'cache-control']) {
    const v = stored.headers.get(`x-${k}`);
    if (v) h.set(k, v);
  }
  h.set('content-length', stored.headers.get('content-length') ?? '');
  return new Response(stored.body, { status: 206, headers: h });
}

async function store(cache, key, res, body) {
  const h = new Headers({ 'content-length': String(body.byteLength) });
  for (const k of ['content-range', 'content-type', 'etag', 'cache-control']) {
    const v = res.headers.get(k);
    if (v) h.set(`x-${k}`, v);
  }
  await cache.put(key, new Response(body, { status: 200, headers: h }));
  if (++writes % 500 === 0) await trim(cache);
}

async function trim(cache) {
  const keys = await cache.keys();
  const excess = keys.length - MAX_ENTRIES;
  for (let i = 0; i < excess; i++) {
    if (!keys[i].url.includes('/__pmtiles__/etag/')) await cache.delete(keys[i]);
  }
}

/** Plages d'une ancienne version du fichier : effacées en tâche de fond. */
async function forget(cache, path, keep) {
  const prefix = new URL(`/__pmtiles__/range${path}?`, self.location.origin).toString();
  const mark = `etag=${encodeURIComponent(keep)}&`;
  for (const k of await cache.keys()) {
    if (k.url.startsWith(prefix) && !k.url.includes(mark)) await cache.delete(k);
  }
}

async function serve(event, path, range, req) {
  const cache = await caches.open(CACHE);
  const isHeader = range.startsWith('bytes=0-');
  let etag = await currentEtag(cache, path);

  if (!isHeader && etag) {
    const hit = await cache.match(rangeKey(path, etag, range));
    if (hit) return partial(hit);
  }

  let res;
  try {
    res = await fetch(req.url, { headers: { range }, cache: 'no-store', credentials: 'same-origin' });
  } catch (err) {
    // Hors ligne : dernière version connue, même pour l'en-tête.
    const hit = etag ? await cache.match(rangeKey(path, etag, range)) : undefined;
    if (hit) return partial(hit);
    throw err;
  }
  if (res.status !== 206) return res;
  const got = res.headers.get('etag');
  if (!got || got.startsWith('W/')) return res;

  const body = await res.arrayBuffer();
  if (isHeader && got !== etag) {
    etags.set(path, got);
    await cache.put(etagKey(path), new Response(got));
    if (etag) event.waitUntil(forget(cache, path, got));
    etag = got;
  }
  if (got === etag) event.waitUntil(store(cache, rangeKey(path, got, range), res, body));
  const h = new Headers(res.headers);
  return new Response(body, { status: 206, statusText: res.statusText, headers: h });
}
