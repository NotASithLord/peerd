// @ts-check
// Sanitized app art, one row for each app, outside the app catalog.
// why not the catalog: the catalog is one row that the kernel reads at cold
// start and rewrites on each change. It holds art digests only.

import { ART_KINDS, safeImageDataUri } from '/shared/app-art.js';

const STORE = 'apps';
/** @param {string} appId */
export const appArtKey = (appId) => `app-art:${appId}`;

/** @typedef {{icon?:string, preview?:string}} StoredArt */

/** @param {unknown} value @returns {StoredArt} */
const cleanArt = (value) => {
  /** @type {StoredArt} */
  const clean = {};
  if (!value || typeof value !== 'object') return clean;
  for (const kind of ART_KINDS) {
    const uri = safeImageDataUri(/** @type {Record<string, unknown>} */ (value)[kind], kind);
    if (uri) clean[kind] = uri;
  }
  return clean;
};

/**
 * @param {{idb:{get:(store:string,key:string)=>Promise<any>, put:(store:string,row:any)=>Promise<any>,
 *   del:(store:string,key:string)=>Promise<any>}}} deps
 */
export const createAppArtStore = ({ idb }) => {
  if (typeof idb?.get !== 'function' || typeof idb?.put !== 'function' || typeof idb?.del !== 'function') {
    throw new TypeError('app-art-store-idb-invalid');
  }
  const remove = (/** @type {string} */ appId) => idb.del(STORE, appArtKey(appId));
  return Object.freeze({
    /** @param {readonly string[]} appIds @returns {Promise<Record<string, StoredArt>>} */
    get: async (appIds) => {
      /** @type {Record<string, StoredArt>} */
      const found = {};
      for (const appId of appIds) {
        const art = cleanArt((await idb.get(STORE, appArtKey(appId)))?.value);
        if (Object.keys(art).length) found[appId] = art;
      }
      return found;
    },
    /** why: only checked data URIs are written; an empty result removes the row.
     * @param {string} appId @param {unknown} art @returns {Promise<StoredArt>} */
    set: async (appId, art) => {
      const clean = cleanArt(art);
      if (Object.keys(clean).length) await idb.put(STORE, { key: appArtKey(appId), value: clean });
      else await remove(appId);
      return clean;
    },
    delete: remove,
  });
};
