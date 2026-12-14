import { toLonLat } from 'ol/proj.js';
import { forward as toMgrs } from 'mgrs';
import type { CoordFormat } from '../types.ts';

export function formatDistance(meters: number): string {
  if (!Number.isFinite(meters) || meters < 0) return '—';
  if (meters >= 1000) {
    return `${(meters / 1000).toLocaleString('fr', { maximumFractionDigits: 2 })} km`;
  }
  return `${Math.round(meters).toLocaleString('fr')} m`;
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
