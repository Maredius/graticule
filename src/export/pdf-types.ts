import type { GridLineStyle, LabelFont, PaperFormat, PaperOrientation } from '../types.ts';
import type { MgPrim } from '../layout/military-marginalia.ts';
import type { BorderSide, GridCornerBadge } from '../layout/grid-engine.ts';

export interface PdfRasterBlock {
  /** Bloc du fond encodé en PNG indexé (256 couleurs au plus). */
  bytes: Uint8Array;
  format: 'PNG';
  xMm: number;
  yMm: number;
  wMm: number;
  hMm: number;
}

/** Texte du fond vectoriel, encodé dans la police incorporée par le worker. */
export interface VecText {
  k: 't';
  s: string;
  weight: number;
  italic: boolean;
  /** Matrice du texte (espace du glyphe, corps 1 → points PDF de la page). */
  m: [number, number, number, number, number, number];
  /** 0 : remplissage ; 1 : contour (halo). */
  mode: 0 | 1;
}

/** Contenu du fond vectoriel : opérateurs PDF (chaînes) et textes. */
export type VecItem = string | VecText;

export interface VecImage {
  name: string;
  w: number;
  h: number;
  /** Pixels RVBA. */
  rgba: Uint8Array;
  /** Teinte unie (motifs) : seule l'opacité des pixels est gardée. */
  color: [number, number, number] | null;
}

export interface VecPattern {
  name: string;
  /** Image de la cellule (voir `VecImage`). */
  image: string;
  cellW: number;
  cellH: number;
  /** Espace du motif → points PDF de la page. */
  matrix: [number, number, number, number, number, number];
}

/** Masque d'effacement (noir = effacé) d'un canevas : opérateurs de chemin. */
export interface VecMask {
  name: string;
  items: string[];
}

/** Fond de carte vectoriel, en points PDF de la page (origine en bas à gauche). */
export interface VectorMapBody {
  widthPt: number;
  heightPt: number;
  items: VecItem[];
  /** Rang du premier élément des écritures : le quadrillage est dessiné juste avant. */
  labelsAt: number;
  images: VecImage[];
  patterns: VecPattern[];
  alphas: Array<{ name: string; ca: number; CA: number }>;
  masks: VecMask[];
  stats: {
    paths: number;
    texts: number;
    pictos: number;
    rasterImages: number;
    patternFills: number;
    masks: number;
    ignored: number;
  };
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
  /** Fond de carte vectoriel (à la place des blocs raster). */
  vectorMap?: VectorMapBody | null;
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
