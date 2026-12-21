/**
 * Palette et unités de la symbologie « simili DTM50 ».
 *
 * Couleurs : jetons du catalogue de représentation DTM50 (DGIWG 252-2, annexe C). Les encres
 * Pantone y sont normatives ; les valeurs écran ci-dessous sont relevées sur les échantillons de
 * symboles du catalogue (annexe A), qui rendent les encres non couchées (« U ») et leurs trames.
 *
 * Unités : le catalogue donne les épaisseurs et les tailles en millimètres sur le papier, les
 * corps de texte en points. Le rendu suppose le pixel normalisé OGC de 0,28 mm, celui que
 * Graticule utilise pour l'échelle affichée et pour l'export : un trait de 0,5 mm mesure donc
 * 0,5 mm sur le PDF, quelle que soit sa résolution.
 */

export const DTM50 = {
  black: '#000000',
  black12: '#e2e2e2',
  black42: '#a0a0a0',
  blue072: '#5d5aa0',
  blue072_42: '#aba7d1',
  cyan: '#009ee0',
  cyan07: '#eef7fe',
  cyan31: '#bde0fd',
  /** Estran : trame noire à 12 % imprimée sur le cyan à 31 % (produit des deux teintes). */
  foreshore: '#a8c7e0',
  dkBlue662: '#1f3f8f',
  brown: '#9d342b',
  brown07: '#f4ece8',
  brown12: '#f0ded6',
  brown21: '#eac6b5',
  brown42: '#d19883',
  brown54: '#c58a74',
  green355: '#009b4e',
  green362: '#4ea668',
  green12: '#ecf4eb',
  green31: '#cbe3d3',
  green42: '#a0ca9e',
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
