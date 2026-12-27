import { expect, test } from 'bun:test';
import { createRoomMesh } from '../../extension/peerd-distributed/transport/mesh.js';
import { createBufferedChannel, memoryPair } from '../../extension/peerd-distributed/transport/channel.js';
import { localSessionBindings } from '../../extension/peerd-distributed/transport/channel-binding.js';
import { createSession } from '../../extension/peerd-distributed/transport/session.js';
import { createBaseNetwork } from '../../extension/peerd-distributed/base-network.js';
import { createGossip } from '../../extension/peerd-distributed/gossip/topic.js';
import { createMemoryTopicStore, createTopicSync } from '../../extension/peerd-distributed/gossip/sync.js';
import { generateIdentity } from '../../extension/peerd-distributed/identity/keypair.js';
import { TOPIC_SYNC_WINDOW } from '../../extension/peerd-distributed/transport/capabilities.js';
import { WINDOW } from '../../extension/peerd-distributed/gossip/sync-window.js';
import { verifyEnvelope } from '../../extension/peerd-distributed/transport/envelope.js';

const gate = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
};
const waitFor = async (predicate: () => boolean) => {
  const deadline = Date.now() + 10_000;
  while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
};

test('one honest response preserves all selected history across negotiated-size pages', async () => {
  const [publisher, receiver] = await Promise.all([generateIdentity(), generateIdentity()]);
  const a = createRoomMesh({ roomId: 'room', identity: publisher });
  const b = createRoomMesh({ roomId: 'room', identity: receiver });
  const ga = createGossip({ mesh: a });
  const gb = createGossip({ mesh: b });
  const sa = createMemoryTopicStore();
  const sb = createMemoryTopicStore();
  const release = gate();
  const audits: string[] = [];
  let delivered = 0;
  gb.subscribe('feed', () => { delivered++; });
  const syncA = createTopicSync({ mesh: a, gossip: ga, store: sa });
  const syncB = createTopicSync({ mesh: b, gossip: gb, store: sb,
    verify: async (env) => { await release.promise; return verifyEnvelope(env); },
    audit: (type) => audits.push(type),
  });
  for (let i = 0; i < 256; i++) sa.put('feed', await a.sign(4, 0, { topic: 'feed', data: `${i}:${'x'.repeat(32_400)}` }));
  syncA.retain('feed'); syncB.retain('feed');
  const [ca, cb] = memoryPair();
  ca.maxFrameBytes = () => 65_536;
  let sentEntries = 0;
  let pages = 0;
  const send = ca.send.bind(ca);
  ca.send = async (frame, options) => {
    if (frame.ch === 4 && frame.typ === WINDOW.PAGE) {
      expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThanOrEqual(65_536);
      pages++;
      sentEntries += frame.body.envs.length;
    }
    await send(frame, options);
  };
  try {
    const [sessionA, sessionB] = await Promise.all([
      createSession({ channel: ca, identity: publisher, caps: [TOPIC_SYNC_WINDOW] }),
      createSession({ channel: cb, identity: receiver, caps: [TOPIC_SYNC_WINDOW] }),
    ]);
    a.addLink(ca, receiver.did, { caps: sessionA.remoteCaps });
    b.addLink(cb, publisher.did, { caps: sessionB.remoteCaps });
    await waitFor(() => pages === 1);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(pages).toBe(1);
    expect(sentEntries).toBe(1);
    release.resolve();
    await waitFor(() => delivered === 256);
    expect(sentEntries).toBe(256);
    expect(pages).toBe(256);
    expect(sb.list('feed')).toHaveLength(256);
    expect(audits).not.toContain('sync_work_overloaded');
  } finally {
    release.resolve(); syncA.close(); syncB.close(); ga.close(); gb.close(); a.close(); b.close();
  }
});

test('bidirectional paging progresses while the next page races ACK send settlement', async () => {
  const identities = await Promise.all([generateIdentity(), generateIdentity()]);
  const meshes = identities.map(identity => createRoomMesh({ roomId: 'room', identity }));
  const gossip = meshes.map(mesh => createGossip({ mesh }));
  const stores = meshes.map(() => createMemoryTopicStore());
  const audits: string[] = [];
  const sync = meshes.map((mesh, i) => createTopicSync({ mesh, gossip: gossip[i], store: stores[i], audit: (type) => audits.push(type) }));
  const channels = memoryPair();
  channels.forEach(channel => { channel.maxFrameBytes = () => 65_536; });
  const ackEntered = gate();
  const ackRelease = gate();
  const send = channels[1].send.bind(channels[1]);
  channels[1].send = async (frame, options) => {
    await send(frame, options);
    if (frame.typ === WINDOW.ACK && frame.body.seq === 0) { ackEntered.resolve(); await ackRelease.promise; }
  };
  try {
    for (const i of [0, 1]) {
      for (let n = 0; n < 8; n++) stores[i].put('feed', await meshes[i].sign(4, 0, { topic: 'feed', data: `${i}:${n}:${'x'.repeat(32_400)}` }));
      sync[i].retain('feed');
    }
    const sessions = await Promise.all(channels.map((channel, i) => createSession({ channel, identity: identities[i], caps: [TOPIC_SYNC_WINDOW] })));
    meshes.forEach((mesh, i) => mesh.addLink(channels[i], identities[1 - i].did, { caps: sessions[i].remoteCaps }));
    await ackEntered.promise;
    // The opposite direction must finish despite one ACK send promise being
    // held locally. No exchange waits for processing while occupying all slots.
    await waitFor(() => stores[0].list('feed').length === 16);
    expect(stores[0].list('feed')).toHaveLength(16);
    ackRelease.resolve();
    await waitFor(() => stores[1].list('feed').length === 16);
    expect(stores[1].list('feed')).toHaveLength(16);
    expect(audits).not.toContain('sync_work_overloaded');
    expect(audits).not.toContain('sync_window_stopped');
  } finally {
    ackRelease.resolve(); sync.forEach(s => s.close()); gossip.forEach(g => g.close()); meshes.forEach(m => m.close());
  }
});

const jsonWirePair = (maxFrameBytes: number, onWire?: (frame: any, wireBytes: number) => void) => {
  const [bindingA, bindingB] = localSessionBindings();
  const encoder = new TextEncoder();
  const transmit = (target: ReturnType<typeof createBufferedChannel>, msg: any) => {
    const raw = JSON.stringify(msg);
    const wireBytes = encoder.encode(raw).byteLength;
    onWire?.(msg, wireBytes);
    target.deliver(JSON.parse(raw), wireBytes);
  };
  const a = createBufferedChannel({
    send: (msg) => transmit(b, msg),
    close: () => b.signalClose(),
    maxFrameBytes: () => maxFrameBytes,
    getSessionBinding: () => bindingA,
  });
  const b = createBufferedChannel({
    send: (msg) => transmit(a, msg),
    close: () => a.signalClose(),
    maxFrameBytes: () => maxFrameBytes,
    getSessionBinding: () => bindingB,
  });
  return [a, b] as const;
};

const runRoomFeedSyncCase = async ({
  count,
  maxFrameBytes,
  windowed,
}: {
  count: number;
  maxFrameBytes: number;
  windowed: boolean;
}) => {
  const [ia, ib] = await Promise.all([generateIdentity(), generateIdentity()]);
  const audits: string[] = [];
  const ma = createRoomMesh({ roomId: 'base', identity: ia, audit: (type) => audits.push(type) });
  const mb = createRoomMesh({ roomId: 'base', identity: ib, audit: (type) => audits.push(type) });
  const a = await createBaseNetwork({ identity: ia, mesh: ma });
  const b = await createBaseNetwork({ identity: ib, mesh: mb });
  a.node.start();
  b.node.start();
  const roomA = a.openRoom('room-chat');
  const roomB = b.openRoom('room-chat');
  const delivered: number[] = [];
  const pageSizes: number[] = [];
  const ints = Array.from({ length: 3_000 }, (_, n) => n);
  try {
    roomA.sync.retain('feed');
    for (let index = 0; index < count; index += 1) {
      await roomA.sync.publish('feed', { index, ints });
    }
    roomB.gossip.subscribe('feed', ({ data }: { data: { index: number } }) => {
      delivered.push(data.index);
    });
    roomB.sync.retain('feed');

    const [ca, cb] = jsonWirePair(maxFrameBytes, (frame, wireBytes) => {
      if (
        frame?.from === ia.did
        && frame?.ch === 4
        && (frame.typ === WINDOW.PAGE || frame.typ === 3)
        && Array.isArray(frame.body?.envs)
        && frame.body.envs.length > 0
      ) {
        pageSizes.push(wireBytes);
      }
    });
    const caps = windowed ? [TOPIC_SYNC_WINDOW] : [];
    const [sessionA, sessionB] = await Promise.all([
      createSession({ channel: ca, identity: ia, caps }),
      createSession({ channel: cb, identity: ib, caps }),
    ]);
    ma.addLink(ca, ib.did, { caps: sessionA.remoteCaps });
    mb.addLink(cb, ia.did, { caps: sessionB.remoteCaps });

    const deadline = Date.now() + 4_000;
    while (
      (delivered.length < count || roomB.sync.history('feed').length < count)
      && Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    return {
      deliveredCount: delivered.length,
      storedCount: roomB.sync.history('feed').length,
      pageSizes,
      linkOpen: mb.hasLink(ia.did) && ma.hasLink(ib.did),
      pendingDrops: mb.stats().verification.pendingDrops,
      audits,
    };
  } finally {
    roomA.leave();
    roomB.leave();
    a.close();
    b.close();
  }
};

test('24 retained integer-array feed messages sync 24/24 delivered and stored across 262144 and 1000000-byte limits (windowed and legacy)', async () => {
  const windowed256k = await runRoomFeedSyncCase({ count: 24, maxFrameBytes: 262_144, windowed: true });
  expect(windowed256k.deliveredCount).toBe(24);
  expect(windowed256k.storedCount).toBe(24);
  expect(windowed256k.pageSizes.length).toBeGreaterThanOrEqual(2);
  expect(Math.max(...windowed256k.pageSizes)).toBeLessThanOrEqual(262_144);
  expect(windowed256k.linkOpen).toBe(true);
  expect(windowed256k.pendingDrops).toBe(0);

  const windowed1m = await runRoomFeedSyncCase({ count: 24, maxFrameBytes: 1_000_000, windowed: true });
  expect(windowed1m.deliveredCount).toBe(24);
  expect(windowed1m.storedCount).toBe(24);
  expect(windowed1m.pageSizes.length).toBe(1);
  expect(windowed1m.pageSizes[0]).toBeLessThanOrEqual(1_000_000);
  expect(windowed1m.linkOpen).toBe(true);
  expect(windowed1m.pendingDrops).toBe(0);

  const legacy1m = await runRoomFeedSyncCase({ count: 24, maxFrameBytes: 1_000_000, windowed: false });
  expect(legacy1m.deliveredCount).toBe(24);
  expect(legacy1m.storedCount).toBe(24);
  expect(legacy1m.pageSizes.length).toBe(1);
  expect(legacy1m.pageSizes[0]).toBeLessThanOrEqual(1_000_000);
  expect(legacy1m.linkOpen).toBe(true);
  expect(legacy1m.pendingDrops).toBe(0);
});

test('11 retained integer-array feed messages in one ~156 KB frame sync 11/11 delivered and stored at 262144-byte limit (windowed and legacy)', async () => {
  const windowed11 = await runRoomFeedSyncCase({ count: 11, maxFrameBytes: 262_144, windowed: true });
  expect(windowed11.deliveredCount).toBe(11);
  expect(windowed11.storedCount).toBe(11);
  expect(windowed11.pageSizes).toHaveLength(1);
  expect(windowed11.pageSizes[0]).toBeGreaterThan(150_000);
  expect(windowed11.pageSizes[0]).toBeLessThanOrEqual(262_144);
  expect(windowed11.linkOpen).toBe(true);
  expect(windowed11.pendingDrops).toBe(0);

  const legacy11 = await runRoomFeedSyncCase({ count: 11, maxFrameBytes: 262_144, windowed: false });
  expect(legacy11.deliveredCount).toBe(11);
  expect(legacy11.storedCount).toBe(11);
  expect(legacy11.pageSizes).toHaveLength(1);
  expect(legacy11.pageSizes[0]).toBeGreaterThan(150_000);
  expect(legacy11.pageSizes[0]).toBeLessThanOrEqual(262_144);
  expect(legacy11.linkOpen).toBe(true);
  expect(legacy11.pendingDrops).toBe(0);
});
