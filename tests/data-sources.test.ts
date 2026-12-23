import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dataWarnings, datedCredits, parseTilesetDates, readTilesetDates, sourceYears, tilesetInfos, type DatedTileset, type TilesetInfo } from '../src/map/dtm50/data-sources.ts';

const now = new Date(2026, 11, 23, 12);
const all = (over: Partial<Record<DatedTileset, TilesetInfo>> = {}) =>
  new Map<DatedTileset, TilesetInfo>(
    Object.entries({
      'plan-ign': { served: true, generated: '2026-12-18' },
      rpg: { served: true, source: '2025-01-01', generated: '2026-12-04' },
      haies: { served: true, source: '2024-03-15', generated: '2026-12-15' },
      hta: { served: true, source: '2026-02-10', generated: '2026-12-15' },
      bdtopo: { served: true, generated: '2026-12-21' },
      maritime: { served: true, generated: '2026-12-21' },
      ...over,
    }) as Array<[DatedTileset, TilesetInfo]>,
  );

test('dates des métadonnées PMTiles : lues si valides, ignorées sinon', () => {
  assert.deepEqual(parseTilesetDates({ description: '{"source":"2025-01-01","generated":"2026-12-04"}' }), { source: '2025-01-01', generated: '2026-12-04' });
  assert.deepEqual(parseTilesetDates({ description: '{"source":"2025-13-01"}' }), { source: undefined, generated: undefined });
  for (const m of [null, {}, { description: '/tmp/rpg.pmtiles' }, { description: 'null' }]) {
    const d = parseTilesetDates(m);
    assert.equal(d.source ?? d.generated, undefined);
  }
});

test('mention des sources : chaque source datée de ses données, pas de sa fabrication', () => {
  const c = datedCredits(all(), now);
  assert.match(c, /Plan IGN, tuiles vectorielles, 12\/2026 ; BD TOPO, 12\/2026 ; RPG, ASP, 01\/2025 ; BD HAIE, 03\/2024\)/);
  assert.match(c, /réseau HTA, 02\/2026/);
  assert.match(c, /ne pas utiliser pour la navigation/);
  // Édition inconnue : la date de téléchargement n'est pas donnée pour celle des données.
  assert.match(datedCredits(all({ hta: { served: true, generated: '2026-12-23' } }), now), /\(réseau HTA\)/);
});

test('mention des sources : une source non dessinée n’est pas citée', () => {
  const c = datedCredits(all({ hta: { served: false }, maritime: { served: false }, bdtopo: { served: false } }), now);
  assert.doesNotMatch(c, /Agence ORE|Shom|ministère/);
  // La BD TOPO est alors lue en direct : date du jour.
  assert.match(c, /BD TOPO, 12\/2026/);
  // État pas encore connu : tout est cité, sans date.
  assert.doesNotMatch(datedCredits(new Map(), now), /\d{2}\/\d{4}/);
  assert.match(datedCredits(new Map(), now), /Agence ORE/);
});

test('note d’actualité : années des données sources (AC § 3.4.2.1.1)', () => {
  assert.equal(sourceYears(all(), ['2026-11-26'], now), '2024-2026');
  assert.equal(sourceYears(new Map([['rpg', { served: true, source: '2025-01-01' }]]), [], now), '2025');
  assert.equal(sourceYears(new Map([['rpg', { served: false }]]), [''], now), '');
});

test('avertissements : données sans repli absentes, fichiers trop anciens', () => {
  assert.deepEqual(dataWarnings(all(), now), []);
  assert.deepEqual(dataWarnings(all({ rpg: { served: false }, 'plan-ign': { served: false } }), now), [], 'repli sur la Géoplateforme');
  const [absent] = dataWarnings(all({ hta: { served: false } }), now);
  assert.match(absent, /non dessinées sur la feuille : lignes électriques/);
  const [old] = dataWarnings(all({ bdtopo: { served: true, generated: '2026-03-01' } }), now);
  assert.match(old, /BD TOPO \(01\/03\/2026\)/);
});

test('lecture des dates : une seule fois, reprise après un échec, date connue jamais effacée', async () => {
  let calls = 0;
  const read = async () => {
    if (++calls === 1) throw new Error('coupure');
    return { description: '{"generated":"2026-12-23"}' };
  };
  await readTilesetDates('plan-ign', read, 1);
  assert.deepEqual(tilesetInfos().get('plan-ign'), { served: true, source: undefined, generated: '2026-12-23' });
  const again = readTilesetDates('plan-ign', read, 1);
  assert.equal(tilesetInfos().get('plan-ign')?.generated, '2026-12-23', 'pas effacée pendant une nouvelle demande');
  await again;
  assert.equal(calls, 2);
});
