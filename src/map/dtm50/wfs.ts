/**
 * Chargement de couches WFS de la Géoplateforme pour le simili DTM50 (cultures du RPG, haies).
 *
 * Les objets sont demandés par dalles carrées dans la projection de la vue (Web Mercator ou
 * UTM, toutes deux métriques), en Web Mercator, par pages de `WFS_PAGE_SIZE`. Un objet à
 * cheval sur deux dalles n'est gardé qu'une fois (identifiant WFS). Une dalle en échec n'est
 * pas redemandée pendant la session, pour ne pas solliciter sans fin un service indisponible.
 */

import type Feature from 'ol/Feature.js';
import GeoJSON from 'ol/format/GeoJSON.js';
import type Geometry from 'ol/geom/Geometry.js';
import type { Extent } from 'ol/extent.js';
import { transformExtent } from 'ol/proj.js';
import type Projection from 'ol/proj/Projection.js';
import VectorSource from 'ol/source/Vector.js';

/** Service WFS de la Géoplateforme. */
export const GEOPF_WFS_URL = 'https://data.geopf.fr/wfs/ows';

/** Nombre maximal d'objets par requête WFS (`CountDefault` du service). */
const WFS_PAGE_SIZE = 5000;

/** Côté des dalles de chargement, en mètres de la projection de la vue. */
const CELL_SIZE_M = 4096;

/** Nombre maximal de dalles pour une emprise (garde-fou en vue d'ensemble). */
const MAX_CELLS = 4000;

export interface WfsLoadStats {
  requested: number;
  settled: number;
  failed: number;
}

export interface WfsCellSourceOptions {
  /** Couche WFS (`espace:couche`). */
  typeName: string;
  /** Attributs demandés, géométrie comprise. */
  propertyNames: string[];
  /**
   * Filtre CQL ajouté à l'emprise (`BBOX(geometrie, …) AND (filtre)`) : le service refuse
   * `BBOX` et `CQL_FILTER` ensemble.
   */
  cqlFilter?: string;
  attributions: string;
  /** Garde ou écarte un objet lu (et peut l'annoter) ; tous gardés par défaut. */
  accept?: (feature: Feature<Geometry>) => boolean;
  /** Progression des chargements (export PDF). */
  onProgress?: (stats: WfsLoadStats) => void;
  /** Nom des objets dans les messages. */
  label: string;
}

/** Dalles carrées de `CELL_SIZE_M` couvrant l'emprise. */
function cellStrategy(extent: Extent): Extent[] {
  const out: Extent[] = [];
  const x0 = Math.floor(extent[0] / CELL_SIZE_M);
  const y0 = Math.floor(extent[1] / CELL_SIZE_M);
  const x1 = Math.floor(extent[2] / CELL_SIZE_M);
  const y1 = Math.floor(extent[3] / CELL_SIZE_M);
  if ((x1 - x0 + 1) * (y1 - y0 + 1) > MAX_CELLS) return [];
  for (let x = x0; x <= x1; x++) {
    for (let y = y0; y <= y1; y++) {
      out.push([x * CELL_SIZE_M, y * CELL_SIZE_M, (x + 1) * CELL_SIZE_M, (y + 1) * CELL_SIZE_M]);
    }
  }
  return out;
}

/** URL d'une page de la requête GetFeature (emprise en Web Mercator). */
export function wfsGetFeatureUrl(
  typeName: string,
  propertyNames: string[],
  bbox3857: Extent,
  startIndex: number,
  cqlFilter?: string,
): string {
  const box = bbox3857.map((v) => v.toFixed(1)).join(',');
  const params = new URLSearchParams({
    SERVICE: 'WFS',
    VERSION: '2.0.0',
    REQUEST: 'GetFeature',
    TYPENAMES: typeName,
    OUTPUTFORMAT: 'application/json',
    SRSNAME: 'EPSG:3857',
    PROPERTYNAME: propertyNames.join(','),
    COUNT: String(WFS_PAGE_SIZE),
    STARTINDEX: String(startIndex),
  });
  if (cqlFilter) params.set('CQL_FILTER', `BBOX(geometrie,${box},'EPSG:3857') AND (${cqlFilter})`);
  else params.set('BBOX', `${box},EPSG:3857`);
  return `${GEOPF_WFS_URL}?${params.toString()}`;
}

async function fetchJson(url: string, attempts = 3): Promise<unknown> {
  let lastError: unknown = null;
  for (let i = 0; i < attempts; i++) {
    try {
      const response = await fetch(url);
      if (response.ok) return await response.json();
      lastError = new Error(`HTTP ${response.status}`);
      if (response.status < 500 && response.status !== 429) break;
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 600 * (i + 1)));
  }
  throw lastError;
}

/** Source vectorielle chargée par dalles depuis le WFS de la Géoplateforme. */
export function createWfsCellSource(options: WfsCellSourceOptions): VectorSource<Feature<Geometry>> {
  const stats: WfsLoadStats = { requested: 0, settled: 0, failed: 0 };
  const format = new GeoJSON();
  const source: VectorSource<Feature<Geometry>> = new VectorSource({
    attributions: options.attributions,
    strategy: cellStrategy,
    loader: (extent, _resolution, projection: Projection, success, failure) => {
      stats.requested += 1;
      options.onProgress?.(stats);
      const bbox = transformExtent(extent, projection, 'EPSG:3857');
      void (async () => {
        const loaded: Feature<Geometry>[] = [];
        try {
          for (let start = 0; ; start += WFS_PAGE_SIZE) {
            const json = await fetchJson(wfsGetFeatureUrl(options.typeName, options.propertyNames, bbox, start, options.cqlFilter));
            const features = format.readFeatures(json, {
              dataProjection: 'EPSG:3857',
              featureProjection: projection,
            }) as Feature<Geometry>[];
            for (const f of features) {
              if (!options.accept || options.accept(f)) loaded.push(f);
            }
            if (features.length < WFS_PAGE_SIZE) break;
          }
          source.addFeatures(loaded);
          stats.settled += 1;
          options.onProgress?.(stats);
          success?.(loaded);
        } catch (err) {
          console.warn(`[SIG-Graticule] ${options.label} indisponibles :`, err);
          stats.settled += 1;
          stats.failed += 1;
          options.onProgress?.(stats);
          failure?.();
        }
      })();
    },
  });
  return source;
}
