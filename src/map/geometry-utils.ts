import type Feature from 'ol/Feature.js';
import type { Geometry } from 'ol/geom.js';
import Point from 'ol/geom/Point.js';
import LineString from 'ol/geom/LineString.js';
import Polygon from 'ol/geom/Polygon.js';
import Circle from 'ol/geom/Circle.js';
import { fromLonLat, getPointResolution, toLonLat, transform } from 'ol/proj.js';
import { getArea, getLength, getDistance } from 'ol/sphere.js';
import { forward as toMgrs } from 'mgrs';
import type { CoordFormat } from '../types.ts';

export function getGeometryLabelFr(type: string | undefined, isFreeLabel = false): string {
  if (isFreeLabel) return 'Étiquette libre';
  switch (type) {
    case 'Point':
      return 'Point';
    case 'LineString':
      return 'Ligne';
    case 'Polygon':
      return 'Polygone';
    case 'Circle':
      return 'Cercle';
    default:
      return 'Entité';
  }
}

export function getGeometryIconClass(type: string | undefined, isFreeLabel = false): string {
  if (isFreeLabel) return 'ui-icon-font-size';
  switch (type) {
    case 'Point':
      return 'ui-icon-map-pin-2-line';
    case 'LineString':
      return 'ui-icon-git-commit-line';
    case 'Polygon':
      return 'ui-icon-pentagon-line';
    case 'Circle':
      return 'ui-icon-circle-line';
    default:
      return 'ui-icon-shape-line';
  }
}

export function formatDistance(meters: number): string {
  if (!Number.isFinite(meters) || meters < 0) return '—';
  if (meters >= 1000) {
    return `${(meters / 1000).toLocaleString('fr', { maximumFractionDigits: 2 })} km`;
  }
  return `${Math.round(meters).toLocaleString('fr')} m`;
}

export function formatArea(sqMeters: number): string {
  if (!Number.isFinite(sqMeters) || sqMeters < 0) return '—';
  if (sqMeters >= 1_000_000) {
    return `${(sqMeters / 1_000_000).toLocaleString('fr', { maximumFractionDigits: 1 })} km²`;
  }
  if (sqMeters >= 10_000) {
    return `${(sqMeters / 10_000).toLocaleString('fr', { maximumFractionDigits: 1 })} ha`;
  }
  return `${Math.round(sqMeters).toLocaleString('fr')} m²`;
}

/**
 * Formate la mesure géodésique dynamique affichée à côté du curseur pendant un tracé :
 * - Ligne : distance cumulée en m (< 1 km) ou km (≥ 1 km)
 * - Cercle : rayon géodésique en m ou km selon l'échelle
 * - Polygone : surface géodésique en m² (< 1 ha), ha (< 100 ha) ou km²
 */
export function formatLiveSketchMeasurement(
  geom: Geometry | undefined,
  projection = 'EPSG:3857',
): string | null {
  if (!geom) return null;

  if (geom instanceof LineString) {
    const coords = geom.getCoordinates();
    if (coords.length < 2) return null;
    const lenM = getLength(geom, { projection });
    if (!Number.isFinite(lenM) || lenM <= 0) return '0 m';
    return formatDistance(lenM);
  }

  if (geom instanceof Circle) {
    const radiusM = getCircleGeodesicRadiusMeters(geom, projection);
    if (!Number.isFinite(radiusM) || radiusM <= 0) return null;
    return `R : ${formatDistance(radiusM)}`;
  }

  if (geom instanceof Polygon) {
    const ring = geom.getCoordinates()[0];
    if (!ring || ring.length < 4) return null;
    const sqM = getArea(geom, { projection });
    if (!Number.isFinite(sqM) || sqM <= 0) return null;
    return formatArea(sqM);
  }

  return null;
}

export function getCircleGeodesicRadiusMeters(circle: Circle, projection = 'EPSG:3857'): number {
  const center = circle.getCenter();
  const edgeCoord: [number, number] = [center[0] + circle.getRadius(), center[1]];
  const cLonLat = toLonLat(center, projection);
  const eLonLat = toLonLat(edgeCoord, projection);
  return getDistance(cLonLat, eLonLat);
}

export function setCircleGeodesicRadiusMeters(
  circle: Circle,
  targetMeters: number,
  projection = 'EPSG:3857',
): void {
  if (!Number.isFinite(targetMeters) || targetMeters <= 0) return;
  const currentGeodesic = getCircleGeodesicRadiusMeters(circle, projection);
  const currentProjRadius = circle.getRadius();
  if (currentGeodesic > 0 && currentProjRadius > 0) {
    circle.setRadius(currentProjRadius * (targetMeters / currentGeodesic));
  } else {
    const center = circle.getCenter() as [number, number];
    const metersPerUnit = getPointResolution(projection, 1, center);
    circle.setRadius(targetMeters / Math.max(1e-6, metersPerUnit));
  }
}

/**
 * Reprojette une géométrie sur place (`fromCode` -> `toCode`), en préservant le rayon
 * géodésique/métrique réel des cercles via le rapport des résolutions ponctuelles
 * (`getPointResolution`). Sert à synchroniser la projection des géométries des `VectorSource`
 * (entités utilisateur, sélection/gizmo) avec la projection active de la vue OpenLayers.
 */
export function transformGeometryInPlace(
  geometry: Geometry,
  fromCode: string,
  toCode: string,
): void {
  if (fromCode === toCode) return;

  if (geometry instanceof Circle) {
    const center = geometry.getCenter() as [number, number];
    const radius = geometry.getRadius();
    const newCenter = transform(center, fromCode, toCode) as [number, number];
    const newRadius =
      radius *
      (getPointResolution(fromCode, 1, center) /
        getPointResolution(toCode, 1, newCenter));
    geometry.setCenter(newCenter);
    geometry.setRadius(newRadius);
    return;
  }

  geometry.transform(fromCode, toCode);
}

/**
 * Clone puis reprojette une géométrie. Sert d'utilitaire dédié qui lit/écrit les géométries
 * dans le format canonique `EPSG:3857` (historique, sauvegarde, export) quel que soit le CRS
 * actuellement utilisé par la source vectorielle (fuseau UTM/MGRS le cas échéant).
 */
export function cloneGeometryReprojected(
  geometry: Geometry,
  fromCode: string,
  toCode: string,
): Geometry {
  const clone = geometry.clone();
  transformGeometryInPlace(clone, fromCode, toCode);
  return clone;
}

/**
 * Calcule le centroïde mathématique invariant par rotation. Le calcul est purement
 * arithmétique sur les coordonnées : il reste correct quelle que soit la projection dans
 * laquelle la géométrie est exprimée (EPSG:3857 ou fuseau UTM/MGRS).
 */
export function getFeatureCentroid(feature: Feature<Geometry>): [number, number] | null {
  const geom = feature.getGeometry();
  if (!geom) return null;

  if (geom instanceof Point) {
    const c = geom.getCoordinates();
    return [c[0], c[1]];
  }

  if (geom instanceof Circle) {
    const c = geom.getCenter();
    return [c[0], c[1]];
  }

  if (geom instanceof Polygon) {
    const ring = geom.getCoordinates()[0];
    if (!ring || ring.length < 3) {
      const ext = geom.getExtent();
      return [(ext[0] + ext[2]) / 2, (ext[1] + ext[3]) / 2];
    }
    let area2 = 0;
    let cx = 0;
    let cy = 0;
    const x0 = ring[0][0];
    const y0 = ring[0][1];
    for (let i = 0; i < ring.length - 1; i++) {
      const xi = ring[i][0] - x0;
      const yi = ring[i][1] - y0;
      const xj = ring[i + 1][0] - x0;
      const yj = ring[i + 1][1] - y0;
      const cross = xi * yj - xj * yi;
      area2 += cross;
      cx += (xi + xj) * cross;
      cy += (yi + yj) * cross;
    }
    if (Math.abs(area2) > 1e-4) {
      return [x0 + cx / (3 * area2), y0 + cy / (3 * area2)];
    }
    const ext = geom.getExtent();
    return [(ext[0] + ext[2]) / 2, (ext[1] + ext[3]) / 2];
  }

  if (geom instanceof LineString) {
    const coords = geom.getCoordinates();
    if (coords.length === 0) return null;
    if (coords.length === 1) return [coords[0][0], coords[0][1]];
    let totalLen = 0;
    let wx = 0;
    let wy = 0;
    for (let i = 0; i < coords.length - 1; i++) {
      const dx = coords[i + 1][0] - coords[i][0];
      const dy = coords[i + 1][1] - coords[i][1];
      const segLen = Math.hypot(dx, dy);
      totalLen += segLen;
      wx += ((coords[i][0] + coords[i + 1][0]) / 2) * segLen;
      wy += ((coords[i][1] + coords[i + 1][1]) / 2) * segLen;
    }
    if (totalLen > 1e-6) {
      return [wx / totalLen, wy / totalLen];
    }
    return [coords[0][0], coords[0][1]];
  }

  const ext = geom.getExtent();
  return [(ext[0] + ext[2]) / 2, (ext[1] + ext[3]) / 2];
}

export function normalizeAngleDegrees(deg: number): number {
  if (!Number.isFinite(deg)) return 0;
  const mod = ((deg % 360) + 360) % 360;
  return Math.round(mod * 10) / 10;
}

/**
 * Applique un nouvel angle absolu (en degrés sens horaire, 0..360) autour du centroïde.
 */
export function setFeatureRotationDegrees(
  feature: Feature<Geometry>,
  targetClockwiseDeg: number,
): void {
  const prevDeg = Number(feature.get('rotation') ?? 0);
  const nextNorm = normalizeAngleDegrees(targetClockwiseDeg);
  const deltaClockwiseDeg = targetClockwiseDeg - prevDeg;

  const geom = feature.getGeometry();
  if (geom && (geom instanceof Polygon || geom instanceof LineString)) {
    const centroid = getFeatureCentroid(feature);
    if (centroid && Math.abs(deltaClockwiseDeg) > 1e-6) {
      // Axe Y orienté vers le haut : une rotation horaire correspond à un angle négatif en radians
      geom.rotate((-deltaClockwiseDeg * Math.PI) / 180, centroid);
    }
  }

  feature.set('rotation', nextNorm);
}

/**
 * Pivote une entité d'un incrément `deltaClockwiseDeg` autour de son centroïde.
 */
export function rotateFeatureByDeltaDegrees(
  feature: Feature<Geometry>,
  deltaClockwiseDeg: number,
  fixedCentroid?: [number, number],
): number {
  const prevDeg = Number(feature.get('rotation') ?? 0);
  const nextNorm = normalizeAngleDegrees(prevDeg + deltaClockwiseDeg);

  const geom = feature.getGeometry();
  if (geom && (geom instanceof Polygon || geom instanceof LineString)) {
    const centroid = fixedCentroid ?? getFeatureCentroid(feature);
    if (centroid && Math.abs(deltaClockwiseDeg) > 1e-6) {
      geom.rotate((-deltaClockwiseDeg * Math.PI) / 180, centroid);
    }
  }

  feature.set('rotation', nextNorm);
  return nextNorm;
}

export interface GeometrySummary {
  type: string;
  typeLabel: string;
  isFreeLabel: boolean;
  metrics: Array<{ label: string; value: string }>;
  pointLonLat?: [number, number];
  circleRadiusMeters?: number;
}

export function computeGeometrySummary(
  feature: Feature<Geometry>,
  projection = 'EPSG:3857',
): GeometrySummary {
  const geom = feature.getGeometry();
  const isFreeLabel = Boolean(feature.get('isFreeLabel'));
  const type = geom?.getType() ?? 'Unknown';
  const typeLabel = getGeometryLabelFr(type, isFreeLabel);

  if (geom instanceof Point) {
    const [lon, lat] = toLonLat(geom.getCoordinates(), projection);
    return {
      type,
      typeLabel,
      isFreeLabel,
      pointLonLat: [lon, lat],
      metrics: [],
    };
  }

  if (geom instanceof LineString) {
    const length = getLength(geom, { projection });
    const vertices = geom.getCoordinates().length;
    return {
      type,
      typeLabel,
      isFreeLabel,
      metrics: [
        { label: 'Longueur', value: formatDistance(length) },
        { label: 'Sommets', value: String(vertices) },
      ],
    };
  }

  if (geom instanceof Polygon) {
    const area = getArea(geom, { projection });
    const ring = geom.getLinearRing(0);
    const perimeter = ring
      ? getLength(new LineString(ring.getCoordinates()), { projection })
      : 0;
    const vertices = Math.max(0, (geom.getCoordinates()[0]?.length ?? 1) - 1);
    return {
      type,
      typeLabel,
      isFreeLabel,
      metrics: [
        { label: 'Surface', value: formatArea(area) },
        { label: 'Périmètre', value: formatDistance(perimeter) },
        { label: 'Sommets', value: String(vertices) },
      ],
    };
  }

  if (geom instanceof Circle) {
    const radiusM = getCircleGeodesicRadiusMeters(geom, projection);
    const area = Math.PI * radiusM * radiusM;
    const [lon, lat] = toLonLat(geom.getCenter(), projection);
    return {
      type,
      typeLabel,
      isFreeLabel,
      circleRadiusMeters: Math.round(radiusM),
      metrics: [
        { label: 'Surface', value: formatArea(area) },
        { label: 'Centre', value: `${lat.toFixed(4)}°, ${lon.toFixed(4)}°` },
      ],
    };
  }

  return {
    type,
    typeLabel,
    isFreeLabel,
    metrics: [],
  };
}

export function updatePointLonLat(
  feature: Feature<Geometry>,
  lon: number,
  lat: number,
  projection = 'EPSG:3857',
): boolean {
  const geom = feature.getGeometry();
  if (!(geom instanceof Point)) return false;
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return false;
  if (lat < -85 || lat > 85 || lon < -180 || lon > 180) return false;
  geom.setCoordinates(fromLonLat([lon, lat], projection));
  return true;
}

function toDms(deg: number, posHem: string, negHem: string): string {
  const hem = deg >= 0 ? posHem : negHem;
  const abs = Math.abs(deg);
  const d = Math.floor(abs);
  const minFloat = (abs - d) * 60;
  const m = Math.floor(minFloat);
  const s = ((minFloat - m) * 60).toFixed(1);
  return `${d}°${String(m).padStart(2, '0')}′${String(s).padStart(4, '0')}″ ${hem}`;
}

export function formatCursorCoordinates(
  coord: number[],
  format: CoordFormat,
  projection = 'EPSG:3857',
): string {
  const [lon, lat] = toLonLat(coord, projection);
  const normLon = ((((lon + 180) % 360) + 360) % 360) - 180;
  const clampedLat = Math.max(-89.9999, Math.min(89.9999, lat));

  if (format === 'dms') {
    return `${toDms(clampedLat, 'N', 'S')} · ${toDms(normLon, 'E', 'O')}`;
  }

  if (format === 'mgrs') {
    if (clampedLat >= -80 && clampedLat <= 84) {
      try {
        const raw = toMgrs([normLon, clampedLat], 5);
        const match = raw.match(/^(\d{1,2}[A-Z])([A-Z]{2})(\d{5})(\d{5})$/);
        if (match) {
          return `MGRS ${match[1]} ${match[2]} ${match[3]} ${match[4]}`;
        }
        return `MGRS ${raw}`;
      } catch {
        // Fallback to decimal
      }
    }
  }

  const latHem = clampedLat >= 0 ? 'N' : 'S';
  const lonHem = normLon >= 0 ? 'E' : 'O';
  return `Lat ${Math.abs(clampedLat).toFixed(5)}° ${latHem} · Lon ${Math.abs(normLon).toFixed(5)}° ${lonHem}`;
}
