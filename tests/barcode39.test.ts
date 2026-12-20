/**
 * Code 39 (ISO/IEC 16388). Motifs de référence de la norme (n = étroit, w = large, barre et
 * espace alternés en commençant par une barre), saisis ici indépendamment du code.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { code39Bars } from '../src/layout/barcode39.ts';

const REF: Record<string, string> = {
  '*': 'nwnnwnwnn',
  '0': 'nnnwwnwnn',
  '1': 'wnnwnnnnw',
  '9': 'nnwwnnwnn',
  A: 'wnnnnwnnw',
  N: 'nnnnwnnww',
  Z: 'nwwnwnnnn',
  '-': 'nwnnnnwnw',
  '.': 'wwnnnnwnn',
  ' ': 'nwwnnnwnn',
  '/': 'nwnwnnnwn',
};

/** Relit le symbole : largeurs de barres et d'espaces, en modules, par caractère. */
function decode(text: string, ratio: number): string[] {
  const x = 0.25;
  const { bars, width } = code39Bars(text, x, ratio);
  const elems: number[] = [];
  for (let i = 0; i < bars.length; i++) {
    elems.push(bars[i].w);
    const next = bars[i + 1];
    if (next) elems.push(next.x - bars[i].x - bars[i].w);
  }
  assert.ok(Math.abs(bars[bars.length - 1].x + bars[bars.length - 1].w - width) < 1e-9);
  const out: string[] = [];
  for (let c = 0; c * 10 < elems.length; c++) {
    out.push(elems.slice(c * 10, c * 10 + 9).map((w) => (Math.abs(w - x * ratio) < 1e-9 ? 'w' : 'n')).join(''));
    const gap = elems[c * 10 + 9];
    if (gap !== undefined) assert.ok(Math.abs(gap - x) < 1e-9, 'espace intercaractère étroit');
  }
  return out;
}

test('motifs de la norme, encadrés par le caractère de début et de fin', () => {
  for (const ratio of [2.5, 3]) {
    for (const [ch, pat] of Object.entries(REF)) {
      if (ch === '*') continue;
      assert.deepEqual(decode(ch, ratio), [REF['*'], pat, REF['*']], `caractère « ${ch} », rapport ${ratio}`);
    }
  }
});

test('chaque caractère : 5 barres, 4 espaces, 3 éléments larges', () => {
  const { bars } = code39Bars('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-. $/+%', 1);
  assert.equal(bars.length, (43 + 2) * 5);
  for (const pat of decode('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-. $/+%', 3)) {
    assert.equal([...pat].filter((c) => c === 'w').length, 3);
  }
});

test('largeur totale : (6 + 3·rapport) modules par caractère, plus les espaces intercaractères', () => {
  const x = 0.19;
  const { width } = code39Bars('7610-01-123-4567', x, 3);
  const n = '7610-01-123-4567'.length + 2;
  assert.ok(Math.abs(width - (n * (6 + 9) + (n - 1)) * x) < 1e-9);
});

test('minuscules converties, caractères non codables ignorés', () => {
  assert.deepEqual(decode('ab', 3), decode('AB', 3));
  assert.deepEqual(decode('A_é#B', 3), decode('AB', 3));
});
