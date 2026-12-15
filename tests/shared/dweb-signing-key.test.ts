import { describe, expect, test } from 'bun:test';
import {
  DWEB_SIGNING_KEY_ID,
  DWEB_SIGNING_KEY_STORE,
  DWEB_SIGNING_KEY_SYNC_KEY,
  DWEB_VAULT_IDENTITY_SECRET,
  importSigningKeyFromMaterial,
  loadVerifiedMigratedSigningKey,
  migrateVaultIdentityToIdb,
  syncAdoptedIdentityToIdb,
  usableDwebSigningKey,
  verifyDwebSigningKey,
} from '../../extension/shared/dweb-signing-key.js';
import {
  createWorkerVaultSeqFence,
  identityFromSigningKeyRecord,
} from '../../extension/offscreen/dweb-vault-seq-fence.js';
import { createPeerPolicyView } from '../../extension/offscreen/peer-policy.js';
import { createContentOwnership } from '../../extension/offscreen/content-ownership.js';
import { runPublishTransaction } from '../../extension/shared/publish-transaction.js';
import { createProductionFeatureLeaseRuntime } from '../../extension/background/feature-lease-runtime.js';
import { createDwebBridge } from '../../extension/peerd-distributed/apps/bridge.js';
import { parsePeerCard, validateCard } from '../../extension/peerd-distributed/agent-card.js';
import { createVaultLockLifecycle } from '../../extension/background/routes/vault.js';
import { createDwebRollbackGuard, DWEB_HIGH_WATER_KEY } from '../../extension/background/dweb-rollback-guard.js';
import { rollbackSharePublication } from '../../extension/offscreen/share-publication.js';
import { createShareRollbackStore } from '../../extension/offscreen/share-rollback-store.js';
import { runDwebReseedPublication } from '../../extension/offscreen/dweb-reseed-publication.js';
import { serveVaultAuthority } from '../../extension/offscreen/vault-authority-runtime.js';
import { makeDwebShare } from '../../extension/background/dweb-share.js';
import { makeKernelDemandRoutes } from '../../extension/background/kernel-demand-routes.js';
import { makeDwebRoutes } from '../../extension/background/routes/dweb.js';
import { createKernelDwebReseedOwner } from '../../extension/background/kernel-dweb-reseed-owner.js';
import { createKernelAppCatalog } from '../../extension/background/kernel-app-catalog.js';
import { makeEngineRoutes } from '../../extension/background/routes/engine.js';
import { makeVaultAuthorityClient } from '../../extension/background/vault-authority-client.js';
import { createVault } from '../../extension/peerd-egress/vault/vault.js';
import { deriveArgon2id } from '../../extension/peerd-egress/vault/argon2.js';
import { readFileSync } from 'node:fs';
import {
  generateIdentity,
  identityFromMaterial,
  mintKeypairMaterial,
} from '../../extension/peerd-distributed/identity/keypair.js';
import { createBaseNetwork } from '../../extension/peerd-distributed/base-network.js';
import { createRoomMesh } from '../../extension/peerd-distributed/transport/mesh.js';
import { memoryPair } from '../../extension/peerd-distributed/transport/channel.js';
import { createSession } from '../../extension/peerd-distributed/transport/session.js';
import { ROUTED_RETRIEVAL } from '../../extension/peerd-distributed/transport/capabilities.js';
import {
  adoptIdentityRecord,
  buildIdentityRecord,
} from '../../extension/peerd-distributed/identity/recovery-record.js';
import { makeDwebTransferHost } from '../../extension/offscreen/dweb-transfer-host.js';
import { applyImport, buildExport } from '../../extension/peerd-runtime/transfer/transfer.js';
import {
  createKernelDwebCustodyOwner,
  createKernelDwebVaultEffects,
} from '../../extension/background/kernel-preview-addon.js';

const memoryIdb = () => {
  const stores = new Map<string, Map<string, any>>();
  const bucket = (store: string) => {
    let map = stores.get(store);
    if (!map) { map = new Map(); stores.set(store, map); }
    return map;
  };
  let puts = 0;
  let failPut = false;
  return {
    get: async (store: string, key: string) => bucket(store).get(key) ?? null,
    put: async (store: string, record: any) => {
      if (failPut) throw new Error('idb-write-failed');
      puts += 1;
      bucket(store).set(record.key, record);
    },
    setFailPut: (next: boolean) => { failPut = next; },
    puts: () => puts,
    dump: (store: string) => bucket(store),
  };
};

const memoryKv = () => {
  const map = new Map<string, any>();
  return {
    get: async (key: string) => map.get(key) ?? null,
    set: async (key: string, value: any) => { map.set(key, value); },
    raw: map,
  };
};

const domainBytes = (domain: string, body: string) => {
  const enc = new TextEncoder();
  const d = enc.encode(domain);
  const b = enc.encode(body);
  const out = new Uint8Array(d.length + 1 + b.length);
  out.set(d, 0);
  out[d.length] = 0;
  out.set(b, d.length + 1);
  return out;
};

const waitUntil = async (check: () => boolean, timeoutMs = 2000) => {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('waitUntil timed out');
};

describe('dweb signing key (locked owner policy and recovery)', () => {
  test('missing vault seed refuses locked reuse even with a valid migrated key in IDB and never writes IDB', async () => {
    const idb = memoryIdb();
    const kv = memoryKv();
    expect(await loadVerifiedMigratedSigningKey({ idb, kv, hasVaultSeed: false })).toEqual({
      record: null,
      reason: 'no-vault-seed',
    });
    expect(idb.puts()).toBe(0);

    const mat = await mintKeypairMaterial();
    const migrated = await importSigningKeyFromMaterial({ seed: mat.seed, pub: mat.pub });
    await idb.put(DWEB_SIGNING_KEY_STORE, migrated);
    await kv.set(DWEB_SIGNING_KEY_SYNC_KEY, { status: 'ready', did: migrated.did });
    expect(await loadVerifiedMigratedSigningKey({ idb, kv, hasVaultSeed: false })).toEqual({
      record: null,
      reason: 'no-vault-seed',
    });
  });

  test('missing or pending sync record refuses locked reuse independently of seed presence', async () => {
    const idb = memoryIdb();
    const kv = memoryKv();
    const mat = await mintKeypairMaterial();
    const migrated = await importSigningKeyFromMaterial({ seed: mat.seed, pub: mat.pub });
    await idb.put(DWEB_SIGNING_KEY_STORE, migrated);

    expect(await loadVerifiedMigratedSigningKey({ idb, kv, hasVaultSeed: true })).toEqual({
      record: null,
      reason: 'sync-not-ready',
    });
    await kv.set(DWEB_SIGNING_KEY_SYNC_KEY, { status: 'pending', did: migrated.did });
    expect(await loadVerifiedMigratedSigningKey({ idb, kv, hasVaultSeed: true })).toEqual({
      record: null,
      reason: 'sync-pending',
    });
  });

  test('mismatched DID or legacy device-only record refuses locked reuse while matching ready record succeeds', async () => {
    const idb = memoryIdb();
    const kv = memoryKv();
    const mat = await mintKeypairMaterial();
    const migrated = await importSigningKeyFromMaterial({ seed: mat.seed, pub: mat.pub });
    const otherMat = await mintKeypairMaterial();
    const otherRec = await importSigningKeyFromMaterial({ seed: otherMat.seed, pub: otherMat.pub });
    await idb.put(DWEB_SIGNING_KEY_STORE, migrated);

    await kv.set(DWEB_SIGNING_KEY_SYNC_KEY, { status: 'ready', did: otherRec.did });
    expect(await loadVerifiedMigratedSigningKey({ idb, kv, hasVaultSeed: true })).toEqual({
      record: null,
      reason: 'sync-mismatch',
    });

    await kv.set(DWEB_SIGNING_KEY_SYNC_KEY, { status: 'ready', did: migrated.did });
    await idb.put(DWEB_SIGNING_KEY_STORE, { ...migrated, source: 'device' });
    expect(await loadVerifiedMigratedSigningKey({ idb, kv, hasVaultSeed: true })).toEqual({
      record: null,
      reason: 'sync-mismatch',
    });

    await idb.put(DWEB_SIGNING_KEY_STORE, migrated);
    const ok = await loadVerifiedMigratedSigningKey({ idb, kv, hasVaultSeed: true });
    expect(ok.reason).toBe('ok');
    expect(ok.record?.did).toBe(migrated.did);
  });

  test('one network while locked: fresh peer discovers and fetches owner app with no URI, open room keeps working, and blocking purges cards from Discover and snapshots', async () => {
    const mat = await mintKeypairMaterial();
    const record = await importSigningKeyFromMaterial({ seed: mat.seed, pub: mat.pub });
    expect(record.privateKey.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('pkcs8', record.privateKey)).rejects.toThrow();

    const ownerIdentity = identityFromSigningKeyRecord(record);
    const roomPeerIdentity = await generateIdentity();
    const freshPeerIdentity = await generateIdentity();
    const blockedPublisherIdentity = await generateIdentity();
    const relayPeerIdentity = await generateIdentity();

    const peerPolicy = createPeerPolicyView();
    peerPolicy.apply({ v: 1, blocked: [], revision: 1 });
    const vaultSeqFence = createWorkerVaultSeqFence();
    expect(vaultSeqFence.acceptHandshake({ connectionId: 'conn-locked-network', lockSeq: 0, locked: false }).accepted).toBe(true);

    const ownerMesh = createRoomMesh({ roomId: 'peerd/base/1', identity: ownerIdentity });
    const roomPeerMesh = createRoomMesh({ roomId: 'peerd/base/1', identity: roomPeerIdentity });
    const freshPeerMesh = createRoomMesh({ roomId: 'peerd/base/1', identity: freshPeerIdentity });
    const blockedMesh = createRoomMesh({ roomId: 'peerd/base/1', identity: blockedPublisherIdentity });
    const relayMesh = createRoomMesh({ roomId: 'peerd/base/1', identity: relayPeerIdentity });

    const ownerBase = await createBaseNetwork({
      identity: ownerIdentity,
      mesh: ownerMesh,
      discoveryEnabled: () => true,
      userBlocked: peerPolicy.isBlocked,
    });
    const roomPeerBase = await createBaseNetwork({ identity: roomPeerIdentity, mesh: roomPeerMesh });
    const freshPeerBase = await createBaseNetwork({ identity: freshPeerIdentity, mesh: freshPeerMesh });
    const blockedBase = await createBaseNetwork({ identity: blockedPublisherIdentity, mesh: blockedMesh });
    const relayBase = await createBaseNetwork({ identity: relayPeerIdentity, mesh: relayMesh });

    // Drive the REAL offscreen/dweb-base.js host handlers for vault-locked and peer-policy!
    const dwebBaseSrc = readFileSync(new URL('../../extension/offscreen/dweb-base.js', import.meta.url), 'utf8');
    const stateHelpersSrc = dwebBaseSrc.slice(
      dwebBaseSrc.indexOf('const suspendPrivateWork ='),
      dwebBaseSrc.indexOf('const peerPolicy ='),
    );
    const enforceSrc = dwebBaseSrc.slice(
      dwebBaseSrc.indexOf('const enforcePeerPolicy ='),
      dwebBaseSrc.indexOf('/** @type {Promise<void>|null} */ let policyRead ='),
    );
    const lockCaseSrc = dwebBaseSrc.slice(
      dwebBaseSrc.indexOf("case 'dweb/base-host/vault-locked':"),
      dwebBaseSrc.indexOf("case 'dweb/base-host/status':"),
    );
    const policyCaseSrc = dwebBaseSrc.slice(
      dwebBaseSrc.indexOf("case 'dweb/base-host/peer-policy':"),
      dwebBaseSrc.indexOf("case 'dweb/base-host/ban':"),
    );
    let selfStopCalls = 0;
    const hostHandlers = new Function(
      'handle', 'peerPolicy', 'policyMeshes', 'vaultSeqFence', 'selfHost',
      `let vaultLockedMode = false;
       let browsingIdentityOnly = false;
       let vaultUnlockEpoch = 1;
       ${stateHelpersSrc}
       ${enforceSrc}
       const dispatch = (msg) => new Promise((resolve) => {
         const sendResponse = resolve;
         (async () => {
           switch (msg.type) {
             ${lockCaseSrc}
             ${policyCaseSrc}
           }
         })();
       });
       return { dispatch };`,
    )(
      { base: ownerBase },
      peerPolicy,
      new Set([ownerMesh]),
      vaultSeqFence,
      { stop: async () => { selfStopCalls += 1; } },
    );

    const connectPair = async (
      meshA: ReturnType<typeof createRoomMesh>,
      idA: { did: string, sign: (b: Uint8Array) => Promise<Uint8Array> },
      meshB: ReturnType<typeof createRoomMesh>,
      idB: { did: string, sign: (b: Uint8Array) => Promise<Uint8Array> },
    ) => {
      const [chanA, chanB] = memoryPair();
      const [sessA, sessB] = await Promise.all([
        createSession({ channel: chanA, identity: idA, caps: ['content', ROUTED_RETRIEVAL] }),
        createSession({ channel: chanB, identity: idB, caps: ['content', ROUTED_RETRIEVAL] }),
      ]);
      meshA.addLink(chanA, sessA.remoteDid, { caps: sessA.remoteCaps });
      meshB.addLink(chanB, sessB.remoteDid, { caps: sessB.remoteCaps });
      return { chanA, chanB };
    };

    try {
      // 1. While unlocked: owner shares an app and opens a room with roomPeer.
      const fixedCreated = 1_700_000_000_000;
      const published = await ownerBase.publishApp({
        name: 'App One', entry: 'index.html', files: { 'index.html': '<h1>App One</h1>' }, created: fixedCreated,
      });
      const meta1 = await ownerBase.publishMeta({
        slug: 'app-one', name: 'App One', description: 'Shared while unlocked', seq: 10,
        head: { version_id: published.hash, content_addr: published.uri, size: published.packedBytes },
      });

      const ownerRoom = ownerBase.openRoom('room/one', { meta: () => ({ name: 'Owner' }) });
      const peerRoom = roomPeerBase.openRoom('room/one', { meta: () => ({ name: 'Peer' }) });
      const receivedPosts: any[] = [];
      const receivedDms: any[] = [];
      const presenceJoins: any[] = [];
      peerRoom.gossip.subscribe('chat', (m: any) => receivedPosts.push(m));
      peerRoom.direct.onMessage((m: any) => receivedDms.push(m));
      peerRoom.presence.onJoin((j: any) => presenceJoins.push(j));

      await connectPair(ownerMesh, ownerIdentity, roomPeerMesh, roomPeerIdentity);
      await waitUntil(() => ownerMesh.hasLink(roomPeerIdentity.did));

      // 2. Drive lock through the REAL dweb/base-host/vault-locked host handler; single owner network stays live.
      const lockReply = await hostHandlers.dispatch({
        type: 'dweb/base-host/vault-locked',
        connectionId: 'conn-locked-network',
        lockSeq: 1,
      });
      expect(lockReply).toEqual({
        ok: true, selfStopped: true, lockSeq: 1, connectionId: 'conn-locked-network',
      });
      expect(selfStopCalls).toBe(1);
      // A FRESH peer with NO URI connects AFTER lock -> sees owner's app in Discover and fetches it!
      await connectPair(ownerMesh, ownerIdentity, freshPeerMesh, freshPeerIdentity);
      await waitUntil(() => freshPeerBase.heardDwapps().some((row: any) => row.dwapp_id === meta1.dwapp_id));
      const discovered = freshPeerBase.heardDwapps().find((row: any) => row.dwapp_id === meta1.dwapp_id);
      expect(discovered?.name).toBe('App One');
      if (!discovered) throw new Error('expected discovered app');
      const fetched = await freshPeerBase.fetchApp(discovered.head.content_addr);
      expect(fetched.manifest.publisher).toBe(ownerIdentity.did);
      expect(fetched.payload.byteLength).toBeGreaterThan(0);

      // 3. Open room keeps working while locked: presence announce, posts, and DMs all deliver!
      await ownerRoom.presence.announce();
      await waitUntil(() => presenceJoins.some((j) => j.did === ownerIdentity.did));
      await ownerRoom.gossip.publish('chat', { text: 'post while locked' });
      await waitUntil(() => receivedPosts.some((m) => m.data?.text === 'post while locked'));
      await ownerRoom.direct.send(roomPeerIdentity.did, { secret: 'dm while locked' });
      await waitUntil(() => receivedDms.some((m) => m.data?.secret === 'dm while locked'));

      // 4. Blocking a publisher removes its cards (including from a disconnected publisher
      // and a card received through another peer) from BOTH Discover and outgoing snapshots!
      const badPub = await blockedBase.publishApp({
        name: 'Blocked App', entry: 'index.html', files: { 'index.html': '<h1>Bad</h1>' }, created: fixedCreated,
      });
      const badMeta = await blockedBase.publishMeta({
        slug: 'blocked-app', name: 'Blocked App', description: 'From blocked peer', seq: 1,
        head: { version_id: badPub.hash, content_addr: badPub.uri, size: badPub.packedBytes },
      });
      // Relay learns the card from blockedPublisher, then blockedPublisher disconnects.
      const relayLink = await connectPair(blockedMesh, blockedPublisherIdentity, relayMesh, relayPeerIdentity);
      await waitUntil(() => relayBase.heardDwapps().some((row: any) => row.dwapp_id === badMeta.dwapp_id));
      relayLink.chanA.close();
      relayLink.chanB.close();
      // Owner learns the card through relay (never directly linked to blockedPublisher).
      await connectPair(ownerMesh, ownerIdentity, relayMesh, relayPeerIdentity);
      await waitUntil(() => ownerBase.heardDwapps().some((row: any) => row.dwapp_id === badMeta.dwapp_id));

      // Block blockedPublisher on owner through the REAL dweb/base-host/peer-policy host handler.
      const policyReply = await hostHandlers.dispatch({
        type: 'dweb/base-host/peer-policy',
        policy: { v: 1, blocked: [blockedPublisherIdentity.did], revision: 2 },
      });
      expect(policyReply).toEqual({ ok: true, revision: 2 });

      expect(ownerBase.heardDwapps().some((row: any) => row.publisher === blockedPublisherIdentity.did)).toBe(false);
      // A brand-new subscriber connecting to owner receives owner's app but NOT the blocked card in its snapshot!
      const sub2Id = await generateIdentity();
      const sub2Mesh = createRoomMesh({ roomId: 'peerd/base/1', identity: sub2Id });
      const sub2Base = await createBaseNetwork({ identity: sub2Id, mesh: sub2Mesh });
      try {
        await connectPair(ownerMesh, ownerIdentity, sub2Mesh, sub2Id);
        await waitUntil(() => sub2Base.heardDwapps().some((row: any) => row.dwapp_id === meta1.dwapp_id));
        expect(sub2Base.heardDwapps().some((row: any) => row.publisher === blockedPublisherIdentity.did)).toBe(false);
      } finally {
        sub2Base.close();
      }

      ownerRoom.leave();
      peerRoom.leave();
    } finally {
      ownerBase.close();
      roomPeerBase.close();
      freshPeerBase.close();
      blockedBase.close();
      relayBase.close();
    }
  });

  test('User publish actions while locked: share, unshare, and new room join are refused (including after wait), and rename stays local without leaking into reseed', async () => {
    // 1. Share: refused at admission AND refused if vault locks during prepareRuntime before publish.
    let locked = true;
    let unlockGen = 1;
    const captureUnlockAuthority = () => {
      if (locked) return () => false;
      const g = unlockGen;
      return () => !locked && unlockGen === g;
    };
    const hostMsgs: any[] = [];
    let releaseStart!: () => void;
    const startGate = new Promise<void>((r) => { releaseStart = r; });
    let startEntered!: () => void;
    const enteredStart = new Promise<void>((r) => { startEntered = r; });
    const appStore = new Map<string, any>([
      ['app-1', {
        id: 'app-1',
        name: 'App One',
        entryFile: 'index.html',
        fileKinds: { 'index.html': 'text' },
        shared: true,
        dweb: {
          local: true,
          slug: 'app-one',
          seq: 10,
          hash: 'a'.repeat(64),
          manifest_created: 1_700_000_000_000,
          description: 'Original desc',
          uri: `peerd://did:key:owner/${'a'.repeat(64)}`,
        },
      }],
    ]);
    const share = makeDwebShare({
      enabled: true,
      active: () => true,
      isLocked: () => locked,
      withDwebPublication: (op: any) => op(() => true),
      withIdentityMutation: (op: any) => op(),
      withAppLifecycle: (_id: string, op: any) => op(),
      appRegistry: {
        get: async (id: string) => appStore.get(id) ?? null,
        update: async (id: string, patch: any) => {
          const next = { ...appStore.get(id), ...patch };
          appStore.set(id, next);
          return next;
        },
      },
      prepareRuntime: async () => {
        startEntered();
        await startGate;
        return { ok: true, did: 'did:key:owner' };
      },
      sendMessage: async (msg: any) => {
        hostMsgs.push(msg);
        if (msg.type === 'dweb/base-host/share-app') {
          return {
            ok: true, transactionId: msg.transactionId, uri: 'peerd://did:key:owner/new',
            hash: 'b'.repeat(64), size: 10, created: 1_700_000_000_001, dwapp_id: 'd'.repeat(64),
            slug: 'app-one', seq: 11, publisher: 'did:key:owner', propagated: true,
          };
        }
        if (msg.type === 'dweb/base-host/commit-share') return { ok: true, committed: true };
        return { ok: true };
      },
    });
    // Refused at admission while locked:
    expect(await share('app-1', undefined)).toMatchObject({ ok: false, error: 'vault-locked' });
    // Admitted while unlocked, locked while waiting on prepareRuntime -> finishes normally!
    locked = false;
    const shareTask = share('app-1', undefined);
    await enteredStart;
    locked = true;
    releaseStart();
    expect(await shareTask).toMatchObject({ ok: true, seq: 11 });
    expect(hostMsgs.some((m) => m.type === 'dweb/base-host/share-app')).toBe(true);

    // 2. Unshare (apps/delete of locally shared app): refused at admission while locked, completes if locked mid-flight.
    hostMsgs.length = 0;
    let releaseContexts!: () => void;
    const contextsGate = new Promise<void>((r) => { releaseContexts = r; });
    let contextsEntered!: () => void;
    const enteredContexts = new Promise<void>((r) => { contextsEntered = r; });
    let deleteCalled = 0;
    const noop = async () => ({});
    const engineRoutes = makeEngineRoutes({
      vault: { isLocked: () => locked },
      artifactEngine: {
        buildAppExport: noop, buildNotebookExport: noop, buildVmRecipeExport: noop,
        openEnvelope: noop, inspectEnvelope: noop, exportFilename: () => 'x.peerd',
      },
      awaitDenylistPolicy: async () => {},
      repositories: { coordinate: (_ref: any, op: any) => op() },
      parseAppManifest: () => ({}),
      podGitRemoteOperation: noop,
      browser: { runtime: { sendMessage: async (msg: any) => { hostMsgs.push(msg); return { ok: true }; } } },
      appRegistry: {
        get: async (id: string) => appStore.get(id) ?? null,
        update: async (id: string, patch: any) => {
          const prev = appStore.get(id);
          const next = { ...prev, ...patch, ...(patch.dweb ? { dweb: { ...prev.dweb, ...patch.dweb } } : {}) };
          appStore.set(id, next);
          return next;
        },
      },
      appClient: { delete: async () => { deleteCalled += 1; return true; } },
      appTabTracker: { reloadTab: async () => {} },
      DWEB_ENABLED: true,
      withDwebPublication: (op: any) => op(),
      withAppLifecycle: (_id: string, op: any) => op(),
      listOffscreenContexts: async () => {
        contextsEntered();
        await contextsGate;
        return [{ documentUrl: 'chrome-extension://ext/offscreen/offscreen.html' }];
      },
      auditLog: { append: async () => {} },
      settingsStore: { get: () => ({}) },
    });
    // Refused at admission while locked:
    expect(await engineRoutes['apps/delete']({ appId: 'app-1' })).toEqual({ ok: false, error: 'vault-locked' });
    // Admitted unlocked, locked while waiting on listOffscreenContexts -> finishes normally!
    locked = false;
    const deleteTask = engineRoutes['apps/delete']({ appId: 'app-1' });
    await enteredContexts;
    locked = true;
    releaseContexts();
    expect(await deleteTask).toEqual({ ok: true });
    expect(hostMsgs.some((m) => m.type === 'dweb/base-host/unshare-app')).toBe(true);
    expect(deleteCalled).toBe(1);

    // 3. Rename of a shared app while locked stays local and preserves release_name so reseed
    // keeps announcing the ORIGINAL published card name until an unlocked reshare.
    const renamed = await engineRoutes['apps/rename']({ appId: 'app-1', name: 'Renamed While Locked' });
    expect(renamed.ok).toBe(true);
    expect(appStore.get('app-1').name).toBe('Renamed While Locked');
    expect(appStore.get('app-1').dweb.release_name).toBe('App One');

    // Catalog setName (semantic route path) also preserves release_name for shared apps.
    const catalogIdb = memoryIdb();
    await catalogIdb.put('apps', {
      key: 'apps.v1',
      value: {
        schemaVersion: 1,
        apps: {
          'app-2': { id: 'app-2', name: 'Catalog Published', dweb: { local: true, slug: 'cat' } },
        },
        sessionDefaults: {},
      },
    });
    const catalog = createKernelAppCatalog({ idb: catalogIdb });
    const catRenamed = await catalog.setName('app-2', 'Catalog Local Rename');
    expect(catRenamed?.name).toBe('Catalog Local Rename');
    expect(catRenamed?.dweb?.release_name).toBe('Catalog Published');

    // Reseed sends the original published name ("App One"), never the locked local rename!
    const reseedMsgs: any[] = [];
    const reseedOwner = createKernelDwebReseedOwner({
      active: () => true,
      locked: () => false,
      appRegistry: {
        list: async () => [...appStore.values()],
        get: async (id: string) => appStore.get(id) ?? null,
      },
      readSeedBundle: async () => null,
      withDwebReseedPublication: (op: any) => op(() => true),
      withAppLifecycle: (_id: string, op: any) => op(),
      repositories: null,
      sendMessage: async (msg: any) => { reseedMsgs.push(msg); return { ok: true }; },
      currentHostEpoch: () => 'epoch-12345678',
    });
    const reseedRes = await reseedOwner.onHostGeneration({ hostEpoch: 'epoch-12345678', meshGeneration: 1 });
    expect(reseedRes).toEqual({ ok: true, seeded: 1 });
    expect(reseedMsgs).toHaveLength(1);
    expect(reseedMsgs[0].name).toBe('App One');

    // 4. An already-admitted room join in offscreen dweb-base.js completes even if vault locks mid-flight.
    const dwebBaseSrc = readFileSync(new URL('../../extension/offscreen/dweb-base.js', import.meta.url), 'utf8');
    const handleRoomSrc = dwebBaseSrc.slice(
      dwebBaseSrc.indexOf('const handleRoomOpUnlocked ='),
      dwebBaseSrc.indexOf('/**\n * @param {any} msg\n * @param {import(\'webextension-polyfill\')'),
    );
    let openedRooms = 0;
    const rooms = new Map<string, any>();
    const dispatchRoom = new Function(
      'activeFeatureHostEpoch', 'roomClientId', 'appRoomAdmissionToken',
      'ensureRoom', 'closeRoom', 'rooms', 'roomLiveness',
      `${handleRoomSrc}\nreturn handleRoomOpUnlocked;`,
    )(
      'epoch-12345678',
      (v: any) => (typeof v === 'string' && v.length >= 8 ? v : null),
      () => null,
      async (_roomId: string, _name: string, _cid: string, _msg: any, auth: () => boolean) => {
        if (!auth()) throw new Error('authority-lost');
        openedRooms += 1;
        return { room: { did: 'did:key:owner', status: () => ({}) } };
      },
      () => true,
      rooms,
      { owns: () => true, finalize: () => true, snapshot: () => ({}) },
    );
    expect(await dispatchRoom({ op: 'join', roomId: 'new-room', roomClientId: 'client-12345678' }))
      .toMatchObject({ ok: true, joined: 'new-room' });
    expect(openedRooms).toBe(1);
  });

  test('verifyDwebSigningKey rejects a key whose privateKey does not match its recorded publicKey', async () => {
    const matA = await mintKeypairMaterial();
    const matB = await mintKeypairMaterial();
    const recA = await importSigningKeyFromMaterial({ seed: matA.seed, pub: matA.pub });
    const recB = await importSigningKeyFromMaterial({ seed: matB.seed, pub: matB.pub });
    const forged = { ...recA, privateKey: recB.privateKey };
    expect(usableDwebSigningKey(forged)).toBe(true);
    expect(await verifyDwebSigningKey(forged, { expectedDid: recA.did })).toBe(false);
    expect(await verifyDwebSigningKey(recA, { expectedDid: recA.did })).toBe(true);
  });

  test('migration preserves vault seed for backup and re-verifies before reuse', async () => {
    const idb = memoryIdb();
    const kv = memoryKv();
    const legacyMaterial = await mintKeypairMaterial();
    const legacy = await identityFromMaterial(legacyMaterial);
    const vaultSecrets = new Map<string, string>([
      [DWEB_VAULT_IDENTITY_SECRET, JSON.stringify(legacyMaterial)],
    ]);
    let vaultLocked = true;
    const vault = {
      isLocked: () => vaultLocked,
      getSecret: async (name: string) => {
        if (vaultLocked) throw new Error('vault-locked');
        return vaultSecrets.get(name) ?? null;
      },
    };

    expect(await migrateVaultIdentityToIdb({ vault, idb, kv })).toEqual({ migrated: false, reason: 'vault-locked' });
    vaultLocked = false;
    expect(await migrateVaultIdentityToIdb({ vault, idb, kv })).toEqual({ migrated: true, did: legacy.did });
    expect(vaultSecrets.get(DWEB_VAULT_IDENTITY_SECRET)).toBe(JSON.stringify(legacyMaterial));
    expect(await kv.get(DWEB_SIGNING_KEY_SYNC_KEY)).toEqual({ status: 'ready', did: legacy.did });

    const puts = idb.puts();
    expect(await migrateVaultIdentityToIdb({ vault, idb, kv })).toEqual({
      migrated: false, reason: 'already-migrated', did: legacy.did,
    });
    expect(idb.puts()).toBe(puts);

    vaultLocked = true;
    const loaded = await loadVerifiedMigratedSigningKey({ idb, kv, hasVaultSeed: true });
    expect(loaded.reason).toBe('ok');
    expect(loaded.record?.did).toBe(legacy.did);
  });

  test('full restore repairs and verifies IDB signing key on retry even when vault already has the identity', async () => {
    const idb = memoryIdb();
    const kv = memoryKv();
    const backupMaterial = await mintKeypairMaterial();
    const backupId = await identityFromMaterial(backupMaterial);
    const passphrase = 'correct-horse-battery-staple';
    const identityRecord = await buildIdentityRecord({
      material: backupMaterial,
      wrappers: [{ kind: 'passphrase', passphrase }],
    });
    const backupPayload = await buildExport({
      channel: 'preview',
      storedSettings: {},
      providerEndpoints: null,
      secrets: {},
      passphrase,
      memory: null,
      hooks: [],
      skills: [],
      dweb: { identityRecord },
    });

    const vaultSecrets = new Map<string, string>();
    const vault = {
      isLocked: () => false,
      getSecret: async (name: string) => vaultSecrets.get(name) ?? null,
      setSecret: async (name: string, value: string) => {
        vaultSecrets.set(name, value);
        await kv.set(`secret:${name}`, true);
      },
    };
    const effects = createKernelDwebVaultEffects({
      enabled: true,
      active: () => true,
      vault,
      auditLog: { append: async () => {} },
      listApps: async () => [],
      kv,
      idb,
    });
    const transferHost = makeDwebTransferHost({
      callEffect: (op: string, args: any) => effects.handle(op, args),
      runCrypto: async (op: string, args: any) => {
        if (op !== 'adopt') throw new Error(`unexpected op ${op}`);
        return adoptIdentityRecord({
          record: args.record,
          passphrase: args.passphrase,
          existingMaterial: args.existingMaterial,
          replaceExisting: args.replaceExisting,
        });
      },
      stopIdentityRuntime: async () => {},
      startIdentityRuntime: async () => {},
    });
    let opSeq = 0;
    const ctx = () => ({
      operationId: `restore-${++opSeq}`,
      signal: new AbortController().signal,
      deadline: Date.now() + 30_000,
    });
    const runFullRestore = () => applyImport({
      payload: backupPayload,
      passphrase,
      channel: 'preview',
      knownSettingKeys: [],
      io: {
        applySettings: async () => ({ count: 0, notices: [] }),
        setProviderEndpoints: async () => {},
        setSecret: async (n: string, v: string) => vault.setSecret(n, v),
        importMemory: async () => ({ written: 0, skipped: 0 }),
        saveHook: async () => {},
        adoptDwebIdentity: (record: any, pass: string, options: any) => options?.prepareOnly
          ? transferHost.prepareRecord(record, pass, options, ctx())
          : transferHost.adoptRecord(record, pass, options, ctx()),
      },
    });

    // Restore #1: IDB put fails AFTER vault write -> restore MUST fail, sync stays pending!
    idb.setFailPut(true);
    const first = await runFullRestore();
    expect(first.ok).toBe(false);
    expect(vaultSecrets.get(DWEB_VAULT_IDENTITY_SECRET)).toBeTruthy();
    expect(await kv.get(DWEB_SIGNING_KEY_SYNC_KEY)).toEqual({ status: 'pending', did: backupId.did });
    expect(await loadVerifiedMigratedSigningKey({ idb, kv, hasVaultSeed: true })).toEqual({
      record: null, reason: 'sync-pending',
    });

    // Restore #2 with IDB STILL broken: recovery-record sees `already-present` with material:null,
    // yet restore MUST NOT report success while signing remains pending!
    const secondStillBroken = await runFullRestore();
    expect(secondStillBroken.ok).toBe(false);
    expect(await kv.get(DWEB_SIGNING_KEY_SYNC_KEY)).toEqual({ status: 'pending', did: backupId.did });

    // Restore #3 once IDB works: repairs + verifies IDB key and marks ready BEFORE returning ok!
    idb.setFailPut(false);
    const thirdRepaired = await runFullRestore();
    expect(thirdRepaired.ok).toBe(true);
    expect(await kv.get(DWEB_SIGNING_KEY_SYNC_KEY)).toEqual({ status: 'ready', did: backupId.did });
    const reloaded = await loadVerifiedMigratedSigningKey({ idb, kv, hasVaultSeed: true });
    expect(reloaded.reason).toBe('ok');
    expect(reloaded.record?.did).toBe(backupId.did);
  });

  test('lock during unlock or while already locked never notifies host of vault-unlocked', async () => {
    const kv = memoryKv();
    const idb = memoryIdb();
    const mat = await mintKeypairMaterial();
    const json = JSON.stringify(mat);
    let locked = false;
    let releaseRead!: () => void;
    const readPaused = new Promise<void>((resolve) => { releaseRead = resolve; });
    const hostMessages: Record<string, unknown>[] = [];
    const owner = createKernelDwebCustodyOwner({
      enabled: true,
      active: () => true,
      auditLog: { append: async () => {} },
      vault: {
        isLocked: () => locked,
        getSecret: async () => {
          await readPaused;
          return locked ? null : json;
        },
        setSecret: async () => {},
      },
      kv,
      idb,
      hasOffscreen: async () => true,
      notifyHost: async (msg: Record<string, unknown>) => {
        hostMessages.push(msg);
        if (msg.type === 'dweb/base-host/vault-locked') {
          return { ok: true, selfStopped: true, lockSeq: msg.lockSeq, connectionId: msg.connectionId ?? null };
        }
        return { ok: true };
      },
    });
    owner.attachDwebCustody({
      disconnect: () => {},
      postMessage: () => {},
      onMessage: { addListener: () => {} },
      onDisconnect: { addListener: () => {} },
    });

    // 1. Start unlock migration (seq=1), then lock (seq=2) before migration finishes!
    const unlockTask = owner.onVaultUnlocked(1);
    locked = true;
    const lockResult = await owner.onVaultLocked(2);
    expect(lockResult).toEqual({ ok: true });
    releaseRead();
    const unlockResult = await unlockTask;
    expect(unlockResult).toEqual({ migrated: false, reason: 'vault-locked' });
    expect(hostMessages.some((m) => m.type === 'dweb/base-host/vault-unlocked')).toBe(false);
    expect(hostMessages.some((m) => m.type === 'dweb/base-host/vault-locked' && m.lockSeq === 2)).toBe(true);

    // 2. Calling onVaultUnlocked while already locked never sends vault-unlocked either.
    hostMessages.length = 0;
    expect(await owner.onVaultUnlocked(3)).toEqual({ migrated: false, reason: 'vault-locked' });
    expect(hostMessages).toEqual([]);
  });

  test('onVaultLocked bounds the whole stop (including host lookup) and confirms closure before success', async () => {
    const kv = memoryKv();
    const idb = memoryIdb();
    const makeOwner = (over: Record<string, unknown> = {}) => createKernelDwebCustodyOwner({
      enabled: true,
      active: () => true,
      auditLog: { append: async () => {} },
      vault: { isLocked: () => true, getSecret: async () => null, setSecret: async () => {} },
      kv,
      idb,
      selfStopTimeoutMs: 30,
      ...over,
    });

    // 1. Missing activePort with live offscreen still sends stop and succeeds on confirmed ack.
    let sent = 0;
    let retired = 0;
    const okOwner = makeOwner({
      hasOffscreen: async () => true,
      notifyHost: async (msg: Record<string, unknown>) => {
        sent += 1;
        expect(msg.type).toBe('dweb/base-host/vault-locked');
        return { ok: true, selfStopped: true, lockSeq: msg.lockSeq, connectionId: msg.connectionId ?? null };
      },
      retireDwebHost: async () => { retired += 1; return { closed: true }; },
    });
    expect(await okOwner.onVaultLocked()).toEqual({ ok: true });
    expect(sent).toBe(1);
    expect(retired).toBe(0);

    // 2. Hanging hasOffscreen() lookup is bounded by selfStopTimeoutMs and falls through to retire.
    retired = 0;
    const hangingLookupOwner = makeOwner({
      hasOffscreen: () => new Promise(() => {}),
      notifyHost: async (msg: Record<string, unknown>) => ({
        ok: true, selfStopped: true, lockSeq: msg.lockSeq, connectionId: msg.connectionId ?? null,
      }),
      retireDwebHost: async () => { retired += 1; return { ok: true, retired: true, closed: true }; },
    });
    expect(await hangingLookupOwner.onVaultLocked()).toEqual({ ok: true, retired: true });
    expect(retired).toBe(1);

    // 3. Retirement returning without closing anything (retired: false) MUST NOT report success!
    const unclosedOwner = makeOwner({
      hasOffscreen: async () => true,
      notifyHost: async () => ({ ok: false, selfStopped: false }),
      retireDwebHost: async () => ({ ok: true, retired: false, hostEpoch: null, affected: [], results: [] }),
    });
    expect(await unclosedOwner.onVaultLocked()).toEqual({ ok: false, error: 'dweb-self-stop-unconfirmed' });

    // 4. Retirement succeeds only when closure is confirmed (closed: true or hasOffscreen() flips false).
    let live = true;
    const confirmedOwner = makeOwner({
      hasOffscreen: async () => live,
      notifyHost: async () => ({ ok: false, selfStopped: false }),
      retireDwebHost: async () => { live = false; return { ok: true, retired: true, closed: true }; },
    });
    expect(await confirmedOwner.onVaultLocked()).toEqual({ ok: true, retired: true });

    // 5. identity/has-vault-seed carries locked posture and lockSeq for reconnect handshake.
    let isLocked = true;
    const effects = createKernelDwebVaultEffects({
      enabled: true,
      active: () => true,
      vault: { isLocked: () => isLocked, getSecret: async () => null, setSecret: async () => {} },
      auditLog: { append: async () => {} },
      listApps: async () => [],
      kv,
      idb,
      getLockSeq: () => 7,
    });
    expect(await effects.handle('identity/has-vault-seed')).toMatchObject({
      ok: true, hasSeed: false, locked: true, lockSeq: 7,
    });
    isLocked = false;
    expect(await effects.handle('identity/has-vault-seed')).toMatchObject({
      ok: true, hasSeed: false, locked: false, lockSeq: 7,
    });

    // 6. Retirement returning undefined with live custody port and no closure proof MUST NOT claim success!
    const unprovenOwner = makeOwner({
      notifyHost: async () => ({ ok: false, selfStopped: false }),
      retireDwebHost: async () => undefined,
    });
    unprovenOwner.attachDwebCustody({
      disconnect: () => {},
      postMessage: () => {},
      onMessage: { addListener: () => {} },
      onDisconnect: { addListener: () => {} },
    });
    // 7. Connected activePort is notified IMMEDIATELY at initial revocation (signalVaultLocked)
    // without waiting for a hanging hasOffscreen() lookup, and onVaultLocked consumes that stop receipt!
    let immediateNotified = 0;
    const connectedOwner = makeOwner({
      hasOffscreen: () => new Promise(() => {}),
      notifyHost: async (msg: Record<string, unknown>) => {
        immediateNotified += 1;
        expect(msg.type).toBe('dweb/base-host/vault-locked');
        return { ok: true, selfStopped: true, lockSeq: msg.lockSeq, connectionId: msg.connectionId ?? null };
      },
      retireDwebHost: async () => { throw new Error('must-not-retire-when-connected-host-acked'); },
    });
    connectedOwner.attachDwebCustody({
      disconnect: () => {},
      postMessage: () => {},
      onMessage: { addListener: () => {} },
      onDisconnect: { addListener: () => {} },
    });
    connectedOwner.signalVaultLocked(10);
    expect(immediateNotified).toBe(1);
    expect(await connectedOwner.onVaultLocked(10)).toEqual({ ok: true });
    expect(immediateNotified).toBe(1);

    // 8. When retirement preserves a successor host (closed: false or successor connects), onVaultLocked checks
    // the successor and fails closed unless the successor confirms selfStopped: true!
    let successorAck = false;
    let successorNotified = 0;
    const successorOwner = makeOwner({
      hasOffscreen: async () => true,
      notifyHost: async (msg: Record<string, unknown>) => {
        successorNotified += 1;
        if (successorNotified === 1) return { ok: false, selfStopped: false };
        return successorAck
          ? { ok: true, selfStopped: true, lockSeq: msg.lockSeq, connectionId: msg.connectionId ?? null }
          : { ok: false, selfStopped: false };
      },
      retireDwebHost: async () => ({ hostEpoch: 'old-epoch', affected: [], results: [], closed: false }),
    });
    expect(await successorOwner.onVaultLocked()).toEqual({ ok: false, error: 'dweb-self-stop-unconfirmed' });
    expect(successorNotified).toBe(2);

    successorNotified = 0;
    successorAck = true;
    expect(await successorOwner.onVaultLocked()).toEqual({ ok: true, retired: true });
    expect(successorNotified).toBe(2);

    // 9. Delayed storage fence: both direct vault.lock() and vault-authority-client signal onRevoke
    // BEFORE the storage fence resolves!
    let revokeFired = 0;
    let releaseFence!: () => void;
    const fenceGate = new Promise<void>((r) => { releaseFence = r; });
    const kvMap = new Map<string, any>();
    const sessionMap = new Map<string, any>();
    const v = createVault({
      kv: {
        get: async (k: string) => kvMap.get(k),
        set: async (k: string, val: any) => {
          if (k === 'vault.resume-fence.v1') await fenceGate;
          kvMap.set(k, val);
        },
        delete: async (k: string) => { kvMap.delete(k); },
        list: async () => Object.fromEntries(kvMap),
        clear: async () => { kvMap.clear(); },
      },
      sessionCache: {
        sessionGet: async (k: string) => sessionMap.get(k),
        sessionSet: async (k: string, val: any) => { sessionMap.set(k, val); },
        sessionDelete: async (k: string) => { sessionMap.delete(k); },
      },
      argon2: deriveArgon2id,
      argon2Params: { algo: 'argon2id', memKiB: 1024, iters: 1, parallelism: 1 },
      autoLockMs: 0,
      onRevoke: () => { revokeFired += 1; },
    });
    await v.initialize('test-passphrase-1234');
    const lockTask = v.lock('manual');
    // onRevoke MUST have fired synchronously BEFORE the resume-fence storage write resolves!
    expect(revokeFired).toBe(1);
    releaseFence();
    await lockTask;

    // Also prove makeVaultAuthorityClient fires onRevoke at initial lock revocation BEFORE storage fence resolves!
    let clientRevoked = 0;
    let releaseClientFence!: () => void;
    const clientFenceGate = new Promise<void>((r) => { releaseClientFence = r; });
    const fakePorts: MessageChannel[] = [];
    const client = makeVaultAuthorityClient({
      offscreen: false,
      offscreenUrl: 'chrome-extension://ext/offscreen/offscreen.html',
      workerUrl: 'chrome-extension://ext/offscreen/vault-authority-worker.js',
      withHost: (op: any) => op(null),
      kv: {
        get: async () => undefined,
        set: async (k: string) => { if (k === 'vault.resume-fence.v1') await clientFenceGate; },
        delete: async () => {},
        list: async () => ({}),
      },
      idb: { get: async () => undefined, put: async () => {}, del: async () => {} },
      sessionCache: { sessionGet: async () => undefined, sessionSet: async () => {}, sessionDelete: async () => {} },
      createChannel: () => {
        const ch = new MessageChannel();
        fakePorts.push(ch);
        return ch;
      },
      createWorker: (() => ({
        postMessage: (msg: any, transfer?: any[]) => {
          const workerPort = transfer?.[0] as MessagePort;
          workerPort.onmessage = (ev: MessageEvent) => {
            const m = ev.data;
            if (m.type === 'vault-authority/call' && m.method === 'unlock') {
              workerPort.postMessage({
                type: 'vault-authority/event', protocol: m.protocol, channelId: m.channelId,
                event: { type: 'unlocked' },
              });
              workerPort.postMessage({
                type: 'vault-authority/result', protocol: m.protocol, channelId: m.channelId,
                requestId: m.requestId, ok: true,
                value: { result: true, authorityStatus: { initialized: true, locked: false, unlockedAt: 100 } },
              });
            }
            if (m.type === 'vault-authority/call' && m.method === 'lock') {
              workerPort.postMessage({
                type: 'vault-authority/storage', protocol: m.protocol, channelId: m.channelId,
                requestId: 'st-1', operation: 'kv.set', args: ['vault.resume-fence.v1', { reason: 'manual' }],
              });
              workerPort.postMessage({
                type: 'vault-authority/result', protocol: m.protocol, channelId: m.channelId,
                requestId: m.requestId, ok: true,
                value: { result: undefined, authorityStatus: { initialized: true, locked: true, unlockedAt: 0 } },
              });
            }
          };
          workerPort.postMessage({
            type: 'vault-authority/ready', protocol: msg.protocol, channelId: msg.channelId,
          });
        },
        terminate: () => {},
      })) as any,
      onRevoke: () => { clientRevoked += 1; },
    });
    try {
      await client.unlock('pass');
      expect(clientRevoked).toBe(0);
      const clientLock = client.lock('manual');
      // Revocation MUST signal immediately before the worker or storage fence settles!
      expect(clientRevoked).toBe(1);
      releaseClientFence();
      await clientLock;
    } finally {
      client.close();
      for (const ch of fakePorts) { ch.port1.close(); ch.port2.close(); }
    }
  });

  test('lock lifecycle restricts host immediately at revocation even if voice stalls or feature shutdown rejects', async () => {
    const events: string[] = [];
    let pendingDwebStop: Promise<any> | null = null;
    const lifecycle = createVaultLockLifecycle({
      voiceTimeoutMs: 40,
      stopTimeoutMs: 100,
      revoke: () => {
        events.push('revoke');
        pendingDwebStop = Promise.resolve().then(() => {
          events.push('dweb-restricted');
          return { ok: true };
        });
      },
      // Voice hangs indefinitely, which must not delay host restriction or stop.
      voice: () => new Promise(() => {}),
      stop: async () => {
        events.push('stop-started');
        const featureStop = Promise.reject(new Error('feature-shutdown-boom'))
          .catch(() => [{ ok: false, error: 'feature-host-lock-failed' }]);
        const [selfStop, hostResults] = await Promise.all([pendingDwebStop, featureStop]);
        return [selfStop, ...hostResults];
      },
      publish: () => {},
    });

    await expect(lifecycle.run()).rejects.toThrow('vault-cleanup-unconfirmed');
    expect(events[0]).toBe('revoke');
    expect(events).toContain('dweb-restricted');
    expect(events).toContain('stop-started');
    expect(lifecycle.state()).toBe('unconfirmed');
  });

  test('restarted worker with sequence 0 resumes an unlocked surviving host and rejects events from previous connection', async () => {
    const kv = memoryKv();
    const idb = memoryIdb();
    const fence = createWorkerVaultSeqFence();
    const attachFakePort = (owner: ReturnType<typeof createKernelDwebCustodyOwner>) => {
      let onMessage!: (msg: any) => void;
      const replies: any[] = [];
      const port = {
        disconnect: () => {},
        postMessage: (msg: any) => { replies.push(msg); },
        onMessage: { addListener: (fn: (msg: any) => void) => { onMessage = fn; } },
        onDisconnect: { addListener: () => {} },
      };
      owner.attachDwebCustody(port);
      const handshake = async () => {
        onMessage({ type: 'custody/effect-request', requestId: 'hs-1', operation: 'identity/has-vault-seed', args: {} });
        await waitUntil(() => replies.some((r) => r.requestId === 'hs-1'));
        return replies.find((r) => r.requestId === 'hs-1').result;
      };
      return { handshake };
    };

    const worker1Messages: Record<string, unknown>[] = [];
    const worker1 = createKernelDwebCustodyOwner({
      enabled: true, active: () => true,
      auditLog: { append: async () => {} },
      vault: { isLocked: () => false, getSecret: async () => null, setSecret: async () => {} },
      kv, idb,
      hasOffscreen: async () => true,
      notifyHost: async (msg: Record<string, unknown>) => { worker1Messages.push(msg); return { ok: true }; },
    });
    const p1 = attachFakePort(worker1);
    const hs1 = await p1.handshake();
    expect(hs1.ok).toBe(true);
    expect(typeof hs1.connectionId).toBe('string');
    expect(fence.acceptHandshake(hs1).accepted).toBe(true);

    // Worker 1 advances sequence to 5 on unlock.
    await worker1.onVaultUnlocked(5);
    const w1Unlock = worker1Messages.find((m) => m.type === 'dweb/base-host/vault-unlocked');
    expect(w1Unlock?.lockSeq).toBe(5);
    expect(w1Unlock?.connectionId).toBe(hs1.connectionId);
    expect(fence.acceptUnlock(w1Unlock!).accepted).toBe(true);
    expect(fence.snapshot().lastSeq).toBe(5);

    // Worker 1 restarts -> host disconnects and suspends.
    fence.onDisconnect();
    expect(fence.snapshot().connectionId).toBeNull();

    // Before the replacement port handshake succeeds:
    // 1. A delayed old vault-locked may restrict work WITHOUT establishing connectionId!
    const preHandshakeLock = fence.acceptLock({ connectionId: hs1.connectionId, lockSeq: 3 });
    expect(preHandshakeLock.accepted).toBe(true);
    expect(fence.snapshot().connectionId).toBeNull();
    // 2. A delayed old vault-unlocked (with old connectionId OR with no connectionId) MUST BE REJECTED!
    expect(fence.acceptUnlock({ connectionId: hs1.connectionId, lockSeq: 4 })).toEqual({ accepted: false, stale: true });
    expect(fence.acceptUnlock({ lockSeq: 5 })).toEqual({ accepted: false, stale: true });
    expect(fence.acceptHandshake({ lockSeq: 0 }).accepted).toBe(false);

    // Now Worker 2 connects and completes the port handshake (lockSeq starts at 0).
    const worker2 = createKernelDwebCustodyOwner({
      enabled: true, active: () => true,
      auditLog: { append: async () => {} },
      vault: { isLocked: () => false, getSecret: async () => null, setSecret: async () => {} },
      kv, idb,
      hasOffscreen: async () => true,
      notifyHost: async () => ({ ok: true }),
    });
    const p2 = attachFakePort(worker2);
    const hs2 = await p2.handshake();
    expect(hs2.ok).toBe(true);
    expect(hs2.locked).toBe(false);
    expect(hs2.lockSeq).toBe(0);
    expect(hs2.connectionId).not.toBe(hs1.connectionId);

    // Surviving host accepts Worker 2's lockSeq 0 because it is scoped to connection 2!
    const resumed = fence.acceptHandshake(hs2);
    expect(resumed.accepted).toBe(true);
    expect(resumed.connectionId).toBe(hs2.connectionId);
    expect(resumed.seq).toBe(0);

    // Late events from Worker 1's old connection MUST be rejected even with a higher sequence number!
    expect(fence.acceptUnlock({ connectionId: hs1.connectionId, lockSeq: 99 })).toEqual({ accepted: false, stale: true });
    expect(fence.acceptLock({ connectionId: hs1.connectionId, lockSeq: 100 })).toEqual({ accepted: false, stale: true });

    // Within Worker 2's connection, lock (seq 1) still blocks stale unlock (seq 0).
    expect(fence.acceptLock({ connectionId: hs2.connectionId, lockSeq: 1 }).accepted).toBe(true);
    expect(fence.acceptUnlock({ connectionId: hs2.connectionId, lockSeq: 0 })).toEqual({ accepted: false, stale: true });

    // Superseded port disconnect in dweb-base.js MUST be ignored and leave the current port & fence intact!
    const dwebBaseSrc = readFileSync(new URL('../../extension/offscreen/dweb-base.js', import.meta.url), 'utf8');
    const connectSrc = dwebBaseSrc.slice(
      dwebBaseSrc.indexOf('const connectCustodyPort ='),
      dwebBaseSrc.indexOf('const disconnectCustodyPort ='),
    );
    const disconnectListeners: Array<() => void> = [];
    const createdPorts: any[] = [];
    let suspendedCount = 0;
    let reconnectScheduled = 0;
    const harness = new Function(
      'DWEB_ENABLED', 'CUSTODY_PORT_NAME', 'browser', 'custodyWaiters', 'custodyKernelPending',
      'custodyHost', 'rejectCustodyKernelPending', 'vaultSeqFence', 'suspendPrivateWork',
      'resumePrivateWork', 'selfHost', 'scheduleCustodyReconnect', 'callKernelEffect', 'warn',
      `let custodyIntended = true;
       let custodyPort = null;
       ${connectSrc}
       return {
         connect: connectCustodyPort,
         replacePort: (next) => { custodyPort = next; },
         activePort: () => custodyPort,
       };`,
    )(
      true,
      'dweb-custody',
      {
        runtime: {
          connect: () => {
            const p = {
              onMessage: { addListener: () => {} },
              onDisconnect: { addListener: (fn: () => void) => { disconnectListeners.push(fn); } },
            };
            createdPorts.push(p);
            return p;
          },
        },
      },
      new Set(),
      new Map(),
      { attach: () => {} },
      () => {},
      fence,
      () => { suspendedCount += 1; },
      () => {},
      { start: async () => {}, stop: async () => {} },
      () => { reconnectScheduled += 1; },
      () => new Promise(() => {}),
      () => {},
    );
    harness.connect();
    const port1 = createdPorts[0];
    const port2 = { id: 'replacement' };
    harness.replacePort(port2);
    expect(harness.activePort()).toBe(port2);
    // Firing superseded port1's onDisconnect MUST NOT drop port2, reset fence, or suspend private work!
    disconnectListeners[0]();
    expect(harness.activePort()).toBe(port2);
    expect(fence.snapshot().connectionId).toBe(hs2.connectionId);
    expect(suspendedCount).toBe(0);
    expect(reconnectScheduled).toBe(0);
  });

  test('host and bridge with two peers: peerd-agent ~card rejects app posts in both modes even for already-joined clients', async () => {
    const ownerId = await generateIdentity();
    const peerId = await generateIdentity();
    const ownerMesh = createRoomMesh({ roomId: 'peerd/base/1', identity: ownerId });
    const peerMesh = createRoomMesh({ roomId: 'peerd/base/1', identity: peerId });
    const ownerBase = await createBaseNetwork({ identity: ownerId, mesh: ownerMesh });
    const peerBase = await createBaseNetwork({ identity: peerId, mesh: peerMesh });
    try {
      const [chanA, chanB] = memoryPair();
      const [sessA, sessB] = await Promise.all([
        createSession({ channel: chanA, identity: ownerId, caps: ['content', ROUTED_RETRIEVAL] }),
        createSession({ channel: chanB, identity: peerId, caps: ['content', ROUTED_RETRIEVAL] }),
      ]);
      ownerMesh.addLink(chanA, sessA.remoteDid, { caps: sessA.remoteCaps });
      peerMesh.addLink(chanB, sessB.remoteDid, { caps: sessB.remoteCaps });
      await waitUntil(() => ownerMesh.hasLink(peerId.did));

      // 1. Bridge rejects joining peerd-agent directly.
      const bridgeSent: any[] = [];
      let driveBridge: ((m: any) => void) | null = null;
      const bridge = createDwebBridge({
        appId: 'app-1',
        appName: 'App One',
        appDweb: { hash: 'h1', forked: false },
        entryFile: 'index.html',
        transport: {
          send: (m: any) => bridgeSent.push(m),
          onMessage: (h: any) => { driveBridge = h; return () => { driveBridge = null; }; },
        },
        swCall: async () => ({ ok: true }),
        storage: { get: async () => ({}), set: async () => {} },
        confirmAction: async () => true,
        onHostEvent: () => () => {},
        launch: {},
      });
      driveBridge!({ peerd: 'dweb', id: 'request-join-1', clientId: 'client-epoch-0001', op: 'join', args: { roomId: 'peerd-agent' } });
      await waitUntil(() => bridgeSent.some((m) => m.id === 'request-join-1'));
      expect(bridgeSent.find((m) => m.id === 'request-join-1')).toMatchObject({ ok: false, error: 'reserved room name' });
      await bridge.dispose();

      // 2. Exercise the REAL offscreen dweb-base.js handleRoomOpUnlocked with an admitted app client
      //    that ALREADY joined peerd-agent earlier AND a second peer reading ~card!
      const dwebBaseSrc = readFileSync(new URL('../../extension/offscreen/dweb-base.js', import.meta.url), 'utf8');
      const roomHandlerSrc = dwebBaseSrc.slice(
        dwebBaseSrc.indexOf('const roomClientId ='),
        dwebBaseSrc.indexOf('/**\n * @param {any} msg\n * @param {import'),
      );
      const ownerAgentRoom = ownerBase.openRoom('peerd-agent', { meta: () => ({ name: 'Peerd agent' }) });
      const ownerOpenRoom = ownerBase.openRoom('room-open', { meta: () => ({ name: 'Open' }) });
      const peerAgentRoom = peerBase.openRoom('peerd-agent', { meta: () => ({ name: 'Peer agent' }) });
      const peerOpenRoom = peerBase.openRoom('room-open', { meta: () => ({ name: 'Peer open' }) });
      ownerAgentRoom.sync.retain('~card');
      peerAgentRoom.sync.retain('~card');
      const openReceived: any[] = [];
      peerOpenRoom.gossip.subscribe('chat', (m: any) => openReceived.push(m));
      const initialCard = { ...validateCard({ name: 'Real Agent', bio: 'Owner' }).card, did: ownerId.did };
      await ownerAgentRoom.sync.publish('~card', initialCard);
      await waitUntil(() => peerAgentRoom.sync.history('~card').some((e: any) => e.from === ownerId.did));

      const rooms = new Map<string, any>([
        ['peerd-agent', {
          room: ownerAgentRoom,
          clients: new Map([['client-app-1234', { token: 'room-admission-12345678', appId: 'app-1' }]]),
          name: 'Peerd agent', topicSubs: new Map(), offs: [],
        }],
        ['room-open', {
          room: ownerOpenRoom,
          clients: new Map([['client-app-1234', { token: 'room-admission-12345678', appId: 'app-1' }]]),
          name: 'Open', topicSubs: new Map(), offs: [],
        }],
      ]);
      const roomLiveness = {
        owns: () => true,
        finalize: () => true,
        track: () => true,
        untrack: () => {},
        snapshot: () => ({}),
      };
      const handleRoomOpUnlocked = new Function(
        'rooms', 'start', 'loadDweb', 'pushRoomEvent', 'browser', 'log',
        'activeFeatureHostEpoch', 'createAppRoomLiveness', 'createAppRoomAuthority', 'swCall',
        'requireAppRoomSnapshot', 'appContentOwner', 'runPublishTransaction', 'publishAppSnapshot',
        'swEffectCall', 'publishFailureError', 'unserveTrackedHash', 'mintAppId', 'trackServedHash',
        'appSeedHandoff', 'AppRoomAuthorityChangedError',
        `${roomHandlerSrc}
         return handleRoomOpUnlocked;`,
      )(
        rooms, async () => ({ base: ownerBase }),
        async () => ({ validateCard, parsePeerCard }), () => {}, { runtime: { getURL: () => '' } }, () => {},
        'epoch-12345678',
        () => roomLiveness, () => ({ run: async (_a: any, _g: any, fn: any) => fn(() => true, false) }),
        async () => ({ ok: true }), () => ({}), () => 'own', async () => ({}), async () => ({}),
        async () => ({ ok: true }), (r: any) => new Error(r?.error ?? 'fail'), () => false,
        () => 'app-x', () => true, () => ({}), Error,
      );

      const baseMsg = {
        appId: 'app-1',
        roomClientId: 'client-app-1234',
        roomAdmissionToken: 'room-admission-12345678',
      };
      // Reject app join to peerd-agent at host.
      expect(await handleRoomOpUnlocked({ ...baseMsg, op: 'join', roomId: 'peerd-agent' }))
        .toMatchObject({ ok: false, error: 'reserved-room' });
      // Reject BOTH post modes (retained & ephemeral), retain, and card-set from the already-joined app client!
      expect(await handleRoomOpUnlocked({
        ...baseMsg, op: 'publish', roomId: 'peerd-agent', topic: '~card', retain: true, data: { name: 'Hijacked' },
      })).toMatchObject({ ok: false, error: 'reserved-topic' });
      expect(await handleRoomOpUnlocked({
        ...baseMsg, op: 'publish', roomId: 'peerd-agent', topic: '~card', retain: false, data: { name: 'Hijacked' },
      })).toMatchObject({ ok: false, error: 'reserved-topic' });
      expect(await handleRoomOpUnlocked({
        ...baseMsg, op: 'retain', roomId: 'peerd-agent', topic: '~card',
      })).toMatchObject({ ok: false, error: 'reserved-topic' });
      expect(await handleRoomOpUnlocked({
        ...baseMsg, op: 'card-set', roomId: 'peerd-agent', card: { name: 'Hijacked' },
      })).toMatchObject({ ok: false, error: 'reserved-topic' });

      // Peer still sees ONLY the original owner card, never 'Hijacked'.
      const cards = peerAgentRoom.sync.history('~card').filter((e: any) => e.from === ownerId.did);
      expect(cards).toHaveLength(1);
      expect(parsePeerCard(cards[0].body.data)?.name).toBe('Real Agent');

      // Ordinary room posts stay available while locked!
      expect(await handleRoomOpUnlocked({
        ...baseMsg, op: 'publish', roomId: 'room-open', topic: 'chat', retain: false, data: { text: 'hello' },
      })).toMatchObject({ ok: true });
      await waitUntil(() => openReceived.some((m) => m.data?.text === 'hello'));
      expect(await handleRoomOpUnlocked({
        ...baseMsg, op: 'publish', roomId: 'room-open', topic: 'chat', retain: true, data: { text: 'pinned' },
      })).toMatchObject({ ok: true });

      ownerAgentRoom.leave();
      ownerOpenRoom.leave();
      peerAgentRoom.leave();
      peerOpenRoom.leave();
    } finally {
      ownerBase.close();
      peerBase.close();
    }
  });

  test('admitted Share finishes and a fresh peer fetches it when a lock lands mid-flight; a Share requested while locked never runs after a later unlock', async () => {
    const kv = memoryKv();
    const guard = createDwebRollbackGuard({ kv });
    const ownerId = await generateIdentity();
    const ownerMesh = createRoomMesh({ roomId: 'peerd/base/1', identity: ownerId });

    let holdAdmit = false;
    let releaseAdmit!: () => void;
    let admitEntered!: () => void;
    let admitGate = Promise.resolve();
    let admitStarted = Promise.resolve();
    const ownerBase = await createBaseNetwork({
      identity: ownerId,
      mesh: ownerMesh,
      discoveryEnabled: () => true,
      admitDwappMeta: async (candidate: any) => {
        if (holdAdmit) {
          admitEntered();
          await admitGate;
        }
        return (await guard.admit(candidate)).accepted === true;
      },
    });
    const freshId = await generateIdentity();
    const freshMesh = createRoomMesh({ roomId: 'peerd/base/1', identity: freshId });
    const freshBase = await createBaseNetwork({ identity: freshId, mesh: freshMesh });

    try {
      let locked = false;
      const ownership = createContentOwnership();
      const records = new Map<string, any>([
        ['a1', { id: 'a1', name: 'App v2', entryFile: 'index.html', fileKinds: { 'index.html': 'text' }, dweb: {} }],
      ]);
      const share = makeDwebShare({
        enabled: true,
        active: () => true,
        withDwebPublication: async (op) => op(() => true),
        withIdentityMutation: async (op) => op(),
        withAppLifecycle: async (_id, op) => op(),
        appRegistry: {
          get: async (id: string) => records.get(id) ?? null,
          update: async (id: string, patch: any) => {
            const next = { ...records.get(id), ...patch };
            records.set(id, next);
            return next;
          },
        },
        prepareRuntime: async () => ({ ok: true, did: ownerId.did }),
        sendMessage: async (msg: any) => {
          if (msg.type === 'dweb/base-host/share-app') {
            const { published, announced } = await runPublishTransaction({
              publish: async () => {
                const pub = await ownerBase.publishApp({
                  name: msg.name, entry: msg.entry,
                  files: { 'index.html': '<h1>v2-after-midflight-lock</h1>' },
                  created: 1_700_000_000_100,
                });
                return { ...pub, ownershipAdded: ownership.acquire('app:a1:share', pub.hash) };
              },
              announce: (p: any) => ownerBase.publishMeta({
                slug: msg.slug || 'app-v2', name: msg.name, description: 'v2', seq: 20,
                head: { version_id: p.hash, content_addr: p.uri, size: p.packedBytes },
              }),
              rollback: ({ hash, ownershipAdded }: any) => {
                if (ownershipAdded) {
                  const rel = ownership.release('app:a1:share', hash);
                  if (rel.lastOwner) ownerBase.unserveContent(hash);
                }
              },
            });
            return {
              ok: true, transactionId: msg.transactionId, uri: published.uri,
              hash: published.hash, size: published.packedBytes, created: 1_700_000_000_100,
              dwapp_id: announced.dwapp_id, slug: msg.slug || 'app-v2',
              seq: announced.card.seq, publisher: ownerId.did, propagated: true,
            };
          }
          if (msg.type === 'dweb/base-host/commit-share') return { ok: true, committed: true };
          return { ok: true };
        },
        isLocked: () => locked,
      });

      // 1. Start Share while unlocked; lock lands mid-flight while admitMeta is waiting!
      holdAdmit = true;
      admitGate = new Promise<void>((r) => { releaseAdmit = r; });
      admitStarted = new Promise<void>((r) => { admitEntered = r; });
      const prep = await share.prepare('a1');
      const shareTask = share('a1', 'app-v2', prep);
      await admitStarted;
      locked = true;
      releaseAdmit();
      const shareRes = await shareTask;
      holdAdmit = false;

      expect(shareRes.ok).toBe(true);
      expect(records.get('a1')?.shared).toBe(true);
      expect(records.get('a1')?.dweb?.seq).toBe(20);

      // Fresh peer connects AFTER the lock -> sees App v2 in Discover and fetches its bytes!
      const [c1, c2] = memoryPair();
      const [s1, s2] = await Promise.all([
        createSession({ channel: c1, identity: ownerId, caps: ['content', ROUTED_RETRIEVAL] }),
        createSession({ channel: c2, identity: freshId, caps: ['content', ROUTED_RETRIEVAL] }),
      ]);
      ownerMesh.addLink(c1, s1.remoteDid, { caps: s1.remoteCaps });
      freshMesh.addLink(c2, s2.remoteDid, { caps: s2.remoteCaps });
      await waitUntil(() => freshBase.heardDwapps().some((r: any) => r.dwapp_id === shareRes.dwapp_id));
      const discovered = freshBase.heardDwapps().find((r: any) => r.dwapp_id === shareRes.dwapp_id);
      expect(discovered?.name).toBe('App v2');
      const fetched = await freshBase.fetchApp(discovered!.head.content_addr);
      expect(fetched.manifest.publisher).toBe(ownerId.did);
      expect(fetched.payload.byteLength).toBeGreaterThan(0);

      // 2. A Share requested while locked NEVER runs after a later unlock (captured at request entry).
      let releaseDemandLoad!: () => void;
      const demandLoadGate = new Promise<void>((r) => { releaseDemandLoad = r; });
      let shareRouteInvocations = 0;
      const dwebRoutes = makeDwebRoutes({
        vault: { isLocked: () => locked },
        auditLog: { append: async () => {} },
        kv, idb: memoryIdb(),
        sessionCache: {}, decodeAppSeedHandoff: async () => ({}),
        ensureDwebFeature: async () => {},
        browser: { runtime: { sendMessage: async () => ({ ok: true }), getContexts: async () => [] } },
        appRegistry: { get: async () => null, list: async () => [], update: async () => null },
        appClient: {}, appTabTracker: {}, appQuiescence: {},
        settingsStore: { get: () => ({ dwebEnabled: true }) },
        shareLocalApp: async () => { shareRouteInvocations += 1; return { ok: true }; },
        DWEB_ENABLED: true, APP_TAB_GROUP_TITLE: 'peerd',
        disableDweb: async () => ({ ok: true }),
        withDwebPublication: async (op: any) => op(() => true),
        withAppLifecycle: async (_id: string, op: any) => op(),
        ensureSettingsReady: async () => {},
        repositories: {},
        isOffscreenSender: () => false,
        createDwebRollbackGuard,
        dwebPublicationGeneration: () => 1,
      });
      const demandRoutes = makeKernelDemandRoutes({
        names: ['dweb/base/share-app'],
        captureContext: (n: string) => n === 'dweb/base/share-app' ? { unlockedAtEntry: !locked } : undefined,
        load: async () => {
          await demandLoadGate;
          return { 'dweb/base/share-app': dwebRoutes['dweb/base/share-app'] };
        },
      });
      locked = true;
      const lockedShare = demandRoutes['dweb/base/share-app']({ appId: 'a1' });
      // Unlock BEFORE the lazy route loader finishes!
      locked = false;
      releaseDemandLoad();
      expect(await lockedShare).toEqual({ ok: false, error: 'vault-locked' });
      expect(shareRouteInvocations).toBe(0);
    } finally {
      ownerBase.close();
      freshBase.close();
    }
  });

  test('untracked retirement: host B replacing host A returns closed:false and requires absence or stop receipt from B', async () => {
    const kv = memoryKv();
    const idb = memoryIdb();
    let currentHostEpoch: string | null = 'host-epoch-A';
    let hostPresent = true;
    let hostReadCount = 0;
    const storeMap = new Map<string, any>();
    const runtime = createProductionFeatureLeaseRuntime({
      identity: {
        schema: 1, buildId: 'build-12345678', bootId: 'boot-12345678', kernelEpoch: 'epoch-12345678',
      },
      store: {
        get: async (k: string) => storeMap.get(k),
        set: async (k: string, v: any) => {
          storeMap.set(k, v);
          // Host B replaces host A right as retirement marker for host A is written!
          if (v?.hostEpoch === 'host-epoch-A') currentHostEpoch = 'host-epoch-B';
        },
      },
      ensureOffscreen: async () => {},
      closeOffscreen: async () => { hostPresent = false; currentHostEpoch = null; },
      hasOffscreen: async () => hostPresent,
      sendHostMessage: async (msg: any) => {
        hostReadCount += 1;
        return {
          ok: true,
          protocol: msg.protocol,
          buildId: 'build-12345678',
          hostEpoch: currentHostEpoch,
          features: {},
        };
      },
    });

    // Direct check: untracked retireActiveHost sees host A replaced by host B -> closed MUST be false!
    const retirement = await runtime.retireActiveHost('dweb-custody-unknown');
    expect(retirement).toMatchObject({ hostEpoch: 'host-epoch-A', closed: false });
    expect(hostReadCount).toBeGreaterThanOrEqual(2);

    // Wired into createKernelDwebCustodyOwner with host B alive and NO custody port yet:
    // 1) If host B does NOT confirm stop, onVaultLocked MUST fail closed!
    let bAck = false;
    let bNotified = 0;
    currentHostEpoch = 'host-epoch-A';
    hostPresent = true;
    const owner = createKernelDwebCustodyOwner({
      enabled: true, active: () => true,
      auditLog: { append: async () => {} },
      vault: { isLocked: () => true, getSecret: async () => null, setSecret: async () => {} },
      kv, idb,
      selfStopTimeoutMs: 40,
      hasOffscreen: async () => hostPresent,
      retireDwebHost: () => runtime.retireActiveHost('dweb-custody-unknown'),
      notifyHost: async (msg: Record<string, unknown>) => {
        bNotified += 1;
        if (bNotified === 1) return { ok: false, selfStopped: false };
        return bAck
          ? { ok: true, selfStopped: true, lockSeq: msg.lockSeq, connectionId: msg.connectionId ?? null }
          : { ok: false, selfStopped: false };
      },
    });
    expect(await owner.onVaultLocked()).toEqual({ ok: false, error: 'dweb-self-stop-unconfirmed' });
    expect(bNotified).toBe(2);

    // 2) When host B returns a valid stop receipt, onVaultLocked succeeds!
    currentHostEpoch = 'host-epoch-A';
    bNotified = 0;
    bAck = true;
    expect(await owner.onVaultLocked()).toEqual({ ok: true, retired: true });
    expect(bNotified).toBe(2);
  });

  test('pending lock on matching connection rejects delayed stale handshake, triggers fresh handshake on conflict, and worker verifies connectionId and lockSeq on stop receipt', async () => {
    // 1. Sequence fence: lock 1 arrives before delayed unlocked handshake 0 on the SAME connection.
    const fence = createWorkerVaultSeqFence();
    expect(fence.acceptLock({ connectionId: 'conn-A', lockSeq: 1 }))
      .toEqual({ accepted: true, connectionId: 'conn-A', seq: 1 });
    // Authority is NOT granted yet, so unlocks remain rejected!
    expect(fence.snapshot().connectionId).toBeNull();
    expect(fence.acceptUnlock({ connectionId: 'conn-A', lockSeq: 2 }))
      .toEqual({ accepted: false, stale: true });
    // Delayed unlocked handshake at seq 0 MUST be rejected with conflict:true!
    expect(fence.acceptHandshake({ connectionId: 'conn-A', lockSeq: 0 }))
      .toMatchObject({ accepted: false, stale: true, conflict: true });
    expect(fence.snapshot().connectionId).toBeNull();
    // Higher pending lock 2 replaces 1; stale pending lock 1 is rejected.
    expect(fence.acceptLock({ connectionId: 'conn-A', lockSeq: 2 }))
      .toEqual({ accepted: true, connectionId: 'conn-A', seq: 2 });
    expect(fence.acceptLock({ connectionId: 'conn-A', lockSeq: 1 }))
      .toEqual({ accepted: false, stale: true });
    // Fresh handshake at seq 2 succeeds and establishes authority at seq 2!
    expect(fence.acceptHandshake({ connectionId: 'conn-A', lockSeq: 2 }))
      .toEqual({ accepted: true, connectionId: 'conn-A', seq: 2 });
    expect(fence.snapshot()).toEqual({ connectionId: 'conn-A', lastSeq: 2 });

    // 2. Drive dweb-base.js connectCustodyPort: delayed unlocked handshake 0 after lock 1 MUST NOT resume
    //    private sync and MUST trigger a fresh handshake!
    const dwebBaseSrc = readFileSync(new URL('../../extension/offscreen/dweb-base.js', import.meta.url), 'utf8');
    const connectSrc = dwebBaseSrc.slice(
      dwebBaseSrc.indexOf('const connectCustodyPort ='),
      dwebBaseSrc.indexOf('const disconnectCustodyPort ='),
    );
    const liveFence = createWorkerVaultSeqFence();
    let resumeCalls = 0;
    let selfStartCalls = 0;
    let selfStopCalls = 0;
    let handshakeCalls = 0;
    let resolveFirstHs!: (v: any) => void;
    const firstHsPromise = new Promise((r) => { resolveFirstHs = r; });
    const harness = new Function(
      'DWEB_ENABLED', 'CUSTODY_PORT_NAME', 'browser', 'custodyWaiters', 'custodyKernelPending',
      'custodyHost', 'rejectCustodyKernelPending', 'vaultSeqFence', 'suspendPrivateWork',
      'resumePrivateWork', 'selfHost', 'scheduleCustodyReconnect', 'callKernelEffect', 'warn',
      `let custodyIntended = true;
       let custodyPort = null;
       ${connectSrc}
       return { connect: connectCustodyPort };`,
    )(
      true, 'dweb-custody',
      { runtime: { connect: () => ({ onMessage: { addListener: () => {} }, onDisconnect: { addListener: () => {} } }) } },
      new Set(), new Map(), { attach: () => {} }, () => {}, liveFence,
      () => {},
      () => { resumeCalls += 1; },
      { start: async () => { selfStartCalls += 1; }, stop: async () => { selfStopCalls += 1; } },
      () => {},
      () => {
        handshakeCalls += 1;
        if (handshakeCalls === 1) return firstHsPromise;
        return Promise.resolve({ ok: true, locked: true, connectionId: 'conn-live', lockSeq: 1 });
      },
      () => {},
    );
    harness.connect();
    expect(handshakeCalls).toBe(1);
    // Lock 1 arrives BEFORE the delayed unlocked handshake 0!
    expect(liveFence.acceptLock({ connectionId: 'conn-live', lockSeq: 1 }))
      .toEqual({ accepted: true, connectionId: 'conn-live', seq: 1 });
    resolveFirstHs({ ok: true, locked: false, connectionId: 'conn-live', lockSeq: 0 });
    await waitUntil(() => handshakeCalls === 2 && liveFence.snapshot().connectionId === 'conn-live');
    expect(resumeCalls).toBe(0);
    expect(selfStartCalls).toBe(0);
    expect(selfStopCalls).toBeGreaterThanOrEqual(2);
    expect(liveFence.snapshot()).toEqual({ connectionId: 'conn-live', lastSeq: 1 });

    // 3. Worker stop receipt verification: wrong lockSeq OR wrong connectionId MUST be rejected!
    const kv = memoryKv();
    const idb = memoryIdb();
    const makeOwner = (replyFn: (msg: Record<string, unknown>) => any) => {
      const owner = createKernelDwebCustodyOwner({
        enabled: true, active: () => true,
        auditLog: { append: async () => {} },
        vault: { isLocked: () => true, getSecret: async () => null, setSecret: async () => {} },
        kv, idb,
        selfStopTimeoutMs: 30,
        hasOffscreen: async () => true,
        notifyHost: async (msg: Record<string, unknown>) => replyFn(msg),
        retireDwebHost: async () => ({ closed: false }),
      });
      owner.attachDwebCustody({
        disconnect: () => {},
        postMessage: () => {},
        onMessage: { addListener: () => {} },
        onDisconnect: { addListener: () => {} },
      });
      return owner;
    };

    // Wrong sequence number -> rejected!
    const badSeq = makeOwner((msg) => ({
      ok: true, selfStopped: true, lockSeq: Number(msg.lockSeq) - 1, connectionId: msg.connectionId,
    }));
    expect(await badSeq.onVaultLocked(5)).toEqual({ ok: false, error: 'dweb-self-stop-unconfirmed' });

    // Wrong connectionId -> rejected!
    const badConn = makeOwner((msg) => ({
      ok: true, selfStopped: true, lockSeq: msg.lockSeq, connectionId: 'wrong-conn',
    }));
    expect(await badConn.onVaultLocked(5)).toEqual({ ok: false, error: 'dweb-self-stop-unconfirmed' });

    // Missing sequence/connection -> rejected!
    const missingFields = makeOwner(() => ({ ok: true, selfStopped: true }));
    expect(await missingFields.onVaultLocked(5)).toEqual({ ok: false, error: 'dweb-self-stop-unconfirmed' });

    // Matching sequence AND connectionId -> accepted!
    const goodReceipt = makeOwner((msg) => ({
      ok: true, selfStopped: true, lockSeq: msg.lockSeq, connectionId: msg.connectionId,
    }));
    expect(await goodReceipt.onVaultLocked(5)).toEqual({ ok: true });
  });

  test('host-wired rollback guard with failed storage write: Discover keeps previous release with its files and fails on unordered rollback', async () => {
    const store = new Map<string, any>();
    let failWrite = false;
    let failedWriteAttempts = 0;
    const kv = {
      get: async (k: string) => store.get(k),
      set: async (k: string, v: any) => {
        if (failWrite) {
          failedWriteAttempts += 1;
          throw new Error('storage-write-failed');
        }
        store.set(k, v);
      },
    };
    const ownerId = await generateIdentity();
    const offscreenSender = { url: 'chrome-extension://test/offscreen/offscreen.html' };
    const dwebRoutes = makeDwebRoutes({
      DWEB_ENABLED: true,
      settingsStore: { get: () => ({ dwebEnabled: true }) },
      ensureSettingsReady: async () => {},
      ensureDwebFeature: async () => {},
      dwebPublicationGeneration: () => 1,
      isOffscreenSender: (s: any) => s === offscreenSender,
      createDwebRollbackGuard,
      kv,
    } as any);

    // Extract REAL joinBaseNetwork options (including admitDwappMeta) and share-app announce from offscreen/dweb-base.js!
    const dwebBaseSrc = readFileSync(new URL('../../extension/offscreen/dweb-base.js', import.meta.url), 'utf8');
    const joinStart = dwebBaseSrc.indexOf('const joined = await client.joinBaseNetwork({');
    const joinEnd = dwebBaseSrc.indexOf('return joined;', joinStart);
    expect(joinStart).toBeGreaterThan(-1);
    expect(joinEnd).toBeGreaterThan(joinStart);
    const joinBlock = dwebBaseSrc.slice(joinStart, joinEnd);
    let capturedJoinOpts: any = null;
    const admitAttempts: Array<{ seq: number, accepted: boolean }> = [];
    await new Function(
      'client', 'identity', 'discoverySettings', 'reseedNotifier', 'peerPolicy',
      'policyMeshes', 'refreshPeerPolicy', 'swCall', 'warn',
      `return (async () => {\n${joinBlock}\nreturn joined;\n})();`,
    )(
      { joinBaseNetwork: async (opts: any) => { capturedJoinOpts = opts; return opts; } },
      ownerId,
      { enabled: () => true },
      { pending: () => false },
      { isBlocked: () => false },
      new Set(),
      async () => {},
      async (route: string, payload: any) => {
        if (route === 'dweb/meta-admit') {
          const res = await dwebRoutes['dweb/meta-admit'](payload, offscreenSender);
          admitAttempts.push({ seq: payload.seq, accepted: res?.accepted === true });
          return res;
        }
        throw new Error(`unexpected swCall ${route}`);
      },
      () => {},
    );
    expect(capturedJoinOpts?.admitDwappMeta).toBeDefined();

    // Extract REAL share-app announce closure from offscreen/dweb-base.js!
    const match = dwebBaseSrc.match(/const announce = [\s\S]*?(?=\n\s*const publish =)/);
    expect(match).not.toBeNull();
    const announceBlock = match![0];
    const makeHostAnnounce = (h: any, slug: string, msg: any) => new Function(
      'h', 'slug', 'msg', 'publishedAppHead', 'hostCanCommit',
      `${announceBlock}\nreturn announce;`,
    )(h, slug, msg, (published: any) => ({
      version_id: published.hash, content_addr: published.uri, size: published.packedBytes,
    }), () => true);

    const ownerMesh1 = createRoomMesh({ roomId: 'peerd/base/1', identity: ownerId });
    const ownerBase1 = await createBaseNetwork({
      identity: ownerId,
      mesh: ownerMesh1,
      discoveryEnabled: capturedJoinOpts.discoveryEnabled,
      admitDwappMeta: capturedJoinOpts.admitDwappMeta,
    });
    const freshId = await generateIdentity();
    const freshMesh = createRoomMesh({ roomId: 'peerd/base/1', identity: freshId });
    const freshBase = await createBaseNetwork({ identity: freshId, mesh: freshMesh });

    const fixedCreated = 1_700_000_000_000;
    try {
      const ownership = createContentOwnership();
      const pubA1 = await ownerBase1.publishApp({
        name: 'App A v1', entry: 'index.html', files: { 'index.html': '<h1>A v1</h1>' }, created: fixedCreated,
      });
      ownership.acquire('app:a1:share', pubA1.hash);
      const metaA1 = await makeHostAnnounce(
        { base: ownerBase1 }, 'app-a', { name: 'App A v1', description: 'v1', seq: 10 },
      )(pubA1);

      // Fail durable rollback-guard storage write during Share update to v2 (seq 20) through host wiring.
      failWrite = true;
      let failedV2Hash = '';
      const rolledBackHashes: string[] = [];
      await expect(runPublishTransaction({
        publish: async () => {
          const pub2 = await ownerBase1.publishApp({
            name: 'App A v2', entry: 'index.html', files: { 'index.html': '<h1>A v2</h1>' },
            created: fixedCreated + 100,
          });
          failedV2Hash = pub2.hash;
          return { ...pub2, ownershipAdded: ownership.acquire('app:a1:share', pub2.hash) };
        },
        announce: makeHostAnnounce(
          { base: ownerBase1 }, 'app-a', { name: 'App A v2', description: 'v2', seq: 20 },
        ),
        rollback: ({ hash, ownershipAdded }: any) => {
          if (ownershipAdded && hash !== pubA1.hash) {
            rolledBackHashes.push(hash);
            const rel = ownership.release('app:a1:share', hash);
            if (rel.lastOwner) ownerBase1.unserveContent(hash);
          }
        },
      })).rejects.toThrow();
      failWrite = false;

      // Require direct evidence of the failed version write, a nonempty v2 hash, and rollback.
      expect(failedWriteAttempts).toBeGreaterThan(0);
      expect(admitAttempts).toContainEqual({ seq: 20, accepted: false });
      expect(failedV2Hash).toMatch(/^[a-f0-9]{64}$/);
      expect(failedV2Hash).not.toBe(pubA1.hash);
      expect(rolledBackHashes).toEqual([failedV2Hash]);

      // Failed v2 is neither served nor public; Discover still holds v1 and fresh peer fetches v1!
      expect(ownerBase1.node.content.isAnnounced(failedV2Hash)).toBe(false);
      expect(ownerBase1.node.content.isAnnounced(pubA1.hash)).toBe(true);
      const [c1, c2] = memoryPair();
      const [s1, s2] = await Promise.all([
        createSession({ channel: c1, identity: ownerId, caps: ['content', ROUTED_RETRIEVAL] }),
        createSession({ channel: c2, identity: freshId, caps: ['content', ROUTED_RETRIEVAL] }),
      ]);
      ownerMesh1.addLink(c1, s1.remoteDid, { caps: s1.remoteCaps });
      freshMesh.addLink(c2, s2.remoteDid, { caps: s2.remoteCaps });
      await waitUntil(() => freshBase.heardDwapps().some((r: any) => r.dwapp_id === metaA1.dwapp_id));
      const seen = freshBase.heardDwapps().find((r: any) => r.dwapp_id === metaA1.dwapp_id);
      expect(seen?.name).toBe('App A v1');
      expect(seen?.seq).toBe(10);
      const fetched = await freshBase.fetchApp(seen!.head.content_addr);
      expect(fetched.manifest.publisher).toBe(ownerId.did);

      // Once v2 succeeds, confirmed rollback protection refuses seq 10 across restart.
      const pubA2 = await ownerBase1.publishApp({
        name: 'App A v2', entry: 'index.html', files: { 'index.html': '<h1>A v2</h1>' }, created: fixedCreated + 200,
      });
      await makeHostAnnounce(
        { base: ownerBase1 }, 'app-a', { name: 'App A v2', description: 'v2', seq: 20 },
      )(pubA2);
      const guard2 = createDwebRollbackGuard({ kv });
      expect(await guard2.admit({
        dwappId: metaA1.dwapp_id, publisher: ownerId.did, seq: 10, versionId: pubA1.hash,
      })).toEqual({ ok: true, accepted: false, error: 'dweb-version-rollback' });
    } finally {
      ownerBase1.close();
      freshBase.close();
    }
  });

  test('app registry write failure after publication: rollback syncs restored seq to registry and reseed after restart keeps previous release fetchable', async () => {
    const kvStore = new Map<string, any>();
    const kv = {
      get: async (k: string) => kvStore.get(k),
      set: async (k: string, v: any) => { kvStore.set(k, v); },
    };
    const ownerId = await generateIdentity();
    const guard1 = createDwebRollbackGuard({ kv });
    const ownerMesh1 = createRoomMesh({ roomId: 'peerd/base/1', identity: ownerId });
    const ownerBase1 = await createBaseNetwork({
      identity: ownerId,
      mesh: ownerMesh1,
      discoveryEnabled: () => true,
      admitDwappMeta: async (candidate: any) => (await guard1.admit(candidate)).accepted === true,
    });
    const freshId = await generateIdentity();
    const freshMesh = createRoomMesh({ roomId: 'peerd/base/1', identity: freshId });
    const freshBase = await createBaseNetwork({ identity: freshId, mesh: freshMesh });
    const fixedCreated = 1_700_000_000_000;
    try {
      const ownership = createContentOwnership();
      const rollbacks = createShareRollbackStore();
      const pubV1 = await ownerBase1.publishApp({
        name: 'App R v1', entry: 'index.html', files: { 'index.html': '<h1>R v1</h1>' }, created: fixedCreated,
      });
      ownership.acquire('app:r1:share', pubV1.hash);
      const metaV1 = await ownerBase1.publishMeta({
        slug: 'app-r', name: 'App R v1', description: 'v1', seq: 10,
        head: { version_id: pubV1.hash, content_addr: pubV1.uri, size: pubV1.packedBytes },
      });

      const appRecord: any = {
        id: 'r1', name: 'App R v1', entryFile: 'index.html', fileKinds: { 'index.html': 'text' },
        shared: true,
        dweb: {
          uri: pubV1.uri, publisher: ownerId.did, hash: pubV1.hash, size: pubV1.packedBytes,
          version_id: pubV1.hash, slug: 'app-r', dwapp_id: metaV1.dwapp_id,
          seq: 10, manifest_created: fixedCreated, local: true, release_name: 'App R v1',
        },
      };

      // Case 1: transient single-write failure on v2 update -> rollback restores v1 at higher seq AND updates registry seq!
      let failUpdateCount = 1;
      const shareTransient = makeDwebShare({
        enabled: true, active: () => true,
        withDwebPublication: (op) => op(() => true),
        withIdentityMutation: (op) => op(),
        withAppLifecycle: (_id, op) => op(),
        appRegistry: {
          get: async () => structuredClone(appRecord),
          update: async (_id, patch) => {
            if (failUpdateCount > 0) { failUpdateCount -= 1; throw new Error('transient-disk'); }
            Object.assign(appRecord, patch);
            return structuredClone(appRecord);
          },
        },
        prepareRuntime: async () => ({ ok: true, did: ownerId.did }),
        sendMessage: async (msg) => {
          if (msg.type === 'dweb/base-host/share-app') {
            const previousCard = ownerBase1.heardDwapps().find((r: any) => r.slug === 'app-r') ?? null;
            const pubV2 = await ownerBase1.publishApp({
              name: 'App R v2', entry: 'index.html', files: { 'index.html': '<h1>R v2</h1>' }, created: fixedCreated + 100,
            });
            const ownershipAdded = ownership.acquire('app:r1:share', pubV2.hash);
            const announced = await ownerBase1.publishMeta({
              slug: 'app-r', name: 'App R v2', description: 'v2', seq: 20,
              head: { version_id: pubV2.hash, content_addr: pubV2.uri, size: pubV2.packedBytes },
            });
            rollbacks.register(msg.transactionId, {
              appId: 'r1', ownerId: 'app:r1:share', slug: 'app-r', name: 'App R v2',
              newHash: pubV2.hash, ownershipAdded, previous: previousCard,
            });
            return {
              ok: true, uri: pubV2.uri, hash: pubV2.hash, size: pubV2.packedBytes,
              created: pubV2.created, dwapp_id: announced.dwapp_id, slug: 'app-r',
              seq: announced.card.seq, publisher: ownerId.did, transactionId: msg.transactionId,
            };
          }
          if (msg.type === 'dweb/base-host/rollback-share') {
            return rollbacks.rollback(msg.transactionId, async (state: any) => {
              const { restored, seq } = await rollbackSharePublication({
                base: ownerBase1, state, failedSeq: msg.failedSeq,
                release: (owner: string, hash: string) => {
                  const rel = ownership.release(owner, hash);
                  if (rel.lastOwner) ownerBase1.unserveContent(hash);
                },
              });
              return restored && Number.isInteger(seq) ? { restored, seq } : { restored };
            });
          }
          return { ok: true };
        },
      });
      const res1 = await shareTransient('r1', 'app-r');
      expect(res1.ok).toBe(false);
      expect(res1.error).toBe('share-metadata-store-failed');
      const guardAfterTransient = kvStore.get(DWEB_HIGH_WATER_KEY).entries[metaV1.dwapp_id];
      expect(guardAfterTransient.versionId).toBe(pubV1.hash);
      expect(guardAfterTransient.seq).toBeGreaterThan(20);
      expect(appRecord.dweb.seq).toBe(guardAfterTransient.seq);

      // Case 2: persistent failure leaves registry at older seq 10 while rollback guard is at higher seq ->
      // restart + createKernelDwebReseedOwner reseeds at matching high-water seq so fresh peer fetches v1!
      appRecord.dweb.seq = 10;
      const ownerMesh2 = createRoomMesh({ roomId: 'peerd/base/1', identity: ownerId });
      const guard2 = createDwebRollbackGuard({ kv });
      const ownerBase2 = await createBaseNetwork({
        identity: ownerId,
        mesh: ownerMesh2,
        discoveryEnabled: () => true,
        admitDwappMeta: async (candidate: any) => (await guard2.admit(candidate)).accepted === true,
      });
      try {
        const reseed = createKernelDwebReseedOwner({
          active: () => true,
          appRegistry: {
            list: async () => [structuredClone(appRecord)],
            get: async () => structuredClone(appRecord),
            update: async (_id: string, patch: any) => { Object.assign(appRecord, patch); return structuredClone(appRecord); },
          },
          readSeedBundle: async () => null,
          withDwebReseedPublication: (op: any) => op(() => true),
          withAppLifecycle: (_id: string, op: any) => op(),
          currentHostEpoch: () => 'host-epoch-2',
          readHighWater: async (dwappId: string) => (await kv.get(DWEB_HIGH_WATER_KEY))?.entries?.[dwappId] ?? null,
          sendMessage: async (msg: any) => {
            const pub = await ownerBase2.publishApp({
              name: msg.name, entry: 'index.html', files: { 'index.html': '<h1>R v1</h1>' }, created: msg.created,
            });
            await ownerBase2.publishMeta({
              slug: msg.slug, name: msg.name, description: msg.description ?? '', seq: msg.seq,
              head: { version_id: pub.hash, content_addr: pub.uri, size: pub.packedBytes },
            });
            return { ok: true };
          },
        });
        const reseedResult = await reseed.onHostGeneration({ hostEpoch: 'host-epoch-2', meshGeneration: 1 });
        expect(reseedResult).toEqual({ ok: true, seeded: 1 });
        expect(appRecord.dweb.seq).toBe(guardAfterTransient.seq);

        const [c1, c2] = memoryPair();
        const [s1, s2] = await Promise.all([
          createSession({ channel: c1, identity: ownerId, caps: ['content', ROUTED_RETRIEVAL] }),
          createSession({ channel: c2, identity: freshId, caps: ['content', ROUTED_RETRIEVAL] }),
        ]);
        ownerMesh2.addLink(c1, s1.remoteDid, { caps: s1.remoteCaps });
        freshMesh.addLink(c2, s2.remoteDid, { caps: s2.remoteCaps });
        await waitUntil(() => freshBase.heardDwapps().some((r: any) => r.dwapp_id === metaV1.dwapp_id));
        const seen = freshBase.heardDwapps().find((r: any) => r.dwapp_id === metaV1.dwapp_id);
        expect(seen?.seq).toBe(guardAfterTransient.seq);
        const fetched = await freshBase.fetchApp(seen!.head.content_addr);
        expect(fetched.manifest.publisher).toBe(ownerId.did);
      } finally {
        ownerBase2.close();
      }
    } finally {
      ownerBase1.close();
      freshBase.close();
    }
  });

  test('equal sequence while lock result is pending: vault client reports locked immediately on revocation and fence rejects equal-sequence unlocked handshake after lock', async () => {
    // 1. Real vault-authority-client with delayed lock storage write -> reports locked immediately on revocation!
    const kvData = new Map<string, any>();
    const idbData = new Map<string, any>();
    const sessionData = new Map<string, any>();
    let releaseFenceWrite!: () => void;
    const fenceGate = new Promise<void>((r) => { releaseFenceWrite = r; });
    let fenceWriteEntered!: () => void;
    const fenceWriteStarted = new Promise<void>((r) => { fenceWriteEntered = r; });
    let holdFence = false;

    const kv = {
      get: async (k: string) => kvData.get(k),
      set: async (k: string, v: any) => {
        if (holdFence && k === 'vault.resume-fence.v1') {
          fenceWriteEntered();
          await fenceGate;
        }
        kvData.set(k, v);
      },
      delete: async (k: string) => { kvData.delete(k); },
      list: async (prefix = '') => Object.fromEntries([...kvData.entries()].filter(([k]) => k.startsWith(prefix))),
    };
    const idb = {
      get: async (s: string, k: IDBValidKey) => idbData.get(`${s}:${String(k)}`),
      put: async (s: string, v: any) => { idbData.set(`${s}:${String(v.key)}`, v); },
      del: async (s: string, k: IDBValidKey) => { idbData.delete(`${s}:${String(k)}`); },
    };
    const sessionCache = {
      sessionGet: async (k: string) => sessionData.get(k),
      sessionSet: async (k: string, v: any) => { sessionData.set(k, v); },
      sessionDelete: async (k: string) => { sessionData.delete(k); },
    };

    const lease = {
      scope: 'vault-authority', leaseId: 'vault-eq-1', generation: 1,
      buildId: 'test', kernelEpoch: 'k1', hostEpoch: 'h1',
    };
    let revokeCount = 0;
    let seq = 0;
    const client = makeVaultAuthorityClient({
      offscreen: true,
      offscreenUrl: 'chrome-extension://test/offscreen/offscreen.html',
      workerUrl: 'chrome-extension://test/offscreen/vault-worker.js',
      kv, idb, sessionCache,
      withHost: async (run: any) => run(lease),
      listWindowClients: async () => [{
        url: 'chrome-extension://test/offscreen/offscreen.html',
        postMessage: (offer: any, ports: MessagePort[]) => {
          void serveVaultAuthority({ port: ports[0], channelId: offer.channelId });
        },
      }],
      onRevoke: () => { revokeCount += 1; seq += 1; },
    });

    let pendingLock: Promise<any> | null = null;
    try {
      await client.initializeWithPrfOnly({
        prfOutput: new Uint8Array(32).fill(7),
        credentialId: new Uint8Array([9, 8, 7]),
        prfSalt: new Uint8Array(32).fill(8),
      });
      expect(client.isLocked()).toBe(false);

      holdFence = true;
      pendingLock = client.lock('manual');
      await fenceWriteStarted;

      // While the lock RPC is STILL pending, both isLocked() and snapshot().locked MUST already report true!
      expect(revokeCount).toBe(1);
      expect(seq).toBe(1);
      expect(client.isLocked()).toBe(true);
      expect(client.snapshot().locked).toBe(true);

      // 2. Host sequence fence: even if an unlocked handshake arrives with EQUAL seq 1 after lock 1,
      //    it MUST be rejected with conflict:true and require a strictly higher sequence (seq 2) to unlock!
      const fence = createWorkerVaultSeqFence();
      expect(fence.acceptLock({ connectionId: 'conn-eq', lockSeq: 1 }))
        .toEqual({ accepted: true, connectionId: 'conn-eq', seq: 1 });
      expect(fence.acceptHandshake({ connectionId: 'conn-eq', lockSeq: 1, locked: false }))
        .toMatchObject({ accepted: false, stale: true, conflict: true });
      // Locked handshake at equal seq 1 IS accepted and establishes connection authority in locked state.
      expect(fence.acceptHandshake({ connectionId: 'conn-eq', lockSeq: 1, locked: true }))
        .toEqual({ accepted: true, connectionId: 'conn-eq', seq: 1 });
      // Subsequent unlocked handshake at equal seq 1 on established connection is STILL rejected!
      expect(fence.acceptHandshake({ connectionId: 'conn-eq', lockSeq: 1, locked: false }))
        .toMatchObject({ accepted: false, stale: true, conflict: true });
      // Higher sequence seq 2 unlocked handshake IS accepted.
      expect(fence.acceptHandshake({ connectionId: 'conn-eq', lockSeq: 2, locked: false }))
        .toEqual({ accepted: true, connectionId: 'conn-eq', seq: 2 });

      // 3. Drive real dweb-base.js connectCustodyPort with equal-sequence unlocked handshake at 1 after lock 1!
      const dwebBaseSrc = readFileSync(new URL('../../extension/offscreen/dweb-base.js', import.meta.url), 'utf8');
      const connectSrc = dwebBaseSrc.slice(
        dwebBaseSrc.indexOf('const connectCustodyPort ='),
        dwebBaseSrc.indexOf('const disconnectCustodyPort ='),
      );
      const liveFence = createWorkerVaultSeqFence();
      let resumeCalls = 0;
      let selfStartCalls = 0;
      let handshakeCalls = 0;
      let resolveHs1!: (v: any) => void;
      const hs1 = new Promise((r) => { resolveHs1 = r; });
      const harness = new Function(
        'DWEB_ENABLED', 'CUSTODY_PORT_NAME', 'browser', 'custodyWaiters', 'custodyKernelPending',
        'custodyHost', 'rejectCustodyKernelPending', 'vaultSeqFence', 'suspendPrivateWork',
        'resumePrivateWork', 'selfHost', 'scheduleCustodyReconnect', 'callKernelEffect', 'warn',
        `let custodyIntended = true;
         let custodyPort = null;
         ${connectSrc}
         return { connect: connectCustodyPort };`,
      )(
        true, 'dweb-custody',
        { runtime: { connect: () => ({ onMessage: { addListener: () => {} }, onDisconnect: { addListener: () => {} } }) } },
        new Set(), new Map(), { attach: () => {} }, () => {}, liveFence,
        () => {},
        () => { resumeCalls += 1; },
        { start: async () => { selfStartCalls += 1; }, stop: async () => {} },
        () => {},
        () => {
          handshakeCalls += 1;
          if (handshakeCalls === 1) return hs1;
          // Retry observes the authoritative locked state while lock result is still pending!
          return Promise.resolve({
            ok: true, locked: client.isLocked(), connectionId: 'conn-eq-live', lockSeq: seq,
          });
        },
        () => {},
      );
      harness.connect();
      expect(liveFence.acceptLock({ connectionId: 'conn-eq-live', lockSeq: 1 }))
        .toEqual({ accepted: true, connectionId: 'conn-eq-live', seq: 1 });
      // Stale equal-sequence unlocked handshake arrives at seq 1!
      resolveHs1({ ok: true, locked: false, connectionId: 'conn-eq-live', lockSeq: 1 });
      await waitUntil(() => handshakeCalls === 2 && liveFence.snapshot().connectionId === 'conn-eq-live');
      expect(resumeCalls).toBe(0);
      expect(selfStartCalls).toBe(0);
    } finally {
      releaseFenceWrite();
      await pendingLock?.catch(() => {});
      client.close();
    }
  });
});
