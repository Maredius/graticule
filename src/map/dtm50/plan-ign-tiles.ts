/**
 * Copie des tuiles du Plan IGN servie avec le site (`tiles/plan-ign.pmtiles` et
 * `tiles/plan-ign-bati.pmtiles`, fabriqués par `scripts/plan-ign-tiles.py`), lue avant
 * data.geopf.fr : tuiles compressées (environ 40 % de données en moins) et, pour les
 * bâtiments, réduites à leurs deux couches (environ 10 fois moins). Contenu identique à
 * celui de l'IGN, octet pour octet.
 *
 * Hors de l'emprise ou des niveaux du fichier, ou si le fichier manque (développement local,
 * premier déploiement), la tuile est lue sur data.geopf.fr comme avant.
 */

import { PMTiles, type Header } from 'pmtiles';
import { parseTilesetDates, setTilesetInfo } from './data-sources.ts';

export type PlanIgnArchive = 'plan-ign' | 'plan-ign-bati';

const archives = new Map<PlanIgnArchive, PMTiles>();
const headers = new Map<PlanIgnArchive, Promise<Header | null>>();

function archiveUrl(name: PlanIgnArchive): string {
  const base = typeof import.meta.env?.BASE_URL === 'string' ? import.meta.env.BASE_URL : '/';
  return new URL(`${base}tiles/${name}.pmtiles`, window.location.href).toString();
}

function archive(name: PlanIgnArchive): PMTiles {
  let a = archives.get(name);
  if (!a) {
    a = new PMTiles(archiveUrl(name));
    archives.set(name, a);
  }
  return a;
}

/** Présence et dates de la copie du Plan IGN (mention des sources) ; jamais en échec. */
export async function loadPlanIgnStatus(): Promise<void> {
  const served = (await header('plan-ign')) !== null;
  setTilesetInfo('plan-ign', { served });
  if (!served) return;
  try {
    const metadata = await Promise.race([
      archive('plan-ign').getMetadata(),
      new Promise<never>((_, reject) => window.setTimeout(() => reject(new Error('délai dépassé')), 5000)),
    ]);
    setTilesetInfo('plan-ign', { served, ...parseTilesetDates(metadata) });
  } catch (err) {
    console.info('[SIG-Graticule] Dates de plan-ign.pmtiles illisibles :', err);
  }
}

/** En-tête du fichier (niveaux, emprise), `null` s'il n'est pas servi. Lu une fois. */
function header(name: PlanIgnArchive): Promise<Header | null> {
  let h = headers.get(name);
  if (!h) {
    h = (async () => {
      if (typeof window === 'undefined') return null;
      try {
        return await Promise.race([
          archive(name).getHeader(),
          new Promise<never>((_, reject) => window.setTimeout(() => reject(new Error('délai dépassé')), 8000)),
        ]);
      } catch (err) {
        console.info(`[SIG-Graticule] ${name}.pmtiles indisponible, tuiles lues sur data.geopf.fr :`, err);
        return null;
      }
    })();
    headers.set(name, h);
  }
  return h;
}

function tileBounds(z: number, x: number, y: number): [number, number, number, number] {
  const n = 2 ** z;
  const lon = (i: number) => (i / n) * 360 - 180;
  const lat = (j: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * j) / n))) * 180) / Math.PI;
  return [lon(x), lat(y + 1), lon(x + 1), lat(y)];
}

/**
 * Tuile `z/x/y` (MVT décompressé) lue dans le fichier, ou `null` : fichier absent, tuile hors
 * de l'emprise ou des niveaux, ou erreur de lecture. L'appelant lit alors data.geopf.fr.
 */
export async function readPlanIgnTile(name: PlanIgnArchive, z: number, x: number, y: number): Promise<ArrayBuffer | null> {
  const h = await header(name);
  if (!h || z < h.minZoom || z > h.maxZoom) return null;
  const [w, s, e, n] = tileBounds(z, x, y);
  // Le fichier contient, entières, toutes les tuiles qui touchent son emprise.
  if (e <= h.minLon || w >= h.maxLon || n <= h.minLat || s >= h.maxLat) return null;
  try {
    const res = await archive(name).getZxy(z, x, y);
    return res?.data && res.data.byteLength > 0 ? res.data : null;
  } catch {
    return null;
  }
}
