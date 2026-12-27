// @ts-check
// Service-worker relay to the keyless art sanitizer (offscreen/app-art-sanitize.js).
// why a relay: the service worker holds the vault key and never decodes an
// image from a peer. It sends the file bytes out and takes back one checked
// data URI, or null.

import * as artChecks from '/shared/app-art.js';
import { createAppArtStore } from './app-art-store.js';
import { toBase64 } from '/shared/bundle/bytes.js';

const { ART_LIMITS, checkArtFile, safeImageDataUri } = artChecks;
const APP_ART_SANITIZE_MESSAGE = 'app-art/sanitize';

/**
 * @param {Object} deps
 * @param {() => Promise<void>} deps.ensureHost  create the keyless host if absent
 * @param {(message: object) => Promise<any>} deps.sendMessage  runtime message to that host
 */
export const makeAppArtClient = ({ ensureHost, sendMessage }) => {
  if (typeof ensureHost !== 'function' || typeof sendMessage !== 'function') {
    throw new TypeError('app-art-client-config-invalid');
  }
  return Object.freeze({
    /**
     * @param {unknown} bytes @param {unknown} kind
     * @returns {Promise<string|null>}
     */
    sanitize: async (bytes, kind) => {
      try {
        if (!checkArtFile(bytes, kind).ok) return null;
        const artKind = /** @type {import('/shared/app-art.js').ArtKind} */ (kind);
        const file = /** @type {Uint8Array} */ (bytes);
        if (file.length > ART_LIMITS[artKind].bytes) return null;
        await ensureHost();
        const reply = await sendMessage({
          type: APP_ART_SANITIZE_MESSAGE, kind: artKind, bytesB64: toBase64(file),
        });
        return reply?.ok === true ? safeImageDataUri(reply.uri, artKind) : null;
      } catch { return null; }
    },
  });
};

/** @typedef {{
 *   checks: typeof import('/shared/app-art.js'),
 *   store: ReturnType<typeof createAppArtStore>,
 *   sanitize: (bytes: Uint8Array, kind: import('/shared/app-art.js').ArtKind) => Promise<string|null>,
 * }} AppArtHost */

/**
 * Everything the app client needs for art, in one injected object.
 * @param {Object} deps
 * @param {Parameters<typeof createAppArtStore>[0]['idb']} deps.idb
 * @param {() => Promise<void>} deps.ensureHost
 * @param {(message: object) => Promise<any>} deps.sendMessage
 * @returns {AppArtHost}
 */
export const makeAppArtHost = ({ idb, ensureHost, sendMessage }) => Object.freeze({
  checks: artChecks,
  store: createAppArtStore({ idb }),
  sanitize: makeAppArtClient({ ensureHost, sendMessage }).sanitize,
});
