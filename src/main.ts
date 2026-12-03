import './style.css';

import Map from 'ol/Map.js';
import View from 'ol/View.js';
import VectorLayer from 'ol/layer/Vector.js';
import VectorSource from 'ol/source/Vector.js';
import ScaleLine from 'ol/control/ScaleLine.js';
import MouseWheelZoom from 'ol/interaction/MouseWheelZoom.js';
import { defaults as defaultInteractions } from 'ol/interaction/defaults.js';
import { Draw, Snap } from 'ol/interaction.js';
import { fromLonLat, getPointResolution, toLonLat } from 'ol/proj.js';
import { unByKey } from 'ol/Observable.js';
import type { EventsKey } from 'ol/events.js';
import Feature from 'ol/Feature.js';
import Circle from 'ol/geom/Circle.js';
import LineString from 'ol/geom/LineString.js';
import Point from 'ol/geom/Point.js';
import Polygon from 'ol/geom/Polygon.js';
import type { Geometry } from 'ol/geom.js';
import type { Type as GeometryType } from 'ol/geom/Geometry.js';

import type {
  BasemapId,
  CoordFormat,
  DashStyle,
  FeatureStyleProps,
  LabelAnchor,
  LabelFont,
  ToolId,
} from './types.ts';
import {
  createBasemaps,
  mainPlanIgnVectorReady,
  refreshDtm50Basemap,
  scaleFromGroundResolution,
} from './map/basemaps.ts';
import { DTM50_PAPER_SIZE_LIMIT, DTM50_REFERENCE_SCALE } from './map/dtm50/palette.ts';
import { DTM50_LOUPE_MAX } from './map/dtm50/style.ts';
import { loadMarginFonts } from './layout/margin-fonts.ts';
import {
  DEFAULT_STYLE_PROPS,
  extractStyleProps,
  getContrastSafeSwatchBg,
  getFeatureStyle,
  getSelectedFeatureStyle,
} from './map/styles.ts';
import {
  computeGeometrySummary,
  formatCursorCoordinates,
  formatLiveSketchMeasurement,
  getGeometryIconClass,
  getGeometryLabelFr,
  normalizeAngleDegrees,
  setCircleGeodesicRadiusMeters,
  setFeatureRotationDegrees,
  transformGeometryInPlace,
  updatePointLonLat,
} from './map/geometry-utils.ts';
import { TransformGizmoManager } from './map/transform-gizmo.ts';
import { UndoRedoManager } from './state/history.ts';
import { PrintLayoutController } from './layout/print-layout-controller.ts';

// ============================================================================
// 1. GESTION DU THÈME CLAIR / SOMBRE Graticule, MODALE D'AIDE & PANNEAUX FLOTTANTS
// ============================================================================
const appLayoutEl = document.getElementById('app-layout') as HTMLElement;
const btnThemeToggle = document.getElementById('btn-theme-toggle') as HTMLButtonElement;
const btnToggleLeftPanel = document.getElementById('btn-toggle-left-panel') as HTMLButtonElement;
const leftPanel = document.getElementById('left-panel') as HTMLElement;
const btnShortcutsModal = document.getElementById('btn-shortcuts-modal') as HTMLButtonElement;
const btnCloseShortcutsModal = document.getElementById('btn-close-shortcuts-modal') as HTMLButtonElement;
const modalShortcuts = document.getElementById('modal-shortcuts') as HTMLDialogElement | null;

function getCurrentTheme(): 'light' | 'dark' {
  const attr = document.documentElement.getAttribute('data-theme');
  return attr === 'dark' ? 'dark' : 'light';
}

function syncThemeButton(theme: 'light' | 'dark'): void {
  if (!btnThemeToggle) return;
  if (theme === 'dark') {
    btnThemeToggle.classList.remove('ui-icon-moon-line');
    btnThemeToggle.classList.add('ui-icon-sun-line');
    btnThemeToggle.textContent = 'Thème clair';
    btnThemeToggle.title = 'Passer au thème clair';
  } else {
    btnThemeToggle.classList.remove('ui-icon-sun-line');
    btnThemeToggle.classList.add('ui-icon-moon-line');
    btnThemeToggle.textContent = 'Thème sombre';
    btnThemeToggle.title = 'Passer au thème sombre';
  }
}

let printLayout: PrintLayoutController | null = null;
let isInitialized = false;

function applyTheme(theme: 'light' | 'dark'): void {
  document.documentElement.setAttribute('data-theme', theme);
  try {
    localStorage.setItem('sig-carto-theme', theme);
  } catch {
    // Ignore storage errors
  }
  syncThemeButton(theme);
  if (isInitialized) {
    renderLayersList();
    printLayout?.notifyThemeChanged();
  }
}

applyTheme(getCurrentTheme());

btnThemeToggle?.addEventListener('click', () => {
  const next = getCurrentTheme() === 'light' ? 'dark' : 'light';
  applyTheme(next);
});

function syncShortcutsModalState(): void {
  btnShortcutsModal?.setAttribute('aria-expanded', String(modalShortcuts?.open ?? false));
}

btnShortcutsModal?.addEventListener('click', () => {
  if (modalShortcuts && !modalShortcuts.open) {
    modalShortcuts.showModal();
    syncShortcutsModalState();
  }
});

btnCloseShortcutsModal?.addEventListener('click', () => {
  modalShortcuts?.close();
});

modalShortcuts?.addEventListener('close', syncShortcutsModalState);

modalShortcuts?.addEventListener('click', (e) => {
  if (e.target === modalShortcuts) {
    modalShortcuts.close();
  }
});

// ============================================================================
// 2. INITIALISATION CARTE OPENLAYERS (100% PLEIN CADRE PERMANENT), COUCHES & Z-INDEX
// ============================================================================
// Échelle de la carte principale (pixel normalisé de 0,28 mm), pour le fond simili DTM50 dont
// les symboles sont dimensionnés en millimètres papier.
let mainMapForScale: Map | null = null;
function mainScaleDenominator(resolution: number): number {
  const view = mainMapForScale?.getView();
  const center = view?.getCenter();
  if (!view || !center) return scaleFromGroundResolution(resolution * Math.cos((46.5 * Math.PI) / 180));
  return scaleFromGroundResolution(getPointResolution(view.getProjection(), resolution, center, 'm'));
}
function mainSourceResolutionFactor(): number {
  const view = mainMapForScale?.getView();
  const center = view?.getCenter();
  if (!view || !center || view.getProjection().getCode() === 'EPSG:3857') return 1;
  const lonLat = toLonLat(center, view.getProjection());
  return Math.cos((lonLat[1] * Math.PI) / 180);
}
const basemaps = createBasemaps({ dtm50Scale: mainScaleDenominator, dtm50SourceFactor: mainSourceResolutionFactor });
const vectorSource = new VectorSource<Feature<Geometry>>({ wrapX: false });

// Projection dans laquelle sont exprimées les géométries de `vectorSource`. Elle est maintenue
// synchronisée avec la projection active de la vue (`currentViewProj`) : les entités sont donc
// toujours dans le CRS que le `VectorSource` indexe via son arbre spatial (rbush), ce qui
// garantit qu'elles restent visibles, sélectionnables et dessinables lors d'un basculement en
// fuseau UTM/MGRS. Le format canonique de stockage (historique/export) reste `EPSG:3857`.
let sourceProjection = 'EPSG:3857';

// Vrai pendant une synchronisation de projection : permet de ne pas réagir à chaque mutation
// de géométrie (les rafraîchissements sont effectués une seule fois à la fin de la synchro).
let projectionSyncInProgress = false;

let selectedFeatures: Feature<Geometry>[] = [];
let selectedFeature: Feature<Geometry> | null = null;
let featureCounter = 0;
const typeCounters: Record<string, number> = {
  Point: 0,
  LineString: 0,
  Polygon: 0,
  Circle: 0,
  FreeLabel: 0,
};

function isFeatureSelected(feat: Feature<Geometry>): boolean {
  return selectedFeatures.includes(feat);
}

const defaultCreationStyle: FeatureStyleProps = { ...DEFAULT_STYLE_PROPS };

// Facteur d'échelle des symboles vectoriels de la carte principale en mode mise en page :
// reflète la taille physique réelle du PDF final (piloté par le contrôleur de mise en page).
let previewFeatureScale = 1;

function createMainVectorLayer(declutter: boolean): VectorLayer<VectorSource<Feature<Geometry>>> {
  return new VectorLayer({
    source: vectorSource,
    declutter,
    renderOrder: (a, b) => Number(a.get('zIndex') ?? 0) - Number(b.get('zIndex') ?? 0),
    style: (feature) => {
      const feat = feature as Feature<Geometry>;
      // Les géométries de la source sont déjà dans la projection de la vue : aucun
      // reprojection d'affichage n'est nécessaire ici (contrairement à l'ancien mécanisme
      // `style.geometry`, qui ne résolvait pas le filtrage spatial rbush de la source).
      return isFeatureSelected(feat)
        ? getSelectedFeatureStyle(feat, previewFeatureScale)
        : getFeatureStyle(feat, previewFeatureScale);
    },
  });
}

let vectorLayer = createMainVectorLayer(true);

const scaleLineControl = new ScaleLine({
  target: document.getElementById('status-scale-line') ?? undefined,
  units: 'metric',
});

const map = new Map({
  target: 'map',
  layers: [
    basemaps.osm,
    basemaps['ign-plan'],
    basemaps['ign-plan-vecteur'],
    basemaps.dtm50,
    basemaps['ign-ortho'],
    vectorLayer,
  ],
  controls: undefined,
  // Rotation de la carte désactivée (pincement à deux doigts, Alt+Maj+glisser) : la mise en
  // page, le carroyage et l'export supposent une vue orientée nord en haut.
  interactions: defaultInteractions({
    mouseWheelZoom: false,
    altShiftDragRotate: false,
    pinchRotate: false,
  }).extend([
    // Configuration explicite : le pinch-to-zoom d'un trackpad émet un `wheel` avec
    // `ctrlKey: true`, que la condition doit accepter. Le zoom reste actif sans focus.
    new MouseWheelZoom({
      onFocusOnly: false,
      condition: (evt) => evt.type === 'wheel',
    }),
  ]),
  view: new View({
    center: fromLonLat([2.2137, 46.6033]),
    zoom: 6,
    enableRotation: false,
  }),
});
map.addControl(scaleLineControl);
mainMapForScale = map;

// Au survol de la carte, le conteneur reprend le focus (sauf si un champ de saisie est en
// cours d'édition) afin que la molette et le pincement trackpad ciblent bien la carte, même
// après un clic dans un panneau latéral. `preventDefault()` annule le zoom/défilement natif
// du navigateur sans `stopPropagation()` : OpenLayers reçoit toujours l'événement et zoome.
const mapTargetEl = map.getTargetElement();
if (mapTargetEl instanceof HTMLElement) {
  const focusMapUnlessEditing = (): void => {
    const active = document.activeElement;
    const isEditing =
      active instanceof HTMLElement &&
      (active.matches('input, textarea, select, [contenteditable="true"]') || active.isContentEditable);
    if (isEditing) return;
    mapTargetEl.focus({ preventScroll: true });
  };

  mapTargetEl.addEventListener('pointerenter', focusMapUnlessEditing);
  mapTargetEl.addEventListener(
    'wheel',
    (evt) => {
      focusMapUnlessEditing();
      evt.preventDefault();
    },
    { passive: false },
  );
}

function setMainVectorDeclutter(declutter: boolean): void {
  const layers = map.getLayers();
  const idx = layers.getArray().indexOf(vectorLayer);
  const nextLayer = createMainVectorLayer(declutter);
  if (idx >= 0) {
    layers.setAt(idx, nextLayer);
  } else {
    map.addLayer(nextLayer);
  }
  vectorLayer = nextLayer;
}

btnToggleLeftPanel?.addEventListener('click', () => {
  const willHide = !leftPanel.hidden;
  leftPanel.hidden = willHide;
  btnToggleLeftPanel.setAttribute('aria-expanded', String(!willHide));
  if (appLayoutEl) {
    appLayoutEl.dataset.leftOpen = String(!willHide);
  }
  printLayout?.renderAll();
});

const selectBasemap = document.getElementById('select-basemap') as HTMLSelectElement;
selectBasemap?.addEventListener('change', () => {
  const chosen = selectBasemap.value as BasemapId;
  (Object.keys(basemaps) as BasemapId[]).forEach((id) => {
    basemaps[id].setVisible(id === chosen);
  });
  printLayout?.setBasemap(chosen);
  updateDtm50ScalePanel();
  if (chosen === 'dtm50') {
    // Écritures en Roboto Condensed (police de l'habillage) : redessin une fois chargée.
    void loadMarginFonts().then(() => refreshDtm50Basemap(basemaps.dtm50));
  }
});

// ----------------------------------------------------------------------------
// Fond simili DTM50 : échelle courante et calage au 1:50 000
// ----------------------------------------------------------------------------
const dtm50Panel = document.getElementById('dtm50-scale-panel');
const dtm50ScaleValue = document.getElementById('dtm50-scale-value');
const dtm50ScaleBadge = document.getElementById('dtm50-scale-badge');
const dtm50ScaleState = document.getElementById('dtm50-scale-state');
const btnDtm50Snap = document.getElementById('btn-dtm50-snap') as HTMLButtonElement | null;

function formatScale(denominator: number): string {
  const rounded = denominator >= 10000 ? Math.round(denominator / 100) * 100 : Math.round(denominator / 10) * 10;
  return `1:${rounded.toLocaleString('fr-FR').replace(/\u202f|\u00a0/g, ' ')}`;
}

function updateDtm50ScalePanel(): void {
  if (!dtm50Panel) return;
  const active = selectBasemap?.value === 'dtm50';
  dtm50Panel.hidden = !active;
  if (!active) return;
  const resolution = map.getView().getResolution();
  if (!resolution) return;
  const scale = mainScaleDenominator(resolution);
  if (dtm50ScaleValue) dtm50ScaleValue.textContent = formatScale(scale);
  const ratio = scale / DTM50_REFERENCE_SCALE;
  let state: 'exact' | 'loupe' | 'paper' | 'overview';
  let text: string;
  if (Math.abs(ratio - 1) <= 0.05) {
    state = 'exact';
    text = "Au 1:50 000, l'échelle de la symbologie : la carte s'affiche comme elle sera imprimée.";
  } else if (ratio < 1) {
    state = 'loupe';
    const zoom = Math.min(DTM50_LOUPE_MAX, 1 / ratio);
    text = `Loupe : la carte au 1:50 000 est agrandie ${zoom.toLocaleString('fr-FR', { maximumFractionDigits: 1 })} fois. Imprimée à cette échelle, elle garderait ses symboles à la taille papier.`;
  } else if (scale <= DTM50_PAPER_SIZE_LIMIT) {
    state = 'paper';
    text = 'Proche du 1:50 000 : symboles à la taille papier, carte un peu plus chargée qu\u2019au 1:50 000.';
  } else {
    state = 'overview';
    text = "Vue d'ensemble : symboles réduits et détails masqués. Rapprochez-vous pour retrouver la carte au 1:50 000.";
  }
  if (dtm50ScaleBadge) {
    dtm50ScaleBadge.dataset.state = state;
    dtm50ScaleBadge.textContent =
      state === 'exact' ? 'Conforme' : state === 'loupe' ? 'Loupe' : state === 'paper' ? 'Taille papier' : "Vue d'ensemble";
  }
  if (dtm50ScaleState) dtm50ScaleState.textContent = text;
  if (btnDtm50Snap) btnDtm50Snap.disabled = state === 'exact';
}

btnDtm50Snap?.addEventListener('click', () => {
  const view = map.getView();
  const resolution = view.getResolution();
  if (!resolution) return;
  const current = mainScaleDenominator(resolution);
  view.animate({ resolution: resolution * (DTM50_REFERENCE_SCALE / current), duration: 250 });
});

map.on('moveend', updateDtm50ScalePanel);

// Style du Plan IGN vectoriel injoignable : bascule sur le Plan IGN en tuiles images.
mainPlanIgnVectorReady.catch(() => {
  if (selectBasemap && selectBasemap.value === 'ign-plan-vecteur') {
    selectBasemap.value = 'ign-plan';
    selectBasemap.dispatchEvent(new Event('change'));
  }
});

function getSortedFeaturesDesc(): Feature<Geometry>[] {
  return [...vectorSource.getFeatures()].sort((a, b) => {
    const za = Number(a.get('zIndex') ?? 0);
    const zb = Number(b.get('zIndex') ?? 0);
    return zb - za;
  });
}

function getNextTopZIndex(): number {
  let maxZ = 0;
  for (const f of vectorSource.getFeatures()) {
    const z = Number(f.get('zIndex') ?? 0);
    if (z > maxZ) maxZ = z;
  }
  return maxZ + 1;
}

// ============================================================================
// 3. HISTORIQUE ANNULER / RÉTABLIR (CTRL+Z / CTRL+Y)
// ============================================================================
const history = new UndoRedoManager(vectorSource, { getProjection: () => sourceProjection });
const btnUndo = document.getElementById('tool-undo') as HTMLButtonElement;
const btnRedo = document.getElementById('tool-redo') as HTMLButtonElement;

history.onChange(() => {
  if (btnUndo) btnUndo.disabled = !history.canUndo;
  if (btnRedo) btnRedo.disabled = !history.canRedo;
});

function performUndo(): void {
  flushPendingHistoryCommit();
  cancelPendingCopyStyle();
  const prevSelectedIds = selectedFeatures
    .map((f) => String(f.getId() ?? ''))
    .filter(Boolean);
  history.undo();
  reconcileAfterHistoryChange(prevSelectedIds);
}

function performRedo(): void {
  cancelPendingCopyStyle();
  const prevSelectedIds = selectedFeatures
    .map((f) => String(f.getId() ?? ''))
    .filter(Boolean);
  history.redo();
  reconcileAfterHistoryChange(prevSelectedIds);
}

function reconcileAfterHistoryChange(prevSelectedIds: string[]): void {
  hideOverlapMenu();
  const restored = prevSelectedIds
    .map((id) => vectorSource.getFeatureById(id) as Feature<Geometry> | null)
    .filter((f): f is Feature<Geometry> => Boolean(f && f.get('visible') !== false));
  setSelection(restored);
  vectorLayer.changed();
  transformGizmo.refresh();
  renderLayersList();
  updateStatusBar();
}

btnUndo?.addEventListener('click', performUndo);
btnRedo?.addEventListener('click', performRedo);

// ============================================================================
// 4. INFOBULLE DE MESURE DYNAMIQUE, GIZMO DE TRANSFORMATION & BARRE D'OUTILS
// ============================================================================
let activeTool: ToolId = 'pan';
let snapEnabled = false;
let drawInteraction: Draw | null = null;
let sketchGeomListenerKey: EventsKey | null = null;
let pendingCopiedStyle: Partial<FeatureStyleProps> | null = null;
let lastPointerPixel: [number, number] = [0, 0];

const mapEl = document.getElementById('map') as HTMLElement;
const measureTooltipEl = document.getElementById('draw-measure-tooltip') as HTMLElement;
const toolButtons = document.querySelectorAll<HTMLButtonElement>('#floating-toolbar [data-tool]');
const btnSnap = document.getElementById('tool-snap') as HTMLButtonElement;
const btnQuickModify = document.getElementById('btn-quick-modify') as HTMLButtonElement;
const btnCopyStyle = document.getElementById('btn-copy-style') as HTMLButtonElement;

function showMeasureTooltip(text: string, pixel: number[]): void {
  if (!measureTooltipEl) return;
  const vpRect = mapEl.getBoundingClientRect();
  const left = Math.max(8, Math.min(vpRect.width - 120, pixel[0]));
  const top = Math.max(32, Math.min(vpRect.height - 12, pixel[1]));
  measureTooltipEl.textContent = text;
  measureTooltipEl.style.left = `${left}px`;
  measureTooltipEl.style.top = `${top}px`;
  measureTooltipEl.hidden = false;
}

function hideMeasureTooltip(): void {
  if (sketchGeomListenerKey) {
    unByKey(sketchGeomListenerKey);
    sketchGeomListenerKey = null;
  }
  if (measureTooltipEl) {
    measureTooltipEl.hidden = true;
  }
}

let nativeSnapSuspended = false;
let lastPlacedSketchCount = 0;
let newestSketchVertexUnlocked = false;
let prevSyncedSnapCount = -1;

const sketchSnapSource = new VectorSource<Feature<Geometry>>({ wrapX: false });
const sketchSnapInteraction = new Snap({ source: sketchSnapSource, pixelTolerance: 12 });
sketchSnapInteraction.setActive(false);

const snapInteraction = new Snap({ source: vectorSource, pixelTolerance: 12 });
snapInteraction.setActive(false);

function clearSketchSnap(): void {
  sketchSnapSource.clear(true);
  lastPlacedSketchCount = 0;
  newestSketchVertexUnlocked = false;
  prevSyncedSnapCount = -1;
}

function updateSketchSnapFromGeometry(sketchGeom: Geometry): void {
  let placed: Array<[number, number]> = [];
  if (sketchGeom instanceof LineString) {
    const all = sketchGeom.getCoordinates();
    placed = all.slice(0, -1).map((c) => [c[0], c[1]]);
  } else if (sketchGeom instanceof Polygon) {
    const ring = sketchGeom.getCoordinates()[0] ?? [];
    placed = ring.slice(0, -2).map((c) => [c[0], c[1]]);
  } else {
    return;
  }

  if (placed.length !== lastPlacedSketchCount) {
    lastPlacedSketchCount = placed.length;
    newestSketchVertexUnlocked = false;
  }

  if (placed.length > 0 && !newestSketchVertexUnlocked) {
    const newestPx = map.getPixelFromCoordinate(placed[placed.length - 1]);
    if (
      newestPx &&
      Math.hypot(lastPointerPixel[0] - newestPx[0], lastPointerPixel[1] - newestPx[1]) > 14
    ) {
      newestSketchVertexUnlocked = true;
    }
  }

  const activeVerts = newestSketchVertexUnlocked ? placed : placed.slice(0, -1);
  if (activeVerts.length === prevSyncedSnapCount) {
    return;
  }
  prevSyncedSnapCount = activeVerts.length;

  sketchSnapSource.clear(true);
  const snapFeats: Feature<Geometry>[] = activeVerts.map(
    (coord) => new Feature<Geometry>({ geometry: new Point(coord) }),
  );
  if (activeVerts.length >= 2) {
    snapFeats.push(new Feature<Geometry>({ geometry: new LineString(activeVerts) }));
  }
  if (snapFeats.length > 0) {
    sketchSnapSource.addFeatures(snapFeats);
  }
}

function syncSnapInteractionsActive(): void {
  const effective = snapEnabled && !nativeSnapSuspended;
  snapInteraction.setActive(effective);
  sketchSnapInteraction.setActive(effective);
}

const transformGizmo = new TransformGizmoManager(map, {
  getSelectedFeatures: () => selectedFeatures,
  getAllVisibleFeatures: () =>
    vectorSource.getFeatures().filter((f) => f.get('visible') !== false),
  isTransformAllowed: () =>
    activeTool === 'select' && pendingCopiedStyle === null && drawInteraction === null,
  isSnapEnabled: () => snapEnabled,
  isFeatureHitAtPixel: (pixel, target) => {
    let matched = false;
    map.forEachFeatureAtPixel(
      pixel,
      (f) => {
        if (f === target) matched = true;
      },
      { layerFilter: (l) => l === vectorLayer, hitTolerance: 6 },
    );
    return matched;
  },
  onSetNativeSnapSuspended: (suspended) => {
    nativeSnapSuspended = suspended;
    syncSnapInteractionsActive();
  },
  onSuppressSingleClick: () => {
    armSuppressSingleClick(650);
  },
  onLiveTransform: (mode, angleDeg, pixel) => {
    vectorLayer.changed();
    if (selectedFeature) {
      refreshGeometrySection(selectedFeature);
    }
    if (mode === 'rotate' && angleDeg !== null) {
      showMeasureTooltip(
        `Rotation : ${angleDeg.toLocaleString('fr', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}°`,
        pixel,
      );
    }
    printLayout?.notifyFeaturesChanged();
    syncGizmoDebugDataset();
  },
  onTransformEnd: () => {
    hideMeasureTooltip();
    history.commit();
    if (selectedFeature) {
      refreshGeometrySection(selectedFeature);
    }
    renderLayersList();
    syncGizmoDebugDataset();
  },
});
map.addLayer(transformGizmo.gizmoLayer);
map.addInteraction(transformGizmo.interaction);
map.addInteraction(snapInteraction);
map.addInteraction(sketchSnapInteraction);

/**
 * Synchronise explicitement la projection des géométries du `VectorSource` utilisateur avec
 * la projection active de la vue. C'est indispensable : OpenLayers filtre les entités dessinées
 * via l'index spatial (rbush) de la source, construit à partir des emprises géométriques.
 * Si les géométries restaient en `EPSG:3857` alors que la vue bascule en fuseau UTM/MGRS,
 * l'emprise de la vue ne recouperait plus celles des entités et aucune ne serait rendue.
 *
 * Les cercles sont transformés via `transformGeometryInPlace` qui conserve le rayon réel au sol
 * (mètres) grâce au rapport des `getPointResolution`, afin que leur taille terrain reste exacte.
 * Cette synchronisation ne produit pas d'entrée d'historique : elle ne déplace pas les entités
 * géographiquement, elle ne fait que re-exprimer leurs coordonnées dans le nouveau CRS.
 */
function syncFeatureProjection(newCode: string): void {
  if (newCode === sourceProjection) return;
  const oldCode = sourceProjection;
  // Positionne la nouvelle projection *avant* de transformer : les écouteurs de changement de
  // géométrie lisent ainsi le bon CRS pour les mesures affichées.
  sourceProjection = newCode;

  projectionSyncInProgress = true;
  try {
    // Abandonne un éventuel tracé en cours : sa géométrie est exprimée dans l'ancienne projection.
    if (drawInteraction) {
      drawInteraction.abortDrawing();
    }

    for (const feat of vectorSource.getFeatures()) {
      const geom = feat.getGeometry();
      if (geom) transformGeometryInPlace(geom, oldCode, newCode);
    }
  } finally {
    projectionSyncInProgress = false;
  }

  // Réindexe et rafraîchit la couche, le gizmo, les mesures et la légende/mise en page.
  vectorLayer.changed();
  transformGizmo.refresh();
  syncGizmoDebugDataset();
  renderLayersList();
  printLayout?.notifyFeaturesChanged();
}

// À chaque changement de projection de la vue (activation/sortie du mode mise en page,
// changement de système de grille, franchissement d'un fuseau UTM), on re-synchronise les
// géométries de la source et du gizmo avec la nouvelle projection de la vue.
map.on('change:view', () => {
  syncFeatureProjection(map.getView().getProjection().getCode());
});

/**
 * Ne met à jour les attributs de poignées que lorsqu'une entité est effectivement sélectionnée
 * en mode développement ou sur changement de vue/sélection (aucune surcharge 60 FPS à vide).
 */
function syncGizmoDebugDataset(): void {
  if (!import.meta.env.DEV) return;
  if (selectedFeatures.length === 0 || activeTool !== 'select') {
    if (mapEl.dataset.centerHandlePx !== undefined) {
      delete mapEl.dataset.centerHandlePx;
      delete mapEl.dataset.rotHandlePx;
      delete mapEl.dataset.vertexHandlesPx;
      delete mapEl.dataset.midpointHandlesPx;
    }
    return;
  }

  const handles = transformGizmo.getHandles();
  if (handles.centroid && handles.rotationHandle) {
    const cPx = map.getPixelFromCoordinate(handles.centroid);
    const rPx = map.getPixelFromCoordinate(handles.rotationHandle);
    if (cPx && rPx) {
      mapEl.dataset.centerHandlePx = `${Math.round(cPx[0])},${Math.round(cPx[1])}`;
      mapEl.dataset.rotHandlePx = `${Math.round(rPx[0])},${Math.round(rPx[1])}`;
      mapEl.dataset.vertexHandlesPx = handles.vertices
        .map((v) => {
          const p = map.getPixelFromCoordinate(v);
          return p ? `${Math.round(p[0])},${Math.round(p[1])}` : '';
        })
        .filter(Boolean)
        .join(';');
      mapEl.dataset.midpointHandlesPx = handles.midpoints
        .map((m) => {
          const p = map.getPixelFromCoordinate(m);
          return p ? `${Math.round(p[0])},${Math.round(p[1])}` : '';
        })
        .filter(Boolean)
        .join(';');
    }
  }
}

map.on('moveend', syncGizmoDebugDataset);

function ensureSnapOnTop(): void {
  map.removeInteraction(snapInteraction);
  map.removeInteraction(sketchSnapInteraction);
  map.addInteraction(snapInteraction);
  map.addInteraction(sketchSnapInteraction);
  syncSnapInteractionsActive();
}

const TOOL_META: Record<ToolId, { label: string; icon: string }> = {
  pan: { label: 'Main (H)', icon: 'sig-icon-move sig-icon-move--sm' },
  select: { label: 'Sélection (V)', icon: 'ui-icon-cursor-line ui-icon--sm' },
  point: { label: 'Point (P)', icon: 'ui-icon-map-pin-2-line ui-icon--sm' },
  line: { label: 'Ligne (L)', icon: 'ui-icon-git-commit-line ui-icon--sm' },
  polygon: { label: 'Polygone (G)', icon: 'ui-icon-pentagon-line ui-icon--sm' },
  circle: { label: 'Cercle (C)', icon: 'ui-icon-circle-line ui-icon--sm' },
  label: { label: 'Étiquette libre (T)', icon: 'ui-icon-font-size ui-icon--sm' },
  eraser: { label: 'Gomme (E)', icon: 'ui-icon-eraser-line ui-icon--sm' },
};

function syncCopyStyleButtonUI(): void {
  const active = pendingCopiedStyle !== null;
  if (btnCopyStyle) {
    btnCopyStyle.classList.toggle('is-copy-active', active);
    btnCopyStyle.setAttribute('aria-pressed', String(active));
    btnCopyStyle.textContent = active ? 'Mode copie actif (Échap)' : 'Copier le style';
  }
  if (active) {
    mapEl.dataset.cursor = 'copy-style';
  } else if (activeTool === 'pan') {
    mapEl.dataset.cursor = 'pan';
  } else if (activeTool === 'select') {
    mapEl.dataset.cursor = 'select';
  }
  transformGizmo.refresh();
  syncGizmoDebugDataset();
  updateStatusBar();
}

function cancelPendingCopyStyle(): void {
  if (pendingCopiedStyle === null) return;
  pendingCopiedStyle = null;
  syncCopyStyleButtonUI();
}

function setActiveTool(tool: ToolId): void {
  flushPendingHistoryCommit();
  cancelPendingCopyStyle();
  hideMeasureTooltip();
  clearSketchSnap();
  activeTool = tool;
  hideOverlapMenu();

  if (drawInteraction) {
    map.removeInteraction(drawInteraction);
    drawInteraction = null;
  }

  toolButtons.forEach((btn) => {
    const isMatch = btn.dataset.tool === tool;
    btn.classList.toggle('is-active', isMatch);
    btn.setAttribute('aria-pressed', String(isMatch));
  });

  if (btnQuickModify) {
    const isSel = tool === 'select';
    btnQuickModify.classList.toggle('is-modifying', isSel);
    btnQuickModify.textContent = isSel ? 'Mode Main (H)' : 'Éditer sur carte (V)';
  }

  const drawMap: Partial<Record<ToolId, GeometryType>> = {
    point: 'Point',
    line: 'LineString',
    polygon: 'Polygon',
    circle: 'Circle',
    label: 'Point',
  };

  const geomType = drawMap[tool];
  if (geomType) {
    const isCreatingFreeLabel = tool === 'label';

    drawInteraction = new Draw({
      source: vectorSource,
      type: geomType,
    });

    drawInteraction.on('drawstart', (evt) => {
      hideMeasureTooltip();
      clearSketchSnap();
      if (isCreatingFreeLabel || tool === 'point') return;
      const sketchGeom = evt.feature.getGeometry();
      if (!sketchGeom) return;
      sketchGeomListenerKey = sketchGeom.on('change', () => {
        updateSketchSnapFromGeometry(sketchGeom);
        const text = formatLiveSketchMeasurement(
          sketchGeom,
          map.getView().getProjection().getCode(),
        );
        if (text) {
          showMeasureTooltip(text, lastPointerPixel);
        }
      });
    });

    drawInteraction.on('drawabort', () => {
      hideMeasureTooltip();
      clearSketchSnap();
    });

    drawInteraction.on('drawend', (evt) => {
      hideMeasureTooltip();
      clearSketchSnap();
      const feat = evt.feature as Feature<Geometry>;
      // Le tracé est créé directement dans la projection de la vue, qui est précisément celle
      // des géométries de `vectorSource` (synchronisée par `syncFeatureProjection`). Aucune
      // reprojection n'est donc nécessaire : l'entité est stockée telle quelle.
      const gType = feat.getGeometry()?.getType() ?? 'Shape';
      featureCounter += 1;
      const id = `feat-${featureCounter}`;
      const topZ = getNextTopZIndex();

      feat.setId(id);

      if (isCreatingFreeLabel) {
        typeCounters.FreeLabel = (typeCounters.FreeLabel ?? 0) + 1;
        const autoLabelName = `Étiquette ${typeCounters.FreeLabel}`;
        feat.setProperties({
          ...defaultCreationStyle,
          name: autoLabelName,
          visible: true,
          zIndex: topZ,
          rotation: 0,
          isFreeLabel: true,
          labelText: autoLabelName,
          labelBold: true,
          labelSize: 16,
          labelColor: '#161616',
          labelHaloColor: '#ffffff',
          labelHaloWidth: 3,
          labelBg: false,
          labelStroke: false,
        });
      } else {
        typeCounters[gType] = (typeCounters[gType] ?? 0) + 1;
        const autoName = `${getGeometryLabelFr(gType, false)} ${typeCounters[gType]}`;
        feat.setProperties({
          ...defaultCreationStyle,
          name: autoName,
          visible: true,
          zIndex: topZ,
          rotation: 0,
          isFreeLabel: false,
        });
      }

      attachGeometryListener(feat);

      queueMicrotask(() => {
        history.commit();
        if (isCreatingFreeLabel) {
          // Active Sélection (V) pour que les poignées de déplacement/rotation soient immédiatement visibles
          setActiveTool('select');
          setSelectedFeature(feat);
          if (propLabelText) {
            propLabelText.focus();
            propLabelText.select();
          }
        } else {
          setActiveTool('pan');
          setSelectedFeature(null);
        }
      });
    });

    map.addInteraction(drawInteraction);
    mapEl.dataset.cursor = 'draw';
  } else if (tool === 'select') {
    mapEl.dataset.cursor = 'select';
  } else if (tool === 'eraser') {
    mapEl.dataset.cursor = 'eraser';
  } else {
    mapEl.dataset.cursor = 'pan';
  }

  transformGizmo.refresh();
  syncGizmoDebugDataset();
  ensureSnapOnTop();
  updateStatusBar();
}

function toggleSnap(): void {
  snapEnabled = !snapEnabled;
  syncSnapInteractionsActive();
  btnSnap?.classList.toggle('is-active', snapEnabled);
  btnSnap?.setAttribute('aria-pressed', String(snapEnabled));
  updateStatusBar();
}

toolButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    const tool = btn.dataset.tool as ToolId | undefined;
    if (tool) setActiveTool(tool);
  });
});

btnSnap?.addEventListener('click', toggleSnap);

btnQuickModify?.addEventListener('click', () => {
  if (activeTool === 'select') {
    setActiveTool('pan');
  } else {
    setActiveTool('select');
  }
});

// ============================================================================
// 5. CLICS SUR LA CARTE, SÉLECTION, COPIE DE STYLE MULTI-CIBLES, GOMME & OVERLAPS
// ============================================================================
const overlapMenu = document.getElementById('overlap-menu') as HTMLElement;
const overlapMenuList = document.getElementById('overlap-menu-list') as HTMLUListElement;
const overlapMenuClose = document.getElementById('overlap-menu-close') as HTMLButtonElement;

function hideOverlapMenu(): void {
  if (overlapMenu) overlapMenu.hidden = true;
}

overlapMenuClose?.addEventListener('click', () => {
  hideOverlapMenu();
});

function extractVisualStyleForCopy(sourceFeat: Feature<Geometry>): Partial<FeatureStyleProps> {
  const props = extractStyleProps(sourceFeat);
  const {
    name: _n,
    visible: _v,
    zIndex: _z,
    rotation: _r,
    isFreeLabel: _fl,
    labelText: _lt,
    ...visualOnly
  } = props;
  return visualOnly;
}

function applyStyleToTargetFeature(
  targetFeat: Feature<Geometry>,
  stylePatch: Partial<FeatureStyleProps>,
): void {
  targetFeat.setProperties({ ...stylePatch });
  vectorLayer.changed();
  history.commit();
  if (selectedFeature === targetFeat) {
    populatePropertiesPanel(targetFeat);
  }
  renderLayersList();
}

function deleteFeature(feat: Feature<Geometry>): void {
  flushPendingHistoryCommit();
  cancelPendingCopyStyle();
  if (isFeatureSelected(feat)) {
    setSelection(selectedFeatures.filter((f) => f !== feat));
  }
  vectorSource.removeFeature(feat);
  history.commit();
  transformGizmo.refresh();
  renderLayersList();
  updateStatusBar();
}

function handleFeatureAction(feat: Feature<Geometry>, additive = false): void {
  if (pendingCopiedStyle !== null) {
    // Maintient le mode copie actif pour permettre d'appliquer le style à une ou plusieurs entités cibles (SPEC §2)
    applyStyleToTargetFeature(feat, pendingCopiedStyle);
    return;
  }

  if (activeTool === 'eraser') {
    deleteFeature(feat);
    return;
  }

  if (additive) {
    toggleSelectedFeature(feat);
    return;
  }

  setSelectedFeature(feat);
}

function showOverlapPicker(
  features: Feature<Geometry>[],
  pixel: number[],
  additive = false,
): void {
  if (!overlapMenu || !overlapMenuList) return;
  overlapMenuList.innerHTML = '';

  features.forEach((feat) => {
    const props = extractStyleProps(feat);
    const geomType = feat.getGeometry()?.getType();
    const iconCls = getGeometryIconClass(geomType, props.isFreeLabel);
    const li = document.createElement('li');

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sig-overlap-item';

    const dot = document.createElement('span');
    dot.className = 'sig-overlap-dot';
    dot.style.backgroundColor = props.isFreeLabel ? props.labelColor : props.fillColor;
    dot.style.borderColor = props.isFreeLabel ? props.labelHaloColor : props.color;

    const icon = document.createElement('span');
    icon.className = `${iconCls} ui-icon--sm`;
    icon.setAttribute('aria-hidden', 'true');

    const label = document.createElement('span');
    const displayTitle = props.name || getGeometryLabelFr(geomType, props.isFreeLabel);
    label.textContent = props.labelText && !props.isFreeLabel
      ? `${displayTitle} (« ${props.labelText.slice(0, 20)} »)`
      : displayTitle;

    btn.append(dot, icon, label);
    btn.addEventListener('click', () => {
      hideOverlapMenu();
      handleFeatureAction(feat, additive);
    });

    li.appendChild(btn);
    overlapMenuList.appendChild(li);
  });

  const viewportRect = mapEl.getBoundingClientRect();
  const left = Math.min(pixel[0] + 10, Math.max(12, viewportRect.width - 260));
  const top = Math.min(pixel[1] + 10, Math.max(12, viewportRect.height - 200));

  overlapMenu.style.left = `${left}px`;
  overlapMenu.style.top = `${top}px`;
  overlapMenu.hidden = false;
}

let suppressNextSingleClick = false;
let suppressSingleClickUntil = 0;

function armSuppressSingleClick(durationMs = 650): void {
  suppressNextSingleClick = true;
  suppressSingleClickUntil = Math.max(suppressSingleClickUntil, performance.now() + durationMs);
}

function getVisibleHitsAtPixel(pixel: number[]): Feature<Geometry>[] {
  const hits: Feature<Geometry>[] = [];
  map.forEachFeatureAtPixel(
    pixel,
    (f) => {
      const feat = f as Feature<Geometry>;
      if (feat.get('visible') !== false && !hits.includes(feat)) {
        hits.push(feat);
      }
    },
    { layerFilter: (l) => l === vectorLayer, hitTolerance: 6 },
  );
  hits.sort((a, b) => Number(b.get('zIndex') ?? 0) - Number(a.get('zIndex') ?? 0));
  return hits;
}

map.on('click', (evt) => {
  if (pendingCopiedStyle === null) return;
  hideOverlapMenu();
  armSuppressSingleClick(400);

  const hits = getVisibleHitsAtPixel(evt.pixel);
  if (hits.length === 0) {
    cancelPendingCopyStyle();
    return;
  }
  if (hits.length === 1) {
    handleFeatureAction(hits[0]);
    return;
  }
  showOverlapPicker(hits, evt.pixel);
});

document.addEventListener('pointerdown', (e) => {
  if (pendingCopiedStyle === null) return;
  const target = e.target as HTMLElement | null;
  if (!target) return;
  if (
    target.closest('#btn-copy-style') ||
    target.closest('#map') ||
    target.closest('#layers-list .sig-layer-item') ||
    target.closest('#overlap-menu')
  ) {
    return;
  }
  cancelPendingCopyStyle();
});

map.on('singleclick', (evt) => {
  if (suppressNextSingleClick || performance.now() < suppressSingleClickUntil) {
    suppressNextSingleClick = false;
    return;
  }
  if (activeTool === 'select' && evt.originalEvent instanceof MouseEvent && evt.originalEvent.altKey) {
    return;
  }
  hideOverlapMenu();

  if (printLayout?.handleMapClickForLoupePick(evt.coordinate)) {
    return;
  }

  if (drawInteraction) return;

  if (activeTool === 'pan' && pendingCopiedStyle === null) {
    return;
  }

  const hits = getVisibleHitsAtPixel(evt.pixel);
  const additive =
    evt.originalEvent instanceof MouseEvent
      ? evt.originalEvent.ctrlKey || evt.originalEvent.metaKey || evt.originalEvent.shiftKey
      : false;

  if (hits.length === 0) {
    if (pendingCopiedStyle !== null) {
      cancelPendingCopyStyle();
      return;
    }
    if (activeTool === 'select' && !additive) {
      setSelectedFeature(null);
    }
    return;
  }

  if (hits.length === 1) {
    handleFeatureAction(hits[0], additive);
    return;
  }

  showOverlapPicker(hits, evt.pixel, additive);
});

map.on('movestart', hideOverlapMenu);

// ============================================================================
// 6. PANNEAU LATÉRAL GAUCHE : LISTE ÉPURÉE + CONTRASTE WCAG AA + Z-INDEX
// ============================================================================
const layersListEl = document.getElementById('layers-list') as HTMLUListElement;
const layersEmptyEl = document.getElementById('layers-empty-state') as HTMLElement;
const layersCountBadge = document.getElementById('layers-count-badge') as HTMLElement;

let renamingFeatureId: string | null = null;
let draggedFeatureId: string | null = null;

function reorderFeatureToIndex(featureId: string, newIndex: number): void {
  const ordered = getSortedFeaturesDesc();
  const fromIdx = ordered.findIndex((f) => String(f.getId() ?? '') === featureId);
  if (fromIdx < 0) return;

  const clampedTarget = Math.max(0, Math.min(ordered.length - 1, newIndex));
  if (fromIdx === clampedTarget) return;

  const [moved] = ordered.splice(fromIdx, 1);
  ordered.splice(clampedTarget, 0, moved);

  const total = ordered.length;
  ordered.forEach((feat, idx) => {
    feat.set('zIndex', total - idx);
  });

  vectorLayer.changed();
  history.commit();
  renderLayersList();
}

// Résolution sol visée pour centrer un point : équivalent confortable d'un zoom ~16
// à nos latitudes, indépendant du fuseau de la vue (EPSG:3857 ou UTM).
const POINT_FOCUS_GROUND_RESOLUTION = 2; // m/px
// Marge intérieure confortable autour de l'emprise ajustée et limite de zoom avant
// pour ne pas coller la géométrie au pixel près.
const FEATURE_FIT_PADDING_PX = 64;
const FEATURE_FIT_MIN_GROUND_RESOLUTION = 0.8; // m/px

/**
 * Centre et ajuste la vue sur l'emprise de l'entité, dans la projection active de la vue.
 * Les géométries du VectorSource sont maintenues dans cette même projection (cf.
 * `syncFeatureProjection`). Aucun changement de sélection n'est déclenché.
 */
function zoomToFeature(feat: Feature<Geometry>): void {
  const geometry = feat.getGeometry();
  if (!geometry) return;

  const view = map.getView();
  const viewProjection = view.getProjection();
  const viewExtent = geometry.getExtent();
  const extentCenter: [number, number] = [
    (viewExtent[0] + viewExtent[2]) / 2,
    (viewExtent[1] + viewExtent[3]) / 2,
  ];

  if (geometry instanceof Point) {
    const coordinates = geometry.getCoordinates();
    const resolutionFactor = getPointResolution(viewProjection, 1, coordinates);
    view.animate({
      center: coordinates,
      resolution: POINT_FOCUS_GROUND_RESOLUTION / resolutionFactor,
      duration: 350,
    });
    return;
  }

  if (!viewExtent.every((value) => Number.isFinite(value))) return;

  const extentWidth = viewExtent[2] - viewExtent[0];
  const extentHeight = viewExtent[3] - viewExtent[1];
  const resolutionFactor = getPointResolution(viewProjection, 1, extentCenter);

  // Emprise dégénérée (géométrie sans surface) : on centre comme pour un point.
  if (extentWidth <= 0 && extentHeight <= 0) {
    view.animate({
      center: extentCenter,
      resolution: POINT_FOCUS_GROUND_RESOLUTION / resolutionFactor,
      duration: 350,
    });
    return;
  }

  view.fit(viewExtent, {
    padding: [
      FEATURE_FIT_PADDING_PX,
      FEATURE_FIT_PADDING_PX,
      FEATURE_FIT_PADDING_PX,
      FEATURE_FIT_PADDING_PX,
    ],
    minResolution: FEATURE_FIT_MIN_GROUND_RESOLUTION / resolutionFactor,
    duration: 350,
  });
}

function renderLayersList(): void {
  if (!layersListEl || !layersEmptyEl || !layersCountBadge) return;

  const isDarkTheme = getCurrentTheme() === 'dark';
  const features = getSortedFeaturesDesc();
  layersCountBadge.textContent = String(features.length);
  layersEmptyEl.hidden = features.length > 0;
  layersListEl.hidden = features.length === 0;
  layersListEl.innerHTML = '';

  features.forEach((feat, idx) => {
    attachGeometryListener(feat);
    const props = extractStyleProps(feat);
    const featId = String(feat.getId() ?? '');
    const geomSummary = computeGeometrySummary(feat, sourceProjection);
    const iconCls = getGeometryIconClass(geomSummary.type, props.isFreeLabel);
    const isSelected = isFeatureSelected(feat);

    const li = document.createElement('li');
    li.className = 'sig-layer-item';
    li.dataset.featureId = featId;
    li.dataset.zIndex = String(props.zIndex);
    if (isSelected) li.classList.add('is-selected');
    if (!props.visible) li.classList.add('is-hidden-feature');

    const canDrag = renamingFeatureId !== featId && features.length > 1;
    li.draggable = false;

    if (canDrag) {
      li.addEventListener('dragstart', (de) => {
        draggedFeatureId = featId;
        li.classList.add('is-dragging');
        if (de.dataTransfer) {
          de.dataTransfer.effectAllowed = 'move';
          de.dataTransfer.setData('text/plain', featId);
          de.dataTransfer.setDragImage(li, 24, 20);
        }
      });

      li.addEventListener('dragover', (de) => {
        if (!draggedFeatureId || draggedFeatureId === featId) return;
        de.preventDefault();
        if (de.dataTransfer) de.dataTransfer.dropEffect = 'move';
        const rect = li.getBoundingClientRect();
        const isAbove = de.clientY < rect.top + rect.height / 2;
        li.classList.toggle('is-drop-above', isAbove);
        li.classList.toggle('is-drop-below', !isAbove);
      });

      li.addEventListener('dragleave', () => {
        li.classList.remove('is-drop-above', 'is-drop-below');
      });

      li.addEventListener('drop', (de) => {
        de.preventDefault();
        const sourceId = draggedFeatureId || de.dataTransfer?.getData('text/plain') || '';
        const rect = li.getBoundingClientRect();
        const dropAbove = de.clientY < rect.top + rect.height / 2;
        li.classList.remove('is-drop-above', 'is-drop-below');
        draggedFeatureId = null;

        if (!sourceId || sourceId === featId) return;
        const ordered = getSortedFeaturesDesc();
        const fromIdx = ordered.findIndex((f) => String(f.getId() ?? '') === sourceId);
        const overIdx = ordered.findIndex((f) => String(f.getId() ?? '') === featId);
        if (fromIdx < 0 || overIdx < 0) return;

        let targetIdx = dropAbove ? overIdx : overIdx + 1;
        if (fromIdx < targetIdx) targetIdx -= 1;
        reorderFeatureToIndex(sourceId, targetIdx);
      });

      li.addEventListener('dragend', () => {
        draggedFeatureId = null;
        li.classList.remove('is-dragging', 'is-drop-above', 'is-drop-below');
      });
    }

    const grip = document.createElement('span');
    grip.className = 'sig-layer-grip';
    grip.title = 'Glisser pour modifier l’ordre de superposition';
    grip.setAttribute('aria-label', `Réordonner ${props.name} (glisser ou flèches haut/bas)`);
    grip.setAttribute('role', 'button');
    grip.tabIndex = canDrag ? 0 : -1;
    grip.draggable = canDrag;
    grip.textContent = '⋮⋮';
    if (canDrag) {
      grip.addEventListener('keydown', (ke) => {
        if (ke.key !== 'ArrowUp' && ke.key !== 'ArrowDown') return;
        ke.preventDefault();
        ke.stopPropagation();
        reorderFeatureToIndex(featId, ke.key === 'ArrowUp' ? idx - 1 : idx + 1);
      });
    }

    // Pastille icône + fond adaptatif garantissant le contraste WCAG AA en clair et en sombre
    const swatch = document.createElement('span');
    swatch.className = 'sig-layer-swatch';
    const accentColor = props.isFreeLabel ? props.labelColor : props.color;
    swatch.style.backgroundColor = getContrastSafeSwatchBg(accentColor, isDarkTheme);
    swatch.style.borderColor = accentColor;
    swatch.style.color = accentColor;
    const iconSpan = document.createElement('span');
    iconSpan.className = `${iconCls} ui-icon--sm`;
    iconSpan.setAttribute('aria-hidden', 'true');
    swatch.appendChild(iconSpan);

    const info = document.createElement('div');
    info.className = 'sig-layer-info';

    if (renamingFeatureId === featId) {
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'sig-layer-rename-input';
      input.value = props.name || geomSummary.typeLabel;
      input.setAttribute('aria-label', 'Nouveau nom de l’entité');

      const finishRename = (save: boolean) => {
        if (renamingFeatureId !== featId) return;
        renamingFeatureId = null;
        if (save) {
          const trimmed = input.value.trim() || geomSummary.typeLabel;
          if (trimmed !== props.name) {
            feat.set('name', trimmed);
            history.commit();
            if (selectedFeature === feat) {
              propNameInput.value = trimmed;
            }
          }
        }
        renderLayersList();
        updateStatusBar();
      };

      input.addEventListener('keydown', (ke) => {
        ke.stopPropagation();
        if (ke.key === 'Enter') {
          ke.preventDefault();
          finishRename(true);
        } else if (ke.key === 'Escape') {
          ke.preventDefault();
          finishRename(false);
        }
      });
      input.addEventListener('click', (ce) => ce.stopPropagation());
      input.addEventListener('blur', () => finishRename(true));

      info.appendChild(input);
      requestAnimationFrame(() => {
        input.focus();
        input.select();
      });
    } else {
      const nameEl = document.createElement('span');
      nameEl.className = 'sig-layer-name';
      nameEl.textContent = props.name || geomSummary.typeLabel;
      nameEl.title = 'Double-cliquez pour renommer';
      nameEl.addEventListener('dblclick', (de) => {
        de.stopPropagation();
        renamingFeatureId = featId;
        renderLayersList();
      });

      const metaEl = document.createElement('span');
      metaEl.className = 'sig-layer-meta';
      metaEl.textContent = geomSummary.typeLabel;

      info.append(nameEl, metaEl);
    }

    const actions = document.createElement('div');
    actions.className = 'sig-layer-actions';

    const btnRename = document.createElement('button');
    btnRename.type = 'button';
    btnRename.className = 'sig-icon-action sig-icon-action--xs';
    btnRename.title = 'Renommer';
    btnRename.setAttribute('aria-label', `Renommer ${props.name}`);
    btnRename.innerHTML = '<span class="ui-icon-edit-line ui-icon--sm" aria-hidden="true"></span>';
    btnRename.addEventListener('click', (ce) => {
      ce.stopPropagation();
      renamingFeatureId = featId;
      renderLayersList();
    });

    const btnZoom = document.createElement('button');
    btnZoom.type = 'button';
    btnZoom.className = 'sig-icon-action sig-icon-action--xs';
    btnZoom.title = "Zoomer sur l'entité";
    btnZoom.setAttribute('aria-label', "Zoomer sur l'entité");
    btnZoom.innerHTML =
      '<span class="ui-icon-zoom-in-line ui-icon--sm" aria-hidden="true"></span>';
    btnZoom.addEventListener('click', (ce) => {
      ce.stopPropagation();
      zoomToFeature(feat);
    });

    const btnVis = document.createElement('button');
    btnVis.type = 'button';
    btnVis.className = 'sig-icon-action sig-icon-action--xs';
    btnVis.title = props.visible ? 'Masquer sur la carte' : 'Afficher sur la carte';
    btnVis.setAttribute('aria-label', btnVis.title);
    btnVis.innerHTML = `<span class="${props.visible ? 'ui-icon-eye-line' : 'ui-icon-eye-off-line'} ui-icon--sm" aria-hidden="true"></span>`;
    btnVis.addEventListener('click', (ce) => {
      ce.stopPropagation();
      const nextVis = !props.visible;
      feat.set('visible', nextVis);
      if (!nextVis && isFeatureSelected(feat)) {
        setSelection(selectedFeatures.filter((f) => f !== feat));
      }
      vectorLayer.changed();
      transformGizmo.refresh();
      history.commit();
      renderLayersList();
      updateStatusBar();
    });

    const btnDel = document.createElement('button');
    btnDel.type = 'button';
    btnDel.className = 'sig-icon-action sig-icon-action--xs sig-icon-action--danger';
    btnDel.title = 'Supprimer l’entité';
    btnDel.setAttribute('aria-label', `Supprimer ${props.name}`);
    btnDel.innerHTML = '<span class="ui-icon-delete-bin-line ui-icon--sm" aria-hidden="true"></span>';
    btnDel.addEventListener('click', (ce) => {
      ce.stopPropagation();
      deleteFeature(feat);
    });

    actions.append(btnRename, btnZoom, btnVis, btnDel);
    li.append(grip, swatch, info, actions);

    li.addEventListener('click', (ce) => {
      if (!props.visible) {
        feat.set('visible', true);
        history.commit();
      }
      const additive = ce.ctrlKey || ce.metaKey || ce.shiftKey;
      if (pendingCopiedStyle !== null) {
        handleFeatureAction(feat);
        return;
      }
      if (activeTool === 'pan') {
        setActiveTool('select');
      }
      handleFeatureAction(feat, additive);
    });

    layersListEl.appendChild(li);
  });

  printLayout?.notifyFeaturesChanged();
}

// ============================================================================
// 7. PANNEAU CONTEXTUEL DROIT FLOTTANT (LOUPE MASQUÉE SUR L'ONGLET ENTITÉ)
// ============================================================================
const rightPanel = document.getElementById('right-panel') as HTMLElement;
const rightDockTabs = document.getElementById('right-dock-tabs') as HTMLElement;
const tabBtnLayout = document.getElementById('tab-btn-layout') as HTMLButtonElement;
const tabBtnProperties = document.getElementById('tab-btn-properties') as HTMLButtonElement;
const panelViewLayout = document.getElementById('panel-view-layout') as HTMLElement;
const panelViewProperties = document.getElementById('panel-view-properties') as HTMLElement;
const loupeEncart = document.getElementById('loupe-encart') as HTMLElement;
const btnCloseLayout = document.getElementById('btn-close-layout') as HTMLButtonElement;
const btnCloseProperties = document.getElementById('btn-close-properties') as HTMLButtonElement;

let activeRightTab: 'layout' | 'properties' = 'layout';

function syncRightDock(preferredTab?: 'layout' | 'properties'): void {
  if (preferredTab) {
    activeRightTab = preferredTab;
  }

  const inLayout = Boolean(printLayout?.isActive);

  if (!inLayout) {
    rightDockTabs.hidden = true;
    panelViewLayout.hidden = true;
    loupeEncart.hidden = true;

    if (selectedFeature) {
      rightPanel.hidden = false;
      panelViewProperties.hidden = false;
    } else {
      rightPanel.hidden = true;
      panelViewProperties.hidden = true;
    }
  } else {
    rightPanel.hidden = false;
    rightDockTabs.hidden = false;
    tabBtnProperties.disabled = !selectedFeature;

    if (!selectedFeature && activeRightTab === 'properties') {
      activeRightTab = 'layout';
    }

    const showLayout = activeRightTab === 'layout';
    panelViewLayout.hidden = !showLayout;
    panelViewProperties.hidden = showLayout;
    // Masque automatiquement la Loupe 1:1 dans l'onglet Entité pour dégager toute la hauteur d'édition
    loupeEncart.hidden = !showLayout;

    tabBtnLayout.classList.toggle('is-active', showLayout);
    tabBtnLayout.setAttribute('aria-selected', String(showLayout));
    tabBtnProperties.classList.toggle('is-active', !showLayout);
    tabBtnProperties.setAttribute('aria-selected', String(!showLayout));
  }

  if (appLayoutEl) {
    appLayoutEl.dataset.rightOpen = String(!rightPanel.hidden);
  }
  printLayout?.renderAll();
}

tabBtnLayout?.addEventListener('click', () => {
  syncRightDock('layout');
});

tabBtnProperties?.addEventListener('click', () => {
  if (selectedFeature) {
    syncRightDock('properties');
  }
});

btnCloseLayout?.addEventListener('click', () => {
  printLayout?.setActive(false);
});

const propGeomIcon = document.getElementById('prop-geom-icon') as HTMLElement;
const propGeomBadge = document.getElementById('prop-geom-badge') as HTMLElement;
const propNameInput = document.getElementById('prop-name') as HTMLInputElement;

const geomMetricsEl = document.getElementById('geom-metrics') as HTMLElement;
const geomPointFields = document.getElementById('geom-point-fields') as HTMLElement;
const propPointLat = document.getElementById('prop-point-lat') as HTMLInputElement;
const propPointLon = document.getElementById('prop-point-lon') as HTMLInputElement;
const geomCircleFields = document.getElementById('geom-circle-fields') as HTMLElement;
const propCircleRadius = document.getElementById('prop-circle-radius') as HTMLInputElement;
const geomRotationField = document.getElementById('geom-rotation-field') as HTMLElement;
const propRotation = document.getElementById('prop-rotation') as HTMLInputElement;
const propRotationRange = document.getElementById('prop-rotation-range') as HTMLInputElement;
const btnResetRotation = document.getElementById('btn-reset-rotation') as HTMLButtonElement;

const blockStyle = document.getElementById('block-style') as HTMLElement;
const groupPointRadius = document.getElementById('group-point-radius') as HTMLElement;
const propPointRadius = document.getElementById('prop-point-radius') as HTMLInputElement;
const valPointRadius = document.getElementById('val-point-radius') as HTMLElement;

const strokeSectionLabel = document.getElementById('stroke-section-label') as HTMLElement;
const fieldDash = document.getElementById('field-dash') as HTMLElement;
const propColor = document.getElementById('prop-color') as HTMLInputElement;
const valColorHex = document.getElementById('val-color-hex') as HTMLElement;
const propDash = document.getElementById('prop-dash') as HTMLSelectElement;
const propWeight = document.getElementById('prop-weight') as HTMLInputElement;
const valWeight = document.getElementById('val-weight') as HTMLElement;
const propOpacity = document.getElementById('prop-opacity') as HTMLInputElement;
const valOpacity = document.getElementById('val-opacity') as HTMLElement;

const groupFill = document.getElementById('group-fill') as HTMLElement;
const propFillColor = document.getElementById('prop-fill-color') as HTMLInputElement;
const valFillColorHex = document.getElementById('val-fill-color-hex') as HTMLElement;
const propFillOpacity = document.getElementById('prop-fill-opacity') as HTMLInputElement;
const valFillOpacity = document.getElementById('val-fill-opacity') as HTMLElement;

const propLabelText = document.getElementById('prop-label-text') as HTMLTextAreaElement;
const propLabelFont = document.getElementById('prop-label-font') as HTMLSelectElement;
const propLabelSize = document.getElementById('prop-label-size') as HTMLInputElement;
const btnLabelBold = document.getElementById('btn-label-bold') as HTMLButtonElement;
const btnLabelItalic = document.getElementById('btn-label-italic') as HTMLButtonElement;
const propLabelColor = document.getElementById('prop-label-color') as HTMLInputElement;
const valLabelColorHex = document.getElementById('val-label-color-hex') as HTMLElement;

const propLabelAnchor = document.getElementById('prop-label-anchor') as HTMLSelectElement;
const propLabelOffsetX = document.getElementById('prop-label-offset-x') as HTMLInputElement;
const propLabelOffsetY = document.getElementById('prop-label-offset-y') as HTMLInputElement;

const propLabelHaloColor = document.getElementById('prop-label-halo-color') as HTMLInputElement;
const valLabelHaloHex = document.getElementById('val-label-halo-hex') as HTMLElement;
const propLabelHaloWidth = document.getElementById('prop-label-halo-width') as HTMLInputElement;
const valLabelHaloWidth = document.getElementById('val-label-halo-width') as HTMLElement;

const propLabelBg = document.getElementById('prop-label-bg') as HTMLInputElement;
const groupLabelBgDetails = document.getElementById('group-label-bg-details') as HTMLElement;
const propLabelBgColor = document.getElementById('prop-label-bg-color') as HTMLInputElement;
const valLabelBgHex = document.getElementById('val-label-bg-hex') as HTMLElement;
const propLabelPadding = document.getElementById('prop-label-padding') as HTMLInputElement;
const propLabelBgOpacity = document.getElementById('prop-label-bg-opacity') as HTMLInputElement;
const valLabelBgOpacity = document.getElementById('val-label-bg-opacity') as HTMLElement;

const propLabelStroke = document.getElementById('prop-label-stroke') as HTMLInputElement;
const groupLabelStrokeDetails = document.getElementById('group-label-stroke-details') as HTMLElement;
const propLabelStrokeColor = document.getElementById('prop-label-stroke-color') as HTMLInputElement;
const valLabelStrokeHex = document.getElementById('val-label-stroke-hex') as HTMLElement;
const propLabelStrokeWidth = document.getElementById('prop-label-stroke-width') as HTMLInputElement;
const propLabelStrokeOpacity = document.getElementById('prop-label-stroke-opacity') as HTMLInputElement;
const valLabelStrokeOpacity = document.getElementById('val-label-stroke-opacity') as HTMLElement;

const btnDeleteFeature = document.getElementById('btn-delete-feature') as HTMLButtonElement;

const observedFeatures = new WeakSet<Feature<Geometry>>();

function attachGeometryListener(feat: Feature<Geometry>): void {
  if (observedFeatures.has(feat)) return;
  observedFeatures.add(feat);
  feat.on('change', () => {
    if (projectionSyncInProgress) return;
    if (selectedFeature === feat && !history.restoring) {
      refreshGeometrySection(feat);
    }
    if (!history.restoring) {
      printLayout?.notifyFeaturesChanged();
    }
  });
}

function setSelection(feats: Feature<Geometry>[]): void {
  cancelPendingCopyStyle();
  const deduped: Feature<Geometry>[] = [];
  for (const f of feats) {
    if (!deduped.includes(f) && f.get('visible') !== false) deduped.push(f);
  }
  selectedFeatures = deduped;
  selectedFeature = deduped.length > 0 ? deduped[deduped.length - 1] : null;
  transformGizmo.resetGroupRotation();
  vectorLayer.changed();
  transformGizmo.refresh();
  syncGizmoDebugDataset();

  if (selectedFeature) {
    populatePropertiesPanel(selectedFeature);
    syncRightDock('properties');
  } else {
    syncRightDock('layout');
  }

  renderLayersList();
  updateStatusBar();
}

function setSelectedFeature(feat: Feature<Geometry> | null): void {
  setSelection(feat ? [feat] : []);
}

/** Ajoute ou retire une entité de la sélection multiple (Ctrl/Cmd/Maj + clic). */
function toggleSelectedFeature(feat: Feature<Geometry>): void {
  if (isFeatureSelected(feat)) {
    setSelection(selectedFeatures.filter((f) => f !== feat));
  } else {
    setSelection([...selectedFeatures, feat]);
  }
}

btnCloseProperties?.addEventListener('click', () => {
  setSelectedFeature(null);
});

function refreshGeometrySection(feat: Feature<Geometry>): void {
  const summary = computeGeometrySummary(feat, sourceProjection);
  geomMetricsEl.innerHTML = '';
  geomMetricsEl.hidden = summary.metrics.length === 0;

  for (const m of summary.metrics) {
    const card = document.createElement('div');
    card.className = 'sig-metric-card';
    card.innerHTML = `<span class="sig-metric-card__label">${m.label}</span><span class="sig-metric-card__value">${m.value}</span>`;
    geomMetricsEl.appendChild(card);
  }

  const isPoint = summary.type === 'Point';
  const isCircle = summary.type === 'Circle';

  geomPointFields.hidden = !isPoint;
  geomCircleFields.hidden = !isCircle;
  if (btnQuickModify) {
    btnQuickModify.hidden = summary.isFreeLabel || isPoint;
  }

  if (isPoint && summary.pointLonLat) {
    const [lon, lat] = summary.pointLonLat;
    if (document.activeElement !== propPointLat) {
      propPointLat.value = lat.toFixed(5);
    }
    if (document.activeElement !== propPointLon) {
      propPointLon.value = lon.toFixed(5);
    }
  }

  if (isCircle && summary.circleRadiusMeters !== undefined) {
    if (document.activeElement !== propCircleRadius) {
      propCircleRadius.value = String(summary.circleRadiusMeters);
    }
  }

  if (geomRotationField) {
    geomRotationField.hidden = isCircle && !feat.get('labelText');
    const rot = normalizeAngleDegrees(Number(feat.get('rotation') ?? 0));
    if (document.activeElement !== propRotation) {
      propRotation.value = String(rot);
    }
    if (document.activeElement !== propRotationRange) {
      propRotationRange.value = String(Math.round(rot));
    }
  }
}

function populatePropertiesPanel(feat: Feature<Geometry>): void {
  const props = extractStyleProps(feat);
  const geomType = feat.getGeometry()?.getType();
  const typeLabel = getGeometryLabelFr(geomType, props.isFreeLabel);
  const iconCls = getGeometryIconClass(geomType, props.isFreeLabel);

  propGeomIcon.className = `${iconCls} ui-icon--sm`;
  propGeomBadge.textContent = typeLabel;
  propNameInput.value = props.name || typeLabel;

  refreshGeometrySection(feat);

  if (blockStyle) {
    blockStyle.hidden = props.isFreeLabel;
  }

  const isPoint = geomType === 'Point';
  const isLine = geomType === 'LineString';

  groupPointRadius.hidden = !isPoint;
  fieldDash.hidden = isPoint;
  groupFill.hidden = isLine;
  strokeSectionLabel.textContent = isPoint
    ? 'Contour du point'
    : isLine
      ? 'Trait de ligne'
      : 'Contour';

  propPointRadius.value = String(props.pointRadius);
  valPointRadius.textContent = `${props.pointRadius} px`;

  propColor.value = props.color;
  valColorHex.textContent = props.color.toUpperCase();
  propDash.value = props.dash;
  propWeight.value = String(props.weight);
  valWeight.textContent = `${props.weight} px`;
  propOpacity.value = String(props.opacity);
  valOpacity.textContent = `${props.opacity} %`;

  propFillColor.value = props.fillColor;
  valFillColorHex.textContent = props.fillColor.toUpperCase();
  propFillOpacity.value = String(props.fillOpacity);
  valFillOpacity.textContent = `${props.fillOpacity} %`;

  propLabelText.value = props.labelText;
  propLabelFont.value = props.labelFont;
  propLabelSize.value = String(props.labelSize);
  btnLabelBold.setAttribute('aria-pressed', String(props.labelBold));
  btnLabelItalic.setAttribute('aria-pressed', String(props.labelItalic));
  propLabelColor.value = props.labelColor;
  valLabelColorHex.textContent = props.labelColor.toUpperCase();

  if (propLabelAnchor) propLabelAnchor.value = props.labelAnchor;
  if (propLabelOffsetX) propLabelOffsetX.value = String(props.labelOffsetX);
  if (propLabelOffsetY) propLabelOffsetY.value = String(props.labelOffsetY);

  propLabelHaloColor.value = props.labelHaloColor;
  valLabelHaloHex.textContent = props.labelHaloColor.toUpperCase();
  propLabelHaloWidth.value = String(props.labelHaloWidth);
  valLabelHaloWidth.textContent = `${props.labelHaloWidth} px`;

  propLabelBg.checked = props.labelBg;
  groupLabelBgDetails.hidden = !props.labelBg;
  propLabelBgColor.value = props.labelBgColor;
  valLabelBgHex.textContent = props.labelBgColor.toUpperCase();
  propLabelPadding.value = String(props.labelPadding);
  propLabelBgOpacity.value = String(props.labelBgOpacity);
  valLabelBgOpacity.textContent = `${props.labelBgOpacity} %`;

  propLabelStroke.checked = props.labelStroke;
  groupLabelStrokeDetails.hidden = !props.labelStroke;
  propLabelStrokeColor.value = props.labelStrokeColor;
  valLabelStrokeHex.textContent = props.labelStrokeColor.toUpperCase();
  propLabelStrokeWidth.value = String(props.labelStrokeWidth);
  propLabelStrokeOpacity.value = String(props.labelStrokeOpacity);
  valLabelStrokeOpacity.textContent = `${props.labelStrokeOpacity} %`;
}

let textCommitTimer: number | null = null;
function flushPendingHistoryCommit(): void {
  if (textCommitTimer !== null) {
    window.clearTimeout(textCommitTimer);
    textCommitTimer = null;
    history.commit();
  }
}

function scheduleHistoryCommit(delayMs = 450): void {
  if (textCommitTimer !== null) {
    window.clearTimeout(textCommitTimer);
  }
  textCommitTimer = window.setTimeout(() => {
    textCommitTimer = null;
    history.commit();
  }, delayMs);
}

function updateSelectedProp<K extends keyof FeatureStyleProps>(
  key: K,
  value: FeatureStyleProps[K],
  commitImmediately = false,
): void {
  if (selectedFeature) {
    selectedFeature.set(key, value);
    vectorLayer.changed();
  }
  if (
    key !== 'name' &&
    key !== 'visible' &&
    key !== 'zIndex' &&
    key !== 'rotation' &&
    key !== 'isFreeLabel' &&
    key !== 'labelText' &&
    key !== 'labelAnchor' &&
    key !== 'labelOffsetX' &&
    key !== 'labelOffsetY'
  ) {
    defaultCreationStyle[key] = value;
  }
  printLayout?.notifyFeaturesChanged();
  if (commitImmediately) {
    history.commit();
  }
}

propNameInput?.addEventListener('input', () => {
  if (!selectedFeature) return;
  selectedFeature.set('name', propNameInput.value);
  vectorLayer.changed();
  renderLayersList();
  updateStatusBar();
  scheduleHistoryCommit();
});

function handlePointCoordInput(): void {
  if (!selectedFeature) return;
  const lat = parseFloat(propPointLat.value);
  const lon = parseFloat(propPointLon.value);
  if (updatePointLonLat(selectedFeature, lon, lat, sourceProjection)) {
    vectorLayer.changed();
    transformGizmo.refresh();
    syncGizmoDebugDataset();
    refreshGeometrySection(selectedFeature);
    renderLayersList();
  }
}
propPointLat?.addEventListener('input', handlePointCoordInput);
propPointLon?.addEventListener('input', handlePointCoordInput);
propPointLat?.addEventListener('change', () => history.commit());
propPointLon?.addEventListener('change', () => history.commit());

propCircleRadius?.addEventListener('input', () => {
  if (!selectedFeature) return;
  const g = selectedFeature.getGeometry();
  const radius = parseFloat(propCircleRadius.value);
  if (g instanceof Circle && Number.isFinite(radius) && radius > 0) {
    setCircleGeodesicRadiusMeters(g, radius, sourceProjection);
    vectorLayer.changed();
    transformGizmo.refresh();
    syncGizmoDebugDataset();
    refreshGeometrySection(selectedFeature);
    renderLayersList();
  }
});
propCircleRadius?.addEventListener('change', () => history.commit());

function applyRotationFromInput(rawDeg: number, commitNow: boolean): void {
  if (!selectedFeature || !Number.isFinite(rawDeg)) return;
  setFeatureRotationDegrees(selectedFeature, rawDeg);
  const norm = normalizeAngleDegrees(rawDeg);
  if (document.activeElement !== propRotation) {
    propRotation.value = String(norm);
  }
  if (document.activeElement !== propRotationRange) {
    propRotationRange.value = String(Math.round(norm));
  }
  vectorLayer.changed();
  transformGizmo.refresh();
  syncGizmoDebugDataset();
  printLayout?.notifyFeaturesChanged();
  if (commitNow) {
    history.commit();
  }
}

propRotation?.addEventListener('input', () => {
  const deg = parseFloat(propRotation.value);
  if (Number.isFinite(deg)) {
    applyRotationFromInput(deg, false);
  }
});
propRotation?.addEventListener('change', () => history.commit());

propRotationRange?.addEventListener('input', () => {
  const deg = parseFloat(propRotationRange.value);
  if (Number.isFinite(deg)) {
    applyRotationFromInput(deg, false);
  }
});
propRotationRange?.addEventListener('change', () => history.commit());

btnResetRotation?.addEventListener('click', () => {
  applyRotationFromInput(0, true);
});

propPointRadius?.addEventListener('input', () => {
  const v = parseFloat(propPointRadius.value);
  valPointRadius.textContent = `${v} px`;
  updateSelectedProp('pointRadius', v);
});
propPointRadius?.addEventListener('change', () => history.commit());

propColor?.addEventListener('input', () => {
  valColorHex.textContent = propColor.value.toUpperCase();
  updateSelectedProp('color', propColor.value);
  renderLayersList();
});
propColor?.addEventListener('change', () => history.commit());

propDash?.addEventListener('change', () => {
  updateSelectedProp('dash', propDash.value as DashStyle, true);
});

propWeight?.addEventListener('input', () => {
  const v = parseFloat(propWeight.value);
  valWeight.textContent = `${v} px`;
  updateSelectedProp('weight', v);
});
propWeight?.addEventListener('change', () => history.commit());

propOpacity?.addEventListener('input', () => {
  const v = parseInt(propOpacity.value, 10);
  valOpacity.textContent = `${v} %`;
  updateSelectedProp('opacity', v);
});
propOpacity?.addEventListener('change', () => history.commit());

propFillColor?.addEventListener('input', () => {
  valFillColorHex.textContent = propFillColor.value.toUpperCase();
  updateSelectedProp('fillColor', propFillColor.value);
  renderLayersList();
});
propFillColor?.addEventListener('change', () => history.commit());

propFillOpacity?.addEventListener('input', () => {
  const v = parseInt(propFillOpacity.value, 10);
  valFillOpacity.textContent = `${v} %`;
  updateSelectedProp('fillOpacity', v);
});
propFillOpacity?.addEventListener('change', () => history.commit());

propLabelText?.addEventListener('input', () => {
  updateSelectedProp('labelText', propLabelText.value);
  if (selectedFeature) {
    refreshGeometrySection(selectedFeature);
  }
  renderLayersList();
  scheduleHistoryCommit();
});

propLabelFont?.addEventListener('change', () => {
  updateSelectedProp('labelFont', propLabelFont.value as LabelFont, true);
});

propLabelSize?.addEventListener('input', () => {
  const v = Math.max(8, Math.min(72, parseInt(propLabelSize.value, 10) || 14));
  updateSelectedProp('labelSize', v);
  scheduleHistoryCommit();
});

btnLabelBold?.addEventListener('click', () => {
  const next = btnLabelBold.getAttribute('aria-pressed') !== 'true';
  btnLabelBold.setAttribute('aria-pressed', String(next));
  updateSelectedProp('labelBold', next, true);
});

btnLabelItalic?.addEventListener('click', () => {
  const next = btnLabelItalic.getAttribute('aria-pressed') !== 'true';
  btnLabelItalic.setAttribute('aria-pressed', String(next));
  updateSelectedProp('labelItalic', next, true);
});

propLabelColor?.addEventListener('input', () => {
  valLabelColorHex.textContent = propLabelColor.value.toUpperCase();
  updateSelectedProp('labelColor', propLabelColor.value);
  renderLayersList();
});
propLabelColor?.addEventListener('change', () => history.commit());

propLabelAnchor?.addEventListener('change', () => {
  updateSelectedProp('labelAnchor', propLabelAnchor.value as LabelAnchor, true);
});

propLabelOffsetX?.addEventListener('input', () => {
  const v = Math.max(-150, Math.min(150, parseInt(propLabelOffsetX.value, 10) || 0));
  updateSelectedProp('labelOffsetX', v);
  scheduleHistoryCommit();
});

propLabelOffsetY?.addEventListener('input', () => {
  const v = Math.max(-150, Math.min(150, parseInt(propLabelOffsetY.value, 10) || 0));
  updateSelectedProp('labelOffsetY', v);
  scheduleHistoryCommit();
});

propLabelHaloColor?.addEventListener('input', () => {
  valLabelHaloHex.textContent = propLabelHaloColor.value.toUpperCase();
  updateSelectedProp('labelHaloColor', propLabelHaloColor.value);
});
propLabelHaloColor?.addEventListener('change', () => history.commit());

propLabelHaloWidth?.addEventListener('input', () => {
  const v = parseFloat(propLabelHaloWidth.value);
  valLabelHaloWidth.textContent = `${v} px`;
  updateSelectedProp('labelHaloWidth', v);
});
propLabelHaloWidth?.addEventListener('change', () => history.commit());

propLabelBg?.addEventListener('change', () => {
  groupLabelBgDetails.hidden = !propLabelBg.checked;
  updateSelectedProp('labelBg', propLabelBg.checked, true);
});

propLabelBgColor?.addEventListener('input', () => {
  valLabelBgHex.textContent = propLabelBgColor.value.toUpperCase();
  updateSelectedProp('labelBgColor', propLabelBgColor.value);
});
propLabelBgColor?.addEventListener('change', () => history.commit());

propLabelPadding?.addEventListener('input', () => {
  const v = Math.max(0, Math.min(24, parseInt(propLabelPadding.value, 10) || 0));
  updateSelectedProp('labelPadding', v);
  scheduleHistoryCommit();
});

propLabelBgOpacity?.addEventListener('input', () => {
  const v = parseInt(propLabelBgOpacity.value, 10);
  valLabelBgOpacity.textContent = `${v} %`;
  updateSelectedProp('labelBgOpacity', v);
});
propLabelBgOpacity?.addEventListener('change', () => history.commit());

propLabelStroke?.addEventListener('change', () => {
  groupLabelStrokeDetails.hidden = !propLabelStroke.checked;
  updateSelectedProp('labelStroke', propLabelStroke.checked, true);
});

propLabelStrokeColor?.addEventListener('input', () => {
  valLabelStrokeHex.textContent = propLabelStrokeColor.value.toUpperCase();
  updateSelectedProp('labelStrokeColor', propLabelStrokeColor.value);
});
propLabelStrokeColor?.addEventListener('change', () => history.commit());

propLabelStrokeWidth?.addEventListener('input', () => {
  const v = Math.max(1, Math.min(10, parseInt(propLabelStrokeWidth.value, 10) || 1));
  updateSelectedProp('labelStrokeWidth', v);
  scheduleHistoryCommit();
});

propLabelStrokeOpacity?.addEventListener('input', () => {
  const v = parseInt(propLabelStrokeOpacity.value, 10);
  valLabelStrokeOpacity.textContent = `${v} %`;
  updateSelectedProp('labelStrokeOpacity', v);
});
propLabelStrokeOpacity?.addEventListener('change', () => history.commit());

btnCopyStyle?.addEventListener('click', () => {
  if (!selectedFeature) return;
  if (pendingCopiedStyle !== null) {
    cancelPendingCopyStyle();
    return;
  }
  if (activeTool !== 'select' && activeTool !== 'pan') {
    setActiveTool('select');
  }
  pendingCopiedStyle = extractVisualStyleForCopy(selectedFeature);
  syncCopyStyleButtonUI();
});

btnDeleteFeature?.addEventListener('click', () => {
  if (selectedFeature) {
    deleteFeature(selectedFeature);
  }
});

// ============================================================================
// 8. BARRE D'ÉTAT EN BAS DE CARTE & COORDONNÉES DU CURSEUR
// ============================================================================
const statusToolIcon = document.getElementById('status-tool-icon') as HTMLElement;
const statusToolName = document.getElementById('status-tool-name') as HTMLElement;
const statusSnapPill = document.getElementById('status-snap-pill') as HTMLElement;
const statusLayoutPill = document.getElementById('status-layout-pill') as HTMLElement;
const statusLayoutPillText = document.getElementById('status-layout-pill-text') as HTMLElement;
const statusHelp = document.getElementById('status-help') as HTMLElement;
const statusCoordsBtn = document.getElementById('status-coords') as HTMLButtonElement;

let coordFormat: CoordFormat = 'wgs84';
let lastCursorCoord: number[] | null = null;

function getContextualHelpText(): string {
  if (printLayout?.isPickingLoupe) {
    return 'Cliquez à l’intérieur de la feuille pour cibler l’extrait 5 × 5 cm de la loupe 1:1';
  }
  if (pendingCopiedStyle !== null) {
    return 'Cliquez sur une ou plusieurs entités cibles pour leur appliquer ce style (clic dans le vide ou Échap pour quitter)';
  }
  switch (activeTool) {
    case 'pan':
      return 'Navigation libre (glisser pour déplacer, molette pour zoomer) • Outil Sélection (V) pour éditer les entités';
    case 'select': {
      if (selectedFeatures.length > 1) {
        return `${selectedFeatures.length} entités sélectionnées — glissez pour déplacer le groupe, utilisez ↻ pour le pivoter (Ctrl/Cmd ou Maj+clic pour ajuster la sélection)`;
      }
      if (selectedFeature) {
        const name = selectedFeature.get('name') || 'Entité';
        return `« ${name} » — glissez l’entité pour déplacer, un sommet ou « + » pour éditer (Alt+clic supprime), ↻ pour pivoter`;
      }
      return 'Cliquez sur une entité pour la sélectionner, ouvrez ses propriétés et éditez ses sommets / position (Ctrl/Cmd ou Maj+clic pour sélection multiple)';
    }
    case 'point':
      return 'Cliquez sur la carte pour placer un point (retour automatique à la Main)';
    case 'line':
      return 'Cliquez pour placer les sommets, double-cliquez pour valider la ligne (distance dynamique m / km)';
    case 'polygon':
      return 'Cliquez pour placer les sommets, double-cliquez ou fermez sur le 1er sommet (surface m² / ha / km²)';
    case 'circle':
      return 'Cliquez pour fixer le centre, déplacez puis cliquez pour valider le rayon';
    case 'label':
      return 'Cliquez sur la carte pour placer une étiquette libre autonome';
    case 'eraser':
      return 'Cliquez sur une entité pour la supprimer immédiatement (Ctrl+Z pour annuler)';
  }
}

function updateStatusBar(): void {
  const meta = TOOL_META[activeTool];
  if (statusToolIcon) {
    statusToolIcon.className = meta.icon;
  }
  if (statusToolName) {
    statusToolName.textContent = meta.label;
  }
  if (statusSnapPill) {
    statusSnapPill.hidden = !snapEnabled;
  }
  if (statusLayoutPill) {
    const layoutOn = Boolean(printLayout?.isActive);
    statusLayoutPill.hidden = !layoutOn;
    if (layoutOn && statusLayoutPillText) {
      statusLayoutPillText.textContent = printLayout?.isExtentLocked
        ? 'Emprise fixée'
        : 'Mise en page';
    }
  }
  if (statusHelp) {
    statusHelp.textContent = getContextualHelpText();
  }
}

map.on('pointermove', (evt) => {
  lastPointerPixel = [evt.pixel[0], evt.pixel[1]];
  if (drawInteraction && !measureTooltipEl.hidden) {
    const vpRect = mapEl.getBoundingClientRect();
    measureTooltipEl.style.left = `${Math.max(8, Math.min(vpRect.width - 120, evt.pixel[0]))}px`;
    measureTooltipEl.style.top = `${Math.max(32, Math.min(vpRect.height - 12, evt.pixel[1]))}px`;
  }
  if (evt.dragging) return;
  lastCursorCoord = evt.coordinate;
  if (statusCoordsBtn) {
    statusCoordsBtn.textContent = formatCursorCoordinates(
      evt.coordinate,
      coordFormat,
      map.getView().getProjection().getCode(),
    );
  }
});

statusCoordsBtn?.addEventListener('click', () => {
  const order: CoordFormat[] = ['wgs84', 'dms', 'mgrs'];
  const nextIdx = (order.indexOf(coordFormat) + 1) % order.length;
  coordFormat = order[nextIdx];
  const center = lastCursorCoord ?? map.getView().getCenter();
  if (center && statusCoordsBtn) {
    statusCoordsBtn.textContent = formatCursorCoordinates(
      center,
      coordFormat,
      map.getView().getProjection().getCode(),
    );
  }
});

const initialCenter = map.getView().getCenter();
if (initialCenter && statusCoordsBtn) {
  statusCoordsBtn.textContent = formatCursorCoordinates(
    initialCenter,
    coordFormat,
    map.getView().getProjection().getCode(),
  );
}

// ============================================================================
// 9. RACCOURCIS CLAVIER GLOBAUX (H, V, P, L, G, C, T, E, S, ?, ÉCHAP, CTRL+Z/Y)
// ============================================================================
function isTypingInField(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  );
}

window.addEventListener('keydown', (e) => {
  if (modalShortcuts?.open) {
    if (e.key === 'Escape') {
      modalShortcuts.close();
    }
    return;
  }

  const typing = isTypingInField(e.target);

  if (!typing && (e.ctrlKey || e.metaKey)) {
    const k = e.key.toLowerCase();
    if (k === 'z' && !e.shiftKey) {
      e.preventDefault();
      performUndo();
      return;
    }
    if (k === 'y' || (k === 'z' && e.shiftKey)) {
      e.preventDefault();
      performRedo();
      return;
    }
  }

  if (e.key === 'Escape') {
    if (pendingCopiedStyle !== null) {
      e.preventDefault();
      cancelPendingCopyStyle();
      return;
    }
    if (!typing) {
      e.preventDefault();
      if (drawInteraction) {
        drawInteraction.abortDrawing();
        hideMeasureTooltip();
        setActiveTool('pan');
      } else if (!overlapMenu.hidden) {
        hideOverlapMenu();
      } else if (activeTool !== 'pan') {
        setActiveTool('pan');
      } else if (selectedFeature) {
        setSelectedFeature(null);
      }
      return;
    }
  }

  if (typing || e.ctrlKey || e.metaKey || e.altKey) return;

  if (e.key === '?') {
    e.preventDefault();
    modalShortcuts?.showModal();
    return;
  }

  const key = e.key.toLowerCase();

  switch (key) {
    case 'h':
      e.preventDefault();
      setActiveTool('pan');
      break;
    case 'v':
      e.preventDefault();
      setActiveTool('select');
      break;
    case 'p':
      e.preventDefault();
      setActiveTool('point');
      break;
    case 'l':
      e.preventDefault();
      setActiveTool('line');
      break;
    case 'g':
      e.preventDefault();
      setActiveTool('polygon');
      break;
    case 'c':
      e.preventDefault();
      setActiveTool('circle');
      break;
    case 't':
      e.preventDefault();
      setActiveTool('label');
      break;
    case 'e':
      e.preventDefault();
      setActiveTool('eraser');
      break;
    case 's':
      e.preventDefault();
      toggleSnap();
      break;
    case 'delete':
    case 'backspace':
      if (selectedFeature) {
        e.preventDefault();
        deleteFeature(selectedFeature);
      }
      break;
  }
});

printLayout = new PrintLayoutController(map, vectorSource, {
  onModeChange: (active) => {
    syncRightDock(active ? 'layout' : 'properties');
  },
  onStatusUpdate: () => {
    updateStatusBar();
  },
  onDeclutterChange: (declutter) => {
    setMainVectorDeclutter(declutter);
  },
  onFeatureScaleChange: (scale) => {
    previewFeatureScale = scale;
    vectorLayer.changed();
  },
});

isInitialized = true;
renderLayersList();
setActiveTool('pan');
