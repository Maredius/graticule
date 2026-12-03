import TileLayer from 'ol/layer/Tile.js';
import VectorTileLayer from 'ol/layer/VectorTile.js';
import VectorTileSource from 'ol/source/VectorTile.js';
import { applyStyle } from 'ol-mapbox-style';
import type BaseLayer from 'ol/layer/Base.js';
import XYZ from 'ol/source/XYZ.js';
import type ImageTile from 'ol/ImageTile.js';
import TileState from 'ol/TileState.js';
import MVT from 'ol/format/MVT.js';
import { createXYZ } from 'ol/tilegrid.js';
import type OlVectorTile from 'ol/VectorTile.js';
import type FeatureFormat from 'ol/format/Feature.js';
import type { FeatureLike } from 'ol/Feature.js';
import type { LoadFunction } from 'ol/Tile.js';
import type { BasemapId } from '../types.ts';
import { createDtm50StyleFunction } from './dtm50/style.ts';
import { loadDtm50Assets } from './dtm50/pictos.ts';

export const BASEMAP_ATTRIBUTIONS_TEXT: Record<BasemapId, string> = {
  osm: '© Contributeurs OpenStreetMap (ODbL)',
  'ign-plan-vecteur': '© IGN — Géoplateforme (Plan IGN, tuiles vectorielles)',
  dtm50: '© IGN — Géoplateforme (Plan IGN, tuiles vectorielles) ; symbologie simili DTM50',
  'ign-plan': '© IGN — Géoplateforme (Plan IGN v2)',
  'ign-ortho': '© IGN — Géoplateforme (BD ORTHO®)',
};

/** Fonds servis en tuiles images (le Plan IGN vectoriel a son propre circuit, voir plus bas). */
type RasterBasemapId = Exclude<BasemapId, 'ign-plan-vecteur' | 'dtm50'>;

const BASEMAP_CONFIGS: Record<
  RasterBasemapId,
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

/** Style officiel « standard » du Plan IGN en tuiles vectorielles (Géoplateforme). */
export const PLAN_IGN_VECTOR_STYLE_URL =
  'https://data.geopf.fr/annexes/ressources/vectorTiles/styles/PLAN.IGN/standard.json';

const IGN_ATTRIBUTION_HTML =
  '© <a href="https://www.ign.fr/" target="_blank" rel="noopener">IGN — Géoplateforme</a>';

export interface PlanIgnVectorLayer {
  layer: VectorTileLayer;
  /** Résolue quand le style, la source et les pictogrammes sont prêts ; rejetée sinon. */
  ready: Promise<VectorTileSource>;
}

/**
 * Plan IGN en tuiles vectorielles : routes, bâtiments, courbes de niveau et toponymes sont
 * dessinés par le navigateur à la résolution de l'écran ou de l'export. Les textes restent nets
 * quelle que soit la résolution (au contraire des tuiles images, agrandies à l'impression).
 */
export function createPlanIgnVectorLayer(
  options: { visible?: boolean; onRetry?: () => void; onFinalFailure?: () => void } = {},
): PlanIgnVectorLayer {
  const layer = new VectorTileLayer({
    declutter: true,
    visible: options.visible ?? true,
    preload: 0,
  });
  const ready = applyStyle(layer, PLAN_IGN_VECTOR_STYLE_URL).then(() => {
    const source = layer.getSource() as VectorTileSource | null;
    if (!source) throw new Error('Source du Plan IGN vectoriel indisponible.');
    source.setAttributions(IGN_ATTRIBUTION_HTML);
    // Même format que celui créé par ol-mapbox-style (nom de couche dans « mvt:layer »).
    source.setTileLoadFunction(
      retryingVectorTileLoad(
        new MVT({ layerName: 'mvt:layer' }),
        () => options.onRetry?.(),
        options.onFinalFailure,
      ),
    );
    return source;
  });
  // Évite une erreur « promesse non gérée » si personne n'attend la couche (fond non affiché).
  ready.catch((err) => console.warn('[SIG-Graticule] Plan IGN vectoriel :', err));
  return { layer, ready };
}

/** Plan IGN vectoriel pour l'export : progression des tuiles suivie comme pour les fonds images. */
export function createExportPlanIgnVectorLayer(
  onTileProgress?: (stats: ExportTileStats) => void,
): PlanIgnVectorLayer {
  const stats: ExportTileStats = { requested: 0, settled: 0, failed: 0 };
  const vector = createPlanIgnVectorLayer({
    visible: true,
    onRetry: () => onTileProgress?.({ ...stats }),
    onFinalFailure: () => {
      stats.failed += 1;
    },
  });
  const ready = vector.ready.then((source) => {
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
    return source;
  });
  return { layer: vector.layer, ready };
}

const VECTOR_TILE_TIMEOUT_MS = 10000;
const VECTOR_TILE_RETRY_DELAYS_MS = [500, 1500, 3000];

/**
 * Chargement des tuiles vectorielles avec relances : délai de 10 s par essai, puis nouveaux
 * essais après 0,5, 1,5 et 3 s sur erreur réseau, 429 ou 5xx. Une tuile absente (204, 404)
 * est une tuile vide, pas une erreur. `onRetry` signale chaque relance (l'export y voit une
 * activité et n'abandonne pas l'attente du bloc).
 */
export function retryingVectorTileLoad(
  format: FeatureFormat<FeatureLike>,
  onRetry?: () => void,
  /**
   * Export : une tuile définitivement en échec devient une tuile vide (zone blanche) au lieu
   * d'une erreur. OpenLayers comble sinon le trou avec une tuile d'un autre niveau, dessinée à
   * une autre résolution (traits épaissis, détails manquants).
   */
  onFinalFailure?: () => void,
): LoadFunction {
  return (tile, url) => {
    const vt = tile as OlVectorTile<FeatureLike>;
    vt.setLoader((extent, _resolution, projection) => {
      void (async () => {
        for (let attempt = 0; attempt <= VECTOR_TILE_RETRY_DELAYS_MS.length; attempt++) {
          const ctrl = new AbortController();
          const timer = window.setTimeout(() => ctrl.abort(), VECTOR_TILE_TIMEOUT_MS);
          try {
            const res = await fetch(url, { mode: 'cors', signal: ctrl.signal });
            if (res.ok || res.status === 204 || res.status === 404) {
              const buf = res.status === 404 || res.status === 204 ? new ArrayBuffer(0) : await res.arrayBuffer();
              const features = buf.byteLength
                ? (format.readFeatures(buf, { extent, featureProjection: projection }) as FeatureLike[])
                : [];
              vt.setFeatures(features);
              return;
            }
            if (res.status !== 429 && res.status < 500) break;
          } catch {
            // Erreur réseau ou délai dépassé : nouvel essai.
          } finally {
            window.clearTimeout(timer);
          }
          if (attempt < VECTOR_TILE_RETRY_DELAYS_MS.length) {
            onRetry?.();
            await new Promise((resolve) => window.setTimeout(resolve, VECTOR_TILE_RETRY_DELAYS_MS[attempt]));
          }
        }
        if (onFinalFailure) {
          onFinalFailure();
          vt.setFeatures([]);
        } else {
          vt.onError();
        }
      })();
    });
  };
}

/** Tuiles vectorielles du Plan IGN (Géoplateforme), données brutes sans style. */
export const PLAN_IGN_TILES_URL = 'https://data.geopf.fr/tms/1.0.0/PLAN.IGN/{z}/{x}/{y}.pbf';

export interface Dtm50LayerOptions {
  visible?: boolean;
  /** Rapport de pixels du rendu (défaut : celui de l'écran). */
  pixelRatio?: () => number;
  /**
   * Dénominateur d'échelle pour une résolution de vue (pixel normalisé de 0,28 mm). Défaut :
   * Web Mercator à 46,5° N ; la carte principale et l'export fournissent le leur.
   */
  scaleDenominator?: (resolution: number) => number;
  /** Effet loupe au-delà du 1:50 000 (carte principale) ; sans loupe, taille papier (export). */
  loupe?: boolean;
  onTileProgress?: (stats: ExportTileStats) => void;
}

/** Dénominateur d'échelle d'une résolution exprimée en mètres au sol par pixel normalisé. */
export function scaleFromGroundResolution(groundMetersPerPx: number): number {
  return groundMetersPerPx / 0.00028;
}

/**
 * Fond « simili DTM50 » : tuiles vectorielles du Plan IGN dessinées avec la symbologie du
 * catalogue de représentation DTM50 (DGIWG 252-2), voir `dtm50/style.ts`.
 *
 * Les tuiles sont déclarées en 256 px (au lieu de 512) : la source charge ainsi le niveau
 * immédiatement plus détaillé, celui qui porte bâtiments, chemins et toponymes complets au
 * 1:50 000, sans changer la taille des symboles (fixée en millimètres papier par le style).
 */
export function createDtm50Layer(options: Dtm50LayerOptions = {}): VectorTileLayer {
  const scaleDenominator =
    options.scaleDenominator ??
    ((resolution: number) => scaleFromGroundResolution(resolution * Math.cos((46.5 * Math.PI) / 180)));
  const pixelRatio = options.pixelRatio ?? (() => (typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1));
  const format = new MVT();
  const stats: ExportTileStats = { requested: 0, settled: 0, failed: 0 };
  const report = () => options.onTileProgress?.({ ...stats });
  const source = new VectorTileSource({
    format,
    url: PLAN_IGN_TILES_URL,
    tileGrid: createXYZ({ maxZoom: 18, tileSize: 256 }),
    attributions: IGN_ATTRIBUTION_HTML,
    zDirection: 0,
    transition: 0,
    tileLoadFunction: retryingVectorTileLoad(
      format,
      report,
      options.onTileProgress
        ? () => {
            stats.failed += 1;
          }
        : undefined,
    ),
  });
  if (options.onTileProgress) {
    source.on('tileloadstart', () => {
      stats.requested += 1;
      report();
    });
    source.on('tileloadend', () => {
      stats.settled += 1;
      report();
    });
    source.on('tileloaderror', () => {
      stats.settled += 1;
      stats.failed += 1;
      report();
    });
  }
  const layer = new VectorTileLayer({
    source,
    declutter: true,
    background: '#ffffff',
    visible: options.visible ?? true,
    preload: 0,
    renderBuffer: 120,
    style: createDtm50StyleFunction({
      pixelRatio,
      scaleDenominator,
      loupe: options.loupe,
    }),
  });
  // Tuiles de motifs du catalogue : redessin une fois chargées.
  void loadDtm50Assets().then(() => layer.changed());
  return layer;
}

/** Résolue quand le Plan IGN vectoriel de la carte principale est prêt (rejetée sinon). */
export let mainPlanIgnVectorReady: Promise<unknown> = Promise.resolve();

export function createBasemaps(
  options: { dtm50Scale?: (resolution: number) => number } = {},
): Record<BasemapId, BaseLayer> {
  const planVector = createPlanIgnVectorLayer({ visible: true });
  mainPlanIgnVectorReady = planVector.ready;
  return {
    'ign-plan-vecteur': planVector.layer,
    dtm50: createDtm50Layer({ visible: false, scaleDenominator: options.dtm50Scale, loupe: true }),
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
      visible: false,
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
  basemapId: RasterBasemapId,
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
