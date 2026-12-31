import { describe, test, expect } from 'bun:test';
import { makeEngineRoutes } from '../../extension/background/routes/engine.js';
import { createAppQuiescence } from '../../extension/background/app-quiescence.js';
import { listOffscreenContexts } from '../../extension/background/offscreen-contexts.js';
import { requireDenylistPolicy } from '../../extension/background/denylist-store.js';
import { buildAppManifest, parseAppManifest } from '../../extension/peerd-engine/app-manifest.js';
import { podGitRemoteOperation } from '../../extension/peerd-engine/pod-shell.js';
import { appReleaseDescriptorMatches, createAppClient } from '../../extension/background/app-client.js';
import { createAppRegistry } from '../../extension/peerd-engine/app-registry.js';
import * as artifactEngine from '../../extension/peerd-engine/export.js';
import { buildAppExport } from '../../extension/peerd-engine/export.js';
import { attribution } from '../../extension/home/library-model.js';
import { builtIn, yourApps } from '../../extension/home/discover-model.js';

class ArtifactTooLargeError extends Error {}
class EnvelopeFormatError extends Error {}
class EnvelopeIntegrityError extends Error {}

const baseDeps = (over: any = {}) => {
 const defaults = {
  vault: { isLocked: () => false },
  auditLog: { append: async () => {} },
  pushState: () => {},
  browser: {
    runtime: {
      getContexts: async () => [], sendMessage: async () => ({ ok: true }),
      getURL: (path: string) => `moz-extension://peerd/${path}`,
    },
    storage: { local: { get: async () => ({}), set: async () => {} } },
  },
  // #53: engine's sw/web-fetch now delegates to the vm-net vmHttpFetch factory
  // (cache + host-bound git-auth + body cap + base64 — those are covered by
  // tests/peerd-engine/vm-net/vm-http-fetch.test.ts). engine.js only validates
  // the url and wraps EgressDeniedError, so the route's own tests inject vmHttpFetch.
  vmHttpFetch: async () => ({ ok: true, status: 200, statusText: 'OK', headers: {}, bodyB64: btoa('hello') }),
  appRegistry: {
    get: async (id: string) => (id === 'a1' ? { id, name: 'App', entryFile: 'index.html' } : null),
    update: async (id: string, patch: any) => (id === 'a1' ? { id, ...patch } : null),
    list: async () => [{ id: 'a1' }],
  },
  vmRegistry: { get: async (id: string) => (id === 'v1' ? { id, name: 'VM' } : null), create: async () => ({ id: 'vNew' }) },
  jsRegistry: { get: async () => null, create: async () => ({ id: 'nNew' }) },
  podRegistry: { get: async (id: string) => (id === 'pod-1' ? { id, name: 'Pod' } : null) },
  podTabTracker: { getTabId: (id: string) => (id === 'pod-1' ? 99 : null) },
  appClient: {
    open: async () => {},
    create: async () => ({ id: 'imported' }),
    readFile: async () => JSON.stringify({
      schema: 1, kind: 'app', entry: 'index.html',
      agent: { kind: 'bound-app' }, capabilities: [],
    }),
    listFiles: async () => [{ path: '/index.html' }, { path: '/peerd.json' }],
    snapshotFiles: async () => ({
      record: { id: 'a1', name: 'App', entryFile: 'index.html', fileKinds: { 'index.html': 'text' } },
      files: { 'index.html': new TextEncoder().encode('<h1>x</h1>') },
    }),
  },
  appTabTracker: {
    reloadTab: async () => {}, getTabId: () => null,
    parseIdFromUrl: () => null,
    dwebGenerationsReady: async () => {}, getDwebGeneration: () => 0,
    withDwebAuthority: async (_appId: string, operation: () => Promise<any>) => operation(),
    quiesceTab: async () => true, resumeTab: async () => true,
    closeTab: async () => {}, ensureTab: async () => {},
  },
  appQuiescence: { run: async (_appId: string, operation: () => Promise<any>) => operation() },
  opfsHelpers: () => ({ list: async () => [], read: async () => '', readBytes: async () => new Uint8Array(), write: async () => {} }),
  NOTEBOOK_OPFS_ROOT: 'peerd-notebooks',
  IMAGE_PIN_STORAGE_KEY: 'vm.imagePins',
  artifactEngine: {
    buildAppExport: async () => ({ env: 'app' }),
    buildNotebookExport: async () => ({ env: 'nb' }),
    buildVmRecipeExport: async () => ({ env: 'vm' }),
    openEnvelope: async () => ({ kind: 'app', name: 'X', entry: 'i.html', files: {}, meta: { tags: [] } }),
    inspectEnvelope: async () => ({ ok: true, summary: 'x' }),
    exportFilename: (name: string, kind: string) => `${name}.${kind}.peerd`,
  },
  ArtifactTooLargeError, EnvelopeFormatError, EnvelopeIntegrityError,
  settingsStore: { get: () => ({ dwebEnabled: false }) },
  DWEB_ENABLED: false,
  withDwebPublication: async (operation: (isCurrent: () => boolean) => Promise<any>) => operation(() => true),
  withAppLifecycle: async (_appId: string, operation: () => Promise<any>) => operation(),
  listOffscreenContexts,
  isOffscreenSender: (sender: any) => sender?.url === 'moz-extension://peerd/offscreen/offscreen.html',
  assertOpfsWritable: async () => {},
  // The SW always injects the extract post-step (a passthrough when extract is
  // absent — that contract is pinned in tests/shared/fetch-extract.test.ts).
  applyWebExtract: async (resp: any) => resp,
  awaitDenylistPolicy: async () => {},
  parseAppManifest,
  podGitRemoteOperation,
  appReleaseDescriptorMatches,
  repositories: {
    init: async () => 'abc123456789',
    status: async () => ({ oid: 'abc', branch: 'main', dirty: false, changed: [] }),
    stage: async () => ({ staged: [] }),
    commit: async () => ({ oid: 'abc', changed: [], created: false }),
    history: async () => [],
    branches: async () => ['main'],
    branch: async (_ref: any, opts: any) => ({ branch: opts.name }),
    checkout: async (_ref: any, opts: any) => ({ branch: opts.name, oid: 'abc' }),
    clone: async (_ref: any, opts: any) => ({ remote: { url: opts.url } }),
    fetch: async () => ({ remote: { url: 'https://github.com/a/b.git' } }),
    push: async () => ({ ok: true, branch: 'main', remote: { url: 'https://github.com/a/b.git' } }),
    setRemote: async (_ref: any, opts: any) => ({ url: opts.url }),
    getRemote: async () => null,
    statusApp: async () => ({ oid: 'abc', branch: 'main', dirty: false, changed: [] }),
    getAppRemote: async () => null,
    historyApp: async () => [],
    diffApp: async () => ({ files: [], patch: '', truncated: false }),
    commitApp: async () => ({ oid: 'abc', changed: [], created: false }),
    restoreApp: async (_id: string, opts: any) => ({ oid: opts.to, restored: true }),
    matches: async () => true,
    coordinate: async (_ref: any, operation: any) => operation(),
    destroy: async () => {},
  },
 };
 return { ...defaults, ...over,
   appClient: { ...defaults.appClient, withWriteLock: async (_id: string, op: () => Promise<any>) => op(), ...over.appClient },
   appTabTracker: { ...defaults.appTabTracker, getTabId: () => 44,
     parseIdFromUrl: (url: string) => url?.split('#')[1] ?? null,
     withDwebAuthority: async (_id: string, op: () => Promise<any>) => op(),
     getDwebGeneration: () => 0, ...over.appTabTracker },
 };
};
const appSender = (id: string) => ({ tab: { id: 44, url: `moz-extension://peerd/engine-tabs/app-tab/index.html#${id}` } });

describe('pod/git: instance-pinned isomorphic-git shell bridge', () => {
  const sender = { tab: { id: 99 } };

  test('refuses a first-party page that is not the Pod\'s owning tab', async () => {
    const routes = makeEngineRoutes(baseDeps());
    expect(await routes['pod/git'](
      { podId: 'pod-1', argv: ['status'] },
      { tab: { id: 12 } },
    )).toEqual({ ok: false, error: 'pod-sender-not-instance-pinned' });
  });

  test('maps local shell Git to the exact Pod repository', async () => {
    let seen: any = null;
    const deps = baseDeps();
    deps.repositories.status = async (ref: any) => {
      seen = ref;
      return { branch: 'main', changed: [{ status: 'modified', path: 'a.txt' }] };
    };
    const reply = await makeEngineRoutes(deps)['pod/git'](
      { podId: 'pod-1', argv: ['status'] }, sender,
    );
    expect(seen).toEqual({ kind: 'pod', id: 'pod-1' });
    expect(reply).toMatchObject({ ok: true, result: { exitCode: 0 } });
    expect(reply.result.stdout).toContain('modified a.txt');
  });

  test('remote operations fail closed without an exact one-job grant', async () => {
    let pushed = false;
    const deps = baseDeps();
    deps.repositories.getRemote = async () => ({ url: 'https://github.com/a/b.git' });
    deps.repositories.push = async () => { pushed = true; return { ok: true }; };
    const routes = makeEngineRoutes(deps);
    const missing = await routes['pod/git'](
      { podId: 'pod-1', argv: ['push', 'origin', 'main'] }, sender,
    );
    const mismatched = await routes['pod/git']({
      podId: 'pod-1', argv: ['push', 'origin', 'main'],
      remoteGrant: { op: 'fetch', url: 'https://github.com/a/b.git' },
    }, sender);
    const wrongTarget = await routes['pod/git']({
      podId: 'pod-1', argv: ['push', 'origin', 'main'],
      remoteGrant: { op: 'push', url: 'https://evil.example/x.git' },
    }, sender);
    for (const reply of [missing, mismatched, wrongTarget]) {
      expect(reply.result.exitCode).toBe(126);
      expect(reply.result.stderr).toContain('explicit authorization');
    }
    expect(pushed).toBe(false);
  });

  test('an exact grant reaches the brokered transport with a cancellation signal', async () => {
    let pushedRef: any = null;
    const deps = baseDeps();
    deps.repositories.getRemote = async () => ({ url: 'https://github.com/a/b.git' });
    deps.repositories.push = async (ref: any, opts: any) => {
      pushedRef = { ref, opts };
      return { ok: true, branch: 'main', remote: { url: 'https://github.com/a/b.git' } };
    };
    const reply = await makeEngineRoutes(deps)['pod/git']({
      podId: 'pod-1', jobId: 'job-authorized', argv: ['push', 'origin', 'main'],
      remoteGrant: { op: 'push', url: 'https://github.com/a/b.git' },
    }, sender);
    expect(reply.result.exitCode).toBe(0);
    expect(pushedRef.ref).toEqual({ kind: 'pod', id: 'pod-1' });
    expect(pushedRef.opts.ref).toBe('main');
    expect(pushedRef.opts.expectedRemote).toBe('https://github.com/a/b.git');
    expect(pushedRef.opts.signal).toBeInstanceOf(AbortSignal);
  });

  test('an indeterminate remote result is never presented as a safe retry', async () => {
    const deps = baseDeps();
    deps.repositories.getRemote = async () => ({ url: 'https://github.com/a/b.git' });
    deps.repositories.push = async () => {
      throw Object.assign(new Error('transport closed'), {
        code: 'repository-outcome-unknown', outcomeKnown: false,
      });
    };
    const reply = await makeEngineRoutes(deps)['pod/git']({
      podId: 'pod-1', jobId: 'job-unknown', argv: ['push', 'origin', 'main'],
      remoteGrant: { op: 'push', url: 'https://github.com/a/b.git' },
    }, sender);
    expect(reply).toMatchObject({
      ok: false, code: 'repository-outcome-unknown', outcomeKnown: false,
      outcomeKind: 'unknown', retryable: false,
    });
  });

  test('validates the granted target and pushes under one repository coordinator', async () => {
    let coordinated = false;
    const order: string[] = [];
    const deps = baseDeps();
    deps.repositories.coordinate = async (ref: any, operation: any) => {
      expect(ref).toEqual({ kind: 'pod', id: 'pod-1' });
      coordinated = true;
      order.push('lock');
      try { return await operation(); }
      finally { coordinated = false; order.push('unlock'); }
    };
    deps.repositories.getRemote = async () => {
      expect(coordinated).toBe(true);
      order.push('remote');
      return { url: 'https://github.com/a/b.git' };
    };
    deps.repositories.push = async () => {
      expect(coordinated).toBe(true);
      order.push('push');
      return { ok: true, branch: 'main', remote: { url: 'https://github.com/a/b.git' } };
    };
    const reply = await makeEngineRoutes(deps)['pod/git']({
      podId: 'pod-1', jobId: 'job-coordinated', argv: ['push', 'origin', 'main'],
      remoteGrant: { op: 'push', url: 'https://github.com/a/b.git' },
    }, sender);
    expect(reply.result.exitCode).toBe(0);
    expect(order).toEqual(['lock', 'remote', 'push', 'unlock']);
  });

  test('job cancellation aborts an in-flight remote Git transport', async () => {
    let seenSignal: AbortSignal | null = null;
    const deps = baseDeps();
    deps.repositories.getRemote = async () => ({ url: 'https://github.com/a/b.git' });
    deps.repositories.push = async (_ref: any, opts: any) => {
      seenSignal = opts.signal;
      await new Promise((_resolve, reject) => {
        opts.signal.addEventListener('abort', () => reject(new Error('git operation aborted')), { once: true });
      });
    };
    const routes = makeEngineRoutes(deps);
    const running = routes['pod/git']({
      podId: 'pod-1', jobId: 'job-cancel-me', argv: ['push', 'origin', 'main'],
      remoteGrant: { op: 'push', url: 'https://github.com/a/b.git' },
    }, sender);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const cancelled = await routes['pod/cancel-io'](
      { podId: 'pod-1', jobId: 'job-cancel-me' }, sender,
    );
    expect(cancelled).toMatchObject({ ok: true, cancelled: 1 });
    expect((seenSignal as AbortSignal | null)?.aborted).toBe(true);
    expect((await running).result.stderr).toContain('aborted');
  });
});

describe('Pod outside-files mark', () => {
  const sender = { tab: { id: 99 } };
  const mark = { publisher: 'did:key:z6MkPeer', appId: 'app-9', appName: 'Game', markedAt: 1 };
  type PodRecord = { id: string; name: string; outsideFiles: typeof mark | null };
  const markedDeps = (over: Record<string, unknown> = {}) => {
    const records: Record<string, PodRecord> = { 'pod-1': { id: 'pod-1', name: 'Pod', outsideFiles: mark } };
    const deps = baseDeps({
      podRegistry: {
        get: async (id: string) => records[id] ?? null,
        update: async (id: string, patch: Partial<PodRecord>) => {
          if (!records[id]) return null;
          records[id] = { ...records[id], ...patch };
          return records[id];
        },
      },
      ...over,
    });
    return { deps, records };
  };

  test('a marked Pod refuses its audited web fetch before egress', async () => {
    let fetched = false;
    const { deps } = markedDeps({ vmHttpFetch: async () => { fetched = true; return { ok: true }; } });
    const reply = await makeEngineRoutes(deps)['pod/web-fetch']({
      podId: 'pod-1', jobId: 'job-1', url: 'https://example.com/x.wasm', method: 'GET',
    }, sender);
    expect(reply.ok).toBe(false);
    expect(reply.error).toContain('did:key:z6MkPeer');
    expect(fetched).toBe(false);
  });

  test('a marked Pod refuses Git remote operations even with a user grant', async () => {
    let remoteCalls = 0;
    const { deps } = markedDeps();
    deps.repositories.getRemote = async () => ({ url: 'https://github.com/a/b.git' });
    deps.repositories.fetch = async () => { remoteCalls += 1; return { remote: { url: 'x' } }; };
    deps.repositories.clone = async () => { remoteCalls += 1; return { remote: { url: 'x' } }; };
    const routes = makeEngineRoutes(deps);
    for (const argv of [['fetch'], ['clone', 'https://github.com/a/b.git']]) {
      const reply = await routes['pod/git']({ podId: 'pod-1', argv, remoteGrant: true }, sender);
      expect(reply.result.exitCode).toBe(126);
      expect(reply.result.stderr).toContain('Web access and Git remotes are off');
    }
    expect(remoteCalls).toBe(0);
    const local = await routes['pod/git']({ podId: 'pod-1', argv: ['status'] }, sender);
    expect(local.result.exitCode).toBe(0);
  });

  test('only the Pod tab can clear the mark, and the meta reports it until then', async () => {
    const { deps, records } = markedDeps();
    const routes = makeEngineRoutes(deps);
    expect((await routes['pod/get-meta']({ podId: 'pod-1' }, sender)).record.outsideFiles).toEqual(mark);
    expect(await routes['pod/clear-outside-files']({ podId: 'pod-1' }, { tab: { id: 12 } }))
      .toEqual({ ok: false, error: 'pod-sender-not-instance-pinned' });
    expect(records['pod-1'].outsideFiles).toEqual(mark);
    expect(await routes['pod/clear-outside-files']({ podId: 'pod-1' }, sender)).toEqual({ ok: true });
    expect(records['pod-1'].outsideFiles).toBeNull();
    const reply = await routes['pod/web-fetch']({
      podId: 'pod-1', jobId: 'job-2', url: 'https://example.com/', method: 'GET',
    }, sender);
    expect(reply.ok).toBe(true);
  });
});

describe('App repository quiescence', () => {
  for (const [routeName, message, repositoryMethod] of [
    ['apps/repository/commit', { appId: 'a1', message: 'save' }, 'commitApp'],
    ['apps/repository/push', { appId: 'a1' }, 'push'],
    ['apps/repository/restore', { appId: 'a1', to: 'old' }, 'restoreApp'],
    ['apps/repository/checkout', { appId: 'a1', name: 'feature' }, 'checkout'],
  ] as const) {
    test(`${routeName} flushes and fences the App before taking its repository lock`, async () => {
      const order: string[] = [];
      const tracker = {
        getTabId: () => 41,
        quiesceTab: async () => { order.push('flush'); return true; },
        resumeTab: async () => { order.push('resume'); return true; },
        closeTab: async () => { order.push('close'); return true; },
        ensureTab: async () => { order.push('reopen'); return 41; },
        reloadTab: async () => true,
        withDwebAuthority: async (_appId: string, operation: () => Promise<any>, options?: any) => {
          if (options?.invalidate) order.push('rotate');
          return operation();
        },
      };
      const deps = baseDeps({
        appTabTracker: tracker,
        appQuiescence: createAppQuiescence({
          tracker,
          withLifecycle: async (_appId, operation) => {
            order.push('lifecycle');
            try { return await operation(); }
            finally { order.push('lifecycle-release'); }
          },
          afterClose: async () => {},
        }),
      });
      deps.repositories.coordinate = async (_ref: any, operation: () => Promise<any>) => {
        order.push('lock');
        try { return await operation(); }
        finally { order.push('unlock'); }
      };
      deps.repositories.commitApp = async () => {
        order.push(repositoryMethod === 'commitApp' ? 'operation' : 'checkpoint');
        return { oid: 'new', changed: [], created: true };
      };
      deps.repositories.push = async () => {
        order.push('operation');
        return { ok: true, branch: 'main', remote: { host: 'github.com', url: 'https://github.com/a/b.git' } };
      };
      deps.repositories.restoreApp = async () => { order.push('operation'); return { oid: 'old', restored: true }; };
      deps.repositories.checkout = async () => { order.push('operation'); return { oid: 'new', branch: 'feature' }; };
      const result = await makeEngineRoutes(deps)[routeName](message);
      expect(result.ok).toBe(true);
      const keepsVisible = repositoryMethod === 'commitApp' || repositoryMethod === 'push';
      const operationOrder = repositoryMethod === 'push'
        ? ['lifecycle', 'flush', 'lock', 'checkpoint', 'operation', 'unlock', 'resume', 'lifecycle-release']
        : keepsVisible
          ? ['lifecycle', 'flush', 'lock', 'operation', 'unlock', 'resume', 'lifecycle-release']
          : ['lifecycle', 'flush', 'rotate', 'close', 'lock', 'operation', 'unlock', 'reopen', 'lifecycle-release'];
      expect(order).toEqual(operationOrder);
    });
  }

  test('a failed editor flush prevents close and repository mutation', async () => {
    let closed = false;
    let mutated = false;
    const tracker = {
      getTabId: () => 41,
      quiesceTab: async () => { throw new Error('save failed'); },
      resumeTab: async () => true,
      closeTab: async () => { closed = true; return true; },
      ensureTab: async () => 41,
      reloadTab: async () => true,
    };
    const deps = baseDeps({
      appTabTracker: tracker,
      appQuiescence: createAppQuiescence({
        tracker,
        withLifecycle: async (_appId, operation) => operation(),
        afterClose: async () => {},
      }),
    });
    deps.repositories.commitApp = async () => { mutated = true; return {}; };
    const result = await makeEngineRoutes(deps)['apps/repository/commit']({ appId: 'a1' });
    expect(result).toEqual({
      ok: false, code: 'repository-operation-failed', outcomeKnown: true,
      retryable: true, error: 'Peerd could not save the Git checkpoint. Try again.',
    });
    expect(closed).toBe(false);
    expect(mutated).toBe(false);
  });

  test('lock refuses remote Git routes before repository IO while local App repository routes stay usable', async () => {
    let locked = true;
    let calls = 0;
    const deps = baseDeps({ vault: { isLocked: () => locked } });
    for (const name of ['fetch', 'push']) deps.repositories[name] = async () => { calls += 1; return {}; };
    const routes = makeEngineRoutes(deps);
    for (const [type, message] of [
      ['apps/repository/fetch', { appId: 'a1' }],
      ['apps/repository/push', { appId: 'a1' }],
    ] as const) expect(await routes[type](message)).toEqual({ ok: false, error: 'vault-locked' });
    expect(calls).toBe(0);

    // Local Library repository views and checkpoints remain usable while locked.
    expect(await routes['apps/repository/status']({ appId: 'a1' })).toMatchObject({ ok: true });
    expect(await routes['apps/repository/history']({ appId: 'a1' })).toMatchObject({ ok: true });
  });

  test('post-dispatch unknown Git custody survives the live route for reconcile-only UX', async () => {
    const unknown = Object.assign(new Error('transport lost'), {
      code: 'repository-host-timeout', outcomeKnown: false,
    });
    const deps = baseDeps();
    deps.repositories.commitApp = async () => { throw unknown; };
    expect(await makeEngineRoutes(deps)['apps/repository/commit']({ appId: 'a1' }))
      .toEqual({
        ok: false, code: 'repository-host-timeout', outcomeKnown: false,
        retryable: false,
        error: 'Peerd could not confirm the result of trying to save the Git checkpoint. Refresh Git history to reconcile before trying again.',
      });
  });

  test('a cold App restore finds its tab and rotates authority before the repository lock', async () => {
    const order: string[] = [];
    const tracker = {
      getTabId: () => null,
      quiesceTab: async () => { order.push('cold-flush'); return true; },
      withDwebAuthority: async (_appId: string, operation: () => Promise<any>, options?: any) => {
        expect(options).toEqual({ invalidate: true });
        order.push('rotate');
        return operation();
      },
      closeTab: async () => { order.push('close'); return true; },
      ensureTab: async () => { order.push('reopen'); return 41; },
      resumeTab: async () => true,
      reloadTab: async () => true,
    };
    const deps = baseDeps({
      appTabTracker: tracker,
      appQuiescence: createAppQuiescence({
        tracker,
        withLifecycle: async (_appId, operation) => operation(),
        afterClose: async () => {},
      }),
    });
    deps.repositories.coordinate = async (_ref: any, operation: () => Promise<any>) => {
      order.push('lock');
      try { return await operation(); } finally { order.push('unlock'); }
    };
    deps.repositories.restoreApp = async () => { order.push('restore'); return { oid: 'old' }; };
    expect((await makeEngineRoutes(deps)['apps/repository/restore']({ appId: 'a1', to: 'old' })).ok).toBe(true);
    expect(order).toEqual(['cold-flush', 'rotate', 'close', 'lock', 'restore', 'unlock', 'reopen']);
  });
});

describe('lifecycle/assert-opfs-writable', () => {
  test('the Firefox Notebook host reaches the authoritative write posture', async () => {
    let checks = 0;
    const routes = makeEngineRoutes(baseDeps({
      assertOpfsWritable: async () => { checks += 1; },
    }));
    const result = await (routes['lifecycle/assert-opfs-writable'] as any)(
      {}, { url: 'moz-extension://peerd/engine-tabs/notebook-tab/index.html#nb-1' });
    expect(result).toEqual({ ok: true });
    expect(checks).toBe(1);
  });

  test('the offscreen host reaches the same posture', async () => {
    let checks = 0;
    const routes = makeEngineRoutes(baseDeps({
      assertOpfsWritable: async () => { checks += 1; },
    }));
    const result = await (routes['lifecycle/assert-opfs-writable'] as any)(
      {}, { url: 'moz-extension://peerd/offscreen/offscreen.html' });
    expect(result).toEqual({ ok: true });
    expect(checks).toBe(1);
  });

  test('blocked posture returns the precise refusal without mutating', async () => {
    const routes = makeEngineRoutes(baseDeps({
      assertOpfsWritable: async () => {
        throw new Error("store 'opfs-workspaces' is read-only. No data was changed. Diagnostic: opfs-v2.");
      },
    }));
    const result = await (routes['lifecycle/assert-opfs-writable'] as any)(
      {}, { url: 'moz-extension://peerd/engine-tabs/notebook-tab/index.html#nb-1' });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("'opfs-workspaces'");
    expect(result.error).toContain('No data was changed');
    expect(result.error).toContain('opfs-v2');
  });

  test('an unrelated extension page cannot probe the posture', async () => {
    let checks = 0;
    const routes = makeEngineRoutes(baseDeps({
      assertOpfsWritable: async () => { checks += 1; },
    }));
    const result = await (routes['lifecycle/assert-opfs-writable'] as any)(
      {}, { url: 'moz-extension://peerd/sidepanel/sidepanel.html' });
    expect(result).toEqual({ ok: false, error: 'unauthorized OPFS posture request' });
    expect(checks).toBe(0);
  });
});

describe('sw/web-fetch', () => {
  test('denylist hydration is a required route dependency', () => {
    expect(() => makeEngineRoutes(baseDeps({ awaitDenylistPolicy: undefined })))
      .toThrow('awaitDenylistPolicy is required');
  });
  test('rejects empty url', async () => {
    const r = makeEngineRoutes(baseDeps());
    expect(await r['sw/web-fetch']({ url: '' })).toEqual({ ok: false, error: 'url-required' });
  });
  test('returns base64 body + status', async () => {
    const r = makeEngineRoutes(baseDeps());
    const res = await r['sw/web-fetch']({ url: 'https://x' });
    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    expect(atob(res.bodyB64)).toBe('hello');
  });
  test('denylisted egress surfaces a clear error', async () => {
    const err: any = new Error('blocked.example'); err.name = 'EgressDeniedError';
    const r = makeEngineRoutes(baseDeps({ vmHttpFetch: async () => { throw err; } }));
    expect(await r['sw/web-fetch']({ url: 'https://blocked.example' })).toEqual({ ok: false, error: 'denylisted: blocked.example' });
  });
  test('passes a vmHttpFetch error result (e.g. over-cap body) straight through', async () => {
    const r = makeEngineRoutes(baseDeps({ vmHttpFetch: async () => ({ ok: false, error: 'body too large: 53477376B > 52428800B' }) }));
    const res = await r['sw/web-fetch']({ url: 'https://x' });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('body too large');
  });

  // The denylist seed hydrates async at SW boot. A fetch racing a cold start
  // must WAIT for the one-time load (not refuse), and a genuinely failed load
  // must still refuse before any egress. The injected gate mirrors the SW's
  // composition exactly: requireDenylistPolicy(await denylistReady).
  test('a fetch racing seed hydration waits for the load instead of refusing', async () => {
    const order: string[] = [];
    let releaseHydration: (value: { ok: boolean }) => void = () => {};
    const denylistReady = new Promise<{ ok: boolean }>((resolve) => { releaseHydration = resolve; });
    const r = makeEngineRoutes(baseDeps({
      awaitDenylistPolicy: async () => { requireDenylistPolicy(await denylistReady); },
      vmHttpFetch: async () => { order.push('fetch'); return { ok: true, status: 200, headers: {}, bodyB64: btoa('hello') }; },
    }));
    const pending = r['sw/web-fetch']({ url: 'https://x' });
    await Promise.resolve();
    order.push('hydrated');
    releaseHydration({ ok: true });
    const res = await pending;
    expect(res.ok).toBe(true);
    expect(order).toEqual(['hydrated', 'fetch']);
  });
  test('a failed seed hydration refuses the fetch before any egress', async () => {
    let fetched = false;
    const r = makeEngineRoutes(baseDeps({
      awaitDenylistPolicy: async () => { requireDenylistPolicy(await Promise.resolve({ ok: false })); },
      vmHttpFetch: async () => { fetched = true; return { ok: true }; },
    }));
    expect(await r['sw/web-fetch']({ url: 'https://x' })).toEqual({
      ok: false,
      error: 'The sensitive-origin policy is unavailable. Network access is blocked.',
    });
    expect(fetched).toBe(false);
  });

  // Design 02, 2a: the Notebook tab's code-mode bridge widened this route with
  // an `extract` post-step (the SAME shared/fetch-extract.js step the headless
  // host applies locally). The SW composes it as deps.applyWebExtract; the
  // route only threads { resp, extract, url } through — pinned here.
  test('extract rides to the injected applyWebExtract post-step (Notebook tab relay)', async () => {
    let seen: any = null;
    const r = makeEngineRoutes(baseDeps({
      applyWebExtract: async (resp: any, extract: unknown, url: string) => {
        seen = { extract, url };
        return { ...resp, bodyB64: btoa('# md'), extracted: true };
      },
    }));
    const res = await r['sw/web-fetch']({ url: 'https://site.example/post', extract: 'markdown' });
    expect(seen).toEqual({ extract: 'markdown', url: 'https://site.example/post' });
    expect(res.extracted).toBe(true);
    expect(atob(res.bodyB64)).toBe('# md');
  });

  test('without extract the step sees undefined and the response is untouched — the VM path', async () => {
    let seenExtract: unknown = 'sentinel';
    const withStep = makeEngineRoutes(baseDeps({
      applyWebExtract: async (resp: any, extract: unknown) => {
        // the real step is a no-op passthrough when extract is absent
        seenExtract = extract;
        return resp;
      },
    }));
    const raw = await withStep['sw/web-fetch']({ url: 'https://x' });
    expect(atob(raw.bodyB64)).toBe('hello');
    expect(raw.extracted).toBeUndefined();
    expect(seenExtract).toBeUndefined();
  });

  test('a run-scoped fetch needs exact offscreen provenance and a live owner capability', async () => {
    let fetched = false;
    let admissions = 0;
    const controller = new AbortController();
    const routes = makeEngineRoutes(baseDeps({
      vmHttpFetch: async () => { fetched = true; return { ok: true }; },
      isOffscreenSender: (sender: any) => sender?.url === 'offscreen',
      scriptRuns: {
        ownerFor: () => 'owner-1',
        allows: () => true,
        admitCodeOp: () => { admissions += 1; return true; },
        signalFor: () => controller.signal,
      },
    }));
    const forged = await (routes['sw/web-fetch'] as any)({
      url: 'https://example.com', runId: 'run-1', ownerSessionId: 'owner-1',
    }, { url: 'engine-tab' });
    expect(forged).toEqual({ ok: false, error: 'web_fetch_unknown_finished_foreign_or_over_limit_run' });
    expect(fetched).toBe(false);
    expect(admissions).toBe(0);
  });

  test('Stop aborts an admitted run-scoped fetch through the injected HTTP signal', async () => {
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    const routes = makeEngineRoutes(baseDeps({
      vmHttpFetch: async ({ signal }: any) => {
        seenSignal = signal;
        return await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      },
      isOffscreenSender: (sender: any) => sender?.url === 'offscreen',
      scriptRuns: {
        ownerFor: () => 'owner-1',
        allows: (_runId: string, cap: string) => cap === 'egress',
        admitCodeOp: () => true,
        signalFor: () => controller.signal,
      },
    }));
    const pending = (routes['sw/web-fetch'] as any)({
      url: 'https://example.com', runId: 'run-1', ownerSessionId: 'owner-1',
      deadlineAt: Date.now() + 10_000,
    }, { url: 'offscreen' });
    for (let attempt = 0; attempt < 10 && !seenSignal; attempt += 1) await Promise.resolve();
    expect(seenSignal).toBeDefined();
    controller.abort();
    expect(await pending).toEqual({ ok: false, error: 'aborted' });
    expect(seenSignal?.aborted).toBe(true);
  });

  test('Stop during unresolved denylist hydration admits then exits without egress', async () => {
    const controller = new AbortController();
    let hydrationStarted = false;
    let fetched = false;
    let admissions = 0;
    const routes = makeEngineRoutes(baseDeps({
      awaitDenylistPolicy: () => {
        hydrationStarted = true;
        return new Promise(() => {});
      },
      vmHttpFetch: async () => { fetched = true; return { ok: true }; },
      isOffscreenSender: (sender: any) => sender?.url === 'offscreen',
      scriptRuns: {
        ownerFor: () => 'owner-1', allows: () => true,
        admitCodeOp: () => { admissions += 1; return true; },
        signalFor: () => controller.signal,
      },
    }));
    const pending = (routes['sw/web-fetch'] as any)({
      url: 'https://example.com', runId: 'run-1', ownerSessionId: 'owner-1',
      deadlineAt: Date.now() + 10_000,
    }, { url: 'offscreen' });
    await Promise.resolve();
    expect(hydrationStarted).toBe(true);
    expect(admissions).toBe(1);
    controller.abort();
    expect(await pending).toEqual({ ok: false, error: 'aborted' });
    expect(fetched).toBe(false);
  });

  test('deadline during unresolved denylist hydration exits without egress', async () => {
    let fetched = false;
    const routes = makeEngineRoutes(baseDeps({
      awaitDenylistPolicy: () => new Promise(() => {}),
      vmHttpFetch: async () => { fetched = true; return { ok: true }; },
      isOffscreenSender: (sender: any) => sender?.url === 'offscreen',
      scriptRuns: {
        ownerFor: () => 'owner-1', allows: () => true, admitCodeOp: () => true,
        signalFor: () => new AbortController().signal,
      },
    }));
    const result = await (routes['sw/web-fetch'] as any)({
      url: 'https://example.com', runId: 'run-1', ownerSessionId: 'owner-1',
      deadlineAt: Date.now() + 10,
    }, { url: 'offscreen' });
    expect(result).toEqual({ ok: false, error: 'aborted' });
    expect(fetched).toBe(false);
  });

  test('a Notebook can cancel only its own token-bound module fetch', async () => {
    let seenSignal: AbortSignal | undefined;
    const notebookUrl = 'moz-extension://test/engine-tabs/notebook-tab/index.html#n1';
    const routes = makeEngineRoutes(baseDeps({
      browser: {
        runtime: {
          getURL: (path: string) => `moz-extension://test/${path}`,
          getContexts: async () => [], sendMessage: async () => ({ ok: true }),
        },
        storage: { local: { get: async () => ({}), set: async () => {} } },
      },
      vmHttpFetch: async ({ signal }: any) => {
        seenSignal = signal;
        return await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      },
    }));
    const sender = { tab: { id: 41, url: notebookUrl }, url: notebookUrl };
    const pending = (routes['sw/web-fetch'] as any)({
      url: 'https://modules.example/a.js', noCache: true,
      abortToken: 'token-1', notebookId: 'n1',
    }, sender);
    for (let attempt = 0; attempt < 10 && !seenSignal; attempt += 1) await Promise.resolve();
    expect(seenSignal).toBeDefined();
    expect(await (routes['sw/web-fetch-abort'] as any)(
      { abortToken: 'token-1', notebookId: 'n2' }, {
        tab: { id: 99, url: 'moz-extension://test/engine-tabs/notebook-tab/index.html#n2' },
        url: 'moz-extension://test/engine-tabs/notebook-tab/index.html#n2',
      },
    )).toEqual({ ok: true, aborted: false });
    expect(await (routes['sw/web-fetch-abort'] as any)(
      { abortToken: 'token-1', notebookId: 'n1' }, sender,
    )).toEqual({ ok: true, aborted: true });
    expect(await pending).toEqual({ ok: false, error: 'aborted' });
    expect(seenSignal?.aborted).toBe(true);

    const deadlinePending = (routes['sw/web-fetch'] as any)({
      url: 'https://modules.example/slow.js', noCache: true,
      abortToken: 'token-2', notebookId: 'n1', deadlineAt: Date.now() + 10,
    }, sender);
    expect(await deadlinePending).toEqual({ ok: false, error: 'aborted' });
    expect(seenSignal?.aborted).toBe(true);
    expect(await (routes['sw/web-fetch-abort'] as any)(
      { abortToken: 'token-2', notebookId: 'n1' }, sender,
    )).toEqual({ ok: true, aborted: false });
  });
});

describe('app/vm meta + apps Library', () => {
  const dwebSender = { tab: { id: 41, url: 'moz-extension://peerd/engine-tabs/app-tab/index.html#a1' } };
  const dwebMetaDeps = (over: any) => baseDeps({
    appTabTracker: {
      getTabId: (id: string) => id === 'a1' ? 41 : null,
      parseIdFromUrl: (url: string) => url.endsWith('#a1') ? 'a1' : null,
      dwebGenerationsReady: async () => {}, getDwebGeneration: () => 0,
      withDwebAuthority: async (_appId: string, operation: () => Promise<any>) => operation(),
    },
    ...over,
  });
  test('app/get-meta unknown → app-not-found', async () => {
    const r = makeEngineRoutes(baseDeps());
    expect(await r['app/get-meta']({ appId: 'zzz' }, appSender('zzz'))).toEqual({ ok: false, error: 'app-not-found' });
  });
  test('app/get-meta returns name, entry, file kinds, and dweb metadata', async () => {
    const r = makeEngineRoutes(baseDeps());
    expect(await r['app/get-meta']({ appId: 'a1' }, appSender('a1'))).toEqual({
      ok: true,
      name: 'App',
      entryFile: 'index.html',
      fileKinds: {},
      dweb: null,
      agent: { kind: 'bound-app', profile: 'developer', surface: 'code' },
    });
  });

  test('app/get-meta returns the manifest-defined bound actor contract', async () => {
    const r = makeEngineRoutes(baseDeps({
      appClient: {
        readFile: async () => JSON.stringify({
          schema: 1,
          kind: 'app',
          entry: 'index.html',
          agent: {
            kind: 'bound-app',
            name: 'Game developer',
            instructions: 'Playtest before and after edits.',
            profile: 'developer',
            surface: 'code',
            runtime: ['observe', 'act'],
          },
          capabilities: [],
        }),
        listFiles: async () => [{ path: '/index.html' }, { path: '/peerd.json' }],
      },
    }));
    expect((await r['app/get-meta']({ appId: 'a1' }, appSender('a1'))).agent).toEqual({
      kind: 'bound-app',
      profile: 'developer',
      surface: 'code',
      name: 'Game developer',
      instructions: 'Playtest before and after edits.',
      runtime: ['observe', 'act'],
    });
  });
  test('app/get-meta observes the manifest entry without repairing the registry', async () => {
    let writes = 0;
    const r = makeEngineRoutes(baseDeps({
      appRegistry: {
        get: async () => ({ id: 'a1', name: 'App', entryFile: 'old.html' }),
        update: async () => { writes += 1; throw new Error('read wrote'); },
      },
      appClient: {
        readFile: async () => JSON.stringify({
          schema: 1, kind: 'app', entry: 'main.html', agent: { kind: 'bound-app' },
          capabilities: [],
        }),
        listFiles: async () => [{ path: 'main.html' }, { path: 'peerd.json' }],
      },
    }));
    expect(await r['app/get-meta']({ appId: 'a1' }, appSender('a1'))).toMatchObject({
      ok: true, entryFile: 'main.html',
    });
    expect(writes).toBe(0);
  });
  test('app/get-meta revokes a stale registry bridge when peerd.json removes dweb', async () => {
    const r = makeEngineRoutes(baseDeps({
      appRegistry: {
        get: async () => ({ id: 'a1', name: 'App', entryFile: 'index.html', dweb: { publisher: 'did:key:zOld' } }),
        update: async (_id: string, patch: any) => ({ id: 'a1', name: 'App', dweb: { publisher: 'did:key:zOld' }, ...patch }),
      },
    }));
    expect((await r['app/get-meta']({ appId: 'a1' }, appSender('a1'))).dweb).toBeNull();
  });
  test('app/get-meta grants the bridge from peerd.json without mutating provenance', async () => {
    const r = makeEngineRoutes(baseDeps({
      DWEB_ENABLED: true,
      appClient: {
        readFile: async () => JSON.stringify({ schema: 1, kind: 'app', entry: 'index.html', agent: { kind: 'bound-app' }, capabilities: ['dweb'] }),
        listFiles: async () => [{ path: '/index.html' }, { path: '/peerd.json' }],
      },
    }));
    expect((await r['app/get-meta']({ appId: 'a1' }, appSender('a1'))).dweb).toMatchObject({ local: true });
  });
  test('app/get-meta keeps the installed identity across runtime data create and delete', async () => {
    const dweb = {
      hash: 'bundle-v1', git_oid: 'commit-v1', version_id: 'bundle-v1',
      release_entry_file: 'index.html', release_file_kinds: {},
    };
    let record: any = {
      id: 'a1', name: 'App', entryFile: 'index.html', fileKinds: { 'data/state.json': 'text' }, dweb,
    };
    const deps = dwebMetaDeps({
      DWEB_ENABLED: true,
      appRegistry: {
        get: async () => record,
        update: async () => null,
      },
      appClient: {
        readFile: async () => JSON.stringify({ schema: 1, kind: 'app', entry: 'index.html', agent: { kind: 'bound-app' }, capabilities: ['dweb'] }),
        listFiles: async () => [{ path: '/index.html' }, { path: '/peerd.json' }],
      },
    });
    deps.repositories.matches = async () => true;
    const route = makeEngineRoutes(deps)['app/get-meta'];
    expect(await route({ appId: 'a1' }, { tab: { id: 42, url: dwebSender.tab.url } }))
      .toEqual({ ok: false, error: 'app-data-unauthorized' });
    expect((await route({ appId: 'a1' }, dwebSender)).dweb).toEqual({ ...dweb, generation: 0 });
    record = {
      ...record, fileKinds: {},
      dweb: { ...dweb, release_file_kinds: { 'data/state.json': 'text' } },
    };
    expect((await route({ appId: 'a1' }, dwebSender)).dweb)
      .toEqual({ ...record.dweb, generation: 0 });
  });
  test('app/get-meta rotates the runtime identity after local byte changes', async () => {
    const dweb = {
      hash: 'bundle-v1', git_oid: 'commit-v1', version_id: 'bundle-v1',
      release_entry_file: 'index.html', release_file_kinds: {},
    };
    const deps = dwebMetaDeps({
      DWEB_ENABLED: true,
      appRegistry: {
        get: async () => ({ id: 'a1', name: 'App', entryFile: 'index.html', dweb }),
        update: async () => null,
      },
      appClient: {
        readFile: async () => JSON.stringify({ schema: 1, kind: 'app', entry: 'index.html', agent: { kind: 'bound-app' }, capabilities: ['dweb'] }),
        listFiles: async () => [{ path: '/index.html' }, { path: '/peerd.json' }],
      },
    });
    let comparison: any = null;
    deps.repositories.matches = async (ref: any, options: any) => { comparison = { ref, options }; return false; };
    expect((await makeEngineRoutes(deps)['app/get-meta']({ appId: 'a1' }, dwebSender)).dweb).toMatchObject({
      hash: 'bundle-v1',
      forked: true,
    });
    expect(comparison).toEqual({ ref: { kind: 'app', id: 'a1' }, options: { at: 'commit-v1', excludeAppData: true } });
  });
  test('app/get-meta waits for a second fork mutation before it reads generation', async () => {
    let release!: () => void;
    let entered!: () => void;
    const mutation = new Promise<void>((resolve) => { release = resolve; });
    const coordinated = new Promise<void>((resolve) => { entered = resolve; });
    let generation = 1;
    let reads = 0;
    const deps = dwebMetaDeps({
      DWEB_ENABLED: true,
      appRegistry: {
        get: async () => { reads += 1; return { id: 'a1', name: 'App', entryFile: 'index.html', fileKinds: {}, dweb: { hash: 'bundle-v1', git_oid: 'commit-v1', release_entry_file: 'index.html', release_file_kinds: {} } }; },
        update: async () => null,
      },
      appClient: { readFile: async () => { throw Object.assign(new Error('missing'), { name: 'NotFoundError' }); } },
    });
    deps.appTabTracker.getDwebGeneration = () => generation;
    deps.repositories.matches = async () => false;
    deps.appClient.withWriteLock = async (_appId: string, operation: () => Promise<any>) => {
      entered();
      await mutation;
      return operation();
    };
    const pending = makeEngineRoutes(deps)['app/get-meta']({ appId: 'a1' }, dwebSender);
    await coordinated;
    expect(reads).toBe(0);
    generation = 2;
    release();
    expect((await pending).dweb).toMatchObject({ forked: true, generation: 2 });
  });
  test('app/get-meta checks changed bytes when peerd.json is missing', async () => {
    const deps = dwebMetaDeps({
      DWEB_ENABLED: true,
      appRegistry: {
        get: async () => ({ id: 'a1', name: 'App', entryFile: 'index.html', fileKinds: {}, dweb: { hash: 'bundle-v1', git_oid: 'commit-v1', release_entry_file: 'index.html', release_file_kinds: {} } }),
        update: async () => null,
      },
      appClient: {
        readFile: async () => { throw Object.assign(new Error('missing'), { name: 'NotFoundError' }); },
      },
    });
    deps.repositories.matches = async () => false;
    expect((await makeEngineRoutes(deps)['app/get-meta']({ appId: 'a1' }, dwebSender)).dweb).toMatchObject({ forked: true });
  });
  test('app/get-meta rotates the runtime identity when the baseline is missing or unavailable', async () => {
    for (const [dweb, expectedChecks] of [
      [{ hash: 'bundle-v1' }, 0],
      [{ hash: 'bundle-v1', git_oid: 'commit-v1' }, 0],
      [{ hash: 'bundle-v1', git_oid: 'commit-v1', release_entry_file: 'index.html', release_file_kinds: {} }, 1],
    ] as const) {
      const deps = dwebMetaDeps({
        DWEB_ENABLED: true,
        appRegistry: {
          get: async () => ({ id: 'a1', name: 'App', entryFile: 'index.html', dweb }),
          update: async () => null,
        },
        appClient: {
          readFile: async () => JSON.stringify({ schema: 1, kind: 'app', entry: 'index.html', agent: { kind: 'bound-app' }, capabilities: ['dweb'] }),
          listFiles: async () => [{ path: '/index.html' }, { path: '/peerd.json' }],
        },
      });
      let checks = 0;
      deps.repositories.matches = async () => { checks += 1; throw new Error('repository unavailable'); };
      expect((await makeEngineRoutes(deps)['app/get-meta']({ appId: 'a1' }, dwebSender)).dweb).toMatchObject({ forked: true });
      expect(checks).toBe(expectedChecks);
    }
  });
  test('vm/get-meta requires a string id', async () => {
    const r = makeEngineRoutes(baseDeps());
    expect(await r['vm/get-meta']({ vmId: 5 })).toEqual({ ok: false, error: 'vmId-required' });
  });
  test('apps/list stays readable when locked for New tab and Library', async () => {
    const r = makeEngineRoutes(baseDeps({ vault: { isLocked: () => true } }));
    expect(await r['apps/list']()).toEqual({ ok: true, apps: [{ id: 'a1' }] });
  });
  test('apps/art reads stored pictures for a bounded list of app ids even when locked', async () => {
    const asked: string[][] = [];
    const readArt = async (appIds: string[]) => { asked.push(appIds); return { a1: { icon: 'data:image/png;base64,AAAA' } }; };
    const r = makeEngineRoutes(baseDeps({ appClient: { readArt } }));
    expect(await r['apps/art']({ appIds: ['a1', 'a1', 'a2'] })).toEqual({ ok: true, art: { a1: { icon: 'data:image/png;base64,AAAA' } } });
    expect(asked).toEqual([['a1', 'a2']]);
    for (const appIds of [undefined, 'a1', [7], [''], ['x'.repeat(129)], Array.from({ length: 61 }, (_, index) => `app-${index}`)]) {
      expect(await r['apps/art']({ appIds })).toEqual({ ok: false, error: 'appIds-invalid' });
    }
    expect(await r['apps/art']()).toEqual({ ok: false, error: 'appIds-invalid' });
    expect(asked.length).toBe(1);
    const locked = makeEngineRoutes(baseDeps({ vault: { isLocked: () => true }, appClient: { readArt } }));
    expect(await locked['apps/art']({ appIds: ['a1'] })).toEqual({ ok: true, art: { a1: { icon: 'data:image/png;base64,AAAA' } } });
  });
  test('apps/import-git instantiates a manifest App, preserves its repository, and opens it under the active root', async () => {
    const calls: any[] = [];
    const audit: any[] = [];
    const contract = parseAppManifest(JSON.stringify({
      schema: 1,
      kind: 'dwapp',
      entry: 'index.html',
      agent: { kind: 'bound-app', profile: 'developer', surface: 'code' },
      capabilities: ['dweb'],
    }));
    const repository = {
      branch: 'release', oid: 'abc123',
      remote: { url: 'https://github.com/example/notes.git', host: 'github.com' },
    };
    const app = { id: 'git-app', name: 'Notes', entryFile: 'index.html' };
    const r = makeEngineRoutes(baseDeps({
      DWEB_ENABLED: true,
      getCurrentSessionId: async () => 'root-chat',
      auditLog: { append: async (event: any) => { audit.push(event); } },
      appClient: {
        createFromGit: async (opts: any) => {
          calls.push({ op: 'clone', opts });
          return { record: app, repository, contract };
        },
        open: async (opts: any) => { calls.push({ op: 'open', opts }); },
      },
    }));
    expect(await r['apps/import-git']({
      url: ' https://github.com/example/notes ', name: ' Notes ', ref: 'release', depth: 900,
    })).toEqual({ ok: true, record: app, repository, contract });
    expect(calls).toEqual([
      { op: 'clone', opts: {
        url: ' https://github.com/example/notes ', name: ' Notes ', ref: 'release', depth: 900,
        sessionId: 'root-chat', allowDweb: true,
      } },
    ]);
    expect(audit).toEqual([]);
  });
  test('apps/import-git remains vault-gated', async () => {
    const r = makeEngineRoutes(baseDeps({ vault: { isLocked: () => true } }));
    expect(await r['apps/import-git']({ url: 'https://github.com/example/app' }))
      .toEqual({ ok: false, error: 'vault-locked' });
  });
  test('apps/import-git delegates URL validation to the repository boundary', async () => {
    const r = makeEngineRoutes(baseDeps({
      appClient: { createFromGit: async () => { throw new Error('git URL required'); } },
    }));
    expect(await r['apps/import-git']({ url: '' })).toEqual({ ok: false, error: 'git URL required' });
  });

  test('apps/import-git preserves an unknown repository outcome without exposing transport text', async () => {
    const failure = Object.assign(new Error('raw repository channel text'), {
      code: 'repository-host-timeout', outcomeKnown: false,
    });
    const r = makeEngineRoutes(baseDeps({
      appClient: { createFromGit: async () => { throw failure; } },
    }));
    expect(await r['apps/import-git']({ url: 'https://github.com/example/app' }))
      .toEqual({
        ok: false,
        code: 'repository-host-timeout',
        outcomeKnown: false,
        retryable: false,
        error: 'Peerd could not confirm whether the Git import finished. Refresh and inspect the Library before trying again.',
      });
  });
  test('App data mutations reuse exact-tab-pinned editor authority', async () => {
    const sender = { tab: { id: 44, url: 'moz-extension://peerd/engine-tabs/app-tab/index.html#app-1' } };
    const writes: any[] = [];
    const r = makeEngineRoutes(baseDeps({
      appTabTracker: {
        getTabId: (id: string) => id === 'app-1' ? 44 : null,
        parseIdFromUrl: (url: string) => url.endsWith('#app-1') ? 'app-1' : null,
      },
      appClient: {
        writeFile: async ({ path, content, reload, invalidateDweb }: any) => {
          expect(reload).toBe(false);
          expect(invalidateDweb).toBe(false);
          writes.push({ path, content });
        },
        deleteFile: async ({ path, reload, invalidateDweb }: any) => {
          expect(reload).toBe(false);
          expect(invalidateDweb).toBe(false);
          writes.push({ path, delete: true });
        },
      },
    }));
    expect(await r['app/editor-write']({
      appId: 'app-1', path: 'data/document.json', content: '{"text":"hello"}', runtimeData: true,
    }, sender))
      .toEqual({ ok: true });
    expect(await r['app/editor-delete']({
      appId: 'app-1', path: 'data/document.json', runtimeData: true,
    }, sender))
      .toEqual({ ok: true });
    expect(writes).toEqual([
      { path: 'data/document.json', content: '{"text":"hello"}' },
      { path: 'data/document.json', delete: true },
    ]);
    expect(await r['app/editor-write']({
      appId: 'app-1', path: '../peerd.json', content: '{}', runtimeData: true,
    }, sender))
      .toEqual({ ok: false, error: 'app-data-unauthorized' });
    expect(await r['app/editor-write'](
      { appId: 'app-1', path: 'data/document.json', content: '{}', runtimeData: true },
      { tab: { id: 45, url: sender.tab.url } },
    )).toEqual({ ok: false, error: 'app-data-unauthorized' });
    expect(await r['app/editor-write'](
      { appId: 'app-1', path: 'script.js', content: 'changed' },
      { tab: { id: 45, url: sender.tab.url } },
    )).toEqual({ ok: false, error: 'app-data-unauthorized' });
  });
  test('apps/favorite requires a boolean', async () => {
    const r = makeEngineRoutes(baseDeps());
    expect(await r['apps/favorite']({ appId: 'a1', favorite: 'yes' })).toEqual({ ok: false, error: 'favorite-boolean-required' });
  });
  test('apps/rename trims + caps the name', async () => {
    const r = makeEngineRoutes(baseDeps());
    const res = await r['apps/rename']({ appId: 'a1', name: '  Renamed  ' });
    expect(res).toEqual({ ok: true, app: { id: 'a1', name: 'Renamed' } });
  });
});

describe('apps/delete', () => {
  test('unknown id → app-not-found', async () => {
    const r = makeEngineRoutes(baseDeps({ appClient: { delete: async () => false } }));
    expect(await r['apps/delete']({ appId: 'a1' })).toEqual({ ok: false, error: 'app-not-found' });
  });
  test('deletes locally without an unshare when dweb is off', async () => {
    let unshared = false;
    const r = makeEngineRoutes(baseDeps({
      appRegistry: { get: async () => ({ id: 'a1', name: 'A', shared: true }) },
      appClient: { delete: async () => true },
      browser: { runtime: { sendMessage: async () => { unshared = true; } }, storage: { local: { get: async () => ({}) } } },
    }));
    expect(await r['apps/delete']({ appId: 'a1' })).toEqual({ ok: true });
    expect(unshared).toBe(false); // DWEB_ENABLED false → no offscreen round-trip
  });
  test('retires chat-scoped actor bindings after the App is deleted', async () => {
    const retired: string[] = [];
    const r = makeEngineRoutes(baseDeps({
      appRegistry: { get: async () => ({ id: 'a1', name: 'A' }) },
      appClient: { delete: async () => true },
      onAppDeleted: async (appId: string) => { retired.push(appId); },
    }));
    expect(await r['apps/delete']({ appId: 'a1' })).toEqual({ ok: true });
    expect(retired).toEqual(['a1']);
  });
  test('un-shares a shared app when dweb is on', async () => {
    let msg: any = null;
    const r = makeEngineRoutes(baseDeps({
      DWEB_ENABLED: true,
      settingsStore: { get: () => ({ dwebEnabled: true }) },
      appRegistry: { get: async () => ({ id: 'a1', name: 'A', shared: true, dweb: { publisher: 'pub', hash: 'h', slug: 'custom-a', local: true } }) },
      appClient: { delete: async () => true },
      listOffscreenContexts: async () => [{}],
      browser: { runtime: { getContexts: async () => [{}], sendMessage: async (m: any) => { msg = m; return { ok: true }; } } },
    }));
    expect(await r['apps/delete']({ appId: 'a1' })).toEqual({ ok: true });
    expect(msg).toEqual({
      type: 'dweb/base-host/unshare-app', appId: 'a1', name: 'A', slug: 'custom-a',
      publisher: 'pub', unpublish: true, hash: 'h', hashes: ['h'],
    });
  });
  test('disabled dweb still revokes a networked App from a surviving host before delete', async () => {
    const events: string[] = [];
    const r = makeEngineRoutes(baseDeps({
      DWEB_ENABLED: true,
      settingsStore: { get: () => ({ dwebEnabled: false }) },
      appRegistry: { get: async () => ({ id: 'a1', name: 'A', shared: true, dweb: { local: true, hash: 'h' } }) },
      appClient: { delete: async () => { events.push('delete'); return true; } },
      listOffscreenContexts: async () => [{}],
      browser: { runtime: {
        getContexts: async () => [{}],
        sendMessage: async () => { events.push('unshare'); return { ok: true }; },
      } },
    }));
    expect(await r['apps/delete']({ appId: 'a1' })).toEqual({ ok: true });
    expect(events).toEqual(['unshare', 'delete']);
  });
  test('disabled dweb deletes safely without creating an absent offscreen host', async () => {
    let sent = false;
    const r = makeEngineRoutes(baseDeps({
      DWEB_ENABLED: true,
      settingsStore: { get: () => ({ dwebEnabled: false }) },
      appRegistry: { get: async () => ({ id: 'a1', name: 'A', shared: true, dweb: { hash: 'h' } }) },
      appClient: { delete: async () => true },
      listOffscreenContexts: async () => [],
      browser: { runtime: {
        getContexts: async () => [],
        sendMessage: async () => { sent = true; return { ok: true }; },
      } },
    }));
    expect(await r['apps/delete']({ appId: 'a1' })).toEqual({ ok: true });
    expect(sent).toBe(false);
  });
  test('Firefox deletes a networked App without probing the absent offscreen API', async () => {
    let sent = false;
    let probed = false;
    const r = makeEngineRoutes(baseDeps({
      DWEB_ENABLED: true,
      appRegistry: { get: async () => ({ id: 'a1', name: 'A', shared: true, dweb: { hash: 'h' } }) },
      appClient: { delete: async () => true },
      browser: { runtime: {
        getContexts: async () => { probed = true; throw new Error('OFFSCREEN_DOCUMENT is unsupported'); },
        sendMessage: async () => { sent = true; return { ok: true }; },
      } },
    }));
    expect(await r['apps/delete']({ appId: 'a1' })).toEqual({ ok: true });
    expect(probed).toBe(false);
    expect(sent).toBe(false);
  });
  test('un-shares both discovery and room-published versions on delete', async () => {
    let msg: any = null;
    const r = makeEngineRoutes(baseDeps({
      DWEB_ENABLED: true,
      settingsStore: { get: () => ({ dwebEnabled: true }) },
      appRegistry: { get: async () => ({
        id: 'a1', name: 'A', shared: true,
        dweb: {
          publisher: 'pub', hash: 'main', room_hash: 'room', slug: 'a',
          pending_unserve_hashes: ['older-share'],
          pending_seed_unserve_hashes: ['older-seed'],
          pending_room_unserve_hashes: ['older-room'],
        },
      }) },
      appClient: { delete: async () => true },
      listOffscreenContexts: async () => [{}],
      browser: { runtime: { getContexts: async () => [{}], sendMessage: async (message: any) => { msg = message; return { ok: true }; } } },
    }));
    expect(await r['apps/delete']({ appId: 'a1' })).toEqual({ ok: true });
    expect(msg.hashes).toEqual(['main', 'room', 'older-share', 'older-seed', 'older-room']);
  });
  test('deleting an installed App does not tombstone the peer discovery card', async () => {
    let msg: any = null;
    const r = makeEngineRoutes(baseDeps({
      DWEB_ENABLED: true,
      appRegistry: { get: async () => ({
        id: 'a1', name: 'A', dweb: { publisher: 'peer', hash: 'main', slug: 'a' },
      }) },
      appClient: { delete: async () => true },
      listOffscreenContexts: async () => [{}],
      browser: { runtime: {
        getContexts: async () => [{}],
        sendMessage: async (message: any) => { msg = message; return { ok: true }; },
      } },
    }));
    expect(await r['apps/delete']({ appId: 'a1' })).toEqual({ ok: true });
    expect(msg).toMatchObject({ publisher: 'peer', hash: 'main', unpublish: false });
  });
  test('does NOT unshare a purely-local app even with dweb fully on', async () => {
    let sent = false;
    const r = makeEngineRoutes(baseDeps({
      DWEB_ENABLED: true,
      settingsStore: { get: () => ({ dwebEnabled: true }) },
      appRegistry: { get: async () => ({ id: 'a1', name: 'A' }) }, // neither dweb nor shared
      appClient: { delete: async () => true },
      browser: { runtime: { sendMessage: async () => { sent = true; } } },
    }));
    expect(await r['apps/delete']({ appId: 'a1' })).toEqual({ ok: true });
    expect(sent).toBe(false); // the (record.dweb || record.shared) gate must skip the offscreen round-trip
  });
  test('unshare failure preserves the local App and its revocation metadata', async () => {
    let deleted = false;
    const r = makeEngineRoutes(baseDeps({
      DWEB_ENABLED: true,
      settingsStore: { get: () => ({ dwebEnabled: true }) },
      appRegistry: { get: async () => ({ id: 'a1', name: 'A', dweb: {} }) },
      appClient: { delete: async () => { deleted = true; return true; } },
      listOffscreenContexts: async () => [{}],
      browser: { runtime: { getContexts: async () => [{}], sendMessage: async () => { throw new Error('mesh down'); } } },
    }));
    expect(await r['apps/delete']({ appId: 'a1' })).toEqual({
      ok: false,
      code: 'dweb-unshare-failed',
      error: 'Could not stop sharing, so your local App was kept. Try again when the dweb is available.',
    });
    expect(deleted).toBe(false);
  });
});

describe('export/artifact', () => {
  test('id required', async () => {
    const r = makeEngineRoutes(baseDeps());
    expect(await r['export/artifact']({ kind: 'app', id: '' })).toEqual({ ok: false, error: 'id-required' });
  });
  test('unknown kind rejected', async () => {
    const r = makeEngineRoutes(baseDeps());
    expect(await r['export/artifact']({ kind: 'spaceship', id: 'a1' })).toEqual({ ok: false, error: 'unknown-kind' });
  });
  test('app export returns filename + envelope', async () => {
    const r = makeEngineRoutes(baseDeps());
    expect(await r['export/artifact']({ kind: 'app', id: 'a1' })).toEqual({ ok: true, filename: 'App.app.peerd', envelope: { env: 'app' } });
  });
  test('app export returns a Firefox-cloneable JSON reply', async () => {
    const r = makeEngineRoutes(baseDeps({
      artifactEngine: {
        ...baseDeps().artifactEngine,
        buildAppExport: async () => ({ reference: new URL('https://example.test/app') }),
      },
    }));
    const reply = await r['export/artifact']({ kind: 'app', id: 'a1' });
    expect(reply.envelope.reference).toBe('https://example.test/app');
    expect(() => structuredClone(reply)).not.toThrow();
  });
  test('artifact export does not mutate audit state', async () => {
    let writes = 0;
    const r = makeEngineRoutes(baseDeps({
      auditLog: { append: async () => { writes += 1; } },
    }));
    expect((await r['export/artifact']({ kind: 'app', id: 'a1' })).ok).toBe(true);
    expect(writes).toBe(0);
  });
  test('app export preserves every file as bytes, including an unknown suffix', async () => {
    const raw = new Uint8Array([0xff, 0x00, 0xc0]);
    let exported: any = null;
    const r = makeEngineRoutes(baseDeps({
      artifactEngine: {
        ...baseDeps().artifactEngine,
        buildAppExport: async ({ files }: any) => { exported = files; return { env: 'app' }; },
      },
      appClient: {
        snapshotFiles: async () => ({
          record: { name: 'App', entryFile: 'index.html', fileKinds: { 'index.html': 'text', 'model.custom': 'binary' } },
          files: { 'index.html': new TextEncoder().encode('<h1>x</h1>'), 'model.custom': raw },
        }),
      },
    }));
    expect((await r['export/artifact']({ kind: 'app', id: 'a1' })).ok).toBe(true);
    expect(Array.from(exported['model.custom'])).toEqual(Array.from(raw));
  });
  test('vm export without an image pin refuses', async () => {
    const r = makeEngineRoutes(baseDeps());
    const res = await r['export/artifact']({ kind: 'vm', id: 'v1' });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('no-image-pin');
  });
});

describe('import/apply', () => {
  test('format error mapped to message', async () => {
    const r = makeEngineRoutes(baseDeps({ artifactEngine: {
      ...baseDeps().artifactEngine,
      openEnvelope: async () => { throw new EnvelopeFormatError('bad envelope'); },
    } }));
    expect(await r['import/apply']({ envelope: {} })).toEqual({ ok: false, error: 'bad envelope' });
  });
  test('integrity error mapped to message', async () => {
    const r = makeEngineRoutes(baseDeps({ artifactEngine: {
      ...baseDeps().artifactEngine,
      openEnvelope: async () => { throw new EnvelopeIntegrityError('hash mismatch'); },
    } }));
    expect(await r['import/apply']({ envelope: {} })).toEqual({ ok: false, error: 'hash mismatch' });
  });
  test('app import mints a fresh id', async () => {
    const r = makeEngineRoutes(baseDeps());
    expect(await r['import/apply']({ envelope: {} })).toEqual({ ok: true, kind: 'app', id: 'imported' });
  });
  const importWorld = (over: Record<string, unknown> = {}) => {
    const rows = new Map<string, unknown>();
    const registry = createAppRegistry({
      storage: {
        get: async (key: string) => rows.get(key),
        set: async (key: string, value: unknown) => { rows.set(key, structuredClone(value)); },
      },
    });
    const disks = new Map<string, Map<string, Uint8Array>>();
    const disk = (appId: string) => disks.get(appId) ?? disks.set(appId, new Map()).get(appId)!;
    const appClient = createAppClient({
      registry: registry as any,
      tracker: { reloadTab: async () => true, closeTab: async () => {}, invalidateDweb: async () => {} } as any,
      repositories: {
        coordinate: async (_ref: unknown, operation: () => Promise<unknown>) => operation(),
        initApp: async () => {}, destroyApp: async () => {},
      } as any,
      opfsForApp: ((appId: string) => ({
        list: async () => [...disk(appId)].map(([path, bytes]) => ({ path: `/${path}`, size: bytes.length })),
        readBytes: async (path: string) => disk(appId).get(path),
        read: async (path: string) => new TextDecoder().decode(disk(appId).get(path)),
        write: async (path: string, value: string | Uint8Array) => {
          disk(appId).set(path, typeof value === 'string' ? new TextEncoder().encode(value) : value);
        },
        delete: async (path: string) => { disk(appId).delete(path); },
        nuke: async () => { disks.delete(appId); },
      })) as any,
    });
    const routes = makeEngineRoutes(baseDeps({
      appRegistry: registry,
      appClient,
      artifactEngine,
      ...over,
    }));
    return { routes, registry };
  };
  test('B14: app import sets source to imported rather than claiming local authorship', async () => {
    const { routes, registry } = importWorld({ DWEB_ENABLED: true });
    const envelope = await buildAppExport({
      record: { name: 'Friend timer', entryFile: 'index.html' },
      files: { 'index.html': '<h1>Timer</h1>' },
    });
    const result = await routes['import/apply']({ envelope });
    expect(result.ok).toBe(true);
    const app = await registry.get(result.id);
    expect(app?.source).toBe('imported');
  });
  test('import stores a local room identity only for a declared and enabled dweb capability', async () => {
    for (const [enabled, dwapp] of [[true, true], [true, false], [false, true]]) {
      const { routes, registry } = importWorld({ DWEB_ENABLED: enabled });
      const entry = 'index.html';
      const envelope = await buildAppExport({
        record: { name: 'Whiteboard', entryFile: entry },
        files: { [entry]: '<canvas></canvas>', 'peerd.json': JSON.stringify(buildAppManifest({ entry, dwapp })) },
      });
      const result = await routes['import/apply']({ envelope });
      expect(result.ok).toBe(true);
      const app = await registry.get(result.id);
      expect(app?.dweb).toEqual(enabled && dwapp
        ? { uri: null, publisher: null, hash: null, local: true } : undefined);
      expect(app?.shared).not.toBe(true);
    }
  });
  test('app import passes raw bytes to storage without classifying the suffix', async () => {
    const raw = new Uint8Array([0xff, 0x00, 0xc0]);
    let received: any = null;
    const r = makeEngineRoutes(baseDeps({
      appClient: { create: async (opts: any) => { received = opts.files; return { id: 'imported' }; } },
      artifactEngine: {
        ...baseDeps().artifactEngine,
        openEnvelope: async () => ({
          kind: 'app', name: 'X', entry: 'index.html', meta: { tags: [] },
          files: { 'index.html': new TextEncoder().encode('<h1>x</h1>'), 'model.custom': raw },
        }),
      },
    }));
    expect((await r['import/apply']({ envelope: {} })).ok).toBe(true);
    expect(received['index.html']).toBeInstanceOf(Uint8Array);
    expect(Array.from(received['model.custom'])).toEqual(Array.from(raw));
  });
  test('a blocked Notebook import refuses before metadata or OPFS mutation', async () => {
    let creates = 0;
    let writes = 0;
    const r = makeEngineRoutes(baseDeps({
      artifactEngine: {
        ...baseDeps().artifactEngine,
        openEnvelope: async () => ({
          kind: 'notebook', name: 'Imported', entry: 'notebook.js', meta: { tags: [] },
          files: { 'notebook.js': new TextEncoder().encode('return 1;') },
        }),
      },
      jsRegistry: {
        get: async () => null,
        create: async () => { creates += 1; return { id: 'nNew' }; },
      },
      opfsHelpers: () => ({ write: async () => { writes += 1; } }),
      assertOpfsWritable: async () => {
        throw new Error("store 'opfs-workspaces' is read-only. No data was changed.");
      },
    }));
    const result = await r['import/apply']({ envelope: {} });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("'opfs-workspaces'");
    expect(creates).toBe(0);
    expect(writes).toBe(0);
  });
  test('unexpected error rethrown (not swallowed)', async () => {
    const r = makeEngineRoutes(baseDeps({ artifactEngine: {
      ...baseDeps().artifactEngine,
      openEnvelope: async () => { throw new Error('weird'); },
    } }));
    await expect(r['import/apply']({ envelope: {} })).rejects.toThrow('weird');
  });
});

describe('apps/make-version', () => {
  const source = { publisher: 'did:key:source', dwapp_id: 'b'.repeat(64), version_id: 'a'.repeat(64) };
  const record = {
    id: 'a1', name: 'Notes', entryFile: 'index.html', source: 'dweb',
    fileKinds: { 'index.html': 'text', 'icon.png': 'binary' },
    dweb: { ...source, uri: 'peerd://original', hash: source.version_id, local: false },
  };
  const setup = () => {
    const forks: unknown[][] = [];
    const deleted: string[] = [];
    const audits: unknown[] = [];
    const original = structuredClone(record);
    const deps = baseDeps({
      auditLog: { append: async (event: unknown) => { audits.push(event); } },
      appRegistry: { get: async () => original },
      appClient: {
        opfsForApp: () => ({
          list: async () => [{ path: '/index.html' }, { path: '/icon.png' }],
          readBytes: async (path: string) => new TextEncoder().encode(path),
        }),
        create: async (input: object) => ({ id: 'copy', ...input }),
        delete: async (id: string) => { deleted.push(id); return true; },
      },
    });
    deps.repositories.fork = async (...args: unknown[]) => { forks.push(args); };
    return { make: makeEngineRoutes(deps)['apps/make-version'], deps, original, forks, deleted, audits };
  };

  test('copies the files and Git history and leaves the installed app unchanged', async () => {
    const { make, original, forks, audits } = setup();
    const reply = await make({ appId: 'a1' });
    expect(reply).toMatchObject({ ok: true, app: {
      id: 'copy', name: 'Notes (my version)', entryFile: 'index.html', source: 'local',
      fileKinds: record.fileKinds,
    } });
    expect(reply.app.dweb).toEqual({ uri: null, publisher: null, hash: null, local: true, based_on: source });
    expect(reply.app.files).toEqual({
      'index.html': new TextEncoder().encode('index.html'),
      'icon.png': new TextEncoder().encode('icon.png'),
    });
    expect(forks).toEqual([[{ kind: 'app', id: 'a1' }, { kind: 'app', id: 'copy' }]]);
    expect(audits).toEqual([{ type: 'app_version_created', details: { appId: 'copy', sourceAppId: 'a1' } }]);
    expect(original).toEqual(record);
  });

  test('gives a copy of an app that was never shared no origin', async () => {
    const { make, original } = setup();
    Object.assign(original, { dweb: { uri: null, publisher: null, hash: null, local: true } });
    expect((await make({ appId: 'a1' })).app.dweb).toEqual({ uri: null, publisher: null, hash: null, local: true });
  });

  test('trims custom names and keeps the suffix on long default names', async () => {
    const { make, original } = setup();
    original.name = 'n'.repeat(64);
    expect((await make({ appId: 'a1' })).app.name).toBe('n'.repeat(51) + ' (my version)');
    expect((await make({ appId: 'a1', name: '  ' + 'x'.repeat(70) })).app.name).toBe('x'.repeat(64));
    expect(await make({ appId: 'a1', name: '  ' })).toEqual({ ok: false, error: 'name-required' });
  });

  test('refuses missing or unknown apps and remains usable when locked', async () => {
    const make = makeEngineRoutes(baseDeps())['apps/make-version'];
    expect(await make({})).toEqual({ ok: false, error: 'appId-required' });
    expect(await make({ appId: 'missing' })).toEqual({ ok: false, error: 'app-not-found' });
    const locked = setup();
    locked.deps.vault = { isLocked: () => true };
    expect((await makeEngineRoutes(locked.deps)['apps/make-version']({ appId: 'a1' })).ok).toBe(true);
  });

  test('removes only the new app if the Git copy fails', async () => {
    const { make, deps, deleted, audits } = setup();
    deps.repositories.fork = async () => { throw new Error('copy failed'); };
    expect(await make({ appId: 'a1' })).toMatchObject({ ok: false });
    expect(deleted).toEqual(['copy']);
    expect(audits).toEqual([]);
  });
});

describe('app data for the Library: last opened, size, legacy starter records', () => {
  test('apps/open writes lastOpenedAt only after a successful open', async () => {
    const patches: any[] = [];
    const appRegistry = {
      ...baseDeps().appRegistry,
      update: async (id: string, patch: any) => { patches.push([id, patch]); return { id, ...patch }; },
    };
    const before = Date.now();
    const opened = makeEngineRoutes(baseDeps({ appRegistry }));
    expect(await opened['apps/open']({ appId: 'a1' })).toEqual({ ok: true });
    expect(patches).toHaveLength(1);
    expect(patches[0][0]).toBe('a1');
    expect(Object.keys(patches[0][1])).toEqual(['lastOpenedAt']);
    expect(patches[0][1].lastOpenedAt).toBeGreaterThanOrEqual(before);

    patches.length = 0;
    const failed = makeEngineRoutes(baseDeps({
      appRegistry, appClient: { open: async () => { throw new Error('app tab a1 did not become ready'); } },
    }));
    expect((await failed['apps/open']({ appId: 'a1' })).ok).toBe(false);
    const locked = makeEngineRoutes(baseDeps({ appRegistry, vault: { isLocked: () => true } }));
    expect(await locked['apps/open']({ appId: 'a1' })).toEqual({ ok: true });
    expect(patches).toHaveLength(1);
  });

  test('apps/list returns lastOpenedAt and the size of an installed app', async () => {
    const r = makeEngineRoutes(baseDeps({ appRegistry: { list: async () => [
      { id: 'a1', name: 'One', lastOpenedAt: 7 },
      { id: 'a2', name: 'Two', dweb: { hash: 'h', size: 4096 } },
      { id: 'a3', name: 'Three', dweb: { hash: 'h', size: '4096' } },
    ] } }));
    expect((await r['apps/list']()).apps).toEqual([
      { id: 'a1', name: 'One', lastOpenedAt: 7 },
      { id: 'a2', name: 'Two', dweb: { hash: 'h', size: 4096 }, size: 4096 },
      { id: 'a3', name: 'Three', dweb: { hash: 'h', size: '4096' } },
    ]);
  });

  test('an existing installed starter record stays in Library as an ordinary app after update', async () => {
    const stored = new Map<string, any>([[
      'apps.v1',
      {
        schemaVersion: 1,
        apps: {
          'app-legacy-starter': {
            id: 'app-legacy-starter',
            name: 'Tables and charts',
            tags: [],
            entryFile: 'index.html',
            fileKinds: { 'index.html': 'text' },
            ownerSessionId: null,
            createdAt: 100,
            updatedAt: 100,
            favorite: false,
            source: 'imported',
            thumbnail: null,
            starterKey: 'csv-lab',
          },
        },
        sessionDefaults: {},
      },
    ]]);
    const registry = createAppRegistry({
      storage: {
        get: async (key: string) => stored.get(key),
        set: async (key: string, value: any) => { stored.set(key, structuredClone(value)); },
      },
    });
    const openedIds: string[] = [];
    const deletedIds: string[] = [];
    const r = makeEngineRoutes(baseDeps({
      appRegistry: registry,
      appClient: {
        open: async ({ appId }: { appId: string }) => { openedIds.push(appId); },
        delete: async (appId: string) => { deletedIds.push(appId); return registry.delete(appId); },
      },
    }));

    expect('starters/inspect' in r).toBe(false);
    expect('starters/add' in r).toBe(false);

    const listed = await r['apps/list']();
    expect(listed.ok).toBe(true);
    expect(listed.apps).toHaveLength(1);
    const legacy = listed.apps[0];
    expect(legacy).toMatchObject({ id: 'app-legacy-starter', name: 'Tables and charts', source: 'imported' });
    expect(builtIn(legacy)).toBe(false);
    expect(attribution(legacy, listed.apps, new Map(), []).line).toBe('Imported');
    expect(yourApps(listed.apps, 6)).toEqual({
      total: 1,
      apps: [{ id: 'app-legacy-starter', name: 'Tables and charts' }],
    });

    expect(await r['apps/open']({ appId: 'app-legacy-starter' })).toEqual({ ok: true });
    expect(openedIds).toEqual(['app-legacy-starter']);

    const renamed = await r['apps/rename']({ appId: 'app-legacy-starter', name: 'My CSV tool' });
    expect(renamed).toMatchObject({ ok: true, app: { id: 'app-legacy-starter', name: 'My CSV tool' } });

    expect(await r['apps/delete']({ appId: 'app-legacy-starter' })).toEqual({ ok: true });
    expect(deletedIds).toEqual(['app-legacy-starter']);
    expect((await r['apps/list']()).apps).toEqual([]);
  });

  test('apps/delete decides owner sharing from owner release or room publication (incl. pending cleanup), not local flag', async () => {
    const records = new Map<string, any>([
      ['shared-own', { id: 'shared-own', name: 'Own', shared: true, dweb: { local: true, slug: 'own', hash: 'h1' } }],
      ['pending-own', { id: 'pending-own', name: 'PendingOwn', shared: true, dweb: { local: false, pending_unserve_hashes: ['h-old'] } }],
      ['peer-room-pub', { id: 'peer-room-pub', name: 'PeerRoom', shared: true, dweb: { local: false, slug: 'peer', hash: 'h2', room_hash: 'rh1', room_uri: 'peerd://room' } }],
      ['peer-room-pending', { id: 'peer-room-pending', name: 'PeerRoomPend', shared: true, dweb: { local: false, slug: 'peer', hash: 'h3', pending_room_unserve_hashes: ['rh0'] } }],
      ['installed-peer', { id: 'installed-peer', name: 'Peer', shared: true, dweb: { local: false, slug: 'peer', hash: 'h4', pending_seed_unserve_hashes: ['h4-old'] } }],
      ['never-shared-fork', { id: 'never-shared-fork', name: 'Fork', shared: false, dweb: { uri: null, publisher: null, hash: null, local: true, forked_from: { publisher: 'did:key:p', dwapp_id: 'd1' } } }],
    ]);
    const deleted: string[] = [];
    const sent: any[] = [];
    let locked = true;
    const routes = makeEngineRoutes(baseDeps({
      vault: { isLocked: () => locked },
      DWEB_ENABLED: true,
      appRegistry: { get: async (id: string) => records.get(id) ?? null },
      appClient: { delete: async (id: string) => { deleted.push(id); return records.delete(id); } },
      listOffscreenContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
      browser: {
        runtime: {
          getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
          sendMessage: async (msg: any) => { sent.push(msg); return { ok: true }; },
        },
      },
    }));

    // Locked: owner release, pending owner cleanup, room publication, and pending room cleanup are all refused.
    for (const id of ['shared-own', 'pending-own', 'peer-room-pub', 'peer-room-pending']) {
      expect(await routes['apps/delete']({ appId: id })).toEqual({ ok: false, error: 'vault-locked' });
    }
    expect(deleted).toEqual([]);
    expect(sent).toEqual([]);

    // Locked: ordinary peer install (even with seed cleanup) and never-shared local fork delete freely!
    expect(await routes['apps/delete']({ appId: 'installed-peer' })).toEqual({ ok: true });
    expect(await routes['apps/delete']({ appId: 'never-shared-fork' })).toEqual({ ok: true });
    expect(deleted).toEqual(['installed-peer', 'never-shared-fork']);
    expect(sent.find((m) => m.appId === 'installed-peer')).toMatchObject({
      type: 'dweb/base-host/unshare-app', unpublish: false,
    });

    // Unlocked: peer install with room publication sends unpublish:false (no public card to unpublish);
    // owner release sends unpublish:true.
    locked = false;
    sent.length = 0;
    expect(await routes['apps/delete']({ appId: 'peer-room-pub' })).toEqual({ ok: true });
    expect(sent[0]).toMatchObject({ type: 'dweb/base-host/unshare-app', appId: 'peer-room-pub', unpublish: false });
    expect(await routes['apps/delete']({ appId: 'shared-own' })).toEqual({ ok: true });
    expect(sent[1]).toMatchObject({ type: 'dweb/base-host/unshare-app', appId: 'shared-own', unpublish: true });
  });

  test('queued apps/delete captures unlock at request entry through startup and serial queue', async () => {
    const { createKernelExecutableOwner } = await import('../../extension/background/kernel-executable-owner.js');
    const { createKernelExecutableRuntime } = await import('../../extension/background/kernel-executable-runtime.js');
    const { KERNEL_EXECUTABLE_ROUTE_NAMES } = await import('../../extension/shared/kernel-feature-route-inventory.js');

    let locked = true;
    let unlockGen = 0;
    const captureUnlockAuthority = () => {
      if (locked) return () => false;
      const g = unlockGen;
      return () => !locked && unlockGen === g;
    };
    const records = new Map<string, any>([
      ['first-unshared', { id: 'first-unshared', name: 'First', dweb: { uri: null, publisher: null, hash: null, local: true } }],
      ['shared-queued', { id: 'shared-queued', name: 'Shared', shared: true, dweb: { local: true, slug: 'shared', hash: 'h-shared' } }],
    ]);
    let releaseFirstDelete!: () => void;
    const firstDeleteGate = new Promise<void>((r) => { releaseFirstDelete = r; });
    let firstDeleteEntered!: () => void;
    const firstDeleteStarted = new Promise<void>((r) => { firstDeleteEntered = r; });
    const deleted: string[] = [];
    const sent: any[] = [];
    let releaseStartup!: () => void;
    const startupGate = new Promise<void>((r) => { releaseStartup = r; });

    const engineLive = baseDeps({
      vault: { isLocked: () => locked },
      captureUnlockAuthority,
      DWEB_ENABLED: true,
      appRegistry: { get: async (id: string) => records.get(id) ?? null },
      appClient: {
        delete: async (id: string) => {
          if (id === 'first-unshared') {
            firstDeleteEntered();
            await firstDeleteGate;
          }
          deleted.push(id);
          return records.delete(id);
        },
      },
      browser: {
        runtime: {
          getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
          sendMessage: async (msg: any) => { sent.push(msg); return { ok: true }; },
        },
      },
    });

    const owner = createKernelExecutableOwner({
      admit: () => true,
      captureUnlockAuthority,
      loadRuntimeDeps: async () => {
        await startupGate;
        return {
          engine: { load: async () => engineLive, captureUnlockAuthority },
          actorChat: { load: async () => ({}) },
          relay: { load: async () => Object.fromEntries(KERNEL_EXECUTABLE_ROUTE_NAMES.map((n) => [n, async () => ({ ok: true })])) },
          transfer: { load: async () => ({}) },
        };
      },
      createRuntime: createKernelExecutableRuntime,
    });

    // 1. Call apps/delete for shared app while locked BEFORE startup resolves, then unlock during startup!
    const delayedByStartup = owner.routes['apps/delete']({ appId: 'shared-queued' });
    locked = false;
    unlockGen += 1;
    releaseStartup();
    expect(await delayedByStartup).toEqual({ ok: false, error: 'vault-locked' });
    expect(sent).toEqual([]);
    expect(records.has('shared-queued')).toBe(true);

    // 2. Lock again; start slow unshared delete; queue shared delete while locked; unlock BEFORE queued delete runs!
    locked = true;
    const first = owner.routes['apps/delete']({ appId: 'first-unshared' });
    await firstDeleteStarted;
    const queuedShared = owner.routes['apps/delete']({ appId: 'shared-queued' });
    locked = false;
    unlockGen += 1;
    releaseFirstDelete();
    expect(await first).toEqual({ ok: true });
    expect(await queuedShared).toEqual({ ok: false, error: 'vault-locked' });
    expect(sent.filter((m) => m.appId === 'shared-queued')).toEqual([]);
    expect(deleted).toEqual(['first-unshared']);
    expect(records.has('shared-queued')).toBe(true);
  });

  test('admitted apps/delete completes normally if vault locks mid-flight during host unshare', async () => {
    let locked = false;
    const records = new Map<string, any>([
      ['shared-in-flight', {
        id: 'shared-in-flight',
        name: 'Shared App',
        shared: true,
        dweb: {
          local: true,
          slug: 'shared-app',
          dwapp_id: 'dw-shared',
          hash: 'h-shared',
          uri: 'peerd://did:key:owner/h-shared',
          seq: 10,
          published_hashes: ['h-shared'],
        },
      }],
    ]);
    const deleted: string[] = [];
    let unshareEntered!: () => void;
    const unshareStarted = new Promise<void>((r) => { unshareEntered = r; });
    let resolveUnshare!: (v: any) => void;
    const unshareReply = new Promise<any>((r) => { resolveUnshare = r; });

    const routes = makeEngineRoutes(baseDeps({
      vault: { isLocked: () => locked },
      DWEB_ENABLED: true,
      appRegistry: {
        get: async (id: string) => records.get(id) ?? null,
      },
      appClient: {
        delete: async (id: string) => {
          deleted.push(id);
          return records.delete(id);
        },
      },
      listOffscreenContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
      browser: {
        runtime: {
          getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
          sendMessage: async (msg: any) => {
            if (msg.type === 'dweb/base-host/unshare-app') {
              unshareEntered();
              return unshareReply;
            }
            return { ok: true };
          },
        },
      },
    }));

    const task = routes['apps/delete']({ appId: 'shared-in-flight' });
    await unshareStarted;
    locked = true;
    resolveUnshare({ ok: true, unserved: true, removed: true });

    expect(await task).toEqual({ ok: true });
    expect(deleted).toEqual(['shared-in-flight']);
    expect(records.has('shared-in-flight')).toBe(false);
  });
});

describe('apps/import-files', () => {
  const UPLOAD = '0f1e2d3c-4b5a-4968-8776-655443322110';
  const WASM = Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0xff]);
  const encode = (value: string) => new TextEncoder().encode(value);
  const manifest = encode(`${JSON.stringify({
    schema: 1, kind: 'app', entry: 'drturtle.html',
    agent: { kind: 'bound-app', profile: 'developer', surface: 'code' }, capabilities: [],
    runtime: { schema: 1, target: 'browser-app', requires: ['wasm-core'] },
  }, null, 2)}\n`);
  // One in-memory OPFS shared by the staging folder and the new App's folder.
  const memoryOpfs = () => {
    const roots = new Map<string, Map<string, Uint8Array>>();
    const helpers = (root: string[]) => {
      const key = root.join('/');
      const files = () => roots.get(key) ?? roots.set(key, new Map()).get(key)!;
      return {
        list: async () => [...(roots.get(key) ?? new Map()).entries()]
          .map(([path, bytes]) => ({ path: `/${path}`, size: bytes.byteLength })),
        readBytes: async (path: string) => {
          const bytes = roots.get(key)?.get(path);
          if (!bytes) throw Object.assign(new Error('missing'), { name: 'NotFoundError' });
          return bytes;
        },
        write: async (path: string, content: string | Uint8Array) => {
          if (root[0] === 'peerd-apps') expect(roots.has(`peerd-app-uploads/${UPLOAD}`)).toBe(false);
          files().set(path, typeof content === 'string' ? encode(content) : new Uint8Array(content));
        },
        nuke: async () => { roots.delete(key); },
      };
    };
    return { roots, helpers };
  };
  const setup = async (staged: Record<string, Uint8Array>, over: any = {}) => {
    const { createAppClient } = await import('../../extension/background/app-client.js');
    const opfs = memoryOpfs();
    for (const [path, bytes] of Object.entries(staged)) {
      await opfs.helpers(['peerd-app-uploads', UPLOAD]).write(path, bytes);
    }
    const created: any[] = [];
    const appClient = createAppClient({
      registry: {
        get: async (id: string) => created.find(record => record.id === id),
        create: async (record: any) => { created.push(record); return record; },
        delete: async () => true,
      } as any,
      tracker: {} as any,
      repositories: { coordinate: async (_ref: unknown, run: () => Promise<unknown>) => run() } as any,
      opfsForApp: (appId: string) => opfs.helpers(['peerd-apps', appId]) as any,
    });
    const audits: any[] = [];
    const r = makeEngineRoutes(baseDeps({
      appClient,
      opfsHelpers: opfs.helpers,
      APP_UPLOAD_OPFS_ROOT: 'peerd-app-uploads',
      APP_FILE_UPLOAD_ENABLED: true,
      auditLog: { append: async (event: any) => { audits.push(event); } },
      ...over,
    }));
    return { r, opfs, created, audits };
  };
  const game = { 'drturtle.html': encode('<title>Dr Turtle</title>'), 'drturtle.wasm': WASM, 'peerd.json': manifest };

  test('adopts the staged files with exact bytes as an imported App and removes the staging folder', async () => {
    const { r, opfs, created, audits } = await setup(game);
    const reply = await r['apps/import-files']({ uploadId: UPLOAD, name: 'Dr Turtle' });
    const id = created[0]?.id;
    expect(reply).toEqual({ ok: true, kind: 'app', id, name: 'Dr Turtle' });
    expect(created[0]).toMatchObject({
      name: 'Dr Turtle', source: 'imported', entryFile: 'drturtle.html',
      fileKinds: { 'drturtle.html': 'text', 'drturtle.wasm': 'binary', 'peerd.json': 'text' },
    });
    const stored = opfs.roots.get(`peerd-apps/${id}`)!;
    expect([...stored.get('drturtle.wasm')!]).toEqual([...WASM]);
    expect(stored.get('peerd.json')).toEqual(manifest);
    expect(opfs.roots.has(`peerd-app-uploads/${UPLOAD}`)).toBe(false);
    expect(audits).toEqual([{ type: 'artifact_imported', details: { kind: 'app', id, name: 'Dr Turtle' } }]);
  });

  test('a build without file upload refuses before reading the staging folder', async () => {
    let reads = 0;
    const { r } = await setup(game, {
      APP_FILE_UPLOAD_ENABLED: false,
      opfsHelpers: () => ({ list: async () => { reads += 1; return []; } }),
    });
    expect(await r['apps/import-files']({ uploadId: UPLOAD, name: 'x' }))
      .toEqual({ ok: false, error: 'app-file-upload-unavailable' });
    expect(reads).toBe(0);
  });

  test('a locked vault, a bad upload id and a missing name refuse, and a valid id never leaves its staging folder', async () => {
    const locked = await setup(game, { vault: { isLocked: () => true } });
    expect(await locked.r['apps/import-files']({ uploadId: UPLOAD, name: 'x' }))
      .toEqual({ ok: false, error: 'vault-locked' });
    expect(locked.created).toEqual([]);
    expect(locked.opfs.roots.has(`peerd-app-uploads/${UPLOAD}`)).toBe(false);
    const { r, opfs, created } = await setup(game);
    for (const uploadId of ['../peerd-apps', '', 42, `${UPLOAD}/x`]) {
      expect(await r['apps/import-files']({ uploadId, name: 'x' }))
        .toEqual({ ok: false, error: 'uploadId-required' });
    }
    expect(opfs.roots.has(`peerd-app-uploads/${UPLOAD}`)).toBe(true);
    expect(await r['apps/import-files']({ uploadId: UPLOAD, name: ' ' }))
      .toEqual({ ok: false, error: 'name-required' });
    expect(created).toEqual([]);
    expect(opfs.roots.has(`peerd-app-uploads/${UPLOAD}`)).toBe(false);
  });

  test('the App client caps still apply, and a refusal still removes the staging folder', async () => {
    const many = Object.fromEntries(Array.from({ length: 256 }, (_, index) => [`f${index}.txt`, encode('x')]));
    const { r, opfs, created } = await setup({ ...game, ...many });
    const reply = await r['apps/import-files']({ uploadId: UPLOAD, name: 'Too many' });
    expect(reply).toEqual({ ok: false, error: 'App has too many files: 259 > 256' });
    expect(created).toEqual([]);
    expect(opfs.roots.has(`peerd-app-uploads/${UPLOAD}`)).toBe(false);
  });

  test('an empty or missing staging folder is a known refusal', async () => {
    const { r } = await setup({});
    expect(await r['apps/import-files']({ uploadId: UPLOAD, name: 'x' }))
      .toEqual({ ok: false, error: 'upload-not-found' });
  });
});
