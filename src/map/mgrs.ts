/**
 * `forward` du paquet mgrs, importé une seule fois. Vite lit sa version ESM (exports nommés) ;
 * Node (tests) lit sa version CommonJS, dont les exports ne sont visibles que sous `default`.
 */
import * as mgrs from 'mgrs';

type Mgrs = typeof mgrs;
const lib: Mgrs = typeof mgrs.forward === 'function' ? mgrs : (mgrs as unknown as { default: Mgrs }).default;

export const toMgrs: Mgrs['forward'] = (...args) => lib.forward(...args);
