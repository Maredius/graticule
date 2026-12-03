/**
 * Palette et unités de la symbologie « simili DTM50 ».
 *
 * Couleurs : jetons du catalogue de représentation DTM50 (DGIWG 252-2, annexe C). Les encres
 * Pantone y sont normatives ; les valeurs ci-dessous en sont des équivalents écran approchés,
 * les trames (Brun 1815 à 21 %, Cyan à 31 %…) étant obtenues par mélange avec le blanc papier.
 *
 * Unités : le catalogue donne les épaisseurs et les tailles en millimètres sur le papier, les
 * corps de texte en points. Le rendu suppose le pixel normalisé OGC de 0,28 mm, celui que
 * Graticule utilise pour l'échelle affichée et pour l'export : un trait de 0,5 mm mesure donc
 * 0,5 mm sur le PDF, quelle que soit sa résolution.
 */

export const DTM50 = {
  black: '#000000',
  black12: '#e0e0e0',
  black42: '#949494',
  blue072: '#1e22aa',
  blue072_42: '#a0a2db',
  cyan: '#00a3e0',
  cyan07: '#edf9fd',
  cyan31: '#b0e2f5',
  dkBlue662: '#0c2f87',
  brown: '#7c2529',
  brown07: '#f6f0f0',
  brown12: '#efe5e5',
  brown21: '#e3d1d2',
  brown42: '#c8a3a5',
  brown54: '#b8898b',
  green355: '#009639',
  green362: '#509e2f',
  green12: '#eaf3e6',
  green31: '#c9e1bf',
  green42: '#b6d6a8',
  paper: '#ffffff',
} as const;

/** Pixels CSS par millimètre papier (pixel normalisé OGC de 0,28 mm). */
export const PX_PER_MM = 1 / 0.28;

/** Millimètres papier → pixels CSS. */
export function mm(value: number): number {
  return value * PX_PER_MM;
}

/** Points typographiques → pixels CSS. */
export function pt(value: number): number {
  return value * 0.3527778 * PX_PER_MM;
}

/** Échelle de référence de la symbologie. */
export const DTM50_REFERENCE_SCALE = 50000;

/**
 * Jusqu'à cette échelle, les symboles gardent leur taille papier ; au-delà (vue d'ensemble),
 * ils sont réduits progressivement et les détails sont masqués.
 */
export const DTM50_PAPER_SIZE_LIMIT = 75000;

/** Facteur de taille des symboles selon le dénominateur d'échelle. */
export function dtm50SymbolFactor(scaleDenominator: number): number {
  if (!(scaleDenominator > DTM50_PAPER_SIZE_LIMIT)) return 1;
  return Math.max(0.4, Math.pow(DTM50_PAPER_SIZE_LIMIT / scaleDenominator, 0.6));
}
