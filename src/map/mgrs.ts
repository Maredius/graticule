/**
 * `forward` du paquet mgrs. La version ESM est désignée explicitement : Node (tests) prendrait
 * sinon la version CommonJS, dont les exports nommés ne sont pas visibles.
 */
export { forward as toMgrs } from 'mgrs/dist/mgrs.esm.js';
