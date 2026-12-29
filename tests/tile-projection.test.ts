import { test } from 'node:test';
import assert from 'node:assert/strict';
import proj4 from 'proj4';
import { register } from 'ol/proj/proj4.js';
import { get, getTransform } from 'ol/proj.js';
import RenderFeature from 'ol/render/Feature.js';
import type OlVectorTile from 'ol/VectorTile.js';
import type { FeatureLike } from 'ol/Feature.js';
import { reprojectTileFeatures } from '../src/map/dtm50/tile-projection.ts';

proj4.defs('DTM-TM:test', '+proj=tmerc +lat_0=0 +lon_0=2.1667 +k=0.9996 +x_0=500000 +y_0=0 +datum=WGS84 +units=m +no_defs');
register(proj4);
const R = 20037508.342789244;

/** Écart maximal (m) entre la reprojection d'une tuile et proj4, sommet par sommet. */
function tileError(z: number, lon: number, lat: number): number {
  const src = get('EPSG:3857')!;
  const n = 2 ** z;
  const size = (2 * R) / n;
  const tx = Math.floor(((lon + 180) / 360) * n);
  const ty = Math.floor(((1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2) * n);
  const pts: number[] = [];
  // Pseudo-aléa reproductible, marge de 5 % autour de la tuile (tampon des tuiles vectorielles).
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 6000; i++) pts.push(-R + (tx - 0.05 + rnd() * 1.1) * size, R - (ty + 1.05 - rnd() * 1.1) * size);
  const f = new RenderFeature('LineString', pts.slice(), [pts.length], 2, {}, undefined);
  const vt = { projection: null } as unknown as OlVectorTile<FeatureLike>;
  const [g] = reprojectTileFeatures(vt, [f], src, () => 'DTM-TM:test') as RenderFeature[];
  const want = getTransform(src, get('DTM-TM:test')!)(pts.slice(), undefined, 2);
  const got = g.getFlatCoordinates();
  return Math.max(...got.map((v, k) => Math.abs(v - want[k])));
}

test('tuiles reprojetées par grille : écart avec proj4 sous 5 mm + un millionième du côté de la tuile', () => {
  for (const z of [8, 9, 10, 11, 12, 13, 14]) {
    for (const [lon, lat] of [[2.1, 46.6], [-4.5, 48.4], [7.5, 43.8], [9.4, 42.2]]) {
      const e = tileError(z, lon, lat);
      const span = ((2 * R) / 2 ** z) * 1.1;
      assert.ok(e <= 0.005 + 1e-6 * span, `niveau ${z} (${lon}, ${lat}) : ${e} m`);
      // Tuiles de l'export (niveau 12 et plus) : moins de 5 mm, 0,1 µm sur le papier au 1:50 000.
      if (z >= 12) assert.ok(e < 0.005, `niveau ${z} : ${e} m`);
    }
  }
});
