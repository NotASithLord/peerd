import { describe, expect, test } from 'bun:test';
import { makeKernelTransferRoutes } from '../../extension/background/kernel-transfer-routes.js';

class ExportPassphraseError extends Error {}

const transferDeps = (authorization: symbol, over: any = {}) => {
  const effects: string[] = [];
  return {
    privateTransferAuthorization: authorization,
    ensureSettingsReady: async () => {},
    vault: {
      isLocked: () => false,
      listSecretNames: async () => [],
      getSecret: async () => null,
      setSecret: async () => { effects.push('secret'); },
    },
    auditLog: { append: async () => {} },
    pushState: () => {},
    kv: {
      get: async () => null,
      set: async () => { effects.push('endpoints'); },
    },
    memory: {
      exportAll: async () => ({}),
      importAll: async () => { effects.push('memory'); },
    },
    settingsStore: {
      get: () => ({ dwebEnabled: false }),
      stored: () => ({ theme: 'dark' }),
      update: async () => { effects.push('settings'); },
    },
    buildExport: async ({ storedSettings }: any) => ({ storedSettings }),
    CHANNEL: 'preview',
    exportHooks: () => [],
    skillRegistry: { list: async () => [] },
    dwebTransfer: {
      exportRecord: async () => null,
      prepareRecord: async () => { effects.push('prepare'); return { ok: true }; },
      adoptRecord: async () => { effects.push('identity'); return { ok: true }; },
    },
    EXPORT_PASSPHRASE_MIN_LENGTH: 8,
    isCustodySecretName: () => false,
    inspectImport: ({ payload }: any) => ({ ok: true, summary: payload?.summary }),
    applyImport: async ({ io }: any) => {
      try {
        await io.applySettings({ theme: 'light' });
        await io.setProviderEndpoints([]);
        await io.setSecret('provider', 'secret');
        await io.importMemory({});
        await io.saveHook({ id: 'hook-1' });
        await io.adoptDwebIdentity({}, 'passphrase', { prepareOnly: true });
        await io.adoptDwebIdentity({}, 'passphrase', {});
        return { ok: true, imported: { settings: 1, secrets: 1 } };
      } catch {
        return { ok: false, error: 'import-partial', partial: { settings: 0 } };
      }
    },
    DEFAULT_SETTINGS: { theme: 'system' },
    ExportPassphraseError,
    normalizeImportedSettings: (patch: any) => patch,
    onSettingsChanging: () => {},
    onSettingsChanged: async () => {},
    loadUserEndpoints: async () => {},
    saveUserHook: async () => { effects.push('hook'); },
    onProviderConfigChanged: () => {},
    effects,
    ...over,
  };
};

describe('kernel transfer routes', () => {
  test('the private capability refuses before loading transfer dependencies', async () => {
    const authorization = Symbol('private');
    let loads = 0;
    const routes = makeKernelTransferRoutes({
      privateTransferAuthorization: authorization,
      load: async () => { loads += 1; return transferDeps(authorization); },
    });
    expect(await routes['transfer/export']({})).toEqual({
      ok: false, error: 'private-transfer-required',
    });
    expect(await routes['transfer/inspectImport']({
      privateTransferAuthorization: Symbol('forged'),
    })).toEqual({ ok: false, error: 'private-transfer-required' });
    expect(await routes['transfer/import']({})).toEqual({
      ok: false, error: 'private-transfer-required',
    });
    expect(loads).toBe(0);
  });

  test('authorized reads preserve their existing contracts', async () => {
    const authorization = Symbol('private');
    const routes = makeKernelTransferRoutes({
      privateTransferAuthorization: authorization,
      load: async () => transferDeps(Symbol('untrusted-rich-token')),
    });
    expect(await routes['transfer/export']({
      privateTransferAuthorization: authorization,
    })).toMatchObject({
      ok: true, payload: { storedSettings: { theme: 'dark' } },
    });
    expect(await routes['transfer/inspectImport']({
      privateTransferAuthorization: authorization, payload: { summary: 'safe' },
    })).toEqual({ ok: true, summary: 'safe' });
  });

  test('authorized import fences every mutating collaborator', async () => {
    const authorization = Symbol('private');
    const deps = transferDeps(authorization);
    const routes = makeKernelTransferRoutes(deps);
    expect(await routes['transfer/import']({
      privateTransferAuthorization: authorization,
      payload: { dweb: { identityRecord: {} } },
    })).toEqual({ ok: true, imported: { settings: 1, secrets: 1 } });
    expect(deps.effects).toEqual([
      'settings', 'endpoints', 'secret', 'memory', 'hook', 'prepare', 'identity',
    ]);
  });

  test('lost import receipts are unknown and pre-effect write refusal stays known', async () => {
    const authorization = Symbol('private');
    const lost = makeKernelTransferRoutes(transferDeps(authorization, {
      settingsStore: {
        stored: () => ({}),
        update: async () => { throw new Error('reply lost'); },
      },
    }));
    expect(await lost['transfer/import']({
      privateTransferAuthorization: authorization, payload: {},
    })).toMatchObject({
      ok: false, code: 'transfer-import-outcome-unknown', outcomeKnown: false,
    });

    const lifecycleLost = makeKernelTransferRoutes(transferDeps(authorization, {
      onSettingsChanged: async () => { throw new Error('feature stop receipt lost'); },
    }));
    expect(await lifecycleLost['transfer/import']({
      privateTransferAuthorization: authorization, payload: {},
    })).toMatchObject({
      ok: false, code: 'transfer-import-outcome-unknown', outcomeKnown: false,
    });

    const refused = makeKernelTransferRoutes(transferDeps(authorization, {
      canWrite: () => { throw new Error('profile is read-only'); },
    }));
    expect(await refused['transfer/import']({
      privateTransferAuthorization: authorization, payload: {},
    })).toMatchObject({
      ok: false, error: 'profile is read-only',
      code: 'transfer-import-refused', outcomeKnown: true,
    });

    const limited = makeKernelTransferRoutes(transferDeps(authorization, {
      applyImport: async () => {
        const cause: any = new Error('hook limit exceeded before import');
        cause.code = 'hook-records-limit';
        throw cause;
      },
    }));
    expect(await limited['transfer/import']({
      privateTransferAuthorization: authorization, payload: {},
    })).toEqual({
      ok: false, error: 'hook limit exceeded before import',
      code: 'hook-records-limit', outcomeKnown: true,
    });

    let guards = 0;
    const partial = makeKernelTransferRoutes(transferDeps(authorization, {
      canWrite: () => {
        guards += 1;
        if (guards === 2) throw new Error('profile became read-only');
      },
    }));
    expect(await partial['transfer/import']({
      privateTransferAuthorization: authorization, payload: {},
    })).toMatchObject({
      ok: false, code: 'transfer-import-outcome-unknown', outcomeKnown: false,
    });

    const exactPartial = makeKernelTransferRoutes(transferDeps(authorization, {
      applyImport: async ({ io }: any) => {
        await io.applySettings({ theme: 'light' });
        return { ok: false, error: 'import-partial', partial: { settings: 1 } };
      },
    }));
    expect(await exactPartial['transfer/import']({
      privateTransferAuthorization: authorization, payload: {},
    })).toEqual({ ok: false, error: 'import-partial', partial: { settings: 1 } });
  });

  test('locked settings restore refuses without secrets or identity and queued imports recheck lock', async () => {
    const { applyImport, buildExport } = await import('../../extension/peerd-runtime/transfer/transfer.js');
    const { makePrivateTransferPort } = await import('../../extension/background/private-transfer-port.js');
    const { normalizeSettingsPatch } = await import('../../extension/background/settings-patch.js');
    const authorization = Symbol('private-locked-restore');
    let locked = true;
    const settings: Record<string, any> = { confirmWebWrites: true, dwebAgentEnabled: false };
    const kvStore = new Map<string, any>();
    const savedHooks: any[] = [];
    const memoryImported: any[] = [];
    const payload = await buildExport({
      channel: 'preview',
      storedSettings: { confirmWebWrites: false, dwebAgentEnabled: true },
      providerEndpoints: { endpoints: [{ id: 'ep1', url: 'https://api.example.test' }] },
      secrets: {},
      passphrase: '',
      memory: { docs: [{ id: 'global', kind: 'global', body: 'injected' }] },
      hooks: [{ id: 'h1', event: 'pre_tool_use', rule: { contains: 'x', onMatch: 'deny', reason: 'r' } }],
      skills: [],
      dweb: null,
    });

    const routes = makeKernelTransferRoutes(transferDeps(authorization, {
      vault: { isLocked: () => locked, listSecretNames: async () => [], getSecret: async () => null, setSecret: async () => {} },
      DEFAULT_SETTINGS: { confirmWebWrites: true, dwebAgentEnabled: false },
      applyImport,
      normalizeImportedSettings: (patch: Record<string, unknown>) => normalizeSettingsPatch(patch, {
        knownProviderNames: ['anthropic'],
        reasoningEffortLevels: ['low', 'medium', 'high'],
        dwebEnabled: true,
        autoUpdateAvailable: false,
        normalizeVariant: () => 'base',
        normalizeEngine: () => 'auto',
      }),
      settingsStore: {
        stored: () => ({ ...settings }),
        update: async (patch: Record<string, any>) => { Object.assign(settings, patch); },
      },
      kv: {
        get: async (k: string) => kvStore.get(k) ?? null,
        set: async (k: string, v: any) => { kvStore.set(k, v); },
      },
      memory: {
        exportAll: async () => ({ docs: [] }),
        importAll: async (p: any) => { memoryImported.push(p); return { imported: 1, skipped: 0 }; },
      },
      saveUserHook: async (_io: any, record: any) => { savedHooks.push(record); },
    }));

    // Exercise through the actual Settings private-transfer port while locked!
    const port = makePrivateTransferPort({
      authorization,
      handlers: {
        'transfer/export': (msg: any) => routes['transfer/export'](msg),
        'transfer/inspectImport': (msg: any) => routes['transfer/inspectImport'](msg),
        'transfer/import': (msg: any) => routes['transfer/import'](msg),
      },
    });
    const received: any[] = [];
    let onMessage!: (msg: any) => void;
    port.attach({
      name: 'private-transfer',
      disconnect: () => {},
      postMessage: (msg: any) => { received.push(msg); },
      onMessage: { addListener: (fn: (msg: any) => void) => { onMessage = fn; }, removeListener: () => {}, hasListener: () => false },
      onDisconnect: { addListener: () => {}, removeListener: () => {}, hasListener: () => false },
    });

    onMessage({ type: 'private-transfer/request', requestId: 'req-1', message: { type: 'transfer/import', payload } });
    await new Promise((r) => setTimeout(r, 30));
    expect(received[0]?.reply).toMatchObject({ ok: false, error: 'vault-locked' });
    expect(settings.confirmWebWrites).toBe(true);
    expect(settings.dwebAgentEnabled).toBe(false);
    expect(kvStore.size).toBe(0);
    expect(memoryImported).toHaveLength(0);
    expect(savedHooks).toHaveLength(0);

    // Queue a restore while unlocked, then lock BEFORE it runs -> refused!
    locked = false;
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const queuedRoutes = makeKernelTransferRoutes(transferDeps(authorization, {
      vault: { isLocked: () => locked, listSecretNames: async () => [], getSecret: async () => null, setSecret: async () => {} },
      DEFAULT_SETTINGS: { confirmWebWrites: true },
      applyImport,
      settingsStore: {
        stored: () => ({ ...settings }),
        update: async (patch: Record<string, any>) => {
          await gate;
          Object.assign(settings, patch);
        },
      },
    }));
    const first = queuedRoutes['transfer/import']({ privateTransferAuthorization: authorization, payload });
    const second = queuedRoutes['transfer/import']({ privateTransferAuthorization: authorization, payload });
    locked = true;
    releaseFirst();
    await first;
    expect(await second).toMatchObject({ ok: false, error: 'vault-locked' });
  });

  test('locking during a delayed settings read or Memory read aborts restore with zero writes, and re-unlock does not revive stale queued import', async () => {
    const { applyImport, buildExport } = await import('../../extension/peerd-runtime/transfer/transfer.js');
    const { makeSettingsStore } = await import('../../extension/background/settings-store.js');
    const { createMemoryStore } = await import('../../extension/peerd-runtime/memory/store.js');
    const { makeSystemRoutes } = await import('../../extension/background/routes/system.js');
    const authorization = Symbol('transfer');
    const settingsPayload = await buildExport({
      channel: 'preview',
      storedSettings: { confirmWebWrites: false },
      providerEndpoints: null,
      secrets: {},
      passphrase: '',
      memory: { version: 1, exportedAt: 500, docs: [] },
      hooks: [],
      skills: [],
    });
    const memoryPayload = await buildExport({
      channel: 'preview',
      storedSettings: {},
      providerEndpoints: null,
      secrets: {},
      passphrase: '',
      memory: { version: 1, exportedAt: 500, docs: [{ id: 'user', body: 'PRIVATE RESTORED MEMORY', updatedAt: 500 }] },
      hooks: [],
      skills: [],
    });

    // 1. Lock during delayed settings hydrate read -> zero kv.set writes!
    let locked = false;
    let releaseSettingsRead!: () => void;
    const settingsReadGate = new Promise<void>((r) => { releaseSettingsRead = r; });
    const kvWrites: any[] = [];
    const settingsStore = makeSettingsStore({
      kv: {
        get: async () => { await settingsReadGate; return { confirmWebWrites: true }; },
        set: async (k: string, v: any) => { kvWrites.push({ k, v }); },
      },
      key: 'settings.v1',
      defaults: { confirmWebWrites: true },
    });
    const sysRoutes = makeSystemRoutes({
      vault: { isLocked: () => locked, setSecret: async () => {} },
      auditLog: { append: async () => {} },
      pushState: () => {},
      kv: { get: async () => null, set: async () => {} },
      memory: { importAll: async () => ({ written: 0, skipped: 0 }) },
      settingsStore,
      saveUserHook: async () => {},
      prepareHookImport: async () => {},
      loadUserEndpoints: async () => {},
      inspectImport: async () => ({ ok: true }),
      applyImport,
      CHANNEL: 'preview',
      DEFAULT_SETTINGS: { confirmWebWrites: true },
      ExportPassphraseError: class extends Error {},
      privateTransferAuthorization: authorization,
    });
    const settingsImportTask = sysRoutes['transfer/import']({
      privateTransferAuthorization: authorization,
      payload: settingsPayload,
    });
    await new Promise((r) => setTimeout(r, 15));
    locked = true;
    releaseSettingsRead();
    const settingsImportRes = await settingsImportTask;
    expect(settingsImportRes).toMatchObject({ ok: false, error: 'vault-locked' });
    expect(kvWrites).toHaveLength(0);
    expect(settingsStore.get().confirmWebWrites).toBe(true);

    // 2. Lock during delayed Memory getById read -> zero idb.put writes!
    locked = false;
    let releaseMemRead!: () => void;
    const memReadGate = new Promise<void>((r) => { releaseMemRead = r; });
    const idbWrites: any[] = [];
    const memStore = createMemoryStore({
      idb: {
        get: async () => { await memReadGate; return null; },
        getAll: async () => [],
        put: async (store: string, row: any) => { idbWrites.push({ store, row }); },
        del: async () => {},
      },
    });
    const memRoutes = makeSystemRoutes({
      vault: { isLocked: () => locked, setSecret: async () => {} },
      auditLog: { append: async () => {} },
      pushState: () => {},
      kv: { get: async () => null, set: async () => {} },
      memory: memStore,
      settingsStore: { update: async () => {} },
      saveUserHook: async () => {},
      prepareHookImport: async () => {},
      loadUserEndpoints: async () => {},
      inspectImport: async () => ({ ok: true }),
      applyImport,
      CHANNEL: 'preview',
      DEFAULT_SETTINGS: { confirmWebWrites: true },
      ExportPassphraseError: class extends Error {},
      privateTransferAuthorization: authorization,
    });
    const memImportTask = memRoutes['transfer/import']({
      privateTransferAuthorization: authorization,
      payload: memoryPayload,
    });
    await new Promise((r) => setTimeout(r, 15));
    locked = true;
    releaseMemRead();
    const memImportRes = await memImportTask;
    expect(memImportRes).toMatchObject({ ok: false, error: 'vault-locked' });
    expect(idbWrites).toHaveLength(0);

    // 3. Queued transfer/import bound to unlock generation 1 is aborted if vault locks AND unlocks (gen 2) before it runs!
    locked = false;
    let unlockGen = 1;
    const captureUnlockAuthority = () => {
      if (locked) return () => false;
      const g = unlockGen;
      return () => !locked && unlockGen === g;
    };
    let releaseQueue!: () => void;
    const queueGate = new Promise<void>((r) => { releaseQueue = r; });
    const queuedWrites: any[] = [];
    let firstCall = true;
    const genRoutes = makeKernelTransferRoutes(transferDeps(authorization, {
      vault: { isLocked: () => locked, listSecretNames: async () => [], getSecret: async () => null, setSecret: async () => {} },
      captureUnlockAuthority,
      DEFAULT_SETTINGS: { confirmWebWrites: true },
      applyImport,
      settingsStore: {
        stored: () => ({}),
        update: async (patch: any, current: () => boolean = () => true) => {
          if (firstCall) { firstCall = false; await queueGate; }
          if (!current()) throw new Error('settings-authority-retired');
          queuedWrites.push(patch);
        },
      },
    }));
    const req1 = genRoutes['transfer/import']({ privateTransferAuthorization: authorization, payload: settingsPayload });
    const req2 = genRoutes['transfer/import']({ privateTransferAuthorization: authorization, payload: settingsPayload });
    await new Promise((r) => setTimeout(r, 15));
    // Lock AND unlock again (new unlock generation 2) while req1 & req2 are in flight / queued!
    locked = true;
    unlockGen = 2;
    locked = false;
    releaseQueue();
    const [r1, r2] = await Promise.all([req1, req2]);
    expect(r1).toMatchObject({ ok: false, error: 'vault-locked' });
    expect(r2).toMatchObject({ ok: false, error: 'vault-locked' });
    expect(queuedWrites).toHaveLength(0);
  });

  test('locking during a delayed backup Memory read refuses transfer/export without returning private data', async () => {
    const { buildExport } = await import('../../extension/peerd-runtime/transfer/transfer.js');
    const authorization = Symbol('transfer');
    let locked = false;
    let unlockGen = 1;
    let releaseMemExport!: () => void;
    const memExportGate = new Promise<void>((r) => { releaseMemExport = r; });
    const routes = makeKernelTransferRoutes(transferDeps(authorization, {
      vault: { isLocked: () => locked, listSecretNames: async () => [], getSecret: async () => null, setSecret: async () => {} },
      captureUnlockAuthority: () => {
        if (locked) return () => false;
        const g = unlockGen;
        return () => !locked && unlockGen === g;
      },
      buildExport,
      memory: {
        exportAll: async () => {
          await memExportGate;
          return { version: 1, exportedAt: 100, docs: [{ id: 'user', body: 'TOP SECRET MEMORY', updatedAt: 100 }] };
        },
      },
    }));

    const exportTask = routes['transfer/export']({
      privateTransferAuthorization: authorization,
      passphrase: 'a-very-long-export-passphrase',
    });
    await new Promise((r) => setTimeout(r, 15));
    locked = true;
    unlockGen += 1;
    releaseMemExport();
    const reply = await exportTask;
    expect(reply).toMatchObject({ ok: false, error: 'vault-locked' });
    expect(reply.payload).toBeUndefined();
    expect(JSON.stringify(reply)).not.toContain('TOP SECRET MEMORY');
  });

  test('two queued transfer/import requests through lazy executable route assembly both refuse across lock+unlock with zero writes', async () => {
    const { applyImport, buildExport } = await import('../../extension/peerd-runtime/transfer/transfer.js');
    const { createKernelExecutableControl } = await import('../../extension/background/kernel-executable-owner.js');
    const { createKernelExecutableRuntime } = await import('../../extension/background/kernel-executable-runtime.js');
    const authorization = Symbol('transfer-lazy');
    const settingsPayload = await buildExport({
      channel: 'preview',
      storedSettings: { confirmWebWrites: false },
      providerEndpoints: null,
      secrets: {},
      passphrase: '',
      memory: { version: 1, exportedAt: 500, docs: [] },
      hooks: [],
      skills: [],
    });
    let locked = false;
    let unlockGen = 1;
    const captureUnlockAuthority = () => {
      if (locked) return () => false;
      const g = unlockGen;
      return () => !locked && unlockGen === g;
    };
    let releaseFirstUpdate!: () => void;
    const firstUpdateGate = new Promise<void>((resolve) => { releaseFirstUpdate = resolve; });
    const writes: any[] = [];
    let firstCall = true;
    const control = createKernelExecutableControl({
      runtimeId: 'ext-1',
      firefox: false,
      dweb: false,
      privateTransfer: false,
      captureUnlockAuthority,
      createRuntime: createKernelExecutableRuntime,
      loadEngineLive: async () => ({}),
      loadActorChatRelays: async () => ({}),
      loadRelayRoutes: async () => ({}),
      loadDwebRoutes: async () => ({}),
      loadTransferLive: async () => ({
        ...transferDeps(authorization, {
          vault: { isLocked: () => locked, listSecretNames: async () => [], getSecret: async () => null, setSecret: async () => {} },
          captureUnlockAuthority,
          DEFAULT_SETTINGS: { confirmWebWrites: true },
          applyImport,
          settingsStore: {
            stored: () => ({}),
            update: async (patch: any, current: () => boolean = () => true) => {
              if (firstCall) { firstCall = false; await firstUpdateGate; }
              if (!current()) throw new Error('settings-authority-retired');
              writes.push(patch);
            },
          },
        }),
      }),
      owns: {
        home: () => true,
        options: () => true,
        offscreen: () => true,
        app: () => true,
      },
      paths: {
        app: 'chrome-extension://ext-1/engine-tabs/app-tab/index.html',
        notebook: 'chrome-extension://ext-1/engine-tabs/notebook-tab/index.html',
        vm: 'chrome-extension://ext-1/engine-tabs/vm-tab/index.html',
        pod: 'chrome-extension://ext-1/engine-tabs/pod-tab/index.html',
        options: 'chrome-extension://ext-1/options/options.html',
      },
    });
    const routes = await control.makeTransferRoutes(authorization);

    const req1 = routes['transfer/import']({ privateTransferAuthorization: authorization, payload: settingsPayload });
    const req2 = routes['transfer/import']({ privateTransferAuthorization: authorization, payload: settingsPayload });
    await new Promise((resolve) => setTimeout(resolve, 15));
    locked = true;
    unlockGen = 2;
    locked = false;
    releaseFirstUpdate();
    const [r1, r2] = await Promise.all([req1, req2]);
    expect(r1).toMatchObject({ ok: false, error: 'vault-locked' });
    expect(r2).toMatchObject({ ok: false, error: 'vault-locked' });
    expect(writes).toHaveLength(0);
  });
});
