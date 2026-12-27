import { describe, expect, test } from 'bun:test';
import { runInNewContext } from 'node:vm';
import { createKernelFeatureHost } from '../../extension/background/kernel-feature-host.js';
import { createProductionFeatureLeaseRuntime } from '../../extension/background/feature-lease-runtime.js';
import {
  createOffscreenFeatureLeaseHost,
  FEATURE_LEASE_HOST_PROTOCOL,
} from '../../extension/offscreen/feature-lease-host.js';
import { createVaultLockLifecycle } from '../../extension/background/routes/vault.js';
import { makeVaultKernelRoutes } from '../../extension/background/vault-kernel-core.js';
import { makeSystemReadRoutes } from '../../extension/background/routes/system-read.js';
import { makeDwebRoutes } from '../../extension/background/routes/dweb.js';
import { createKernelTurnRuntime } from '../../extension/background/kernel-turn-runtime.js';
import { createKernelSemanticControl } from '../../extension/background/kernel-semantic-control.js';
import { makeUiRuntimeClient } from '../../extension/shared/ui-runtime-client.js';
import { withDeadline } from '../../extension/shared/cold-util.js';

const identity = Object.freeze({
  schema: 1,
  buildId: '1.2.3:controller-digest',
  bootId: 'boot-12345678',
  kernelEpoch: 'kernel-12345678',
});

const makeBrowser = () => {
  const values = new Map<string, unknown>();
  let created = 0;
  let closed = 0;
  const sessionChangeListeners: Array<(changes: Record<string, any>) => void> = [];
  const browser = {
    runtime: {
      sendMessage: async () => ({ ok: true }),
      getURL: (path: string) => `chrome-extension://test/${path}`,
    },
    storage: { session: {
      get: async (key: string) => ({ [key]: values.get(key) }),
      set: async (patch: Record<string, unknown>) => {
        for (const [key, value] of Object.entries(patch)) values.set(key, value);
      },
      remove: async (key: string) => { values.delete(key); },
      onChanged: {
        addListener: (listener: (changes: Record<string, any>) => void) => {
          sessionChangeListeners.push(listener);
        },
      },
    } },
    offscreen: {
      createDocument: async () => { created += 1; },
      closeDocument: async () => { closed += 1; },
    },
  };
  return {
    browser,
    counts: () => ({ created, closed }),
    sessionChangeListeners,
  };
};

describe('thin-kernel demand-only feature host', () => {
  test('construction and vault lifecycle remain offscreen-cold', async () => {
    const { browser, counts } = makeBrowser();
    let runtimeDeps: any;
    const calls: string[] = [];
    const runtime = {
      ready: Promise.resolve(),
      disable: async (scope: string) => { calls.push(`disable:${scope}`); },
      unlock: () => { calls.push('unlock'); },
      reconcile: async () => { calls.push('reconcile'); return []; },
      lock: async () => { calls.push('lock'); return []; },
      resume: async () => {
        calls.push('disable:dweb', 'unlock', 'reconcile');
        return { reconciled: [], transitioned: [] };
      },
    };
    const host = createKernelFeatureHost({
      browser,
      identity,
      createRuntime: ((deps: any) => { runtimeDeps = deps; return runtime; }) as any,
      listContexts: async () => [],
      wait: async () => {},
    });

    expect(counts()).toEqual({ created: 0, closed: 0 });
    await host.settleVaultBoot({ resumed: false });
    await host.vaultInitialized();
    await host.vaultUnlocked();
    await host.vaultLocked();
    expect(calls).toEqual([
      'lock',
      'disable:dweb', 'unlock', 'reconcile',
      'disable:dweb', 'unlock', 'reconcile',
      'lock',
    ]);
    expect(counts()).toEqual({ created: 0, closed: 0 });

    await runtimeDeps.ensureOffscreen('controller');
    expect(counts()).toEqual({ created: 1, closed: 0 });
  });

  test('Firefox without the offscreen API refuses creation and makes teardown a no-op', async () => {
    const { browser } = makeBrowser();
    delete (browser as any).offscreen;
    let runtimeDeps: any;
    const runtime = {
      ready: Promise.resolve(), disable: async () => {}, unlock: () => {},
      reconcile: async () => [], lock: async () => [], resume: async () => ({
        reconciled: [], transitioned: [],
      }),
    };
    createKernelFeatureHost({
      browser,
      identity,
      createRuntime: ((deps: any) => { runtimeDeps = deps; return runtime; }) as any,
      loadFirefoxLifetime: async () => ({}) as any,
    });

    await expect(runtimeDeps.ensureOffscreen('controller'))
      .rejects.toThrow('feature-lease-offscreen-unavailable');
    await expect(runtimeDeps.closeOffscreen()).resolves.toBeUndefined();
  });

  test('resume applies the hydrated dweb setting before reconciliation', async () => {
    const { browser } = makeBrowser();
    const calls: string[] = [];
    const runtime = {
      ready: Promise.resolve(),
      disable: async (scope: string) => { calls.push(`disable:${scope}`); },
      unlock: () => { calls.push('unlock'); },
      reconcile: async () => { calls.push('reconcile'); return ['joined']; },
      lock: async () => [],
      resume: async ({ dwebEnabled }: { dwebEnabled: boolean }) => {
        calls.push(`resume:${dwebEnabled}`);
        return { reconciled: ['joined'], transitioned: [] };
      },
    };
    const host = createKernelFeatureHost({
      browser,
      identity,
      dwebEnabled: () => true,
      createRuntime: (() => runtime) as any,
    });
    expect(await host.settleVaultBoot({ resumed: true }))
      .toEqual({ reconciled: ['joined'], transitioned: [] });
    expect(calls).toEqual(['resume:true']);
  });

  test('dweb demand refuses disabled posture before acquiring a host lease', async () => {
    const { browser } = makeBrowser();
    let acquires = 0;
    const host = createKernelFeatureHost({
      browser,
      identity,
      dwebEnabled: () => false,
      createRuntime: (() => ({
        ready: Promise.resolve(),
        acquire: async () => { acquires += 1; return { ok: true }; },
      })) as any,
    });
    await expect(host.ensureDwebFeature()).rejects.toThrow('dweb-disabled');
    expect(acquires).toBe(0);
  });

  test('the exact keepalive owner receives the canonical identity and runtime', () => {
    const { browser } = makeBrowser();
    const runtime = {
      ready: Promise.resolve(), disable: async () => {}, unlock: () => {},
      reconcile: async () => [], lock: async () => [],
    };
    let attached: any;
    const hostLosses: string[] = [];
    const host = createKernelFeatureHost({
      browser,
      identity,
      createRuntime: (() => runtime) as any,
      onHostLost: (hostEpoch) => { hostLosses.push(hostEpoch); },
      attachKeepalive: ((deps: any) => { attached = deps; }) as any,
    });
    const port = { name: 'feature-lease-keepalive' };
    expect(host.handleKeepalive(port as any)).toBeUndefined();
    expect(attached.port).toBe(port);
    expect(attached.featureLeases).toBe(runtime);
    expect(attached.identity).toEqual(identity);
    attached.onAuthenticated('lost-host-epoch');
    attached.onLost('lost-host-epoch');
    expect(hostLosses).toEqual(['lost-host-epoch']);
  });

  test('a stale keepalive disconnect cannot retire the authenticated successor', () => {
    const { browser } = makeBrowser();
    const runtime = {
      ready: Promise.resolve(), disable: async () => {}, unlock: () => {},
      reconcile: async () => [], lock: async () => [],
    };
    const attached: any[] = [];
    const hostLosses: string[] = [];
    const host = createKernelFeatureHost({
      browser,
      identity,
      createRuntime: (() => runtime) as any,
      onHostLost: (hostEpoch) => { hostLosses.push(hostEpoch); },
      attachKeepalive: ((deps: any) => { attached.push(deps); }) as any,
    });

    host.handleKeepalive({ name: 'host-a' } as any);
    host.handleKeepalive({ name: 'host-b' } as any);
    attached[0].onAuthenticated('host-aaaaaaaa');
    attached[1].onAuthenticated('host-bbbbbbbb');

    attached[0].onLost('host-aaaaaaaa');
    expect(hostLosses).toEqual([]);
    attached[1].onLost('host-bbbbbbbb');
    expect(hostLosses).toEqual(['host-bbbbbbbb']);
  });

  test('routes lifecycle commands only through the sole current offscreen document', async () => {
    const { browser } = makeBrowser();
    const offscreenUrl = browser.runtime.getURL('offscreen/offscreen.html');
    let contexts = [{
      documentId: 'document-current', documentUrl: `${offscreenUrl}#current`,
    }];
    let runtimeDeps: any;
    const requests: Array<[string, any]> = [];
    const makeEvent = () => {
      const listeners: Array<(value?: any) => void> = [];
      return {
        addListener: (listener: (value?: any) => void) => { listeners.push(listener); },
        emit: (value?: any) => { for (const listener of listeners) listener(value); },
      };
    };
    const attach = (deps: any) => ({
      request: async (message: any) => {
        requests.push([deps.port.label, message]);
        return { ok: true, protocol: 1, hostEpoch: `${deps.port.label}-epoch` };
      },
    });
    const host = createKernelFeatureHost({
      browser,
      identity,
      createRuntime: ((deps: any) => {
        runtimeDeps = deps;
        return { ready: Promise.resolve(), snapshot: () => ({ leases: {} }) };
      }) as any,
      attachKeepalive: attach as any,
      listContexts: async () => contexts,
    });
    const staleMessage = makeEvent();
    const staleDisconnect = makeEvent();
    host.handleKeepalive({
      label: 'stale', sender: { url: `${offscreenUrl}#stale` },
      onMessage: staleMessage, onDisconnect: staleDisconnect,
      disconnect: () => staleDisconnect.emit(),
    } as any);
    await Promise.resolve();
    await Promise.resolve();
    await expect(runtimeDeps.sendHostMessage({
      type: 'feature-lease/host-status', protocol: 1,
    })).rejects.toThrow('feature-lease-host-channel-unavailable');
    expect(requests).toEqual([]);

    const onMessage = makeEvent();
    const onDisconnect = makeEvent();
    host.handleKeepalive({
      label: 'current', sender: { url: `${offscreenUrl}#current` }, onMessage, onDisconnect,
      disconnect: () => onDisconnect.emit(),
    } as any);
    await Promise.resolve();
    await Promise.resolve();
    await expect(runtimeDeps.sendHostMessage({
      type: 'feature-lease/host-status', protocol: 1,
    })).resolves.toMatchObject({ ok: true, hostEpoch: 'current-epoch' });
    expect(requests).toHaveLength(1);

    contexts = [
      { documentId: 'document-current', documentUrl: `${offscreenUrl}#current` },
      { documentId: 'document-other', documentUrl: `${offscreenUrl}#other` },
    ];
    await expect(runtimeDeps.sendHostMessage({
      type: 'feature-lease/host-start', protocol: 1, lease: {},
    })).rejects.toThrow('feature-lease-host-channel-unavailable');
    expect(requests).toHaveLength(1);
  });

  test('an older delayed candidate cannot replace a newer current channel', async () => {
    const { browser } = makeBrowser();
    const offscreenUrl = browser.runtime.getURL('offscreen/offscreen.html');
    let releaseStale = () => {};
    let calls = 0;
    const requests: string[] = [];
    let runtimeDeps: any;
    const makeEvent = () => ({ addListener: (_listener: () => void) => {} });
    const host = createKernelFeatureHost({
      browser,
      identity,
      createRuntime: ((deps: any) => {
        runtimeDeps = deps;
        return { ready: Promise.resolve(), snapshot: () => ({ leases: {} }) };
      }) as any,
      attachKeepalive: (({ port }: any) => ({
        request: async () => { requests.push(port.label); return { ok: true }; },
      })) as any,
      listContexts: async () => {
        calls += 1;
        if (calls === 1) {
          await new Promise<void>((resolve) => { releaseStale = resolve; });
          return [{ documentUrl: `${offscreenUrl}#stale` }];
        }
        return [{ documentUrl: `${offscreenUrl}#current` }];
      },
    });
    host.handleKeepalive({
      label: 'stale', sender: { url: `${offscreenUrl}#stale` },
      onDisconnect: makeEvent(), disconnect: () => {},
    } as any);
    host.handleKeepalive({
      label: 'current', sender: { url: `${offscreenUrl}#current` },
      onDisconnect: makeEvent(), disconnect: () => {},
    } as any);
    await Promise.resolve();
    releaseStale();
    await Promise.resolve();
    await Promise.resolve();
    await runtimeDeps.sendHostMessage({ type: 'feature-lease/host-status', protocol: 1 });
    expect(requests).toEqual(['current']);
  });

  test('captures one Firefox event synchronously but loads heartbeat code only on demand', async () => {
    const { browser, counts, sessionChangeListeners } = makeBrowser();
    const runtime = {
      ready: Promise.resolve(), disable: async () => {}, unlock: () => {},
      reconcile: async () => [], lock: async () => [],
    };
    const claims: Array<[string, string]> = [];
    let loads = 0;
    const registry = {
      event: (key: string, raw: any, owner: string) => {
        claims.push([key, owner]);
        return raw;
      },
    };
    const host = createKernelFeatureHost({
      browser,
      identity,
      createRuntime: (() => runtime) as any,
      loadFirefoxLifetime: async () => {
        loads += 1;
        const module = await import('../../extension/background/firefox-storage-keepalive.js');
        return {
          ...module,
          makeStorageSessionKeepAlive: () => ({
            start: async () => {}, stop: async () => {}, onChanged: () => false,
          }),
        } as any;
      },
    });

    expect(sessionChangeListeners).toHaveLength(0);
    const lifetime = host.attachFirefoxActorLifetime(registry as any);
    expect(host.attachFirefoxActorLifetime(registry as any)).toBe(lifetime);
    expect(claims).toEqual([[
      'storage.session.onChanged', 'kernel-firefox-actor-lifetime',
    ]]);
    expect(sessionChangeListeners).toHaveLength(1);
    expect(counts()).toEqual({ created: 0, closed: 0 });
    expect(loads).toBe(0);
    const result = await lifetime.run(async () => 'ready');
    expect(result).toBe('ready');
    expect(loads).toBe(1);
    expect(() => host.attachFirefoxActorLifetime({ event: () => null } as any))
      .toThrow('kernel-firefox-lifetime-registry-changed');
  });

  test('carries heartbeat loss through a lazy Firefox handle', async () => {
    const { browser } = makeBrowser();
    const runtime = {
      ready: Promise.resolve(), disable: async () => {}, unlock: () => {},
      reconcile: async () => [], lock: async () => [],
    };
    let lose = (_error: Error) => {};
    const host = createKernelFeatureHost({
      browser,
      identity,
      createRuntime: (() => runtime) as any,
      loadFirefoxLifetime: async () => {
        const module = await import('../../extension/background/firefox-storage-keepalive.js');
        return {
          ...module,
          makeStorageSessionKeepAlive: (options: any) => {
            lose = options.onLost;
            return { start: async () => {}, stop: async () => {}, onChanged: () => false };
          },
        } as any;
      },
    });
    const lifetime = host.attachFirefoxActorLifetime({
      event: (_key: string, raw: any) => raw,
    } as any);
    const losses: string[] = [];
    const handle = lifetime.createHandle({
      onLost: (error: Error) => { losses.push(error.message); },
    });
    await handle.start();

    lose(new Error('heartbeat acknowledgment stopped'));

    expect(losses).toEqual(['heartbeat acknowledgment stopped']);
    await handle.stop();
  });

  test('locked boot settles vault/Home state before peer network startup finishes and broadcasts locked state', async () => {
    const { browser } = makeBrowser();
    const order: string[] = [];
    let releaseBootLocked!: () => void;
    const bootLockedGate = new Promise<void>((resolve) => { releaseBootLocked = resolve; });
    const runtime = {
      ready: Promise.resolve(),
      lock: async () => { order.push('runtime.lock'); return []; },
      bootLocked: async ({ dwebEnabled }: { dwebEnabled: boolean }) => {
        order.push(`bootLocked:${dwebEnabled}:start`);
        await bootLockedGate;
        order.push(`bootLocked:${dwebEnabled}:done`);
        return { reconciled: [], started: [{ ok: true }] };
      },
      resume: async () => ({ reconciled: [], transitioned: [] }),
    };
    const host = createKernelFeatureHost({
      browser,
      identity,
      dwebEnabled: () => true,
      createRuntime: (() => runtime) as any,
    });

    let settledResolve!: () => void;
    const vaultSettled = new Promise<void>((resolve) => { settledResolve = resolve; });
    const bootPromise = host.settleVaultBoot({
      resumed: false,
      onBootLocked: async () => { order.push('onBootLocked'); return { ok: true }; },
      onVaultSettled: () => { order.push('onVaultSettled'); settledResolve(); },
    });

    await Promise.race([
      vaultSettled,
      new Promise((_, reject) => setTimeout(() => reject(new Error('home-stalled-on-network-startup')), 200)),
    ]);
    expect(order).toEqual(['onBootLocked', 'runtime.lock', 'onVaultSettled', 'bootLocked:true:start']);

    releaseBootLocked();
    await bootPromise;
    expect(order).toEqual(['onBootLocked', 'runtime.lock', 'onVaultSettled', 'bootLocked:true:start', 'bootLocked:true:done']);

    const kernelSource = await Bun.file('./extension/background/vault-kernel.js').text();
    const onBootLockedStart = kernelSource.indexOf('onBootLocked: async () => {');
    const onBootLockedEnd = kernelSource.indexOf('onVaultSettled:', onBootLockedStart);
    expect(onBootLockedStart).toBeGreaterThan(-1);
    expect(onBootLockedEnd).toBeGreaterThan(onBootLockedStart);
    expect(kernelSource.slice(onBootLockedStart, onBootLockedEnd)).toContain('broadcastVaultState(true)');
    const stateStart = kernelSource.indexOf('const stateSnapshot =');
    const stateEnd = kernelSource.indexOf('const current = await generation.reconcile();', stateStart);
    expect(kernelSource.slice(stateStart, stateEnd)).toContain('await kernelStateReady;');
    expect(kernelSource.slice(stateStart, stateEnd)).not.toContain('await kernelReady;');
  });

  test('failed locked boot cleanup (stuck host) keeps Home available, blocks unlock and setup, and Retry shutdown recovers once host closes', async () => {
    const kernelSource = await Bun.file('./extension/background/vault-kernel.js').text();
    const bootStart = kernelSource.indexOf('let lockEpochBumpedForLock = true;');
    const bootEnd = kernelSource.indexOf('const coldReceipts =', bootStart);
    expect(bootStart).toBeGreaterThan(-1);
    expect(bootEnd).toBeGreaterThan(bootStart);
    const bootBlock = kernelSource.slice(bootStart, bootEnd);
    const lockStart = kernelSource.indexOf('const lockLifecycle = createVaultLockLifecycle(');
    const lockEnd = kernelSource.indexOf('const lockFeatureHost = lockLifecycle.run;', lockStart);
    expect(lockStart).toBeGreaterThan(-1);
    expect(lockEnd).toBeGreaterThan(lockStart);
    const lockBlock = kernelSource.slice(lockStart, lockEnd);
    const vaultRoutesReadyMatch = kernelSource.match(/const vaultRoutes = makeVaultKernelRoutes\(\{\s*ready:\s*(\w+),/);
    expect(vaultRoutesReadyMatch).not.toBeNull();
    const vaultReadyIdent = vaultRoutesReadyMatch![1];

    // Replay the exact stuck-host case from tests/background/feature-lease-runtime.test.ts:927-968.
    let residentHost: ReturnType<typeof createOffscreenFeatureLeaseHost> | null = null;
    const storeValues = new Map<string, unknown>();
    let stuckAttempts = 0;
    let allowClose = false;
    const runtime = createProductionFeatureLeaseRuntime({
      identity,
      store: {
        get: async (key: string) => storeValues.get(key),
        set: async (key: string, value: unknown) => { storeValues.set(key, value); },
      },
      ensureOffscreen: async () => {
        if (!residentHost) {
          residentHost = createOffscreenFeatureLeaseHost({
            expectedBuildId: identity.buildId,
            newId: () => 'host-stuck-000001',
            startScope: async (scope: string) => ({ started: scope }),
            stopScope: async (scope: string) => ({ stopped: scope }),
            adoptScope: async (scope: string) => ({ adopted: scope }),
            connectPort: () => {
              const msgListeners: Array<(v: any) => void> = [];
              const discListeners: Array<() => void> = [];
              return {
                onMessage: { addListener: (fn: (v: any) => void) => { msgListeners.push(fn); } },
                onDisconnect: { addListener: (fn: () => void) => { discListeners.push(fn); } },
                postMessage: (message: any) => {
                  if (message?.type !== 'feature-lease/heartbeat') return;
                  queueMicrotask(() => {
                    for (const fn of [...msgListeners]) {
                      fn({
                        type: 'feature-lease/heartbeat-ack',
                        protocol: FEATURE_LEASE_HOST_PROTOCOL,
                        hostEpoch: message.hostEpoch,
                        heartbeatId: message.heartbeatId,
                      });
                    }
                  });
                },
                disconnect: () => { for (const fn of [...discListeners]) fn(); },
              } as any;
            },
            setIntervalFn: (() => 1) as any,
            clearIntervalFn: (() => {}) as any,
            setTimeoutFn: (() => 1) as any,
            clearTimeoutFn: (() => {}) as any,
          });
        }
      },
      hasOffscreen: () => residentHost !== null,
      closeOffscreen: () => {
        stuckAttempts += 1;
        if (allowClose) {
          residentHost = null;
          return Promise.resolve();
        }
        return new Promise(() => {});
      },
      sendHostMessage: async (message: any) => {
        if (!residentHost) throw new Error('offscreen-missing');
        return residentHost.handleMessage(message);
      },
      vaultUnlocked: true,
      hostEffectTimeoutMs: 5,
      wait: async () => {},
    });
    await runtime.ready;
    expect((await runtime.acquire('controller')).ok).toBe(true);

    let bootLockedCalls = 0;
    const origBootLocked = runtime.bootLocked;
    const spiedRuntime = Object.freeze({
      ...runtime,
      bootLocked: async (opts: any) => {
        bootLockedCalls += 1;
        return origBootLocked(opts);
      },
    });
    const { browser } = makeBrowser();
    (browser.runtime as any).sendMessage = async (msg: any) => {
      if (msg?.type === 'dweb/base-host/heard') {
        return { ok: true, apps: [{ dwapp_id: 'dwapp-1', name: 'Fresh Peer App' }] };
      }
      return { ok: true };
    };
    const featureHost = createKernelFeatureHost({
      browser,
      identity,
      dwebEnabled: () => true,
      createRuntime: (() => spiedRuntime) as any,
    });
    const broadcasts: Array<{ locked: boolean, cleanup: string | null }> = [];
    let vaultLocked = true;
    const vaultObj = {
      unlock: async () => { vaultLocked = false; },
      initialize: async () => { vaultLocked = false; },
      initializeWithPrfOnly: async () => { vaultLocked = false; },
      lock: async () => { vaultLocked = true; },
      isLocked: () => vaultLocked,
      snapshot: () => ({ initialized: true, locked: vaultLocked }),
      status: async () => ({ initialized: true, locked: vaultLocked }),
      prfStatus: async () => ({ enrolled: false }),
    };

    const env = runInNewContext(
      `${bootBlock}\n${lockBlock}\n({ kernelStateReady, kernelReady, ensureDwebFeature, lockLifecycle, vaultRouteReady: ${vaultReadyIdent}, getBootUnconfirmed: () => bootCleanupUnconfirmed })`,
      {
        Promise,
        Error,
        Array,
        withDeadline,
        vault: vaultObj,
        vaultReady: Promise.resolve({ resumed: false }),
        generation: { ready: () => Promise.resolve() },
        vaultLockEpoch: { load: async () => 1, bump: async () => 1, current: async () => 1 },
        featureHost,
        dwebCustodyOwner: null,
        createVaultLockLifecycle,
        signalVaultLockRevocation: () => {},
        voiceCustody: { teardown: async () => ({ ok: true }) },
        settingsStore: { get: () => ({ dwebEnabled: true }) },
        kernelFirefox: false,
        pushState: async () => {},
        broadcastVaultState: (locked: boolean) => {
          broadcasts.push({ locked, cleanup: null });
        },
        kernelClockNow: () => 0,
        kernelReadyAt: 0,
      },
    );

    // Public Home (kernelStateReady) MUST remain available while kernelReady stays PENDING (not rejected!).
    await expect(env.kernelStateReady).resolves.toBeDefined();
    let kernelReadyState: string = 'pending';
    void env.kernelReady.then(
      () => { kernelReadyState = 'resolved'; },
      () => { kernelReadyState = 'rejected'; },
    );
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    expect(kernelReadyState).toBe('pending');
    expect(stuckAttempts).toBe(3);
    expect(residentHost).not.toBeNull();

    // Cleanup MUST be marked unconfirmed, and vault routes MUST be reachable for Retry shutdown
    // while keeping unlock and setup closed.
    expect(env.lockLifecycle.state()).toBe('unconfirmed');
    expect(env.getBootUnconfirmed()).toBe(true);

    let unlockCalls = 0;
    let initCalls = 0;
    let vaultLockCalls = 0;
    const vaultRoutes = makeVaultKernelRoutes({
      ready: env.vaultRouteReady,
      deps: {
        vault: {
          ...vaultObj,
          unlock: async () => { unlockCalls += 1; await vaultObj.unlock(); },
          initialize: async () => { initCalls += 1; await vaultObj.initialize(); },
          initializeWithPrfOnly: async () => { initCalls += 1; await vaultObj.initializeWithPrfOnly(); },
          lock: async () => { vaultLockCalls += 1; await vaultObj.lock(); },
        },
        auditLog: { append: async () => {} },
        pushState: async () => {},
        onUnlocked: async () => { await featureHost.vaultUnlocked(); },
        onInitialized: async () => { await featureHost.vaultInitialized(); },
        onLocked: env.lockLifecycle.run,
        skipVaultLockOnRetry: () => env.getBootUnconfirmed(),
        beforeUnlock: () => env.lockLifecycle.state()
          ? { ok: false, error: `vault-cleanup-${env.lockLifecycle.state()}` } : null,
      },
    });
    // Real Home (state/get), Library (apps/list), Discover (dweb/blocked-peers & dweb/base/heard), and Agent (runAgentTurn) routes in this same worker!
    const systemRoutes = makeSystemReadRoutes({
      vault: vaultObj,
      auditLog: { list: async () => [] },
      sessions: { listMetadata: async () => [] },
      buildStateSnapshot: async () => {
        await env.kernelStateReady;
        return { vault: vaultObj.snapshot() };
      },
      uiPorts: { size: 0 },
    });
    const semanticControl = createKernelSemanticControl({
      callSemantic: async () => ({ ok: true }),
      isHomeSender: () => true,
      vault: vaultObj,
      authority: { handle: async () => ({ ok: true }) },
      awaitReady: async () => {},
      localRoutes: {
        'apps/list': async () => ({ ok: true, apps: [{ id: 'app-1', name: 'Saved App' }] }),
      },
    });
    const dwebRoutes = makeDwebRoutes({
      vault: vaultObj,
      auditLog: { append: async () => {} },
      kv: { get: async () => null, set: async () => {} },
      idb: { get: async () => null, put: async () => {} },
      sessionCache: {},
      decodeAppSeedHandoff: () => null,
      ensureDwebFeature: env.ensureDwebFeature,
      browser,
      appRegistry: { list: async () => [] },
      appClient: {},
      appTabTracker: { getDwebGeneration: () => 0 },
      appQuiescence: {},
      settingsStore: { get: () => ({ dwebEnabled: true }) },
      shareLocalApp: async () => ({ ok: true }),
      DWEB_ENABLED: true,
      APP_TAB_GROUP_TITLE: 'Apps',
      disableDweb: async () => ({ ok: true }),
      withDwebPublication: async (op: any) => op(() => true),
      withAppLifecycle: async (_id: string, op: any) => op(),
      ensureSettingsReady: async () => {},
      repositories: {},
      isOffscreenSender: () => false,
      createDwebRollbackGuard: () => ({}),
      getCurrentSessionId: async () => null,
      dwebPublicationGeneration: () => 1,
      ensureAppTrackerReady: async () => {},
      revokePeer: async () => {},
    });
    const driverCalls: any[] = [];
    const turnRuntime = createKernelTurnRuntime({
      seams: {
        runUserTurn: async () => ({ ok: true }),
        renderSystemPrompt: async () => '',
        projectTurnTools: async () => [],
        withRun: async (fn: any) => fn(),
      },
      turnDriverDeps: {},
      turnRouteDeps: { sessions: { get: async () => null } },
      sessionDeps: {},
      isolationDeps: {},
      goal: {
        kv: { get: async () => null, set: async () => {}, delete: async () => {} },
        beforeStart: async () => {},
        hasUnresolvedSideEffects: async () => false,
        onEvent: () => {},
        onRunEnd: () => {},
        bind: () => {},
      },
      ensureReady: () => env.kernelReady,
      actorProjection: { actorCount: () => ({ activeActors: 0 }), actorOverview: () => ({ roots: [] }) },
      makeDriver: () => ({
        runAgentTurn: async (args: any) => { driverCalls.push(args); return { ok: true, reached: true }; },
        maybeAutoResume: async () => {},
      }),
      makeGoals: () => ({ start: async () => {}, stop: () => {}, resume: async () => {}, isActive: () => false }),
      goalMaxIterations: 5,
    });

    // While startup cleanup is unconfirmed: Home, saved Discover (blocked-peers), and Library all answer immediately!
    expect(await systemRoutes['state/get']()).toEqual({ ok: true, state: { vault: { initialized: true, locked: true } } });
    expect(await semanticControl.routes['apps/list']()).toEqual({ ok: true, apps: [{ id: 'app-1', name: 'Saved App' }] });
    expect(await dwebRoutes['dweb/blocked-peers']()).toEqual({ ok: true, blocked: [] });

    // A UI request waiting on pending kernelReady (Discover refresh) ends with its normal timeout message!
    const uiClient = makeUiRuntimeClient({
      browser: { runtime: { sendMessage: (msg: any) => dwebRoutes[msg.type](msg) } },
      readTimeoutMs: 25,
      effectTimeoutMs: 25,
      longEffectTimeoutMs: 25,
    });
    await expect(uiClient.send({ type: 'dweb/base/heard' }))
      .rejects.toThrow('Peerd did not finish loading this view in time.');

    // Setup and unlock stay closed while cleanup is unconfirmed.
    expect(await vaultRoutes['vault/unlock']({ passphrase: 'test-passphrase' }))
      .toEqual({ ok: false, error: 'vault-cleanup-unconfirmed' });
    expect(await vaultRoutes['vault/initialize']({ passphrase: 'test-passphrase' }))
      .toEqual({ ok: false, error: 'vault-cleanup-unconfirmed' });
    expect(unlockCalls).toBe(0);
    expect(initCalls).toBe(0);

    // Retry shutdown while host is still stuck genuinely retries closeOffscreen and stays unconfirmed.
    await expect(vaultRoutes['vault/lock']()).rejects.toThrow('vault-cleanup-unconfirmed');
    expect(stuckAttempts).toBeGreaterThan(3);
    expect(env.lockLifecycle.state()).toBe('unconfirmed');
    expect(kernelReadyState).toBe('pending');
    expect(vaultLockCalls).toBe(0);

    // Once host can close, Retry shutdown succeeds, resolves kernelReady, starts peer network ONCE (never twice),
    // and in this same worker unlock works, Discover refresh works, and an agent request reaches the driver!
    allowClose = true;
    expect(await vaultRoutes['vault/lock']()).toEqual({ ok: true });
    await expect(env.kernelReady).resolves.toBeDefined();
    expect(kernelReadyState).toBe('resolved');
    expect(bootLockedCalls).toBe(1);
    expect(env.lockLifecycle.state()).toBeNull();
    expect(await dwebRoutes['dweb/base/heard']())
      .toEqual({ ok: true, apps: [{ dwapp_id: 'dwapp-1', name: 'Fresh Peer App' }] });
    expect(await vaultRoutes['vault/unlock']({ passphrase: 'test-passphrase' })).toEqual({ ok: true });
    expect(unlockCalls).toBe(1);
    expect(await turnRuntime.turnDeps.runAgentTurn({ prompt: 'hello after retry' }))
      .toEqual({ ok: true, reached: true });
    expect(driverCalls).toEqual([{ prompt: 'hello after retry' }]);
    expect(bootLockedCalls).toBe(1);
  });

  test('a failure AFTER vault boot settles still rejects featureHostReady and kernelReady', async () => {
    const kernelSource = await Bun.file('./extension/background/vault-kernel.js').text();
    const bootStart = kernelSource.indexOf('let lockEpochBumpedForLock = true;');
    const bootEnd = kernelSource.indexOf('const coldReceipts =', bootStart);
    const bootBlock = kernelSource.slice(bootStart, bootEnd);
    const lockLifecycle = createVaultLockLifecycle({ stop: async () => [], publish: () => {} });
    const env = runInNewContext(
      `${bootBlock}\n({ kernelStateReady, kernelReady, getBootUnconfirmed: () => bootCleanupUnconfirmed })`,
      {
        Promise,
        Error,
        vault: { isLocked: () => true },
        vaultReady: Promise.resolve({ resumed: false }),
        generation: { ready: () => Promise.resolve() },
        vaultLockEpoch: { load: async () => 1, bump: async () => 1, current: async () => 1 },
        featureHost: {
          settleVaultBoot: async ({ onVaultSettled }: any) => {
            onVaultSettled();
            throw new Error('post-settle-network-boot-failed');
          },
          ensureDwebFeature: async (r: Promise<unknown>) => r,
        },
        dwebCustodyOwner: null,
        lockLifecycle,
        broadcastVaultState: () => {},
        kernelClockNow: () => 0,
        kernelReadyAt: 0,
      },
    );
    await expect(env.kernelStateReady).resolves.toBeDefined();
    await expect(env.kernelReady).rejects.toThrow('post-settle-network-boot-failed');
    expect(env.getBootUnconfirmed()).toBe(false);
    expect(lockLifecycle.state()).toBeNull();
  });

  test('unconfirmed boot lock array (feature-lease-revoke-intent-uncertain) blocks setup and unlock, keeps Home ready, and Retry shutdown clears intent to recover', async () => {
    const kernelSource = await Bun.file('./extension/background/vault-kernel.js').text();
    const bootStart = kernelSource.indexOf('let lockEpochBumpedForLock = true;');
    const bootEnd = kernelSource.indexOf('const coldReceipts =', bootStart);
    const bootBlock = kernelSource.slice(bootStart, bootEnd);
    const lockStart = kernelSource.indexOf('const lockLifecycle = createVaultLockLifecycle(');
    const lockEnd = kernelSource.indexOf('const lockFeatureHost = lockLifecycle.run;', lockStart);
    const lockBlock = kernelSource.slice(lockStart, lockEnd);
    const vaultReadyIdent = kernelSource.match(/const vaultRoutes = makeVaultKernelRoutes\(\{\s*ready:\s*(\w+),/)![1];

    const storeValues = new Map<string, unknown>();
    let failIntentWrite = false;
    const runtime = createProductionFeatureLeaseRuntime({
      identity,
      store: {
        get: async (key: string) => storeValues.get(key),
        set: async (key: string, value: unknown) => {
          if (failIntentWrite) throw new Error('session-write-unavailable');
          storeValues.set(key, value);
        },
      },
      ensureOffscreen: async () => {},
      hasOffscreen: () => false,
      closeOffscreen: async () => {},
      sendHostMessage: async () => ({ ok: true }),
      vaultUnlocked: true,
      wait: async () => {},
    });
    await runtime.ready;
    // Persist a saved non-lock-retained intent before simulating locked boot cleanup failure.
    storeValues.set('feature-leases.intent.v1', {
      schema: 1,
      buildId: identity.buildId,
      ownerBootId: identity.bootId,
      ownerKernelEpoch: identity.kernelEpoch,
      intents: [{ scope: 'controller', desired: true, reason: 'feature-demand' }],
    });
    // Reload coordinator state on a fresh runtime that reads that intent, then fails the clear write.
    const bootRuntime = createProductionFeatureLeaseRuntime({
      identity,
      store: {
        get: async (key: string) => storeValues.get(key),
        set: async (key: string, value: unknown) => {
          if (failIntentWrite) throw new Error('session-write-unavailable');
          storeValues.set(key, value);
        },
      },
      ensureOffscreen: async () => {},
      hasOffscreen: () => false,
      closeOffscreen: async () => {},
      sendHostMessage: async () => ({ ok: true }),
      vaultUnlocked: false,
      wait: async () => {},
    });
    await bootRuntime.ready;
    failIntentWrite = true;

    const { browser } = makeBrowser();
    const featureHost = createKernelFeatureHost({
      browser,
      identity,
      dwebEnabled: () => false,
      createRuntime: (() => bootRuntime) as any,
    });
    const env = runInNewContext(
      `${bootBlock}\n${lockBlock}\n({ kernelStateReady, kernelReady, lockLifecycle, vaultRouteReady: ${vaultReadyIdent}, getBootUnconfirmed: () => bootCleanupUnconfirmed })`,
      {
        Promise,
        Error,
        Array,
        withDeadline,
        vault: { isLocked: () => true, snapshot: () => ({ initialized: false, locked: true }) },
        vaultReady: Promise.resolve({ resumed: false }),
        generation: { ready: () => Promise.resolve() },
        vaultLockEpoch: { load: async () => 1, bump: async () => 1, current: async () => 1 },
        featureHost,
        dwebCustodyOwner: null,
        createVaultLockLifecycle,
        signalVaultLockRevocation: () => {},
        voiceCustody: { teardown: async () => ({ ok: true }) },
        settingsStore: { get: () => ({ dwebEnabled: false }) },
        kernelFirefox: false,
        pushState: async () => {},
        broadcastVaultState: () => {},
        kernelClockNow: () => 0,
        kernelReadyAt: 0,
      },
    );

    await expect(env.kernelStateReady).resolves.toBeDefined();
    let readyState: string = 'pending';
    void env.kernelReady.then(
      () => { readyState = 'resolved'; },
      () => { readyState = 'rejected'; },
    );
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    expect(readyState).toBe('pending');
    expect(env.lockLifecycle.state()).toBe('unconfirmed');

    let unlockCalls = 0;
    let initCalls = 0;
    const routes = makeVaultKernelRoutes({
      ready: env.vaultRouteReady,
      deps: {
        vault: {
          unlock: async () => { unlockCalls += 1; },
          initialize: async () => { initCalls += 1; },
          initializeWithPrfOnly: async () => { initCalls += 1; },
          lock: async () => {},
          isLocked: () => true,
          status: async () => ({ initialized: false, locked: true }),
          prfStatus: async () => ({ enrolled: false }),
        },
        auditLog: { append: async () => {} },
        pushState: async () => {},
        onUnlocked: async () => {},
        onInitialized: async () => {},
        onLocked: env.lockLifecycle.run,
        skipVaultLockOnRetry: () => env.getBootUnconfirmed(),
        beforeUnlock: () => env.lockLifecycle.state()
          ? { ok: false, error: `vault-cleanup-${env.lockLifecycle.state()}` } : null,
      },
    });

    // Both setup and unlock stay closed while cleanup is unconfirmed.
    expect(await routes['vault/initialize']({ passphrase: 'test-passphrase' }))
      .toEqual({ ok: false, error: 'vault-cleanup-unconfirmed' });
    expect(await routes['vault/initializeWithPasskey']({
      credentialId: 'AAAA', prfSalt: 'BBBB', prfOutput: 'CCCC',
    })).toEqual({ ok: false, error: 'vault-cleanup-unconfirmed' });
    expect(await routes['vault/unlock']({ passphrase: 'test-passphrase' }))
      .toEqual({ ok: false, error: 'vault-cleanup-unconfirmed' });
    expect(initCalls).toBe(0);
    expect(unlockCalls).toBe(0);

    // Retry while storage is still broken MUST still fail (not falsely succeed from stale cache!).
    await expect(routes['vault/lock']()).rejects.toThrow('vault-cleanup-unconfirmed');
    expect(env.lockLifecycle.state()).toBe('unconfirmed');
    expect(readyState).toBe('pending');
    expect((storeValues.get('feature-leases.intent.v1') as any).intents).toHaveLength(1);

    // Once storage recovers, Retry shutdown genuinely clears the stored intent, resolves kernelReady, and opens vault actions!
    failIntentWrite = false;
    expect(await routes['vault/lock']()).toEqual({ ok: true });
    await expect(env.kernelReady).resolves.toBeDefined();
    expect(readyState).toBe('resolved');
    expect(env.lockLifecycle.state()).toBeNull();
    expect((storeValues.get('feature-leases.intent.v1') as any).intents).toEqual([]);
    expect(await routes['vault/initialize']({ passphrase: 'test-passphrase' })).toEqual({ ok: true });
    expect(await routes['vault/unlock']({ passphrase: 'test-passphrase' })).toEqual({ ok: true });
    expect(initCalls).toBe(1);
    expect(unlockCalls).toBe(1);
  });
});
