import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadVectorTile, type VectorTileLoadOptions } from '../src/map/tile-loader.ts';

const noTimer = () => () => {};
const noSleep = async () => {};
const tile = (n = 4) => new Uint8Array(n).buffer;

/** Réponses successives du service ; une `Error` est levée (erreur réseau). */
function fakeFetch(responses: (Response | Error)[]) {
  const calls: string[] = [];
  const impl = (async (url: string) => {
    calls.push(url);
    const r = responses.shift() ?? new Response(null, { status: 500 });
    if (r instanceof Error) throw r;
    return r;
  }) as unknown as typeof fetch;
  return { impl, calls };
}

function run(extra: Partial<VectorTileLoadOptions> & Pick<VectorTileLoadOptions, 'deliver'>) {
  const events = { failed: 0, retries: 0 };
  const options: VectorTileLoadOptions = {
    url: 'https://example.test/0/0/0.pbf',
    fail: () => (events.failed += 1),
    onRetry: () => (events.retries += 1),
    timeout: noTimer,
    sleep: noSleep,
    ...extra,
  };
  return { events, done: loadVectorTile(options) };
}

test('tuile de la copie du site remise sans appel au service', async () => {
  const net = fakeFetch([]);
  const delivered: number[] = [];
  const { events, done } = run({
    readArchive: async () => tile(7),
    deliver: (buf) => void delivered.push(buf.byteLength),
    fetchImpl: net.impl,
  });
  assert.equal(await done, 'archive');
  assert.deepEqual(delivered, [7]);
  assert.equal(net.calls.length, 0);
  assert.equal(events.failed, 0);
});

test('tuile PMTiles malformée : repli sur le service', async () => {
  const net = fakeFetch([new Response(tile(3))]);
  let calls = 0;
  const { events, done } = run({
    readArchive: async () => tile(9),
    deliver: (buf) => {
      calls += 1;
      if (buf.byteLength === 9) throw new Error('MVT illisible');
    },
    fetchImpl: net.impl,
  });
  assert.equal(await done, 'network');
  assert.equal(calls, 2);
  assert.equal(events.failed, 0);
});

test('traitement asynchrone en échec sur la copie : repli sur le service', async () => {
  const net = fakeFetch([new Response(tile(3))]);
  let first = true;
  const { done } = run({
    readArchive: async () => tile(9),
    deliver: async () => {
      if (first) {
        first = false;
        throw new Error('postProcess');
      }
    },
    fetchImpl: net.impl,
  });
  assert.equal(await done, 'network');
});

test('lecture de la copie en erreur : repli sur le service', async () => {
  const net = fakeFetch([new Response(tile())]);
  const { done } = run({
    readArchive: async () => {
      throw new Error('plage illisible');
    },
    deliver: () => {},
    fetchImpl: net.impl,
  });
  assert.equal(await done, 'network');
});

test('réponse du service illisible : relancée puis échec définitif signalé une fois', async () => {
  const net = fakeFetch([new Response(tile()), new Response(tile()), new Response(tile()), new Response(tile())]);
  const { events, done } = run({
    deliver: () => {
      throw new Error('MVT illisible');
    },
    fetchImpl: net.impl,
  });
  assert.equal(await done, 'failed');
  assert.equal(net.calls.length, 4);
  assert.equal(events.retries, 3);
  assert.equal(events.failed, 1);
});

test('erreur réseau puis 503 puis succès', async () => {
  const net = fakeFetch([new Error('réseau'), new Response(null, { status: 503 }), new Response(tile())]);
  const { events, done } = run({ deliver: () => {}, fetchImpl: net.impl });
  assert.equal(await done, 'network');
  assert.equal(events.retries, 2);
});

test('404 : tuile vide, pas une erreur', async () => {
  const net = fakeFetch([new Response(null, { status: 404 })]);
  const sizes: number[] = [];
  const { events, done } = run({ deliver: (b) => void sizes.push(b.byteLength), fetchImpl: net.impl });
  assert.equal(await done, 'network');
  assert.deepEqual(sizes, [0]);
  assert.equal(events.failed, 0);
});

test('403 : pas de relance', async () => {
  const net = fakeFetch([new Response(null, { status: 403 })]);
  const { events, done } = run({ deliver: () => {}, fetchImpl: net.impl });
  assert.equal(await done, 'failed');
  assert.equal(net.calls.length, 1);
  assert.equal(events.failed, 1);
});

test('requête bloquée : interrompue par le délai, puis relancée', async () => {
  let n = 0;
  const impl = ((_url: string, init?: RequestInit) => {
    n += 1;
    if (n > 1) return Promise.resolve(new Response(tile()));
    return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
  }) as unknown as typeof fetch;
  const { done } = run({
    deliver: () => {},
    fetchImpl: impl,
    timeout: (ctrl) => {
      const t = setTimeout(() => ctrl.abort(new Error('délai')), 5);
      return () => clearTimeout(t);
    },
  });
  assert.equal(await done, 'network');
  assert.equal(n, 2);
});

test('fail en erreur : pas de rejet non géré', async () => {
  const net = fakeFetch([new Response(null, { status: 403 })]);
  const result = await loadVectorTile({
    url: 'x',
    deliver: () => {},
    fail: () => {
      throw new Error('fail');
    },
    fetchImpl: net.impl,
    timeout: noTimer,
    sleep: noSleep,
  });
  assert.equal(result, 'failed');
});
