import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { EXTENSION_DIR } from '../../packaging/lib.ts';
import { collectStaticModuleGraph } from '../../packaging/static-module-graph.ts';
import { PACKAGED_LAZY_MODULE_ENTRIES } from '../../packaging/lazy-entry-manifest.ts';
import { makeAppArtHost } from '../../extension/background/app-art-client.js';
import { handleAppArtSanitize } from '../../extension/offscreen/app-art-sanitize.js';
import { png } from '../shared/app-art-fixtures.ts';

const source = (path: string) => readFileSync(join(EXTENSION_DIR, path), 'utf8');
const graph = async (entry: string) => new Set(
  [...await collectStaticModuleGraph(EXTENSION_DIR, join(EXTENSION_DIR, entry))]
    .map((file) => relative(EXTENSION_DIR, file)),
);

describe('app art wiring', () => {
  test('the Chrome kernel holds the relay and the store, and never the decoder', async () => {
    for (const entry of ['background/vault-kernel-chrome.js', 'background/vault-kernel-preview.js']) {
      const modules = await graph(entry);
      expect(modules.has('background/app-art-client.js')).toBe(true);
      expect(modules.has('background/app-art-store.js')).toBe(true);
      expect(modules.has('offscreen/app-art-sanitize.js')).toBe(false);
      expect(modules.has('offscreen/app-art-worker.js')).toBe(false);
    }
  });

  test('the offscreen supervisor loads the decoder on demand, and the worker is packaged', async () => {
    const modules = await graph('offscreen/offscreen.js');
    expect(modules.has('offscreen/app-art-sanitize.js')).toBe(false);
    expect(PACKAGED_LAZY_MODULE_ENTRIES).toContain('offscreen/app-art-worker.js');
    const worker = await graph('offscreen/app-art-worker.js');
    expect(worker.has('offscreen/app-art-sanitize.js')).toBe(true);
    // The decode realm gets no browser API wrapper, no storage and no network client.
    expect([...worker].sort()).toEqual([
      'offscreen/app-art-sanitize.js', 'offscreen/app-art-worker.js',
      'shared/app-art.js', 'shared/bundle/bytes.js',
    ]);
  });

  test('the offscreen document answers app-art/sanitize only to the service worker under the DOM lease', () => {
    const text = source('offscreen/offscreen.js');
    const loaders = text.slice(text.indexOf('const extractionLoaders'), text.indexOf('const documentExtractions'));
    expect(loaders).toContain("'app-art/sanitize': makeBoundedModuleLoader(() => import('./app-art-sanitize.js')");
    expect(loaders).toContain('module.handleAppArtSanitize');
    const listener = text.slice(text.indexOf('const load = extractionLoaders['), text.indexOf('if (isDocumentAbort) {'));
    expect(listener).toContain("if (!trustedSender(sender, sendResponse, 'untrusted-sender')) return false;");
    expect(listener).toContain("const claim = claimLease('dom-host', sendResponse);");
  });

  test('the kernel gives the app client an art host on Chrome only, and both share paths derive art', () => {
    const live = source('background/kernel-executable-live.js');
    expect(live).toMatch(/const appArt = !deps\.firefox && typeof deps\.withDomLease === 'function'\s+\? makeAppArtHost\(\{/);
    expect(live).toContain('    art: appArt,\n');
    for (const path of ['background/kernel-dweb-route-runtime.js', 'background/kernel-turn-authority-adapter.js']) {
      expect(source(path)).toMatch(/deriveAppArt: \([^)]*appId\) => engine\.appClient\.deriveArt\(appId\)/);
    }
  });

  test('the relay sends a checked file under the lease and takes back only a checked data URI', async () => {
    const sent: { type?: string, kind?: string, bytesB64?: string }[] = [];
    let ensured = 0;
    const replies: unknown[] = [
      { ok: true, uri: 'data:image/png;base64,iVBORw0KGgo=' },
      { ok: true, uri: 'data:image/svg+xml;base64,PHN2Zz4=' },
      { ok: true, uri: 'https://example.invalid/icon.png' },
      { ok: false, error: 'feature-lease-required' },
    ];
    const idb = { get: async () => undefined, put: async () => undefined, del: async () => undefined };
    const host = makeAppArtHost({
      idb,
      ensureHost: async () => { ensured += 1; },
      sendMessage: async (message: { type?: string, kind?: string, bytesB64?: string }) => {
        sent.push(message);
        return replies.shift();
      },
    });
    expect(await host.sanitize(png(64, 64), 'icon')).toBe('data:image/png;base64,iVBORw0KGgo=');
    expect(await host.sanitize(png(64, 64), 'icon')).toBe(null);
    expect(await host.sanitize(png(64, 64), 'icon')).toBe(null);
    expect(await host.sanitize(png(64, 64), 'icon')).toBe(null);
    expect(sent.map((message) => message.type)).toEqual(Array(4).fill('app-art/sanitize'));
    expect(ensured).toBe(4);
    // A refused file never leaves the service worker.
    expect(await host.sanitize(png(4096, 4096), 'icon')).toBe(null);
    expect(await host.sanitize(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'icon')).toBe(null);
    expect(sent).toHaveLength(4);
  });

  test('a context with no Worker, OffscreenCanvas or createImageBitmap answers null and does not throw', async () => {
    const scope = globalThis as { Worker?: unknown };
    const original = scope.Worker;
    scope.Worker = undefined;
    try {
      const bytes = png(64, 64);
      expect(await handleAppArtSanitize({ kind: 'icon', bytesB64: Buffer.from(bytes).toString('base64') }))
        .toEqual({ ok: true, uri: null });
      expect(await handleAppArtSanitize({ kind: 'banner', bytesB64: 'AAAA' })).toEqual({ ok: true, uri: null });
      expect(await handleAppArtSanitize({ kind: 'icon', bytesB64: 7 })).toEqual({ ok: true, uri: null });
    } finally { scope.Worker = original; }
  });
});
