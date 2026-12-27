// @ts-check
// Decode and re-encode an app's icon or preview picture in a keyless context.
// why here: art from a peer is untrusted input. The service worker holds the
// vault key, so it never decodes an image. This module runs in the offscreen
// document (Chrome) or the background page (Firefox) and starts one dedicated
// Worker for each picture. The Worker has no key, no chrome.* and no network.

import { ART_LIMITS, checkArtFile, safeImageDataUri } from '/shared/app-art.js';
import { base64ByteLength, fromBase64, toBase64 } from '/shared/bundle/bytes.js';

export const APP_ART_SANITIZE_MESSAGE = 'app-art/sanitize';
export const APP_ART_TIME_LIMIT_MS = 5_000;

/** @typedef {import('/shared/app-art.js').ArtKind} ArtKind */
/** @typedef {{width:number, height:number, close?:()=>void}} DecodedBitmap */
/** @typedef {{
 *   createImageBitmap: (blob: Blob) => Promise<DecodedBitmap>,
 *   createCanvas: (width: number, height: number) => {
 *     getContext: (kind: '2d') => { drawImage: (...args: any[]) => void } | null,
 *     convertToBlob: (options: {type: string, quality?: number}) => Promise<Blob>,
 *   },
 * }} DecodeDeps */

/** @param {number} width @param {number} height @param {ArtKind} kind */
const outputBox = (width, height, kind) => {
  if (kind === 'icon') {
    const side = ART_LIMITS.icon.out;
    const scale = Math.max(side / width, side / height);
    const drawWidth = width * scale;
    const drawHeight = height * scale;
    return {
      width: side, height: side,
      draw: [(side - drawWidth) / 2, (side - drawHeight) / 2, drawWidth, drawHeight],
    };
  }
  const { outW, outH } = ART_LIMITS.preview;
  const scale = Math.min(1, outW / width, outH / height);
  const boxWidth = Math.max(1, Math.round(width * scale));
  const boxHeight = Math.max(1, Math.round(height * scale));
  return { width: boxWidth, height: boxHeight, draw: [0, 0, boxWidth, boxHeight] };
};

const ENCODINGS = Object.freeze({
  icon: [{ type: 'image/png' }],
  preview: [
    { type: 'image/webp', quality: 0.8 },
    { type: 'image/webp', quality: 0.6 },
    { type: 'image/png' },
  ],
});

/**
 * The decode step. It runs inside the dedicated Worker.
 * @param {unknown} bytes @param {unknown} kind @param {DecodeDeps} deps
 * @returns {Promise<string|null>} a checked data URI, or null on any failure
 */
export const decodeAppArt = async (bytes, kind, deps) => {
  const checked = checkArtFile(bytes, kind);
  if (!checked.ok) return null;
  const artKind = /** @type {ArtKind} */ (kind);
  /** @type {DecodedBitmap|null} */
  let bitmap = null;
  try {
    bitmap = await deps.createImageBitmap(
      new Blob([/** @type {Uint8Array<ArrayBuffer>} */ (bytes)], { type: checked.type }),
    );
    const { width, height } = bitmap;
    const { maxDim } = ART_LIMITS[artKind];
    const inRange = (/** @type {number} */ value) => Number.isInteger(value) && value >= 1 && value <= maxDim;
    if (!inRange(width) || !inRange(height)) return null;
    // why the turned case: a JPEG orientation tag swaps the decoded sides.
    const same = width === checked.width && height === checked.height;
    const turned = checked.type === 'image/jpeg' && width === checked.height && height === checked.width;
    if (!same && !turned) return null;
    const box = outputBox(width, height, artKind);
    const canvas = deps.createCanvas(box.width, box.height);
    const context = canvas.getContext('2d');
    if (!context) return null;
    context.drawImage(bitmap, ...box.draw);
    for (const encoding of ENCODINGS[artKind]) {
      const blob = await canvas.convertToBlob(encoding);
      // why: a browser without WebP output answers with another type.
      if (blob.type !== encoding.type) continue;
      const uri = safeImageDataUri(
        `data:${encoding.type};base64,${toBase64(new Uint8Array(await blob.arrayBuffer()))}`, artKind,
      );
      if (uri) return uri;
    }
    return null;
  } catch {
    return null;
  } finally {
    try { bitmap?.close?.(); } catch {}
  }
};

/** @typedef {{postMessage:(message:any)=>void, terminate:()=>void,
 *   onmessage:((event:{data:any})=>void)|null, onerror:((event:unknown)=>void)|null}} ArtWorker */

/** @returns {ArtWorker|null} */
const startAppArtWorker = () => {
  const scope = /** @type {{Worker?:unknown, OffscreenCanvas?:unknown, createImageBitmap?:unknown}} */ (globalThis);
  if (typeof scope.Worker !== 'function' || typeof scope.OffscreenCanvas !== 'function'
      || typeof scope.createImageBitmap !== 'function') return null;
  return /** @type {ArtWorker} */ (/** @type {unknown} */ (new Worker(
    new URL('./app-art-worker.js', import.meta.url), { type: 'module', name: 'peerd-app-art' },
  )));
};

/**
 * One decode at a time, each in a new Worker that is stopped at the time limit.
 * @param {{startWorker?:()=>ArtWorker|null, timeoutMs?:number,
 *   setTimeoutFn?:typeof setTimeout, clearTimeoutFn?:typeof clearTimeout}} [deps]
 */
export const createAppArtSanitizer = ({
  startWorker = startAppArtWorker, timeoutMs = APP_ART_TIME_LIMIT_MS,
  setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout,
} = {}) => {
  /** @type {Promise<unknown>} */
  let tail = Promise.resolve();
  /** @param {Uint8Array} bytes @param {ArtKind} kind @returns {Promise<string|null>} */
  const runOne = (bytes, kind) => new Promise((resolve) => {
    /** @type {ArtWorker|null} */
    let worker = null;
    let settled = false;
    /** @type {{timer?: ReturnType<typeof setTimeout>}} */
    const limit = {};
    const finish = (/** @type {string|null} */ value) => {
      if (settled) return;
      settled = true;
      clearTimeoutFn(limit.timer);
      try { worker?.terminate(); } catch {}
      resolve(value);
    };
    limit.timer = setTimeoutFn(() => finish(null), timeoutMs);
    try {
      worker = startWorker();
      if (!worker) { finish(null); return; }
      worker.onmessage = (event) => finish(safeImageDataUri(event?.data?.uri, kind));
      worker.onerror = () => finish(null);
      worker.postMessage({ bytes, kind });
    } catch { finish(null); }
  });
  return Object.freeze({
    /** @param {unknown} bytes @param {unknown} kind @returns {Promise<string|null>} */
    sanitize: (bytes, kind) => {
      if (!checkArtFile(bytes, kind).ok) return Promise.resolve(null);
      const run = tail.then(() => runOne(/** @type {Uint8Array} */ (bytes), /** @type {ArtKind} */ (kind)));
      tail = run.then(() => {}, () => {});
      return run;
    },
  });
};

/** @type {ReturnType<typeof createAppArtSanitizer>|null} */
let sharedSanitizer = null;

/**
 * The message handler of the keyless host. The caller checks the sender.
 * @param {{bytesB64?:unknown, kind?:unknown}} message
 * @returns {Promise<{ok:true, uri:string|null}>}
 */
export const handleAppArtSanitize = async (message) => {
  const kind = message?.kind;
  const encoded = message?.bytesB64;
  if ((kind !== 'icon' && kind !== 'preview') || typeof encoded !== 'string') return { ok: true, uri: null };
  try {
    if (base64ByteLength(encoded) > ART_LIMITS[kind].bytes) return { ok: true, uri: null };
    sharedSanitizer ??= createAppArtSanitizer();
    return { ok: true, uri: await sharedSanitizer.sanitize(fromBase64(encoded), kind) };
  } catch { return { ok: true, uri: null }; }
};
