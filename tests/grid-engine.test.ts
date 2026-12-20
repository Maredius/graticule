/**
 * Quadrillage UTM : formules internes comparées à proj4, et lignes du quadrillage tracées dans la
 * projection locale d'une feuille (elles doivent tomber exactement sur les valeurs rondes).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import proj4 from 'proj4';
import { toLonLat, fromLonLat } from 'ol/proj.js';
import { computeUtmGridInProjection, lonLatToUtm, utmToLonLat } from '../src/layout/grid-engine.ts';
import { resolveLocalTmProjection } from '../src/map/projection.ts';
import { dtmSheetAt } from '../src/layout/sheet-index.ts';
import { dtmSheetFrame } from '../src/layout/dtm-frame.ts';
import { computeSheetExtent } from '../src/layout/paper-math.ts';

const ref = (zone: number, south: boolean) =>
  proj4('EPSG:4326', `+proj=utm +zone=${zone}${south ? ' +south' : ''} +datum=WGS84 +units=m +no_defs`);

const POINTS: Array<[string, number, number]> = [
  ['Boussac', 2.22, 46.35],
  ['Brest', -4.49, 48.39],
  ['Ajaccio', 8.74, 41.92],
  ['Dunkerque', 2.37, 51.03],
  ['La Réunion', 55.45, -21.1],
  ['Guyane', -52.3, 4.9],
  ['Nouvelle-Calédonie', 166.45, -22.27],
  ['Équateur', 10.5, 0.001],
];

test('UTM direct : écart à proj4 inférieur à 1 mm dans le fuseau', () => {
  for (const [name, lon, lat] of POINTS) {
    const u = lonLatToUtm(lon, lat);
    const [e, n] = ref(u.zone, lat < 0).forward([lon, lat]);
    assert.equal(u.hemisphere, lat < 0 ? 'S' : 'N', name);
    assert.ok(Math.abs(u.easting - e) < 0.001 && Math.abs(u.northing - n) < 0.001, `${name} : ${u.easting},${u.northing} ≠ ${e},${n}`);
  }
});

test('UTM direct en fuseau imposé, jusqu’à 1° hors du fuseau : écart < 5 cm', () => {
  // Une feuille à cheval sur deux fuseaux garde le quadrillage du fuseau de son centre.
  for (const [lon, lat, zone] of [[-0.9, 46, 31], [6.9, 44, 31], [54.9, -21, 40]] as const) {
    const u = lonLatToUtm(lon, lat, zone);
    const [e, n] = ref(zone, lat < 0).forward([lon, lat]);
    assert.ok(Math.abs(u.easting - e) < 0.05 && Math.abs(u.northing - n) < 0.05, `${lon},${lat} : ${u.easting - e}, ${u.northing - n}`);
  }
});

test('UTM inverse : aller-retour au centimètre, Nord et Sud', () => {
  for (const [name, lon, lat] of POINTS) {
    const u = lonLatToUtm(lon, lat);
    const [lo, la] = utmToLonLat(u.easting, u.northing, u.zone, u.hemisphere);
    // 1e-7° ≈ 1 cm
    assert.ok(Math.abs(lo - lon) < 1e-7 && Math.abs(la - lat) < 1e-7, `${name} : ${lo},${la}`);
  }
});

for (const [name, lon, lat, origin] of [
  ['Boussac', 2.22, 46.35, { lon: -6, lat: 41 }],
  ['La Réunion', 55.45, -21.1, { lon: 54, lat: -22 }],
] as const) {
  test(`quadrillage de 1 km dans la projection de la feuille : ${name}`, () => {
    const sheet = dtmSheetAt(lon, lat, 50000, origin);
    const p = resolveLocalTmProjection((sheet.west + sheet.east) / 2, (sheet.south + sheet.north) / 2);
    const { frameMm, centerProjected } = dtmSheetFrame(sheet, 50000, p.code);
    const extent = computeSheetExtent(centerProjected, p.code, 'A3', 'portrait', 50000, { frameMm });
    const grid = computeUtmGridInProjection(extent, p.code, p.gridCode!, p.zone!, p.hemisphere!, 1000);
    assert.equal(grid.zoneBadge, `UTM ${p.zone}${p.hemisphere}`);
    // Une feuille de ~25 × 28 km : au moins 25 lignes de chaque sens.
    assert.ok(grid.polylines.length >= 50, `${grid.polylines.length} lignes`);
    const toGrid = (c: number[]) => fromLonLat(toLonLat(c, p.code), p.gridCode!);
    for (const pl of grid.polylines) {
      // Chaque ligne reste dans le cadre et suit une valeur ronde (E ou N) du fuseau.
      for (const c of pl.coords) {
        assert.ok(c[0] >= extent[0] - 1e-6 && c[0] <= extent[2] + 1e-6 && c[1] >= extent[1] - 1e-6 && c[1] <= extent[3] + 1e-6);
      }
      const g = pl.coords.map(toGrid);
      const onE = g.every((q) => Math.abs(q[0] - Math.round(g[0][0] / 1000) * 1000) < 0.01);
      const onN = g.every((q) => Math.abs(q[1] - Math.round(g[0][1] / 1000) * 1000) < 0.01);
      assert.ok(onE || onN, 'ligne hors des valeurs rondes du quadrillage');
      const round = onE ? Math.round(g[0][0] / 1000) * 1000 : Math.round(g[0][1] / 1000) * 1000;
      assert.equal(pl.isMajor, round % 100000 === 0);
    }
  });
}
