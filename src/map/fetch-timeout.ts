/**
 * Délais d'abandon des requêtes réseau (tuiles vectorielles, WFS).
 *
 * Le délai ne compte que le temps où la page était disponible. Pendant le dessin des tuiles,
 * la page peut rester occupée plusieurs secondes : une minuterie simple expirait alors avant
 * que la réponse, déjà arrivée, ait pu être lue, et la requête était jetée puis refaite
 * (trois fois de suite au premier affichage). Ici, une seconde où la page a pris plus d'une
 * demi-seconde de retard ne compte pas.
 */

/** Interrompt `ctrl` après `ms` de temps disponible ; renvoie la fonction qui arrête le décompte. */
export function patientTimeout(ctrl: AbortController, ms: number): () => void {
  const step = 1000;
  let waited = 0;
  let last = performance.now();
  const timer = globalThis.setInterval(() => {
    const now = performance.now();
    if (now - last < step + 500) waited += now - last;
    last = now;
    if (waited >= ms) {
      globalThis.clearInterval(timer);
      ctrl.abort(new DOMException('délai dépassé', 'TimeoutError'));
    }
  }, step);
  return () => globalThis.clearInterval(timer);
}

/**
 * Contrôleur d'un essai : interrompu après `ms` (voir `patientTimeout`) ou dès que `parent`
 * l'est. `done()` arrête le décompte et se détache de `parent` ; à appeler en fin d'essai.
 */
export function attemptController(
  ms: number,
  parent?: AbortSignal,
  timeout: (ctrl: AbortController, ms: number) => () => void = patientTimeout,
): { signal: AbortSignal; done: () => void } {
  const ctrl = new AbortController();
  const onParentAbort = () => ctrl.abort(parent?.reason);
  if (parent?.aborted) onParentAbort();
  else parent?.addEventListener('abort', onParentAbort, { once: true });
  const stopTimer = timeout(ctrl, ms);
  return {
    signal: ctrl.signal,
    done: () => {
      stopTimer();
      parent?.removeEventListener('abort', onParentAbort);
    },
  };
}

/** Attente de `ms`, écourtée (rejet) si `signal` est interrompu. */
export function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
