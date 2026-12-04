import TileLayer from 'ol/layer/Tile.js';
import type { Extent } from 'ol/extent.js';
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
import { createDtm50StyleFunction, type Dtm50StyleOptions, type Dtm50StyleRole } from './dtm50/style.ts';
import { loadDtm50Assets } from './dtm50/pictos.ts';
import { annotateBridges, annotateBuildings, annotateStreets, annotateTownZones } from './dtm50/buildings.ts';
import { loadSiaObstacles, markSiaDuplicates, siaAttribution, siaObstacleFeatures } from './dtm50/obstacles.ts';
import { annotatePopulationRanks, loadCommunePopulations, TOWN_TYPOS } from './dtm50/communes.ts';
import { createObstacleStyleFunction } from './dtm50/obstacles-style.ts';
import { CROPS_MAX_SCALE, createCropSource, createCropStyleFunction } from './dtm50/crops.ts';
import { HEDGES_MAX_SCALE, createHedgeSource, createHedgeStyleFunction } from './dtm50/hedges.ts';
import { agriTilesKnown, createAgriTileSource, probeAgriTiles, type AgriTileset } from './dtm50/agri-tiles.ts';
import type { StyleFunction } from 'ol/style/Style.js';
import LayerGroup from 'ol/layer/Group.js';
import VectorLayer from 'ol/layer/Vector.js';
import VectorSource from 'ol/source/Vector.js';
import { all as allStrategy } from 'ol/loadingstrategy.js';
import type Feature from 'ol/Feature.js';
import type Point from 'ol/geom/Point.js';
import type Geometry from 'ol/geom/Geometry.js';
import type Projection from 'ol/proj/Projection.js';

export const BASEMAP_ATTRIBUTIONS_TEXT: Record<BasemapId, string> = {
  osm: '© Contributeurs OpenStreetMap (ODbL)',
  'ign-plan-vecteur': '© IGN — Géoplateforme (Plan IGN, tuiles vectorielles)',
  dtm50: '© IGN — Géoplateforme (Plan IGN, tuiles vectorielles ; RPG, ASP ; BD HAIE) ; symbologie simili DTM50',
  'ign-plan': '© IGN — Géoplateforme (Plan IGN v2)',
  'ign-ortho': '© IGN — Géoplateforme (BD ORTHO®)',
};

/**
 * Mention des sources d'un fond. Pour le simili DTM50, la licence du SIA impose de citer le
 * service et la date de mise à jour des obstacles utilisés.
 */
export function basemapCredits(id: BasemapId): string {
  const base = BASEMAP_ATTRIBUTIONS_TEXT[id];
  if (id !== 'dtm50') return base;
  const sia = siaAttribution();
  return sia ? `${base} ; ${sia}` : base;
}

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
  /** Traitement des objets d'une tuile décodée, avant affichage (éventuellement différé). */
  postProcess?: (features: FeatureLike[], projection: Projection, extent: Extent) => void | Promise<void>,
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
              await postProcess?.(features, projection, extent);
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
  /**
   * Mètres de la projection de la vue par unité Web Mercator au centre (1 en Web Mercator,
   * cos(latitude) en UTM). OpenLayers compare sinon une résolution UTM à celles de la grille
   * Web Mercator et charge un niveau trop détaillé (et trop lourd) en zone UTM.
   */
  sourceResolutionFactor?: () => number;
  /** Effet loupe au-delà du 1:50 000 (carte principale) ; sans loupe, taille papier (export). */
  loupe?: boolean;
  onTileProgress?: (stats: ExportTileStats) => void;
}

/** Dénominateur d'échelle d'une résolution exprimée en mètres au sol par pixel normalisé. */
export function scaleFromGroundResolution(groundMetersPerPx: number): number {
  return groundMetersPerPx / 0.00028;
}

/** En dessous de cette échelle, les bâtiments viennent du niveau de tuiles plus détaillé. */
export const DTM50_BUILDINGS_MAX_SCALE = 150_000;

interface Dtm50SourceSpec {
  tileSize: number;
  sourceResolutionFactor?: () => number;
  format: MVT;
  stats: ExportTileStats;
  report: () => void;
  exportMode: boolean;
  postProcess?: (features: FeatureLike[], projection: Projection, extent: Extent) => void | Promise<void>;
}

function createDtm50Source(spec: Dtm50SourceSpec): VectorTileSource {
  const { stats, report } = spec;
  const source = new VectorTileSource({
    format: spec.format,
    url: PLAN_IGN_TILES_URL,
    tileGrid: createXYZ({ maxZoom: 18, tileSize: spec.tileSize }),
    attributions: IGN_ATTRIBUTION_HTML,
    // Niveau le plus proche (en échelle logarithmique) de la résolution ramenée en Web Mercator.
    zDirection: (target: number, high: number, low: number) => {
      const t = target / (spec.sourceResolutionFactor?.() ?? 1);
      return t > Math.sqrt(high * low) ? 1 : -1;
    },
    transition: 0,
    tileLoadFunction: retryingVectorTileLoad(
      spec.format,
      report,
      spec.exportMode
        ? () => {
            stats.failed += 1;
          }
        : undefined,
      spec.postProcess,
    ),
  });
  if (spec.exportMode) {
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
  return source;
}

/**
 * Fond « simili DTM50 » : tuiles vectorielles du Plan IGN dessinées avec la symbologie du
 * catalogue de représentation DTM50 (DGIWG 252-2), voir `dtm50/style.ts`. Deux couches :
 *
 * - la carte (toutes les couches IGN sauf les bâtiments) : tuiles déclarées en 256 px au lieu
 *   de 512, pour charger au 1:50 000 le niveau qui porte chemins et toponymes complets, sans
 *   changer la taille des symboles (fixée en millimètres papier par le style) ;
 * - en dessous du 1:150 000, les bâtiments et la zone bâtie, lus seuls (128 px) dans le niveau
 *   suivant, le seul qui contienne maisons, fermes, églises et châteaux d'eau, puis
 *   sélectionnés selon les règles du catalogue (voir `dtm50/buildings.ts`). Placée sous la
 *   carte, cette couche laisse routes et écritures passer par-dessus les bâtiments.
 */
export function createDtm50Basemap(options: Dtm50LayerOptions = {}): LayerGroup {
  const scaleDenominator =
    options.scaleDenominator ??
    ((resolution: number) => scaleFromGroundResolution(resolution * Math.cos((46.5 * Math.PI) / 180)));
  const pixelRatio = options.pixelRatio ?? (() => (typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1));
  const exportMode = Boolean(options.onTileProgress);
  // Résolution limite des bâtiments détaillés (l'échelle est proportionnelle à la résolution).
  const buildingsMaxResolution = DTM50_BUILDINGS_MAX_SCALE / scaleDenominator(1);
  const buildingsActive = (resolution: number) => resolution <= buildingsMaxResolution;

  const cropsMaxResolution = CROPS_MAX_SCALE / scaleDenominator(1);
  const cropsActive = (resolution: number) => resolution <= cropsMaxResolution;

  const mainStats: ExportTileStats = { requested: 0, settled: 0, failed: 0 };
  const buildingStats: ExportTileStats = { requested: 0, settled: 0, failed: 0 };
  let cropStats: ExportTileStats = { requested: 0, settled: 0, failed: 0 };
  let hedgeStats: ExportTileStats = { requested: 0, settled: 0, failed: 0 };
  const report = () =>
    options.onTileProgress?.({
      requested: mainStats.requested + buildingStats.requested + cropStats.requested + hedgeStats.requested,
      settled: mainStats.settled + buildingStats.settled + cropStats.settled + hedgeStats.settled,
      failed: mainStats.failed + buildingStats.failed + cropStats.failed + hedgeStats.failed,
    });

  const mainSource = createDtm50Source({
    tileSize: 256,
    format: new MVT(),
    stats: mainStats,
    report,
    exportMode,
    sourceResolutionFactor: options.sourceResolutionFactor,
    // Les doublons Plan IGN / obstacles du SIA se repèrent au chargement : la liste du SIA doit
    // donc être là avant la première tuile.
    postProcess: async (features, projection, extent) => {
      annotateBridges(features);
      annotateStreets(features);
      annotateTownZones(features, (rf) => TOWN_TYPOS.has(String(rf.get('txt_typo') ?? '')), extent);
      await Promise.all([loadSiaObstacles(), loadCommunePopulations()]);
      markSiaDuplicates(features, projection);
      annotatePopulationRanks(features, projection);
    },
  });
  const buildingsSource = createDtm50Source({
    tileSize: 128,
    sourceResolutionFactor: options.sourceResolutionFactor,
    format: new MVT({ layers: ['bati_surf', 'bati_zone_surf'] }),
    stats: buildingStats,
    report,
    exportMode,
    postProcess: async (features, projection) => {
      annotateBuildings(features);
      await loadSiaObstacles();
      markSiaDuplicates(features, projection);
    },
  });
  const style = (role: Dtm50StyleRole) =>
    createDtm50StyleFunction({
      pixelRatio,
      scaleDenominator,
      loupe: options.loupe,
      role,
      buildingsBelow: role === 'mainBelow' || role === 'mainAbove' ? buildingsActive : undefined,
    });
  const buildingsLayer = (role: Dtm50StyleRole, background?: string | ((resolution: number) => string)) =>
    new VectorTileLayer({
      source: buildingsSource,
      declutter: true,
      background,
      maxResolution: buildingsMaxResolution * 1.0001,
      preload: 0,
      renderBuffer: 60,
      style: style(role),
    });
  const mainLayer = (role: Dtm50StyleRole, background?: (resolution: number) => string) =>
    new VectorTileLayer({
      source: mainSource,
      declutter: true,
      background,
      preload: 0,
      renderBuffer: 120,
      style: style(role),
    });
  // Ordre du catalogue, les deux niveaux de tuiles mêlés (chaque couche se dessine en entier
  // avant la suivante) : zone bâtie, surfaces (végétation, eau…), bâtiments, réseaux et
  // écritures, puis pictogrammes des bâtiments (croix des églises…) par-dessus les routes.
  // Cultures du RPG (voir `dtm50/crops.ts`), sous tout le reste du fond, et haies de la BD
  // HAIE (voir `dtm50/hedges.ts`) au-dessus, sous la zone bâtie (SPO_052), les forêts et l'eau.
  // Chacune a deux sources : les tuiles PMTiles servies avec le site (voir `dtm50/agri-tiles.ts`)
  // et, à défaut, le WFS de la Géoplateforme. Une seule des deux couches est visible.
  const styleOptions = { pixelRatio, scaleDenominator, loupe: options.loupe };
  const cropStyle = createCropStyleFunction(styleOptions);
  const hedgeStyle = createHedgeStyleFunction(styleOptions);
  const onCropProgress = exportMode
    ? (stats: ExportTileStats) => {
        cropStats = { ...stats };
        report();
      }
    : undefined;
  const onHedgeProgress = exportMode
    ? (stats: ExportTileStats) => {
        hedgeStats = { ...stats };
        report();
      }
    : undefined;
  const agriLayers = (
    name: AgriTileset,
    maxScale: number,
    style: StyleFunction,
    wfsSource: () => VectorSource<Feature<Geometry>>,
    onProgress: ((stats: ExportTileStats) => void) | undefined,
    background?: string,
  ): [VectorTileLayer, VectorLayer<VectorSource<Feature<Geometry>>>] => {
    const maxResolution = (maxScale / scaleDenominator(1)) * 1.0001;
    const tiles = new VectorTileLayer({
      source: createAgriTileSource(name, { sourceResolutionFactor: options.sourceResolutionFactor, onProgress }),
      declutter: true,
      background,
      maxResolution,
      preload: 0,
      renderBuffer: 60,
      visible: false,
      style,
    });
    const wfs = new VectorLayer<VectorSource<Feature<Geometry>>>({
      // Source créée au premier affichage : rien n'est demandé au WFS quand les tuiles servent.
      declutter: true,
      background,
      maxResolution,
      renderBuffer: 60,
      updateWhileInteracting: false,
      visible: false,
      style,
    });
    const choose = (useTiles: boolean) => {
      if (!useTiles && !wfs.getSource()) wfs.setSource(wfsSource());
      tiles.setVisible(useTiles);
      wfs.setVisible(!useTiles);
    };
    const known = agriTilesKnown(name);
    if (known !== undefined) choose(known);
    else void probeAgriTiles(name).then(choose);
    return [tiles, wfs];
  };
  const [cropTiles, cropWfs] = agriLayers(
    'rpg',
    CROPS_MAX_SCALE,
    cropStyle,
    () => createCropSource(onCropProgress),
    onCropProgress,
    '#ffffff',
  );
  const [hedgeTiles, hedgeWfs] = agriLayers('haies', HEDGES_MAX_SCALE, hedgeStyle, () => createHedgeSource(onHedgeProgress), onHedgeProgress);
  const layers = [
    cropTiles,
    cropWfs,
    hedgeTiles,
    hedgeWfs,
    // Fond blanc porté par la zone bâtie quand les bâtiments détaillés sont affichés (par les
    // cultures, en dessous, quand elles le sont).
    buildingsLayer('zones', (resolution) => (cropsActive(resolution) ? '' : '#ffffff')),
    mainLayer('mainBelow', (resolution) => (buildingsActive(resolution) ? '' : '#ffffff')),
    buildingsLayer('buildings'),
    mainLayer('mainAbove'),
    buildingsLayer('buildingSymbols'),
    createSiaObstacleLayer({ pixelRatio, scaleDenominator, loupe: options.loupe }),
    // Noms des villes et villages en dernier : prioritaires sur tout le reste au dégroupage
    // (catalogue § 3.1.4 et § 3.5), voir le rôle `townLabels`.
    mainLayer('townLabels'),
  ];
  layers.forEach((l) => {
    const source = l.getSource();
    if (source === mainSource) l.set(DTM50_SOURCE_KIND, 'main');
    else if (source === buildingsSource) l.set(DTM50_SOURCE_KIND, 'buildings');
  });
  const group = new LayerGroup({ layers, visible: options.visible ?? true });
  // Tuiles de motifs du catalogue : redessin une fois chargées.
  void loadDtm50Assets().then(() => refreshDtm50Basemap(group));
  return group;
}

/**
 * Obstacles à la navigation aérienne du SIA (catalogue DTM50, § 2.2.2), au-dessus de tout le
 * reste du fond. Liste chargée une fois, puis convertie dans la projection de la vue.
 */
function createSiaObstacleLayer(
  styleOptions: Pick<Dtm50StyleOptions, 'pixelRatio' | 'scaleDenominator' | 'loupe'>,
): VectorLayer<VectorSource<Feature<Point>>> {
  const source: VectorSource<Feature<Point>> = new VectorSource({
    strategy: allStrategy,
    loader: (_extent, _resolution, projection, success) => {
      void loadSiaObstacles().then(() => {
        source.addFeatures(siaObstacleFeatures(projection));
        success?.(source.getFeatures());
      });
    },
  });
  return new VectorLayer({
    source,
    declutter: true,
    renderBuffer: 120,
    style: createObstacleStyleFunction(styleOptions, () => source.getFeatures()),
  });
}

/** Propriété des couches du fond DTM50 : niveau de tuiles lu (`main` ou `buildings`). */
export const DTM50_SOURCE_KIND = 'dtm50SourceKind';

/** Couche du fond DTM50 lisant les tuiles principales (pour la grille de tuiles de l'export). */
export function dtm50MainLayer(group: LayerGroup): VectorTileLayer {
  const layer = group
    .getLayers()
    .getArray()
    .find((l) => l.get(DTM50_SOURCE_KIND) === 'main');
  return layer as VectorTileLayer;
}

/** Redessine les couches du fond DTM50 (après chargement des polices ou des motifs). */
export function refreshDtm50Basemap(group: BaseLayer): void {
  if (group instanceof LayerGroup) group.getLayers().forEach((l) => l.changed());
  else group.changed();
}

/** Résolue quand le Plan IGN vectoriel de la carte principale est prêt (rejetée sinon). */
export let mainPlanIgnVectorReady: Promise<unknown> = Promise.resolve();

export function createBasemaps(
  options: { dtm50Scale?: (resolution: number) => number; dtm50SourceFactor?: () => number } = {},
): Record<BasemapId, BaseLayer> {
  const planVector = createPlanIgnVectorLayer({ visible: true });
  mainPlanIgnVectorReady = planVector.ready;
  return {
    'ign-plan-vecteur': planVector.layer,
    dtm50: createDtm50Basemap({
      visible: false,
      scaleDenominator: options.dtm50Scale,
      sourceResolutionFactor: options.dtm50SourceFactor,
      loupe: true,
    }),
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
