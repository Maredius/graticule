import type { FrameState } from 'ol/Map.js';
import OlMap from 'ol/Map.js';
import View from 'ol/View.js';
import { RASTER_STAGES, VECTOR_STAGES, createTilePassProgress, mapProgressPct, neverBackwards } from './export-progress.ts';
import { createGridGaps } from './grid-gaps.ts';
import type TileGrid from 'ol/tilegrid/TileGrid.js';
import { getPointResolution, toLonLat, transform } from 'ol/proj.js';

import type { PrintLayoutConfig, SheetGeometry } from '../types.ts';
import { encodeIndexedPng, quantizeToPalette } from './palette-png.ts';
import { basemapCredits, basemapSourceYears, createDtm50Basemap, dtm50MainLayer, labelCanvases, type ExportTileStats } from '../map/basemaps.ts';
import { loadDtm50Assets } from '../map/dtm50/pictos.ts';
import { loadSiaObstacles } from '../map/dtm50/obstacles.ts';
import { loadAgriTilesStatus } from '../map/dtm50/agri-tiles.ts';
import { loadPlanIgnStatus } from '../map/dtm50/plan-ign-tiles.ts';
import { dataWarnings, settleTilesetDates, tilesetInfos } from '../map/dtm50/data-sources.ts';
import { computeSheetExtent, getGroundSizeMeters, getPrintableSheetMetricsMm } from '../layout/paper-math.ts';
import {
  computeCoordinateGrid,
  computeUtmGridInProjection,
  computeUtmNativeGrid,
} from '../layout/grid-engine.ts';
import { buildMilitaryMarginalia, createSheetTransforms } from '../layout/military-marginalia.ts';
import { loadMarginFonts, marginFontsForPdf } from '../layout/margin-fonts.ts';
import type { DtmSheet } from '../layout/sheet-index.ts';
import { type MarginData, type MarginWant, ensureMarginData, getCachedMarginData, marginDataKey } from '../layout/margin-data.ts';
import { type LayoutProjection, resolveLayoutProjection } from '../map/projection.ts';
import { installRecorders } from './vector-export.ts';
import { type GeoTiffInput, geoTiffProjectionOf } from './geotiff.ts';
import type {
  VectorMapBody,
  PdfRasterBlock,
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
  /** Géométrie de feuille (cadre utile imposé par la coupure DTM). */
  geometry: SheetGeometry;
  /** Feuille DTM sur laquelle la carte est calée. */
  dtm: { sheet: DtmSheet; adjoining: string[] };
  /** Projection de la feuille (Mercator transverse locale de la coupure DTM). */
  projection?: LayoutProjection;
  sheetCenter3857: [number, number];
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
  /** Données absentes de la feuille ou trop anciennes, à signaler. */
  dataWarnings: string[];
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

function formatDateIso(d: Date): string {
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Laisse le navigateur afficher la page (barre d'avancement) avant un calcul bloquant. Le rappel
 * de `requestAnimationFrame` s'exécute avant l'affichage : on reprend dans la tâche suivante.
 */
function nextPaint(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => window.setTimeout(resolve, 0));
  });
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('Export PDF annulé par l’utilisateur.', 'AbortError');
  }
}

/**
 * Attente de `promise` interrompue dès l'annulation de l'export (rejet `AbortError`) : les
 * attentes longues (données d'habillage, jusqu'à 40 s) ne retardent plus l'annulation.
 */
function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  throwIfAborted(signal);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Export PDF annulé par l’utilisateur.', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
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
  /** Canevas à recopier (tous ceux du fond par défaut). */
  canvases: Iterable<HTMLCanvasElement> = hostEl.querySelectorAll<HTMLCanvasElement>('.ol-layer canvas, canvas.ol-layer'),
): void {
  outCtx.save();
  outCtx.imageSmoothingEnabled = true;
  outCtx.imageSmoothingQuality = 'high';

  for (const canvas of canvases) {
    if (canvas.width <= 0 || canvas.height <= 0) continue;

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
  }

  outCtx.restore();
}

/** Encodage d'un bloc du fond en PNG indexé (palette de 256 couleurs au plus). */
function encodeBlock(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D): Uint8Array {
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return encodeIndexedPng(quantizeToPalette(img));
}

/** Compression du GeoTIFF dans un Worker (l'image RVB lui est transférée). */
function encodeGeoTiffInWorker(
  input: GeoTiffInput,
  abortSignal: AbortSignal | undefined,
  onRatio: (ratio: number) => void,
): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./geotiff-worker.ts', import.meta.url), { type: 'module' });
    const finish = () => {
      abortSignal?.removeEventListener('abort', onAbort);
      worker.terminate();
    };
    const onAbort = () => {
      finish();
      reject(new DOMException('Export annulé par l’utilisateur.', 'AbortError'));
    };
    if (abortSignal?.aborted) return onAbort();
    abortSignal?.addEventListener('abort', onAbort, { once: true });
    worker.onmessage = (evt: MessageEvent<{ type: string; ratio?: number; buffer?: ArrayBuffer; message?: string }>) => {
      const m = evt.data;
      if (m.type === 'progress') {
        onRatio(m.ratio ?? 0);
        return;
      }
      finish();
      if (m.type === 'done' && m.buffer) resolve(m.buffer);
      else reject(new Error(m.message || 'Échec de l’encodage GeoTIFF.'));
    };
    worker.onerror = (err) => {
      finish();
      reject(new Error(err.message || 'Erreur interne du Worker GeoTIFF.'));
    };
    worker.postMessage(input, [input.rgb.buffer]);
  });
}

function downloadBlob(blob: Blob, fileName: string): void {
  const blobUrl = URL.createObjectURL(blob);
  const downloadLink = document.createElement('a');
  downloadLink.href = blobUrl;
  downloadLink.download = fileName;
  downloadLink.style.display = 'none';
  document.body.appendChild(downloadLink);
  downloadLink.click();
  downloadLink.remove();
  window.setTimeout(() => URL.revokeObjectURL(blobUrl), 15000);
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

    const transferList: Transferable[] = payload.blocks.map((b) => b.bytes.buffer);
    for (const img of payload.vectorMap?.images ?? []) {
      if (!transferList.includes(img.rgba.buffer)) transferList.push(img.rgba.buffer);
    }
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
    dtm,
    projection: projectionOverride,
    sheetCenter3857,
    abortSignal,
  } = options;
  const onProgress = options.onProgress && neverBackwards(options.onProgress);

  const dpi = config.dpi;
  const dpiLabel = `${dpi} DPI`;

  throwIfAborted(abortSignal);
  onProgress?.(2, 'Préparation du rendu cartographique…');

  await (document.fonts?.ready ?? Promise.resolve());
  throwIfAborted(abortSignal);
  await nextPaint();

  const template: SheetGeometry = geometry;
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
  // Fond vectoriel : même niveau de tuiles et mêmes symboles, mais dessinés en objets PDF (un
  // pixel CSS de la vue = 0,28 mm de papier, sans rastérisation : rapport de pixels 1).
  const vectorMode = config.exportFormat === 'vector';
  // GeoTIFF : le fond du cadre cartographique seul (ni quadrillage ni habillage), rendu comme
  // le PDF image puis géoréférencé.
  const geotiffMode = config.exportFormat === 'geotiff';
  const renderPixelRatio = vectorMode ? 1 : detailFactor;
  const stages = vectorMode ? VECTOR_STAGES : RASTER_STAGES;

  const longSideMeters = Math.max(groundWidthM, groundHeightM);
  const computedGrid =
    projection.isLocalTm && projection.gridCode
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
        );

  const now = new Date();
  const series = safeScale === 50000 ? 'DTM50' : 'DTM100';

  const sheetMetricsForMarginalia = { mapLeftMm: marginMm, mapTopMm, mapWidthMm, mapHeightMm };
  const transforms = createSheetTransforms(mapExtent, sheetMetricsForMarginalia, epsgCode, projection.gridCode);
  const marginDataStart = performance.now();
  let marginDataJob: { job: Promise<MarginData>; key: string; want: MarginWant } | null = null;
  if (!geotiffMode && (config.milBlocks.elevationGuide || config.milBlocks.boundaries || config.milBlocks.objectives)) {
    const want: MarginWant = {
      elevation: config.milBlocks.elevationGuide,
      boundaries: config.milBlocks.boundaries,
      network: config.milBlocks.objectives,
    };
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
  // Passe de rendu en cours (aucune pendant le préchargement et entre deux blocs).
  let tilePass: ((pending: number) => number) | null = null;
  let tileQueue: FrameState['tileQueue'] | null = null;
  let latestStats: ExportTileStats = { requested: 0, settled: 0, failed: 0 };
  let lastTileActivity = performance.now();

  const onExportTileProgress = (tileStats: ExportTileStats): void => {
    latestStats = tileStats;
    lastTileActivity = performance.now();
    if (!tilePass || !tileQueue || tileStats.requested <= 0) return;
    const tileRatio = tilePass(tileQueue.getCount() + tileQueue.getTilesLoading());
    const pct = vectorMode
      ? mapProgressPct(stages, 0, 1, tileRatio)
      : mapProgressPct(stages, currentBlockIdx, totalBlocks, tileRatio * 0.85);
    onProgress?.(
      pct,
      vectorMode
        ? `Tuiles du fond vectoriel (${tileStats.settled}/${tileStats.requested})…`
        : `Tuiles ${dpiLabel} (${tileStats.settled}/${tileStats.requested}) — bloc ${currentBlockIdx + 1}/${totalBlocks}…`,
    );
  };

  // Fond DTM50 : symboles en millimètres papier, rendus au facteur de détail de l'export.
  // Un pixel CSS de la vue d'export mesure 0,28 mm sur le papier à l'échelle demandée.
  onProgress?.(3, 'Préparation de la symbologie DTM50…');
  // Cultures et haies : tuiles PMTiles ou WFS, choisi avant de créer le fond.
  await abortable(Promise.all([loadMarginFonts(), loadDtm50Assets(), loadSiaObstacles(), loadAgriTilesStatus(), loadPlanIgnStatus()]), abortSignal);
  const centerLat = toLonLat(sheetCenter3857)[1];
  const sourceFactor = epsgCode === 'EPSG:3857' ? 1 : Math.cos((centerLat * Math.PI) / 180);
  const exportBasemapLayer = createDtm50Basemap({
    sourceResolutionFactor: () => sourceFactor,
    pixelRatio: () => renderPixelRatio,
    renderMode: vectorMode ? 'vector' : 'hybrid',
    scaleDenominator: (resolution) => (safeScale * resolution) / tileUnitsPerPx,
    onTileProgress: onExportTileProgress,
    viewProjection: () => epsgCode,
  });
  const tileGrid: TileGrid | null = dtm50MainLayer(exportBasemapLayer).getSource()?.getTileGrid() ?? null;
  // Marge de rendu autour de chaque bloc (pixels CSS) pour que les étiquettes proches d'une
  // jointure soient placées avec le même contexte dans les deux blocs voisins.
  const blockPadCss = 96;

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
    pixelRatio: renderPixelRatio,
    maxTilesLoading: 64,
    interactions: [],
    controls: [],
    layers: [exportBasemapLayer],
    view: exportView,
  });
  exportMap.on('postrender', (evt) => {
    tileQueue = evt.frameState?.tileQueue ?? tileQueue;
  });

  const blockCanvas = document.createElement('canvas');
  const blockCtx = blockCanvas.getContext('2d');
  if (!blockCtx) {
    exportMap.setTarget(undefined);
    hostEl.remove();
    throw new Error('Impossible d’allouer le contexte Canvas 2D pour l’export PDF 300 DPI.');
  }

  const blocks: PdfRasterBlock[] = [];
  const toSheetMm = (c: [number, number]): [number, number] => [
    marginMm + ((c[0] - mapExtent[0]) / spanX) * mapWidthMm,
    mapTopMm + ((mapExtent[3] - c[1]) / spanY) * mapHeightMm,
  ];
  const gridLines = (computedGrid?.polylines ?? []).map((pl) => ({ ptsMm: pl.coords.map(toSheetMm), isMajor: pl.isMajor }));
  const gridGaps = createGridGaps(vectorMode || geotiffMode ? [] : gridLines);
  const geoRgb = geotiffMode ? new Uint8Array(totalPxW * totalPxH * 3) : null;
  let vectorMap: VectorMapBody | null = null;
  const vectorRecorders = vectorMode
    ? (() => {
        const hostW = Math.ceil(spanX / tileUnitsPerPx) + 2 * blockPadCss;
        const hostH = Math.ceil(spanY / tileUnitsPerPx) + 2 * blockPadCss;
        return {
          hostW,
          hostH,
          rec: installRecorders(exportBasemapLayer, {
            mmPerCss: (mapWidthMm * tileUnitsPerPx) / spanX,
            u0: hostW / 2 - spanX / (2 * tileUnitsPerPx),
            v0: hostH / 2 - spanY / (2 * tileUnitsPerPx),
            mapLeftMm: marginMm,
            mapTopMm,
            pageWidthMm: widthMm,
            pageHeightMm: heightMm,
          }),
        };
      })()
    : null;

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
    // Les polices des toponymes sont chargées à la volée : on attend qu'elles soient prêtes
    // pour ne pas figer une police de repli dans le PDF.
    await abortable(
      Promise.race([document.fonts.ready, new Promise((resolve) => window.setTimeout(resolve, 5000))]),
      abortSignal,
    );

    const failedDuringWarmup = latestStats.failed;

    if (vectorRecorders) {
      // Feuille entière en une seule image, enregistrée en objets PDF.
      const { hostW, hostH, rec } = vectorRecorders;
      currentBlockIdx = 0;
      onProgress?.(stages.mapStart, 'Chargement des tuiles du fond vectoriel…');
      hostEl.style.width = `${hostW}px`;
      hostEl.style.height = `${hostH}px`;
      exportMap.setSize([hostW, hostH]);
      exportView.setResolution(tileUnitsPerPx);
      exportView.setCenter(centerActive);
      tilePass = createTilePassProgress();
      await waitForTilesSettled(exportMap, abortSignal, () => lastTileActivity, 30000, 300000);
      tilePass = null;
      throwIfAborted(abortSignal);
      onProgress?.(stages.mapEnd, 'Conversion du fond en objets PDF…');
      await nextPaint();
      rec.record(exportMap);
      vectorMap = rec.collect(hostEl);
      console.log('[SIG-Graticule] Fond vectoriel :', JSON.stringify(vectorMap.stats));
    }

    for (let row = 0; row < (vectorMode ? 0 : rows); row++) {
      for (let col = 0; col < cols; col++) {
        throwIfAborted(abortSignal);
        currentBlockIdx = row * cols + col;
        onProgress?.(
          mapProgressPct(stages, currentBlockIdx, totalBlocks, 0),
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
        tilePass = createTilePassProgress();
        await waitForTilesSettled(exportMap, abortSignal, () => lastTileActivity, 30000, 180000);
        tilePass = null;
        throwIfAborted(abortSignal);
        onProgress?.(
          mapProgressPct(stages, currentBlockIdx, totalBlocks, 0.9),
          `Composition et compression du bloc ${currentBlockIdx + 1} sur ${totalBlocks}…`,
        );
        await nextPaint();

        blockCanvas.width = blockPxW;
        blockCanvas.height = blockPxH;
        blockCtx.setTransform(1, 0, 0, 1, 0, 0);
        blockCtx.fillStyle = '#ffffff';
        blockCtx.fillRect(0, 0, blockPxW, blockPxH);

        const upscale = blockPxW / renderW;
        compositeOlLayersToBlockCanvas(hostEl, blockCtx, blockPxW, upscale, blockPadCss * upscale);

        if (geoRgb) {
          // Fond seul, sans quadrillage : copie du bloc (sans son recouvrement de 2 px).
          const keepW = px1Base - px0;
          const keepH = py1Base - py0;
          const data = blockCtx.getImageData(0, 0, keepW, keepH).data;
          for (let y = 0; y < keepH; y++) {
            let o = ((py0 + y) * totalPxW + px0) * 3;
            let i = y * keepW * 4;
            for (let x = 0; x < keepW; x++, i += 4, o += 3) {
              geoRgb[o] = data[i];
              geoRgb[o + 1] = data[i + 1];
              geoRgb[o + 2] = data[i + 2];
            }
          }
          await nextPaint();
          continue;
        }
        const bytes = encodeBlock(blockCanvas, blockCtx);
        // Écritures seules : le quadrillage s'interrompt dessous.
        blockCtx.setTransform(1, 0, 0, 1, 0, 0);
        blockCtx.clearRect(0, 0, blockPxW, blockPxH);
        compositeOlLayersToBlockCanvas(hostEl, blockCtx, blockPxW, upscale, blockPadCss * upscale, labelCanvases(hostEl));
        gridGaps.hide({
          data: blockCtx.getImageData(0, 0, blockPxW, blockPxH).data,
          width: blockPxW,
          height: blockPxH,
          xMm: marginMm + (px0 / totalPxW) * mapWidthMm,
          yMm: mapTopMm + (py0 / totalPxH) * mapHeightMm,
          pxPerMm: totalPxW / mapWidthMm,
        });
        blocks.push({
          bytes,
          format: 'PNG',
          xMm: marginMm + (px0 / totalPxW) * mapWidthMm,
          yMm: mapTopMm + (py0 / totalPxH) * mapHeightMm,
          wMm: ((px1 - px0) / totalPxW) * mapWidthMm,
          hMm: ((py1 - py0) / totalPxH) * mapHeightMm,
        });

        await nextPaint();
      }
    }

    // Ne comptabilise que les éventuelles tuiles 300 DPI définitivement en échec après relances
    latestStats.failed = Math.max(0, latestStats.failed - failedDuringWarmup);
  } finally {
    exportMap.setTarget(undefined);
    hostEl.remove();
  }

  throwIfAborted(abortSignal);

  // Nom de fichier : série, feuille, titre, date et heure (HHMMSS) de l'export, résolution.
  // Ex. DTM50_2221-1_caen_2026-12-02_165712_300dpi.pdf
  const title = config.mapTitle.trim();
  const titleSlug = title ? `_${slugifyFilenamePart(title)}` : '';
  const timeSlug = [now.getHours(), now.getMinutes(), now.getSeconds()]
    .map((v) => String(v).padStart(2, '0'))
    .join('');
  const resolutionSlug = vectorMode ? 'vectoriel' : `${config.dpi}dpi`;
  const baseName = `${series}_${slugifyFilenamePart(dtm.sheet.number)}${titleSlug}_${formatDateIso(now)}_${timeSlug}_${resolutionSlug}`;

  if (geoRgb) {
    onProgress?.(88, 'Compression du GeoTIFF…');
    const tiff = await encodeGeoTiffInWorker(
      {
        width: totalPxW,
        height: totalPxH,
        rgb: geoRgb,
        originX: mapExtent[0],
        originY: mapExtent[3],
        pixelSizeX: unitsPerDevicePx,
        pixelSizeY: spanY / totalPxH,
        projection: geoTiffProjectionOf(epsgCode, projection.proj4Definition),
        dpi,
        description: `${[series, dtm.sheet.number, title].filter(Boolean).join(' ')} — 1:${safeScale} — cadre cartographique`,
      },
      abortSignal,
      (ratio) => onProgress?.(Math.round(88 + ratio * 10), 'Compression du GeoTIFF…'),
    );
    throwIfAborted(abortSignal);
    const fileName = `${baseName}.tif`;
    const blob = new Blob([tiff], { type: 'image/tiff' });
    downloadBlob(blob, fileName);
    onProgress?.(100, `GeoTIFF généré (${fileName})`);
    return {
      fileName,
      fileSizeBytes: blob.size,
      widthMm,
      heightMm,
      mapWidthMm,
      mapHeightMm,
      scaleDenominator: safeScale,
      dpi,
      blocksRendered: totalBlocks,
      failedTiles: latestStats.failed,
      dataWarnings: dataWarnings(tilesetInfos(), now),
      estimatedTiles,
    };
  }

  onProgress?.(stages.assembly, 'Préparation du carroyage et de l’habillage…');
  await nextPaint();



  // Données d'habillage (altitudes, limites) : lancées dès le début de l'export (en parallèle du
  // fond), attendues ici. Au-delà du délai, ce qui est arrivé est utilisé (relief seul, par ex.).
  let marginData: MarginData = { elevation: null, boundaries: null };
  if (marginDataJob) {
    onProgress?.(stages.marginData, 'Chargement des altitudes et des limites administratives…');
    const remaining = Math.max(2000, MARGIN_DATA_EXPORT_TIMEOUT_MS - (performance.now() - marginDataStart));
    let dataTimer = 0;
    const timeout = new Promise<null>((resolve) => {
      dataTimer = window.setTimeout(() => resolve(null), remaining);
    });
    let got: Awaited<typeof marginDataJob.job> | null;
    try {
      got = await abortable(Promise.race([marginDataJob.job, timeout]), abortSignal);
    } finally {
      window.clearTimeout(dataTimer);
    }
    const snap = got ?? getCachedMarginData(marginDataJob.key, marginDataJob.want);
    marginData = { elevation: snap.elevation, boundaries: snap.boundaries, regions: snap.regions, hydro: snap.hydro };
    throwIfAborted(abortSignal);
  }

  // Police étroite de l'habillage militaire : chargée avant la mesure des textes, puis
  // incorporée au PDF pour que les largeurs calculées correspondent au rendu.
  const marginFonts = (await abortable(loadMarginFonts(), abortSignal)) ? await abortable(marginFontsForPdf(), abortSignal) : null;

  // Dates des sources, normalement lues depuis longtemps : la marge les cite.
  await abortable(settleTilesetDates(10_000), abortSignal);

  // Habillage hors-cadre, calculé ici (mesure des textes, WMM, MGRS)
  const marginalia = buildMilitaryMarginalia({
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
          dtm,
          data: marginData,
          basemapCredits: basemapCredits(),
          sourceYears: basemapSourceYears(),
          date: now,
        });

  const workerPayload: PdfWorkerPayload = {
    title: [series, dtm.sheet.number, config.mapTitle.trim()].filter(Boolean).join(' '),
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
    marginalia,
    marginFonts,
    mapWidthMm,
    mapHeightMm,
    formatScale,
    blocks,
    vectorMap,
    grid: {
      enabled: true,
      color: config.gridColor,
      opacity: config.gridOpacity,
      lineStyle: config.gridLineStyle,
      haloEnabled: config.gridHaloEnabled,
      labelsEnabled: config.gridLabelsEnabled,
      font: config.gridFont,
      labelSizePx: config.gridLabelSize,
      polylines: vectorMode ? gridLines : gridGaps.visible(),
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
  };

  onProgress?.(stages.writing, 'Écriture du fichier PDF…');
  const pdfBuffer = await assemblePdfInWorker(workerPayload, abortSignal);
  throwIfAborted(abortSignal);

  onProgress?.(98, 'Préparation du téléchargement PDF…');
  await nextPaint();

  const fileName = `${baseName}.pdf`;
  const pdfBlob = new Blob([pdfBuffer], { type: 'application/pdf' });
  downloadBlob(pdfBlob, fileName);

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
    blocksRendered: vectorMode ? 1 : totalBlocks,
    failedTiles: latestStats.failed,
    dataWarnings: dataWarnings(tilesetInfos(), now),
    estimatedTiles,
  };
}
