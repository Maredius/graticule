import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attemptController, abortableDelay } from '../src/map/fetch-timeout.ts';

import VectorSource from 'ol/source/Vector.js';
import { all } from 'ol/loadingstrategy.js';
import { get as getProjection } from 'ol/proj.js';
import { fetchJson, perProjection } from '../src/map/dtm50/wfs.ts';

const noSleep = async () => {};

/** fetch qui ne répond jamais, sauf interruption. */
const hangingFetch = ((_url: string, init?: RequestInit) =>
  new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)))) as unknown as typeof fetch;

test('requête bloquée : bornée par le délai de chaque essai', async () => {
  let calls = 0;
  const impl = ((url: string, init?: RequestInit) => {
    calls += 1;
    return hangingFetch(url, init);
  }) as typeof fetch;
  await assert.rejects(
    fetchJson('x', {
      attempts: 3,
      fetchImpl: impl,
      sleep: noSleep,
      timeout: (ctrl) => {
        const t = setTimeout(() => ctrl.abort(new Error('délai')), 5);
        return () => clearTimeout(t);
      },
    }),
    /délai/,
  );
  assert.equal(calls, 3);
});

test('annulation : requête en cours interrompue, aucun nouvel essai', async () => {
  let calls = 0;
  const impl = ((url: string, init?: RequestInit) => {
    calls += 1;
    return hangingFetch(url, init);
  }) as typeof fetch;
  const ctrl = new AbortController();
  const p = fetchJson('x', { fetchImpl: impl, signal: ctrl.signal, timeout: () => () => {} });
  setTimeout(() => ctrl.abort(new Error('annulé')), 5);
  await assert.rejects(p, /annulé/);
  assert.equal(calls, 1);
});

test('annulation pendant l’attente entre deux essais', async () => {
  let calls = 0;
  const impl = (async () => {
    calls += 1;
    return new Response(null, { status: 503 });
  }) as unknown as typeof fetch;
  const ctrl = new AbortController();
  const p = fetchJson('x', { fetchImpl: impl, signal: ctrl.signal, timeout: () => () => {} });
  setTimeout(() => ctrl.abort(new Error('annulé')), 20);
  await assert.rejects(p, /annulé/);
  assert.equal(calls, 1);
});

test('503 puis JSON', async () => {
  const responses = [new Response(null, { status: 503 }), Response.json({ ok: 1 })];
  const impl = (async () => responses.shift()!) as unknown as typeof fetch;
  assert.deepEqual(await fetchJson('x', { fetchImpl: impl, sleep: noSleep, timeout: () => () => {} }), { ok: 1 });
});

test('400 : pas de relance', async () => {
  let calls = 0;
  const impl = (async () => {
    calls += 1;
    return new Response(null, { status: 400 });
  }) as unknown as typeof fetch;
  await assert.rejects(fetchJson('x', { fetchImpl: impl, sleep: noSleep, timeout: () => () => {} }), /HTTP 400/);
  assert.equal(calls, 1);
});

test('contrôleur d’essai : suit le signal parent et s’en détache', () => {
  const parent = new AbortController();
  const a = attemptController(1000, parent.signal, () => () => {});
  parent.abort(new Error('p'));
  assert.equal(a.signal.aborted, true);
  const parent2 = new AbortController();
  const b = attemptController(1000, parent2.signal, () => () => {});
  b.done();
  parent2.abort();
  assert.equal(b.signal.aborted, false);
});

test('attente interrompue', async () => {
  const ctrl = new AbortController();
  const p = abortableDelay(10_000, ctrl.signal);
  ctrl.abort(new Error('stop'));
  await assert.rejects(p, /stop/);
});

test('changement de feuille : la source est vidée et rechargée dans la nouvelle projection', () => {
  const loads: string[] = [];
  const source: VectorSource = new VectorSource({
    strategy: perProjection(all, (_code, previous) => {
      if (previous !== undefined) source.refresh();
    }),
    loader: (_e, _r, projection) => void loads.push(projection.getCode()),
  });
  const [a, b] = [getProjection('EPSG:3857')!, getProjection('EPSG:4326')!];
  for (const p of [a, a, b, b, a]) source.loadFeatures([0, 0, 1, 1], 1, p);
  assert.deepEqual(loads, ['EPSG:3857', 'EPSG:4326', 'EPSG:3857']);
});
