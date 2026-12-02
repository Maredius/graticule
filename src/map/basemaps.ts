import TileLayer from 'ol/layer/Tile.js';
import type BaseLayer from 'ol/layer/Base.js';
import XYZ from 'ol/source/XYZ.js';
import type ImageTile from 'ol/ImageTile.js';
import TileState from 'ol/TileState.js';
import type { BasemapId } from '../types.ts';

export const BASEMAP_ATTRIBUTIONS_TEXT: Record<BasemapId, string> = {
  osm: '© Contributeurs OpenStreetMap (ODbL)',
  'ign-plan': '© IGN — Géoplateforme (Plan IGN v2)',
  'ign-ortho': '© IGN — Géoplateforme (BD ORTHO®)',
};

const BASEMAP_CONFIGS: Record<
  BasemapId,
  { url: string; maxZoom: number; attributionsHtml: string }
> = {
  osm: {
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    maxZoom: 19,
    attributionsHtml:
      '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors',
  },
  'ign-plan': {
    url: 'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2&STYLE=normal&FORMAT=image/png&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}',
    maxZoom: 19,
    attributionsHtml:
      '© <a href="https://www.ign.fr/" target="_blank" rel="noopener">IGN — Géoplateforme</a>',
  },
  'ign-ortho': {
    url: 'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=ORTHOIMAGERY.ORTHOPHOTOS&STYLE=normal&FORMAT=image/jpeg&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}',
    maxZoom: 19,
    attributionsHtml:
      '© <a href="https://www.ign.fr/" target="_blank" rel="noopener">IGN — Géoplateforme</a>',
  },
};

export function createBasemaps(): Record<BasemapId, BaseLayer> {
  return {
    osm: new TileLayer({
      preload: 1,
      source: new XYZ({
        url: BASEMAP_CONFIGS.osm.url,
        attributions: BASEMAP_CONFIGS.osm.attributionsHtml,
        crossOrigin: 'anonymous',
        maxZoom: BASEMAP_CONFIGS.osm.maxZoom,
      }),
      visible: false,
    }),
    'ign-plan': new TileLayer({
      preload: 1,
      source: new XYZ({
        url: BASEMAP_CONFIGS['ign-plan'].url,
        attributions: BASEMAP_CONFIGS['ign-plan'].attributionsHtml,
        crossOrigin: 'anonymous',
        maxZoom: BASEMAP_CONFIGS['ign-plan'].maxZoom,
      }),
      visible: true,
    }),
    'ign-ortho': new TileLayer({
      preload: 1,
      source: new XYZ({
        url: BASEMAP_CONFIGS['ign-ortho'].url,
        attributions: BASEMAP_CONFIGS['ign-ortho'].attributionsHtml,
        crossOrigin: 'anonymous',
        maxZoom: BASEMAP_CONFIGS['ign-ortho'].maxZoom,
      }),
      visible: false,
    }),
  };
}

export interface ExportTileStats {
  requested: number;
  settled: number;
  failed: number;
}

const TILE_TIMEOUT_MS = 3200;
const RETRY_DELAYS_MS = [200, 500];

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const onAbort = () => {
      window.clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = window.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Crée une couche de fond dédiée à l'export PDF 300 DPI et à la Loupe 1:1 :
 * - `transition: 0` (aucun fondu partiel à la capture)
 * - `zDirection: -1` (sélectionne le niveau de zoom supérieur pour une netteté 300 DPI réelle)
 * - `cacheSize: 4096` + `preload: 1` (conserve les tuiles parentes basse résolution en secours anti-trou blanc sur tout un A0)
 * - `tileLoadFunction` basé sur `fetch` + `AbortController` : timeout unitaire (4,5 s), relances exponentielles
 *   sur `429`/`5xx`/erreur réseau sans détacher prématurément l'écouteur `load` interne d'OpenLayers,
 *   et échec immédiat sur `404` pour basculer sans attente sur la tuile parente.
 */
export function createExportBasemapLayer(
  basemapId: BasemapId,
  onTileProgress?: (stats: ExportTileStats) => void,
  abortSignal?: AbortSignal,
  /** Sens de choix du niveau de zoom : -1 = plus fin (défaut), 0 = le plus proche, 1 = plus grossier. */
  zDirection: -1 | 0 | 1 = -1,
): TileLayer<XYZ> {
  const stats: ExportTileStats = { requested: 0, settled: 0, failed: 0 };
  const cfg = BASEMAP_CONFIGS[basemapId];

  const source = new XYZ({
    url: cfg.url,
    crossOrigin: 'anonymous',
    maxZoom: cfg.maxZoom,
    cacheSize: 4096,
    transition: 0,
    zDirection,
    tileLoadFunction: (tile, src) => {
      const imgTile = tile as ImageTile;
      const img = imgTile.getImage() as HTMLImageElement;
      img.crossOrigin = 'anonymous';

      void (async () => {
        for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
          if (abortSignal?.aborted) {
            imgTile.setState(TileState.ERROR);
            return;
          }

          const attemptCtrl = new AbortController();
          const onParentAbort = () => attemptCtrl.abort();
          abortSignal?.addEventListener('abort', onParentAbort, { once: true });
          const timeoutId = window.setTimeout(() => attemptCtrl.abort(), TILE_TIMEOUT_MS);

          try {
            const sep = src.includes('?') ? '&' : '?';
            const fetchUrl = attempt === 0 ? src : `${src}${sep}_retry=${attempt}`;
            const res = await fetch(fetchUrl, {
              mode: 'cors',
              signal: attemptCtrl.signal,
            });

            if (res.ok) {
              const blob = await res.blob();
              if (abortSignal?.aborted) {
                imgTile.setState(TileState.ERROR);
                return;
              }
              const objectUrl = URL.createObjectURL(blob);
              const revoke = () => URL.revokeObjectURL(objectUrl);
              img.addEventListener('load', revoke, { once: true });
              img.addEventListener('error', revoke, { once: true });
              img.src = objectUrl;
              return;
            }

            // Une tuile légitimement absente (400/404) ne doit pas être relancée : la tuile parente prend le relais
            if (res.status === 404 || res.status === 400) {
              imgTile.setState(TileState.ERROR);
              return;
            }
          } catch {
            if (abortSignal?.aborted) {
              imgTile.setState(TileState.ERROR);
              return;
            }
          } finally {
            window.clearTimeout(timeoutId);
            abortSignal?.removeEventListener('abort', onParentAbort);
          }

          if (attempt < RETRY_DELAYS_MS.length) {
            try {
              await sleepWithAbort(RETRY_DELAYS_MS[attempt], abortSignal);
            } catch {
              imgTile.setState(TileState.ERROR);
              return;
            }
          }
        }

        imgTile.setState(TileState.ERROR);
      })();
    },
  });

  source.on('tileloadstart', () => {
    stats.requested += 1;
    onTileProgress?.({ ...stats });
  });
  source.on('tileloadend', () => {
    stats.settled += 1;
    onTileProgress?.({ ...stats });
  });
  source.on('tileloaderror', () => {
    stats.settled += 1;
    stats.failed += 1;
    onTileProgress?.({ ...stats });
  });

  return new TileLayer({
    preload: 1,
    source,
  });
}
