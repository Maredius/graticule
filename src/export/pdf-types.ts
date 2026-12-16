import type { GridLineStyle, LabelFont, PaperFormat, PaperOrientation } from '../types.ts';
import type { MgPrim } from '../layout/military-marginalia.ts';
import type { BorderSide, GridCornerBadge } from '../layout/grid-engine.ts';

export interface PdfRasterBlock {
  /** Bloc du fond encodé : PNG opaque (indexé 256 couleurs ou RVB sans perte) ou JPEG. */
  bytes: Uint8Array;
  format: 'PNG' | 'JPEG';
  xMm: number;
  yMm: number;
  wMm: number;
  hMm: number;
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
  /** Titre du document PDF (métadonnées). */
  title: string;
  /** Habillage hors-cadre pré-calculé (primitives en mm), filet du cadre compris. */
  marginalia: MgPrim[];
  /** Police étroite de l'habillage militaire (TTF en base 64), incorporée au PDF. */
  marginFonts?: Partial<Record<'normal' | 'medium' | 'bold' | 'italic' | 'bolditalic' | 'light' | 'lightitalic' | 'mediumitalic', string>> | null;
  mapWidthMm: number;
  mapHeightMm: number;
  formatScale: number;
  blocks: PdfRasterBlock[];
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
