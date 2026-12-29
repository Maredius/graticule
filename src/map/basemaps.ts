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
import type { TileCoord } from 'ol/tilecoord.js';
import type RenderFeature from 'ol/render/Feature.js';
import { reprojectTileFeatures, type TargetProjection } from './dtm50/tile-projection.ts';
import { readPlanIgnTile, type PlanIgnArchive } from './dtm50/plan-ign-tiles.ts';
import { loadVectorTile } from './tile-loader.ts';
import {
  createDtm50StyleFunction,
  localityLabelSize,
  waterNameSize,
  type Dtm50StyleOptions,
  type Dtm50StyleRole,
  splitStyleFunction,
} from './dtm50/style.ts';
import { prepareTidalWater } from './dtm50/tidal.ts';
import { orientWaterPoints, markWaterPoints, placeLocalityLabels, placeWaterNames, thinLocalityNames, thinSpotHeights } from './dtm50/labels.ts';
import { loadDtm50Assets } from './dtm50/pictos.ts';
import { BDTOPO_EXTRA_MAX_SCALE, BDTOPO_QUERY_COUNT, createBdtopoSources, createBdtopoStyleFunction } from './dtm50/bdtopo.ts';
import { DITCH_CUT_MIN_ZOOM, cutDitches, loadBdtopoOverlay, markDepots, matchMarinePoints } from './dtm50/bdtopo-overlay.ts';
import { annotateBridges, annotateBuildings, annotateCemeteries, annotateStreets, hideUnderForts } from './dtm50/buildings.ts';
import { datedCredits, sourceYears, tilesetInfos } from './dtm50/data-sources.ts';
import { loadSiaObstacles, markSiaDuplicates, siaAttribution, siaCycle, siaObstacleFeatures } from './dtm50/obstacles.ts';
import { annotatePopulationRanks, loadCommunePopulations } from './dtm50/communes.ts';
import { perProjection } from './dtm50/wfs.ts';
import { createObstacleStyleFunction } from './dtm50/obstacles-style.ts';
import { CROPS_MAX_SCALE, CROP_LABEL_Z, createCropSource, createCropStyleFunction } from './dtm50/crops.ts';
import { HEDGES_MAX_SCALE, createHedgeSource, createHedgeStyleFunction } from './dtm50/hedges.ts';
import { MARITIME_MAX_SCALE, createMaritimeStyleFunction } from './dtm50/maritime.ts';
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

/**
 * Mention des sources du fond DTM50 (toutes souveraines : IGN, ASP, Shom, Agence ORE, ministère
 * de l'Économie, SIA), datées. La licence du SIA impose de citer le service et la date des obstacles.
 */
export function basemapCredits(): string {
  const sia = siaAttribution();
  const credits = datedCredits(tilesetInfos(), new Date());
  return sia ? `${credits} ; ${sia}` : credits;
}

/** Années des données du fond, pour la note d'actualité (AC § 3.4.2.1.1). */
export function basemapSourceYears(): string {
  return sourceYears(tilesetInfos(), [siaCycle()], new Date());
}

const IGN_ATTRIBUTION_HTML =
  '© <a href="https://www.ign.fr/" target="_blank" rel="noopener">IGN — Géoplateforme</a>';

/**
 * Chargement des tuiles vectorielles : copie du site d'abord, puis service avec délai et
 * relances, et échec définitif toujours signalé (voir `tile-loader.ts`). `onRetry` signale
 * chaque relance (l'export y voit une activité et n'abandonne pas l'attente du bloc).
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
  postProcess?: (features: FeatureLike[], projection: Projection, extent: Extent, tileCoord: TileCoord) => void | Promise<void>,
  /** Projection de la vue : objets reprojetés une fois au chargement (voir `tile-projection.ts`). */
  targetProjection?: TargetProjection,
  /** Copie du Plan IGN servie avec le site, lue d'abord (voir `dtm50/plan-ign-tiles.ts`). */
  archive?: PlanIgnArchive,
  /** Octets partagés avec les autres lecteurs de la même tuile (voir `sharedTileBytes`). */
  shared = false,
): LoadFunction {
  return (tile, url) => {
    const vt = tile as OlVectorTile<FeatureLike>;
    vt.setLoader((extent, _resolution, projection) => {
      const [z, x, y] = vt.tileCoord;
      const deliver = async (buf: ArrayBuffer) => {
        const features = buf.byteLength
          ? (format.readFeatures(buf, { extent, featureProjection: projection }) as FeatureLike[])
          : [];
        await postProcess?.(features, projection, extent, vt.tileCoord);
        vt.setFeatures(reprojectTileFeatures(vt, features, projection, targetProjection));
      };
      if (shared && archive) {
        // Octets lus une fois (voir `sharedTileBytes`), puis décodés pour cette tuile.
        void sharedTileBytes(archive, z, x, y, onRetry).then(async (buf) => {
          try {
            if (buf === null) throw new Error('tuile en échec');
            await deliver(buf);
          } catch {
            if (onFinalFailure) {
              onFinalFailure();
              vt.setFeatures([]);
            } else {
              vt.onError();
            }
          }
        });
        return;
      }
      void loadVectorTile({
        url,
        readArchive: archive ? () => readPlanIgnTile(archive, z, x, y) : undefined,
        deliver,
        fail: () => {
          if (onFinalFailure) {
            onFinalFailure();
            vt.setFeatures([]);
          } else {
            vt.onError();
          }
        },
        onRetry,
      });
    });
  };
}

/**
 * Octets d'une tuile du Plan IGN, lus une seule fois pour tous ceux qui en ont besoin : la
 * couche des bâtiments détaillés et le placement des noms de hameaux (tuiles principales du
 * niveau au-dessus), qui lisent les mêmes tuiles. Les dernières tuiles lues sont gardées un
 * moment ; `null` si la tuile est en échec.
 */
const sharedTiles = new Map<string, Promise<ArrayBuffer | null>>();
const SHARED_TILES_KEPT = 256;

function sharedTileBytes(archive: PlanIgnArchive, z: number, x: number, y: number, onRetry?: () => void): Promise<ArrayBuffer | null> {
  const key = `${archive}/${z}/${x}/${y}`;
  let p = sharedTiles.get(key);
  if (!p) {
    p = new Promise<ArrayBuffer | null>((resolve) => {
      void loadVectorTile({
        url: PLAN_IGN_TILES_URL.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y)),
        readArchive: () => readPlanIgnTile(archive, z, x, y),
        deliver: (buf) => resolve(buf),
        fail: () => resolve(null),
        onRetry,
      });
    });
    sharedTiles.set(key, p);
    // Une tuile en échec n'est pas gardée : elle sera relue à la prochaine demande.
    void p.then((buf) => {
      if (buf === null) sharedTiles.delete(key);
    });
    while (sharedTiles.size > SHARED_TILES_KEPT) sharedTiles.delete(sharedTiles.keys().next().value as string);
  }
  return p;
}

/** Niveau de tuiles principal à partir duquel les hameaux sont écrits (1:75 000 et plus grand). */
const HAMLET_PLACEMENT_MIN_ZOOM = 12;
const BUILDING_FORMAT = new MVT({ layers: ['bati_surf', 'bati_zone_surf'] });

/**
 * Emprises des bâtiments et zones bâties (Web Mercator) des quatre tuiles du niveau détaillé couvrant la tuile
 * principale `z/x/y` : ce sont celles que lit la couche des bâtiments (tuiles de 128 px).
 */
async function detailedBuildings(
  tileCoord: TileCoord,
  projection: Projection,
): Promise<{ buildings: number[][]; zones: RenderFeature[] }> {
  const [z, x, y] = tileCoord;
  const grid = createXYZ({ maxZoom: 18, tileSize: 256 });
  const children: [number, number, number][] = [];
  for (let dx = 0; dx < 2; dx++) for (let dy = 0; dy < 2; dy++) children.push([z + 1, 2 * x + dx, 2 * y + dy]);
  const extents: number[][] = [];
  const zones: RenderFeature[] = [];
  await Promise.all(
    children.map(async (c) => {
      const buf = await sharedTileBytes('plan-ign-bati', c[0], c[1], c[2]);
      if (!buf || !buf.byteLength) return;
      try {
        const features = BUILDING_FORMAT.readFeatures(buf, { extent: grid.getTileCoordExtent(c), featureProjection: projection }) as FeatureLike[];
        for (const f of features) {
          const rf = f as RenderFeature;
          if (rf.get('layer') === 'bati_zone_surf') zones.push(rf);
          else extents.push(rf.getExtent());
        }
      } catch {
        // Tuile illisible : les hameaux de cette part sont placés sans leurs bâtiments.
      }
    }),
  );
  return { buildings: extents, zones };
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
  /**
   * Rendu des tuiles vectorielles : `hybrid` (défaut, surfaces et lignes pré-rendues en image
   * par tuile) ou `vector` (tout est redessiné à chaque image : export PDF vectoriel).
   */
  renderMode?: 'hybrid' | 'vector';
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
  postProcess?: (features: FeatureLike[], projection: Projection, extent: Extent, tileCoord: TileCoord) => void | Promise<void>;
  viewProjection?: TargetProjection;
  archive?: PlanIgnArchive;
  /** Octets des tuiles partagés avec `detailedBuildings` (niveau des bâtiments). */
  shared?: boolean;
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
      spec.shared,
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
  let maritimeStats: ExportTileStats = { requested: 0, settled: 0, failed: 0 };
  const report = () =>
    options.onTileProgress?.({
      requested: mainStats.requested + buildingStats.requested + cropStats.requested + hedgeStats.requested + htaStats.requested + bdtopoStats.requested + maritimeStats.requested,
      settled: mainStats.settled + buildingStats.settled + cropStats.settled + hedgeStats.settled + htaStats.settled + bdtopoStats.settled + maritimeStats.settled,
      failed: mainStats.failed + buildingStats.failed + cropStats.failed + hedgeStats.failed + htaStats.failed + bdtopoStats.failed + maritimeStats.failed,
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
    postProcess: async (features, projection, extent, tileCoord) => {
      annotateBridges(features);
      annotateStreets(features);
      annotateCemeteries(features);
      thinSpotHeights(features);
      orientWaterPoints(features);
      placeWaterNames(features, extent, waterNameSize);
      // Noms des hameaux posés à côté de leurs bâtiments : ceux du niveau détaillé (les tuiles
      // de ce niveau-ci n'ont que les gros bâtiments), lus une seule fois pour les deux sources.
      const [detailed, bdtopo] = await Promise.all([
        tileCoord[0] >= HAMLET_PLACEMENT_MIN_ZOOM ? detailedBuildings(tileCoord, projection) : Promise.resolve({ buildings: [], zones: [] }),
        loadBdtopoOverlay(tileCoord),
        loadSiaObstacles(),
        loadCommunePopulations(),
      ]);
      // Fossés et dépôts de la BD TOPO (voir `dtm50/bdtopo-overlay.ts`).
      if (tileCoord[0] >= DITCH_CUT_MIN_ZOOM) cutDitches(features, bdtopo.ditches);
      markDepots(features, bdtopo.depots);
      hideUnderForts(features);
      matchMarinePoints(features, bdtopo);
      // Estran, chenaux et axes des cours d'eau dans l'eau de marée (voir `dtm50/tidal.ts`).
      prepareTidalWater(features, bdtopo.reefs);
      markSiaDuplicates(features, projection);
      annotatePopulationRanks(features, projection);
      // Les petites zones bâties (hameaux) ne sont que dans les tuiles du niveau détaillé.
      markWaterPoints(features, detailed.zones);
      thinLocalityNames(features, detailed.zones);
      placeLocalityLabels(features, extent, localityLabelSize, detailed.buildings, detailed.zones);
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
    shared: true,
    postProcess: async (features, projection) => {
      hideUnderForts(features);
      annotateBuildings(features);
      annotateCemeteries(features);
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
      buildingsBelow: role === 'mainSurfaces' || role === 'mainBelow' || role === 'mainAbove' || role === 'mainSymbols' ? buildingsActive : undefined,
    });
  const buildingsLayer = (role: Dtm50StyleRole, background?: string | ((resolution: number) => string), className?: string) =>
    new VectorTileLayer({
      className,
      renderMode: options.renderMode,
      source: buildingsSource,
      declutter: true,
      background,
      maxResolution: buildingsMaxResolution * 1.0001,
      preload: 0,
      renderBuffer: 60,
      style: style(role),
    });
  const mainLayer = (role: Dtm50StyleRole, background?: (resolution: number) => string, className?: string) =>
    new VectorTileLayer({
      className,
      renderMode: options.renderMode,
      source: mainSource,
      declutter: true,
      background,
      preload: 0,
      renderBuffer: 120,
      style: style(role),
    });
  // Ordre du catalogue, les deux niveaux de tuiles mêlés (chaque couche se dessine en entier
  // avant la suivante) : zone bâtie, surfaces (végétation, eau…), bâtiments, réseaux et
  // limites, écritures et symboles, puis pictogrammes des bâtiments (croix des églises…). Les
  // couches des autres sources sont dédoublées de même (`splitStyleFunction`) : tracés sous les
  // routes, symboles et écritures au-dessus.
  // Cultures du RPG (voir `dtm50/crops.ts`), sous tout le reste du fond, et haies de la BD
  // HAIE (voir `dtm50/hedges.ts`) au-dessus des bois, sous l'eau ; haies et lignes HTA sont effacées des zones bâties (SPO_052), les haies aussi des routes et chemins (SPO_025, SPO_055).
  // Chacune a deux sources : les tuiles PMTiles servies avec le site (voir `dtm50/agri-tiles.ts`)
  // et, à défaut, le WFS de la Géoplateforme. Une seule des deux couches est visible.
  const styleOptions = { pixelRatio, scaleDenominator, loupe: options.loupe };
  const cropStyle = splitStyleFunction(createCropStyleFunction(styleOptions), CROP_LABEL_Z);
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
    labelStyle?: StyleFunction,
  ) => {
    const maxResolution = (maxScale / scaleDenominator(1)) * 1.0001;
    const tiles = new VectorTileLayer({
      renderMode: options.renderMode,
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
    // Écritures, à placer au-dessus des routes : mêmes sources, dans des couches à part.
    const common = { className: LABELS_CLASSNAME, declutter: true, maxResolution, renderBuffer: 60, visible: false, style: labelStyle };
    const tileLabels = labelStyle
      ? new VectorTileLayer({ ...common, renderMode: options.renderMode, source: tiles.getSource() ?? undefined, preload: 0 })
      : undefined;
    const wfsLabels = labelStyle
      ? new VectorLayer<VectorSource<Feature<Geometry>>>({ ...common, updateWhileInteracting: false })
      : undefined;
    const choose = (useTiles: boolean) => {
      if (!useTiles && !wfs.getSource()) {
        const source = wfsSource();
        wfs.setSource(source);
        wfsLabels?.setSource(source);
      }
      tiles.setVisible(useTiles);
      tileLabels?.setVisible(useTiles);
      wfs.setVisible(!useTiles);
      wfsLabels?.setVisible(!useTiles);
    };
    const known = agriTilesKnown(name);
    if (known !== undefined) choose(known);
    else void probeAgriTiles(name).then(choose);
    return { shapes: [tiles, wfs], labels: [tileLabels, wfsLabels].filter((l) => l !== undefined) };
  };
  const crops = agriLayers(
    'rpg',
    CROPS_MAX_SCALE,
    cropStyle.below,
    () => createCropSource(onCropProgress),
    onCropProgress,
    '#ffffff',
    undefined,
    cropStyle.above,
  );
  const hedges = agriLayers(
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
      renderMode: options.renderMode,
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
  // Objets maritimes du Shom (épaves, mouillages, stations de signaux…), sans repli.
  const maritimeStyle = splitStyleFunction(createMaritimeStyleFunction(styleOptions), OVERLAY_SYMBOL_Z);
  const maritimeSource = createAgriTileSource('maritime', {
    sourceResolutionFactor: options.sourceResolutionFactor,
    onProgress: exportMode
      ? (stats) => {
          maritimeStats = { ...stats };
          report();
        }
      : undefined,
    viewProjection: options.viewProjection,
  });
  const maritimeLayer = (style: StyleFunction, className?: string) =>
    new VectorTileLayer({
      className,
      renderMode: options.renderMode,
      source: maritimeSource,
      declutter: true,
      maxResolution: (MARITIME_MAX_SCALE / scaleDenominator(1)) * 1.0001,
      preload: 0,
      renderBuffer: 60,
      visible: false,
      style,
    });
  const maritimeShapes = maritimeLayer(maritimeStyle.below);
  const maritimeSymbols = maritimeLayer(maritimeStyle.above, LABELS_CLASSNAME);
  const showMaritime = (ok: boolean) => [maritimeShapes, maritimeSymbols].forEach((l) => l.setVisible(ok));
  const maritimeKnown = agriTilesKnown('maritime');
  if (maritimeKnown !== undefined) showMaritime(maritimeKnown);
  else void probeAgriTiles('maritime').then(showMaritime);
  // Objets rares de la BD TOPO absents des tuiles (héliports, gares de triage, échangeurs,
  // grottes…) : fichier PMTiles national, ou à défaut WFS à l'emprise de la vue (voir `dtm50/bdtopo.ts`).
  const bdtopoStyle = splitStyleFunction(createBdtopoStyleFunction(styleOptions), OVERLAY_SYMBOL_Z);
  const onBdtopoProgress = exportMode
    ? (stats: ExportTileStats) => {
        bdtopoStats = { ...stats };
        report();
      }
    : undefined;
  const bdtopoMaxResolution = (BDTOPO_EXTRA_MAX_SCALE / scaleDenominator(1)) * 1.0001;
  const bdtopoSource = createAgriTileSource('bdtopo', {
    sourceResolutionFactor: options.sourceResolutionFactor,
    onProgress: onBdtopoProgress,
    viewProjection: options.viewProjection,
  });
  const bdtopoLayers = (style: StyleFunction, className?: string) => ({
    tiles: new VectorTileLayer({
      className,
      renderMode: options.renderMode,
      source: bdtopoSource,
      declutter: true,
      maxResolution: bdtopoMaxResolution,
      preload: 0,
      renderBuffer: 60,
      visible: false,
      style,
    }),
    // Repli WFS : sources créées seulement si le fichier manque (aucune requête sinon).
    wfs: Array.from(
      { length: BDTOPO_QUERY_COUNT },
      () =>
        new VectorLayer<VectorSource<Feature<Geometry>>>({
          className,
          declutter: true,
          maxResolution: bdtopoMaxResolution,
          renderBuffer: 60,
          updateWhileInteracting: false,
          visible: false,
          style,
        }),
    ),
  });
  const bdtopoShapes = bdtopoLayers(bdtopoStyle.below);
  const bdtopoSymbols = bdtopoLayers(bdtopoStyle.above, LABELS_CLASSNAME);
  const chooseBdtopo = (useTiles: boolean) => {
    if (!useTiles && !bdtopoShapes.wfs[0].getSource()) {
      createBdtopoSources(onBdtopoProgress).forEach((source, i) => {
        bdtopoShapes.wfs[i].setSource(source);
        bdtopoSymbols.wfs[i].setSource(source);
      });
    }
    for (const part of [bdtopoShapes, bdtopoSymbols]) {
      part.tiles.setVisible(useTiles);
      part.wfs.forEach((l) => l.setVisible(!useTiles));
    }
  };
  const bdtopoKnown = agriTilesKnown('bdtopo');
  if (bdtopoKnown !== undefined) chooseBdtopo(bdtopoKnown);
  else void probeAgriTiles('bdtopo').then(chooseBdtopo);
  // Zones bâties (dessinées par l'une ou l'autre couche selon l'échelle) : haies et lignes HTA
  // y sont supprimées (SPO_052, voir `dtm50/bua-mask.ts`).
  const zonesLayer = buildingsLayer('zones', (resolution) => (cropsActive(resolution) ? '' : '#ffffff'));
  const surfacesLayer = mainLayer('mainSurfaces', (resolution) => (buildingsActive(resolution) ? '' : '#ffffff'));
  maskBuiltUpAreas(hedges.shapes, { sources: () => [zonesLayer, surfacesLayer], transport: styleOptions });
  // Lignes aériennes : pas masquées par les routes (SPO_025 exclut les objets aériens).
  maskBuiltUpAreas([htaTiles], { sources: () => [zonesLayer, surfacesLayer] });
  const layers = [
    ...crops.shapes,
    // Fond blanc porté par la zone bâtie quand les bâtiments détaillés sont affichés (par les
    // cultures, en dessous, quand elles le sont).
    zonesLayer,
    surfacesLayer,
    // Haies au-dessus des bois et des sols du Plan IGN, sous l'eau, les courbes et le reste.
    ...hedges.shapes,
    mainLayer('mainBelow'),
    buildingsLayer('buildings'),
    htaTiles,
    bdtopoShapes.tiles,
    ...bdtopoShapes.wfs,
    maritimeShapes,
    mainLayer('mainAbove'),
    // Écritures et symboles, tous au-dessus des bâtiments et des routes. Au dégroupage, la
    // couche la plus haute passe d'abord : ceux du Plan IGN gardent la priorité.
    ...crops.labels,
    bdtopoSymbols.tiles,
    ...bdtopoSymbols.wfs,
    maritimeSymbols,
    mainLayer('mainSymbols', undefined, LABELS_CLASSNAME),
    buildingsLayer('buildingSymbols', undefined, LABELS_CLASSNAME),
    createSiaObstacleLayer({ pixelRatio, scaleDenominator, loupe: options.loupe }),
    // Noms des villes et villages en dernier : prioritaires sur tout le reste au dégroupage
    // (catalogue § 3.1.4 et § 3.5), voir le rôle `townLabels`.
    mainLayer('townLabels', undefined, LABELS_CLASSNAME),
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
 * reste du fond. Liste chargée une fois, puis convertie dans la projection de la vue ;
 * chaque feuille a la sienne, la conversion est donc refaite à chaque changement de projection.
 */
function createSiaObstacleLayer(
  styleOptions: Pick<Dtm50StyleOptions, 'pixelRatio' | 'scaleDenominator' | 'loupe'>,
): VectorLayer<VectorSource<Feature<Point>>> {
  let loaded: string | undefined;
  const source: VectorSource<Feature<Point>> = new VectorSource({
    strategy: perProjection(allStrategy, (code, previous) => {
      if (previous !== undefined) source.refresh();
      loaded = code;
    }),
    loader: (_extent, _resolution, projection, success) => {
      void loadSiaObstacles().then(() => {
        if (projection.getCode() !== loaded) return;
        source.addFeatures(siaObstacleFeatures(projection));
        success?.(source.getFeatures());
      });
    },
  });
  return new VectorLayer({
    className: LABELS_CLASSNAME,
    source,
    declutter: true,
    renderBuffer: 120,
    style: createObstacleStyleFunction(styleOptions, () => source.getFeatures()),
  });
}

/**
 * Classe CSS des couches de symboles et d'écritures. OpenLayers leur donne ainsi un canevas à
 * part, commun à toutes : le quadrillage passe entre lui et le reste de la carte (halo des
 * écritures interrompant le quadrillage, catalogue § 4.5).
 */
export const LABELS_CLASS = 'dtm50-labels';
const LABELS_CLASSNAME = `ol-layer ${LABELS_CLASS}`;

/** Canevas des symboles et écritures d'une carte (un seul en pratique, aucun avant le premier rendu). */
export function labelCanvases(root: HTMLElement): HTMLCanvasElement[] {
  return [...root.querySelectorAll<HTMLCanvasElement>(`.${LABELS_CLASS} canvas, canvas.${LABELS_CLASS}`)];
}

/**
 * Insère une couche dans le fond, juste sous ses symboles et écritures : c'est la place du
 * quadrillage de l'écran, que les écritures et leur halo recouvrent (catalogue § 4.5).
 */
export function insertBelowLabels(group: LayerGroup, layer: BaseLayer): void {
  const layers = group.getLayers();
  const index = layers.getArray().findIndex((l) => l.getClassName() === LABELS_CLASSNAME);
  layers.insertAt(index < 0 ? layers.getLength() : index, layer);
}

/** Rang des symboles et écritures de la BD TOPO et du Shom (tracés et contours au rang 1). */
const OVERLAY_SYMBOL_Z = 2;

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
