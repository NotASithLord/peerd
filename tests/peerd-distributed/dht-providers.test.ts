import { describe, test, expect } from 'bun:test';
import { generateIdentity } from '../../extension/peerd-distributed/identity/keypair.js';
import { createDhtNode } from '../../extension/peerd-distributed/dht/node.js';
import { createDhtStore } from '../../extension/peerd-distributed/dht/store.js';
import { createProviderStore, PROVIDER_TTL_MS, PROVIDER_CLOCK_SKEW_MS } from '../../extension/peerd-distributed/dht/provider-store.js';
import { nodeIdOf } from '../../extension/peerd-distributed/dht/distance.js';
import { signProvider } from '../../extension/peerd-distributed/dht/records.js';

const KEY = 'ab'.repeat(32); // a 64-hex content key

const makeNetwork = async (n: number, now = () => Date.now()) => {
  const network = new Map<string, any>();
  const nodes: any[] = [];
  for (let i = 0; i < n; i++) {
    const identity = await generateIdentity();
    const selfId = await nodeIdOf(identity.did);
    const rpc = async (contact: any, msg: any) => {
      const target = network.get(contact.did);
      if (!target) throw new Error('unreachable');
      return target.node.handle(identity.did, msg);
    };
    const node = createDhtNode({ identity, selfId, store: createDhtStore({ now }), providers: createProviderStore({ now }), rpc, now });
    const entry = { identity, node, selfId };
    network.set(identity.did, entry);
    nodes.push(entry);
  }
  return { nodes };
};
const seedFull = async (nodes: any[]) => { for (const a of nodes) for (const b of nodes) if (a !== b) await a.node.learn(b.identity.did); };
const seedStar = async (nodes: any[]) => { for (const b of nodes.slice(1)) { await nodes[0].node.learn(b.identity.did); await b.node.learn(nodes[0].identity.did); } };
const provide = async (n: any, key = KEY) => n.node.announceProvider(key, await signProvider({ key, ts: Date.now() }, n.identity));

describe('dht/provider-store', () => {
  test('verifies the self-signature, lists live providers, refuses a forgery', async () => {
    const a = await generateIdentity();
    const store = createProviderStore();
    const now = Date.now();
    expect((await store.add(await signProvider({ key: KEY, ts: now }, a))).ok).toBe(true);
    expect(store.list(KEY)).toEqual([a.did]);
    const forged = { ...(await signProvider({ key: KEY, ts: now + 1 }, a)), provider: 'did:key:zSomeoneElse' };
    expect((await store.add(forged)).ok).toBe(false);
  });

  test('entries expire after the TTL', async () => {
    let t = 1000;
    const a = await generateIdentity();
    const store = createProviderStore({ now: () => t, ttl: 100 });
    await store.add(await signProvider({ key: KEY, ts: t }, a));
    expect(store.list(KEY)).toHaveLength(1);
    t += 200;
    expect(store.list(KEY)).toHaveLength(0);
  });

  test('never caches zero: empty, expired, or removed lookups always return null', async () => {
    let t = 1000;
    const a = await generateIdentity();
    const store = createProviderStore({ now: () => t, ttl: 100 });
    expect(store.lookup(KEY)).toBeNull();
    const claim = await signProvider({ key: KEY, ts: t }, a);
    await store.add(claim);
    expect(store.lookup(KEY)).toEqual([a.did]);
    expect(store.entries(KEY)).toEqual([{ entry: claim, ageMs: 0 }]);
    t += 40;
    expect(store.entries(KEY)).toEqual([{ entry: claim, ageMs: 40 }]);
    // Re-adding an already-held claim never extends its TTL.
    await store.add(claim);
    expect(store.entries(KEY)).toEqual([{ entry: claim, ageMs: 40 }]);
    t += 70;
    expect(store.lookup(KEY)).toBeNull();
    expect(store.list(KEY)).toEqual([]);
    await store.add(await signProvider({ key: KEY, ts: t }, a));
    expect(store.remove(KEY, a.did)).toBe(true);
    expect(store.lookup(KEY)).toBeNull();
  });
});

describe('dht node - unresolved referrals', () => {
  test('provider IDs without signed claims stay unresolved and keep cache unknown', async () => {
    const reader = await generateIdentity();
    const olderMaker = await generateIdentity();
    const store = createProviderStore();
    const node = createDhtNode({
      identity: reader,
      selfId: await nodeIdOf(reader.did),
      store: createDhtStore(),
      providers: store,
      // Parent-commit responder shape: provider IDs only, no signed claims.
      rpc: async () => ({ t: 'PROVIDERS', providers: [olderMaker.did], nodes: [] }),
    });
    await node.learn(olderMaker.did);
    let unresolved = 0;
    const contacts = await node.findProviderContacts(KEY, { onUnresolvedReferral: () => { unresolved += 1; } });
    expect(contacts.map((c: any) => c.did)).toEqual([olderMaker.did]);
    expect(unresolved).toBe(1);
    expect(node.cachedProviders(KEY)).toBeNull();
  });

  test('empty GET_PROVIDERS reply keeps cache unknown (null), never cached empty', async () => {
    const reader = await generateIdentity();
    const peer = await generateIdentity();
    const store = createProviderStore();
    const node = createDhtNode({
      identity: reader,
      selfId: await nodeIdOf(reader.did),
      store: createDhtStore(),
      providers: store,
      rpc: async () => ({ t: 'PROVIDERS', providers: [], claims: [], nodes: [] }),
    });
    await node.learn(peer.did);
    let answered = 0;
    const contacts = await node.findProviderContacts(KEY, { onAnswered: () => { answered += 1; } });
    expect(answered).toBe(1);
    expect(contacts).toEqual([]);
    expect(node.cachedProviders(KEY)).toBeNull();
  });
});

describe('dht node — provider sets', () => {
  test('announceProvider then findProviders resolves across a full mesh', async () => {
    const { nodes } = await makeNetwork(8);
    await seedFull(nodes);
    const { stored } = await provide(nodes[0]);
    expect(stored).toBeGreaterThan(0); // ADD_PROVIDER landed on remote k-closest nodes
    expect(await nodes[5].node.findProviders(KEY)).toContain(nodes[0].identity.did);
  });

  test('multiple providers under one key all surface', async () => {
    const { nodes } = await makeNetwork(8);
    await seedFull(nodes);
    await provide(nodes[0]); await provide(nodes[1]); await provide(nodes[2]);
    const found = await nodes[6].node.findProviders(KEY);
    for (const i of [0, 1, 2]) expect(found).toContain(nodes[i].identity.did);
  });

  test('multi-hop: a provider announced through one bootstrap is findable by another', async () => {
    const { nodes } = await makeNetwork(12);
    await seedStar(nodes);          // node5, node9 each know ONLY node0
    await provide(nodes[5]);
    expect(await nodes[9].node.findProviders(KEY)).toContain(nodes[5].identity.did);
  });
});

test('parallel provider referrals cannot race past the contact cap', async () => {
  const identity = await generateIdentity();
  const brokers = await Promise.all(Array.from({ length: 3 }, () => generateIdentity()));
  const referred = await Promise.all(Array.from({ length: 192 }, () => generateIdentity()));
  const node = createDhtNode({
    identity, selfId: await nodeIdOf(identity.did), store: createDhtStore(),
    rpc: async (contact) => ({ providers: referred.slice(brokers.findIndex((peer) => peer.did === contact.did) * 64).map((peer) => peer.did) }),
  });
  for (const broker of brokers) await node.learn(broker.did);
  const contacts = await node.findProviderContacts(KEY);
  expect(contacts).toHaveLength(64);
  expect(contacts.every((contact) => brokers.some((broker) => broker.did === contact.hints.broker))).toBe(true);
});


test('provider lookup reports RPC and malformed-reply uncertainty without losing valid referrals', async () => {
  const identity = await generateIdentity();
  const broker = await generateIdentity();
  const provider = await generateIdentity();
  let mode = 'failure';
  let failures = 0;
  const node = createDhtNode({
    identity, selfId: await nodeIdOf(identity.did), store: createDhtStore(),
    rpc: async () => {
      if (mode === 'failure') throw new Error('unreachable');
      if (mode === 'malformed') return { t: 'ERR' };
      return { t: 'PROVIDERS', providers: mode === 'provider' ? [provider.did] : [], nodes: [] };
    },
  });
  for (const next of ['failure', 'malformed', 'empty', 'provider']) {
    mode = next;
    failures = 0;
    await node.learn(broker.did);
    const result = await node.findProviderContacts(KEY, { onQueryFailure: () => { failures++; } });
    expect(failures).toBe(next === 'failure' || next === 'malformed' ? 1 : 0);
    expect(result.map(contact => contact.did)).toEqual(next === 'provider' ? [provider.did] : []);
  }
});

test('B01: provider store remove with maxTs/maxSeq never deletes a newer signed claim', async () => {
  let clock = 1000;
  const store = createProviderStore({ now: () => clock });
  const maker = await generateIdentity();
  const c1 = await signProvider({ key: KEY, ts: 1000 }, maker);
  await store.add(c1);
  const first = store.claims(KEY)?.get(maker.did);
  expect(first?.ts).toBe(1000);

  // Newer claim replaces the old one.
  const c2 = await signProvider({ key: KEY, ts: 1001 }, maker);
  await store.add(c2);
  const second = store.claims(KEY)?.get(maker.did);
  expect(second?.ts).toBe(1001);
  expect((second?.seq ?? 0) > (first?.seq ?? 0)).toBe(true);

  // Stale absence removal keyed to the older ts/seq must keep the newer claim.
  expect(store.remove(KEY, maker.did, { maxTs: first!.ts, maxSeq: first!.seq })).toBe(false);
  expect(store.lookup(KEY)).toEqual([maker.did]);

  // Removal matching the current claim succeeds, and empty store returns null.
  expect(store.remove(KEY, maker.did, { maxTs: second!.ts, maxSeq: second!.seq })).toBe(true);
  expect(store.lookup(KEY)).toBeNull();
  expect(store.claims(KEY)).toBeNull();
});

test('B01: GET_PROVIDERS subtracts elapsed request time from a claim remaining lifetime', async () => {
  const maker = await generateIdentity();
  const reader = await generateIdentity();

  // Case 1: 10 ms left at responder, 100 ms in transit -> expired on arrival.
  {
    let clock = 1000;
    const makerStore = createProviderStore({ now: () => clock, ttl: 1000 });
    const readerStore = createProviderStore({ now: () => clock, ttl: 1000 });
    const claim = await signProvider({ key: KEY, ts: clock }, maker);
    await makerStore.add(claim);
    const makerNode = createDhtNode({
      identity: maker,
      selfId: await nodeIdOf(maker.did),
      store: createDhtStore({ now: () => clock }),
      providers: makerStore,
      rpc: async () => ({ t: 'ERR' }),
      now: () => clock,
    });
    const readerNode = createDhtNode({
      identity: reader,
      selfId: await nodeIdOf(reader.did),
      store: createDhtStore({ now: () => clock }),
      providers: readerStore,
      rpc: async (_contact, msg) => {
        const resp = await makerNode.handle(reader.did, msg);
        clock += 100;
        return resp;
      },
      now: () => clock,
    });
    await readerNode.learn(maker.did);

    clock = 1990; // 10 ms left
    let unresolved = 0;
    await readerNode.findProviderContacts(KEY, { onUnresolvedReferral: () => { unresolved += 1; } });
    expect(makerStore.lookup(KEY)).toBeNull();
    expect(readerStore.lookup(KEY)).toBeNull();
    expect(unresolved).toBe(1);
  }

  // Case 2: 10 ms left at responder, 4 ms in transit -> 6 ms left on arrival.
  {
    let clock = 1000;
    const makerStore = createProviderStore({ now: () => clock, ttl: 1000 });
    const readerStore = createProviderStore({ now: () => clock, ttl: 1000 });
    const claim = await signProvider({ key: KEY, ts: clock }, maker);
    await makerStore.add(claim);
    const makerNode = createDhtNode({
      identity: maker,
      selfId: await nodeIdOf(maker.did),
      store: createDhtStore({ now: () => clock }),
      providers: makerStore,
      rpc: async () => ({ t: 'ERR' }),
      now: () => clock,
    });
    const readerNode = createDhtNode({
      identity: reader,
      selfId: await nodeIdOf(reader.did),
      store: createDhtStore({ now: () => clock }),
      providers: readerStore,
      rpc: async (_contact, msg) => {
        const resp = await makerNode.handle(reader.did, msg);
        clock += 4;
        return resp;
      },
      now: () => clock,
    });
    await readerNode.learn(maker.did);

    clock = 1990; // 10 ms left
    await readerNode.findProviderContacts(KEY);
    expect(readerStore.lookup(KEY)).toEqual([maker.did]);
    expect(readerStore.entries(KEY)).toEqual([{ entry: claim, ageMs: 994 }]);
    clock += 5; // 1 ms left (t = 1999)
    expect(readerStore.lookup(KEY)).toEqual([maker.did]);
    clock += 1; // 0 ms left (t = 2000)
    expect(readerStore.lookup(KEY)).toBeNull();
  }
});

test('B01 review: provider-store uses one time reference for expiry check and stored start time across a clock step', async () => {
  const maker = await generateIdentity();
  const claim = await signProvider({ key: KEY, ts: 1000 }, maker);

  // Claim has 10 ms left at responder (ageMs = 990) and spent 4 ms in transit (elapsedMs = 4).
  // The clock reads 1994 at entry and after verification, then advances to 1995 if read again
  // before storage finishes. Using one time reference keeps addedAt = 1000 and expires at 2000.
  let reads = 0;
  let fixedClock: number | null = null;
  const readerStore = createProviderStore({
    ttl: 1000,
    now: () => {
      if (fixedClock !== null) return fixedClock;
      reads += 1;
      return reads <= 2 ? 1994 : 1995;
    },
  });

  const added = await readerStore.add(claim, { ageMs: 990, elapsedMs: 4 });
  expect(added).toEqual({ ok: true });

  fixedClock = 1995;
  expect(readerStore.entries(KEY)).toEqual([{ entry: claim, ageMs: 995 }]);

  fixedClock = 1999; // 1 ms left
  expect(readerStore.lookup(KEY)).toEqual([maker.did]);

  fixedClock = 2000; // exact expiry: must NOT be extended to 2001
  expect(readerStore.lookup(KEY)).toBeNull();
});

describe('provider claim 15-minute expiry and signed-ts age bound', () => {
  const EXPECTED_TTL_MS = 15 * 60 * 1000;
  const EXPECTED_SKEW_MS = PROVIDER_CLOCK_SKEW_MS;

  test('claim whose sharer stopped renewing expires across holders and re-importers within 15 minutes plus skew', async () => {
    expect(PROVIDER_TTL_MS).toBe(EXPECTED_TTL_MS);

    let clock = 1_700_000_000_000;
    const sharer = await generateIdentity();
    const holder = await generateIdentity();
    const importer1 = await generateIdentity();
    const importer2 = await generateIdentity();
    const replayImporter = await generateIdentity();

    const holderStore = createProviderStore({ now: () => clock });
    const importer1Store = createProviderStore({ now: () => clock });
    const importer2Store = createProviderStore({ now: () => clock });
    const replayStore = createProviderStore({ now: () => clock });

    const holderNode = createDhtNode({
      identity: holder,
      selfId: await nodeIdOf(holder.did),
      store: createDhtStore({ now: () => clock }),
      providers: holderStore,
      rpc: async () => ({ t: 'ERR' }),
      now: () => clock,
    });
    const importer1Node = createDhtNode({
      identity: importer1,
      selfId: await nodeIdOf(importer1.did),
      store: createDhtStore({ now: () => clock }),
      providers: importer1Store,
      rpc: async (_c, msg) => holderNode.handle(importer1.did, msg),
      now: () => clock,
    });
    const importer2Node = createDhtNode({
      identity: importer2,
      selfId: await nodeIdOf(importer2.did),
      store: createDhtStore({ now: () => clock }),
      providers: importer2Store,
      rpc: async (_c, msg) => importer1Node.handle(importer2.did, msg),
      now: () => clock,
    });
    await importer1Node.learn(holder.did);
    await importer2Node.learn(importer1.did);

    // Sharer announces once at t = 0 and then stops renewing.
    const claim = await signProvider({ key: KEY, ts: clock }, sharer);
    expect(await holderNode.handle(sharer.did, { t: 'ADD_PROVIDER', entry: claim })).toMatchObject({ t: 'PROVIDED', ok: true });

    // Honest re-importers fetch at t = 6m and t = 10m.
    clock += 6 * 60_000;
    await importer1Node.findProviderContacts(KEY);
    expect(importer1Store.lookup(KEY)).toEqual([sharer.did]);
    expect(importer1Store.entries(KEY)[0].ageMs).toBe(6 * 60_000);

    clock += 4 * 60_000; // t = 10m
    await importer2Node.findProviderContacts(KEY);
    expect(importer2Store.lookup(KEY)).toEqual([sharer.did]);
    expect(importer2Store.entries(KEY)[0].ageMs).toBe(10 * 60_000);

    // A stale peer replays the exact claim via ADD_PROVIDER (no ageMs) at t = 10m.
    expect((await replayStore.add(claim)).ok).toBe(true);
    expect(replayStore.entries(KEY)[0].ageMs).toBe(10 * 60_000);

    // Just before 15m, honest holders and re-importers still see it.
    clock += 5 * 60_000 - 1; // t = 14m59.999s
    expect(holderStore.lookup(KEY)).toEqual([sharer.did]);
    expect(importer1Store.lookup(KEY)).toEqual([sharer.did]);
    expect(importer2Store.lookup(KEY)).toEqual([sharer.did]);
    expect(replayStore.lookup(KEY)).toEqual([sharer.did]);

    // At 15m exact, all honest holders, re-importers, and matching-clock replays drop it.
    clock += 1; // t = 15m00s
    expect(holderStore.lookup(KEY)).toBeNull();
    expect(importer1Store.lookup(KEY)).toBeNull();
    expect(importer2Store.lookup(KEY)).toBeNull();
    expect(replayStore.lookup(KEY)).toBeNull();
    expect(await replayStore.add(claim)).toEqual({ ok: false, reason: 'expired' });
    expect(await replayStore.add(claim, { ageMs: 0, elapsedMs: 0 })).toEqual({ ok: false, reason: 'expired' });

    // At 15m + skew, still expired and refuses any new replay.
    clock += EXPECTED_SKEW_MS; // t = 16m00s
    expect(replayStore.lookup(KEY)).toBeNull();
    expect(await replayStore.add(claim)).toEqual({ ok: false, reason: 'expired' });
    expect(await replayStore.add(claim, { ageMs: 0, elapsedMs: 0 })).toEqual({ ok: false, reason: 'expired' });

    // A far-future signed ts beyond the skew allowance is also rejected.
    const postDated = await signProvider({ key: KEY, ts: clock + EXPECTED_SKEW_MS + 1 }, sharer);
    expect(await replayStore.add(postDated)).toEqual({ ok: false, reason: 'expired' });
  });

  test('re-served copy cannot reset its age across honest or age-omitting hops', async () => {
    let clock = 1_700_000_000_000;
    const sharer = await generateIdentity();
    const peerA = await generateIdentity();
    const peerB = await generateIdentity();

    const storeA = createProviderStore({ now: () => clock });
    const storeB = createProviderStore({ now: () => clock });
    const claim = await signProvider({ key: KEY, ts: clock }, sharer);
    expect((await storeA.add(claim)).ok).toBe(true);

    // Peer A re-serves at t = 12m, but lies with ageMs: 0 (or omits ageMs like an old format).
    clock += 12 * 60_000;
    expect(storeA.entries(KEY)).toEqual([{ entry: claim, ageMs: 12 * 60_000 }]);

    const lyingNode = createDhtNode({
      identity: peerB,
      selfId: await nodeIdOf(peerB.did),
      store: createDhtStore({ now: () => clock }),
      providers: storeB,
      rpc: async () => ({ t: 'PROVIDERS', providers: [sharer.did], claims: [{ entry: claim, ageMs: 0 }], nodes: [] }),
      now: () => clock,
    });
    await lyingNode.learn(peerA.did);
    await lyingNode.findProviderContacts(KEY);

    // Peer B's stored age must be bounded by signed ts (12m), never reset to 0.
    expect(storeB.entries(KEY)).toEqual([{ entry: claim, ageMs: 12 * 60_000 }]);
    // Negative ageMs must be rejected outright.
    const storeC = createProviderStore({ now: () => clock });
    expect(await storeC.add(claim, { ageMs: -1_000, elapsedMs: 0 })).toEqual({ ok: false, reason: 'expired' });

    // Peer B expires at t = 15m, not 12m + 15m = 27m.
    clock += 3 * 60_000; // t = 15m
    expect(storeB.lookup(KEY)).toBeNull();
  });

  test('old-format peer renewing every 30 minutes is visible to new readers from each renewal until 15 minutes after it', async () => {
    let clock = 1_700_000_000_000;
    const oldSharer = await generateIdentity();
    const newReader = await generateIdentity();

    // Old Peerd version: 1h TTL store, renews every 30 minutes, sends bare claims without ageMs.
    const oldStore = createProviderStore({ now: () => clock, ttl: 60 * 60 * 1000 });
    const newStore = createProviderStore({ now: () => clock });
    const newReaderNode = createDhtNode({
      identity: newReader,
      selfId: await nodeIdOf(newReader.did),
      store: createDhtStore({ now: () => clock }),
      providers: newStore,
      rpc: async () => {
        const current = oldStore.entries(KEY);
        return {
          t: 'PROVIDERS',
          providers: current.map((c: any) => c.entry.provider),
          claims: current.map((c: any) => c.entry),
          nodes: [],
        };
      },
      now: () => clock,
    });
    await newReaderNode.learn(oldSharer.did);

    // Walk through 3 old-style 30-minute renewal cycles (0m, 30m, 60m).
    for (let cycle = 0; cycle < 3; cycle += 1) {
      const claim = await signProvider({ key: KEY, ts: clock }, oldSharer);
      await oldStore.add(claim);
      // Old peer pushes ADD_PROVIDER on renewal.
      expect((await newStore.add(claim)).ok).toBe(true);
      expect(newStore.lookup(KEY)).toEqual([oldSharer.did]);

      // Still visible 14m59s after renewal.
      clock += EXPECTED_TTL_MS - 1_000;
      expect(newStore.lookup(KEY)).toEqual([oldSharer.did]);

      // Expires at 15m after renewal.
      clock += 1_000;
      expect(newStore.lookup(KEY)).toBeNull();

      // At 20m (past 15m + skew), old peer still holds its 60m claim, but new reader rejects it.
      clock += 5 * 60_000;
      expect(oldStore.lookup(KEY)).toEqual([oldSharer.did]);
      await newReaderNode.findProviderContacts(KEY);
      expect(newStore.lookup(KEY)).toBeNull();

      // Advance to next 30m renewal.
      clock += 10 * 60_000;
    }
  });

  test('fast signer clock (60 s ahead) re-added without age expires by 16 minutes after actual signing and never lasts 17 minutes', async () => {
    const t0 = 1_700_000_000_000;
    let clock = t0;
    const sharer = await generateIdentity();
    const reader = await generateIdentity();
    const sender = await generateIdentity();

    const directStore = createProviderStore({ now: () => clock });
    const lookupStore = createProviderStore({ now: () => clock });

    // Signer clock is 60 s ahead of receiver clock.
    const claim = await signProvider({ key: KEY, ts: t0 + EXPECTED_SKEW_MS }, sharer);
    expect((await directStore.add(claim)).ok).toBe(true);
    expect(directStore.lookup(KEY)).toEqual([sharer.did]);

    // First copy expires at minute 15 (receiver time).
    clock = t0 + EXPECTED_TTL_MS;
    expect(directStore.lookup(KEY)).toBeNull();

    // Re-add the exact same claim without ageMs (direct ADD_PROVIDER and via GET_PROVIDERS omitting ageMs).
    const lookupNode = createDhtNode({
      identity: reader,
      selfId: await nodeIdOf(reader.did),
      store: createDhtStore({ now: () => clock }),
      providers: lookupStore,
      rpc: async () => ({ t: 'PROVIDERS', providers: [sharer.did], claims: [{ entry: claim }], nodes: [] }),
      now: () => clock,
    });
    await lookupNode.learn(sender.did);
    await directStore.add(claim);
    await lookupNode.findProviderContacts(KEY);

    // At minute 16 (15 minutes after signed ts, 16 minutes after actual signing),
    // both copies MUST already be expired and cannot be re-added; never live to minute 17.
    clock = t0 + EXPECTED_TTL_MS + EXPECTED_SKEW_MS; // minute 16
    expect(directStore.lookup(KEY)).toBeNull();
    expect(lookupStore.lookup(KEY)).toBeNull();
    expect(await directStore.add(claim)).toEqual({ ok: false, reason: 'expired' });
    await lookupNode.findProviderContacts(KEY);
    expect(lookupStore.lookup(KEY)).toBeNull();

    // Also gone at 16 minutes after the signed ts (minute 17 receiver time).
    clock = claim.ts + EXPECTED_TTL_MS + EXPECTED_SKEW_MS;
    expect(directStore.lookup(KEY)).toBeNull();
    expect(lookupStore.lookup(KEY)).toBeNull();
    expect(await directStore.add(claim)).toEqual({ ok: false, reason: 'expired' });

    // With matching clocks, re-adding without age at minute 15 is rejected immediately (never lasts to minute 16).
    let matchClock = t0;
    const matchStore = createProviderStore({ now: () => matchClock });
    const matchClaim = await signProvider({ key: KEY, ts: t0 }, sharer);
    expect((await matchStore.add(matchClaim)).ok).toBe(true);
    matchClock = t0 + EXPECTED_TTL_MS;
    expect(matchStore.lookup(KEY)).toBeNull();
    expect(await matchStore.add(matchClaim)).toEqual({ ok: false, reason: 'expired' });
  });
});
