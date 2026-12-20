export type CoordFormat = 'wgs84' | 'dms' | 'mgrs';

export type LabelFont = 'Inter' | 'Arial' | 'Courier New' | 'Georgia';

// ============================================================================
// Feuille topographique militaire DTM50 / DTM100
// ============================================================================

export type PaperFormat = 'A4' | 'A3' | 'A2' | 'A1' | 'A0';

export type PaperOrientation = 'landscape' | 'portrait';

export type GridType = 'mgrs' | 'utm' | 'wgs84';

/** Échelles de la série : DTM50 (1:50 000) et DTM100 (1:100 000), coupure DTM. */
export type MapScale = 50000 | 100000;

/**
 * Géométrie de feuille transmise aux calculs papier : dimensions du cadre utile imposées par la
 * coupure DTM (le format papier en découle). Sans cadre (calcul en cours), feuille A3 paysage.
 */
export interface SheetGeometry {
  frameMm?: { w: number; h: number } | null;
  /** Hauteur du papier (mm) au lieu du format préféré, pour un habillage bilingue (AC annexe B.2). */
  paperHeightMm?: number;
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
  /** Objectifs routiers et ferroviaires en bord de cadre (AC § 3.9). */
  objectives: boolean;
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

export type PdfRasterEncoding = 'palette' | 'png' | 'jpeg' | 'vector';

export interface PrintLayoutConfig {
  /** Repli de calcul tant que la coupure DTM n'est pas connue. */
  format: PaperFormat;
  orientation: PaperOrientation;
  scaleDenominator: MapScale;
  /** Résolution (DPI) du rendu raster de l'export PDF (150/200/300). */
  dpi: PdfExportDpi;
  /**
   * Encodage du fond de carte du PDF : palette de 256 couleurs (PNG indexé, net et léger, par
   * défaut), PNG sans perte (fichier lourd), JPEG, ou vectoriel (expérimental : traits, aplats
   * et écritures en objets PDF, indépendants de la résolution).
   */
  rasterEncoding: PdfRasterEncoding;
  extentLocked: boolean;
  lockedCenter3857: [number, number] | null;

  // Quadrillage kilométrique UTM / MGRS (catalogue DTM50 § 3.3.1.5.2 : noir, plein)
  gridType: GridType;
  gridStep: GridStepChoice;
  gridColor: string;
  gridOpacity: number;
  gridLineStyle: GridLineStyle;
  gridHaloEnabled: boolean;
  gridLabelsEnabled: boolean;
  gridFont: LabelFont;
  gridLabelSize: number;

  // Bandeau et mentions
  mapIssuer: string;
  mapTitle: string;
  mapCredits: string;
  milCountry: string;
  /** Numéro de la feuille DTM (calculé d'après la coupure). */
  milSheetNumber: string;
  milSeries: string;
  milEdition: string;
  /** NATO Stock Number (13 chiffres), facultatif : code-barres et « NSN … » (AC § 3.1.5.1). */
  milNsn: string;
  /** Langues de l'habillage : anglais seul, anglais + français (arrangement B), français seul (non conforme). */
  milLanguage: 'en' | 'en-fr' | 'fr';
  /** Traductions françaises en italique (écart à l'AC annexe A, qui les prévoit en romain). */
  milTranslatedItalic: boolean;
  milClassification: string;
  /** Équidistance des courbes de niveau en mètres (0 = non renseignée). */
  milContourInterval: number;
  milVerticalDatum: string;
  milInfoDate: string;
  /** Numéros des 8 feuilles adjacentes : NO, N, NE, O, E, SO, S, SE (calculés). */
  milAdjoining: string[];
  milNotes: string;
  milBlocks: MilitaryMarginBlocks;
  /** Origine de la série : coin sud-ouest de la feuille 1:100 000 « 1010 ». */
  milDtmOriginLon: number;
  milDtmOriginLat: number;

  // Loupe 1:1 (extrait réel 5 cm x 5 cm du PDF final)
  loupeEnabled: boolean;
  loupeNormalizedOffset: [number, number]; // [-0.5..0.5, -0.5..0.5] dans la feuille
}
