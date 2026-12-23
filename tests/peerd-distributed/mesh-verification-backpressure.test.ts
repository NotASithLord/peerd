import { describe, expect, test } from 'bun:test';
import { generateIdentity } from '../../extension/peerd-distributed/identity/keypair.js';
import { createBufferedChannel, memoryPair } from '../../extension/peerd-distributed/transport/channel.js';
import { localSessionBindings } from '../../extension/peerd-distributed/transport/channel-binding.js';
import { createSession } from '../../extension/peerd-distributed/transport/session.js';
import {
  createRoomMesh,
  MAX_FRAME_WALK_DEPTH,
  MAX_FRAME_WALK_NODES,
  PENDING_VERIFY_BYTES_PER_MESH,
  PENDING_VERIFY_BYTES_PER_PEER,
  PENDING_VERIFY_FRAMES_PER_MESH,
  PENDING_VERIFY_FRAMES_PER_PEER,
  VERIFY_OVERFLOW_DROP_THRESHOLD,
  VERIFY_WAITERS_PER_CHECK,
  VERIFY_WAITERS_PER_MESH,
  VERIFY_WAITERS_PER_PEER,
} from '../../extension/peerd-distributed/transport/mesh.js';
import { createPeer, MAX_DATA_CHANNEL_FRAME_BYTES } from '../../extension/peerd-distributed/transport/peer.js';
import { buildEnvelope, envelopeBytes, signEnvelope } from '../../extension/peerd-distributed/transport/envelope.js';
import { createGossip } from '../../extension/peerd-distributed/gossip/topic.js';
import { createBaseNetwork } from '../../extension/peerd-distributed/base-network.js';

const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (predicate: () => boolean, timeoutMs = 4_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await tick(15);
};

const mockChannel = () => {
  let handler: (msg: any) => void = () => {};
  let closed = false;
  return {
    send: (_msg: any) => {},
    setHandler: (h: (msg: any) => void) => { handler = h; },
    onClose: (_cb: () => void) => () => {},
    close: () => { closed = true; },
    receive: (msg: any) => handler(msg),
    closed: () => closed,
  };
};

const linkMeshes = async (a: any, b: any, hooks: {
  onSendFromA?: (msg: any, next: () => Promise<void> | void) => Promise<void> | void;
  onSendFromB?: (msg: any, next: () => Promise<void> | void) => Promise<void> | void;
} = {}) => {
  const [ca, cb] = memoryPair();
  await Promise.all([
    createSession({ channel: ca, identity: a.identity }),
    createSession({ channel: cb, identity: b.identity }),
  ]);
  if (hooks.onSendFromA) {
    const orig = ca.send;
    ca.send = (msg: any, opts?: any) => Promise.resolve(hooks.onSendFromA!(msg, () => orig(msg, opts)));
  }
  if (hooks.onSendFromB) {
    const orig = cb.send;
    cb.send = (msg: any, opts?: any) => Promise.resolve(hooks.onSendFromB!(msg, () => orig(msg, opts)));
  }
  a.mesh.addLink(ca, b.identity.did);
  b.mesh.addLink(cb, a.identity.did);
};

const spawnBasePeer = async (label: string, opts: { now?: () => number; audit?: (type: string, detail?: any) => void } = {}) => {
  const identity = await generateIdentity();
  const mesh = createRoomMesh({ roomId: 'lobby', identity, now: opts.now, audit: opts.audit ?? null });
  const base = await createBaseNetwork({ identity, mesh, meta: () => ({ name: label }), now: opts.now, audit: opts.audit ?? null });
  return { identity, mesh, base, label };
};

const baseClique = async (n: number, opts: { now?: () => number; audit?: (type: string, detail?: any) => void } = {}) => {
  const peers = [];
  for (let i = 0; i < n; i += 1) peers.push(await spawnBasePeer(`p${i}`, opts));
  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) await linkMeshes(peers[i], peers[j]);
  }
  return peers;
};

const countLinks = (peers: Array<{ mesh: any }>) =>
  peers.reduce((sum, peer) => sum + peer.mesh.peers().length, 0) / 2;

// Each publication sends 9 copies. Each receiver forwards 8 more after delivery.
const receivedCopies = (peers: Array<{ gossip: ReturnType<typeof createGossip> }>) =>
  peers.reduce((sum, peer) => sum + peer.gossip.stats().received, 0);

describe('mesh verification cache and backpressure', () => {
  test('duplicate gossip frames across a 10-peer clique are verified once per unique frame and keep all 45 links open', async () => {
    const overflows: any[] = [];
    const peers: Array<{ identity: any; mesh: any; gossip: any }> = [];
    for (let i = 0; i < 10; i += 1) {
      const identity = await generateIdentity();
      const mesh = createRoomMesh({
        roomId: 'room',
        identity,
        audit: (type, detail) => { if (type === 'peer_verification_overflow') overflows.push(detail); },
      });
      const gossip = createGossip({ mesh });
      peers.push({ identity, mesh, gossip });
    }
    try {
      for (let i = 0; i < peers.length; i += 1) {
        for (let j = i + 1; j < peers.length; j += 1) await linkMeshes(peers[i], peers[j]);
      }
      expect(countLinks(peers)).toBe(45);

      const delivered: number[] = Array(peers.length).fill(0);
      for (let i = 0; i < peers.length; i += 1) {
        peers[i].gossip.subscribe('announce', () => { delivered[i] += 1; });
      }

      // 8 peers each publish 6 announcements concurrently (48 unique frames -> 48 * 81 = 3888 sends).
      const origVerify = crypto.subtle.verify.bind(crypto.subtle);
      let ed25519VerifyCalls = 0;
      (crypto.subtle as any).verify = (...args: Parameters<SubtleCrypto['verify']>) => {
        ed25519VerifyCalls += 1;
        return origVerify(...args);
      };
      try {
        await Promise.all(
          peers.slice(0, 8).flatMap((peer, pIdx) =>
            Array.from({ length: 6 }, (_, k) => peer.gossip.publish('announce', { pIdx, k })),
          ),
        );
        await waitFor(() => delivered[8] === 48 && delivered[9] === 48 && receivedCopies(peers) === 48 * 81, 5_000);
        expect(receivedCopies(peers)).toBe(48 * 81);
      } finally {
        (crypto.subtle as any).verify = origVerify;
      }

      expect(overflows).toEqual([]);
      expect(countLinks(peers)).toBe(45);
      // Peers 8 and 9 did not publish, so each receives all 48 announcements exactly once.
      expect(delivered[8]).toBe(48);
      expect(delivered[9]).toBe(48);
      expect(ed25519VerifyCalls).toBeLessThanOrEqual(480);
      const stats8 = peers[8].mesh.stats().verification;
      expect(stats8.verified).toBe(48);
      // Routes vary. Gossip counts every copy after verification, including duplicates.
      expect(stats8.cacheHits + stats8.inFlightJoins).toBe(peers[8].gossip.stats().received - 48);
      expect(stats8.overflowCloses).toBe(0);
    } finally {
      for (const peer of peers) {
        peer.gossip.close();
        peer.mesh.close();
      }
    }
  });

  test('24 concurrent gossip announcements on 10 peers verify once per peer and keep all 45 links open', async () => {
    const overflows: any[] = [];
    const peers: Array<{ identity: any; mesh: any; gossip: any }> = [];
    for (let i = 0; i < 10; i += 1) {
      const identity = await generateIdentity();
      const mesh = createRoomMesh({
        roomId: 'room',
        identity,
        audit: (type, detail) => { if (type === 'peer_verification_overflow') overflows.push(detail); },
      });
      const gossip = createGossip({ mesh });
      peers.push({ identity, mesh, gossip });
    }
    try {
      for (let i = 0; i < peers.length; i += 1) {
        for (let j = i + 1; j < peers.length; j += 1) await linkMeshes(peers[i], peers[j]);
      }
      const got = new Set<string>();
      peers[9].gossip.subscribe('announce', (m: any) => got.add(m.id));
      await Promise.all(
        peers.slice(0, 8).flatMap((peer, pIdx) =>
          Array.from({ length: 3 }, (_, k) => peer.gossip.publish('announce', { pIdx, k })),
        ),
      );
      await waitFor(() => got.size === 24 && receivedCopies(peers) === 24 * 81, 4_000);
      expect(receivedCopies(peers)).toBe(24 * 81);
      expect(got.size).toBe(24);
      expect(overflows).toEqual([]);
      expect(countLinks(peers)).toBe(45);
      expect(peers[9].mesh.stats().verification.verified).toBe(24);
    } finally {
      for (const peer of peers) {
        peer.gossip.close();
        peer.mesh.close();
      }
    }
  });

  test('96 and 130 concurrent DHT GET_PROVIDERS lookups keep all links open with exact values, sends, and bounded drops', async () => {
    const overflows: any[] = [];
    const audit = (type: string, detail?: any) => {
      if (type === 'peer_verification_overflow') overflows.push(detail);
    };
    const [makerA, makerB, reader96, reader130] = await Promise.all([
      spawnBasePeer('makerA', { audit }),
      spawnBasePeer('makerB', { audit }),
      spawnBasePeer('reader96', { audit }),
      spawnBasePeer('reader130', { audit }),
    ]);
    const peers = [makerA, makerB, reader96, reader130];
    let m96 = 0;
    let g96 = 0;
    let m130 = 0;
    let g130 = 0;
    try {
      await linkMeshes(makerA, makerB);
      for (const maker of [makerA, makerB]) {
        await linkMeshes(maker, reader96, {
          onSendFromB: (msg, next) => {
            if (msg?.t === 'MANIFEST_REQ') m96 += 1;
            else if (msg?.ch === 1 && msg?.typ === 0 && msg?.body?.msg?.t === 'GET_PROVIDERS') g96 += 1;
            return next();
          },
        });
        await linkMeshes(maker, reader130, {
          onSendFromB: (msg, next) => {
            if (msg?.t === 'MANIFEST_REQ') m130 += 1;
            else if (msg?.ch === 1 && msg?.typ === 0 && msg?.body?.msg?.t === 'GET_PROVIDERS') g130 += 1;
            return next();
          },
        });
      }
      for (const peer of peers) peer.base.start();

      const apps: Array<{ uri: string; hash: string }> = [];
      for (let i = 0; i < 65; i += 1) {
        const a = await makerA.base.publishApp({
          name: `App A ${i}`,
          entry: 'index.html',
          files: { 'index.html': `app-a-${i}` },
        });
        await makerA.base.announceProvider(a.uri);
        apps.push(a);
        const b = await makerB.base.publishApp({
          name: `App B ${i}`,
          entry: 'index.html',
          files: { 'index.html': `app-b-${i}` },
        });
        await makerB.base.announceProvider(b.uri);
        apps.push(b);
      }

      expect(countLinks(peers)).toBe(5);
      // First read of 96 releases across 2 makers (96 MANIFEST_REQ / 192 GET_PROVIDERS).
      m96 = 0;
      g96 = 0;
      const counts96 = await reader96.base.knownSeederCounts(apps.slice(0, 96), { allowZero: false });
      expect(overflows).toEqual([]);
      expect(reader96.mesh.peers().length).toBe(2);
      expect(counts96).toEqual(Array(96).fill(1));
      expect(m96).toBe(96);
      expect(g96).toBe(192);
      for (const peer of peers) {
        expect(peer.mesh.stats().verification.overflowCloses).toBe(0);
        expect(peer.mesh.stats().verification.dropped).toBeLessThan(VERIFY_OVERFLOW_DROP_THRESHOLD);
      }

      // First read of 130 releases across 2 makers (130 MANIFEST_REQ / 260 GET_PROVIDERS).
      m130 = 0;
      g130 = 0;
      const counts130 = await reader130.base.knownSeederCounts(apps, { allowZero: false });
      expect(overflows).toEqual([]);
      expect(countLinks(peers)).toBe(5);
      expect(reader130.mesh.peers().length).toBe(2);
      expect(counts130).toEqual(Array(130).fill(1));
      expect(m130).toBe(130);
      expect(g130).toBe(260);
      for (const peer of peers) {
        expect(peer.mesh.stats().verification.overflowCloses).toBe(0);
        expect(peer.mesh.stats().verification.dropped).toBeLessThan(VERIFY_OVERFLOW_DROP_THRESHOLD);
      }
    } finally {
      for (const peer of peers) {
        peer.base.close();
        peer.mesh.close();
      }
    }
  });

  test('60 simultaneous publications from one maker on 10 peers keep all 45 links open', async () => {
    const overflows: any[] = [];
    const audit = (type: string, detail?: any) => {
      if (type === 'peer_verification_overflow') overflows.push(detail);
    };
    const peers: Array<Awaited<ReturnType<typeof spawnBasePeer>>> = [];
    for (let i = 0; i < 10; i += 1) peers.push(await spawnBasePeer(`pub${i}`, { audit }));
    let findNodes = 0;
    let addProviders = 0;
    try {
      for (let i = 0; i < peers.length; i += 1) {
        for (let j = i + 1; j < peers.length; j += 1) {
          await linkMeshes(peers[i], peers[j], i === 0 ? {
            onSendFromA: (msg, next) => {
              if (msg?.ch === 1 && msg?.typ === 0) {
                if (msg.body?.msg?.t === 'FIND_NODE') findNodes += 1;
                else if (msg.body?.msg?.t === 'ADD_PROVIDER') addProviders += 1;
              }
              return next();
            },
          } : {});
        }
      }
      for (const peer of peers) peer.base.start();

      const published60 = await Promise.all(
        Array.from({ length: 60 }, (_, i) =>
          peers[0].base.publishApp({
            name: `Pub ${i}`,
            entry: 'index.html',
            files: { 'index.html': `pub-60-${i}` },
          }),
        ),
      );
      await waitFor(() => findNodes >= 480 && addProviders >= 480, 6_000);
      expect(overflows).toEqual([]);
      expect(countLinks(peers)).toBe(45);
      expect(findNodes).toBe(480);
      expect(addProviders).toBe(480);
      for (const peer of peers) {
        expect(peer.mesh.stats().verification.overflowCloses).toBe(0);
      }
      const counts = await peers[1].base.knownSeederCounts(published60, { allowZero: false });
      expect(counts).toEqual(Array(60).fill(1));
      expect(countLinks(peers)).toBe(45);
    } finally {
      for (const peer of peers) {
        peer.base.close();
        peer.mesh.close();
      }
    }
  });

  test('80-release 10-reader refresh keeps all 45 links open and returns all 800 accurate counts', async () => {
    const overflows: any[] = [];
    const audit = (type: string, detail?: any) => {
      if (type === 'peer_verification_overflow') overflows.push(detail);
    };
    const peers: Array<Awaited<ReturnType<typeof spawnBasePeer>>> = [];
    for (let i = 0; i < 10; i += 1) peers.push(await spawnBasePeer(`ref${i}`, { audit }));
    let manifestReqs = 0;
    let getProviders = 0;
    try {
      for (let i = 0; i < peers.length; i += 1) {
        for (let j = i + 1; j < peers.length; j += 1) {
          const countSend = (msg: any, next: () => Promise<void> | void) => {
            if (msg?.t === 'MANIFEST_REQ') manifestReqs += 1;
            else if (msg?.ch === 1 && msg?.typ === 0 && msg?.body?.msg?.t === 'GET_PROVIDERS') getProviders += 1;
            return next();
          };
          await linkMeshes(peers[i], peers[j], { onSendFromA: countSend, onSendFromB: countSend });
        }
      }
      for (const peer of peers) peer.base.start();

      // Publish 80 releases across the 10 peers (8 per peer).
      const apps80: Array<{ uri: string; hash: string }> = [];
      for (let i = 0; i < 80; i += 1) {
        const owner = peers[i % peers.length];
        const app = await owner.base.publishApp({
          name: `Rel ${i}`,
          entry: 'index.html',
          files: { 'index.html': `rel-80-${i}` },
        });
        await owner.base.announceProvider(app.uri);
        apps80.push(app);
      }
      expect(countLinks(peers)).toBe(45);

      // All 10 readers refresh all 80 releases concurrently -> 800 ones and all 45 links held.
      manifestReqs = 0;
      getProviders = 0;
      const firstRefresh = await Promise.all(
        peers.map((peer) => peer.base.knownSeederCounts(apps80, { allowZero: false })),
      );
      expect(overflows).toEqual([]);
      expect(countLinks(peers)).toBe(45);
      expect(manifestReqs).toBe(720);
      expect(getProviders).toBeGreaterThan(0);
      for (const counts of firstRefresh) {
        expect(counts).toEqual(Array(80).fill(1));
      }

      // Repeat poll reuses refreshed claims: 720 MANIFEST_REQ / 0 GET_PROVIDERS, 800 ones, 45 links.
      manifestReqs = 0;
      getProviders = 0;
      const secondPoll = await Promise.all(
        peers.map((peer) => peer.base.knownSeederCounts(apps80, { allowZero: false })),
      );
      expect(overflows).toEqual([]);
      expect(countLinks(peers)).toBe(45);
      expect(manifestReqs).toBe(720);
      expect(getProviders).toBe(0);
      for (const counts of secondPoll) {
        expect(counts).toEqual(Array(80).fill(1));
      }
    } finally {
      for (const peer of peers) {
        peer.base.close();
        peer.mesh.close();
      }
    }
  });

  test('64 simultaneous seedApp and announcement bursts on 10 peers keep all 45 links open', async () => {
    const overflows: any[] = [];
    const peers = await baseClique(10, {
      audit: (type, detail) => { if (type === 'peer_verification_overflow') overflows.push(detail); },
    });
    const makers = peers.slice(0, 2);
    const receivers = peers.slice(2);
    try {
      for (const peer of peers) peer.base.start();

      const apps: Array<{ uri: string; hash: string }> = [];
      for (let m = 0; m < makers.length; m += 1) {
        for (let i = 0; i < 4; i += 1) {
          const app = await makers[m].base.publishApp({
            name: `Burst ${m}-${i}`,
            entry: 'index.html',
            files: { 'index.html': `burst-${m}-${i}` },
          });
          await makers[m].base.announceProvider(app.uri);
          apps.push(app);
        }
      }
      expect(countLinks(peers)).toBe(45);

      // Complete all 64 downloads before starting the 64 seedApp + announcement calls together.
      const downloaded: Array<{ receiver: any; app: { uri: string; hash: string }; bundle: any }> = [];
      for (const receiver of receivers) {
        for (const app of apps) {
          const bundle = await receiver.base.fetchApp(app.uri, { timeoutMs: 5_000 });
          downloaded.push({ receiver, app, bundle });
        }
      }
      expect(countLinks(peers)).toBe(45);

      // Start all 64 seedApp + announceProvider + gossip provider-notice bursts together.
      const gossips = peers.map((peer) => createGossip({ mesh: peer.mesh }));
      // Each notice has 9 direct sends. Each receiver forwards 8 copies through both gossip handlers.
      const completed = () => peers.reduce((sum, peer) => sum + peer.mesh.stats().sends.gossip.completed, 0);
      const expected = completed() + 64 * (9 + 9 * 2 * 8);
      try {
        await Promise.all(
          downloaded.map(async ({ receiver, app, bundle }) => {
            await receiver.base.seedApp({ manifest: bundle.manifest, payload: bundle.payload });
            await receiver.base.announceProvider(app.uri);
            const idx = peers.indexOf(receiver);
            await gossips[idx].publish('provider-notice', { uri: app.uri });
          }),
        );
        await waitFor(() => completed() >= expected);
        expect(completed()).toBeGreaterThanOrEqual(expected);
        expect(overflows).toEqual([]);
        expect(countLinks(peers)).toBe(45);
      } finally {
        for (const g of gossips) g.close();
      }
    } finally {
      for (const peer of peers) {
        peer.base.close();
        peer.mesh.close();
      }
    }
  });

  test('in-flight duplicate joins one verification without trusting early, and forged reused-id or bad-sig frames are rejected', async () => {
    const [identity, remoteA, remoteB] = await Promise.all([
      generateIdentity(),
      generateIdentity(),
      generateIdentity(),
    ]);
    const audits: Array<{ type: string; detail: any }> = [];
    const mesh = createRoomMesh({
      roomId: 'r',
      identity,
      audit: (type, detail) => audits.push({ type, detail }),
    });
    const linkA = mockChannel();
    const linkB = mockChannel();
    mesh.addLink(linkA, remoteA.did);
    mesh.addLink(linkB, remoteB.did);
    const delivered: any[] = [];
    mesh.onEnvelope((e: any) => delivered.push(e));

    const validEnv = await signEnvelope(
      buildEnvelope({ ch: 4, typ: 0, from: remoteA.did, body: { topic: 't', data: 'real' }, id: 'shared-id', ts: 1 }),
      remoteA,
    );

    // Pause Ed25519 verify so the second copy arrives strictly while the first is in flight.
    const origVerify = crypto.subtle.verify.bind(crypto.subtle);
    let releaseVerify: () => void = () => {};
    let verifyGate: Promise<void> | null = new Promise<void>((resolve) => { releaseVerify = resolve; });
    let verifyCalls = 0;
    (crypto.subtle as any).verify = async (...args: Parameters<SubtleCrypto['verify']>) => {
      verifyCalls += 1;
      if (verifyGate) await verifyGate;
      return origVerify(...args);
    };

    try {
      linkA.receive(validEnv);
      linkB.receive({ ...validEnv }); // exact same bytes via another link while in flight
      await waitFor(() => verifyCalls === 1 && mesh.stats().verification.inFlightJoins === 1, 2_000);
      // Unverified frames must NEVER be delivered before verification finishes.
      expect(delivered).toHaveLength(0);
      expect(verifyCalls).toBe(1);

      // Release verification: both links receive the frame, with only 1 Ed25519 verify call.
      releaseVerify();
      verifyGate = null;
      await waitFor(() => delivered.length === 2);
      expect(delivered).toHaveLength(2);
      expect(verifyCalls).toBe(1);
      expect(mesh.stats().verification.verified).toBe(1);
      expect(mesh.stats().verification.inFlightJoins).toBe(1);

      // A third copy arriving on a DIFFERENT link hits the LRU cache (still 1 verify call total).
      const remoteC = await generateIdentity();
      const linkC = mockChannel();
      mesh.addLink(linkC, remoteC.did);
      linkC.receive({ ...validEnv });
      await waitFor(() => delivered.length === 3);
      expect(verifyCalls).toBe(1);
      expect(mesh.stats().verification.cacheHits).toBe(1);

      // A repeated copy on linkA (which already delivered it recently) MUST NOT re-dispatch and counts as a drop.
      const dropsBefore = mesh.stats().verification.dropped;
      linkA.receive({ ...validEnv });
      await waitFor(() => mesh.stats().verification.dropped > dropsBefore, 2_000);
      expect(delivered).toHaveLength(3);
      expect(mesh.stats().verification.dropped).toBe(dropsBefore + 1);

      // Forged frame with reused id + same sig + tampered body MUST be rejected.
      linkB.receive({ ...validEnv, body: { topic: 't', data: 'forged' } });
      await waitFor(() => audits.filter((a) => a.type === 'peer_envelope_invalid').length === 1, 2_000);
      expect(delivered).toHaveLength(3);
      expect(audits.filter((a) => a.type === 'peer_envelope_invalid')).toHaveLength(1);

      // Forged frame with reused id + same body + bad sig MUST be rejected.
      linkB.receive({ ...validEnv, sig: 'AAAA' });
      await waitFor(() => audits.filter((a) => a.type === 'peer_envelope_invalid').length === 2, 2_000);
      expect(delivered).toHaveLength(3);
      expect(audits.filter((a) => a.type === 'peer_envelope_invalid')).toHaveLength(2);

      // Forged frame with reused id + claimed wrong signer MUST be rejected and trip abuse strikes.
      linkB.receive({ ...validEnv, from: remoteB.did });
      await waitFor(() => !mesh.hasLink(remoteB.did), 2_000);
      expect(delivered).toHaveLength(3);
      expect(audits.filter((a) => a.type === 'peer_envelope_invalid')).toHaveLength(3);
      expect(mesh.hasLink(remoteB.did)).toBe(false);
    } finally {
      (crypto.subtle as any).verify = origVerify;
      mesh.close();
    }
  });

  test('cancelled queued verification on one link lets another link verify and deliver the same frame, and forged in-flight frames reject all joiners', async () => {
    const [identity, remoteA, remoteB] = await Promise.all([
      generateIdentity(),
      generateIdentity(),
      generateIdentity(),
    ]);
    const audits: Array<{ type: string; detail: any }> = [];
    const mesh = createRoomMesh({
      roomId: 'r',
      identity,
      audit: (type, detail) => audits.push({ type, detail }),
    });
    const linkA = mockChannel();
    const linkB = mockChannel();
    mesh.addLink(linkA, remoteA.did);
    mesh.addLink(linkB, remoteB.did);
    const delivered: any[] = [];
    mesh.onEnvelope((e: any) => delivered.push(e));

    // Pre-sign 33 distinct frames for linkA: 32 fill active slots, #33 enters verificationQueue.
    const fillers = await Promise.all(
      Array.from({ length: 32 }, (_, i) =>
        signEnvelope(
          buildEnvelope({ ch: 4, typ: 0, from: remoteA.did, body: { topic: 't', data: `f-${i}` }, id: `f-${i}`, ts: i }),
          remoteA,
        ),
      ),
    );
    const shared = await signEnvelope(
      buildEnvelope({ ch: 4, typ: 0, from: remoteA.did, body: { topic: 't', data: 'shared-queued' }, id: 'shared-q', ts: 99 }),
      remoteA,
    );

    const origVerify = crypto.subtle.verify.bind(crypto.subtle);
    let releaseVerify: () => void = () => {};
    let gate: Promise<void> | null = new Promise<void>((resolve) => { releaseVerify = resolve; });
    (crypto.subtle as any).verify = async (...args: Parameters<SubtleCrypto['verify']>) => {
      if (gate) await gate;
      return origVerify(...args);
    };

    try {
      for (const f of fillers) linkA.receive(f);
      linkA.receive(shared); // queued behind 32 active verifications on linkA
      await tick(20);
      // linkB receives the exact same frame while linkA's entry is still queued -> joins in-flight.
      linkB.receive({ ...shared });
      await tick(20);
      // Close linkA BEFORE releasing crypto -> linkA's queued entry is cancelled (resolves null).
      mesh.removeLink(remoteA.did);
      gate = null;
      releaseVerify();
      await waitFor(() => delivered.some((e) => e.env.id === 'shared-q'), 2_000);
      expect(delivered.filter((e) => e.env.id === 'shared-q')).toHaveLength(1);
      expect(delivered.find((e) => e.env.id === 'shared-q').via).toBe(remoteB.did);

      // Now test a forged frame arriving concurrently on two links: both join and both reject.
      const linkC = mockChannel();
      const remoteC = await generateIdentity();
      mesh.addLink(linkC, remoteC.did);
      const forged = { ...shared, body: { topic: 't', data: 'tampered-in-flight' } };
      gate = new Promise<void>((resolve) => { releaseVerify = resolve; });
      linkB.receive(forged);
      linkC.receive({ ...forged });
      await tick(20);
      gate = null;
      releaseVerify();
      await waitFor(() => audits.filter((a) => a.type === 'peer_envelope_invalid').length === 2, 2_000);
      expect(delivered.some((e) => e.env.body?.data === 'tampered-in-flight')).toBe(false);
      expect(audits.filter((a) => a.type === 'peer_envelope_invalid')).toHaveLength(2);
    } finally {
      gate = null;
      releaseVerify();
      (crypto.subtle as any).verify = origVerify;
      mesh.close();
    }
  });

  test('queue-full drops new frames with rate-limited logging during a burst, and disconnects only on sustained flood', async () => {
    const [identity, remote] = await Promise.all([generateIdentity(), generateIdentity()]);
    let clock = 1_000;
    const drops: any[] = [];
    const overflows: any[] = [];
    const mesh = createRoomMesh({
      roomId: 'r',
      identity,
      now: () => clock,
      audit: (type, detail) => {
        if (type === 'peer_verification_drop') drops.push(detail);
        if (type === 'peer_verification_overflow') overflows.push(detail);
      },
    });
    const c = mockChannel();
    mesh.addLink(c, remote.did);

    // Pre-sign 550 distinct valid envelopes.
    const envs = await Promise.all(
      Array.from({ length: 550 }, (_, i) =>
        signEnvelope(
          buildEnvelope({ ch: 5, typ: 1, from: remote.did, body: { seq: i }, id: `seq-${i}`, ts: i }),
          remote,
        ),
      ),
    );

    // Gate crypto.subtle.verify so the queue deterministically backs up.
    const origVerify = crypto.subtle.verify.bind(crypto.subtle);
    let gate: Promise<void> | null = null;
    let releaseGate: (() => void) | null = null;
    const holdVerify = () => {
      gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    };
    const resumeVerify = () => {
      const r = releaseGate;
      releaseGate = null;
      gate = null;
      r?.();
    };
    (crypto.subtle as any).verify = async (...args: Parameters<SubtleCrypto['verify']>) => {
      if (gate) await gate;
      return origVerify(...args);
    };

    try {
      // Burst of 100 distinct frames: 32 active + 32 queued + 36 dropped -> link stays OPEN, logged once.
      holdVerify();
      for (let i = 0; i < 100; i += 1) c.receive(envs[i]);
      await waitFor(() => mesh.stats().verification.dropped === 36, 2_000);
      expect(mesh.hasLink(remote.did)).toBe(true);
      expect(c.closed()).toBe(false);
      expect(overflows).toEqual([]);
      expect(drops).toHaveLength(1); // logged once per interval despite 36 drops
      resumeVerify();
      await waitFor(() => mesh.stats().verification.verified === 64, 2_000);

      // After log interval + window elapse, another burst logs once more and still keeps the link open.
      clock += 10_000;
      holdVerify();
      for (let i = 100; i < 190; i += 1) c.receive(envs[i]);
      await waitFor(() => mesh.stats().verification.dropped === 36 + 26, 2_000);
      expect(mesh.hasLink(remote.did)).toBe(true);
      expect(drops).toHaveLength(2);
      resumeVerify();
      await waitFor(() => mesh.stats().verification.verified === 128, 2_000);

      // Sustained flood within one window (> 256 drops in 10s): link MUST be closed.
      clock += 10_000;
      holdVerify();
      for (let i = 190; i < 550; i += 1) c.receive(envs[i]);
      await waitFor(() => !mesh.hasLink(remote.did), 2_000);
      expect(mesh.hasLink(remote.did)).toBe(false);
      expect(c.closed()).toBe(true);
      expect(overflows).toHaveLength(1);
      expect(overflows[0]).toMatchObject({
        did: remote.did,
        channel: 5,
        claimedForwarded: false,
        activePeer: 32,
        queuedPeer: 32,
      });
      expect(overflows[0].dropped).toBeGreaterThan(256);
      expect(mesh.stats().verification.overflowCloses).toBe(1);
      // Link close does not ban the DID: a fresh carrier can reconnect.
      const replacement = mockChannel();
      expect(mesh.addLink(replacement, remote.did)).toBe(true);
      resumeVerify();
    } finally {
      resumeVerify();
      (crypto.subtle as any).verify = origVerify;
      mesh.close();
    }
  });

  test('round 33-36 storm cases keep exact MANIFEST_REQ and GET_PROVIDERS totals and counts unchanged', async () => {
    // Case A: duplicate cards for 6 and 24 releases with 1 supplier (6/6 and 24/24)
    // and 3 suppliers for 24 releases (72/72, peak 9 MANIFEST_REQ).
    {
      const makers = await Promise.all([spawnBasePeer('m1'), spawnBasePeer('m2'), spawnBasePeer('m3')]);
      const reader = await spawnBasePeer('reader');
      let manifestReqs = 0;
      let getProviders = 0;
      let inFlightManifest = 0;
      let peakManifest = 0;
      try {
        for (const maker of makers) {
          await linkMeshes(maker, reader, {
            onSendFromB: (msg, next) => {
              if (msg?.t === 'MANIFEST_REQ') {
                manifestReqs += 1;
                inFlightManifest += 1;
                peakManifest = Math.max(peakManifest, inFlightManifest);
              } else if (msg?.ch === 1 && msg?.typ === 0 && msg?.body?.msg?.t === 'GET_PROVIDERS') {
                getProviders += 1;
              }
              return next();
            },
            onSendFromA: (msg, next) => {
              if (msg?.t === 'MANIFEST' || msg?.t === 'NOMANIFEST') {
                inFlightManifest = Math.max(0, inFlightManifest - 1);
              }
              return next();
            },
          });
        }
        for (const peer of [...makers, reader]) peer.base.start();

        const apps24: Array<{ uri: string; hash: string }> = [];
        for (let i = 0; i < 24; i += 1) {
          const app = await makers[0].base.publishApp({
            name: `Storm ${i}`,
            entry: 'index.html',
            files: { 'index.html': `storm-body-${i}` },
          });
          await makers[0].base.announceProvider(app.uri);
          apps24.push(app);
        }

        // Duplicate cards for 6 releases (12 entries -> 6 unique URIs), 1 supplier -> 6/6.
        const dup6 = [...apps24.slice(0, 6), ...apps24.slice(0, 6)];
        manifestReqs = 0; getProviders = 0;
        const c6 = await reader.base.knownSeederCounts(dup6, { allowZero: false });
        expect(c6).toEqual(Array(12).fill(1));
        expect(manifestReqs).toBe(6);
        expect(getProviders).toBe(18);
        expect(countLinks([...makers, reader])).toBe(3);

        // Fresh reader linked to 1 maker for exact 6/6 and 24/24 counts.
        const readerOne = await spawnBasePeer('readerOne');
        let oneManifest = 0;
        let oneProviders = 0;
        await linkMeshes(makers[0], readerOne, {
          onSendFromB: (msg, next) => {
            if (msg?.t === 'MANIFEST_REQ') oneManifest += 1;
            else if (msg?.ch === 1 && msg?.typ === 0 && msg?.body?.msg?.t === 'GET_PROVIDERS') oneProviders += 1;
            return next();
          },
        });
        readerOne.base.start();
        try {
          expect(await readerOne.base.knownSeederCounts(dup6, { allowZero: false })).toEqual(Array(12).fill(1));
          expect(oneManifest).toBe(6);
          expect(oneProviders).toBe(6);

          const dup24 = [...apps24, ...apps24];
          oneManifest = 0; oneProviders = 0;
          expect(await readerOne.base.knownSeederCounts(dup24, { allowZero: false })).toEqual(Array(48).fill(1));
          expect(oneManifest).toBe(24);
          expect(oneProviders).toBe(18); // first 6 already refreshed in this epoch, 18 new
        } finally {
          readerOne.base.close();
          readerOne.mesh.close();
        }

        // Now all 3 makers seed all 24 apps -> fresh reader gets 3 on all 24, 72/72 requests, peak <= 9 MANIFEST_REQ.
        for (const extra of makers.slice(1)) {
          await linkMeshes(makers[0], extra);
        }
        for (const extra of makers.slice(1)) {
          for (const app of apps24) {
            const fetched = await extra.base.fetchApp(app.uri, { timeoutMs: 2_000 });
            await extra.base.seedApp({ manifest: fetched.manifest, payload: fetched.payload });
            await extra.base.announceProvider(app.uri);
          }
        }
        const readerThree = await spawnBasePeer('readerThree');
        let threeManifest = 0;
        let threeProviders = 0;
        let activeM = 0;
        let maxM = 0;
        try {
          for (const maker of makers) {
            await linkMeshes(maker, readerThree, {
              onSendFromB: (msg, next) => {
                if (msg?.t === 'MANIFEST_REQ') {
                  threeManifest += 1;
                  activeM += 1;
                  maxM = Math.max(maxM, activeM);
                } else if (msg?.ch === 1 && msg?.typ === 0 && msg?.body?.msg?.t === 'GET_PROVIDERS') {
                  threeProviders += 1;
                }
                return next();
              },
              onSendFromA: (msg, next) => {
                if (msg?.t === 'MANIFEST' || msg?.t === 'NOMANIFEST') activeM = Math.max(0, activeM - 1);
                return next();
              },
            });
          }
          readerThree.base.start();
          const dup24 = [...apps24, ...apps24];
          expect(await readerThree.base.knownSeederCounts(dup24, { allowZero: false })).toEqual(Array(48).fill(3));
          expect(threeManifest).toBe(72);
          expect(threeProviders).toBe(72);
          expect(maxM).toBeLessThanOrEqual(9);
        } finally {
          readerThree.base.close();
          readerThree.mesh.close();
        }
      } finally {
        for (const peer of [...makers, reader]) {
          peer.base.close();
          peer.mesh.close();
        }
      }
    }

    // Case B: Disconnected maker + 1 idle peer -> 0 MANIFEST_REQ, 1 GET_PROVIDERS per single check, returns null.
    {
      const [maker, idle, reader] = await Promise.all([
        spawnBasePeer('maker'),
        spawnBasePeer('idle'),
        spawnBasePeer('reader'),
      ]);
      let manifestReqs = 0;
      let getProviders = 0;
      try {
        await linkMeshes(maker, reader);
        await linkMeshes(idle, reader, {
          onSendFromB: (msg, next) => {
            if (msg?.t === 'MANIFEST_REQ') manifestReqs += 1;
            else if (msg?.ch === 1 && msg?.typ === 0 && msg?.body?.msg?.t === 'GET_PROVIDERS') getProviders += 1;
            return next();
          },
        });
        for (const peer of [maker, idle, reader]) peer.base.start();
        const app = await maker.base.publishApp({
          name: 'Gone maker',
          entry: 'index.html',
          files: { 'index.html': 'gone-maker' },
        });
        await maker.base.announceProvider(app.uri);
        expect(await reader.base.knownSeederCounts([app], { allowZero: false })).toEqual([1]);

        maker.mesh.removeLink(reader.identity.did);
        reader.mesh.removeLink(maker.identity.did);
        manifestReqs = 0; getProviders = 0;
        // Three fresh single checks with only the idle peer connected -> all null, 0 MANIFEST_REQ, 3 GET_PROVIDERS.
        for (let i = 0; i < 3; i += 1) {
          expect(await reader.base.knownSeederCounts([app], { fresh: true, allowZero: true })).toEqual([null]);
        }
        expect(manifestReqs).toBe(0);
        expect(getProviders).toBe(3);
      } finally {
        for (const peer of [maker, idle, reader]) {
          peer.base.close();
          peer.mesh.close();
        }
      }
    }
  });

  test('pending frames and pending bytes are bounded per link and per mesh BEFORE hashing', async () => {
    const [identity, ...remotes] = await Promise.all(Array.from({ length: 6 }, () => generateIdentity()));
    const mesh = createRoomMesh({ roomId: 'r', identity });
    const links = remotes.map((r) => {
      const c = mockChannel();
      mesh.addLink(c, r.did);
      return { c, r };
    });

    // Gate crypto.subtle.digest so pending frames accumulate right before SHA-256 completes.
    const origDigest = crypto.subtle.digest.bind(crypto.subtle);
    let gate: Promise<void> | null = null;
    let releaseGate: (() => void) | null = null;
    let digestCalls = 0;
    const holdDigest = () => {
      gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    };
    const resumeDigest = () => {
      const r = releaseGate;
      releaseGate = null;
      gate = null;
      r?.();
    };
    (crypto.subtle as any).digest = async (...args: Parameters<SubtleCrypto['digest']>) => {
      digestCalls += 1;
      if (gate) await gate;
      return origDigest(...args);
    };

    try {
      // 1) Per-link pending frame cap: excess dropped BEFORE SHA-256 hashing.
      const perLinkFrames = await Promise.all(
        Array.from({ length: PENDING_VERIFY_FRAMES_PER_PEER + 22 }, (_, i) =>
          signEnvelope(buildEnvelope({ ch: 5, typ: 1, from: remotes[0].did, body: { i }, id: `pf-${i}`, ts: i }), remotes[0]),
        ),
      );
      digestCalls = 0;
      holdDigest();
      for (const env of perLinkFrames) links[0].c.receive(env);
      expect(digestCalls).toBeLessThanOrEqual(PENDING_VERIFY_FRAMES_PER_PEER);
      expect(mesh.stats().verification.dropped).toBe(22);
      expect(mesh.stats().verification.pendingDrops).toBe(22);
      resumeDigest();
      await waitFor(() => mesh.stats().verification.verified >= 64, 2_000);
      await tick(40);

      // 2) Per-mesh pending frame cap: 5 links x 120 frames = 600 > 512 -> excess dropped BEFORE hashing.
      const perMeshBatches = await Promise.all(
        remotes.map((r, idx) =>
          Promise.all(
            Array.from({ length: 120 }, (_, i) =>
              signEnvelope(buildEnvelope({ ch: 5, typ: 1, from: r.did, body: { idx, i }, id: `pm-${idx}-${i}`, ts: i }), r),
            ),
          ),
        ),
      );
      const dropsBeforeMesh = mesh.stats().verification.dropped;
      digestCalls = 0;
      holdDigest();
      for (let idx = 0; idx < 5; idx += 1) {
        for (const env of perMeshBatches[idx]) links[idx].c.receive(env);
      }
      expect(digestCalls).toBeLessThanOrEqual(PENDING_VERIFY_FRAMES_PER_MESH);
      expect(mesh.stats().verification.dropped - dropsBeforeMesh).toBe(600 - PENDING_VERIFY_FRAMES_PER_MESH);
      resumeDigest();
      await tick(60);

      // 3) Per-link pending byte cap (1 MiB): 12 frames x 100 KiB (~1.2 MiB) -> excess dropped BEFORE digest.
      const bigPad = 'x'.repeat(100_000);
      const maxPerLinkBig = Math.floor(PENDING_VERIFY_BYTES_PER_PEER / 100_000);
      const bigPerLink = await Promise.all(
        Array.from({ length: maxPerLinkBig + 2 }, (_, i) =>
          signEnvelope(buildEnvelope({ ch: 3, typ: 1, from: remotes[0].did, body: { i, bigPad }, id: `bl-${i}`, ts: i }), remotes[0]),
        ),
      );
      const dropsBeforeBytes = mesh.stats().verification.dropped;
      digestCalls = 0;
      holdDigest();
      for (const env of bigPerLink) links[0].c.receive(env);
      expect(digestCalls).toBeLessThanOrEqual(maxPerLinkBig);
      expect(mesh.stats().verification.dropped - dropsBeforeBytes).toBeGreaterThanOrEqual(2);
      resumeDigest();
      await tick(60);

      // 4) Per-mesh pending byte cap: 5 links x enough 100 KiB frames to exceed PENDING_VERIFY_BYTES_PER_MESH
      //    while staying below PENDING_VERIFY_BYTES_PER_PEER on each link -> excess dropped BEFORE digest.
      const maxPerMeshBig = Math.floor(PENDING_VERIFY_BYTES_PER_MESH / 100_000);
      const perLinkMeshCount = Math.ceil((maxPerMeshBig + 5) / 5);
      const bigPerMesh = await Promise.all(
        remotes.map((r, idx) =>
          Promise.all(
            Array.from({ length: perLinkMeshCount }, (_, i) =>
              signEnvelope(buildEnvelope({ ch: 3, typ: 1, from: r.did, body: { idx, i, bigPad }, id: `bm-${idx}-${i}`, ts: i }), r),
            ),
          ),
        ),
      );
      const dropsBeforeMeshBytes = mesh.stats().verification.dropped;
      digestCalls = 0;
      holdDigest();
      for (let idx = 0; idx < 5; idx += 1) {
        for (const env of bigPerMesh[idx]) links[idx].c.receive(env);
      }
      expect(digestCalls).toBeLessThanOrEqual(maxPerMeshBig);
      expect(mesh.stats().verification.dropped - dropsBeforeMeshBytes).toBeGreaterThanOrEqual(perLinkMeshCount * 5 - maxPerMeshBig);
      resumeDigest();
      await tick(60);
    } finally {
      resumeDigest();
      (crypto.subtle as any).digest = origDigest;
      mesh.close();
    }
  });

  test('joined waiters are bounded per check, per link, and per mesh, and same-link duplicates never re-dispatch', async () => {
    const [identity, ...remotes] = await Promise.all(Array.from({ length: 20 }, () => generateIdentity()));
    const mesh = createRoomMesh({ roomId: 'r', identity, budget: 24 });
    const links = remotes.map((r) => {
      const c = mockChannel();
      mesh.addLink(c, r.did);
      return { c, r };
    });
    const delivered: Array<{ via: string; id: string }> = [];
    mesh.onEnvelope((e: any) => delivered.push({ via: e.via, id: e.env.id }));

    const origVerify = crypto.subtle.verify.bind(crypto.subtle);
    let gate: Promise<void> | null = null;
    let releaseGate: (() => void) | null = null;
    const holdVerify = () => {
      gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    };
    const resumeVerify = () => {
      const r = releaseGate;
      releaseGate = null;
      gate = null;
      r?.();
    };
    (crypto.subtle as any).verify = async (...args: Parameters<SubtleCrypto['verify']>) => {
      if (gate) await gate;
      return origVerify(...args);
    };

    try {
      // 1) Per-check waiter cap: 1 verifier + VERIFY_WAITERS_PER_CHECK waiters + 2 excess links -> 2 dropped.
      const shared = await signEnvelope(
        buildEnvelope({ ch: 4, typ: 0, from: remotes[0].did, body: { topic: 'w', data: 'one' }, id: 'waiter-cap', ts: 1 }),
        remotes[0],
      );
      holdVerify();
      links[0].c.receive(shared);
      await tick(20);
      // Same-link duplicate while in-flight must drop immediately without consuming a waiter slot.
      links[0].c.receive({ ...shared });
      await tick(15);
      expect(mesh.stats().verification.dropped).toBe(1);
      expect(mesh.stats().verification.duplicateDrops).toBe(1);
      // VERIFY_WAITERS_PER_CHECK + 2 other distinct links send the same frame while link 0 verifies -> 2 drop.
      for (let i = 1; i <= VERIFY_WAITERS_PER_CHECK + 2; i += 1) links[i].c.receive({ ...shared });
      await waitFor(() => mesh.stats().verification.dropped === 3, 2_000);
      expect(mesh.stats().verification.inFlightJoins).toBe(VERIFY_WAITERS_PER_CHECK);
      expect(mesh.stats().verification.waiterDrops).toBe(2);
      expect(mesh.stats().verification.dropped).toBe(3);
      resumeVerify();
      await waitFor(() => delivered.length === VERIFY_WAITERS_PER_CHECK + 1, 2_000);
      expect(delivered.filter((d) => d.via === remotes[0].did)).toHaveLength(1);
      expect(delivered).toHaveLength(VERIFY_WAITERS_PER_CHECK + 1);

      // 2) Per-link waiter cap: 70 distinct frames in-flight across links 0..2, then link 3 joins all 70 -> 64 join, 6 drop.
      const perLinkTarget = VERIFY_WAITERS_PER_PEER + 6;
      const batch70 = await Promise.all(
        Array.from({ length: perLinkTarget }, (_, i) =>
          signEnvelope(
            buildEnvelope({ ch: 4, typ: 0, from: remotes[i % 3].did, body: { topic: 'w', i }, id: `pw-${i}`, ts: i + 10 }),
            remotes[i % 3],
          ),
        ),
      );
      const dropsBeforePerLink = mesh.stats().verification.waiterDrops;
      holdVerify();
      for (let i = 0; i < perLinkTarget; i += 1) links[i % 3].c.receive(batch70[i]);
      await tick(35);
      for (let i = 0; i < perLinkTarget; i += 1) links[3].c.receive({ ...batch70[i] });
      await waitFor(() => mesh.stats().verification.waiterDrops - dropsBeforePerLink === 6, 2_000);
      expect(mesh.stats().verification.waiterDrops - dropsBeforePerLink).toBe(6);
      resumeVerify();
      await tick(60);

      // 3) Per-mesh waiter cap (VERIFY_WAITERS_PER_MESH = 384): 64 distinct frames in-flight on links 0..1,
      // then 7 other links (links 2..8) each send all 64 (448 joins attempted -> 384 admitted, 64 dropped).
      const batch64 = await Promise.all(
        Array.from({ length: 64 }, (_, i) =>
          signEnvelope(
            buildEnvelope({ ch: 4, typ: 0, from: remotes[i % 2].did, body: { topic: 'wm', i }, id: `mw-${i}`, ts: i + 200 }),
            remotes[i % 2],
          ),
        ),
      );
      const waiterDropsBeforeMesh = mesh.stats().verification.waiterDrops;
      const pendingDropsBeforeMesh = mesh.stats().verification.pendingDrops;
      holdVerify();
      for (let i = 0; i < 64; i += 1) links[i % 2].c.receive(batch64[i]);
      await tick(35);
      for (let linkIdx = 2; linkIdx < 9; linkIdx += 1) {
        for (let i = 0; i < 64; i += 1) links[linkIdx].c.receive({ ...batch64[i] });
      }
      await waitFor(() =>
        (mesh.stats().verification.waiterDrops - waiterDropsBeforeMesh)
        + (mesh.stats().verification.pendingDrops - pendingDropsBeforeMesh) === 448 - VERIFY_WAITERS_PER_MESH,
      2_000);
      expect(mesh.stats().verification.waiterDrops - waiterDropsBeforeMesh).toBe(448 - VERIFY_WAITERS_PER_MESH);
      resumeVerify();
      await tick(80);
    } finally {
      resumeVerify();
      (crypto.subtle as any).verify = origVerify;
      mesh.close();
    }
  });

  test('shared in-memory frame object mutation after receive cannot alter hashed, verified, or delivered data', async () => {
    const [identity, remote] = await Promise.all([generateIdentity(), generateIdentity()]);
    const mesh = createRoomMesh({ roomId: 'r', identity });
    const [senderChan, receiverChan] = memoryPair();
    mesh.addLink(receiverChan, remote.did);
    const delivered: any[] = [];
    mesh.onEnvelope((e: any) => delivered.push(e));

    const env = await signEnvelope(
      buildEnvelope({ ch: 4, typ: 0, from: remote.did, body: { topic: 't', data: 'original', nested: { ok: true } }, id: 'immut-1', ts: 1 }),
      remote,
    );

    const origVerify = crypto.subtle.verify.bind(crypto.subtle);
    let releaseVerify: () => void = () => {};
    let gate: Promise<void> | null = new Promise<void>((resolve) => { releaseVerify = resolve; });
    (crypto.subtle as any).verify = async (...args: Parameters<SubtleCrypto['verify']>) => {
      if (gate) await gate;
      return origVerify(...args);
    };

    try {
      // Send over memoryPair (which shares object references) and mutate immediately before hash/verify completes.
      await senderChan.send(env);
      env.body.data = 'tampered-after-send';
      env.body.nested.ok = false;
      await tick(20);
      gate = null;
      releaseVerify();
      await waitFor(() => delivered.length === 1, 2_000);
      expect(delivered).toHaveLength(1);
      expect(delivered[0].env.body.data).toBe('original');
      expect(delivered[0].env.body.nested.ok).toBe(true);
      expect(Object.isFrozen(delivered[0].env)).toBe(true);
      expect(Object.isFrozen(delivered[0].env.body)).toBe(true);
      expect(Object.isFrozen(delivered[0].env.body.nested)).toBe(true);
    } finally {
      gate = null;
      releaseVerify();
      (crypto.subtle as any).verify = origVerify;
      mesh.close();
    }
  });

  test('replayed signed DHT request on one link does not trigger fresh DHT replies and disconnects when sustained', async () => {
    const [maker, flooder] = await Promise.all([spawnBasePeer('maker'), spawnBasePeer('flooder')]);
    let dhtReplies = 0;
    try {
      await linkMeshes(maker, flooder, {
        onSendFromA: (msg, next) => {
          if (msg?.ch === 1 && msg?.typ === 1) dhtReplies += 1;
          return next();
        },
      });
      maker.base.start();
      flooder.base.start();

      const req = await flooder.mesh.sign(1, 0, {
        reqId: 'replay-dht-1',
        msg: { t: 'GET_PROVIDERS', key: 'a'.repeat(64) },
      });
      // Copy #1 produces exactly 1 DHT reply.
      expect(await flooder.mesh.send(maker.identity.did, req)).toBe(true);
      await waitFor(() => dhtReplies === 1, 2_000);
      expect(dhtReplies).toBe(1);

      // Replaying the same signed DHT request must not trigger additional replies and must disconnect past the threshold.
      for (let i = 0; i < VERIFY_OVERFLOW_DROP_THRESHOLD + 5; i += 1) {
        if (!maker.mesh.hasLink(flooder.identity.did)) break;
        await flooder.mesh.send(maker.identity.did, { ...req });
        if ((i + 1) % 32 === 0) await tick(10);
      }
      await waitFor(() => !maker.mesh.hasLink(flooder.identity.did), 2_000);
      expect(maker.mesh.hasLink(flooder.identity.did)).toBe(false);
      expect(dhtReplies).toBe(1);
      expect(maker.mesh.stats().verification.duplicateDrops).toBeGreaterThan(0);
      expect(maker.mesh.stats().verification.overflowCloses).toBe(1);
    } finally {
      maker.base.close();
      maker.mesh.close();
      flooder.base.close();
      flooder.mesh.close();
    }
  });

  test('measured bytes started for hashing stay within per-link and per-mesh limits for multibyte strings, JSON escapes, and peer.js wire frames', async () => {
    class MockDataChannel {
      readyState = 'open';
      binaryType = 'arraybuffer';
      bufferedAmount = 0;
      bufferedAmountLowThreshold = 0;
      onmessage: ((e: { data: any }) => void) | null = null;
      onopen: (() => void) | null = null;
      onclose: (() => void) | null = null;
      addEventListener() {}
      removeEventListener() {}
      send() {}
      close() { this.readyState = 'closed'; this.onclose?.(); }
    }
    class MockRTCPeerConnection {
      remoteDescription: any = null;
      connectionState = 'connected';
      iceConnectionState = 'connected';
      sctp = { maxMessageSize: 1_000_000 };
      dc = new MockDataChannel();
      addEventListener() {}
      createDataChannel() { return this.dc; }
      ondatachannel: any = null;
      close() { this.connectionState = 'closed'; }
    }

    const [identity, ...remotes] = await Promise.all(Array.from({ length: 6 }, () => generateIdentity()));
    const mesh = createRoomMesh({ roomId: 'r', identity });
    const peers = await Promise.all(remotes.map(async (r) => {
      const peer = createPeer({ initiator: true, RTCPeerConnection: MockRTCPeerConnection as any });
      const channel = await peer.channelReady;
      const dc = (peer.pc as any).dc as MockDataChannel;
      mesh.addLink(channel, r.did);
      return { peer, channel, dc, r };
    }));
    const inMemLink = mockChannel();
    const inMemRemote = await generateIdentity();
    mesh.addLink(inMemLink, inMemRemote.did);

    const origDigest = crypto.subtle.digest.bind(crypto.subtle);
    let gate: Promise<void> | null = null;
    let releaseGate: (() => void) | null = null;
    let digestBytesStarted = 0;
    let digestCalls = 0;
    const holdDigest = () => {
      digestBytesStarted = 0;
      digestCalls = 0;
      gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    };
    const resumeDigest = () => {
      const r = releaseGate;
      releaseGate = null;
      gate = null;
      r?.();
    };
    const byteLengthOf = (data: BufferSource) =>
      data instanceof ArrayBuffer ? data.byteLength : data.byteLength;
    (crypto.subtle as any).digest = async (alg: AlgorithmIdentifier, data: BufferSource) => {
      digestCalls += 1;
      digestBytesStarted += byteLengthOf(data);
      if (gate) await gate;
      return origDigest(alg, data);
    };

    try {
      // 1) Multibyte UTF-8 strings (3-byte '€' = 240 KB UTF-8 from 80k UTF-16 code units)
      //    after JSON round-trip on one link and across five links.
      const multiPad = '€'.repeat(80_000);
      const multiCountPerLink = Math.ceil(PENDING_VERIFY_BYTES_PER_PEER / 240_000) + 3;
      const multiPerLink = await Promise.all(
        Array.from({ length: multiCountPerLink }, (_, i) =>
          signEnvelope(buildEnvelope({ ch: 3, typ: 1, from: inMemRemote.did, body: { i, multiPad }, id: `mb-${i}`, ts: i }), inMemRemote)
            .then((env) => JSON.parse(JSON.stringify(env))),
        ),
      );
      holdDigest();
      for (const env of multiPerLink) inMemLink.receive(env);
      expect(digestBytesStarted).toBeLessThanOrEqual(PENDING_VERIFY_BYTES_PER_PEER);
      expect(digestCalls).toBeLessThan(multiCountPerLink);
      resumeDigest();
      await tick(60);

      // Five links x enough 240 KB multibyte frames to exceed PENDING_VERIFY_BYTES_PER_MESH.
      const multiPerMeshEach = Math.ceil((PENDING_VERIFY_BYTES_PER_MESH / 240_000 + 5) / 5);
      const multiMeshBatches = await Promise.all(
        remotes.map((r, idx) =>
          Promise.all(
            Array.from({ length: multiPerMeshEach }, (_, i) =>
              signEnvelope(buildEnvelope({ ch: 3, typ: 1, from: r.did, body: { idx, i, multiPad }, id: `mbm-${idx}-${i}`, ts: i }), r)
                .then((env) => JSON.stringify(env)),
            ),
          ),
        ),
      );
      holdDigest();
      for (let idx = 0; idx < 5; idx += 1) {
        for (const wire of multiMeshBatches[idx]) peers[idx].dc.onmessage?.({ data: wire });
      }
      expect(digestBytesStarted).toBeLessThanOrEqual(PENDING_VERIFY_BYTES_PER_MESH);
      expect(digestCalls).toBeLessThan(multiPerMeshEach * 5);
      resumeDigest();
      await tick(80);

      // 2) JSON escapes ('\u0000' = 6 UTF-8 bytes per char; 40k chars = 240 KB)
      //    plus '\"' and '\n' escapes (2 bytes per char).
      const escapePad = '\u0000'.repeat(40_000);
      const escCount = Math.ceil(PENDING_VERIFY_BYTES_PER_PEER / 240_000) + 3;
      const escFrames = await Promise.all(
        Array.from({ length: escCount }, (_, i) =>
          signEnvelope(buildEnvelope({ ch: 3, typ: 1, from: inMemRemote.did, body: { i, escapePad, quote: '"\\\n'.repeat(1_000) }, id: `esc-${i}`, ts: i }), inMemRemote)
            .then((env) => JSON.parse(JSON.stringify(env))),
        ),
      );
      holdDigest();
      for (const env of escFrames) inMemLink.receive(env);
      expect(digestBytesStarted).toBeLessThanOrEqual(PENDING_VERIFY_BYTES_PER_PEER);
      expect(digestCalls).toBeLessThan(escCount);
      resumeDigest();
      await tick(60);

      // 3) Measured wire size from transport/peer.js is carried into admission:
      //    whitespace-padded wire JSON (~900 KB on wire, tiny parsed object) must
      //    still be charged its measured wire bytes before hashing.
      const paddedWireFrames = await Promise.all(
        Array.from({ length: Math.ceil(PENDING_VERIFY_BYTES_PER_PEER / 900_000) + 2 }, async (_, i) => {
          const env = await signEnvelope(
            buildEnvelope({ ch: 3, typ: 1, from: remotes[0].did, body: { i }, id: `pad-${i}`, ts: i }),
            remotes[0],
          );
          const raw = JSON.stringify(env);
          return ' '.repeat(900_000 - raw.length) + raw;
        }),
      );
      const dropsBeforePad = mesh.stats().verification.pendingDrops;
      holdDigest();
      for (const wire of paddedWireFrames) peers[0].dc.onmessage?.({ data: wire });
      expect(digestCalls).toBeLessThanOrEqual(Math.floor(PENDING_VERIFY_BYTES_PER_PEER / 900_000));
      expect(mesh.stats().verification.pendingDrops - dropsBeforePad).toBeGreaterThanOrEqual(2);
      resumeDigest();
      await tick(60);

      // 4) Binary UTF-8 wire frames (4-byte emoji '😀') via peer.js also respect per-link byte limit.
      const emojiPad = '😀'.repeat(60_000); // 120k UTF-16 code units, 240k UTF-8 bytes
      const emojiCount = Math.ceil(PENDING_VERIFY_BYTES_PER_PEER / 240_000) + 2;
      const emojiWireBufs = await Promise.all(
        Array.from({ length: emojiCount }, async (_, i) => {
          const env = await signEnvelope(
            buildEnvelope({ ch: 3, typ: 1, from: remotes[1].did, body: { i, emojiPad }, id: `em-${i}`, ts: i }),
            remotes[1],
          );
          return new TextEncoder().encode(JSON.stringify(env));
        }),
      );
      holdDigest();
      for (const buf of emojiWireBufs) peers[1].dc.onmessage?.({ data: buf });
      expect(digestBytesStarted).toBeLessThanOrEqual(PENDING_VERIFY_BYTES_PER_PEER);
      expect(digestCalls).toBeLessThan(emojiCount);
      resumeDigest();
      await tick(60);

      // 5) Scientific-notation integer expansion via peer.js (wire '[1e20,...]' expands 4x in JCS):
      //    measured bytes started for hashing still stay <= PENDING_VERIFY_BYTES_PER_PEER.
      const expNums = Array.from({ length: 12_000 }, () => 1e20);
      const expWireCount = Math.ceil(PENDING_VERIFY_BYTES_PER_PEER / 260_000) + 2;
      const expWires = await Promise.all(
        Array.from({ length: expWireCount }, async (_, i) => {
          const env = await signEnvelope(
            buildEnvelope({ ch: 3, typ: 1, from: remotes[2].did, body: { i, expNums }, id: `exp-${i}`, ts: i }),
            remotes[2],
          );
          // Compact scientific notation on the wire: ~60 KB on wire, ~264 KB canonical.
          return JSON.stringify(env).replace(/100000000000000000000/g, '1e20');
        }),
      );
      holdDigest();
      for (const wire of expWires) peers[2].dc.onmessage?.({ data: wire });
      expect(digestBytesStarted).toBeLessThanOrEqual(PENDING_VERIFY_BYTES_PER_PEER);
      expect(digestCalls).toBeLessThan(expWireCount);
      resumeDigest();
      await tick(60);

      // 6) Separate object complexity limits: depth > MAX_FRAME_WALK_DEPTH and nodes > MAX_FRAME_WALK_NODES
      //    drop BEFORE hashing even when byte size is small.
      expect(MAX_FRAME_WALK_NODES).toBe(Math.ceil(MAX_DATA_CHANNEL_FRAME_BYTES / 2));
      let deep: any = { leaf: 1 };
      for (let d = 0; d < MAX_FRAME_WALK_DEPTH + 2; d += 1) deep = { n: deep };
      const wide = Array.from({ length: MAX_FRAME_WALK_NODES + 5 }, () => 0);
      const dropsBeforeComplexity = mesh.stats().verification.pendingDrops;
      holdDigest();
      inMemLink.receive({ v: 1, ch: 3, typ: 1, from: inMemRemote.did, body: deep, id: 'deep-1', ts: 1, sig: 'AAAA' });
      inMemLink.receive({ v: 1, ch: 3, typ: 1, from: inMemRemote.did, body: { wide }, id: 'wide-1', ts: 2, sig: 'AAAA' });
      expect(digestCalls).toBe(0);
      expect(mesh.stats().verification.pendingDrops - dropsBeforeComplexity).toBe(2);
      resumeDigest();
      await tick(40);
    } finally {
      resumeDigest();
      (crypto.subtle as any).digest = origDigest;
      mesh.close();
      for (const p of peers) p.peer.close();
    }
  });

  test('valid room bursts (24 x 14 KB integer messages and 36 x ~30 KB text messages) deliver 100% with link open', async () => {
    // Part A: 24 releases + 70 ms + 24 room messages each carrying integers 0..2999 (~14 KB each).
    {
      const [maker, reader] = await Promise.all([spawnBasePeer('maker-ints'), spawnBasePeer('reader-ints')]);
      try {
        await linkMeshes(maker, reader);
        maker.base.start();
        reader.base.start();

        const makerRoom = maker.base.joinSubProtocol('burst-ints');
        const readerRoom = reader.base.joinSubProtocol('burst-ints');
        const receivedInts: number[] = [];
        readerRoom.onMessage(({ data }: { from: string; data: any }) => {
          if (data?.kind === 'ints') receivedInts.push(data.index);
        });

        for (let i = 0; i < 24; i += 1) {
          await maker.base.publishApp({
            name: `Rel ${i}`,
            entry: 'index.html',
            files: { 'index.html': `release-${i}` },
          });
        }
        await tick(70);

        const ints = Array.from({ length: 3_000 }, (_, n) => n);
        const intEnvs = await Promise.all(
          Array.from({ length: 24 }, (_, index) => makerRoom.broadcast({ kind: 'ints', index, ints })),
        );
        const maxIntBytes = Math.max(...intEnvs.map((e: any) => envelopeBytes(e)));
        expect(maxIntBytes).toBeGreaterThan(14_000);
        expect(maxIntBytes).toBeLessThan(15_000);

        await waitFor(() => receivedInts.length === 24, 4_000);
        expect(receivedInts).toHaveLength(24);
        expect(reader.mesh.hasLink(maker.identity.did)).toBe(true);
        expect(reader.mesh.stats().verification.pendingDrops).toBe(0);

        makerRoom.leave();
        readerRoom.leave();
      } finally {
        maker.base.close();
        maker.mesh.close();
        reader.base.close();
        reader.mesh.close();
      }
    }

    // Part B: Separate 36-message text burst near 30 KB per frame (~1.08 MB total, under 32 KiB gossip cap and 40 burst).
    {
      const [maker, reader] = await Promise.all([spawnBasePeer('maker-text'), spawnBasePeer('reader-text')]);
      try {
        await linkMeshes(maker, reader);
        maker.base.start();
        reader.base.start();

        const makerRoom = maker.base.joinSubProtocol('burst-text');
        const readerRoom = reader.base.joinSubProtocol('burst-text');
        const receivedTexts: number[] = [];
        readerRoom.onMessage(({ data }: { from: string; data: any }) => {
          if (data?.kind === 'text') receivedTexts.push(data.index);
        });

        const textPayload = 'a'.repeat(30_000);
        const textEnvs = await Promise.all(
          Array.from({ length: 36 }, (_, index) => makerRoom.broadcast({ kind: 'text', index, text: textPayload })),
        );
        const maxTextBytes = Math.max(...textEnvs.map((e: any) => envelopeBytes(e)));
        expect(maxTextBytes).toBeGreaterThan(30_000);
        expect(maxTextBytes).toBeLessThanOrEqual(32 * 1024);

        await waitFor(() => receivedTexts.length === 36, 4_000);
        expect(receivedTexts).toHaveLength(36);
        expect(reader.mesh.hasLink(maker.identity.did)).toBe(true);
        expect(reader.mesh.stats().verification.pendingDrops).toBe(0);

        makerRoom.leave();
        readerRoom.leave();
      } finally {
        maker.base.close();
        maker.mesh.close();
        reader.base.close();
        reader.mesh.close();
      }
    }
  });

  test('cancelled in-flight joins remove their callbacks so retired links do not accumulate on a pending check', async () => {
    const [identity, origin, ...joiners] = await Promise.all(Array.from({ length: 26 }, () => generateIdentity()));
    const mesh = createRoomMesh({ roomId: 'r', identity, budget: 32 });
    const originChan = mockChannel();
    mesh.addLink(originChan, origin.did);
    const delivered: Array<{ via: string; id: string }> = [];
    mesh.onEnvelope((e: any) => delivered.push({ via: e.via, id: e.env.id }));

    const shared = await signEnvelope(
      buildEnvelope({ ch: 4, typ: 0, from: origin.did, body: { topic: 'cancel', data: 'x' }, id: 'cancel-join-1', ts: 1 }),
      origin,
    );

    const origVerify = crypto.subtle.verify.bind(crypto.subtle);
    let gate: Promise<void> | null = null;
    let releaseGate: (() => void) | null = null;
    const holdVerify = () => {
      gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    };
    const resumeVerify = () => {
      const r = releaseGate;
      releaseGate = null;
      gate = null;
      r?.();
    };
    (crypto.subtle as any).verify = async (...args: Parameters<SubtleCrypto['verify']>) => {
      if (gate) await gate;
      return origVerify(...args);
    };

    // Track callbacks attached via Promise.prototype.then during the 24 retired joins.
    const origThen = Promise.prototype.then;
    let tracking = false;
    let settledWhileRetired = 0;
    let retiredCallbacksRunAfterRelease = 0;
    let released = false;
    (Promise.prototype as any).then = function (onFulfilled?: any, onRejected?: any) {
      if (tracking && typeof onFulfilled === 'function') {
        const wrapped = (v: any) => {
          if (released) retiredCallbacksRunAfterRelease += 1;
          else settledWhileRetired += 1;
          return onFulfilled(v);
        };
        return origThen.call(this, wrapped, onRejected);
      }
      return origThen.call(this, onFulfilled, onRejected);
    };

    try {
      holdVerify();
      originChan.receive(shared);
      await tick(20);

      // 24 successive links join the held check and retire before the check settles.
      for (const remote of joiners) {
        const c = mockChannel();
        mesh.addLink(c, remote.did);
        tracking = true;
        c.receive({ ...shared });
        await tick(10);
        tracking = false;
        mesh.removeLink(remote.did);
        await tick(5);
      }

      // Now release verification: retired joiners must not have leftover callbacks firing on release.
      released = true;
      resumeVerify();
      await waitFor(() => delivered.length === 1, 2_000);
      await tick(30);

      expect(delivered).toHaveLength(1);
      expect(delivered[0].via).toBe(origin.did);
      expect(retiredCallbacksRunAfterRelease).toBe(0);
      expect(settledWhileRetired).toBeGreaterThanOrEqual(0);
    } finally {
      tracking = false;
      (Promise.prototype as any).then = origThen;
      resumeVerify();
      (crypto.subtle as any).verify = origVerify;
      mesh.close();
    }
  });

  test('one direct send of 32768 integers (cycling 0-255) over a 262144-byte JSON wire link arrives once', async () => {
    const [ia, ib] = await Promise.all([generateIdentity(), generateIdentity()]);
    const ma = createRoomMesh({ roomId: 'base', identity: ia });
    const mb = createRoomMesh({ roomId: 'base', identity: ib });
    const a = await createBaseNetwork({ identity: ia, mesh: ma });
    const b = await createBaseNetwork({ identity: ib, mesh: mb });
    a.node.start();
    b.node.start();

    const [bindingA, bindingB] = localSessionBindings();
    const encoder = new TextEncoder();
    const directWireBytes: number[] = [];
    const transmit = (target: ReturnType<typeof createBufferedChannel>, msg: any) => {
      const raw = JSON.stringify(msg);
      const wireBytes = encoder.encode(raw).byteLength;
      if (msg?.ch === 3) directWireBytes.push(wireBytes);
      target.deliver(JSON.parse(raw), wireBytes);
    };
    const ca = createBufferedChannel({
      send: (msg) => transmit(cb, msg),
      close: () => cb.signalClose(),
      maxFrameBytes: () => 262_144,
      getSessionBinding: () => bindingA,
    });
    const cb = createBufferedChannel({
      send: (msg) => transmit(ca, msg),
      close: () => ca.signalClose(),
      maxFrameBytes: () => 262_144,
      getSessionBinding: () => bindingB,
    });

    const roomA = a.openRoom('direct-room');
    const roomB = b.openRoom('direct-room');
    try {
      await Promise.all([
        createSession({ channel: ca, identity: ia }),
        createSession({ channel: cb, identity: ib }),
      ]);
      ma.addLink(ca, ib.did);
      mb.addLink(cb, ia.did);

      const received: any[] = [];
      roomB.direct.onMessage((msg: any) => received.push(msg));
      await tick(20);

      const payload = Array.from({ length: 32_768 }, (_, i) => i % 256);
      await roomA.direct.send(b.did, payload);
      await waitFor(() => received.length === 1, 2_000);

      expect(directWireBytes).toHaveLength(1);
      expect(directWireBytes[0]).toBeLessThanOrEqual(262_144);
      expect(received).toHaveLength(1);
      expect(received[0].from).toBe(ia.did);
      expect(received[0].data).toEqual(payload);
      expect(mb.hasLink(ia.did)).toBe(true);
      expect(mb.stats().verification.pendingDrops).toBe(0);
    } finally {
      roomA.leave();
      roomB.leave();
      a.close();
      b.close();
    }
  });
});
