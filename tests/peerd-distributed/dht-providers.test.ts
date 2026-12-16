import { describe, test, expect } from 'bun:test';
import { generateIdentity } from '../../extension/peerd-distributed/identity/keypair.js';
import { createDhtNode } from '../../extension/peerd-distributed/dht/node.js';
import { createDhtStore } from '../../extension/peerd-distributed/dht/store.js';
import { createProviderStore } from '../../extension/peerd-distributed/dht/provider-store.js';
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
    expect((await store.add(await signProvider({ key: KEY, ts: 1 }, a))).ok).toBe(true);
    expect(store.list(KEY)).toEqual([a.did]);
    const forged = { ...(await signProvider({ key: KEY, ts: 2 }, a)), provider: 'did:key:zSomeoneElse' };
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
