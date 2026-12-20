import './style.css';

import Map from 'ol/Map.js';
import View from 'ol/View.js';
import ScaleLine from 'ol/control/ScaleLine.js';
import { defaults as defaultControls } from 'ol/control/defaults.js';
import MouseWheelZoom from 'ol/interaction/MouseWheelZoom.js';
import { defaults as defaultInteractions } from 'ol/interaction/defaults.js';
import { fromLonLat, getPointResolution, toLonLat } from 'ol/proj.js';

import type { CoordFormat } from './types.ts';
import { createMainDtm50Basemap, refreshDtm50Basemap, scaleFromGroundResolution } from './map/basemaps.ts';
import { formatCursorCoordinates } from './map/geometry-utils.ts';
import { loadMarginFonts } from './layout/margin-fonts.ts';
import { PrintLayoutController } from './layout/print-layout-controller.ts';

// Cache local des tuiles PMTiles du site (public/sw.js) : une zone déjà vue se rouvre sans
// nouveau téléchargement. En production seulement (le serveur de développement recharge tout).
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch((err) => {
    console.info('[SIG-Graticule] cache local des tuiles indisponible :', err);
  });
}

// ============================================================================
// 1. THÈME CLAIR / SOMBRE & AIDE
// ============================================================================
const btnThemeToggle = document.getElementById('btn-theme-toggle') as HTMLButtonElement | null;
const btnHelp = document.getElementById('btn-shortcuts-modal') as HTMLButtonElement | null;
const btnProductStatus = document.getElementById('btn-product-status') as HTMLButtonElement | null;
const btnCloseHelp = document.getElementById('btn-close-shortcuts-modal') as HTMLButtonElement | null;
const modalHelp = document.getElementById('modal-shortcuts') as HTMLDialogElement | null;

let printLayout: PrintLayoutController | null = null;

function getCurrentTheme(): 'light' | 'dark' {
  return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
}

function applyTheme(theme: 'light' | 'dark'): void {
  document.documentElement.setAttribute('data-theme', theme);
  try {
    localStorage.setItem('sig-carto-theme', theme);
  } catch {
    // Stockage indisponible : le thème n'est pas mémorisé.
  }
  if (btnThemeToggle) {
    const dark = theme === 'dark';
    btnThemeToggle.classList.toggle('ui-icon-sun-line', dark);
    btnThemeToggle.classList.toggle('ui-icon-moon-line', !dark);
    btnThemeToggle.textContent = dark ? 'Thème clair' : 'Thème sombre';
    btnThemeToggle.title = dark ? 'Passer au thème clair' : 'Passer au thème sombre';
  }
}

applyTheme(getCurrentTheme());
btnThemeToggle?.addEventListener('click', () => applyTheme(getCurrentTheme() === 'light' ? 'dark' : 'light'));

const syncHelpState = (): void => btnHelp?.setAttribute('aria-expanded', String(modalHelp?.open ?? false));
btnHelp?.addEventListener('click', () => {
  if (modalHelp && !modalHelp.open) {
    modalHelp.showModal();
    syncHelpState();
  }
});
// Badge « Non certifié » : ouvre l'aide, qui détaille le statut du produit.
btnProductStatus?.addEventListener('click', () => {
  if (modalHelp && !modalHelp.open) {
    modalHelp.showModal();
    syncHelpState();
    document.getElementById('help-product-status')?.scrollIntoView({ block: 'nearest' });
  }
});
btnCloseHelp?.addEventListener('click', () => modalHelp?.close());
modalHelp?.addEventListener('close', syncHelpState);
modalHelp?.addEventListener('click', (e) => {
  if (e.target === modalHelp) modalHelp.close();
});

// ============================================================================
// 2. CARTE : FOND DTM50 SEUL
// ============================================================================
// Échelle de la carte principale (pixel normalisé de 0,28 mm) : la symbologie DTM50 est
// dimensionnée en millimètres papier.
let mainMap: Map | null = null;
// Appelée par la fonction de style pour chaque objet dessiné : `getPointResolution` passe par
// proj4 (quatre reprojections) en projection de feuille, d'où un cache de la dernière valeur
// (même résolution, même centre, même projection).
let scaleMemo = { resolution: NaN, x: NaN, y: NaN, code: '', value: 0 };
function mainScaleDenominator(resolution: number): number {
  const view = mainMap?.getView();
  const center = view?.getCenter();
  if (!view || !center) return scaleFromGroundResolution(resolution * Math.cos((46.5 * Math.PI) / 180));
  const projection = view.getProjection();
  const code = projection.getCode();
  const m = scaleMemo;
  if (m.resolution === resolution && m.x === center[0] && m.y === center[1] && m.code === code) return m.value;
  const value = scaleFromGroundResolution(getPointResolution(projection, resolution, center, 'm'));
  scaleMemo = { resolution, x: center[0], y: center[1], code, value };
  return value;
}
function mainSourceResolutionFactor(): number {
  const view = mainMap?.getView();
  const center = view?.getCenter();
  if (!view || !center || view.getProjection().getCode() === 'EPSG:3857') return 1;
  return Math.cos((toLonLat(center, view.getProjection())[1] * Math.PI) / 180);
}

const dtm50 = createMainDtm50Basemap({
  scaleDenominator: mainScaleDenominator,
  sourceResolutionFactor: mainSourceResolutionFactor,
  viewProjection: () => mainMap?.getView().getProjection(),
});

const map = new Map({
  target: 'map',
  layers: [dtm50],
  // Contrôles par défaut (zoom, attributions IGN) + échelle graphique dans la barre d'état.
  controls: defaultControls({ rotate: false }).extend([
    new ScaleLine({ target: document.getElementById('status-scale-line') ?? undefined, units: 'metric' }),
  ]),
  // Vue toujours orientée nord en haut : la feuille, le carroyage et l'export le supposent.
  interactions: defaultInteractions({
    mouseWheelZoom: false,
    altShiftDragRotate: false,
    pinchRotate: false,
  }).extend([
    // Le pincement d'un trackpad émet un `wheel` avec `ctrlKey` : la condition doit l'accepter.
    new MouseWheelZoom({ onFocusOnly: false, condition: (evt) => evt.type === 'wheel' }),
  ]),
  view: new View({
    center: fromLonLat([2.2137, 46.6033]),
    zoom: 6,
    enableRotation: false,
  }),
});
mainMap = map;

// Écritures en Roboto Condensed (police de l'habillage) : redessin une fois chargée.
void loadMarginFonts().then(() => refreshDtm50Basemap(dtm50));

// Au survol, la carte reprend le focus (sauf saisie en cours) : molette et pincement la ciblent.
const mapEl = map.getTargetElement();
if (mapEl instanceof HTMLElement) {
  const focusMapUnlessEditing = (): void => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && (active.matches('input, textarea, select') || active.isContentEditable)) return;
    mapEl.focus({ preventScroll: true });
  };
  mapEl.addEventListener('pointerenter', focusMapUnlessEditing);
  mapEl.addEventListener(
    'wheel',
    (evt) => {
      focusMapUnlessEditing();
      evt.preventDefault();
    },
    { passive: false },
  );
}

// ============================================================================
// 3. BARRE D'ÉTAT : COORDONNÉES DU CURSEUR & AIDE CONTEXTUELLE
// ============================================================================
const statusHelp = document.getElementById('status-help');
const statusCoords = document.getElementById('status-coords') as HTMLButtonElement | null;
let coordFormat: CoordFormat = 'mgrs';
let lastCursorCoord: number[] | null = null;

function showCoords(coord: number[] | null | undefined): void {
  if (!coord || !statusCoords) return;
  statusCoords.textContent = formatCursorCoordinates(coord, coordFormat, map.getView().getProjection().getCode());
}

function updateStatusBar(): void {
  if (!statusHelp || !printLayout) return;
  statusHelp.textContent = printLayout.isPickingLoupe
    ? 'Cliquez dans la feuille pour cibler l’extrait 5 × 5 cm de la loupe 1:1'
    : printLayout.isExtentLocked
    ? 'Feuille fixée : naviguez librement pour vérifier la carte, puis exportez en PDF'
    : 'Déplacez la carte : la feuille DTM qui contient le centre se cale automatiquement';
}

map.on('pointermove', (evt) => {
  if (evt.dragging) return;
  lastCursorCoord = evt.coordinate;
  showCoords(evt.coordinate);
});

statusCoords?.addEventListener('click', () => {
  const order: CoordFormat[] = ['mgrs', 'wgs84', 'dms'];
  coordFormat = order[(order.indexOf(coordFormat) + 1) % order.length];
  showCoords(lastCursorCoord ?? map.getView().getCenter());
});
showCoords(map.getView().getCenter());

map.on('singleclick', (evt) => {
  if (printLayout?.handleMapClickForLoupePick(evt.coordinate)) updateStatusBar();
});

// ============================================================================
// 4. FEUILLE MILITAIRE (toujours active) & RACCOURCIS
// ============================================================================
printLayout = new PrintLayoutController(map, { onStatusUpdate: updateStatusBar });
printLayout.start();
updateStatusBar();

window.addEventListener('keydown', (e) => {
  if (modalHelp?.open) {
    if (e.key === 'Escape') modalHelp.close();
    return;
  }
  const t = e.target;
  const typing =
    t instanceof HTMLElement && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
  if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
  switch (e.key) {
    case '?':
      e.preventDefault();
      modalHelp?.showModal();
      break;
    case 'Escape':
      if (printLayout?.isPickingLoupe) {
        e.preventDefault();
        printLayout.cancelLoupePick();
        updateStatusBar();
      }
      break;
    case 'f':
    case 'F':
      e.preventDefault();
      printLayout?.fitMapToSheet();
      break;
    case 'l':
    case 'L':
      e.preventDefault();
      printLayout?.toggleExtentLocked();
      break;
  }
});
