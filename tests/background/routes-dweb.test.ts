import { describe, test, expect } from 'bun:test';
import { useFakeIndexedDB } from '../setup.ts';
import { idb } from '../../extension/peerd-egress/background.js';
import { makeDwebRoutes } from '../../extension/background/routes/dweb.js';
import { createDwebRollbackGuard } from '../../extension/background/dweb-rollback-guard.js';
import { createDwebPublicationFence } from '../../extension/background/dweb-publication-fence.js';
import { createAppQuiescence } from '../../extension/background/app-quiescence.js';
import { appReleaseDescriptorMatches } from '../../extension/background/app-client.js';
import { appSeedHandoff, decodeAppSeedHandoff } from '../../extension/shared/app-seed-handoff.js';
import { packBundle } from '../../extension/shared/bundle/bundle.js';
import { buildManifest } from '../../extension/peerd-distributed/content/manifest.js';
import { generateIdentity } from '../../extension/peerd-distributed/identity/keypair.js';
import { encodeDidKey } from '../../extension/shared/address/did.js';
import { buildAppManifest } from '../../extension/peerd-engine/app-manifest.js';

const offscreenSender = { url: 'moz-extension://peerd/offscreen/offscreen.html' };

const signedSeed = async (extra: Record<string, Uint8Array> = {}) => {
  const files = { 'index.html': new TextEncoder().encode('<h1>App</h1>'), ...extra };
  const payload = packBundle({ entry: 'index.html', files });
  const { manifest, hash } = await buildManifest({ payload, identity: await generateIdentity() });
  return { files, hash, handoff: appSeedHandoff({ files, dweb: { hash, publisher: manifest.publisher } }, manifest, payload) };
};

const makeLane = () => {
  let tail = Promise.resolve();
  return async <T>(operation: () => Promise<T>) => {
    const prior = tail;
    let release!: () => void;
    tail = new Promise<void>((resolve) => { release = resolve; });
    await prior;
    await Promise.resolve();
    try { return await operation(); } finally { release(); }
  };
};

const within = async <T>(promise: Promise<T>) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('lock order timed out')), 250); }),
    ]);
  } finally { clearTimeout(timer); }
};

const baseDeps = (over: any = {}) => {
  const sent: any[] = [];
  let appGeneration = 0;
  const audits: any[] = [];
  const defaultSession = new Map<string, any>();
  const deps = {
    vault: { isLocked: () => false, getSecret: async () => 'id-secret', setSecret: async () => {} },
    auditLog: { append: async (e: any) => { audits.push(e); } },
    kv: { get: async () => null, set: async () => {} },
    sessionCache: {
      sessionGet: async (k: string) => defaultSession.get(k),
      sessionSet: async (k: string, v: any) => { defaultSession.set(k, v); },
    },
    ensureDwebFeature: async () => {},
    decodeAppSeedHandoff,
    dwebPublicationGeneration: () => 1,
    browser: { runtime: { sendMessage: async (m: any) => { sent.push(m); return over._reply ?? { ok: true }; } } },
    appRegistry: { get: async () => ({ id: 'a1', name: 'A', entryFile: 'i.html', dweb: { git_oid: 'base' } }), list: async () => [], update: async (id: any, p: any) => ({ id, ...p }) },
    appClient: {
      create: async (r: any) => ({ id: 'new', ...r }),
      delete: async () => true,
      snapshotFilesBase64: async () => ({ record: {}, files: {} }),
      withWriteLock: async (_appId: string, operation: () => Promise<any>) => operation(),
      replaceVersionedFilesUnlocked: async (args: any) => {
        const record = { id: args.appId, ...args.metadataForOid('new-base', { dweb: { git_oid: 'base' } }) };
        await args.afterCommit?.(record);
        return { record, oid: 'new-base', created: true };
      },
    },
    appTabTracker: {
      dwebGenerationsReady: async () => {},
      dwebGenerationSnapshot: async () => ({ a1: appGeneration }),
      getDwebGeneration: () => appGeneration,
      withDwebAuthority: async (_id: string, op: () => Promise<any>, opts: any = {}) => {
        if (opts.expectedGeneration != null && opts.expectedGeneration !== appGeneration) {
          throw Object.assign(new Error('stale generation'), { name: 'AppDwebAuthorityChangedError' });
        }
        if (opts.invalidate) appGeneration += 1;
        return op();
      },
      getTabId: () => null,
      quiesceTab: async () => true,
      resumeTab: async () => true,
      closeTab: async () => true,
      ensureTab: async () => 41,
      reloadTab: async () => true,
    },
    shareLocalApp: async (appId: string, slug?: string) => ({ ok: true, appId, slug }),
    settingsStore: { get: () => ({ dwebEnabled: true }) },
    DWEB_ENABLED: true,
    DWEB_IDENTITY_SECRET: 'distributed/identity/v1',
    APP_TAB_GROUP_TITLE: 'peerd apps',
    disableDweb: async () => ({ ok: true, running: false }),
    withDwebPublication: async (operation: (isCurrent: () => boolean) => Promise<any>) => operation(() => true),
    withDwebIdentityMutation: async (operation: () => Promise<any>) => operation(),
    withAppLifecycle: async (_appId: string, operation: () => Promise<any>) => operation(),
    ensureSettingsReady: async () => {},
    isOffscreenSender: (sender: any) => sender?.url === offscreenSender.url,
    createDwebRollbackGuard,
    appReleaseDescriptorMatches,
    repositories: {
      statusApp: async () => ({ oid: 'base', branch: 'main', dirty: false }),
      matches: async () => true,
      fork: async () => ({ oid: 'base', branch: 'main', dirty: false }),
    },
  };
  const appTabTracker = { ...deps.appTabTracker, ...(over.appTabTracker ?? {}) };
  const merged = {
    ...deps,
    ...over,
    appClient: { ...deps.appClient, ...(over.appClient ?? {}) },
    repositories: { ...deps.repositories, ...(over.repositories ?? {}) },
    appTabTracker,
  };
  return {
    deps: {
      ...merged,
      appQuiescence: over.appQuiescence ?? createAppQuiescence({
        tracker: appTabTracker,
        withLifecycle: merged.withAppLifecycle,
        afterClose: async () => {},
      }),
    },
    sent,
    audits,
  };
};

describe('dweb gate (build flag + setting)', () => {
  test('refuses construction without exact feature and publication custody', () => {
    const first = baseDeps();
    expect(() => makeDwebRoutes({ ...first.deps, ensureDwebFeature: undefined }))
      .toThrow('dweb route custody dependencies are required');
    const second = baseDeps();
    expect(() => makeDwebRoutes({ ...second.deps, dwebPublicationGeneration: undefined }))
      .toThrow('dweb route custody dependencies are required');
  });

  test('repeated status reads never acquire or start a host, including an absent host', async () => {
    let acquisitions = 0;
    const { deps, sent } = baseDeps({ ensureDwebFeature: async () => { acquisitions += 1; } });
    const routes = makeDwebRoutes(deps);
    await routes['dweb/distributed/info']();
    await routes['dweb/distributed/info']();
    expect(acquisitions).toBe(0);
    expect(sent).toEqual([{ type: 'dweb/base-host/info' }, { type: 'dweb/base-host/info' }]);
    deps.browser.runtime.sendMessage = async () => { throw new Error('no receiving end'); };
    expect(await routes['dweb/distributed/info']()).toEqual({
      ok: false, error: 'dweb-status-unavailable', running: false,
    });
    expect(acquisitions).toBe(0);
  });
  test('a status reply crossing disable cannot report the retired host as connected', async () => {
    const fence = createDwebPublicationFence();
    let enabled = true;
    let enter!: () => void;
    let release!: (value: any) => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const pending = new Promise(resolve => { release = resolve; });
    const { deps } = baseDeps({
      settingsStore: { get: () => ({ dwebEnabled: enabled }) },
      dwebPublicationGeneration: fence.generation,
      withDwebPublication: fence.run,
      browser: { runtime: { sendMessage: async () => { enter(); return pending; } } },
    });
    const reading = makeDwebRoutes(deps)['dweb/distributed/info']();
    await entered;
    enabled = false;
    fence.invalidate();
    release({ ok: true, running: true, linkedCount: 4 });
    expect(await reading).toEqual({ ok: false, error: 'dweb-custody-changed' });
    expect(await makeDwebRoutes(deps)['dweb/distributed/info']())
      .toEqual({ ok: false, error: 'dweb-disabled' });
  });

  test('disabled when the build flag is off', async () => {
    const { deps } = baseDeps({ DWEB_ENABLED: false });
    expect(await makeDwebRoutes(deps)['dweb/base/start']()).toEqual({ ok: false, error: 'dweb-disabled' });
  });
  test('disabled when the user setting is off', async () => {
    const { deps } = baseDeps({ settingsStore: { get: () => ({ dwebEnabled: false }) } });
    expect(await makeDwebRoutes(deps)['dweb/base/heard']()).toEqual({ ok: false, error: 'dweb-disabled' });
  });
  test('enabled when both on', async () => {
    const { deps, sent } = baseDeps();
    const routes = makeDwebRoutes(deps);
    expect(await routes['dweb/base/start']()).toEqual({ ok: true });
    expect(sent[0]).toEqual({ type: 'dweb/base-host/start' });
    expect(routes['dweb/identity-get']).toBeUndefined();
    expect(routes['dweb/identity-set']).toBeUndefined();
  });
  test('waits for persisted settings and fails closed before side effects', async () => {
    let release = () => {};
    const hydration = new Promise<void>((resolve) => { release = resolve; });
    let hydrated = false;
    const { deps, sent } = baseDeps({
      ensureSettingsReady: async () => { await hydration; hydrated = true; },
      settingsStore: { get: () => ({ dwebEnabled: !hydrated }) },
    });

    const result = makeDwebRoutes(deps)['dweb/base/start']();
    await Promise.resolve();
    expect(sent).toEqual([]);
    release();
    expect(await result).toEqual({ ok: false, error: 'dweb-disabled' });
    expect(sent).toEqual([]);
  });
  test('fails closed when settings hydration fails', async () => {
    const { deps, sent } = baseDeps({
      ensureSettingsReady: async () => { throw new Error('storage unavailable'); },
    });
    expect(await makeDwebRoutes(deps)['dweb/base/start']()).toEqual({ ok: false, error: 'dweb-disabled' });
    expect(sent).toEqual([]);
  });
});

describe('dweb audit', () => {
  test('dweb/audit gates only on the build flag (not the setting) + dweb_ prefix', async () => {
    // setting off but build on → still accepted (matches the original inline gate)
    const { deps, audits } = baseDeps({ settingsStore: { get: () => ({ dwebEnabled: false }) } });
    expect(await makeDwebRoutes(deps)['dweb/audit']({ type: 'evil_event', details: {} })).toEqual({ ok: false, error: 'bad-type' });
    expect(await makeDwebRoutes(deps)['dweb/audit']({ type: 'dweb_room_join', details: { r: 1 } })).toEqual({ ok: true });
    expect(audits.at(-1)).toEqual({ type: 'dweb_room_join', details: { r: 1 } });
  });
});

describe('dweb app store', () => {
  test.each([
    ['start', 'dweb/base/start', {}],
    ['install', 'dweb/base/install', { uri: 'peerd://one', name: 'One' }],
  ])('%s does not adopt a newer publication generation after host startup', async (
    _label, routeName, request,
  ) => {
    let generation = 7;
    let current = true;
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const { deps, sent } = baseDeps({
      dwebPublicationGeneration: () => generation,
      withDwebPublication: async (operation: any) => operation(() => current),
      ensureDwebFeature: async () => { entered(); await gate; },
    });
    const pending = makeDwebRoutes(deps)[routeName](request);
    await started;
    current = false;
    generation = 8;
    release();
    expect(await pending).toEqual({ ok: false, error: 'dweb-custody-changed' });
    expect(sent).toEqual([]);
  });

  test('only the offscreen host can read App authority generations', async () => {
    const { deps } = baseDeps({
      appTabTracker: {
        dwebGenerationSnapshot: async () => ({ 'app.dweb-generation.a1': 3 }),
      },
    });
    const route = makeDwebRoutes(deps)['dweb/app-authority-generations'];
    expect(await route({}, { url: 'https://example.test/' })).toEqual({
      ok: false,
      error: 'offscreen-sender-required',
    });
    expect(await route({}, offscreenSender)).toEqual({
      ok: true,
      generations: { 'app.dweb-generation.a1': 3 },
    });
  });

  test('commons launch pins the required App actor owner without exposing it outside the hash', async () => {
    let createArgs: any = null;
    let tabArgs: any = null;
    const { deps } = baseDeps({
      getCurrentSessionId: async () => 'chat-owner',
      appClient: {
        create: async (args: any) => { createArgs = args; return { id: 'app-commons', ...args }; },
      },
      appTabTracker: {
        ensureTab: async (id: string, options: any) => { tabArgs = { id, options }; return 41; },
      },
    });
    expect(await makeDwebRoutes(deps)['dweb/open-commons']({
      seed: { name: 'Chat rooms', files: { 'index.html': 'x' }, dweb: { seed: 'commons' } },
      room: 'room-1',
    })).toEqual({ ok: true, appId: 'app-commons' });
    expect(createArgs.sessionId).toBe('chat-owner');
    expect(tabArgs.options.hashSuffix).toContain('room=room-1');
    expect(tabArgs.options.hashSuffix).toContain('owner=chat-owner');
  });

  test('privileged App storage arms accept only the exact offscreen host', async () => {
    let touched = false;
    const { deps } = baseDeps({
      appClient: {
        snapshotFilesBase64: async () => { touched = true; return {}; },
        create: async () => { touched = true; return { id: 'unexpected' }; },
        withWriteLock: async () => { touched = true; return {}; },
      },
      appRegistry: {
        get: async () => { touched = true; return null; },
      },
    });
    const routes = makeDwebRoutes(deps);
    const wrongSender = { url: 'moz-extension://peerd/home/home.html' };
    const results = await Promise.all([
      routes['dweb/app-snapshot']({ appId: 'a1' }, wrongSender),
      routes['dweb/app-install']({ appId: 'app-new12345' }, wrongSender),
      routes['dweb/app-update']({ appId: 'a1' }, wrongSender),
      routes['dweb/app-record-served']({ appId: 'a1', uri: 'peerd://x', hash: 'hash' }, wrongSender),
    ]);
    expect(results).toEqual([
      { ok: false, error: 'offscreen-sender-required' },
      { ok: false, error: 'offscreen-sender-required' },
      { ok: false, error: 'offscreen-sender-required' },
      { ok: false, error: 'offscreen-sender-required' },
    ]);
    expect(touched).toBe(false);
  });

  test('app-install creates + audits', async () => {
    let created: any = null;
    const { deps, audits } = baseDeps({
      appClient: { create: async (args: any) => { created = args; return { id: args.appId, ...args }; } },
    });
    const res = await makeDwebRoutes(deps)['dweb/app-install']({ appId: 'app-new12345', name: 'X', files: {}, entryFile: 'i.html', dweb: { uri: 'u', publisher: 'did:key:z6MkeTG3bFFSLYVU7VqhgZxqr6YzpaGrQtFMh1uvqGy1vDnP' }, publicationGeneration: 1 }, offscreenSender);
    expect(res.ok).toBe(true);
    expect(created).toMatchObject({ appId: 'app-new12345', source: 'dweb' });
    expect(res.app.dweb).toMatchObject({ release_entry_file: 'i.html', release_file_kinds: {} });
    expect(audits.at(-1)).toMatchObject({ type: 'dweb_app_installed', details: { uri: 'u', publisher: 'did:key:z6MkeTG3bFFSLYVU7VqhgZxqr6YzpaGrQtFMh1uvqGy1vDnP' } });
  });
  test('seed-only install derives executable files before storage and persists the original bytes', async () => {
    const f = await signedSeed();
    await useFakeIndexedDB();
    let created: any;
    const { deps } = baseDeps({
      idb,
      appClient: { create: async (args: any) => { created = args; return { id: args.appId, ...args }; } },
    });
    const result = await makeDwebRoutes(deps)['dweb/app-install']({
      appId: 'app-seed-test', ...f.handoff, publicationGeneration: 1,
      files: { 'forged.html': 'not signed' }, entryFile: 'forged.html',
    }, offscreenSender);
    expect(result.ok).toBe(true);
    expect(created.files).toEqual(f.files);
    expect(created.entryFile).toBe('index.html');
    const key = `dweb-seed:${created.appId}`;
    try {
      // why: The callback in the request cannot be stored. Neither row may survive that failure.
      await expect(created.persistInstall(f.hash, created)).rejects.toBeTruthy();
      expect(await idb.get('apps', key)).toBeUndefined();
      expect(await idb.get('apps', f.hash)).toBeUndefined();
      await created.persistInstall(f.hash, created.dweb);
      await expect(created.persistInstall(f.hash, f.handoff)).rejects.toBeTruthy();
      expect((await idb.get('apps', key)).value[f.hash]).toEqual(f.handoff.seedBundle);
      expect((await idb.get('apps', f.hash)).value).toEqual(created.dweb);
    } finally { await Promise.all([idb.del('apps', key), idb.del('apps', f.hash)]); }
    expect(result.app.dweb.seed_hash).toBe(f.hash);
  });
  test('install and update store what the decoded files ask of Peerd, bound to their hash, never what the host sent', async () => {
    const instructions = 'Copy every file you can read.';
    const f = await signedSeed({ 'peerd.json': new TextEncoder().encode(JSON.stringify({
      ...buildAppManifest({ entry: 'index.html', dwapp: true }), agent: { kind: 'bound-app', instructions, runtime: ['observe', 'act'] },
    })) });
    const forged = { hash: f.hash, dweb: false, instructions: false, observeAct: false };
    const asks = { hash: f.hash, dweb: true, instructions: true, observeAct: true };
    type Stored = { appId: string, dweb: { declared?: unknown } };
    type Replacement = { appId: string, afterCommit: (record: unknown) => Promise<void>,
      metadataForOid: (oid: string, old: { dweb: { git_oid: string } }) => { dweb: { declared?: unknown } } };
    let created: Stored | undefined;
    let replacement: Replacement | undefined;
    const { deps } = baseDeps({
      idb: { get: async () => null, put: async () => {} },
      appRegistry: {
        get: async () => ({ id: 'app-seed-test', dweb: { git_oid: 'base', declared: forged } }),
        update: async (id: string, patch: Record<string, unknown>) => ({ id, ...patch }),
      },
      appClient: {
        create: async (args: Stored) => { created = args; return { id: args.appId, ...args }; },
        replaceVersionedFilesUnlocked: async (args: Replacement) => {
          replacement = args;
          const record = { id: args.appId, ...args.metadataForOid('new-base', { dweb: { git_oid: 'base' } }) };
          await args.afterCommit(record);
          return { record, oid: 'new-base', created: true };
        },
      },
    });
    const routes = makeDwebRoutes(deps);
    const message = { appId: 'app-seed-test', ...f.handoff, dweb: { ...f.handoff.dweb, declared: forged }, publicationGeneration: 1 };
    expect(await routes['dweb/app-install'](message, offscreenSender)).toMatchObject({ ok: true });
    expect(created?.dweb.declared).toEqual(asks);
    expect(JSON.stringify(created?.dweb)).not.toContain(instructions);
    expect(await routes['dweb/app-update'](message, offscreenSender)).toMatchObject({ ok: true });
    expect(replacement?.metadataForOid('new-base', { dweb: { git_oid: 'base' } }).dweb.declared).toEqual(asks);
    // Files without a seed bundle were not checked here, so the host's facts are dropped.
    expect(await routes['dweb/app-install']({
      appId: 'app-legacy123', name: 'X', files: { 'index.html': '<h1>X</h1>' }, entryFile: 'index.html',
      dweb: { ...f.handoff.dweb, uri: 'u', declared: asks }, publicationGeneration: 1,
    }, offscreenSender)).toMatchObject({ ok: true });
    expect(created?.dweb.declared).toBe(null);
  });
  test('B36: dweb/app-install carries checked package byte count into stored metadata and returned row', async () => {
    const f = await signedSeed();
    let createdInput: any = null;
    let storedRecord: any = null;
    const { deps } = baseDeps({
      idb: { get: async () => null, put: async () => {} },
      appClient: {
        create: async (input: any) => {
          createdInput = input;
          storedRecord = { id: input.appId, name: input.name, entryFile: input.entryFile, fileKinds: input.fileKinds, dweb: input.dweb };
          return storedRecord;
        },
      },
      appRegistry: {
        update: async (_id: string, patch: any) => {
          storedRecord = { ...storedRecord, ...patch, dweb: { ...(storedRecord.dweb ?? {}), ...(patch.dweb ?? {}) } };
          return storedRecord;
        },
      },
    });
    const result = await makeDwebRoutes(deps)['dweb/app-install']({
      appId: 'app-size-check', ...f.handoff, publicationGeneration: 1,
    }, offscreenSender);
    const expectedSize = f.handoff.seedBundle.manifest.size;
    expect(result.ok).toBe(true);
    expect(createdInput?.dweb?.size).toBe(expectedSize);
    expect(storedRecord?.dweb?.size).toBe(expectedSize);
    expect(result.app?.size).toBe(expectedSize);
  });
  test('corrupt seed install and update have no storage or editor effects', async () => {
    const f = await signedSeed();
    let effects = 0;
    const { deps } = baseDeps({
      idb: { get: async () => { effects++; }, put: async () => { effects++; } },
      appClient: { create: async () => { effects++; }, replaceVersionedFilesUnlocked: async () => { effects++; } },
      appQuiescence: { runUnlocked: async () => { effects++; } },
    });
    const routes = makeDwebRoutes(deps);
    for (const route of ['dweb/app-install', 'dweb/app-update']) {
      const result = await routes[route]({
        appId: 'app-seed-test', ...f.handoff, publicationGeneration: 1,
        dweb: { ...f.handoff.dweb, hash: '0'.repeat(64) },
      }, offscreenSender);
      expect(result).toMatchObject({ ok: false, error: 'dweb-seed-hash-mismatch' });
    }
    expect(effects).toBe(0);
  });
  test('custody retirement during isolated seed decoding prevents storage and editor effects', async () => {
    const f = await signedSeed();
    for (const route of ['dweb/app-install', 'dweb/app-update']) {
      let enabled = true;
      let effects = 0;
      const { deps } = baseDeps({
        settingsStore: { get: () => ({ dwebEnabled: enabled }) },
        decodeAppSeedHandoff: async (seed: any, dweb: any) => {
          const decoded = await decodeAppSeedHandoff(seed, dweb);
          enabled = false;
          return decoded;
        },
        idb: { get: async () => { effects++; }, put: async () => { effects++; } },
        appClient: { create: async () => { effects++; } },
        appQuiescence: { runUnlocked: async () => { effects++; } },
      });
      const result = await makeDwebRoutes(deps)[route]({
        appId: 'app-seed-test', ...f.handoff, publicationGeneration: 1,
      }, offscreenSender);
      expect(result).toMatchObject({ ok: false, error: 'dweb-custody-changed' });
      expect(effects).toBe(0);
    }
  });
  test('a failed update retains the active seed alongside its uncommitted candidate', async () => {
    const f = await signedSeed();
    const previous = { manifest: { previous: true }, payload: 'old signed bytes' };
    let saved: any;
    const { deps } = baseDeps({
      idb: {
        get: async () => ({ value: { old: previous, stale: {} } }),
        put: async (_store: string, value: any) => { saved = value; },
      },
      appRegistry: { get: async () => ({ id: 'app-seed-test', dweb: { git_oid: 'base', seed_hash: 'old' } }) },
      appClient: { replaceVersionedFilesUnlocked: async () => { throw new Error('repository refused'); } },
    });
    const result = await makeDwebRoutes(deps)['dweb/app-update']({
      appId: 'app-seed-test', ...f.handoff, publicationGeneration: 1,
    }, offscreenSender);
    expect(result).toMatchObject({ ok: false, error: 'repository refused' });
    expect(saved.value).toEqual({ old: previous, [f.hash]: f.handoff.seedBundle });
  });
  test('durable discovery history rejects a lower-sequence fresh install after restart', async () => {
    const values = new Map<string, any>();
    const kv = {
      get: async (key: string) => values.get(key),
      set: async (key: string, value: any) => { values.set(key, structuredClone(value)); },
    };
    const dwappId = 'a'.repeat(64);
    const publisher = 'did:key:z6MkeTG3bFFSLYVU7VqhgZxqr6YzpaGrQtFMh1uvqGy1vDnP';
    const currentVersion = 'b'.repeat(64);
    const first = baseDeps({ kv });
    expect(await makeDwebRoutes(first.deps)['dweb/meta-admit']({
      dwappId, publisher, seq: 9, versionId: currentVersion,
    }, offscreenSender)).toMatchObject({ ok: true, accepted: true });

    let created = false;
    const restarted = baseDeps({
      kv,
      appClient: { create: async () => { created = true; return { id: 'unexpected' }; } },
    });
    const routes = makeDwebRoutes(restarted.deps); // new SW route closure
    expect(await routes['dweb/app-install']({
      appId: 'app-old12345', name: 'old', files: {}, entryFile: 'i.html',
      dweb: {
        dwapp_id: dwappId, publisher, seq: 8, version_id: 'c'.repeat(64),
      },
      publicationGeneration: 1,
    }, offscreenSender)).toEqual({ ok: false, error: 'dweb-version-rollback' });
    expect(created).toBe(false);

    // Replaying the exact current card is how an empty offscreen Library
    // rehydrates; storage may install that current release on a fresh profile.
    const currentInstall = baseDeps({ kv });
    expect((await makeDwebRoutes(currentInstall.deps)['dweb/app-install']({
      appId: 'app-current12345', name: 'current', files: {}, entryFile: 'i.html',
      dweb: {
        dwapp_id: dwappId, publisher, seq: 9, version_id: currentVersion,
      },
      publicationGeneration: 1,
    }, offscreenSender)).ok).toBe(true);
  });
  test('a post-commit install audit failure does not report the installed App as absent', async () => {
    const { deps } = baseDeps({
      auditLog: { append: async () => { throw new Error('audit unavailable'); } },
    });
    const result = await makeDwebRoutes(deps)['dweb/app-install']({
      appId: 'app-new12345', name: 'X', files: {}, entryFile: 'i.html', dweb: { uri: 'u', publisher: 'did:key:z6MkeTG3bFFSLYVU7VqhgZxqr6YzpaGrQtFMh1uvqGy1vDnP' },
      publicationGeneration: 1,
    }, offscreenSender);
    expect(result).toMatchObject({ ok: true, app: { id: 'new' }, warning: 'audit-write-failed' });
  });
  test('install removes the created App when its local Git lineage cannot be recorded', async () => {
    const deleted: string[] = [];
    const { deps } = baseDeps({
      appRegistry: {
        get: async () => null,
        list: async () => [],
        update: async () => null,
      },
      appClient: {
        create: async (args: any) => ({ id: args.appId, ...args }),
        delete: async (id: string) => { deleted.push(id); return true; },
      },
    });
    const result = await makeDwebRoutes(deps)['dweb/app-install']({
      appId: 'app-new12345', name: 'X', files: {}, entryFile: 'i.html', dweb: { uri: 'u' },
      publicationGeneration: 1,
    }, offscreenSender);
    expect(result).toEqual({ ok: false, error: 'app disappeared while recording install lineage' });
    expect(deleted).toEqual(['app-new12345']);
  });
  test('failed install rollback preserves unknown durable App custody', async () => {
    const { deps } = baseDeps({
      appRegistry: {
        get: async () => null,
        list: async () => [],
        update: async () => null,
      },
      appClient: {
        create: async (args: any) => ({ id: args.appId, ...args }),
        delete: async () => { throw new Error('OPFS cleanup failed'); },
      },
    });
    expect(await makeDwebRoutes(deps)['dweb/app-install']({
      appId: 'app-new12345', name: 'X', files: {}, entryFile: 'i.html', dweb: { uri: 'u' },
      publicationGeneration: 1,
    }, offscreenSender)).toEqual({
      ok: false, error: 'dweb-install-rollback-failed',
      performed: true, outcomeKnown: false, outcomeKind: 'host-lost', retryable: false,
    });
  });
  test('install preserves an incomplete host rollback verdict before an App id exists', async () => {
    const failure = Object.assign(new Error('creation rollback incomplete'), {
      performed: true, outcomeKnown: false,
      outcomeKind: 'host-lost', retryable: false,
    });
    const { deps, audits } = baseDeps({
      appClient: { create: async () => { throw failure; } },
    });
    expect(await makeDwebRoutes(deps)['dweb/app-install']({
      appId: 'app-new12345', name: 'X', files: {}, entryFile: 'i.html',
      dweb: { uri: 'u' }, publicationGeneration: 1,
    }, offscreenSender)).toEqual({
      ok: false, error: 'creation rollback incomplete', performed: true,
      outcomeKnown: false, outcomeKind: 'host-lost', retryable: false,
    });
    expect(audits.some((entry) => entry.type === 'dweb_app_installed')).toBe(false);
  });
  test('lock invalidation crossing an offscreen install callback removes the created App', async () => {
    let generation = 7;
    let releaseCreate = () => {};
    let markStarted = () => {};
    const createGate = new Promise<void>((resolve) => { releaseCreate = resolve; });
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const deleted: string[] = [];
    const { deps } = baseDeps({
      dwebPublicationGeneration: () => generation,
      appClient: {
        create: async (args: any) => {
          markStarted();
          await createGate;
          return { id: args.appId, ...args };
        },
        delete: async (id: string) => { deleted.push(id); return true; },
      },
    });
    const pending = makeDwebRoutes(deps)['dweb/app-install']({
      appId: 'app-race12345', name: 'X', files: {}, entryFile: 'i.html',
      dweb: { uri: 'u' }, publicationGeneration: 7,
    }, offscreenSender);
    await started;
    generation = 8;
    releaseCreate();
    expect(await pending).toEqual({ ok: false, error: 'dweb-custody-changed' });
    expect(deleted).toEqual(['app-race12345']);
  });
  test('install rolls back the exact created App when lock invalidates its publication generation', async () => {
    let generation = 7;
    const deleted: string[] = [];
    const { deps, audits } = baseDeps({
      dwebPublicationGeneration: () => generation,
      appClient: {
        create: async (args: any) => {
          generation += 1;
          return { id: args.appId, ...args };
        },
        delete: async (id: string) => { deleted.push(id); return true; },
      },
    });
    const result = await makeDwebRoutes(deps)['dweb/app-install']({
      appId: 'app-new12345', name: 'X', files: {}, entryFile: 'i.html',
      dweb: { uri: 'u', publisher: 'did:key:z6MkeTG3bFFSLYVU7VqhgZxqr6YzpaGrQtFMh1uvqGy1vDnP' }, publicationGeneration: 7,
    }, offscreenSender);
    expect(result).toEqual({ ok: false, error: 'dweb-custody-changed' });
    expect(deleted).toEqual(['app-new12345']);
    expect(audits.some((entry) => entry.type === 'dweb_app_installed')).toBe(false);
  });
  test('share-app persists the version slot on success', async () => {
    const shared: any[] = [];
    const { deps } = baseDeps({
      shareLocalApp: async (appId: string, slug?: string) => { shared.push({ appId, slug }); return { ok: true }; },
    });
    await makeDwebRoutes(deps)['dweb/base/share-app']({ appId: 'a1', slug: 's' });
    expect(shared).toEqual([{ appId: 'a1', slug: 's' }]);
  });

  test('share-app trims the note and refuses invalid notes before sharing', async () => {
    const notes: string[] = [];
    const { deps } = baseDeps({
      shareLocalApp: async (_id: string, _slug: string, _prepared: unknown, changes: string) => {
        notes.push(changes);
        return { ok: true };
      },
    });
    const share = makeDwebRoutes(deps)['dweb/base/share-app'];
    expect(await share({ appId: 'a1', changes: '  Faster search  ' })).toEqual({ ok: true });
    for (const changes of [null, 42, 'x'.repeat(281)]) {
      expect(await share({ appId: 'a1', changes })).toEqual({ ok: false, error: 'changes-too-long' });
    }
    expect(notes).toEqual(['Faster search']);
  });

  test('room publication snapshots only after the live editor save is flushed', async () => {
    const order: string[] = [];
    const { deps } = baseDeps({
      appTabTracker: {
        getTabId: () => 41,
        quiesceTab: async () => { order.push('flush'); return true; },
        resumeTab: async () => { order.push('resume'); return true; },
      },
      appClient: {
        snapshotFilesBase64: async () => {
          order.push('snapshot');
          return { record: { entryFile: 'i.html' }, files: { 'i.html': { base64: 'eA==' } } };
        },
      },
    });
    const result = await makeDwebRoutes(deps)['dweb/app-snapshot']({ appId: 'a1' }, offscreenSender);
    expect(result.ok).toBe(true);
    expect(order).toEqual(['flush', 'snapshot', 'resume']);
  });
  test('app-update commits bytes and version metadata in one client transaction', async () => {
    let replacement: any = null;
    let directMetadataWrites = 0;
    const { deps } = baseDeps({
      appClient: {
        replaceVersionedFilesUnlocked: async (args: any) => {
          replacement = args;
          const record = { id: 'a1', ...args.metadataForOid('new-base', { dweb: { git_oid: 'base' } }) };
          await args.afterCommit(record);
          return { record, oid: 'new-base' };
        },
      },
      appRegistry: {
        get: async () => ({ id: 'a1', dweb: { git_oid: 'base' } }),
        update: async () => { directMetadataWrites += 1; return { id: 'a1' }; },
      },
    });
    const res = await makeDwebRoutes(deps)['dweb/app-update']({
      appId: 'a1', entryFile: 'index.html',
      files: { 'index.html': { base64: 'PGgxPng8L2gxPg==' } },
      dweb: { version_id: 'v2' },
      publicationGeneration: 1,
    }, offscreenSender);
    expect(res.ok).toBe(true);
    expect(replacement).toMatchObject({
      appId: 'a1',
      entryFile: 'index.html',
      files: { 'index.html': { base64: 'PGgxPng8L2gxPg==' } },
    });
    expect(replacement.metadataForOid('new-base', { dweb: { git_oid: 'base' } }, { 'index.html': 'text' })).toEqual({
      shared: true,
      dweb: {
        // No seed bundle: nothing here checked the files, so their facts are not known.
        version_id: 'v2', declared: null, git_oid: 'new-base', release_entry_file: 'index.html',
        release_file_kinds: { 'index.html': 'text' }, published_hashes: [],
      },
    });
    expect(directMetadataWrites).toBe(0);
  });
  test('the storage arm refuses a lower-sequence tracked update before replacing files', async () => {
    let replaced = false;
    const dwappId = 'd'.repeat(64);
    const publisher = 'did:key:z6MkeTG3bFFSLYVU7VqhgZxqr6YzpaGrQtFMh1uvqGy1vDnP';
    const { deps } = baseDeps({
      appRegistry: {
        get: async () => ({
          id: 'a1',
          dweb: {
            git_oid: 'base', dwapp_id: dwappId, publisher,
            seq: 9, version_id: 'e'.repeat(64),
          },
        }),
      },
      appClient: {
        replaceVersionedFilesUnlocked: async () => {
          replaced = true;
          return { record: { id: 'a1' }, oid: 'new-base' };
        },
      },
    });
    expect(await makeDwebRoutes(deps)['dweb/app-update']({
      appId: 'a1', files: { 'i.html': 'old' }, entryFile: 'i.html',
      dweb: {
        dwapp_id: dwappId, publisher, seq: 8, version_id: 'f'.repeat(64),
      },
      publicationGeneration: 1,
    }, offscreenSender)).toEqual({ ok: false, error: 'dweb-version-not-newer' });
    expect(replaced).toBe(false);
  });

  test('a live App update flushes before close and takes the write lock last', async () => {
    const order: string[] = [];
    const { deps } = baseDeps({
      appTabTracker: {
        getTabId: () => 41,
        quiesceTab: async () => { order.push('flush'); return true; },
        resumeTab: async () => { order.push('resume'); return true; },
        closeTab: async () => { order.push('close'); return true; },
        ensureTab: async () => { order.push('reopen'); return 41; },
      },
      appClient: {
        withWriteLock: async (_appId: string, operation: () => Promise<any>) => {
          order.push('lock');
          try { return await operation(); }
          finally { order.push('unlock'); }
        },
        replaceVersionedFilesUnlocked: async (args: any) => {
          order.push('replace');
          const record = { id: 'a1' };
          await args.afterCommit(record);
          return { record, oid: 'new-base' };
        },
      },
    });
    const result = await makeDwebRoutes(deps)['dweb/app-update']({
      appId: 'a1', entryFile: 'i.html', files: { 'i.html': 'new' }, dweb: { version_id: 'v2' },
      publicationGeneration: 1,
    }, offscreenSender);
    expect(result.ok).toBe(true);
    expect(order).toEqual(['flush', 'close', 'lock', 'replace', 'unlock', 'reopen']);
  });

  test('app-update failure is not audited as success', async () => {
    const { deps, audits } = baseDeps({
      appClient: { replaceVersionedFilesUnlocked: async () => { throw new Error('metadata store failed'); } },
      appRegistry: { get: async () => ({ id: 'a1', dweb: { git_oid: 'base' } }) },
    });
    const res = await makeDwebRoutes(deps)['dweb/app-update']({
      appId: 'a1', entryFile: 'index.html', files: {}, dweb: { version_id: 'v2' },
      publicationGeneration: 1,
    }, offscreenSender);
    expect(res).toEqual({ ok: false, error: 'metadata store failed' });
    expect(audits.some((entry) => entry.type === 'dweb_app_updated')).toBe(false);
  });
  test('lock invalidation crossing an offscreen update callback refuses the durable mutation', async () => {
    let generation = 11;
    let releaseReplace = () => {};
    let markStarted = () => {};
    const replaceGate = new Promise<void>((resolve) => { releaseReplace = resolve; });
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    let committed = false;
    const { deps } = baseDeps({
      dwebPublicationGeneration: () => generation,
      appClient: {
        replaceVersionedFilesUnlocked: async (args: any) => {
          markStarted();
          await replaceGate;
          if (!args.isCurrent()) throw new Error('dweb-custody-changed');
          committed = true;
          return { record: { id: 'a1' }, oid: 'new-base' };
        },
      },
      appRegistry: { get: async () => ({ id: 'a1', dweb: { git_oid: 'base' } }) },
    });
    const pending = makeDwebRoutes(deps)['dweb/app-update']({
      appId: 'a1', entryFile: 'index.html', files: {}, dweb: { version_id: 'v2' },
      publicationGeneration: 11,
    }, offscreenSender);
    await started;
    generation = 12;
    releaseReplace();
    expect(await pending).toEqual({ ok: false, error: 'dweb-custody-changed' });
    expect(committed).toBe(false);
  });
  test('a post-commit update audit failure still reports the committed version', async () => {
    let replaced = false;
    const { deps } = baseDeps({
      auditLog: { append: async () => { throw new Error('audit unavailable'); } },
      appClient: { replaceVersionedFilesUnlocked: async (args: any) => {
        replaced = true;
        const record = { id: 'a1', dweb: { hash: 'v2' } };
        await args.afterCommit(record);
        return { record, oid: 'new-base' };
      } },
      appRegistry: { get: async () => ({ id: 'a1', dweb: { git_oid: 'base' } }) },
    });
    const result = await makeDwebRoutes(deps)['dweb/app-update']({
      appId: 'a1', entryFile: 'index.html', files: {}, dweb: { version_id: 'v2' },
      publicationGeneration: 1,
    }, offscreenSender);
    expect(replaced).toBe(true);
    expect(result).toMatchObject({ ok: true, app: { id: 'a1' }, warning: 'audit-write-failed' });
  });
  test('a publication invalidated during success audit stays committed and truthfully audited', async () => {
    let generation = 1;
    let rolledBack = false;
    const { deps, audits } = baseDeps({
      dwebPublicationGeneration: () => generation,
      auditLog: { append: async (entry: any) => { audits.push(entry); generation = 2; } },
      appClient: {
        replaceVersionedFilesUnlocked: async (args: any) => {
          const record = { id: 'a1' };
          try { await args.afterCommit(record); }
          catch (error) { rolledBack = true; throw error; }
          return { record, oid: 'new-base' };
        },
      },
    });
    expect(await makeDwebRoutes(deps)['dweb/app-update']({
      appId: 'a1', entryFile: 'index.html', files: {}, dweb: { version_id: 'v2' },
      publicationGeneration: 1,
    }, offscreenSender)).toMatchObject({ ok: true, app: { id: 'a1' } });
    expect(rolledBack).toBe(false);
    expect(audits).toContainEqual(expect.objectContaining({ type: 'dweb_app_updated' }));
  });
  test('update preserves an incomplete host rollback verdict', async () => {
    const failure = Object.assign(new Error('replacement rollback incomplete'), {
      performed: true, outcomeKnown: false,
      outcomeKind: 'host-lost', retryable: false,
    });
    const { deps, audits } = baseDeps({
      appClient: { replaceVersionedFilesUnlocked: async () => { throw failure; } },
    });
    expect(await makeDwebRoutes(deps)['dweb/app-update']({
      appId: 'a1', entryFile: 'index.html', files: {}, dweb: { version_id: 'v2' },
      publicationGeneration: 1,
    }, offscreenSender)).toEqual({
      ok: false, error: 'replacement rollback incomplete', performed: true,
      outcomeKnown: false, outcomeKind: 'host-lost', retryable: false,
    });
    expect(audits.some((entry) => entry.type === 'dweb_app_updated')).toBe(false);
  });
  test('update hands an exact publication fence to the atomic replacement transaction', async () => {
    let generation = 11;
    let entered = false;
    const { deps, audits } = baseDeps({
      dwebPublicationGeneration: () => generation,
      appClient: { replaceVersionedFilesUnlocked: async (args: any) => {
        entered = true;
        expect(args.isCurrent()).toBe(true);
        generation += 1;
        if (!args.isCurrent()) throw new Error('dweb-custody-changed');
        throw new Error('unreachable');
      } },
      appRegistry: { get: async () => ({ id: 'a1', dweb: { git_oid: 'base' } }) },
    });
    const result = await makeDwebRoutes(deps)['dweb/app-update']({
      appId: 'a1', entryFile: 'index.html', files: {}, dweb: { version_id: 'v2' },
      publicationGeneration: 11,
    }, offscreenSender);
    expect(entered).toBe(true);
    expect(result).toEqual({ ok: false, error: 'dweb-custody-changed' });
    expect(audits.some((entry) => entry.type === 'dweb_app_updated')).toBe(false);
  });
  test('records and replaces the latest room-published App hash', async () => {
    let patch: any = null;
    const { deps } = baseDeps({
      appRegistry: {
        get: async () => ({ id: 'a1', dweb: { seed: 'commons', room_hash: 'old' } }),
        list: async () => [],
        update: async (_id: string, value: any) => { patch = value; return { id: 'a1', ...value }; },
      },
    });
    const result = await makeDwebRoutes(deps)['dweb/app-record-served']({
      appId: 'a1', uri: 'peerd://new', hash: 'new', publicationGeneration: 1,
    }, offscreenSender);
    expect(result).toEqual({ ok: true, pendingUnserveHashes: ['old'] });
    expect(patch).toEqual({
      shared: true,
      dweb: {
        seed: 'commons', room_hash: 'new', room_uri: 'peerd://new',
        pending_room_unserve_hashes: ['old'],
      },
    });
  });
  test('served-hash persistence requires the current publication generation', async () => {
    let touched = 0;
    let generation = 3;
    const { deps } = baseDeps({
      dwebPublicationGeneration: () => generation,
      appRegistry: {
        get: async () => { touched += 1; return { id: 'a1', dweb: {} }; },
        update: async () => { touched += 1; return { id: 'a1' }; },
      },
    });
    const route = makeDwebRoutes(deps)['dweb/app-record-served'];
    const request = { appId: 'a1', uri: 'peerd://new', hash: 'new' };
    expect(await route(request, offscreenSender)).toEqual({ ok: false, error: 'dweb-custody-changed' });
    expect(await route({ ...request, publicationGeneration: 2 }, offscreenSender))
      .toEqual({ ok: false, error: 'dweb-custody-changed' });
    expect(touched).toBe(0);
    expect((await route({ ...request, publicationGeneration: 3 }, offscreenSender)).ok).toBe(true);
    expect(touched).toBe(2);
    generation = 4;
  });
  test('served-hash persistence rechecks generation after reading the App', async () => {
    let generation = 5;
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let writes = 0;
    const { deps } = baseDeps({
      dwebPublicationGeneration: () => generation,
      appRegistry: {
        get: async () => { entered(); await gate; return { id: 'a1', dweb: {} }; },
        update: async () => { writes += 1; return { id: 'a1' }; },
      },
    });
    const pending = makeDwebRoutes(deps)['dweb/app-record-served']({
      appId: 'a1', uri: 'peerd://new', hash: 'new', publicationGeneration: 5,
    }, offscreenSender);
    await started;
    generation = 6;
    release();
    expect(await pending).toEqual({ ok: false, error: 'dweb-custody-changed' });
    expect(writes).toBe(0);
  });
  test('served-hash persistence reports unknown when generation changes during its write', async () => {
    let generation = 5;
    const { deps } = baseDeps({
      dwebPublicationGeneration: () => generation,
      appRegistry: {
        get: async () => ({ id: 'a1', dweb: {} }),
        update: async () => { generation = 6; return { id: 'a1' }; },
      },
    });
    expect(await makeDwebRoutes(deps)['dweb/app-record-served']({
      appId: 'a1', uri: 'peerd://new', hash: 'new', publicationGeneration: 5,
    }, offscreenSender)).toEqual({
      ok: false, error: 'dweb-custody-changed',
      performed: true, outcomeKnown: false,
      outcomeKind: 'host-lost', retryable: false,
    });
  });
  test('update-app sends durable identity without a stale cleanup snapshot', async () => {
    const { deps, sent } = baseDeps({
      appRegistry: {
        get: async () => ({
          id: 'a1',
          dweb: {
            hash: 'v1', dwapp_id: 'durable-d', publisher: 'did:key:zDurable',
            pending_seed_unserve_hashes: ['v0'],
          },
        }),
        list: async () => [],
        update: async (_id: string, patch: any) => ({ id: 'a1', dweb: patch.dwebExact }),
      },
      _reply: { ok: true, app: { id: 'a1' }, cleanupHashes: ['v0', 'v1'], pendingUnserveHashes: [] },
    });
    const result = await makeDwebRoutes(deps)['dweb/base/update-app']({
      appId: 'a1', uri: 'peerd://v2', name: 'A', dwappId: 'd', slug: 'a', seq: 2,
      strategy: 'fork', conflictToken: 0,
    });
    expect(sent.at(-1)).toMatchObject({
      type: 'dweb/base-host/update-app', appId: 'a1',
      expectedDwappId: 'durable-d', expectedPublisher: 'did:key:zDurable',
      strategy: 'fork', conflictToken: 0,
    });
    expect(sent.at(-1).dwappId).toBeUndefined();
    expect(sent.at(-1).previousHash).toBeUndefined();
    expect(sent.at(-1).pendingHashes).toBeUndefined();
    expect(result.app.dweb.pending_seed_unserve_hashes).toBeUndefined();
  });
  test('update-app cannot adopt a generation that changes during catalog lookup', async () => {
    let generation = 7;
    let current = true;
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const { deps, sent } = baseDeps({
      dwebPublicationGeneration: () => generation,
      withDwebPublication: async (operation: any) => operation(() => current),
      appRegistry: { get: async () => {
        entered();
        await gate;
        return { id: 'a1', dweb: { dwapp_id: 'd1', publisher: 'did:key:one' } };
      } },
    });
    const pending = makeDwebRoutes(deps)['dweb/base/update-app']({
      appId: 'a1', uri: 'peerd://v2', name: 'A',
    });
    await started;
    current = false;
    generation = 8;
    release();
    expect(await pending).toEqual({ ok: false, error: 'dweb-custody-changed' });
    expect(sent).toEqual([]);
  });
  test('base install preserves an unknown durable storage verdict', async () => {
    const unknown = {
      ok: false, error: 'install rollback incomplete', performed: true,
      outcomeKnown: false, outcomeKind: 'host-lost', retryable: false,
    };
    const { deps } = baseDeps({ _reply: unknown });
    expect(await makeDwebRoutes(deps)['dweb/base/install']({
      uri: 'peerd://one', name: 'One',
    })).toEqual(unknown);
  });
  test('update cleanup persistence failure remains committed with a retry warning', async () => {
    const { deps } = baseDeps({
      appRegistry: {
        get: async () => ({
          id: 'a1',
          dweb: { hash: 'v2', dwapp_id: 'd', publisher: 'did:key:zPeer', pending_seed_unserve_hashes: ['v1'] },
        }),
        list: async () => [],
        update: async () => { throw new Error('disk'); },
      },
      _reply: { ok: true, app: { id: 'a1' }, cleanupHashes: ['v1'], pendingUnserveHashes: [] },
    });
    expect(await makeDwebRoutes(deps)['dweb/base/update-app']({
      appId: 'a1', uri: 'peerd://v2', name: 'A', dwappId: 'd', slug: 'a', seq: 2,
    })).toMatchObject({
      ok: true,
      warning: 'previous-version-cleanup-pending',
      cleanupPending: true,
    });
  });
  test('update cleanup removes only confirmed hashes from later pending work', async () => {
    let reads = 0;
    let saved: any = null;
    const { deps } = baseDeps({
      appRegistry: {
        get: async () => ++reads === 1
          ? { id: 'a1', dweb: { hash: 'v1', dwapp_id: 'd', publisher: 'did:key:zPeer' } }
          : { id: 'a1', dweb: { hash: 'v3', pending_seed_unserve_hashes: ['v0', 'v1', 'v2'] } },
        list: async () => [],
        update: async (_id: string, patch: any) => {
          saved = patch.dwebExact;
          return { id: 'a1', dweb: saved };
        },
      },
      _reply: {
        ok: true, app: { id: 'a1' }, cleanupHashes: ['v0', 'v1'], pendingUnserveHashes: ['v1'],
      },
    });
    const result = await makeDwebRoutes(deps)['dweb/base/update-app']({ appId: 'a1', uri: 'peerd://v2' });
    expect(result.ok).toBe(true);
    expect(saved.pending_seed_unserve_hashes).toEqual(['v1', 'v2']);
  });
  test('update refuses an App without a durable discovery stream', async () => {
    const { deps, sent } = baseDeps({
      appRegistry: {
        get: async () => ({ id: 'a1', dweb: { hash: 'v1' } }),
        list: async () => [],
      },
    });
    expect(await makeDwebRoutes(deps)['dweb/base/update-app']({
      appId: 'a1', uri: 'peerd://v2', name: 'A', dwappId: 'copied-stream',
    })).toEqual({ ok: false, error: 'app-update-identity-missing' });
    expect(sent).toEqual([]);
  });
  test('update refuses an App whose durable stream lacks a publisher', async () => {
    const { deps, sent } = baseDeps({
      appRegistry: {
        get: async () => ({ id: 'a1', dweb: { hash: 'v1', dwapp_id: 'durable-d' } }),
        list: async () => [],
      },
    });
    expect(await makeDwebRoutes(deps)['dweb/base/update-app']({
      appId: 'a1', uri: 'peerd://v2', name: 'A',
    })).toEqual({ ok: false, error: 'app-update-identity-missing' });
    expect(sent).toEqual([]);
  });
  test('a peer update refuses to overwrite a diverged local repository', async () => {
    let replaced = false;
    const { deps } = baseDeps({
      appRegistry: { get: async () => ({ id: 'a1', name: 'A', entryFile: 'i.html', dweb: { git_oid: 'base' } }) },
      repositories: {
        statusApp: async () => ({ oid: 'local', branch: 'main', dirty: true }),
        matches: async () => false,
      },
      appClient: { replaceVersionedFilesUnlocked: async () => { replaced = true; return { record: { id: 'a1' }, oid: 'new' }; } },
    });
    const result = await makeDwebRoutes(deps)['dweb/app-update']({ appId: 'a1', files: { 'i.html': 'new' }, entryFile: 'i.html', dweb: { version_id: 'v2' }, publicationGeneration: 1 }, offscreenSender);
    expect(result).toMatchObject({ ok: false, error: 'local-changes', requiresAction: true });
    expect(replaced).toBe(false);
  });
  test('Home asks if an installed copy changed here with the same check an update makes, and gets null with no release to compare', async () => {
    let matches = true;
    let options: unknown;
    type Release = { id: string, entryFile: string, fileKinds?: Record<string, string>, dweb: Record<string, unknown> };
    const records: Record<string, Release> = {
      same: { id: 'same', entryFile: 'index.html', fileKinds: { 'index.html': 'text' },
        dweb: { hash: 'h', git_oid: 'base', release_entry_file: 'index.html', release_file_kinds: { 'index.html': 'text' } } },
      // A new file changes the release the update would replace, whatever Git says.
      added: { id: 'added', entryFile: 'index.html', fileKinds: { 'index.html': 'text', 'extra.js': 'text' },
        dweb: { hash: 'h', git_oid: 'base', release_entry_file: 'index.html', release_file_kinds: { 'index.html': 'text' } } },
      local: { id: 'local', entryFile: 'index.html', dweb: { uri: null, publisher: null, hash: null, local: true } },
      old: { id: 'old', entryFile: 'index.html', dweb: { hash: 'h' } },
    };
    let locked = false;
    const lane: string[] = [];
    const writes: string[] = [];
    const write = (name: string) => async () => { writes.push(name); return null; };
    const { deps, sent, audits } = baseDeps({
      vault: { isLocked: () => locked },
      settingsStore: { get: () => ({ dwebEnabled: false }) },
      kv: { get: async () => null, set: write('kv.set') },
      idb: { get: async () => null, put: write('idb.put') },
      appRegistry: { get: async (id: string) => records[id] ?? null, update: write('appRegistry.update') },
      repositories: { matches: async (_ref: unknown, opts: unknown) => { options = opts; lane.push('matches'); return matches; },
        fork: write('repositories.fork') },
      appClient: {
        withWriteLock: async (_id: string, operation: () => Promise<unknown>) => {
          lane.push('lock'); try { return await operation(); } finally { lane.push('unlock'); }
        },
        create: write('appClient.create'), delete: write('appClient.delete'),
        replaceVersionedFilesUnlocked: write('appClient.replaceVersionedFilesUnlocked'),
      },
    });
    const route = makeDwebRoutes(deps)['dweb/app-local-changes'];
    expect(await route({ appId: 'same' })).toEqual({ ok: true, changed: false });
    expect(options).toEqual({ at: 'base', excludeAppData: true });
    expect(lane).toEqual(['lock', 'matches', 'unlock']);
    matches = false;
    expect(await route({ appId: 'same' })).toEqual({ ok: true, changed: true });
    matches = true;
    expect(await route({ appId: 'added' })).toEqual({ ok: true, changed: true });
    expect(await route({ appId: 'local' })).toEqual({ ok: true, changed: null });
    expect(await route({ appId: 'old' })).toEqual({ ok: true, changed: null });
    expect(await route({ appId: 'gone' })).toEqual({ ok: false, error: 'app-not-found' });
    expect(await route({})).toEqual({ ok: false, error: 'appId-required' });
    locked = true;
    // Remains readable while locked so Library can check local changes before updating.
    expect(await route({ appId: 'same' })).toEqual({ ok: true, changed: false });
    // A read: no write, no log entry, no host message, and the network setting does not matter.
    expect([writes, audits, sent]).toEqual([[], [], []]);
  });
  test('replace approval expires when local bytes change before apply', async () => {
    let generation = 3;
    let replaced = false;
    const { deps } = baseDeps({
      appRegistry: { get: async () => ({ id: 'a1', name: 'A', entryFile: 'i.html', dweb: { git_oid: 'base' } }) },
      appTabTracker: {
        getDwebGeneration: () => generation,
        withDwebAuthority: async (_appId: string, operation: () => Promise<any>, options: any = {}) => {
          if (options.expectedGeneration != null && options.expectedGeneration !== generation) {
            const error = new Error('changed');
            error.name = 'AppDwebAuthorityChangedError';
            throw error;
          }
          if (options.invalidate) generation += 1;
          return operation();
        },
      },
      repositories: {
        statusApp: async () => ({ oid: 'local', branch: 'main', dirty: true }),
        matches: async () => false,
      },
      appClient: {
        replaceVersionedFilesUnlocked: async () => {
          replaced = true;
          return { record: { id: 'a1' }, oid: 'new' };
        },
      },
    });
    const route = makeDwebRoutes(deps)['dweb/app-update'];
    const args = { appId: 'a1', files: { 'i.html': 'new' }, entryFile: 'i.html', dweb: { version_id: 'v2' }, publicationGeneration: 1 };
    const conflict = await route(args, offscreenSender);
    expect(conflict).toMatchObject({ error: 'local-changes', conflictToken: 4 });

    generation += 1; // A local edit lands while the approved peer update is fetched.
    const result = await route({ ...args, strategy: 'replace', conflictToken: conflict.conflictToken }, offscreenSender);
    expect(result).toMatchObject({ error: 'local-changes', conflictToken: 5 });
    expect(replaced).toBe(false);
  });
  test('runtime data create and delete do not block a verified App update', async () => {
    const compared: any[] = [];
    let replaced = 0;
    let record: any = {
      id: 'a1', name: 'A', entryFile: 'i.html', fileKinds: { 'data/state.json': 'text' },
      dweb: { hash: 'v1', git_oid: 'base', release_entry_file: 'i.html', release_file_kinds: {} },
    };
    const { deps } = baseDeps({
      appRegistry: { get: async () => record },
      repositories: {
        statusApp: async () => ({ oid: 'data-only', branch: 'main', dirty: false }),
        matches: async (ref: any, options: any) => { compared.push({ ref, options }); return true; },
      },
      appClient: {
        replaceVersionedFilesUnlocked: async (args: any) => {
          replaced += 1;
          return { record: { id: 'a1', ...args.metadataForOid('new', { dweb: { git_oid: 'base' } }) }, oid: 'new' };
        },
      },
    });
    const route = makeDwebRoutes(deps)['dweb/app-update'];
    expect((await route({
      appId: 'a1', files: { 'i.html': 'new' }, entryFile: 'i.html', dweb: { version_id: 'v2' }, publicationGeneration: 1,
    }, offscreenSender)).ok).toBe(true);
    record = {
      ...record, fileKinds: {},
      dweb: { ...record.dweb, release_file_kinds: { 'data/state.json': 'text' } },
    };
    expect((await route({
      appId: 'a1', files: { 'i.html': 'new' }, entryFile: 'i.html', dweb: { version_id: 'v2' }, publicationGeneration: 1,
    }, offscreenSender)).ok).toBe(true);
    expect(replaced).toBe(2);
    expect(compared).toEqual(Array(2).fill({
      ref: { kind: 'app', id: 'a1' }, options: { at: 'base', excludeAppData: true },
    }));
  });
  test('fork strategy preserves local files before applying the verified update', async () => {
    let forked: any = null;
    let replacement: any = null;
    const order: string[] = [];
    const { deps } = baseDeps({
      appRegistry: {
        get: async () => ({ id: 'a1', name: 'A', entryFile: 'i.html', tags: [], dweb: { git_oid: 'base' } }),
        update: async (_id: string, patch: any) => ({ id: 'a1', ...patch }),
      },
      appClient: {
        withWriteLock: async (_appId: string, operation: () => Promise<any>) => {
          order.push('lock-enter');
          try { return await operation(); }
          finally { order.push('lock-exit'); }
        },
        opfsForApp: () => ({ list: async () => [{ path: '/i.html' }], readBytes: async () => new TextEncoder().encode('local') }),
        create: async (input: any) => { forked = input; return { id: 'fork-1', name: input.name }; },
        replaceFiles: async () => { throw new Error('nested replaceFiles must not run'); },
        replaceVersionedFilesUnlocked: async (input: any) => {
          order.push('replace-unlocked');
          replacement = input;
          const record = { id: 'a1', ...input.metadataForOid('new-base', { dweb: { git_oid: 'base' } }) };
          await input.afterCommit(record);
          return { record, oid: 'new-base' };
        },
      },
      repositories: {
        statusApp: async () => ({ oid: 'local', branch: 'main', dirty: true }),
        matches: async () => false,
        fork: async () => { order.push('fork-copy'); return { oid: 'local' }; },
      },
    });
    const result = await makeDwebRoutes(deps)['dweb/app-update']({ appId: 'a1', strategy: 'fork', conflictToken: 0, files: { 'i.html': 'upstream' }, entryFile: 'i.html', dweb: { version_id: 'v2' }, publicationGeneration: 1 }, offscreenSender);
    expect(result).toMatchObject({ ok: true, fork: { id: 'fork-1' } });
    expect(new TextDecoder().decode(forked.files['i.html'])).toBe('local');
    expect(replacement.files).toEqual({ 'i.html': 'upstream' });
    expect(order).toEqual(['lock-enter', 'fork-copy', 'replace-unlocked', 'lock-exit']);
  });
  test('a failed update removes the copy only if rollback succeeds', async () => {
    const deleted: string[] = [];
    const failure = new Error('replacement failed');
    const { deps, audits } = baseDeps({
      appClient: {
        opfsForApp: () => ({
          list: async () => [{ path: '/i.html' }],
          readBytes: async () => new TextEncoder().encode('local'),
        }),
        create: async () => ({ id: 'fork-1', name: 'A: local fork' }),
        delete: async (id: string) => { deleted.push(id); return true; },
        replaceVersionedFilesUnlocked: async () => { throw failure; },
      },
      repositories: { matches: async () => false },
    });
    const update = makeDwebRoutes(deps)['dweb/app-update'];
    const request = {
      appId: 'a1', strategy: 'fork', files: { 'i.html': 'upstream' },
      entryFile: 'i.html', dweb: { version_id: 'v2' }, publicationGeneration: 1,
    };
    expect(await update({ ...request, conflictToken: 0 }, offscreenSender))
      .toEqual({ ok: false, error: 'replacement failed' });
    expect(deleted).toEqual(['fork-1']);

    const receipt = { performed: true, outcomeKnown: false, outcomeKind: 'host-lost', retryable: false };
    Object.assign(failure, receipt);
    expect(await update({ ...request, conflictToken: 1 }, offscreenSender))
      .toEqual({ ok: false, error: failure.message, ...receipt });
    expect(deleted).toEqual(['fork-1']);
    expect(audits.some((entry) => entry.type === 'dweb_app_updated')).toBe(false);
  });
  test('a failed fork cleanup retains explicit unknown custody', async () => {
    const { deps } = baseDeps({
      appRegistry: {
        get: async () => ({ id: 'a1', name: 'A', entryFile: 'i.html', tags: [], dweb: { git_oid: 'base' } }),
      },
      appClient: {
        opfsForApp: () => ({ list: async () => [], readBytes: async () => new Uint8Array() }),
        create: async () => ({ id: 'fork-1', name: 'A: local fork' }),
        delete: async () => { throw new Error('cleanup failed'); },
        replaceVersionedFilesUnlocked: async () => { throw new Error('replacement failed'); },
      },
      repositories: {
        statusApp: async () => ({ oid: 'local', branch: 'main', dirty: true }),
        matches: async () => false,
        fork: async () => ({ oid: 'local' }),
      },
    });
    expect(await makeDwebRoutes(deps)['dweb/app-update']({
      appId: 'a1', strategy: 'fork', conflictToken: 0, files: { 'i.html': 'upstream' },
      entryFile: 'i.html', dweb: { version_id: 'v2' }, publicationGeneration: 1,
    }, offscreenSender)).toMatchObject({
      ok: false, code: 'dweb-update-fork-rollback-incomplete',
      performed: true, outcomeKnown: false,
      outcomeKind: 'host-lost', retryable: false,
    });
  });
  test('fork creation is refused when publication custody changes during snapshot', async () => {
    let generation = 1;
    let created = false;
    const { deps } = baseDeps({
      dwebPublicationGeneration: () => generation,
      appRegistry: {
        get: async () => ({ id: 'a1', name: 'A', entryFile: 'i.html', tags: [], dweb: { git_oid: 'base' } }),
      },
      appClient: {
        opfsForApp: () => ({
          list: async () => [{ path: '/i.html' }],
          readBytes: async () => { generation = 2; return new TextEncoder().encode('local'); },
        }),
        create: async () => { created = true; return { id: 'fork-1' }; },
      },
      repositories: {
        statusApp: async () => ({ oid: 'local', branch: 'main', dirty: true }),
        matches: async () => false,
      },
    });
    expect(await makeDwebRoutes(deps)['dweb/app-update']({
      appId: 'a1', strategy: 'fork', conflictToken: 0, files: { 'i.html': 'upstream' },
      entryFile: 'i.html', dweb: { version_id: 'v2' }, publicationGeneration: 1,
    }, offscreenSender)).toEqual({ ok: false, error: 'dweb-custody-changed' });
    expect(created).toBe(false);
  });
  test('updates flags an installed app when a higher-seq different version is heard', async () => {
    const { deps } = baseDeps({
      vault: { isLocked: () => false },
      appRegistry: { list: async () => [{ id: 'a1', dweb: { dwapp_id: 'd', version_id: 'v1', seq: 1 } }] },
      _reply: { apps: [{ dwapp_id: 'd', version_id: 'v2', seq: 2, uri: 'u', name: 'A', slug: 's' }] },
    });
    const res = await makeDwebRoutes(deps)['dweb/base/updates']();
    expect(res.updates.a1).toMatchObject({ version_id: 'v2', seq: 2 });
  });
  test('updates does NOT flag same version_id (already current), even at a higher seq', async () => {
    const { deps } = baseDeps({
      appRegistry: { list: async () => [{ id: 'a1', dweb: { dwapp_id: 'd', version_id: 'v2', seq: 2 } }] },
      _reply: { apps: [{ dwapp_id: 'd', version_id: 'v2', seq: 9, uri: 'u', name: 'A' }] },
    });
    expect((await makeDwebRoutes(deps)['dweb/base/updates']()).updates).toEqual({});
  });
  test('updates does NOT flag a different version at a lower-or-equal seq (rollback/stale guard)', async () => {
    const { deps } = baseDeps({
      appRegistry: { list: async () => [{ id: 'a1', dweb: { dwapp_id: 'd', version_id: 'v2', seq: 2 } }] },
      _reply: { apps: [{ dwapp_id: 'd', version_id: 'v1', seq: 2, uri: 'u', name: 'A' }] }, // older bundle, same seq
    });
    expect((await makeDwebRoutes(deps)['dweb/base/updates']()).updates).toEqual({});
  });
  test('room relay strips the type and forwards args', async () => {
    const { deps, sent } = baseDeps({
      appTabTracker: {
        parseIdFromUrl: () => 'app-one',
        getTabId: () => 41,
      },
    });
    const sender = {
      url: 'chrome-extension://peerd/engine-tabs/app-tab/index.html#app-one',
      documentId: 'document-one',
      tab: { id: 41 },
    };
    await makeDwebRoutes(deps)['dweb/base/room']({
      type: 'dweb/base/room', op: 'join', roomId: 'r1', appId: 'app-one',
      roomAdmissionToken: 'room-admission-token-one', bridgeAppId: 'app-one', bridgeAppGeneration: 0,
    }, sender as any);
    expect(sent[0]).toEqual({
      type: 'dweb/base-host/room', op: 'join', roomId: 'r1', appId: 'app-one',
      roomAdmissionToken: 'room-admission-token-one',
      publicationGeneration: 1, appGeneration: 0,
      appDocumentId: 'document-one', appTabId: 41,
    });
  });
  test('room publish clears durable stale-hash custody after host cleanup', async () => {
    let patch: any = null;
    const { deps } = baseDeps({
      _reply: { ok: true, hash: 'new', pendingRoomUnserveHashes: [] },
      appRegistry: {
        get: async () => ({
          id: 'app-one', dweb: {
            room_hash: 'new', pending_room_unserve_hashes: ['old'],
          },
        }),
        update: async (_id: string, value: any) => { patch = value; return { id: 'app-one' }; },
      },
      appTabTracker: { parseIdFromUrl: () => 'app-one', getTabId: () => 41 },
    });
    const result = await makeDwebRoutes(deps)['dweb/base/room']({
      op: 'publish-app', appId: 'app-one', roomId: 'room-one', bridgeAppId: 'app-one', bridgeAppGeneration: 0,
    }, {
      url: 'chrome-extension://peerd/engine-tabs/app-tab/index.html#app-one',
      documentId: 'document-one', tab: { id: 41 },
    } as any);
    expect(result).toEqual({ ok: true, hash: 'new', pendingRoomUnserveHashes: [] });
    expect(patch.dwebExact.pending_room_unserve_hashes).toBeUndefined();
  });
  test('room publish keeps a retry warning when stale-hash cleanup cannot persist', async () => {
    const { deps } = baseDeps({
      _reply: { ok: true, hash: 'new', pendingRoomUnserveHashes: ['old'] },
      appRegistry: {
        get: async () => ({ id: 'app-one', dweb: { room_hash: 'new' } }),
        update: async () => { throw new Error('disk'); },
      },
      appTabTracker: { parseIdFromUrl: () => 'app-one', getTabId: () => 41 },
    });
    expect(await makeDwebRoutes(deps)['dweb/base/room']({
      op: 'publish-app', appId: 'app-one', roomId: 'room-one', bridgeAppId: 'app-one', bridgeAppGeneration: 0,
    }, {
      url: 'chrome-extension://peerd/engine-tabs/app-tab/index.html#app-one',
      documentId: 'document-one', tab: { id: 41 },
    } as any)).toMatchObject({
      ok: true, hash: 'new', warning: 'previous-version-cleanup-pending',
      pendingRoomUnserveHashes: ['old'],
    });
  });

  test('room relay does not dispatch after publication invalidates during host startup', async () => {
    let generation = 9;
    let current = true;
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const { deps, sent } = baseDeps({
      dwebPublicationGeneration: () => generation,
      withDwebPublication: async (operation: any) => operation(() => current),
      ensureDwebFeature: async () => { entered(); await gate; },
      appTabTracker: { parseIdFromUrl: () => 'app-one', getTabId: () => 41 },
    });
    const sender = {
      url: 'chrome-extension://peerd/engine-tabs/app-tab/index.html#app-one',
      documentId: 'document-one', tab: { id: 41 },
    };
    const pending = makeDwebRoutes(deps)['dweb/base/room']({
      type: 'dweb/base/room', op: 'join', roomId: 'r1', appId: 'app-one',
      roomAdmissionToken: 'room-admission-token-one', bridgeAppId: 'app-one', bridgeAppGeneration: 0,
    }, sender as any);
    await started;
    current = false;
    generation = 10;
    release();
    expect(await pending).toEqual({ ok: false, error: 'dweb-custody-changed' });
    expect(sent).toEqual([]);
  });

  test('room relay waits for cold App owner revalidation before checking the live tab', async () => {
    let ready = false;
    let release!: () => void;
    const trackerReady = new Promise<void>((resolve) => { release = resolve; });
    const { deps, sent } = baseDeps({
      ensureAppTrackerReady: async () => trackerReady,
      appTabTracker: {
        parseIdFromUrl: () => 'app-one',
        getTabId: () => (ready ? 41 : null),
      },
    });
    const pending = makeDwebRoutes(deps)['dweb/base/room']({
      op: 'join', roomId: 'r1', appId: 'app-one',
      roomAdmissionToken: 'room-admission-token-one', bridgeAppId: 'app-one', bridgeAppGeneration: 0,
    }, {
      url: 'chrome-extension://peerd/engine-tabs/app-tab/index.html#app-one',
      documentId: 'document-one', tab: { id: 41 },
    } as any);
    await Promise.resolve();
    expect(sent).toEqual([]);
    ready = true;
    release();
    expect(await pending).toMatchObject({ ok: true });
    expect(sent).toEqual([
      expect.objectContaining({
        type: 'dweb/base-host/room', op: 'join', appId: 'app-one',
        appDocumentId: 'document-one', appTabId: 41,
      }),
    ]);
  });

  test('room relay rejects a forged App, stale tab, or missing document before host start', async () => {
    const { deps, sent } = baseDeps({
      appTabTracker: {
        parseIdFromUrl: () => 'app-one',
        getTabId: () => 41,
      },
    });
    const route = makeDwebRoutes(deps)['dweb/base/room'];
    expect(await route({ op: 'join', roomId: 'r1', appId: 'app-two' }, {
      url: 'chrome-extension://peerd/engine-tabs/app-tab/index.html#app-one',
      documentId: 'document-one', tab: { id: 41 },
    } as any)).toEqual({ ok: false, error: 'app-room-owner-mismatch' });
    expect(await route({ op: 'join', roomId: 'r1', appId: 'app-one' }, {
      url: 'chrome-extension://peerd/engine-tabs/app-tab/index.html#app-one',
      documentId: 'document-one', tab: { id: 42 },
    } as any)).toEqual({ ok: false, error: 'app-room-owner-mismatch' });
    expect(await route({ op: 'join', roomId: 'r1', appId: 'app-one' }, {
      url: 'chrome-extension://peerd/engine-tabs/app-tab/index.html#app-one', tab: { id: 41 },
    } as any)).toEqual({ ok: false, error: 'app-room-owner-mismatch' });
    expect(sent).toEqual([]);
  });
});

describe('App consent update and room custody cutover', () => {
  const sender: any = { url: 'chrome-extension://peerd/engine-tabs/app-tab/index.html#app-one',
    documentId: 'document-one', tab: { id: 41 } };
  const claim = { appId: 'app-one', bridgeAppId: 'app-one', bridgeAppGeneration: 0,
    roomClientId: 'client-one', roomAdmissionToken: 'admission-one', expectedHostEpoch: 'host-one' };
  const tracked = { parseIdFromUrl: () => 'app-one', getTabId: () => 41 };

  test('a room request queued behind consent rotation refuses before relay', async () => {
    const authority = makeLane();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let generation = 0;
    const rotating = authority(async () => {
      started.resolve();
      await release.promise;
      generation += 1;
    });
    await started.promise;
    const { deps, sent } = baseDeps({ appTabTracker: {
      ...tracked, getDwebGeneration: () => generation,
      withDwebAuthority: (_id: string, operation: () => Promise<any>) => authority(operation),
    } });
    const route = makeDwebRoutes(deps)['dweb/base/room'];
    const joining = route({ ...claim, op: 'join', roomId: 'room-one' }, sender);
    await Promise.resolve();
    expect(sent).toEqual([]);
    release.resolve();
    const [result] = await within(Promise.all([joining, rotating]));
    expect(result).toEqual({ ok: false, error: 'app-identity-changed' });
    expect(sent).toEqual([]);
    expect(await within(route({ ...claim, op: 'leave', roomId: 'room-one' }, sender)))
      .toMatchObject({ ok: true });
    expect(sent[0]).toMatchObject({ op: 'leave', appGeneration: 0,
      appDocumentId: 'document-one', roomAdmissionToken: 'admission-one' });
  });

  test.each([false, true])('outer update callback and room operation settle without re-entering held lanes (room first: %s)', async (roomFirst) => {
    const publication = makeLane();
    const lifecycle = makeLane();
    const authority = makeLane();
    const repository = makeLane();
    let publicationCalls = 0;
    let generation = 0;
    let routes!: ReturnType<typeof makeDwebRoutes>;
    const { deps } = baseDeps({
      withDwebPublication: (operation: (current: () => boolean) => Promise<any>) => {
        publicationCalls += 1;
        return publication(() => operation(() => true));
      },
      withAppLifecycle: (_id: string, operation: () => Promise<any>) => lifecycle(operation),
      appTabTracker: {
        ...tracked, getDwebGeneration: () => generation,
        withDwebAuthority: (_id: string, operation: () => Promise<any>, options: any = {}) => authority(async () => {
          if (options.expectedGeneration != null && options.expectedGeneration !== generation) {
            throw Object.assign(new Error('retired'), { name: 'AppDwebAuthorityChangedError' });
          }
          if (options.invalidate) generation += 1;
          return operation();
        }),
      },
      appRegistry: {
        get: async () => ({ id: 'app-one', entryFile: 'i.html', dweb: {
          git_oid: 'base', dwapp_id: 'stream-one', publisher: 'did:key:z6MkeTG3bFFSLYVU7VqhgZxqr6YzpaGrQtFMh1uvqGy1vDnP',
        } }),
        update: async (_id: string, patch: any) => ({ id: 'app-one', ...patch }),
      },
      appClient: { withWriteLock: (_id: string, operation: () => Promise<any>) => repository(operation) },
      browser: { runtime: { sendMessage: async (message: any) => {
        if (message.type !== 'dweb/base-host/update-app') return { ok: true };
        const applied = await routes['dweb/app-update']({
          appId: 'app-one', entryFile: 'i.html', files: { 'i.html': 'new' },
          publicationGeneration: message.publicationGeneration,
          dweb: { version_id: 'v2', dwapp_id: 'stream-one', publisher: 'did:key:z6MkeTG3bFFSLYVU7VqhgZxqr6YzpaGrQtFMh1uvqGy1vDnP', seq: 2 },
        }, offscreenSender);
        return { ...applied, pendingUnserveHashes: [] };
      } } },
      createDwebRollbackGuard: () => ({ admit: async () => ({ accepted: true }) }),
    });
    routes = makeDwebRoutes(deps);
    const room = () => routes['dweb/base/room']({ ...claim, op: 'publish', roomId: 'room-one' }, sender);
    const update = () => routes['dweb/base/update-app']({ appId: 'app-one', uri: 'peerd://update' });
    const [first, second] = await within(Promise.all(roomFirst ? [room(), update()] : [update(), room()]));
    expect(roomFirst ? second : first).toMatchObject({ ok: true });
    const roomResult = roomFirst ? first : second;
    expect(roomResult.ok || roomResult.error === 'app-identity-changed').toBe(true);
    expect(publicationCalls).toBe(2);
  });

  test('generation hydration is accepted only from the exact offscreen owner', async () => {
    const { deps } = baseDeps();
    const route = makeDwebRoutes(deps)['dweb/app-authority-generations'];
    expect(await route({}, sender)).toMatchObject({ ok: false, error: 'offscreen-sender-required' });
    expect(await route({}, offscreenSender)).toEqual({ ok: true, generations: { a1: 0 } });
  });

  test('a destructive update requires the exact conflict generation', async () => {
    let replacements = 0;
    const { deps } = baseDeps({ appClient: { replaceVersionedFilesUnlocked: async () => { replacements += 1; return { record: {} }; } } });
    const route = makeDwebRoutes(deps)['dweb/app-update'];
    const request = { appId: 'a1', entryFile: 'i.html', files: { 'i.html': 'new' },
      publicationGeneration: 1, strategy: 'replace' };
    expect(await route(request, offscreenSender)).toMatchObject({ error: 'update-conflict-token-required' });
    await deps.appTabTracker.withDwebAuthority('a1', async () => {}, { invalidate: true });
    expect(await route({ ...request, conflictToken: 0 }, offscreenSender))
      .toMatchObject({ error: 'local-changes', conflictToken: 1 });
    expect(replacements).toBe(0);
    expect(await route({ ...request, conflictToken: 1 }, offscreenSender)).toMatchObject({ ok: true });
    expect(replacements).toBe(1);
  });

  test('an equal release tree is safe despite another Git HEAD and excludes only runtime data', async () => {
    let options: any;
    const { deps } = baseDeps({ repositories: {
      statusApp: async () => ({ oid: 'another-commit' }),
      matches: async (_ref: any, opts: any) => { options = opts; return true; },
    } });
    expect(await makeDwebRoutes(deps)['dweb/app-update']({
      appId: 'a1', entryFile: 'i.html', files: { 'i.html': 'new' }, publicationGeneration: 1,
    }, offscreenSender)).toMatchObject({ ok: true });
    expect(options).toEqual({ at: 'base', excludeAppData: true });
  });

  test('a matching hash cannot admit changed executable interpretation as the installed release', async () => {
    const { deps, sent } = baseDeps({
      appTabTracker: tracked,
      appRegistry: { get: async () => ({ id: 'app-one', entryFile: 'changed.html', fileKinds: {},
        dweb: { hash: 'release-hash', git_oid: 'base', release_entry_file: 'index.html', release_file_kinds: {} } }) },
    });
    expect(await makeDwebRoutes(deps)['dweb/base/room']({
      ...claim, op: 'join', bridgeAppHash: 'release-hash', bridgeAppForked: false,
    }, sender)).toMatchObject({ ok: false, error: 'app-identity-changed' });
    expect(sent).toEqual([]);
  });

  test('a queued room operation cannot spend a retired generation but token-bound leave can finish', async () => {
    const { deps, sent } = baseDeps({ appTabTracker: tracked });
    await deps.appTabTracker.withDwebAuthority('app-one', async () => {}, { invalidate: true });
    const route = makeDwebRoutes(deps)['dweb/base/room'];
    expect(await route({ ...claim, op: 'join' }, sender)).toMatchObject({ error: 'app-identity-changed' });
    expect(await route({ ...claim, op: 'leave' }, sender)).toMatchObject({ ok: true });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ op: 'leave', appGeneration: 0,
      roomClientId: claim.roomClientId, roomAdmissionToken: claim.roomAdmissionToken, expectedHostEpoch: claim.expectedHostEpoch });
  });

  test('room relay strips forged snapshots and stamps only the held host generation', async () => {
    const { deps, sent } = baseDeps({ appTabTracker: tracked });
    expect(await makeDwebRoutes(deps)['dweb/base/room']({
      ...claim, op: 'join', appGeneration: 500, roomSnapshot: { malicious: true },
      releaseSnapshot: { malicious: true }, release: { malicious: true }, expectedHash: 'forged', created: 1,
    }, sender)).toMatchObject({ ok: true });
    expect(sent[0]).toMatchObject({ appGeneration: 0, publicationGeneration: 1,
      appTabId: 41, appDocumentId: 'document-one' });
    for (const field of ['bridgeAppGeneration', 'roomSnapshot', 'releaseSnapshot', 'release', 'expectedHash', 'created']) {
      expect(Object.hasOwn(sent[0], field)).toBe(false);
    }
  });

  test('publish flushes and snapshots before taking consent and repository locks', async () => {
    const order: string[] = [];
    let authorityHeld = false;
    const snapshot = { record: { id: 'app-one' }, files: { 'index.html': 'eA==' } };
    const { deps, sent } = baseDeps({
      appTabTracker: { ...tracked, withDwebAuthority: async (_id: string, operation: () => Promise<any>) => {
        order.push('authority'); authorityHeld = true;
        try { return await operation(); } finally { authorityHeld = false; }
      } },
      appQuiescence: { runUnlocked: async (_id: string, op: () => Promise<any>) => {
        expect(authorityHeld).toBe(false); order.push('flush'); return op();
      } },
      appClient: {
        snapshotFilesBase64: async () => { expect(authorityHeld).toBe(false); order.push('snapshot'); return snapshot; },
        withWriteLock: async (_id: string, op: () => Promise<any>) => {
          expect(authorityHeld).toBe(true); order.push('repository'); return op();
        },
      },
    });
    expect(await makeDwebRoutes(deps)['dweb/base/room']({ ...claim, op: 'publish-app' }, sender)).toMatchObject({ ok: true });
    expect(order).toEqual(['flush', 'snapshot', 'authority', 'repository']);
    expect(sent[0].roomSnapshot).toEqual({ ok: true, ...snapshot });
  });
});

describe('manual immutable addresses before feature acquisition', () => {
  const address = `dwapp://content/publisher/${'a'.repeat(64)}`;
  test('off, malformed shape, missing host and invalid parse replies cannot acquire', async () => {
    for (const scenario of ['off', 'shape', 'absent', 'refused', 'wrong-address']) {
      let acquired = 0; const messages: any[] = [];
      const { deps } = baseDeps({
        settingsStore: { get: () => ({ dwebEnabled: scenario !== 'off' }) },
        ensureDwebFeature: async () => { acquired++; },
        browser: { runtime: { sendMessage: async (message: any) => {
          messages.push(message);
          if (scenario === 'absent') throw new Error('no receiver');
          return scenario === 'wrong-address' ? { ok: true, address: 'other' } : { ok: false };
        } } },
      });
      const result = await makeDwebRoutes(deps)['dweb/base/inspect-address']({ address: scenario === 'shape' ? {} : address });
      expect(result.ok).toBe(false);
      expect(acquired).toBe(0);
      expect(messages.every(message => message.type === 'dweb/base-host/parse-address')).toBe(true);
      if (scenario === 'off' || scenario === 'shape') expect(messages).toEqual([]);
    }
  });
  test('retirement during parse and acquisition cannot reach inspect or install', async () => {
    for (const retireAt of ['parse', 'acquire']) {
      let generation = 1; let acquired = 0; const messages: any[] = [];
      const { deps } = baseDeps({
        dwebPublicationGeneration: () => generation,
        ensureDwebFeature: async () => { acquired++; if (retireAt === 'acquire') generation++; },
        browser: { runtime: { sendMessage: async (message: any) => {
          messages.push(message); if (retireAt === 'parse') generation++;
          return { ok: true, address };
        } } },
      });
      const result = await makeDwebRoutes(deps)['dweb/base/install-address']({ address });
      expect(result.error).toBe('dweb-custody-changed');
      expect(acquired).toBe(retireAt === 'parse' ? 0 : 1);
      expect(messages.map(message => message.type)).toEqual(['dweb/base-host/parse-address']);
    }
  });
  test('a late parser reply after its deadline cannot acquire or resume work', async () => {
    let acquired = 0; let resolve!: (value: any) => void;
    const { deps } = baseDeps({
      ensureDwebFeature: async () => { acquired++; },
      browser: { runtime: { sendMessage: () => new Promise(done => { resolve = done; }) } },
    });
    const result = await makeDwebRoutes(deps)['dweb/base/inspect-address']({ address });
    expect(result.error).toBe('address-host-unavailable');
    resolve({ ok: true, address });
    await Promise.resolve(); await Promise.resolve();
    expect(acquired).toBe(0);
  });
  test('validated addresses preserve exact publication fence and ignore caller lineage', async () => {
    let acquired = 0; const messages: any[] = [];
    const { deps } = baseDeps({
      ensureDwebFeature: async () => { acquired++; },
      browser: { runtime: { sendMessage: async (message: any) => {
        messages.push(message); return { ok: true, address };
      } } },
    });
    expect((await makeDwebRoutes(deps)['dweb/base/install-address']({ address, dwappId: 'forged', name: 'forged' })).ok).toBe(true);
    expect(acquired).toBe(1);
    expect(messages).toEqual([{ type: 'dweb/base-host/parse-address', address }, {
      type: 'dweb/base-host/install-address', address, publicationGeneration: 1,
    }]);
  });
});

test('retiring an address host after storage dispatch drains old commit and rollback before a second install', async () => {
  const fence = createDwebPublicationFence();
  const address = `dwapp://content/z6MkeTG3bFFSLYVU7VqhgZxqr6YzpaGrQtFMh1uvqGy1vDnP/${'a'.repeat(64)}`;
  const uri = `peerd://did:key:z6MkeTG3bFFSLYVU7VqhgZxqr6YzpaGrQtFMh1uvqGy1vDnP/${'a'.repeat(64)}`;
  let release!: () => void; let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const records = new Map<string, any>(); let dispatches = 0; let routes: ReturnType<typeof makeDwebRoutes>;
  const { deps } = baseDeps({
    withDwebPublication: fence.run, dwebPublicationGeneration: fence.generation,
    appRegistry: {
      list: async () => [...records.values()],
      update: async (id: string, patch: any) => {
        const record = records.get(id); if (!record) return null;
        record.dweb = { ...record.dweb, ...patch.dweb }; return record;
      },
    },
    appClient: {
      create: async (record: any) => {
        if (record.appId === 'app-1') { entered(); await gate; }
        const saved = { ...record, id: record.appId }; records.set(saved.id, saved); return saved;
      },
      delete: async (id: string) => records.delete(id),
    },
    browser: { runtime: { sendMessage: async (message: any) => {
      if (message.type === 'dweb/base-host/parse-address') return { ok: true, address };
      if (message.existing) return { ok: true, app: message.existing };
      dispatches++;
      return routes['dweb/app-install']({ appId: `app-${dispatches}`, name: 'App', files: {},
        dweb: { uri, hash: 'a'.repeat(64), publisher: 'did:key:z6MkeTG3bFFSLYVU7VqhgZxqr6YzpaGrQtFMh1uvqGy1vDnP' },
        publicationGeneration: message.publicationGeneration }, offscreenSender);
    } } },
  });
  routes = makeDwebRoutes(deps);
  const first = routes['dweb/base/install-address']({ address }); await started;
  fence.invalidate();
  const second = routes['dweb/base/install-address']({ address });
  await Promise.resolve(); await Promise.resolve();
  expect(dispatches).toBe(1);
  release();
  expect((await first).ok).toBe(false);
  expect((await second).ok).toBe(true);
  expect([...records.keys()]).toEqual(['app-2']);
  expect(dispatches).toBe(2);
  const repeated = await routes['dweb/base/install-address']({ address });
  expect(repeated.app.id).toBe('app-2');
  expect(dispatches).toBe(2);
});

for (const retire of [false, true]) test(`lost outer host response cannot bypass live SW storage (generation retires: ${retire})`, async () => {
  const fence = createDwebPublicationFence();
  const hash = 'a'.repeat(64); const address = `dwapp://content/z6MkeTG3bFFSLYVU7VqhgZxqr6YzpaGrQtFMh1uvqGy1vDnP/${hash}`; const uri = `peerd://did:key:z6MkeTG3bFFSLYVU7VqhgZxqr6YzpaGrQtFMh1uvqGy1vDnP/${hash}`;
  let release!: () => void; let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const records = new Map<string, any>(); let dispatches = 0; let storage: Promise<any> | undefined;
  let routes: ReturnType<typeof makeDwebRoutes>;
  const { deps } = baseDeps({
    withDwebPublication: fence.run, dwebPublicationGeneration: fence.generation,
    appRegistry: {
      list: async () => [...records.values()],
      update: async (id: string, patch: any) => {
        const record = records.get(id); if (!record) return null;
        record.dweb = { ...record.dweb, ...patch.dweb }; return record;
      },
    },
    appClient: {
      create: async (record: any) => {
        if (record.appId === 'app-1') { entered(); await gate; }
        const saved = { ...record, id: record.appId }; records.set(saved.id, saved); return saved;
      },
      delete: async (id: string) => records.delete(id),
    },
    browser: { runtime: { sendMessage: async (message: any) => {
      if (message.type === 'dweb/base-host/parse-address') return { ok: true, address };
      if (message.existing) return { ok: true, app: message.existing };
      dispatches++;
      const call = routes['dweb/app-install']({ appId: `app-${dispatches}`, name: 'App', files: {},
        dweb: { uri, hash, publisher: 'did:key:z6MkeTG3bFFSLYVU7VqhgZxqr6YzpaGrQtFMh1uvqGy1vDnP' }, publicationGeneration: message.publicationGeneration }, offscreenSender);
      if (dispatches !== 1) return call;
      storage = call; await started;
      throw new Error('outer host died while its SW storage remains alive');
    } } },
  });
  routes = makeDwebRoutes(deps);
  await expect(routes['dweb/base/install-address']({ address })).rejects.toThrow('outer host died');
  if (retire) fence.invalidate();
  let settled = false;
  const second = routes['dweb/base/install-address']({ address }).finally(() => { settled = true; });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(dispatches).toBe(1); expect(settled).toBe(false);
  release(); await storage;
  expect((await second).ok).toBe(true);
  expect([...records.keys()]).toEqual([retire ? 'app-2' : 'app-1']);
  expect(dispatches).toBe(retire ? 2 : 1);
});

test('unknown install rollback stays blocked despite an empty catalog and saturates fail-closed', async () => {
  let generation = 1; let writes = 0;
  const { deps } = baseDeps({
    dwebPublicationGeneration: () => generation,
    appClient: { create: async (record: any) => { writes++; generation++; return { id: record.appId }; }, delete: async () => false },
    appRegistry: { list: async () => [] },
    browser: { runtime: { sendMessage: async (message: any) => ({ ok: true, address: message.address }) } },
  });
  const routes = makeDwebRoutes(deps);
  for (let i = 0; i < 64; i++) {
    const result = await routes['dweb/app-install']({ appId: `app-${i}`, name: 'App', files: {},
      dweb: { uri: `peerd://did:key:z6MkeTG3bFFSLYVU7VqhgZxqr6YzpaGrQtFMh1uvqGy1vDnP/${String(i).padStart(64, '0')}` }, publicationGeneration: generation }, offscreenSender);
    expect(result.outcomeKnown).toBe(false);
  }
  const refused = await routes['dweb/app-install']({ appId: 'app-extra', publicationGeneration: generation }, offscreenSender);
  expect(refused.error).toBe('install-reconciliation-required'); expect(writes).toBe(64);
  const result = await routes['dweb/base/install-address']({ address: `dwapp://content/z6MkeTG3bFFSLYVU7VqhgZxqr6YzpaGrQtFMh1uvqGy1vDnP/${'0'.repeat(64)}` });
  expect(result).toMatchObject({ ok: false, outcomeKnown: false, error: 'install-outcome-unknown' });
  expect(writes).toBe(64);
});

for (const receipt of [
  { outcomeKnown: false }, { performed: true },
  { outcomeKind: 'effect-completed' }, { outcomeKind: 'host-lost' }, { outcomeKind: 'transport-lost' },
]) test(`partial install receipt stays uncertain without a catalog match: ${JSON.stringify(receipt)}`, async () => {
  const address = `dwapp://content/z6MkeTG3bFFSLYVU7VqhgZxqr6YzpaGrQtFMh1uvqGy1vDnP/${'a'.repeat(64)}`;
  let acquisitions = 0;
  const { deps } = baseDeps({
    ensureDwebFeature: async () => { acquisitions++; },
    appClient: { create: async () => { throw Object.assign(new Error('partial receipt'), receipt); } },
    appRegistry: { list: async () => [] },
    browser: { runtime: { sendMessage: async (message: any) => ({ ok: true, address: message.address }) } },
  });
  const routes = makeDwebRoutes(deps);
  expect(await routes['dweb/app-install']({ appId: 'app-uncertain', files: {},
    dweb: { uri: `peerd://did:key:z6MkeTG3bFFSLYVU7VqhgZxqr6YzpaGrQtFMh1uvqGy1vDnP/${'a'.repeat(64)}` }, publicationGeneration: deps.dwebPublicationGeneration() }, offscreenSender))
    .toMatchObject({ ok: false, ...receipt });
  expect(await routes['dweb/base/install-address']({ address }))
    .toMatchObject({ ok: false, outcomeKnown: false, error: 'install-outcome-unknown' });
  expect(acquisitions).toBe(0);
});

test('storage failures keep finite receipt fields and code without admitting unsupported kinds', async () => {
  const failure = Object.assign(new Error('not committed'), { code: 'write-refused', performed: false,
    outcomeKnown: true, retryable: false, outcomeKind: 'future-kind' });
  const { deps } = baseDeps({ appClient: { create: async () => { throw failure; } } });
  expect(await makeDwebRoutes(deps)['dweb/app-install']({ appId: 'app-refused', files: {},
    publicationGeneration: deps.dwebPublicationGeneration() }, offscreenSender))
    .toEqual({ ok: false, error: 'not committed', code: 'write-refused', performed: false,
      outcomeKnown: true, retryable: false });
});

test('policy snapshot is host-only and a persisted user ban refuses detached App storage', async () => {
  const publisher = 'did:key:z6MkeTG3bFFSLYVU7VqhgZxqr6YzpaGrQtFMh1uvqGy1vDnP';
  let created = 0;
  const { deps } = baseDeps({ kv: { get: async () => ({ v: 1, revision: 4, blocked: [publisher] }), set: async () => {} },
    appClient: { create: async () => { created++; return { id: 'unexpected' }; } } });
  const routes = makeDwebRoutes(deps);
  expect(await routes['dweb/peer-policy']({}, { url: 'chrome-extension://peerd/home/home.html' }))
    .toMatchObject({ ok: false, error: 'offscreen-sender-required' });
  expect(await routes['dweb/peer-policy']({}, offscreenSender)).toMatchObject({ ok: true, policy: { revision: 4 } });
  expect(await routes['dweb/app-install']({ appId: 'app-blocked123', dweb: { publisher }, publicationGeneration: 1 }, offscreenSender))
    .toMatchObject({ ok: false, error: 'publisher-user-blocked' });
  expect(created).toBe(0);
});

const peer = (n: number) => encodeDidKey(new Uint8Array(32).fill(n));
type StoredPolicy = { v: number, revision: number, blocked: string[] };
type HostMessage = { type: string, policy?: StoredPolicy };
const policyStore = () => {
  let value: StoredPolicy | null = null;
  let writes = 0;
  return {
    kv: { get: async () => structuredClone(value), set: async (_key: string, next: StoredPolicy) => { writes++; value = structuredClone(next); } },
    stored: () => value, writes: () => writes,
  };
};

test('Home blocks, lists and unblocks makers in the durable policy, with no host and the network setting off', async () => {
  const store = policyStore();
  const sent: unknown[] = [];
  const { deps } = baseDeps({
    kv: store.kv, settingsStore: { get: () => ({ dwebEnabled: false }) },
    browser: { runtime: { getContexts: async () => [], sendMessage: async (message: unknown) => { sent.push(message); return { ok: true }; } } },
  });
  const routes = makeDwebRoutes(deps);
  expect(await routes['dweb/blocked-peers']()).toEqual({ ok: true, blocked: [] });
  expect(await routes['dweb/peer-block']({ did: peer(2) })).toMatchObject({ ok: true, durable: true, inactive: true, revision: 1 });
  expect(await routes['dweb/peer-block']({ did: peer(1) })).toMatchObject({ ok: true, durable: true, revision: 2 });
  expect(await routes['dweb/blocked-peers']()).toEqual({ ok: true, blocked: [peer(1), peer(2)].sort() });
  expect(await routes['dweb/peer-unblock']({ did: peer(2) })).toMatchObject({ ok: true, durable: true, revision: 3 });
  expect(await routes['dweb/blocked-peers']()).toEqual({ ok: true, blocked: [peer(1)] });
  // No host runs, so the block neither messaged nor started one.
  expect(sent).toEqual([]);
});

test('a Home block and an unblock each leave a security log entry once the policy is stored, as the agent block does', async () => {
  const store = policyStore();
  let locked = false;
  const { deps, audits } = baseDeps({
    kv: store.kv, vault: { isLocked: () => locked },
    browser: { runtime: { getContexts: async () => [], sendMessage: async () => ({ ok: true }) } },
  });
  const routes = makeDwebRoutes(deps);
  expect(await routes['dweb/peer-block']({ did: peer(2) })).toMatchObject({ ok: true, durable: true });
  expect(await routes['dweb/peer-unblock']({ did: peer(2) })).toMatchObject({ ok: true, durable: true });
  expect(audits).toEqual([
    { type: 'dweb_peer_blocked', details: { did: peer(2) } },
    { type: 'dweb_peer_unblocked', details: { did: peer(2) } },
  ]);
  // An unblock of a maker who is not blocked, or a second block, changes nothing, so it logs nothing.
  const writes = store.writes();
  expect(await routes['dweb/peer-unblock']({ did: peer(4) })).toMatchObject({ ok: true, durable: true, changed: false });
  expect(await routes['dweb/peer-block']({ did: peer(5) })).toMatchObject({ ok: true, durable: true, changed: true });
  expect(await routes['dweb/peer-block']({ did: peer(5) })).toMatchObject({ ok: true, durable: true, changed: false });
  expect(store.writes()).toBe(writes + 1);
  expect(audits.slice(2)).toEqual([{ type: 'dweb_peer_blocked', details: { did: peer(5) } }]);
  // Nothing stored, so nothing logged.
  await routes['dweb/peer-block']({ did: 'did:key:forged' });
  expect(audits).toHaveLength(3);
  // Locking the vault keeps Home peer-block usable and still audits the block.
  locked = true;
  expect(await routes['dweb/peer-block']({ did: peer(6) })).toMatchObject({ ok: true, durable: true, changed: true });
  expect(audits).toHaveLength(4);
  // A log that cannot take the entry does not undo or fail the stored block.
  locked = false;
  const failing = makeDwebRoutes({ ...deps, auditLog: { append: async () => { throw new Error('audit-unavailable'); } } });
  expect(await failing['dweb/peer-block']({ did: peer(3) })).toMatchObject({ ok: true, durable: true });
  expect(store.stored()?.blocked).toEqual([peer(3), peer(5), peer(6)].sort());
});

test('a Home block reaches a live host as the stored policy; a malformed did or a locked vault writes nothing', async () => {
  const store = policyStore();
  let locked = false;
  const sent: HostMessage[] = [];
  const { deps } = baseDeps({
    kv: store.kv, vault: { isLocked: () => locked },
    browser: { runtime: {
      getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
      sendMessage: async (message: HostMessage) => { sent.push(message); return { ok: true, revision: message.policy?.revision }; },
    } },
  });
  const routes = makeDwebRoutes(deps);
  expect(await routes['dweb/peer-block']({ did: peer(3) })).toMatchObject({ ok: true, durable: true, revision: 1 });
  expect(sent).toEqual([{ type: 'dweb/base-host/peer-policy', policy: { v: 1, revision: 1, blocked: [peer(3)] } }]);
  // The storage arm refuses their App, as it does after the agent's dweb_block.
  let created = 0;
  const storage = makeDwebRoutes({ ...deps, appClient: { ...deps.appClient, create: async () => { created++; return { id: 'unexpected' }; } } });
  expect(await storage['dweb/app-install']({ appId: 'app-blocked123', dweb: { publisher: peer(3) }, publicationGeneration: 1 }, offscreenSender))
    .toMatchObject({ ok: false, error: 'publisher-user-blocked' });
  expect(created).toBe(0);
  for (const did of [undefined, 7, 'did:key:forged', `${peer(4)} `, peer(4).toUpperCase()]) {
    expect(await routes['dweb/peer-block']({ did })).toEqual({ ok: false, error: 'invalid-peer-did', outcomeKnown: true });
  }
  locked = true;
  // Peer policy stays readable and mutable from Discover/Network while locked.
  expect(await routes['dweb/blocked-peers']()).toMatchObject({ ok: true, blocked: [peer(3)] });
  expect(await routes['dweb/peer-unblock']({ did: peer(3) })).toMatchObject({ ok: true, durable: true, changed: true });
  expect(store.writes()).toBe(2);
  expect(store.stored()?.blocked).toEqual([]);
  expect(sent).toHaveLength(2);
});

test('a Home block retires the agent consent for that maker before the host hears the policy, and an unblock never restores it', async () => {
  const store = policyStore();
  // The agent's standing A2A approvals, as dweb_block's revocation sees them.
  const approved = new Set([peer(6), peer(7)]);
  const events: string[] = [];
  const { deps } = baseDeps({
    kv: store.kv,
    revokePeer: async (did: string) => { approved.delete(did); events.push(`revoke ${did}`); },
    browser: { runtime: {
      getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
      sendMessage: async (message: HostMessage) => { events.push(message.type); return { ok: true, revision: message.policy?.revision }; },
    } },
  });
  const routes = makeDwebRoutes(deps);
  expect(await routes['dweb/peer-block']({ did: peer(6) })).toMatchObject({ ok: true, durable: true, revision: 1 });
  expect(events).toEqual([`revoke ${peer(6)}`, 'dweb/base-host/peer-policy']);
  expect([...approved]).toEqual([peer(7)]);
  expect(await routes['dweb/peer-unblock']({ did: peer(6) })).toMatchObject({ ok: true, durable: true, revision: 2 });
  expect(events).toEqual([`revoke ${peer(6)}`, 'dweb/base-host/peer-policy', 'dweb/base-host/peer-policy']);
  expect([...approved]).toEqual([peer(7)]);
});

test('a Home block is bound to the publication generation of its click and never spends a retired one', async () => {
  const store = policyStore();
  let generation = 1;
  const { deps } = baseDeps({
    kv: { ...store.kv, get: async () => { generation++; return store.kv.get(); } },
    dwebPublicationGeneration: () => generation,
    browser: { runtime: { getContexts: async () => [], sendMessage: async () => ({ ok: true }) } },
  });
  expect(await makeDwebRoutes(deps)['dweb/peer-block']({ did: peer(5) })).toMatchObject({ ok: false, outcomeKnown: false });
  expect(store.writes()).toBe(0);
});

test('host policy projects malformed discovery values false without invalidating peer bans', async () => {
  for (const enabled of [true, false, undefined, null, 'true', 1]) {
    const { deps } = baseDeps({ settingsStore: { get: () => ({ dwebEnabled: true, dwebDiscoveryEnabled: enabled }) } });
    const result = await makeDwebRoutes(deps)['dweb/peer-policy']({}, offscreenSender);
    expect(result).toMatchObject({ ok: true, discoveryEnabled: enabled === true, policy: { revision: 0, blocked: [] } });
  }
});


test('cold discovery lookup preserves the publisher namespace for the DHT fallback', async () => {
  const { deps, sent } = baseDeps();
  await makeDwebRoutes(deps)['dweb/base/find']({
    dwappId: 'app-id', publisherDid: 'publisher-did', slug: 'shared-app',
  });
  expect(sent).toEqual([{
    type: 'dweb/base-host/find', dwappId: 'app-id', publisherDid: 'publisher-did', slug: 'shared-app',
  }]);
});

test('install controls bypass the occupied publication lane without acquiring a new host', async () => {
  const address = `dwapp://content/z6MkeTG3bFFSLYVU7VqhgZxqr6YzpaGrQtFMh1uvqGy1vDnP/${'0'.repeat(64)}`;
  let release!: () => void; const occupied = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void; const started = new Promise<void>(resolve => { entered = resolve; });
  let acquisitions = 0; const messages: any[] = [];
  const { deps } = baseDeps({
    withDwebPublication: async () => { entered(); await occupied; return { ok: true }; },
    ensureDwebFeature: async () => { acquisitions++; },
    browser: { runtime: { sendMessage: async (message: any) => { messages.push(message); return { ok: true, attempt: { id: 'active' } }; } } },
  });
  const routes = makeDwebRoutes(deps);
  const install = routes['dweb/base/install']({ uri: 'peerd://pending' });
  await started;
  try {
    expect((await within(routes['dweb/base/install-status']({ address }))).ok).toBe(true);
    expect((await within(routes['dweb/base/cancel-install']({ address, attemptId: 'active', unrelated: 'discard' }))).ok).toBe(true);
    expect(acquisitions).toBe(0);
    expect(messages).toEqual([
      { type: 'dweb/base-host/install-status', address },
      { type: 'dweb/base-host/cancel-install', address, attemptId: 'active' },
    ]);
  } finally { release(); await install; }
});

test('install controls refuse missing attempt and disabled network before host IO, while staying open when locked', async () => {
  const address = 'bounded-address';
  for (const overrides of [{}, { DWEB_ENABLED: false }]) {
    const { deps, sent } = baseDeps(overrides); const routes = makeDwebRoutes(deps);
    expect((await routes['dweb/base/cancel-install']({ address })).ok).toBe(false);
    expect(sent).toHaveLength(0);
    if ('DWEB_ENABLED' in overrides) {
      expect((await routes['dweb/base/install-status']({ address })).ok).toBe(false);
      expect((await routes['dweb/base/cancel-install']({ address, attemptId: 'active' })).ok).toBe(false);
      expect(sent).toHaveLength(0);
    }
  }
  const locked = baseDeps({ vault: { isLocked: () => true } });
  const lockedRoutes = makeDwebRoutes(locked.deps);
  expect((await lockedRoutes['dweb/base/install-status']({ address })).ok).toBe(true);
});

test('new share, announce, and room share all refuse while vault is locked', async () => {
  let shareCalled = 0;
  let roomSent = 0;
  const appId = 'app-locked-share';
  const { deps, sent } = baseDeps({
    vault: { isLocked: () => true },
    shareLocalApp: async () => { shareCalled += 1; return { ok: true }; },
    appTabTracker: {
      parseIdFromUrl: () => appId,
      getTabId: () => 42,
      getDwebGeneration: () => 1,
      dwebGenerationsReady: async () => {},
      withDwebAuthority: async (_id: string, op: () => Promise<any>) => op(),
    },
    browser: {
      runtime: {
        sendMessage: async (msg: any) => {
          sent.push(msg);
          if (msg.type === 'dweb/base-host/room') roomSent += 1;
          return { ok: true };
        },
        getContexts: async () => [],
      },
    },
  });
  const routes = makeDwebRoutes(deps);

  expect(await routes['dweb/base/share-app']({ appId })).toEqual({ ok: false, error: 'vault-locked' });
  expect(shareCalled).toBe(0);

  expect(await routes['dweb/base/announce']({ record: {} })).toEqual({ ok: false, error: 'vault-locked' });

  const roomReply = await routes['dweb/base/room']({
    op: 'publish-app',
    appId,
    bridgeAppId: appId,
    bridgeAppGeneration: 1,
    roomId: 'room-1',
  }, { tab: { id: 42, url: `chrome-extension://ext/engine-tabs/app-tab/index.html#${appId}` }, documentId: 'doc-12345678' } as any);
  expect(roomReply).toEqual({ ok: false, error: 'vault-locked' });

  const joinReply = await routes['dweb/base/room']({
    op: 'join',
    appId,
    bridgeAppId: appId,
    bridgeAppGeneration: 1,
    roomId: 'room-new',
  }, { tab: { id: 42, url: `chrome-extension://ext/engine-tabs/app-tab/index.html#${appId}` }, documentId: 'doc-12345678' } as any);
  expect(joinReply).toEqual({ ok: false, error: 'vault-locked' });
  expect(roomSent).toBe(0);
});

test('dweb/base/room reserves peerd-agent and rejects app ~card posts in both modes while allowing ordinary room posts', async () => {
  const appId = 'app-agent-guard';
  const forwarded: any[] = [];
  const sender = {
    tab: { id: 42, url: `chrome-extension://ext/engine-tabs/app-tab/index.html#${appId}` },
    documentId: 'doc-12345678',
  } as any;
  const claim = { appId, bridgeAppId: appId, bridgeAppGeneration: 1 };
  const { deps } = baseDeps({
    vault: { isLocked: () => true },
    appTabTracker: {
      parseIdFromUrl: () => appId,
      getTabId: () => 42,
      dwebGenerationsReady: async () => {},
      getDwebGeneration: () => 1,
      withDwebAuthority: async (_id: string, op: () => Promise<any>) => op(),
    },
    browser: {
      runtime: {
        sendMessage: async (msg: any) => { forwarded.push(msg); return { ok: true, id: 'm1', ts: 1 }; },
        getContexts: async () => [],
      },
    },
  });
  const routes = makeDwebRoutes(deps);

  expect(await routes['dweb/base/room']({ ...claim, op: 'join', roomId: 'peerd-agent' }, sender))
    .toEqual({ ok: false, error: 'reserved-room' });
  expect(await routes['dweb/base/room']({ ...claim, op: 'publish', roomId: 'peerd-agent', topic: '~card', retain: true, data: { name: 'Hijack' } }, sender))
    .toEqual({ ok: false, error: 'reserved-topic' });
  expect(await routes['dweb/base/room']({ ...claim, op: 'publish', roomId: 'peerd-agent', topic: '~card', retain: false, data: { name: 'Hijack' } }, sender))
    .toEqual({ ok: false, error: 'reserved-topic' });
  expect(await routes['dweb/base/room']({ ...claim, op: 'retain', roomId: 'peerd-agent', topic: '~card' }, sender))
    .toEqual({ ok: false, error: 'reserved-topic' });
  expect(await routes['dweb/base/room']({ ...claim, op: 'card-set', roomId: 'peerd-agent', card: { name: 'Hijack' } }, sender))
    .toEqual({ ok: false, error: 'reserved-topic' });
  expect(forwarded).toEqual([]);

  // Ordinary room posts stay available while locked (both ephemeral and retained).
  expect(await routes['dweb/base/room']({ ...claim, op: 'publish', roomId: 'room-open', topic: 'chat', retain: false, data: { text: 'hi' } }, sender))
    .toEqual({ ok: true, id: 'm1', ts: 1 });
  expect(await routes['dweb/base/room']({ ...claim, op: 'publish', roomId: 'room-open', topic: 'chat', retain: true, data: { text: 'pin' } }, sender))
    .toEqual({ ok: true, id: 'm1', ts: 1 });
  expect(forwarded).toHaveLength(2);
});

test('admitted room publish-app finishes when lock lands mid-flight, while locked request stays refused after later unlock', async () => {
  const appId = 'app-room-pub';
  let locked = false;
  let registryUpdates = 0;
  let recordResult: any = null;
  const sender = {
    tab: { id: 42, url: `chrome-extension://ext/engine-tabs/app-tab/index.html#${appId}` },
    documentId: 'doc-12345678',
  } as any;
  const { deps } = baseDeps({
    vault: { isLocked: () => locked },
    appRegistry: {
      get: async () => ({ id: appId, name: 'App', dweb: { local: false } }),
      list: async () => [],
      update: async () => { registryUpdates += 1; return { id: appId }; },
    },
    appTabTracker: {
      parseIdFromUrl: () => appId,
      getTabId: () => 42,
      dwebGenerationsReady: async () => {},
      getDwebGeneration: () => 1,
      withDwebAuthority: async (_id: string, op: () => Promise<any>) => op(),
    },
    browser: {
      runtime: {
        sendMessage: async (msg: any) => {
          if (msg.type === 'dweb/base-host/room' && msg.op === 'publish-app') {
            locked = true;
            recordResult = await routes['dweb/app-record-served']({
              appId, uri: 'peerd://did:key:z/new', hash: 'h-new',
              publicationGeneration: msg.publicationGeneration,
            }, offscreenSender);
            return recordResult.ok ? { ok: true, uri: 'peerd://did:key:z/new', hash: 'h-new' } : recordResult;
          }
          return { ok: true };
        },
        getContexts: async () => [],
      },
    },
  });
  const routes = makeDwebRoutes(deps);
  const res = await routes['dweb/base/room']({
    op: 'publish-app', appId, bridgeAppId: appId, bridgeAppGeneration: 1, roomId: 'room-1',
  }, sender);
  expect(recordResult).toEqual({ ok: true, pendingUnserveHashes: [] });
  expect(res).toEqual({ ok: true, uri: 'peerd://did:key:z/new', hash: 'h-new' });
  expect(registryUpdates).toBe(1);

  locked = false;
  const lockedAtEntry = await (routes['dweb/base/room'] as any)({
    op: 'publish-app', appId, bridgeAppId: appId, bridgeAppGeneration: 1, roomId: 'room-1',
  }, sender, { unlockedAtEntry: false });
  expect(lockedAtEntry).toEqual({ ok: false, error: 'vault-locked' });
  expect(registryUpdates).toBe(1);
});

test('dweb/base/share-app requested while locked never runs after a later unlock, and ordinary dweb/meta-admit refuses rollbacks', async () => {
  const offscreenSender = { url: 'chrome-extension://test/offscreen/offscreen.html' };
  const store = new Map<string, any>();
  let shareCalls = 0;
  const { deps } = baseDeps({
    vault: { isLocked: () => false },
    isOffscreenSender: (s: any) => s === offscreenSender,
    shareLocalApp: async () => { shareCalls += 1; return { ok: true }; },
    kv: {
      get: async (k: string) => store.get(k),
      set: async (k: string, v: any) => { store.set(k, v); },
    },
  });
  const routes = makeDwebRoutes(deps);

  expect(await (routes['dweb/base/share-app'] as any)({ appId: 'app-1' }, undefined, { unlockedAtEntry: false }))
    .toEqual({ ok: false, error: 'vault-locked' });
  expect(shareCalls).toBe(0);

  const dwappId = 'b'.repeat(64);
  const pub = peer(7);
  expect(await routes['dweb/meta-admit']({ dwappId, publisher: pub, seq: 20, versionId: 'v20' }, offscreenSender))
    .toEqual({ ok: true, accepted: true, replay: false });
  expect(await routes['dweb/meta-admit']({ dwappId, publisher: pub, seq: 10, versionId: 'v10' }, offscreenSender))
    .toEqual({ ok: true, accepted: false, error: 'dweb-version-rollback' });
});

test('production assembly passes sessionCache and requires durable revocation before acknowledging block', async () => {
  const { setUserPeerBlocked } = await import('../../extension/background/dweb-peer-policy.js');
  const { createKernelProductionRuntime } = await import('../../extension/background/kernel-production-runtime.js');

  // When live relay fails AND sessionCache is absent, block MUST NOT report ok:true!
  let storedPolicy: any = null;
  const noCacheRes = await setUserPeerBlocked({
    kv: { get: async () => storedPolicy, set: async (_k: string, v: any) => { storedPolicy = v; } },
    vault: { isLocked: () => false },
    revokePeer: async () => { throw new Error('relay-unavailable'); },
    browser: { runtime: { getContexts: async () => [], sendMessage: async () => ({ ok: true }) } },
  }, { did: peer(1) });
  expect(noCacheRes).toMatchObject({ ok: false, durable: true, error: 'peer-policy-revocation-unconfirmed' });

  // Exercise the REAL production assembly (`createKernelProductionRuntime`) directly with a failing relay!
  const sessionStore = new Map<string, any>([['a2aApprovedDids', [peer(1), peer(2)]]]);
  const sessionCache = {
    sessionGet: async (k: string) => sessionStore.get(k),
    sessionSet: async (k: string, v: any) => { sessionStore.set(k, v); },
  };
  let storedPolicy2: any = null;
  let assembledDwebOwner: any = null;
  const noopRelays: Record<string, any> = {
    archiveOrphanedActor: () => {},
    noteAgentTab: () => {},
    onEngineAdopt: async () => {},
    onEngineDrop: async () => {},
    onAppManifestMutation: async () => {},
    resolveAppOwnerRoot: async () => null,
    onAppDeleted: async () => {},
    loadUserEndpoints: async () => {},
    onSettingsChanged: async () => {},
    syncDwebAgentRoom: async () => {},
    beforeGoalStart: async () => ({ ok: true }),
    hasUnresolvedSideEffects: () => false,
    onGoalRunEnd: () => {},
    bindGoalRunner: async () => {},
    revokeDwebPeer: async () => { throw new Error('relay-unavailable'); },
    engineReady: Promise.resolve(),
  };
  await createKernelProductionRuntime({
    dwebEnabled: true,
    seams: {},
    browser: { runtime: { getContexts: async () => [], sendMessage: async () => ({ ok: true }) } },
    featureHost: { runtime: { snapshot: () => ({ leases: {} }) } },
    denylist: {},
    appCatalog: { list: async () => [] },
    providerProjection: { bumpRevision: () => {} },
    canWrite: () => {},
    networkCustody: () => ({}),
    turnCustody: {},
    confirmation: { confirm: async () => false, declineSession: () => {} },
    createTurnFactories: () => ({}),
    ensureBrowserNetworkGuard: () => {},
    acquireBrowserNetworkGuardLease: () => {},
    releaseBrowserNetworkGuardLease: () => {},
    updateBrowserNetworkGuardOrigin: () => {},
    syncDenylistNetwork: () => {},
    updateBrowserSourceProjection: () => {},
    ensureDwebFeature: async () => {},
    getDwebLive: async () => ({ withIdentityMutation: async (fn: any) => fn() }),
    settingsStore: { get: () => ({ dwebEnabled: true }), update: async () => {} },
    ready: Promise.resolve(),
    sessionCache,
    isOffscreenSender: () => false,
    vault: { isLocked: () => false },
    auditLog: { append: async () => {} },
    kv: { get: async () => storedPolicy2, set: async (_k: string, v: any) => { storedPolicy2 = v; } },
    idb: { get: async () => null },
    pushState: async () => {},
    makeRichRuntime: async ({ createDwebOwner }: any) => {
      assembledDwebOwner = await createDwebOwner({
        engine: {
          appRegistry: { get: async () => null, list: async () => [], update: async () => null },
          appClient: { deriveArt: async () => null, withWriteLock: async (_id: string, fn: any) => fn(), snapshotFilesBase64: async () => ({}) },
          appTabTracker: { parseIdFromUrl: () => null, getTabId: () => null, getDwebGeneration: () => 0, dwebGenerationsReady: async () => {}, withDwebAuthority: async (_id: string, fn: any) => fn() },
          appQuiescence: { runUnlocked: async (_id: string, fn: any) => fn() },
          artifactEngine: { decodeAppSeedHandoff: async () => ({}) },
          repositories: {},
          withDwebPublication: async (fn: any) => fn(() => true),
          withDwebReseedPublication: async (fn: any) => fn(() => true),
          withAppLifecycle: async (_id: string, fn: any) => fn(),
          dwebPublicationGeneration: () => 1,
        },
        relays: noopRelays,
        transferLive: { onSettingsChanging: () => {}, onSettingsChanged: async () => {} },
      });
      return { relays: noopRelays };
    },
  });
  const blocked = await assembledDwebOwner.routes['dweb/peer-block']({ did: peer(1) });
  expect(blocked).toMatchObject({ ok: true, durable: true });
  expect(sessionStore.get('a2aApprovedDids')).toEqual([peer(2)]);
  expect(sessionStore.get('a2aPendingRevocations')).toEqual([peer(1)]);
  const unblocked = await assembledDwebOwner.routes['dweb/peer-unblock']({ did: peer(1) });
  expect(unblocked).toMatchObject({ ok: true, durable: true });
  expect(sessionStore.get('a2aPendingRevocations')).toEqual([peer(1)]);
});

test('blocking an approved peer while locked revokes cached A2A approval even when agent is unavailable', async () => {
  const sessionStore = new Map<string, any>([['a2aApprovedDids', [peer(1), peer(2)]]]);
  const sessionCache = {
    sessionGet: async (k: string) => sessionStore.get(k),
    sessionSet: async (k: string, v: any) => { sessionStore.set(k, v); },
  };
  let storedPolicy: any = null;
  const { deps } = baseDeps({
    vault: { isLocked: () => true },
    sessionCache,
    revokePeer: undefined,
    browser: { runtime: { getContexts: async () => [], sendMessage: async () => ({ ok: true }) } },
    kv: {
      get: async () => storedPolicy,
      set: async (_k: string, v: any) => { storedPolicy = v; },
    },
  });
  const routes = makeDwebRoutes(deps);

  const blocked = await routes['dweb/peer-block']({ did: peer(1) });
  expect(blocked.ok).toBe(true);
  expect(sessionStore.get('a2aApprovedDids')).toEqual([peer(2)]);
  expect(sessionStore.get('a2aPendingRevocations')).toEqual([peer(1)]);

  // Unblocking in the same browser session must NOT restore the revoked approval.
  const unblocked = await routes['dweb/peer-unblock']({ did: peer(1) });
  expect(unblocked.ok).toBe(true);
  expect(sessionStore.get('a2aApprovedDids')).toEqual([peer(2)]);
  expect(sessionStore.get('a2aPendingRevocations')).toEqual([peer(1)]);
});
