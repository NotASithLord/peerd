import { describe, expect, test } from 'bun:test';
import {
  ART_LIMITS, artDigest, cardArtEntry, cardArtWellFormed, checkArtFile, imageDimensions,
  isAnimated, recordArtDigests, safeImageDataUri, sniffImageType,
} from '../../extension/shared/app-art.js';
import {
  decodeAppArt, createAppArtSanitizer, handleAppArtSanitize,
} from '../../extension/offscreen/app-art-sanitize.js';
import { makeAppArtClient } from '../../extension/background/app-art-client.js';
import { appArtKey, createAppArtStore } from '../../extension/background/app-art-store.js';
import { declaredArt } from '../../extension/shared/app-declaration.js';
import { buildAppManifest, parseAppManifest } from '../../extension/peerd-engine/app-manifest.js';
import {
  gif, html, jpeg, padded, png, SAFE_PNG_URI, SAFE_WEBP_URI, svgWithScript,
  webpExtended, webpLossless, webpLossy,
} from './app-art-fixtures.ts';

describe('app art file checks', () => {
  test('the type comes from magic bytes only', () => {
    expect(sniffImageType(png(1, 1))).toBe('image/png');
    expect(sniffImageType(jpeg(1, 1))).toBe('image/jpeg');
    expect(sniffImageType(webpExtended(1, 1))).toBe('image/webp');
    for (const refused of [svgWithScript, gif, html, new Uint8Array(0), 'data', null]) {
      expect(sniffImageType(refused)).toBe(null);
      expect(checkArtFile(refused, 'icon').ok).toBe(false);
    }
  });

  test('the header gives the dimensions for each format', () => {
    expect(imageDimensions(png(64, 48), 'image/png')).toEqual({ width: 64, height: 48 });
    expect(imageDimensions(jpeg(300, 200), 'image/jpeg')).toEqual({ width: 300, height: 200 });
    expect(imageDimensions(webpExtended(640, 360), 'image/webp')).toEqual({ width: 640, height: 360 });
    expect(imageDimensions(webpLossless(128, 96), 'image/webp')).toEqual({ width: 128, height: 96 });
    expect(imageDimensions(webpLossy(320, 240), 'image/webp')).toEqual({ width: 320, height: 240 });
    expect(imageDimensions(png(64, 48).slice(0, 20), 'image/png')).toBe(null);
  });

  test('a file one byte over the cap is refused', () => {
    expect(checkArtFile(padded(png(64, 64), ART_LIMITS.icon.bytes), 'icon'))
      .toEqual({ ok: true, type: 'image/png', width: 64, height: 64 });
    expect(checkArtFile(padded(png(64, 64), ART_LIMITS.icon.bytes + 1), 'icon')).toEqual({ ok: false, reason: 'too-large' });
    expect(checkArtFile(padded(png(64, 64), ART_LIMITS.preview.bytes + 1), 'preview')).toEqual({ ok: false, reason: 'too-large' });
  });

  test('zero and over-max dimensions are refused', () => {
    expect(checkArtFile(png(0, 64), 'icon')).toEqual({ ok: false, reason: 'dimensions' });
    expect(checkArtFile(png(64, 0), 'icon')).toEqual({ ok: false, reason: 'dimensions' });
    expect(checkArtFile(png(ART_LIMITS.icon.maxDim + 1, 64), 'icon')).toEqual({ ok: false, reason: 'dimensions' });
    expect(checkArtFile(png(60000, 60000), 'preview')).toEqual({ ok: false, reason: 'dimensions' });
    expect(checkArtFile(png(ART_LIMITS.preview.maxDim, 1), 'preview').ok).toBe(true);
    expect(checkArtFile(png(64, 64), 'banner').ok).toBe(false);
  });

  test('animated files are refused', () => {
    expect(isAnimated(png(64, 64, { animated: true }), 'image/png')).toBe(true);
    expect(checkArtFile(png(64, 64, { animated: true }), 'icon')).toEqual({ ok: false, reason: 'animated' });
    expect(checkArtFile(webpExtended(64, 64, { animated: true }), 'icon')).toEqual({ ok: false, reason: 'animated' });
    expect(checkArtFile(webpExtended(64, 64, { animChunk: true }), 'icon')).toEqual({ ok: false, reason: 'animated' });
    expect(isAnimated(png(64, 64), 'image/png')).toBe(false);
  });

  test('the data URI pattern is anchored', () => {
    expect(safeImageDataUri(SAFE_PNG_URI, 'icon')).toBe(SAFE_PNG_URI);
    expect(safeImageDataUri(SAFE_WEBP_URI, 'preview')).toBe(SAFE_WEBP_URI);
    for (const refused of [
      'data:image/svg+xml;base64,PHN2Zz4=', 'data:text/html;base64,PGI+', 'https://peer.example/icon.png',
      'peerd://did/hash/icon.png', `${SAFE_PNG_URI}\n`, `\n${SAFE_PNG_URI}`, `${SAFE_PNG_URI},AAAA`,
      'data:image/png;base64,', 'data:image/png,AAAA', `x${SAFE_PNG_URI}`, 'data:image/gif;base64,R0lG', 7, null,
    ]) expect(safeImageDataUri(refused, 'icon')).toBe(null);
    expect(safeImageDataUri(`data:image/png;base64,${'A'.repeat(ART_LIMITS.icon.uriChars)}`, 'icon')).toBe(null);
    expect(safeImageDataUri(SAFE_PNG_URI, 'banner')).toBe(null);
  });

  test('card art is hashes only, with no other key', async () => {
    const entry = await cardArtEntry(png(64, 64), 'icon');
    expect(entry).toEqual({ sha256: await artDigest(png(64, 64)), size: png(64, 64).length, type: 'image/png' });
    expect(cardArtWellFormed({ icon: entry })).toBe(true);
    expect(await cardArtEntry(svgWithScript, 'icon')).toBe(null);
    for (const refused of [
      null, {}, [], { icon: null }, { banner: entry }, { icon: { ...entry, url: 'https://x' } },
      { icon: { ...entry, sha256: 'A'.repeat(64) } }, { icon: { ...entry, size: ART_LIMITS.icon.bytes + 1 } },
      { icon: { ...entry, size: 0 } }, { icon: { ...entry, type: 'image/svg+xml' } }, { icon: { sha256: entry?.sha256, size: 1 } },
    ]) expect(cardArtWellFormed(refused)).toBe(false);
    expect(recordArtDigests({ icon: 'a'.repeat(64), preview: SAFE_PNG_URI })).toEqual({ icon: 'a'.repeat(64) });
    expect(recordArtDigests({ icon: SAFE_PNG_URI })).toBe(null);
  });
});

describe('app art declaration', () => {
  const manifest = (extra: Record<string, unknown>) => JSON.stringify({ ...buildAppManifest({ entry: 'index.html' }), ...extra });

  test('a valid path is kept and an invalid one is ignored without failing the parse', () => {
    expect(parseAppManifest(manifest({ icon: 'art/icon.png', preview: 'art/preview.webp' })))
      .toMatchObject({ icon: 'art/icon.png', preview: 'art/preview.webp' });
    for (const bad of ['../x.png', '/abs/icon.png', 'http://x/y.png', 'data:image/png;base64,AAAA', 'a\\b.png',
      `${'a'.repeat(125)}.png`, '', 7, null, ['icon.png'], { path: 'icon.png' }]) {
      const parsed = parseAppManifest(manifest({ icon: bad, preview: bad }));
      expect(parsed.entry).toBe('index.html');
      expect(Object.hasOwn(parsed, 'icon')).toBe(false);
      expect(Object.hasOwn(parsed, 'preview')).toBe(false);
    }
  });

  test('declaredArt reads the bundle peerd.json and never throws', () => {
    expect(declaredArt({ 'peerd.json': manifest({ icon: 'icon.png' }) })).toEqual({ icon: 'icon.png', preview: null });
    expect(declaredArt({ 'peerd.json': new TextEncoder().encode(manifest({ preview: 'p.jpg', icon: '../x.png' })) }))
      .toEqual({ icon: null, preview: 'p.jpg' });
    expect(declaredArt({ 'index.html': '<h1>App</h1>' })).toEqual({ icon: null, preview: null });
    expect(declaredArt({ 'peerd.json': '{' })).toEqual({ icon: null, preview: null });
  });
});

describe('app art sanitizer', () => {
  const pngBlob = (type: string, size = 8) => new Blob([new Uint8Array(size)], { type });
  const deps = (bitmap: { width: number, height: number }, encode = (options: { type: string }) => pngBlob(options.type)) => {
    const state = { closed: 0, drawn: [] as unknown[][], canvas: [] as number[][], encodings: [] as unknown[] };
    return {
      state,
      createImageBitmap: async () => ({ ...bitmap, close: () => { state.closed += 1; } }),
      createCanvas: (width: number, height: number) => {
        state.canvas.push([width, height]);
        return {
          getContext: () => ({ drawImage: (...args: unknown[]) => { state.drawn.push(args.slice(1)); } }),
          convertToBlob: async (options: { type: string, quality?: number }) => { state.encodings.push(options); return encode(options); },
        };
      },
    };
  };

  test('an icon is drawn to a 128 square as PNG and the bitmap is closed', async () => {
    const d = deps({ width: 64, height: 32 });
    const uri = await decodeAppArt(png(64, 32), 'icon', d);
    expect(uri).toMatch(/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/);
    expect(d.state.canvas).toEqual([[128, 128]]);
    expect(d.state.drawn).toEqual([[-64, 0, 256, 128]]);
    expect(d.state.closed).toBe(1);
  });

  test('a preview fits inside 640x360 as WebP, with one retry and a PNG fallback', async () => {
    const fit = deps({ width: 2000, height: 1000 });
    expect(await decodeAppArt(png(2000, 1000), 'preview', fit)).toMatch(/^data:image\/webp;base64,/);
    expect(fit.state.canvas).toEqual([[640, 320]]);
    expect(fit.state.encodings).toEqual([{ type: 'image/webp', quality: 0.8 }]);
    const small = deps({ width: 100, height: 50 });
    await decodeAppArt(png(100, 50), 'preview', small);
    expect(small.state.canvas).toEqual([[100, 50]]);
    const big = deps({ width: 640, height: 360 }, (options: { type: string, quality?: number }) =>
      pngBlob(options.type, options.quality === 0.8 ? 120_000 : 8));
    expect(await decodeAppArt(png(640, 360), 'preview', big)).toMatch(/^data:image\/webp;base64,/);
    expect(big.state.encodings).toEqual([{ type: 'image/webp', quality: 0.8 }, { type: 'image/webp', quality: 0.6 }]);
    const noWebp = deps({ width: 640, height: 360 }, () => pngBlob('image/png'));
    expect(await decodeAppArt(png(640, 360), 'preview', noWebp)).toMatch(/^data:image\/png;base64,/);
    const never = deps({ width: 640, height: 360 }, (options: { type: string }) => pngBlob(options.type, 120_000));
    expect(await decodeAppArt(png(640, 360), 'preview', never)).toBe(null);
  });

  test('a decode that disagrees with the header gives null and closes the bitmap', async () => {
    const lied = deps({ width: 5000, height: 5000 });
    expect(await decodeAppArt(png(64, 64), 'icon', lied)).toBe(null);
    expect(lied.state.closed).toBe(1);
    expect(lied.state.canvas).toEqual([]);
    const other = deps({ width: 32, height: 32 });
    expect(await decodeAppArt(png(64, 64), 'icon', other)).toBe(null);
    const turned = deps({ width: 32, height: 64 });
    expect(await decodeAppArt(png(64, 32), 'icon', turned)).toBe(null);
    expect(await decodeAppArt(jpeg(64, 32), 'icon', deps({ width: 32, height: 64 }))).not.toBe(null);
  });

  test('a refused file is never decoded, and a decoder error gives null', async () => {
    let decoded = 0;
    const counting = { ...deps({ width: 1, height: 1 }), createImageBitmap: async () => { decoded += 1; throw new Error('boom'); } };
    for (const refused of [svgWithScript, gif, html, png(60000, 60000), png(64, 64, { animated: true })]) {
      expect(await decodeAppArt(refused, 'icon', counting)).toBe(null);
    }
    expect(decoded).toBe(0);
    expect(await decodeAppArt(png(64, 64), 'icon', counting)).toBe(null);
    expect(decoded).toBe(1);
  });

  const fakeWorker = (answer: (message: { kind: string }) => unknown) => {
    const log = { started: 0, terminated: 0, live: 0, maxLive: 0 };
    const startWorker = () => {
      log.started += 1;
      log.live += 1;
      log.maxLive = Math.max(log.maxLive, log.live);
      const worker = {
        onmessage: null as ((event: { data: unknown }) => void) | null,
        onerror: null as ((event: unknown) => void) | null,
        postMessage: (message: { kind: string }) => {
          const data = answer(message);
          if (data !== undefined) queueMicrotask(() => worker.onmessage?.({ data }));
        },
        terminate: () => { log.terminated += 1; log.live -= 1; },
      };
      return worker;
    };
    return { log, startWorker };
  };

  test('the host runs one decode at a time and stops each worker', async () => {
    const { log, startWorker } = fakeWorker(() => ({ uri: SAFE_PNG_URI }));
    const sanitizer = createAppArtSanitizer({ startWorker });
    expect(await Promise.all([
      sanitizer.sanitize(png(64, 64), 'icon'), sanitizer.sanitize(png(64, 64), 'icon'), sanitizer.sanitize(svgWithScript, 'icon'),
    ])).toEqual([SAFE_PNG_URI, SAFE_PNG_URI, null]);
    expect(log).toEqual({ started: 2, terminated: 2, live: 0, maxLive: 1 });
  });

  test('a worker that does not answer is stopped at the time limit', async () => {
    const { log, startWorker } = fakeWorker(() => undefined);
    const sanitizer = createAppArtSanitizer({ startWorker, timeoutMs: 5 });
    expect(await sanitizer.sanitize(png(64, 64), 'icon')).toBe(null);
    expect(log.terminated).toBe(1);
  });

  test('a worker answer passes the data URI gate again', async () => {
    for (const uri of ['data:image/svg+xml;base64,PHN2Zz4=', 'https://peer.example/i.png', undefined, 7]) {
      const { startWorker } = fakeWorker(() => ({ uri }));
      expect(await createAppArtSanitizer({ startWorker }).sanitize(png(64, 64), 'icon')).toBe(null);
    }
    expect(await createAppArtSanitizer({ startWorker: () => null }).sanitize(png(64, 64), 'icon')).toBe(null);
    expect(await createAppArtSanitizer({ startWorker: () => { throw new Error('no worker'); } }).sanitize(png(64, 64), 'icon')).toBe(null);
  });

  test('the host message handler refuses a bad request without a decode', async () => {
    expect(await handleAppArtSanitize({ kind: 'banner', bytesB64: 'AAAA' })).toEqual({ ok: true, uri: null });
    expect(await handleAppArtSanitize({ kind: 'icon', bytesB64: 7 })).toEqual({ ok: true, uri: null });
    expect(await handleAppArtSanitize({ kind: 'icon', bytesB64: '***' })).toEqual({ ok: true, uri: null });
    expect(await handleAppArtSanitize({ kind: 'icon', bytesB64: btoa('<svg></svg>') })).toEqual({ ok: true, uri: null });
  });
});

describe('app art relay and store', () => {
  test('the relay sends only a checked file and checks the answer', async () => {
    const sent: any[] = [];
    let ensured = 0;
    const client = (reply: unknown) => makeAppArtClient({
      ensureHost: async () => { ensured += 1; },
      sendMessage: async (message) => { sent.push(message); return reply; },
    });
    expect(await client({ ok: true, uri: SAFE_PNG_URI }).sanitize(png(64, 64), 'icon')).toBe(SAFE_PNG_URI);
    expect(sent[0]).toMatchObject({ type: 'app-art/sanitize', kind: 'icon' });
    expect(typeof sent[0].bytesB64).toBe('string');
    expect(await client({ ok: true, uri: 'https://peer.example/i.png' }).sanitize(png(64, 64), 'icon')).toBe(null);
    expect(await client({ ok: false, uri: SAFE_PNG_URI }).sanitize(png(64, 64), 'icon')).toBe(null);
    const before = sent.length;
    expect(await client({ ok: true, uri: SAFE_PNG_URI }).sanitize(svgWithScript, 'icon')).toBe(null);
    expect(sent.length).toBe(before);
    const failing = makeAppArtClient({ ensureHost: async () => { throw new Error('no host'); }, sendMessage: async () => ({}) });
    expect(await failing.sanitize(png(64, 64), 'icon')).toBe(null);
    expect(ensured).toBe(3);
    expect(() => makeAppArtClient({ ensureHost: null as any, sendMessage: async () => ({}) })).toThrow(TypeError);
  });

  test('the store writes only checked data URIs, one row for each app', async () => {
    const rows = new Map<string, any>();
    const idb = {
      get: async (_store: string, key: string) => rows.get(key),
      put: async (_store: string, row: any) => { rows.set(row.key, row); },
      del: async (_store: string, key: string) => { rows.delete(key); },
    };
    const store = createAppArtStore({ idb });
    expect(await store.set('app-1', { icon: SAFE_PNG_URI, preview: 'https://peer.example/p.png', extra: SAFE_PNG_URI }))
      .toEqual({ icon: SAFE_PNG_URI });
    expect(rows.get(appArtKey('app-1'))).toEqual({ key: 'app-art:app-1', value: { icon: SAFE_PNG_URI } });
    rows.set(appArtKey('app-2'), { key: appArtKey('app-2'), value: { icon: 'data:text/html;base64,PGI+', preview: SAFE_WEBP_URI } });
    expect(await store.get(['app-1', 'app-2', 'app-3'])).toEqual({ 'app-1': { icon: SAFE_PNG_URI }, 'app-2': { preview: SAFE_WEBP_URI } });
    expect(await store.set('app-1', {})).toEqual({});
    expect(rows.has(appArtKey('app-1'))).toBe(false);
    await store.delete('app-2');
    expect(rows.size).toBe(0);
    expect(() => createAppArtStore({ idb: { del: idb.del } as any })).toThrow(TypeError);
  });
});
