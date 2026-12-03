import type {
  CornerPosition,
  FeatureStyleProps,
  GridLineStyle,
  LabelFont,
  NorthArrowStyle,
  PaperFormat,
  PaperOrientation,
  SheetTemplate,
} from '../types.ts';
import type { MgPrim } from '../layout/military-marginalia.ts';
import type { BorderSide, GridCornerBadge } from '../layout/grid-engine.ts';
import type { CartoucheMeta, LegendEntry } from '../layout/carto-furniture.ts';

export interface PdfRasterBlock {
  jpegBytes: Uint8Array;
  xMm: number;
  yMm: number;
  wMm: number;
  hMm: number;
}

export interface PdfVectorFeature {
  geomType: 'Point' | 'LineString' | 'Polygon' | 'Circle';
  props: FeatureStyleProps;
  /** Coordonnées en millimètres dans le repère de la feuille ISO (origine coin supérieur gauche) */
  pointMm?: [number, number];
  lineMm?: Array<[number, number]>;
  ringsMm?: Array<Array<[number, number]>>;
  circleMm?: { cx: number; cy: number; rx: number; ry: number };
  labelAnchorMm: [number, number];
}

export interface PdfGridPolylineMm {
  ptsMm: Array<[number, number]>;
  isMajor: boolean;
}

export interface PdfGridTickMm {
  side: BorderSide;
  xMm: number;
  yMm: number;
  prefixLabel?: string;
  label: string;
  isMajor: boolean;
}

export interface PdfWorkerPayload {
  format: PaperFormat;
  orientation: PaperOrientation;
  scaleDenominator: number;
  /** Résolution (DPI) du rendu raster, reportée dans les métadonnées du PDF. */
  dpi: number;
  /** Code EPSG actif de la projection de mise en page (EPSG:3857 ou fuseau UTM). */
  epsgCode: string;
  /** Définition proj4 du code EPSG actif (vide pour EPSG:3857 natif). */
  proj4Definition: string;
  widthMm: number;
  heightMm: number;
  marginMm: number;
  /** Ordonnée du bord supérieur du cadre utile (marges asymétriques). */
  mapTopMm: number;
  sheetTemplate: SheetTemplate;
  /** Le filet du cadre est tracé par l'habillage (quadrilatère géographique d'une coupure MTM). */
  neatlineInMarginalia?: boolean;
  /** Habillage hors-cadre pré-calculé (primitives en mm) du gabarit militaire. */
  marginalia?: MgPrim[];
  /** Police étroite de l'habillage militaire (TTF en base 64), incorporée au PDF. */
  marginFonts?: Partial<Record<'normal' | 'medium' | 'bold' | 'italic' | 'bolditalic' | 'lightitalic', string>> | null;
  mapWidthMm: number;
  mapHeightMm: number;
  formatScale: number;
  blocks: PdfRasterBlock[];
  features: PdfVectorFeature[];
  labelDeclutter: boolean;
  grid: {
    enabled: boolean;
    color: string;
    opacity: number;
    lineStyle: GridLineStyle;
    haloEnabled: boolean;
    labelsEnabled: boolean;
    font: LabelFont;
    labelSizePx: number;
    polylines: PdfGridPolylineMm[];
    ticks: PdfGridTickMm[];
    cornerBadges: GridCornerBadge[];
  };
  north: {
    enabled: boolean;
    style: NorthArrowStyle;
    position: CornerPosition;
    sizeUnits: number;
  };
  legend: {
    enabled: boolean;
    title: string;
    position: CornerPosition;
    entries: LegendEntry[];
  };
  cartouche: CartoucheMeta;
}

export interface PdfWorkerResponse {
  ok: boolean;
  pdfBuffer?: ArrayBuffer;
  error?: string;
  timings?: {
    fontsMs: number;
    imagesMs: number;
    vectorsMs: number;
    outputMs: number;
    totalMs: number;
  };
}
