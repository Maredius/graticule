/**
 * Chargement d'une tuile vectorielle, indépendant d'OpenLayers (testé dans `tests/`).
 *
 * 1. Copie du site (PMTiles), si elle est donnée. Une lecture, un décodage ou un traitement
 *    en échec n'est pas fatal : la tuile est alors lue sur le service, comme si la copie
 *    n'existait pas.
 * 2. Service (data.geopf.fr) : délai par essai (temps où la page était disponible, voir
 *    `fetch-timeout.ts`), puis nouveaux essais après chaque délai de `retryDelaysMs` sur
 *    erreur réseau, délai dépassé, 429, 5xx, ou réponse illisible (décodage ou traitement en
 *    échec). Une tuile absente (204, 404) est une tuile vide, pas une erreur. Un autre statut
 *    (403…) arrête les essais.
 * 3. Échec définitif : `fail` est appelé, une seule fois, quoi qu'il arrive (même sur une
 *    erreur imprévue), pour que la tuile ne reste jamais « en chargement ».
 */

import { abortableDelay, attemptController, patientTimeout } from './fetch-timeout.ts';

export interface VectorTileLoadOptions {
  url: string;
  /** Tuile de la copie du site, `null` si elle n'y est pas. */
  readArchive?: () => Promise<ArrayBuffer | null>;
  /**
   * Décode les octets (tampon vide : tuile vide), traite les objets et les remet à la tuile.
   * Une exception (ou une promesse rejetée) compte comme une réponse illisible.
   */
  deliver: (buf: ArrayBuffer) => void | Promise<void>;
  /** Échec définitif. */
  fail: () => void;
  /** Signalé avant chaque nouvel essai. */
  onRetry?: () => void;
  timeoutMs?: number;
  retryDelaysMs?: readonly number[];
  /** Pour les tests. */
  fetchImpl?: typeof fetch;
  timeout?: (ctrl: AbortController, ms: number) => () => void;
  sleep?: (ms: number) => Promise<void>;
}

export type VectorTileLoadResult = 'archive' | 'network' | 'failed';

export const VECTOR_TILE_TIMEOUT_MS = 10000;
export const VECTOR_TILE_RETRY_DELAYS_MS: readonly number[] = [500, 1500, 3000];

export async function loadVectorTile(options: VectorTileLoadOptions): Promise<VectorTileLoadResult> {
  try {
    if (await loadFromArchive(options)) return 'archive';
    if (await loadFromNetwork(options)) return 'network';
  } catch (err) {
    console.warn('[SIG-Graticule] tuile en échec :', options.url, err);
  }
  try {
    options.fail();
  } catch (err) {
    console.warn('[SIG-Graticule] signalement d’échec de tuile en erreur :', err);
  }
  return 'failed';
}

async function loadFromArchive(options: VectorTileLoadOptions): Promise<boolean> {
  if (!options.readArchive) return false;
  try {
    const buf = await options.readArchive();
    if (!buf) return false;
    await options.deliver(buf);
    return true;
  } catch (err) {
    console.warn('[SIG-Graticule] tuile de la copie du site illisible, lue sur le service :', options.url, err);
    return false;
  }
}

async function loadFromNetwork(options: VectorTileLoadOptions): Promise<boolean> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const delays = options.retryDelaysMs ?? VECTOR_TILE_RETRY_DELAYS_MS;
  const sleep = options.sleep ?? ((ms: number) => abortableDelay(ms));
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    const { signal, done } = attemptController(
      options.timeoutMs ?? VECTOR_TILE_TIMEOUT_MS,
      undefined,
      options.timeout ?? patientTimeout,
    );
    try {
      const res = await fetchImpl(options.url, { mode: 'cors', signal });
      if (res.ok || res.status === 204 || res.status === 404) {
        const buf = res.status === 404 || res.status === 204 ? new ArrayBuffer(0) : await res.arrayBuffer();
        // Fin du délai : le décodage et le traitement ne dépendent plus du réseau.
        done();
        await options.deliver(buf);
        return true;
      }
      if (res.status !== 429 && res.status < 500) return false;
    } catch (err) {
      // Erreur réseau, délai dépassé ou réponse illisible : nouvel essai.
      if (attempt === delays.length) console.warn('[SIG-Graticule] tuile en échec :', options.url, err);
    } finally {
      done();
    }
    if (attempt < delays.length) {
      options.onRetry?.();
      await sleep(delays[attempt]);
    }
  }
  return false;
}
