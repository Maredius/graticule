import proj4 from 'proj4';
import { register } from 'ol/proj/proj4.js';
import { addCoordinateTransforms, toLonLat } from 'ol/proj.js';
import type { GridType } from '../types.ts';

/** Projection native de l'application (stockage des entités, affichage par défaut). */
export const EPSG_WGS84_WEB_MERCATOR = 'EPSG:3857';

/**
 * Projection active du mode mise en page : soit Web Mercator (grille WGS84), soit le
 * fuseau UTM/MGRS majoritaire de l'emprise (grilles MGRS ou UTM).
 */
export interface LayoutProjection {
  code: string;
  proj4Definition: string;
  zone: number | null;
  hemisphere: 'N' | 'S' | null;
  isUtm: boolean;
  /**
   * Projection transverse de Mercator locale centrée sur le méridien d'une feuille MTM :
   * le filet géographique reste droit et le quadrillage UTM (`gridCode`) y apparaît incliné
   * de la convergence des méridiens, comme sur les cartes NGA / MGCP.
   */
  isLocalTm?: boolean;
  /** Code EPSG du fuseau UTM du quadrillage (égal à `code` en projection UTM native). */
  gridCode?: string;
}

const registeredCodes = new Set<string>();

function normalizeLon(lon: number): number {
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

/**
 * Fuseau UTM standard d'une coordonnée WGS84, avec les exceptions officielles de zones
 * Norvège (32V) et Svalbard (31X, 33X, 35X, 37X), sinon `floor((lon + 180) / 6) + 1`.
 */
export function utmZoneForLonLat(lon: number, lat: number): number {
  const nLon = normalizeLon(lon);
  if (lat >= 56 && lat < 64 && nLon >= 3 && nLon < 12) {
    return 32;
  }
  if (lat >= 72 && lat < 84) {
    if (nLon >= 0 && nLon < 9) return 31;
    if (nLon >= 9 && nLon < 21) return 33;
    if (nLon >= 21 && nLon < 33) return 35;
    if (nLon >= 33 && nLon < 42) return 37;
  }
  return Math.max(1, Math.min(60, Math.floor((nLon + 180) / 6) + 1));
}

/** Code EPSG UTM (`EPSG:326XX` hémisphère Nord, `EPSG:327XX` hémisphère Sud). */
export function utmEpsgCode(zone: number, hemisphere: 'N' | 'S'): string {
  const prefix = hemisphere === 'N' ? '326' : '327';
  return `EPSG:${prefix}${String(zone).padStart(2, '0')}`;
}

/** Définition proj4 textuelle d'un fuseau UTM (transmise au Web Worker d'export PDF). */
export function utmProj4Definition(zone: number, hemisphere: 'N' | 'S'): string {
  const south = hemisphere === 'S' ? ' +south' : '';
  return `+proj=utm +zone=${zone}${south} +datum=WGS84 +units=m +no_defs`;
}

/**
 * Enregistre paresseusement une projection UTM auprès d'OpenLayers via `proj4` +
 * `ol/proj/proj4`. Seules les définitions nécessaires (EPSG:4326, EPSG:3857 et le fuseau
 * ciblé) sont exposées au `register` afin de ne pas instancier les ~120 projections proj4.
 */
function ensureProjectionRegistered(code: string): void {
  if (registeredCodes.has(code)) return;
  const def = proj4.defs(code);
  if (!def) {
    throw new Error(`Définition proj4 introuvable pour ${code}.`);
  }

  const defs: Record<string, unknown> = {
    'EPSG:4326': proj4.defs('EPSG:4326'),
    'EPSG:3857': proj4.defs('EPSG:3857'),
    [code]: def,
  };
  const scopedDefs = Object.assign((name: string) => defs[name], defs);
  const scopedProj4 = Object.assign(
    (from: string, to: string) => proj4(from, to),
    { defs: scopedDefs },
  );

  register(scopedProj4 as unknown as typeof proj4);
  // Conversions directes avec les projections déjà enregistrées (fuseaux UTM, Mercator
  // transverses locales des feuilles MTM) : changer de feuille ou de fuseau reprojette la vue
  // et les entités sans passer par une transformation manquante.
  for (const other of registeredCodes) {
    if (other === code) continue;
    const fwd = proj4(code, other);
    addCoordinateTransforms(
      code,
      other,
      (c: number[]) => fwd.forward([c[0], c[1]]),
      (c: number[]) => fwd.inverse([c[0], c[1]]),
    );
  }
  registeredCodes.add(code);
}

/**
 * Détermine la projection de la mise en page à partir du système de grille sélectionné et
 * du centre géographique de la feuille (en EPSG:3857, CRS natif de l'application).
 */
export function resolveLayoutProjection(
  gridType: GridType,
  center3857: [number, number],
): LayoutProjection {
  if (gridType === 'wgs84') {
    return {
      code: EPSG_WGS84_WEB_MERCATOR,
      proj4Definition: '',
      zone: null,
      hemisphere: null,
      isUtm: false,
    };
  }

  const [lon, lat] = toLonLat(center3857);
  const zone = utmZoneForLonLat(lon, lat);
  const hemisphere: 'N' | 'S' = lat < 0 ? 'S' : 'N';
  const code = utmEpsgCode(zone, hemisphere);
  ensureProjectionRegistered(code);

  return {
    code,
    proj4Definition: utmProj4Definition(zone, hemisphere),
    zone,
    hemisphere,
    isUtm: true,
  };
}

/**
 * Projection transverse de Mercator centrée sur `lon0` (facteur 0,9996, WGS 84) pour une feuille
 * MTM, le quadrillage restant celui du fuseau UTM du centre de la feuille.
 */
export function resolveLocalTmProjection(lon0: number, lat0: number): LayoutProjection {
  const zone = utmZoneForLonLat(lon0, lat0);
  const hemisphere: 'N' | 'S' = lat0 < 0 ? 'S' : 'N';
  const gridCode = utmEpsgCode(zone, hemisphere);
  ensureProjectionRegistered(gridCode);
  const lonKey = (Math.round(lon0 * 1e4) / 1e4).toFixed(4);
  const code = `MTM-TM:${lonKey}`;
  const def = `+proj=tmerc +lat_0=0 +lon_0=${lonKey} +k=0.9996 +x_0=500000 +y_0=${hemisphere === 'S' ? 10000000 : 0} +datum=WGS84 +units=m +no_defs`;
  if (!proj4.defs(code)) proj4.defs(code, def);
  ensureProjectionRegistered(code);
  return { code, proj4Definition: def, zone, hemisphere, isUtm: true, isLocalTm: true, gridCode };
}

/** Intitulé exact de la projection affiché dans le cartouche (prévisualisation et PDF). */
export function projectionLabel(projection: LayoutProjection): string {
  if (!projection.isUtm) {
    return 'WGS 84 / Pseudo-Mercator (EPSG:3857)';
  }
  const hem = projection.hemisphere === 'N' ? 'N' : 'S';
  if (projection.isLocalTm) {
    return `WGS 84 / Mercator transverse locale — quadrillage UTM ${projection.zone}${hem}`;
  }
  return `WGS 84 / UTM fuseau ${projection.zone}${hem} (${projection.code})`;
}
