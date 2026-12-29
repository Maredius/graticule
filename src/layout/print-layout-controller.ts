import OlMap from 'ol/Map.js';
import View from 'ol/View.js';
import type { Extent } from 'ol/extent.js';
import Layer from 'ol/layer/Layer.js';
import LayerGroup from 'ol/layer/Group.js';
import { insertBelowLabels } from '../map/basemaps.ts';
import { fromLonLat, getPointResolution, toLonLat, transform as transformCoords } from 'ol/proj.js';

import type { ExportFormat, MapScale, PdfExportDpi, PrintLayoutConfig, SheetGeometry } from '../types.ts';
import { type DtmSheet, dtmAdjoining, dtmIndexLines, dtmSheetAt } from './sheet-index.ts';
import { type MarginData, type MarginWant, ensureMarginData, getCachedMarginData, marginDataKey, marginDataRetryIn } from './margin-data.ts';
import { loadMarginFonts } from './margin-fonts.ts';
import { dtmSheetFrame } from './dtm-frame.ts';
import { DTM50_PAPER_SIZE_LIMIT, DTM50_REFERENCE_SCALE } from '../map/dtm50/palette.ts';
import { basemapCredits, basemapSourceYears } from '../map/basemaps.ts';
import { onTilesetInfo } from '../map/dtm50/data-sources.ts';
import { loadPlanIgnStatus } from '../map/dtm50/plan-ign-tiles.ts';
import { largestCommuneIn, loadCommunePopulations } from '../map/dtm50/communes.ts';
import { formatDistance } from '../map/geometry-utils.ts';
import {
  EPSG_WGS84_WEB_MERCATOR,
  type LayoutProjection,
  resolveLayoutProjection,
  resolveLocalTmProjection,
} from '../map/projection.ts';
import {
  computeFitResolutionForSheet,
  computeFreeCorridorCenterPx,
  computeSheetExtent,
  DTM_BILINGUAL_PAPER_H_MM,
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
import { drawSheetMaskAndFrame } from './sheet-mask.ts';
import {
  type MgPrim,
  buildMilitaryMarginalia,
  createSheetTransforms,
  paintMarginaliaOnCanvas,
} from './military-marginalia.ts';
import { type PdfExportResult, MAX_EXPORT_TILES_WARNING, exportMapToPdf } from '../export/pdf-exporter.ts';

function exportButtonLabel(format: ExportFormat): string {
  return format === 'geotiff' ? 'Exporter en GeoTIFF' : 'Exporter en PDF';
}

function exportFormatLabel(format: ExportFormat, dpi: number): string {
  return format === 'vector' ? 'PDF vectoriel' : format === 'geotiff' ? `GeoTIFF ${dpi} DPI` : `PDF ${dpi} DPI`;
}

export interface PrintLayoutControllerCallbacks {
  onStatusUpdate: () => void;
}

/** Feuille DTM courante : coupure, projection locale et dimensions papier du cadre utile. */
interface DtmContext {
  sheet: DtmSheet;
  adjoining: string[];
  center3857: [number, number];
  frameMm: { w: number; h: number };
  projection: LayoutProjection;
}

/**
 * Feuille topographique militaire DTM50 / DTM100 : calage sur la coupure DTM, aperçu de
 * la feuille et de son habillage sur la carte, et export.
 */
export class PrintLayoutController {
  private map: OlMap;
  private callbacks: PrintLayoutControllerCallbacks;

  private config: PrintLayoutConfig = {
    format: 'A3',
    orientation: 'landscape',
    scaleDenominator: 50000,
    dpi: 300,
    exportFormat: 'vector',
    extentLocked: false,
    lockedCenter3857: null,

    // Quadrillage UTM noir, plein et sans halo (catalogue d'habillage DTM50, § 3.3.1.5.2 :
    // « all UTM grid lines and ticks shall print black »), un trait par kilomètre.
    gridType: 'mgrs',
    gridStep: '1000',
    gridColor: '#000000',
    gridOpacity: 100,
    gridLineStyle: 'solid',
    gridHaloEnabled: false,
    gridLabelsEnabled: false,
    gridFont: 'Inter',
    gridLabelSize: 11,

    mapIssuer: 'SERVICE CARTOGRAPHIQUE',
    mapTitle: '',
    mapCredits: '',
    milCountry: 'FRANCE',
    milSheetNumber: '',
    milSeries: '',
    milEdition: '1-GRT',
    milNsn: '',
    milLanguage: 'en-fr',
    milTranslatedItalic: true,
    milClassification: 'NON PROTÉGÉ',
    milContourInterval: 10,
    milVerticalDatum: 'NGF-IGN69',
    milInfoDate: '',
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
      objectives: true,
    },
    milDtmOriginLon: -6,
    milDtmOriginLat: 41,

  };

  private started = false;
  private cachedDtm: DtmContext | null = null;
  private cachedDtmKey = '';
  private marginDataTimer: number | null = null;
  private pendingMarginDataKey = '';
  /** Animation de l'indicateur d'actualisation (points défilants) pendant un chargement. */
  private loadingPhase = 0;
  private loadingAnimTimer: number | null = null;
  private cachedMarginalia: MgPrim[] | null = null;
  private cachedMarginaliaKey = '';
  private marginaliaRefreshTimer: number | null = null;
  private marginaliaRefreshAfterMove = false;
  /**
   * Habillage déjà peint, à l'échelle de l'écran : réutilisé tel quel tant que ni l'habillage,
   * ni l'échelle d'affichage, ni la phase de l'indicateur de chargement ne changent (pendant un
   * déplacement de la carte ou l'arrivée des tuiles, seul le décalage change).
   */
  private marginaliaBitmap: {
    canvas: HTMLCanvasElement;
    prims: MgPrim[] | null;
    key: string;
    padMm: number;
    pxPerMm: number;
    dpr: number;
    phase: number;
  } | null = null;
  /** Repeinture nette de l'habillage demandée pour la fin d'un zoom. */
  private marginaliaSharpenPending = false;
  private savedViewBeforeLock: { lonLat: [number, number]; metersPerPixel: number } | null = null;

  private overlayCanvas: HTMLCanvasElement;
  /**
   * Quadrillage de l'écran, dessiné dans une couche de la carte placée juste sous les symboles
   * et écritures : ceux-ci l'interrompent d'eux-mêmes (catalogue § 4.5). Il était auparavant
   * peint au-dessus de tout puis effacé sous chaque écriture, ce qui recopiait à chaque image le
   * canevas entier des écritures et ralentissait déplacements et zooms.
   */
  private readonly gridCanvas: HTMLCanvasElement = document.createElement('canvas');
  private readonly gridLayer = new Layer({
    className: 'ol-layer graticule-grid',
    render: () => {
      this.renderGridCanvas();
      return this.gridContainer;
    },
  });
  /**
   * Conteneur du canevas : OpenLayers dessinerait la couche suivante (les écritures) directement
   * dans un canevas rendu par la couche précédente, et le quadrillage, redessiné hors du rendu de
   * la carte, les effacerait.
   */
  private readonly gridContainer: HTMLDivElement = createGridContainer(this.gridCanvas);
  private floatingBar: HTMLElement;
  private isExportingPdf = false;
  private exportAbortController: AbortController | null = null;
  private exportHideTimer: number | null = null;

  private cachedGridKey = '';
  private cachedGrid: ComputedGrid | null = null;
  private lastDtmNumber = '';
  private autoSheetName = '';

  constructor(map: OlMap, callbacks: PrintLayoutControllerCallbacks) {
    this.map = map;
    this.callbacks = callbacks;

    // Police étroite de l'habillage militaire : une fois chargée, les textes sont remesurés.
    void loadMarginFonts().then((ok) => {
      if (!ok) return;
      this.cachedMarginaliaKey = '';
      this.renderOverlayCanvas();
    });

    this.overlayCanvas = document.getElementById('print-layout-canvas') as HTMLCanvasElement;
    const basemap = this.map.getLayers().getArray().find((l) => l instanceof LayerGroup);
    if (basemap instanceof LayerGroup) insertBelowLabels(basemap, this.gridLayer);
    else this.map.addLayer(this.gridLayer);
    this.floatingBar = document.getElementById('layout-floating-bar') as HTMLElement;
    // Repositionne la barre flottante quand la carte ou le panneau change de taille
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => this.syncFloatingBarPosition());
      const panel = document.getElementById('right-panel');
      if (panel) ro.observe(panel);
      const target = this.map.getTargetElement();
      if (target) ro.observe(target);
    }

    // Nom automatique de la feuille (ville principale) : connu une fois les communes chargées.
    void loadCommunePopulations().then(() => {
      this.cachedDtmKey = '';
      this.cachedMarginaliaKey = '';
      this.syncControlsFromState();
      this.renderOverlayCanvas();
    });

    // Dates des sources : la marge est refaite quand elles arrivent.
    onTilesetInfo(() => {
      this.syncInfoDatePlaceholder();
      this.renderOverlayCanvas();
    });
    void loadPlanIgnStatus();

    this.initLayoutAccordions();
    this.bindDomControls();
    this.bindMapListeners();
    this.syncControlsFromState();
  }

  /** Années retenues d'office pour la note d'actualité, montrées dans le champ laissé vide. */
  private syncInfoDatePlaceholder(): void {
    const input = document.getElementById('mil-info-date') as HTMLInputElement | null;
    const years = basemapSourceYears();
    if (input) input.placeholder = years ? `${years} (dates des sources)` : 'Dates des sources';
  }

  public get isExtentLocked(): boolean {
    return this.config.extentLocked;
  }

  /** Affiche la feuille et cadre la vue dessus (appelé une fois, au démarrage). */
  public start(): void {
    if (this.started) return;
    this.started = true;
    this.overlayCanvas.hidden = false;
    this.floatingBar.hidden = false;
    this.syncViewProjection();
    this.fitMapToSheet();
    this.syncControlsFromState();
    this.renderAll();
  }

  /**
   * Marges gauche / droite de la carte masquées par l'interface, mesurées dans le DOM : le
   * corridor libre reste juste quelle que soit la taille d'écran. Repli fixe sinon.
   */
  private getSafeCorridorInsets(): { leftSafeInset: number; rightSafeInset: number } {
    const rightPanelEl = document.getElementById('right-panel');
    const mapRect = this.map.getTargetElement()?.getBoundingClientRect();
    if (mapRect && mapRect.width > 0) {
      let right = 0;
      if (rightPanelEl && !rightPanelEl.hidden) {
        const r = rightPanelEl.getBoundingClientRect();
        if (r.width > 0 && r.left < mapRect.right && r.right > mapRect.left + mapRect.width / 2) {
          right = Math.max(right, mapRect.right - r.left);
        }
      }
      return { leftSafeInset: 12, rightSafeInset: right + 12 };
    }
    return { leftSafeInset: 12, rightSafeInset: rightPanelEl && !rightPanelEl.hidden ? 340 : 16 };
  }

  /**
   * Centre la barre flottante dans le corridor libre de la carte et la compacte (icônes seules)
   * quand ce corridor est étroit.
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

  public setExtentLocked(locked: boolean): void {
    if (locked) {
      const view = this.map.getView();
      const center = view.getCenter();
      const code = view.getProjection().getCode();
      // État de la vue mémorisé indépendamment de la projection : centre géographique et
      // échelle sol réelle en mètres par pixel.
      this.savedViewBeforeLock = center
        ? {
            lonLat: toLonLat(center, code) as [number, number],
            metersPerPixel: (view.getResolution() ?? 1) * getPointResolution(code, 1, center),
          }
        : null;
      const currentCenter = this.getSheetCenter3857();
      this.config.extentLocked = true;
      this.config.lockedCenter3857 = [currentCenter[0], currentCenter[1]];
    } else {
      this.config.extentLocked = false;
      this.config.lockedCenter3857 = null;
      // Restaure la vue mémorisée au verrouillage dans la projection active.
      if (this.savedViewBeforeLock) {
        const { lonLat, metersPerPixel } = this.savedViewBeforeLock;
        const code = this.map.getView().getProjection().getCode();
        const center = fromLonLat(lonLat, code) as [number, number];
        const resolution = metersPerPixel / getPointResolution(code, 1, center);
        this.map.getView().animate({ center, resolution, duration: 240 });
        this.savedViewBeforeLock = null;
      }
    }
    this.syncControlsFromState();
    this.renderAll();
    this.callbacks.onStatusUpdate();
  }

  public toggleExtentLocked(): void {
    this.setExtentLocked(!this.config.extentLocked);
  }

  public fitMapToSheet(): void {
    // La projection active peut changer (autre feuille) : la vue est d'abord reprojetée pour que
    // l'emprise et le centre visés soient dans le même système.
    this.syncViewProjection();
    const ext = this.getSheetExtentActive();
    const sheetCenter: [number, number] = [(ext[0] + ext[2]) / 2, (ext[1] + ext[3]) / 2];
    const size = this.map.getSize();
    if (!size) return;

    const geometry = this.getSheetGeometry();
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
      geometry,
    );
    const [corridorCx, corridorCy] = computeFreeCorridorCenterPx(size[0], size[1], leftSafeInset, rightSafeInset);
    const { marginTopMm, marginBottomMm } = getPrintableSheetMetricsMm(this.config.format, this.config.orientation, geometry);
    const { widthM } = getGroundSizeMeters(this.config.format, this.config.orientation, this.config.scaleDenominator, geometry);
    const frameWidthPx = (ext[2] - ext[0]) / targetRes;
    const offsetPx = ((marginBottomMm - marginTopMm) / 2) * (frameWidthPx / ((widthM * 1000) / this.config.scaleDenominator));
    const dxPx = size[0] / 2 - corridorCx;
    const dyPx = size[1] / 2 - (corridorCy - offsetPx);
    this.map.getView().animate({
      center: [sheetCenter[0] + dxPx * targetRes, sheetCenter[1] - dyPx * targetRes],
      resolution: targetRes,
      duration: 220,
    });
  }

  /** Centre brut du corridor libre (sans calage), en EPSG:3857. */
  private getRawCorridorCenter3857(): [number, number] {
    if (this.config.extentLocked && this.config.lockedCenter3857) return this.config.lockedCenter3857;
    const size = this.map.getSize();
    if (size && size[0] > 100 && size[1] > 100) {
      const { leftSafeInset, rightSafeInset } = this.getSafeCorridorInsets();
      const coord = this.map.getCoordinateFromPixel(
        computeFreeCorridorCenterPx(size[0], size[1], leftSafeInset, rightSafeInset),
      );
      if (coord) return this.to3857(coord);
    }
    return this.to3857(this.map.getView().getCenter() ?? [246428, 5877530]);
  }

  /**
   * Feuille DTM (1:50 000 ou 1:100 000) contenant le centre du corridor, avec l'emprise
   * rectangulaire (projection active) circonscrite à son quadrilatère géographique et les
   * dimensions papier du cadre utile qui en découlent.
   */
  private getDtmContext(): DtmContext {
    const scale = this.config.scaleDenominator;
    const [lon, lat] = toLonLat(this.getRawCorridorCenter3857());
    const origin = { lon: this.config.milDtmOriginLon, lat: this.config.milDtmOriginLat };
    const sheet = dtmSheetAt(lon, lat, scale, origin);
    const key = [sheet.number, scale, origin.lon, origin.lat, sheet.west.toFixed(6), sheet.south.toFixed(6)].join('|');
    if (this.cachedDtm && this.cachedDtmKey === key) return this.cachedDtm;

    // Mercator transverse centrée sur le méridien de la feuille : filet géographique droit et
    // quadrillage UTM incliné de la convergence, comme sur les cartes NGA.
    const projection = resolveLocalTmProjection((sheet.west + sheet.east) / 2, (sheet.south + sheet.north) / 2);
    const { centerProjected: centerActive, frameMm } = dtmSheetFrame(sheet, scale, projection.code);
    this.cachedDtm = {
      sheet,
      adjoining: dtmAdjoining(sheet, origin),
      center3857: transformCoords(centerActive, projection.code, EPSG_WGS84_WEB_MERCATOR) as [number, number],
      frameMm,
      projection,
    };
    this.cachedDtmKey = key;
    this.config.milSheetNumber = sheet.number;
    this.config.milAdjoining = this.cachedDtm.adjoining;
    this.autoSheetName = largestCommuneIn(sheet.west, sheet.south, sheet.east, sheet.north) ?? '';
    return this.cachedDtm;
  }

  /**
   * Configuration transmise à l'habillage et à l'export : sans nom saisi, la feuille porte celui
   * de sa commune la plus peuplée (usage des séries topographiques).
   */
  private getEffectiveConfig(): PrintLayoutConfig {
    this.getDtmContext();
    return { ...this.config, mapTitle: this.config.mapTitle.trim() || this.autoSheetName };
  }

  /** Géométrie de feuille courante : cadre utile imposé par la coupure DTM. */
  public getSheetGeometry(): SheetGeometry {
    // Habillage bilingue : papier plus haut pour la bande inférieure (AC annexe B.2)
    return {
      frameMm: this.getDtmContext().frameMm,
      ...(this.config.milLanguage === 'en-fr' ? { paperHeightMm: DTM_BILINGUAL_PAPER_H_MM } : {}),
    };
  }

  /** Centre de la feuille calée, en EPSG:3857. */
  public getSheetCenter3857(): [number, number] {
    return this.getDtmContext().center3857;
  }

  /** Convertit une coordonnée de la vue courante vers EPSG:3857. */
  private to3857(coord: number[]): [number, number] {
    const code = this.map.getView().getProjection().getCode();
    if (code === EPSG_WGS84_WEB_MERCATOR) return [coord[0], coord[1]];
    return transformCoords(coord, code, EPSG_WGS84_WEB_MERCATOR) as [number, number];
  }

  /** Convertit un point EPSG:3857 vers la projection de la feuille. */
  private toActive(c3857: [number, number]): [number, number] {
    const code = this.getActiveProjection().code;
    if (code === EPSG_WGS84_WEB_MERCATOR) return [c3857[0], c3857[1]];
    return transformCoords(c3857, EPSG_WGS84_WEB_MERCATOR, code) as [number, number];
  }

  /** Projection de la feuille : Mercator transverse locale de la coupure DTM. */
  private getActiveProjection(): LayoutProjection {
    return this.getDtmContext().projection ?? resolveLayoutProjection(this.config.gridType, this.getSheetCenter3857());
  }

  /** Emprise du cadre utile dans la projection de la feuille (rendu écran & export). */
  private getSheetExtentActive(): Extent {
    const proj = this.getActiveProjection();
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
   * Reprojette la vue dans la projection de la feuille en conservant le centre géographique et
   * l'échelle réelle (mètres par pixel).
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
    this.map.setView(
      new View({
        projection: target,
        center: newCenter,
        resolution: metersPerPixel / getPointResolution(target, 1, newCenter),
        rotation: 0,
        enableRotation: false,
        constrainResolution: view.getConstrainResolution(),
      }),
    );
  }

  private initLayoutAccordions(): void {
    const accButtons = document.querySelectorAll<HTMLButtonElement>('#panel-view-layout .ui-accordion__btn');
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
    // Une seule section ouverte à la fois.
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
      if (!this.started) return;
      this.renderOverlayCanvas(true);
      if (!this.config.extentLocked) {
        this.syncDtmInfo();
      }
    });

    // Au terme d'un déplacement, la feuille calée peut avoir changé : la vue suit sa projection.
    this.map.on('moveend', () => {
      if (this.started) this.syncViewProjection();
    });

    window.addEventListener('resize', () => {
      if (!this.started) return;
      this.renderAll();
    });
  }

  /**
   * Habillage à reconstruire parce que ses données (relief, limites, noms, réseau) sont
   * arrivées. Les arrivées successives sont regroupées (une reconstruction au plus toutes les
   * 200 ms), et aucune n'a lieu pendant un déplacement ou un zoom : elle attend sa fin. Chaque
   * reconstruction remesure et replace des milliers de textes ; faite pendant le geste, elle
   * figeait la carte (saccades).
   */
  private requestMarginaliaRefresh(): void {
    if (this.marginaliaRefreshTimer !== null || this.marginaliaRefreshAfterMove) return;
    this.marginaliaRefreshTimer = window.setTimeout(() => {
      this.marginaliaRefreshTimer = null;
      const view = this.map.getView();
      if (view.getInteracting() || view.getAnimating()) {
        this.marginaliaRefreshAfterMove = true;
        const resume = () => {
          if (!this.marginaliaRefreshAfterMove) return;
          this.marginaliaRefreshAfterMove = false;
          this.requestMarginaliaRefresh();
        };
        this.map.once('moveend', resume);
        // Geste sans déplacement (pas de « moveend ») : nouvel essai un peu plus tard.
        window.setTimeout(resume, 1500);
        return;
      }
      this.cachedMarginaliaKey = '';
      this.renderOverlayCanvas();
    }, 200);
  }

  /** La feuille change de taille ou de position (échelle, origine) : on recadre la vue. */
  private refreshDtm(): void {
    this.cachedDtmKey = '';
    this.cachedMarginaliaKey = '';
    this.fitMapToSheet();
    this.syncControlsFromState();
    this.renderAll();
    this.callbacks.onStatusUpdate();
  }

  private bindDomControls(): void {
    const bindText = (id: string, apply: (value: string) => void) => {
      const el = document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement | null;
      el?.addEventListener('input', () => {
        apply(el.value);
        this.renderOverlayCanvas();
      });
    };
    bindText('layout-map-title', (v) => (this.config.mapTitle = v));
    bindText('layout-map-issuer', (v) => (this.config.mapIssuer = v));
    bindText('layout-map-credits', (v) => (this.config.mapCredits = v));
    bindText('mil-country', (v) => (this.config.milCountry = v));
    const seriesHint = () =>
      document.getElementById('mil-series-hint')?.classList.toggle('is-warning', !this.config.milSeries.trim());
    bindText('mil-series', (v) => {
      this.config.milSeries = v;
      seriesHint();
    });
    seriesHint();
    bindText('mil-edition', (v) => (this.config.milEdition = v));
    bindText('mil-nsn', (v) => (this.config.milNsn = v));
    const selLang = document.getElementById('mil-language') as HTMLSelectElement | null;
    selLang?.addEventListener('change', () => {
      const v = selLang.value;
      this.config.milLanguage = v === 'en' || v === 'fr' ? v : 'en-fr';
      // La hauteur du papier dépend de la langue (habillage bilingue plus haut)
      this.refreshDtm();
    });
    const chkIt = document.getElementById('mil-tr-italic') as HTMLInputElement | null;
    chkIt?.addEventListener('change', () => {
      this.config.milTranslatedItalic = chkIt.checked;
      this.renderOverlayCanvas();
    });
    bindText('mil-classification', (v) => (this.config.milClassification = v));
    bindText('mil-info-date', (v) => (this.config.milInfoDate = v));
    bindText('mil-vdatum', (v) => (this.config.milVerticalDatum = v));
    bindText('mil-notes', (v) => (this.config.milNotes = v));
    bindText('mil-contour', (v) => {
      const n = parseFloat(v.replace(',', '.'));
      this.config.milContourInterval = Number.isFinite(n) && n > 0 ? Math.min(500, n) : 0;
    });

    // Échelle de la série : DTM50 (1:50 000) ou DTM100 (1:100 000)
    document.querySelectorAll<HTMLButtonElement>('[data-mil-scale]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const v = parseInt(btn.dataset.milScale ?? '', 10);
        if (v !== 50000 && v !== 100000) return;
        if (this.config.scaleDenominator === v) return;
        this.config.scaleDenominator = v as MapScale;
        this.refreshDtm();
      });
    });

    // Origine de la série et numérotation des quarts
    const inpOriginLon = document.getElementById('mil-dtm-origin-lon') as HTMLInputElement | null;
    const inpOriginLat = document.getElementById('mil-dtm-origin-lat') as HTMLInputElement | null;
    const applyOrigin = () => {
      const lo = parseFloat(inpOriginLon?.value ?? '');
      const la = parseFloat(inpOriginLat?.value ?? '');
      if (Number.isFinite(lo)) this.config.milDtmOriginLon = Math.max(-180, Math.min(174, Math.floor(lo / 6) * 6));
      if (Number.isFinite(la)) this.config.milDtmOriginLat = Math.max(-84, Math.min(84, Math.floor(la * 2) / 2));
      this.refreshDtm();
    };
    inpOriginLon?.addEventListener('change', applyOrigin);
    inpOriginLat?.addEventListener('change', applyOrigin);

    document.querySelectorAll<HTMLInputElement>('[data-mil-block]').forEach((chk) => {
      chk.addEventListener('change', () => {
        const key = chk.dataset.milBlock as keyof PrintLayoutConfig['milBlocks'] | undefined;
        if (!key || !(key in this.config.milBlocks)) return;
        this.config.milBlocks = { ...this.config.milBlocks, [key]: chk.checked };
        this.renderOverlayCanvas();
      });
    });

    for (const id of ['btn-lock-extent', 'btn-lock-extent-floating']) {
      document.getElementById(id)?.addEventListener('click', () => this.toggleExtentLocked());
    }
    for (const id of ['btn-fit-sheet', 'btn-fit-sheet-floating']) {
      document.getElementById(id)?.addEventListener('click', () => this.fitMapToSheet());
    }

    document.getElementById('btn-export-pdf')?.addEventListener('click', () => void this.exportPdf());
    document.getElementById('btn-cancel-export-pdf')?.addEventListener('click', () => this.exportAbortController?.abort());
    document.getElementById('btn-dismiss-export-warning')?.addEventListener('click', () => {
      const warnEl = document.getElementById('pdf-export-warning');
      if (warnEl) warnEl.hidden = true;
    });

    // Résolution des exports image (DPI) : finesse / temps de génération
    const selDpi = document.getElementById('layout-dpi') as HTMLSelectElement | null;
    selDpi?.addEventListener('change', () => {
      const val = parseInt(selDpi.value, 10);
      if (val === 150 || val === 200 || val === 300) {
        this.config.dpi = val as PdfExportDpi;
        this.syncControlsFromState();
      }
    });

    // Format d'export : PDF vectoriel, PDF image ou GeoTIFF du cadre cartographique
    const selFormat = document.getElementById('layout-export-format') as HTMLSelectElement | null;
    selFormat?.addEventListener('change', () => {
      const v = selFormat.value;
      this.config.exportFormat = v === 'palette' || v === 'geotiff' ? v : 'vector';
      this.syncControlsFromState();
    });

  }

  public syncControlsFromState(): void {
    const c = this.config;
    const setVal = (id: string, value: string) => {
      const el = document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement | null;
      if (el && document.activeElement !== el) el.value = value;
    };

    for (const [id, short] of [
      ['btn-lock-extent', false],
      ['btn-lock-extent-floating', true],
    ] as const) {
      const btn = document.getElementById(id);
      if (!btn) continue;
      btn.setAttribute('aria-pressed', String(c.extentLocked));
      btn.classList.toggle('is-locked', c.extentLocked);
      const label = c.extentLocked
        ? short ? 'Feuille fixée' : 'Feuille fixée sur le terrain'
        : short ? 'Fixer la feuille' : 'Fixer la feuille sur le terrain';
      btn.innerHTML = `<span class="${c.extentLocked ? 'ui-icon-lock-fill' : 'ui-icon-lock-unlock-line'} ui-icon--sm" aria-hidden="true"></span><span>${label}</span>`;
    }
    const lockHint = document.getElementById('layout-lock-hint');
    if (lockHint) {
      lockHint.textContent = c.extentLocked
        ? 'La feuille reste en place : naviguez librement pour vérifier la carte.'
        : 'La feuille qui contient le centre de l’écran se cale automatiquement. Fixez-la pour naviguer librement.';
    }

    setVal('layout-map-title', c.mapTitle);
    setVal('layout-map-issuer', c.mapIssuer);
    setVal('layout-map-credits', c.mapCredits);
    setVal('mil-country', c.milCountry);
    setVal('mil-series', c.milSeries);
    document.getElementById('mil-series-hint')?.classList.toggle('is-warning', !c.milSeries.trim());
    setVal('mil-edition', c.milEdition);
    setVal('mil-nsn', c.milNsn);
    setVal('mil-language', c.milLanguage);
    const itBox = document.getElementById('mil-tr-italic') as HTMLInputElement | null;
    if (itBox) itBox.checked = c.milTranslatedItalic;
    setVal('mil-classification', c.milClassification);
    setVal('mil-info-date', c.milInfoDate);
    this.syncInfoDatePlaceholder();
    setVal('mil-vdatum', c.milVerticalDatum);
    setVal('mil-notes', c.milNotes);
    setVal('mil-contour', c.milContourInterval > 0 ? String(c.milContourInterval) : '');
    setVal('mil-dtm-origin-lon', String(c.milDtmOriginLon));
    setVal('mil-dtm-origin-lat', String(c.milDtmOriginLat));
    document.querySelectorAll<HTMLInputElement>('[data-mil-block]').forEach((chk) => {
      const key = chk.dataset.milBlock as keyof PrintLayoutConfig['milBlocks'] | undefined;
      if (key && key in c.milBlocks) chk.checked = c.milBlocks[key];
    });
    document.querySelectorAll<HTMLButtonElement>('[data-mil-scale]').forEach((btn) => {
      const on = parseInt(btn.dataset.milScale ?? '', 10) === c.scaleDenominator;
      btn.classList.toggle('is-selected', on);
      btn.setAttribute('aria-pressed', String(on));
    });

    const selDpi = document.getElementById('layout-dpi') as HTMLSelectElement | null;
    if (selDpi) {
      selDpi.value = String(c.dpi);
    }
    // PDF vectoriel : pas de rastérisation, pas de résolution à choisir.
    const dpiField = document.getElementById('layout-dpi-field');
    if (dpiField) dpiField.hidden = c.exportFormat === 'vector';
    const selFormat = document.getElementById('layout-export-format') as HTMLSelectElement | null;
    if (selFormat) selFormat.value = c.exportFormat;
    const btnExport = document.getElementById('btn-export-pdf') as HTMLButtonElement | null;
    if (btnExport && !this.isExportingPdf) btnExport.textContent = exportButtonLabel(c.exportFormat);

    this.syncDtmInfo(true);
  }

  /** Encart de la feuille DTM, tableau d'assemblage et mesures (mis à jour au changement). */
  private syncDtmInfo(force = false): void {
    const dtm = this.getDtmContext();
    const s = dtm.sheet;
    if (!force && this.lastDtmNumber === s.number) return;
    this.lastDtmNumber = s.number;

    const c = this.config;
    const geometry = this.getSheetGeometry();
    const metrics = getPrintableSheetMetricsMm(c.format, c.orientation, geometry);
    const { widthM, heightM } = getGroundSizeMeters(c.format, c.orientation, c.scaleDenominator, geometry);
    const { widthPx, heightPx } = getPaperPixelsAtDpi(c.format, c.orientation, c.dpi, geometry);
    const scaleStr = formatScaleDenominator(c.scaleDenominator);
    const series = c.scaleDenominator === 50000 ? 'DTM50' : 'DTM100';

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
    const info = document.getElementById('mil-dtm-info');
    if (info) {
      info.hidden = false;
      info.textContent =
        `Feuille ${s.number} • ${dm(s.west, 'E', 'O')} – ${dm(s.east, 'E', 'O')} • ` +
        `${dm(s.south, 'N', 'S')} – ${dm(s.north, 'N', 'S')}`;
    }
    document.querySelectorAll<HTMLElement>('#mil-adjoining [data-adj]').forEach((el) => {
      const idx = parseInt(el.dataset.adj ?? '', 10);
      el.textContent = dtm.adjoining[idx] || '—';
    });
    const center = document.getElementById('mil-adjoining-center');
    if (center) center.textContent = s.number;
    const titleInput = document.getElementById('layout-map-title') as HTMLInputElement | null;
    if (titleInput) titleInput.placeholder = this.autoSheetName ? `${this.autoSheetName} (automatique)` : 'Nom de la feuille';

    const floatingTitle = document.getElementById('layout-floating-summary');
    if (floatingTitle) {
      floatingTitle.textContent = `${series} • feuille ${s.number} • ${scaleStr} • ${formatDistance(widthM)} × ${formatDistance(heightM)}`;
    }
    if (this.floatingBar) {
      this.floatingBar.dataset.locked = String(c.extentLocked);
      this.floatingBar.dataset.scale = String(c.scaleDenominator);
      this.floatingBar.dataset.sheet = s.number;
    }

    const group = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
    const setText = (id: string, text: string) => {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    };
    setText('layout-metric-paper', `${Math.round(metrics.widthMm)} × ${Math.round(metrics.heightMm)} mm`);
    setText('layout-metric-frame', `${Math.round(metrics.mapWidthMm)} × ${Math.round(metrics.mapHeightMm)} mm`);
    setText('layout-metric-ground', `${formatDistance(widthM)} × ${formatDistance(heightM)}`);
    // GeoTIFF : le cadre cartographique seul, comme dans l'export (arrondi au pixel).
    const pxPerMm = c.dpi / 25.4;
    const [outW, outH] =
      c.exportFormat === 'geotiff' ? [Math.round(metrics.mapWidthMm * pxPerMm), Math.round(metrics.mapHeightMm * pxPerMm)] : [widthPx, heightPx];
    setText('layout-metric-dpi', `${group(outW)} × ${group(outH)} px`);
    setText('layout-metric-dpi-label', c.exportFormat === 'vector' ? `Équivalent ${c.dpi} DPI` : `${c.exportFormat === 'geotiff' ? 'GeoTIFF' : 'PDF image'} ${c.dpi} DPI`);
    this.updateDtm50Hint();
  }

  /** Rappel : la symbologie est calibrée au 1:50 000 ; au 1:100 000 elle passe en vue allégée. */
  private updateDtm50Hint(): void {
    const hint = document.getElementById('layout-dtm50-hint');
    if (!hint) return;
    const scale = this.config.scaleDenominator;
    hint.hidden = scale === DTM50_REFERENCE_SCALE;
    if (hint.hidden) return;
    hint.textContent =
      scale <= DTM50_PAPER_SIZE_LIMIT
        ? `Au ${formatScaleDenominator(scale)}, symboles et écritures gardent leur taille papier du 1:50 000 ; seule la densité change.`
        : `Au ${formatScaleDenominator(scale)}, symbologie DTM50 allégée : symboles réduits et détails masqués (bâtiments isolés, chemins, courbes normales).`;
  }

  private getOrComputeGrid(sheetExtent: Extent): ComputedGrid {
    const geometry = this.getSheetGeometry();
    const { widthM, heightM } = getGroundSizeMeters(this.config.format, this.config.orientation, this.config.scaleDenominator, geometry);
    const longSideM = Math.max(widthM, heightM);
    const projection = this.getActiveProjection();
    const key = [projection.code, sheetExtent.map((n) => n.toFixed(2)).join(','), Math.round(longSideM)].join('|');
    if (this.cachedGrid && this.cachedGridKey === key) return this.cachedGrid;

    const computed =
      projection.isLocalTm && projection.gridCode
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
            'mgrs',
            this.config.gridStep,
            projection.zone as number,
            projection.hemisphere as 'N' | 'S',
          )
        : computeCoordinateGrid(sheetExtent, longSideM, this.config.gridType, this.config.gridStep);
    this.cachedGridKey = key;
    this.cachedGrid = computed;
    return computed;
  }

  public renderAll(): void {
    if (!this.started) return;
    this.syncFloatingBarPosition();
    this.syncDtmInfo();
    this.renderOverlayCanvas();
  }

  /**
   * Calque au-dessus de la carte : masque, cadre, tableau d'assemblage et habillage. Le
   * quadrillage, lui, est dans sa couche de la carte ; hors du rendu de la carte (`postrender`),
   * il est redessiné ici aussi, pour suivre un changement de réglage.
   */
  private renderOverlayCanvas(fromMapRender = false): void {
    if (!this.started) return;
    if (!fromMapRender) this.renderGridCanvas();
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

    const metrics = getPrintableSheetMetricsMm(this.config.format, this.config.orientation, this.getSheetGeometry());
    const screenPxPerMm = sheetBox.width / Math.max(1, metrics.mapWidthMm);

    // 1. Quadrillage kilométrique : dans sa couche de la carte, sous les écritures (§ 4.5)

    // 2. Masque extérieur et marges blanches
    drawSheetMaskAndFrame(ctx, w, h, sheetBox, {
      marginPx: metrics.marginMm * screenPxPerMm,
      marginsPx: {
        top: metrics.marginTopMm * screenPxPerMm,
        right: metrics.marginRightMm * screenPxPerMm,
        bottom: metrics.marginBottomMm * screenPxPerMm,
        left: metrics.marginLeftMm * screenPxPerMm,
      },
      extentLocked: this.config.extentLocked,
    });

    // 3. Tableau d'assemblage DTM autour de la feuille (dans la zone masquée)
    this.drawDtmIndexOverlay(ctx, w, h, {
      left: sheetBox.left - metrics.marginLeftMm * screenPxPerMm,
      top: sheetBox.top - metrics.marginTopMm * screenPxPerMm,
      right: sheetBox.right + metrics.marginRightMm * screenPxPerMm,
      bottom: sheetBox.bottom + metrics.marginBottomMm * screenPxPerMm,
    });

    // 4. Habillage hors-cadre (identique au PDF)
    this.paintMarginalia(
      ctx,
      this.getMilitaryMarginalia(sheetExtent, metrics),
      sheetBox.left - metrics.mapLeftMm * screenPxPerMm,
      sheetBox.top - metrics.mapTopMm * screenPxPerMm,
      screenPxPerMm,
      metrics,
      dpr,
    );
  }

  /**
   * Quadrillage kilométrique de la feuille, dans sa couche de la carte (sous les symboles et
   * écritures, qui l'interrompent : catalogue § 4.5). Appelé au rendu de la carte, dont il suit
   * donc chaque image.
   */
  private renderGridCanvas(): void {
    const canvas = this.gridCanvas;
    const size = this.map.getSize();
    const w = Math.round(size?.[0] ?? 0);
    const h = Math.round(size?.[1] ?? 0);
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
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (!this.started || w < 10 || h < 10) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const sheetExtent = this.getSheetExtentActive();
    const sheetBox = extentToScreenBox(this.map, sheetExtent);
    if (!sheetBox || sheetBox.width < 12 || sheetBox.height < 12) return;
    const metrics = getPrintableSheetMetricsMm(this.config.format, this.config.orientation, this.getSheetGeometry());
    const screenPxPerMm = sheetBox.width / Math.max(1, metrics.mapWidthMm);
    drawCoordinateGridOnCanvas(
      ctx,
      this.getOrComputeGrid(sheetExtent),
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
        labelsEnabled: false,
        font: this.config.gridFont,
        labelSize: this.config.gridLabelSize,
        pixelScale: (screenPxPerMm / (96 / 25.4)) * metrics.formatScale,
        rotateSideLabels: true,
      },
    );
  }

  /**
   * Peinture de l'habillage : des milliers de textes et de tracés, trop coûteux à repeindre à
   * chaque image de la carte. On les peint une fois dans un canevas à part, à l'échelle de
   * l'écran, puis on le recopie à sa place ; il n'est repeint que si l'habillage, l'échelle
   * d'affichage ou la phase de l'indicateur de chargement changent. Au-delà d'une taille
   * raisonnable (carte très agrandie), peinture directe, comme avant.
   */
  private paintMarginalia(
    ctx: CanvasRenderingContext2D,
    prims: MgPrim[],
    originX: number,
    originY: number,
    pxPerMm: number,
    metrics: { widthMm: number; heightMm: number },
    dpr: number,
  ): void {
    const padMm = 10;
    const devPerMm = pxPerMm * dpr;
    const bw = Math.ceil((metrics.widthMm + 2 * padMm) * devPerMm);
    const bh = Math.ceil((metrics.heightMm + 2 * padMm) * devPerMm);
    if (bw * bh > 24e6 || bw < 1 || bh < 1) {
      // Carte très agrandie : seule la partie de l'habillage visible à l'écran est peinte.
      this.marginaliaBitmap = null;
      const w = ctx.canvas.width / dpr;
      const h = ctx.canvas.height / dpr;
      const visibleMm: [number, number, number, number] = [
        -originX / pxPerMm,
        -originY / pxPerMm,
        (w - originX) / pxPerMm,
        (h - originY) / pxPerMm,
      ];
      paintMarginaliaOnCanvas(ctx, prims, originX, originY, pxPerMm, this.loadingPhase, visibleMm);
      return;
    }
    const loading = prims.some((pr) => pr.k === 'circle' && pr.blink !== undefined);
    const phase = loading ? this.loadingPhase : -1;
    const key = `${pxPerMm}|${dpr}|${phase}`;
    let bmp = this.marginaliaBitmap;
    // Zoom en cours : l'habillage déjà peint est agrandi ou réduit tel quel (un peu flou le
    // temps de l'animation), puis repeint net une fois la vue immobile.
    const view = this.map.getView();
    if (
      bmp &&
      bmp.prims === prims &&
      bmp.dpr === dpr &&
      bmp.phase === phase &&
      bmp.pxPerMm !== pxPerMm &&
      (view.getAnimating() || view.getInteracting())
    ) {
      const k = pxPerMm / bmp.pxPerMm;
      ctx.drawImage(
        bmp.canvas,
        originX - bmp.padMm * pxPerMm,
        originY - bmp.padMm * pxPerMm,
        (bmp.canvas.width / dpr) * k,
        (bmp.canvas.height / dpr) * k,
      );
      if (!this.marginaliaSharpenPending) {
        this.marginaliaSharpenPending = true;
        this.map.once('moveend', () => {
          this.marginaliaSharpenPending = false;
          this.renderOverlayCanvas();
        });
      }
      return;
    }
    if (!bmp || bmp.prims !== prims || bmp.key !== key) {
      const canvas = bmp?.canvas ?? document.createElement('canvas');
      if (canvas.width !== bw || canvas.height !== bh) {
        canvas.width = bw;
        canvas.height = bh;
      }
      const bctx = canvas.getContext('2d');
      if (!bctx) {
        paintMarginaliaOnCanvas(ctx, prims, originX, originY, pxPerMm, this.loadingPhase);
        return;
      }
      bctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      bctx.clearRect(0, 0, bw / dpr, bh / dpr);
      paintMarginaliaOnCanvas(bctx, prims, padMm * pxPerMm, padMm * pxPerMm, pxPerMm, this.loadingPhase);
      bmp = { canvas, prims, key, padMm, pxPerMm, dpr, phase };
      this.marginaliaBitmap = bmp;
    }
    // Recopie au pixel près de l'écran (pas de rééchantillonnage, texte net).
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(
      bmp.canvas,
      Math.round((originX - padMm * pxPerMm) * dpr),
      Math.round((originY - padMm * pxPerMm) * dpr),
    );
    ctx.restore();
  }

  /** Grille d'assemblage DTM (coupures voisines et leurs numéros) autour de la feuille. */
  private drawDtmIndexOverlay(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    paper: { left: number; top: number; right: number; bottom: number },
  ): void {
    const dtm = this.getDtmContext();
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
    const origin = { lon: this.config.milDtmOriginLon, lat: this.config.milDtmOriginLat };
    const sheets = dtmIndexLines(bbox, dtm.sheet.scale, origin, 80);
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
      if (this.pendingMarginDataKey === '') {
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
    want: MarginWant,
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
          transforms.sheetMmToLonLat(metrics.mapLeftMm + u * metrics.mapWidthMm, metrics.mapTopMm + v * metrics.mapHeightMm),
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
          if (this.pendingMarginDataKey !== dataKey) return;
          this.requestMarginaliaRefresh();
        },
      ).then(() => {
        // Seule la dernière emprise demandée met à jour l'affichage.
        if (this.pendingMarginDataKey !== dataKey) return;
        this.pendingMarginDataKey = '';
        this.stopLoadingAnimation();
        this.requestMarginaliaRefresh();
        // Échec partiel (serveur saturé) : nouvel essai automatique, même feuille fixée.
        const retryIn = marginDataRetryIn(dataKey);
        if (retryIn !== null) {
          window.setTimeout(() => this.requestMarginaliaRefresh(), retryIn + 100);
        }
      });
    }, 350);
  }

  /**
   * Habillage militaire mis en cache : il ne dépend que de la configuration et de l'emprise,
   * pas du niveau de zoom (seule la peinture est redimensionnée).
   */
  private getMilitaryMarginalia(sheetExtent: Extent, metrics: ReturnType<typeof getPrintableSheetMetricsMm>): MgPrim[] {
    const projection = this.getActiveProjection();
    const dtm = this.getDtmContext();
    const config = this.getEffectiveConfig();
    const key = JSON.stringify([
      sheetExtent.map((n) => Math.round(n)),
      projection.code,
      config,
      dtm.sheet.number,
      // La phase de l'animation n'en fait pas partie : elle n'agit qu'à la peinture.
      this.loadingAnimTimer !== null,
      new Date().toDateString(),
      basemapCredits(),
      basemapSourceYears(),
    ]);
    if (this.cachedMarginalia && this.cachedMarginaliaKey === key) return this.cachedMarginalia;
    // Pendant un déplacement ou un zoom, la feuille calée change souvent : l'habillage précédent
    // reste affiché et n'est reconstruit qu'à la fin du geste (une reconstruction fige la carte
    // une à plusieurs centaines de millisecondes).
    const view = this.map.getView();
    if (this.cachedMarginalia && (view.getInteracting() || view.getAnimating())) {
      this.requestMarginaliaRefresh();
      return this.cachedMarginalia;
    }

    const transforms = createSheetTransforms(sheetExtent, metrics, projection.code, projection.gridCode);
    const want: MarginWant = {
      elevation: this.config.milBlocks.elevationGuide,
      boundaries: this.config.milBlocks.boundaries,
      network: this.config.milBlocks.objectives,
    };
    let data: MarginData | null = { elevation: null, boundaries: null };
    if (want.elevation || want.boundaries || want.network) {
      const dataKey = marginDataKey(sheetExtent, projection.code, want);
      data = getCachedMarginData(dataKey, want);
      if (data.loading?.elevation || data.loading?.boundaries || data.loading?.hydro) {
        // Aucune donnée de l'emprise précédente n'est réaffichée : un indicateur animé
        // s'affiche jusqu'au chargement de la nouvelle emprise.
        this.scheduleMarginDataLoad(dataKey, transforms, metrics, want);
        this.startLoadingAnimation();
      }
    }
    const prims = buildMilitaryMarginalia({
      config,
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
      dtm: { sheet: dtm.sheet, adjoining: dtm.adjoining },
      data,
      loadingPhase: this.loadingPhase,
      basemapCredits: basemapCredits(),
      sourceYears: basemapSourceYears(),
      date: new Date(),
    });
    this.cachedMarginalia = prims;
    this.cachedMarginaliaKey = key;
    return prims;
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
    const hideProgressLater = (ms: number) => {
      this.exportHideTimer = window.setTimeout(() => {
        if (!this.isExportingPdf && progressWrap) progressWrap.hidden = true;
      }, ms);
    };

    if (btnExport) {
      btnExport.disabled = true;
      btnExport.textContent = 'Export en cours…';
    }
    if (btnCancel) btnCancel.hidden = false;
    updateProgressUi(0, `Initialisation de l’export ${exportFormatLabel(this.config.exportFormat, this.config.dpi)}…`);

    const signal = this.exportAbortController.signal;
    try {
      const dtm = this.getDtmContext();
      const result = await exportMapToPdf({
        config: this.getEffectiveConfig(),
        geometry: this.getSheetGeometry(),
        dtm: { sheet: dtm.sheet, adjoining: dtm.adjoining },
        projection: dtm.projection,
        sheetCenter3857: this.getSheetCenter3857(),
        abortSignal: this.exportAbortController.signal,
        // Après une annulation, des tuiles encore en vol signalent leur arrivée : elles ne doivent
        // pas effacer le message « Export annulé. ».
        onProgress: (pct, label) => {
          if (!signal.aborted) updateProgressUi(pct, label);
        },
      });

      const warnings = [...result.dataWarnings];
      if (result.failedTiles > 0) {
        warnings.unshift(`${result.failedTiles} tuile(s) vectorielle(s) indisponible(s) malgré les relances : zone(s) laissée(s) en blanc. Relancez l'export.`);
      }
      if (warnings.length > 0 && warningAlert && warningText) {
        warningText.textContent = warnings.join(' ');
        warningAlert.hidden = false;
      } else if (result.estimatedTiles > MAX_EXPORT_TILES_WARNING && warningAlert && warningText) {
        warningText.textContent =
          `Export volumineux : environ ${result.estimatedTiles} tuiles chargées (${result.dpi} DPI). ` +
          'Réduisez la résolution pour un export plus rapide.';
        warningAlert.hidden = false;
      }
      hideProgressLater(2200);
      return result;
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        updateProgressUi(0, 'Export annulé.');
        hideProgressLater(1200);
        return null;
      }
      updateProgressUi(0, err instanceof Error ? err.message : 'Erreur lors de l’export');
      console.error('[Graticule] Échec de l’export :', err);
      return null;
    } finally {
      this.isExportingPdf = false;
      this.exportAbortController = null;
      if (btnExport) {
        btnExport.disabled = false;
        btnExport.textContent = exportButtonLabel(this.config.exportFormat);
      }
      if (btnCancel) btnCancel.hidden = true;
    }
  }
}

/** Conteneur de la couche du quadrillage, posé sur la carte comme ceux d'OpenLayers. */
function createGridContainer(canvas: HTMLCanvasElement): HTMLDivElement {
  const container = document.createElement('div');
  container.className = 'graticule-grid';
  container.style.position = 'absolute';
  container.style.inset = '0';
  container.style.pointerEvents = 'none';
  canvas.style.position = 'absolute';
  canvas.style.left = '0';
  canvas.style.top = '0';
  container.appendChild(canvas);
  return container;
}
