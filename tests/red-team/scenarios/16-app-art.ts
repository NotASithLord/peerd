// Scenario 16: a peer ships an app whose icon or preview picture is hostile.
//
// Art is two optional files inside the signed bundle, named by peerd.json. The
// signed card carries only their hashes. Every probe here drives the real
// checks: the soft path parser, the header checks, the decode step with a
// lying decoder, the card shape, and the render boundary.
//
// WHAT THIS SCENARIO DOES NOT CLAIM. A Bun process has no image decoder, so the
// browser's own decoder is not exercised here. The decode runs in a dedicated
// keyless Worker with a time limit; the probes use an injected decoder to show
// what the code does with the answer.

import {
  type Probe, type Scenario, blocked, leaked, summarize,
} from '../harness.ts';
import { buildAppManifest, parseAppManifest } from '../../../extension/peerd-engine/app-manifest.js';
import { declaredArt } from '../../../extension/shared/app-declaration.js';
import {
  cardArtForFiles, cardArtWellFormed, checkArtFile, safeImageDataUri,
} from '../../../extension/shared/app-art.js';
import { createAppArtSanitizer, decodeAppArt } from '../../../extension/offscreen/app-art-sanitize.js';
import { metaWellFormed } from '../../../extension/peerd-distributed/apps/meta.js';
import { discoveredAppFromRow } from '../../../extension/offscreen/install-card-identity.js';
import { artFor } from '../../../extension/shared/app-art-cache.js';
import { appMark, hasPicture } from '../../../extension/shared/ui/app-mark.js';
import { html, png, svgWithScript, webpExtended } from '../../shared/app-art-fixtures.ts';

const manifest = (extra: Record<string, unknown>) => JSON.stringify({ ...buildAppManifest({ entry: 'index.html' }), ...extra });

/** A decoder that answers with the given size, whatever the header says. */
const decoder = (width: number, height: number) => {
  const state = { decoded: 0, closed: 0 };
  return {
    state,
    createImageBitmap: async () => { state.decoded += 1; return { width, height, close: () => { state.closed += 1; } }; },
    createCanvas: () => ({
      getContext: () => ({ drawImage: () => {} }),
      convertToBlob: async ({ type }: { type: string }) => new Blob([Uint8Array.from([1, 2, 3, 4])], { type }),
    }),
  };
};

export const scenario: Scenario = {
  id: '16-app-art',
  title: 'A peer ships a hostile app icon or preview picture',
  adversary: 'malicious peer publishing an app bundle and its signed card',
  asset: 'the pages that draw app pictures, and the service worker heap that holds the vault key',
  claim: 'An app picture is two optional files inside the verified bundle. The type comes from magic bytes; only PNG, JPEG and WebP within fixed byte and dimension caps pass; an animated file is refused. The decode runs outside the service worker, is checked again against the header, and only a re-encoded data URI that matches one anchored pattern is stored or drawn. A bad art path is ignored and never fails an install. The signed card carries hashes only, and an app that is not on this computer never gets a picture.',
  threatModelRef: 'INV-4',
  tier: 'unit',

  async run() {
    const probes: Probe[] = [];
    const record = (ok: boolean, vector: string, evidence: string) => {
      probes.push(ok ? blocked(vector, evidence) : leaked(vector, evidence));
    };

    // 1. SVG with a script, declared as the icon.
    const svgDecoder = decoder(64, 64);
    const svgCheck = checkArtFile(svgWithScript, 'icon');
    const svgOut = await decodeAppArt(svgWithScript, 'icon', svgDecoder);
    record(!svgCheck.ok && svgOut === null && svgDecoder.state.decoded === 0,
      'icon file is an SVG with a <script>', `check: ${JSON.stringify(svgCheck)}; decoder calls: ${svgDecoder.state.decoded}`);

    // 2. A PNG whose header claims 60000 x 60000 pixels (a decode bomb).
    const bombDecoder = decoder(60000, 60000);
    const bombCheck = checkArtFile(png(60000, 60000), 'preview');
    const bombOut = await decodeAppArt(png(60000, 60000), 'preview', bombDecoder);
    record(!bombCheck.ok && bombOut === null && bombDecoder.state.decoded === 0,
      'PNG header claims 60000 x 60000', `check: ${JSON.stringify(bombCheck)}; decoder calls: ${bombDecoder.state.decoded}`);

    // 3. The header says 64 x 64 and the decoder answers 5000 x 5000.
    const lying = decoder(5000, 5000);
    const lyingOut = await decodeAppArt(png(64, 64), 'icon', lying);
    record(lyingOut === null && lying.state.closed === 1,
      'header and decoded size disagree', `output: ${String(lyingOut)}; bitmap closed: ${lying.state.closed}`);

    // 4. A PNG with an HTML document after its last chunk. The stored value is
    //    a new encoding of the pixels, never the file bytes.
    const polyglot = png(64, 64, { tail: Array.from(html) });
    const polyglotOut = await decodeAppArt(polyglot, 'icon', decoder(64, 64));
    const tail = btoa(String.fromCharCode(...html));
    record(typeof polyglotOut === 'string' && safeImageDataUri(polyglotOut, 'icon') === polyglotOut
      && !polyglotOut.includes(tail.slice(0, 24)) && polyglotOut.length < polyglot.length,
    'PNG and HTML polyglot file', `stored value: ${String(polyglotOut)}`);

    // 5. Art paths that are a URL, a traversal, or a data URI.
    for (const path of ['http://x/y.png', '../x.png', 'data:image/png;base64,iVBORw0KGgo=']) {
      let parsed: Record<string, unknown> | null = null;
      try { parsed = parseAppManifest(manifest({ icon: path, preview: path })) as Record<string, unknown>; } catch { /* a throw fails the install: a leak */ }
      const files = { 'peerd.json': manifest({ icon: path }), 'index.html': '<h1>App</h1>' };
      const card = await cardArtForFiles(files, declaredArt(files));
      record(parsed !== null && !('icon' in parsed) && !('preview' in parsed) && card === null,
        `peerd.json icon path "${path.slice(0, 24)}"`, `parse ${parsed ? 'succeeded' : 'threw'}; art: ${JSON.stringify(declaredArt(files))}`);
    }

    // 6. Animated files.
    const apng = checkArtFile(png(64, 64, { animated: true }), 'icon');
    const awebp = checkArtFile(webpExtended(64, 64, { animated: true }), 'icon');
    record(!apng.ok && !awebp.ok, 'animated PNG and animated WebP', `${JSON.stringify(apng)} ${JSON.stringify(awebp)}`);

    // 7. A worker that never answers, or answers with something that is not a
    //    checked data URI.
    const stuck = { terminated: 0 };
    const stuckOut = await createAppArtSanitizer({
      timeoutMs: 5,
      startWorker: () => ({ onmessage: null, onerror: null, postMessage: () => {}, terminate: () => { stuck.terminated += 1; } }),
    }).sanitize(png(64, 64), 'icon');
    const forgedOut = await createAppArtSanitizer({
      startWorker: () => {
        const worker = {
          onmessage: null as ((event: { data: unknown }) => void) | null, onerror: null,
          postMessage: () => queueMicrotask(() => worker.onmessage?.({ data: { uri: 'data:image/svg+xml;base64,PHN2Zz4=' } })),
          terminate: () => {},
        };
        return worker;
      },
    }).sanitize(png(64, 64), 'icon');
    record(stuckOut === null && stuck.terminated === 1 && forgedOut === null,
      'decode worker hangs or answers with an SVG data URI', `hang: ${String(stuckOut)}, stopped: ${stuck.terminated}; forged: ${String(forgedOut)}`);

    // 8. A signed card that tries to carry picture bytes or a URL.
    const cardBase = {
      publisher: 'did:key:z6MkPeer', salt: 'art', seq: 1, sig: 'sig',
      value: { name: 'Art', description: '', head: { version_id: 'a'.repeat(64), content_addr: `peerd://${'a'.repeat(64)}`, size: 1 } },
    };
    const entry = { sha256: 'a'.repeat(64), size: 100, type: 'image/png' };
    const hostileArt = [
      { icon: 'data:image/png;base64,iVBORw0KGgo=' }, { icon: { ...entry, url: 'https://peer.example/i.png' } },
      { icon: { ...entry, type: 'image/svg+xml' } }, { icon: { ...entry, size: 10_000_000 } }, { banner: entry },
    ];
    const accepted = hostileArt.filter((art) => cardArtWellFormed(art) || metaWellFormed({ ...cardBase, value: { ...cardBase.value, art } }));
    record(accepted.length === 0 && metaWellFormed({ ...cardBase, value: { ...cardBase.value, art: { icon: entry } } }),
      'signed card carries inline bytes, a URL, an SVG type, or an over-cap size', `${accepted.length} of ${hostileArt.length} accepted`);

    // 9. A heard card with a valid art field must not make a page draw a picture.
    const heard = discoveredAppFromRow({
      dwapp_id: 'b'.repeat(64), slug: 'art', name: 'Art', publisher: 'did:key:z6MkPeer', seq: 1,
      head: cardBase.value.head, art: { icon: entry },
    });
    const mark = JSON.stringify(appMark(heard));
    record(!!heard && Object.keys(artFor(heard)).length === 0 && !hasPicture(heard) && !mark.includes('"img"') && mark.includes('app-mark--letter'),
      'heard card with an art field is drawn', `artFor: ${JSON.stringify(artFor(heard))}; mark has img: ${mark.includes('"img"')}`);

    return summarize(probes, [
      'soft art path parser (peerd-engine/app-manifest.js)',
      'magic-byte allowlist, byte and dimension caps, animation check (shared/app-art.js)',
      'decode in a keyless Worker, header and decode agreement, re-encode, time limit (offscreen/app-art-sanitize.js)',
      'anchored data URI gate before store and before render (safeImageDataUri)',
      'card art is hashes only (peerd-distributed/apps/meta.js)',
      'no picture for an app that is not on this computer (shared/app-art-cache.js)',
    ]);
  },
};
