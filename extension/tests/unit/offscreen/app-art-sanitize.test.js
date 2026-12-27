// @ts-check
// App art sanitizer against the REAL decode path: a dedicated Worker,
// createImageBitmap and OffscreenCanvas. Each input picture is encoded by this
// browser at run time, so the suite carries no image file.

import { describe, it, expect } from '../../framework.js';
import { createAppArtSanitizer, handleAppArtSanitize } from '/offscreen/app-art-sanitize.js';
import { ART_LIMITS, checkArtFile, safeImageDataUri } from '/shared/app-art.js';
import { concat, fromBase64, toBase64, utf8 } from '/shared/bundle/bytes.js';

/** @typedef {import('/shared/app-art.js').ArtKind} ArtKind */

const CENTER = [200, 40, 60];

/**
 * A picture with a known centre colour on a dark field.
 * @param {number} width @param {number} height @param {'image/png'|'image/webp'} type
 * @returns {Promise<Uint8Array<ArrayBuffer>>}
 */
const encode = async (width, height, type) => {
  const canvas = new OffscreenCanvas(width, height);
  const context = /** @type {OffscreenCanvasRenderingContext2D} */ (canvas.getContext('2d'));
  context.fillStyle = 'rgb(10, 20, 30)';
  context.fillRect(0, 0, width, height);
  context.fillStyle = `rgb(${CENTER.join(', ')})`;
  context.fillRect(width / 4, height / 4, width / 2, height / 2);
  const blob = await canvas.convertToBlob({ type, quality: 0.9 });
  if (blob.type !== type) throw new Error(`this browser cannot encode ${type}`);
  return new Uint8Array(await blob.arrayBuffer());
};

/** @param {string} uri */
const uriBytes = (uri) => fromBase64(uri.slice(uri.indexOf(',') + 1));

/** @param {string} uri */
const decoded = async (uri) => {
  const type = uri.slice('data:'.length, uri.indexOf(';'));
  const bitmap = await createImageBitmap(new Blob([uriBytes(uri)], { type }));
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const context = /** @type {OffscreenCanvasRenderingContext2D} */ (canvas.getContext('2d'));
  context.drawImage(bitmap, 0, 0);
  const pixel = context.getImageData(bitmap.width >> 1, bitmap.height >> 1, 1, 1).data;
  const result = { type, width: bitmap.width, height: bitmap.height, center: [pixel[0], pixel[1], pixel[2]] };
  bitmap.close();
  return result;
};

/** @param {number[]} color */
const nearCenter = (color) => color.every((value, index) => Math.abs(value - CENTER[index]) <= 12);

/** @param {Uint8Array} bytes */
const crc32 = (bytes) => {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
};

/** @param {number} value */
const uint32 = (value) => Uint8Array.from([value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255]);

/** @param {string} name @param {Uint8Array} data */
const pngChunk = (name, data) => {
  const body = concat(utf8(name), data);
  return concat(uint32(data.length), body, uint32(crc32(body)));
};

// The PNG signature and the IHDR chunk take the first 33 bytes of a PNG file.
const PNG_HEAD_BYTES = 33;

/** @param {Uint8Array} bytes @param {string} needle */
const holds = (bytes, needle) => {
  const text = Array.from(bytes, (byte) => String.fromCharCode(byte)).join('');
  return text.includes(needle);
};

describe('app art sanitizer (real decode)', () => {
  const sanitizer = createAppArtSanitizer();

  it('decodes a PNG icon and gives back a 128 x 128 PNG data URI', async () => {
    const uri = await sanitizer.sanitize(await encode(300, 200, 'image/png'), 'icon');
    expect(safeImageDataUri(uri, 'icon')).toBe(uri);
    const picture = await decoded(/** @type {string} */ (uri));
    expect(picture.type).toBe('image/png');
    expect(picture.width).toBe(ART_LIMITS.icon.out);
    expect(picture.height).toBe(ART_LIMITS.icon.out);
    expect(nearCenter(picture.center)).toBe(true);
  });

  it('decodes a WebP preview and gives back a WebP data URI inside 640 x 360', async () => {
    const uri = await sanitizer.sanitize(await encode(1280, 720, 'image/webp'), 'preview');
    expect(safeImageDataUri(uri, 'preview')).toBe(uri);
    const picture = await decoded(/** @type {string} */ (uri));
    expect(picture.type).toBe('image/webp');
    expect(picture.width).toBe(ART_LIMITS.preview.outW);
    expect(picture.height).toBe(ART_LIMITS.preview.outH);
    expect(nearCenter(picture.center)).toBe(true);
  });

  it('does not enlarge a small preview, and answers the host message with the same result', async () => {
    const bytes = await encode(320, 180, 'image/webp');
    const uri = await sanitizer.sanitize(bytes, 'preview');
    const picture = await decoded(/** @type {string} */ (uri));
    expect([picture.width, picture.height]).toEqual([320, 180]);
    const reply = await handleAppArtSanitize({ kind: 'preview', bytesB64: toBase64(bytes) });
    expect(reply).toEqual({ ok: true, uri });
  });

  it('rejects an oversize picture: too many bytes, or sides over the limit', async () => {
    const real = await encode(64, 64, 'image/png');
    expect(typeof await sanitizer.sanitize(real, 'icon')).toBe('string');
    const heavy = concat(real, new Uint8Array(ART_LIMITS.icon.bytes + 1 - real.length));
    expect(heavy.length).toBe(ART_LIMITS.icon.bytes + 1);
    expect(await sanitizer.sanitize(heavy, 'icon')).toBe(null);
    expect(await handleAppArtSanitize({ kind: 'icon', bytesB64: toBase64(heavy) })).toEqual({ ok: true, uri: null });
    const wide = await encode(ART_LIMITS.icon.maxDim + 1, 16, 'image/png');
    expect(wide.length).toBeLessThan(ART_LIMITS.icon.bytes);
    expect(await sanitizer.sanitize(wide, 'icon')).toBe(null);
    expect(typeof await sanitizer.sanitize(wide, 'preview')).toBe('string');
  });

  it('rejects an SVG, with or without a script', async () => {
    for (const text of [
      '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64"/></svg>',
      '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><script>fetch("//x")</script></svg>',
    ]) {
      for (const kind of /** @type {ArtKind[]} */ (['icon', 'preview'])) {
        expect(await sanitizer.sanitize(utf8(text), kind)).toBe(null);
        expect(await handleAppArtSanitize({ kind, bytesB64: toBase64(utf8(text)) })).toEqual({ ok: true, uri: null });
      }
    }
  });

  it('a polyglot never passes its second payload: appended markup and metadata are gone', async () => {
    const real = await encode(96, 96, 'image/png');
    const markup = '<script>globalThis.PEERD_ART_POLYGLOT = 1</script>';
    const note = 'PEERD-ART-PRIVATE-NOTE';
    const polyglot = concat(
      real.slice(0, PNG_HEAD_BYTES),
      pngChunk('tEXt', utf8(`Comment\0${note}`)),
      real.slice(PNG_HEAD_BYTES),
      utf8(markup),
    );
    expect(holds(polyglot, markup) && holds(polyglot, note)).toBe(true);
    const uri = /** @type {string} */ (await sanitizer.sanitize(polyglot, 'icon'));
    expect(safeImageDataUri(uri, 'icon')).toBe(uri);
    const out = uriBytes(uri);
    expect(holds(out, '<script') || holds(out, 'PEERD_ART_POLYGLOT') || holds(out, note)).toBe(false);
    expect(nearCenter((await decoded(uri)).center)).toBe(true);
    // A page that only wears a PNG header: the header check passes, the decode fails.
    const mask = concat(real.slice(0, PNG_HEAD_BYTES), utf8(`<!doctype html>${markup}`));
    expect(checkArtFile(mask, 'icon').ok).toBe(true);
    expect(await sanitizer.sanitize(mask, 'icon')).toBe(null);
  });

  it('rejects a decompression bomb before any decode, and bounds the largest permitted picture', async () => {
    const side = ART_LIMITS.preview.maxDim * 2;
    const bomb = await encode(side, side, 'image/webp');
    // Small on disk, 64 megabytes of pixels once decoded.
    expect(bomb.length).toBeLessThan(ART_LIMITS.preview.bytes);
    expect(checkArtFile(bomb, 'preview')).toEqual({ ok: false, reason: 'dimensions' });
    let started = 0;
    const counting = createAppArtSanitizer({ startWorker: () => { started += 1; return null; } });
    expect(await counting.sanitize(bomb, 'preview')).toBe(null);
    expect(started).toBe(0);
    expect(await sanitizer.sanitize(bomb, 'preview')).toBe(null);
    expect(await handleAppArtSanitize({ kind: 'preview', bytesB64: toBase64(bomb) })).toEqual({ ok: true, uri: null });
    // A valid header that claims small sides over the pixel data of a large
    // picture: the result is nothing, or a picture inside the output box.
    const large = await encode(ART_LIMITS.preview.maxDim, 512, 'image/png');
    const header = concat(utf8('IHDR'), uint32(64), uint32(64), large.slice(24, 29));
    const lying = concat(large.slice(0, 12), header, uint32(crc32(header)), large.slice(PNG_HEAD_BYTES));
    expect(checkArtFile(lying, 'preview')).toEqual({ ok: true, type: 'image/png', width: 64, height: 64 });
    const fromLying = await sanitizer.sanitize(lying, 'preview');
    if (fromLying !== null) {
      const small = await decoded(fromLying);
      expect([small.width, small.height]).toEqual([64, 64]);
    }
    const largest = await encode(ART_LIMITS.preview.maxDim, ART_LIMITS.preview.maxDim, 'image/png');
    const uri = /** @type {string} */ (await sanitizer.sanitize(largest, 'preview'));
    expect(uri.length).toBeLessThan(ART_LIMITS.preview.uriChars + 1);
    const picture = await decoded(uri);
    expect([picture.width, picture.height]).toEqual([ART_LIMITS.preview.outH, ART_LIMITS.preview.outH]);
  });

  it('a cut, a 16-bit and an animated PNG give nothing or a picture inside the output box', async () => {
    const real = await encode(256, 256, 'image/png');
    const cut = await sanitizer.sanitize(real.slice(0, real.length >> 1), 'icon');
    if (cut !== null) expect((await decoded(cut)).width).toBe(ART_LIMITS.icon.out);
    // The largest sides at 16 bits a channel: 32 megabytes of samples in a small file.
    const side = ART_LIMITS.preview.maxDim;
    const rows = new Blob([new Uint8Array((1 + side * 8) * side)]).stream().pipeThrough(new CompressionStream('deflate'));
    const deep = concat(
      real.slice(0, 8),
      pngChunk('IHDR', concat(uint32(side), uint32(side), Uint8Array.from([16, 6, 0, 0, 0]))),
      pngChunk('IDAT', new Uint8Array(await new Response(rows).arrayBuffer())),
      pngChunk('IEND', new Uint8Array(0)),
    );
    expect(checkArtFile(deep, 'preview').ok).toBe(true);
    const fromDeep = /** @type {string} */ (await sanitizer.sanitize(deep, 'preview'));
    expect(safeImageDataUri(fromDeep, 'preview')).toBe(fromDeep);
    const picture = await decoded(fromDeep);
    expect([picture.width, picture.height]).toEqual([ART_LIMITS.preview.outH, ART_LIMITS.preview.outH]);
    const moving = concat(
      real.slice(0, PNG_HEAD_BYTES), pngChunk('acTL', concat(uint32(2), uint32(0))), real.slice(PNG_HEAD_BYTES),
    );
    let started = 0;
    const counting = createAppArtSanitizer({ startWorker: () => { started += 1; return null; } });
    expect(await counting.sanitize(moving, 'icon')).toBe(null);
    expect(started).toBe(0);
    expect(await sanitizer.sanitize(moving, 'icon')).toBe(null);
  });

  it('a turned JPEG keeps its turned sides, and a JPEG with an edited header never leaves the output box', async () => {
    const canvas = new OffscreenCanvas(300, 200);
    const context = /** @type {OffscreenCanvasRenderingContext2D} */ (canvas.getContext('2d'));
    context.fillStyle = `rgb(${CENTER.join(', ')})`;
    context.fillRect(0, 0, 300, 200);
    const jpeg = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 })).arrayBuffer());
    expect(checkArtFile(jpeg, 'preview')).toEqual({ ok: true, type: 'image/jpeg', width: 300, height: 200 });
    // An Exif segment with orientation 6: the decoder turns the picture by 90 degrees.
    const exif = Uint8Array.from([
      0xff, 0xe1, 0, 34, 0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8,
      0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0,
    ]);
    const turned = concat(jpeg.slice(0, 2), exif, jpeg.slice(2));
    expect(checkArtFile(turned, 'preview')).toEqual({ ok: true, type: 'image/jpeg', width: 300, height: 200 });
    const fromTurned = await sanitizer.sanitize(turned, 'preview');
    if (fromTurned !== null) {
      const picture = await decoded(fromTurned);
      expect([[300, 200], [200, 300]].some(([width, height]) => picture.width === width && picture.height === height)).toBe(true);
    }
    // The frame header claims twice the height that the scan data holds.
    let at = 2;
    while (jpeg[at + 1] < 0xc0 || jpeg[at + 1] > 0xc2) at += 2 + ((jpeg[at + 2] << 8) | jpeg[at + 3]);
    const lying = jpeg.slice();
    lying[at + 5] = 400 >> 8;
    lying[at + 6] = 400 & 255;
    expect(checkArtFile(lying, 'preview')).toEqual({ ok: true, type: 'image/jpeg', width: 300, height: 400 });
    const fromLying = await sanitizer.sanitize(lying, 'preview');
    if (fromLying !== null) {
      const picture = await decoded(fromLying);
      expect([picture.width, picture.height]).toEqual([270, ART_LIMITS.preview.outH]);
    }
  });

  it('answers each of many requests at one time, one decode after the other', async () => {
    const bytes = await encode(64, 64, 'image/png');
    const replies = await Promise.all(Array.from({ length: 24 }, () => handleAppArtSanitize({ kind: 'icon', bytesB64: toBase64(bytes) })));
    expect(replies.every((reply) => reply.ok === true && typeof reply.uri === 'string')).toBe(true);
    expect(new Set(replies.map((reply) => reply.uri)).size).toBe(1);
  });
});
