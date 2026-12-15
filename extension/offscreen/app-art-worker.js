// @ts-check
// One-picture decode realm. It receives bytes and a kind only: no browser API,
// no network, no storage and no key. The host stops it after one answer.

import { decodeAppArt } from './app-art-sanitize.js';

self.onmessage = async (event) => {
  const { bytes, kind } = /** @type {{bytes?:unknown, kind?:unknown}} */ (event.data ?? {});
  const uri = await decodeAppArt(bytes, kind, {
    createImageBitmap: (blob) => createImageBitmap(blob),
    createCanvas: (width, height) => /** @type {any} */ (new OffscreenCanvas(width, height)),
  });
  self.postMessage({ uri });
  self.close();
};
