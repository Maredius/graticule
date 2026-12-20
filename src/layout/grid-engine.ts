import type { Extent } from 'ol/extent.js';
import { fromLonLat, toLonLat } from 'ol/proj.js';
import { toMgrs } from '../map/mgrs.ts';
import type { GridLineStyle, GridStepChoice, GridType, LabelFont } from '../types.ts';
import type { ScreenBox } from './paper-math.ts';
import { drawRoundedRectPath, hexToRgbTuple, hexToRgba } from '../map/color.ts';
import { utmZoneForLonLat } from '../map/projection.ts';

// Constantes ellipsoïde WGS84 pour Transverse Mercator (UTM / MGRS)
const WGS84_A = 6378137.0;
const WGS84_F = 1 / 298.257223563;
const ECC_SQ = 2 * WGS84_F - WGS84_F * WGS84_F;
const ECC_PRIME_SQ = ECC_SQ / (1 - ECC_SQ);
const K0 = 0.9996;
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

const METRIC_STEPS = [100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000];
const DEGREE_STEPS = [
  1 / 360,  // 10"
  1 / 120,  // 30"
  1 / 60,   // 1'
  1 / 30,   // 2'
  1 / 12,   // 5'
  1 / 6,    // 10'
  0.25,     // 15'
  0.5,      // 30'
  1,        // 1°
  2,        // 2°
  5,        // 5°
];

export type BorderSide = 'top' | 'bottom' | 'left' | 'right';

export interface GridPolyline {
  /** Coordonnées dans la projection active (EPSG:3857 ou fuseau UTM natif). */
  coords: Array<[number, number]>;
  isMajor: boolean; // limite de carré 100 km ou limite de fuseau UTM
}

export interface GridBorderTick {
  side: BorderSide;
  /** Coordonnée dans la projection active (EPSG:3857 ou fuseau UTM natif). */
  coord: [number, number];
  /** Préfixe secondaire optionnel (ex. "31T DM" sur une coupure de carré 100 km) */
  prefixLabel?: string;
  /** Chiffres principaux mis en valeur en gras (ex. "38", "39", "00") */
  label: string;
  isMajor: boolean;
}

export interface GridCornerBadge {
  corner: 'top-left' | 'bottom-right';
  text: string; // ex. "31T DM"
}

export interface ComputedGrid {
  polylines: GridPolyline[];
  ticks: GridBorderTick[];
  cornerBadges: GridCornerBadge[];
  effectiveStepLabel: string;
  zoneBadge: string;
}

function normalizeLon(lon: number): number {
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

const getUtmZone = utmZoneForLonLat;

function getZoneLonBounds(zone: number): [number, number] {
  const minLon = (zone - 1) * 6 - 180;
  return [minLon, minLon + 6];
}

export function lonLatToUtm(
  lon: number,
  lat: number,
  forcedZone?: number,
): { easting: number; northing: number; zone: number; hemisphere: 'N' | 'S' } {
  const clampedLat = Math.max(-80, Math.min(84, lat));
  const zone = forcedZone ?? getUtmZone(lon, clampedLat);
  const lonOrigin = (zone - 1) * 6 - 180 + 3;

  const latRad = clampedLat * DEG2RAD;
  const lonRad = lon * DEG2RAD;
  const lonOriginRad = lonOrigin * DEG2RAD;

  const sinLat = Math.sin(latRad);
  const cosLat = Math.cos(latRad);
  const tanLat = Math.tan(latRad);

  const N = WGS84_A / Math.sqrt(1 - ECC_SQ * sinLat * sinLat);
  const T = tanLat * tanLat;
  const C = ECC_PRIME_SQ * cosLat * cosLat;
  const A = cosLat * (lonRad - lonOriginRad);

  const e2 = ECC_SQ;
  const e4 = e2 * e2;
  const e6 = e4 * e2;

  const M =
    WGS84_A *
    ((1 - e2 / 4 - (3 * e4) / 64 - (5 * e6) / 256) * latRad -
      ((3 * e2) / 8 + (3 * e4) / 32 + (45 * e6) / 1024) * Math.sin(2 * latRad) +
      ((15 * e4) / 256 + (45 * e6) / 1024) * Math.sin(4 * latRad) -
      ((35 * e6) / 3072) * Math.sin(6 * latRad));

  const A2 = A * A;
  const A3 = A2 * A;
  const A4 = A2 * A2;
  const A5 = A4 * A;
  const A6 = A3 * A3;

  const easting =
    K0 *
      N *
      (A +
        ((1 - T + C) * A3) / 6 +
        ((5 - 18 * T + T * T + 72 * C - 58 * ECC_PRIME_SQ) * A5) / 120) +
    500000.0;

  let northing =
    K0 *
    (M +
      N *
        tanLat *
        (A2 / 2 +
          ((5 - T + 9 * C + 4 * C * C) * A4) / 24 +
          ((61 - 58 * T + T * T + 600 * C - 330 * ECC_PRIME_SQ) * A6) / 720));

  const hemisphere: 'N' | 'S' = clampedLat < 0 ? 'S' : 'N';
  if (clampedLat < 0) {
    northing += 10000000.0;
  }

  return { easting, northing, zone, hemisphere };
}

export function utmToLonLat(
  easting: number,
  northing: number,
  zone: number,
  hemisphere: 'N' | 'S',
): [number, number] {
  const x = easting - 500000.0;
  const y = hemisphere === 'S' ? northing - 10000000.0 : northing;
  const lonOrigin = (zone - 1) * 6 - 180 + 3;

  const e2 = ECC_SQ;
  const e4 = e2 * e2;
  const e6 = e4 * e2;
  const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));
  const e1_2 = e1 * e1;
  const e1_3 = e1_2 * e1;
  const e1_4 = e1_2 * e1_2;

  const M = y / K0;
  const mu = M / (WGS84_A * (1 - e2 / 4 - (3 * e4) / 64 - (5 * e6) / 256));

  const phi1Rad =
    mu +
    ((3 * e1) / 2 - (27 * e1_3) / 32) * Math.sin(2 * mu) +
    ((21 * e1_2) / 16 - (55 * e1_4) / 32) * Math.sin(4 * mu) +
    ((151 * e1_3) / 96) * Math.sin(6 * mu) +
    ((1097 * e1_4) / 512) * Math.sin(8 * mu);

  const sinPhi1 = Math.sin(phi1Rad);
  const cosPhi1 = Math.cos(phi1Rad);
  const tanPhi1 = Math.tan(phi1Rad);

  const N1 = WGS84_A / Math.sqrt(1 - e2 * sinPhi1 * sinPhi1);
  const T1 = tanPhi1 * tanPhi1;
  const C1 = ECC_PRIME_SQ * cosPhi1 * cosPhi1;
  const R1 = (WGS84_A * (1 - e2)) / Math.pow(1 - e2 * sinPhi1 * sinPhi1, 1.5);
  const D = x / (N1 * K0);

  const D2 = D * D;
  const D3 = D2 * D;
  const D4 = D2 * D2;
  const D5 = D4 * D;
  const D6 = D3 * D3;

  const latRad =
    phi1Rad -
    ((N1 * tanPhi1) / R1) *
      (D2 / 2 -
        ((5 + 3 * T1 + 10 * C1 - 4 * C1 * C1 - 9 * ECC_PRIME_SQ) * D4) / 24 +
        ((61 + 90 * T1 + 298 * C1 + 45 * T1 * T1 - 252 * ECC_PRIME_SQ - 3 * C1 * C1) * D6) / 720);

  const lonRad =
    lonOrigin * DEG2RAD +
    (D -
      ((1 + 2 * T1 + C1) * D3) / 6 +
      ((5 - 2 * C1 + 28 * T1 - 3 * C1 * C1 + 8 * ECC_PRIME_SQ + 24 * T1 * T1) * D5) / 120) /
      Math.max(1e-6, cosPhi1);

  return [lonRad * RAD2DEG, Math.max(-84, Math.min(84, latRad * RAD2DEG))];
}

function clipSegmentWithSides(
  p0: [number, number],
  p1: [number, number],
  ext: Extent,
): {
  seg: [[number, number], [number, number]];
  enterSide: BorderSide | null;
  exitSide: BorderSide | null;
} | null {
  const [minX, minY, maxX, maxY] = ext;
  const dx = p1[0] - p0[0];
  const dy = p1[1] - p0[1];

  let t0 = 0;
  let t1 = 1;
  let enterSide: BorderSide | null;
  let exitSide: BorderSide | null;
  enterSide = null;
  exitSide = null;

  const checks: Array<{ p: number; q: number; side: BorderSide }> = [
    { p: -dx, q: p0[0] - minX, side: 'left' },
    { p: dx, q: maxX - p0[0], side: 'right' },
    { p: -dy, q: p0[1] - minY, side: 'bottom' },
    { p: dy, q: maxY - p0[1], side: 'top' },
  ];

  for (const { p, q, side } of checks) {
    if (Math.abs(p) < 1e-9) {
      if (q < 0) return null;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return null;
        if (r > t0) {
          t0 = r;
          enterSide = side;
        }
      } else {
        if (r < t0) return null;
        if (r < t1) {
          t1 = r;
          exitSide = side;
        }
      }
    }
  }

  if (t0 > t1) return null;

  const c0: [number, number] = [p0[0] + t0 * dx, p0[1] + t0 * dy];
  const c1: [number, number] = [p0[0] + t1 * dx, p0[1] + t1 * dy];

  const eps = 1e-4;
  if (!enterSide) {
    if (Math.abs(c0[0] - minX) < eps) enterSide = 'left';
    else if (Math.abs(c0[0] - maxX) < eps) enterSide = 'right';
    else if (Math.abs(c0[1] - minY) < eps) enterSide = 'bottom';
    else if (Math.abs(c0[1] - maxY) < eps) enterSide = 'top';
  }
  if (!exitSide) {
    if (Math.abs(c1[0] - minX) < eps) exitSide = 'left';
    else if (Math.abs(c1[0] - maxX) < eps) exitSide = 'right';
    else if (Math.abs(c1[1] - minY) < eps) exitSide = 'bottom';
    else if (Math.abs(c1[1] - maxY) < eps) exitSide = 'top';
  }

  return { seg: [c0, c1], enterSide, exitSide };
}

function clipPolylineToExtent(
  pts: Array<[number, number]>,
  ext: Extent,
): {
  polylines: Array<Array<[number, number]>>;
  crossings: Array<{ side: BorderSide; coord3857: [number, number] }>;
} {
  const polylines: Array<Array<[number, number]>> = [];
  const crossings: Array<{ side: BorderSide; coord3857: [number, number] }> = [];
  let currentLine: Array<[number, number]> | null = null;

  for (let i = 0; i < pts.length - 1; i++) {
    const res = clipSegmentWithSides(pts[i], pts[i + 1], ext);
    if (!res) {
      currentLine = null;
      continue;
    }
    const { seg, enterSide, exitSide } = res;
    if (!currentLine) {
      currentLine = [seg[0], seg[1]];
      polylines.push(currentLine);
      if (enterSide) {
        crossings.push({ side: enterSide, coord3857: seg[0] });
      }
    } else {
      currentLine.push(seg[1]);
    }
    if (exitSide) {
      crossings.push({ side: exitSide, coord3857: seg[1] });
      currentLine = null;
    }
  }

  return { polylines, crossings };
}

function chooseMetricStepMeters(
  stepChoice: GridStepChoice,
  groundLongSideMeters: number,
): number {
  if (stepChoice === 'auto') {
    const ideal = groundLongSideMeters / 5.5;
    let best = METRIC_STEPS[0];
    let bestDiff = Infinity;
    for (const s of METRIC_STEPS) {
      const diff = Math.abs(Math.log(s / Math.max(50, ideal)));
      if (diff < bestDiff) {
        bestDiff = diff;
        best = s;
      }
    }
    return best;
  }

  let chosen = parseInt(stepChoice, 10) || 1000;
  let idx = METRIC_STEPS.findIndex((s) => s >= chosen);
  if (idx < 0) idx = METRIC_STEPS.length - 1;
  while (groundLongSideMeters / chosen > 45 && idx < METRIC_STEPS.length - 1) {
    idx += 1;
    chosen = METRIC_STEPS[idx];
  }
  return chosen;
}

function formatStepMetersFr(stepM: number): string {
  if (stepM >= 1000) {
    return `${stepM / 1000} km`;
  }
  return `${stepM} m`;
}

function parseMgrsSquare(lon: number, lat: number): { gzd: string; sq: string } | null {
  const nLon = normalizeLon(lon);
  if (lat < -80 || lat > 84) return null;
  try {
    const raw = toMgrs([nLon, lat], 5);
    const m = raw.match(/^(\d{1,2}[A-Z])([A-Z]{2})/);
    if (m) {
      return { gzd: m[1], sq: m[2] };
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * Nomenclature MGRS hiérarchisée conforme aux conventions cartographiques (STANAG 2211 / IGN) :
 * - Sur les limites de carrés de 100 km (`mod100k === 0`), affiche le préfixe de carré (`31T DM`) + `00` ;
 * - Sur les amorces intermédiaires, affiche uniquement les chiffres principaux en gras (`38`, `39`, `385`),
 *   l'identifiant complet (`31T DM`) étant rappelé dans les angles du cadre.
 */
function formatMgrsTickParts(
  metricVal: number,
  stepM: number,
  sampleLon: number,
  sampleLat: number,
): { prefixLabel?: string; label: string } {
  const info = parseMgrsSquare(sampleLon, sampleLat);
  const mod100k = ((Math.round(metricVal) % 100000) + 100000) % 100000;

  if (stepM >= 100000) {
    return {
      prefixLabel: info ? info.gzd : undefined,
      label: info ? info.sq : `${Math.round(metricVal / 1000)}k`,
    };
  }

  if (stepM >= 1000) {
    const km2 = String(Math.floor(mod100k / 1000)).padStart(2, '0');
    if (mod100k === 0 && info) {
      return { prefixLabel: `${info.gzd} ${info.sq}`, label: '00' };
    }
    return { label: km2 };
  }

  const hm3 = String(Math.floor(mod100k / 100)).padStart(3, '0');
  if (mod100k === 0 && info) {
    return { prefixLabel: `${info.gzd} ${info.sq}`, label: '000' };
  }
  return { label: hm3 };
}

function formatUtmTickLabel(metricVal: number, stepM: number, axis: 'E' | 'N'): string {
  const num = stepM >= 1000 ? Math.round(metricVal / 1000) : Math.round(metricVal);
  const grouped = String(num).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return stepM >= 1000 ? `${grouped} km ${axis}` : `${grouped} m ${axis}`;
}

function formatDmsShort(deg: number, posHem: string, negHem: string, stepDeg: number): string {
  const hem = deg >= 0 ? posHem : negHem;
  const abs = Math.abs(deg) + 1e-8;
  const d = Math.floor(abs);
  const mFloat = (abs - d) * 60;
  const m = Math.floor(mFloat);
  const s = Math.round((mFloat - m) * 60);

  if (stepDeg >= 1) {
    return `${Math.round(Math.abs(deg))}° ${hem}`;
  }
  if (stepDeg >= 1 / 60 && s === 0) {
    return `${d}°${String(m).padStart(2, '0')}′ ${hem}`;
  }
  return `${d}°${String(m).padStart(2, '0')}′${String(s % 60).padStart(2, '0')}″ ${hem}`;
}

/**
 * Génère la grille complète (MGRS, UTM ou WGS84) découpée exactement sur `extent3857`,
 * avec ses polylignes, ses étiquettes de bordure hiérarchisées et ses repères d'angles MGRS.
 */
export function computeCoordinateGrid(
  extent3857: Extent,
  groundLongSideMeters: number,
  gridType: GridType,
  stepChoice: GridStepChoice,
): ComputedGrid {
  const center3857: [number, number] = [
    (extent3857[0] + extent3857[2]) / 2,
    (extent3857[1] + extent3857[3]) / 2,
  ];
  const [centerLon, centerLat] = toLonLat(center3857);

  if (gridType === 'wgs84') {
    return computeWgs84Grid(extent3857, groundLongSideMeters, stepChoice, centerLon, centerLat);
  }

  return computeMgrsOrUtmGrid(
    extent3857,
    groundLongSideMeters,
    gridType,
    stepChoice,
    centerLon,
    centerLat,
  );
}

function computeWgs84Grid(
  extent3857: Extent,
  groundLongSideMeters: number,
  stepChoice: GridStepChoice,
  centerLon: number,
  centerLat: number,
): ComputedGrid {
  const sw = toLonLat([extent3857[0], extent3857[1]]);
  const ne = toLonLat([extent3857[2], extent3857[3]]);
  const minLon = sw[0];
  const maxLon = ne[0];
  const minLat = Math.max(-84, sw[1]);
  const maxLat = Math.min(84, ne[1]);

  const targetM =
    stepChoice === 'auto'
      ? groundLongSideMeters / 5.5
      : parseInt(stepChoice, 10) || 2000;
  const approxDeg = targetM / 111320;

  let stepDeg = DEGREE_STEPS[0];
  let bestDiff = Infinity;
  for (const d of DEGREE_STEPS) {
    const diff = Math.abs(Math.log(d / Math.max(1e-4, approxDeg)));
    if (diff < bestDiff) {
      bestDiff = diff;
      stepDeg = d;
    }
  }
  while ((maxLon - minLon) / stepDeg > 40 && stepDeg < 5) {
    const next = DEGREE_STEPS.find((d) => d > stepDeg);
    if (!next) break;
    stepDeg = next;
  }

  const polylines: GridPolyline[] = [];
  const ticks: GridBorderTick[] = [];

  const startLon = Math.floor(minLon / stepDeg) * stepDeg;
  const endLon = Math.ceil(maxLon / stepDeg) * stepDeg;
  for (let lon = startLon; lon <= endLon + stepDeg * 0.1; lon += stepDeg) {
    const c0 = fromLonLat([lon, minLat]) as [number, number];
    const c1 = fromLonLat([lon, maxLat]) as [number, number];
    const clipped = clipPolylineToExtent([c0, c1], extent3857);
    const isMajor = Math.abs(lon - Math.round(lon)) < 1e-5;
    for (const pl of clipped.polylines) {
      polylines.push({ coords: pl, isMajor });
    }
    const label = formatDmsShort(normalizeLon(lon), 'E', 'O', stepDeg);
    for (const cr of clipped.crossings) {
      if (cr.side === 'top' || cr.side === 'bottom') {
        ticks.push({ side: cr.side, coord: cr.coord3857, label, isMajor });
      }
    }
  }

  const startLat = Math.floor(minLat / stepDeg) * stepDeg;
  const endLat = Math.ceil(maxLat / stepDeg) * stepDeg;
  for (let lat = startLat; lat <= endLat + stepDeg * 0.1; lat += stepDeg) {
    if (lat < -84 || lat > 84) continue;
    const c0 = fromLonLat([minLon, lat]) as [number, number];
    const c1 = fromLonLat([maxLon, lat]) as [number, number];
    const clipped = clipPolylineToExtent([c0, c1], extent3857);
    const isMajor = Math.abs(lat - Math.round(lat)) < 1e-5;
    for (const pl of clipped.polylines) {
      polylines.push({ coords: pl, isMajor });
    }
    const label = formatDmsShort(lat, 'N', 'S', stepDeg);
    for (const cr of clipped.crossings) {
      if (cr.side === 'left' || cr.side === 'right') {
        ticks.push({ side: cr.side, coord: cr.coord3857, label, isMajor });
      }
    }
  }

  const minArc = Math.round(stepDeg * 60 * 10) / 10;
  const stepLbl = stepDeg >= 1 ? `${stepDeg}°` : minArc >= 1 ? `${minArc}′` : `${Math.round(stepDeg * 3600)}″`;

  return {
    polylines,
    ticks,
    cornerBadges: [],
    effectiveStepLabel: stepLbl,
    zoneBadge: `WGS84 • ${centerLat >= 0 ? 'N' : 'S'} ${Math.abs(centerLat).toFixed(2)}° / ${normalizeLon(centerLon) >= 0 ? 'E' : 'O'} ${Math.abs(normalizeLon(centerLon)).toFixed(2)}°`,
  };
}

function computeMgrsOrUtmGrid(
  extent3857: Extent,
  groundLongSideMeters: number,
  gridType: 'mgrs' | 'utm',
  stepChoice: GridStepChoice,
  centerLon: number,
  centerLat: number,
): ComputedGrid {
  const stepM = chooseMetricStepMeters(stepChoice, groundLongSideMeters);
  const sw = toLonLat([extent3857[0], extent3857[1]]);
  const ne = toLonLat([extent3857[2], extent3857[3]]);

  const minLon = sw[0];
  const maxLon = ne[0];
  const minLat = Math.max(-79.99, sw[1]);
  const maxLat = Math.min(83.99, ne[1]);
  const hemisphere: 'N' | 'S' = centerLat < 0 ? 'S' : 'N';

  const zStart = getUtmZone(minLon, centerLat);
  const zEnd = getUtmZone(maxLon, centerLat);

  const zones: number[] = [];
  if (zEnd >= zStart && zEnd - zStart <= 4) {
    for (let z = zStart; z <= zEnd; z++) zones.push(z);
  } else {
    zones.push(getUtmZone(centerLon, centerLat));
  }

  const polylines: GridPolyline[] = [];
  const ticks: GridBorderTick[] = [];
  const SAMPLES = 10;

  for (let zi = 0; zi < zones.length; zi++) {
    const zone = zones[zi];
    const [zMinLonRaw, zMaxLonRaw] = getZoneLonBounds(zone);
    const clipMinLon = zones.length === 1 ? minLon - 0.5 : Math.max(minLon - 0.1, zMinLonRaw);
    const clipMaxLon = zones.length === 1 ? maxLon + 0.5 : Math.min(maxLon + 0.1, zMaxLonRaw);
    if (clipMinLon >= clipMaxLon) continue;

    const sampleLons = [clipMinLon, (clipMinLon + clipMaxLon) / 2, clipMaxLon];
    const sampleLats = [minLat, (minLat + maxLat) / 2, maxLat];
    let minE = Infinity;
    let maxE = -Infinity;
    let minN = Infinity;
    let maxN = -Infinity;

    for (const sLon of sampleLons) {
      for (const sLat of sampleLats) {
        const u = lonLatToUtm(sLon, sLat, zone);
        if (u.easting < minE) minE = u.easting;
        if (u.easting > maxE) maxE = u.easting;
        if (u.northing < minN) minN = u.northing;
        if (u.northing > maxN) maxN = u.northing;
      }
    }

    const pad = stepM;
    const startE = Math.floor((minE - pad) / stepM) * stepM;
    const endE = Math.ceil((maxE + pad) / stepM) * stepM;
    const startN = Math.floor((minN - pad) / stepM) * stepM;
    const endN = Math.ceil((maxN + pad) / stepM) * stepM;

    const zoneClip3857: Extent = [
      Math.max(extent3857[0], fromLonLat([zones.length > 1 ? zMinLonRaw : minLon - 1, 0])[0]),
      extent3857[1],
      Math.min(extent3857[2], fromLonLat([zones.length > 1 ? zMaxLonRaw : maxLon + 1, 0])[0]),
      extent3857[3],
    ];
    if (zoneClip3857[0] >= zoneClip3857[2]) continue;

    // 1. Lignes d'abscisse UTM constante (Easting) -> étiquettes Haut / Bas
    for (let E = startE; E <= endE; E += stepM) {
      if (E < 80000 || E > 920000) continue;
      const pts: Array<[number, number]> = [];
      for (let s = 0; s <= SAMPLES; s++) {
        const N = startN + ((endN - startN) * s) / SAMPLES;
        const [lon, lat] = utmToLonLat(E, N, zone, hemisphere);
        pts.push(fromLonLat([lon, lat]) as [number, number]);
      }

      const isMajor = Math.round(E) % 100000 === 0;
      const clipped = clipPolylineToExtent(pts, zoneClip3857);
      for (const pl of clipped.polylines) {
        polylines.push({ coords: pl, isMajor });
      }

      for (const cr of clipped.crossings) {
        if (cr.side !== 'top' && cr.side !== 'bottom') continue;
        const nudgeY = cr.side === 'top' ? -2 : 2;
        const [cLon, cLat] = toLonLat([cr.coord3857[0], cr.coord3857[1] + nudgeY]);
        const uCheck = lonLatToUtm(cLon, cLat, zone);
        const [mLon, mLat] = utmToLonLat(E + 1, uCheck.northing, zone, hemisphere);

        if (gridType === 'mgrs') {
          const parts = formatMgrsTickParts(E, stepM, mLon, mLat);
          ticks.push({
            side: cr.side,
            coord: cr.coord3857,
            prefixLabel: parts.prefixLabel,
            label: parts.label,
            isMajor,
          });
        } else {
          ticks.push({
            side: cr.side,
            coord: cr.coord3857,
            label: formatUtmTickLabel(E, stepM, 'E'),
            isMajor,
          });
        }
      }
    }

    // 2. Lignes d'ordonnée UTM constante (Northing) -> étiquettes Gauche / Droite
    for (let N = startN; N <= endN; N += stepM) {
      const pts: Array<[number, number]> = [];
      for (let s = 0; s <= SAMPLES; s++) {
        const E = startE + ((endE - startE) * s) / SAMPLES;
        const [lon, lat] = utmToLonLat(E, N, zone, hemisphere);
        pts.push(fromLonLat([lon, lat]) as [number, number]);
      }

      const isMajor = Math.round(N) % 100000 === 0;
      const clipped = clipPolylineToExtent(pts, zoneClip3857);
      for (const pl of clipped.polylines) {
        polylines.push({ coords: pl, isMajor });
      }

      for (const cr of clipped.crossings) {
        if (cr.side === 'left' && Math.abs(cr.coord3857[0] - extent3857[0]) > 1) continue;
        if (cr.side === 'right' && Math.abs(cr.coord3857[0] - extent3857[2]) > 1) continue;
        if (cr.side !== 'left' && cr.side !== 'right') continue;

        const nudgeX = cr.side === 'left' ? 2 : -2;
        const [cLon, cLat] = toLonLat([cr.coord3857[0] + nudgeX, cr.coord3857[1]]);
        const uCheck = lonLatToUtm(cLon, cLat, zone);
        const [mLon, mLat] = utmToLonLat(uCheck.easting, N + 1, zone, hemisphere);

        if (gridType === 'mgrs') {
          const parts = formatMgrsTickParts(N, stepM, mLon, mLat);
          ticks.push({
            side: cr.side,
            coord: cr.coord3857,
            prefixLabel: parts.prefixLabel,
            label: parts.label,
            isMajor,
          });
        } else {
          ticks.push({
            side: cr.side,
            coord: cr.coord3857,
            label: formatUtmTickLabel(N, stepM, 'N'),
            isMajor,
          });
        }
      }
    }

    // 3. Méridien de jonction entre fuseaux UTM consécutifs
    if (zi < zones.length - 1) {
      const boundaryLon = zMaxLonRaw;
      const b0 = fromLonLat([boundaryLon, minLat]) as [number, number];
      const b1 = fromLonLat([boundaryLon, maxLat]) as [number, number];
      const clippedB = clipPolylineToExtent([b0, b1], extent3857);
      for (const pl of clippedB.polylines) {
        polylines.push({ coords: pl, isMajor: true });
      }
    }
  }

  // Repères complets de zone/carré 100 km dans les angles du cadre (norme STANAG 2211 / IGN)
  const cornerBadges: GridCornerBadge[] = [];
  if (gridType === 'mgrs') {
    const [nwLon, nwLat] = toLonLat([extent3857[0] + 5, extent3857[3] - 5]);
    const [seLon, seLat] = toLonLat([extent3857[2] - 5, extent3857[1] + 5]);
    const nwInfo = parseMgrsSquare(nwLon, nwLat);
    const seInfo = parseMgrsSquare(seLon, seLat);
    if (nwInfo) {
      const nwText = `${nwInfo.gzd} ${nwInfo.sq}`;
      cornerBadges.push({ corner: 'top-left', text: nwText });
      if (seInfo) {
        const seText = `${seInfo.gzd} ${seInfo.sq}`;
        if (seText !== nwText) {
          cornerBadges.push({ corner: 'bottom-right', text: seText });
        }
      }
    }
  } else {
    const nwZone = getUtmZone(minLon + 0.001, maxLat - 0.001);
    cornerBadges.push({ corner: 'top-left', text: `UTM ${nwZone}${hemisphere}` });
  }

  const centerMgrs = parseMgrsSquare(centerLon, centerLat);
  const centerZone = getUtmZone(centerLon, centerLat);
  const zoneBadge =
    gridType === 'mgrs' && centerMgrs
      ? `MGRS ${centerMgrs.gzd} ${centerMgrs.sq}`
      : `UTM ${centerZone}${hemisphere}`;

  return {
    polylines,
    ticks,
    cornerBadges,
    effectiveStepLabel: formatStepMetersFr(stepM),
    zoneBadge,
  };
}

/**
 * Génère la grille MGRS/UTM directement dans les coordonnées natives du fuseau UTM
 * (`extent` exprimé en mètres UTM). Contrairement au rendu Web Mercator (où les lignes
 * UTM apparaissent courbes), les lignes sont ici parfaitement rectilignes et orthogonales,
 * reproduisant fidèlement le carroyage du fuseau avec ses méridiens convergents.
 */
export function computeUtmNativeGrid(
  extent: Extent,
  groundLongSideMeters: number,
  gridType: 'mgrs' | 'utm',
  stepChoice: GridStepChoice,
  zone: number,
  hemisphere: 'N' | 'S',
): ComputedGrid {
  const stepM = chooseMetricStepMeters(stepChoice, groundLongSideMeters);
  const minE = extent[0];
  const minN = extent[1];
  const maxE = extent[2];
  const maxN = extent[3];

  const pad = stepM;
  const startE = Math.floor((minE - pad) / stepM) * stepM;
  const endE = Math.ceil((maxE + pad) / stepM) * stepM;
  const startN = Math.floor((minN - pad) / stepM) * stepM;
  const endN = Math.ceil((maxN + pad) / stepM) * stepM;

  const polylines: GridPolyline[] = [];
  const ticks: GridBorderTick[] = [];

  const tickParts = (metricVal: number, axis: 'E' | 'N', lon: number, lat: number) =>
    gridType === 'mgrs'
      ? formatMgrsTickParts(metricVal, stepM, lon, lat)
      : {
          label: formatUtmTickLabel(metricVal, stepM, axis),
          prefixLabel: undefined as string | undefined,
        };

  // 1. Lignes d'abscisse UTM constante (Easting) — verticales droites
  for (let E = startE; E <= endE; E += stepM) {
    if (E < 80000 || E > 920000) continue;
    const isMajor = Math.round(E) % 100000 === 0;
    polylines.push({
      coords: [
        [E, minN],
        [E, maxN],
      ],
      isMajor,
    });

    for (const side of ['top', 'bottom'] as const) {
      const northing = side === 'top' ? maxN : minN;
      const [lon, lat] = utmToLonLat(E, northing, zone, hemisphere);
      const parts = tickParts(E, 'E', lon, lat);
      ticks.push({
        side,
        coord: [E, northing],
        prefixLabel: parts.prefixLabel,
        label: parts.label,
        isMajor,
      });
    }
  }

  // 2. Lignes d'ordonnée UTM constante (Northing) — horizontales droites
  for (let N = startN; N <= endN; N += stepM) {
    const isMajor = Math.round(N) % 100000 === 0;
    polylines.push({
      coords: [
        [minE, N],
        [maxE, N],
      ],
      isMajor,
    });

    for (const side of ['left', 'right'] as const) {
      const easting = side === 'left' ? minE : maxE;
      const [lon, lat] = utmToLonLat(easting, N, zone, hemisphere);
      const parts = tickParts(N, 'N', lon, lat);
      ticks.push({
        side,
        coord: [easting, N],
        prefixLabel: parts.prefixLabel,
        label: parts.label,
        isMajor,
      });
    }
  }

  // 3. Repères complets de zone/carré 100 km dans les angles du cadre (norme STANAG 2211 / IGN)
  const cornerBadges: GridCornerBadge[] = [];
  if (gridType === 'mgrs') {
    const [nwLon, nwLat] = utmToLonLat(minE, maxN, zone, hemisphere);
    const [seLon, seLat] = utmToLonLat(maxE, minN, zone, hemisphere);
    const nwInfo = parseMgrsSquare(nwLon, nwLat);
    const seInfo = parseMgrsSquare(seLon, seLat);
    if (nwInfo) {
      const nwText = `${nwInfo.gzd} ${nwInfo.sq}`;
      cornerBadges.push({ corner: 'top-left', text: nwText });
      if (seInfo) {
        const seText = `${seInfo.gzd} ${seInfo.sq}`;
        if (seText !== nwText) {
          cornerBadges.push({ corner: 'bottom-right', text: seText });
        }
      }
    }
  } else {
    cornerBadges.push({ corner: 'top-left', text: `UTM ${zone}${hemisphere}` });
  }

  const centerE = (minE + maxE) / 2;
  const centerN = (minN + maxN) / 2;
  const [centerLon, centerLat] = utmToLonLat(centerE, centerN, zone, hemisphere);
  const centerMgrs = parseMgrsSquare(centerLon, centerLat);
  const zoneBadge =
    gridType === 'mgrs' && centerMgrs
      ? `MGRS ${centerMgrs.gzd} ${centerMgrs.sq}`
      : `UTM ${zone}${hemisphere}`;

  return {
    polylines,
    ticks,
    cornerBadges,
    effectiveStepLabel: formatStepMetersFr(stepM),
    zoneBadge,
  };
}

export interface GridDrawStyleOptions {
  color: string;
  opacity: number;
  lineStyle: GridLineStyle;
  haloEnabled?: boolean;
  labelsEnabled: boolean;
  font: LabelFont;
  labelSize: number;
  pixelScale?: number;
  rotateSideLabels?: boolean;
  drawInteriorLines?: boolean;
}

/**
 * Dessine les lignes de la grille (avec double filet/halo contrasté optionnel sur orthophoto)
 * ainsi que les étiquettes de bordure hiérarchisées et les identifiants d'angles dans la marge ISO.
 */
export function drawCoordinateGridOnCanvas(
  ctx: CanvasRenderingContext2D,
  grid: ComputedGrid,
  box: ScreenBox,
  coordToPixel: (coord: [number, number]) => [number, number] | null,
  style: GridDrawStyleOptions,
): void {
  const s = style.pixelScale ?? 1;
  if (box.width < 8 * s || box.height < 8 * s) return;

  const [r, g, b] = hexToRgbTuple(style.color);
  const isLightGridColor = (0.299 * r + 0.587 * g + 0.114 * b) > 165;

  // 1. Lignes intérieures clippées au rectangle exact de la carte
  if (style.drawInteriorLines !== false) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(box.left, box.top, box.width, box.height);
    ctx.clip();

    const minorColor = hexToRgba(style.color, style.opacity);
    const majorColor = hexToRgba(style.color, Math.min(100, style.opacity + 28));
    const haloColor = isLightGridColor
      ? `rgba(18, 22, 32, ${((style.opacity / 100) * 0.55).toFixed(3)})`
      : `rgba(255, 255, 255, ${((style.opacity / 100) * 0.62).toFixed(3)})`;

    for (const pl of grid.polylines) {
      if (pl.coords.length < 2) continue;
      ctx.beginPath();
      let started = false;
      for (const c of pl.coords) {
        const px = coordToPixel(c);
        if (!px) continue;
        if (!started) {
          ctx.moveTo(px[0], px[1]);
          started = true;
        } else {
          ctx.lineTo(px[0], px[1]);
        }
      }
      if (!started) continue;

      const dashArr = style.lineStyle === 'dash' && !pl.isMajor ? [6 * s, 4 * s] : [];
      ctx.setLineDash(dashArr);

      if (style.haloEnabled !== false) {
        ctx.strokeStyle = haloColor;
        ctx.lineWidth = (pl.isMajor ? 3.2 : 2.3) * s;
        ctx.stroke();
      }

      ctx.strokeStyle = pl.isMajor ? majorColor : minorColor;
      ctx.lineWidth = (pl.isMajor ? 1.5 : 0.95) * s;
      ctx.stroke();
    }
    ctx.restore();
  }

  if (!style.labelsEnabled || box.width < 80 * s || box.height < 80 * s) {
    return;
  }

  // 2. Amorces, repères d'angle MGRS ("31T DM") et étiquettes de bordure dans la marge blanche ISO
  ctx.save();
  const fontFamily =
    style.font === 'Inter'
      ? 'Inter, system-ui, -apple-system, sans-serif'
      : `"${style.font}", monospace, sans-serif`;
  const mainFontPx = Math.max(6, style.labelSize * s);
  const subFontPx = Math.max(5, mainFontPx * 0.78);
  const pillTextColor = isLightGridColor ? '#1b4965' : style.color;
  const tickLen = 3.5 * s;
  const rotateSides = style.rotateSideLabels !== false;

  // 2a. Repères de fuseau / carré 100 km dans les angles de la marge (ex. "31T DM")
  let topLeftReservedRight = box.left + 18 * s;
  for (const badge of grid.cornerBadges) {
    ctx.font = `700 ${subFontPx}px ${fontFamily}`;
    const bw = Math.ceil(ctx.measureText(badge.text).width) + 7 * s;
    const bh = subFontPx + 4 * s;
    if (badge.corner === 'top-left') {
      const bx = box.left;
      const by = box.top - tickLen - bh - 1.5 * s;
      drawRoundedRectPath(ctx, bx, by, bw, bh, 2.5 * s);
      ctx.fillStyle = '#1b4965';
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(badge.text, bx + bw / 2, by + bh / 2 + 0.3 * s);
      topLeftReservedRight = Math.max(topLeftReservedRight, bx + bw + 8 * s);
    } else {
      const bx = box.right - bw;
      const by = box.bottom + tickLen + 1.5 * s;
      drawRoundedRectPath(ctx, bx, by, bw, bh, 2.5 * s);
      ctx.fillStyle = '#1b4965';
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(badge.text, bx + bw / 2, by + bh / 2 + 0.3 * s);
    }
  }

  const placedBySide: Record<BorderSide, number[]> = {
    top: [],
    bottom: [],
    left: [],
    right: [],
  };

  const sortedTicks = [...grid.ticks].sort((a, b) => Number(b.isMajor) - Number(a.isMajor));

  for (const tick of sortedTicks) {
    const px = coordToPixel(tick.coord);
    if (!px) continue;
    const [x, y] = px;

    if (tick.side === 'top') {
      if (x < topLeftReservedRight || x > box.right - 18 * s) continue;
    } else if (tick.side === 'bottom') {
      const rightGuard = grid.cornerBadges.some((b) => b.corner === 'bottom-right') ? 48 * s : 18 * s;
      if (x < box.left + 18 * s || x > box.right - rightGuard) continue;
    } else {
      const cornerGuard = rotateSides ? 20 * s : 16 * s;
      if (y < box.top + cornerGuard || y > box.bottom - cornerGuard) continue;
    }

    ctx.font = `700 ${mainFontPx}px ${fontFamily}`;
    const mainW = ctx.measureText(tick.label).width;
    let prefixW = 0;
    if (tick.prefixLabel) {
      ctx.font = `600 ${subFontPx}px ${fontFamily}`;
      prefixW = ctx.measureText(tick.prefixLabel).width + 3 * s;
    }

    const pillW = Math.ceil(prefixW + mainW) + 7 * s;
    const pillH = mainFontPx + 4.5 * s;

    const isHorizontalSide = tick.side === 'top' || tick.side === 'bottom';
    const axisPos = isHorizontalSide ? x : y;
    const minSpacing = isHorizontalSide || rotateSides ? pillW + 7 * s : pillH + 5 * s;

    const existing = placedBySide[tick.side];
    if (existing.some((p) => Math.abs(p - axisPos) < minSpacing)) {
      continue;
    }
    existing.push(axisPos);

    // Amorce extérieure
    ctx.beginPath();
    ctx.strokeStyle = hexToRgba(pillTextColor, 92);
    ctx.lineWidth = (tick.isMajor ? 1.5 : 1.05) * s;
    ctx.setLineDash([]);

    const renderPillContent = (cx: number, cy: number) => {
      drawRoundedRectPath(ctx, cx - pillW / 2, cy - pillH / 2, pillW, pillH, 2.5 * s);
      ctx.fillStyle = tick.isMajor ? '#eef0ff' : 'rgba(255, 255, 255, 0.96)';
      ctx.fill();
      ctx.strokeStyle = hexToRgba(pillTextColor, tick.isMajor ? 85 : 42);
      ctx.lineWidth = (tick.isMajor ? 1.15 : 0.8) * s;
      ctx.stroke();

      ctx.fillStyle = pillTextColor;
      ctx.textBaseline = 'middle';
      const startX = cx - (prefixW + mainW) / 2;
      if (tick.prefixLabel) {
        ctx.font = `600 ${subFontPx}px ${fontFamily}`;
        ctx.textAlign = 'left';
        ctx.fillText(tick.prefixLabel, startX, cy + 0.4 * s);
      }
      ctx.font = `700 ${mainFontPx}px ${fontFamily}`;
      ctx.textAlign = 'left';
      ctx.fillText(tick.label, startX + prefixW, cy + 0.3 * s);
    };

    if (rotateSides && (tick.side === 'left' || tick.side === 'right')) {
      if (tick.side === 'left') {
        ctx.moveTo(box.left, y);
        ctx.lineTo(box.left - tickLen, y);
      } else {
        ctx.moveTo(box.right, y);
        ctx.lineTo(box.right + tickLen, y);
      }
      ctx.stroke();

      const centerOffset = tickLen + 1.5 * s + pillH / 2;
      const cx = tick.side === 'left' ? box.left - centerOffset : box.right + centerOffset;
      const angle = tick.side === 'left' ? -Math.PI / 2 : Math.PI / 2;

      ctx.save();
      ctx.translate(cx, y);
      ctx.rotate(angle);
      renderPillContent(0, 0);
      ctx.restore();
      continue;
    }

    if (tick.side === 'top') {
      ctx.moveTo(x, box.top);
      ctx.lineTo(x, box.top - tickLen);
      ctx.stroke();
      renderPillContent(x, box.top - tickLen - 1.5 * s - pillH / 2);
    } else if (tick.side === 'bottom') {
      ctx.moveTo(x, box.bottom);
      ctx.lineTo(x, box.bottom + tickLen);
      ctx.stroke();
      renderPillContent(x, box.bottom + tickLen + 1.5 * s + pillH / 2);
    } else if (tick.side === 'left') {
      ctx.moveTo(box.left, y);
      ctx.lineTo(box.left - tickLen, y);
      ctx.stroke();
      renderPillContent(box.left - tickLen - 2 * s - pillW / 2, y);
    } else {
      ctx.moveTo(box.right, y);
      ctx.lineTo(box.right + tickLen, y);
      ctx.stroke();
      renderPillContent(box.right + tickLen + 2 * s + pillW / 2, y);
    }
  }

  ctx.restore();
}

/**
 * Quadrillage UTM (MGRS / UTM) du fuseau `gridCode` tracé dans une projection d'affichage
 * différente (Mercator transverse locale d'une feuille DTM) : les lignes, densifiées, y
 * apparaissent légèrement inclinées de la convergence des méridiens. Les étiquettes de bord
 * sont dessinées par l'habillage (au droit du filet géographique) : aucune graduation ici.
 */
export function computeUtmGridInProjection(
  extent: Extent,
  displayCode: string,
  gridCode: string,
  zone: number,
  hemisphere: 'N' | 'S',
  stepM: number,
): ComputedGrid {
  const toGrid = (c: [number, number]) => fromLonLat(toLonLat(c, displayCode), gridCode) as [number, number];
  const toDisplay = (c: [number, number]) => fromLonLat(toLonLat(c, gridCode), displayCode) as [number, number];
  const corners = [
    toGrid([extent[0], extent[1]]),
    toGrid([extent[0], extent[3]]),
    toGrid([extent[2], extent[1]]),
    toGrid([extent[2], extent[3]]),
  ];
  const pad = stepM;
  const eMin = Math.min(...corners.map((c) => c[0])) - pad;
  const eMax = Math.max(...corners.map((c) => c[0])) + pad;
  const nMin = Math.min(...corners.map((c) => c[1])) - pad;
  const nMax = Math.max(...corners.map((c) => c[1])) + pad;
  const N = 24;
  const polylines: GridPolyline[] = [];
  const pushLine = (a: [number, number], b: [number, number], isMajor: boolean) => {
    const pts: Array<[number, number]> = [];
    for (let i = 0; i <= N; i++) {
      pts.push(toDisplay([a[0] + ((b[0] - a[0]) * i) / N, a[1] + ((b[1] - a[1]) * i) / N]));
    }
    for (const pl of clipPolylineToExtent(pts, extent).polylines) polylines.push({ coords: pl, isMajor });
  };
  for (let e = Math.ceil(eMin / stepM) * stepM; e <= eMax; e += stepM) {
    pushLine([e, nMin], [e, nMax], e % 100000 === 0);
  }
  for (let n = Math.ceil(nMin / stepM) * stepM; n <= nMax; n += stepM) {
    pushLine([eMin, n], [eMax, n], n % 100000 === 0);
  }
  return {
    polylines,
    ticks: [],
    cornerBadges: [],
    effectiveStepLabel: formatStepMetersFr(stepM),
    zoneBadge: `UTM ${zone}${hemisphere}`,
  };
}
