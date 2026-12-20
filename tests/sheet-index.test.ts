/**
 * Coupure DTM (DPS DTM50 § 3.14.2). Valeurs attendues tirées de la spécification (largeurs par
 * bande, numérotation CCRR, quarts 1 NE, 2 SE, 3 SO, 4 NO), pas du code.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dtm50kWidthMinutes, dtmAdjoining, dtmIndexLines, dtmSheetAt, type DtmSheet } from '../src/layout/sheet-index.ts';

/** Origine par défaut de l'application (6° O, 41° N). */
const ORIGIN = { lon: -6, lat: 41 };
const EPS = 1e-9;

const contains = (s: DtmSheet, lon: number, lat: number) =>
  lon >= s.west - EPS && lon <= s.east + EPS && lat >= s.south - EPS && lat <= s.north + EPS;

test('largeur des feuilles 1:50 000 par bande de latitude (§ 3.14.2)', () => {
  const cases: Array<[number, number]> = [
    [0, 15], [35.99, 15], [36, 18], [43.99, 18], [44, 20], [49.99, 20],
    [50, 22.5], [60.99, 22.5], [61, 30], [66.99, 30], [67, 36], [71.99, 36],
  ];
  for (const [lat, w] of cases) {
    assert.equal(dtm50kWidthMinutes(lat), w, `latitude ${lat}`);
    assert.equal(dtm50kWidthMinutes(-lat), w, `latitude ${-lat} (hémisphère Sud, symétrique)`);
  }
});

test('feuilles connues : Boussac 2220-4 et voisine 2221-3', () => {
  // Boussac (2,22° E, 46,35° N).
  const boussac = dtmSheetAt(2.22, 46.35, 50000, ORIGIN);
  assert.equal(boussac.number, '2220-4');
  assert.equal(boussac.widthMinutes, 20);
  assert.equal(boussac.heightMinutes, 15);
  assert.ok(Math.abs(boussac.west - 2) < EPS && Math.abs(boussac.east - 2 + -1 / 3) < EPS);
  assert.ok(Math.abs(boussac.south - 46.25) < EPS && Math.abs(boussac.north - 46.5) < EPS);
  const s = dtmSheetAt(2.1, 46.6, 50000, ORIGIN);
  assert.equal(s.number, '2221-3');
  assert.ok(Math.abs(s.west - 2) < EPS && Math.abs(s.south - 46.5) < EPS);
});

test('feuille 1:100 000 : quatre feuilles 1:50 000, quarts dans le sens horaire depuis le NE', () => {
  const s100 = dtmSheetAt(2.3, 46.4, 100000, ORIGIN);
  assert.equal(s100.number, '2220');
  assert.equal(s100.widthMinutes, 40);
  assert.equal(s100.heightMinutes, 30);
  const q = (lon: number, lat: number) => dtmSheetAt(lon, lat, 50000, ORIGIN);
  const midLon = (s100.west + s100.east) / 2;
  const midLat = (s100.south + s100.north) / 2;
  assert.equal(q(midLon + 0.01, midLat + 0.01).number, '2220-1'); // NE
  assert.equal(q(midLon + 0.01, midLat - 0.01).number, '2220-2'); // SE
  assert.equal(q(midLon - 0.01, midLat - 0.01).number, '2220-3'); // SO
  assert.equal(q(midLon - 0.01, midLat + 0.01).number, '2220-4'); // NO
});

test('la feuille contient toujours le point, partout en France métropolitaine', () => {
  for (let lat = 41.3; lat < 51.1; lat += 0.137) {
    for (let lon = -5.2; lon < 9.6; lon += 0.173) {
      for (const scale of [50000, 100000] as const) {
        const s = dtmSheetAt(lon, lat, scale, ORIGIN);
        assert.ok(contains(s, lon, lat), `${s.number} ne contient pas ${lon},${lat}`);
        assert.match(s.number, scale === 50000 ? /^\d{4}-[1-4]$/ : /^\d{4}$/);
        assert.equal(s.widthMinutes, (scale === 50000 ? 1 : 2) * dtm50kWidthMinutes((s.south + s.north) / 2));
      }
    }
  }
});

test('point sur un bord : une seule feuille, celle de l’est ou du nord', () => {
  // 2° E est un bord de colonne (origine 6° O, colonnes de 40').
  const s = dtmSheetAt(2, 46.4, 50000, ORIGIN);
  assert.ok(Math.abs(s.west - 2) < EPS, `bord ouest ${s.west}`);
  const n = dtmSheetAt(2.1, 46.5, 50000, ORIGIN);
  assert.ok(Math.abs(n.south - 46.5) < EPS, `bord sud ${n.south}`);
});

test('changement de bande à 44° N : largeur 18′ au sud, 20′ au nord, bords jointifs', () => {
  const south = dtmSheetAt(3, 43.9, 50000, ORIGIN);
  const north = dtmSheetAt(3, 44.1, 50000, ORIGIN);
  assert.equal(south.widthMinutes, 18);
  assert.equal(north.widthMinutes, 20);
  assert.ok(Math.abs(south.north - 44) < EPS && Math.abs(north.south - 44) < EPS);
  // Colonnes alignées sur l'origine (multiple de 6°) : le méridien de l'origine reste un bord.
  for (const lat of [43.9, 44.1]) {
    assert.ok(Math.abs(dtmSheetAt(0.001, lat, 50000, ORIGIN).west - 0) < EPS);
  }
});

test('feuilles adjacentes : N et S au droit du centre, E et O jointives', () => {
  const s = dtmSheetAt(2.22, 46.35, 50000, ORIGIN);
  const [nw, n, ne, w, e, sw, so, se] = dtmAdjoining(s, ORIGIN);
  assert.equal(n, '2221-3');
  assert.equal(e, '2220-1');
  assert.equal(so, '2220-3');
  assert.equal(w, '2120-1');
  assert.equal(nw, '2121-2');
  assert.equal(ne, '2221-2');
  assert.equal(sw, '2120-2');
  assert.equal(se, '2220-2');
});

test('adjacentes en changement de bande : toutes distinctes et voisines', () => {
  const s = dtmSheetAt(3.05, 43.9, 50000, ORIGIN); // rangée sud de 44° N
  const adj = dtmAdjoining(s, ORIGIN);
  assert.equal(new Set(adj).size, 8);
  assert.ok(!adj.includes(s.number));
  const north = dtmSheetAt((s.west + s.east) / 2, s.north + 0.01, 50000, ORIGIN);
  assert.equal(adj[1], north.number);
});

test('hémisphère Sud et outre-mer (origine propre à la série)', () => {
  // La Réunion : origine de série au sud-ouest de l'île.
  const reunion = { lon: 54, lat: -22 };
  const s = dtmSheetAt(55.45, -21.1, 50000, reunion);
  assert.ok(contains(s, 55.45, -21.1));
  assert.equal(s.widthMinutes, 15); // |lat| < 36°
  assert.match(s.number, /^\d{4}-[1-4]$/);
  // Rangées numérotées du sud au nord aussi dans l'hémisphère Sud.
  const north = dtmSheetAt(55.45, -20.9, 50000, reunion);
  assert.ok(north.number100k.slice(2) > s.number100k.slice(2) || north.number100k === s.number100k);
  // Guyane (5° N), Nouvelle-Calédonie (22° S) : largeur 15'.
  assert.equal(dtmSheetAt(-52.3, 4.9, 50000, { lon: -54, lat: 2 }).widthMinutes, 15);
  assert.equal(dtmSheetAt(166.45, -22.27, 50000, { lon: 162, lat: -23 }).widthMinutes, 15);
});

test('numéro hors du format CCRR quand le point est loin de l’origine de la série', () => {
  // Avec l'origine métropolitaine, La Réunion donne une colonne à 3 chiffres et une rangée
  // négative : la série doit alors avoir sa propre origine (comportement documenté).
  const s = dtmSheetAt(55.45, -21.1, 50000, ORIGIN);
  assert.doesNotMatch(s.number, /^\d{4}-[1-4]$/);
});

test('dtmIndexLines : feuilles distinctes couvrant l’emprise', () => {
  const sheets = dtmIndexLines({ west: 1.5, south: 46, east: 3, north: 47 }, 50000, ORIGIN);
  assert.equal(new Set(sheets.map((s) => s.number)).size, sheets.length);
  for (let lat = 46.01; lat < 47; lat += 0.1) {
    for (let lon = 1.51; lon < 3; lon += 0.1) {
      assert.ok(sheets.some((s) => contains(s, lon, lat)), `${lon},${lat} non couvert`);
    }
  }
});
