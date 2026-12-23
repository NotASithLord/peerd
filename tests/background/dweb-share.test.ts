import { describe, expect, test } from 'bun:test';
import { makeDwebShare } from '../../extension/background/dweb-share.js';
import { createAppQuiescence } from '../../extension/background/app-quiescence.js';
import { buildAppManifest } from '../../extension/peerd-engine/app-manifest.js';

const makeLane = () => {
  let tail = Promise.resolve();
  return <T>(operation: () => Promise<T>) => {
    const result = tail.then(operation, operation);
    tail = result.then(() => undefined, () => undefined);
    return result;
  };
};
const withAppLifecycle = <T>(_appId: string, operation: () => Promise<T>) => operation();
const withDwebPublication = <T>(operation: (isCurrent: () => boolean) => Promise<T>) => operation(() => true);
const shareSuccess = (message: any, value: any) => ({
  ...value, transactionId: message.transactionId,
});

describe('identity-bound dweb share', () => {
  test('reports a committed local share as partial failure when peer forwarding is refused', async () => {
    const messages: any[] = [];
    const patches: any[] = [];
    const share = makeDwebShare({
      enabled: true, active: () => true, withDwebPublication,
      withIdentityMutation: makeLane(), withAppLifecycle,
      appRegistry: {
        get: async () => ({ name: 'App', entryFile: 'index.html', dweb: {} }),
        update: async (_id, patch) => { patches.push(patch); return { id: 'app-1' }; },
      },
      prepareRuntime: async () => ({ ok: true }),
      sendMessage: async (message) => {
        messages.push(message);
        if (message.type === 'dweb/base-host/share-app') return shareSuccess(message, {
          ok: true, uri: 'peerd://did/hash', publisher: 'did:key:zPeer', hash: 'hash',
          slug: 'app', dwapp_id: 'dwapp', seq: 1, propagated: false,
        });
        if (message.type === 'dweb/base-host/commit-share') {
          return { ok: true, committed: true };
        }
        return { ok: true };
      },
    });

    expect(await share('app-1', undefined)).toMatchObject({
      ok: false,
      error: 'share-propagation-failed',
      warning: 'published-locally-but-not-forwarded',
      performed: true,
      outcomeKnown: true,
      outcomeKind: 'effect-completed',
      retryable: false,
    });
    expect(patches).toHaveLength(1);
    expect(messages.map((message) => message.type)).toEqual([
      'dweb/base-host/share-app', 'dweb/base-host/commit-share',
    ]);
  });

  test('derives the local pictures after a stored share, and a failure there keeps the share', async () => {
    for (const deriveAppArt of [
      async (_appId: string) => null,
      async (_appId: string) => { throw new Error('art decode failed'); },
    ]) {
      const derived: string[] = [];
      const share = makeDwebShare({
        enabled: true, active: () => true, withDwebPublication,
        withIdentityMutation: makeLane(), withAppLifecycle,
        appRegistry: {
          get: async () => ({ name: 'App', entryFile: 'index.html', dweb: {} }),
          update: async () => ({ id: 'app-1' }),
        },
        prepareRuntime: async () => ({ ok: true }),
        deriveAppArt: (appId) => { derived.push(appId); return deriveAppArt(appId); },
        sendMessage: async (message) => {
          if (message.type === 'dweb/base-host/share-app') return shareSuccess(message, {
            ok: true, uri: 'peerd://did/hash', publisher: 'did:key:zPeer', hash: 'hash',
            slug: 'app', dwapp_id: 'dwapp', seq: 1, propagated: true,
          });
          return { ok: true, committed: true };
        },
      });
      expect(await share('app-1', undefined)).toMatchObject({ ok: true, hash: 'hash' });
      expect(derived).toEqual(['app-1']);
    }
  });

  test('shares the manifest description and keeps runtime data out of the release', async () => {
    const entry = 'index.html';
    const manifest = { ...buildAppManifest({ entry }), description: '  Draw together.  ' };
    const encode = new TextEncoder();
    const files = { [entry]: encode.encode('<canvas></canvas>'), 'peerd.json': encode.encode(JSON.stringify(manifest)) };
    const fileKinds = { [entry]: 'text', 'peerd.json': 'text' };
    const data = 'data/Board.json';
    let publication: any;
    let saved: any;
    const share = makeDwebShare({
      enabled: true, active: () => true, withDwebPublication, withIdentityMutation: makeLane(), withAppLifecycle,
      appRegistry: {
        get: async () => ({ name: 'Whiteboard', entryFile: entry, fileKinds: { ...fileKinds, [data]: 'text' } }),
        update: async (_id, patch) => (saved = patch),
      },
      repositories: {
        workingSnapshot: async () => ({ ...files, [data]: encode.encode('[]') }),
        statusApp: async () => ({ changed: [{ path: data }] }),
        commitApp: async (_id, { message }) => {
          expect(message).not.toContain(data);
          return { oid: 'a'.repeat(40) };
        },
        historyApp: async () => [],
        snapshot: async () => ({ ...files, [data]: encode.encode('[1]') }),
      },
      prepareRuntime: async () => ({ ok: true }),
      sendMessage: async (message) => {
        if (message.type === 'dweb/base-host/share-app') publication = message;
        return shareSuccess(message, { ok: true, committed: true, hash: 'new' });
      },
    });
    const prepared = await share.prepare('app-1');
    expect(prepared).toMatchObject({ fileCount: 2, totalBytes: files[entry].length + files['peerd.json'].length });
    expect(await share('app-1', undefined, prepared)).toMatchObject({ ok: true });
    expect(publication.description).toBe('Draw together.');
    expect(saved.dweb.description).toBe(publication.description);
    expect(publication.fileKinds).toEqual(fileKinds);
    expect(publication.releaseSnapshot.record.fileKinds).toEqual(fileKinds);
    expect(Object.keys(publication.releaseSnapshot.files)).toEqual(Object.keys(files));
    expect(saved.dweb.release_file_kinds).toEqual(fileKinds);
  });

  test('refuses a changed live tree before the mesh publication edge', async () => {
    let liveText = 'approved';
    const messages: any[] = [];
    const share = makeDwebShare({
      enabled: true, active: () => true, withDwebPublication,
      withIdentityMutation: makeLane(), withAppLifecycle,
      appRegistry: {
        get: async () => ({ name: 'App', entryFile: 'index.html', dweb: {} }),
        update: async () => ({ id: 'app-1' }),
      },
      repositories: {
        workingSnapshot: async () => ({
          'index.html': new TextEncoder().encode(liveText),
        }),
        statusApp: async () => ({ changed: [] }),
        commitApp: async () => ({ oid: 'a'.repeat(40) }),
        historyApp: async () => [],
        snapshot: async () => ({ 'index.html': new TextEncoder().encode(liveText) }),
      },
      prepareRuntime: async () => ({ ok: true }),
      sendMessage: async (message) => { messages.push(message); return { ok: true }; },
    });

    const prepared = await share.prepare('app-1');
    liveText = 'changed-after-confirmation';
    expect(await share('app-1', undefined, prepared)).toEqual({
      ok: false, error: 'share-prepared-snapshot-changed',
      outcomeKnown: true, outcomeKind: 'pre-effect-failure', retryable: false,
    });
    expect(messages.some((message) => message.type === 'dweb/base-host/share-app')).toBe(false);
  });

  test('a post-commit snapshot mismatch preserves durable commit custody', async () => {
    const messages: any[] = [];
    let committed = false;
    const share = makeDwebShare({
      enabled: true, active: () => true, withDwebPublication,
      withIdentityMutation: makeLane(), withAppLifecycle,
      appRegistry: {
        get: async () => ({ name: 'App', entryFile: 'index.html', dweb: {} }),
        update: async () => ({ id: 'app-1' }),
      },
      repositories: {
        workingSnapshot: async () => ({
          'index.html': new TextEncoder().encode('approved'),
        }),
        statusApp: async () => ({ changed: [] }),
        commitApp: async () => { committed = true; return { oid: 'a'.repeat(40) }; },
        historyApp: async () => [],
        snapshot: async () => ({
          'index.html': new TextEncoder().encode('different-commit'),
        }),
      },
      prepareRuntime: async () => ({ ok: true }),
      sendMessage: async (message) => { messages.push(message); return { ok: true }; },
    });

    const prepared = await share.prepare('app-1');
    expect(await share('app-1', undefined, prepared)).toEqual({
      ok: false, error: 'share-prepared-snapshot-changed', performed: true,
      outcomeKnown: true, outcomeKind: 'effect-completed', retryable: false,
    });
    expect(committed).toBe(true);
    expect(messages.some((message) => message.type === 'dweb/base-host/share-app')).toBe(false);
  });

  test.each([
    ['mesh refusal', 'mesh-refused', async () => ({ ok: false, error: 'mesh-refused' })],
    ['metadata rollback', 'share-metadata-store-failed', async (message: any) =>
      message.type === 'dweb/base-host/rollback-share'
        ? { ok: true } : shareSuccess(message, { ok: true, hash: 'new' })],
  ] as const)('preserves the local commit after post-commit %s', async (
    _label, expectedError, sendMessage,
  ) => {
    const share = makeDwebShare({
      enabled: true, active: () => true, withDwebPublication,
      withIdentityMutation: makeLane(), withAppLifecycle,
      appRegistry: {
        get: async () => ({ name: 'App', entryFile: 'index.html', dweb: {} }),
        update: async () => {
          if (expectedError === 'share-metadata-store-failed') throw new Error('disk');
          return { id: 'app-1' };
        },
      },
      repositories: {
        workingSnapshot: async () => ({
          'index.html': new TextEncoder().encode('approved'),
        }),
        statusApp: async () => ({ changed: [] }),
        commitApp: async () => ({ oid: 'a'.repeat(40) }),
        historyApp: async () => [],
        snapshot: async () => ({
          'index.html': new TextEncoder().encode('approved'),
        }),
      },
      prepareRuntime: async () => ({ ok: true }), sendMessage,
    });
    const prepared = await share.prepare('app-1');
    expect(await share('app-1', undefined, prepared)).toMatchObject({
      ok: false, error: expectedError, performed: true,
      outcomeKnown: true, outcomeKind: 'effect-completed', retryable: false,
    });
  });

  test('a lost share response and unavailable rollback remain unknown and nonretryable', async () => {
    const share = makeDwebShare({
      enabled: true, active: () => true, withDwebPublication,
      withIdentityMutation: makeLane(), withAppLifecycle,
      appRegistry: {
        get: async () => ({ name: 'App', entryFile: 'index.html', dweb: {} }),
        update: async () => ({ id: 'app-1' }),
      },
      repositories: {
        workingSnapshot: async () => ({
          'index.html': new TextEncoder().encode('approved'),
        }),
        statusApp: async () => ({ changed: [] }),
        commitApp: async () => ({ oid: 'a'.repeat(40) }),
        historyApp: async () => [],
        snapshot: async () => ({
          'index.html': new TextEncoder().encode('approved'),
        }),
      },
      prepareRuntime: async () => ({ ok: true }),
      sendMessage: async () => { throw new Error('mesh disconnected'); },
    });
    const prepared = await share.prepare('app-1');
    await expect(share('app-1', undefined, prepared)).resolves.toMatchObject({
      ok: false, error: 'share-response-lost', performed: true,
      outcomeKnown: false, outcomeKind: 'transport-lost', retryable: false,
    });
  });

  test('a lost share response rolls back with the SW-minted transaction id', async () => {
    const messages: any[] = [];
    let metadataWrites = 0;
    const share = makeDwebShare({
      enabled: true, active: () => true, withDwebPublication,
      withIdentityMutation: makeLane(), withAppLifecycle,
      appRegistry: {
        get: async () => ({ name: 'App', entryFile: 'index.html', dweb: {} }),
        update: async () => { metadataWrites += 1; return { id: 'app-1' }; },
      },
      prepareRuntime: async () => ({ ok: true }),
      sendMessage: async (message) => {
        messages.push(message);
        if (message.type === 'dweb/base-host/share-app') throw new Error('response lost');
        return { ok: true, restored: false };
      },
    });
    expect(await share('app-1', undefined)).toEqual({
      ok: false, error: 'share-response-lost-rolled-back',
      performed: true, outcomeKnown: true,
      outcomeKind: 'effect-completed', retryable: false,
    });
    expect(messages.map((message) => message.type)).toEqual([
      'dweb/base-host/share-app', 'dweb/base-host/rollback-share',
    ]);
    expect(messages[1].transactionId).toBe(messages[0].transactionId);
    expect(messages[0].transactionId).toMatch(/^[a-f0-9-]{36}$/i);
    expect(metadataWrites).toBe(0);
  });

  test('a lost reshare response is known only when the prior card is restored', async () => {
    for (const restored of [false, true]) {
      const messages: any[] = [];
      const share = makeDwebShare({
        enabled: true, active: () => true, withDwebPublication,
        withIdentityMutation: makeLane(), withAppLifecycle,
        appRegistry: {
          get: async () => ({
            name: 'App', entryFile: 'index.html',
            dweb: { local: true, hash: 'old' },
          }),
          update: async () => ({ id: 'app-1' }),
        },
        prepareRuntime: async () => ({ ok: true }),
        sendMessage: async (message) => {
          messages.push(message);
          if (message.type === 'dweb/base-host/share-app') throw new Error('response lost');
          return { ok: true, restored };
        },
      });
      expect(await share('app-1', undefined)).toMatchObject(restored ? {
        ok: false, error: 'share-response-lost-rolled-back',
        performed: true, outcomeKnown: true,
      } : {
        ok: false, error: 'share-response-lost',
        performed: true, outcomeKnown: false, retryable: false,
      });
      expect(messages[1].transactionId).toBe(messages[0].transactionId);
    }
  });

  test('a mismatched share reply rolls back only the SW-minted transaction', async () => {
    const messages: any[] = [];
    let metadataWrites = 0;
    const foreignTransactionId = crypto.randomUUID();
    const share = makeDwebShare({
      enabled: true, active: () => true, withDwebPublication,
      withIdentityMutation: makeLane(), withAppLifecycle,
      appRegistry: {
        get: async () => ({ name: 'App', entryFile: 'index.html', dweb: {} }),
        update: async () => { metadataWrites += 1; return { id: 'app-1' }; },
      },
      prepareRuntime: async () => ({ ok: true }),
      sendMessage: async (message) => {
        messages.push(message);
        if (message.type === 'dweb/base-host/share-app') return {
          ok: true, transactionId: foreignTransactionId, hash: 'new', seq: 9,
        };
        return { ok: true, restored: false };
      },
    });

    expect(await share('app-1', undefined)).toEqual({
      ok: false, error: 'share-transaction-mismatch',
      performed: true, outcomeKnown: true,
      outcomeKind: 'effect-completed', retryable: false,
    });
    expect(messages.map((message) => message.type)).toEqual([
      'dweb/base-host/share-app', 'dweb/base-host/rollback-share',
    ]);
    expect(messages[1]).toMatchObject({
      transactionId: messages[0].transactionId, failedSeq: 9,
    });
    expect(messages[1].transactionId).not.toBe(foreignTransactionId);
    expect(metadataWrites).toBe(0);
  });

  test('a mismatched reshare remains unknown when restoration cannot finish', async () => {
    const messages: any[] = [];
    const patches: any[] = [];
    const share = makeDwebShare({
      enabled: true, active: () => true, withDwebPublication,
      withIdentityMutation: makeLane(), withAppLifecycle,
      appRegistry: {
        get: async () => ({
          name: 'App', entryFile: 'index.html',
          dweb: { hash: 'old', local: true, pending_unserve_hashes: ['older'] },
        }),
        update: async (_id, patch) => { patches.push(patch); return { id: 'app-1' }; },
      },
      prepareRuntime: async () => ({ ok: true }),
      sendMessage: async (message) => {
        messages.push(message);
        if (message.type === 'dweb/base-host/share-app') return {
          ok: true, transactionId: crypto.randomUUID(), hash: 'new', seq: 10,
        };
        return { ok: false, error: 'host busy' };
      },
    });

    expect(await share('app-1', undefined)).toEqual({
      ok: false, error: 'share-transaction-mismatch',
      performed: true, outcomeKnown: false,
      outcomeKind: 'host-lost', retryable: false,
    });
    expect(messages.filter((message) => message.type === 'dweb/base-host/rollback-share'))
      .toHaveLength(2);
    expect(new Set(messages.slice(1).map((message) => message.transactionId)))
      .toEqual(new Set([messages[0].transactionId]));
    expect(patches).toEqual([{
      shared: true,
      dweb: { hash: 'old', local: true, pending_unserve_hashes: ['older', 'new'] },
    }]);
  });

  test('publish and complete identity metadata persistence stay in the custody lane', async () => {
    const events: string[] = [];
    const lane = makeLane();
    let releasePublish!: () => void;
    const publishGate = new Promise<void>((resolve) => { releasePublish = resolve; });
    let publishStarted!: () => void;
    const published = new Promise<void>((resolve) => { publishStarted = resolve; });
    let persisted: any;
    const share = makeDwebShare({
      enabled: true, active: () => true, withDwebPublication, withIdentityMutation: lane, withAppLifecycle,
      appRegistry: {
        get: async () => ({ name: 'App', entryFile: 'index.html', dweb: {} }),
        update: async (_id, patch) => { events.push('persist'); persisted = patch; return { id: 'app-1' }; },
      },
      prepareRuntime: async () => ({ ok: true }),
      sendMessage: async (message) => {
        if (message.type === 'dweb/base-host/commit-share') {
          return { ok: true, committed: true };
        }
        events.push('publish');
        publishStarted();
        await publishGate;
        return shareSuccess(message, { ok: true, uri: 'peerd://bundle', publisher: 'did:key:zOld', hash: 'hash', slug: 'app', dwapp_id: 'dwapp', seq: 7 });
      },
    });

    const sharing = share('app-1', 'app');
    await published;
    const replacing = lane(async () => { events.push('replace'); });
    expect(events).toEqual(['publish']);
    releasePublish();
    await Promise.all([sharing, replacing]);
    expect(events).toEqual(['publish', 'persist', 'replace']);
    expect(persisted).toEqual({
      shared: true,
      dweb: {
        uri: 'peerd://bundle', publisher: 'did:key:zOld', hash: 'hash', version_id: 'hash',
        slug: 'app', dwapp_id: 'dwapp', seq: 7, manifest_created: undefined, local: true,
        release_name: 'App',
      },
    });
  });

  test('publishes one immutable Git release and persists its signed lineage', async () => {
    const committedOid = 'a'.repeat(40);
    const previousOid = 'b'.repeat(40);
    const previousVersionId = 'c'.repeat(64);
    const publishedHash = 'd'.repeat(64);
    const events: string[] = [];
    const patches: any[] = [];
    let publication: any = null;
    const quiescence = createAppQuiescence({
      tracker: {
        getTabId: () => 41,
        quiesceTab: async () => { events.push('flush'); return true; },
        resumeTab: async () => { events.push('resume'); return true; },
        closeTab: async () => true,
        ensureTab: async () => 41,
        reloadTab: async () => true,
      },
      withLifecycle: async (_appId, operation) => operation(),
    });
    const share = makeDwebShare({
      enabled: true,
      active: () => true,
      withDwebPublication,
      withIdentityMutation: makeLane(),
      withAppLifecycle,
      withAppWriteLock: (appId, operation) => quiescence.runUnlocked(appId, async () => {
        events.push('lock-enter');
        try { return await operation(); }
        finally { events.push('lock-exit'); }
      }),
      appRegistry: {
        get: async () => ({
          name: 'Release App', entryFile: 'index.html',
          fileKinds: { 'index.html': 'text', 'module.wasm': 'binary' },
          dweb: {
            git_oid: previousOid,
            version_id: previousVersionId,
            published_hashes: ['e'.repeat(64)],
          },
        }),
        update: async (_id, patch) => { events.push('persist'); patches.push(patch); return { id: 'app-1', ...patch }; },
      },
      repositories: {
        statusApp: async () => ({ changed: [{ path: 'index.html' }, { path: 'module.wasm' }] }),
        commitApp: async (_id, opts) => {
          events.push(`commit:${opts.message}`);
          return { oid: committedOid, created: true };
        },
        historyApp: async () => [
          { oid: committedOid, message: 'release: update index.html, module.wasm' },
          { oid: 'f'.repeat(40), message: 'improve wasm worker\ninternal detail' },
          { oid: previousOid, message: 'previous release' },
        ],
        snapshot: async (_ref, opts) => {
          events.push(`snapshot:${opts.at}`);
          return {
            'index.html': new TextEncoder().encode('<h1>release</h1>'),
            'module.wasm': Uint8Array.of(0, 97, 115, 109),
          };
        },
      },
      prepareRuntime: async () => ({ ok: true }),
      sendMessage: async (message) => {
        if (message.type === 'dweb/base-host/commit-share') {
          return { ok: true, committed: true };
        }
        publication = message;
        events.push('publish');
        return shareSuccess(message, {
          ok: true, uri: `peerd://did:key:zLocal/${publishedHash}`,
          publisher: 'did:key:zLocal', hash: publishedHash, slug: 'release-app',
          dwapp_id: 'dwapp', seq: 8, created: 1234,
        });
      },
    });

    expect(await share('app-1', 'release-app')).toMatchObject({ ok: true, hash: publishedHash });
    expect(publication.release).toEqual({
      previousVersionId,
      gitCommitOid: committedOid,
      changelog: 'improve wasm worker\nrelease: update index.html, module.wasm',
    });
    expect(publication.releaseSnapshot).toMatchObject({
      ok: true,
      oid: committedOid,
      totalBytes: 20,
      record: {
        name: 'Release App', entryFile: 'index.html',
        fileKinds: { 'index.html': 'text', 'module.wasm': 'binary' },
      },
    });
    expect(atob(publication.releaseSnapshot.files['index.html'].base64)).toBe('<h1>release</h1>');
    expect([...Uint8Array.from(atob(publication.releaseSnapshot.files['module.wasm'].base64), (c) => c.charCodeAt(0))])
      .toEqual([0, 97, 115, 109]);
    expect(patches[0].dweb).toMatchObject({
      git_oid: committedOid,
      source_git_oid: committedOid,
      previous_version_id: previousVersionId,
      changelog: 'improve wasm worker\nrelease: update index.html, module.wasm',
      release_created: 1234,
      published_hashes: ['e'.repeat(64), publishedHash],
    });
    expect(events).toEqual([
      'flush',
      'lock-enter',
      'lock-exit',
      'resume',
      'flush',
      'lock-enter',
      'commit:release: update index.html, module.wasm',
      `snapshot:${committedOid}`,
      'publish',
      'persist',
      'lock-exit',
      'resume',
    ]);
  });

  test('passes the previously served hash so a successful reshare can revoke it', async () => {
    const messages: any[] = [];
    const patches: any[] = [];
    const share = makeDwebShare({
      enabled: true, active: () => true, withDwebPublication, withIdentityMutation: makeLane(), withAppLifecycle,
      appRegistry: {
        get: async () => ({ name: 'App', entryFile: 'index.html', dweb: { hash: 'old', slug: 'app', local: true } }),
        update: async (_id, patch) => { patches.push(patch); return { id: 'app-1', ...patch }; },
      },
      prepareRuntime: async () => ({ ok: true }),
      sendMessage: async (message) => {
        messages.push(message);
        if (message.type === 'dweb/base-host/commit-share') {
          return { ok: true, committed: true };
        }
        if (message.type === 'dweb/base-host/unserve-content') return { ok: true, unserved: true };
        return shareSuccess(message, { ok: true, uri: 'peerd://new', hash: 'new', slug: 'app', dwapp_id: 'd', seq: 2 });
      },
    });
    expect((await share('app-1', undefined)).ok).toBe(true);
    expect(messages[0]).toMatchObject({
      type: 'dweb/base-host/share-app', previousHash: 'old', slug: 'app',
    });
    expect(messages.find((message) => message.type === 'dweb/base-host/unserve-content')).toEqual({
      type: 'dweb/base-host/unserve-content', appId: 'app-1', hash: 'old', slot: 'share',
    });
    expect(patches[0].dweb.pending_unserve_hashes).toEqual(['old']);
    expect(patches[1].dwebExact.pending_unserve_hashes).toBeUndefined();
  });

  test('metadata failure rolls back the published share and reports failure', async () => {
    const messages: any[] = [];
    const share = makeDwebShare({
      enabled: true, active: () => true, withDwebPublication, withIdentityMutation: makeLane(), withAppLifecycle,
      appRegistry: {
        get: async () => ({ name: 'App', entryFile: 'index.html', dweb: {} }),
        update: async () => { throw new Error('disk'); },
      },
      prepareRuntime: async () => ({ ok: true }),
      sendMessage: async (message) => {
        messages.push(message);
        return message.type === 'dweb/base-host/rollback-share'
          ? { ok: true }
          : shareSuccess(message, { ok: true, publisher: 'did:key:zOld', hash: 'hash', slug: 'custom-slug' });
      },
    });
    expect(await share('app-1', undefined)).toMatchObject({ ok: false, error: 'share-metadata-store-failed' });
    expect(messages.map((message) => message.type)).toEqual([
      'dweb/base-host/share-app', 'dweb/base-host/rollback-share',
    ]);
    expect(messages[1].transactionId).toBe(messages[0].transactionId);
  });

  test('cold runtime preparation completes before the share takes the custody lane', async () => {
    const events: string[] = [];
    const lane = makeLane();
    const share = makeDwebShare({
      enabled: true, active: () => true, withDwebPublication, withIdentityMutation: lane, withAppLifecycle,
      appRegistry: {
        get: async () => ({ name: 'App', entryFile: 'index.html', dweb: { local: false } }),
        update: async (_id, patch) => { events.push('persist'); return { id: 'app-1', ...patch }; },
      },
      prepareRuntime: () => lane(async () => { events.push('mint'); return { ok: true }; }),
      sendMessage: async (message) => {
        if (message.type === 'dweb/base-host/commit-share') {
          return { ok: true, committed: true };
        }
        events.push('publish');
        return shareSuccess(message, { ok: true, uri: 'peerd://bundle', publisher: 'did:key:zLocal', hash: 'hash', slug: 'app', dwapp_id: 'dwapp', seq: 1 });
      },
    });
    expect(await share('app-1', undefined)).toMatchObject({ ok: true });
    expect(events).toEqual(['mint', 'publish', 'persist']);
  });

  test('a concurrent deletion is a persistence failure and rolls back', async () => {
    const messages: any[] = [];
    const share = makeDwebShare({
      enabled: true, active: () => true, withDwebPublication, withIdentityMutation: makeLane(), withAppLifecycle,
      appRegistry: {
        get: async () => ({ name: 'App', entryFile: 'index.html', dweb: {} }),
        update: async () => null,
      },
      prepareRuntime: async () => ({ ok: true }),
      sendMessage: async (message) => {
        messages.push(message);
        return message.type === 'dweb/base-host/rollback-share'
          ? { ok: true }
          : shareSuccess(message, { ok: true, publisher: 'did:key:zOld', hash: 'hash', slug: 'app' });
      },
    });
    expect(await share('app-1', undefined)).toMatchObject({
      ok: false, error: 'share-metadata-store-failed',
    });
    expect(messages.at(-1)).toMatchObject({ type: 'dweb/base-host/rollback-share' });
    expect(messages.at(-1).transactionId).toBe(messages[0].transactionId);
  });

  test('a failed reshare restores the last durable share metadata', async () => {
    const messages: any[] = [];
    const share = makeDwebShare({
      enabled: true, active: () => true, withDwebPublication, withIdentityMutation: makeLane(), withAppLifecycle,
      appRegistry: {
        get: async () => ({
          name: 'App', entryFile: 'index.html',
          dweb: { hash: 'old', uri: 'peerd://old', size: 123, slug: 'app', local: true },
        }),
        update: async () => { throw new Error('disk'); },
      },
      prepareRuntime: async () => ({ ok: true }),
      sendMessage: async (message) => {
        messages.push(message);
        if (message.type === 'dweb/base-host/rollback-share') return { ok: true, restored: true };
        return shareSuccess(message, {
          ok: true, publisher: 'did:key:zOld', uri: 'peerd://new', hash: 'new',
          size: 456, slug: 'app', seq: 9,
        });
      },
    });

    expect(await share('app-1', undefined)).toMatchObject({
      ok: false, error: 'share-metadata-store-failed',
    });
    expect(messages[1]).toMatchObject({ type: 'dweb/base-host/rollback-share', failedSeq: 9 });
    expect(messages[1].transactionId).toBe(messages[0].transactionId);
  });

  test('reports committed success when old-version cleanup needs a later retry', async () => {
    const patches: any[] = [];
    const share = makeDwebShare({
      enabled: true, active: () => true, withDwebPublication, withIdentityMutation: makeLane(), withAppLifecycle,
      appRegistry: {
        get: async () => ({ name: 'App', entryFile: 'index.html', dweb: { hash: 'old', local: true } }),
        update: async (_id, patch) => { patches.push(patch); return { id: 'app-1', ...patch }; },
      },
      prepareRuntime: async () => ({ ok: true }),
      sendMessage: async (message) => {
        if (message.type === 'dweb/base-host/unserve-content') return { ok: false, error: 'host busy' };
        if (message.type === 'dweb/base-host/commit-share') {
          return { ok: true, committed: true };
        }
        return shareSuccess(message, { ok: true, uri: 'peerd://new', hash: 'new', slug: 'app', seq: 2 });
      },
    });

    expect(await share('app-1', undefined)).toMatchObject({
      ok: true,
      hash: 'new',
      warning: 'previous-version-cleanup-pending',
      cleanupPending: true,
    });
    expect(patches).toHaveLength(1);
    expect(patches[0].dweb.pending_unserve_hashes).toEqual(['old']);
  });

  test('two failed terminal commits never report success or clean the prior share', async () => {
    const messages: any[] = [];
    const patches: any[] = [];
    const share = makeDwebShare({
      enabled: true, active: () => true, withDwebPublication,
      withIdentityMutation: makeLane(), withAppLifecycle,
      appRegistry: {
        get: async () => ({
          name: 'App', entryFile: 'index.html', dweb: { hash: 'old', local: true },
        }),
        update: async (_id, patch) => { patches.push(patch); return { id: 'app-1' }; },
      },
      prepareRuntime: async () => ({ ok: true }),
      sendMessage: async (message) => {
        messages.push(message);
        if (message.type === 'dweb/base-host/share-app') return shareSuccess(message, {
          ok: true, uri: 'peerd://new', hash: 'new', slug: 'app', seq: 2,
        });
        if (message.type === 'dweb/base-host/commit-share') {
          return { ok: false, error: 'share-rollback-in-progress' };
        }
        return { ok: true, unserved: true };
      },
    });

    expect(await share('app-1', undefined)).toEqual({
      ok: false, error: 'share-commit-finality-failed',
      cause: 'share-rollback-in-progress',
      performed: true, outcomeKnown: false,
      outcomeKind: 'host-lost', retryable: false,
    });
    expect(messages.filter((message) => message.type === 'dweb/base-host/commit-share'))
      .toHaveLength(2);
    expect(messages.some((message) => message.type === 'dweb/base-host/unserve-content'))
      .toBe(false);
    expect(patches).toHaveLength(1);
    expect(patches[0].dweb).toMatchObject({
      hash: 'new', pending_unserve_hashes: ['old'],
    });
  });

  test('a lost first terminal reply stays transport-unknown after a second refusal', async () => {
    let commits = 0;
    const share = makeDwebShare({
      enabled: true, active: () => true, withDwebPublication,
      withIdentityMutation: makeLane(), withAppLifecycle,
      appRegistry: {
        get: async () => ({ name: 'App', entryFile: 'index.html', dweb: {} }),
        update: async () => ({ id: 'app-1' }),
      },
      repositories: {
        workingSnapshot: async () => ({
          'index.html': new TextEncoder().encode('approved'),
        }),
        statusApp: async () => ({ changed: [] }),
        commitApp: async () => ({ oid: 'a'.repeat(40) }),
        historyApp: async () => [],
        snapshot: async () => ({
          'index.html': new TextEncoder().encode('approved'),
        }),
      },
      prepareRuntime: async () => ({ ok: true }),
      sendMessage: async (message) => {
        if (message.type === 'dweb/base-host/share-app') return shareSuccess(message, {
          ok: true, uri: 'peerd://new', hash: 'new', slug: 'app', seq: 2,
        });
        commits += 1;
        if (commits === 1) throw new Error('terminal reply lost');
        return {
          ok: false, error: 'share-transaction-not-found',
          performed: false, outcomeKnown: true, outcomeKind: 'pre-effect-failure',
        };
      },
    });

    expect(await share('app-1', undefined)).toMatchObject({
      ok: false, error: 'share-commit-finality-failed',
      performed: true, outcomeKnown: false,
      outcomeKind: 'transport-lost', retryable: false,
    });
  });

  test('resharing an installed App cleans update retries through the seed slot', async () => {
    const messages: any[] = [];
    const patches: any[] = [];
    const share = makeDwebShare({
      enabled: true, active: () => true, withDwebPublication,
      withIdentityMutation: makeLane(), withAppLifecycle,
      appRegistry: {
        get: async () => ({
          name: 'Installed', entryFile: 'index.html',
          dweb: {
            hash: 'installed-current', slug: 'installed', local: false,
            pending_seed_unserve_hashes: ['installed-old'],
          },
        }),
        update: async (_id, patch) => { patches.push(patch); return { id: 'app-1', ...patch }; },
      },
      prepareRuntime: async () => ({ ok: true }),
      sendMessage: async (message) => {
        messages.push(message);
        if (message.type === 'dweb/base-host/commit-share') {
          return { ok: true, committed: true };
        }
        if (message.type === 'dweb/base-host/unserve-content') return { ok: true, unserved: true };
        return shareSuccess(message, {
          ok: true, uri: 'peerd://local-new', hash: 'local-new', slug: 'installed',
          seq: 1,
        });
      },
    });

    expect(await share('app-1', undefined)).toMatchObject({ ok: true, hash: 'local-new' });
    expect(messages[0]).toMatchObject({
      type: 'dweb/base-host/share-app', previousHash: null,
    });
    expect(messages.filter((message) => message.type === 'dweb/base-host/unserve-content'))
      .toEqual([
        { type: 'dweb/base-host/unserve-content', appId: 'app-1', hash: 'installed-old', slot: 'seed' },
        { type: 'dweb/base-host/unserve-content', appId: 'app-1', hash: 'installed-current', slot: 'seed' },
      ]);
    expect(patches[0].dweb.pending_seed_unserve_hashes)
      .toEqual(['installed-old', 'installed-current']);
    expect(patches[1].dwebExact.pending_seed_unserve_hashes).toBeUndefined();
  });

  test('requires host restoration when a legacy prior share lacks stored size', async () => {
    const share = makeDwebShare({
      enabled: true, active: () => true, withDwebPublication, withIdentityMutation: makeLane(), withAppLifecycle,
      appRegistry: {
        get: async () => ({ name: 'App', entryFile: 'index.html', dweb: { hash: 'old', uri: 'peerd://old', local: true } }),
        update: async () => { throw new Error('disk'); },
      },
      prepareRuntime: async () => ({ ok: true }),
      sendMessage: async (message) => message.type === 'dweb/base-host/rollback-share'
        ? { ok: true, restored: false }
        : shareSuccess(message, { ok: true, uri: 'peerd://new', hash: 'new', slug: 'app', seq: 4 }),
    });

    expect(await share('app-1', undefined)).toMatchObject({
      ok: false, error: 'share-rollback-failed',
    });
  });

  test('retries one failed host rollback with the same transaction id', async () => {
    const rollbacks: any[] = [];
    const share = makeDwebShare({
      enabled: true, active: () => true, withDwebPublication,
      withIdentityMutation: makeLane(), withAppLifecycle,
      appRegistry: {
        get: async () => ({ name: 'App', entryFile: 'index.html', dweb: {} }),
        update: async () => { throw new Error('disk'); },
      },
      prepareRuntime: async () => ({ ok: true }),
      sendMessage: async (message) => {
        if (message.type !== 'dweb/base-host/rollback-share') {
          return shareSuccess(message, { ok: true, hash: 'new', slug: 'app' });
        }
        rollbacks.push(message);
        return rollbacks.length === 1 ? { ok: false, error: 'restore failed' } : { ok: true };
      },
    });
    expect(await share('app-1', undefined)).toMatchObject({
      ok: false, error: 'share-metadata-store-failed',
    });
    expect(new Set(rollbacks.map((message) => message.transactionId)).size).toBe(1);
  });

  test('records the uncertain new hash when rollback cannot finish', async () => {
    const patches: any[] = [];
    const share = makeDwebShare({
      enabled: true, active: () => true, withDwebPublication,
      withIdentityMutation: makeLane(), withAppLifecycle,
      appRegistry: {
        get: async () => ({ name: 'App', entryFile: 'index.html', dweb: { hash: 'old', local: true } }),
        update: async (_id, patch) => {
          patches.push(patch);
          if (patches.length === 1) throw new Error('disk');
          return { id: 'app-1', ...patch };
        },
      },
      prepareRuntime: async () => ({ ok: true }),
      sendMessage: async (message) => message.type === 'dweb/base-host/rollback-share'
        ? { ok: false, error: 'host busy' }
        : shareSuccess(message, { ok: true, hash: 'new', slug: 'app' }),
    });
    expect(await share('app-1', undefined)).toMatchObject({ ok: false, error: 'share-rollback-failed' });
    expect(patches[1]).toMatchObject({
      shared: true,
      dweb: { hash: 'old', local: true, pending_unserve_hashes: ['new'] },
    });
  });

  test('a master-off generation change after publication rolls the share back before metadata commit', async () => {
    let current = true;
    let updated = false;
    const messages: any[] = [];
    const share = makeDwebShare({
      enabled: true,
      active: () => current,
      withDwebPublication: (operation) => operation(() => current),
      withIdentityMutation: makeLane(),
      withAppLifecycle,
      appRegistry: {
        get: async () => ({ name: 'App', entryFile: 'index.html', dweb: {} }),
        update: async () => { updated = true; return { id: 'app-1' }; },
      },
      prepareRuntime: async () => ({ ok: true }),
      sendMessage: async (message) => {
        messages.push(message);
        if (message.type === 'dweb/base-host/share-app') {
          current = false;
          return shareSuccess(message, { ok: true, hash: 'new', slug: 'app' });
        }
        return { ok: true };
      },
    });
    expect(await share('app-1', undefined)).toEqual({ ok: false, error: 'dweb-disabled' });
    expect(updated).toBe(false);
    expect(messages.at(-1)).toMatchObject({ type: 'dweb/base-host/rollback-share' });
    expect(messages.at(-1).transactionId).toBe(messages[0].transactionId);
  });

  test('master-off retains the new hash when both rollback attempts fail', async () => {
    let current = true;
    const patches: any[] = [];
    const rollbacks: any[] = [];
    const share = makeDwebShare({
      enabled: true,
      active: () => current,
      withDwebPublication: (operation) => operation(() => current),
      withIdentityMutation: makeLane(),
      withAppLifecycle,
      appRegistry: {
        get: async () => ({
          name: 'App', entryFile: 'index.html',
          dweb: { hash: 'old', local: true, pending_unserve_hashes: ['older'] },
        }),
        update: async (_id, patch) => { patches.push(patch); return { id: 'app-1', ...patch }; },
      },
      prepareRuntime: async () => ({ ok: true }),
      sendMessage: async (message) => {
        if (message.type === 'dweb/base-host/share-app') {
          current = false;
          return shareSuccess(message, { ok: true, hash: 'new', slug: 'app' });
        }
        rollbacks.push(message);
        return { ok: false, error: 'host busy' };
      },
    });

    expect(await share('app-1', undefined)).toMatchObject({
      ok: false, error: 'share-rollback-failed',
    });
    expect(rollbacks).toHaveLength(2);
    expect(new Set(rollbacks.map((message) => message.transactionId)).size).toBe(1);
    expect(patches).toEqual([{
      shared: true,
      dweb: { hash: 'old', local: true, pending_unserve_hashes: ['older', 'new'] },
    }]);
  });
});

describe('version details on share', () => {
  const local = { publisher: 'did:key:local', dwapp_id: 'a'.repeat(64) };
  const source = { publisher: 'did:key:original', dwapp_id: 'b'.repeat(64), version_id: 'v1' };
  const fork = { publisher: 'did:key:fork', dwapp_id: 'c'.repeat(64) };
  const setup = (dweb: object) => {
    const messages: unknown[] = [];
    const patches: unknown[] = [];
    const share = makeDwebShare({
      enabled: true, active: () => true, withDwebPublication, withAppLifecycle,
      withIdentityMutation: makeLane(),
      appRegistry: {
        get: async () => ({ name: 'Notes', entryFile: 'index.html', dweb }),
        update: async (_id, patch) => { patches.push(patch); return patch; },
      },
      prepareRuntime: async () => ({ ok: true, did: local.publisher }),
      sendMessage: async (message) => {
        messages.push(message);
        if (message.type === 'dweb/base-host/commit-share') return { ok: true, committed: true };
        return shareSuccess(message, { ok: true, ...local, hash: 'v2', slug: 'notes', seq: 2 });
      },
    });
    return { share, messages, patches };
  };

  test('uses the saved origin, then a fork, then the installed app', async () => {
    for (const [dweb, expected] of [
      [{ ...local, local: true, based_on: source, forked_from: fork }, source],
      [{ ...source, forked_from: { ...fork, version_id: null } }, fork],
      [{ ...source, forked_from: { publisher: null }, slug: 'notes' }, source],
    ] as const) {
      const { share, messages, patches } = setup(dweb);
      const note = 'x'.repeat(280);
      expect(await share('a1', undefined, undefined, `  ${note}  `)).toMatchObject({ ok: true });
      expect(messages[0]).toMatchObject({ basedOn: expected, changes: note });
      expect(patches[0]).toMatchObject({ dweb: { ...local, based_on: expected, changes: note } });
    }
  });

  test('does not mark an update as a version of itself', async () => {
    for (const dweb of [local, { ...local, local: true, based_on: local }, { ...local, forked_from: local }]) {
      const { share, messages, patches } = setup(dweb);
      await share('a1', undefined);
      expect(messages[0]).not.toHaveProperty('basedOn');
      expect((patches[0] as { dweb: { based_on?: unknown } }).dweb.based_on).toBeUndefined();
    }
  });

  test('keeps the saved note when an update brings none', async () => {
    const { share, messages, patches } = setup({ ...local, local: true, based_on: source, changes: 'Bigger buttons' });
    expect(await share('a1', undefined)).toMatchObject({ ok: true });
    expect(messages[0]).toMatchObject({ changes: 'Bigger buttons' });
    expect(patches[0]).toMatchObject({ dweb: { changes: 'Bigger buttons' } });
  });

  test('refuses a long note before publication', async () => {
    const { share, messages, patches } = setup(source);
    expect(await share('a1', undefined, undefined, 'x'.repeat(281)))
      .toEqual({ ok: false, error: 'changes-too-long' });
    expect(messages).toEqual([]);
    expect(patches).toEqual([]);
  });
});
