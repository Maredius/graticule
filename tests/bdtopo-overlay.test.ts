import { test } from 'node:test';
import assert from 'node:assert/strict';
import RenderFeature from 'ol/render/Feature.js';
import type { FeatureLike } from 'ol/Feature.js';
import { DEPOT, cutDitches, markDepots, overlayFromFeatures } from '../src/map/dtm50/bdtopo-overlay.ts';
import { ditchKind } from '../src/map/dtm50/bdtopo.ts';

const lineFeature = (flat: number[], props: Record<string, unknown>) =>
  new RenderFeature('LineString', flat, [flat.length], 2, props, undefined);
const square = (x: number, y: number, size: number, props: Record<string, unknown>) =>
  new RenderFeature('Polygon', [x, y, x + size, y, x + size, y + size, x, y + size, x, y], [10], 2, props, undefined);

test('fossé : pérenne faute d’information, intermittent ou à sec en tireté, buses écartées', () => {
  assert.equal(ditchKind('Permanent', '0'), 'ditch');
  assert.equal(ditchKind(undefined, undefined), 'ditch');
  assert.equal(ditchKind('Intermittent', '0'), 'ditchDry');
  assert.equal(ditchKind('Sec', '0'), 'ditchDry');
  assert.equal(ditchKind('Permanent', '-1'), null);
});

test('le cours d’eau du Plan IGN est coupé là où il suit un fossé', () => {
  // Cours d'eau de 0 à 1 000 m vers l'est ; fossé entre 400 et 700 m, décalé de 3 m.
  const river = lineFeature([0, 0, 200, 0, 400, 0, 500, 0, 600, 0, 700, 0, 1000, 0], { layer: 'hydro_reseau', symbo: 'COURS_D_EAU' });
  const other = lineFeature([0, 500, 1000, 500], { layer: 'hydro_reseau', symbo: 'COURS_D_EAU' });
  const features: FeatureLike[] = [river, other];
  const overlay = overlayFromFeatures([lineFeature([400, 3, 700, 3], { dtm50_bdtopo: 'ditchDry' })]);
  assert.equal(cutDitches(features, overlay.ditches), 1);
  const cut = features[0] as RenderFeature;
  assert.equal(cut.getType(), 'MultiLineString');
  assert.deepEqual(cut.getFlatCoordinates(), [0, 0, 200, 0, 400, 0, 700, 0, 1000, 0]);
  assert.deepEqual(cut.getEnds(), [6, 10]);
  assert.equal(cut.get('symbo'), 'COURS_D_EAU');
  assert.equal(features[1], other);
});

test('un cours d’eau entièrement fossé disparaît', () => {
  const features: FeatureLike[] = [lineFeature([0, 0, 100, 0], { layer: 'hydro_reseau' })];
  cutDitches(features, [[0, 1, 100, 1]]);
  assert.equal(features.length, 0);
});

test('une zone « Divers industriel » que la BD TOPO dit dépôt est marquée', () => {
  const zai = square(0, 0, 200, { layer: 'bati_zai', nature: 'Divers industriel' });
  const usine = square(0, 0, 200, { layer: 'bati_zai', nature: 'Usine' });
  const far = square(5000, 0, 200, { layer: 'bati_zai', nature: 'Divers industriel' });
  const overlay = overlayFromFeatures([square(10, 10, 180, { dtm50_bdtopo: 'depot' })]);
  assert.equal(markDepots([zai, usine, far], overlay.depots), 1);
  assert.equal(zai.get(DEPOT), true);
  assert.equal(usine.get(DEPOT), undefined);
  assert.equal(far.get(DEPOT), undefined);
});
