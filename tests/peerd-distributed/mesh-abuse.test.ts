import { describe, expect, test } from 'bun:test';
import { generateIdentity } from '../../extension/peerd-distributed/identity/keypair.js';
import { createBufferedChannel, memoryPair } from '../../extension/peerd-distributed/transport/channel.js';
import {
  createRoomMesh,
  CTRL,
  VERIFY_OVERFLOW_DROP_THRESHOLD,
  VERIFY_OVERFLOW_WINDOW_MS,
} from '../../extension/peerd-distributed/transport/mesh.js';
import { buildEnvelope, signEnvelope } from '../../extension/peerd-distributed/transport/envelope.js';

import { createChannelClient, CHUNK_PART_BYTES } from '../../extension/peerd-distributed/content/transfer.js';
import { toBase64 } from '../../extension/shared/bundle/bytes.js';

import { iterateSyncChunks, SYNC_CHUNK_BYTES } from '../../extension/peerd-distributed/self/sync.js';

const channel = () => {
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
const settle = () => new Promise((resolve) => setTimeout(resolve, 25));

describe('mesh local abuse cooldowns', () => {
  test('closed admission cannot replace a healthy DID or emit a false connected event', async () => {
    const events: string[] = [];
    const mesh = createRoomMesh({ roomId: 'r', identity: await generateIdentity(), audit: type => events.push(type) });
    const healthy = createBufferedChannel({ send() {} }); mesh.addLink(healthy, 'peer');
    const closed = createBufferedChannel({ send() {} }); closed.close('raw-frame-json');
    expect(mesh.addLink(closed, 'peer')).toBe(false);
    expect(mesh.hasLink('peer')).toBe(true); expect(healthy.isClosed()).toBe(false);
    expect(events.filter(type => type === 'peer_connected')).toHaveLength(1);
    const immediate = createBufferedChannel({ send() {} });
    const subscribe = immediate.onClose;
    immediate.onClose = callback => { immediate.close('raw-frame-json'); return subscribe(callback); };
    expect(mesh.addLink(immediate, 'new-peer')).toBe(false);
    expect(mesh.hasLink('new-peer')).toBe(false);
    expect(events.filter(type => type === 'peer_connected')).toHaveLength(1);
    expect(mesh.addLink(createBufferedChannel({ send() {} }), 'new-peer')).toBe(false);
    mesh.close();
  });
  test('only the current authenticated carrier owns a raw close cooldown', async () => {
    const identity = await generateIdentity();
    let time = 0;
    const audit: any[] = [];
    const mesh = createRoomMesh({ roomId: 'r', identity, now: () => time,
      audit: (type, detail) => audit.push({ type, detail }) });
    const old = createBufferedChannel({ send() {} });
    let staleClose: ((reason?: string) => void) | undefined;
    const onClose = old.onClose;
    old.onClose = callback => { staleClose = callback; return onClose(callback); };
    mesh.addLink(old, 'authenticated');
    const current = createBufferedChannel({ send() {} });
    mesh.addLink(current, 'authenticated');
    old.close('raw-frame-json');
    staleClose?.('raw-frame-json');
    expect(mesh.hasLink('authenticated')).toBe(true);
    current.close('raw-frame-size');
    expect(mesh.hasLink('authenticated')).toBe(false);
    expect(mesh.addLink(createBufferedChannel({ send() {} }), 'authenticated')).toBe(false);
    expect(audit.filter(event => event.type === 'peer_cooldown')).toEqual([
      { type: 'peer_cooldown', detail: { did: 'authenticated', reason: 'raw-frame-size', until: 300_000 } },
    ]);
    const unauthenticated = createBufferedChannel({ send() {} });
    unauthenticated.close('raw-frame-json');
    expect(mesh.addLink(createBufferedChannel({ send() {} }), 'claimed-in-garbage')).toBe(true);
    time = 300_000;
    expect(mesh.addLink(createBufferedChannel({ send() {} }), 'authenticated')).toBe(true);
    mesh.close();
  });

  test('throwing diagnostic observer cannot retain a raw-fault carrier', async () => {
    const mesh = createRoomMesh({ roomId: 'r', identity: await generateIdentity(),
      audit: type => { if (type === 'peer_cooldown' || type === 'peer_link_closed') throw new Error('audit unavailable'); } });
    const gone: any[] = []; mesh.onPeerGone(event => gone.push(event));
    const carrier = createBufferedChannel({ send() {} }); mesh.addLink(carrier, 'carrier');
    carrier.close('raw-frame-json');
    expect(mesh.hasLink('carrier')).toBe(false);
    expect(gone).toEqual([{ did: 'carrier', why: 'raw-frame-json' }]);
    expect(mesh.addLink(createBufferedChannel({ send() {} }), 'carrier')).toBe(false);
    const ordinary = createBufferedChannel({ send() {} }); mesh.addLink(ordinary, 'ordinary');
    ordinary.close();
    expect(gone).toEqual([{ did: 'carrier', why: 'raw-frame-json' }, { did: 'ordinary', why: 'channel-closed' }]);
    mesh.close();
  });
  test('malformed frames evict their carrier; readmission resumes after cooldown', async () => {
    const identity = await generateIdentity();
    let time = 0;
    const mesh = createRoomMesh({ roomId: 'r', identity, now: () => time });
    const c = channel();
    mesh.addLink(c, 'carrier');
    c.receive({ garbage: true });
    c.receive(null);
    expect(mesh.hasLink('carrier')).toBe(true);
    c.receive({ v: 9 });
    expect(c.closed()).toBe(true);
    expect(mesh.hasLink('carrier')).toBe(false);
    const retry = channel();
    expect(mesh.addLink(retry, 'carrier')).toBe(false);
    expect(retry.closed()).toBe(true);
    // A different peer remains admissible: the penalty is local to the carrier.
    expect(mesh.addLink(channel(), 'other')).toBe(true);
    time = 300_000;
    expect(mesh.addLink(channel(), 'carrier')).toBe(true);
    mesh.close();
  });

  test('control floods are charged before signature verification', async () => {
    const identity = await generateIdentity();
    const events: string[] = [];
    const mesh = createRoomMesh({ roomId: 'r', identity, ctrlRateLimit: 2,
      audit: (name) => events.push(name) });
    const c = channel();
    mesh.addLink(c, 'carrier');
    const invalid = { v: 1, ch: 0, typ: CTRL.PING, sig: 'invalid', from: 'forged' };
    c.receive(invalid); c.receive(invalid); c.receive(invalid);
    expect(mesh.hasLink('carrier')).toBe(false);
    expect(events).toContain('peer_ctrl_rate_limited');
    expect(mesh.addLink(channel(), 'forged')).toBe(true);
    await settle();
    mesh.close();
  });

  test('isolated bad frames expire; repeated invalid signatures cool down the carrier', async () => {
    const identity = await generateIdentity();
    let time = 0;
    const mesh = createRoomMesh({ roomId: 'r', identity, now: () => time });
    const c = channel();
    mesh.addLink(c, 'carrier');
    c.receive({ garbage: true }); c.receive({ garbage: true });
    time = 60_000;
    c.receive({ garbage: true });
    expect(mesh.hasLink('carrier')).toBe(true);
    c.receive({ v: 1, ch: 4, from: identity.did, sig: 'bad' });
    await settle();
    expect(mesh.hasLink('carrier')).toBe(true);
    c.receive({ v: 1, ch: 4, from: identity.did, sig: 'bad' });
    await settle();
    expect(mesh.hasLink('carrier')).toBe(false);
    mesh.close();
  });

  test('a replaced link cannot dispatch or penalize the current connection', async () => {
    const [identity, remote] = await Promise.all([generateIdentity(), generateIdentity()]);
    const mesh = createRoomMesh({ roomId: 'r', identity });
    const received: any[] = [];
    mesh.onEnvelope((env) => received.push(env));
    const old = channel();
    mesh.addLink(old, remote.did);
    const env = await signEnvelope(buildEnvelope({ ch: 5, typ: 0, from: remote.did,
      body: {}, id: 'one', ts: 0 }), remote);
    old.receive(env); // verification is now pending on the old generation
    const current = channel();
    mesh.addLink(current, remote.did);
    old.receive(null); old.receive(null); old.receive(null);
    await settle();
    expect(received).toHaveLength(0);
    expect(mesh.hasLink(remote.did)).toBe(true);
    current.receive(env);
    await settle();
    expect(received).toHaveLength(1);
    mesh.close();
  });
});


describe('aggregate ingress bounds', () => {
  test('honest direct bursts queue verification without losing reliable frames', async () => {
    const [identity, remote] = await Promise.all([generateIdentity(), generateIdentity()]);
    const mesh = createRoomMesh({ roomId: 'r', identity });
    const c = channel();
    mesh.addLink(c, remote.did);
    const envs = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        signEnvelope(buildEnvelope({ ch: 3, typ: 1, from: remote.did,
          body: { i }, id: `burst-${i}`, ts: i }), remote),
      ),
    );
    let received = 0;
    const complete = new Promise<void>((resolve) => mesh.onEnvelope(() => {
      if (++received === 40) resolve();
    }));
    for (const env of envs) c.receive(env);
    await complete;
    expect(received).toBe(40);
    expect(mesh.stats().verification.verified).toBe(40);
    expect(mesh.stats().verification.inFlightJoins).toBe(0);
    expect(mesh.hasLink(remote.did)).toBe(true);
    mesh.close();
  });

  test('aggregate saturation queues another peer and drains all accepted work', async () => {
    const [identity, ...remotes] = await Promise.all(Array.from({ length: 6 }, () => generateIdentity()));
    const mesh = createRoomMesh({ roomId: 'r', identity });
    const carriers = remotes.map((remote) => {
      const c = channel(); mesh.addLink(c, remote.did); return { c, remote };
    });
    const perCarrier = await Promise.all(
      carriers.slice(0, 4).map(({ remote }, carrierIndex) =>
        Promise.all(
          Array.from({ length: 32 }, (_, i) =>
            signEnvelope(buildEnvelope({ ch: 4, typ: 0, from: remote.did,
              body: { carrierIndex, i }, id: `agg-${carrierIndex}-${i}`, ts: i }), remote),
          ),
        ),
      ),
    );
    const extraEnv = await signEnvelope(buildEnvelope({ ch: 4, typ: 0, from: carriers[4].remote.did,
      body: { carrierIndex: 4, i: 0 }, id: 'agg-4-0', ts: 0 }), carriers[4].remote);
    const origVerify = crypto.subtle.verify.bind(crypto.subtle);
    let releaseVerify: () => void = () => {};
    let gate: Promise<void> | null = new Promise<void>((resolve) => { releaseVerify = resolve; });
    let activeVerifies = 0;
    let maxActiveVerifies = 0;
    (crypto.subtle as any).verify = async (...args: Parameters<SubtleCrypto['verify']>) => {
      activeVerifies += 1;
      maxActiveVerifies = Math.max(maxActiveVerifies, activeVerifies);
      try {
        if (gate) await gate;
        return await origVerify(...args);
      } finally {
        activeVerifies -= 1;
      }
    };
    let received = 0;
    const complete = new Promise<void>((resolve) => mesh.onEnvelope(() => {
      if (++received === 129) resolve();
    }));
    try {
      for (let k = 0; k < 4; k++) {
        for (const env of perCarrier[k]) carriers[k].c.receive(env);
      }
      carriers[4].c.receive(extraEnv);
      const deadline = Date.now() + 2_000;
      while (activeVerifies < 128 && Date.now() < deadline) await settle();
      expect(activeVerifies).toBe(128);
      expect(maxActiveVerifies).toBe(128);
      expect(received).toBe(0);
      gate = null;
      releaseVerify();
      await complete;
      expect(received).toBe(129);
      expect(mesh.stats().verification.verified).toBe(129);
      expect(mesh.stats().verification.inFlightJoins).toBe(0);
      expect(mesh.stats().verification.dropped).toBe(0);
      expect(mesh.hasLink(carriers[4].remote.did)).toBe(true);
    } finally {
      gate = null;
      releaseVerify();
      (crypto.subtle as any).verify = origVerify;
      mesh.close();
    }
  });

  test('sustained duplicate traffic on one link does not re-dispatch and disconnects the peer', async () => {
    const [identity, remote] = await Promise.all([generateIdentity(), generateIdentity()]);
    const diagnostics: any[] = [];
    const mesh = createRoomMesh({ roomId: 'r', identity,
      audit: (type, detail) => { if (type === 'peer_verification_overflow') diagnostics.push(detail); } });
    const c = channel(); mesh.addLink(c, remote.did);
    const env = await signEnvelope(buildEnvelope({ ch: 1, typ: 0, from: remote.did,
      body: { reqId: 'dup-1', msg: { t: 'PING' } }, id: 'dup-frame', ts: 1 }), remote);
    let received = 0;
    mesh.onEnvelope(() => { received += 1; });
    try {
      // Deliver copy #1 and let verification finish so it enters the cache and per-link delivered set.
      c.receive(env);
      const firstDeadline = Date.now() + 2_000;
      while (received < 1 && Date.now() < firstDeadline) await settle();
      expect(received).toBe(1);
      expect(mesh.hasLink(remote.did)).toBe(true);

      // Replay the exact same frame VERIFY_OVERFLOW_DROP_THRESHOLD + 1 more times spaced across ticks
      // so the pending-frame limit is never hit and only duplicate accounting fires.
      for (let i = 0; i < VERIFY_OVERFLOW_DROP_THRESHOLD + 1; i++) {
        c.receive({ ...env });
        if ((i + 1) % 32 === 0) await new Promise((r) => setTimeout(r, 5));
      }
      const closeDeadline = Date.now() + 2_000;
      while (!c.closed() && Date.now() < closeDeadline) await settle();
      expect(received).toBe(1);
      expect(c.closed()).toBe(true);
      expect(mesh.hasLink(remote.did)).toBe(false);
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0].dropped).toBe(VERIFY_OVERFLOW_DROP_THRESHOLD + 1);
      expect(mesh.stats().verification.overflowCloses).toBe(1);
    } finally {
      mesh.close();
    }
  });

  test('sustained verification overflow closes the transport without banning a DID or dispatching canceled work', async () => {
    const [identity, remote] = await Promise.all([generateIdentity(), generateIdentity()]);
    const diagnostics: any[] = [];
    const mesh = createRoomMesh({ roomId: 'r', identity,
      audit: (type, detail) => { if (type === 'peer_verification_overflow') diagnostics.push(detail); } });
    const c = channel(); mesh.addLink(c, remote.did);
    const total = 32 + 32 + VERIFY_OVERFLOW_DROP_THRESHOLD + 1;
    const envs = await Promise.all(
      Array.from({ length: total }, (_, i) =>
        signEnvelope(buildEnvelope({ ch: 5, typ: 1, from: remote.did,
          body: { i }, id: `overflow-${i}`, ts: i }), remote),
      ),
    );
    let received = 0;
    mesh.onEnvelope(() => { received++; });
    const origVerify = crypto.subtle.verify.bind(crypto.subtle);
    let releaseVerify: () => void = () => {};
    let gate: Promise<void> | null = new Promise<void>((resolve) => { releaseVerify = resolve; });
    (crypto.subtle as any).verify = async (...args: Parameters<SubtleCrypto['verify']>) => {
      if (gate) await gate;
      return origVerify(...args);
    };
    try {
      for (const env of envs) c.receive(env);
      const deadline = Date.now() + 2_000;
      while (!c.closed() && Date.now() < deadline) await settle();
      expect(diagnostics).toEqual([{ did: remote.did, channel: 5, claimedForwarded: false,
        dropped: VERIFY_OVERFLOW_DROP_THRESHOLD + 1, windowMs: VERIFY_OVERFLOW_WINDOW_MS,
        activePeer: 32, activeMesh: 32, queuedPeer: 32, queuedMesh: 32 }]);
      expect(c.closed()).toBe(true);
      expect(mesh.hasLink(remote.did)).toBe(false);
      const replacement = channel();
      expect(mesh.addLink(replacement, remote.did)).toBe(true);
      gate = null;
      releaseVerify();
      await settle();
      expect(received).toBe(0);
      const complete = new Promise<void>((resolve) => mesh.onEnvelope(() => resolve()));
      replacement.receive(envs[0]);
      await complete;
      expect(received).toBe(1);
    } finally {
      gate = null;
      releaseVerify();
      (crypto.subtle as any).verify = origVerify;
      mesh.close();
    }
  });

  test('a permitted self-device surface can stream more than 256 signed chunks without cooldown', async () => {
    const [identity, remote] = await Promise.all([generateIdentity(), generateIdentity()]);
    const sender = createRoomMesh({ roomId: 'self', identity });
    const receiver = createRoomMesh({ roomId: 'self', identity: remote });
    const [a, b] = memoryPair();
    sender.addLink(a, remote.did); receiver.addLink(b, identity.did);
    let received = 0;
    const complete = new Promise<void>((resolve) => receiver.onEnvelope(() => {
      if (++received === 257) resolve();
    }));
    for (const data of iterateSyncChunks({ snapshotId: 'test', surface: 'memory',
      bytes: new Uint8Array(257 * SYNC_CHUNK_BYTES) })) {
      expect(await sender.send(remote.did, await sender.sign(3, 1, { data }))).toBe(true);
    }
    await complete;
    expect(received).toBe(257);
    expect(receiver.hasLink(identity.did)).toBe(true);
    sender.close(); receiver.close();
  });

  test('a stalled channel consumer has a bounded backlog and releases it on close', () => {
    let closes = 0;
    const c = createBufferedChannel({ send: () => {}, close: () => { closes++; } });
    for (let i = 0; i < 17; i++) c.deliver({ i });
    expect(c.isClosed()).toBe(true);
    expect(closes).toBe(1);
    let delivered = 0;
    c.setHandler(() => { delivered++; });
    expect(delivered).toBe(0);
  });
});


test('content liveness requires current correlated response progress, not unsolicited or stale traffic', async () => {
  let time = 0;
  const mesh = createRoomMesh({ roomId: 'content-progress', identity: await generateIdentity(), now: () => time });
  const carrier = channel();
  const requests: any[] = [];
  carrier.send = message => { requests.push(message); };
  mesh.addLink(carrier, 'provider');
  const client = createChannelClient(mesh.contentChannel('provider')!, 60_000);
  const hash = 'a'.repeat(64);
  try {
    time = 1;
    carrier.receive({ t: 'NOCHUNK', hash });
    expect(mesh.peers()[0]!.lastSeen).toBe(0);
    const chunk = client.chunk(hash).catch(error => error);
    const request = requests[0];
    time = 2;
    const part = { t: 'CHUNK', hash, requestId: request.requestId, offset: 0,
      size: CHUNK_PART_BYTES + 1, bytes: toBase64(new Uint8Array(CHUNK_PART_BYTES)) };
    carrier.receive({ ...part, requestId: 'unrelated-request' });
    expect(mesh.peers()[0]!.lastSeen).toBe(0);
    time = 3;
    carrier.receive(part);
    expect(mesh.peers()[0]!.lastSeen).toBe(3);
    time = 4;
    carrier.receive({ ...part, offset: 1 });
    expect((await chunk).message).toBe('invalid chunk part bounds');
    expect(mesh.peers()[0]!.lastSeen).toBe(3);
    const another = client.chunk(hash).catch(error => error);
    const next = requests.at(-1);
    client.close();
    expect((await another).message).toBe('content client closed');
    time = 5;
    for (let index = 0; index < 4; index++) {
      carrier.receive({ t: 'NOCHUNK', hash, requestId: next.requestId });
    }
    expect(mesh.hasLink('provider')).toBe(true); // cancellation races are not misconduct
    expect(mesh.peers()[0]!.lastSeen).toBe(3);
  } finally { client.close(); mesh.close(); }
});

test('legacy whole replies and correlated misses preserve liveness without claiming contribution', async () => {
  let time = 0;
  const mesh = createRoomMesh({ roomId: 'legacy-progress', identity: await generateIdentity(), now: () => time });
  const carrier = channel(); mesh.addLink(carrier, 'provider');
  const client = createChannelClient(mesh.contentChannel('provider')!, 60_000);
  const hash = 'a'.repeat(64);
  try {
    const legacy = client.chunk(hash);
    time = 1;
    carrier.receive({ t: 'CHUNK', hash, bytes: toBase64(new Uint8Array([7])) });
    expect((await legacy).t).toBe('CHUNK');
    expect(mesh.peers()[0]!.lastSeen).toBe(1);
    const malformed = client.chunk(hash);
    time = 2;
    carrier.receive({ t: 'CHUNK', hash, bytes: 'invalid base64' });
    // The transfer owner still receives the legacy response and rejects its
    // payload through the existing hash/size checks; liveness grants nothing.
    expect((await malformed).bytes).toBe('invalid base64');
    expect(mesh.peers()[0]!.lastSeen).toBe(1);
    const miss = client.chunk(hash);
    time = 3;
    carrier.receive({ t: 'NOCHUNK', hash });
    expect((await miss).t).toBe('NOCHUNK');
    expect(mesh.peers()[0]!.lastSeen).toBe(3);
  } finally { client.close(); mesh.close(); }
});

test('malformed content response addresses use the existing bounded strike policy', async () => {
  let time = 0;
  const mesh = createRoomMesh({ roomId: 'response-shape', identity: await generateIdentity(), now: () => time });
  const carrier = channel(); mesh.addLink(carrier, 'provider');
  try {
    time = 1;
    carrier.receive({ t: 'NOCHUNK' });
    carrier.receive({ t: 'MANIFEST', hash: 42 });
    expect(mesh.hasLink('provider')).toBe(true);
    expect(mesh.peers()[0]!.lastSeen).toBe(0);
    carrier.receive({ t: 'CHUNK', hash: 'bad' });
    expect(mesh.hasLink('provider')).toBe(false);
    expect(mesh.addLink(channel(), 'provider')).toBe(false);
    expect(mesh.addLink(channel(), 'honest')).toBe(true);
  } finally { mesh.close(); }
});
