/**
 * Cadre utile et papier des feuilles DTM. Attendus calculés à part, avec les rayons de courbure
 * de l'ellipsoïde WGS 84 (longueur d'arc de parallèle et de méridien) et le facteur d'échelle
 * UTM k0 = 0,9996 : l'échelle de la carte s'applique aux mètres du quadrillage. Papier : DPS § 7.2.4.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dtmSheetFrame } from '../src/layout/dtm-frame.ts';
import { dtmSheetAt } from '../src/layout/sheet-index.ts';
import { resolveLocalTmProjection } from '../src/map/projection.ts';
import {
  DTM_BILINGUAL_PAPER_H_MM,
  getGroundSizeMeters,
  getPaperPixelsAtDpi,
  getPrintableSheetMetricsMm,
  computeSheetExtent,
} from '../src/layout/paper-math.ts';

const A = 6378137;
const F = 1 / 298.257223563;
const E2 = 2 * F - F * F;
const RAD = Math.PI / 180;

/** Longueur (m) d'un arc de parallèle de `dLon` degrés à la latitude `lat`. */
const parallelArc = (lat: number, dLon: number) =>
  (A * Math.cos(lat * RAD) / Math.sqrt(1 - E2 * Math.sin(lat * RAD) ** 2)) * dLon * RAD;

/** Longueur (m) d'un arc de méridien entre deux latitudes (intégration numérique). */
function meridianArc(lat1: number, lat2: number): number {
  const n = 1000;
  let s = 0;
  for (let i = 0; i < n; i++) {
    const phi = (lat1 + ((i + 0.5) * (lat2 - lat1)) / n) * RAD;
    s += (A * (1 - E2)) / (1 - E2 * Math.sin(phi) ** 2) ** 1.5;
  }
  return (s * (lat2 - lat1) * RAD) / n;
}

function frameOf(lon: number, lat: number, scale: 50000 | 100000, origin: { lon: number; lat: number }) {
  const sheet = dtmSheetAt(lon, lat, scale, origin);
  const p = resolveLocalTmProjection((sheet.west + sheet.east) / 2, (sheet.south + sheet.north) / 2);
  return { sheet, ...dtmSheetFrame(sheet, scale, p.code) };
}

for (const [name, lon, lat, scale, origin] of [
  ['Boussac 1:50 000', 2.22, 46.35, 50000, { lon: -6, lat: 41 }],
  ['Boussac 1:100 000', 2.22, 46.35, 100000, { lon: -6, lat: 41 }],
  ['Dunkerque (22′30″)', 2.37, 51.03, 50000, { lon: -6, lat: 41 }],
  ['Ajaccio (18′)', 8.74, 41.92, 50000, { lon: -6, lat: 41 }],
  ['La Réunion (15′, Sud)', 55.45, -21.1, 50000, { lon: 54, lat: -22 }],
] as const) {
  test(`cadre utile au millimètre près : ${name}`, () => {
    const { sheet, frameMm } = frameOf(lon, lat, scale, origin);
    const k0 = 0.9996; // facteur d'échelle sur le méridien central (mètres du quadrillage)
    const [equatorward, poleward] =
      Math.abs(sheet.south) < Math.abs(sheet.north) ? [sheet.south, sheet.north] : [sheet.north, sheet.south];
    const dLon = sheet.east - sheet.west;
    // Largeur : parallèle le plus long (côté équateur).
    const w = ((k0 * parallelArc(equatorward, dLon)) / scale) * 1000;
    // Hauteur : méridien central, plus la flèche du parallèle côté pôle (les parallèles sont
    // courbes en Mercator transverse : rayon N·cotφ).
    const nPole = A / Math.sqrt(1 - E2 * Math.sin(poleward * RAD) ** 2);
    const half = parallelArc(poleward, dLon) / 2;
    const sagitta = (half * half) / (2 * nPole / Math.tan(Math.abs(poleward) * RAD));
    const h = ((k0 * (meridianArc(Math.min(sheet.south, sheet.north), Math.max(sheet.south, sheet.north)) + sagitta)) / scale) * 1000;
    assert.ok(Math.abs(frameMm.w - w) < 0.05, `largeur ${frameMm.w.toFixed(3)} mm, attendu ${w.toFixed(3)}`);
    assert.ok(Math.abs(frameMm.h - h) < 0.05, `hauteur ${frameMm.h.toFixed(3)} mm, attendu ${h.toFixed(3)}`);
  });
}

test('papier DTM50 : 570 × 750 mm (DPS § 7.2.4), cadre centré, marges cohérentes', () => {
  const { frameMm } = frameOf(2.22, 46.35, 50000, { lon: -6, lat: 41 });
  const m = getPrintableSheetMetricsMm('A3', 'portrait', { frameMm });
  assert.equal(m.widthMm, 570);
  assert.equal(m.heightMm, 750);
  assert.ok(Math.abs(m.marginLeftMm - m.marginRightMm) <= 0.1 + 1e-9); // arrondi au dixième
  assert.ok(Math.abs(m.marginLeftMm + m.mapWidthMm + m.marginRightMm - m.widthMm) < 0.05);
  assert.ok(Math.abs(m.marginTopMm + m.mapHeightMm + m.marginBottomMm - m.heightMm) < 0.05);
  assert.ok(m.marginBottomMm > m.marginTopMm, 'la bande d’habillage est en bas');
});

test('papier bilingue : 780 mm de haut, surplus en bas', () => {
  const { frameMm } = frameOf(2.22, 46.35, 50000, { lon: -6, lat: 41 });
  const mono = getPrintableSheetMetricsMm('A3', 'portrait', { frameMm });
  const bi = getPrintableSheetMetricsMm('A3', 'portrait', { frameMm, paperHeightMm: DTM_BILINGUAL_PAPER_H_MM });
  assert.equal(bi.heightMm, 780);
  assert.equal(bi.marginTopMm, mono.marginTopMm);
  assert.ok(Math.abs(bi.marginBottomMm - mono.marginBottomMm - 30) < 0.05);
});

test('cadre trop grand : le papier s’agrandit au lieu de rogner le cadre', () => {
  const m = getPrintableSheetMetricsMm('A3', 'portrait', { frameMm: { w: 600, h: 700 } });
  assert.equal(m.mapWidthMm, 600);
  assert.equal(m.mapHeightMm, 700);
  assert.ok(m.widthMm > 570 && m.heightMm > 750);
});

test('quadrillage : 10 km mesurent exactement 200 mm au 1:50 000 (note d’échelle de la marge)', () => {
  const { sheet, frameMm, centerProjected } = frameOf(2.22, 46.35, 50000, { lon: -6, lat: 41 });
  const p = resolveLocalTmProjection((sheet.west + sheet.east) / 2, (sheet.south + sheet.north) / 2);
  const geom = { frameMm };
  const extent = computeSheetExtent(centerProjected, p.code, 'A3', 'portrait', 50000, geom);
  const mmPerMeter = getPrintableSheetMetricsMm('A3', 'portrait', geom).mapWidthMm / (extent[2] - extent[0]);
  assert.ok(Math.abs(mmPerMeter * 10000 - 200) < 1e-6, `${mmPerMeter * 10000} mm`);
});

test('pixels à 300 DPI et emprise au sol', () => {
  const geom = { frameMm: { w: 508, h: 556 } };
  const px = getPaperPixelsAtDpi('A3', 'portrait', 300, geom);
  assert.equal(px.widthPx, Math.round((570 / 25.4) * 300)); // 6732
  assert.equal(px.heightPx, Math.round((750 / 25.4) * 300)); // 8858
  assert.equal(px.mapWidthPx, Math.round((508 / 25.4) * 300));
  const g = getGroundSizeMeters('A3', 'portrait', 50000, geom);
  assert.ok(Math.abs(g.widthM - 25400) < 1e-6 && Math.abs(g.heightM - 27800) < 1e-6);
});
