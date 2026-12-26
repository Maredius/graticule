import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RASTER_STAGES,
  VECTOR_STAGES,
  createTilePassProgress,
  mapProgressPct,
  neverBackwards,
} from '../src/export/export-progress.ts';

test('tuiles : avance avec les tuiles restantes, sans reculer quand la file se regarnit', () => {
  const progress = createTilePassProgress();
  assert.equal(progress(0), 0, 'file pas encore remplie');
  assert.equal(progress(300), 0);
  assert.equal(progress(150), 0.5);
  assert.equal(progress(200), 0.5);
  assert.equal(progress(30), 0.9);
  assert.equal(progress(0), 1);
});

test('fond : la passe unique du PDF vectoriel couvre toute l’étape, les blocs se la partagent', () => {
  assert.equal(mapProgressPct(VECTOR_STAGES, 0, 1, 0), VECTOR_STAGES.mapStart);
  assert.equal(mapProgressPct(VECTOR_STAGES, 0, 1, 1), VECTOR_STAGES.mapEnd);
  assert.equal(mapProgressPct(RASTER_STAGES, 1, 4, 1), mapProgressPct(RASTER_STAGES, 2, 4, 0));
  assert.equal(mapProgressPct(RASTER_STAGES, 3, 4, 1), RASTER_STAGES.mapEnd);
});

test('barre : le pourcentage ne recule pas, le libellé suit', () => {
  const seen: [number, string][] = [];
  const report = neverBackwards((pct, label) => seen.push([pct, label]));
  report(40, 'a');
  report(30, 'b');
  report(50, 'c');
  assert.deepEqual(seen, [[40, 'a'], [40, 'b'], [50, 'c']]);
});
