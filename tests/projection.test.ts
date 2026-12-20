/**
 * Projections : fuseaux UTM (exceptions Norvège et Svalbard), codes EPSG, hémisphère Sud, outre-mer,
 * et Mercator transverse locale des feuilles comparée à proj4 (référence externe).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import proj4 from 'proj4';
import { fromLonLat, toLonLat } from 'ol/proj.js';
import {
  resolveLocalTmProjection,
  utmEpsgCode,
  utmProj4Definition,
  utmZoneForLonLat,
} from '../src/map/projection.ts';

test('fuseaux UTM standard (métropole, outre-mer)', () => {
  const cases: Array<[string, number, number, number]> = [
    ['Brest', -4.49, 48.39, 30],
    ['Paris', 2.35, 48.86, 31],
    ['Strasbourg', 7.75, 48.58, 32],
    ['Ajaccio', 8.74, 41.92, 32],
    ['La Réunion', 55.45, -21.1, 40],
    ['Mayotte', 45.17, -12.8, 38],
    ['Guyane', -52.3, 4.9, 22],
    ['Martinique', -61.0, 14.6, 20],
    ['Guadeloupe', -61.5, 16.2, 20],
    ['Nouvelle-Calédonie', 166.45, -22.27, 58],
    ['Tahiti', -149.57, -17.53, 6],
    ['Saint-Pierre-et-Miquelon', -56.18, 46.78, 21],
  ];
  for (const [name, lon, lat, zone] of cases) assert.equal(utmZoneForLonLat(lon, lat), zone, name);
});

test('exceptions de fuseaux : Norvège 32V, Svalbard 31X/33X/35X/37X', () => {
  assert.equal(utmZoneForLonLat(5, 60), 32);
  assert.equal(utmZoneForLonLat(5, 55.9), 31);
  assert.equal(utmZoneForLonLat(8, 78), 31);
  assert.equal(utmZoneForLonLat(15, 78), 33);
  assert.equal(utmZoneForLonLat(25, 78), 35);
  assert.equal(utmZoneForLonLat(40, 78), 37);
});

test('bords de fuseau et antiméridien', () => {
  assert.equal(utmZoneForLonLat(0, 45), 31);
  assert.equal(utmZoneForLonLat(-0.000001, 45), 30);
  assert.equal(utmZoneForLonLat(180, 0), 1);
  assert.equal(utmZoneForLonLat(-180, 0), 1);
  assert.equal(utmZoneForLonLat(179.99, 0), 60);
  assert.equal(utmZoneForLonLat(360 + 2.35, 48.86), 31);
});

test('codes EPSG et définitions proj4 Nord / Sud', () => {
  assert.equal(utmEpsgCode(31, 'N'), 'EPSG:32631');
  assert.equal(utmEpsgCode(40, 'S'), 'EPSG:32740');
  assert.equal(utmEpsgCode(6, 'S'), 'EPSG:32706');
  assert.match(utmProj4Definition(40, 'S'), /\+zone=40 \+south/);
  assert.doesNotMatch(utmProj4Definition(31, 'N'), /south/);
});

const utmRef = (zone: number, south: boolean) =>
  proj4('EPSG:4326', `+proj=utm +zone=${zone}${south ? ' +south' : ''} +datum=WGS84 +units=m +no_defs`);

test('Mercator transverse locale : identique à UTM sur le méridien central du fuseau', () => {
  for (const [lon0, lat, zone, south] of [
    [3, 46.4, 31, false],
    [57, -21.1, 40, true],
    [165, -22.3, 58, true],
    [-51, 4.9, 22, false],
  ] as const) {
    const p = resolveLocalTmProjection(lon0, lat);
    assert.equal(p.hemisphere, south ? 'S' : 'N');
    assert.equal(p.gridCode, utmEpsgCode(zone, south ? 'S' : 'N'));
    for (const dLon of [-0.3, 0, 0.3]) {
      const got = fromLonLat([lon0 + dLon, lat], p.code);
      const ref = utmRef(zone, south).forward([lon0 + dLon, lat]);
      assert.ok(Math.abs(got[0] - ref[0]) < 0.01 && Math.abs(got[1] - ref[1]) < 0.01, `${lon0},${lat}: ${got} ≠ ${ref}`);
    }
  }
});

test('Mercator transverse locale : aller-retour au centimètre, feuilles Nord et Sud', () => {
  for (const [lon, lat] of [[2.17, 46.37], [55.45, -21.1], [-61.0, 14.6], [166.45, -22.27]]) {
    const p = resolveLocalTmProjection(lon, lat);
    const xy = fromLonLat([lon + 0.1, lat + 0.1], p.code);
    const back = toLonLat(xy, p.code);
    assert.ok(Math.abs(back[0] - lon - 0.1) < 1e-7 && Math.abs(back[1] - lat - 0.1) < 1e-7);
    // Hémisphère Sud : fausse origine de 10 000 km, ordonnées positives.
    if (lat < 0) assert.ok(xy[1] > 7_000_000 && xy[1] < 10_000_000);
  }
});
