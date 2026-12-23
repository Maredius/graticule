import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import RenderFeature from 'ol/render/Feature.js';
import type Style from 'ol/style/Style.js';
import { KIND, createBdtopoStyleFunction, semaphoreText } from '../src/map/dtm50/bdtopo.ts';
import { REEF_NAME, matchMarinePoints, overlayFromFeatures } from '../src/map/dtm50/bdtopo-overlay.ts';
import { MARITIME_AREAS, MARITIME_KIND, MARITIME_POINTS, createMaritimeStyleFunction } from '../src/map/dtm50/maritime.ts';
import { LARGER_THAN_SYMBOL, annotateBuildings, hideUnderForts } from '../src/map/dtm50/buildings.ts';
import { DTM50, mm } from '../src/map/dtm50/palette.ts';
import { createDtm50StyleFunction } from '../src/map/dtm50/style.ts';
import { PICTOS } from '../src/map/dtm50/pictos.ts';
import { SEA_ROCK, prepareTidalWater } from '../src/map/dtm50/tidal.ts';
import { TIDAL_WATER_NOTE, standardNoteLines } from '../src/layout/military-marginalia.ts';

// Les pictogrammes ont besoin d'un canevas : document factice.
const noop = () => undefined;
const fake2d = new Proxy({}, { get: () => noop, set: () => true });
(globalThis as Record<string, unknown>).document ??= { createElement: () => ({ width: 0, height: 0, getContext: () => fake2d }) };

const point = (props: Record<string, unknown>, x = 0, y = 0) => new RenderFeature('Point', [x, y], [], 2, props, undefined);
const square = (props: Record<string, unknown>) =>
  new RenderFeature('Polygon', [0, 0, 500, 0, 500, 500, 0, 500, 0, 0], [10], 2, props, undefined);
const list = (out: unknown): Style[] => (Array.isArray(out) ? out : out ? [out] : []) as Style[];
const styled = (f: RenderFeature, scale = 50_000) =>
  list(createMaritimeStyleFunction({ pixelRatio: () => 1, scaleDenominator: () => scale })(f, 1));
const texts = (styles: Style[]) => styles.map((s) => s.getText()?.getText()).filter(Boolean);

test('cotes des symboles de l’annexe H : épave, roche, duc-d’albe, plate-forme', () => {
  assert.deepEqual([PICTOS.wreck.w, PICTOS.wreck.h], [3.408, 1.912]);
  assert.deepEqual([PICTOS.dolphin.w, PICTOS.offshore.w], [0.8, 1.2]);
  assert.equal(PICTOS.hazardousRock.anchor[0] * 2, PICTOS.hazardousRock.w);
});

test('épave (PO_1703) : symbole seul ; mouillage (PO_1853) : ancre et nom en cyan', () => {
  const wreck = styled(point({ [MARITIME_KIND]: 'wreck' }));
  assert.equal(wreck.length, 1);
  assert.ok(wreck[0].getImage());
  const anchorage = styled(point({ [MARITIME_KIND]: 'anchorage', texte: 'Mouillage de Binic' }));
  assert.deepEqual(texts(anchorage), ['Mouillage de Binic']);
  assert.equal(anchorage[1].getText()!.getFill()!.getColor(), DTM50.cyan);
});

test('emprises : contour seul, écriture portée par un point à part', () => {
  const area = styled(square({ [MARITIME_KIND]: 'anchorageArea' }));
  assert.equal(area[0].getStroke()!.getColor(), DTM50.cyan);
  assert.equal(area[0].getStroke()!.getLineDash()!.length, 2);
  assert.deepEqual(texts(area), []);
  assert.deepEqual(texts(styled(point({ [MARITIME_KIND]: 'label', texte: 'cultures marines' }))), ['cultures marines']);
});

test('au-delà du 1:60 000 : dangers et mouillages seuls, sans écriture', () => {
  assert.equal(styled(point({ [MARITIME_KIND]: 'station', texte: 'marégraphe' }), 100_000).length, 0);
  assert.equal(styled(point({ [MARITIME_KIND]: 'anchorage', texte: 'Mouillage de Binic' }), 100_000).length, 1);
  assert.equal(styled(point({ [MARITIME_KIND]: 'wreck' }), 200_000).length, 0);
});

test('le script et la carte connaissent les mêmes natures', () => {
  const script = readFileSync(new URL('../scripts/maritime-tiles.py', import.meta.url), 'utf8');
  for (const k of [...Object.keys(MARITIME_POINTS), ...Object.keys(MARITIME_AREAS), 'label']) assert.ok(script.includes(`"${k}"`), k);
});

test('sélection des épaves, amincissement et écritures au pluriel (script)', () => {
  const code = `
import importlib.util, json, sys
sys.path.insert(0, sys.argv[1].rsplit("/", 1)[0])  # modules voisins, comme en lancement direct
s = importlib.util.spec_from_file_location("m", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
m.log = lambda _: None
w = lambda x, d, t=None: {"geometry": {"type": "Point", "coordinates": [x, 48]}, "properties": {"brassiage": d, "caract_obj": t}}
wrecks = m.exposed_wrecks([w(1, 12), w(2, -1.5), w(3, 0), w(4, None, "épave découvrante"), w(5, None, "n'est plus découvrante"), w(6, None), w(7, None)], lambda pts: {(6, 48)})
pt = lambda dx: (1 + dx / 74500, 48)
thin = m.thin([("dolphin", pt(0), "duc-d'albe"), ("dolphin", pt(20), "duc-d'albe"), ("dolphin", pt(100), "duc-d'albe"), ("dolphin", pt(900), "duc-d'albe")])
print(json.dumps([[p[0] for p in wrecks], [t[2] for t in thin]]))
`;
  const script = new URL('../scripts/maritime-tiles.py', import.meta.url).pathname;
  const run = spawnSync('python3', ['-c', code, script], { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), [[2, 3, 4, 6], ["ducs-d'albe", null, "duc-d'albe"]]);
});

test('sémaphore (BB155) : nom de la station, nature ajoutée si le nom ne la dit pas (LPO_042)', () => {
  assert.equal(semaphoreText('Sémaphore de la Hague'), 'Sémaphore de la Hague');
  assert.equal(semaphoreText('Vigie de Cépet'), 'Vigie de Cépet (sémaphore)');
  assert.equal(semaphoreText(undefined), 'sémaphore');
});

test('récif et épave de la BD TOPO : symbole sans écriture', () => {
  const fn = createBdtopoStyleFunction({ pixelRatio: () => 1, scaleDenominator: () => 50_000 });
  for (const kind of ['reef', 'wreck']) {
    const styles = list(fn(point({ [KIND]: kind }), 1));
    assert.equal(styles.length, 1);
    assert.ok(styles[0].getImage());
  }
});

test('amer du Plan IGN retiré sur une épave, nom de récif décalé', () => {
  const overlay = overlayFromFeatures([point({ [KIND]: 'wreck' }, 100, 0), point({ [KIND]: 'reef' }, 500, 0)]);
  const reefName = point({ layer: 'toponyme_oro_ponc' }, 500, 2);
  const features = [
    point({ layer: 'bati_ponc', symbo: 'AMER' }, 103, 0),
    point({ layer: 'bati_ponc', symbo: 'AMER' }, 300, 0),
    reefName,
    point({ layer: 'toponyme_oro_ponc' }, 900, 0),
  ];
  matchMarinePoints(features, overlay);
  assert.equal(features.length, 3);
  assert.equal(reefName.get(REEF_NAME), true);
  assert.equal(features[2].get(REEF_NAME), undefined);
});

test('bloc rocheux du Plan IGN : roche dangereuse (PO_1696) dans l’eau de marée, rocher à terre', () => {
  const rock = (x: number) => point({ layer: 'oro_ponc', symbo: 'BLOC_ROCHEUX_ISOLE' }, x, 100);
  const sea = square({ layer: 'hydro_surf', symbo: 'ZONE_MARINE' });
  const [first, touching, onReef, ashore] = [rock(100), rock(140), rock(400), rock(900)];
  const features = [sea, first, touching, onReef, ashore];
  prepareTidalWater(features, [[402, 100]]);
  assert.deepEqual(features, [sea, first, ashore]);
  assert.equal(first.get(SEA_ROCK), true);
  assert.equal(ashore.get(SEA_ROCK), undefined);
});

test('petit fort : symbole seul, sans les murs ni les bâtiments ordinaires qu’il recouvre', () => {
  const box = (symbo: string, x: number, size: number) =>
    new RenderFeature('Polygon', [x, 0, x + size, 0, x + size, size, x, size, x, 0], [10], 2, { layer: 'bati_surf', symbo }, undefined);
  const wall = (x: number) => new RenderFeature('LineString', [x, 0, x + 20, 20], [4], 2, { layer: 'bati_lin', symbo: 'MUR' }, undefined);
  const [fort, house, chapel, farHouse, farWall] = [box('FORTIF_SURF', 0, 19), box('BATI_QQUE', 20, 5), box('CHAPELLE_SURF', 20, 5), box('BATI_QQUE', 90, 5), wall(100)];
  const features = [fort, house, chapel, farHouse, wall(0), farWall];
  hideUnderForts(features);
  assert.deepEqual(features, [fort, chapel, farHouse, farWall]);
  const citadel = [box('FORTIF_SURF', 0, 300), box('BATI_QQUE', 150, 5)];
  hideUnderForts(citadel);
  annotateBuildings(citadel);
  assert.equal(citadel.length, 2);
  assert.equal(citadel[0].get(LARGER_THAN_SYMBOL), true);
});

test('espace protégé réduit à un îlot : bande verte sans anneau noir (PO_0185)', () => {
  const ring = (size: number) =>
    new RenderFeature('LineString', [0, 0, size, 0, size, size, 0, size, 0, 0], [10], 2, { layer: 'limite_lin', symbo: 'LIM_PARC_NATUREL' }, undefined);
  const style = createDtm50StyleFunction({ pixelRatio: () => 1, scaleDenominator: () => 50_000 }, 'mainBelow');
  // Résolution du 1:50 000 : 1 mm papier = 50 m.
  const resolution = 50 / mm(1);
  const colors = (size: number) => list(style(ring(size), resolution)).map((s) => s.getStroke()?.getColor()).filter(Boolean);
  assert.deepEqual(colors(80), [DTM50.green42]);
  assert.ok(colors(400).includes(DTM50.black));
});

test('note de navigation (AC § 3.7.2) : seulement sur une feuille où passe le trait de côte', () => {
  assert.equal(TIDAL_WATER_NOTE[0], 'NOT TO BE USED FOR SURFACE OR SUBSURFACE MARITIME NAVIGATION.');
  const notes = (tidal: boolean) =>
    standardNoteLines({ config: { milLanguage: 'en-fr' }, data: { hydro: { tidal } } } as unknown as Parameters<typeof standardNoteLines>[0]).map((n) => n.s);
  for (const text of TIDAL_WATER_NOTE) {
    assert.ok(notes(true).includes(text));
    assert.ok(!notes(false).includes(text));
  }
});
