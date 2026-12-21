/**
 * Rang d'importance des villes et villages d'après leur population et leur rôle administratif
 * (simili DTM50).
 *
 * Catalogue de représentation DTM50 (DGIWG 252-2), § 3.6.1.1 : quand la population est connue,
 * elle fixe le rang de la zone bâtie, et donc le style de son nom (« 1st » à « 5th class »,
 * annexe D) :
 * - plus de 500 000 habitants : 1er rang (et la capitale, quelle que soit sa population) ;
 * - de 100 000 à 500 000 : 2e rang ;
 * - de 25 000 à moins de 100 000 : 3e rang ;
 * - de 5 000 à moins de 25 000 : 4e rang ;
 * - moins de 5 000 : 5e rang.
 *
 * Les noms de lieux du Plan IGN portent leur propre classement (`txt_typo`), sans population.
 * Le fichier `public/dtm50/communes-population.json` (populations municipales de l'INSEE,
 * produit par `scripts/communes-population.py`) donne la population de chaque commune et son
 * centre. Un nom de ville du Plan IGN prend la population de la commune de même nom la plus
 * proche, si son centre est à moins de `MATCH_DISTANCE_M`. Sans correspondance (nom d'une
 * quartier, fichier absent…), le classement de l'IGN est gardé.
 *
 * Importance administrative (§ 3.6.1.2) : le rang peut aussi venir du rôle administratif de la
 * commune. On garde le plus important des deux rangs (choix du projet) :
 * - chef-lieu de région ou de département (subdivision de 1er ordre) : 2e rang ;
 * - chef-lieu d'arrondissement (sous-préfecture, 2e ordre) : 3e rang ;
 * - bureau centralisateur de canton (3e ordre, bourg principal) : 4e rang.
 * Le fichier porte ce rang en 6e champ (0 : aucun), tiré du code officiel géographique de l'INSEE.
 *
 * Communes nouvelles : le Plan IGN écrit le nom du bourg de chaque commune déléguée
 * (Caumont-l'Éventé, Saint-Martin-des-Besaces…). L'INSEE ne leur donne plus de population : la
 * déléguée chef-lieu prend celle de la commune nouvelle, les autres sont au 5e rang.
 */

import { toLonLat, type ProjectionLike } from 'ol/proj.js';
import type { FeatureLike } from 'ol/Feature.js';
import type RenderFeature from 'ol/render/Feature.js';

/** Propriété posée sur les noms de lieux du Plan IGN : rang de 1 à 5 (population ou rôle administratif). */
export const POPULATION_RANK = 'dtm50_population_rank';

/**
 * Distance maximale entre le point d'écriture de l'IGN et le centre de la commune. Le centre
 * d'une grande commune peut être loin de son bourg ; deux communes homonymes sont presque
 * toujours bien plus éloignées.
 */
const MATCH_DISTANCE_M = 15_000;

/** Codes `txt_typo` des noms de communes du Plan IGN (les hameaux et lieux-dits sont exclus). */
export const TOWN_TYPOS = new Set([
  'TYPO_A_1',
  'TYPO_A_2',
  'TYPO_A_3',
  'TYPO_A_4',
  'TYPO_A_5',
  'TYPO_A_6',
  'BAT_COMMUNE_1',
  'BAT_COMMUNE_1_T',
  'BAT_COMMUNE_2',
  'BAT_COMMUNE_2_T',
  'BAT_COMMUNE-2',
  'BAT_COMMUNE_3',
  'BAT_COMMUNE_3_T',
  'BAT_COMMUNE_4',
  'BAT_COMMUNE_4_T',
  'BAT_COMMUNE_5',
  'BAT_COMMUNE_5_T',
  'BAT_CHEF_LIEU_COM',
  'BAT_CHEF_LIEU_COM_T',
  'BAT_CHEF_LIEU_COM-T',
  'commune 1',
  'commune 2',
  'commune 3',
  'Commune très petite',
]);

interface CommunesFile {
  date?: string;
  /**
   * Nom, longitude, latitude, population, nature (0 actuelle, 1 déléguée chef-lieu, 2 autre),
   * rang administratif (2 à 4, 0 ou absent : aucun).
   */
  data: [string, number, number, number, number?, number?][];
}

interface Commune {
  lon: number;
  lat: number;
  population: number;
  /** Rang dû au rôle administratif (2 à 4), 0 si aucun. */
  admin: number;
}

const byName = new Map<string, Commune[]>();
/** Communes actuelles (nom d'origine), pour nommer une feuille d'après sa ville principale. */
const currentCommunes: Array<Commune & { name: string }> = [];
let loading: Promise<void> | null = null;

/** Nom ramené à une forme comparable : sans accents, casse, tirets ni apostrophes. */
export function normalizeName(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/œ/g, 'oe')
    .replace(/æ/g, 'ae')
    .replace(/\bst(e?)\b\.?/g, 'saint$1')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Rang d'importance (1 à 5) d'une population, catalogue § 3.6.1.1. */
export function populationRank(population: number): number {
  if (population > 500_000) return 1;
  if (population >= 100_000) return 2;
  if (population >= 25_000) return 3;
  if (population >= 5_000) return 4;
  return 5;
}

/** Ajoute des communes à l'index (chargement du fichier, ou tests). */
export function indexCommunes(rows: CommunesFile['data']): void {
  for (const [name, lon, lat, population, nature, admin] of rows) {
    const key = normalizeName(name);
    const list = byName.get(key);
    // Commune déléguée ou associée (hors chef-lieu) : petit bourg, 5e rang.
    const commune = nature === 2 ? { lon, lat, population: 0, admin: 0 } : { lon, lat, population, admin: admin ?? 0 };
    if (list) list.push(commune);
    else byName.set(key, [commune]);
    if (!nature) currentCommunes.push({ name, lon, lat, population, admin: admin ?? 0 });
  }
}

/**
 * Nom de la commune la plus peuplée dont le centre est dans l'emprise, ou `null` (fichier non
 * chargé, emprise en mer). Les feuilles topographiques portent le nom de leur ville principale.
 */
export function largestCommuneIn(west: number, south: number, east: number, north: number): string | null {
  let best: (Commune & { name: string }) | null = null;
  for (const c of currentCommunes) {
    if (c.lon < west || c.lon > east || c.lat < south || c.lat > north) continue;
    if (!best || c.population > best.population) best = c;
  }
  return best ? best.name : null;
}

/** Communes actuelles dont le centre est dans l'emprise et la population au moins `minPop`. */
export function communesIn(
  west: number,
  south: number,
  east: number,
  north: number,
  minPop = 0,
): Array<{ name: string; lon: number; lat: number; population: number }> {
  return currentCommunes.filter(
    (c) => c.population >= minPop && c.lon >= west && c.lon <= east && c.lat >= south && c.lat <= north,
  );
}

/** Charge (une fois) les populations ; jamais en échec (classement de l'IGN si indisponible). */
export function loadCommunePopulations(): Promise<void> {
  if (!loading) {
    loading = (async () => {
      try {
        const res = await fetch(`${import.meta.env.BASE_URL}dtm50/communes-population.json`);
        if (!res.ok) return;
        const file = (await res.json()) as CommunesFile;
        indexCommunes(file.data);
      } catch (err) {
        console.warn('[SIG-Graticule] Populations des communes indisponibles :', err);
      }
    })();
  }
  return loading;
}

/** Distance approchée au sol (m) entre deux points en degrés. */
function distanceM(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const k = Math.cos(((lat1 + lat2) / 2) * (Math.PI / 180));
  return Math.hypot((lon2 - lon1) * k, lat2 - lat1) * 111_195;
}

/** Commune nommée `name` la plus proche du point (à moins de `MATCH_DISTANCE_M`), ou `null`. */
function nearestCommune(name: string, lon: number, lat: number): Commune | null {
  const list = byName.get(normalizeName(name));
  if (!list) return null;
  let best: Commune | null = null;
  let bestD = MATCH_DISTANCE_M;
  for (const c of list) {
    const d = distanceM(lon, lat, c.lon, c.lat);
    if (d <= bestD) {
      best = c;
      bestD = d;
    }
  }
  return best;
}

/** Population de la commune nommée `name` la plus proche du point, ou `null`. */
export function communePopulation(name: string, lon: number, lat: number): number | null {
  return nearestCommune(name, lon, lat)?.population ?? null;
}

/**
 * Rang (1 à 5) de la commune nommée `name` la plus proche du point, ou `null` : le plus
 * important du rang de population (§ 3.6.1.1) et du rang administratif (§ 3.6.1.2).
 */
export function communeRank(name: string, lon: number, lat: number): number | null {
  if (name === 'Paris') return 1;
  const c = nearestCommune(name, lon, lat);
  if (!c) return null;
  const rank = populationRank(c.population);
  return c.admin > 0 ? Math.min(rank, c.admin) : rank;
}

/** Pose le rang d'après la population sur les noms de communes d'une tuile du Plan IGN. */
export function annotatePopulationRanks(features: FeatureLike[], projection: ProjectionLike): void {
  if (!byName.size) return;
  for (const f of features) {
    const rf = f as RenderFeature;
    if (rf.get('layer') !== 'toponyme_localite_ponc') continue;
    if (!TOWN_TYPOS.has(String(rf.get('txt_typo') ?? ''))) continue;
    const name = String(rf.get('texte') ?? '').trim();
    const flat = rf.getFlatCoordinates();
    if (!name || flat.length < 2) continue;
    const [lon, lat] = toLonLat([flat[0], flat[1]], projection);
    const rank = communeRank(name, lon, lat);
    if (rank !== null) rf.getProperties()[POPULATION_RANK] = rank;
  }
}
