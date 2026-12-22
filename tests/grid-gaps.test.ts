import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGridGaps } from '../src/export/grid-gaps.ts';

/** Écriture opaque de x = 4 à 6 mm, sur toute la hauteur d'un bloc de 10 × 2 mm à 10 px/mm. */
function mask(xMm = 0) {
  const width = 100;
  const height = 20;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 40; x < 60; x++) data[(y * width + x) * 4 + 3] = 255;
  return { data, width, height, xMm, yMm: 0, pxPerMm: 10 };
}

test('quadrillage du PDF image : coupé sous une écriture (§ 4.5)', () => {
  const gaps = createGridGaps([{ isMajor: true, ptsMm: [[0, 1], [10, 1]] }]);
  gaps.hide(mask());
  const [left, right, ...rest] = gaps.visible();
  assert.equal(rest.length, 0);
  assert.deepEqual(left.ptsMm[0], [0, 1]);
  assert.ok(Math.abs(left.ptsMm.at(-1)![0] - 4) <= 0.06);
  assert.ok(Math.abs(right.ptsMm[0][0] - 6) <= 0.06);
  assert.deepEqual(right.ptsMm.at(-1), [10, 1]);
  assert.ok(left.isMajor && right.isMajor);
});

test('quadrillage du PDF image : intact hors des écritures, sommets gardés', () => {
  const line = { isMajor: false, ptsMm: [[0, 1], [2, 1], [3, 1.5]] as Array<[number, number]> };
  const gaps = createGridGaps([line]);
  gaps.hide(mask(100));
  assert.deepEqual(gaps.visible(), [line]);
});
