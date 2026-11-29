/**
 * Découpage des feuilles MGCP Topographic Map (MTM) aux échelles 1:50 000 et 1:100 000,
 * d'après la spécification DGIWG DTM50 (STD-252-1, § 3.14.2) :
 *
 * - une feuille 1:50 000 couvre 15' en latitude et, en longitude, une largeur fonction de la
 *   bande de latitude (15' de 0° à 36°, 18' jusqu'à 44°, 20' jusqu'à 50°, 22'30" jusqu'à 61°,
 *   30' jusqu'à 67°, 36' jusqu'à 72°) ;
 * - une feuille 1:100 000 regroupe quatre feuilles 1:50 000 (30' × deux largeurs) ;
 * - le numéro CCRR désigne la colonne (CC) et la rangée (RR) de la feuille 1:100 000, la feuille
 *   sud-ouest de la série étant la « 1010 » ; les quarts 1:50 000 sont numérotés dans le sens
 *   horaire à partir du quart nord-est (1 NE, 2 SE, 3 SO, 4 NO).
 *
 * L'origine de la série (coin sud-ouest de la feuille 1010) dépend de chaque série : elle est
 * paramétrable. Elle est alignée sur un multiple de 6° en longitude et de 30' en latitude afin
 * que les colonnes restent jointives quelle que soit la largeur de bande.
 */

export type MtmScale = 50000 | 100000;
export type MtmQuarterStyle = 'arabic' | 'roman';

export interface MtmSeriesOrigin {
  lon: number;
  lat: number;
}

export interface MtmSheet {
  scale: MtmScale;
  /** Numéro complet, ex. « 3015-1 » (1:50 000) ou « 3015 » (1:100 000). */
  number: string;
  /** Numéro de la feuille 1:100 000 englobante (CCRR). */
  number100k: string;
  quarter: 1 | 2 | 3 | 4 | null;
  west: number;
  east: number;
  south: number;
  north: number;
  /** Largeur E-O en minutes d'arc de la feuille. */
  widthMinutes: number;
  heightMinutes: number;
}

const BANDS: Array<[number, number]> = [
  [36, 15],
  [44, 18],
  [50, 20],
  [61, 22.5],
  [67, 30],
  [72, 36],
];

/** Largeur E-O (minutes) d'une feuille 1:50 000 pour la latitude donnée (bande DTM50). */
export function mtm50kWidthMinutes(lat: number): number {
  const a = Math.abs(lat);
  for (const [limit, w] of BANDS) {
    if (a < limit) return w;
  }
  // Au-delà de 72° : « selon les instructions d'affectation » — 45' par défaut.
  return 45;
}

function quantizeOrigin(o: MtmSeriesOrigin): MtmSeriesOrigin {
  return {
    lon: Math.floor(o.lon / 6) * 6,
    lat: Math.floor(o.lat * 2) / 2,
  };
}

const ROMAN = ['', 'I', 'II', 'III', 'IV'];

function pad2(n: number): string {
  return n >= 0 && n < 10 ? `0${n}` : String(n);
}

/** Feuille MTM contenant le point (lon, lat) à l'échelle demandée. */
export function mtmSheetAt(
  lon: number,
  lat: number,
  scale: MtmScale,
  origin: MtmSeriesOrigin,
  quarterStyle: MtmQuarterStyle = 'arabic',
): MtmSheet {
  const o = quantizeOrigin(origin);
  const r = Math.floor((lat - o.lat) / 0.5);
  const south100 = o.lat + r * 0.5;
  const midLat100 = south100 + 0.25;
  const w50 = mtm50kWidthMinutes(midLat100) / 60;
  const w100 = w50 * 2;
  const c = Math.floor((lon - o.lon) / w100);
  const west100 = o.lon + c * w100;
  const number100k = `${pad2(10 + c)}${pad2(10 + r)}`;

  if (scale === 100000) {
    return {
      scale,
      number: number100k,
      number100k,
      quarter: null,
      west: west100,
      east: west100 + w100,
      south: south100,
      north: south100 + 0.5,
      widthMinutes: w100 * 60,
      heightMinutes: 30,
    };
  }

  const isNorth = lat >= south100 + 0.25;
  const isEast = lon >= west100 + w50;
  const quarter = (isNorth ? (isEast ? 1 : 4) : isEast ? 2 : 3) as 1 | 2 | 3 | 4;
  const west = isEast ? west100 + w50 : west100;
  const south = isNorth ? south100 + 0.25 : south100;
  const number =
    quarterStyle === 'roman' ? `${number100k} ${ROMAN[quarter]}` : `${number100k}-${quarter}`;
  return {
    scale,
    number,
    number100k,
    quarter,
    west,
    east: west + w50,
    south,
    north: south + 0.25,
    widthMinutes: w50 * 60,
    heightMinutes: 15,
  };
}

/**
 * Feuilles adjacentes dans l'ordre NO, N, NE, O, E, SO, S, SE (numéros). Les voisines nord et sud
 * sont prises au droit du centre ; un changement de bande de latitude est donc géré naturellement.
 */
export function mtmAdjoining(
  sheet: MtmSheet,
  origin: MtmSeriesOrigin,
  quarterStyle: MtmQuarterStyle = 'arabic',
): string[] {
  const cLon = (sheet.west + sheet.east) / 2;
  const cLat = (sheet.south + sheet.north) / 2;
  const dLat = (sheet.north - sheet.south) * 0.999;
  const at = (dx: number, dy: number) => {
    const lat = cLat + dy * dLat;
    // Largeur de la rangée voisine (peut différer en changement de bande)
    const w = sheet.scale === 100000 ? (2 * mtm50kWidthMinutes(lat)) / 60 : mtm50kWidthMinutes(lat) / 60;
    const lon = cLon + dx * Math.max(w, sheet.east - sheet.west) * 0.999;
    return mtmSheetAt(lon, lat, sheet.scale, origin, quarterStyle).number;
  };
  return [at(-1, 1), at(0, 1), at(1, 1), at(-1, 0), at(1, 0), at(-1, -1), at(0, -1), at(1, -1)];
}

/** Lignes de coupure (méridiens et parallèles) des feuilles MTM recoupant une emprise lon/lat. */
export function mtmIndexLines(
  bbox: { west: number; south: number; east: number; north: number },
  scale: MtmScale,
  origin: MtmSeriesOrigin,
  quarterStyle: MtmQuarterStyle = 'arabic',
  maxSheets = 64,
): MtmSheet[] {
  const out: MtmSheet[] = [];
  const seen = new Set<string>();
  const dLat = scale === 100000 ? 0.5 : 0.25;
  for (let lat = Math.floor(bbox.south / dLat) * dLat + dLat / 2; lat < bbox.north + dLat; lat += dLat) {
    const w = (scale === 100000 ? 2 : 1) * (mtm50kWidthMinutes(lat) / 60);
    for (let lon = bbox.west - w; lon < bbox.east + w; lon += w / 2) {
      const s = mtmSheetAt(lon, lat, scale, origin, quarterStyle);
      if (s.east < bbox.west || s.west > bbox.east || s.north < bbox.south || s.south > bbox.north) continue;
      if (seen.has(s.number)) continue;
      seen.add(s.number);
      out.push(s);
      if (out.length >= maxSheets) return out;
    }
  }
  return out;
}
