import OlMap from 'ol/Map.js';
import View from 'ol/View.js';
import type VectorSource from 'ol/source/Vector.js';
import type Feature from 'ol/Feature.js';
import type { Geometry } from 'ol/geom.js';
import Point from 'ol/geom/Point.js';
import LineString from 'ol/geom/LineString.js';
import Polygon from 'ol/geom/Polygon.js';
import Circle from 'ol/geom/Circle.js';
import type { Extent } from 'ol/extent.js';
import type TileGrid from 'ol/tilegrid/TileGrid.js';
import type BaseLayer from 'ol/layer/Base.js';
import { getPointResolution, toLonLat, transform } from 'ol/proj.js';

import type { BasemapId, PrintLayoutConfig, SheetGeometry } from '../types.ts';
import {
  basemapCredits,
  createExportBasemapLayer,
  createExportPlanIgnVectorLayer,
  createDtm50Basemap,
  dtm50MainLayer,
  type ExportTileStats,
} from '../map/basemaps.ts';
import { loadDtm50Assets } from '../map/dtm50/pictos.ts';
import { loadSiaObstacles } from '../map/dtm50/obstacles.ts';
import { loadAgriTilesStatus } from '../map/dtm50/agri-tiles.ts';
import { extractStyleProps } from '../map/styles.ts';
import { getFeatureCentroid } from '../map/geometry-utils.ts';
import {
  computeSheetExtent,
  computeSheetExtent3857,
  getGroundSizeMeters,
  getPrintableSheetMetricsMm,
} from '../layout/paper-math.ts';
import {
  computeCoordinateGrid,
  computeUtmGridInProjection,
  computeUtmNativeGrid,
} from '../layout/grid-engine.ts';
import {
  type CartoucheMeta,
  applyLegendOrder,
  extractLegendEntries,
  filterHiddenLegendEntries,
} from '../layout/carto-furniture.ts';
import { buildMilitaryMarginalia, createSheetTransforms } from '../layout/military-marginalia.ts';
import { loadMarginFonts, marginFontsForPdf } from '../layout/margin-fonts.ts';
import type { MtmSheet } from '../layout/mtm-index.ts';
import { type MarginData, ensureMarginData, getCachedMarginData, marginDataKey } from '../layout/margin-data.ts';
import {
  type LayoutProjection,
  projectionLabel,
  resolveLayoutProjection,
} from '../map/projection.ts';
import type {
  PdfRasterBlock,
  PdfVectorFeature,
  PdfWorkerPayload,
  PdfWorkerResponse,
} from './pdf-types.ts';

/** Taille maximale d'un bloc raster en pixels (3400 px => 2 blocs en A3, 12 blocs en A0 pour un export rapide sans surcharge RAM) */
const MAX_BLOCK_PX = 3400;
/**
 * Blocs plus petits sur mobile et appareils à mémoire réduite : un bloc de 3 400 px pèse
 * ~46 Mo par canevas (rendu OpenLayers, reprojection, composition), ce qui peut bloquer ou
 * faire échouer silencieusement l'encodage sur téléphone. 2 048 px divise cette charge par 2,7.
 */
function maxBlockPx(): number {
  const nav = navigator as Navigator & { deviceMemory?: number };
  const lowMemory = typeof nav.deviceMemory === 'number' && nav.deviceMemory <= 4;
  const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  const mobileUa = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
  return lowMemory || coarse || mobileUa ? 2048 : MAX_BLOCK_PX;
}

/** Délai maximal d'attente des données d'habillage à l'export (altitudes, limites). */
const MARGIN_DATA_EXPORT_TIMEOUT_MS = 40000;

/**
 * Seuil au-delà duquel le nombre de tuiles estimé pour un export est jugé excessif
 * (risque de lenteur et de sollicitation abusive des serveurs de tuiles). Déclenche un
 * avertissement dans la console et dans l'interface d'export.
 */
export const MAX_EXPORT_TILES_WARNING = 2000;

export interface PdfExportOptions {
  config: PrintLayoutConfig;
  /** Géométrie de feuille (gabarit, cadre imposé d'une coupure MTM). */
  geometry?: SheetGeometry;
  /** Feuille MTM sur laquelle la mise en page est calée, le cas échéant. */
  mtm?: { sheet: MtmSheet; adjoining: string[] } | null;
  /** Projection imposée (Mercator transverse locale d'une feuille MTM). */
  projection?: LayoutProjection;
  sheetCenter3857: [number, number];
  basemapId: BasemapId;
  vectorSource: VectorSource<Feature<Geometry>>;
  legendCustomLabels: ReadonlyMap<string, string>;
  abortSignal?: AbortSignal;
  onProgress?: (percent: number, stageLabel: string) => void;
}

export interface PdfExportResult {
  fileName: string;
  fileSizeBytes: number;
  widthMm: number;
  heightMm: number;
  mapWidthMm: number;
  mapHeightMm: number;
  scaleDenominator: number;
  dpi: number;
  blocksRendered: number;
  failedTiles: number;
  estimatedTiles: number;
}

function slugifyFilenamePart(input: string): string {
  const normalized = input
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return normalized.slice(0, 48) || 'document-cartographique';
}

function formatDateFr(d: Date): string {
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

function formatDateIso(d: Date): string {
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  return `${yyyy}-${mm}-${dd}`;
}

export function buildCartoucheMeta(
  config: PrintLayoutConfig,
  basemapId: BasemapId,
  projection: LayoutProjection,
  now = new Date(),
): CartoucheMeta {
  const orientFr = config.orientation === 'landscape' ? 'Paysage' : 'Portrait';
  const formatLabel = `${config.format} ${orientFr}`;

  const crsLabel = projectionLabel(projection);

  const baseSource = basemapCredits(basemapId);
  const customCredits = config.mapCredits.trim();
  const creditsLabel = customCredits
    ? `${customCredits} • ${baseSource}`
    : `Sources : ${baseSource}`;

  return {
    mapIssuer: config.mapIssuer.trim() || 'SERVICE CARTOGRAPHIQUE',
    mapTitle: config.mapTitle.trim() || 'Document cartographique',
    scaleDenominator: config.scaleDenominator,
    formatLabel,
    crsLabel,
    dateLabel: `Édité le ${formatDateFr(now)}`,
    creditsLabel,
  };
}

function nextAnimationFrame(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('Export PDF annulé par l’utilisateur.', 'AbortError');
  }
}

function waitForMapRenderComplete(
  olMap: OlMap,
  abortSignal?: AbortSignal,
  timeoutMs = 5000,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (abortSignal?.aborted) {
      reject(new DOMException('Export PDF annulé par l’utilisateur.', 'AbortError'));
      return;
    }

    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      reject(new DOMException('Export PDF annulé par l’utilisateur.', 'AbortError'));
    };

    const finish = (fromTimeout: boolean) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      abortSignal?.removeEventListener('abort', onAbort);
      if (fromTimeout) {
        olMap.renderSync();
      }
      resolve();
    };

    abortSignal?.addEventListener('abort', onAbort, { once: true });
    const timer = window.setTimeout(() => finish(true), timeoutMs);
    olMap.once('rendercomplete', () => finish(false));
    olMap.renderSync();
  });
}

/**
 * Attend que toutes les tuiles visibles soient chargées (`rendercomplete`). Abandon seulement si
 * aucune activité de tuile n'est observée pendant `stallMs`, ou au bout de `maxMs`.
 */
function waitForTilesSettled(
  olMap: OlMap,
  abortSignal: AbortSignal | undefined,
  lastActivity: () => number,
  stallMs: number,
  maxMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (abortSignal?.aborted) {
      reject(new DOMException('Export PDF annulé par l’utilisateur.', 'AbortError'));
      return;
    }
    const start = performance.now();
    let settled = false;
    const done = (forceSync: boolean) => {
      if (settled) return;
      settled = true;
      window.clearInterval(watch);
      abortSignal?.removeEventListener('abort', onAbort);
      if (forceSync) olMap.renderSync();
      resolve();
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      window.clearInterval(watch);
      reject(new DOMException('Export PDF annulé par l’utilisateur.', 'AbortError'));
    };
    abortSignal?.addEventListener('abort', onAbort, { once: true });
    const watch = window.setInterval(() => {
      const now = performance.now();
      const since = Math.max(start, lastActivity());
      if (now - since > stallMs || now - start > maxMs) done(true);
    }, 500);
    olMap.once('rendercomplete', () => done(false));
    olMap.renderSync();
  });
}

function compositeOlLayersToBlockCanvas(
  hostEl: HTMLElement,
  outCtx: CanvasRenderingContext2D,
  blockW: number,
  /** Agrandissement du rendu OpenLayers vers le bloc (> 1 en mode de détail « échelle »). */
  upscale = 1,
  /** Marge (en pixels du bloc) rendue autour du bloc puis rognée : contexte des étiquettes. */
  offsetPx = 0,
): void {
  outCtx.save();
  outCtx.imageSmoothingEnabled = true;
  outCtx.imageSmoothingQuality = 'high';

  const canvases = hostEl.querySelectorAll<HTMLCanvasElement>('.ol-layer canvas, canvas.ol-layer');
  canvases.forEach((canvas) => {
    if (canvas.width <= 0 || canvas.height <= 0) return;

    const parentOpacity = canvas.parentElement?.style.opacity;
    const rawOpacity =
      parentOpacity !== undefined && parentOpacity !== '' ? parentOpacity : canvas.style.opacity;
    outCtx.globalAlpha = rawOpacity === '' ? 1 : Number(rawOpacity);

    const transform = canvas.style.transform;
    if (transform && transform.startsWith('matrix(')) {
      const m = transform
        .slice(7, -1)
        .split(',')
        .map((v) => Number(v.trim()));
      if (m.length === 6 && m.every(Number.isFinite)) {
        outCtx.setTransform(
          m[0] * upscale,
          m[1] * upscale,
          m[2] * upscale,
          m[3] * upscale,
          m[4] * upscale - offsetPx,
          m[5] * upscale - offsetPx,
        );
      } else {
        outCtx.setTransform(1, 0, 0, 1, 0, 0);
      }
    } else {
      const fallbackScale = canvas.width > 0 ? blockW / canvas.width : 1;
      outCtx.setTransform(fallbackScale, 0, 0, fallbackScale, 0, 0);
    }

    outCtx.drawImage(canvas, 0, 0);
  });

  outCtx.restore();
}

async function canvasToJpegBytes(
  canvas: HTMLCanvasElement,
  quality = 0.92,
): Promise<Uint8Array> {
  const blob = await new Promise<Blob | null>((resolve) => {
    canvas.toBlob((b) => resolve(b), 'image/jpeg', quality);
  });
  if (!blob) {
    throw new Error('Échec de l’encodage JPEG du bloc 300 DPI.');
  }
  const ab = await blob.arrayBuffer();
  return new Uint8Array(ab);
}

/**
 * Sérialise les entités pour l'assemblage vectoriel du PDF. Les géométries de la source sont
 * déjà exprimées dans la projection active (`mapExtent`/EPSG cible, synchronisées avec la vue),
 * et les cercles conservent leur rayon réel au sol grâce à la synchronisation de projection :
 * aucune reprojection supplémentaire n'est nécessaire ici.
 */
function serializeFeaturesForPdf(
  features: Feature<Geometry>[],
  mapExtent: Extent,
  marginMm: number,
  mapWidthMm: number,
  mapHeightMm: number,
  mapTopMm: number = marginMm,
): PdfVectorFeature[] {
  const spanX = mapExtent[2] - mapExtent[0];
  const spanY = mapExtent[3] - mapExtent[1];

  const toMm = (c: number[]): [number, number] => [
    marginMm + ((c[0] - mapExtent[0]) / spanX) * mapWidthMm,
    mapTopMm + ((mapExtent[3] - c[1]) / spanY) * mapHeightMm,
  ];

  const sortedAsc = [...features].sort(
    (a, b) => Number(a.get('zIndex') ?? 0) - Number(b.get('zIndex') ?? 0),
  );

  const out: PdfVectorFeature[] = [];
  for (const feat of sortedAsc) {
    const props = extractStyleProps(feat);
    if (!props.visible) continue;
    const geom = feat.getGeometry();
    if (!geom) continue;

    const centroid = getFeatureCentroid(feat);
    const labelAnchorMm: [number, number] = centroid
      ? toMm(centroid)
      : [marginMm + mapWidthMm / 2, mapTopMm + mapHeightMm / 2];

    if (geom instanceof Point) {
      out.push({
        geomType: 'Point',
        props,
        pointMm: toMm(geom.getCoordinates()),
        labelAnchorMm,
      });
    } else if (geom instanceof LineString) {
      out.push({
        geomType: 'LineString',
        props,
        lineMm: geom.getCoordinates().map((c) => toMm(c)),
        labelAnchorMm,
      });
    } else if (geom instanceof Polygon) {
      out.push({
        geomType: 'Polygon',
        props,
        ringsMm: geom.getCoordinates().map((ring) => ring.map((c) => toMm(c))),
        labelAnchorMm,
      });
    } else if (geom instanceof Circle) {
      const center = geom.getCenter();
      // Le rayon de la source est déjà dans les mètres de la projection active (même unité
      // que `spanX`) : le rayon en millimètres papier est donc directement proportionnel.
      const radius = geom.getRadius();
      const [cx, cy] = toMm(center);
      const radiusMm = (radius / spanX) * mapWidthMm;
      out.push({
        geomType: 'Circle',
        props,
        circleMm: { cx, cy, rx: radiusMm, ry: radiusMm },
        labelAnchorMm: [cx, cy],
      });
    }
  }

  return out;
}

function assemblePdfInWorker(
  payload: PdfWorkerPayload,
  abortSignal?: AbortSignal,
): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./pdf-worker.ts', import.meta.url), {
      type: 'module',
    });

    let settled = false;
    const cleanup = () => {
      abortSignal?.removeEventListener('abort', onAbort);
      worker.terminate();
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new DOMException('Export PDF annulé par l’utilisateur.', 'AbortError'));
    };

    if (abortSignal?.aborted) {
      cleanup();
      reject(new DOMException('Export PDF annulé par l’utilisateur.', 'AbortError'));
      return;
    }

    abortSignal?.addEventListener('abort', onAbort, { once: true });

    worker.onmessage = (evt: MessageEvent<PdfWorkerResponse>) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (evt.data.ok && evt.data.pdfBuffer) {
        if (evt.data.timings) {
          console.log('[PDF Worker Timings]', JSON.stringify(evt.data.timings));
        }
        resolve(evt.data.pdfBuffer);
      } else {
        reject(new Error(evt.data.error || 'Échec de l’assemblage PDF dans le Worker.'));
      }
    };

    worker.onerror = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(err.message || 'Erreur interne du Worker PDF.'));
    };

    const transferList: Transferable[] = payload.blocks.map((b) => b.jpegBytes.buffer);
    worker.postMessage(payload, transferList);
  });
}

/**
 * Estime le nombre de tuiles de 256 px chargées pour couvrir l'emprise cible, en réutilisant
 * la grille de tuiles réelle de la couche de fond et le même mécanisme de sélection de niveau
 * de zoom qu'OpenLayers (`getZForResolution(…, -1)`). Sert de garde-fou avant un export lourd.
 */
function estimateExportTileCount(
  tileGrid: TileGrid,
  epsgCode: string,
  centerActive: [number, number],
  center3857: [number, number],
  unitsPerDevicePx: number,
  groundWidthM: number,
  groundHeightM: number,
): number {
  // Résolution de la vue ramenée dans la projection des tuiles (EPSG:3857).
  const mPerUnitView = getPointResolution(epsgCode, 1, centerActive);
  const mPerUnit3857 = getPointResolution('EPSG:3857', 1, center3857);
  const res3857 = unitsPerDevicePx * (mPerUnitView / mPerUnit3857);

  const z = tileGrid.getZForResolution(res3857, -1);
  const tileGroundM = 256 * tileGrid.getResolution(z) * mPerUnit3857;

  const tilesX = Math.max(1, Math.ceil(groundWidthM / tileGroundM));
  const tilesY = Math.max(1, Math.ceil(groundHeightM / tileGroundM));
  return tilesX * tilesY;
}

/**
 * Génère et télécharge un fichier PDF cartographique haute résolution aux dimensions ISO
 * exactes (A3..A0, Portrait/Paysage), à l'échelle mathématique 1:N. La résolution (DPI) du
 * rendu raster du fond cartographique est pilotée par `config.dpi` (150/200/300) ; l'habillage,
 * les géométries et les typographies restent 100 % vectoriels.
 */
export async function exportMapToPdf(options: PdfExportOptions): Promise<PdfExportResult> {
  const {
    config,
    geometry,
    mtm,
    projection: projectionOverride,
    sheetCenter3857,
    basemapId,
    vectorSource,
    legendCustomLabels,
    abortSignal,
    onProgress,
  } = options;

  const dpi = config.dpi;
  const dpiLabel = `${dpi} DPI`;

  throwIfAborted(abortSignal);
  onProgress?.(2, 'Préparation du rendu cartographique…');

  await (document.fonts?.ready ?? Promise.resolve());
  throwIfAborted(abortSignal);
  await nextAnimationFrame();

  const template: SheetGeometry = geometry ?? { template: config.sheetTemplate };
  const { widthMm, heightMm, marginMm, mapTopMm, mapWidthMm, mapHeightMm, formatScale } =
    getPrintableSheetMetricsMm(config.format, config.orientation, template);

  const pxPerMm = dpi / 25.4;
  const totalPxW = Math.round(mapWidthMm * pxPerMm);
  const totalPxH = Math.round(mapHeightMm * pxPerMm);

  const safeScale = Math.max(100, config.scaleDenominator);
  const { widthM: groundWidthM, heightM: groundHeightM } = getGroundSizeMeters(
    config.format,
    config.orientation,
    safeScale,
    template,
  );

  // Projection active du mode mise en page (Web Mercator ou fuseau UTM/MGRS majoritaire).
  const projection = projectionOverride ?? resolveLayoutProjection(config.gridType, sheetCenter3857);
  const epsgCode = projection.code;
  const centerActive =
    epsgCode === 'EPSG:3857'
      ? sheetCenter3857
      : (transform(sheetCenter3857, 'EPSG:3857', epsgCode) as [number, number]);
  const mapExtent = computeSheetExtent(
    centerActive,
    epsgCode,
    config.format,
    config.orientation,
    safeScale,
    template,
  );

  const spanX = mapExtent[2] - mapExtent[0];
  const spanY = mapExtent[3] - mapExtent[1];
  const unitsPerDevicePx = spanX / totalPxW;
  // Niveau de détail du fond, toujours adapté à l'échelle : les tuiles sont chargées à la
  // résolution où un pixel de tuile mesure 0,28 mm sur le papier (pixel normalisé OGC, celui des
  // tuiles écran), puis agrandies à la résolution d'export. Textes et symboles du plan gardent
  // leur taille de lecture, et le nombre de tuiles est divisé par (DPI / 90,7)².
  const detailFactor = Math.max(1, (config.dpi * 0.28) / 25.4);
  const tileUnitsPerPx = unitsPerDevicePx * detailFactor;

  const longSideMeters = Math.max(groundWidthM, groundHeightM);
  const computedGrid = config.gridEnabled
    ? projection.isLocalTm && projection.gridCode
      ? computeUtmGridInProjection(
          mapExtent,
          projection.code,
          projection.gridCode,
          projection.zone as number,
          projection.hemisphere as 'N' | 'S',
          1000,
        )
      : projection.isUtm
      ? computeUtmNativeGrid(
          mapExtent,
          longSideMeters,
          config.gridType as 'mgrs' | 'utm',
          config.gridStep,
          projection.zone as number,
          projection.hemisphere as 'N' | 'S',
        )
      : computeCoordinateGrid(
          mapExtent,
          longSideMeters,
          config.gridType,
          config.gridStep,
        )
    : null;

  const now = new Date();
  const cartoucheMeta = buildCartoucheMeta(config, basemapId, projection, now);

  const sheetMetricsForMarginalia = { mapLeftMm: marginMm, mapTopMm, mapWidthMm, mapHeightMm };
  const transforms = createSheetTransforms(mapExtent, sheetMetricsForMarginalia, epsgCode, projection.gridCode);
  const marginDataStart = performance.now();
  let marginDataJob: { job: Promise<MarginData>; key: string; want: { elevation: boolean; boundaries: boolean } } | null = null;
  if (template.template === 'military' && (config.milBlocks.elevationGuide || config.milBlocks.boundaries)) {
    const want = { elevation: config.milBlocks.elevationGuide, boundaries: config.milBlocks.boundaries };
    const corners = [
      transforms.sheetMmToLonLat(marginMm, mapTopMm),
      transforms.sheetMmToLonLat(marginMm + mapWidthMm, mapTopMm + mapHeightMm),
      transforms.sheetMmToLonLat(marginMm, mapTopMm + mapHeightMm),
      transforms.sheetMmToLonLat(marginMm + mapWidthMm, mapTopMm),
    ].filter((c): c is [number, number] => c !== null);
    const key = marginDataKey(mapExtent, epsgCode, want);
    marginDataJob = {
      key,
      want,
      job: ensureMarginData(
        key,
        (u, v) => transforms.sheetMmToLonLat(marginMm + u * mapWidthMm, mapTopMm + v * mapHeightMm),
        {
          west: Math.min(...corners.map((c) => c[0])),
          east: Math.max(...corners.map((c) => c[0])),
          south: Math.min(...corners.map((c) => c[1])),
          north: Math.max(...corners.map((c) => c[1])),
        },
        want,
        mapWidthMm / mapHeightMm,
      ),
    };
  }

  const blockLimit = maxBlockPx();
  const cols = Math.max(1, Math.ceil(totalPxW / blockLimit));
  const rows = Math.max(1, Math.ceil(totalPxH / blockLimit));
  const totalBlocks = cols * rows;

  // Dimensionne d'emblée `hostEl` avant d'instancier OlMap (aucun warning 0x0 en console)
  const hostEl = document.createElement('div');
  hostEl.style.position = 'fixed';
  hostEl.style.left = '-16000px';
  hostEl.style.top = '-16000px';
  hostEl.style.width = '512px';
  hostEl.style.height = '512px';
  hostEl.style.visibility = 'hidden';
  hostEl.style.pointerEvents = 'none';
  hostEl.style.overflow = 'hidden';
  document.body.appendChild(hostEl);

  let currentBlockIdx = 0;
  let inWarmup = true;
  let latestStats: ExportTileStats = { requested: 0, settled: 0, failed: 0 };
  let lastTileActivity = performance.now();

  const onExportTileProgress = (tileStats: ExportTileStats): void => {
    latestStats = tileStats;
    lastTileActivity = performance.now();
    if (inWarmup || tileStats.requested <= 0) return;
    const blockBasePct = 8 + (currentBlockIdx / totalBlocks) * 78;
    const blockSpanPct = 78 / totalBlocks;
    const tileRatio = Math.min(1, tileStats.settled / Math.max(1, tileStats.requested));
    const pct = Math.min(86, Math.round(blockBasePct + tileRatio * blockSpanPct * 0.85));
    onProgress?.(
      pct,
      `Tuiles ${dpiLabel} (${tileStats.settled}/${tileStats.requested}) — bloc ${currentBlockIdx + 1}/${totalBlocks}…`,
    );
  };

  // Plan IGN vectoriel : dessiné directement à la résolution d'export (pixelRatio = facteur de
  // détail), textes et traits nets. En cas d'indisponibilité du style, repli sur le Plan IGN images.
  let useVector = basemapId === 'ign-plan-vecteur' || basemapId === 'dtm50';
  let exportBasemapLayer: BaseLayer | null = null;
  let tileGrid: TileGrid | null = null;
  if (basemapId === 'dtm50') {
    // Simili DTM50 : symboles en millimètres papier, rendus au facteur de détail de l'export.
    // Un pixel CSS de la vue d'export mesure 0,28 mm sur le papier à l'échelle demandée.
    onProgress?.(3, 'Préparation de la symbologie simili DTM50…');
    // Cultures et haies : tuiles PMTiles ou WFS, choisi avant de créer le fond.
    await Promise.all([loadMarginFonts(), loadDtm50Assets(), loadSiaObstacles(), loadAgriTilesStatus()]);
    const centerLat = toLonLat(sheetCenter3857)[1];
    const sourceFactor = epsgCode === 'EPSG:3857' ? 1 : Math.cos((centerLat * Math.PI) / 180);
    const dtm50Layer = createDtm50Basemap({
      sourceResolutionFactor: () => sourceFactor,
      pixelRatio: () => detailFactor,
      scaleDenominator: (resolution) => (safeScale * resolution) / tileUnitsPerPx,
      onTileProgress: onExportTileProgress,
    });
    exportBasemapLayer = dtm50Layer;
    const firstDtm50 = dtm50MainLayer(dtm50Layer);
    tileGrid = firstDtm50.getSource()?.getTileGrid() ?? null;
  } else if (useVector) {
    onProgress?.(3, 'Chargement du style Plan IGN vectoriel…');
    const vector = createExportPlanIgnVectorLayer(onExportTileProgress);
    try {
      const source = await Promise.race([
        vector.ready,
        new Promise<never>((_, reject) =>
          window.setTimeout(() => reject(new Error('Délai dépassé')), 20000),
        ),
      ]);
      exportBasemapLayer = vector.layer;
      tileGrid = source.getTileGrid();
    } catch (err) {
      console.warn('[SIG-Graticule] Plan IGN vectoriel indisponible, repli sur les tuiles images :', err);
      useVector = false;
    }
  }
  if (!exportBasemapLayer) {
    const rasterLayer = createExportBasemapLayer(
      basemapId === 'ign-plan-vecteur' || basemapId === 'dtm50' ? 'ign-plan' : basemapId,
      onExportTileProgress,
      abortSignal,
      1,
    );
    exportBasemapLayer = rasterLayer;
    tileGrid = rasterLayer.getSource()?.getTileGrid() ?? null;
  }
  // Marge de rendu autour de chaque bloc (pixels CSS) pour que les étiquettes proches d'une
  // jointure soient placées avec le même contexte dans les deux blocs voisins.
  const blockPadCss = useVector ? 96 : 0;

  // Garde-fou : estime le nombre de tuiles nécessaires avant de lancer le rendu mosaïque,
  // et avertit si l'export s'annonce particulièrement lourd (ex. A0 au 1:100 000 à 300 DPI,
  // soit ~115,6 km × 80,8 km : plusieurs milliers de tuiles).
  const estimatedTiles = tileGrid
    ? estimateExportTileCount(
        tileGrid,
        epsgCode,
        centerActive,
        sheetCenter3857,
        tileUnitsPerPx,
        groundWidthM,
        groundHeightM,
      )
    : 0;
  if (estimatedTiles > MAX_EXPORT_TILES_WARNING) {
    console.warn(
      `[SIG-Graticule] Export PDF ${dpiLabel} : environ ${estimatedTiles} tuiles à charger ` +
        `(${config.format} ${config.orientation}, 1:${safeScale}). L'export peut être long et ` +
        `solliciter fortement le serveur de tuiles.`,
    );
    onProgress?.(
      3,
      `Avertissement : environ ${estimatedTiles} tuiles à charger (export volumineux)…`,
    );
  }

  // `pixelRatio: 1` + `unitsPerDevicePx` garantit le chargement du vrai niveau WMTS 300 DPI (ex. z=17 au 1/10 000)
  const exportView = new View({
    projection: epsgCode,
    center: centerActive,
    resolution: unitsPerDevicePx,
    constrainResolution: false,
  });

  const exportMap = new OlMap({
    target: hostEl,
    pixelRatio: useVector ? detailFactor : 1,
    maxTilesLoading: 64,
    interactions: [],
    controls: [],
    layers: [exportBasemapLayer],
    view: exportView,
  });

  const blockCanvas = document.createElement('canvas');
  const blockCtx = blockCanvas.getContext('2d');
  if (!blockCtx) {
    exportMap.setTarget(undefined);
    hostEl.remove();
    throw new Error('Impossible d’allouer le contexte Canvas 2D pour l’export PDF 300 DPI.');
  }

  const blocks: PdfRasterBlock[] = [];

  try {
    // Pré-chargement d'aperçu basse résolution sur toute l'emprise (garantit un fond de secours sans trou blanc)
    onProgress?.(5, 'Préchargement de la couverture globale anti-trou blanc…');
    const warmupW = 512;
    const warmupH = Math.max(256, Math.round((spanY / spanX) * warmupW));
    hostEl.style.width = `${warmupW}px`;
    hostEl.style.height = `${warmupH}px`;
    exportMap.setSize([warmupW, warmupH]);
    exportView.setCenter(centerActive);
    exportView.setResolution(Math.max(spanX / warmupW, unitsPerDevicePx * 4));
    await waitForMapRenderComplete(exportMap, abortSignal, 4000);
    inWarmup = false;
    if (useVector) {
      // Les polices des toponymes sont chargées à la volée : on attend qu'elles soient prêtes
      // pour ne pas figer une police de repli dans le PDF.
      await Promise.race([
        document.fonts.ready,
        new Promise((resolve) => window.setTimeout(resolve, 5000)),
      ]);
    }

    const failedDuringWarmup = latestStats.failed;

    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        throwIfAborted(abortSignal);
        currentBlockIdx = row * cols + col;
        const pctStart = Math.round(8 + (currentBlockIdx / totalBlocks) * 78);
        onProgress?.(
          pctStart,
          `Rendu du fond ${dpiLabel} — bloc ${currentBlockIdx + 1} sur ${totalBlocks}…`,
        );

        const px0 = Math.round((col * totalPxW) / cols);
        const px1Base = Math.round(((col + 1) * totalPxW) / cols);
        const py0 = Math.round((row * totalPxH) / rows);
        const py1Base = Math.round(((row + 1) * totalPxH) / rows);

        const px1 = col < cols - 1 ? Math.min(totalPxW, px1Base + 2) : px1Base;
        const py1 = row < rows - 1 ? Math.min(totalPxH, py1Base + 2) : py1Base;

        const blockPxW = Math.max(2, px1 - px0);
        const blockPxH = Math.max(2, py1 - py0);

        const bMinX = mapExtent[0] + (px0 / totalPxW) * spanX;
        const bMaxY = mapExtent[3] - (py0 / totalPxH) * spanY;
        const centerX = bMinX + (blockPxW / 2) * unitsPerDevicePx;
        const centerY = bMaxY - (blockPxH / 2) * unitsPerDevicePx;

        // Rendu du fond à la résolution des tuiles retenue (plus grossière en mode « échelle »),
        // puis agrandissement lissé à la taille du bloc lors de la composition.
        const renderW = Math.max(2, Math.ceil(blockPxW / detailFactor));
        const renderH = Math.max(2, Math.ceil(blockPxH / detailFactor));
        const hostW = renderW + 2 * blockPadCss;
        const hostH = renderH + 2 * blockPadCss;
        hostEl.style.width = `${hostW}px`;
        hostEl.style.height = `${hostH}px`;
        exportMap.setSize([hostW, hostH]);
        exportView.setResolution(tileUnitsPerPx);
        exportView.setCenter([centerX, centerY]);

        // Attente de TOUTES les tuiles du bloc : sans quoi des zones restent sur le fond de
        // secours d'un autre niveau de zoom (mosaïque de niveaux dans le PDF). L'attente ne
        // s'arrête que si plus aucune tuile n'arrive pendant 30 s (serveur muet), 3 min au plus.
        await waitForTilesSettled(exportMap, abortSignal, () => lastTileActivity, 30000, 180000);
        throwIfAborted(abortSignal);
        const pctDone = Math.round(8 + ((currentBlockIdx + 0.9) / totalBlocks) * 78);
        onProgress?.(pctDone, `Composition et compression du bloc ${currentBlockIdx + 1} sur ${totalBlocks}…`);
        await nextAnimationFrame();

        blockCanvas.width = blockPxW;
        blockCanvas.height = blockPxH;
        blockCtx.setTransform(1, 0, 0, 1, 0, 0);
        // Simili DTM50 : fond papier blanc (le gris clair signale ailleurs une zone sans tuile).
        blockCtx.fillStyle = basemapId === 'dtm50' ? '#ffffff' : '#f4f4f6';
        blockCtx.fillRect(0, 0, blockPxW, blockPxH);

        const upscale = blockPxW / renderW;
        compositeOlLayersToBlockCanvas(hostEl, blockCtx, blockPxW, upscale, blockPadCss * upscale);

        const jpegBytes = await canvasToJpegBytes(blockCanvas, 0.92);
        blocks.push({
          jpegBytes,
          xMm: marginMm + (px0 / totalPxW) * mapWidthMm,
          yMm: mapTopMm + (py0 / totalPxH) * mapHeightMm,
          wMm: ((px1 - px0) / totalPxW) * mapWidthMm,
          hMm: ((py1 - py0) / totalPxH) * mapHeightMm,
        });

        await nextAnimationFrame();
      }
    }

    // Ne comptabilise que les éventuelles tuiles 300 DPI définitivement en échec après relances
    latestStats.failed = Math.max(0, latestStats.failed - failedDuringWarmup);
  } finally {
    exportMap.setTarget(undefined);
    hostEl.remove();
  }

  throwIfAborted(abortSignal);
  onProgress?.(90, 'Assemblage vectoriel hors-thread (géométries, MGRS, cartouche Graticule)…');
  await nextAnimationFrame();

  const toSheetMm = (c: [number, number]): [number, number] => [
    marginMm + ((c[0] - mapExtent[0]) / spanX) * mapWidthMm,
    mapTopMm + ((mapExtent[3] - c[1]) / spanY) * mapHeightMm,
  ];

  const allFeatures = vectorSource.getFeatures();
  const vectorFeatures = serializeFeaturesForPdf(
    allFeatures,
    mapExtent,
    marginMm,
    mapWidthMm,
    mapHeightMm,
    mapTopMm,
  );

  // Le filtrage topologique de légende opère en WGS84 à partir de l'emprise Web Mercator
  // native (même empreinte géographique que l'emprise reprojetée en UTM).
  const legendExtent3857 = computeSheetExtent3857(
    sheetCenter3857,
    config.format,
    config.orientation,
    safeScale,
    template,
  );
  const orderedLegendEntries = applyLegendOrder(
    extractLegendEntries(
      allFeatures,
      legendCustomLabels,
      config.legendFilterExtent ? legendExtent3857 : null,
      epsgCode,
    ),
    config.legendOrder,
  );
  const legendEntries = filterHiddenLegendEntries(
    orderedLegendEntries,
    config.hiddenLegendSignatures,
  );
  // Aucune entrée visible alors que des symboles existent : pas d'encadré de légende vide.
  const allLegendEntriesHidden =
    orderedLegendEntries.length > 0 && legendEntries.length === 0;

  // Données d'habillage (altitudes, limites) : lancées dès le début de l'export (en parallèle du
  // fond), attendues ici. Au-delà du délai, ce qui est arrivé est utilisé (relief seul, par ex.).
  let marginData: MarginData = { elevation: null, boundaries: null };
  if (marginDataJob) {
    onProgress?.(91, 'Chargement des altitudes et des limites administratives…');
    const remaining = Math.max(2000, MARGIN_DATA_EXPORT_TIMEOUT_MS - (performance.now() - marginDataStart));
    let dataTimer = 0;
    const timeout = new Promise<null>((resolve) => {
      dataTimer = window.setTimeout(() => resolve(null), remaining);
    });
    const got = await Promise.race([marginDataJob.job, timeout]);
    window.clearTimeout(dataTimer);
    const snap = got ?? getCachedMarginData(marginDataJob.key, marginDataJob.want);
    marginData = { elevation: snap.elevation, boundaries: snap.boundaries, regions: snap.regions, hydro: snap.hydro };
    throwIfAborted(abortSignal);
  }

  // Police étroite de l'habillage militaire : chargée avant la mesure des textes, puis
  // incorporée au PDF pour que les largeurs calculées correspondent au rendu.
  const marginFonts =
    template.template === 'military' && (await loadMarginFonts()) ? await marginFontsForPdf() : null;

  // Habillage hors-cadre du gabarit militaire, calculé ici (mesure des textes, WMM, MGRS)
  const marginalia =
    template.template === 'military'
      ? buildMilitaryMarginalia({
          config,
          sheet: {
            widthMm,
            heightMm,
            mapLeftMm: marginMm,
            mapTopMm,
            mapWidthMm,
            mapHeightMm,
            formatScale,
          },
          ...transforms,
          projection: { isUtm: projection.isUtm, zone: projection.zone, hemisphere: projection.hemisphere },
          mtm: mtm ?? null,
          data: marginData,
          legendEntries: allLegendEntriesHidden ? [] : legendEntries,
          basemapCredits: basemapCredits(basemapId),
          date: now,
        })
      : undefined;

  const workerPayload: PdfWorkerPayload = {
    format: config.format,
    orientation: config.orientation,
    scaleDenominator: safeScale,
    dpi,
    epsgCode,
    proj4Definition: projection.proj4Definition,
    widthMm,
    heightMm,
    marginMm,
    mapTopMm,
    sheetTemplate: template.template,
    neatlineInMarginalia: Boolean(mtm),
    marginalia,
    marginFonts,
    mapWidthMm,
    mapHeightMm,
    formatScale,
    blocks,
    features: vectorFeatures,
    labelDeclutter: config.labelDeclutter,
    grid: {
      enabled: config.gridEnabled && computedGrid !== null,
      color: config.gridColor,
      opacity: config.gridOpacity,
      lineStyle: config.gridLineStyle,
      haloEnabled: config.gridHaloEnabled,
      labelsEnabled: config.gridLabelsEnabled,
      font: config.gridFont,
      labelSizePx: config.gridLabelSize,
      polylines: computedGrid
        ? computedGrid.polylines.map((pl) => ({
            ptsMm: pl.coords.map(toSheetMm),
            isMajor: pl.isMajor,
          }))
        : [],
      ticks: computedGrid
        ? computedGrid.ticks.map((t) => {
            const [xMm, yMm] = toSheetMm(t.coord);
            return {
              side: t.side,
              xMm,
              yMm,
              prefixLabel: t.prefixLabel,
              label: t.label,
              isMajor: t.isMajor,
            };
          })
        : [],
      cornerBadges: computedGrid ? computedGrid.cornerBadges : [],
    },
    north: {
      enabled: config.northEnabled,
      style: config.northStyle,
      position: config.northPosition,
      sizeUnits: config.northSize,
    },
    legend: {
      enabled: config.legendEnabled && !allLegendEntriesHidden,
      title: config.legendTitle,
      position: config.legendPosition,
      entries: legendEntries,
    },
    cartouche: cartoucheMeta,
  };

  const pdfBuffer = await assemblePdfInWorker(workerPayload, abortSignal);
  throwIfAborted(abortSignal);

  onProgress?.(98, 'Préparation du téléchargement PDF…');
  await nextAnimationFrame();

  // Nom de fichier : titre, feuille (coupure MTM ou format ISO), échelle, date et heure
  // (HHMMSS) de l'export, résolution. Ex. carte-camp_MTM-2221-1_1-50000_2026-12-02_165712_300dpi.pdf
  const orientSlug = config.orientation === 'landscape' ? 'paysage' : 'portrait';
  const titleSlug = slugifyFilenamePart(cartoucheMeta.mapTitle);
  const sheetSlug = mtm
    ? `MTM-${slugifyFilenamePart(mtm.sheet.number)}`
    : `${config.format}-${orientSlug}`;
  const timeSlug = [now.getHours(), now.getMinutes(), now.getSeconds()]
    .map((v) => String(v).padStart(2, '0'))
    .join('');
  const fileName = `carte-${titleSlug}_${sheetSlug}_1-${safeScale}_${formatDateIso(now)}_${timeSlug}_${config.dpi}dpi.pdf`;

  const pdfBlob = new Blob([pdfBuffer], { type: 'application/pdf' });
  const blobUrl = URL.createObjectURL(pdfBlob);
  const downloadLink = document.createElement('a');
  downloadLink.href = blobUrl;
  downloadLink.download = fileName;
  downloadLink.style.display = 'none';
  document.body.appendChild(downloadLink);
  downloadLink.click();
  downloadLink.remove();
  window.setTimeout(() => URL.revokeObjectURL(blobUrl), 15000);

  onProgress?.(100, `PDF généré (${fileName})`);

  return {
    fileName,
    fileSizeBytes: pdfBlob.size,
    widthMm,
    heightMm,
    mapWidthMm,
    mapHeightMm,
    scaleDenominator: safeScale,
    dpi,
    blocksRendered: totalBlocks,
    failedTiles: latestStats.failed,
    estimatedTiles,
  };
}
