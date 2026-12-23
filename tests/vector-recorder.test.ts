/**
 * Canevas enregistreur de l'export vectoriel : traduction des appels Canvas 2D en opérateurs
 * PDF. Valeurs attendues tirées de la spécification Canvas 2D (WHATWG) et de la norme PDF
 * (ISO 32000-1 : opérateurs de chemin, de couleur et de texte, matrice [a b c d e f]).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RecordingContext2D,
  VectorResources,
  collectVectorBody,
  invert,
  mul,
  num,
  parseColor,
  parseFont,
  type Mat,
  type TextMeasurer,
} from '../src/export/vector-recorder.ts';
import { cssToPageMatrix } from '../src/export/vector-export.ts';
import type { VecText } from '../src/export/pdf-types.ts';

const MM = 72 / 25.4;

/** Mesures fixes : 5 px par caractère, ligne de base alphabétique 4 px sous « middle ». */
const measurer: TextMeasurer = {
  width: (text) => text.length * 5,
  baselineShift: (_font, baseline) => (baseline === 'middle' ? 4 : 0),
};

function recorder(base: Mat = [1, 0, 0, 1, 0, 0]) {
  const res = new VectorResources();
  const canvas = { width: 100, height: 100 } as HTMLCanvasElement;
  const rec = new RecordingContext2D(canvas, res, measurer);
  rec.begin(base);
  return { rec, res, text: () => rec.items.filter((i) => typeof i === 'string').join('') };
}

test('matrices : composition (B puis A) et inverse', () => {
  const A: Mat = [2, 0, 0, 3, 10, 20];
  const B: Mat = [1, 0, 0, 1, 5, 7];
  assert.deepEqual(mul(A, B), [2, 0, 0, 3, 20, 41]);
  const inv = invert(A)!;
  assert.deepEqual(mul(A, inv).map((v) => Math.round(v * 1e9) / 1e9), [1, 0, 0, 1, 0, 0]);
  assert.equal(invert([0, 0, 0, 0, 1, 1]), null);
});

test('nombres PDF : deux décimales, sans « -0 »', () => {
  assert.equal(num(1.23456), '1.23');
  assert.equal(num(-0.001), '0');
  assert.equal(num(12), '12');
});

test('couleurs CSS : hexadécimal court et long, rgb(), rgba()', () => {
  assert.deepEqual(parseColor('#ff0000'), { r: 1, g: 0, b: 0, a: 1 });
  assert.deepEqual(parseColor('#0f08'), { r: 0, g: 1, b: 0, a: 0x88 / 255 });
  assert.deepEqual(parseColor('rgba(255, 128, 0, 0.5)'), { r: 1, g: 128 / 255, b: 0, a: 0.5 });
  assert.deepEqual(parseColor('rgb(0 0 255)'), { r: 0, g: 0, b: 1, a: 1 });
  assert.deepEqual(parseColor('transparent')?.a, 0);
});

test('polices CSS d’OpenLayers : style, graisse et corps', () => {
  assert.deepEqual(parseFont('italic 700 12.5px "Graticule Condensed", sans-serif'), { weight: 700, italic: true, sizePx: 12.5 });
  assert.deepEqual(parseFont('400 8px "Graticule Condensed"'), { weight: 400, italic: false, sizePx: 8 });
  assert.deepEqual(parseFont('bold 10px Arial'), { weight: 700, italic: false, sizePx: 10 });
});

test('pixels CSS de la vue → points de la page (y vers le haut)', () => {
  // 0,28 mm par pixel, cadre utile à (20 mm, 30 mm) d'une page de 750 mm, coin du cadre au pixel (10, 10).
  const m = cssToPageMatrix({ mmPerCss: 0.28, u0: 10, v0: 10, mapLeftMm: 20, mapTopMm: 30, pageWidthMm: 570, pageHeightMm: 750 });
  const [x, y] = [m[0] * 10 + m[4], m[3] * 10 + m[5]];
  assert.ok(Math.abs(x - 20 * MM) < 1e-9);
  assert.ok(Math.abs(y - (750 - 30) * MM) < 1e-9);
  // 100 px plus bas : 28 mm plus bas sur la page.
  assert.ok(Math.abs(m[3] * 110 + m[5] - (750 - 58) * MM) < 1e-9);
});

test('trait : chemin transformé, couleur, épaisseur, extrémités et tirets mis à l’échelle', () => {
  const { rec, text } = recorder([2, 0, 0, -2, 0, 200]);
  rec.strokeStyle = '#ff0000';
  rec.lineWidth = 0.5;
  rec.lineCap = 'round';
  rec.setLineDash([3, 1]);
  rec.beginPath();
  rec.moveTo(10, 10);
  rec.lineTo(20, 10);
  rec.stroke();
  const s = text();
  assert.match(s, /1 0 0 RG\n/);
  assert.match(s, /\n1 w\n/);
  assert.match(s, /1 J\n/);
  assert.match(s, /\[6 2\] 0 d\n/);
  assert.match(s, /20 180 m\n40 180 l\nS\n/);
});

test('aplat : opacité par état graphique, règle pair-impair, rien pour une couleur transparente', () => {
  const { rec, res, text } = recorder();
  rec.fillStyle = 'rgba(0, 0, 255, 0.5)';
  rec.fillRect(0, 0, 10, 10);
  rec.fillStyle = 'rgba(0,0,0,0)';
  rec.fillRect(0, 0, 10, 10);
  rec.fillStyle = '#000';
  rec.beginPath();
  rec.rect(0, 0, 1, 1);
  rec.fill('evenodd');
  const s = text();
  const ga = [...res.alphas.values()].find((a) => a.ca === 0.5);
  assert.ok(ga, 'état graphique à 50 % attendu');
  assert.ok(s.includes(`/${ga.name} gs`));
  assert.equal((s.match(/\nf\n/g) ?? []).length, 1);
  assert.match(s, /f\*\n$/);
  assert.equal(res.stats.paths, 2);
});

test('cercle : quatre courbes de Bézier qui reviennent au point de départ', () => {
  const { rec, text } = recorder();
  rec.fillStyle = '#000';
  rec.beginPath();
  rec.arc(50, 50, 10, 0, Math.PI * 2);
  rec.fill();
  const s = text();
  assert.match(s, /60 50 m\n/);
  const curves = s.match(/ c\n/g) ?? [];
  assert.equal(curves.length, 4);
  assert.match(s, /60 50 c\n/);
});

test('save/restore : q/Q seulement autour d’un découpage, état PDF suivi au plus juste', () => {
  const { rec, text } = recorder();
  rec.fillStyle = '#ff0000';
  rec.fillRect(0, 0, 1, 1);
  rec.save();
  rec.fillStyle = '#00ff00';
  rec.fillRect(0, 0, 1, 1);
  rec.restore();
  rec.fillStyle = '#ff0000';
  rec.fillRect(0, 0, 1, 1);
  // Sans découpage, pas de q/Q : le rouge doit donc être réémis après le vert.
  let s = text();
  assert.ok(!/(^|\n)[qQ]\n/.test(s));
  assert.equal((s.match(/1 0 0 rg/g) ?? []).length, 2);
  rec.save();
  rec.beginPath();
  rec.rect(0, 0, 5, 5);
  rec.clip();
  rec.fillStyle = '#0000ff';
  rec.fillRect(0, 0, 1, 1);
  rec.restore();
  rec.fillStyle = '#ff0000';
  rec.fillRect(0, 0, 1, 1);
  s = text();
  // Q rétablit le rouge d'avant le découpage : pas de nouvelle couleur après.
  assert.match(s, /q\n0 0 m\n5 0 l\n5 5 l\n0 5 l\nh\nW n\n0 0 1 rg\n[\s\S]*f\nQ\n0 0 m\n1 0 l\n1 1 l\n0 1 l\nh\nf\n$/);
});

test('découpage de tuile : élargi pour recouvrir la tuile voisine, les autres découpages intacts', () => {
  const quad = (pts: number[][]) => {
    const { rec, text } = recorder();
    rec.save();
    rec.beginPath();
    pts.forEach(([x, y], i) => (i ? rec.lineTo(x, y) : rec.moveTo(x, y)));
    rec.clip();
    return text();
  };
  assert.match(quad([[10, 10], [10, 30], [50, 30], [50, 10]]), /9\.64 9\.64 m\n9\.64 30\.36 l\n50\.36 30\.36 l\n50\.36 9\.64 l\nW n/);
  assert.match(quad([[10, 10], [12, 30], [50, 30], [50, 10]]), /10 10 m\n12 30 l\n50 30 l\n50 10 l\nW n/);
});

test('regroupement : tracés opaques de même style en un seul chemin, motifs regroupés par motif', () => {
  const { rec, text } = recorder();
  rec.strokeStyle = '#000';
  for (let i = 0; i < 3; i++) {
    rec.beginPath();
    rec.moveTo(i, 0);
    rec.lineTo(i, 1);
    rec.stroke();
  }
  const s = text();
  assert.equal((s.match(/\nS\n/g) ?? []).length, 1);
  assert.equal((s.match(/ m\n/g) ?? []).length, 3);
  // Une opacité partielle n'est jamais regroupée (les recouvrements se cumulent).
  const t = recorder();
  t.rec.fillStyle = 'rgba(0,0,0,0.5)';
  t.rec.fillRect(0, 0, 1, 1);
  t.rec.fillRect(0, 0, 1, 1);
  assert.equal((t.text().match(/\nf\n/g) ?? []).length, 2);
});

test('effacement (destination-out) : formes envoyées au masque, pas au contenu', () => {
  const { rec, res, text } = recorder();
  rec.strokeStyle = '#000';
  rec.beginPath();
  rec.moveTo(0, 0);
  rec.lineTo(5, 5);
  rec.stroke();
  rec.save();
  rec.globalCompositeOperation = 'destination-out';
  rec.fillStyle = '#000';
  rec.fillRect(0, 0, 3, 3);
  rec.restore();
  assert.ok(rec.mask);
  assert.match(rec.mask.items.join(''), /0 g\n0 0 m\n3 0 l\n3 3 l\n0 3 l\nh\nf\n/);
  assert.ok(!text().includes('3 3 l'));
  const body = collectVectorBody([rec], res, 100, 100);
  assert.equal(body.masks.length, 1);
  assert.match(body.items[0] as string, /^q\n\/Mk1 gs\n/);
});

test('texte : vrai texte PDF, centré, ligne de base alphabétique, halo en contour', () => {
  const { rec } = recorder();
  rec.font = 'italic 700 10px "Graticule Condensed"';
  rec.textAlign = 'center';
  rec.textBaseline = 'middle';
  rec.strokeStyle = '#ffffff';
  rec.lineWidth = 2;
  rec.strokeText('Vilotte', 100, 50);
  rec.fillStyle = '#000000';
  rec.fillText('Vilotte', 100, 50);
  const texts = rec.items.filter((i): i is VecText => typeof i !== 'string');
  assert.equal(texts.length, 2);
  assert.deepEqual(texts.map((t) => t.mode), [1, 0]);
  const t = texts[1];
  assert.equal(t.s, 'Vilotte');
  assert.equal(t.weight, 700);
  assert.equal(t.italic, true);
  // Corps 10, y retourné (glyphe vers le haut), origine décalée de la demi-largeur (7 × 5 / 2)
  // et descendue de la distance « middle » → ligne de base alphabétique.
  assert.deepEqual(t.m, [10, 0, 0, -10, 100 - 17.5, 54]);
});

test('hors enregistrement, rien n’est émis ; un effacement complet du canevas repart à zéro', () => {
  const { rec } = recorder();
  rec.fillStyle = '#000';
  rec.fillRect(0, 0, 1, 1);
  assert.ok(rec.items.length > 0);
  rec.clearRect(0, 0, 100, 100);
  assert.equal(rec.items.length, 0);
  rec.active = false;
  rec.fillRect(0, 0, 1, 1);
  assert.equal(rec.items.length, 0);
});
