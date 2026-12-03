import OlMap from 'ol/Map.js';
import View from 'ol/View.js';
import VectorLayer from 'ol/layer/Vector.js';
import type BaseLayer from 'ol/layer/Base.js';
import type VectorSource from 'ol/source/Vector.js';
import type Feature from 'ol/Feature.js';
import type { Geometry } from 'ol/geom.js';
import type { Extent } from 'ol/extent.js';
import { containsCoordinate } from 'ol/extent.js';
import { fromLonLat, getPointResolution, toLonLat, transform as transformCoords } from 'ol/proj.js';

import type {
  BasemapId,
  CornerPosition,
  GridLineStyle,
  GridStepChoice,
  GridType,
  LabelFont,
  NorthArrowStyle,
  PaperFormat,
  PaperOrientation,
  PdfExportDpi,
  PrintLayoutConfig,
  SheetGeometry,
  SheetTemplate,
} from '../types.ts';
import { type MtmScale, type MtmSheet, mtmAdjoining, mtmIndexLines, mtmSheetAt } from './mtm-index.ts';
import { type MarginData, ensureMarginData, getCachedMarginData, marginDataKey, marginDataRetryIn } from './margin-data.ts';
import { loadMarginFonts } from './margin-fonts.ts';
import { DTM50_PAPER_SIZE_LIMIT, DTM50_REFERENCE_SCALE } from '../map/dtm50/palette.ts';
import {
  basemapCredits,
  createExportBasemapLayer,
  createPlanIgnVectorLayer,
  createDtm50Basemap,
} from '../map/basemaps.ts';
import { getContrastSafeSwatchBg, getFeatureStyle } from '../map/styles.ts';
import { formatDistance } from '../map/geometry-utils.ts';
import {
  EPSG_WGS84_WEB_MERCATOR,
  type LayoutProjection,
  resolveLayoutProjection,
  resolveLocalTmProjection,
} from '../map/projection.ts';
import {
  FORMAT_PRINT_SCALE,
  LOUPE_CSS_PX,
  LOUPE_DEVICE_PX,
  LOUPE_PIXEL_RATIO,
  computeFeaturePreviewScale,
  computeFitResolutionForSheet,
  computeFreeCorridorCenterPx,
  computeLoupeViewParams,
  computeSheetExtent,
  computeSheetExtent3857,
  extentToScreenBox,
  formatScaleDenominator,
  getGroundSizeMeters,
  getPaperPixelsAtDpi,
  getPrintableSheetMetricsMm,
} from './paper-math.ts';
import {
  type ComputedGrid,
  computeCoordinateGrid,
  computeUtmGridInProjection,
  computeUtmNativeGrid,
  drawCoordinateGridOnCanvas,
} from './grid-engine.ts';
import {
  type LegendEntry,
  type OccupiedCornerBox,
  applyLegendOrder,
  createLegendSwatchSvg,
  drawCartoucheOnCanvas,
  drawLegendOnCanvas,
  drawNorthArrowOnCanvas,
  drawSheetMaskAndFrame,
  extractLegendEntries,
  filterHiddenLegendEntries,
  getNorthArrowPreviewSvg,
} from './carto-furniture.ts';
import {
  type MgPrim,
  buildMilitaryMarginalia,
  createSheetTransforms,
  paintMarginaliaOnCanvas,
} from './military-marginalia.ts';
import {
  type PdfExportResult,
  MAX_EXPORT_TILES_WARNING,
  buildCartoucheMeta,
  exportMapToPdf,
} from '../export/pdf-exporter.ts';

const PRESET_SCALES = [10000, 25000, 50000, 100000];

export interface PrintLayoutControllerCallbacks {
  onModeChange: (active: boolean) => void;
  onStatusUpdate: () => void;
  onDeclutterChange: (declutter: boolean) => void;
  onFeatureScaleChange: (scaleFactor: number) => void;
}

export class PrintLayoutController {
  private map: OlMap;
  private vectorSource: VectorSource<Feature<Geometry>>;
  private callbacks: PrintLayoutControllerCallbacks;

  private config: PrintLayoutConfig = {
    active: false,
    format: 'A3',
    orientation: 'landscape',
    scaleDenominator: 25000,
    dpi: 300,
    extentLocked: false,
    lockedCenter3857: null,

    northEnabled: true,
    northStyle: 'classic',
    northPosition: 'top-right',
    northSize: 48,

    legendEnabled: true,
    legendTitle: 'Légende',
    legendPosition: 'bottom-left',
    legendFilterExtent: true,
    legendOrder: [],
    hiddenLegendSignatures: [],

    gridEnabled: true,
    gridType: 'mgrs',
    gridStep: 'auto',
    gridColor: '#1b4965',
    gridOpacity: 55,
    gridLineStyle: 'solid',
    gridHaloEnabled: true,
    gridLabelsEnabled: true,
    gridFont: 'Inter',
    gridLabelSize: 11,

    labelDeclutter: true,

    featureScalePreview: true,

    mapIssuer: 'SERVICE CARTOGRAPHIQUE',
    mapTitle: 'Document cartographique',
    mapCredits: '',

    sheetTemplate: 'standard',
    milCountry: 'FRANCE',
    milSheetNumber: '',
    milSeries: '',
    milEdition: '1-GRT',
    milClassification: 'NON PROTÉGÉ',
    milContourInterval: 10,
    milVerticalDatum: 'NGF-IGN69',
    milInfoDate: String(new Date().getFullYear()),
    milAdjoining: ['', '', '', '', '', '', '', ''],
    milNotes: '',
    milBlocks: {
      graticuleTicks: true,
      cornerCoords: true,
      legend: true,
      scaleBars: true,
      geodetic: true,
      declination: true,
      gridReference: true,
      slopeGuide: true,
      adjoiningSheets: true,
      notes: true,
      elevationGuide: true,
      boundaries: true,
    },
    milMtmSnap: true,
    milMtmOriginLon: -6,
    milMtmOriginLat: 41,
    milMtmQuarterStyle: 'arabic',

    loupeEnabled: true,
    loupeNormalizedOffset: [0, 0],
  };

  private cachedMtm: {
    sheet: MtmSheet;
    adjoining: string[];
    center3857: [number, number];
    frameMm: { w: number; h: number };
    projection: LayoutProjection;
  } | null = null;
  private cachedMtmKey = '';
  private marginDataTimer: number | null = null;
  private pendingMarginDataKey = '';
  /** Animation de l'indicateur d'actualisation (points défilants) pendant un chargement. */
  private loadingPhase = 0;
  private loadingAnimTimer: number | null = null;
  private cachedMarginalia: MgPrim[] | null = null;
  private cachedMarginaliaKey = '';
  private userToggledLoupeManually = false;
  private legendCustomLabels = new Map<string, string>();
  private lastLegendSignatureHash = '';
  private draggedLegendSignature: string | null = null;
  private savedViewBeforeLock: {
    lonLat: [number, number];
    metersPerPixel: number;
    rotation: number;
  } | null = null;

  private overlayCanvas: HTMLCanvasElement;
  private floatingBar: HTMLElement;
  private pickingLoupeTarget = false;
  private isExportingPdf = false;
  private exportAbortController: AbortController | null = null;
  private exportHideTimer: number | null = null;

  // Seconde carte OpenLayers dédiée à la loupe 1:1 (rendu réel 300 DPI 591x591 px mis à l'échelle 189x189 CSS)
  private loupeMap: OlMap | null = null;
  private loupeView: View | null = null;
  private loupeBasemaps: Record<BasemapId, BaseLayer>;
  private loupeVectorLayer: VectorLayer<VectorSource<Feature<Geometry>>>;
  private loupeOverlayCanvas: HTMLCanvasElement;
  private currentBasemap: BasemapId = 'ign-plan-vecteur';

  private cachedGridKey = '';
  private cachedGrid: ComputedGrid | null = null;
  private lastFeatureScaleFactor: number | null = null;

  constructor(
    map: OlMap,
    vectorSource: VectorSource<Feature<Geometry>>,
    callbacks: PrintLayoutControllerCallbacks,
  ) {
    this.map = map;
    this.vectorSource = vectorSource;
    this.callbacks = callbacks;

    // Police étroite de l'habillage militaire : une fois chargée, les textes sont remesurés.
    void loadMarginFonts().then((ok) => {
      if (!ok) return;
      this.cachedMarginaliaKey = '';
      if (this.config.active) this.renderOverlayCanvas();
    });

    this.overlayCanvas = document.getElementById('print-layout-canvas') as HTMLCanvasElement;
    this.floatingBar = document.getElementById('layout-floating-bar') as HTMLElement;
    // Repositionne la barre flottante quand la carte ou un panneau change de taille
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => this.syncFloatingBarPosition());
      for (const id of ['left-panel', 'right-panel', 'floating-toolbar']) {
        const el = document.getElementById(id);
        if (el) ro.observe(el);
      }
      const target = this.map.getTargetElement();
      if (target) ro.observe(target);
    }
    this.loupeOverlayCanvas = document.getElementById('loupe-overlay-canvas') as HTMLCanvasElement;

    this.loupeBasemaps = {
      'ign-plan-vecteur': createPlanIgnVectorLayer({ visible: false }).layer,
      // Loupe : seuils d'affichage de la symbologie DTM50 calés sur l'échelle de la mise en page.
      dtm50: createDtm50Basemap({
        visible: false,
        pixelRatio: () => 1,
        scaleDenominator: () => this.config.scaleDenominator,
      }),
      osm: createExportBasemapLayer('osm'),
      'ign-plan': createExportBasemapLayer('ign-plan'),
      'ign-ortho': createExportBasemapLayer('ign-ortho'),
    };
    (Object.keys(this.loupeBasemaps) as BasemapId[]).forEach((id) => {
      this.loupeBasemaps[id].setVisible(id === this.currentBasemap);
    });

    this.loupeVectorLayer = this.createLoupeVectorLayer(this.config.labelDeclutter);

    this.initNorthStyleButtons();
    this.initLoupeRuler();
    this.initLayoutAccordions();
    this.bindDomControls();
    this.bindMapListeners();
    this.syncControlsFromState();
  }

  private createLoupeVectorLayer(declutter: boolean): VectorLayer<VectorSource<Feature<Geometry>>> {
    return new VectorLayer({
      source: this.vectorSource,
      declutter,
      renderOrder: (a, b) => Number(a.get('zIndex') ?? 0) - Number(b.get('zIndex') ?? 0),
      style: (feat) => {
        const f = feat as Feature<Geometry>;
        // La source partagée est déjà dans la projection de la vue Loupe (synchronisée avec la
        // vue principale) : aucune reprojection d'affichage n'est nécessaire.
        return getFeatureStyle(
          f,
          LOUPE_PIXEL_RATIO * FORMAT_PRINT_SCALE[this.config.format],
        );
      },
    });
  }

  public get isActive(): boolean {
    return this.config.active;
  }

  public get isExtentLocked(): boolean {
    return this.config.extentLocked;
  }

  public get isPickingLoupe(): boolean {
    return this.pickingLoupeTarget;
  }

  public get isLabelDeclutterEnabled(): boolean {
    return this.config.labelDeclutter;
  }

  public setBasemap(basemapId: BasemapId): void {
    this.currentBasemap = basemapId;
    this.updateDtm50Hint();
    (Object.keys(this.loupeBasemaps) as BasemapId[]).forEach((id) => {
      this.loupeBasemaps[id].setVisible(id === basemapId);
    });
    this.loupeMap?.render();
    if (this.config.active) {
      this.renderOverlayCanvas();
    }
  }

  /**
   * Marges gauche / droite de la carte masquées par l'interface (barre d'outils, panneaux),
   * mesurées dans le DOM : le corridor libre reste juste quelle que soit la taille d'écran
   * (téléphone, tablette, grand écran). Valeurs fixes de repli si la mesure est impossible.
   */
  private getSafeCorridorInsets(): { leftSafeInset: number; rightSafeInset: number } {
    const leftPanelEl = document.getElementById('left-panel');
    const rightPanelEl = document.getElementById('right-panel');
    const mapEl = this.map.getTargetElement();
    const mapRect = mapEl?.getBoundingClientRect();
    if (mapRect && mapRect.width > 0) {
      let left = 0;
      let right = 0;
      const toolbar = document.getElementById('floating-toolbar');
      for (const el of [toolbar, leftPanelEl]) {
        if (!el || el.hidden) continue;
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.right > mapRect.left && r.left < mapRect.left + mapRect.width / 2) {
          left = Math.max(left, r.right - mapRect.left);
        }
      }
      if (rightPanelEl && !rightPanelEl.hidden) {
        const r = rightPanelEl.getBoundingClientRect();
        if (r.width > 0 && r.left < mapRect.right && r.right > mapRect.left + mapRect.width / 2) {
          right = Math.max(right, mapRect.right - r.left);
        }
      }
      return { leftSafeInset: left + 12, rightSafeInset: right + 12 };
    }
    const leftSafeInset = leftPanelEl && !leftPanelEl.hidden ? 364 : 68;
    const rightSafeInset = rightPanelEl && !rightPanelEl.hidden ? 340 : 16;
    return { leftSafeInset, rightSafeInset };
  }

  /**
   * Centre la barre flottante (résumé, « Fixer l'emprise ») dans le corridor libre de la carte
   * et la compacte (icônes seules) quand ce corridor est étroit : elle n'est plus recouverte par
   * le panneau Mise en page sur téléphone ou petit écran.
   */
  private syncFloatingBarPosition(): void {
    const bar = this.floatingBar;
    const mapEl = this.map.getTargetElement();
    if (!bar || bar.hidden || !mapEl) return;
    const mapW = mapEl.getBoundingClientRect().width;
    if (mapW <= 0) return;
    const { leftSafeInset, rightSafeInset } = this.getSafeCorridorInsets();
    const corridor = Math.max(160, mapW - leftSafeInset - rightSafeInset);
    bar.style.left = `${leftSafeInset + corridor / 2}px`;
    bar.style.maxWidth = `${corridor}px`;
    bar.classList.toggle('is-compact', corridor < 560);
  }

  public setActive(active: boolean): void {
    if (this.config.active === active) return;
    this.config.active = active;
    this.pickingLoupeTarget = false;

    if (!active) {
      this.overlayCanvas.hidden = true;
      this.floatingBar.hidden = true;
      this.callbacks.onModeChange(false);
      this.syncViewProjection();
      this.syncControlsFromState();
      this.syncFeaturePreviewScale();
      this.callbacks.onStatusUpdate();
      return;
    }

    // Sur petit écran (hauteur <= 820 px), replie la Loupe par défaut pour dégager le formulaire
    if (!this.userToggledLoupeManually) {
      this.config.loupeEnabled = window.innerHeight > 820;
    }

    this.overlayCanvas.hidden = false;
    this.floatingBar.hidden = false;
    this.syncFloatingBarPosition();

    this.callbacks.onModeChange(true);

    this.ensureLoupeMapInitialized();
    this.loupeMap?.updateSize();

    // Reprojette d'abord la vue (fuseau UTM si grille MGRS/UTM) afin que le cadrage
    // d'échelle ci-dessous s'exprime dans les bonnes unités cartographiques.
    this.syncViewProjection();

    if (!this.config.extentLocked) {
      this.fitZoomIfOutOfComfortRange(0.22, 0.92);
    }

    this.refreshLegendEditor(true);
    this.syncControlsFromState();
    this.renderAll();
    this.callbacks.onStatusUpdate();
  }

  public toggleActive(): void {
    this.setActive(!this.config.active);
  }

  public setExtentLocked(locked: boolean): void {
    if (locked) {
      const view = this.map.getView();
      const center = view.getCenter();
      if (center) {
        const resolution = view.getResolution() ?? 1;
        const oldCode = view.getProjection().getCode();
        // État de la vue mémorisé de manière agnostique à la projection : centre géographique
        // en EPSG:4326, échelle sol réelle en mètres/pixel et rotation.
        this.savedViewBeforeLock = {
          lonLat: toLonLat(center, oldCode) as [number, number],
          metersPerPixel: resolution * getPointResolution(oldCode, 1, center),
          rotation: view.getRotation(),
        };
      } else {
        this.savedViewBeforeLock = null;
      }

      const currentCenter = this.getSheetCenter3857();
      this.config.extentLocked = true;
      this.config.lockedCenter3857 = [currentCenter[0], currentCenter[1]];
    } else {
      this.config.extentLocked = false;
      this.config.lockedCenter3857 = null;

      // Restaure exactement la vue mémorisée au moment du verrouillage (centre géographique
      // EPSG:4326, échelle réelle, rotation) dans la projection *actuellement active* de la vue.
      // `syncViewProjection()` conserve centre géographique + mètres/pixel lors d'une éventuelle
      // reprojection ultérieure : la position restaurée n'est donc jamais écrasée.
      if (this.savedViewBeforeLock) {
        const { lonLat, metersPerPixel, rotation } = this.savedViewBeforeLock;
        const code = this.map.getView().getProjection().getCode();
        const center = fromLonLat(lonLat, code) as [number, number];
        const resolution = metersPerPixel / getPointResolution(code, 1, center);
        this.map.getView().animate({ center, resolution, rotation, duration: 240 });
        this.savedViewBeforeLock = null;
      }
    }
    this.syncControlsFromState();
    this.refreshLegendEditor(true);
    this.renderAll();
    this.callbacks.onStatusUpdate();
  }

  public toggleExtentLocked(): void {
    this.setExtentLocked(!this.config.extentLocked);
  }

  public fitMapToSheet(): void {
    // La projection active peut changer (passage en coupure MTM, autre feuille) : la vue est
    // d'abord reprojetée pour que l'emprise et le centre visés soient dans le même système.
    this.syncViewProjection();
    const ext = this.getSheetExtentActive();
    const sheetCenter: [number, number] = [(ext[0] + ext[2]) / 2, (ext[1] + ext[3]) / 2];
    const size = this.map.getSize();
    if (!size) return;

    const { leftSafeInset, rightSafeInset } = this.getSafeCorridorInsets();
    const targetRes = computeFitResolutionForSheet(
      size[0],
      size[1],
      ext,
      this.config.format,
      this.config.orientation,
      leftSafeInset,
      rightSafeInset,
      0.82,
      this.getSheetGeometry(),
    );

    const [corridorCx, corridorCy] = computeFreeCorridorCenterPx(
      size[0],
      size[1],
      leftSafeInset,
      rightSafeInset,
    );
    const { marginTopMm, marginBottomMm } = getPrintableSheetMetricsMm(
      this.config.format,
      this.config.orientation,
      this.getSheetGeometry(),
    );
    const { widthM } = getGroundSizeMeters(
      this.config.format,
      this.config.orientation,
      this.config.scaleDenominator,
      this.getSheetGeometry(),
    );
    const frameWidthPx = (ext[2] - ext[0]) / targetRes;
    const offsetPx = ((marginBottomMm - marginTopMm) / 2) * (frameWidthPx / ((widthM * 1000) / this.config.scaleDenominator));
    const dxPx = size[0] / 2 - corridorCx;
    const dyPx = size[1] / 2 - (corridorCy - offsetPx);
    const viewCenter: [number, number] = [
      sheetCenter[0] + dxPx * targetRes,
      sheetCenter[1] - dyPx * targetRes,
    ];

    this.map.getView().animate({
      center: viewCenter,
      resolution: targetRes,
      duration: 220,
    });
  }

  public notifyFeaturesChanged(): void {
    if (!this.config.active) return;
    this.loupeVectorLayer.changed();
    this.refreshLegendEditor(false);
    this.renderOverlayCanvas();
    this.loupeMap?.render();
  }

  public notifyThemeChanged(): void {
    if (!this.config.active) return;
    this.refreshLegendEditor(true);
  }

  public handleMapClickForLoupePick(coordView: number[]): boolean {
    if (!this.config.active || !this.pickingLoupeTarget) return false;
    this.pickingLoupeTarget = false;
    const mapEl = document.getElementById('map');
    if (mapEl && mapEl.dataset.cursor === 'loupe-pick') {
      delete mapEl.dataset.cursor;
    }

    const ext = this.getSheetExtent3857();
    const coord3857 = this.to3857(coordView);
    const spanX = Math.max(1, ext[2] - ext[0]);
    const spanY = Math.max(1, ext[3] - ext[1]);
    const cx = (ext[0] + ext[2]) / 2;
    const cy = (ext[1] + ext[3]) / 2;

    if (containsCoordinate(ext, coord3857)) {
      const u = Math.max(-0.48, Math.min(0.48, (coord3857[0] - cx) / spanX));
      const v = Math.max(-0.48, Math.min(0.48, (coord3857[1] - cy) / spanY));
      this.config.loupeNormalizedOffset = [u, v];
    }

    this.syncControlsFromState();
    this.renderAll();
    this.callbacks.onStatusUpdate();
    return true;
  }

  /** Centre brut du corridor libre (sans calage), en EPSG:3857. */
  private getRawCorridorCenter3857(): [number, number] {
    if (this.config.extentLocked && this.config.lockedCenter3857) {
      return this.config.lockedCenter3857;
    }
    const size = this.map.getSize();
    if (size && size[0] > 100 && size[1] > 100) {
      const { leftSafeInset, rightSafeInset } = this.getSafeCorridorInsets();
      const px = computeFreeCorridorCenterPx(size[0], size[1], leftSafeInset, rightSafeInset);
      const coord = this.map.getCoordinateFromPixel(px);
      if (coord) return this.to3857(coord);
    }
    return this.to3857(this.map.getView().getCenter() ?? [246428, 5877530]);
  }

  private isMtmSnapActive(): boolean {
    return this.config.active && this.config.sheetTemplate === 'military' && this.config.milMtmSnap;
  }

  /**
   * Feuille MTM (1:50 000 ou 1:100 000) contenant le centre du corridor, avec l'emprise
   * rectangulaire (projection active) circonscrite à son quadrilatère géographique et les
   * dimensions papier du cadre utile qui en découlent.
   */
  private getMtmContext(): {
    sheet: MtmSheet;
    adjoining: string[];
    center3857: [number, number];
    frameMm: { w: number; h: number };
    projection: LayoutProjection;
  } | null {
    if (!this.isMtmSnapActive()) return null;
    const scale: MtmScale = this.config.scaleDenominator >= 75000 ? 100000 : 50000;
    const [lon, lat] = toLonLat(this.getRawCorridorCenter3857());
    const origin = { lon: this.config.milMtmOriginLon, lat: this.config.milMtmOriginLat };
    const sheet = mtmSheetAt(lon, lat, scale, origin, this.config.milMtmQuarterStyle);
    const key = [sheet.number, scale, this.config.gridType, origin.lon, origin.lat, sheet.west.toFixed(6), sheet.south.toFixed(6)].join('|');
    if (this.cachedMtm && this.cachedMtmKey === key) return this.cachedMtm;

    const sheetCenter3857 = fromLonLat([(sheet.west + sheet.east) / 2, (sheet.south + sheet.north) / 2]) as [number, number];
    // Quadrillage UTM/MGRS : Mercator transverse centrée sur le méridien de la feuille, pour un
    // filet géographique droit et un quadrillage incliné de la convergence (comme les cartes NGA).
    const projection =
      this.config.gridType === 'wgs84'
        ? resolveLayoutProjection(this.config.gridType, sheetCenter3857)
        : resolveLocalTmProjection((sheet.west + sheet.east) / 2, (sheet.south + sheet.north) / 2);
    const code = projection.code;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const N = 16;
    for (let i = 0; i <= N; i++) {
      const t = i / N;
      for (const [lo, la] of [
        [sheet.west + (sheet.east - sheet.west) * t, sheet.north],
        [sheet.west + (sheet.east - sheet.west) * t, sheet.south],
        [sheet.west, sheet.south + (sheet.north - sheet.south) * t],
        [sheet.east, sheet.south + (sheet.north - sheet.south) * t],
      ]) {
        const c = fromLonLat([lo, la], code);
        minX = Math.min(minX, c[0]);
        maxX = Math.max(maxX, c[0]);
        minY = Math.min(minY, c[1]);
        maxY = Math.max(maxY, c[1]);
      }
    }
    const centerActive: [number, number] = [(minX + maxX) / 2, (minY + maxY) / 2];
    const k = getPointResolution(code, 1, centerActive);
    const frameMm = {
      w: (((maxX - minX) * k) / scale) * 1000,
      h: (((maxY - minY) * k) / scale) * 1000,
    };
    const center3857 =
      code === EPSG_WGS84_WEB_MERCATOR
        ? centerActive
        : (transformCoords(centerActive, code, EPSG_WGS84_WEB_MERCATOR) as [number, number]);
    this.cachedMtm = {
      sheet,
      adjoining: mtmAdjoining(sheet, origin, this.config.milMtmQuarterStyle),
      center3857,
      frameMm,
      projection,
    };
    this.cachedMtmKey = key;
    return this.cachedMtm;
  }

  /** Géométrie de feuille courante (gabarit + cadre imposé par une coupure MTM). */
  public getSheetGeometry(): SheetGeometry {
    const mtm = this.getMtmContext();
    return { template: this.config.sheetTemplate, frameMm: mtm ? mtm.frameMm : null };
  }

  /** Configuration effective transmise à l'export (pas de grille imposé en coupure MTM). */
  private getEffectiveConfig(): PrintLayoutConfig {
    if (!this.isMtmSnapActive()) return { ...this.config };
    return { ...this.config, gridStep: '1000', gridLabelsEnabled: false };
  }

  /**
   * En mode non verrouillé, centre dynamiquement la feuille au milieu du corridor libre
   * entre les panneaux latéraux afin que la feuille et ses marges ne passent jamais sous les docks.
   * Le centre est toujours retourné en EPSG:3857 (CRS natif de stockage), quelle que soit la
   * projection de la vue courante (fuseau UTM le cas échéant).
   */
  public getSheetCenter3857(): [number, number] {
    // Coupure MTM : le centre est toujours celui de la feuille calée. Emprise fixée, le centre
    // mémorisé sert seulement de point d'ancrage pour choisir la feuille (1:50 000 ou 1:100 000
    // qui le contient) : changer d'échelle recadre donc sur la bonne coupure.
    const mtm = this.getMtmContext();
    if (mtm) return mtm.center3857;
    if (this.config.extentLocked && this.config.lockedCenter3857) {
      return this.config.lockedCenter3857;
    }
    const size = this.map.getSize();
    if (size && size[0] > 100 && size[1] > 100) {
      const { leftSafeInset, rightSafeInset } = this.getSafeCorridorInsets();
      const corridorCenterPx = computeFreeCorridorCenterPx(
        size[0],
        size[1],
        leftSafeInset,
        rightSafeInset,
      );
      // Gabarit à marges asymétriques : c'est la feuille entière (et non le seul cadre
      // utile) qui est centrée dans le corridor libre.
      const coord = this.map.getCoordinateFromPixel([
        corridorCenterPx[0],
        corridorCenterPx[1] - this.getPaperCenterOffsetPx(),
      ]);
      if (coord) {
        return this.to3857(coord);
      }
    }
    const c = this.map.getView().getCenter() ?? [246428, 5877530];
    return this.to3857(c);
  }

  /**
   * Décalage vertical (px écran) entre le centre du cadre utile et le centre de la feuille
   * complète, non nul pour le gabarit militaire (bande d'habillage inférieure plus haute).
   */
  private getPaperCenterOffsetPx(): number {
    const { marginTopMm, marginBottomMm } = getPrintableSheetMetricsMm(
      this.config.format,
      this.config.orientation,
      this.getSheetGeometry(),
    );
    const dMm = (marginBottomMm - marginTopMm) / 2;
    if (Math.abs(dMm) < 0.01) return 0;
    const view = this.map.getView();
    const res = view.getResolution();
    const center = view.getCenter();
    if (!res || !center) return 0;
    const metersPerPx = res * getPointResolution(view.getProjection(), 1, center);
    if (!(metersPerPx > 0)) return 0;
    const pxPerMm = this.config.scaleDenominator / 1000 / metersPerPx;
    return dMm * pxPerMm;
  }

  /** Convertit une coordonnée de la vue courante vers EPSG:3857. */
  private to3857(coord: number[]): [number, number] {
    const code = this.map.getView().getProjection().getCode();
    if (code === EPSG_WGS84_WEB_MERCATOR) return [coord[0], coord[1]];
    return transformCoords(coord, code, EPSG_WGS84_WEB_MERCATOR) as [number, number];
  }

  /** Convertit un centre EPSG:3857 vers la projection active de la mise en page. */
  private toActive(center3857: [number, number]): [number, number] {
    const code = this.getActiveProjection().code;
    if (code === EPSG_WGS84_WEB_MERCATOR) return [center3857[0], center3857[1]];
    return transformCoords(center3857, EPSG_WGS84_WEB_MERCATOR, code) as [number, number];
  }

  /** Projection active du mode mise en page (Web Mercator ou fuseau UTM/MGRS majoritaire). */
  private getActiveProjection(): LayoutProjection {
    if (!this.config.active) {
      return {
        code: EPSG_WGS84_WEB_MERCATOR,
        proj4Definition: '',
        zone: null,
        hemisphere: null,
        isUtm: false,
      };
    }
    const mtm = this.getMtmContext();
    if (mtm) return mtm.projection;
    return resolveLayoutProjection(this.config.gridType, this.getSheetCenter3857());
  }

  /** Emprise de la feuille exprimée dans la projection active (rendu écran & export). */
  private getSheetExtentActive(): Extent {
    const proj = this.getActiveProjection();
    if (!proj.isUtm) {
      return computeSheetExtent3857(
        this.getSheetCenter3857(),
        this.config.format,
        this.config.orientation,
        this.config.scaleDenominator,
        this.getSheetGeometry(),
      );
    }
    return computeSheetExtent(
      this.toActive(this.getSheetCenter3857()),
      proj.code,
      this.config.format,
      this.config.orientation,
      this.config.scaleDenominator,
      this.getSheetGeometry(),
    );
  }

  /**
   * Reprojection de la vue OpenLayers dans la projection cible du mode mise en page
   * (fuseau UTM/MGRS majoritaire) ou restauration en EPSG:3857, en conservant le centre
   * géographique et l'échelle réelle (mètres par pixel).
   *
   * Le `map.setView()` déclenche l'événement `change:view`, écouté dans `main.ts` par
   * `syncFeatureProjection()` : celui-ci reprojette *toutes* les géométries du `VectorSource`
   * utilisateur dans la nouvelle projection de la vue. Sans cette synchronisation explicite,
   * l'index spatial (rbush) de la source ne retrouverait aucune entité dans l'emprise de la vue
   * et rien ne serait dessiné en fuseau UTM/MGRS.
   */
  private syncViewProjection(): void {
    const target = this.getActiveProjection().code;
    const view = this.map.getView();
    if (view.getProjection().getCode() === target) return;

    const center = view.getCenter();
    const resolution = view.getResolution();
    if (!center || resolution == null) return;

    const oldCode = view.getProjection().getCode();
    const newCenter = transformCoords(center, oldCode, target) as [number, number];
    const metersPerPixel = resolution * getPointResolution(oldCode, 1, center);
    const newResolution = metersPerPixel / getPointResolution(target, 1, newCenter);

    this.map.setView(
      new View({
        projection: target,
        center: newCenter,
        resolution: newResolution,
        rotation: 0,
        enableRotation: false,
        constrainResolution: view.getConstrainResolution(),
      }),
    );
  }

  public getSheetExtent3857(): Extent {
    const center = this.getSheetCenter3857();
    return computeSheetExtent3857(
      center,
      this.config.format,
      this.config.orientation,
      this.config.scaleDenominator,
      this.getSheetGeometry(),
    );
  }

  private fitZoomIfOutOfComfortRange(minRatio: number, maxRatio: number): void {
    const size = this.map.getSize();
    if (!size || size[0] < 50 || size[1] < 50) return;

    const { leftSafeInset, rightSafeInset } = this.getSafeCorridorInsets();
    const corridorW = Math.max(200, size[0] - leftSafeInset - rightSafeInset);
    const corridorH = Math.max(160, size[1] - 84);

    const ext = this.getSheetExtentActive();
    const { widthMm, mapWidthMm } = getPrintableSheetMetricsMm(
      this.config.format,
      this.config.orientation,
      this.getSheetGeometry(),
    );
    const paperRatio = widthMm / mapWidthMm;
    const res = this.map.getView().getResolution() ?? 1;
    const paperW = ((ext[2] - ext[0]) / res) * paperRatio;
    const paperH = ((ext[3] - ext[1]) / res) * paperRatio;

    const tooSmall = paperW < corridorW * minRatio && paperH < corridorH * minRatio;
    const tooLarge = paperW > corridorW * maxRatio || paperH > corridorH * maxRatio;

    if (tooSmall || tooLarge) {
      const fitRes = computeFitResolutionForSheet(
        size[0],
        size[1],
        ext,
        this.config.format,
        this.config.orientation,
        leftSafeInset,
        rightSafeInset,
        0.82,
        this.getSheetGeometry(),
      );
      this.map.getView().setResolution(fitRes);
    }
  }

  private ensureLoupeMapInitialized(): void {
    if (this.loupeMap) return;
    const targetEl = document.getElementById('loupe-map');
    if (!targetEl) return;

    const scaleCss = LOUPE_CSS_PX / LOUPE_DEVICE_PX;
    targetEl.style.width = `${LOUPE_DEVICE_PX}px`;
    targetEl.style.height = `${LOUPE_DEVICE_PX}px`;
    targetEl.style.transformOrigin = 'top left';
    targetEl.style.transform = `scale(${scaleCss.toFixed(6)})`;

    this.loupeOverlayCanvas.style.width = `${LOUPE_CSS_PX}px`;
    this.loupeOverlayCanvas.style.height = `${LOUPE_CSS_PX}px`;

    this.setBasemap(this.currentBasemap);

    this.loupeView = new View({
      center: this.getSheetCenter3857(),
      resolution: 2,
      constrainResolution: false,
    });

    this.loupeMap = new OlMap({
      target: targetEl,
      pixelRatio: 1,
      interactions: [],
      controls: [],
      layers: [
        this.loupeBasemaps.osm,
        this.loupeBasemaps['ign-plan'],
        this.loupeBasemaps['ign-plan-vecteur'],
        this.loupeBasemaps.dtm50,
        this.loupeBasemaps['ign-ortho'],
        this.loupeVectorLayer,
      ],
      view: this.loupeView,
    });

    this.loupeMap.on('postrender', () => {
      this.renderLoupeOverlayCanvas();
    });
  }

  private initNorthStyleButtons(): void {
    const btns = document.querySelectorAll<HTMLButtonElement>('[data-north-style]');
    btns.forEach((btn) => {
      const st = btn.dataset.northStyle as NorthArrowStyle | undefined;
      const previewSlot = btn.querySelector('.sig-north-btn__svg');
      if (st && previewSlot) {
        previewSlot.innerHTML = getNorthArrowPreviewSvg(st);
      }
    });
  }

  private initLoupeRuler(): void {
    const rulerEl = document.getElementById('loupe-ruler-ticks');
    if (!rulerEl) return;
    rulerEl.style.width = `${LOUPE_CSS_PX}px`;
    rulerEl.innerHTML = '';
    for (let cm = 0; cm <= 5; cm++) {
      const tick = document.createElement('span');
      tick.className = 'sig-loupe-ruler__mark';
      tick.style.left = `${(cm / 5) * 100}%`;
      tick.innerHTML = `<i></i><b>${cm === 5 ? '5 cm' : cm}</b>`;
      rulerEl.appendChild(tick);
    }
  }

  private initLayoutAccordions(): void {
    const accButtons = document.querySelectorAll<HTMLButtonElement>(
      '#panel-view-layout .ui-accordion__btn',
    );
    const setOpen = (btn: HTMLButtonElement, open: boolean) => {
      btn.setAttribute('aria-expanded', String(open));
      btn.closest('.ui-accordion')?.classList.toggle('is-open', open);
      const targetId = btn.getAttribute('aria-controls');
      const collapseEl = targetId ? document.getElementById(targetId) : null;
      if (collapseEl) {
        collapseEl.classList.toggle('is-expanded', open);
        collapseEl.hidden = !open;
      }
    };
    // Une seule section ouverte à la fois : on sait toujours où l'on se trouve.
    let firstOpenSeen = false;
    accButtons.forEach((btn) => {
      const open = btn.getAttribute('aria-expanded') === 'true' && !firstOpenSeen;
      if (open) firstOpenSeen = true;
      setOpen(btn, open);
    });
    accButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.getAttribute('aria-expanded') !== 'true';
        if (next) accButtons.forEach((other) => other !== btn && setOpen(other, false));
        setOpen(btn, next);
        if (next) {
          const section = btn.closest('.ui-accordion');
          requestAnimationFrame(() => section?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
        }
      });
    });
  }

  private bindMapListeners(): void {
    this.map.on('postrender', () => {
      if (!this.config.active) return;
      this.renderOverlayCanvas();
      this.syncFeaturePreviewScale();
      if (!this.config.extentLocked) {
        this.syncLoupeView();
        this.updateSummaryLabels();
        if (this.config.legendFilterExtent) {
          this.refreshLegendEditor(false);
        }
      }
    });

    // Au terme d'un déplacement/zoom, si le centre de la feuille a franchi un fuseau UTM,
    // bascule la vue dans le nouveau fuseau majoritaire (sans effet si le code EPSG est inchangé).
    this.map.on('moveend', () => {
      if (!this.config.active) return;
      this.syncViewProjection();
    });

    window.addEventListener('resize', () => {
      if (!this.config.active) return;
      if (!this.userToggledLoupeManually) {
        this.config.loupeEnabled = window.innerHeight > 820;
        this.syncControlsFromState();
      }
      this.renderAll();
    });
  }

  private bindDomControls(): void {
    const btnHeader = document.getElementById('btn-print-layout');
    const btnToolbar = document.getElementById('tool-print-layout');
    const btnExitFloating = document.getElementById('btn-exit-layout-floating');

    btnHeader?.addEventListener('click', () => this.toggleActive());
    btnToolbar?.addEventListener('click', () => this.toggleActive());
    btnExitFloating?.addEventListener('click', () => this.setActive(false));

    const selectFormat = document.getElementById('layout-format') as HTMLSelectElement | null;
    selectFormat?.addEventListener('change', () => {
      this.config.format = selectFormat.value as PaperFormat;
      if (!this.config.extentLocked) {
        this.fitZoomIfOutOfComfortRange(0.22, 0.90);
      }
      this.loupeVectorLayer.changed();
      this.refreshLegendEditor(false);
      this.syncControlsFromState();
      this.renderAll();
    });

    const orientBtns = document.querySelectorAll<HTMLButtonElement>('[data-orientation]');
    orientBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const ori = btn.dataset.orientation as PaperOrientation | undefined;
        if (!ori || this.config.orientation === ori) return;
        this.config.orientation = ori;
        if (!this.config.extentLocked) {
          this.fitZoomIfOutOfComfortRange(0.22, 0.90);
        }
        this.refreshLegendEditor(false);
        this.syncControlsFromState();
        this.renderAll();
      });
    });

    // Gabarit de feuille (standard / carte militaire) et champs de l'habillage hors-cadre
    document.querySelectorAll<HTMLButtonElement>('[data-sheet-template]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tpl = btn.dataset.sheetTemplate as SheetTemplate | undefined;
        if (!tpl || this.config.sheetTemplate === tpl) return;
        this.config.sheetTemplate = tpl;
        // Le diagramme de déclinaison de la marge remplace la flèche du Nord dans le cadre ;
        // les cartes militaires (MTM) n'existent qu'au 1:50 000 et au 1:100 000.
        if (tpl === 'military') {
          this.config.northEnabled = false;
          // Quadrillage UTM noir, plein et sans halo (catalogue d'habillage DTM50, § 3.3.1.5.2 :
          // « all UTM grid lines and ticks shall print black ») ; réglable ensuite.
          this.config.gridColor = '#000000';
          this.config.gridOpacity = 100;
          this.config.gridHaloEnabled = false;
          if (this.config.scaleDenominator !== 50000 && this.config.scaleDenominator !== 100000) {
            this.config.scaleDenominator = this.config.scaleDenominator > 75000 ? 100000 : 50000;
          }
        }
        this.cachedMtmKey = '';
        if (!this.config.extentLocked) {
          this.fitMapToSheet();
        }
        this.refreshLegendEditor(false);
        this.syncControlsFromState();
        this.renderAll();
      });
    });

    const bindMilText = (
      id: string,
      apply: (value: string) => void,
    ) => {
      const el = document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement | null;
      el?.addEventListener('input', () => {
        apply(el.value);
        this.syncMilitaryCenterBadge();
        this.renderOverlayCanvas();
      });
    };
    bindMilText('mil-country', (v) => (this.config.milCountry = v));
    bindMilText('mil-sheet-number', (v) => (this.config.milSheetNumber = v));
    bindMilText('mil-series', (v) => (this.config.milSeries = v));
    bindMilText('mil-edition', (v) => (this.config.milEdition = v));
    bindMilText('mil-classification', (v) => (this.config.milClassification = v));
    bindMilText('mil-info-date', (v) => (this.config.milInfoDate = v));
    bindMilText('mil-vdatum', (v) => (this.config.milVerticalDatum = v));
    bindMilText('mil-notes', (v) => (this.config.milNotes = v));
    bindMilText('mil-contour', (v) => {
      const n = parseFloat(v.replace(',', '.'));
      this.config.milContourInterval = Number.isFinite(n) && n > 0 ? Math.min(500, n) : 0;
    });

    // Coupure MTM : calage, échelle 1:50 000 / 1:100 000, origine de série, quarts
    const refreshMtm = () => {
      this.cachedMtmKey = '';
      this.cachedMarginaliaKey = '';
      // La feuille change de taille ou de position (échelle, origine) : on recadre la vue,
      // emprise fixée comprise (l'ancrage reste le même).
      this.fitMapToSheet();
      this.refreshLegendEditor(false);
      this.syncControlsFromState();
      this.renderAll();
      this.callbacks.onStatusUpdate();
    };
    const chkMtm = document.getElementById('mil-mtm-snap') as HTMLInputElement | null;
    chkMtm?.addEventListener('change', () => {
      this.config.milMtmSnap = chkMtm.checked;
      refreshMtm();
    });
    document.querySelectorAll<HTMLButtonElement>('[data-mil-scale]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const v = parseInt(btn.dataset.milScale ?? '', 10);
        if (v !== 50000 && v !== 100000) return;
        this.config.scaleDenominator = v;
        refreshMtm();
      });
    });
    const inpOriginLon = document.getElementById('mil-mtm-origin-lon') as HTMLInputElement | null;
    const inpOriginLat = document.getElementById('mil-mtm-origin-lat') as HTMLInputElement | null;
    const applyOrigin = () => {
      const lo = parseFloat(inpOriginLon?.value ?? '');
      const la = parseFloat(inpOriginLat?.value ?? '');
      if (Number.isFinite(lo)) this.config.milMtmOriginLon = Math.max(-180, Math.min(174, Math.floor(lo / 6) * 6));
      if (Number.isFinite(la)) this.config.milMtmOriginLat = Math.max(-84, Math.min(84, Math.floor(la * 2) / 2));
      refreshMtm();
    };
    inpOriginLon?.addEventListener('change', applyOrigin);
    inpOriginLat?.addEventListener('change', applyOrigin);
    const selQuarter = document.getElementById('mil-mtm-quarter') as HTMLSelectElement | null;
    selQuarter?.addEventListener('change', () => {
      this.config.milMtmQuarterStyle = selQuarter.value === 'roman' ? 'roman' : 'arabic';
      refreshMtm();
    });

    document.querySelectorAll<HTMLInputElement>('#mil-adjoining [data-adj]').forEach((inp) => {
      inp.addEventListener('input', () => {
        const idx = parseInt(inp.dataset.adj ?? '', 10);
        if (!Number.isInteger(idx) || idx < 0 || idx > 7) return;
        const next = [...this.config.milAdjoining];
        next[idx] = inp.value;
        this.config.milAdjoining = next;
        this.renderOverlayCanvas();
      });
    });

    document.querySelectorAll<HTMLInputElement>('[data-mil-block]').forEach((chk) => {
      chk.addEventListener('change', () => {
        const key = chk.dataset.milBlock as keyof PrintLayoutConfig['milBlocks'] | undefined;
        if (!key || !(key in this.config.milBlocks)) return;
        this.config.milBlocks = { ...this.config.milBlocks, [key]: chk.checked };
        this.renderOverlayCanvas();
      });
    });

    const selectScale = document.getElementById('layout-scale-preset') as HTMLSelectElement | null;
    const inputScaleCustom = document.getElementById('layout-scale-custom') as HTMLInputElement | null;

    selectScale?.addEventListener('change', () => {
      if (selectScale.value === 'custom') {
        inputScaleCustom?.focus();
        inputScaleCustom?.select();
        return;
      }
      const val = parseInt(selectScale.value, 10);
      if (Number.isFinite(val) && val >= 100) {
        this.config.scaleDenominator = val;
        if (this.isMtmSnapActive()) {
          this.cachedMtmKey = '';
          this.fitMapToSheet();
        } else if (!this.config.extentLocked) {
          this.fitZoomIfOutOfComfortRange(0.22, 0.90);
        }
        this.refreshLegendEditor(false);
        this.syncControlsFromState();
        this.renderAll();
      }
    });

    const applyCustomScale = () => {
      if (!inputScaleCustom) return;
      const raw = parseInt(inputScaleCustom.value, 10);
      if (!Number.isFinite(raw) || raw < 100) return;
      const clamped = Math.max(250, Math.min(5_000_000, raw));
      this.config.scaleDenominator = clamped;
      if (selectScale) {
        selectScale.value = PRESET_SCALES.includes(clamped) ? String(clamped) : 'custom';
      }
      if (!this.config.extentLocked) {
        this.fitZoomIfOutOfComfortRange(0.22, 0.90);
      }
      this.refreshLegendEditor(false);
      this.updateSummaryLabels();
      this.renderAll();
    };
    inputScaleCustom?.addEventListener('input', applyCustomScale);
    inputScaleCustom?.addEventListener('change', () => this.syncControlsFromState());

    const btnLockPanel = document.getElementById('btn-lock-extent');
    const btnLockFloating = document.getElementById('btn-lock-extent-floating');
    btnLockPanel?.addEventListener('click', () => this.toggleExtentLocked());
    btnLockFloating?.addEventListener('click', () => this.toggleExtentLocked());

    const btnFitPanel = document.getElementById('btn-fit-sheet');
    const btnFitFloating = document.getElementById('btn-fit-sheet-floating');
    btnFitPanel?.addEventListener('click', () => this.fitMapToSheet());
    btnFitFloating?.addEventListener('click', () => this.fitMapToSheet());

    // Flèche du Nord
    const chkNorth = document.getElementById('layout-north-enabled') as HTMLInputElement | null;
    chkNorth?.addEventListener('change', () => {
      this.config.northEnabled = chkNorth.checked;
      this.syncControlsFromState();
      this.renderOverlayCanvas();
    });

    const northBtns = document.querySelectorAll<HTMLButtonElement>('[data-north-style]');
    northBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const st = btn.dataset.northStyle as NorthArrowStyle | undefined;
        if (!st) return;
        this.config.northStyle = st;
        this.syncControlsFromState();
        this.renderOverlayCanvas();
      });
    });

    const selNorthPos = document.getElementById('layout-north-pos') as HTMLSelectElement | null;
    selNorthPos?.addEventListener('change', () => {
      this.config.northPosition = selNorthPos.value as CornerPosition;
      this.renderOverlayCanvas();
    });

    const rngNorthSize = document.getElementById('layout-north-size') as HTMLInputElement | null;
    rngNorthSize?.addEventListener('input', () => {
      this.config.northSize = parseInt(rngNorthSize.value, 10) || 48;
      const lbl = document.getElementById('val-north-size');
      if (lbl) lbl.textContent = `${this.config.northSize}`;
      this.renderOverlayCanvas();
    });

    // Grille MGRS / UTM / WGS84
    const chkGrid = document.getElementById('layout-grid-enabled') as HTMLInputElement | null;
    chkGrid?.addEventListener('change', () => {
      this.config.gridEnabled = chkGrid.checked;
      this.syncControlsFromState();
      this.renderAll();
    });

    const selGridType = document.getElementById('layout-grid-type') as HTMLSelectElement | null;
    selGridType?.addEventListener('change', () => {
      this.config.gridType = selGridType.value as GridType;
      this.syncViewProjection();
      this.renderAll();
    });

    const selGridStep = document.getElementById('layout-grid-step') as HTMLSelectElement | null;
    selGridStep?.addEventListener('change', () => {
      this.config.gridStep = selGridStep.value as GridStepChoice;
      this.renderAll();
    });

    const inpGridColor = document.getElementById('layout-grid-color') as HTMLInputElement | null;
    inpGridColor?.addEventListener('input', () => {
      this.config.gridColor = inpGridColor.value;
      const hexEl = document.getElementById('val-grid-color-hex');
      if (hexEl) hexEl.textContent = inpGridColor.value.toUpperCase();
      this.renderAll();
    });

    const rngGridOpacity = document.getElementById('layout-grid-opacity') as HTMLInputElement | null;
    rngGridOpacity?.addEventListener('input', () => {
      this.config.gridOpacity = parseInt(rngGridOpacity.value, 10) || 55;
      const valEl = document.getElementById('val-grid-opacity');
      if (valEl) valEl.textContent = `${this.config.gridOpacity} %`;
      this.renderAll();
    });

    const selGridLineStyle = document.getElementById('layout-grid-line-style') as HTMLSelectElement | null;
    selGridLineStyle?.addEventListener('change', () => {
      this.config.gridLineStyle = selGridLineStyle.value as GridLineStyle;
      this.renderAll();
    });

    const chkGridHalo = document.getElementById('layout-grid-halo') as HTMLInputElement | null;
    chkGridHalo?.addEventListener('change', () => {
      this.config.gridHaloEnabled = chkGridHalo.checked;
      this.renderAll();
    });

    const chkGridLabels = document.getElementById('layout-grid-labels') as HTMLInputElement | null;
    chkGridLabels?.addEventListener('change', () => {
      this.config.gridLabelsEnabled = chkGridLabels.checked;
      this.renderOverlayCanvas();
    });

    const selGridFont = document.getElementById('layout-grid-font') as HTMLSelectElement | null;
    selGridFont?.addEventListener('change', () => {
      this.config.gridFont = selGridFont.value as LabelFont;
      this.renderOverlayCanvas();
    });

    const inpGridLabelSize = document.getElementById('layout-grid-label-size') as HTMLInputElement | null;
    inpGridLabelSize?.addEventListener('input', () => {
      const sz = Math.max(8, Math.min(18, parseInt(inpGridLabelSize.value, 10) || 11));
      this.config.gridLabelSize = sz;
      this.renderOverlayCanvas();
    });

    // Légende dynamique & filtrage par emprise
    const chkLegend = document.getElementById('layout-legend-enabled') as HTMLInputElement | null;
    chkLegend?.addEventListener('change', () => {
      this.config.legendEnabled = chkLegend.checked;
      this.syncControlsFromState();
      this.renderOverlayCanvas();
    });

    const chkLegendFilter = document.getElementById('layout-legend-filter-extent') as HTMLInputElement | null;
    chkLegendFilter?.addEventListener('change', () => {
      this.config.legendFilterExtent = chkLegendFilter.checked;
      this.refreshLegendEditor(true);
      this.renderOverlayCanvas();
    });

    const inpLegendTitle = document.getElementById('layout-legend-title') as HTMLInputElement | null;
    inpLegendTitle?.addEventListener('input', () => {
      this.config.legendTitle = inpLegendTitle.value;
      this.renderOverlayCanvas();
    });

    const selLegendPos = document.getElementById('layout-legend-pos') as HTMLSelectElement | null;
    selLegendPos?.addEventListener('change', () => {
      this.config.legendPosition = selLegendPos.value as CornerPosition;
      this.renderOverlayCanvas();
    });

    // Anti-collision globale des étiquettes
    const chkDeclutter = document.getElementById('layout-label-declutter') as HTMLInputElement | null;
    chkDeclutter?.addEventListener('change', () => {
      this.config.labelDeclutter = chkDeclutter.checked;
      if (this.loupeMap) {
        this.loupeMap.removeLayer(this.loupeVectorLayer);
        this.loupeVectorLayer = this.createLoupeVectorLayer(this.config.labelDeclutter);
        this.loupeMap.addLayer(this.loupeVectorLayer);
      }
      this.callbacks.onDeclutterChange(this.config.labelDeclutter);
    });

    // Cartouche Graticule & export PDF 300 DPI
    const inpMapIssuer = document.getElementById('layout-map-issuer') as HTMLInputElement | null;
    inpMapIssuer?.addEventListener('input', () => {
      this.config.mapIssuer = inpMapIssuer.value;
      this.renderOverlayCanvas();
    });

    const inpMapTitle = document.getElementById('layout-map-title') as HTMLInputElement | null;
    inpMapTitle?.addEventListener('input', () => {
      this.config.mapTitle = inpMapTitle.value;
      this.renderOverlayCanvas();
    });

    const inpMapCredits = document.getElementById('layout-map-credits') as HTMLInputElement | null;
    inpMapCredits?.addEventListener('input', () => {
      this.config.mapCredits = inpMapCredits.value;
      this.renderOverlayCanvas();
    });

    const btnExportPdf = document.getElementById('btn-export-pdf');
    btnExportPdf?.addEventListener('click', () => {
      void this.exportPdf();
    });

    const btnCancelExport = document.getElementById('btn-cancel-export-pdf');
    btnCancelExport?.addEventListener('click', () => {
      this.cancelExportPdf();
    });

    const btnDismissWarning = document.getElementById('btn-dismiss-export-warning');
    btnDismissWarning?.addEventListener('click', () => {
      const warnEl = document.getElementById('pdf-export-warning');
      if (warnEl) warnEl.hidden = true;
    });

    // Résolution d'export PDF (DPI) — arbitrage finesse / temps de génération
    const selDpi = document.getElementById('layout-dpi') as HTMLSelectElement | null;
    selDpi?.addEventListener('change', () => {
      const val = parseInt(selDpi.value, 10);
      if (val === 150 || val === 200 || val === 300) {
        this.config.dpi = val as PdfExportDpi;
        this.syncControlsFromState();
        this.renderAll();
      }
    });

    // Mise à l'échelle réelle des entités vectorielles en prévisualisation (rendu PDF)
    const chkFeatureScale = document.getElementById('layout-feature-scale') as HTMLInputElement | null;
    chkFeatureScale?.addEventListener('change', () => {
      this.config.featureScalePreview = chkFeatureScale.checked;
      this.syncFeaturePreviewScale();
    });

    // Loupe 1:1
    const btnLoupePick = document.getElementById('btn-loupe-pick');
    const btnLoupeCenter = document.getElementById('btn-loupe-center');
    const btnLoupeToggle = document.getElementById('btn-loupe-collapse');

    btnLoupePick?.addEventListener('click', () => {
      this.pickingLoupeTarget = !this.pickingLoupeTarget;
      const mapEl = document.getElementById('map');
      if (mapEl) {
        if (this.pickingLoupeTarget) {
          mapEl.dataset.cursor = 'loupe-pick';
        } else if (mapEl.dataset.cursor === 'loupe-pick') {
          delete mapEl.dataset.cursor;
        }
      }
      this.syncControlsFromState();
      this.callbacks.onStatusUpdate();
    });

    btnLoupeCenter?.addEventListener('click', () => {
      this.pickingLoupeTarget = false;
      this.config.loupeNormalizedOffset = [0, 0];
      this.syncControlsFromState();
      this.renderAll();
    });

    btnLoupeToggle?.addEventListener('click', () => {
      this.userToggledLoupeManually = true;
      this.config.loupeEnabled = !this.config.loupeEnabled;
      this.syncControlsFromState();
      if (this.config.loupeEnabled) {
        requestAnimationFrame(() => {
          this.loupeMap?.updateSize();
          this.renderAll();
        });
      } else {
        this.renderOverlayCanvas();
      }
    });
  }

  public syncControlsFromState(): void {
    const c = this.config;

    const btnHeader = document.getElementById('btn-print-layout');
    const btnToolbar = document.getElementById('tool-print-layout');
    btnHeader?.classList.toggle('is-layout-active', c.active);
    btnHeader?.setAttribute('aria-pressed', String(c.active));
    btnToolbar?.classList.toggle('is-active', c.active);
    btnToolbar?.setAttribute('aria-pressed', String(c.active));

    const selectFormat = document.getElementById('layout-format') as HTMLSelectElement | null;
    if (selectFormat) selectFormat.value = c.format;

    document.querySelectorAll<HTMLButtonElement>('[data-orientation]').forEach((btn) => {
      const match = btn.dataset.orientation === c.orientation;
      btn.setAttribute('aria-pressed', String(match));
      btn.classList.toggle('is-selected', match);
    });

    const selectScale = document.getElementById('layout-scale-preset') as HTMLSelectElement | null;
    if (selectScale) {
      selectScale.value = PRESET_SCALES.includes(c.scaleDenominator)
        ? String(c.scaleDenominator)
        : 'custom';
    }
    const inputScaleCustom = document.getElementById('layout-scale-custom') as HTMLInputElement | null;
    if (inputScaleCustom && document.activeElement !== inputScaleCustom) {
      inputScaleCustom.value = String(c.scaleDenominator);
    }

    const btnLockPanel = document.getElementById('btn-lock-extent');
    const btnLockFloating = document.getElementById('btn-lock-extent-floating');
    const lockHint = document.getElementById('layout-lock-hint');

    if (btnLockPanel) {
      btnLockPanel.setAttribute('aria-pressed', String(c.extentLocked));
      btnLockPanel.classList.toggle('is-locked', c.extentLocked);
      btnLockPanel.innerHTML = c.extentLocked
        ? '<span class="ui-icon-lock-fill ui-icon--sm" aria-hidden="true"></span><span>Emprise géographique verrouillée</span>'
        : '<span class="ui-icon-lock-unlock-line ui-icon--sm" aria-hidden="true"></span><span>Fixer l’emprise géographique</span>';
    }

    if (btnLockFloating) {
      btnLockFloating.setAttribute('aria-pressed', String(c.extentLocked));
      btnLockFloating.classList.toggle('is-locked', c.extentLocked);
      btnLockFloating.innerHTML = c.extentLocked
        ? '<span class="ui-icon-lock-fill ui-icon--sm" aria-hidden="true"></span><span>Emprise fixée</span>'
        : '<span class="ui-icon-lock-unlock-line ui-icon--sm" aria-hidden="true"></span><span>Fixer l’emprise</span>';
    }

    if (lockHint) {
      lockHint.textContent = c.extentLocked
        ? 'Cadre utile ancré au mètre près sur le terrain : zoomez, déplacez-vous et éditez librement.'
        : 'La feuille reste centrée dans le corridor libre. Activez le cadenas pour l’ancrer sur le terrain.';
    }

    const chkNorth = document.getElementById('layout-north-enabled') as HTMLInputElement | null;
    const grpNorth = document.getElementById('group-north-details');
    if (chkNorth) chkNorth.checked = c.northEnabled;
    if (grpNorth) grpNorth.hidden = !c.northEnabled;

    document.querySelectorAll<HTMLButtonElement>('[data-north-style]').forEach((btn) => {
      const match = btn.dataset.northStyle === c.northStyle;
      btn.setAttribute('aria-pressed', String(match));
      btn.classList.toggle('is-selected', match);
    });

    const selNorthPos = document.getElementById('layout-north-pos') as HTMLSelectElement | null;
    if (selNorthPos) selNorthPos.value = c.northPosition;

    const rngNorthSize = document.getElementById('layout-north-size') as HTMLInputElement | null;
    const valNorthSize = document.getElementById('val-north-size');
    if (rngNorthSize) rngNorthSize.value = String(c.northSize);
    if (valNorthSize) valNorthSize.textContent = `${c.northSize}`;

    const chkGrid = document.getElementById('layout-grid-enabled') as HTMLInputElement | null;
    const grpGrid = document.getElementById('group-grid-details');
    if (chkGrid) chkGrid.checked = c.gridEnabled;
    if (grpGrid) grpGrid.hidden = !c.gridEnabled;

    const selGridType = document.getElementById('layout-grid-type') as HTMLSelectElement | null;
    if (selGridType) selGridType.value = c.gridType;

    const selGridStep = document.getElementById('layout-grid-step') as HTMLSelectElement | null;
    if (selGridStep) selGridStep.value = c.gridStep;

    const inpGridColor = document.getElementById('layout-grid-color') as HTMLInputElement | null;
    const valGridHex = document.getElementById('val-grid-color-hex');
    if (inpGridColor) inpGridColor.value = c.gridColor;
    if (valGridHex) valGridHex.textContent = c.gridColor.toUpperCase();

    const rngGridOpacity = document.getElementById('layout-grid-opacity') as HTMLInputElement | null;
    const valGridOp = document.getElementById('val-grid-opacity');
    if (rngGridOpacity) rngGridOpacity.value = String(c.gridOpacity);
    if (valGridOp) valGridOp.textContent = `${c.gridOpacity} %`;

    const selGridLineStyle = document.getElementById('layout-grid-line-style') as HTMLSelectElement | null;
    if (selGridLineStyle) selGridLineStyle.value = c.gridLineStyle;

    const chkGridHalo = document.getElementById('layout-grid-halo') as HTMLInputElement | null;
    if (chkGridHalo) chkGridHalo.checked = c.gridHaloEnabled;

    const chkGridLabels = document.getElementById('layout-grid-labels') as HTMLInputElement | null;
    if (chkGridLabels) chkGridLabels.checked = c.gridLabelsEnabled;

    const selGridFont = document.getElementById('layout-grid-font') as HTMLSelectElement | null;
    if (selGridFont) selGridFont.value = c.gridFont;

    const inpGridLabelSize = document.getElementById('layout-grid-label-size') as HTMLInputElement | null;
    if (inpGridLabelSize && document.activeElement !== inpGridLabelSize) {
      inpGridLabelSize.value = String(c.gridLabelSize);
    }

    const chkLegend = document.getElementById('layout-legend-enabled') as HTMLInputElement | null;
    const grpLegend = document.getElementById('group-legend-details');
    if (chkLegend) chkLegend.checked = c.legendEnabled;
    if (grpLegend) grpLegend.hidden = !c.legendEnabled;

    const chkLegendFilter = document.getElementById('layout-legend-filter-extent') as HTMLInputElement | null;
    if (chkLegendFilter) chkLegendFilter.checked = c.legendFilterExtent;

    const inpLegendTitle = document.getElementById('layout-legend-title') as HTMLInputElement | null;
    if (inpLegendTitle && document.activeElement !== inpLegendTitle) {
      inpLegendTitle.value = c.legendTitle;
    }

    const selLegendPos = document.getElementById('layout-legend-pos') as HTMLSelectElement | null;
    if (selLegendPos) selLegendPos.value = c.legendPosition;

    const chkDeclutter = document.getElementById('layout-label-declutter') as HTMLInputElement | null;
    if (chkDeclutter) chkDeclutter.checked = c.labelDeclutter;

    const selDpi = document.getElementById('layout-dpi') as HTMLSelectElement | null;
    if (selDpi) selDpi.value = String(c.dpi);

    const chkFeatureScale = document.getElementById('layout-feature-scale') as HTMLInputElement | null;
    if (chkFeatureScale) chkFeatureScale.checked = c.featureScalePreview;

    const inpMapIssuer = document.getElementById('layout-map-issuer') as HTMLInputElement | null;
    if (inpMapIssuer && document.activeElement !== inpMapIssuer) {
      inpMapIssuer.value = c.mapIssuer;
    }

    const inpMapTitle = document.getElementById('layout-map-title') as HTMLInputElement | null;
    if (inpMapTitle && document.activeElement !== inpMapTitle) {
      inpMapTitle.value = c.mapTitle;
    }

    const inpMapCredits = document.getElementById('layout-map-credits') as HTMLInputElement | null;
    if (inpMapCredits && document.activeElement !== inpMapCredits) {
      inpMapCredits.value = c.mapCredits;
    }

    // Gabarit militaire
    document.querySelectorAll<HTMLButtonElement>('[data-sheet-template]').forEach((btn) => {
      const on = btn.dataset.sheetTemplate === c.sheetTemplate;
      btn.classList.toggle('is-selected', on);
      btn.setAttribute('aria-pressed', String(on));
    });
    const milFields = document.getElementById('layout-military-fields');
    if (milFields) milFields.hidden = c.sheetTemplate !== 'military';
    const setVal = (id: string, value: string) => {
      const el = document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement | null;
      if (el && document.activeElement !== el) el.value = value;
    };
    setVal('mil-country', c.milCountry);
    setVal('mil-sheet-number', c.milSheetNumber);
    setVal('mil-series', c.milSeries);
    setVal('mil-edition', c.milEdition);
    setVal('mil-classification', c.milClassification);
    setVal('mil-info-date', c.milInfoDate);
    setVal('mil-vdatum', c.milVerticalDatum);
    setVal('mil-notes', c.milNotes);
    setVal('mil-contour', c.milContourInterval > 0 ? String(c.milContourInterval) : '');
    document.querySelectorAll<HTMLInputElement>('#mil-adjoining [data-adj]').forEach((inp) => {
      const idx = parseInt(inp.dataset.adj ?? '', 10);
      if (document.activeElement !== inp) inp.value = c.milAdjoining[idx] ?? '';
    });
    document.querySelectorAll<HTMLInputElement>('[data-mil-block]').forEach((chk) => {
      const key = chk.dataset.milBlock as keyof PrintLayoutConfig['milBlocks'] | undefined;
      if (key && key in c.milBlocks) chk.checked = c.milBlocks[key];
    });
    this.syncMilitaryCenterBadge();

    const isMil = c.sheetTemplate === 'military';
    const mtmOn = isMil && c.milMtmSnap;
    const chkMtm = document.getElementById('mil-mtm-snap') as HTMLInputElement | null;
    if (chkMtm) chkMtm.checked = c.milMtmSnap;
    document.querySelectorAll<HTMLButtonElement>('[data-mil-scale]').forEach((btn) => {
      const on = parseInt(btn.dataset.milScale ?? '', 10) === c.scaleDenominator;
      btn.classList.toggle('is-selected', on);
      btn.setAttribute('aria-pressed', String(on));
    });
    const mtmOptions = document.getElementById('mil-mtm-options');
    if (mtmOptions) mtmOptions.hidden = !c.milMtmSnap;
    setVal('mil-mtm-origin-lon', String(c.milMtmOriginLon));
    setVal('mil-mtm-origin-lat', String(c.milMtmOriginLat));
    const selQuarter = document.getElementById('mil-mtm-quarter') as HTMLSelectElement | null;
    if (selQuarter) selQuarter.value = c.milMtmQuarterStyle;
    // Échelle limitée au 1:50 000 / 1:100 000 et format calculé en gabarit militaire
    const selScale = document.getElementById('layout-scale-preset') as HTMLSelectElement | null;
    selScale?.querySelectorAll('option').forEach((opt) => {
      opt.disabled = isMil && opt.value !== '50000' && opt.value !== '100000';
    });
    const inpScaleCustom = document.getElementById('layout-scale-custom') as HTMLInputElement | null;
    if (inpScaleCustom) inpScaleCustom.disabled = isMil;
    const selFormat = document.getElementById('layout-format') as HTMLSelectElement | null;
    if (selFormat) selFormat.disabled = mtmOn;
    document.querySelectorAll<HTMLButtonElement>('[data-orientation]').forEach((b) => (b.disabled = mtmOn));
    const inpSheetNum = document.getElementById('mil-sheet-number') as HTMLInputElement | null;
    if (inpSheetNum) inpSheetNum.disabled = mtmOn;
    document.querySelectorAll<HTMLInputElement>('#mil-adjoining [data-adj]').forEach((inp) => (inp.disabled = mtmOn));
    this.syncMtmInfo();

    const loupeBody = document.getElementById('loupe-body');
    const btnLoupeToggle = document.getElementById('btn-loupe-collapse');
    const btnLoupePick = document.getElementById('btn-loupe-pick');
    if (loupeBody) loupeBody.hidden = !c.loupeEnabled;
    if (btnLoupeToggle) {
      btnLoupeToggle.setAttribute('aria-expanded', String(c.loupeEnabled));
      btnLoupeToggle.innerHTML = `<span class="${c.loupeEnabled ? 'ui-icon-arrow-down-s-line' : 'ui-icon-arrow-up-s-line'} ui-icon--sm" aria-hidden="true"></span>`;
    }
    if (btnLoupePick) {
      btnLoupePick.classList.toggle('is-active', this.pickingLoupeTarget);
      btnLoupePick.setAttribute('aria-pressed', String(this.pickingLoupeTarget));
    }

    this.updateSummaryLabels();
  }

  private lastMtmNumber = '';

  /** Met à jour l'encart d'information de la coupure MTM et les champs dérivés. */
  private syncMtmInfo(): void {
    const info = document.getElementById('mil-mtm-info');
    const mtm = this.getMtmContext();
    if (!info) return;
    if (!mtm) {
      info.hidden = true;
      this.lastMtmNumber = '';
      return;
    }
    const s = mtm.sheet;
    const dm = (v: number, pos: string, neg: string) => {
      const a = Math.abs(v);
      let d = Math.floor(a);
      let m = Math.round((a - d) * 60);
      if (m === 60) {
        d += 1;
        m = 0;
      }
      return `${d}°${String(m).padStart(2, '0')}′ ${v >= 0 ? pos : neg}`;
    };
    const metrics = getPrintableSheetMetricsMm(this.config.format, this.config.orientation, this.getSheetGeometry());
    info.hidden = false;
    info.textContent =
      `Feuille ${s.number} • 1:${s.scale === 50000 ? '50 000' : '100 000'} • ` +
      `${dm(s.west, 'E', 'O')} – ${dm(s.east, 'E', 'O')} • ${dm(s.south, 'N', 'S')} – ${dm(s.north, 'N', 'S')} • ` +
      `papier ${Math.round(metrics.widthMm)} × ${Math.round(metrics.heightMm)} mm`;
    const inpSheetNum = document.getElementById('mil-sheet-number') as HTMLInputElement | null;
    if (inpSheetNum) inpSheetNum.value = s.number;
    document.querySelectorAll<HTMLInputElement>('#mil-adjoining [data-adj]').forEach((inp) => {
      const idx = parseInt(inp.dataset.adj ?? '', 10);
      inp.value = mtm.adjoining[idx] ?? '';
    });
    const center = document.getElementById('mil-adjoining-center');
    if (center) center.textContent = s.number;
    if (this.lastMtmNumber !== s.number) {
      this.lastMtmNumber = s.number;
      this.updateSummaryLabels();
    }
  }

  private syncMilitaryCenterBadge(): void {
    const el = document.getElementById('mil-adjoining-center');
    if (el) el.textContent = this.config.milSheetNumber.trim() || '—';
  }

  /** Rappel d'échelle quand le fond simili DTM50 est imprimé à une autre échelle que le 1:50 000. */
  private updateDtm50Hint(): void {
    const hint = document.getElementById('layout-dtm50-hint');
    if (!hint) return;
    const scale = this.config.scaleDenominator;
    const show = this.currentBasemap === 'dtm50' && scale !== DTM50_REFERENCE_SCALE;
    hint.hidden = !show;
    if (!show) return;
    hint.textContent =
      scale <= DTM50_PAPER_SIZE_LIMIT
        ? `Fond simili DTM50 : symbologie calibrée pour le 1:50 000. Au ${formatScaleDenominator(scale)}, le PDF garde symboles et écritures à leur taille papier (pas d'effet loupe à l'impression) ; seule la densité change.`
        : `Fond simili DTM50 : symbologie calibrée pour le 1:50 000. Au ${formatScaleDenominator(scale)}, symboles réduits et détails masqués (vue d'ensemble).`;
  }

  private updateSummaryLabels(): void {
    this.updateDtm50Hint();
    const c = this.config;
    const { widthMm, heightMm, mapWidthMm, mapHeightMm } = getPrintableSheetMetricsMm(
      c.format,
      c.orientation,
      this.getSheetGeometry(),
    );
    const { widthM, heightM } = getGroundSizeMeters(
      c.format,
      c.orientation,
      c.scaleDenominator,
      this.getSheetGeometry(),
    );
    const { widthPx, heightPx } = getPaperPixelsAtDpi(c.format, c.orientation, c.dpi, this.getSheetGeometry());
    const orientFr = c.orientation === 'landscape' ? 'Paysage' : 'Portrait';
    const scaleStr = formatScaleDenominator(c.scaleDenominator);

    const floatingTitle = document.getElementById('layout-floating-summary');
    const mtmSheet = this.getMtmContext()?.sheet;
    if (floatingTitle) {
      floatingTitle.textContent = mtmSheet
        ? `MTM ${mtmSheet.number} • ${scaleStr} • ${formatDistance(widthM)} × ${formatDistance(heightM)}`
        : `${c.format} ${orientFr} • ${scaleStr} • ${formatDistance(widthM)} × ${formatDistance(heightM)}`;
    }

    const floatingEl = this.floatingBar;
    if (floatingEl) {
      floatingEl.dataset.locked = String(c.extentLocked);
      floatingEl.dataset.format = c.format;
      floatingEl.dataset.orientation = c.orientation;
      floatingEl.dataset.scale = String(c.scaleDenominator);
    }

    const metricPaper = document.getElementById('layout-metric-paper');
    const metricFrame = document.getElementById('layout-metric-frame');
    const metricGround = document.getElementById('layout-metric-ground');
    const metricDpi = document.getElementById('layout-metric-dpi');
    if (metricPaper) metricPaper.textContent = `${widthMm} × ${heightMm} mm`;
    if (metricFrame) metricFrame.textContent = `${mapWidthMm} × ${mapHeightMm} mm`;
    if (metricGround) metricGround.textContent = `${formatDistance(widthM)} × ${formatDistance(heightM)}`;
    if (metricDpi) {
      const wStr = String(widthPx).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
      const hStr = String(heightPx).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
      metricDpi.textContent = `${wStr} × ${hStr} px`;
    }
    const metricDpiLabel = document.getElementById('layout-metric-dpi-label');
    if (metricDpiLabel) metricDpiLabel.textContent = `PDF ${c.dpi} DPI`;

    const coordsBadge = document.getElementById('layout-locked-coords');
    if (c.extentLocked && c.lockedCenter3857) {
      const [lon, lat] = toLonLat(c.lockedCenter3857);
      if (coordsBadge) {
        coordsBadge.hidden = false;
        coordsBadge.textContent = `Centre fixé : ${lat.toFixed(4)}° N, ${lon.toFixed(4)}° E`;
      }
    } else if (coordsBadge) {
      coordsBadge.hidden = true;
    }
  }

  private refreshLegendEditor(force: boolean): void {
    const container = document.getElementById('layout-legend-items');
    if (!container) return;

    const filterExt = this.config.legendFilterExtent ? this.getSheetExtent3857() : null;
    const entries = applyLegendOrder(
      extractLegendEntries(
        this.vectorSource.getFeatures(),
        this.legendCustomLabels,
        filterExt,
        this.getActiveProjection().code,
      ),
      this.config.legendOrder,
    );

    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    const sigHash = `${isDark ? 'D' : 'L'}::` + entries
      .map((e) => `${e.signature}::${e.autoLabel}::${e.count}`)
      .join('||');

    if (!force && sigHash === this.lastLegendSignatureHash) {
      return;
    }
    this.lastLegendSignatureHash = sigHash;
    container.innerHTML = '';

    if (entries.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'sig-legend-empty-hint';
      empty.textContent = this.config.legendFilterExtent
        ? 'Aucune entité visible dans le cadre utile de la feuille.'
        : 'Aucune entité visible sur la carte.';
      container.appendChild(empty);
      return;
    }

    for (const entry of entries) {
      const row = document.createElement('div');
      row.className = 'sig-legend-edit-row';
      row.dataset.signature = entry.signature;
      row.draggable = false;

      const isHidden = this.config.hiddenLegendSignatures.includes(entry.signature);
      if (isHidden) row.classList.add('is-legend-hidden');

      const grip = document.createElement('span');
      grip.className = 'sig-legend-edit-grip';
      grip.title = 'Glisser pour réordonner l’entrée';
      grip.setAttribute('aria-hidden', 'true');
      grip.draggable = true;
      grip.textContent = '⋮⋮';

      grip.addEventListener('dragstart', (de) => {
        this.draggedLegendSignature = entry.signature;
        row.classList.add('is-dragging');
        if (de.dataTransfer) {
          de.dataTransfer.effectAllowed = 'move';
          de.dataTransfer.setData('text/plain', entry.signature);
          de.dataTransfer.setDragImage(row, 20, 14);
        }
      });

      grip.addEventListener('dragend', () => {
        this.draggedLegendSignature = null;
        row.classList.remove('is-dragging');
      });

      row.addEventListener('dragover', (de) => {
        const src = this.draggedLegendSignature;
        if (!src || src === entry.signature) return;
        de.preventDefault();
        if (de.dataTransfer) de.dataTransfer.dropEffect = 'move';
        const rect = row.getBoundingClientRect();
        const isAbove = de.clientY < rect.top + rect.height / 2;
        row.classList.toggle('is-drop-above', isAbove);
        row.classList.toggle('is-drop-below', !isAbove);
      });

      row.addEventListener('dragleave', () => {
        row.classList.remove('is-drop-above', 'is-drop-below');
      });

      row.addEventListener('drop', (de) => {
        de.preventDefault();
        const src = this.draggedLegendSignature || de.dataTransfer?.getData('text/plain') || '';
        const rect = row.getBoundingClientRect();
        const dropAbove = de.clientY < rect.top + rect.height / 2;
        row.classList.remove('is-drop-above', 'is-drop-below');
        this.draggedLegendSignature = null;

        if (!src || src === entry.signature) return;
        const rows = Array.from(
          container.querySelectorAll<HTMLElement>('.sig-legend-edit-row'),
        );
        const fromIdx = rows.findIndex((r) => r.dataset.signature === src);
        const overIdx = rows.findIndex((r) => r.dataset.signature === entry.signature);
        if (fromIdx < 0 || overIdx < 0) return;

        let targetIdx = dropAbove ? overIdx : overIdx + 1;
        if (fromIdx < targetIdx) targetIdx -= 1;
        if (targetIdx < 0 || targetIdx > rows.length) return;

        const [moved] = rows.splice(fromIdx, 1);
        rows.splice(targetIdx, 0, moved);
        rows.forEach((r) => container.appendChild(r));

        this.config.legendOrder = rows
          .map((r) => r.dataset.signature)
          .filter((s): s is string => Boolean(s));
        this.renderOverlayCanvas();
      });

      const swatch = document.createElement('span');
      swatch.className = 'sig-legend-edit-swatch';
      swatch.style.backgroundColor = getContrastSafeSwatchBg(entry.props.color, isDark);
      swatch.innerHTML = createLegendSwatchSvg(entry);

      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'ui-input sig-input-sm sig-legend-edit-input';
      input.value = entry.displayLabel;
      input.placeholder = entry.autoLabel;
      input.setAttribute('aria-label', `Libellé de légende pour ${entry.autoLabel}`);

      input.addEventListener('input', () => {
        const val = input.value;
        if (val.trim() === '' || val === entry.autoLabel) {
          this.legendCustomLabels.delete(entry.signature);
        } else {
          this.legendCustomLabels.set(entry.signature, val);
        }
        this.renderOverlayCanvas();
      });

      const btnVisibility = document.createElement('button');
      btnVisibility.type = 'button';
      btnVisibility.className = 'sig-icon-action sig-icon-action--xs sig-legend-edit-visibility';
      const syncVisibilityButton = (hidden: boolean) => {
        btnVisibility.title = hidden ? 'Afficher dans la légende' : 'Masquer de la légende';
        btnVisibility.setAttribute(
          'aria-label',
          `${hidden ? 'Afficher' : 'Masquer'} ${entry.autoLabel} dans la légende`,
        );
        btnVisibility.setAttribute('aria-pressed', String(hidden));
        btnVisibility.innerHTML = `<span class="${hidden ? 'ui-icon-eye-off-line' : 'ui-icon-eye-line'} ui-icon--sm" aria-hidden="true"></span>`;
      };
      syncVisibilityButton(isHidden);

      btnVisibility.addEventListener('click', (ce) => {
        ce.stopPropagation();
        const hidden = !this.config.hiddenLegendSignatures.includes(entry.signature);
        if (hidden) {
          this.config.hiddenLegendSignatures.push(entry.signature);
        } else {
          this.config.hiddenLegendSignatures = this.config.hiddenLegendSignatures.filter(
            (signature) => signature !== entry.signature,
          );
        }
        row.classList.toggle('is-legend-hidden', hidden);
        syncVisibilityButton(hidden);
        this.renderOverlayCanvas();
      });

      row.append(grip, swatch, input, btnVisibility);
      container.appendChild(row);
    }
  }

  private getOrComputeGrid(sheetExtent: Extent): ComputedGrid {
    const { widthM, heightM } = getGroundSizeMeters(
      this.config.format,
      this.config.orientation,
      this.config.scaleDenominator,
      this.getSheetGeometry(),
    );
    const longSideM = Math.max(widthM, heightM);
    const projection = this.getActiveProjection();

    const key = [
      projection.code,
      sheetExtent.map((n) => n.toFixed(2)).join(','),
      this.config.gridType,
      this.getEffectiveConfig().gridStep,
      Math.round(longSideM),
    ].join('|');

    if (this.cachedGrid && this.cachedGridKey === key) {
      return this.cachedGrid;
    }

    const computed = projection.isLocalTm && projection.gridCode
      ? computeUtmGridInProjection(
          sheetExtent,
          projection.code,
          projection.gridCode,
          projection.zone as number,
          projection.hemisphere as 'N' | 'S',
          1000,
        )
      : projection.isUtm
      ? computeUtmNativeGrid(
          sheetExtent,
          longSideM,
          this.config.gridType as 'mgrs' | 'utm',
          this.getEffectiveConfig().gridStep,
          projection.zone as number,
          projection.hemisphere as 'N' | 'S',
        )
      : computeCoordinateGrid(
          sheetExtent,
          longSideM,
          this.config.gridType,
          this.getEffectiveConfig().gridStep,
        );
    this.cachedGridKey = key;
    this.cachedGrid = computed;

    const badgeEl = document.getElementById('val-grid-effective');
    if (badgeEl) {
      const compactZone = computed.zoneBadge.replace(/^MGRS\s+/, '');
      badgeEl.textContent = `${compactZone} · ${computed.effectiveStepLabel}`;
    }

    return computed;
  }

  /**
   * Calcule le facteur d'échelle des symboles vectoriels de la carte principale pour qu'ils
   * apparaissent à la taille physique exacte du PDF final (format papier × niveau de zoom).
   */
  private computeFeaturePreviewScale(): number {
    const { mapWidthMm, formatScale } = getPrintableSheetMetricsMm(
      this.config.format,
      this.config.orientation,
      this.getSheetGeometry(),
    );
    const sheetBox = extentToScreenBox(this.map, this.getSheetExtentActive());
    if (!sheetBox || sheetBox.width < 12) return 1;
    const screenPxPerMm = sheetBox.width / Math.max(1, mapWidthMm);
    return computeFeaturePreviewScale(screenPxPerMm, formatScale);
  }

  private syncFeaturePreviewScale(): void {
    const factor =
      this.config.active && this.config.featureScalePreview
        ? this.computeFeaturePreviewScale()
        : 1;
    if (
      this.lastFeatureScaleFactor !== null &&
      Math.abs(this.lastFeatureScaleFactor - factor) < 1e-6
    ) {
      return;
    }
    this.lastFeatureScaleFactor = factor;
    this.callbacks.onFeatureScaleChange(factor);
  }

  public renderAll(): void {
    if (!this.config.active) return;
    this.syncFloatingBarPosition();
    this.syncMtmInfo();
    this.renderOverlayCanvas();
    this.syncLoupeView();
    this.syncFeaturePreviewScale();
  }

  private renderOverlayCanvas(): void {
    if (!this.config.active) return;
    const canvas = this.overlayCanvas;
    const parent = canvas.parentElement;
    if (!parent) return;

    const rect = parent.getBoundingClientRect();
    const w = Math.round(rect.width);
    const h = Math.round(rect.height);
    if (w < 10 || h < 10) return;

    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.round(w * dpr);
    const targetH = Math.round(h * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const sheetExtent = this.getSheetExtentActive();
    const sheetBox = extentToScreenBox(this.map, sheetExtent);
    if (!sheetBox || sheetBox.width < 12 || sheetBox.height < 12) return;

    const sheetMetrics = getPrintableSheetMetricsMm(
      this.config.format,
      this.config.orientation,
      this.getSheetGeometry(),
    );
    const { marginMm, mapWidthMm, formatScale } = sheetMetrics;
    const isMilitary = this.config.sheetTemplate === 'military';
    const screenPxPerMm = sheetBox.width / Math.max(1, mapWidthMm);
    const marginPx = marginMm * screenPxPerMm;
    const screenPixelScale = (screenPxPerMm / (96 / 25.4)) * formatScale;

    const projection = this.getActiveProjection();
    const loupeParams = this.config.loupeEnabled
      ? computeLoupeViewParams(
          sheetExtent,
          this.config.loupeNormalizedOffset,
          this.config.scaleDenominator,
          projection.code,
        )
      : null;
    const loupeBox = loupeParams
      ? extentToScreenBox(this.map, loupeParams.extent)
      : null;

    // 1. Masque extérieur + marge blanche ISO WYSIWYG + filet du cadre utile + réticule 1:1
    drawSheetMaskAndFrame(ctx, w, h, sheetBox, {
      marginPx,
      marginsPx: {
        top: sheetMetrics.marginTopMm * screenPxPerMm,
        right: sheetMetrics.marginRightMm * screenPxPerMm,
        bottom: sheetMetrics.marginBottomMm * screenPxPerMm,
        left: sheetMetrics.marginLeftMm * screenPxPerMm,
      },
      frameColor: this.isMtmSnapActive() ? 'rgba(0,0,0,0)' : isMilitary ? '#1a1a1a' : undefined,
      extentLocked: this.config.extentLocked,
      loupeScreenBox: loupeBox,
    });

    // 1 bis. Grille d'assemblage MTM autour de la feuille (dans la zone masquée)
    if (this.isMtmSnapActive()) {
      this.drawMtmIndexOverlay(ctx, w, h, {
        left: sheetBox.left - sheetMetrics.marginLeftMm * screenPxPerMm,
        top: sheetBox.top - sheetMetrics.marginTopMm * screenPxPerMm,
        right: sheetBox.right + sheetMetrics.marginRightMm * screenPxPerMm,
        bottom: sheetBox.bottom + sheetMetrics.marginBottomMm * screenPxPerMm,
      });
    }

    // 2. Grille de coordonnées (MGRS / UTM / WGS84) + étiquettes latérales ±90° dans la marge blanche
    let computedGrid: ComputedGrid | null = null;
    if (this.config.gridEnabled) {
      computedGrid = this.getOrComputeGrid(sheetExtent);
      drawCoordinateGridOnCanvas(
        ctx,
        computedGrid,
        sheetBox,
        (coord) => {
          const px = this.map.getPixelFromCoordinate(coord);
          return px ? [px[0], px[1]] : null;
        },
        {
          color: this.config.gridColor,
          opacity: this.config.gridOpacity,
          lineStyle: this.config.gridLineStyle,
          haloEnabled: this.config.gridHaloEnabled,
          labelsEnabled: this.config.gridLabelsEnabled && !this.isMtmSnapActive(),
          font: this.config.gridFont,
          labelSize: this.config.gridLabelSize,
          pixelScale: screenPixelScale,
          rotateSideLabels: true,
        },
      );
    }

    const occupied: OccupiedCornerBox[] = [];
    const furnitureOpts = { pxPerMm: screenPxPerMm, formatScale };

    const orderedEntries = this.config.legendEnabled || isMilitary
      ? applyLegendOrder(
          extractLegendEntries(
            this.vectorSource.getFeatures(),
            this.legendCustomLabels,
            this.config.legendFilterExtent ? this.getSheetExtent3857() : null,
            this.getActiveProjection().code,
          ),
          this.config.legendOrder,
        )
      : [];
    const entries = filterHiddenLegendEntries(
      orderedEntries,
      this.config.hiddenLegendSignatures,
    );
    // Toutes les entrées étant masquées, on n'affiche aucun encadré vide sur la feuille.
    const allEntriesHidden = orderedEntries.length > 0 && entries.length === 0;

    // 3. Cartouche Graticule WYSIWYG + Échelle graphique exacte (Bas droite) — gabarit standard
    if (!isMilitary) {
      const cartoucheMeta = buildCartoucheMeta(
        this.config,
        this.currentBasemap,
        this.getActiveProjection(),
      );
      const cartoucheRect = drawCartoucheOnCanvas(
        ctx,
        sheetBox,
        cartoucheMeta,
        occupied,
        furnitureOpts,
      );
      if (cartoucheRect) {
        occupied.push({ pos: 'bottom-right', rect: cartoucheRect });
      }
    }

    // 4. Flèche du Nord WYSIWYG
    if (this.config.northEnabled) {
      const northRect = drawNorthArrowOnCanvas(
        ctx,
        sheetBox,
        this.config.northStyle,
        this.config.northPosition,
        this.config.northSize,
        occupied,
        furnitureOpts,
      );
      if (northRect) {
        occupied.push({ pos: this.config.northPosition, rect: northRect });
      }
    }

    // 5. Légende dynamique WYSIWYG (filtrée sur l'emprise si activé) — gabarit standard
    if (!isMilitary && this.config.legendEnabled && !allEntriesHidden) {
      drawLegendOnCanvas(
        ctx,
        sheetBox,
        this.config.legendTitle,
        this.config.legendPosition,
        entries,
        occupied,
        furnitureOpts,
      );
    }

    // 6. Habillage hors-cadre de la feuille militaire (identique au PDF)
    if (isMilitary) {
      const prims = this.getMilitaryMarginalia(sheetExtent, sheetMetrics, allEntriesHidden ? [] : entries);
      paintMarginaliaOnCanvas(
        ctx,
        prims,
        sheetBox.left - sheetMetrics.mapLeftMm * screenPxPerMm,
        sheetBox.top - sheetMetrics.mapTopMm * screenPxPerMm,
        screenPxPerMm,
      );
    }
  }

  /**
   * Trace la grille d'assemblage MTM (coupures voisines et leurs numéros) dans la zone masquée
   * autour de la feuille, pour visualiser le découpage pendant la navigation.
   */
  private drawMtmIndexOverlay(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    paper: { left: number; top: number; right: number; bottom: number },
  ): void {
    const mtm = this.getMtmContext();
    if (!mtm) return;
    const view = this.map.getView();
    const code = view.getProjection().getCode();
    const extent = view.calculateExtent([w, h]);
    const ll0 = toLonLat([extent[0], extent[1]], code);
    const ll1 = toLonLat([extent[2], extent[3]], code);
    const bbox = {
      west: Math.min(ll0[0], ll1[0]),
      east: Math.max(ll0[0], ll1[0]),
      south: Math.min(ll0[1], ll1[1]),
      north: Math.max(ll0[1], ll1[1]),
    };
    const origin = { lon: this.config.milMtmOriginLon, lat: this.config.milMtmOriginLat };
    const sheets = mtmIndexLines(bbox, mtm.sheet.scale, origin, this.config.milMtmQuarterStyle, 80);
    const px = (lon: number, lat: number) => this.map.getPixelFromCoordinate(fromLonLat([lon, lat], code));

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, w, h);
    ctx.rect(paper.left, paper.top, paper.right - paper.left, paper.bottom - paper.top);
    ctx.clip('evenodd');
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.55)';
    ctx.lineWidth = 1;
    ctx.setLineDash([5, 4]);
    ctx.font = '600 11px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const sh of sheets) {
      const ring: Array<[number, number]> = [];
      const N = 8;
      for (let i = 0; i <= N; i++) ring.push([sh.west + ((sh.east - sh.west) * i) / N, sh.north]);
      for (let i = 1; i <= N; i++) ring.push([sh.east, sh.north - ((sh.north - sh.south) * i) / N]);
      for (let i = 1; i <= N; i++) ring.push([sh.east - ((sh.east - sh.west) * i) / N, sh.south]);
      for (let i = 1; i < N; i++) ring.push([sh.west, sh.south + ((sh.north - sh.south) * i) / N]);
      ctx.beginPath();
      ring.forEach(([lo, la], i) => {
        const q = px(lo, la);
        if (!q) return;
        if (i === 0) ctx.moveTo(q[0], q[1]);
        else ctx.lineTo(q[0], q[1]);
      });
      ctx.closePath();
      ctx.stroke();
      const c = px((sh.west + sh.east) / 2, (sh.south + sh.north) / 2);
      if (c) {
        ctx.fillStyle = 'rgba(255, 255, 255, 0.78)';
        ctx.fillText(sh.number, c[0], c[1]);
      }
    }
    ctx.restore();
  }

  private startLoadingAnimation(): void {
    if (this.loadingAnimTimer !== null) return;
    this.loadingAnimTimer = window.setInterval(() => {
      if (!this.config.active || this.pendingMarginDataKey === '') {
        this.stopLoadingAnimation();
        return;
      }
      this.loadingPhase = (this.loadingPhase + 1) % 3;
      this.renderOverlayCanvas();
    }, 280);
  }

  private stopLoadingAnimation(): void {
    if (this.loadingAnimTimer !== null) window.clearInterval(this.loadingAnimTimer);
    this.loadingAnimTimer = null;
  }

  /** Charge (après un court délai d'inactivité) les altitudes et limites d'une emprise. */
  private scheduleMarginDataLoad(
    dataKey: string,
    transforms: ReturnType<typeof createSheetTransforms>,
    metrics: { mapLeftMm: number; mapTopMm: number; mapWidthMm: number; mapHeightMm: number },
    want: { elevation: boolean; boundaries: boolean },
  ): void {
    if (this.pendingMarginDataKey === dataKey) return;
    this.pendingMarginDataKey = dataKey;
    if (this.marginDataTimer !== null) window.clearTimeout(this.marginDataTimer);
    this.marginDataTimer = window.setTimeout(() => {
      this.marginDataTimer = null;
      const corners = [
        transforms.sheetMmToLonLat(metrics.mapLeftMm, metrics.mapTopMm),
        transforms.sheetMmToLonLat(metrics.mapLeftMm + metrics.mapWidthMm, metrics.mapTopMm + metrics.mapHeightMm),
        transforms.sheetMmToLonLat(metrics.mapLeftMm, metrics.mapTopMm + metrics.mapHeightMm),
        transforms.sheetMmToLonLat(metrics.mapLeftMm + metrics.mapWidthMm, metrics.mapTopMm),
      ].filter((c): c is [number, number] => c !== null);
      if (corners.length === 0) return;
      void ensureMarginData(
        dataKey,
        (u, v) =>
          transforms.sheetMmToLonLat(
            metrics.mapLeftMm + u * metrics.mapWidthMm,
            metrics.mapTopMm + v * metrics.mapHeightMm,
          ),
        {
          west: Math.min(...corners.map((c) => c[0])),
          east: Math.max(...corners.map((c) => c[0])),
          south: Math.min(...corners.map((c) => c[1])),
          north: Math.max(...corners.map((c) => c[1])),
        },
        want,
        metrics.mapWidthMm / metrics.mapHeightMm,
        // Affichage progressif : le relief, puis les tracés des limites, puis les noms des zones.
        () => {
          if (this.pendingMarginDataKey !== dataKey || !this.config.active) return;
          this.cachedMarginaliaKey = '';
          this.renderOverlayCanvas();
        },
      ).then(() => {
        // Seule la dernière emprise demandée met à jour l'affichage.
        if (this.pendingMarginDataKey !== dataKey) return;
        this.pendingMarginDataKey = '';
        this.stopLoadingAnimation();
        this.cachedMarginaliaKey = '';
        this.renderOverlayCanvas();
        // Échec partiel (serveur saturé) : nouvel essai automatique à l'échéance, même si la
        // feuille ne bouge plus (emprise fixée).
        const retryIn = marginDataRetryIn(dataKey);
        if (retryIn !== null) {
          window.setTimeout(() => {
            if (!this.config.active) return;
            this.cachedMarginaliaKey = '';
            this.renderOverlayCanvas();
          }, retryIn + 100);
        }
      });
    }, 350);
  }

  /**
   * Habillage militaire mis en cache : il ne dépend que de la configuration, de l'emprise
   * et de la légende, et non du niveau de zoom (seule la peinture est redimensionnée).
   */
  private getMilitaryMarginalia(
    sheetExtent: Extent,
    metrics: ReturnType<typeof getPrintableSheetMetricsMm>,
    legendEntries: LegendEntry[],
  ): MgPrim[] {
    const projection = this.getActiveProjection();
    const key = JSON.stringify([
      sheetExtent.map((n) => Math.round(n)),
      projection.code,
      this.config,
      this.getMtmContext()?.sheet.number ?? '',
      this.loadingAnimTimer !== null ? this.loadingPhase : -1,
      this.currentBasemap,
      legendEntries.map((e) => [e.signature, e.displayLabel]),
      new Date().toDateString(),
    ]);
    if (this.cachedMarginalia && this.cachedMarginaliaKey === key) {
      return this.cachedMarginalia;
    }
    const transforms = createSheetTransforms(sheetExtent, metrics, projection.code, projection.gridCode);
    const want = {
      elevation: this.config.milBlocks.elevationGuide,
      boundaries: this.config.milBlocks.boundaries,
    };
    let data: MarginData | null = { elevation: null, boundaries: null };
    if (want.elevation || want.boundaries) {
      const dataKey = marginDataKey(sheetExtent, projection.code, want);
      data = getCachedMarginData(dataKey, want);
      if (data.loading?.elevation || data.loading?.boundaries || data.loading?.hydro) {
        // Mise à jour dynamique : aucune donnée de l'emprise précédente n'est réaffichée ;
        // un indicateur animé s'affiche jusqu'au rééchantillonnage de la nouvelle emprise.
        this.scheduleMarginDataLoad(dataKey, transforms, metrics, want);
        this.startLoadingAnimation();
      }
    }
    const mtm = this.getMtmContext();
    const prims = buildMilitaryMarginalia({
      config: this.config,
      sheet: {
        widthMm: metrics.widthMm,
        heightMm: metrics.heightMm,
        mapLeftMm: metrics.mapLeftMm,
        mapTopMm: metrics.mapTopMm,
        mapWidthMm: metrics.mapWidthMm,
        mapHeightMm: metrics.mapHeightMm,
        formatScale: metrics.formatScale,
      },
      ...transforms,
      projection: { isUtm: projection.isUtm, zone: projection.zone, hemisphere: projection.hemisphere },
      mtm: mtm ? { sheet: mtm.sheet, adjoining: mtm.adjoining } : null,
      data,
      loadingPhase: this.loadingPhase,
      legendEntries,
      basemapCredits: basemapCredits(this.currentBasemap),
      date: new Date(),
    });
    this.cachedMarginalia = prims;
    this.cachedMarginaliaKey = key;
    return prims;
  }

  public cancelExportPdf(): void {
    if (this.exportAbortController) {
      this.exportAbortController.abort();
    }
  }

  public async exportPdf(): Promise<PdfExportResult | null> {
    if (this.isExportingPdf) return null;
    this.isExportingPdf = true;
    this.exportAbortController = new AbortController();

    if (this.exportHideTimer !== null) {
      window.clearTimeout(this.exportHideTimer);
      this.exportHideTimer = null;
    }

    const btnExport = document.getElementById('btn-export-pdf') as HTMLButtonElement | null;
    const btnCancel = document.getElementById('btn-cancel-export-pdf') as HTMLButtonElement | null;
    const progressWrap = document.getElementById('pdf-export-progress');
    const progressLabel = document.getElementById('pdf-export-progress-label');
    const progressPct = document.getElementById('pdf-export-progress-pct');
    const progressBar = document.getElementById('pdf-export-progress-bar');
    const progressTrack = document.getElementById('pdf-export-progress-track');
    const warningAlert = document.getElementById('pdf-export-warning');
    const warningText = document.getElementById('pdf-export-warning-text');

    if (warningAlert) warningAlert.hidden = true;

    const updateProgressUi = (pct: number, label: string) => {
      const clamped = Math.max(0, Math.min(100, Math.round(pct)));
      if (progressWrap) progressWrap.hidden = false;
      if (progressLabel) progressLabel.textContent = label;
      if (progressPct) progressPct.textContent = `${clamped} %`;
      if (progressBar) progressBar.style.width = `${clamped}%`;
      if (progressTrack) progressTrack.setAttribute('aria-valuenow', String(clamped));
    };

    if (btnExport) {
      btnExport.disabled = true;
      btnExport.textContent = `Export ${this.config.dpi} DPI en cours…`;
    }
    if (btnCancel) {
      btnCancel.hidden = false;
    }
    updateProgressUi(0, `Initialisation de l’export PDF ${this.config.dpi} DPI…`);

    try {
      const mtm = this.getMtmContext();
      const result = await exportMapToPdf({
        config: this.getEffectiveConfig(),
        geometry: this.getSheetGeometry(),
        mtm: mtm ? { sheet: mtm.sheet, adjoining: mtm.adjoining } : null,
        projection: mtm ? mtm.projection : undefined,
        sheetCenter3857: this.getSheetCenter3857(),
        basemapId: this.currentBasemap,
        vectorSource: this.vectorSource,
        legendCustomLabels: this.legendCustomLabels,
        abortSignal: this.exportAbortController.signal,
        onProgress: updateProgressUi,
      });

      if (result.failedTiles > 0 && warningAlert && warningText) {
        warningText.textContent =
          this.currentBasemap === 'dtm50' || this.currentBasemap === 'ign-plan-vecteur'
            ? `${result.failedTiles} tuile(s) vectorielle(s) indisponible(s) malgré les relances : zone(s) laissée(s) en blanc. Relancez l'export.`
            : `${result.failedTiles} tuile(s) haute résolution indisponible(s) sur le serveur : remplacée(s) par le niveau de secours.`;
        warningAlert.hidden = false;
      } else if (
        result.estimatedTiles > MAX_EXPORT_TILES_WARNING &&
        warningAlert &&
        warningText
      ) {
        warningText.textContent =
          `Export volumineux : environ ${result.estimatedTiles} tuiles ont été chargées ` +
          `(${result.dpi} DPI, ${this.config.format} ${this.config.orientation}, 1:${result.scaleDenominator}). ` +
          `Réduisez le DPI ou le format pour un export plus rapide.`;
        warningAlert.hidden = false;
      }

      this.exportHideTimer = window.setTimeout(() => {
        if (!this.isExportingPdf && progressWrap) {
          progressWrap.hidden = true;
        }
      }, 2200);

      return result;
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        updateProgressUi(0, 'Export PDF annulé.');
        this.exportHideTimer = window.setTimeout(() => {
          if (!this.isExportingPdf && progressWrap) {
            progressWrap.hidden = true;
          }
        }, 1200);
        return null;
      }
      const msg = err instanceof Error ? err.message : 'Erreur lors de la génération du PDF';
      updateProgressUi(0, msg);
      console.error('[SIG-Graticule] Échec export PDF :', err);
      return null;
    } finally {
      this.isExportingPdf = false;
      this.exportAbortController = null;
      if (btnExport) {
        btnExport.disabled = false;
        btnExport.textContent = 'Exporter en PDF';
      }
      if (btnCancel) {
        btnCancel.hidden = true;
      }
    }
  }

  /** Reprojection de la vue dédiée à la Loupe 1:1 dans la projection active. */
  private ensureLoupeViewProjection(code: string): void {
    if (!this.loupeMap || !this.loupeView) return;
    if (this.loupeView.getProjection().getCode() === code) return;

    const center = this.loupeView.getCenter();
    const resolution = this.loupeView.getResolution();
    const oldCode = this.loupeView.getProjection().getCode();

    let nextCenter = center;
    let nextResolution = resolution ?? 1;
    if (center && resolution != null) {
      nextCenter = transformCoords(center, oldCode, code) as [number, number];
      nextResolution =
        (resolution * getPointResolution(oldCode, 1, center)) /
        getPointResolution(code, 1, nextCenter);
    }

    this.loupeView = new View({
      projection: code,
      center: nextCenter ?? undefined,
      resolution: nextResolution,
      constrainResolution: false,
    });
    this.loupeMap.setView(this.loupeView);
  }

  private syncLoupeView(): void {
    if (!this.config.active || !this.config.loupeEnabled) return;
    this.ensureLoupeMapInitialized();
    if (!this.loupeView || !this.loupeMap) return;

    const projection = this.getActiveProjection();
    this.ensureLoupeViewProjection(projection.code);
    const sheetExtent = this.getSheetExtentActive();
    const { center, resolutionCss, resolution300Dpi, groundSpanMeters } = computeLoupeViewParams(
      sheetExtent,
      this.config.loupeNormalizedOffset,
      this.config.scaleDenominator,
      projection.code,
    );

    const prevCenter = this.loupeView.getCenter();
    const prevRes = this.loupeView.getResolution();
    if (
      !prevCenter ||
      Math.abs(prevCenter[0] - center[0]) > 0.05 ||
      Math.abs(prevCenter[1] - center[1]) > 0.05
    ) {
      this.loupeView.setCenter(center);
    }
    if (!prevRes || Math.abs(prevRes - resolution300Dpi) / resolution300Dpi > 1e-5) {
      this.loupeView.setResolution(resolution300Dpi);
    }

    const loupeMetaEl = document.getElementById('loupe-scale-caption');
    const loupeCardEl = document.getElementById('loupe-encart');
    if (loupeMetaEl) {
      loupeMetaEl.textContent = `5 × 5 cm papier = ${formatDistance(groundSpanMeters)} terrain • ${formatScaleDenominator(this.config.scaleDenominator)} (300 DPI)`;
    }
    if (loupeCardEl) {
      loupeCardEl.dataset.loupeResolution = resolutionCss.toFixed(6);
      loupeCardEl.dataset.loupeDeviceResolution = resolution300Dpi.toFixed(6);
      loupeCardEl.dataset.loupeGroundMeters = String(Math.round(groundSpanMeters));
      loupeCardEl.dataset.loupeScale = String(this.config.scaleDenominator);
    }

    this.renderLoupeOverlayCanvas();
  }

  private renderLoupeOverlayCanvas(): void {
    if (!this.config.active || !this.config.loupeEnabled || !this.loupeMap) return;
    const canvas = this.loupeOverlayCanvas;
    const dpr = Math.max(window.devicePixelRatio || 1, LOUPE_PIXEL_RATIO);
    const w = LOUPE_CSS_PX;
    const h = LOUPE_CSS_PX;
    const targetW = Math.round(w * dpr);
    const targetH = Math.round(h * dpr);

    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    if (this.config.gridEnabled) {
      const sheetExtent = this.getSheetExtentActive();
      const grid = this.getOrComputeGrid(sheetExtent);
      const box = { left: 0, top: 0, right: w, bottom: h, width: w, height: h };
      const scaleDevToCss = LOUPE_CSS_PX / LOUPE_DEVICE_PX;

      drawCoordinateGridOnCanvas(
        ctx,
        grid,
        box,
        (coord) => {
          const px = this.loupeMap!.getPixelFromCoordinate(coord);
          return px ? [px[0] * scaleDevToCss, px[1] * scaleDevToCss] : null;
        },
        {
          color: this.config.gridColor,
          opacity: this.config.gridOpacity,
          lineStyle: this.config.gridLineStyle,
          haloEnabled: this.config.gridHaloEnabled,
          labelsEnabled: false,
          font: this.config.gridFont,
          labelSize: this.config.gridLabelSize,
          pixelScale: FORMAT_PRINT_SCALE[this.config.format],
        },
      );
    }

    ctx.save();
    ctx.strokeStyle = 'rgba(27, 73, 101, 0.28)';
    ctx.lineWidth = 0.8;
    ctx.beginPath();
    ctx.moveTo(w / 2 - 6, h / 2);
    ctx.lineTo(w / 2 + 6, h / 2);
    ctx.moveTo(w / 2, h / 2 - 6);
    ctx.lineTo(w / 2, h / 2 + 6);
    ctx.stroke();
    ctx.restore();
  }
}
