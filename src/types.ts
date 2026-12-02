import type { Geometry } from 'ol/geom.js';

export type ToolId =
  | 'pan'
  | 'select'
  | 'point'
  | 'line'
  | 'polygon'
  | 'circle'
  | 'label'
  | 'eraser';

export type BasemapId = 'osm' | 'ign-plan' | 'ign-ortho';

export type DashStyle = 'solid' | 'dash' | 'dot';

export type LabelFont = 'Inter' | 'Arial' | 'Courier New' | 'Georgia';

export type LabelAnchor = 'center' | 'top' | 'bottom' | 'left' | 'right';

export type CoordFormat = 'wgs84' | 'dms' | 'mgrs';

export interface FeatureStyleProps {
  name: string;
  visible: boolean;
  zIndex: number;
  rotation: number; // degrés sens horaire
  isFreeLabel: boolean;
  // Stroke / line / contour
  color: string;
  opacity: number; // 0..100
  weight: number; // px
  dash: DashStyle;
  // Fill (polygons, circles, points)
  fillColor: string;
  fillOpacity: number; // 0..100
  // Point specific
  pointRadius: number; // px
  // Label & Halo
  labelText: string;
  labelFont: LabelFont;
  labelSize: number; // px
  labelBold: boolean;
  labelItalic: boolean;
  labelColor: string;
  labelHaloColor: string;
  labelHaloWidth: number; // px (0..12)
  labelAnchor: LabelAnchor;
  labelOffsetX: number; // px (-120..120)
  labelOffsetY: number; // px (-120..120)
  labelBg: boolean;
  labelBgColor: string;
  labelBgOpacity: number; // 0..100
  labelPadding: number; // px
  labelStroke: boolean;
  labelStrokeColor: string;
  labelStrokeWidth: number; // px
  labelStrokeOpacity: number; // 0..100
}

export interface FeatureSnapshot {
  id: string;
  geometry: Geometry;
  props: FeatureStyleProps;
}

// ============================================================================
// Section 5 — Mode mise en page cartographique (Print Layout)
// ============================================================================

export type PaperFormat = 'A4' | 'A3' | 'A2' | 'A1' | 'A0';

export type PaperOrientation = 'landscape' | 'portrait';

export type NorthArrowStyle = 'classic' | 'minimal' | 'compass';

export type CornerPosition = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';

export type GridType = 'mgrs' | 'utm' | 'wgs84';

/** Gabarit de feuille : marges ISO homogènes ou habillage de carte topographique militaire. */
export type SheetTemplate = 'standard' | 'military';

/**
 * Géométrie de feuille transmise aux calculs papier : gabarit et, pour une feuille calée sur
 * une coupure MTM, dimensions imposées du cadre utile (le format papier est alors calculé).
 */
export interface SheetGeometry {
  template: SheetTemplate;
  frameMm?: { w: number; h: number } | null;
}

/** Blocs d'habillage hors-cadre de la feuille militaire (activables individuellement). */
export interface MilitaryMarginBlocks {
  graticuleTicks: boolean;
  cornerCoords: boolean;
  legend: boolean;
  scaleBars: boolean;
  geodetic: boolean;
  declination: boolean;
  gridReference: boolean;
  slopeGuide: boolean;
  adjoiningSheets: boolean;
  notes: boolean;
  elevationGuide: boolean;
  boundaries: boolean;
}

export type GridStepChoice =
  | 'auto'
  | '100'
  | '500'
  | '1000'
  | '2000'
  | '5000'
  | '10000'
  | '20000'
  | '50000'
  | '100000';

export type GridLineStyle = 'solid' | 'dash';

/** Résolution d'export PDF sélectionnable (DPI du rendu raster du fond cartographique). */
export type PdfExportDpi = 150 | 200 | 300;

export interface PrintLayoutConfig {
  active: boolean;
  format: PaperFormat;
  orientation: PaperOrientation;
  scaleDenominator: number;
  /** Résolution (DPI) du rendu raster de l'export PDF (150/200/300). */
  dpi: PdfExportDpi;
  /**
   * Niveau de détail du fond raster à l'export :
   * - `scale` : niveau de tuiles adapté à l'échelle (pixel de tuile ≈ 0,28 mm sur le papier, comme
   *   à l'écran) puis agrandi à la résolution d'export : textes et symboles lisibles ;
   * - `max` : niveau le plus fin compatible avec la résolution d'export (DPI) ;
   * - `auto` : `max` pour les orthophotos, `scale` pour les plans.
   */
  basemapDetail: 'auto' | 'scale' | 'max';
  extentLocked: boolean;
  lockedCenter3857: [number, number] | null;

  // Flèche du Nord
  northEnabled: boolean;
  northStyle: NorthArrowStyle;
  northPosition: CornerPosition;
  northSize: number; // unités relatives (28..80)

  // Légende dynamique
  legendEnabled: boolean;
  legendTitle: string;
  legendPosition: CornerPosition;
  legendFilterExtent: boolean;
  /** Ordre personnalisé des entrées, stocké par signature de style. */
  legendOrder: string[];
  /** Signatures de style des entrées volontairement masquées dans la légende. */
  hiddenLegendSignatures: string[];

  // Grille de coordonnées (MGRS / UTM / WGS84)
  gridEnabled: boolean;
  gridType: GridType;
  gridStep: GridStepChoice;
  gridColor: string;
  gridOpacity: number; // 10..100
  gridLineStyle: GridLineStyle;
  gridHaloEnabled: boolean;
  gridLabelsEnabled: boolean;
  gridFont: LabelFont;
  gridLabelSize: number; // px (8..18)

  // Anti-collision des étiquettes d'entités
  labelDeclutter: boolean;

  // Mise à l'échelle réelle des entités en prévisualisation (rendu PDF)
  featureScalePreview: boolean;

  // Cartouche Graticule & métadonnées d'export PDF
  mapIssuer: string;
  mapTitle: string;
  mapCredits: string;

  // Gabarit de feuille militaire (habillage hors-cadre type série AMS/NGA)
  sheetTemplate: SheetTemplate;
  milCountry: string;
  milSheetNumber: string;
  milSeries: string;
  milEdition: string;
  milClassification: string;
  /** Équidistance des courbes de niveau en mètres (0 = non renseignée). */
  milContourInterval: number;
  milVerticalDatum: string;
  milInfoDate: string;
  /** Numéros des 8 feuilles adjacentes : NO, N, NE, O, E, SO, S, SE. */
  milAdjoining: string[];
  milNotes: string;
  milBlocks: MilitaryMarginBlocks;
  /** Calage de la feuille sur la coupure MGCP Topographic Map (MTM) 1:50 000 / 1:100 000. */
  milMtmSnap: boolean;
  /** Origine de la série : coin sud-ouest de la feuille 1:100 000 « 1010 ». */
  milMtmOriginLon: number;
  milMtmOriginLat: number;
  milMtmQuarterStyle: 'arabic' | 'roman';

  // Loupe 1:1 (extrait réel 5 cm x 5 cm du PDF final)
  loupeEnabled: boolean;
  loupeNormalizedOffset: [number, number]; // [-0.5..0.5, -0.5..0.5] dans la feuille
}
