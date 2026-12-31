import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PACKAGED_LAZY_MODULE_ENTRIES } from '../../packaging/lazy-entry-manifest.ts';
import { createAppTabTracker } from '../../extension/background/app-tab-tracker.js';
import { createKernelProductionRuntime } from '../../extension/background/kernel-production-runtime.js';

const relayHandlers = (over: Record<string, (...args: any[]) => any> = {}) => ({
  archiveOrphanedActor: () => {},
  noteAgentTab: () => {},
  onEngineAdopt: () => {},
  onEngineDrop: () => {},
  onAppManifestMutation: () => {},
  resolveAppOwnerRoot: () => null,
  onAppDeleted: () => {},
  loadUserEndpoints: () => [],
  onSettingsChanged: () => {},
  syncDwebAgentRoom: () => {},
  beforeGoalStart: () => {},
  hasUnresolvedSideEffects: () => false,
  onGoalRunEnd: () => {},
  bindGoalRunner: () => {},
  ...over,
});

const base = (makeRichRuntime: (deps: any) => any) => ({
  seams: {},
  browser: {},
  featureHost: {
    ensureOffscreen: async () => {},
    runtime: {
      runWithLease: async (_scope: string, operation: () => any) => operation(),
      retireActiveHost: async () => {},
    },
  },
  denylist: {},
  appCatalog: {},
  providerProjection: { bumpRevision: () => {} },
  canWrite: () => {},
  dwebEnabled: false,
  confirmation: {},
  settingsStore: {},
  ensureBrowserNetworkGuard: async () => ({ ok: true }),
  acquireBrowserNetworkGuardLease: async () => ({ ok: true }),
  releaseBrowserNetworkGuardLease: async () => {},
  updateBrowserNetworkGuardOrigin: async () => ({ ok: true }),
  updateBrowserSourceProjection: async () => true,
  syncDenylistNetwork: async () => {},
  networkCustody: { sync: async () => {}, state: () => ({ supported: true }) },
  turnCustody: {},
  createTurnFactories: () => ({}),
  makeRichRuntime,
});

describe('kernel production runtime', () => {
  test('receives exact target factories without a runtime import fallback', () => {
    const background = join(import.meta.dir, '../../extension/background');
    const kernel = readFileSync(join(background, 'vault-kernel.js'), 'utf8');
    const demand = readFileSync(join(background, 'kernel-demand-plane.js'), 'utf8');
    const production = readFileSync(join(background, 'kernel-production-runtime.js'), 'utf8');
    expect(kernel).toContain('const createKernelDemandPlane = await runtimeModules.demandPlane();');
    expect(kernel).toContain('loadProductionRuntimeModule(), runtimeModules.turnFactories(),');
    expect(production).not.toContain('createKernelDemandPlane');
    expect(production).toContain('deps.createTurnFactories({ ...deps, engine: sharedEngine })');
    expect(demand).toContain('liveProduction?.executableLive?.invalidateDwebPublications?.()');
    expect(demand).toContain('if (isPrivateOrLocalHost(target.hostname))');
    expect(demand).toContain('Git network request is blocked by the private-network policy');
    // Dweb publications invalidate when dweb is disabled; vault lock keeps the peer mesh up.
    expect(kernel.match(/demandPlane\?\.invalidateDwebPublications\?\.\(\)/g)).toHaveLength(1);
    expect(PACKAGED_LAZY_MODULE_ENTRIES).toContain('background/kernel-demand-plane.js');
  });

  test('passes one engine bag through the rich owner and returns it unchanged', async () => {
    let assembly: any;
    const expected = Object.freeze({
      turnRuntime: {}, executableLive: {}, transferLive: {}, relays: relayHandlers(),
      relayRoutes: {}, dwebRoutes: {}, close: () => {},
    });
    const result = await createKernelProductionRuntime(base((deps) => {
      assembly = deps;
      return expected;
    }));
    expect(result).toBe(expected);
    expect(assembly.engine).toBeDefined();
    expect(assembly.turn.custody).toBeDefined();
    expect(assembly.createTurnFactories).toBeFunction();
    expect(assembly.turn.goal.beforeStart).toBeFunction();
    expect(assembly.transfer.onProviderConfigChanged).toBeFunction();
    expect(assembly.createTurnFactories).toBeFunction();
  });

  test('replays real pre-bind tracker adoption and failure in exact order', async () => {
    const events: any[] = [];
    const goalRunner = {};
    const runtime = await createKernelProductionRuntime(base(async ({ engine, turn }) => {
      engine.onVmTabAdopt('vm-1', 17);
      const tracker = createAppTabTracker({
        storage: { get: async () => ({}), set: async () => {} } as any,
        tabs: {
          query: async () => [], sendMessage: async () => ({ ok: true }),
        } as any,
        onAdopt: engine.onAppTabAdopt,
        onDrop: engine.onAppTabDrop,
      });
      tracker.onTabPending('app-1', 23);
      expect(tracker.onTabFailed('app-1', new Error('network-floor-failed'))).toBe(23);
      // Failed attachment retains the physical tab in the liveness ledger so
      // its later removal still retires App consent after a worker restart.
      expect(tracker.getAppIdByTab(23)).toBe('app-1');
      expect(tracker.onTabRemoved(23)).toBe('app-1');
      turn.goal.bind(goalRunner);
      expect(events).toEqual([]);
      return {
        relays: relayHandlers({
          onEngineAdopt: (...args) => { events.push(['adopt', ...args]); },
          onEngineDrop: (...args) => { events.push(['drop', ...args]); },
          bindGoalRunner: (runner) => { events.push(['bind', runner]); },
        }),
        close: () => {},
      };
    }));
    expect(runtime).toBeDefined();
    expect(events).toEqual([
      ['adopt', 'vm', 'vm-1', 17],
      ['adopt', 'app', 'app-1', 23],
      ['drop', 'app', 'app-1'],
      ['adopt', 'app', 'app-1', 23],
      ['drop', 'app', 'app-1'],
      ['bind', goalRunner],
    ]);
  });

  test('serializes transitions arriving during drain and goal binding before publication', async () => {
    const adoptGate = Promise.withResolvers<void>();
    const adoptEntered = Promise.withResolvers<void>();
    const bindGate = Promise.withResolvers<void>();
    const bindEntered = Promise.withResolvers<void>();
    const events: any[] = [];
    let assembly: any;
    const creating = createKernelProductionRuntime(base(async (deps) => {
      assembly = deps;
      deps.engine.onVmTabAdopt('vm-1', 17);
      deps.turn.goal.bind({});
      return {
        relays: relayHandlers({
          onEngineAdopt: async (...args) => {
            events.push(['adopt', ...args]);
            if (args[1] === 'vm-1') {
              adoptEntered.resolve();
              await adoptGate.promise;
            }
          },
          onEngineDrop: (...args) => {
            events.push(['drop', ...args]);
            if (args[1] === 'app-1') {
              queueMicrotask(() => queueMicrotask(
                () => assembly.engine.onAppTabAdopt('tail-app', 29),
              ));
            }
          },
          bindGoalRunner: async () => {
            events.push(['bind']);
            bindEntered.resolve();
            await bindGate.promise;
          },
          resolveAppOwnerRoot: (sessionId) => `root:${sessionId}`,
        }),
        close: () => {},
      };
    }));
    await adoptEntered.promise;
    expect(() => assembly.engine.resolveAppOwnerRoot('child')).toThrow();
    assembly.engine.onVmTabDrop('vm-1');
    assembly.engine.onAppTabAdopt('app-1', 23);
    adoptGate.resolve();
    await bindEntered.promise;
    expect(() => assembly.engine.resolveAppOwnerRoot('child')).toThrow();
    assembly.engine.onAppTabDrop('app-1');
    bindGate.resolve();
    await creating;
    expect(events).toEqual([
      ['adopt', 'vm', 'vm-1', 17],
      ['drop', 'vm', 'vm-1'],
      ['adopt', 'app', 'app-1', 23],
      ['bind'],
      ['drop', 'app', 'app-1'],
      ['adopt', 'app', 'tail-app', 29],
    ]);
    expect(assembly.engine.resolveAppOwnerRoot('child')).toBe('root:child');
  });

  test('returns post-bind request values through exact named closures', async () => {
    let assembly: any;
    await createKernelProductionRuntime(base(async (deps) => {
      assembly = deps;
      return {
        relays: relayHandlers({
          resolveAppOwnerRoot: (sessionId) => `root:${sessionId}`,
          loadUserEndpoints: () => ['https://api.test'],
          hasUnresolvedSideEffects: (sessionId) => sessionId === 'unknown',
          onAppManifestMutation: (appId, writer) => ({ appId, writer }),
        }),
        close: () => {},
      };
    }));
    expect(await assembly.engine.resolveAppOwnerRoot('child')).toBe('root:child');
    expect(await assembly.engine.onAppManifestMutation('app', 'actor'))
      .toEqual({ appId: 'app', writer: 'actor' });
    expect(await assembly.transfer.loadUserEndpoints()).toEqual(['https://api.test']);
    expect(await assembly.turn.goal.hasUnresolvedSideEffects('unknown')).toBe(true);
  });

  test('fails every non-deferred callback when invoked before relay binding', async () => {
    await createKernelProductionRuntime(base(async ({ engine, transfer, turn }) => {
      for (const call of [
        () => engine.archiveOrphanedActor('actor'),
        () => engine.noteAgentTab(1, {}),
        () => engine.onAppManifestMutation('app'),
        () => engine.resolveAppOwnerRoot('actor'),
        () => engine.onAppDeleted('app'),
        () => transfer.loadUserEndpoints(),
        () => turn.goal.beforeStart({ sessionId: 'session' }),
        () => turn.goal.hasUnresolvedSideEffects('session'),
        () => turn.goal.onRunEnd('session', {}),
      ]) expect(call).toThrow();
      await expect(transfer.onSettingsChanged({ dwebEnabled: true })).rejects.toThrow();
      return { relays: relayHandlers(), close: () => {} };
    }));
  });

  test('surfaces missing, pre-bind, and post-bind relay failures', async () => {
    let closed = 0;
    const missing = relayHandlers();
    delete (missing as any).resolveAppOwnerRoot;
    await expect(createKernelProductionRuntime(base(async () => ({
      relays: missing, close: () => { closed += 1; },
    })))).rejects.toThrow('kernel-production-relay-resolveAppOwnerRoot-invalid');
    expect(closed).toBe(1);

    let failedAssembly: any;
    await expect(createKernelProductionRuntime(base(async ({ engine, ...deps }) => {
      failedAssembly = { engine, ...deps };
      engine.onVmTabAdopt('vm-1', 17);
      return {
        relays: relayHandlers({
          onEngineAdopt: async () => { throw new Error('adopt-failed'); },
        }),
        close: () => { closed += 1; },
      };
    }))).rejects.toThrow('adopt-failed');
    expect(closed).toBe(2);
    expect(() => failedAssembly.engine.resolveAppOwnerRoot('child')).toThrow();

    let assembly: any;
    await createKernelProductionRuntime(base(async (deps) => {
      assembly = deps;
      return {
        relays: relayHandlers({
          loadUserEndpoints: async () => { throw new Error('endpoint-load-failed'); },
        }),
        close: () => {},
      };
    }));
    await expect(assembly.transfer.loadUserEndpoints()).rejects.toThrow('endpoint-load-failed');
  });

  test('contains no open-ended deferred relay selector', () => {
    const source = readFileSync(join(
      import.meta.dir, '../../extension/background/kernel-production-runtime.js',
    ), 'utf8');
    expect(source).not.toContain('pendingRelays');
    expect(source).not.toMatch(/relay\(['"]/);
    expect(source.match(/candidateRelays\?\.\[name\]/g)).toHaveLength(1);
    expect(source).not.toMatch(/liveRelays\[(?!name\])/);
    expect(source).toContain('pendingLiveness');
    expect(source).toContain('pendingGoal');
  });

  test('refuses a rich graph without exact browser-network custody', async () => {
    const deps = base(async () => ({}));
    delete (deps as any).ensureBrowserNetworkGuard;
    await expect(createKernelProductionRuntime(deps)).rejects.toThrow(
      'kernel-production-runtime-config-invalid',
    );
  });

  test('requires the dweb lease gate in Preview', async () => {
    await expect(createKernelProductionRuntime({
      ...base(async () => ({})), dwebEnabled: true,
    })).rejects.toThrow('kernel-production-runtime-config-invalid');
  });

  test('authenticated dweb/peer-policy reads loaded settings without waiting for kernelReady or loading the controller runtime', async () => {
    const { createKernelDemandPlane } = await import('../../extension/background/kernel-demand-plane.js');
    const prevClients = (globalThis as any).clients;
    (globalThis as any).clients = { matchAll: async () => [] };
    try {
    const neverKernelReady = new Promise(() => {});
    const offscreenSender = { url: 'chrome-extension://test/offscreen/offscreen.html#abc' };
    let productionLoads = 0;
    const plane = createKernelDemandPlane({
      createProductionRuntime: async () => {
        productionLoads += 1;
        throw new Error('controller-runtime-must-not-load-for-peer-policy');
      },
      controllerGateway: { withRun: async (fn: () => any) => fn() },
      browser: {
        runtime: { sendMessage: async () => ({ ok: true }), getContexts: async () => [] },
        storage: { session: { get: async () => ({}), set: async () => {} } },
        tabs: { query: async () => [] },
        scripting: { executeScript: async () => [] },
      },
      idb: { get: async () => null, put: async () => {}, del: async () => {}, transact: async () => null },
      kv: {
        get: async (key: string) => key === 'dweb.userPeerPolicy'
          ? { v: 1, revision: 3, blocked: ['did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK'] }
          : null,
        set: async () => {},
        list: async () => [],
      },
      sessionCache: { sessionGet: async () => null, sessionSet: async () => {} },
      vault: { isLocked: () => true, getSecret: async () => null },
      auditLog: { append: async () => {} },
      settingsStore: {
        get: () => ({ dwebEnabled: true, dwebDiscoveryEnabled: true, ollamaHost: 'http://127.0.0.1:11434' }),
        stored: () => ({ dwebEnabled: true }),
      },
      uiPorts: { broadcast: () => {} },
      denylist: { ready: async () => ({ ok: true }), blocks: () => false },
      firefox: false,
      dwebEnabled: true,
      getFirefoxLifetime: () => null,
      featureHost: {
        ensureOffscreen: async () => {},
        runtime: {
          runWithLease: async () => { throw new Error('controller-lease-must-not-run-for-peer-policy'); },
          retireActiveHost: async () => {},
          retireHostEpoch: async () => {},
        },
      },
      offscreenUrl: 'chrome-extension://test/offscreen/offscreen.html',
      appTabUrl: 'chrome-extension://test/engine-tabs/app-tab/index.html',
      notebookTabUrl: 'chrome-extension://test/engine-tabs/notebook-tab/index.html',
      vmTabUrl: 'chrome-extension://test/engine-tabs/vm-tab/index.html',
      podTabUrl: 'chrome-extension://test/engine-tabs/pod-tab/index.html',
      optionsUrl: 'chrome-extension://test/options/options.html',
      isAppSender: () => false,
      isHomeSender: () => false,
      isNotebookSender: () => false,
      isOffscreenSender: (sender: any) => sender === offscreenSender,
      isTrustedSender: () => true,
      isOptionsSender: () => false,
      isVoiceSender: () => false,
      ready: Promise.resolve(),
      vaultReady: Promise.resolve({ resumed: false }),
      kernelReady: neverKernelReady,
      providerProjection: { bumpRevision: () => {} },
      closePanel: async () => {},
      pushState: async () => {},
      postChatNote: () => {},
      confirmation: { confirm: async () => ({ ok: false }), declineSession: () => {} },
      isLockedError: () => false,
      settingsDefaults: {},
      knownProviderNames: [],
      normalizeVariant: () => 'base',
      normalizeEngine: () => 'auto',
      onSettingsChanging: () => {},
      onSettingsChanged: async () => {},
      captureUnlockAuthority: () => () => false,
      sessions: { get: async () => null },
      contextSnapshots: {},
      scriptRuns: {},
      resolvePermission: () => ({ mode: 'act', confirmActions: false }),
      runtimeId: 'test',
      channel: 'preview',
      kernelIdentity: { buildId: 'b', bootId: 'boot-1', kernelEpoch: 'epoch-1', schema: 1 },
      fetchFn: globalThis.fetch,
      ensureDwebFeature: async () => {},
      getDwebLive: () => null,
      canWrite: () => {},
      ensureBrowserNetworkGuard: async () => ({ ok: true }),
      armBrowserChildQuarantine: async () => {},
      acquireBrowserNetworkGuardLease: async () => ({ ok: true }),
      releaseBrowserNetworkGuardLease: async () => {},
      updateBrowserNetworkGuardOrigin: async () => ({ ok: true }),
      networkCustody: () => ({ sync: async () => {}, state: () => ({ supported: true }) }),
      bindNetwork: () => {},
      updateBrowserSourceProjection: async () => true,
      consumeBrowserChildPolicyNotice: () => null,
      waitForBrowserChildPolicyNotice: async () => null,
      hasPendingBrowserChildPolicy: () => false,
      reserveBrowserChildPolicyAction: () => null,
      consumeBrowserChildPolicyAction: () => null,
      waitForBrowserChildPolicyAction: async () => null,
      releaseBrowserChildPolicyAction: () => {},
      childGuard: () => ({ ready: () => true }),
      VaultLockedError: Error,
    });

    const denied = await plane.routes['dweb/peer-policy']({}, { url: 'chrome-extension://test/home/home.html' });
    expect(denied.ok).toBe(false);

    const reply = await Promise.race([
      plane.routes['dweb/peer-policy']({}, offscreenSender),
      new Promise((_, reject) => setTimeout(() => reject(new Error('peer-policy-circular-wait')), 200)),
    ]);
    expect(reply).toEqual({
      ok: true,
      policy: { v: 1, revision: 3, blocked: ['did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK'] },
      discoveryEnabled: true,
    });
    expect(productionLoads).toBe(0);
    } finally {
      if (prevClients === undefined) delete (globalThis as any).clients;
      else (globalThis as any).clients = prevClients;
    }
  });

  test('production runtime wires dweb ensureSettingsReady to settingsReady/vaultReady instead of kernelReady', async () => {
    const neverKernelReady = new Promise(() => {});
    let dwebOwnerConfig: any;
    const result = await createKernelProductionRuntime({
      ...base(async (assembly) => {
        dwebOwnerConfig = await assembly.createDwebOwner({
          engine: {
            appRegistry: { list: async () => [], get: async () => null },
            appClient: { create: async () => ({ id: 'app-1' }), withWriteLock: async (_id: string, fn: () => any) => fn() },
            appTabTracker: { dwebGenerationSnapshot: async () => ({}) },
            appQuiescence: { runUnlocked: async (_id: string, fn: () => any) => fn() },
            repositories: {},
            withDwebPublication: async (fn: any) => fn(() => true),
            withDwebReseedPublication: async (fn: any) => fn(() => true),
            withAppLifecycle: async (_id: string, fn: () => any) => fn(),
            dwebPublicationGeneration: () => 1,
            artifactEngine: { decodeAppSeedHandoff: async () => ({}) },
          },
          relays: relayHandlers({ revokeDwebPeer: async () => {} }),
          transferLive: {
            normalizeImportedSettings: (p: any) => p,
            onSettingsChanging: () => {},
            onSettingsChanged: async () => {},
            memory: { exportAll: async () => ({}), importAll: async () => ({}) },
          },
        });
        return {
          relays: relayHandlers(),
          dwebRoutes: dwebOwnerConfig.routes,
          close: () => {},
        };
      }),
      dwebEnabled: true,
      ensureDwebFeature: async () => {},
      getDwebLive: async () => ({ withIdentityMutation: async (fn: () => any) => fn() }),
      ready: neverKernelReady,
      settingsReady: Promise.resolve({ resumed: false }),
      vaultReady: Promise.resolve({ resumed: false }),
      settingsStore: { get: () => ({ dwebEnabled: true, dwebDiscoveryEnabled: true }), stored: () => ({ dwebEnabled: true }) },
      vault: { isLocked: () => true },
      kv: { get: async () => null, set: async () => {} },
      idb: { get: async () => null },
      browser: { runtime: { sendMessage: async () => ({ ok: true }) } },
      isOffscreenSender: () => true,
      auditLog: { append: async () => {} },
      sessionCache: { sessionGet: async () => null },
      pushState: async () => {},
      featureHost: {
        ensureOffscreen: async () => {},
        runtime: {
          runWithLease: async (_scope: string, op: () => any) => op(),
          retireActiveHost: async () => {},
          snapshot: () => ({ leases: {} }),
        },
      },
    });
    const policy = await Promise.race([
      result.dwebRoutes['dweb/peer-policy']({}, {}),
      new Promise((_, reject) => setTimeout(() => reject(new Error('dweb-route-waited-on-kernelReady')), 200)),
    ]);
    expect(policy).toEqual({
      ok: true,
      policy: { v: 1, revision: 0, blocked: [] },
      discoveryEnabled: true,
    });
  });
});
