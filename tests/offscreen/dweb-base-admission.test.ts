import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { discoveredAppFromRow } from '../../extension/offscreen/install-card-identity.js';
import { createAppRoomAuthority, AppRoomAuthorityChangedError } from '../../extension/offscreen/app-room-authority.js';
import { makeStartStopBarrier } from '../../extension/offscreen/start-stop-barrier.js';
import {
  createWorkerVaultSeqFence,
  identityFromSigningKeyRecord,
} from '../../extension/offscreen/dweb-vault-seq-fence.js';
import {
  DWEB_SIGNING_KEY_STORE,
  importSigningKeyFromMaterial,
  loadVerifiedMigratedSigningKey,
} from '../../extension/shared/dweb-signing-key.js';
import { publishFailureError } from '../../extension/shared/publish-transaction.js';
import { generateIdentity, loadIdentityMaterial } from '../../extension/peerd-distributed/identity/keypair.js';
import { buildManifest } from '../../extension/peerd-distributed/content/manifest.js';
import { packBundle } from '../../extension/peerd-distributed/content/bundle.js';
import { formatPeerdUri } from '../../extension/peerd-distributed/content/uri.js';
import { prepareAppBundle } from '../../extension/peerd-distributed/apps/loader.js';
import { fromBase64 } from '../../extension/shared/bundle/bytes.js';
import { appSeedHandoff } from '../../extension/shared/app-seed-handoff.js';

const source = readFileSync(new URL('../../extension/offscreen/dweb-base.js', import.meta.url), 'utf8');
// Exercise the authored boundary functions with finite injected host effects;
// importing the complete offscreen realm would require a live mesh and browser.
const section = (start: string, end: string, text = source) => {
  const from = text.indexOf(start);
  const to = text.indexOf(end, from);
  if (from < 0 || to < 0) throw new Error('offscreen boundary fixture drift');
  return text.slice(from, to);
};

test('room startup cannot open a membership after consent generation rotates', async () => {
  let finishStart!: (value: any) => void;
  let entered!: () => void;
  const starting = new Promise<any>((resolve) => { finishStart = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  let opened = 0;
  const ensureRoom = new Function(
    'start', 'rooms', 'appRoomAdmissionToken', 'AppRoomAuthorityChangedError',
    'roomLiveness', 'pushRoomEvent', 'log', 'closeRoom',
    section('const ensureRoom =', '/** @param {HostedRoom} entry') + '\nreturn ensureRoom;',
  )(
    () => { entered(); return starting; }, new Map(), (token: string) => token,
    AppRoomAuthorityChangedError, { track: () => true }, () => {}, () => {}, () => {},
  );
  const authority = createAppRoomAuthority({ get: async () => ({}) });
  const joining = authority.run('app-a', 1, (current) => ensureRoom('r', '', 'client-123', {
    appId: 'app-a', appDocumentId: 'document-123', appTabId: 7,
    roomAdmissionToken: 'admission-token-123',
  }, current));
  await started;
  joining.catch(() => {});
  const rotating = authority.rotate('app-a', 2, () => {});
  await Promise.resolve();
  finishStart({ base: { openRoom: () => {
    opened += 1;
    return {
      presence: { onJoin: () => () => {}, onLeave: () => () => {} },
      direct: { onMessage: () => () => {} },
    };
  } } });
  await expect(joining).rejects.toBeInstanceOf(AppRoomAuthorityChangedError);
  await rotating;
  expect(opened).toBe(0);
});

test('offscreen update carries exact conflict and publication receipts and trusts callback cleanup only', async () => {
  const identity = await generateIdentity();
  const files = { 'index.html': readFileSync(new URL('../../extension/tests/runner.html', import.meta.url)) };
  const payload = packBundle({ entry: 'index.html', files });
  const { manifest, hash } = await buildManifest({ payload, type: 'app', identity });
  const app = await prepareAppBundle({ uri: formatPeerdUri({ did: identity.did, hash }), manifest, payload });
  const update = source.slice(source.indexOf("case 'dweb/base-host/update-app':"));
  const callback = section('announce: async', '\n              },', update)
    .replace(/^announce: /, '') + '\n}';
  const calls: any[] = [];
  let reply: any = { ok: true, app: { id: 'a' }, cleanupHashes: ['old', 'old', 3] };
  const message = {
    appId: 'a', strategy: 'replace', conflictToken: 7, publicationGeneration: 11,
    previousHash: 'forged-old', pendingHashes: ['forged-pending'],
  };
  const withHeardArt = new Function(`${section('const withHeardArt =', '\n});', source)}\n});\nreturn withHeardArt;`)();
  const heardArt = { icon: { sha256: 'c'.repeat(64), size: 40, type: 'image/png' } };
  const boundary = new Function('msg', 'swEffectCall', 'publishFailureError', 'manifest', 'payload', 'appSeedHandoff', 'prepared',
    'withHeardArt', 'identity',
    'let cleanupHashes = []; return { announce: ' + callback + ', cleanup: () => cleanupHashes };',
  )(message, async (type: string, args: any) => { calls.push({ type, ...args }); return reply; },
    publishFailureError, manifest, payload, appSeedHandoff, app, withHeardArt, { art: heardArt });
  await boundary.announce();
  // The art hashes of the heard card ride the dweb record; no picture bytes do.
  expect(calls[0].dweb.art).toEqual(heardArt);
  expect(calls[0].dweb.hash).toBe(app.dweb.hash);
  expect(withHeardArt({ dweb: { hash: 'h' } }, null).dweb).toEqual({ hash: 'h', art: null });
  expect(calls[0]).toMatchObject({
    type: 'dweb/app-update', appId: 'a', strategy: 'replace',
    conflictToken: 7, publicationGeneration: 11,
  });
  expect(calls[0].dweb).toEqual({ ...app.dweb, art: heardArt, based_on: null, changes: '' });
  const versionOrigin = { publisher: 'did:key:zAuthor', dwapp_id: 'd'.repeat(64) };
  expect(withHeardArt({ dweb: { hash: 'h' } }, { art: null, basedOn: versionOrigin, changes: 'Faster timer' }).dweb)
    .toEqual({ hash: 'h', art: null, based_on: versionOrigin, changes: 'Faster timer' });
  expect(calls[0].files).toBeUndefined();
  expect(calls[0].seedBundle.manifest).toEqual(manifest);
  expect(fromBase64(calls[0].seedBundle.payload)).toEqual(payload);
  expect(boundary.cleanup()).toEqual(['old']);
  reply = {
    ok: false, error: 'conflict', conflictToken: 8, requiresAction: true,
    performed: true, outcomeKnown: false, outcomeKind: 'transport-lost', retryable: false,
  };
  await expect(boundary.announce()).rejects.toMatchObject({
    message: 'conflict', conflictToken: 8, requiresAction: true,
    performed: true, outcomeKnown: false, outcomeKind: 'transport-lost', retryable: false,
  });
});

test('retired reseed compensates through the network, not its host wrapper', async () => {
  const { rollbackSharePublication } = await import('../../extension/offscreen/share-publication.js');
  const published: any[] = [];
  const removed: any[] = [];
  const released: any[] = [];
  const h = { base: {
    did: 'publisher',
    publishMeta: async (card: any) => { published.push(card); },
    unpublishMeta: async (card: any) => { removed.push(card); },
  } };
  const msg = { appId: 'app' };
  const makeCompensate = new Function(
    'handle', 'h', 'latestReseedAttempts', 'msg', 'reseedAttemptId',
    'rollbackSharePublication', 'publicationOwnerId', 'slug', 'previousCard',
    'rollbackPublishedBytes',
    'return ({' + section('compensate: async (published, announced) => {',
      '            commit: (published) => {') + '}).compensate;',
  );
  const invoke = async (previousCard: any) => {
    const compensate = makeCompensate(h, h, new Map([['app', 'attempt']]), msg,
      'attempt', rollbackSharePublication, 'attempt-owner', 'app-slug', previousCard,
      (item: any) => { released.push(item.hash); });
    await compensate({ hash: 'new-hash' }, { card: { seq: 7 } });
  };
  await invoke(null);
  expect(removed).toEqual([{ slug: 'app-slug', publisher: 'publisher' }]);
  const previous = { name: 'App', description: '', seq: 6,
    based_on: { publisher: 'did:key:source', dwapp_id: 'b'.repeat(64) }, changes: 'Original note',
    head: { version_id: 'old-hash', content_addr: 'peerd://old-hash', size: 12 } };
  await invoke(previous);
  expect(published).toHaveLength(1);
  expect(published[0]).toMatchObject({ head: previous.head, based_on: previous.based_on, changes: previous.changes });
  expect(published[0].seq).toBeGreaterThan(7);
  expect(released).toEqual(['new-hash', 'new-hash']);
});

test('worker adoption retains the existing mesh without arming a duplicate reseed', async () => {
  const notices: any[] = [];
  const activate = new Function('reseedNotifier',
    `let activeFeatureHostEpoch = null, meshGeneration = 0, custodyIntended = false;
     const DWEB_ENABLED = true;
     const connectCustodyPort = () => {}, disconnectCustodyPort = () => {};
     const start = async () => { if (!meshGeneration) meshGeneration = 1; };
     const status = () => ({running: true, meshGeneration, did: 'test-did'});
     ${section('const activateDwebFeatureLease =', 'export const startDwebFeatureLease')}
     return activateDwebFeatureLease;`)(
    { notify: async (notice: any) => { notices.push(notice); return { ok: true }; } },
  );
  await activate({ hostEpoch: 'retained-host-epoch' });
  await activate({ hostEpoch: 'retained-host-epoch' });
  expect(notices).toHaveLength(1);
  expect(notices[0]).toMatchObject({ hostEpoch: 'retained-host-epoch', meshGeneration: 1 });
  await activate({ hostEpoch: 'replacement-host-epoch' });
  expect(notices).toHaveLength(2);
});

test('heard never returns zero and check-sharing handles zero, positive, uncertain, and failed single-release checks', async () => {
  const hash = 'a'.repeat(64);
  const heard = new Function('handle', 'discoveredAppFromRow', 'sendResponse', 'needsBrowsingHandle', 'ensureBrowsingHandle',
    `return (async () => { switch ('dweb/base-host/heard') {
      ${section("case 'dweb/base-host/heard':", "case 'dweb/base-host/check-sharing':")}
    } })();`);
  for (const [count, expected] of [[0, null], [3, 3], [null, null]] as const) {
    let seenOpts: unknown = null;
    const base = {
      heardDwapps: () => [{ head: { version_id: hash, content_addr: `peerd://${hash}` } }],
      knownSeederCounts: async (_apps: unknown, opts: unknown) => {
        seenOpts = opts;
        if (count === null) throw new Error('unavailable');
        return [count];
      },
    };
    const replies: unknown[] = [];
    await heard({ base }, discoveredAppFromRow, (reply: unknown) => replies.push(reply), () => false, async () => null);
    expect(seenOpts).toEqual({ allowZero: false });
    expect(replies).toMatchObject([{ ok: true, apps: [{ peopleSharing: expected }] }]);
  }

  const checkSharing = new Function('handle', 'msg', 'sendResponse',
    `return (async () => { switch ('dweb/base-host/check-sharing') {
      ${section("case 'dweb/base-host/check-sharing':", "case 'dweb/base-host/rotate-app-authority':")}
    } })();`);
  for (const count of [0, 2, null]) {
    const replies: unknown[] = [];
    await checkSharing(
      { base: { checkSeederCount: async () => count } },
      { uri: `peerd://${hash}` },
      (reply: unknown) => replies.push(reply),
    );
    expect(replies).toEqual([{ ok: true, count }]);
  }
  const errReplies: unknown[] = [];
  await checkSharing(
    { base: { checkSeederCount: async () => { throw new Error('timeout'); } } },
    { uri: `peerd://${hash}` },
    (reply: unknown) => errReplies.push(reply),
  );
  expect(errReplies).toEqual([{ ok: false, error: 'sharing-check-failed' }]);
});

test('info reports identitySaved true only when the live handle uses the saved vault identity', async () => {
  const idbRows = new Map<string, any>();
  const idb = {
    get: async (store: string, key: string) => idbRows.get(`${store}:${key}`) ?? null,
    put: async (store: string, row: any) => { idbRows.set(`${store}:${row.key}`, row); },
  };
  let vaultLocked = true;
  let vaultSecret: string | null = null;
  let syncState: any = null;
  const custodyPort = { name: 'dweb-custody' };
  const callKernelEffect = async (op: string, args: any = {}) => {
    if (op === 'identity/has-vault-seed') {
      return {
        ok: true,
        hasSeed: vaultSecret !== null,
        syncState,
        locked: vaultLocked,
        lockSeq: 1,
        connectionId: 'conn-1',
      };
    }
    if (vaultLocked) return { ok: false, error: 'vault-locked' };
    if (op === 'identity/read') return { ok: true, value: vaultSecret };
    if (op === 'identity/create') {
      vaultSecret = args.value;
      const parsed = JSON.parse(args.value);
      const imported = await importSigningKeyFromMaterial({
        seed: parsed.seed, pub: parsed.pub, source: 'vault-migrated',
      });
      syncState = { status: 'ready', did: imported.did };
      return { ok: true };
    }
    throw new Error(`unexpected effect ${op}`);
  };
  const client = {
    available: true,
    BASE_TOPIC: 'peerd-base',
    identityMaterial: loadIdentityMaterial,
    generateIdentity,
    joinBaseNetwork: async ({ identity }: { identity: { did: string } }) => ({
      url: 'wss://example.invalid',
      room: { rendezvous: () => 'up' },
      base: {
        did: identity.did,
        start: () => {},
        onDwappAnnounce: () => {},
        snapshot: () => ({
          lobby: 'peerd-base', peers: [], peerCount: 0, linkedCount: 0,
          presentCount: 0, dhtSize: 0, announcedHashes: [],
        }),
      },
      close: () => {},
    }),
  };
  const lifecycleSrc = section(
    'const baseLifecycle = makeStartStopBarrier({',
    'const start = () => baseLifecycle.start();',
  );
  const infoSrc = section(
    'const info = () => {',
    '// The feature host is the only lifecycle owner.',
  );
  const host = new Function(
    'makeStartStopBarrier', 'loadDweb', 'refreshPeerPolicy', 'discoverySettings',
    'callKernelEffect', 'importSigningKeyFromMaterial', 'idb', 'DWEB_SIGNING_KEY_STORE',
    'identityFromSigningKeyRecord', 'loadVerifiedMigratedSigningKey', 'vaultSeqFence',
    'custodyPort', 'reseedNotifier', 'peerPolicy', 'policyMeshes', 'swCall',
    'startNotifications', 'selfHost', 'rooms', 'roomLiveness', 'contentOwnership',
    'shareRollbacks', 'log', 'warn',
    `let handle = null;
     let vaultLockedMode = false;
     let browsingIdentityOnly = false;
     let identitySaved = false;
     let vaultUnlockEpoch = 0;
     let meshGeneration = 0;
     let policyTimer = null;
     const suspendPrivateWork = () => { vaultLockedMode = true; vaultUnlockEpoch += 1; };
     ${lifecycleSrc}
     ${infoSrc}
     return {
       start: () => baseLifecycle.start(),
       stop: () => baseLifecycle.stop(),
       info,
     };`,
  )(
    makeStartStopBarrier,
    async () => client,
    async () => {},
    { refresh: async () => {}, enabled: () => true, invalidate: () => {} },
    callKernelEffect,
    importSigningKeyFromMaterial,
    idb,
    DWEB_SIGNING_KEY_STORE,
    identityFromSigningKeyRecord,
    loadVerifiedMigratedSigningKey,
    createWorkerVaultSeqFence(),
    custodyPort,
    { pending: () => false },
    { isBlocked: () => false },
    new Set(),
    async () => ({ accepted: true }),
    () => {},
    { start: async () => ({ running: false, reason: 'test' }), stop: async () => {} },
    new Map(),
    { clear: () => {} },
    { clear: () => {} },
    { clear: () => {} },
    () => {},
    () => {},
  );

  // 1. Stopped host never claims a saved identity.
  expect(host.info()).toMatchObject({ running: false, did: null, identitySaved: false });

  // 2. Locked vault without a verified saved key joins with a temporary ID -> identitySaved: false.
  await host.start();
  const tempInfo = host.info();
  expect(tempInfo.running).toBe(true);
  expect(typeof tempInfo.did).toBe('string');
  expect(tempInfo.identitySaved).toBe(false);

  // Even if the vault unlocks without restarting the host, the live ID is still the temporary one.
  vaultLocked = false;
  expect(host.info()).toMatchObject({ running: true, did: tempInfo.did, identitySaved: false });

  // 3. Restarting while unlocked uses the saved vault key -> identitySaved: true with a new DID.
  await host.stop();
  expect(host.info()).toMatchObject({ running: false, did: null, identitySaved: false });
  await host.start();
  const savedInfo = host.info();
  expect(savedInfo.running).toBe(true);
  expect(typeof savedInfo.did).toBe('string');
  expect(savedInfo.did).not.toBe(tempInfo.did);
  expect(savedInfo.identitySaved).toBe(true);

  // 4. Stopping clears the active handle -> identitySaved: false.
  await host.stop();
  expect(host.info()).toMatchObject({ running: false, did: null, identitySaved: false });

  // 5. Rejoining while locked with the verified migrated vault key keeps identitySaved: true.
  vaultLocked = true;
  await host.start();
  expect(host.info()).toMatchObject({ running: true, did: savedInfo.did, identitySaved: true });
  await host.stop();
});
