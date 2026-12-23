// @ts-check
// Checks for an app's optional icon and preview picture. Art from a peer is
// untrusted input: this module reads headers only and never decodes pixels.
// why no DOM and no imports: the service worker, the keyless decode worker and
// the pages all use the same checks.

/** @typedef {'icon'|'preview'} ArtKind */
/** @typedef {'image/png'|'image/jpeg'|'image/webp'} ArtType */
/** @typedef {{sha256:string, size:number, type:ArtType}} CardArtEntry */
/** @typedef {{icon?:CardArtEntry, preview?:CardArtEntry}} CardArt */

export const ART_LIMITS = Object.freeze({
  icon: Object.freeze({ bytes: 65536, maxDim: 1024, out: 128, uriChars: 44000 }),
  preview: Object.freeze({ bytes: 262144, maxDim: 2048, outW: 640, outH: 360, uriChars: 131000 }),
});

export const ART_KINDS = Object.freeze(/** @type {ArtKind[]} */ (['icon', 'preview']));
const ART_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const DATA_URI = /^data:image\/(png|webp|jpeg);base64,[A-Za-z0-9+/]+=*$/;
const HEX_64 = /^[a-f0-9]{64}$/;

/** @param {unknown} kind @returns {kind is ArtKind} */
const isKind = (kind) => kind === 'icon' || kind === 'preview';

/** @param {Uint8Array} bytes @param {number} at @param {string} tag */
const hasTag = (bytes, at, tag) => at + tag.length <= bytes.length
  && Array.from(tag).every((char, index) => bytes[at + index] === char.charCodeAt(0));

/** @param {Uint8Array} bytes @param {number} at */
const u32be = (bytes, at) => ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
/** @param {Uint8Array} bytes @param {number} at */
const u32le = (bytes, at) => (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0;
/** @param {Uint8Array} bytes @param {number} at */
const u24le = (bytes, at) => bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16);

/**
 * The type by magic bytes only. A file name or a declared type is never used.
 * @param {unknown} bytes
 * @returns {ArtType|null}
 */
export const sniffImageType = (bytes) => {
  if (!(bytes instanceof Uint8Array)) return null;
  if (bytes.length >= 8 && PNG_SIGNATURE.every((value, index) => bytes[index] === value)) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12 && hasTag(bytes, 0, 'RIFF') && hasTag(bytes, 8, 'WEBP')) return 'image/webp';
  return null;
};

/** @param {Uint8Array} bytes @returns {Array<{tag:string, at:number, size:number}>} */
const pngChunks = (bytes) => {
  const chunks = [];
  let at = 8;
  while (at + 8 <= bytes.length) {
    const size = u32be(bytes, at);
    chunks.push({ tag: String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]), at: at + 8, size });
    at += 12 + size;
  }
  return chunks;
};

/** @param {Uint8Array} bytes @returns {Array<{tag:string, at:number, size:number}>} */
const webpChunks = (bytes) => {
  const chunks = [];
  let at = 12;
  while (at + 8 <= bytes.length) {
    const size = u32le(bytes, at + 4);
    chunks.push({ tag: String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]), at: at + 8, size });
    at += 8 + size + (size % 2);
  }
  return chunks;
};

/** @param {Uint8Array} bytes @returns {{width:number,height:number}|null} */
const jpegDimensions = (bytes) => {
  let at = 2;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1];
    if (marker === 0xff) { at += 1; continue; }
    if (marker === 0xda || marker === 0xd9) return null;
    const size = (bytes[at + 2] << 8) | bytes[at + 3];
    if (size < 2) return null;
    const frame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (frame) {
      if (at + 9 > bytes.length) return null;
      return { height: (bytes[at + 5] << 8) | bytes[at + 6], width: (bytes[at + 7] << 8) | bytes[at + 8] };
    }
    at += 2 + size;
  }
  return null;
};

/** @param {Uint8Array} bytes @returns {{width:number,height:number}|null} */
const webpDimensions = (bytes) => {
  const first = webpChunks(bytes)[0];
  if (!first) return null;
  const at = first.at;
  if (first.tag === 'VP8X' && at + 10 <= bytes.length) {
    return { width: u24le(bytes, at + 4) + 1, height: u24le(bytes, at + 7) + 1 };
  }
  if (first.tag === 'VP8L' && at + 5 <= bytes.length && bytes[at] === 0x2f) {
    const bits = u32le(bytes, at + 1);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (first.tag === 'VP8 ' && at + 10 <= bytes.length
      && bytes[at + 3] === 0x9d && bytes[at + 4] === 0x01 && bytes[at + 5] === 0x2a) {
    return {
      width: (bytes[at + 6] | (bytes[at + 7] << 8)) & 0x3fff,
      height: (bytes[at + 8] | (bytes[at + 9] << 8)) & 0x3fff,
    };
  }
  return null;
};

/**
 * The size the file header claims. The decoder checks it again after decode.
 * @param {Uint8Array} bytes @param {ArtType|null} type
 * @returns {{width:number,height:number}|null}
 */
export const imageDimensions = (bytes, type) => {
  if (!(bytes instanceof Uint8Array)) return null;
  if (type === 'image/png') {
    if (bytes.length < 24 || u32be(bytes, 8) !== 13 || !hasTag(bytes, 12, 'IHDR')) return null;
    return { width: u32be(bytes, 16), height: u32be(bytes, 20) };
  }
  if (type === 'image/jpeg') return jpegDimensions(bytes);
  if (type === 'image/webp') return webpDimensions(bytes);
  return null;
};

/** @param {Uint8Array} bytes @param {ArtType|null} type */
export const isAnimated = (bytes, type) => {
  if (!(bytes instanceof Uint8Array)) return false;
  if (type === 'image/png') {
    return pngChunks(bytes).some(({ tag }) => tag === 'acTL' || tag === 'fcTL' || tag === 'fdAT');
  }
  if (type === 'image/webp') {
    const chunks = webpChunks(bytes);
    const first = chunks[0];
    const flagged = first?.tag === 'VP8X' && first.at < bytes.length && (bytes[first.at] & 0x02) !== 0;
    return flagged || chunks.some(({ tag }) => tag === 'ANIM' || tag === 'ANMF');
  }
  return false;
};

/**
 * @param {unknown} bytes @param {unknown} kind
 * @returns {{ok:true,type:ArtType,width:number,height:number}|{ok:false,reason:string}}
 */
export const checkArtFile = (bytes, kind) => {
  if (!isKind(kind)) return { ok: false, reason: 'kind' };
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return { ok: false, reason: 'empty' };
  const limits = ART_LIMITS[kind];
  if (bytes.length > limits.bytes) return { ok: false, reason: 'too-large' };
  const type = sniffImageType(bytes);
  if (!type) return { ok: false, reason: 'type' };
  const size = imageDimensions(bytes, type);
  if (!size) return { ok: false, reason: 'header' };
  const inRange = (/** @type {number} */ value) => Number.isInteger(value) && value >= 1 && value <= limits.maxDim;
  if (!inRange(size.width) || !inRange(size.height)) return { ok: false, reason: 'dimensions' };
  if (isAnimated(bytes, type)) return { ok: false, reason: 'animated' };
  return { ok: true, type, width: size.width, height: size.height };
};

/** @param {Uint8Array|string} bytes sha256 hex of the bytes, or of the UTF-8 text */
export const artDigest = async (bytes) => {
  const data = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : new Uint8Array(bytes);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return Array.from(hash, (value) => value.toString(16).padStart(2, '0')).join('');
};

/**
 * The one gate before a picture string reaches a store or an img element.
 * @param {unknown} value @param {unknown} kind
 * @returns {string|null}
 */
export const safeImageDataUri = (value, kind) => (isKind(kind) && typeof value === 'string'
  && value.length <= ART_LIMITS[kind].uriChars && DATA_URI.test(value) ? value : null);

/** @param {unknown} entry @param {ArtKind} kind */
const cardEntryWellFormed = (entry, kind) => {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const value = /** @type {Record<string, unknown>} */ (entry);
  const keys = Object.keys(value);
  return keys.length === 3 && typeof value.sha256 === 'string' && HEX_64.test(value.sha256)
    && typeof value.size === 'number' && Number.isInteger(value.size)
    && value.size >= 1 && value.size <= ART_LIMITS[kind].bytes
    && typeof value.type === 'string' && ART_TYPES.has(value.type);
};

/**
 * The art field of a signed card: hashes only, at least one kind, no other key.
 * @param {unknown} art
 * @returns {art is CardArt}
 */
export const cardArtWellFormed = (art) => {
  if (!art || typeof art !== 'object' || Array.isArray(art)) return false;
  const value = /** @type {Record<string, unknown>} */ (art);
  const keys = Object.keys(value);
  return keys.length >= 1 && keys.every((key) => isKind(key) && cardEntryWellFormed(value[key], key));
};

/**
 * The card entry for one declared file, or null when the file fails a check.
 * @param {unknown} bytes @param {ArtKind} kind
 * @returns {Promise<CardArtEntry|null>}
 */
export const cardArtEntry = async (bytes, kind) => {
  const checked = checkArtFile(bytes, kind);
  if (!checked.ok) return null;
  const file = /** @type {Uint8Array} */ (bytes);
  return { sha256: await artDigest(file), size: file.length, type: checked.type };
};

/**
 * The art field for a signed card, from the files a share publishes. A missing
 * or refused file gives no art for that kind; the share still goes on.
 * @param {Record<string, unknown>} files
 * @param {{icon?:string|null, preview?:string|null}} declared the paths peerd.json names
 * @returns {Promise<CardArt|null>}
 */
export const cardArtForFiles = async (files, declared) => {
  /** @type {CardArt} */
  const art = {};
  for (const kind of ART_KINDS) {
    const path = declared?.[kind];
    const entry = typeof path === 'string' && Object.hasOwn(files, path) ? await cardArtEntry(files[path], kind) : null;
    if (entry) art[kind] = entry;
  }
  return Object.keys(art).length ? art : null;
};

/**
 * The digests a catalog record keeps: sha256 hex per kind, no image data.
 * @param {unknown} art
 * @returns {{icon?:string, preview?:string}|null}
 */
export const recordArtDigests = (art) => {
  if (!art || typeof art !== 'object' || Array.isArray(art)) return null;
  const value = /** @type {Record<string, unknown>} */ (art);
  /** @type {{icon?:string, preview?:string}} */
  const clean = {};
  for (const kind of ART_KINDS) {
    const digest = value[kind];
    if (typeof digest === 'string' && HEX_64.test(digest)) clean[kind] = digest;
  }
  return Object.keys(clean).length ? clean : null;
};
