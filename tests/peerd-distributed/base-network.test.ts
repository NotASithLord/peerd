import { publishedAppHead } from '../../extension/offscreen/published-app-head.js';
import { describe, test, expect } from 'bun:test';
import { generateIdentity } from '../../extension/peerd-distributed/identity/keypair.js';
import { memoryPair } from '../../extension/peerd-distributed/transport/channel.js';
import { createSession } from '../../extension/peerd-distributed/transport/session.js';
import { createRoomMesh } from '../../extension/peerd-distributed/transport/mesh.js';
import { createBaseNetwork, PROVIDER_RENEW_INTERVAL_MS } from '../../extension/peerd-distributed/base-network.js';
import { PROVIDER_TTL_MS, PROVIDER_CLOCK_SKEW_MS } from '../../extension/peerd-distributed/dht/provider-store.js';

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (predicate: () => boolean, timeoutMs = 1_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await tick(10);
};

const link = async (
  a: any,
  b: any,
  hooks?: {
    onSendFromA?: (msg: any, next: () => Promise<void> | void) => Promise<void> | void;
    onSendFromB?: (msg: any, next: () => Promise<void> | void) => Promise<void> | void;
  },
) => {
  const [rawA, rawB] = memoryPair();
  const wrap = (ch: any, hook?: (msg: any, next: () => Promise<void> | void) => Promise<void> | void) => {
    if (!hook) return ch;
    const origSend = ch.send.bind(ch);
    return {
      ...ch,
      send: (msg: any, opts?: any) => hook(msg, () => origSend(msg, opts)),
    };
  };
  const ca = wrap(rawA, hooks?.onSendFromA);
  const cb = wrap(rawB, hooks?.onSendFromB);
  await Promise.all([
    createSession({ channel: ca, identity: a.identity }),
    createSession({ channel: cb, identity: b.identity }),
  ]);
  a.mesh.addLink(ca, b.identity.did);
  b.mesh.addLink(cb, a.identity.did);
  await a.base.node.dht.learn(b.identity.did);
  await b.base.node.dht.learn(a.identity.did);
};

const spawn = async (label: string, options: Record<string, any> = {}) => {
  const identity = await generateIdentity();
  const mesh = createRoomMesh({ roomId: 'base', identity });
  const base = await createBaseNetwork({ identity, mesh, meta: () => ({ name: label }), ...options });
  return { identity, mesh, base, label };
};

const clique = async (n: number, options = {}, hooks?: Parameters<typeof link>[2]) => {
  const peers = [];
  for (let i = 0; i < n; i++) peers.push(await spawn(`n${i}`, options));
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) await link(peers[i], peers[j], hooks);
  return peers;
};

test('an isolated seeder reads the original publisher bytes locally and honors revocation', async () => {
  const denied = new Set<string>();
  const publisher = await spawn('publisher');
  const seeder = await spawn('isolated-seeder', { userBlocked: (did: string) => denied.has(did) });
  try {
    const shared = await publisher.base.publishApp({ name: 'offline seed', entry: 'index.html',
      files: { 'index.html': '<h1>Original publisher</h1>', 'module.wasm': new Uint8Array([0,97,115,109,1,0,0,0]) } });
    const original = await publisher.base.fetchApp(shared.uri);
    await seeder.base.seedApp(original);
    publisher.base.close(); publisher.mesh.close();
    expect(seeder.mesh.peers()).toHaveLength(0);
    const local = await seeder.base.fetchApp(shared.uri);
    expect(local.payload).toEqual(original.payload);
    expect(local.manifest.publisher).toBe(publisher.identity.did);
    expect(local.providers).toEqual([seeder.identity.did]);
    expect(local.verifiedContributors).toEqual([]);
    const substituted = shared.uri.replace(publisher.identity.did, seeder.identity.did);
    await expect(seeder.base.fetchApp(substituted)).rejects.toThrow('publisher');
    const heldChunk = seeder.base.node.content.getChunk(original.manifest.chunks[0].hash)!;
    heldChunk[0] ^= 1;
    await expect(seeder.base.fetchApp(shared.uri)).rejects.toThrow('chunk verification failed');
    heldChunk[0] ^= 1;
    denied.add(publisher.identity.did);
    await expect(seeder.base.fetchApp(shared.uri)).rejects.toThrow('publisher-user-blocked');
    denied.clear();
    await seeder.base.unshareApp({ publisher: publisher.identity.did, hash: shared.hash });
    await expect(seeder.base.fetchApp(shared.uri, { timeoutMs: 100 })).rejects.toThrow();
  } finally { for (const peer of [publisher, seeder]) { peer.base.close(); peer.mesh.close(); } }
});

test('local seeded reads reject a forged signature even when the address matches its hash', async () => {
  const publisher = await spawn('publisher');
  const seeder = await spawn('seeder');
  try {
    const shared = await publisher.base.publishApp({ name: 'signature test', entry: 'index.html', files: { 'index.html': 'test' } });
    const original = await publisher.base.fetchApp(shared.uri);
    const forged = structuredClone(original.manifest);
    forged.sig = (forged.sig[0] === 'A' ? 'B' : 'A') + forged.sig.slice(1);
    // The low-level content store is not a signature authority. The local read
    // boundary must verify even when an internal caller supplied the bytes.
    const hash = await seeder.base.seedApp({ manifest: forged, payload: original.payload });
    const uri = shared.uri.replace(shared.hash, hash);
    await expect(seeder.base.fetchApp(uri)).rejects.toThrow('signature invalid');
  } finally { for (const peer of [publisher, seeder]) { peer.base.close(); peer.mesh.close(); } }
});

describe('base network — the always-on lobby + sub-protocols', () => {
  test('unsupported discovery rollout profiles fail before acquiring mesh resources', async () => {
    const identity = await generateIdentity();
    let accesses = 0;
    const mesh = new Proxy({}, { get() { accesses++; throw new Error('mesh acquired'); } });
    await expect(createBaseNetwork({ identity, mesh, discoveryDisseminationProfile: 'unknown' as any }))
      .rejects.toThrow('unsupported discovery dissemination profile');
    expect(accesses).toBe(0);
  });

  test('global presence: every node sees every other on the lobby', async () => {
    const peers = await clique(5);
    for (const p of peers) p.base.presence.announce();
    await waitFor(() => peers.every((p) => p.base.presence.list().length >= 4));
    for (const p of peers) expect(p.base.presence.list().length).toBeGreaterThanOrEqual(4);
    for (const p of peers) p.base.close();
  });

  test('a sub-protocol broadcasts, direct-messages, and tracks its own members', async () => {
    const peers = await clique(4);
    const subs = peers.map((p) => p.base.joinSubProtocol('commons'));
    const gotMsg: Record<string, any[]> = {}; const gotDirect: Record<string, any[]> = {};
    subs.forEach((s, i) => { gotMsg[i] = []; gotDirect[i] = []; s.onMessage((m: any) => gotMsg[i].push(m.data)); s.onDirect((m: any) => gotDirect[i].push(m.data)); });
    await waitFor(() => subs.every((s) => s.peers().length >= 3));

    // membership: everyone sees the other 3 on "commons"
    for (const s of subs) expect(s.peers().length).toBeGreaterThanOrEqual(3);

    // broadcast from node0 reaches the other members
    await subs[0].broadcast({ hello: 'commons' });
    await waitFor(() => [1, 2, 3].every((i) => gotMsg[i]
      .some((message) => message.hello === 'commons')));
    for (let i = 1; i < 4; i++) expect(gotMsg[i]).toContainEqual({ hello: 'commons' });

    // a private direct message goes to exactly one member
    subs[0].send(peers[2].identity.did, { secret: 'for n2' });
    await waitFor(() => gotDirect[2].some((message) => message.secret === 'for n2'));
    expect(gotDirect[2]).toContainEqual({ secret: 'for n2' });
    expect(gotDirect[1]).toHaveLength(0); // not broadcast — only n2 got it
    for (const p of peers) p.base.close();
  });

  test('dwapp discovery: a card streams to subscribed peers (default-subscribe on connect)', async () => {
    const peers = await clique(4);
    for (const p of peers) p.base.start();   // discovery.subscribeAll() over the clique
    await tick(60);
    const heard: Record<string, any[]> = {};
    peers.forEach((p, i) => { heard[i] = []; p.base.onDwappAnnounce((a: any) => heard[i].push(a)); });
    const based_on = { publisher: peers[2].identity.did, dwapp_id: 'a'.repeat(64), version_id: 'v0' };
    const { dwapp_id } = await peers[0].base.publishMeta({
      based_on, changes: 'Adds shortcuts.',
      slug: 'commons', name: 'commons', head: { version_id: 'v1', content_addr: 'peerd://pub/h', size: 1 },
    });
    await waitFor(() => [1, 2, 3].every((i) => heard[i]
      .some((a) => a.dwapp_id === dwapp_id)));
    for (let i = 1; i < 4; i++) expect(heard[i].some((a) => a.dwapp_id === dwapp_id)).toBe(true);
    expect((await peers[1].base.findDwapp(dwapp_id))?.value.name).toBe('commons');
    expect(peers[1].base.heardDwapps()).toContainEqual(expect.objectContaining({
      dwapp_id, based_on, changes: 'Adds shortcuts.',
    }));
    for (const p of peers) p.base.close();
  });

  test('dwapp discovery: a cold late joiner gets the whole Library on connect (no publisher known)', async () => {
    // The exact bug from the original report: a peer browsing Discover knows
    // neither publisher nor id, so the DHT can't help. It SUBSCRIBES on connect
    // and the sharer answers with a snapshot — heardDwapps populates with no
    // findDwapp(publisher) call at all.
    const sharer = await spawn('sharer');
    sharer.base.start();
    const { dwapp_id } = await sharer.base.publishMeta({
      slug: 'tictactoe', name: 'tic tac toe', head: { version_id: 'v1', content_addr: 'peerd://pub/t', size: 1 },
    });

    const late = await spawn('late');
    late.base.start();
    expect(late.base.heardDwapps()).toHaveLength(0); // hasn't asked anyone yet
    await link(sharer, late);                         // newcomer subscribes; sharer snapshots
    await waitFor(() => late.base.heardDwapps()
      .some((a: any) => a.dwapp_id === dwapp_id));

    const heard = late.base.heardDwapps();
    expect(heard.some((a: any) => a.dwapp_id === dwapp_id)).toBe(true);
    expect(heard.find((a: any) => a.dwapp_id === dwapp_id)?.name).toBe('tic tac toe');
    [sharer, late].forEach((p) => p.base.close());
  });

  test('ban: a publisher we ban is dropped, blocklisted, and cannot re-enter our Library', async () => {
    const a = await spawn('a');
    const b = await spawn('b');
    a.base.start(); b.base.start();
    await link(a, b);
    await tick(40);
    const { dwapp_id } = await a.base.publishMeta({
      slug: 'spammy', name: 'spammy', head: { version_id: 'v1', content_addr: 'peerd://a/x', size: 1 },
    });
    await waitFor(() => b.base.heardDwapps()
      .some((r: any) => r.dwapp_id === dwapp_id));
    expect(b.base.heardDwapps().some((r: any) => r.dwapp_id === dwapp_id)).toBe(true);
    b.base.ban(a.identity.did, 'spam');
    expect(b.base.heardDwapps().some((r: any) => r.dwapp_id === dwapp_id)).toBe(false);
    [a, b].forEach((p) => p.base.close());
  });
});


test('Discover counts known online seeders for the exact version', async () => {
  const blocked = new Set<string>();
  const publisher = await spawn('publisher');
  const seeder = await spawn('seeder');
  const reader = await spawn('reader', { userBlocked: (did: string) => blocked.has(did) });
  try {
    await link(publisher, reader);
    await link(seeder, reader);
    const app = await publisher.base.publishApp({ name: 'Shared app', entry: 'index.html', files: { 'index.html': 'first version' } });
    const other = await publisher.base.publishApp({ name: 'Shared app', entry: 'index.html', files: { 'index.html': 'second version' } });
    const content = await publisher.base.fetchApp(app.uri);
    await seeder.base.seedApp(content);
    await publisher.base.announceProvider(app.uri);
    await publisher.base.announceProvider(other.uri);
    await seeder.base.announceProvider(app.uri);
    expect(await reader.base.knownSeederCounts([app, other])).toEqual([2, 1]);
    expect(await reader.base.knownSeederCounts([app, { uri: 'invalid' }])).toEqual([2, null]);
    expect(await seeder.base.knownSeederCounts([app, other])).toEqual([1, null]);
    blocked.add(seeder.identity.did);
    expect(await reader.base.knownSeederCounts([app])).toEqual([1]);
    blocked.clear();
    reader.mesh.removeLink(seeder.identity.did);
    expect(await reader.base.knownSeederCounts([app])).toEqual([1]);
    await seeder.base.unshareApp({ publisher: publisher.identity.did, hash: app.hash });
    expect(await seeder.base.knownSeederCounts([app])).toEqual([null]);
  } finally {
    for (const peer of [publisher, seeder, reader]) peer.base.close();
  }
});

// why: drive the real maintenance callback without waiting half an hour.
const startMaintenance = (peers: Awaited<ReturnType<typeof clique>>) => {
  const timers: Array<() => Promise<unknown>> = [];
  const original = globalThis.setInterval;
  (globalThis as any).setInterval = (fn: () => Promise<unknown>, ms: number) => {
    if (ms === 12_000) timers.push(fn);
    return -1;
  };
  try {
    for (const peer of peers) peer.base.start();
    expect(timers).toHaveLength(peers.length);
  } finally { globalThis.setInterval = original; }
  return () => Promise.all(timers.map(run => run()));
};

test('a count read finishes while the scheduled provider lookup waits', async () => {
  let clock = Date.now();
  const held = Promise.withResolvers<void>();
  let waiting = false;
  let delay = false;
  const peers = await clique(2, { now: () => clock }, {
    onSendFromA: async (msg, next) => {
      if (delay && msg.body?.resp?.t === 'PROVIDERS') {
        waiting = true;
        await held.promise;
        waiting = false;
      }
      return next();
    },
  });
  const [maker, reader] = peers;
  try {
    const maintain = startMaintenance([reader]);
    const app = await maker.base.publishApp({ name: 'Timer', entry: 'index.html', files: { 'index.html': 'timer' } });
    await maker.base.announceProvider(app.uri);
    const poll = () => reader.base.knownSeederCounts([app], { allowZero: false });
    expect(await poll()).toEqual([1]);
    delay = true;
    clock += PROVIDER_RENEW_INTERVAL_MS;
    const pending = maintain();
    await waitFor(() => waiting);
    expect(waiting).toBe(true);
    const start = performance.now();
    expect(await poll()).toEqual([1]);
    expect(performance.now() - start).toBeLessThan(1000);
    expect(waiting).toBe(true);
    held.resolve();
    await pending;
  } finally {
    held.resolve();
    for (const peer of peers) peer.base.close();
  }
});

test('sharing counts reach all 16 readers and survive two claim lifetimes', async () => {
  const { byDistanceTo, keyOf, nodeIdOf } = await import('../../extension/peerd-distributed/dht/distance.js');
  let clock = Date.now();
  const start = clock;
  let lookups = 0;
  const count = (msg: any, next: () => void) => {
    if (msg.body?.msg?.t === 'GET_PROVIDERS') lookups++;
    return next();
  };
  const peers = await clique(16, { now: () => clock }, { onSendFromA: count, onSendFromB: count });
  const [maker, otherMaker, ...receivers] = peers;
  try {
    const maintain = startMaintenance(peers);
    const apps = await Promise.all(Array.from({ length: 8 }, async (_, i) => {
      const publisher = peers[i % 2].base;
      const app = await publisher.publishApp({ name: 'Shared', entry: 'index.html', files: { 'index.html': `shared ${i}` } });
      await publisher.announceProvider(app.uri);
      return { ...app, content: await publisher.fetchApp(app.uri) };
    }));
    const poll = () => Promise.all(peers.map(({ base }) => base.knownSeederCounts(apps, { allowZero: false })));
    expect((await poll()).flat()).toEqual(Array(128).fill(1));

    // why: senders skip themselves. A reader past the ninth place gets no direct updates.
    const [app] = apps;
    const ranked = byDistanceTo(await keyOf(new TextEncoder().encode(app.uri)),
      await Promise.all(peers.map(async peer => ({ peer, id: await nodeIdOf(peer.identity.did) }))));
    const outside = ranked.slice(9).find(({ peer }) => peer !== maker && peer !== otherMaker)!.peer;
    for (const release of apps) {
      await Promise.all(receivers.map(async ({ base }) => {
        await base.seedApp(release.content);
        await base.announceProvider(release.uri);
      }));
    }
    expect((await poll())[peers.indexOf(outside)][0]).toBe(2);
    lookups = 0;
    let activeTicks = 0;
    // why: run the 30 second read and the 12 second tick together at each renewal.
    for (let elapsed = 6_000; elapsed <= 2 * PROVIDER_TTL_MS; elapsed += 6_000) {
      clock = start + elapsed;
      const before = lookups;
      const [counts] = await Promise.all([
        elapsed % 30_000 === 0 ? poll() : null,
        elapsed % 12_000 === 0 ? maintain() : null,
      ]);
      if (lookups > before) activeTicks++;
      if (counts && elapsed >= PROVIDER_RENEW_INTERVAL_MS) expect(counts.flat()).toEqual(Array(128).fill(15));
      if (elapsed === PROVIDER_RENEW_INTERVAL_MS) {
        expect(activeTicks).toBeGreaterThan(1);
        expect(lookups).toBeGreaterThanOrEqual(128 * 8);
      }
    }
    await outside.base.unshareApp({ publisher: maker.identity.did, hash: app.hash });
    expect((await poll()).map(row => row[0])).toEqual(Array(16).fill(14));
    await outside.base.seedApp(app.content);
    await outside.base.announceProvider(app.uri);
    for (let i = 0; i < 25; i++) { clock += 12_000; await maintain(); }
    expect((await poll()).flat()).toEqual(Array(128).fill(15));
  } finally {
    for (const peer of peers) peer.base.close();
  }
}, 120_000);

test('B01: cache miss stays unknown, late joiner refreshes exact release, and idle links never infer a provider', async () => {
  let clock = 1000;
  const publisher = await spawn('publisher', { now: () => clock });
  const joiner = await spawn('joiner', { now: () => clock });
  const idle = await spawn('idle', { now: () => clock });
  try {
    // Publisher publishes BEFORE joiner connects; cold joiner has no peers yet.
    const app = await publisher.base.publishApp({ name: 'Late app', entry: 'index.html', files: { 'index.html': 'v1' } });
    await publisher.base.announceProvider(app.uri);
    const unshared = { uri: `peerd://${publisher.identity.did}/${'f'.repeat(64)}`, publisher: publisher.identity.did };
    const wrongMaker = { uri: `peerd://${idle.identity.did}/${app.hash}`, publisher: idle.identity.did };

    // Cold cache miss with no peers must stay unknown (null), never false zero.
    expect(await joiner.base.knownSeederCounts([app])).toEqual([null]);

    // Link joiner to publisher AFTER publisher already announced: first read refreshes claims -> 1.
    await link(publisher, joiner);
    expect(await joiner.base.knownSeederCounts([app])).toEqual([1]);

    // Idle connection and wrong maker/release must not infer a provider:
    // batch reads stay uncertain (null), and single-release checks confirm 0.
    await link(idle, joiner);
    expect(await joiner.base.knownSeederCounts([unshared, wrongMaker])).toEqual([null, null]);
    expect(await joiner.base.checkSeederCount(unshared)).toBe(0);
    expect(await joiner.base.checkSeederCount(wrongMaker)).toBe(0);

    // T08 count progression: 1 -> 2 as joiner adds, -> 1 as joiner leaves past expiry, -> 2 on rejoin.
    const content = await joiner.base.fetchApp(app.uri, { timeoutMs: 500 });
    await joiner.base.seedApp(content);
    await joiner.base.announceProvider(app.uri);
    expect(await publisher.base.knownSeederCounts([app])).toEqual([2]);
    expect(await joiner.base.knownSeederCounts([app])).toEqual([2]);

    publisher.mesh.removeLink(joiner.identity.did);
    clock += 61 * 60_000;
    await publisher.base.refreshProviders();
    expect(await publisher.base.knownSeederCounts([app])).toEqual([1]);

    await link(publisher, joiner);
    await joiner.base.announceProvider(app.uri);
    expect(await publisher.base.knownSeederCounts([app])).toEqual([2]);
  } finally {
    for (const peer of [publisher, joiner, idle]) peer.base.close();
  }
});

test('B01: empty check invalidates when peer set changes and expired claims stay unknown until refreshed', async () => {
  let clock = 1000;
  const maker = await spawn('maker', { now: () => clock });
  const idle = await spawn('idle', { now: () => clock });
  const reader = await spawn('reader', { now: () => clock });
  try {
    const app = await maker.base.publishApp({ name: 'Published early', entry: 'index.html', files: { 'index.html': 'early' } });
    await maker.base.announceProvider(app.uri);

    // 1) Check with only an idle peer linked -> confirmed 0.
    await link(idle, reader);
    expect(await reader.base.knownSeederCounts([app])).toEqual([0]);

    // Link the maker who had ALREADY published it (clock unchanged, well within 30s).
    // Peer-set change must invalidate the empty check and refresh -> 1.
    await link(maker, reader);
    expect(await reader.base.knownSeederCounts([app])).toEqual([1]);
    const fetched = await reader.base.fetchApp(app.uri, { timeoutMs: 500 });
    expect(fetched.manifest.publisher).toBe(maker.identity.did);

    // 2) Claim expires just after a positive check (still inside 30s checkTtl).
    // Advance close to expiry so reader runs a positive check, then step 15s past TTL.
    clock += PROVIDER_TTL_MS - 10_000;
    expect(await reader.base.knownSeederCounts([app])).toEqual([1]);
    clock += 15_000; // old claim expired (TTL + 5s), only 15s since the positive check
    // Expired claim must be unknown (null) before a fresh check, never stale empty [].
    const { toHex, utf8 } = await import('../../extension/shared/bundle/bytes.js');
    const appKey = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(app.uri))));
    expect(reader.base.dht.cachedProviders(appKey)).toBeNull();
    // Right after expiry, maker returns an empty list while still serving over the direct link.
    // Count must never be 0 while download works, and must stay unknown (null) without a signed claim.
    expect(await reader.base.knownSeederCounts([app])).toEqual([null]);
    const fetchedAfterExpiry = await reader.base.fetchApp(app.uri, { timeoutMs: 500 });
    expect(fetchedAfterExpiry.manifest.publisher).toBe(maker.identity.did);
    expect(await reader.base.knownSeederCounts([app])).toEqual([null]);
    // Maker renews locally (without pushing ADD_PROVIDER to reader): reader must run a fresh check -> 1.
    reader.mesh.removeLink(maker.identity.did);
    await maker.base.refreshProviders();
    await link(maker, reader);
    expect(await reader.base.knownSeederCounts([app])).toEqual([1]);

    // When maker is disconnected and the claim expires, reader must return null (unknown), never 0.
    reader.mesh.removeLink(maker.identity.did);
    reader.mesh.removeLink(idle.identity.did);
    clock += 61 * 60_000;
    expect(await reader.base.knownSeederCounts([app])).toEqual([null]);
  } finally {
    for (const peer of [maker, idle, reader]) peer.base.close();
  }
});

test('B01: started maker renews before expiry across publish-before-link, and withdrawal confirms zero', async () => {
  let clock = 1000;
  const maker = await spawn('maker', { now: () => clock });
  const reader = await spawn('reader', { now: () => clock });
  try {
    maker.base.start();
    reader.base.start();
    // Publish before linking, then advance clock to 59m50s before linking.
    const app = await maker.base.publishApp({ name: 'Started early', entry: 'index.html', files: { 'index.html': 'live' } });
    await maker.base.announceProvider(app.uri);
    clock += 59 * 60_000 + 50_000;
    await link(maker, reader);
    expect(await reader.base.knownSeederCounts([app])).toEqual([1]);

    // Step past the original 60m expiry: live maker renewed before expiry so count stays 1, never 0.
    clock += 15_000;
    const countAfterExpiry = await reader.base.knownSeederCounts([app]);
    const downloaded = await reader.base.fetchApp(app.uri, { timeoutMs: 500 });
    expect(downloaded.manifest.publisher).toBe(maker.identity.did);
    expect(countAfterExpiry).not.toEqual([0]);
    expect(countAfterExpiry).toEqual([1]);
    expect(await reader.base.knownSeederCounts([app])).toEqual([1]);

    // Even across a later 61m jump while linked, a live started maker renews on demand and keeps 1.
    clock += 61 * 60_000;
    expect(await reader.base.knownSeederCounts([app])).toEqual([1]);
    expect((await reader.base.fetchApp(app.uri, { timeoutMs: 500 })).manifest.publisher).toBe(maker.identity.did);

    // After confirmed withdrawal, count drops to 0 and download fails.
    await maker.base.unshareApp({ publisher: maker.identity.did, hash: app.hash });
    expect(await reader.base.knownSeederCounts([app])).toEqual([0]);
    await expect(reader.base.fetchApp(app.uri, { timeoutMs: 300 })).rejects.toThrow();
  } finally {
    for (const peer of [maker, reader]) peer.base.close();
  }
});

test('B01: withdraw then re-share same URI without changing links never shows 0 for any of nine readers', async () => {
  let clock = 1000;
  const maker = await spawn('maker', { now: () => clock });
  const readers = await Promise.all(Array.from({ length: 9 }, (_, i) => spawn(`reader-${i}`, { now: () => clock })));
  try {
    maker.base.start();
    for (const reader of readers) reader.base.start();
    const publishOpts = { name: 'Reshared app', entry: 'index.html', files: { 'index.html': 'live' } };
    const app = await maker.base.publishApp(publishOpts);
    await maker.base.announceProvider(app.uri);

    clock += 59 * 60_000 + 50_000;
    const all = [maker, ...readers];
    for (let i = 0; i < all.length; i++) {
      for (let j = i + 1; j < all.length; j++) await link(all[i], all[j]);
    }

    for (const reader of readers) {
      expect(await reader.base.knownSeederCounts([app])).toEqual([1]);
    }
    clock += 15_000;
    for (const reader of readers) {
      expect(await reader.base.knownSeederCounts([app])).toEqual([1]);
    }

    // Withdraw while staying connected; every reader confirms 0 and download fails.
    await maker.base.unshareApp({ publisher: maker.identity.did, hash: app.hash });
    for (const reader of readers) {
      expect(await reader.base.knownSeederCounts([app])).toEqual([0]);
    }
    for (const reader of readers) {
      await expect(reader.base.fetchApp(app.uri, { timeoutMs: 300 })).rejects.toThrow();
    }

    // One second later, re-share the exact same URI without changing links.
    // announceProvider sends ADD_PROVIDER only to the k=8 closest readers, leaving one outside.
    clock += 1_000;
    const reshared = await maker.base.publishApp({ ...publishOpts, created: app.created, expectedHash: app.hash });
    expect(reshared.uri).toBe(app.uri);
    await maker.base.announceProvider(reshared.uri);

    const { toHex, utf8 } = await import('../../extension/shared/bundle/bytes.js');
    const appKey = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(app.uri))));
    const outsideEight = readers.filter((reader) => !(reader.base.dht.cachedProviders(appKey) ?? []).includes(maker.identity.did));
    expect(outsideEight.length).toBeGreaterThanOrEqual(1);

    for (const stepMs of [0, 27_000]) {
      clock += stepMs;
      for (const reader of readers) {
        const before = await reader.base.knownSeederCounts([app]);
        const downloaded = await reader.base.fetchApp(app.uri, { timeoutMs: 500 });
        expect(downloaded.manifest.publisher).toBe(maker.identity.did);
        const after = await reader.base.knownSeederCounts([app]);
        expect(before).not.toEqual([0]);
        expect(after).not.toEqual([0]);
        expect(before).toEqual([1]);
        expect(after).toEqual([1]);
      }
    }
  } finally {
    for (const peer of [maker, ...readers]) peer.base.close();
  }
});

test('B01: re-share before background announcement finishes never shows 0 while download works', async () => {
  let clock = 1000;
  const maker = await spawn('maker', { now: () => clock });
  const reader = await spawn('reader', { now: () => clock });
  try {
    const publishOpts = { name: 'Pending announce', entry: 'index.html', files: { 'index.html': 'live' } };
    const app = await maker.base.publishApp(publishOpts);
    await maker.base.announceProvider(app.uri);
    await link(maker, reader);
    expect(await reader.base.knownSeederCounts([app])).toEqual([1]);

    await maker.base.unshareApp({ publisher: maker.identity.did, hash: app.hash });
    expect(await reader.base.knownSeederCounts([app])).toEqual([0]);

    // Pause background announceProvider so bytes are served before any signed claim is stored.
    const origAnnounce = maker.base.node.dht.announceProvider;
    let releaseAnnounce!: () => void;
    const hold = new Promise<void>((resolve) => { releaseAnnounce = resolve; });
    maker.base.node.dht.announceProvider = async (key: string, entry: any, opts: any) => {
      await hold;
      return origAnnounce(key, entry, opts);
    };

    clock += 1_000;
    const reshared = await maker.base.publishApp({ ...publishOpts, created: app.created, expectedHash: app.hash });
    expect(reshared.uri).toBe(app.uri);

    const duringAnnounce = await reader.base.knownSeederCounts([app]);
    const downloaded = await reader.base.fetchApp(app.uri, { timeoutMs: 500 });
    expect(downloaded.manifest.publisher).toBe(maker.identity.did);
    expect(duringAnnounce).toEqual([null]);

    releaseAnnounce();
    maker.base.node.dht.announceProvider = origAnnounce;
    await maker.base.announceProvider(reshared.uri);
    expect(await reader.base.knownSeederCounts([app])).toEqual([1]);
  } finally {
    for (const peer of [maker, reader]) peer.base.close();
  }
});

test('B01: empty reply after expiry stays unknown while live and drops to 0 only after withdrawal', async () => {
  let clock = 1000;
  const maker = await spawn('maker', { now: () => clock });
  const reader = await spawn('reader', { now: () => clock });
  try {
    const app = await maker.base.publishApp({ name: 'Expiry withdrawal', entry: 'index.html', files: { 'index.html': 'bytes' } });
    await maker.base.announceProvider(app.uri);
    clock += PROVIDER_TTL_MS - 10_000;
    await link(maker, reader);
    expect(await reader.base.knownSeederCounts([app])).toEqual([1]);

    // Both copies expire without renewal; maker returns an empty provider list while still serving.
    clock += 15_000;
    expect(await reader.base.knownSeederCounts([app])).toEqual([null]);
    const dl = await reader.base.fetchApp(app.uri, { timeoutMs: 500 });
    expect(dl.manifest.publisher).toBe(maker.identity.did);
    expect(await reader.base.knownSeederCounts([app])).toEqual([null]);

    // Confirmed withdrawal (current service check fails) turns unknown into 0 and download fails.
    await maker.base.unshareApp({ publisher: maker.identity.did, hash: app.hash });
    expect(await reader.base.knownSeederCounts([app])).toEqual([0]);
    await expect(reader.base.fetchApp(app.uri, { timeoutMs: 300 })).rejects.toThrow();
  } finally {
    for (const peer of [maker, reader]) peer.base.close();
  }
});

test('B01: parent-commit maker returning provider IDs without signed claims stays unknown, never 0 or 1', async () => {
  const maker = await spawn('parent-maker');
  const reader = await spawn('new-reader');
  try {
    const app = await maker.base.publishApp({ name: 'Legacy maker app', entry: 'index.html', files: { 'index.html': 'legacy' } });
    await maker.base.announceProvider(app.uri);
    // Simulate parent commit GET_PROVIDERS response: provider IDs only, no `claims` array.
    const origHandle = maker.base.node.dht.handle;
    maker.base.node.dht.handle = async (from: string, msg: any) => {
      const resp = await origHandle(from, msg);
      if (msg?.t === 'GET_PROVIDERS' && resp?.t === 'PROVIDERS') {
        const { claims: _omitted, ...legacyResp } = resp;
        return legacyResp;
      }
      return resp;
    };
    await link(maker, reader);
    // Repeated reads must stay unknown (null), never false 0 and never counting an unsigned ID.
    expect(await reader.base.knownSeederCounts([app])).toEqual([null]);
    expect(await reader.base.knownSeederCounts([app])).toEqual([null]);
    // Download still works via the direct link / referral.
    const fetched = await reader.base.fetchApp(app.uri, { timeoutMs: 500 });
    expect(fetched.manifest.publisher).toBe(maker.identity.did);
  } finally {
    for (const peer of [maker, reader]) peer.base.close();
  }
});

test('B01: unshare while maker stays connected stops original and new readers from counting stale relayed claims', async () => {
  const maker = await spawn('maker');
  const reader1 = await spawn('reader1');
  const reader2 = await spawn('reader2');
  try {
    await link(maker, reader1);
    const app = await maker.base.publishApp({ name: 'Withdrawn app', entry: 'index.html', files: { 'index.html': 'bye' } });
    await maker.base.announceProvider(app.uri);
    expect(await reader1.base.knownSeederCounts([app])).toEqual([1]);

    // Maker withdraws while STAYING CONNECTED to reader1.
    await maker.base.unshareApp({ publisher: maker.identity.did, hash: app.hash });

    // A new reader linked to both reader1 (relayer of stale claim) and maker checks current service -> 0.
    await link(reader1, reader2);
    await link(maker, reader2);
    expect(await reader2.base.knownSeederCounts([app])).toEqual([0]);
    await expect(reader2.base.fetchApp(app.uri, { timeoutMs: 300 })).rejects.toThrow();

    // Original reader1 also checks current service while maker stays connected -> 0.
    expect(await reader1.base.knownSeederCounts([app])).toEqual([0]);
  } finally {
    for (const peer of [maker, reader1, reader2]) peer.base.close();
  }
});

test('B01: relayed claim without a current-service channel stays unknown after unshare', async () => {
  const maker = await spawn('maker');
  const reader1 = await spawn('reader1');
  const unlinkedReader = await spawn('unlinked-reader');
  try {
    await link(maker, reader1);
    const app = await maker.base.publishApp({ name: 'Relayed withdrawn app', entry: 'index.html', files: { 'index.html': 'bye' } });
    await maker.base.announceProvider(app.uri);
    expect(await reader1.base.knownSeederCounts([app])).toEqual([1]);

    // Maker withdraws while staying connected to reader1; unlinkedReader links only to reader1
    // and hears maker via presence, so it cannot verify current service on maker -> null.
    await maker.base.unshareApp({ publisher: maker.identity.did, hash: app.hash });
    await link(reader1, unlinkedReader);
    maker.base.presence.announce();
    await waitFor(() => unlinkedReader.base.presence.list().some((p: any) => p.did === maker.identity.did));
    expect(await unlinkedReader.base.knownSeederCounts([app])).toEqual([null]);
  } finally {
    for (const peer of [maker, reader1, unlinkedReader]) peer.base.close();
  }
});

test('B01: newer signed claim arriving while GET_PROVIDERS is paused overrides prior absence check (3 runs)', async () => {
  const { toHex, utf8 } = await import('../../extension/shared/bundle/bytes.js');
  for (let run = 0; run < 3; run++) {
    let clock = 1000 + run * 10_000;
    const maker = await spawn(`maker-r${run}`, { now: () => clock });
    const reader = await spawn(`reader-r${run}`, { now: () => clock });
    try {
      maker.base.start();
      reader.base.start();
      await link(maker, reader);
      const publishOpts = { name: `Paused reshare ${run}`, entry: 'index.html', files: { 'index.html': `live-${run}` } };
      const app = await maker.base.publishApp(publishOpts);
      await maker.base.announceProvider(app.uri);
      expect(await reader.base.knownSeederCounts([app])).toEqual([1]);

      // Withdraw while staying connected.
      await maker.base.unshareApp({ publisher: maker.identity.did, hash: app.hash });

      // Pause GET_PROVIDERS on maker after NOMANIFEST triggers the follow-up lookup.
      const origHandle = maker.base.node.dht.handle;
      let arrived!: () => void;
      let release!: () => void;
      const getProvidersArrived = new Promise<void>((resolve) => { arrived = resolve; });
      const getProvidersGate = new Promise<void>((resolve) => { release = resolve; });
      let pausedOnce = false;
      maker.base.node.dht.handle = async (from: string, msg: any) => {
        if (!pausedOnce && msg?.t === 'GET_PROVIDERS') {
          pausedOnce = true;
          arrived();
          await getProvidersGate;
        }
        return origHandle(from, msg);
      };

      const countPromise = reader.base.knownSeederCounts([app]);
      await getProvidersArrived;

      // Re-share the exact same URI and wait for announceProvider while GET_PROVIDERS is paused.
      const reshared = await maker.base.publishApp({ ...publishOpts, created: app.created, expectedHash: app.hash });
      expect(reshared.uri).toBe(app.uri);
      await maker.base.announceProvider(reshared.uri);

      const appKey = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(app.uri))));
      expect(reader.base.dht.cachedProviders(appKey)).toEqual([maker.identity.did]);
      const midDownload = await reader.base.fetchApp(app.uri, { timeoutMs: 500 });
      expect(midDownload.manifest.publisher).toBe(maker.identity.did);

      // Resume GET_PROVIDERS: the newer claim must be kept and probed, returning 1 (never 0).
      release();
      maker.base.node.dht.handle = origHandle;
      expect(await countPromise).toEqual([1]);

      // Follow-up download and count stay consistent.
      const afterDownload = await reader.base.fetchApp(app.uri, { timeoutMs: 500 });
      expect(afterDownload.manifest.publisher).toBe(maker.identity.did);
      expect(await reader.base.knownSeederCounts([app])).toEqual([1]);
    } finally {
      for (const peer of [maker, reader]) peer.base.close();
    }
  }
});

test('B01: conflicting newer claim after absence check followed by withdrawal returns null before next check confirms 0', async () => {
  let clock = 1000;
  const maker = await spawn('conflict-maker', { now: () => clock });
  const reader = await spawn('conflict-reader', { now: () => clock });
  try {
    maker.base.start();
    reader.base.start();
    await link(maker, reader);
    const publishOpts = { name: 'Conflict app', entry: 'index.html', files: { 'index.html': 'conflict' } };
    const app = await maker.base.publishApp(publishOpts);
    await maker.base.announceProvider(app.uri);
    expect(await reader.base.knownSeederCounts([app])).toEqual([1]);

    await maker.base.unshareApp({ publisher: maker.identity.did, hash: app.hash });

    const origHandle = maker.base.node.dht.handle;
    let arrived!: () => void;
    let release!: () => void;
    const getProvidersArrived = new Promise<void>((resolve) => { arrived = resolve; });
    const getProvidersGate = new Promise<void>((resolve) => { release = resolve; });
    let pausedOnce = false;
    maker.base.node.dht.handle = async (from: string, msg: any) => {
      if (!pausedOnce && msg?.t === 'GET_PROVIDERS') {
        pausedOnce = true;
        arrived();
        await getProvidersGate;
      }
      return origHandle(from, msg);
    };

    const countPromise = reader.base.knownSeederCounts([app]);
    await getProvidersArrived;

    // Re-share so a newer claim lands on reader, then withdraw again before re-probe runs.
    const reshared = await maker.base.publishApp({ ...publishOpts, created: app.created, expectedHash: app.hash });
    await maker.base.announceProvider(reshared.uri);
    await maker.base.unshareApp({ publisher: maker.identity.did, hash: app.hash });

    release();
    maker.base.node.dht.handle = origHandle;
    expect(await countPromise).toEqual([null]);
    expect(await reader.base.knownSeederCounts([app])).toEqual([0]);
  } finally {
    for (const peer of [maker, reader]) peer.base.close();
  }
});

test('B01: sharing again after a 10 second clock correction counts during a paused lookup', async () => {
  const clock = Date.now();
  let offset = 10_000;
  const maker = await spawn('maker', { now: () => clock + offset });
  const reader = await spawn('reader', { now: () => clock });
  const lookup = Promise.withResolvers<string>();
  const resume = Promise.withResolvers<void>();
  try {
    maker.base.start();
    reader.base.start();
    await link(maker, reader);
    const opts = { name: 'Clock correction', entry: 'index.html', files: { 'index.html': 'live' } };
    const app = await maker.base.publishApp(opts);
    await maker.base.announceProvider(app.uri);
    expect(await reader.base.knownSeederCounts([app])).toEqual([1]);
    await maker.base.unshareApp({ hash: app.hash });

    const handle = maker.base.node.dht.handle;
    maker.base.node.dht.handle = async (from: string, msg: any) => {
      if (msg?.t === 'GET_PROVIDERS') {
        lookup.resolve(msg.key);
        await resume.promise;
      }
      return handle(from, msg);
    };
    const count = reader.base.knownSeederCounts([app]);
    const key = await lookup.promise;
    expect(reader.base.dht.cachedProviders(key)).toBeNull();

    offset = 0;
    await maker.base.publishApp({ ...opts, created: app.created, expectedHash: app.hash });
    await maker.base.announceProvider(app.uri);
    const claim = () => reader.base.dht.cachedProviderClaims(key)?.get(maker.identity.did);
    expect(claim()?.ts).toBe(clock);
    resume.resolve();
    expect(await count).toEqual([1]);
    expect(claim()?.ts).toBe(clock);
  } finally {
    resume.resolve();
    for (const peer of [maker, reader]) { peer.base.close(); peer.mesh.close(); }
  }
});

test('B01: positive count re-checks claim expiry at return time and isolated makers require a current local claim', async () => {
  const { toHex, utf8 } = await import('../../extension/shared/bundle/bytes.js');
  // 1) Advance clock from 1ms before expiry to 1ms after expiry during the manifest request -> null, never 1.
  for (let run = 0; run < 3; run++) {
    let clock = 1000;
    const maker = await spawn(`expiry-maker-${run}`, { now: () => clock });
    const reader = await spawn(`expiry-reader-${run}`, { now: () => clock });
    try {
      await link(maker, reader);
      const app = await maker.base.publishApp({ name: 'Expiry race', entry: 'index.html', files: { 'index.html': `race-${run}` } });
      await maker.base.announceProvider(app.uri);
      const appKey = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(app.uri))));
      expect(await reader.base.knownSeederCounts([app])).toEqual([1]);

      // Advance to 1ms before the claim expiry.
      clock += PROVIDER_TTL_MS - 1;
      expect(reader.base.dht.cachedProviders(appKey)).toEqual([maker.identity.did]);

      // Advance across expiry (+2ms -> 1ms past expiry) during the manifest request.
      const origGetManifest = maker.base.node.content.getManifest;
      let jumped = false;
      maker.base.node.content.getManifest = (hash: string) => {
        if (!jumped && hash === app.hash) {
          jumped = true;
          clock += 2;
        }
        return origGetManifest(hash);
      };

      const result = await reader.base.knownSeederCounts([app]);
      maker.base.node.content.getManifest = origGetManifest;
      expect(jumped).toBe(true);
      expect(maker.base.dht.cachedProviders(appKey)).toBeNull();
      expect(reader.base.dht.cachedProviders(appKey)).toBeNull();
      expect(result).toEqual([null]);
    } finally {
      for (const peer of [maker, reader]) peer.base.close();
    }
  }
});

test('B01: isolated maker at 60m05s renews local claim when started, or returns null when unstarted', async () => {
  const { toHex, utf8 } = await import('../../extension/shared/bundle/bytes.js');
  for (let run = 0; run < 3; run++) {
    let clock = 1000;
    const startedMaker = await spawn(`isolated-started-${run}`, { now: () => clock });
    const unstartedMaker = await spawn(`isolated-unstarted-${run}`, { now: () => clock });
    try {
      startedMaker.base.start();
      const appStarted = await startedMaker.base.publishApp({ name: 'Started local', entry: 'index.html', files: { 'index.html': `s-${run}` } });
      await startedMaker.base.announceProvider(appStarted.uri);
      const startedKey = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(appStarted.uri))));

      const appUnstarted = await unstartedMaker.base.publishApp({ name: 'Unstarted local', entry: 'index.html', files: { 'index.html': `u-${run}` } });
      await unstartedMaker.base.announceProvider(appUnstarted.uri);
      const unstartedKey = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(appUnstarted.uri))));

      clock += 60 * 60_000 + 5_000;
      expect(startedMaker.base.dht.cachedProviders(startedKey)).toBeNull();
      expect(unstartedMaker.base.dht.cachedProviders(unstartedKey)).toBeNull();

      // Started isolated maker renews its local signed claim and returns 1.
      const startedCount = await startedMaker.base.knownSeederCounts([appStarted]);
      expect(startedCount).toEqual([1]);
      expect(startedMaker.base.dht.cachedProviders(startedKey)).toEqual([startedMaker.identity.did]);

      // Unstarted isolated maker has no current claim and must not count local content without one.
      const unstartedCount = await unstartedMaker.base.knownSeederCounts([appUnstarted]);
      expect(unstartedCount).toEqual([null]);
      expect(unstartedMaker.base.dht.cachedProviders(unstartedKey)).toBeNull();
    } finally {
      startedMaker.base.close();
      unstartedMaker.base.close();
    }
  }
});

test('B01 race 1: delayed empty GET_PROVIDERS reply after re-share re-checks maker and returns null (two peers and nine readers)', async () => {
  const { toHex, utf8, fromHex } = await import('../../extension/shared/bundle/bytes.js');
  const { byDistanceTo } = await import('../../extension/peerd-distributed/dht/distance.js');

  // 1) Two-peer reproduction: held empty GET_PROVIDERS reply + delayed announcement.
  {
    let clock = 1000;
    const maker = await spawn('r1-two-maker', { now: () => clock });
    const reader = await spawn('r1-two-reader', { now: () => clock });
    try {
      maker.base.start();
      reader.base.start();
      await link(maker, reader);
      const publishOpts = { name: 'Delayed empty reply', entry: 'index.html', files: { 'index.html': 'v1-two' } };
      const app = await maker.base.publishApp(publishOpts);
      await maker.base.announceProvider(app.uri);
      expect(await reader.base.knownSeederCounts([app])).toEqual([1]);

      await maker.base.unshareApp({ publisher: maker.identity.did, hash: app.hash });

      // Prepare the empty GET_PROVIDERS reply first, then hold delivery.
      const origHandle = maker.base.node.dht.handle;
      let prepared!: () => void;
      let releaseReply!: () => void;
      const replyPrepared = new Promise<void>((resolve) => { prepared = resolve; });
      const replyGate = new Promise<void>((resolve) => { releaseReply = resolve; });
      let heldOnce = false;
      maker.base.node.dht.handle = async (from: string, msg: any) => {
        const resp = await origHandle(from, msg);
        if (!heldOnce && msg?.t === 'GET_PROVIDERS') {
          heldOnce = true;
          prepared();
          await replyGate;
        }
        return resp;
      };

      const countPromise = reader.base.knownSeederCounts([app]);
      await replyPrepared;

      // Delay the new provider announcement until after the count settles.
      const origAnnounce = maker.base.node.dht.announceProvider;
      let releaseAnnounce!: () => void;
      const announceGate = new Promise<void>((resolve) => { releaseAnnounce = resolve; });
      maker.base.node.dht.announceProvider = async (key: string, entry: any, opts: any) => {
        await announceGate;
        return origAnnounce(key, entry, opts);
      };

      clock += 1_000;
      const reshared = await maker.base.publishApp({ ...publishOpts, created: app.created, expectedHash: app.hash });
      expect(reshared.uri).toBe(app.uri);
      const beforeDl = await reader.base.fetchApp(app.uri, { timeoutMs: 500 });
      expect(beforeDl.manifest.publisher).toBe(maker.identity.did);

      // Release the empty reply: reader must re-check maker and return null, never 0.
      releaseReply();
      maker.base.node.dht.handle = origHandle;
      expect(await countPromise).toEqual([null]);

      const afterDl = await reader.base.fetchApp(app.uri, { timeoutMs: 500 });
      expect(afterDl.manifest.publisher).toBe(maker.identity.did);

      releaseAnnounce();
      maker.base.node.dht.announceProvider = origAnnounce;
      await maker.base.announceProvider(reshared.uri);
      expect(await reader.base.knownSeederCounts([app])).toEqual([1]);
    } finally {
      for (const peer of [maker, reader]) peer.base.close();
    }
  }

  // 2) Nine-reader reproduction: eighth prepared empty GET_PROVIDERS reply held while maker re-shares to k=8 closest.
  {
    let clock = 1000;
    const maker = await spawn('r1-nine-maker', { now: () => clock });
    const readers = await Promise.all(Array.from({ length: 9 }, (_, i) => spawn(`r1-nine-reader-${i}`, { now: () => clock })));
    try {
      maker.base.start();
      for (const reader of readers) reader.base.start();
      const publishOpts = { name: 'Nine reader delayed reply', entry: 'index.html', files: { 'index.html': 'v1-nine' } };
      const app = await maker.base.publishApp(publishOpts);
      await maker.base.announceProvider(app.uri);
      const appKey = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(app.uri))));

      const all = [maker, ...readers];
      for (let i = 0; i < all.length; i++) {
        for (let j = i + 1; j < all.length; j++) await link(all[i], all[j]);
      }
      for (const reader of readers) {
        expect(await reader.base.knownSeederCounts([app])).toEqual([1]);
      }

      await maker.base.unshareApp({ publisher: maker.identity.did, hash: app.hash });

      // Pick the reader farthest from appKey so announceProvider (k=8) skips it deterministically.
      const ordered = byDistanceTo(
        fromHex(appKey),
        readers.map((reader) => ({ reader, id: reader.base.node.selfId })),
      ).map((item: any) => item.reader);
      const closestEight = ordered.slice(0, 8);
      const ninth = ordered[8];

      // Eight closest confirm 0; ninth still holds its old claim.
      for (const reader of closestEight) {
        expect(await reader.base.knownSeederCounts([app])).toEqual([0]);
      }
      expect(ninth.base.dht.cachedProviders(appKey)).toEqual([maker.identity.did]);

      // Hold the 8th prepared empty GET_PROVIDERS reply to ninth.
      let preparedCount = 0;
      let eighthPrepared!: () => void;
      let releaseEighth!: () => void;
      const eighthReady = new Promise<void>((resolve) => { eighthPrepared = resolve; });
      const eighthGate = new Promise<void>((resolve) => { releaseEighth = resolve; });
      const restores: Array<() => void> = [];
      for (const peer of [maker, ...closestEight]) {
        const origHandle = peer.base.node.dht.handle;
        restores.push(() => { peer.base.node.dht.handle = origHandle; });
        peer.base.node.dht.handle = async (from: string, msg: any) => {
          const resp = await origHandle(from, msg);
          if (from === ninth.identity.did && msg?.t === 'GET_PROVIDERS' && msg.key === appKey) {
            preparedCount += 1;
            if (preparedCount === 8) {
              eighthPrepared();
              await eighthGate;
            }
          }
          return resp;
        };
      }

      const countPromise = ninth.base.knownSeederCounts([app]);
      await eighthReady;

      // Maker re-shares the same URI; the 8 closest receive ADD_PROVIDER, ninth does not.
      clock += 1_000;
      const reshared = await maker.base.publishApp({ ...publishOpts, created: app.created, expectedHash: app.hash });
      expect(reshared.uri).toBe(app.uri);
      await maker.base.announceProvider(reshared.uri);
      for (const reader of closestEight) {
        expect(reader.base.dht.cachedProviders(appKey)).toEqual([maker.identity.did]);
      }
      expect(ninth.base.dht.cachedProviders(appKey)).toBeNull();
      const beforeDl = await ninth.base.fetchApp(app.uri, { timeoutMs: 500 });
      expect(beforeDl.manifest.publisher).toBe(maker.identity.did);

      // Release the held empty reply: ninth must re-check maker and return null, never 0.
      releaseEighth();
      for (const restore of restores) restore();
      expect(await countPromise).toEqual([null]);

      const afterDl = await ninth.base.fetchApp(app.uri, { timeoutMs: 500 });
      expect(afterDl.manifest.publisher).toBe(maker.identity.did);
      expect(await ninth.base.knownSeederCounts([app])).toEqual([1]);
    } finally {
      for (const peer of [maker, ...readers]) peer.base.close();
    }
  }
});

test('B01 race 2: slow third release in a batch re-checks earlier results before returning', async () => {
  const { toHex, utf8 } = await import('../../extension/shared/bundle/bytes.js');

  for (const delayAnnounce of [false, true]) {
    let clock = 1000;
    const maker = await spawn(`r2-maker-${delayAnnounce}`, { now: () => clock });
    const reader = await spawn(`r2-reader-${delayAnnounce}`, { now: () => clock });
    try {
      await link(maker, reader);
      const app1Opts = { name: 'Batch first', entry: 'index.html', files: { 'index.html': 'batch-1' } };
      const app1 = await maker.base.publishApp(app1Opts);
      const app2 = await maker.base.publishApp({ name: 'Batch second', entry: 'index.html', files: { 'index.html': 'batch-2' } });
      await maker.base.announceProvider(app1.uri);
      await maker.base.announceProvider(app2.uri);

      // Publish app3 30 s later so its claim stays live when app2 expires.
      clock += 30_000;
      const app3 = await maker.base.publishApp({ name: 'Batch third', entry: 'index.html', files: { 'index.html': 'batch-3' } });
      await maker.base.announceProvider(app3.uri);

      const key1 = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(app1.uri))));
      const key2 = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(app2.uri))));
      const key3 = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(app3.uri))));

      // Prime reader with app1 and app2, withdraw app1, and drop app3 from reader's cache so app3 runs GET_PROVIDERS.
      expect(await reader.base.knownSeederCounts([app1, app2])).toEqual([1, 1]);
      await maker.base.unshareApp({ publisher: maker.identity.did, hash: app1.hash });
      expect(await reader.base.knownSeederCounts([app1])).toEqual([0]);
      reader.base.dht.forgetProvider(key3, maker.identity.did);

      // Advance clock to 1 ms before app2 expires.
      clock = 1000 + PROVIDER_TTL_MS - 1;
      expect(reader.base.dht.cachedProviders(key2)).toEqual([maker.identity.did]);
      expect(maker.base.dht.cachedProviders(key3)).toEqual([maker.identity.did]);

      // Pause GET_PROVIDERS for app3 and observe app2's manifest check finish early
      // (app1 has no provider claim, so a batch read leaves it uncertain without zero-probing).
      let key3Paused!: () => void;
      let releaseKey3!: () => void;
      let app2Checked!: () => void;
      const key3PausedPromise = new Promise<void>((resolve) => { key3Paused = resolve; });
      const key3Gate = new Promise<void>((resolve) => { releaseKey3 = resolve; });
      const app2CheckedPromise = new Promise<void>((resolve) => { app2Checked = resolve; });

      const origHandle = maker.base.node.dht.handle;
      let paused3 = false;
      maker.base.node.dht.handle = async (from: string, msg: any) => {
        if (!paused3 && msg?.t === 'GET_PROVIDERS' && msg.key === key3) {
          paused3 = true;
          key3Paused();
          await key3Gate;
        }
        return origHandle(from, msg);
      };

      const origGetManifest = maker.base.node.content.getManifest;
      let seen2 = false;
      let app2SettledOnReader!: () => void;
      const app2SettledPromise = new Promise<void>((resolve) => { app2SettledOnReader = resolve; });
      maker.base.node.content.getManifest = (hash: string) => {
        const res = origGetManifest(hash);
        if (!seen2 && hash === app2.hash) { seen2 = true; app2Checked(); }
        return res;
      };
      const origReaderCachedProviders = reader.base.node.dht.cachedProviders;
      let readerSettled2 = false;
      reader.base.node.dht.cachedProviders = (k: string) => {
        const res = origReaderCachedProviders(k);
        if (seen2 && !readerSettled2 && k === key2) {
          readerSettled2 = true;
          queueMicrotask(app2SettledOnReader);
        }
        return res;
      };

      const batchPromise = reader.base.knownSeederCounts([app1, app2, app3]);
      await Promise.all([key3PausedPromise, app2CheckedPromise, app2SettledPromise]);
      reader.base.node.dht.cachedProviders = origReaderCachedProviders;

      // Advance across app2 expiry (+2 ms -> 1 ms past expiry) and re-share app1.
      clock += 2;
      expect(maker.base.dht.cachedProviders(key2)).toBeNull();
      expect(reader.base.dht.cachedProviders(key2)).toBeNull();

      const origAnnounce = maker.base.node.dht.announceProvider;
      let releaseAnnounce = () => {};
      if (delayAnnounce) {
        const announceGate = new Promise<void>((resolve) => { releaseAnnounce = resolve; });
        maker.base.node.dht.announceProvider = async (key: string, entry: any, opts: any) => {
          await announceGate;
          return origAnnounce(key, entry, opts);
        };
      }

      const reshared1 = await maker.base.publishApp({ ...app1Opts, created: app1.created, expectedHash: app1.hash });
      expect(reshared1.uri).toBe(app1.uri);
      if (!delayAnnounce) {
        await maker.base.announceProvider(reshared1.uri);
        expect(reader.base.dht.cachedProviders(key1)).toEqual([maker.identity.did]);
      }

      const beforeDl = await reader.base.fetchApp(app1.uri, { timeoutMs: 500 });
      expect(beforeDl.manifest.publisher).toBe(maker.identity.did);

      // Release app3: batch must re-check earlier results -> [null, null, 1], never [0, 1, 1].
      releaseKey3();
      maker.base.node.dht.handle = origHandle;
      maker.base.node.content.getManifest = origGetManifest;

      const batch = await batchPromise;
      expect(batch).toEqual([null, null, 1]);

      const afterDl = await reader.base.fetchApp(app1.uri, { timeoutMs: 500 });
      expect(afterDl.manifest.publisher).toBe(maker.identity.did);

      if (delayAnnounce) {
        releaseAnnounce();
        maker.base.node.dht.announceProvider = origAnnounce;
        await maker.base.announceProvider(reshared1.uri);
      }
      expect(await reader.base.knownSeederCounts([app1, app2, app3])).toEqual([1, null, 1]);
    } finally {
      for (const peer of [maker, reader]) peer.base.close();
    }
  }
});

test('B01 review: batch never reports zero for withdrawn releases, and single-release checks never report zero for a reshared release', async () => {
  const maker = await spawn('b01-last-zero-maker');
  const reader = await spawn('b01-last-zero-reader');
  try {
    await link(maker, reader);
    const app1Opts = { name: 'Withdrawn first', entry: 'index.html', files: { 'index.html': 'withdrawn-1' } };
    const app2Opts = { name: 'Withdrawn second', entry: 'index.html', files: { 'index.html': 'withdrawn-2' } };
    const app1 = await maker.base.publishApp(app1Opts);
    const app2 = await maker.base.publishApp(app2Opts);
    const original2 = await maker.base.fetchApp(app2.uri);
    await maker.base.announceProvider(app1.uri);
    await maker.base.announceProvider(app2.uri);
    expect(await reader.base.knownSeederCounts([app1, app2])).toEqual([1, 1]);

    await maker.base.unshareApp({ publisher: maker.identity.did, hash: app1.hash });
    await maker.base.unshareApp({ publisher: maker.identity.did, hash: app2.hash });
    expect(await reader.base.knownSeederCounts([app1, app2])).toEqual([null, null]);
    expect(await reader.base.checkSeederCount(app1)).toBe(0);
    expect(await reader.base.checkSeederCount(app2)).toBe(0);

    // why: delay the announcement while the reader can already download the release.
    const gate = Promise.withResolvers<void>();
    const announce = maker.base.node.dht.announceProvider;
    maker.base.node.dht.announceProvider = (...args: Parameters<typeof announce>) => gate.promise.then(() => announce(...args));
    const reshared2 = await maker.base.publishApp({ ...app2Opts, created: app2.created, expectedHash: app2.hash });
    expect(reshared2.uri).toBe(app2.uri);

    const beforeDl = await reader.base.fetchApp(app2.uri, { timeoutMs: 500 });
    expect(beforeDl.manifest.publisher).toBe(maker.identity.did);
    expect(beforeDl.payload).toEqual(original2.payload);

    expect(await reader.base.knownSeederCounts([app1, app2])).toEqual([null, null]);
    expect(await reader.base.checkSeederCount(app1)).toBe(0);
    expect(await reader.base.checkSeederCount(app2)).toBeNull();

    const afterDl = await reader.base.fetchApp(app2.uri, { timeoutMs: 500 });
    expect(afterDl.manifest.publisher).toBe(maker.identity.did);
    expect(afterDl.payload).toEqual(original2.payload);

    gate.resolve();
    await maker.base.announceProvider(reshared2.uri);
    expect(await reader.base.knownSeederCounts([app1, app2])).toEqual([null, 1]);
    expect(await reader.base.checkSeederCount(app1)).toBe(0);
    expect(await reader.base.checkSeederCount(app2)).toBe(1);
  } finally {
    for (const peer of [maker, reader]) peer.base.close();
  }
});

test('B01 round 32: batch reads never return zero and single-release check closes the fu30 race by design', async () => {
  const maker = await spawn('r32-maker');
  const reader = await spawn('r32-reader');
  try {
    await link(maker, reader);
    const app1Opts = { name: 'Withdrawn first', entry: 'index.html', files: { 'index.html': 'r32-withdrawn-1' } };
    const app2Opts = { name: 'Withdrawn second', entry: 'index.html', files: { 'index.html': 'r32-withdrawn-2' } };
    const app1 = await maker.base.publishApp(app1Opts);
    const app2 = await maker.base.publishApp(app2Opts);
    const original1 = await maker.base.fetchApp(app1.uri);
    await maker.base.announceProvider(app1.uri);
    await maker.base.announceProvider(app2.uri);
    expect(await reader.base.knownSeederCounts([app1, app2])).toEqual([1, 1]);

    await maker.base.unshareApp({ publisher: maker.identity.did, hash: app1.hash });
    await maker.base.unshareApp({ publisher: maker.identity.did, hash: app2.hash });
    expect(await reader.base.knownSeederCounts([app1, app2])).toEqual([null, null]);
    expect(await reader.base.knownSeederCounts([app1], { allowZero: false })).toEqual([null]);

    // Only a fresh single-release check confirms zero for each withdrawn release.
    expect(await reader.base.checkSeederCount(app1)).toBe(0);
    expect(await reader.base.checkSeederCount(app2)).toBe(0);

    // why: delay the announcement while the reader can already download the release.
    const gate = Promise.withResolvers<void>();
    const announce = maker.base.node.dht.announceProvider;
    maker.base.node.dht.announceProvider = (...args: Parameters<typeof announce>) => gate.promise.then(() => announce(...args));
    const reshared1 = await maker.base.publishApp({ ...app1Opts, created: app1.created, expectedHash: app1.hash });
    expect(reshared1.uri).toBe(app1.uri);

    expect(await reader.base.knownSeederCounts([app1, app2])).toEqual([null, null]);
    expect(await reader.base.checkSeederCount(app1)).toBeNull();
    expect(await reader.base.checkSeederCount(app2)).toBe(0);

    const dl = await reader.base.fetchApp(app1.uri, { timeoutMs: 500 });
    expect(dl.manifest.publisher).toBe(maker.identity.did);
    expect(dl.payload).toEqual(original1.payload);

    gate.resolve();
    await maker.base.announceProvider(reshared1.uri);
    expect(await reader.base.knownSeederCounts([app1, app2])).toEqual([1, null]);
    expect(await reader.base.checkSeederCount(app1)).toBe(1);
    expect(await reader.base.checkSeederCount(app2)).toBe(0);
  } finally {
    for (const peer of [maker, reader]) peer.base.close();
  }
});

test('B01 round 32b finding 1: single-release check never returns false zero when another peer MANIFEST_REQ is held and maker reshares with delayed announcement', async () => {
  for (let run = 0; run < 6; run += 1) {
    let clock = 1000;
    const maker = await spawn(`r32b-f1-maker-${run}`, { now: () => clock });
    const other = await spawn(`r32b-f1-other-${run}`, { now: () => clock });
    const reader = await spawn(`r32b-f1-reader-${run}`, { now: () => clock });
    const verifier = await spawn(`r32b-f1-verifier-${run}`, { now: () => clock });
    try {
      let targetHash = '';
      let armed = false;
      let heldOtherOnce = false;
      let sawMakerOnce = false;
      let otherReqPaused!: () => void;
      let releaseOtherReq!: () => void;
      let makerRepliedAbsent!: () => void;
      const otherReqPausedPromise = new Promise<void>((resolve) => { otherReqPaused = resolve; });
      const otherReqGate = new Promise<void>((resolve) => { releaseOtherReq = resolve; });
      const makerRepliedPromise = new Promise<void>((resolve) => { makerRepliedAbsent = resolve; });

      await link(maker, reader, {
        onSendFromA: async (msg, next) => {
          await next();
          if (armed && !sawMakerOnce && msg?.t === 'NOMANIFEST' && msg.hash === targetHash) {
            sawMakerOnce = true;
            makerRepliedAbsent();
          }
        },
      });
      await link(other, reader, {
        onSendFromB: async (msg, next) => {
          if (armed && !heldOtherOnce && msg?.t === 'MANIFEST_REQ' && msg.hash === targetHash) {
            heldOtherOnce = true;
            otherReqPaused();
            await otherReqGate;
          }
          return next();
        },
      });
      const appOpts = { name: 'Reshared under hold', entry: 'index.html', files: { 'index.html': `hold-${run}` } };
      const app = await maker.base.publishApp(appOpts);
      targetHash = app.hash;
      const original = await maker.base.fetchApp(app.uri);
      await maker.base.announceProvider(app.uri);
      expect(await reader.base.checkSeederCount(app)).toBe(1);

      // Withdraw release so maker initially answers NOMANIFEST.
      await maker.base.unshareApp({ publisher: maker.identity.did, hash: app.hash });
      // Clear cached claim on reader first so checkSeederCount runs a fresh lookup + service check.
      expect(await reader.base.checkSeederCount(app)).toBe(0);
      armed = true;

      const checkPromise = reader.base.checkSeederCount(app);
      await Promise.all([otherReqPausedPromise, makerRepliedPromise]);

      // Maker shares the same URI again with a delayed announcement while other's request is held.
      const origAnnounce = maker.base.node.dht.announceProvider;
      let releaseAnnounce!: () => void;
      const announceGate = new Promise<void>((resolve) => { releaseAnnounce = resolve; });
      maker.base.node.dht.announceProvider = async (key: string, entry: any, opts: any) => {
        await announceGate;
        return origAnnounce(key, entry, opts);
      };
      const reshared = await maker.base.publishApp({ ...appOpts, created: app.created, expectedHash: app.hash });
      expect(reshared.uri).toBe(app.uri);

      // A separate reader links to maker and verifies the publisher and bytes before the hold ends.
      await link(maker, verifier);
      const verified = await verifier.base.fetchApp(app.uri, { timeoutMs: 500 });
      expect(verified.manifest.publisher).toBe(maker.identity.did);
      expect(verified.payload).toEqual(original.payload);

      // Release other's held MANIFEST_REQ. Single-release check must return null (uncertain), never 0.
      releaseOtherReq();
      const result = await checkPromise;
      expect(result).toBeNull();

      // The counting reader can verify the exact same download.
      const readerDl = await reader.base.fetchApp(app.uri, { timeoutMs: 500 });
      expect(readerDl.manifest.publisher).toBe(maker.identity.did);
      expect(readerDl.payload).toEqual(original.payload);

      releaseAnnounce();
      maker.base.node.dht.announceProvider = origAnnounce;
    } finally {
      for (const peer of [maker, other, reader, verifier]) peer.base.close();
    }
  }
});

test('B01 round 32b finding 1b: single-release check never returns zero while a local download for the same URI is in flight', async () => {
  const maker = await spawn('r32b-f1b-maker');
  const reader = await spawn('r32b-f1b-reader');
  try {
    let targetHash = '';
    let holdFetchManifest = false;
    let fetchManifestPaused!: () => void;
    let releaseFetchManifest!: () => void;
    const fetchManifestPausedPromise = new Promise<void>((resolve) => { fetchManifestPaused = resolve; });
    const fetchManifestGate = new Promise<void>((resolve) => { releaseFetchManifest = resolve; });
    await link(maker, reader, {
      onSendFromB: async (msg, next) => {
        if (holdFetchManifest && msg?.t === 'MANIFEST_REQ' && msg.hash === targetHash) {
          holdFetchManifest = false;
          fetchManifestPaused();
          await fetchManifestGate;
        }
        return next();
      },
    });
    const app = await maker.base.publishApp({ name: 'In-flight fetch', entry: 'index.html', files: { 'index.html': 'dl' } });
    targetHash = app.hash;
    await maker.base.unshareApp({ publisher: maker.identity.did, hash: app.hash });
    holdFetchManifest = true;
    const fetchPromise = reader.base.fetchApp(app.uri, { timeoutMs: 2000 }).catch(() => null);
    await fetchManifestPausedPromise;
    // While fetchApp is in flight for the same URI, checkSeederCount must return null (uncertain), never 0.
    const count = await reader.base.checkSeederCount(app);
    expect(count).toBeNull();
    releaseFetchManifest();
    await fetchPromise;
  } finally {
    for (const peer of [maker, reader]) peer.base.close();
  }
});

test('B01 round 32b finding 6: batch probes group by URI and bound concurrent MANIFEST_REQ to one maker', async () => {
  const maker = await spawn('r32b-f6-maker');
  const reader = await spawn('r32b-f6-reader');
  try {
    let counting = false;
    let totalManifestReqs = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    await link(maker, reader, {
      onSendFromB: async (msg, next) => {
        if (counting && msg?.t === 'MANIFEST_REQ') {
          totalManifestReqs += 1;
          inFlight += 1;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          await new Promise((r) => setTimeout(r, 15));
        }
        return next();
      },
      onSendFromA: async (msg, next) => {
        if (counting && (msg?.t === 'MANIFEST' || msg?.t === 'NOMANIFEST')) {
          inFlight -= 1;
        }
        return next();
      },
    });
    const uniqueApps = [];
    for (let i = 0; i < 6; i += 1) {
      const app = await maker.base.publishApp({
        name: `Batch app ${i}`,
        entry: 'index.html',
        files: { 'index.html': `batch-body-${i}` },
      });
      await maker.base.announceProvider(app.uri);
      uniqueApps.push(app);
    }
    // 12 signed cards covering 6 unique URIs (2 cards per URI).
    const cards12 = [...uniqueApps, ...uniqueApps];

    counting = true;
    const counts = await reader.base.knownSeederCounts(cards12, { allowZero: false });
    counting = false;
    expect(counts).toEqual(Array(12).fill(1));
    expect(totalManifestReqs).toBe(6);
    expect(maxInFlight).toBeLessThanOrEqual(3);
  } finally {
    for (const peer of [maker, reader]) peer.base.close();
  }
});

test('B01 race 3: claim in transit subtracts elapsed request time before caching and counting', async () => {
  const { toHex, utf8 } = await import('../../extension/shared/bundle/bytes.js');

  // 1) 10 ms left at maker, 100 ms in transit -> reader must not cache or count 1.
  {
    let clock = 1000;
    const maker = await spawn('r3-expired-maker', { now: () => clock });
    const reader = await spawn('r3-expired-reader', { now: () => clock });
    try {
      const app = await maker.base.publishApp({ name: 'Transit expired', entry: 'index.html', files: { 'index.html': 'transit-exp' } });
      await maker.base.announceProvider(app.uri);
      const appKey = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(app.uri))));
      await link(maker, reader);

      // Advance to 10 ms before the claim expiry.
      clock = 1000 + PROVIDER_TTL_MS - 10;
      expect(maker.base.dht.cachedProviders(appKey)).toEqual([maker.identity.did]);

      const origHandle = maker.base.node.dht.handle;
      let delayedOnce = false;
      maker.base.node.dht.handle = async (from: string, msg: any) => {
        const resp = await origHandle(from, msg);
        if (!delayedOnce && msg?.t === 'GET_PROVIDERS' && msg.key === appKey) {
          delayedOnce = true;
          clock += 100;
        }
        return resp;
      };

      const count = await reader.base.knownSeederCounts([app]);
      maker.base.node.dht.handle = origHandle;
      expect(delayedOnce).toBe(true);
      expect(maker.base.dht.cachedProviders(appKey)).toBeNull();
      expect(reader.base.dht.cachedProviders(appKey)).toBeNull();
      expect(count).toEqual([null]);
    } finally {
      for (const peer of [maker, reader]) peer.base.close();
    }
  }

  // 2) 10 ms left at maker, 4 ms in transit -> 6 ms left on reader (1 at +5 ms, null at +6 ms).
  {
    let clock = 1000;
    const maker = await spawn('r3-partial-maker', { now: () => clock });
    const reader = await spawn('r3-partial-reader', { now: () => clock });
    try {
      const app = await maker.base.publishApp({ name: 'Transit partial', entry: 'index.html', files: { 'index.html': 'transit-part' } });
      await maker.base.announceProvider(app.uri);
      const appKey = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(app.uri))));
      await link(maker, reader);

      clock = 1000 + PROVIDER_TTL_MS - 10;
      const origHandle = maker.base.node.dht.handle;
      let delayedOnce = false;
      maker.base.node.dht.handle = async (from: string, msg: any) => {
        const resp = await origHandle(from, msg);
        if (!delayedOnce && msg?.t === 'GET_PROVIDERS' && msg.key === appKey) {
          delayedOnce = true;
          clock += 4;
        }
        return resp;
      };

      expect(await reader.base.knownSeederCounts([app])).toEqual([1]);
      maker.base.node.dht.handle = origHandle;
      expect(delayedOnce).toBe(true);
      clock += 5; // 1 ms left
      expect(await reader.base.knownSeederCounts([app])).toEqual([1]);
      clock += 1; // 0 ms left -> expired
      expect(reader.base.dht.cachedProviders(appKey)).toBeNull();
      expect(await reader.base.knownSeederCounts([app])).toEqual([null]);
    } finally {
      for (const peer of [maker, reader]) peer.base.close();
    }
  }
});

describe('provider reachability and leases', () => {
  test('an unlinked newcomer fetches from a surviving seeder across publisher lease expiry', async () => {
    let clock = 1000;
    const publisher = await spawn('publisher', { now: () => clock });
    const seeder = await spawn('seeder', { now: () => clock });
    const index = await spawn('index', { now: () => clock });
    const readers: Awaited<ReturnType<typeof spawn>>[] = [];
    try {
      await link(publisher, seeder);
      await link(publisher, index);
      await link(seeder, index);
      const { uri } = await publisher.base.publishApp({
        name: 'surviving seed', entry: 'index.html', files: { 'index.html': 'publisher-independent bytes' },
      });
      await publisher.base.announceProvider(uri);
      const original = await seeder.base.fetchApp(uri, { timeoutMs: 500 });
      await seeder.base.seedApp(original);
      await seeder.base.announceProvider(uri);
      publisher.base.close();
      // why: exercise the signed provider store and renewal owner together,
      // beyond multiple original leases, without a wall-clock hour-long test.
      for (let round = 0; round < 6; round++) {
        clock += PROVIDER_RENEW_INTERVAL_MS + 60_000;
        await seeder.base.refreshProviders();
        const providers = await index.base.findProviders(uri);
        expect(providers).toContain(seeder.identity.did);
        if (round >= 3) expect(providers).not.toContain(publisher.identity.did);
      }
      const calls: any[] = [];
      let reader: Awaited<ReturnType<typeof spawn>>;
      reader = await spawn('newcomer', { now: () => clock, dial: async (contact: any) => {
        calls.push(contact);
        if (contact.did !== seeder.identity.did || contact.hints?.broker !== index.identity.did) return false;
        await link(reader, seeder);
        return true;
      } });
      readers.push(reader);
      await link(reader, index);
      // why: force provider discovery to carry the usable referral rather
      // than accidentally finding the seeder through FIND_NODE routing.
      index.base.node.dht.routingTable.remove(seeder.identity.did);
      expect(reader.mesh.peers().some((peer: any) => peer.did === seeder.identity.did)).toBe(false);
      const fetched = await reader.base.fetchApp(uri, { timeoutMs: 500 });
      expect(fetched.manifest).toEqual(original.manifest);
      expect(fetched.payload).toEqual(original.payload);
      expect(calls.some(contact => contact.did === seeder.identity.did
        && contact.hints?.broker === index.identity.did)).toBe(true);
    } finally {
      for (const peer of [publisher, seeder, index, ...readers]) peer.base.close();
    }
  });

  test('dials a discovered provider through the peer supplying its referral', async () => {
    const publisher = await spawn('publisher');
    const broker = await spawn('broker');
    const calls: any[] = [];
    let reader: Awaited<ReturnType<typeof spawn>>;
    reader = await spawn('reader', { dial: async (contact: any) => {
      calls.push(contact);
      if (contact.did !== publisher.identity.did || contact.hints?.broker !== broker.identity.did) return false;
      await link(reader, publisher);
      return true;
    } });
    try {
      await link(publisher, broker);
      await link(reader, broker);
      const { uri } = await publisher.base.publishApp({ name: 'remote', entry: 'index.html', files: { 'index.html': 'hello' } });
      await publisher.base.announceProvider(uri);
      // Keep the provider out of FIND_NODE referrals: GET_PROVIDERS must itself
      // preserve the broker, rather than depending on incidental DHT dialing.
      broker.base.node.dht.routingTable.remove(publisher.identity.did);
      const result = await reader.base.fetchApp(uri, { timeoutMs: 500 });
      expect(result.manifest.publisher).toBe(publisher.identity.did);
      expect(calls.some((contact) => contact.did === publisher.identity.did && contact.hints?.broker === broker.identity.did)).toBe(true);
    } finally { publisher.base.close(); broker.base.close(); reader.base.close(); }
  });

  test('renews shared content before expiry and stops after unshare or close', async () => {
    let clock = 1000;
    const publisher = await spawn('publisher', { now: () => clock });
    const index = await spawn('index', { now: () => clock });
    try {
      await link(publisher, index);
      const { uri, hash } = await publisher.base.publishApp({ name: 'lease', entry: 'index.html', files: { 'index.html': 'hello' } });
      await publisher.base.announceProvider(uri);
      clock += PROVIDER_RENEW_INTERVAL_MS + 60_000;
      await publisher.base.refreshProviders();
      clock += PROVIDER_RENEW_INTERVAL_MS + 60_000;
      expect(await index.base.findProviders(uri)).toContain(publisher.identity.did);
      publisher.base.unserveContent(hash);
      await publisher.base.refreshProviders();
      clock += PROVIDER_TTL_MS + 60_000;
      expect(await index.base.findProviders(uri)).not.toContain(publisher.identity.did);
      publisher.base.close();
      await publisher.base.refreshProviders();
    } finally { publisher.base.close(); index.base.close(); }
  });
});

  test('retrying unavailable indexes cannot starve later shared apps', async () => {
    let clock = 1000;
    const publisher = await spawn('publisher', { now: () => clock });
    const attempted: string[] = [];
    publisher.base.node.dht.announceProvider = async (key: string) => {
      attempted.push(key);
      return { key, stored: 0 };
    };
    try {
      for (let i = 0; i < 9; i++) {
        publisher.base.node.content.publish({
          hash: i.toString(16).padStart(64, '0'),
          manifest: { publisher: publisher.identity.did, chunks: [] }, chunks: [],
        });
      }
      await publisher.base.refreshProviders();
      expect(new Set(attempted).size).toBe(8);
      clock += 30_000;
      await publisher.base.refreshProviders();
      expect(new Set(attempted).size).toBe(9);
    } finally { publisher.base.close(); }
  });

  test('unshare aborts an in-flight provider announcement', async () => {
    const publisher = await spawn('publisher');
    let started!: () => void;
    const pending = new Promise<void>((resolve) => { started = resolve; });
    let signal: AbortSignal | undefined;
    publisher.base.node.dht.announceProvider = async (key: string, _entry: unknown, opts: { signal: AbortSignal }) => {
      signal = opts.signal;
      started();
      await new Promise<void>((resolve) => signal!.addEventListener('abort', () => resolve(), { once: true }));
      return { key, stored: 0 };
    };
    try {
      const { hash } = await publisher.base.publishApp({ name: 'revoke', entry: 'index.html', files: { 'index.html': 'hello' } });
      await pending;
      publisher.base.unserveContent(hash);
      expect(signal?.aborted).toBe(true);
      await publisher.base.refreshProviders();
    } finally { publisher.base.close(); }
  });

  test('close cancels every provider dial before another candidate starts', async () => {
    const contacts = await Promise.all(Array.from({ length: 8 }, () => generateIdentity()));
    const signals: AbortSignal[] = [];
    let started!: () => void;
    const dialing = new Promise<void>((resolve) => { started = resolve; });
    const reader = await spawn('reader', {
      dial: async (_contact: unknown, { signal }: { signal: AbortSignal }) => {
        signals.push(signal);
        if (signals.length === 3) started();
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
        return false;
      },
    });
    reader.base.node.dht.findProviderContacts = async () => contacts;
    try {
      const result = reader.base.fetchApp(`peerd://${contacts[0].did}/${'0'.repeat(64)}`).catch((error: Error) => error);
      await dialing;
      reader.base.close();
      expect(await result).toBeInstanceOf(Error);
      expect(signals).toHaveLength(3);
      expect(signals.every((signal) => signal.aborted)).toBe(true);
    } finally { reader.base.close(); }
  });

test('provider deadlines abort transports before reusing a dial slot', async () => {
  const contacts = await Promise.all(Array.from({ length: 8 }, () => generateIdentity()));
  let active = 0;
  let peak = 0;
  let attempts = 0;
  const reader = await spawn('reader', {
    dial: async (_contact: unknown, { signal }: { signal: AbortSignal }) => {
      attempts++;
      peak = Math.max(peak, ++active);
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => { active--; resolve(); }, { once: true }));
      return false;
    },
  });
  const original = globalThis.setTimeout;
  reader.base.node.dht.findProviderContacts = async () => {
    globalThis.setTimeout = ((fn: (...args: any[]) => void, delay?: number, ...args: any[]) =>
      original(fn, delay === 5_000 ? 5 : delay, ...args)) as typeof setTimeout;
    return contacts;
  };
  try {
    await expect(reader.base.fetchApp(`peerd://${contacts[0].did}/${'0'.repeat(64)}`)).rejects.toThrow();
    expect(attempts).toBe(8);
    expect(peak).toBe(3);
    expect(active).toBe(0);
  } finally { globalThis.setTimeout = original; reader.base.close(); }
});

test('publication classifies exact snapshot bytes and reseeding preserves immutable version identity', async () => {
  const p = await spawn('classification');
  try {
    const options = { name: 'Not a filename guess', entry: 'index.html', created: 123,
      files: { 'index.html': '<h1>App</h1>', 'opaque.bin': new Uint8Array([0,97,115,109,1,0,0,0]) } };
    const first = await p.base.publishApp(options);
    expect(first.includesWasm).toBe(true);
    const signed = await p.base.publishMeta({slug:'classification',name:'Module App',seq:1,
      head:publishedAppHead({...first,size:first.packedBytes})});
    expect(signed.card.value.head).toMatchObject({version_id:first.hash,includes_wasm:true,created:123});
    expect(p.base.heardDwapps()[0]?.head.includes_wasm).toBe(true);
    const reseed = await p.base.publishApp({...options, expectedHash:first.hash});
    expect(reseed.hash).toBe(first.hash); expect(reseed.includesWasm).toBe(true);
    expect(publishedAppHead({...reseed,size:reseed.packedBytes})).toEqual(signed.card.value.head);
    const changed = {...options,files:{'index.html':'<h1>App</h1>','misleading.wasm':new Uint8Array([1,2,3])}};
    expect((await p.base.publishApp(changed)).includesWasm).toBe(false);
    await expect(p.base.publishApp({...changed, expectedHash:first.hash})).rejects.toThrow('changed');
  } finally { p.base.close(); }
});

test('user policy refuses an absent publisher via honest seeders and refuses reseeding verified bytes', async () => {
  const denied = new Set<string>();
  const publisher = await spawn('publisher'), seeder = await spawn('seeder');
  const reader = await spawn('reader', { userBlocked: (did: string) => denied.has(did) });
  try {
    await link(publisher, seeder);
    const shared = await publisher.base.publishApp({ name: 'test', files: { 'index.html': '<h1>test</h1>' }, entry: 'index.html' });
    const verified = await seeder.base.fetchApp(shared.uri);
    await seeder.base.seedApp(verified);
    await link(seeder, reader);
    expect((await reader.base.fetchApp(shared.uri)).manifest.publisher).toBe(publisher.identity.did);
    denied.add(publisher.identity.did); reader.base.enforceUserPolicy();
    await expect(reader.base.fetchApp(shared.uri)).rejects.toThrow('publisher-user-blocked');
    await expect(reader.base.seedApp(verified)).rejects.toThrow('publisher-user-blocked');
    expect(reader.mesh.hasLink(seeder.identity.did)).toBe(true);
  } finally { for (const p of [publisher, seeder, reader]) { p.base.close(); p.mesh.close(); } }
});

describe('verified catalog contribution hints', () => {
  test('only successful content retrieval credits the exact catalog head; close clears evidence', async () => {
    const publisher = await spawn('publisher');
    const reader = await spawn('reader');
    try {
      await link(publisher, reader);
      const shared = await publisher.base.publishApp({ name: 'evidence', entry: 'index.html', files: { 'index.html': 'hello' } });
      const { card } = await publisher.base.publishMeta({ slug: 'evidence', name: 'evidence', head: {
        version_id: shared.hash, content_addr: shared.uri, size: shared.packedBytes,
      } });
      await reader.base.discovery.ingest(card);
      const count = () => reader.base.heardDwapps()[0]?.providers;
      expect(count()).toBe(0);
      await publisher.base.announceProvider(shared.uri);
      await reader.base.findProviders(shared.uri);
      expect(count()).toBe(0); // signed ads are still not successful transfers
      publisher.base.node.content.unannounce(shared.hash);
      await expect(reader.base.fetchApp(shared.uri, { timeoutMs: 100 })).rejects.toThrow();
      expect(count()).toBe(0);
      // Republish deterministic bytes, then exercise the actual content path.
      const next = await publisher.base.publishApp({ name: 'evidence', entry: 'index.html', files: { 'index.html': 'hello' }, created: shared.created });
      expect(next.hash).toBe(shared.hash);
      const result = await reader.base.fetchApp(shared.uri);
      expect(result.verifiedContributors).toEqual([publisher.identity.did]);
      expect(count()).toBe(1);
      await expect(reader.base.fetchApp(shared.uri, { onProgress: (progress: any) => {
        if (progress.phase === 'chunk') reader.base.close();
      } })).rejects.toThrow('base network closed');
      expect(count()).toBe(0); // late completion cannot restore a closed host's history
    } finally { publisher.base.close(); reader.base.close(); }
  });

  test('ban and unban during a verified fetch cannot recreate older contribution evidence', async () => {
    const publisher = await spawn('publisher');
    const reader = await spawn('reader');
    try {
      await link(publisher, reader);
      const shared = await publisher.base.publishApp({ name: 'fenced', entry: 'index.html', files: { 'index.html': 'hello' } });
      const { card } = await publisher.base.publishMeta({ slug: 'fenced', name: 'fenced', head: {
        version_id: shared.hash, content_addr: shared.uri, size: shared.packedBytes,
      } });
      await reader.base.discovery.ingest(card);
      // An unrelated ban still conservatively fences all older observations;
      // the fetch itself remains usable and is not reclassified as a failure.
      const result = await reader.base.fetchApp(shared.uri, { onProgress: (progress: any) => {
        if (progress.phase === 'chunk') {
          reader.base.ban('did:key:other', 'test');
          reader.base.unblock('did:key:other');
        }
      } });
      expect(result.verifiedContributors).toEqual([publisher.identity.did]);
      expect(reader.base.heardDwapps()[0].providers).toBe(0);
    } finally { publisher.base.close(); reader.base.close(); }
  });
});


test('durable policy refresh fences an absent contributor before late verified completion', async () => {
  const blocked = new Set<string>();
  const publisher = await spawn('publisher');
  const seeder = await spawn('seeder');
  const reader = await spawn('reader', { userBlocked: (did: string) => blocked.has(did) });
  try {
    await link(publisher, seeder);
    const shared = await publisher.base.publishApp({ name: 'policy-fence', entry: 'index.html', files: { 'index.html': 'hello' } });
    const content = await seeder.base.fetchApp(shared.uri);
    await seeder.base.seedApp(content);
    const { card } = await publisher.base.publishMeta({ slug: 'policy-fence', name: 'policy-fence', head: {
      version_id: shared.hash, content_addr: shared.uri, size: shared.packedBytes,
    } });
    await reader.base.discovery.ingest(card);
    await link(seeder, reader);
    await reader.base.fetchApp(shared.uri);
    expect(reader.base.heardDwapps()[0].providers).toBe(1);
    reader.mesh.removeLink(seeder.identity.did);
    blocked.add(seeder.identity.did);
    reader.base.enforceUserPolicy();
    blocked.delete(seeder.identity.did);
    reader.base.enforceUserPolicy();
    // No caller reads the catalog during the blocked interval. The policy
    // boundary's existing rows projection must itself purge older history.
    expect(reader.base.heardDwapps()[0].providers).toBe(0);
    await link(seeder, reader);
    const result = await reader.base.fetchApp(shared.uri, { onProgress: (progress: any) => {
      if (progress.phase !== 'chunk') return;
      reader.mesh.removeLink(seeder.identity.did);
      expect(reader.base.peers().some((peer: any) => peer.did === seeder.identity.did)).toBe(false);
      expect(reader.base.heardDwapps().some((row: any) => row.publisher === seeder.identity.did)).toBe(false);
      blocked.add(seeder.identity.did);
      reader.base.enforceUserPolicy();
      blocked.delete(seeder.identity.did);
      reader.base.enforceUserPolicy();
    } });
    expect(result.verifiedContributors).toEqual([seeder.identity.did]);
    expect(reader.base.heardDwapps()[0].providers).toBe(0);
  } finally { publisher.base.close(); seeder.base.close(); reader.base.close(); }
});

test('runtime rejection is terminal before chunks or DHT retries', async () => {
  const publisher = await spawn('runtime-publisher');
  const reader = await spawn('runtime-reader');
  try {
    await link(publisher, reader);
    const runtime = { schema: 1, target: 'wasi', requires: ['wasm-core'] };
    const shared = await publisher.base.publishApp({ name: 'WASI', entry: 'index.html', files: {
      'index.html': 'unsupported runtime', 'peerd.json': JSON.stringify({ runtime }),
    } });
    expect(shared.runtime).toEqual(runtime);
    let chunks = 0; let lookups = 0;
    const getChunk = publisher.base.node.content.getChunk;
    publisher.base.node.content.getChunk = (hash: string) => { chunks++; return getChunk(hash); };
    reader.base.node.dht.findProviderContacts = async () => { lookups++; return []; };
    await expect(reader.base.fetchApp(shared.uri)).rejects.toThrow('Unsupported App runtime target');
    expect(chunks).toBe(0); expect(lookups).toBe(0);
  } finally { publisher.base.close(); reader.base.close(); }
});

test('publication binds runtime requirements to version identity and discovery expectation', async () => {
  const publisher = await spawn('runtime-publisher');
  const reader = await spawn('runtime-reader');
  try {
    await link(publisher, reader);
    const runtime = { schema: 1, target: 'browser-app', requires: ['wasm-core'] };
    const fields = { name: 'WASM', entry: 'index.html', created: 1 };
    const shared = await publisher.base.publishApp({ ...fields, files: {
      'index.html': 'WASM', 'peerd.json': JSON.stringify({ runtime }),
    } });
    const fetched = await reader.base.fetchApp(shared.uri, { expectedRuntime: { value: runtime } });
    expect(fetched.manifest.meta.runtime).toEqual(runtime);
    await expect(reader.base.fetchApp(shared.uri, { expectedRuntime: { value: undefined } })).rejects.toThrow('signed version');
    const changed = await publisher.base.publishApp({ ...fields, files: {
      'index.html': 'WASM', 'peerd.json': JSON.stringify({ runtime: { ...runtime, requires: [] } }),
    } });
    expect(changed.hash).not.toBe(shared.hash);
  } finally { publisher.base.close(); reader.base.close(); }
});

test('local recovery yields the publication lane even when unrelated peers are linked', async () => {
  let recovering = true;
  const publisher = await spawn('recovering', { localRecoveryPending: () => recovering });
  const seeder = await spawn('seeder');
  try {
    await link(publisher, seeder);
    const shared = await publisher.base.publishApp({ name: 'recovering', entry: 'index.html', files: { 'index.html': 'retained' } });
    const verified = await seeder.base.fetchApp(shared.uri);
    await seeder.base.seedApp(verified);
    publisher.base.unserveContent(shared.hash);
    await expect(publisher.base.fetchApp(shared.uri)).rejects.toMatchObject({
      code: 'dweb-local-content-unavailable', performed: false, outcomeKnown: true,
      outcomeKind: 'pre-effect-failure', retryable: true,
    });
    recovering = false;
    expect((await publisher.base.fetchApp(shared.uri)).manifest.publisher).toBe(publisher.identity.did);
  } finally { publisher.base.close(); seeder.base.close(); }
});


test('recent missing-provider evidence excludes lookup errors and clears on retry, policy and close', async () => {
  let time = 100;
  const publisher = await spawn('publisher');
  const reader = await spawn('reader', { now: () => time });
  try {
    const shared = await publisher.base.publishApp({ name: 'retry', entry: 'index.html', files: { 'index.html': 'retry' } });
    const { card } = await publisher.base.publishMeta({ slug: 'retry', name: 'retry', head: {
      version_id: shared.hash, content_addr: shared.uri, size: shared.packedBytes,
    } });
    await reader.base.discovery.ingest(card);
    const evidence = () => reader.base.heardDwapps()[0]?.retrieval;
    expect(evidence()).toBeNull();
    await expect(reader.base.fetchApp(shared.uri)).rejects.toThrow('no peer is serving');
    expect(evidence()?.outcome).toBe('no-provider-found');
    time += 30_000;
    expect(evidence()).toBeNull();
    reader.base.node.dht.findProviderContacts = async () => { throw new Error('lookup failed'); };
    await expect(reader.base.fetchApp(shared.uri)).rejects.toThrow();
    expect(evidence()).toBeNull();
    reader.base.node.dht.findProviderContacts = async (_key: string, options?: { onQueryFailure?: () => void }) => { options?.onQueryFailure?.(); return []; };
    await expect(reader.base.fetchApp(shared.uri)).rejects.toThrow();
    expect(evidence()).toBeNull();
    reader.base.node.dht.findProviderContacts = async () => [];
    await expect(reader.base.fetchApp(shared.uri)).rejects.toThrow();
    expect(evidence()).not.toBeNull();
    reader.base.enforceUserPolicy();
    expect(evidence()).toBeNull();
    await expect(reader.base.fetchApp(shared.uri)).rejects.toThrow();
    const original = await publisher.base.fetchApp(shared.uri);
    await reader.base.seedApp(original);
    expect((await reader.base.fetchApp(shared.uri)).payload).toEqual(original.payload);
    expect(evidence()).toBeNull();
    await reader.base.unshareApp({ publisher: publisher.identity.did, hash: shared.hash });
    await expect(reader.base.fetchApp(shared.uri)).rejects.toThrow();
    expect(evidence()).not.toBeNull();
    reader.base.close();
    expect(evidence()).toBeNull();
  } finally { publisher.base.close(); reader.base.close(); }
});

test('caller cancellation aborts lookup without recording missing providers', async () => {
  const reader = await spawn('cancel lookup'); const publisher = await spawn('publisher');
  const ac = new AbortController(); let lookupSignal: AbortSignal | undefined;
  let entered!: () => void; const started = new Promise<void>(resolve => { entered = resolve; });
  try {
    const shared = await publisher.base.publishApp({ name: 'cancel lookup', entry: 'index.html', files: { 'index.html': 'test' } });
    const { card } = await publisher.base.publishMeta({ slug: 'cancel-lookup', name: 'cancel lookup', head: { version_id: shared.hash, content_addr: shared.uri, size: shared.packedBytes } });
    await reader.base.discovery.ingest(card);
    reader.base.node.dht.findProviderContacts = async (_key: string, { signal }: any) => {
      lookupSignal = signal; entered();
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      return [];
    };
    const outcome = reader.base.fetchApp(shared.uri, { signal: ac.signal }).catch(error => error);
    await started; ac.abort();
    expect((await outcome).name).toBe('AbortError');
    expect(lookupSignal?.aborted).toBe(true);
    expect(reader.base.heardDwapps()[0]?.retrieval).toBeNull();
    reader.base.node.dht.findProviderContacts = async () => [];
    await expect(reader.base.fetchApp(shared.uri)).rejects.toThrow('no peer');
  } finally { for (const peer of [reader, publisher]) { peer.base.close(); peer.mesh.close(); } }
});

test('caller cancellation aborts active provider dials without starting queued referrals', async () => {
  const contacts = await Promise.all(Array.from({ length: 8 }, () => generateIdentity()));
  const signals: AbortSignal[] = []; const ac = new AbortController();
  let entered!: () => void; const started = new Promise<void>(resolve => { entered = resolve; });
  const reader = await spawn('cancel dials', { dial: async (_contact: unknown, { signal }: { signal: AbortSignal }) => {
    signals.push(signal); if (signals.length === 3) entered();
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    return false;
  } });
  reader.base.node.dht.findProviderContacts = async () => contacts;
  try {
    const outcome = reader.base.fetchApp(`peerd://${contacts[0].did}/${'0'.repeat(64)}`, { signal: ac.signal }).catch(error => error);
    await started; ac.abort();
    expect((await outcome).name).toBe('AbortError');
    expect(signals).toHaveLength(3);
    expect(signals.every(signal => signal.aborted)).toBe(true);
  } finally { reader.base.close(); reader.mesh.close(); }
}, 2000);

test('cancelled linked retrieval does not fall through to DHT and permits a fresh retry', async () => {
  const publisher = await spawn('publisher'); const reader = await spawn('reader');
  const ac = new AbortController(); let lookups = 0;
  try {
    await link(reader, publisher);
    const shared = await publisher.base.publishApp({ name: 'cancel transfer', entry: 'index.html', files: { 'index.html': 'retry' } });
    reader.base.node.dht.findProviderContacts = async () => { lookups++; return []; };
    await expect(reader.base.fetchApp(shared.uri, { signal: ac.signal,
      onProgress: () => ac.abort() })).rejects.toMatchObject({ name: 'AbortError' });
    expect(lookups).toBe(0);
    const retry = await reader.base.fetchApp(shared.uri);
    expect(retry.payload.byteLength).toBe(retry.manifest.size);
    expect(reader.mesh.hasLink(publisher.identity.did)).toBe(true);
  } finally { for (const peer of [reader, publisher]) { peer.base.close(); peer.mesh.close(); } }
});

test('provider deadline retains completed referrals while caller cancellation still prevents dialing', async () => {
  for (const cancelCaller of [false, true]) {
    const publisher = await spawn('partial-provider');
    let reader: Awaited<ReturnType<typeof spawn>>;
    let dials = 0;
    const caller = new AbortController();
    reader = await spawn('partial-reader', {dial: async () => { dials++; await link(reader, publisher); return true; }});
    const app = await publisher.base.publishApp({name:'partial',entry:'index.html',files:{'index.html':'verified partial lookup'}});
    reader.base.node.dht.findProviderContacts = async (_key: string, {signal}: {signal: AbortSignal}) => {
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), {once:true}));
      if (cancelCaller) caller.abort(new Error('caller cancelled'));
      return [{did:publisher.identity.did}];
    };
    const original = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: (...args:any[])=>void, delay?:number, ...args:any[]) =>
      original(fn, delay === 5000 ? 5 : delay, ...args)) as typeof setTimeout;
    try {
      const result = await reader.base.fetchApp(app.uri,{signal:caller.signal}).then(value=>({value,error:null}),error=>({value:null,error}));
      if (cancelCaller) { expect(dials).toBe(0); expect(result.error).toBeTruthy(); }
      else { expect(result.error).toBeNull(); expect(result.value!.manifest.publisher).toBe(publisher.identity.did); expect(dials).toBe(1); }
    } finally {globalThis.setTimeout=original;reader.base.close();publisher.base.close();}
  }
});

test('B38: snapshot keeps a missing DHT count null instead of turning it into zero', async () => {
  const peer = await spawn('snap-peer');
  const origSize = peer.base.node.dht.routingTable.size;
  try {
    expect(peer.base.snapshot().dhtSize).toBe(0);
    (peer.base.node.dht.routingTable as any).size = () => undefined;
    expect(peer.base.snapshot().dhtSize).toBeNull();
    (peer.base.node.dht.routingTable as any).size = () => null;
    expect(peer.base.snapshot().dhtSize).toBeNull();
    (peer.base.node.dht.routingTable as any).size = undefined;
    expect(peer.base.snapshot().dhtSize).toBeNull();
  } finally {
    (peer.base.node.dht.routingTable as any).size = origSize;
    peer.base.close();
    peer.mesh.close();
  }
});

describe('provider claim 15-minute lifetime and TTL/3 renewal', () => {
  const EXPECTED_TTL_MS = PROVIDER_TTL_MS;
  const EXPECTED_SKEW_MS = PROVIDER_CLOCK_SKEW_MS;

  test('stopped sharer claim expires from holders and re-importers within 15 minutes plus skew', async () => {
    const { toHex, utf8 } = await import('../../extension/shared/bundle/bytes.js');
    let clock = 1_700_000_000_000;
    const sharer = await spawn('r39-sharer', { now: () => clock });
    const holder = await spawn('r39-holder', { now: () => clock });
    const importer = await spawn('r39-importer', { now: () => clock });
    try {
      await link(sharer, holder);
      const app = await sharer.base.publishApp({ name: 'Short lease', entry: 'index.html', files: { 'index.html': 'short' } });
      await sharer.base.announceProvider(app.uri);
      const key = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(app.uri))));
      expect(holder.base.dht.cachedProviders(key)).toEqual([sharer.identity.did]);

      // Sharer goes offline and stops renewing.
      sharer.base.close();
      sharer.mesh.close();
      holder.mesh.removeLink(sharer.identity.did);

      // Re-importer connects to holder at t = 6m and imports the claim via GET_PROVIDERS.
      clock += 6 * 60_000;
      await link(holder, importer);
      expect(await importer.base.findProviders(app.uri)).toContain(sharer.identity.did);
      expect(importer.base.dht.cachedProviders(key)).toEqual([sharer.identity.did]);

      // At 15m exact, both holder and re-importer drop the claim.
      clock += 9 * 60_000;
      expect(holder.base.dht.cachedProviders(key)).toBeNull();
      expect(importer.base.dht.cachedProviders(key)).toBeNull();
      expect(await importer.base.findProviders(app.uri)).not.toContain(sharer.identity.did);

      // Even after 15m + skew, no peer retains the stopped sharer's claim.
      clock += EXPECTED_SKEW_MS;
      expect(holder.base.dht.cachedProviders(key)).toBeNull();
      expect(importer.base.dht.cachedProviders(key)).toBeNull();
    } finally {
      for (const peer of [sharer, holder, importer]) {
        peer.base.close();
        peer.mesh.close();
      }
    }
  });

  test('live sharer never drops out across 2 hours of renewals with one renewal failing', async () => {
    const { toHex, utf8 } = await import('../../extension/shared/bundle/bytes.js');
    let clock = 1_700_000_000_000;
    const sharer = await spawn('r39-live-sharer', { now: () => clock });
    const holder = await spawn('r39-live-holder', { now: () => clock });
    const reader = await spawn('r39-live-reader', { now: () => clock });
    let addProviderAttempts = 0;
    let failTransientAtMin25 = false;
    let blockWindowMin60 = false;
    try {
      await link(sharer, holder);
      await link(holder, reader);

      // Wait for the publish reply before advancing the renewal clock.
      const announce = sharer.base.node.dht.announceProvider;
      let stored = 0;
      sharer.base.node.dht.announceProvider = async (...args: Parameters<typeof announce>) => {
        const result = await announce(...args);
        stored = result.stored;
        return result;
      };
      const app = await sharer.base.publishApp({ name: 'Live 2h', entry: 'index.html', files: { 'index.html': 'live-2h' } });
      await waitFor(() => stored > 0);
      expect(stored).toBeGreaterThan(0);
      const key = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(app.uri))));
      expect(holder.base.dht.cachedProviders(key)).toEqual([sharer.identity.did]);

      const origHolderHandle = holder.base.node.dht.handle;
      holder.base.node.dht.handle = async (from: string, msg: any) => {
        if (msg?.t === 'ADD_PROVIDER') {
          addProviderAttempts += 1;
          if (failTransientAtMin25) {
            failTransientAtMin25 = false;
            return { t: 'PROVIDED', ok: false, reason: 'injected-failure' };
          }
          if (blockWindowMin60) {
            return { t: 'PROVIDED', ok: false, reason: 'injected-outage' };
          }
        }
        return origHolderHandle(from, msg);
      };

      const startClock = clock;
      for (let minute = 1; minute <= 120; minute += 1) {
        if (minute === 25) failTransientAtMin25 = true;
        blockWindowMin60 = minute >= 60 && minute < 65;

        clock = startClock + minute * 60_000;
        await sharer.base.refreshProviders();

        if (minute === 25) {
          expect(failTransientAtMin25).toBe(false);
          expect(stored).toBe(0);
          const attemptsAfterFail = addProviderAttempts;
          clock += 30_000;
          await sharer.base.refreshProviders();
          expect(addProviderAttempts).toBe(attemptsAfterFail + 1);
          expect(stored).toBeGreaterThan(0);
        }

        // Live sharer must never drop out on the holder or reader at any minute.
        expect(holder.base.dht.cachedProviders(key)).toEqual([sharer.identity.did]);
        expect(await reader.base.findProviders(app.uri)).toContain(sharer.identity.did);
      }

      holder.base.node.dht.handle = origHolderHandle;
      // TTL/3 = 5-minute renewals over 2 hours means at least 20 renewal attempts (vs 4 at 30m).
      expect(addProviderAttempts).toBeGreaterThanOrEqual(20);
      // Confirm holder enforces the 15-minute TTL once sharer stops.
      clock += EXPECTED_TTL_MS;
      expect(holder.base.dht.cachedProviders(key)).toBeNull();
    } finally {
      for (const peer of [sharer, holder, reader]) {
        peer.base.close();
        peer.mesh.close();
      }
    }
  });

  test('stop sharing drops local claim at once even while an announcement is in flight and stops renewing', async () => {
    const { toHex, utf8 } = await import('../../extension/shared/bundle/bytes.js');
    let clock = 1_700_000_000_000;
    const sharer = await spawn('r39-stop-sharer', { now: () => clock });
    const holder = await spawn('r39-stop-holder', { now: () => clock });
    let addProviderSent = 0;
    try {
      await link(sharer, holder, {
        onSendFromA: (msg, next) => {
          if (msg?.ch === 1 && msg?.typ === 0 && msg?.body?.msg?.t === 'ADD_PROVIDER') {
            addProviderSent += 1;
          }
          return next();
        },
      });
      const app = await sharer.base.publishApp({ name: 'Stop immediate', entry: 'index.html', files: { 'index.html': 'stop' } });
      await sharer.base.announceProvider(app.uri);
      const key = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(app.uri))));
      expect(sharer.base.dht.cachedProviders(key)).toEqual([sharer.identity.did]);

      // Intercept recordLocalProvider so an in-flight local renewal finishes AFTER unshare.
      let releaseAdd!: () => void;
      const addPaused = new Promise<void>((resolve) => {
        const origRecord = sharer.base.node.dht.recordLocalProvider;
        sharer.base.node.dht.recordLocalProvider = async (entry: any) => {
          resolve();
          await new Promise<void>((r) => { releaseAdd = r; });
          return origRecord(entry);
        };
      });

      sharer.base.start();
      clock += 31 * 60_000;
      const inflightGet = sharer.base.node.dht.handle(holder.identity.did, { t: 'GET_PROVIDERS', key });
      await addPaused;

      // Stop sharing while the local renewal is mid-flight.
      await sharer.base.unshareApp({ publisher: sharer.identity.did, hash: app.hash });
      expect(sharer.base.dht.cachedProviders(key)).toBeNull();
      releaseAdd();
      await inflightGet;

      // Local claim must NOT be resurrected after the in-flight add settles.
      expect(sharer.base.dht.cachedProviders(key)).toBeNull();

      // Future ticks must never renew the stopped share.
      const beforeRefresh = addProviderSent;
      clock += 10 * 60_000;
      await sharer.base.refreshProviders();
      expect(addProviderSent).toBe(beforeRefresh);
      expect(sharer.base.dht.cachedProviders(key)).toBeNull();
    } finally {
      for (const peer of [sharer, holder]) {
        peer.base.close();
        peer.mesh.close();
      }
    }
  });

  test.each([
    ['share again', 60_000, 0, 0], ['share again', 59_999, 0, 0], ['share again', 60_000, 1, 0],
    ['renew', 0, 0, 120], ['renew', 60_000, 0, 120],
    ['renew', 60_000, 0, 15], ['renew', 59_999, 0, 15], ['renew', 60_000, 1, 15],
  ] as const)('%s - reader finds the sharer through holder 2 with skew %i ms, gap %i ms, reads through minute %i', async (action, skew, gap, lastRead) => {
    const { toHex, utf8 } = await import('../../extension/shared/bundle/bytes.js');
    let clock = 1_700_000_000_000;
    const now = () => clock + skew;
    const sharer = await spawn('r39b-sharer', { now });
    const holder1 = await spawn('r39b-holder-1', { now });
    const holder2 = await spawn('r39b-holder-2', { now: () => clock });
    const directReader = await spawn('r39b-direct-reader', { now });
    const newPeer = await spawn('r39b-new-peer', { now: () => clock });
    let addProvidersToHolder2 = 0;
    try {
      await link(sharer, holder1);
      await link(sharer, holder2, {
        onSendFromA: (msg, next) => {
          if (msg?.ch === 1 && msg?.typ === 0 && msg?.body?.msg?.t === 'ADD_PROVIDER') addProvidersToHolder2++;
          return next();
        },
      });
      const opts = { name: 'Keep renewing', entry: 'index.html', files: { 'index.html': 'keep-renewing' } };
      const app = await sharer.base.publishApp(opts);
      const key = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(app.uri))));
      // why: wait for publication before advancing the clock. A second announcement can race the first.
      await waitFor(() => !!holder1.base.dht.cachedProviders(key) && !!holder2.base.dht.cachedProviders(key));
      expect(holder1.base.dht.cachedProviders(key)).toEqual([sharer.identity.did]);
      expect(holder2.base.dht.cachedProviders(key)).toEqual([sharer.identity.did]);

      if (action === 'share again') {
        await sharer.base.unshareApp({ publisher: sharer.identity.did, hash: app.hash });
        await holder2.base.knownSeederCounts([app], { fresh: true });
        expect(holder2.base.dht.cachedProviders(key)).toBeNull();
        clock += gap;
        await sharer.base.publishApp({ ...opts, created: app.created, expectedHash: app.hash });
        await waitFor(() => !!holder2.base.dht.cachedProviders(key));
        await link(newPeer, holder2);
        expect(await newPeer.base.findProviders(app.uri)).toContain(sharer.identity.did);
        expect(holder2.base.dht.cachedProviderClaims(key)?.get(sharer.identity.did)?.ts).toBe(now());
        return;
      }
      await link(sharer, directReader);
      sharer.base.start();
      const initialAddProviders = addProvidersToHolder2;
      for (let sec = 12; sec <= 120 * 60; sec += 12) {
        clock += 12_000;

        if (sec <= lastRead * 60 && sec % (5 * 60) === 0) {
          expect(await directReader.base.knownSeederCounts([app], { fresh: true })).toEqual([1]);
          clock += gap;
        }
        if (sec === 7 * 60) {
          await link(newPeer, holder2);
          expect(await newPeer.base.findProviders(app.uri)).toContain(sharer.identity.did);
        }
        await sharer.base.refreshProviders();
        if (sec === 24) expect(directReader.base.dht.cachedProviders(key)).toBeNull();
        if (sec === 36) expect(directReader.base.dht.cachedProviders(key)).toEqual([sharer.identity.did]);
        expect(holder2.base.dht.cachedProviders(key), `second ${sec}`).toEqual([sharer.identity.did]);
        if (sec >= 7 * 60 && sec % (5 * 60) === 0) {
          expect(await newPeer.base.findProviders(app.uri)).toContain(sharer.identity.did);
        }
      }

      expect(addProvidersToHolder2 - initialAddProviders).toBe(24);
    } finally {
      for (const peer of [sharer, holder1, holder2, directReader, newPeer]) {
        peer.base.close();
        peer.mesh.close();
      }
    }
  });

  test.each(['direct lookup', 'holder keeps copy', 'holder clears copy'])('%s after a 10 second backward clock correction', async (action) => {
    const { toHex, utf8 } = await import('../../extension/shared/bundle/bytes.js');
    let clock = Date.now();
    let offset = 10_000;
    const a = await spawn('A', { now: () => clock + offset });
    const b = await spawn('B', { now: () => clock });
    const reader = await spawn('reader', { now: () => clock });
    try {
      await link(a, b);
      a.base.start();
      const opts = { name: 'First', entry: 'index.html', files: { 'index.html': 'first' } };
      const first = await a.base.publishApp(opts);
      const key = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(first.uri))));
      const heldTime = () => b.base.dht.cachedProviderClaims(key)?.get(a.identity.did)?.ts;
      await waitFor(() => heldTime() === clock + offset);
      expect(heldTime()).toBe(clock + offset);
      let second;
      if (action === 'direct lookup') {
        await b.base.seedApp(await b.base.fetchApp(first.uri));
        second = await b.base.publishApp({ ...opts, name: 'Second', files: { 'index.html': 'second' } });
        await waitFor(() => !!a.base.dht.cachedProviders(key)?.includes(b.identity.did));
        expect(a.base.dht.cachedProviders(key)).toContain(b.identity.did);
      }
      await a.base.unshareApp({ hash: first.hash });
      if (action === 'holder clears copy') {
        await b.base.knownSeederCounts([first], { fresh: true });
        expect(heldTime()).toBeUndefined();
      }
      // why: keep the clock fixed so it cannot catch up during the lookup.
      offset = 0;
      await a.base.publishApp({ ...opts, created: first.created, expectedHash: first.hash });
      if (second) {
        await tick(40);
        await link(reader, a);
        const routes = reader.base.dht.routingTable;
        expect(routes.size()).toBe(1);
        const start = Date.now();
        const found = await reader.base.findProviders(first.uri);
        expect(routes.has(a.identity.did)).toBe(true);
        expect(found).toContain(b.identity.did);
        expect(Date.now() - start).toBeLessThan(1_000);
        expect(await reader.base.findProviders(second.uri)).toContain(b.identity.did);
        return;
      }
      await waitFor(() => heldTime() !== undefined);
      expect(heldTime()).toBe(action === 'holder keeps copy' ? clock + 10_000 : clock);
      await link(reader, b);
      expect(await reader.base.findProviders(first.uri)).toContain(a.identity.did);
      clock += PROVIDER_RENEW_INTERVAL_MS;
      await a.base.refreshProviders();
      expect(heldTime()).toBe(clock);
    } finally {
      for (const peer of [a, b, reader]) { peer.base.close(); peer.mesh.close(); }
    }
  }, 12_000);

  test('stopped sharer never restores or serves its own claim after a holder lookup or replayed ADD_PROVIDER', async () => {
    const { toHex, utf8 } = await import('../../extension/shared/bundle/bytes.js');
    let clock = 1_700_000_000_000;
    const sharer = await spawn('r39b-self-sharer', { now: () => clock });
    const holder = await spawn('r39b-self-holder', { now: () => clock });
    const observer = await spawn('r39b-self-observer', { now: () => clock });
    const otherSeeder = await spawn('r39b-self-other', { now: () => clock });
    try {
      await link(sharer, holder);
      await link(sharer, observer);
      await link(holder, observer);

      const app = await sharer.base.publishApp({ name: 'No self restore', entry: 'index.html', files: { 'index.html': 'no-self-restore' } });
      await sharer.base.announceProvider(app.uri);
      const key = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(app.uri))));
      expect(holder.base.dht.cachedProviders(key)).toEqual([sharer.identity.did]);
      const oldClaim = holder.base.node.dht.handle
        ? (await holder.base.node.dht.handle(observer.identity.did, { t: 'GET_PROVIDERS', key })).claims[0].entry
        : null;
      expect(oldClaim?.provider).toBe(sharer.identity.did);

      // Stop sharing on sharer while holder still retains sharer's old claim.
      await sharer.base.unshareApp({ publisher: sharer.identity.did, hash: app.hash });
      expect(sharer.base.dht.cachedProviders(key)).toBeNull();
      expect(holder.base.dht.cachedProviders(key)).toEqual([sharer.identity.did]);

      // Advance 1 minute; sharer runs a lookup that receives its own old claim from holder.
      clock += 60_000;
      const foundAfterStop = await sharer.base.findProviders(app.uri);
      expect(foundAfterStop).not.toContain(sharer.identity.did);
      expect(sharer.base.dht.cachedProviders(key)).toBeNull();

      // Sharer must not serve its own old claim on GET_PROVIDERS.
      const servedAfterLookup = await sharer.base.node.dht.handle(observer.identity.did, { t: 'GET_PROVIDERS', key });
      expect(servedAfterLookup.providers).not.toContain(sharer.identity.did);
      expect(servedAfterLookup.claims.map((c: any) => c.entry.provider)).not.toContain(sharer.identity.did);

      // Count on sharer must not include itself (0 when nobody else shares).
      expect(await sharer.base.checkSeederCount(app)).toBe(0);
      expect(sharer.base.dht.cachedProviders(key)).toBeNull();

      // A remote peer replaying sharer's old claim via ADD_PROVIDER must also be rejected.
      const replayResp = await sharer.base.node.dht.handle(holder.identity.did, { t: 'ADD_PROVIDER', entry: oldClaim });
      expect(replayResp.ok).toBe(false);
      expect(sharer.base.dht.cachedProviders(key)).toBeNull();

      // When another peer shares the same release, count is 1 (otherSeeder only), never 2.
      await link(otherSeeder, holder);
      await link(otherSeeder, sharer);
      const fetched = await (async () => {
        // Re-seed from fresh publish bytes on otherSeeder without restarting sharer.
        const { manifest, payload } = await (async () => {
          const temp = await spawn('r39b-temp', { now: () => clock });
          try {
            const p = await temp.base.publishApp({ name: 'Other seeder', entry: 'index.html', files: { 'index.html': 'other-seeder' } });
            await link(temp, otherSeeder);
            const res = await otherSeeder.base.fetchApp(p.uri, { timeoutMs: 500 });
            return { manifest: res.manifest, payload: res.payload, uri: p.uri, hash: p.hash };
          } finally {
            temp.base.close();
            temp.mesh.close();
          }
        })();
        return { manifest, payload };
      })();
      const otherHash = await otherSeeder.base.seedApp({ manifest: fetched.manifest, payload: fetched.payload });
      const otherUri = `peerd://${fetched.manifest.publisher}/${otherHash}`;
      const otherKey = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(otherUri))));
      await otherSeeder.base.announceProvider(otherUri);
      await sharer.base.seedApp({ manifest: fetched.manifest, payload: fetched.payload });
      await sharer.base.announceProvider(otherUri);
      expect(holder.base.dht.cachedProviders(otherKey)).toEqual(expect.arrayContaining([sharer.identity.did, otherSeeder.identity.did]));

      // Now sharer stops seeding the shared release while holder holds both claims.
      await sharer.base.unshareApp({ publisher: fetched.manifest.publisher, hash: otherHash });
      expect(await sharer.base.checkSeederCount({ uri: otherUri, publisher: fetched.manifest.publisher })).toBe(1);
      expect(sharer.base.dht.cachedProviders(otherKey)).toEqual([otherSeeder.identity.did]);
      const servedOther = await sharer.base.node.dht.handle(observer.identity.did, { t: 'GET_PROVIDERS', key: otherKey });
      expect(servedOther.providers).toEqual([otherSeeder.identity.did]);
    } finally {
      for (const peer of [sharer, holder, observer, otherSeeder]) {
        peer.base.close();
        peer.mesh.close();
      }
    }
  });
});
