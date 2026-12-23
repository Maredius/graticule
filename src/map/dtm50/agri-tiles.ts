/**
 * Tuiles vectorielles des cultures (RPG), des haies (BD HAIE), des lignes électriques HTA, des
 * objets rares de la BD TOPO et des objets maritimes du Shom, fabriquées avec tippecanoe par le workflow « Build agri tiles » et
 * servies avec le site, en fichiers PMTiles (`tiles/rpg.pmtiles`, `tiles/haies.pmtiles`,
 * `tiles/hta.pmtiles`, `tiles/bdtopo.pmtiles`, `tiles/maritime.pmtiles`).
 *
 * Un fichier PMTiles est lu par requêtes HTTP partielles (`Range`) : pas de serveur de tuiles.
 * Les tuiles portent des géométries déjà simplifiées pour chaque niveau et ne contiennent que
 * les attributs utiles : le chargement est bien plus léger que le WFS de la Géoplateforme, qui
 * reste le repli quand un fichier est absent (développement local, premier déploiement).
 */

import { PMTiles } from 'pmtiles';
import MVT from 'ol/format/MVT.js';
import VectorTileSource from 'ol/source/VectorTile.js';
import { createXYZ } from 'ol/tilegrid.js';
import type OlVectorTile from 'ol/VectorTile.js';
import type { FeatureLike } from 'ol/Feature.js';
import type { WfsLoadStats } from './wfs.ts';
import { parseTilesetDates, setTilesetInfo } from './data-sources.ts';
import { reprojectTileFeatures, type TargetProjection } from './tile-projection.ts';

export type AgriTileset = 'rpg' | 'haies' | 'hta' | 'bdtopo' | 'maritime';

/** Niveaux fabriqués (voir `scripts/agri-tiles.sh`) : 1:110 000 environ jusqu'au plus détaillé. */
export const AGRI_TILES_MIN_ZOOM = 11;
export const AGRI_TILES_MAX_ZOOM = 14;

/** Nom de la couche des tuiles (option `--layer` de tippecanoe). */
const LAYER_NAME: Record<AgriTileset, string> = { rpg: 'rpg', haies: 'haies', hta: 'hta', bdtopo: 'bdtopo', maritime: 'maritime' };

const ATTRIBUTION: Record<AgriTileset, string> = {
  rpg: '© IGN — Registre parcellaire graphique (RPG), ASP',
  haies: '© IGN — BD HAIE',
  hta: '© Agence ORE, Enedis — réseau aérien HTA',
  bdtopo: "© IGN — BD TOPO ; stations-service : ministère de l'Économie (prix des carburants)",
  maritime: '© Shom — épaves (CC BY-SA), réglementation de la navigation, balisage, informations portuaires',
};

function tilesetUrl(name: AgriTileset): string {
  const base = typeof import.meta.env?.BASE_URL === 'string' ? import.meta.env.BASE_URL : '/';
  return new URL(`${base}tiles/${name}.pmtiles`, window.location.href).toString();
}

const archives = new Map<AgriTileset, PMTiles>();
const probes = new Map<AgriTileset, Promise<boolean>>();
const known = new Map<AgriTileset, boolean>();
/** Lecture des dates de chaque fichier (métadonnées), lancée quand il est reconnu. */
const dates = new Map<AgriTileset, Promise<void>>();

function archive(name: AgriTileset): PMTiles {
  let a = archives.get(name);
  if (!a) {
    a = new PMTiles(tilesetUrl(name));
    archives.set(name, a);
  }
  return a;
}

/**
 * Vrai si le fichier PMTiles est servi et lisible (en-tête valide, couche attendue). Le
 * résultat est gardé pour la session : la carte et l'export font le même choix de source.
 */
export function probeAgriTiles(name: AgriTileset): Promise<boolean> {
  let p = probes.get(name);
  if (!p) {
    p = (async () => {
      if (typeof window === 'undefined') return false;
      try {
        const header = await Promise.race([
          archive(name).getHeader(),
          new Promise<never>((_, reject) => window.setTimeout(() => reject(new Error('délai dépassé')), 8000)),
        ]);
        return header.maxZoom >= AGRI_TILES_MIN_ZOOM;
      } catch (err) {
        console.info(`[SIG-Graticule] Tuiles ${name}.pmtiles indisponibles, repli sur le WFS :`, err);
        return false;
      }
    })().then((ok) => {
      known.set(name, ok);
      setTilesetInfo(name, { served: ok });
      // En parallèle : les tuiles n'attendent pas les dates, qui ne servent qu'aux mentions.
      if (ok) {
        dates.set(
          name,
          archive(name)
            .getMetadata()
            .then((m) => setTilesetInfo(name, { served: true, ...parseTilesetDates(m) }))
            .catch((err) => console.info(`[SIG-Graticule] Dates de ${name}.pmtiles illisibles :`, err)),
        );
      }
      return ok;
    });
    probes.set(name, p);
  }
  return p;
}

/** Résultat du test d'un fichier, s'il est déjà connu. */
export function agriTilesKnown(name: AgriTileset): boolean | undefined {
  return known.get(name);
}

/** Teste les fichiers et lit leurs dates (avant un export). */
export async function loadAgriTilesStatus(): Promise<void> {
  await Promise.all((Object.keys(LAYER_NAME) as AgriTileset[]).map(probeAgriTiles));
  await Promise.race([Promise.all(dates.values()), new Promise((resolve) => window.setTimeout(resolve, 5000))]);
}

export interface AgriTileSourceOptions {
  /** Voir `Dtm50LayerOptions.sourceResolutionFactor`. */
  sourceResolutionFactor?: () => number;
  /** Progression des chargements (export PDF). */
  onProgress?: (stats: WfsLoadStats) => void;
  /** Voir `Dtm50LayerOptions.viewProjection`. */
  viewProjection?: TargetProjection;
}

/** Source de tuiles vectorielles lue dans un fichier PMTiles. */
export function createAgriTileSource(name: AgriTileset, options: AgriTileSourceOptions = {}): VectorTileSource {
  const format = new MVT({ layers: [LAYER_NAME[name]] });
  const stats: WfsLoadStats = { requested: 0, settled: 0, failed: 0 };
  const report = () => options.onProgress?.({ ...stats });
  const source = new VectorTileSource({
    format,
    url: `pmtiles://${name}/{z}/{x}/{y}`,
    tileGrid: createXYZ({ minZoom: AGRI_TILES_MIN_ZOOM, maxZoom: AGRI_TILES_MAX_ZOOM, tileSize: 512 }),
    attributions: ATTRIBUTION[name],
    // Niveau le plus proche (en échelle logarithmique) de la résolution ramenée en Web Mercator.
    zDirection: (target: number, high: number, low: number) => {
      const t = target / (options.sourceResolutionFactor?.() ?? 1);
      return t > Math.sqrt(high * low) ? 1 : -1;
    },
    transition: 0,
    tileLoadFunction: (tile, url) => {
      const vt = tile as OlVectorTile<FeatureLike>;
      const [z, x, y] = url.split('/').slice(-3).map(Number);
      vt.setLoader((extent, _resolution, projection) => {
        void (async () => {
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              const result = await archive(name).getZxy(z, x, y);
              const features = result?.data
                ? (format.readFeatures(result.data, { extent, featureProjection: projection }) as FeatureLike[])
                : [];
              vt.setFeatures(reprojectTileFeatures(vt, features, projection, options.viewProjection));
              return;
            } catch {
              await new Promise((resolve) => window.setTimeout(resolve, 500 * (attempt + 1)));
            }
          }
          // Une tuile en échec devient une tuile vide (pas de tuile d'un autre niveau à l'export).
          stats.failed += 1;
          vt.setFeatures([]);
        })();
      });
    },
  });
  if (options.onProgress) {
    source.on('tileloadstart', () => {
      stats.requested += 1;
      report();
    });
    source.on(['tileloadend', 'tileloaderror'], () => {
      stats.settled += 1;
      report();
    });
  }
  return source;
}

/**
 * Objets d'une tuile d'un fichier, décodés dans la projection des tuiles (Web Mercator), pour
 * les traitements qui croisent deux sources au chargement (voir `bdtopo-overlay.ts`). Tableau
 * vide si le fichier n'est pas servi, si la tuile est vide ou en échec.
 */
export async function readAgriTileFeatures(name: AgriTileset, z: number, x: number, y: number): Promise<FeatureLike[]> {
  if (!(await probeAgriTiles(name))) return [];
  try {
    const result = await archive(name).getZxy(z, x, y);
    if (!result?.data) return [];
    const half = 20_037_508.342789244;
    const size = (2 * half) / 2 ** z;
    const extent = [-half + x * size, half - (y + 1) * size, -half + (x + 1) * size, half - y * size];
    return new MVT({ layers: [LAYER_NAME[name]] }).readFeatures(result.data, { extent, featureProjection: 'EPSG:3857' }) as FeatureLike[];
  } catch {
    return [];
  }
}
