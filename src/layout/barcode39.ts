/**
 * Code 39 (ISO/IEC 16388), symbologie du STANAG 4329 « NATO Standard Bar-Code Symbology »
 * auquel renvoie la MIL-STD-2414A citée par la DTM50 (AC § 3.1.5) pour les codes-barres
 * du NSN et du numéro d'édition.
 *
 * Chaque caractère compte 9 éléments (5 barres, 4 espaces) dont 3 larges, séparés par un
 * espace étroit ; le message est encadré par le caractère de début et de fin « * ».
 */

const CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-. $/+%*';

/** Motifs : 1 = élément large, 0 = étroit, dans l'ordre barre, espace, barre, … */
const PATTERNS = [
  '000110100', '100100001', '001100001', '101100000', '000110001', '100110000', '001110000', '000100101',
  '100100100', '001100100', '100001001', '001001001', '101001000', '000011001', '100011000', '001011000',
  '000001101', '100001100', '001001100', '000011100', '100000011', '001000011', '101000010', '000010011',
  '100010010', '001010010', '000000111', '100000110', '001000110', '000010110', '110000001', '011000001',
  '111000000', '010010001', '110010000', '011010000', '010000101', '110000100', '011000100', '010101000',
  '010100010', '010001010', '000101010', '010010100',
];

export interface Bar {
  /** Abscisse du bord gauche, en mm depuis le début du symbole (zones calmes exclues). */
  x: number;
  w: number;
}

/**
 * Barres du symbole Code 39 de `text` (caractères non codables ignorés), pour un module
 * étroit `xMm` et un rapport large/étroit `ratio`.
 */
export function code39Bars(text: string, xMm: number, ratio = 3): { bars: Bar[]; width: number } {
  const msg = `*${text.toUpperCase().replace(/[^0-9A-Z\-. $/+%]/g, '')}*`;
  const bars: Bar[] = [];
  let x = 0;
  for (let c = 0; c < msg.length; c++) {
    const pat = PATTERNS[CHARS.indexOf(msg[c])];
    for (let i = 0; i < 9; i++) {
      const w = pat[i] === '1' ? xMm * ratio : xMm;
      if (i % 2 === 0) bars.push({ x, w });
      x += w;
    }
    if (c < msg.length - 1) x += xMm;
  }
  return { bars, width: x };
}
