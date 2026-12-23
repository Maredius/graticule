/**
 * Cache local des tuiles (`public/sw.js`) dans Chromium, lu par la bibliothèque PMTiles comme sur
 * le site : fichier régénéré, retour hors ligne. Un petit serveur remplace `vite preview`, dont
 * les ETag faibles ne sont pas gardés en cache (le bucket donne des ETag forts).
 */
import { after, before, beforeEach, test } from 'node:test';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { chromium, type Browser, type Page } from 'playwright';

const TILE_BYTES = 40;
const TILES = 4;

/**
 * PMTiles v3 minimal : zoom 1, quatre tuiles de texte. Les tuiles commencent au-delà des 16 Kio
 * que la bibliothèque lit d'un coup avec l'en-tête, et `shift` les déplace d'une version à l'autre.
 */
function archive(version: string, shift: number): Buffer {
  const varint = (n: number): number[] => (n < 128 ? [n] : [(n & 127) | 128, ...varint(n >>> 7)]);
  const dir = Buffer.from([
    ...varint(TILES),
    ...[1, 1, 1, 1], // identifiants (écarts) : 1 à 4, les tuiles du zoom 1
    ...[1, 1, 1, 1], // répétitions
    ...Array.from({ length: TILES }, () => varint(TILE_BYTES)).flat(),
    ...[1, 0, 0, 0], // positions : 0, puis à la suite
  ]);
  const metadata = Buffer.from('{}');
  const tileData = 20_000 + shift;
  const out = Buffer.alloc(tileData + TILES * TILE_BYTES, '.');
  out.write('PMTiles', 0);
  out[7] = 3;
  const u64 = (at: number, n: number) => out.writeBigUInt64LE(BigInt(n), at);
  u64(8, 127);
  u64(16, dir.length);
  u64(24, 127 + dir.length);
  u64(32, metadata.length);
  u64(40, 0);
  u64(48, 0);
  u64(56, tileData);
  u64(64, TILES * TILE_BYTES);
  u64(72, TILES);
  u64(80, TILES);
  u64(88, TILES);
  out[96] = 1;
  out[97] = 1; // répertoires et métadonnées non compressés
  out[98] = 1; // tuiles non compressées
  out[99] = 0;
  out[100] = 1;
  out[101] = 1;
  dir.copy(out, 127);
  metadata.copy(out, 127 + dir.length);
  for (let i = 0; i < TILES; i++) out.write(`${version} tuile ${i}`.padEnd(TILE_BYTES), tileData + i * TILE_BYTES);
  return out;
}

const V1 = { etag: '"v1"', body: archive('v1', 0) };
const V2 = { etag: '"v2"', body: archive('v2', 777) };

let server: Server;
let browser: Browser;
let baseUrl: string;
let served = V1;
let offline = false;
/** Plages de tuiles réellement demandées au serveur. */
let requests: string[] = [];

before(async () => {
  const files = new Map([
    ['/', { type: 'text/html', body: Buffer.from('<!doctype html><title>cache</title><script src="/pmtiles.js"></script>') }],
    ['/sw.js', { type: 'text/javascript', body: await readFile(new URL('../../dist/sw.js', import.meta.url)) }],
    ['/pmtiles.js', { type: 'text/javascript', body: await readFile(new URL('../../node_modules/pmtiles/dist/pmtiles.js', import.meta.url)) }],
  ]);
  server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    const file = files.get(path);
    if (file) return void res.writeHead(200, { 'content-type': file.type }).end(file.body);
    if (path !== '/tiles/x.pmtiles') return void res.writeHead(404).end();
    // Coupure du réseau vue du service worker, sans dépendre de l'émulation du navigateur.
    if (offline) return void req.socket.destroy();
    const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
    if (!m) return void res.writeHead(400).end();
    requests.push(m[0]);
    const body = served.body.subarray(Number(m[1]), Number(m[2]) + 1);
    res.writeHead(206, {
      etag: served.etag,
      'content-type': 'application/octet-stream',
      'content-length': body.length,
      'content-range': `bytes ${m[1]}-${Number(m[1]) + body.length - 1}/${served.body.length}`,
    });
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, 'localhost', resolve));
  baseUrl = `http://localhost:${(server.address() as AddressInfo).port}/`;
  browser = await chromium.launch(process.env.PW_CHROMIUM_PATH ? { executablePath: process.env.PW_CHROMIUM_PATH } : {});
});

after(async () => {
  await browser?.close();
  server?.closeAllConnections();
  await new Promise<void>((resolve) => server?.close(() => resolve()));
});

beforeEach(() => {
  served = V1;
  offline = false;
  requests = [];
});

/** Page dont les requêtes passent par le service worker. */
async function openPage(): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto(baseUrl);
  await page.evaluate(async () => {
    const controlled = new Promise((resolve) => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }));
    await navigator.serviceWorker.register('/sw.js');
    if (!navigator.serviceWorker.controller) await controlled;
  });
  await openArchive(page);
  return page;
}

/** Nouvelle lecture du fichier, comme à l'ouverture de la carte. */
const openArchive = (page: Page) =>
  page.evaluate(() => {
    const w = window as unknown as { pmtiles: { PMTiles: new (url: string) => unknown }; archive: unknown };
    w.archive = new w.pmtiles.PMTiles('/tiles/x.pmtiles');
  });

const tile = (page: Page, x: number, y: number): Promise<string> =>
  page.evaluate(async ([tx, ty]) => {
    const w = window as unknown as { archive: { getZxy(z: number, x: number, y: number): Promise<{ data: ArrayBuffer }> } };
    return new TextDecoder().decode((await w.archive.getZxy(1, tx, ty)).data).trim();
  }, [x, y] as const);

/** Plages en cache, par ETag, une fois les écritures et effacements en tâche de fond terminés. */
async function cachedRanges(page: Page, done: (r: Record<string, number>) => boolean): Promise<Record<string, number>> {
  let out: Record<string, number> = {};
  for (let i = 0; i < 50; i++) {
    out = await page.evaluate(async () => {
      const count: Record<string, number> = {};
      for (const k of await (await caches.open('graticule-pmtiles-v1')).keys()) {
        const etag = new URL(k.url).searchParams.get('etag');
        if (etag) count[etag] = (count[etag] ?? 0) + 1;
      }
      return count;
    });
    if (done(out)) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return out;
}

test('une plage déjà lue ne repasse pas par le réseau', { timeout: 60_000 }, async () => {
  const page = await openPage();
  assert.equal(await tile(page, 0, 0), 'v1 tuile 0');
  await cachedRanges(page, (r) => r['"v1"'] === 2);
  const first = requests.length;
  await openArchive(page);
  assert.equal(await tile(page, 0, 0), 'v1 tuile 0');
  assert.deepEqual(requests.slice(first).map((r) => r.startsWith('bytes=0-')), [true], "seul l'en-tête est relu");
  await page.context().close();
});

test('fichier régénéré : versions jamais mélangées, anciennes plages effacées', { timeout: 60_000 }, async () => {
  const page = await openPage();
  assert.equal(await tile(page, 0, 0), 'v1 tuile 0');
  assert.deepEqual(await cachedRanges(page, (r) => r['"v1"'] === 2), { '"v1"': 2 });

  // La page ouverte garde l'ancien répertoire : une tuile pas encore lue tombe sur la nouvelle version.
  served = V2;
  assert.equal(await tile(page, 0, 1), 'v2 tuile 1');
  assert.equal(await tile(page, 0, 0), 'v2 tuile 0', 'tuile lue avant la régénération');
  assert.deepEqual(await cachedRanges(page, (r) => !r['"v1"'] && r['"v2"'] === 3), { '"v2"': 3 });

  // Visite suivante.
  await openArchive(page);
  assert.equal(await tile(page, 0, 1), 'v2 tuile 1');
  await page.context().close();
});

test('hors ligne : dernière version connue pour les tuiles vues, échec net pour les autres', { timeout: 60_000 }, async () => {
  const page = await openPage();
  assert.equal(await tile(page, 0, 0), 'v1 tuile 0');
  served = V2;
  await openArchive(page);
  assert.equal(await tile(page, 0, 0), 'v2 tuile 0');
  await cachedRanges(page, (r) => !r['"v1"'] && r['"v2"'] === 2);

  offline = true;
  await openArchive(page);
  assert.equal(await tile(page, 0, 0), 'v2 tuile 0');
  await assert.rejects(tile(page, 1, 1));

  offline = false;
  assert.match(await tile(page, 1, 1), /^v2 tuile/, 'retour du réseau');
  await page.context().close();
});
