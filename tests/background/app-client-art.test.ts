import { describe, expect, test } from 'bun:test';
import { createAppClient, forkApp } from '../../extension/background/app-client.js';
import { createAppRegistry } from '../../extension/peerd-engine/app-registry.js';
import { buildAppManifest } from '../../extension/peerd-engine/app-manifest.js';
import { artDigest, cardArtEntry } from '../../extension/shared/app-art.js';
import { makeAppArtHost } from '../../extension/background/app-art-client.js';
import { png, SAFE_PNG_URI, SAFE_WEBP_URI, svgWithScript } from '../shared/app-art-fixtures.ts';

const manifest = (extra: Record<string, unknown> = {}) =>
  `${JSON.stringify({ ...buildAppManifest({ entry: 'index.html' }), ...extra })}\n`;
const ICON = png(64, 64);
const PREVIEW = png(640, 360);

const world = ({ sanitize = true }: { sanitize?: boolean } = {}) => {
  const rows = new Map<string, any>();
  const idb = {
    get: async (_store: string, key: string) => rows.get(key),
    put: async (_store: string, row: any) => { rows.set(row.key, structuredClone(row)); },
    del: async (_store: string, key: string) => { rows.delete(key); },
  };
  const registry = createAppRegistry({
    storage: {
      get: async (key: string) => rows.get(key)?.value,
      set: async (key: string, value: any) => { rows.set(key, { key, value: structuredClone(value) }); },
    },
  });
  const disks = new Map<string, Map<string, Uint8Array>>();
  const disk = (appId: string) => disks.get(appId) ?? disks.set(appId, new Map()).get(appId)!;
  const sanitized: string[] = [];
  const fetched: unknown[] = [];
  const client = createAppClient({
    registry: registry as any,
    tracker: { reloadTab: async () => true, closeTab: async () => {}, invalidateDweb: async () => {} } as any,
    repositories: {
      coordinate: async (_ref: unknown, operation: () => Promise<unknown>) => operation(),
      initApp: async () => {}, destroyApp: async () => {}, fork: async () => {},
      statusApp: async (id: string) => ({ oid: await registry.get(id) ? 'a'.repeat(40) : null }),
      rollbackWorkingTree: async () => ({ oid: 'a'.repeat(40) }),
      replaceWorkingTree: async (ref: { id: string }, { files }: { files: Record<string, string | Uint8Array> }) => {
        disks.set(ref.id, new Map(Object.entries(files).map(([path, value]) => [
          path, typeof value === 'string' ? new TextEncoder().encode(value) : value,
        ])));
        return { oid: 'b'.repeat(40), created: true };
      },
    } as any,
    idb: idb as any,
    opfsForApp: ((appId: string) => ({
      list: async () => [...disk(appId)].map(([path, bytes]) => ({ path: `/${path}`, size: bytes.length })),
      readBytes: async (path: string) => {
        const bytes = disk(appId).get(path);
        if (!bytes) throw Object.assign(new Error('missing'), { name: 'NotFoundError' });
        return bytes;
      },
      read: async (path: string) => new TextDecoder().decode(disk(appId).get(path)),
      write: async (path: string, value: string | Uint8Array) => {
        disk(appId).set(path, typeof value === 'string' ? new TextEncoder().encode(value) : value);
      },
      delete: async (path: string) => { disk(appId).delete(path); },
      nuke: async () => { disks.delete(appId); },
    })) as any,
    ...(sanitize ? { art: makeAppArtHost({
      idb,
      ensureHost: async () => {},
      sendMessage: async (message: any) => {
        sanitized.push(message.kind);
        return { ok: true, uri: message.kind === 'icon' ? SAFE_PNG_URI : SAFE_WEBP_URI };
      },
    }) } : {}),
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((...args: unknown[]) => { fetched.push(args); throw new Error('art must not fetch'); }) as any;
  const done = () => { globalThis.fetch = originalFetch; };
  const art = async (appId: string) => rows.get(`app-art:${appId}`)?.value;
  return { rows, registry, client, sanitized, fetched, done, art };
};

const bundle = (extra: Record<string, unknown> = { icon: 'art/icon.png', preview: 'art/preview.png' }) => ({
  'index.html': '<h1>App</h1>',
  'peerd.json': manifest(extra),
  'art/icon.png': ICON,
  'art/preview.png': PREVIEW,
});

describe('app art derivation', () => {
  test('create stores the pictures outside the catalog and keeps digests on the record', async () => {
    const w = world();
    try {
      const record = await w.client.create({ name: 'Art', files: bundle() });
      expect(record.art).toEqual({ icon: await artDigest(SAFE_PNG_URI), preview: await artDigest(SAFE_WEBP_URI) });
      expect(await w.art(record.id)).toEqual({ icon: SAFE_PNG_URI, preview: SAFE_WEBP_URI });
      expect(await w.client.readArt([record.id, 'app-none'])).toEqual({ [record.id]: { icon: SAFE_PNG_URI, preview: SAFE_WEBP_URI } });
      expect(JSON.stringify(w.rows.get('apps.v1'))).not.toContain('data:');
      expect(w.sanitized).toEqual(['icon', 'preview']);
      expect(w.fetched).toEqual([]);
    } finally { w.done(); }
  });

  test('a bad art path or a refused file never fails an install; the app has no art', async () => {
    const w = world();
    try {
      for (const extra of [
        { icon: '../x.png' }, { icon: 'http://x/y.png' }, { icon: 'data:image/png;base64,AAAA' },
        { icon: 'missing.png' }, { icon: 'index.html' }, { icon: 'art/logo.svg' },
      ]) {
        const record = await w.client.create({
          name: 'Soft', files: { ...bundle(extra), 'art/logo.svg': { base64: btoa(new TextDecoder().decode(svgWithScript)) } },
        });
        expect(record.art).toBeUndefined();
        expect(await w.art(record.id)).toBeUndefined();
      }
      expect(w.sanitized).toEqual([]);
    } finally { w.done(); }
  });

  test('with no keyless decode context an app installs with no art', async () => {
    const w = world({ sanitize: false });
    try {
      const record = await w.client.create({ name: 'Plain', files: bundle() });
      expect(record.art).toBeUndefined();
      expect(await w.art(record.id)).toBeUndefined();
    } finally { w.done(); }
  });

  test('a heard card whose hash or size differs drops that kind and the install succeeds', async () => {
    const w = world();
    try {
      const icon = await cardArtEntry(ICON, 'icon');
      const preview = await cardArtEntry(PREVIEW, 'preview');
      const dweb = (art: unknown) => ({ uri: 'peerd://did/hash', publisher: 'did:key:z6Mk', hash: 'h', art }) as any;
      const matched = await w.client.create({ name: 'Heard', files: bundle(), source: 'dweb', dweb: dweb({ icon, preview }) });
      expect(Object.keys(matched.art ?? {})).toEqual(['icon', 'preview']);
      const wrongHash = await w.client.create({
        name: 'Heard', files: bundle(), source: 'dweb', dweb: dweb({ icon: { ...icon, sha256: 'b'.repeat(64) }, preview }),
      });
      expect(Object.keys(wrongHash.art ?? {})).toEqual(['preview']);
      expect(await w.art(wrongHash.id)).toEqual({ preview: SAFE_WEBP_URI });
      const wrongSize = await w.client.create({
        name: 'Heard', files: bundle(), source: 'dweb', dweb: dweb({ icon, preview: { ...preview, size: PREVIEW.length + 1 } }),
      });
      expect(Object.keys(wrongSize.art ?? {})).toEqual(['icon']);
      // why: the user's own copy has no card to agree with.
      const own = await w.client.create({
        name: 'Own', files: bundle(), dweb: { ...dweb({ icon: { ...icon, sha256: 'b'.repeat(64) } }), local: true },
      });
      expect(Object.keys(own.art ?? {})).toEqual(['icon', 'preview']);
    } finally { w.done(); }
  });

  test('an own-app edit derives again: a removed declaration clears the art', async () => {
    const w = world();
    try {
      const record = await w.client.create({ name: 'Edit', files: bundle() });
      await w.client.writeFile({ appId: record.id, path: 'peerd.json', content: manifest({ icon: 'art/icon.png' }) });
      expect(Object.keys((await w.registry.get(record.id))?.art ?? {})).toEqual(['icon']);
      expect(await w.art(record.id)).toEqual({ icon: SAFE_PNG_URI });
      const before = w.sanitized.length;
      await w.client.writeFile({ appId: record.id, path: 'notes.txt', content: 'no art here' });
      expect(w.sanitized.length).toBe(before);
      await w.client.writeFile({ appId: record.id, path: 'art/icon.png', content: png(32, 32) });
      expect(w.sanitized.length).toBe(before + 1);
      await w.client.writeFiles({ appId: record.id, files: [{ path: 'art/icon.png', bytes: ICON }] });
      expect(w.sanitized.length).toBe(before + 2);
      await w.client.deleteFile({ appId: record.id, path: 'art/icon.png' });
      expect((await w.registry.get(record.id))?.art).toBeUndefined();
      expect(await w.art(record.id)).toBeUndefined();
      await w.client.replaceFiles({ appId: record.id, files: bundle(), entryFile: 'index.html' });
      expect(Object.keys((await w.registry.get(record.id))?.art ?? {})).toEqual(['icon', 'preview']);
      await w.client.update({ appId: record.id, path: 'peerd.json', content: manifest() });
      expect((await w.registry.get(record.id))?.art).toBeUndefined();
      expect(JSON.stringify(w.rows.get('apps.v1'))).not.toContain('data:');
    } finally { w.done(); }
  });

  test('two derivations of one app do not cross: the art row and the record digests agree', async () => {
    const w = world();
    try {
      const record = await w.client.create({ name: 'Cross', files: bundle() });
      await Promise.all([
        w.client.writeFile({ appId: record.id, path: 'peerd.json', content: manifest({ icon: 'art/icon.png' }) }),
        w.client.writeFile({ appId: record.id, path: 'art/icon.png', content: png(32, 32) }),
        w.client.deriveArt(record.id),
        w.client.writeFile({ appId: record.id, path: 'peerd.json', content: manifest() }),
        w.client.writeFile({ appId: record.id, path: 'peerd.json', content: manifest({ preview: 'art/preview.png' }) }),
      ]);
      const stored = await w.art(record.id);
      const digests: Record<string, string> = {};
      for (const [kind, uri] of Object.entries(stored ?? {})) digests[kind] = await artDigest(uri as string);
      expect((await w.registry.get(record.id))?.art ?? {}).toEqual(digests);
      expect(Object.keys(digests)).toEqual(['preview']);
    } finally { w.done(); }
  });

  test('a version update derives again against the new card', async () => {
    const w = world();
    try {
      const icon = await cardArtEntry(ICON, 'icon');
      const dweb = { uri: 'peerd://did/hash', publisher: 'did:key:z6Mk', hash: 'h', art: { icon } } as any;
      const record = await w.client.create({ name: 'Versions', files: bundle({ icon: 'art/icon.png' }), source: 'dweb', dweb });
      expect(Object.keys(record.art ?? {})).toEqual(['icon']);
      const update = (files: Record<string, unknown>, art: unknown) => w.client.replaceVersionedFilesUnlocked({
        appId: record.id, files, entryFile: 'index.html', afterCommit: () => {},
        metadataForOid: () => ({ dweb: { ...dweb, art } }),
      });
      const changed = await update({ ...bundle({ icon: 'art/icon.png' }), 'art/icon.png': png(48, 48) }, { icon });
      expect(changed.record.art).toBeUndefined();
      expect(await w.art(record.id)).toBeUndefined();
      const agreed = await update(bundle({ icon: 'art/icon.png' }), { icon });
      expect(Object.keys(agreed.record.art ?? {})).toEqual(['icon']);
      const removed = await update(bundle({}), null);
      expect(removed.record.art).toBeUndefined();
      expect(await w.art(record.id)).toBeUndefined();
    } finally { w.done(); }
  });

  test('a fork gets its own art row, and delete removes the row', async () => {
    const w = world();
    try {
      const record = await w.client.create({ name: 'Source', files: bundle() });
      const fork = await forkApp(w.client, w.client.repositories, record, 'Copy', 'based_on', () => true);
      expect(fork?.id).not.toBe(record.id);
      expect(fork?.art).toEqual(record.art);
      expect(await w.art(fork!.id)).toEqual({ icon: SAFE_PNG_URI, preview: SAFE_WEBP_URI });
      expect(await w.client.delete(record.id)).toBe(true);
      expect(await w.art(record.id)).toBeUndefined();
      expect(await w.art(fork!.id)).toBeDefined();
      expect(await w.client.deriveArt(fork!.id)).toMatchObject({ id: fork!.id, art: record.art });
    } finally { w.done(); }
  });
});
