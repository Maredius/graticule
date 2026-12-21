import { test } from 'node:test';
import assert from 'node:assert/strict';
import RenderFeature from 'ol/render/Feature.js';
import type { FeatureLike } from 'ol/Feature.js';
import { prepareTidalWater } from '../src/map/dtm50/tidal.ts';
import { waterAreas } from '../src/layout/water-areas.ts';

type Props = Record<string, unknown>;
const line = (flat: number[], props: Props) => new RenderFeature('LineString', flat, [flat.length], 2, props, undefined);
/** Rectangles réunis en un seul objet, comme dans les tuiles (contours dans le sens des tuiles). */
const rects = (list: number[][], props: Props) => {
  const flat: number[] = [];
  const ends: number[] = [];
  for (const [x0, y0, x1, y1] of list) {
    flat.push(x0, y0, x0, y1, x1, y1, x1, y0, x0, y0);
    ends.push(flat.length);
  }
  return new RenderFeature('Polygon', flat, ends, 2, props, undefined);
};
const find = (features: FeatureLike[], symbo: string) => features.filter((f) => f.get('symbo') === symbo) as RenderFeature[];

// Estuaire nord-sud à l'équateur (1 unité = 1 m) : vasière ouest, chenal, vasière est.
const estuary = (): FeatureLike[] => [
  rects([[0, 0, 400, 2000], [400, 0, 600, 2000], [600, 0, 1000, 2000]], { layer: 'hydro_surf', symbo: 'ZONE_D_ESTRAN' }),
  line([0, 0, 0, 2000], { layer: 'hydro_laisse', symbo: 'LAISSE_HAUTES_MERS' }),
  line([1000, 0, 1000, 2000], { layer: 'hydro_laisse', symbo: 'LAISSE_HAUTES_MERS' }),
  line([400, 0, 400, 2000], { layer: 'hydro_laisse', symbo: 'LAISSE_BASSES_MERS' }),
  line([600, 0, 600, 2000], { layer: 'hydro_laisse', symbo: 'LAISSE_BASSES_MERS' }),
];

test('le chenal typé en estran devient de l’eau de marée, les vasières restent de l’estran', () => {
  const features = estuary();
  prepareTidalWater(features);
  const [foreshore] = find(features, 'ZONE_D_ESTRAN');
  const [channel] = find(features, 'ZONE_MARINE');
  assert.deepEqual(foreshore.getEnds(), [10, 20]);
  assert.deepEqual(foreshore.getExtent(), [0, 0, 1000, 2000]);
  assert.deepEqual(channel.getExtent(), [400, 0, 600, 2000]);
});

test('sans laisse de basse mer, l’estran reste tel quel', () => {
  const area = rects([[0, 0, 1000, 1000]], { layer: 'hydro_surf', symbo: 'ZONE_D_ESTRAN' });
  const features: FeatureLike[] = [area];
  prepareTidalWater(features);
  assert.deepEqual(features, [area]);
});

test('l’axe d’un cours d’eau s’arrête à l’entrée dans l’eau de marée', () => {
  const inland = line([-900, 100, -100, 100], { layer: 'hydro_reseau', symbo: 'COURS_D_EAU' });
  const features: FeatureLike[] = [
    ...estuary(),
    line([500, 0, 500, 2000], { layer: 'hydro_reseau', symbo: 'COURS_D_EAU_LAR' }),
    line([-500, 1000, 500, 1000], { layer: 'hydro_reseau', symbo: 'COURS_D_EAU' }),
    inland,
  ];
  prepareTidalWater(features);
  assert.equal(find(features, 'COURS_D_EAU_LAR').length, 0);
  const rivers = find(features, 'COURS_D_EAU');
  assert.equal(rivers.length, 2);
  const flat = rivers[0].getFlatCoordinates();
  assert.equal(flat[0], -500);
  assert.ok(Math.abs(flat[flat.length - 2]) < 1, `fin à x = ${flat[flat.length - 2]}`);
  assert.equal(rivers[1], inland);
});

test('points de l’estran supprimés à moins de 0,5 mm du trait de côte (SPO_047)', () => {
  const features: FeatureLike[] = [
    rects([[0, 0, 1000, 1000]], { layer: 'hydro_surf', symbo: 'ZONE_D_ESTRAN' }),
    line([0, 0, 1000, 0], { layer: 'hydro_laisse', symbo: 'LAISSE_HAUTES_MERS' }),
    line([500, 0, 500, 1000], { layer: 'hydro_laisse', symbo: 'LAISSE_BASSES_MERS' }),
  ];
  prepareTidalWater(features);
  const flat = find(features, 'LAISSE_BASSES_MERS')[0].getFlatCoordinates();
  assert.ok(Math.abs(flat[1] - 25) < 1, `début à y = ${flat[1]}`);
  assert.equal(flat[flat.length - 1], 1000);
});

test('schémas : un morceau de mer coupé par sa tuile garde ses coins', () => {
  // Tuile de 20 km dont la mer couvre tout, sauf une côte dentelée au sud.
  const flat = [-400, 20400, 20400, 20400, 20400, 5000];
  for (let x = 20000; x >= 0; x -= 100) flat.push(x, 5000 + (x % 200 ? 30 : 0));
  flat.push(-400, 5000, -400, 20400);
  const sea = new RenderFeature('Polygon', flat, [flat.length], 2, { layer: 'hydro_surf', symbo: 'SURFACE_D_EAU' }, undefined);
  const [area] = waterAreas(sea, [0, 0, 20000, 20000], false);
  assert.equal(area.cut, true);
  const lons = area.rings[0].map((p) => p[0]);
  const lats = area.rings[0].map((p) => p[1]);
  const corner = (lon: number, lat: number) => area.rings[0].some((p) => Math.abs(p[0] - lon) < 1e-9 && Math.abs(p[1] - lat) < 1e-9);
  for (const lon of [Math.min(...lons), Math.max(...lons)]) assert.ok(corner(lon, Math.max(...lats)));
  assert.ok(area.rings[0].length < 12);
});
