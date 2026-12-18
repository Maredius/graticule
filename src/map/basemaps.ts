import type { Extent } from 'ol/extent.js';
import VectorTileLayer from 'ol/layer/VectorTile.js';
import VectorTileSource from 'ol/source/VectorTile.js';
import type BaseLayer from 'ol/layer/Base.js';
import MVT from 'ol/format/MVT.js';
import { createXYZ } from 'ol/tilegrid.js';
import type OlVectorTile from 'ol/VectorTile.js';
import type FeatureFormat from 'ol/format/Feature.js';
import type { FeatureLike } from 'ol/Feature.js';
import type { LoadFunction } from 'ol/Tile.js';
import { reprojectTileFeatures, type TargetProjection } from './dtm50/tile-projection.ts';
import { readPlanIgnTile, type PlanIgnArchive } from './dtm50/plan-ign-tiles.ts';
import { createDtm50StyleFunction, type Dtm50StyleOptions, type Dtm50StyleRole } from './dtm50/style.ts';
import { loadDtm50Assets } from './dtm50/pictos.ts';
import { BDTOPO_EXTRA_MAX_SCALE, createBdtopoSources, createBdtopoStyleFunction } from './dtm50/bdtopo.ts';
import { annotateBridges, annotateBuildings, annotateStreets, annotateTownZones } from './dtm50/buildings.ts';
import { loadSiaObstacles, markSiaDuplicates, siaAttribution, siaObstacleFeatures } from './dtm50/obstacles.ts';
import { annotatePopulationRanks, loadCommunePopulations, TOWN_TYPOS } from './dtm50/communes.ts';
import { createObstacleStyleFunction } from './dtm50/obstacles-style.ts';
import { CROPS_MAX_SCALE, createCropSource, createCropStyleFunction } from './dtm50/crops.ts';
import { HEDGES_MAX_SCALE, createHedgeSource, createHedgeStyleFunction } from './dtm50/hedges.ts';
import { POWER_DISTRIBUTION_MAX_SCALE, createPowerDistributionStyleFunction } from './dtm50/power-lines.ts';
import { BUA_MASKED_CLASS, maskBuiltUpAreas } from './dtm50/bua-mask.ts';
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

/** Sources du fond DTM50 (toutes souveraines : IGN, ASP, SIA, INSEE). */
export const DTM50_CREDITS =
  '© IGN — Géoplateforme (Plan IGN, tuiles vectorielles ; RPG, ASP ; BD HAIE) ; symbologie DTM50';

/** Mention des sources. La licence du SIA impose de citer le service et la date des obstacles. */
export function basemapCredits(): string {
  const sia = siaAttribution();
  return sia ? `${DTM50_CREDITS} ; ${sia}` : DTM50_CREDITS;
}

const IGN_ATTRIBUTION_HTML =
  '© <a href="https://www.ign.fr/" target="_blank" rel="noopener">IGN — Géoplateforme</a>';

const VECTOR_TILE_TIMEOUT_MS = 10000;
const VECTOR_TILE_RETRY_DELAYS_MS = [500, 1500, 3000];

/**
 * Délai d'abandon d'une requête qui ne compte que le temps où la page était disponible. Pendant
 * le dessin des tuiles, la page peut rester occupée plusieurs secondes : une minuterie simple
 * expirait alors avant que la réponse, déjà arrivée, ait pu être lue, et la tuile était jetée
 * puis redemandée (trois fois de suite au premier affichage, mesuré sur app.graticule.fr).
 * Ici, une seconde où la page a pris plus d'une demi-seconde de retard ne compte pas.
 */
function patientTimeout(ctrl: AbortController, ms: number): () => void {
  const step = 1000;
  let waited = 0;
  let last = performance.now();
  const timer = window.setInterval(() => {
    const now = performance.now();
    if (now - last < step + 500) waited += now - last;
    last = now;
    if (waited >= ms) {
      window.clearInterval(timer);
      ctrl.abort();
    }
  }, step);
  return () => window.clearInterval(timer);
}

/**
 * Chargement des tuiles vectorielles avec relances : délai de 10 s par essai (temps où la page
 * était disponible, voir `patientTimeout`), puis nouveaux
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
  /** Projection de la vue : objets reprojetés une fois au chargement (voir `tile-projection.ts`). */
  targetProjection?: TargetProjection,
  /** Copie du Plan IGN servie avec le site, lue d'abord (voir `dtm50/plan-ign-tiles.ts`). */
  archive?: PlanIgnArchive,
): LoadFunction {
  return (tile, url) => {
    const vt = tile as OlVectorTile<FeatureLike>;
    vt.setLoader((extent, _resolution, projection) => {
      void (async () => {
        if (archive) {
          const [z, x, y] = vt.tileCoord;
          const buf = await readPlanIgnTile(archive, z, x, y);
          if (buf) {
            const features = format.readFeatures(buf, { extent, featureProjection: projection }) as FeatureLike[];
            await postProcess?.(features, projection, extent);
            vt.setFeatures(reprojectTileFeatures(vt, features, projection, targetProjection));
            return;
          }
        }
        for (let attempt = 0; attempt <= VECTOR_TILE_RETRY_DELAYS_MS.length; attempt++) {
          const ctrl = new AbortController();
          const stopTimer = patientTimeout(ctrl, VECTOR_TILE_TIMEOUT_MS);
          try {
            const res = await fetch(url, { mode: 'cors', signal: ctrl.signal });
            if (res.ok || res.status === 204 || res.status === 404) {
              const buf = res.status === 404 || res.status === 204 ? new ArrayBuffer(0) : await res.arrayBuffer();
              const features = buf.byteLength
                ? (format.readFeatures(buf, { extent, featureProjection: projection }) as FeatureLike[])
                : [];
              await postProcess?.(features, projection, extent);
              vt.setFeatures(reprojectTileFeatures(vt, features, projection, targetProjection));
              return;
            }
            if (res.status !== 429 && res.status < 500) break;
          } catch {
            // Erreur réseau ou délai dépassé : nouvel essai.
          } finally {
            stopTimer();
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
  /**
   * Projection de la vue qui dessine le fond. Les tuiles y sont reprojetées une seule fois, au
   * chargement, au lieu d'une fois par couche et par image (voir `dtm50/tile-projection.ts`).
   */
  viewProjection?: TargetProjection;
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
  viewProjection?: TargetProjection;
  archive?: PlanIgnArchive;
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
      spec.viewProjection,
      spec.archive,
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
  let htaStats: ExportTileStats = { requested: 0, settled: 0, failed: 0 };
  let bdtopoStats: ExportTileStats = { requested: 0, settled: 0, failed: 0 };
  const report = () =>
    options.onTileProgress?.({
      requested: mainStats.requested + buildingStats.requested + cropStats.requested + hedgeStats.requested + htaStats.requested + bdtopoStats.requested,
      settled: mainStats.settled + buildingStats.settled + cropStats.settled + hedgeStats.settled + htaStats.settled + bdtopoStats.settled,
      failed: mainStats.failed + buildingStats.failed + cropStats.failed + hedgeStats.failed + htaStats.failed + bdtopoStats.failed,
    });

  const mainSource = createDtm50Source({
    tileSize: 256,
    format: new MVT(),
    stats: mainStats,
    report,
    exportMode,
    sourceResolutionFactor: options.sourceResolutionFactor,
    viewProjection: options.viewProjection,
    archive: 'plan-ign',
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
    viewProjection: options.viewProjection,
    archive: 'plan-ign-bati',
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
      buildingsBelow: role === 'mainSurfaces' || role === 'mainBelow' || role === 'mainAbove' ? buildingsActive : undefined,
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
  // HAIE (voir `dtm50/hedges.ts`) au-dessus des bois, sous l'eau ; haies et lignes HTA sont effacées des zones bâties (SPO_052), les haies aussi des routes et chemins (SPO_025, SPO_055).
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
    className?: string,
  ): [VectorTileLayer, VectorLayer<VectorSource<Feature<Geometry>>>] => {
    const maxResolution = (maxScale / scaleDenominator(1)) * 1.0001;
    const tiles = new VectorTileLayer({
      source: createAgriTileSource(name, {
        sourceResolutionFactor: options.sourceResolutionFactor,
        onProgress,
        viewProjection: options.viewProjection,
      }),
      className,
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
      className,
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
  const [hedgeTiles, hedgeWfs] = agriLayers(
    'haies',
    HEDGES_MAX_SCALE,
    hedgeStyle,
    () => createHedgeSource(onHedgeProgress),
    onHedgeProgress,
    undefined,
    BUA_MASKED_CLASS,
  );
  // Lignes électriques HTA (voir `dtm50/power-lines.ts`) : tuiles PMTiles seules, sans repli.
  // Au-dessus des surfaces (végétation, eau) et des bâtiments, sous les routes.
  const htaTiles = new VectorTileLayer({
    source: createAgriTileSource('hta', {
      sourceResolutionFactor: options.sourceResolutionFactor,
      viewProjection: options.viewProjection,
      onProgress: exportMode
        ? (stats: ExportTileStats) => {
            htaStats = { ...stats };
            report();
          }
        : undefined,
    }),
    className: BUA_MASKED_CLASS,
    declutter: true,
    maxResolution: (POWER_DISTRIBUTION_MAX_SCALE / scaleDenominator(1)) * 1.0001,
    preload: 0,
    renderBuffer: 60,
    visible: false,
    style: createPowerDistributionStyleFunction(styleOptions),
  });
  const htaKnown = agriTilesKnown('hta');
  if (htaKnown !== undefined) htaTiles.setVisible(htaKnown);
  else void probeAgriTiles('hta').then((ok) => htaTiles.setVisible(ok));
  // Objets rares de la BD TOPO absents des tuiles (héliports, piscicultures, conduites forcées,
  // grottes…), lus sur le WFS à l'emprise de la vue (voir `dtm50/bdtopo.ts`).
  const bdtopoStyle = createBdtopoStyleFunction(styleOptions);
  const bdtopoLayers = createBdtopoSources(
    exportMode
      ? (stats) => {
          bdtopoStats = { ...stats };
          report();
        }
      : undefined,
  ).map(
    (source) =>
      new VectorLayer<VectorSource<Feature<Geometry>>>({
        source,
        declutter: true,
        maxResolution: (BDTOPO_EXTRA_MAX_SCALE / scaleDenominator(1)) * 1.0001,
        renderBuffer: 60,
        updateWhileInteracting: false,
        style: bdtopoStyle,
      }),
  );
  // Zones bâties (dessinées par l'une ou l'autre couche selon l'échelle) : haies et lignes HTA
  // y sont supprimées (SPO_052, voir `dtm50/bua-mask.ts`).
  const zonesLayer = buildingsLayer('zones', (resolution) => (cropsActive(resolution) ? '' : '#ffffff'));
  const surfacesLayer = mainLayer('mainSurfaces', (resolution) => (buildingsActive(resolution) ? '' : '#ffffff'));
  maskBuiltUpAreas([hedgeTiles, hedgeWfs], { sources: () => [zonesLayer, surfacesLayer], transport: styleOptions });
  // Lignes aériennes : pas masquées par les routes (SPO_025 exclut les objets aériens).
  maskBuiltUpAreas([htaTiles], { sources: () => [zonesLayer, surfacesLayer] });
  const layers = [
    cropTiles,
    cropWfs,
    // Fond blanc porté par la zone bâtie quand les bâtiments détaillés sont affichés (par les
    // cultures, en dessous, quand elles le sont).
    zonesLayer,
    surfacesLayer,
    // Haies au-dessus des bois et des sols du Plan IGN, sous l'eau, les courbes et le reste.
    hedgeTiles,
    hedgeWfs,
    mainLayer('mainBelow'),
    buildingsLayer('buildings'),
    htaTiles,
    ...bdtopoLayers,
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

/** Fond DTM50 de la carte principale (seuils de symbologie calés sur l'échelle de la vue). */
export function createMainDtm50Basemap(
  options: {
    scaleDenominator?: (resolution: number) => number;
    sourceResolutionFactor?: () => number;
    viewProjection?: TargetProjection;
  } = {},
): LayerGroup {
  return createDtm50Basemap({
    visible: true,
    scaleDenominator: options.scaleDenominator,
    sourceResolutionFactor: options.sourceResolutionFactor,
    viewProjection: options.viewProjection,
    loupe: true,
  });
}

export interface ExportTileStats {
  requested: number;
  settled: number;
  failed: number;
}
