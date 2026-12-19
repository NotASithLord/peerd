// @ts-check
// In-page cache of app pictures, keyed by the digest the app record carries.
// why by digest: a record whose art changed names a new digest, so an old
// picture is never shown for it.

import m from '/vendor/mithril/mithril.js';
import { ART_KINDS, artDigest, recordArtDigests, safeImageDataUri } from '/shared/app-art.js';

const MAX_IDS_PER_REQUEST = 60;
/** @type {Map<string, string>} */
const pictures = new Map();
/** @type {Set<string>} */
const asked = new Set();

/** @typedef {{id?:unknown, art?:unknown, thumbnail?:unknown, name?:unknown}} ArtApp */

/** @param {ArtApp|null|undefined} app @returns {{icon?:string, preview?:string}|null} */
const localDigests = (app) => (typeof app?.id === 'string' && app.id ? recordArtDigests(app.art) : null);

/**
 * The pictures for one app, from the cache. An app that is not on this
 * computer (no local id) never has a picture, whatever its card says.
 * @param {ArtApp|null|undefined} app
 * @returns {{icon?:string, preview?:string}}
 */
export const artFor = (app) => {
  /** @type {{icon?:string, preview?:string}} */
  const art = {};
  if (typeof app?.id !== 'string' || !app.id) return art;
  const digests = localDigests(app) ?? {};
  for (const kind of ART_KINDS) {
    const uri = safeImageDataUri(pictures.get(digests[kind] ?? ''), kind);
    if (uri) art[kind] = uri;
  }
  if (!art.preview) {
    const thumbnail = safeImageDataUri(app.thumbnail, 'preview');
    if (thumbnail) art.preview = thumbnail;
  }
  return art;
};

/**
 * Ask 'apps/art' for the pictures that are not in the cache, then redraw.
 * @param {(message:{type:string, appIds:string[]})=>Promise<any>} send
 * @param {ReadonlyArray<ArtApp>|null|undefined} apps
 * @param {()=>void} [redraw]
 */
export const primeAppArt = async (send, apps, redraw = m.redraw) => {
  /** @type {Map<string, string[]>} */
  const missing = new Map();
  for (const app of apps ?? []) {
    const digests = Object.values(localDigests(app) ?? {});
    if (digests.some((digest) => !pictures.has(digest) && !asked.has(digest))) {
      for (const digest of digests) asked.add(digest);
      missing.set(/** @type {string} */ (app.id), digests);
    }
  }
  if (!missing.size) return;
  const ids = [...missing.keys()];
  let added = false;
  for (let at = 0; at < ids.length; at += MAX_IDS_PER_REQUEST) {
    const batch = ids.slice(at, at + MAX_IDS_PER_REQUEST);
    // why: a refused request (a locked vault) must not hide the pictures until
    // the page loads again. The next call asks again.
    const askAgain = () => { for (const id of batch) for (const digest of missing.get(id) ?? []) asked.delete(digest); };
    try {
      const reply = await send({ type: 'apps/art', appIds: batch });
      if (reply?.ok !== true || !reply.art || typeof reply.art !== 'object') { askAgain(); continue; }
      for (const stored of Object.values(reply.art)) {
        for (const kind of ART_KINDS) {
          const uri = safeImageDataUri(/** @type {Record<string, unknown>} */ (stored ?? {})[kind], kind);
          if (!uri) continue;
          pictures.set(await artDigest(uri), uri);
          added = true;
        }
      }
    } catch { askAgain(); }
  }
  if (added) redraw();
};

/** Forget every picture. For tests. */
export const clearAppArtCache = () => {
  pictures.clear();
  asked.clear();
};
