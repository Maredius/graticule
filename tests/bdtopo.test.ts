import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import RenderFeature from 'ol/render/Feature.js';
import type Style from 'ol/style/Style.js';
import { BDTOPO_QUERIES, FACILITY_TEXT, KIND, createBdtopoStyleFunction, interchangeText } from '../src/map/dtm50/bdtopo.ts';

const square = (props: Record<string, unknown>) =>
  new RenderFeature('Polygon', [0, 0, 500, 0, 500, 500, 0, 500, 0, 0], [10], 2, props, undefined);

function styled(props: Record<string, unknown>, scale = 50_000): Style[] {
  const fn = createBdtopoStyleFunction({ pixelRatio: () => 1, scaleDenominator: () => scale });
  const out = fn(square(props), 1);
  return (Array.isArray(out) ? out : out ? [out] : []) as Style[];
}
const texts = (styles: Style[]) => styles.map((st) => st.getText()?.getText()).filter(Boolean);
const dashed = (styles: Style[]) => styles.some((st) => st.getStroke()?.getLineDash()?.length === 2);

test('le script du fichier national lit les mêmes classes et filtres que le repli WFS', () => {
  const script = readFileSync(new URL('../scripts/bdtopo-tiles.py', import.meta.url), 'utf8');
  for (const q of BDTOPO_QUERIES) {
    assert.ok(script.includes(`"${q.typeName.replace('BDTOPO_V3:', '')}"`), `classe absente du script : ${q.typeName}`);
    // Le script peut couper un filtre long en deux chaînes Python accolées.
    const flat = script.replace(/"\s*\n\s*"/g, '');
    assert.ok(flat.includes(q.cqlFilter), `filtre absent du script : ${q.cqlFilter}`);
  }
});

test('gare de triage, port, gares : contour L00210 et nature écrite (SO_0022)', () => {
  for (const kind of ['railYard', 'port', 'freightStation', 'busStation', 'ferryStation', 'firingRange'] as const) {
    const styles = styled({ [KIND]: kind });
    assert.ok(dashed(styles), `${kind} : contour absent`);
    assert.deepEqual(texts(styles), [FACILITY_TEXT[kind]]);
  }
  assert.equal(FACILITY_TEXT.railYard, 'gare de triage');
});

test('emprise calculée par l’IGN (fictif) : écriture sans contour', () => {
  const styles = styled({ [KIND]: 'port', fictif: true });
  assert.ok(!dashed(styles));
  assert.deepEqual(texts(styles), ['port']);
});

test('échangeur : pas de symbole (PO_2365), « échangeur » et numéro de sortie', () => {
  assert.equal(interchangeText('13.1'), 'échangeur 13.1');
  assert.equal(interchangeText(undefined), 'échangeur');
  assert.deepEqual(texts(styled({ [KIND]: 'interchange', fictif: true, numero: '12' })), ['échangeur 12']);
  // Masqués au-delà du 1:60 000.
  assert.equal(styled({ [KIND]: 'interchange', numero: '12' }, 100_000).length, 0);
});

test('centrales selon leur source d’énergie (AD025, AD060, AD010) et parcs de réservoirs (AM071)', async () => {
  const { powerKind } = await import('../src/map/dtm50/bdtopo.ts');
  assert.equal(powerKind('Centrale photovoltaïque sol ou agrivoltaïque'), 'solarFarm');
  assert.equal(powerKind('Centrale photovoltaïque flottante'), 'solarFarm');
  assert.equal(powerKind('Parc éolien'), 'windFarm');
  assert.equal(powerKind('Centrale hydroélectrique'), 'hydroPower');
  assert.equal(powerKind(null), 'powerStation');
  for (const kind of ['solarFarm', 'windFarm', 'hydroPower', 'tankFarm'] as const) {
    const styles = styled({ [KIND]: kind });
    assert.ok(dashed(styles), `${kind} : contour absent`);
    assert.deepEqual(texts(styles), [FACILITY_TEXT[kind]]);
  }
  assert.equal(FACILITY_TEXT.tankFarm, 'parc de réservoirs');
  // Même règle dans le script du fichier national.
  const script = readFileSync(new URL('../scripts/bdtopo-tiles.py', import.meta.url), 'utf8');
  for (const k of ['solarFarm', 'windFarm', 'hydroPower', 'thermalPower', 'powerStation', 'tankFarm']) assert.ok(script.includes(`"${k}"`), k);
});

test('champ d’antennes (AT012, PO_0253) : contour L00210 et « champ d’antennes »', () => {
  const styles = styled({ [KIND]: 'aerialFarm' });
  assert.ok(dashed(styles));
  assert.deepEqual(texts(styles), ["champ d'antennes"]);
});

test('cales de mise à l’eau (BB082) : contour L00007 ou trait L00009, « cale »', () => {
  const area = styled({ [KIND]: 'slipway' });
  assert.ok(area.some((st) => st.getStroke() && !st.getStroke()!.getLineDash()));
  assert.deepEqual(texts(area), ['cale']);
  assert.deepEqual(texts(styled({ [KIND]: 'slipwayLine' })), ['cale']);
});

test('tombeaux (AL036, PO_0235) : P00271 et « tombeau », sans crématoriums ni cimetières d’animaux', async () => {
  const { NOT_TOMBS } = await import('../src/map/dtm50/bdtopo.ts');
  assert.deepEqual(NOT_TOMBS, ['Crématorium', 'Cimetière animalier']);
  const script = readFileSync(new URL('../scripts/bdtopo-tiles.py', import.meta.url), 'utf8');
  assert.ok(script.includes('NOT_TOMBS = ("Crématorium", "Cimetière animalier")'));
  // Le picto est dessiné sur un canvas, absent sous Node : canvas factice.
  const g = globalThis as { document?: unknown };
  const ctx2d = new Proxy({}, { get: () => () => undefined, set: () => true });
  g.document = { createElement: () => ({ width: 0, height: 0, getContext: () => ctx2d }) };
  try {
    const styles = styled({ [KIND]: 'tomb' });
    assert.ok(styles.some((st) => st.getImage()));
    assert.deepEqual(texts(styles), ['tombeau']);
  } finally {
    delete g.document;
  }
});
