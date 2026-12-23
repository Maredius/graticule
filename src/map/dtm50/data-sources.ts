/**
 * Dates et présence des fichiers de tuiles servis avec le site : mention datée des sources dans
 * la marge, années de la note d'actualité (AC § 3.4.2.1) et avertissements de l'export.
 *
 * Les dates sont écrites par les scripts de fabrication (`scripts/tileset_dates.py`) dans le
 * champ `description` des métadonnées PMTiles. Un fichier qui n'en porte pas est cité sans date.
 */

export type DatedTileset = 'plan-ign' | 'rpg' | 'haies' | 'hta' | 'bdtopo' | 'maritime';

export interface TilesetDates {
  /** Édition des données (AAAA-MM-JJ), si elle est connue. */
  source?: string;
  /** Jour de fabrication, et d'extraction pour les services en continu (AAAA-MM-JJ). */
  generated?: string;
}

export interface TilesetInfo extends TilesetDates {
  /** Fichier servi et lisible. */
  served: boolean;
}

export type TilesetInfos = ReadonlyMap<DatedTileset, TilesetInfo>;

const ISO_DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

/** Dates lues dans les métadonnées d'un fichier PMTiles (vide si absentes ou illisibles). */
export function parseTilesetDates(metadata: unknown): TilesetDates {
  const description = (metadata as { description?: unknown } | null | undefined)?.description;
  if (typeof description !== 'string') return {};
  try {
    const raw = JSON.parse(description) as Record<string, unknown> | null;
    const date = (v: unknown) => (typeof v === 'string' && ISO_DATE.test(v) ? v : undefined);
    return { source: date(raw?.source), generated: date(raw?.generated) };
  } catch {
    return {};
  }
}

const infos = new Map<DatedTileset, TilesetInfo>();
const listeners = new Set<() => void>();

export function setTilesetInfo(name: DatedTileset, info: TilesetInfo): void {
  infos.set(name, info);
  listeners.forEach((l) => l());
}

export function tilesetInfos(): TilesetInfos {
  return infos;
}

const dateReads = new Map<DatedTileset, Promise<void>>();

/**
 * Lit une fois les dates d'un fichier servi, avec deux nouveaux essais ; jamais en échec. Pas de
 * délai ici : au démarrage, la lecture peut attendre derrière des centaines de tuiles, et une
 * date tardive vaut mieux qu'une source sans date. L'appelant borne sa propre attente.
 */
export function readTilesetDates(name: DatedTileset, metadata: () => Promise<unknown>, retryMs = 2000): Promise<void> {
  let read = dateReads.get(name);
  if (!read) {
    setTilesetInfo(name, { served: true });
    read = (async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          setTilesetInfo(name, { served: true, ...parseTilesetDates(await metadata()) });
          return;
        } catch (err) {
          console.info(`[SIG-Graticule] Dates de ${name}.pmtiles illisibles :`, err);
          if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, retryMs * (attempt + 1)));
        }
      }
    })();
    dateReads.set(name, read);
  }
  return read;
}

/** Attend les lectures de dates en cours, au plus `maxMs` (export). */
export async function settleTilesetDates(maxMs: number): Promise<void> {
  await Promise.race([Promise.all(dateReads.values()), new Promise((resolve) => setTimeout(resolve, maxMs))]);
}

/** Prévient quand l'état ou les dates d'un fichier sont connus. */
export function onTilesetInfo(listener: () => void): void {
  listeners.add(listener);
}

/** Services en continu : le jour de l'extraction date les données. */
const CONTINUOUS: ReadonlySet<DatedTileset> = new Set(['plan-ign', 'bdtopo', 'maritime']);

/**
 * Date des données d'une source telle que dessinée. Un jeu publié par éditions (RPG, haies, HTA)
 * dont l'édition est inconnue reste sans date : celle du téléchargement tromperait. Fichier absent : le Plan IGN et la BD TOPO
 * sont lus en direct sur la Géoplateforme (date du jour), l'édition du RPG ou des haies y est
 * inconnue, et les autres ne sont pas dessinées.
 */
function dataDate(name: DatedTileset, all: TilesetInfos, today: string): string | undefined {
  const info = all.get(name);
  if (!info) return undefined;
  if (info.served) return info.source ?? (CONTINUOUS.has(name) ? info.generated : undefined);
  return name === 'plan-ign' || name === 'bdtopo' ? today : undefined;
}

const isoDay = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Mention des sources du fond, avec le mois de leurs données quand il est connu. */
export function datedCredits(all: TilesetInfos, now: Date): string {
  const today = isoDay(now);
  const dated = (label: string, name: DatedTileset) => {
    const d = dataDate(name, all, today);
    return d ? `${label}, ${d.slice(5, 7)}/${d.slice(0, 4)}` : label;
  };
  const missing = (name: DatedTileset) => all.get(name)?.served === false;
  const parts = [
    `© IGN — Géoplateforme (${[
      dated('Plan IGN, tuiles vectorielles', 'plan-ign'),
      dated('BD TOPO', 'bdtopo'),
      dated('RPG, ASP', 'rpg'),
      dated('BD HAIE', 'haies'),
    ].join(' ; ')})`,
  ];
  if (!missing('maritime')) parts.push(`Shom (${dated('épaves, mouillages, balisage', 'maritime')} ; ne pas utiliser pour la navigation)`);
  if (!missing('hta')) parts.push(`Agence ORE (${dated('réseau HTA', 'hta')})`);
  // Les prix des carburants ne sont que dans le fichier : le WFS de repli ne les a pas.
  if (!missing('bdtopo')) parts.push(`ministère de l'Économie (${dated('prix des carburants : stations-service', 'bdtopo')})`);
  parts.push('symbologie DTM50');
  return parts.join(' ; ');
}

/**
 * Années des données sources pour la note d'actualité « MAP INFORMATION AS OF [YYYY] » (AC
 * § 3.4.2.1.1 : date des sources, et non de la carte), en intervalle si elles diffèrent.
 * `extra` : autres dates connues (cycle des obstacles du SIA). Vide si aucune n'est connue.
 */
export function sourceYears(all: TilesetInfos, extra: string[], now: Date): string {
  const today = isoDay(now);
  const years = [...[...all.keys()].map((n) => dataDate(n, all, today)), ...extra]
    .filter((d): d is string => !!d && ISO_DATE.test(d))
    .map((d) => d.slice(0, 4))
    .sort();
  if (!years.length) return '';
  const [first, last] = [years[0], years[years.length - 1]];
  return first === last ? first : `${first}-${last}`;
}

/** Fichiers sans repli : ce qui manque sur la carte s'ils ne sont pas servis. */
const WITHOUT_FALLBACK: Partial<Record<DatedTileset, string>> = {
  hta: 'lignes électriques de distribution (HTA)',
  maritime: 'objets maritimes du Shom (épaves, mouillages, stations)',
};

const LABEL: Record<DatedTileset, string> = {
  'plan-ign': 'Plan IGN',
  rpg: 'cultures (RPG)',
  haies: 'haies (BD HAIE)',
  hta: 'lignes HTA',
  bdtopo: 'BD TOPO',
  maritime: 'objets maritimes (Shom)',
};

/**
 * Âge de fabrication (jours) au-delà duquel l'export prévient : environ deux éditions manquées
 * pour les sources trimestrielles ou continues, une pour les sources annuelles.
 */
const MAX_AGE_DAYS: Record<DatedTileset, number> = { 'plan-ign': 190, bdtopo: 190, maritime: 190, rpg: 400, haies: 400, hta: 400 };

/** Avertissements de l'export : données absentes de la carte, fichiers trop anciens. */
export function dataWarnings(all: TilesetInfos, now: Date): string[] {
  const out: string[] = [];
  const absent = Object.entries(WITHOUT_FALLBACK)
    .filter(([name]) => all.get(name as DatedTileset)?.served === false)
    .map(([, what]) => what);
  if (absent.length) out.push(`Données indisponibles, non dessinées sur la feuille : ${absent.join(' ; ')}.`);
  const old = [...all]
    .filter(([name, i]) => i.served && i.generated && (now.getTime() - Date.parse(i.generated)) / 86_400_000 > MAX_AGE_DAYS[name])
    .map(([name, i]) => `${LABEL[name]} (${i.generated!.split('-').reverse().join('/')})`);
  if (old.length) out.push(`Données à renouveler, fichiers anciens : ${old.join(', ')}.`);
  return out;
}
