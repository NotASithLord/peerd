// @ts-check
// peerd-distributed/base-network.js — the always-on base network (S2).
//
// ONE peer-node joined to a well-known LOBBY (the base topic). Its job is the
// universal layer: keep a healthy mesh, carry the base announcements, and let
// apps plug in as SUB-PROTOCOLS — namespaced overlays on the SHARED mesh links,
// so many dwapps ride one network instead of each spinning up its own. A "room"
// is just a sub-protocol generalized (GLOBAL-NETWORK.md).
//
// Hosted in the offscreen document in production (so it outlives any tab); the
// mesh is injected, so the SAME logic runs over WebRTC, memoryPair, or the
// simulator. Verbose by design (dlog) — every join/announce/sub-protocol step
// is logged so a real-network bug is visible in the console immediately.

import { createRetrievalHistory, NoAppProviderError } from './apps/retrieval-history.js';
import { PROVIDER_TTL_MS } from './dht/provider-store.js';
import { createPeerNode } from './peer-node.js';
import { createPresence } from './gossip/presence.js';
import { mutableKey, signProvider } from './dht/records.js';
import { decodeDidKey } from './identity/did.js';
import {
  assertBundleWithinLimits,
  assertBundlePayloadWithinLimits,
  buildManifest,
  manifestHash,
  verifyManifest,
  MAX_BUNDLE_BYTES,
} from './content/manifest.js';
import { packTransportBundle } from './content/bundle.js';
import { chunkBytes, sha256hex as sha256ChunkHex } from './content/chunk.js';
import { createRoutedContentChannel } from './content/routed.js';
import { createChannelClient } from './content/transfer.js';
import { RETRIEVAL_CONCURRENCY } from './transport/retrieval-protocol.js';
import { swarmFetch } from './content/swarm.js';
import { formatPeerdUri, parsePeerdUri } from './content/uri.js';
import { concat, utf8, toHex } from '/shared/bundle/bytes.js';
import { createLibrary } from './apps/library.js';
import { createDiscovery, DISCOVERY_BOUNDED_PROFILE } from './apps/discovery.js';
import { buildMeta, dwappId, verifyMeta } from './apps/meta.js';
import { dlog } from './log.js';
import { AppRuntimeError, assertAppRuntime, assertAppRuntimeAgreement, appRuntimeFromFiles } from '/shared/app-runtime.js';

/** @param {string} s */
const sha256hex = async (s) => toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(s))));
// The DHT key a content address provides under — H(peerd://…). All providers of
// the same bytes announce under this one key; the k-closest nodes hold the set.
/** @param {string} contentAddr */
const contentKey = (contentAddr) => sha256hex(String(contentAddr));

export const BASE_TOPIC = 'peerd/base/1';
// why: renew live provider claims at TTL/3 (5 min for the 15 min TTL) so one
// missed renewal leaves a full retry cycle before the claim runs out.
export const PROVIDER_RENEW_INTERVAL_MS = Math.floor(PROVIDER_TTL_MS / 3);
const MAINTENANCE_MS = 12_000;
const T_ON = `${BASE_TOPIC}/on`;          // PEER_ON_DWAPP — "I'm running dwapp X"
/** @param {string} id */
const encodeRoomId = (id) => encodeURIComponent(String(id));
/** @param {string} id */
const subMsgTopic = (id) => `dwapp/${encodeRoomId(id)}/msg`;            // a sub-protocol's gossip topic

/**
 * @param {{ identity: import('./transport/mesh.js').Identity, mesh: any,
 *   meta?: () => any, dial?: any, audit?: import('./transport/mesh.js').AuditFn,
 *   now?: () => number, maxBundleBytes?: number, discoveryEnabled?: ()=>boolean, localRecoveryPending?: ()=>boolean, userBlocked?: (did:string)=>boolean, userPolicyAvailable?: ()=>boolean,
 *   discoveryDisseminationProfile?: typeof import('./apps/discovery.js').DISCOVERY_BOUNDED_PROFILE | null,
 *   admitDwappMeta?: ((candidate: { dwappId: string, publisher: string, seq: number, versionId: string }) => Promise<boolean>) | null }} opts
 */
export const createBaseNetwork = async ({
  identity, mesh, meta = () => ({}), dial = null, audit = null,
  now = Date.now, maxBundleBytes = MAX_BUNDLE_BYTES, admitDwappMeta = null, userBlocked = () => false, userPolicyAvailable = () => true, discoveryEnabled = () => true, localRecoveryPending = () => false,
  discoveryDisseminationProfile = null,
}) => {
  // why: reject unsupported local rollout settings before acquiring node
  // listeners or transport resources that a rejected constructor cannot close.
  if (discoveryDisseminationProfile !== null && discoveryDisseminationProfile !== DISCOVERY_BOUNDED_PROFILE) {
    throw new Error('unsupported discovery dissemination profile');
  }
  dlog('base', `assembling base network for ${(identity.did || '').slice(-8)} on lobby "${BASE_TOPIC}"`);
  /** @type {((key: string) => Promise<void> | void) | null} */
  let onBeforeGetProviders = null;
  const node = await createPeerNode({ identity, mesh, meta, dial, audit, now, beforeGetProviders: (key) => onBeforeGetProviders?.(key) });
  let closed = false;
  let started = false;
  /** @type {ReturnType<typeof setInterval> | null} */
  let maintenanceTimer = null;
  /** @type {Map<string, number>} */
  const providerRenewals = new Map();
  // why: track local GET_PROVIDERS refreshes separately from remote
  // providerRenewals so local reads never postpone remote ADD_PROVIDER renewals.
  /** @type {Map<string, number>} */
  const localProviderRenewals = new Map();
  /** @type {Set<string>} */
  const needsPeerAnnounce = new Set();
  /** @type {Map<string, string>} */
  const announcedKeyToHash = new Map();
  /** @type {Map<string, string>} */
  const hashToAnnouncedKey = new Map();
  /** @type {Map<string, Promise<void>>} */
  const localRenewals = new Map();
  /** @type {Map<string, { ts: number, claim: ReturnType<typeof signProvider> }>} */
  const lastClaims = new Map();
  /** @param {string} key */
  const providerClaim = (key) => {
    const ts = now();
    const prev = lastClaims.get(key);
    if (prev?.ts === ts) return prev.claim;
    // why: use our clock even if it moved back. A holder keeps a newer or
    // equal claim until its 15 minutes run out, so the sharer stays visible.
    // A holder that cleared its copy accepts this claim at once. The next
    // renewal in 5 minutes is newer if the clock moved back less than 5 minutes.
    const claim = signProvider({ key, ts }, identity);
    lastClaims.set(key, { ts, claim });
    return claim;
  };
  let renewingProviders = false;
  /** @type {Set<AbortController>} */
  const operations = new Set();
  /** @type {Map<string, Set<AbortController>>} */
  const providerAttempts = new Map();
  /** @type {Map<string, Promise<boolean>>} */
  const providerChecks = new Map();
  let peerSetEpoch = 0;
  /** @type {Set<string>} */
  const refreshedThisEpoch = new Set();
  // why: a peer change resets the read guard. Keep those keys on the maintenance schedule.
  /** @type {Set<string>} */
  const readKeys = new Set();
  const onPeerChange = () => {
    for (const key of refreshedThisEpoch) readKeys.add(key);
    peerSetEpoch += 1;
    refreshedThisEpoch.clear();
  };
  const offMeshPeer = node.mesh.onPeer?.(() => {
    onPeerChange();
    if (!closed && started) {
      for (const hash of needsPeerAnnounce) providerRenewals.set(hash, 0);
      refreshProviders().catch(() => {});
    }
  }) ?? (() => {});
  const offMeshGone = node.mesh.onPeerGone?.(onPeerChange) ?? (() => {});
  const offPresJoin = node.presence.onJoin?.(onPeerChange) ?? (() => {});
  const offPresLeave = node.presence.onLeave?.(onPeerChange) ?? (() => {});
  /**
   * Renew a live local provider claim before answering GET_PROVIDERS when a
   * started maker's lease is due or expired (for example after clock jump or
   * publishing before linking), without blocking on remote DHT RPCs.
   * @param {string} key
   */
  const ensureLocalProvider = (key) => {
    const hash = announcedKeyToHash.get(key);
    if (closed || !hash || !node.content.isAnnounced(hash)) {
      // why: never serve a claim for ourselves for a release we are not
      // sharing now, even if a stale local entry remained.
      node.dht.forgetProvider?.(key, identity.did);
      return;
    }
    if (!started) return;
    const localDue = localProviderRenewals.get(hash) ?? 0;
    const hasOwnClaim = node.dht.cachedProviders(key)?.includes(identity.did) ?? false;
    if (hasOwnClaim && now() < localDue) return;
    const existing = localRenewals.get(key);
    if (existing) return existing;
    const pending = (async () => {
      const entry = await providerClaim(key);
      if (closed || !node.content.isAnnounced(hash)) return;
      await node.dht.recordLocalProvider?.(entry);
      if (closed || !node.content.isAnnounced(hash)) {
        // why: if sharing stopped while verification ran, drop this claim at
        // once without disturbing any newer claim from a subsequent re-share.
        node.dht.forgetProvider?.(key, identity.did, { maxTs: entry.ts });
        return;
      }
      // why: update only the local refresh schedule; remote renewal and retry
      // timing must depend solely on network ADD_PROVIDER outcomes.
      localProviderRenewals.set(hash, now() + PROVIDER_RENEW_INTERVAL_MS);
    })().catch(() => {}).finally(() => { localRenewals.delete(key); });
    localRenewals.set(key, pending);
    return pending;
  };
  onBeforeGetProviders = ensureLocalProvider;
  const MAX_PEER_MANIFEST_PROBES = 3;
  /** @type {Map<string, { active: number, queue: Array<() => void> }>} */
  const peerProbeLanes = new Map();
  /** @param {string} peerDid */
  const releasePeerProbeSlot = (peerDid) => {
    const lane = peerProbeLanes.get(peerDid);
    if (!lane) return;
    lane.active = Math.max(0, lane.active - 1);
    const next = lane.queue.shift();
    if (next) next();
    else if (lane.active === 0) peerProbeLanes.delete(peerDid);
  };
  /** @param {string} peerDid @returns {Promise<() => void>} */
  const acquirePeerProbeSlot = (peerDid) => {
    let lane = peerProbeLanes.get(peerDid);
    if (!lane) {
      lane = { active: 0, queue: [] };
      peerProbeLanes.set(peerDid, lane);
    }
    if (lane.active < MAX_PEER_MANIFEST_PROBES) {
      lane.active += 1;
      return Promise.resolve(() => releasePeerProbeSlot(peerDid));
    }
    return new Promise((resolve) => {
      lane.queue.push(() => {
        if (closed) { resolve(() => {}); return; }
        lane.active += 1;
        resolve(() => releasePeerProbeSlot(peerDid));
      });
    });
  };
  /** @type {Map<string, number>} */
  const activeFetches = new Map();
  /** @type {Map<string, number>} */
  const fetchActivityCount = new Map();
  /** @param {string} hash */
  const bumpFetchActivity = (hash) => {
    const next = (fetchActivityCount.get(hash) ?? 0) + 1;
    fetchActivityCount.delete(hash);
    fetchActivityCount.set(hash, next);
    if (fetchActivityCount.size > 512) {
      const oldest = fetchActivityCount.keys().next().value;
      if (oldest !== undefined) fetchActivityCount.delete(oldest);
    }
  };
  /** @type {Map<string, number>} */
  const activeManifestProbes = new Map();
  /** @type {Map<string, number>} */
  const manifestProbeCount = new Map();
  /** @param {string} hash */
  const bumpManifestProbe = (hash) => {
    const next = (manifestProbeCount.get(hash) ?? 0) + 1;
    manifestProbeCount.delete(hash);
    manifestProbeCount.set(hash, next);
    if (manifestProbeCount.size > 512) {
      const oldest = manifestProbeCount.keys().next().value;
      if (oldest !== undefined) manifestProbeCount.delete(oldest);
    }
  };
  /**
   * Verify a claimed remote provider is currently serving the exact release
   * before counting its claim (for example after an unshare while connected).
   * @param {string} peerDid
   * @param {string} hash
   * @param {string | undefined} maker
   * @param {AbortSignal} signal
   * @returns {Promise<'serving' | 'absent' | 'unknown'>}
   */
  const checkRemoteService = async (peerDid, hash, maker, signal) => {
    bumpManifestProbe(hash);
    activeManifestProbes.set(hash, (activeManifestProbes.get(hash) ?? 0) + 1);
    try {
      if (closed) return 'unknown';
      if (isBlocked(peerDid)) return 'absent';
      const channel = node.mesh.contentChannel(peerDid)
        ?? (dial?.retrieval ? createRoutedContentChannel({
          isAllowed: () => !closed && !isBlocked(peerDid),
          read: (kind, h, sig, onPart) => dial.retrieval.read(peerDid, { kind, hash: h }, sig, onPart),
        }) : null);
      if (!channel) return 'unknown';
      const client = createChannelClient(channel, 2_500);
      try {
        const resp = await client.manifest(hash, signal);
        if (resp.t === 'NOMANIFEST') return 'absent';
        if (resp.t !== 'MANIFEST' || !resp.manifest) return 'unknown';
        if (await manifestHash(resp.manifest) !== hash) return 'absent';
        if (maker && resp.manifest.publisher !== maker) return 'absent';
        assertBundleWithinLimits(resp.manifest);
        if (!(await verifyManifest(resp.manifest)).ok) return 'absent';
        noteObservedRemoteService(hash);
        return 'serving';
      } catch {
        return 'unknown';
      } finally {
        client.close();
      }
    } finally {
      const next = (activeManifestProbes.get(hash) ?? 1) - 1;
      if (next <= 0) activeManifestProbes.delete(hash);
      else activeManifestProbes.set(hash, next);
    }
  };
  // The injected dialer must honor cancellation by closing pending transports.
  // Production propagates it through the room dial and HELLO admission fence.
  /** @template T @param {(signal: AbortSignal) => Promise<T>} run @param {AbortSignal} [parentSignal] */
  const withNetworkBudget = async (run, parentSignal) => {
    if (closed) throw new Error('base network closed');
    parentSignal?.throwIfAborted();
    const ac = new AbortController();
    const cancel = () => ac.abort(parentSignal?.reason);
    parentSignal?.addEventListener('abort', cancel, { once: true });
    operations.add(ac);
    const timer = setTimeout(() => ac.abort(), 5_000);
    try { return await run(ac.signal); }
    finally {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', cancel);
      operations.delete(ac);
      ac.abort();
    }
  };
  /** @param {string} hash */
  const revokeProvider = (hash) => {
    for (const ac of providerAttempts.get(hash) ?? []) ac.abort();
    providerRenewals.delete(hash);
    localProviderRenewals.delete(hash);
    needsPeerAnnounce.delete(hash);
    const trackedKey = hashToAnnouncedKey.get(hash);
    if (trackedKey) {
      lastClaims.delete(trackedKey);
      hashToAnnouncedKey.delete(hash);
      announcedKeyToHash.delete(trackedKey);
      node.dht.forgetProvider?.(trackedKey, identity.did);
    }
    const manifest = node.content.getManifest(hash);
    if (manifest?.publisher) {
      contentKey(formatPeerdUri({ did: manifest.publisher, hash }))
        .then((key) => node.dht.forgetProvider?.(key, identity.did))
        .catch(() => {});
    }
    return node.content.unannounce(hash);
  };

  // --- discovery: the metadata plane (PROPAGATION.md) -----------------------
  // Sovereign + event-driven: no node receives a card it didn't subscribe for.
  // The Library is the bounded discovery cache; the discovery plane runs the
  // SUBSCRIBE/SNAPSHOT/stream/UNSUBSCRIBE/ban protocol over the shared mesh. This
  // RETIRES the old gossip-flood DWAPP_ANNOUNCE + the on-connect push-greet: a
  // late joiner now ASKS (default-subscribe on connect) and is answered.
  /** @type {Set<string>} */
  const blocklist = new Set();
  /** @param {string} did */
  const isBlocked = (did) => userBlocked(did) || blocklist.has(did);
  let contributionGeneration = 0;
  /** @type {Map<string, number>} */
  const observedServiceSeq = new Map();
  let observedServiceTick = 0;
  /** @param {string} hash */
  const noteObservedRemoteService = (hash) => {
    observedServiceTick += 1;
    observedServiceSeq.delete(hash);
    observedServiceSeq.set(hash, observedServiceTick);
    if (observedServiceSeq.size > 512) {
      const oldest = observedServiceSeq.keys().next().value;
      if (oldest !== undefined) observedServiceSeq.delete(oldest);
    }
  };
  const retrievalHistory = createRetrievalHistory({ now });
  /** @param {string} did @param {string} [reason] */
  const block = (did, reason) => { contributionGeneration += 1; retrievalHistory.clear(); if (reason !== 'user-policy') blocklist.add(did); audit?.('dwapp_publisher_blocked', { did, reason }); };
  /** @type {Set<(card: any) => void>} */
  const dwappCbs = new Set();
  const library = createLibrary({ isBlocked, now });
  const discovery = createDiscovery({
    mesh: node.mesh, identity, library, isBlocked, block, audit, now, admitMeta: admitDwappMeta, isEnabled: discoveryEnabled,
    disseminationProfile: discoveryDisseminationProfile,
    onCard: (/** @type {any} */ card) => { dlog('base', `card ingested: ${card.value?.name} (${card.dwapp_id.slice(0, 8)}…)`); for (const cb of dwappCbs) cb(card); },
  });

  // --- sub-protocols: one direct router, many namespaced gossip overlays ----
  /**
   * @typedef {{
   *   onMsg: Set<(arg: { from: string, data: any }) => void>,
   *   onDirect: Set<(arg: { from: string, data: any }) => void>,
   *   onPeerCbs: Set<(arg: { did: string }) => void>,
   *   peers: Map<string, number>,
   * }} Sub
   */
  /** @type {Map<string, Sub>} */
  const subs = new Map(); // protoId -> { onMsg:Set, onDirect:Set, peers:Map<did,ts> }
  // The lobby's single direct channel carries every sub-protocol's 1:1 traffic,
  // tagged with `proto`; route each frame to the right sub-protocol's handlers.
  node.direct.onMessage((/** @type {{ from: string, data: any }} */ { from, data }) => {
    const s = data?.proto && subs.get(data.proto);
    if (s) for (const cb of s.onDirect) cb({ from, data: data.payload });
  });
  // PEER_ON_DWAPP keeps each sub-protocol's membership view fresh.
  node.gossip.subscribe(T_ON, (/** @type {{ from: string, data: any }} */ { from, data }) => {
    const s = data?.dwapp_id && subs.get(data.dwapp_id);
    if (s && from !== identity.did) {
      const isNew = !s.peers.has(from);
      s.peers.set(from, now());
      if (isNew) for (const cb of s.onPeerCbs) cb({ did: from });
    }
  });

  /** @param {string} id */
  const joinSubProtocol = (id) => {
    dlog('base', `dwapp "${id}" joining as a sub-protocol`);
    let s = subs.get(id);
    if (!s) { s = { onMsg: new Set(), onDirect: new Set(), onPeerCbs: new Set(), peers: new Map() }; subs.set(id, s); }
    const sub = s; // why local: TS keeps the non-null narrowing inside the closures below
    const offGossip = node.gossip.subscribe(subMsgTopic(id), (/** @type {{ from: string, data: any }} */ { from, data }) => {
      if (from !== identity.did) for (const cb of sub.onMsg) cb({ from, data });
    });
    const announceOn = () => node.gossip.publish(T_ON, { dwapp_id: id }).catch(() => {});
    announceOn(); // tell the room I'm on this dwapp now
    return Object.freeze({
      id,
      self: identity.did,
      peers: () => [...sub.peers.keys()],
      /** @param {any} data */
      broadcast: (data) => node.gossip.publish(subMsgTopic(id), data),
      /** @param {string} toDid @param {any} payload */
      send: (toDid, payload) => node.direct.send(toDid, { proto: id, payload }),
      /** @param {(arg: { from: string, data: any }) => void} cb */
      onMessage: (cb) => { sub.onMsg.add(cb); return () => sub.onMsg.delete(cb); },
      /** @param {(arg: { from: string, data: any }) => void} cb */
      onDirect: (cb) => { sub.onDirect.add(cb); return () => sub.onDirect.delete(cb); },
      /** @param {(arg: { did: string }) => void} cb */
      onPeer: (cb) => { sub.onPeerCbs.add(cb); return () => sub.onPeerCbs.delete(cb); },
      leave: () => { offGossip(); subs.delete(id); },
    });
  };

  // --- content helpers (shared by the base handle AND every room) -----------
  // why locals: a room serves/fetches app bundles over the SAME shared mesh, so
  // it reuses these exactly — no second content store, no second transport.
  // Announce that WE serve the bytes at `contentAddr` (Plane 2 provider set):
  // sign a provider record + ADD_PROVIDER to the k-closest DHT nodes. Idempotent
  // (re-PUT refreshes the 15-minute TTL at TTL/3 while sharing; a failed store
  // retries after 30 s). Best-effort: a cold DHT just stores locally, which is
  // enough for a linked peer to find us via the mesh fallback.
  /** @param {string} contentAddr */
  const announceProvider = async (contentAddr) => {
    const { hash } = parsePeerdUri(contentAddr);
    const key = await contentKey(contentAddr);
    if (closed || !node.content.isAnnounced(hash)) return { key, stored: 0 };
    announcedKeyToHash.set(key, hash);
    hashToAnnouncedKey.set(hash, key);
    // why: stop and close must cancel the announcement even if signing is still in progress.
    const attempt = new AbortController();
    const attempts = providerAttempts.get(hash) ?? new Set();
    providerAttempts.set(hash, attempts);
    attempts.add(attempt);
    operations.add(attempt);
    let announcedTs = -1;
    try {
      const entry = await providerClaim(key);
      announcedTs = entry.ts;
      const result = await withNetworkBudget(
        (signal) => node.dht.announceProvider(key, entry, { signal }), attempt.signal);
      if (!closed && node.content.isAnnounced(hash)) {
        if (result.stored) needsPeerAnnounce.delete(hash);
        else needsPeerAnnounce.add(hash);
        localProviderRenewals.set(hash, now() + PROVIDER_RENEW_INTERVAL_MS);
        // why: renew at TTL/3 (5 min) when stored so one missed renewal does
        // not drop a live sharer; keep the 30 s retry when no remote peer stored it.
        providerRenewals.set(hash, now() + (result.stored ? PROVIDER_RENEW_INTERVAL_MS : 30_000));
      } else if (announcedTs >= 0) {
        node.dht.forgetProvider?.(key, identity.did, { maxTs: announcedTs });
      }
      return result;
    } catch (e) {
      if (!closed && node.content.isAnnounced(hash)) {
        needsPeerAnnounce.add(hash);
        providerRenewals.set(hash, now() + 30_000);
      } else if (announcedTs >= 0) {
        node.dht.forgetProvider?.(key, identity.did, { maxTs: announcedTs });
      }
      dlog('base', `announceProvider ${key.slice(0, 8)} failed: ${/** @type {{ message?: string }} */ (e)?.message ?? String(e)}`);
      return { key, stored: 0 };
    } finally {
      operations.delete(attempt);
      attempts.delete(attempt);
      if (!attempts.size) providerAttempts.delete(hash);
    }
  };
  const refreshProviders = async () => {
    if (closed || renewingProviders) return;
    renewingProviders = true;
    try {
      const hashes = node.content.announcedHashes();
      const live = new Set(hashes);
      for (const hash of providerRenewals.keys()) if (!live.has(hash)) providerRenewals.delete(hash);
      for (const hash of localProviderRenewals.keys()) if (!live.has(hash)) localProviderRenewals.delete(hash);
      // Bounded maintenance traffic; later ticks pick up the remaining due apps.
      const due = hashes.filter((hash) => (providerRenewals.get(hash) ?? 0) <= now())
        .sort((a, b) => (providerRenewals.get(a) ?? 0) - (providerRenewals.get(b) ?? 0)).slice(0, 8);
      for (const hash of due) {
        if (closed) break;
        const manifest = node.content.getManifest(hash);
        if (!manifest) continue;
        await announceProvider(formatPeerdUri({ did: manifest.publisher, hash }));
      }
    } finally { renewingProviders = false; }
  };

  // why: only the closest peers receive all renewals. Spread lookups across
  // peers and releases. Leave one tick for the last replies before five minutes.
  const slots = Math.floor(PROVIDER_RENEW_INTERVAL_MS / MAINTENANCE_MS) - 1;
  let lastTick = Math.floor(now() / MAINTENANCE_MS);
  let refreshingClaims = false;
  const refreshProviderLists = async () => {
    if (closed || refreshingClaims || !node.dht.routingTable.size()) return;
    const tick = Math.floor(now() / MAINTENANCE_MS);
    const keys = new Set([...readKeys, ...refreshedThisEpoch, ...announcedKeyToHash.keys()]);
    const due = [...keys].filter(key => {
      const slot = (parseInt(key.slice(0, 4), 16) ^ node.selfId[0]) % slots;
      return (tick + slots - slot) % slots < tick - lastTick;
    });
    lastTick = tick;
    refreshingClaims = true;
    try {
      await Promise.all(Array.from({ length: Math.min(3, due.length) }, async () => {
        while (!closed && due.length) {
          const key = /** @type {string} */ (due.pop());
          // why: maintenance can join a read. A read must never wait for maintenance.
          await (providerChecks.get(`${key}:${peerSetEpoch}`) ??
            withNetworkBudget(signal => node.dht.findProviderContacts(key, { signal })).catch(() => {}));
        }
      }));
    } finally { refreshingClaims = false; }
  };

  /** @param {string} contentAddr */
  const findProviders = async (contentAddr) => {
    const key = await contentKey(contentAddr);
    try { return await node.dht.findProviders(key); }
    catch { return []; }
  };

  /** @param {{ name: string, entry: string, files: Record<string, string | Uint8Array>,
   *   fileKinds?: Record<string, 'text' | 'binary'>, release?: Record<string, any>, created?: number,
   *   expectedHash?: string }} opts */
  const publishApp = async ({ name, entry, files, fileKinds, release, created, expectedHash }) => {
    /** @type {Record<string, Uint8Array>} */
    const bytes = Object.create(null);
    for (const [path, content] of Object.entries(files)) {
      bytes[path] = typeof content === 'string' ? utf8(content) : new Uint8Array(content);
    }
    const runtime = appRuntimeFromFiles(bytes);
    const { payload, descriptor } = await packTransportBundle({ entry, files: bytes, fileKinds });
    const packedBytes = assertBundlePayloadWithinLimits(payload, maxBundleBytes);
    const manifestCreated = typeof created === 'number' && Number.isFinite(created) ? created : null;
    const { manifest, hash, chunks } = await buildManifest({
      payload,
      type: 'app',
      entry,
      identity,
      bundle: descriptor,
      ...((release || runtime) ? { meta: { ...(release ? { release } : {}), ...(runtime ? { runtime } : {}) } } : {}),
      ...(manifestCreated !== null ? { now: () => manifestCreated } : {}),
    });
    assertBundleWithinLimits(manifest);
    if (expectedHash && hash !== expectedHash) {
      throw new Error('shared App bytes changed since the recorded version');
    }
    node.content.publish({ manifest, hash, chunks });
    const uri = formatPeerdUri({ did: identity.did, hash });
    const key = await contentKey(uri);
    if (!closed && node.content.isAnnounced(hash)) {
      announcedKeyToHash.set(key, hash);
      hashToAnnouncedKey.set(hash, key);
    }
    // why NOT awaited: we already serve the bytes (content.publish), so the DHT
    // provider record is pure durability for cold lookups. With the per-hop dialer
    // unwired, that lookup can stall on unreachable contacts - awaiting it made
    // share take MINUTES and delayed the discovery announce behind it. Background.
    announceProvider(uri).catch(() => {}); // the publisher is the first provider
    dlog('base', `published app "${name}" → ${uri}`);
    // A discovery hint from these exact published bytes, not a compatibility or
    // safety verdict. Do not add it to the manifest and change immutable hashes.
    const includesWasm = Object.values(bytes).some(file => file.length >= 8
      && file[0] === 0 && file[1] === 97 && file[2] === 115 && file[3] === 109);
    return { uri, hash, packedBytes, created: manifest.created, includesWasm, ...(runtime ? { runtime } : {}) };
  };

  // Re-seed bytes we fetched so WE become a provider too (install → seeder). The
  // payload re-chunks deterministically into the SAME hashes the original signed
  // manifest commits to, so we serve the publisher's bundle unchanged (no
  // re-attribution). Then announce ourselves as a provider.
  /** @param {{ manifest: any, payload: Uint8Array }} opts */
  const seedApp = async ({ manifest, payload }) => {
    if (isBlocked(manifest.publisher)) throw new Error(userPolicyAvailable() ? 'publisher-user-blocked' : 'peer-policy-unavailable');
    assertBundleWithinLimits(manifest);
    if (!(payload instanceof Uint8Array) || payload.byteLength !== manifest.size) {
      throw new Error('seed App payload does not match its signed manifest size');
    }
    const hash = await manifestHash(manifest);
    // Own immutable snapshots of the signed representation. `chunkBytes`
    // returns views, so retaining them directly would let a caller mutate a
    // successfully verified seed after admission and poison future serves.
    const chunks = chunkBytes(payload).map((chunk) => new Uint8Array(chunk));
    if (chunks.length !== manifest.chunks.length) {
      throw new Error('seed App payload does not match its signed chunk count');
    }
    for (const [index, chunk] of chunks.entries()) {
      const committed = manifest.chunks[index];
      if (chunk.byteLength !== committed.size || await sha256ChunkHex(chunk) !== committed.hash) {
        throw new Error(`seed App compressed chunk ${index} failed verification`);
      }
    }
    if (isBlocked(manifest.publisher)) throw new Error(userPolicyAvailable() ? 'publisher-user-blocked' : 'peer-policy-unavailable');
    node.content.publish({ manifest, hash, chunks });
    const uri = formatPeerdUri({ did: manifest.publisher ?? identity.did, hash });
    const key = await contentKey(uri);
    if (!closed && node.content.isAnnounced(hash)) {
      announcedKeyToHash.set(key, hash);
      hashToAnnouncedKey.set(hash, key);
    }
    announceProvider(uri).catch(() => {}); // background durability
    return hash;
  };

  // Un-share / un-seed an app. STOP being a provider for its bytes (unannounce
  // from the content store → the liability firewall now REFUSES every chunk we
  // used to serve, so no peer can pull it from us anymore) and drop OUR card for
  // it from the discovery Library (it vanishes from our own Discover; other peers'
  // caches age it out once nobody seeds it — popularity = availability, there is
  // no flooded retraction to send). Resolves the dwapp_id from (publisher, slug):
  // for an app WE published, publisher is us and the bundle hash lives on our own
  // card's head; an INSTALLED app passes its hash explicitly (its card is the
  // ORIGINAL publisher's, so we can't author a fresh version). Best-effort +
  // idempotent: an app we never shared unshares to a clean no-op.
  /** @param {{ slug?: string | null, publisher?: string }} [opts] */
  const unpublishMeta = async ({ slug = null, publisher = identity.did } = {}) => {
    const id = slug ? await dwappId(publisher, slug) : null;
    if (id) discovery.tombstone(id);
    return { removed: !!id, dwapp_id: id };
  };

  /** @param {{ slug?: string | null, publisher?: string, hash?: string | null, hashes?: string[] }} [opts] */
  const unshareApp = async ({ slug = null, publisher = identity.did, hash = null, hashes = [] } = {}) => {
    const id = slug ? await dwappId(publisher, slug) : null;
    // Prefer the caller's hash (installed apps carry it on their record); else read
    // it off our own card (a self-published app — version_id IS the bundle hash).
    let h = hash;
    if (!h && id) { const card = library.get(id); h = card?.value?.head?.version_id ?? null; }
    const releaseHashes = [...new Set([h, ...hashes].filter((value) => typeof value === 'string'))];
    let unserved = 0;
    for (const releaseHash of releaseHashes) {
      const manifest = node.content.getManifest(releaseHash);
      const maker = manifest?.publisher ?? publisher;
      if (revokeProvider(releaseHash)) unserved += 1;
      if (maker) {
        try {
          node.dht.forgetProvider?.(await contentKey(formatPeerdUri({ did: maker, hash: releaseHash })), identity.did);
        } catch { /* unreadable maker or hash */ }
      }
    }
    // tombstone (not a bare remove): also blocks a peer's cached copy from
    // re-infecting our Library on the next snapshot. Lifted if we re-share.
    await unpublishMeta({ slug, publisher });
    dlog('base', `unshare ${id ? `${id.slice(0, 8)}…` : '?'} — unserved:${unserved} tombstoned:${!!id}`);
    return { unserved, removed: !!id, dwapp_id: id, hash: h };
  };

  // Revoke one served version without changing discovery metadata. Share and
  // update transactions use this after a replacement succeeds, and while
  // rolling back bytes whose public metadata failed to publish.
  /** @param {string} hash */
  const unserveContent = revokeProvider;

  // Fetch only on request. Prefer the named publisher while qualifying other
  // linked seeders concurrently; unrelated neighbors never delay useful chunks.
  /** @param {string} uri @param {{ timeoutMs?: number, onProgress?: (p: any) => void, signal?: AbortSignal, expectedRuntime?: {value:unknown} }} [opts] */
  const fetchAllowedApp = async (uri, { timeoutMs = 15_000, onProgress, signal: callerSignal, expectedRuntime } = {}) => {
    /** @type {Array<{release:()=>void}>} */
    const leases = [];
    const traversal = dial?.createTraversal?.({signal:callerSignal});
    try {
      callerSignal?.throwIfAborted();
      /** @param {string} did */
      const channelFor = (did) => {
        if(isBlocked(did))return null;
        const direct=node.mesh.contentChannel(did);if(direct)return direct;
        return dial?.retrieval?createRoutedContentChannel({isAllowed:()=>!closed&&!isBlocked(did),
          read:(kind,hash,signal,onPart)=>dial.retrieval.read(did,{kind,hash},signal,onPart)}):null;
      };
      const acceptManifest = (/** @type {any} */ manifest) => {
        if (expectedRuntime) assertAppRuntimeAgreement(expectedRuntime.value, manifest.meta?.runtime);
        assertAppRuntime(manifest.meta?.runtime);
      };
      /** @type {string | null | undefined} */
      let publisher = null;
      let localHash = null;
      try { ({ did: publisher, hash: localHash } = parsePeerdUri(uri)); } catch { /* malformed uri → skip the fast path */ }
      if (publisher && isBlocked(publisher)) throw new Error(userPolicyAvailable() ? 'publisher-user-blocked' : 'peer-policy-unavailable');
      // why: a seeder can be the only remaining provider of another author's
      // App. Read its explicitly announced bytes without a mesh channel to self,
      // preserving the original signer and verifying the same addressed content.
      if (publisher && localHash && node.content.isAnnounced(localHash)) {
        const manifest = structuredClone(node.content.getManifest(localHash));
        if (!manifest || await manifestHash(manifest) !== localHash) {
          throw new Error('local manifest hash mismatch');
        }
        if (manifest.publisher !== publisher) throw new Error('local manifest publisher mismatch');
        assertBundleWithinLimits(manifest);
        if (!(await verifyManifest(manifest)).ok) throw new Error('local manifest signature invalid');
        acceptManifest(manifest);
        const chunks = manifest.chunks.map((/** @type {{hash:string}} */ chunk) => {
          const bytes = node.content.getChunk(chunk.hash);
          return bytes instanceof Uint8Array ? new Uint8Array(bytes) : null;
        });
        for (const [index, chunk] of chunks.entries()) {
          if (!(chunk instanceof Uint8Array)) throw new Error('local bundle chunk unavailable');
          // assertBundleWithinLimits checked sizes; the generic content store
          // intentionally models only the hash used by its serving firewall.
          const committed = /** @type {{hash:string,size:number}} */ (manifest.chunks[index]);
          if (chunk.byteLength !== committed.size || await sha256ChunkHex(chunk) !== committed.hash) {
            throw new Error('local bundle chunk verification failed');
          }
        }
        const payload = concat(.../** @type {Uint8Array[]} */ (chunks));
        assertBundlePayloadWithinLimits(payload, maxBundleBytes);
        if (payload.byteLength !== manifest.size) throw new Error('local bundle size mismatch');
        if (manifest.v === 2 && await sha256ChunkHex(payload) !== manifest.bundle.compressedHash) {
          throw new Error('local compressed bundle hash mismatch');
        }
        return { manifest, payload, providers: [identity.did], verifiedContributors: [] };
      }
      if (publisher === identity.did && (localRecoveryPending() || node.mesh.peers().length === 0)) {
        // why: an install holds the publication lane needed by local reseeding.
        // Yield before network IO while recovery is pending, even if neighbors
        // have already supplied a discovery card. After recovery, another seeder
        // may still serve an older local version that is no longer announced.
        throw Object.assign(new Error('local shared App bytes are not available yet'), {
          code: 'dweb-local-content-unavailable',
          performed: false,
          outcomeKnown: true,
          outcomeKind: 'pre-effect-failure',
          retryable: true,
        });
      }
      const linked = node.mesh.peers().map((/** @type {{ did: string }} */ p) => p.did);

      const isAllowed = (/** @type {string} */ did) => !closed && !isBlocked(did);
      // Match chunk scheduling to the bounded routed reader. A third chunk
      // otherwise spends its send deadline waiting behind two healthy reads.
      // Fully linked transfers keep the ordinary swarm concurrency.
      const fetchProviders = (/** @type {string[]} */ providers) => swarmFetch({uri,providers,channelFor,timeoutMs,onProgress,
        signal:callerSignal,isAllowed,acceptManifest,
        alpha:dial?.retrieval&&providers.some(did=>!node.mesh.hasLink(did))?RETRIEVAL_CONCURRENCY:undefined});
      const preferred = [...new Set([...(publisher ? [publisher] : []), ...linked])];
      if (linked.length) {
        try { return await fetchProviders(preferred); }
        catch (e) { callerSignal?.throwIfAborted(); if (e instanceof AppRuntimeError) throw e; dlog('base', `linked seeder fetch failed (${/** @type {{ message?: string }} */ (e)?.message ?? String(e)}); trying DHT providers (bounded)`); }
      }
      // Retain the DHT responder as the signaling broker for each provider.
      // Bound both lookup and dialing; unavailable referrals must not hang an install.
      onProgress?.({ phase: 'locating' });
      callerSignal?.throwIfAborted();
      let lookupCompleted = false;
      const contacts = await withNetworkBudget(async (signal) => {
        const key = await contentKey(uri);
        signal.throwIfAborted();
        let queryFailed = false;
        const found = await node.dht.findProviderContacts(key, { signal, traversal, onQueryFailure: () => { queryFailed = true; } });
        // A deadline ends exploration, not referrals already received. The
        // caller's cancellation is checked below before any provider is dialed.
        lookupCompleted = !queryFailed && !signal.aborted;
        return found;
      }, callerSignal).catch(() => []);
      callerSignal?.throwIfAborted();
      const candidates = contacts.filter((/** @type {any} */ contact) => contact.did !== identity.did && !isBlocked(contact.did)).slice(0, 8);
      if(dial?.retrieval&&candidates.length){
        try{return await fetchProviders([...new Set([...candidates.map((/** @type {any} */ c)=>c.did),...linked])]);}
        catch(error){callerSignal?.throwIfAborted();if(error instanceof AppRuntimeError)throw error;}
      }
      let next = 0;
      const connectProvider = async () => {
        while (next < candidates.length && !closed && !callerSignal?.aborted) {
          const contact = candidates[next++];
          if (node.mesh.hasLink(contact.did) || !dial) continue;
          onProgress?.({ phase: 'connecting' });
          callerSignal?.throwIfAborted();
          try { await withNetworkBudget(async (signal) => {
            const acquireContent = traversal?.acquireContent ?? dial.acquireContent;
            if (acquireContent) {
              // Dial deadline cleanup must not cancel an admitted transfer. The
              // caller owns its lease until fetch completion/cancellation.
              const lease = await acquireContent(contact, { signal, leaseSignal: callerSignal ?? null });
              leases.push(lease);
            } else await dial(contact, { signal });
          }, callerSignal); }
          catch { /* another provider may be reachable */ }
        }
      };
      await Promise.all(Array.from({ length: Math.min(3, candidates.length) }, connectProvider));
      callerSignal?.throwIfAborted();
      if (closed) throw new Error('base network closed');
      const provided = candidates.map((/** @type {any} */ contact) => contact.did);
      const providers = [...new Set([...provided, ...linked])];
      if (!providers.length && lookupCompleted && !contacts.length) throw new NoAppProviderError(uri);
      if (!providers.length) throw new Error(`no peer is serving ${uri} right now. The peer may have dropped; try again`);
      return await fetchProviders(providers);
    } finally { for (const lease of leases) lease.release(); traversal?.close(); }
  };

  /** @param {string} uri @param {{timeoutMs?:number,onProgress?:(p:any)=>void,signal?:AbortSignal,expectedRuntime?:{value:unknown}}} [options] */
  const fetchApp = async (uri, options) => {
    options?.signal?.throwIfAborted();
    const { did, hash } = parsePeerdUri(uri);
    const generation = contributionGeneration;
    if (did && isBlocked(did)) throw new Error(userPolicyAvailable() ? 'publisher-user-blocked' : 'peer-policy-unavailable');
    // why: only a completed, explicitly requested lookup can suppress a recent
    // suggestion. A newer request supersedes an older completion; policy and
    // host changes invalidate all tickets without retaining unbounded history.
    const address = formatPeerdUri({ did, hash });
    const ticket = retrievalHistory.begin(address);
    activeFetches.set(hash, (activeFetches.get(hash) ?? 0) + 1);
    bumpFetchActivity(hash);
    let result;
    try {
      result = await fetchAllowedApp(uri, options);
      options?.signal?.throwIfAborted();
    }
    catch (error) {
      if (!closed && !options?.signal?.aborted && generation === contributionGeneration && error instanceof NoAppProviderError) {
        retrievalHistory.miss(address, ticket);
      }
      throw error;
    } finally {
      const next = (activeFetches.get(hash) ?? 1) - 1;
      if (next <= 0) activeFetches.delete(hash);
      else activeFetches.set(hash, next);
      bumpFetchActivity(hash);
    }
    retrievalHistory.forget(address, ticket);
    if (closed) throw new Error('base network closed');
    if (isBlocked(result.manifest.publisher)) throw new Error(userPolicyAvailable() ? 'publisher-user-blocked' : 'peer-policy-unavailable');
    // why: a ban/unban during a transfer cannot resurrect pre-policy history.
    // Evidence is local to the exact verified version and the live host lifetime.
    if (!closed && generation === contributionGeneration) {
      if (result.verifiedContributors.some((provider) => provider !== identity.did && !isBlocked(provider))) {
        noteObservedRemoteService(hash);
      }
      library.observeContributors(result.manifest.publisher, hash,
        result.verifiedContributors.filter((provider) => provider !== identity.did));
    }
    return result;
  };

  // --- a ROOM: the full feed / presence / dm / content surface a dwapp expects,
  // composed over the SHARED base mesh by NAMESPACING every topic to dwapp/<id>/.
  // This is room-host.js's composition WITHOUT a second rendezvous + mesh: the
  // base network already supplies connectivity, so "join a room" is just "open a
  // namespaced overlay" (GLOBAL-NETWORK.md — a room is a sub-protocol generalized).
  // Many rooms ride one mesh; a dwapp is a sub-protocol id, never tied to a signaler.
  /** @param {string} roomId @param {{ meta?: () => any }} [opts] */
  const openRoom = (roomId, { meta: roomMeta = () => ({}) } = {}) => {
    const id = String(roomId);
    const encodedId = encodeRoomId(id);
    /** @param {string} topic */
    const ns = (topic) => `dwapp/${encodedId}/${topic}`;
    const sub = joinSubProtocol(id);   // proto-tagged direct router + T_ON membership announce
    // Per-room presence on a namespaced topic: who's in THIS room, with names
    // (the lobby's global presence is a different, broader set). The anti-flap
    // suppression in presence.js applies here too.
    const presence = createPresence({ gossip: node.gossip, selfDid: identity.did, meta: roomMeta, topic: ns('~presence') });
    presence.start();                  // beacon our membership (carries the display name)
    dlog('base', `room "${id}" opened over the base mesh (namespaced overlay)`);
    return Object.freeze({
      did: identity.did,
      roomId: id,
      // room membership, with display names + onJoin/onLeave — the only liveness
      // a room needs (the shared mesh's own link events aren't room-scoped).
      presence,
      // multi-topic feed over the shared gossip, namespaced to this room
      gossip: {
        /** @param {string} topic @param {any} data */
        publish: (topic, data) => node.gossip.publish(ns(topic), data),
        /** @param {string} topic @param {(arg: any) => void} cb */
        subscribe: (topic, cb) => node.gossip.subscribe(ns(topic), cb),
        /** @param {string} did */
        mute: (did) => node.gossip.mute(did),
      },
      // retained-topic backfill (late-join history), namespaced
      sync: {
        /** @param {string} topic */
        retain: (topic) => node.sync.retain(ns(topic)),
        /** @param {string} topic @param {any} data */
        publish: (topic, data) => node.sync.publish(ns(topic), data),
        /** @param {string} topic */
        history: (topic) => node.sync.history(ns(topic)),
      },
      // 1:1 direct, proto-tagged so a message never crosses into another room
      direct: { send: sub.send, onMessage: sub.onDirect },
      status: () => ({ joined: id, did: identity.did, present: presence.list().length }),
      leave: () => { presence.close(); sub.leave(); dlog('base', `room "${id}" left`); },
    });
  };

  /**
   * Compute the supplier count for each release under one rule:
   * - Positive count: distinct suppliers with a current, verified, signed
   *   claim (plus local when this node serves the release).
   * - Zero: ONLY from a fresh, completed single-release service check
   *   confirming no peer can serve the release; never returned from a batch
   *   read (apps.length > 1 or allowZero: false) or from a cache.
   * - Never zero while the release can download or a peer serves it.
   * - Otherwise uncertain (null).
   *
   * @param {Array<{uri:string,publisher?:string|null}>} apps
   * @param {{allowZero?:boolean, fresh?:boolean}} [options]
   * @returns {Promise<Array<number | null>>}
   */
  const knownSeederCounts = async (apps, options = {}) => {
    const allowZero = apps.length === 1 && options?.allowZero !== false;
    const fresh = options?.fresh === true;
    const readOnline = () => new Set([
      ...node.mesh.peers().map((/** @type {{did:string}} */ peer) => peer.did),
      ...node.presence.list().map((peer) => peer.did),
    ]);
    /** @param {Set<string>} a @param {Set<string>} b */
    const samePeerSet = (a, b) => a.size === b.size && [...a].every((did) => b.has(did));
    /** @param {string} key @returns {Promise<boolean>} */
    const refreshClaims = (key) => {
      if (closed || !node.dht.routingTable?.size?.()) return Promise.resolve(false);
      const reqKey = `${key}:${peerSetEpoch}`;
      const existing = providerChecks.get(reqKey);
      if (existing) return existing;
      const pending = withNetworkBudget(async (signal) => {
        let queryFailed = false;
        let unresolved = false;
        let answered = 0;
        await node.dht.findProviderContacts(key, {
          signal,
          onAnswered: () => { answered += 1; },
          onQueryFailure: () => { queryFailed = true; },
          onUnresolvedReferral: () => { unresolved = true; },
        });
        return !signal.aborted && !queryFailed && !unresolved && answered > 0;
      }).catch(() => false).finally(() => { providerChecks.delete(reqKey); });
      providerChecks.set(reqKey, pending);
      return pending;
    };
    // Group batch requests by canonical URI so duplicate cards share one probe.
    /** @type {Array<{ canonical: string, hash: string, maker: string | undefined, indices: number[] }>} */
    const groups = [];
    /** @type {Map<string, number>} */
    const groupByCanonical = new Map();
    for (let i = 0; i < apps.length; i += 1) {
      const item = apps[i];
      if (!item || typeof item.uri !== 'string') continue;
      let parsed;
      try { parsed = parsePeerdUri(item.uri); } catch { continue; }
      const maker = parsed.did ?? item.publisher ?? undefined;
      const canonical = formatPeerdUri({ did: maker, hash: parsed.hash });
      const existingIdx = groupByCanonical.get(canonical);
      if (existingIdx !== undefined) {
        groups[existingIdx].indices.push(i);
      } else {
        groupByCanonical.set(canonical, groups.length);
        groups.push({ canonical, hash: parsed.hash, maker, indices: [i] });
      }
    }
    const settled = await Promise.allSettled(groups.map(async ({ canonical, hash, maker }) => {
      if (closed) return null;
      const key = await contentKey(canonical);
      const isLocalServing = () => node.content.isAnnounced(hash)
        && (!maker || node.content.getManifest(hash)?.publisher === maker);
      const hasLocalClaim = () => isLocalServing()
        && (node.dht.cachedProviders(key)?.includes(identity.did) ?? false);
      /** @returns {Map<string, { ts: number, seq: number, relayed?: boolean }>} */
      const readCachedClaims = () => {
        const map = node.dht.cachedProviderClaims?.(key);
        if (map) return map;
        const list = node.dht.cachedProviders(key);
        return new Map((list ?? []).map((/** @type {string} */ peer) => [peer, { ts: 0, seq: 0 }]));
      };
      /** @param {string[] | null} peers @param {Set<string>} set */
      const remoteCandidates = (peers, set) => peers
        ? peers.filter((peer) => peer !== identity.did && set.has(peer) && !isBlocked(peer))
        : [];
      /** @param {string[]} peers */
      const probePeers = (peers) => Promise.all(
        peers.map(async (peer) => {
          const release = await acquirePeerProbeSlot(peer);
          if (closed) { release(); return { peer, status: /** @type {'unknown'} */ ('unknown') }; }
          try {
            const status = await withNetworkBudget((signal) => checkRemoteService(peer, hash, maker, signal))
              .catch(() => /** @type {'unknown'} */ ('unknown'));
            return { peer, status };
          } finally {
            release();
          }
        }),
      );

      if (isLocalServing() && !hasLocalClaim() && started) {
        await ensureLocalProvider(key);
      }
      const local = hasLocalClaim();
      const online = readOnline();
      let cached = node.dht.cachedProviders(key);
      let candidates = remoteCandidates(cached, online);
      let didLookup = false;
      let lookupClean = false;

      // Cached empty (null) is always uncertain and triggers a fresh check.
      if (online.size > 0 && (fresh || cached === null || !refreshedThisEpoch.has(key) || (!local && candidates.length === 0))) {
        const epochAtStart = peerSetEpoch;
        didLookup = true;
        lookupClean = await refreshClaims(key);
        if (peerSetEpoch === epochAtStart) refreshedThisEpoch.add(key);
        const afterOnline = readOnline();
        cached = node.dht.cachedProviders(key);
        candidates = remoteCandidates(cached, afterOnline);
      }

      /** @type {Set<string>} */
      const verified = new Set();
      /** @type {Set<string>} */
      const unverified = new Set();
      /** @type {Map<string, { ts: number, seq: number }>} */
      const confirmedAbsent = new Map();
      /** @type {Set<string>} */
      const reprobedAfterAbsence = new Set();
      /** @param {string[]} peers @param {boolean} [afterAbsence] */
      const probeClaimed = async (peers, afterAbsence = false) => {
        if (!peers.length) return;
        const claimsBefore = readCachedClaims();
        /** @type {string[]} */
        const retryNewer = [];
        for (const { peer, status } of await probePeers(peers)) {
          if (status === 'serving') {
            verified.add(peer);
          } else if (status === 'absent') {
            const before = claimsBefore.get(peer);
            const current = readCachedClaims().get(peer);
            const newerArrived = !!current && (!before || current.ts > before.ts || current.seq > before.seq);
            if (newerArrived) {
              confirmedAbsent.delete(peer);
              if (!afterAbsence && !reprobedAfterAbsence.has(peer)) {
                reprobedAfterAbsence.add(peer);
                retryNewer.push(peer);
              } else {
                unverified.add(peer);
              }
            } else if (afterAbsence) {
              if (before) node.dht.forgetProvider?.(key, peer, { maxTs: before.ts, maxSeq: before.seq });
              unverified.add(peer);
            } else {
              if (before) node.dht.forgetProvider?.(key, peer, { maxTs: before.ts, maxSeq: before.seq });
              else node.dht.forgetProvider?.(key, peer);
              confirmedAbsent.set(peer, before ?? { ts: -Infinity, seq: 0 });
            }
          } else {
            unverified.add(peer);
          }
        }
        if (retryNewer.length) await probeClaimed(retryNewer, true);
      };

      await probeClaimed(candidates);

      // If every cached claim proved absent and no fresh lookup ran yet,
      // refresh once to find any other live supplier before checking zero.
      if (!didLookup && confirmedAbsent.size > 0 && !local && verified.size === 0 && unverified.size === 0 && readOnline().size > 0) {
        const epochAtStart = peerSetEpoch;
        didLookup = true;
        lookupClean = await refreshClaims(key);
        if (peerSetEpoch === epochAtStart) refreshedThisEpoch.add(key);
        const afterClaims = readCachedClaims();
        const remaining = remoteCandidates(node.dht.cachedProviders(key), readOnline());
        /** @type {string[]} */
        const toProbe = [];
        /** @type {string[]} */
        const toReprobe = [];
        for (const peer of remaining) {
          const absent = confirmedAbsent.get(peer);
          const claim = afterClaims.get(peer);
          // why: a holder can return the old claim. Check service, but let a
          // second absence confirm that the provider stopped sharing.
          if (!absent || (claim?.relayed && claim.ts <= absent.ts)) {
            toProbe.push(peer);
          } else if (claim && claim.seq > absent.seq) {
            // why: a claim can arrive later with the same or an earlier signed time.
            confirmedAbsent.delete(peer);
            reprobedAfterAbsence.add(peer);
            toReprobe.push(peer);
          } else {
            node.dht.forgetProvider?.(key, peer, { maxSeq: absent.seq });
          }
        }
        await probeClaimed(toProbe, false);
        await probeClaimed(toReprobe, true);
      }

      if (closed) return null;
      if (isLocalServing() && !hasLocalClaim() && started) {
        await ensureLocalProvider(key);
      }
      if (closed) return null;
      const liveLocalServing = isLocalServing();
      const liveLocalClaim = liveLocalServing && (node.dht.cachedProviders(key)?.includes(identity.did) ?? false);
      const liveOnline = readOnline();
      const liveRemoteClaims = new Set(remoteCandidates(node.dht.cachedProviders(key), liveOnline));
      const liveVerified = [...verified].filter((peer) => liveRemoteClaims.has(peer));
      if (liveLocalClaim || liveVerified.length > 0) {
        return {
          kind: /** @type {'positive'} */ ('positive'),
          recheck: () => {
            if (closed) return null;
            const nowOnline = readOnline();
            const nowCached = node.dht.cachedProviders(key);
            const nowLocalClaim = isLocalServing() && (nowCached?.includes(identity.did) ?? false);
            const nowRemoteClaims = new Set(remoteCandidates(nowCached, nowOnline));
            const stillVerified = liveVerified.filter((peer) => nowRemoteClaims.has(peer));
            const count = stillVerified.length + Number(nowLocalClaim);
            return count > 0 ? count : null;
          },
        };
      }
      // why: A batch read never reports zero; only a fresh single-release check
      // may confirm zero suppliers. This removes multi-release batch zero races by design.
      if (!allowZero) return null;
      if (verified.size > 0 || liveLocalServing || unverified.size > 0) return null;

      const finalOnline = readOnline();
      const epochAtServiceCheck = peerSetEpoch;
      if (finalOnline.size === 0 || !didLookup || !lookupClean) return null;
      const remainingRemoteClaims = (node.dht.cachedProviders(key) ?? [])
        .filter((/** @type {string} */ peer) => peer !== identity.did && !isBlocked(peer));
      if (remainingRemoteClaims.length > 0) return null;

      // Fresh service check across every candidate peer after the lookup before
      // reporting zero, including peers that answered absent before the lookup.
      const servicePeers = [...new Set([
        ...[...finalOnline].filter((peer) => peer !== identity.did),
        ...(maker && maker !== identity.did && !isBlocked(maker) && dial?.retrieval ? [maker] : []),
      ])];

      const serviceSeqAtCheck = observedServiceSeq.get(hash) ?? 0;
      const fetchCountAtCheck = fetchActivityCount.get(hash) ?? 0;
      const probeCountAtCheck = manifestProbeCount.get(hash) ?? 0;
      let ownProbeCalls = 0;
      if ((activeFetches.get(hash) ?? 0) > 0 || (activeManifestProbes.get(hash) ?? 0) > 0) return null;

      if (servicePeers.length > 0) {
        /** @param {string[]} list */
        const runServicePass = async (list) => {
          let remaining = list.length;
          let minFinishedAt = Infinity;
          let maxFinishedAt = 0;
          const verdicts = await Promise.all(list.map(async (peer) => {
            const release = await acquirePeerProbeSlot(peer);
            if (closed) {
              release();
              remaining -= 1;
              return { peer, status: /** @type {'unknown'} */ ('unknown'), earlier: false };
            }
            try {
              ownProbeCalls += 1;
              const status = await withNetworkBudget((signal) => checkRemoteService(peer, hash, maker, signal))
                .catch(() => /** @type {'unknown'} */ ('unknown'));
              const finishedAt = Date.now();
              if (finishedAt < minFinishedAt) minFinishedAt = finishedAt;
              if (finishedAt > maxFinishedAt) maxFinishedAt = finishedAt;
              const earlier = remaining > 1;
              remaining -= 1;
              return { peer, status, earlier };
            } finally {
              release();
            }
          }));
          return { verdicts, skewMs: maxFinishedAt > minFinishedAt ? maxFinishedAt - minFinishedAt : 0 };
        };

        // Pass 1 checks every candidate peer. Any peer that answered absent
        // while another peer was still pending may have started serving during
        // that wait, so re-verify earlier peers and concurrent state after the wait.
        let toVerify = servicePeers;
        let pass = 0;
        while (toVerify.length > 0) {
          pass += 1;
          const { verdicts, skewMs } = await runServicePass(toVerify);
          if (verdicts.some(({ status }) => status !== 'absent')) return null;
          if ((activeFetches.get(hash) ?? 0) > 0 || (fetchActivityCount.get(hash) ?? 0) !== fetchCountAtCheck) return null;
          if ((activeManifestProbes.get(hash) ?? 0) > 0
              || (manifestProbeCount.get(hash) ?? 0) !== probeCountAtCheck + ownProbeCalls) return null;
          const earlierPeers = verdicts.filter((v) => v.earlier).map((v) => v.peer);
          if (earlierPeers.length === 0) break;
          if (pass >= 2 && earlierPeers.length > 2 && skewMs < 20) break;
          if (pass >= 4) return null;
          toVerify = earlierPeers;
        }
      }

      if (closed) return null;
      if (isLocalServing()) {
        if (started && !hasLocalClaim()) await ensureLocalProvider(key);
        if (!closed && hasLocalClaim()) {
          return {
            kind: /** @type {'positive'} */ ('positive'),
            recheck: () => (!closed && hasLocalClaim() ? 1 : null),
          };
        }
        return null;
      }
      const noConcurrentActivity = () => (activeFetches.get(hash) ?? 0) === 0
        && (fetchActivityCount.get(hash) ?? 0) === fetchCountAtCheck
        && (activeManifestProbes.get(hash) ?? 0) === 0
        && (manifestProbeCount.get(hash) ?? 0) === probeCountAtCheck + ownProbeCalls;
      const settledOnline = readOnline();
      const settledClaims = (node.dht.cachedProviders(key) ?? [])
        .filter((/** @type {string} */ peer) => peer !== identity.did && !isBlocked(peer));
      if (settledOnline.size > 0 && peerSetEpoch === epochAtServiceCheck && samePeerSet(finalOnline, settledOnline)
          && settledClaims.length === 0 && (observedServiceSeq.get(hash) ?? 0) === serviceSeqAtCheck
          && noConcurrentActivity()) {
        return {
          kind: /** @type {'zero'} */ ('zero'),
          recheck: () => {
            if (closed || isLocalServing()) return null;
            if ((observedServiceSeq.get(hash) ?? 0) !== serviceSeqAtCheck) return null;
            if (!noConcurrentActivity()) return null;
            const nowOnline = readOnline();
            const nowClaims = (node.dht.cachedProviders(key) ?? [])
              .filter((/** @type {string} */ peer) => peer !== identity.did && !isBlocked(peer));
            if (nowOnline.size > 0 && peerSetEpoch === epochAtServiceCheck && samePeerSet(finalOnline, nowOnline) && nowClaims.length === 0) {
              return 0;
            }
            return null;
          },
        };
      }
      return null;
    }));
    // why: One unreadable address must not hide the other counts; re-check
    // every settled positive result's claims when the batch returns so a slow
    // release cannot return stale counts for earlier completions.
    /** @type {Array<number | null>} */
    const out = new Array(apps.length).fill(null);
    for (let g = 0; g < groups.length; g += 1) {
      const result = settled[g];
      const count = result?.status === 'fulfilled' && result.value ? result.value.recheck() : null;
      for (const idx of groups[g].indices) out[idx] = count;
    }
    return out;
  };

  /**
   * Fresh single-release supplier check: the only path that may confirm zero.
   * @param {{uri:string, publisher?:string|null}} app
   * @returns {Promise<number | null>}
   */
  const checkSeederCount = async (app) => {
    const [count] = await knownSeederCounts([app], { allowZero: true, fresh: true });
    return count ?? null;
  };

  return Object.freeze({
    did: identity.did,
    node,
    mesh,
    presence: node.presence, // global presence (the lobby's "who's here")
    dht: node.dht,
    peers: () => node.mesh.peers().map((/** @type {{ did: string, info?: any }} */ p) => ({ did: p.did, info: p.info })),

    // The discovery plane handle (subscribe/ban/setEnabled) + the Library.
    discovery,
    // Build + publish one of OUR apps' metadata card (the metadata plane). Floods
    // to our subscribers via discovery AND drops a durable DHT copy keyed by our
    // (publisher, slug) — so a peer that knows the publisher can resolve it cold
    // (the DHT durability layer the RFC keeps; the content-keyed mirror is the
    // deferred scaling step). Returns { dwapp_id, card }.
    /** @param {Omit<Parameters<typeof buildMeta>[0], 'seq'> & {seq?: number}} opts */
    async publishMeta({ seq = now(), ...fields }) {
      const card = await buildMeta({ ...fields, seq }, identity);
      // discovery.announce forwards the card to our SUBSCRIBERS — this is what makes
      // peers SEE it, and it's fast (point-to-point sends). The DHT put is the
      // durable cold-lookup copy; awaiting it (with the dialer unwired) is what made
      // share take minutes AND delayed this announce. Background, best-effort.
      const { dwapp_id, propagated } = await discovery.announce(card);
      dlog('base', `published dwapp meta "${fields.name}" → ${dwapp_id.slice(0, 12)}…`);
      node.dht.put(card) // card IS a signed DHT item (records.js shape)
        .then((/** @type {{ stored: number }} */ { stored }) => dlog('base', `DHT put ${dwapp_id.slice(0, 8)}…: stored to ${stored} peer(s)`))
        .catch((/** @type {unknown} */ e) => dlog('base', `DHT put for ${dwapp_id.slice(0, 8)}… failed: ${/** @type {{ message?: string }} */ (e)?.message ?? String(e)}`));
      return { dwapp_id, card, propagated };
    },
    /** @param {(card: any) => void} cb */
    onDwappAnnounce: (cb) => { dwappCbs.add(cb); return () => dwappCbs.delete(cb); },
    // The discovery view the Library UI lists — the bounded, no-downgrade cache.
    heardDwapps: () => library.rows().map((row) => ({
      ...row,
      // Unsigned, local observation; never accept this field from card metadata.
      retrieval: retrievalHistory.read(row.head.content_addr),
    })),
    // Resolve a card by id: the Library first (already subscribed), else the DHT
    // by (publisher, slug) — the durable late-join path that survives a card we
    // never had streamed to us. A DHT hit is verified + cached into the Library.
    /** @param {string} id @param {string} [publisherDid] @param {string} [slug] */
    async findDwapp(id, publisherDid = '', slug = '') {
      const local = library.get(id);
      if (local) return local;
      if (publisherDid && slug) {
        try {
          const hit = await node.dht.get(await mutableKey(decodeDidKey(publisherDid), slug));
          if (hit?.value && await verifyMeta(hit)) {
            const derived = await dwappId(hit.publisher, hit.salt);
            if (derived === id && await discovery.ingest(hit)) return hit;
          }
        } catch { /* not found */ }
      }
      return null;
    },
    // Apply user policy to cached publishers too, even when their signed cards
    // arrived through a different seeder rather than a current direct link.
    /** @param {(did:string)=>boolean} [explicitlyBlocked] */
    enforceUserPolicy: (explicitlyBlocked = userBlocked) => {
      // why: a policy refresh can revoke a disconnected contributor absent
      // from the publisher catalog. Fence every older transfer, even if the
      // blocked DID is subsequently unblocked before verification completes.
      contributionGeneration += 1;
      retrievalHistory.clear();
      for (const did of new Set([...node.mesh.peers().map((/** @type {any} */ peer) => peer.did),
        ...library.rows().map((/** @type {any} */ row) => row.publisher)])) {
        // why: a temporary policy outage closes admission without turning
        // cached publishers (including ourselves) into destructive user bans.
        if (explicitlyBlocked(did)) discovery.ban(did, 'user-policy');
      }
    },
    // Ban a publisher/peer: drop their feed, blocklist, purge, cut the link.
    /** @param {string} did @param {string} [reason] */
    ban: (did, reason) => discovery.ban(did, reason),
    // Lift a ban: un-blocklist and re-subscribe so their cards can flow again.
    /** @param {string} did */
    unblock: (did) => { blocklist.delete(did); discovery.subscribeTo(did).catch(() => {}); audit?.('dwapp_publisher_unblocked', { did }); },
    isBlocked,
    // The sovereign discovery switch + a read of the discovery state (for the
    // agent's dweb_peers tool and the Network view).
    /** @param {boolean} on */
    setDiscovery: (on) => discovery.setEnabled(on),
    discoveryState: () => ({ enabled: discovery.enabled(), subscribers: discovery.subscriberCount(), library: library.size(), blocked: [...blocklist] }),

    // --- app store: publish a dwapp's files as a signed bundle the base mesh
    // serves, and fetch one from whoever's serving it. SAME content modules as a
    // room — the base mesh already serves content (createPeerNode does
    // mesh.serveContent), so this just rides ch=2 over the always-on lobby.
    publishApp,
    fetchApp,
    // Stop sharing/seeding a deleted app: unannounce its bytes + drop our card.
    unshareApp,
    unpublishMeta,
    unserveContent,
    // Plane 2: the content provider set + "install → seeder" re-seed.
    announceProvider,
    refreshProviders,
    findProviders,
    knownSeederCounts,
    checkSeederCount,
    seedApp,

    joinSubProtocol,
    // A room is a sub-protocol with the full dwapp surface (feed/presence/dm/
    // content) — the connectivity comes from the base mesh, no signaler needed.
    openRoom,

    // A read-only snapshot of the live mesh for a status/visualization surface
    // (the home-page Network view). The UNION of two honest layers:
    //   - mesh links  = peers we hold a direct authenticated channel to, each
    //     carrying its real ICE path (direct-ipv6 / direct-ipv4-srflx / relay).
    //   - gossip presence = peers we've HEARD (a beacon) but may not link to;
    //     these carry the display name (meta.name) and may be link-less.
    // `linked` distinguishes them so the UI can draw a solid edge (direct) vs a
    // faint one (heard-via-gossip). Side-effect-free; tolerant of a cold node.
    snapshot: () => {
      /** @type {Array<{ did: string, lastSeen?: number, info?: any }>} */
      const links = node.mesh.peers();              // [{ did, lastSeen, info, channel }]
      const linkByDid = new Map(links.map((l) => /** @type {const} */ ([l.did, l])));
      const present = node.presence.list().filter((/** @type {{ did: string }} */ p) => p.did !== identity.did);
      const nameByDid = new Map(present.map((/** @type {{ did: string, meta?: any }} */ p) => /** @type {const} */ ([p.did, p.meta?.name ?? null])));
      const seenByDid = new Map(present.map((/** @type {{ did: string, lastSeen?: number }} */ p) => /** @type {const} */ ([p.did, p.lastSeen ?? null])));
      const dids = new Set([...linkByDid.keys(), ...nameByDid.keys()]);
      const peers = [...dids].map((did) => {
        const l = linkByDid.get(did);
        return {
          did,
          name: nameByDid.get(did) ?? null,
          linked: !!l,
          path: l?.info?.path ?? null,                // null until ICE stats settle / link-less
          via: l?.info?.via ?? null,                  // who introduced us: 'rendezvous' | a peer did
          lastSeen: l?.lastSeen ?? seenByDid.get(did) ?? null,
        };
      });
      const rawDhtSize = node.dht?.routingTable?.size?.();
      const dhtSize = typeof rawDhtSize === 'number' && Number.isInteger(rawDhtSize) && rawDhtSize >= 0
        ? rawDhtSize : null;
      return {
        lobby: BASE_TOPIC,
        peers,
        peerCount: peers.length,
        linkedCount: links.length,
        presentCount: present.length,
        dhtSize,
        announcedHashes: node.content.announcedHashes(),
      };
    },

    start: () => {
      if (closed) return;
      started = true;
      if (!maintenanceTimer) maintenanceTimer = setInterval(() => {
        // A SUB may race link admission or replacement. Reconcile here, at the
        // reusable base-network owner, so every client self-heals rather than
        // relying on an offscreen-host-only timer.
        discovery.subscribeAll();
        return Promise.all([refreshProviders(), refreshProviderLists()]).catch(() => {});
      }, MAINTENANCE_MS);
      if (node.mesh.peers().length > 0) {
        for (const hash of needsPeerAnnounce) providerRenewals.set(hash, 0);
      }
      refreshProviders().catch(() => {});
      dlog('base', 'base network ONLINE (presence + liveness started)');
      node.start();
      // Reconcile against peers we're ALREADY linked to: the base mesh is usually
      // up long before discovery starts, and onPeer only covers FUTURE links — so
      // subscribe to current peers too, or a late starter's Library stays empty.
      discovery.subscribeAll();
    },
    close: () => { closed = true; started = false; offMeshPeer(); offMeshGone(); offPresJoin(); offPresLeave(); readKeys.clear(); refreshedThisEpoch.clear(); needsPeerAnnounce.clear(); announcedKeyToHash.clear(); hashToAnnouncedKey.clear(); localRenewals.clear(); localProviderRenewals.clear(); lastClaims.clear(); retrievalHistory.clear(); library.clearContributors(); for (const lane of peerProbeLanes.values()) { while (lane.queue.length) lane.queue.shift()?.(); } peerProbeLanes.clear(); for (const ac of operations) ac.abort(); if (maintenanceTimer) clearInterval(maintenanceTimer); providerRenewals.clear(); dlog('base', 'base network closing'); discovery.close(); node.close(); },
  });
};
