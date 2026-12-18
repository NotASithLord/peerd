// @ts-check
// peerd-distributed/dht/node.js — the Kademlia node (PROTOCOL §5).
//
// The four RPCs (PING / FIND_NODE / FIND_VALUE / STORE) and the iterative
// lookup that finds the k nodes closest to a key. The RPC TRANSPORT is
// injected (`rpc(contact, msg) -> Promise<response>`): in production a thin
// adapter ensures a WebRTC connection to the contact (reuse a mesh link or
// dial via the base layer) and round-trips a ch=1 envelope; in tests it routes
// straight to the target node's `handle`. That split keeps the lookup
// algorithm — the part that's easy to get subtly wrong — pure and testable.
//
// REACHABLE-ONLY discipline (dht/routing-table.js): a contact enters the
// routing table only via `learn`, which the lookup calls ONLY after that
// contact answered our query. A peer that merely queries us (incoming `handle`)
// is NOT added — it proved it can send to us, not that we can reach it.
//
// v1 scope: standard iterative parallel lookup (α concurrency). S/Kademlia
// disjoint-path lookups (the Sybil hardening) are a documented v1.1 follow-up
// layered on this same shortlist machinery.

import { MAX_PROVIDER_BROKERS } from './provider-routes.js';
import { createRoutingTable } from './routing-table.js';
import { nodeIdOf, byDistanceTo } from './distance.js';
import { itemKey } from './records.js';
import { toHex, fromHex } from '/shared/bundle/bytes.js';

// A wire-supplied DHT key/target is always a SHA-256 digest in hex: exactly 64
// lowercase hex chars (nodeIdOf / itemKey / mutableKey all hash to 32 bytes,
// toHex emits lowercase). Anything else is a malformed frame — reject it BEFORE
// fromHex (odd-length throws, `undefined` throws a TypeError) so handle() stays
// total and the responder can answer {t:'ERR'} instead of black-holing the RESP.
/** @param {unknown} h */
const isDhtKeyHex = (h) => typeof h === 'string' && /^[0-9a-f]{64}$/.test(h);

/**
 * @param {{
 *   identity: { did: string },
 *   selfId: Uint8Array,
 *   store: ReturnType<typeof import('./store.js').createDhtStore>,
 *   providers?: ReturnType<typeof import('./provider-store.js').createProviderStore> | null,
 *   rpc: (contact: any, msg: any, opts?: {signal?: AbortSignal,traversal?:any}) => Promise<any>,
 *   beforeGetProviders?: ((key: string) => Promise<void> | void) | null,
 *   k?: number, alpha?: number, now?: () => number, retainContact?: (did:string)=>boolean,
 * }} opts
 */
export const createDhtNode = ({ identity, selfId, store, providers = null, rpc, beforeGetProviders = null, k = 8, alpha = 3, now = Date.now, retainContact = () => true }) => {
  /** @typedef {{ did: string, id: Uint8Array, hints?: any, brokers?: string[] }} Contact */
  const rt = createRoutingTable({ selfId, k, now });

  // Add a peer that just ANSWERED us. id is recomputed from the did (never
  // trusted from the wire) — it's deterministically SHA-256(pubkey).
  /**
   * @param {string} did
   * @param {any} [hints]
   */
  const learn = async (did, hints) => {
    if (!did || did === identity.did) return;
    rt.seen({ did, id: await nodeIdOf(did), hints });
  };

  // A wire contact omits `hints` when absent — the canonical signer rejects
  // `undefined` (it's not valid JSON), and a hint-less contact is common. The
  // `broker` hint is LOCAL reachability ("I learned this contact from peer X, so
  // X can relay me to it") — it's meaningless to anyone else, so it never goes
  // on the wire.
  /** @param {Contact} c */
  const wire = (c) => {
    if (!c.hints) return { did: c.did };
    const { broker, ...rest } = c.hints;
    return Object.keys(rest).length ? { did: c.did, hints: rest } : { did: c.did };
  };

  // Serve an incoming RPC from a directly-connected peer (the mesh wiring
  // calls this for ch=1 frames; `from` is the authenticated neighbour did).
  /**
   * @param {string} from — authenticated neighbour did
   * @param {any} msg — a wire-decoded RPC frame (dispatched by `t` below)
   */
  const handle = async (from, msg) => {
    switch (msg?.t) {
      case 'PING':
        return { t: 'PONG' };
      case 'FIND_NODE':
        if (!isDhtKeyHex(msg.target)) return { t: 'ERR', reason: 'bad-target' };
        return { t: 'NODES', nodes: rt.closest(fromHex(msg.target), k).map(wire) };
      case 'FIND_VALUE': {
        if (!isDhtKeyHex(msg.key)) return { t: 'ERR', reason: 'bad-key' };
        const hit = store.get(msg.key);
        if (hit) return { t: 'VALUE', item: hit };
        return { t: 'NODES', nodes: rt.closest(fromHex(msg.key), k).map(wire) };
      }
      case 'STORE':
        return { t: 'STORED', ...(await store.put(msg.item)) };
      case 'ADD_PROVIDER':
        // why: never accept a remote peer replaying our own claim back to us;
        // self-claims are recorded only locally while this peer is sharing.
        if (msg.entry?.provider === identity.did) return { t: 'PROVIDED', ok: false, reason: 'self-provider' };
        return { t: 'PROVIDED', ...(providers ? await providers.add(msg.entry, { relayed: from !== msg.entry?.provider }) : { ok: false, reason: 'no-provider-store' }) };
      case 'GET_PROVIDERS': {
        // Like FIND_VALUE: hand back whatever providers we hold for the key AND
        // the closer contacts, so the caller's iterative walk converges.
        if (!isDhtKeyHex(msg.key)) return { t: 'ERR', reason: 'bad-key' };
        if (beforeGetProviders) await beforeGetProviders(msg.key);
        // why: read live claims once so providers and claims share one clock
        // snapshot and every re-served claim reports its true remaining age.
        const claims = providers ? providers.entries(msg.key) : null;
        return {
          t: 'PROVIDERS',
          providers: claims ? claims.map((c) => c.entry.provider) : [],
          ...(claims ? { claims } : {}),
          nodes: rt.closest(fromHex(msg.key), k).map(wire),
        };
      }
      default:
        return { t: 'ERR', reason: 'unknown-rpc' };
    }
  };

  // Iterative lookup toward `targetKey` (bytes). Resolves
  // { value, closest:[contact] }: `value` is set only when wantValue and a
  // holder returned it; `closest` is the k nearest contacts we ended up knowing.
  /**
   * @param {Uint8Array} targetKey
   * @param {{ wantValue?: boolean, signal?: AbortSignal }} [opts]
   */
  const lookup = async (targetKey, { wantValue = false, signal } = {}) => {
    const targetHex = toHex(targetKey);
    /** @type {Map<string, Contact>} */
    const known = new Map(); // did -> { did, id, hints }
    for (const c of rt.closest(targetKey, k)) known.set(c.did, c);
    /** @type {Set<string>} */
    const queried = new Set();
    /** @type {any} */
    let value = null;

    const shortlist = () => byDistanceTo(targetKey, [...known.values()]).slice(0, k);

    // Converges when the α closest unqueried set is empty (everyone near the
    // target has answered) or no contacts remain.
    while (!value && !signal?.aborted) {
      const batch = shortlist().filter((c) => !queried.has(c.did)).slice(0, alpha);
      if (!batch.length) break;
      await Promise.all(batch.map(async (c) => {
        queried.add(c.did);
        let resp;
        try { resp = await rpc(c, wantValue ? { t: 'FIND_VALUE', key: targetHex } : { t: 'FIND_NODE', target: targetHex }, { signal }); }
        catch { if (!signal?.aborted) rt.remove(c.did); return; } // unreachable → drop (reachable-only)
        if (signal?.aborted) return;
        if (retainContact(c.did)) await learn(c.did, c.hints); // it answered → reachable
        if (wantValue && resp?.t === 'VALUE') { value = resp.item; return; }
        for (const n of (resp?.nodes ?? [])) {
          if (n?.did && n.did !== identity.did && !known.has(n.did)) {
            // Remember WHO vouched for this contact (the responder `c`) so the
            // dialer can relay-dial it through `c` — `c` answered us, so it's
            // directly linked (the one-hop relay rule holds). Local-only.
            known.set(n.did, { did: n.did, id: await nodeIdOf(n.did), hints: { ...(n.hints ?? {}), broker: c.did } });
          }
        }
      }));
    }
    return { value, closest: shortlist() };
  };

  /** @param {string} key @param {{signal?: AbortSignal,onAnswered?:()=>void,onQueryFailure?:()=>void,onUnresolvedReferral?:()=>void,traversal?:any}} [opts] */
  const findProviderContacts = async (key, { signal, onAnswered, onQueryFailure, onUnresolvedReferral, traversal } = {}) => {
      const keyBytes = fromHex(key);
      /** @type {Map<string, Contact>} */
      const found = new Map();
      for (const did of providers ? providers.list(key) : []) {
        found.set(did, { did, id: await nodeIdOf(did) });
      }
      /** @type {Map<string, Contact>} */
      const known = new Map();
      for (const c of rt.closest(keyBytes, k)) known.set(c.did, c);
      /** @type {Set<string>} */
      const queried = new Set();
      let queryFailed = false;
      let answered = 0;
      const shortlist = () => byDistanceTo(keyBytes, [...known.values()]).slice(0, k);
      while (!signal?.aborted) {
        const batch = shortlist().filter((c) => !queried.has(c.did)).slice(0, alpha);
        if (!batch.length || queried.size >= 64) break;
        await Promise.all(batch.map(async (c) => {
          queried.add(c.did);
          const startedAt = now();
          let resp;
          try { resp = await rpc(c, { t: 'GET_PROVIDERS', key }, { signal, traversal }); }
          catch { queryFailed = true; onQueryFailure?.(); if (!signal?.aborted) rt.remove(c.did); return; }
          if (signal?.aborted) return;
          // why: an error or malformed reply is not a successful empty lookup.
          // Keep partial usable referrals, but don't label absence as evidence.
          const validReply = resp?.t === 'PROVIDERS' && Array.isArray(resp.providers) && Array.isArray(resp.nodes);
          if (!validReply) { queryFailed = true; onQueryFailure?.(); }
          else { answered += 1; onAnswered?.(); }
          if (retainContact(c.did)) await learn(c.did, c.hints);
          if (providers && Array.isArray(resp?.claims)) {
            for (const item of resp.claims.slice(0, 64)) {
              if (signal?.aborted) break;
              const claim = item?.entry ?? item;
              // why: never import our own claim from a remote holder so a
              // stopped sharer cannot restore and re-serve its dropped claim.
              if (claim?.key !== key || claim?.provider === identity.did) continue;
              const hasAge = item !== null && typeof item === 'object' && 'ageMs' in item && item.ageMs !== undefined;
              const elapsedMs = Math.max(0, now() - startedAt);
              // why: preserve omitted ageMs instead of defaulting it to 0 so
              // the provider store bounds missing-age copies by signed ts.
              await providers.add(claim, { ageMs: hasAge ? item.ageMs : undefined, elapsedMs, relayed: c.did !== claim.provider });
            }
          }
          // why: a provider identity alone is not a route. Retain the peer
          // that supplied it as a local signaling broker, without trusting it
          // enough to insert the provider into the reachable routing table.
          for (const did of (Array.isArray(resp?.providers) ? resp.providers.slice(0, 64) : [])) {
            if (signal?.aborted || typeof did !== 'string' || did.length > 128 || did === identity.did) continue;
            try {
              if (found.has(did) || found.size < 64) {
                const id = await nodeIdOf(did);
                if (!signal?.aborted && (found.has(did) || found.size < 64)) {
                  const previous = found.get(did);
                  // A provider answering for itself cannot introduce a link
                  // to itself. Preserve the local route used to query it, even
                  // when that query used a temporary carrier that has closed.
                  // No wire-supplied broker is accepted by this lookup.
                  const routes = did === c.did ? [c.hints?.broker, ...(c.brokers ?? [])] : [c.did];
                  const brokers = [...new Set([...(previous?.brokers ?? []), ...routes])]
                    .filter((broker) => typeof broker === 'string' && broker !== did && broker !== identity.did)
                    .slice(0, MAX_PROVIDER_BROKERS);
                  found.set(did, { did, id, hints: { broker: brokers[0] }, brokers });
                }
              }
            } catch { /* malformed identity is not a referral */ }
          }
          for (const n of (Array.isArray(resp?.nodes) ? resp.nodes.slice(0, k) : [])) {
            if (typeof n?.did === 'string' && n.did.length <= 128 && n.did !== identity.did && !known.has(n.did) && known.size < 64) {
              try {
                const id = await nodeIdOf(n.did);
                if (!signal?.aborted && known.size < 64) known.set(n.did, { did: n.did, id, hints: { broker: c.did } });
              }
              catch { /* malformed contact */ }
            }
          }
        }));
      }
      const verified = new Set(providers ? providers.list(key) : []);
      // why: a provider ID without a verified signed claim (for example from
      // an older maker) is an unresolved referral, never proof of absence.
      // An empty DHT reply alone is also not proof of zero because a linked
      // peer may still serve bytes after its claim expires; callers mark
      // absence only after confirming service withdrawal.
      const hasUnresolved = [...found.keys()].some((did) => did !== identity.did && !verified.has(did));
      if (hasUnresolved) onUnresolvedReferral?.();
      return [...found.values()];
  };

  return {
    routingTable: rt,
    handle,
    learn,
    lookup,

    // Store a signed item at the k closest reachable nodes to its derived key
    // (and locally — we may be among the k-closest). Returns { key, stored }.
    /** @param {import('./records.js').Item} item */
    async put(item) {
      const keyBytes = await itemKey(item);
      await store.put(item);
      const { closest } = await lookup(keyBytes);
      const results = await Promise.allSettled(closest.map((c) => rpc(c, { t: 'STORE', item })));
      return { key: toHex(keyBytes), stored: results.filter((r) => r.status === 'fulfilled' && r.value?.ok).length };
    },

    // Get an item by key bytes — local first, then an iterative FIND_VALUE.
    /** @param {Uint8Array} keyBytes */
    async get(keyBytes) {
      const local = store.get(toHex(keyBytes));
      if (local) return local;
      const { value } = await lookup(keyBytes, { wantValue: true });
      return value ?? null;
    },

    // --- provider sets (Plane 2) ---------------------------------------------
    // Announce that WE provide the bytes at `key` (hex H(content_addr)): store
    // locally (we may be among the k-closest) and ADD_PROVIDER to the k closest
    // reachable nodes. `entry` is a self-signed provider record (records.js).
    /**
     * @param {string} key — hex H(content_addr)
     * @param {import('./records.js').ProviderEntry} entry
     * @param {{signal?: AbortSignal}} [opts]
     */
    async announceProvider(key, entry, { signal } = {}) {
      signal?.throwIfAborted();
      if (providers) await providers.add(entry);
      const { closest } = await lookup(fromHex(key), { signal });
      signal?.throwIfAborted();
      const results = await Promise.allSettled(closest.map((c) => rpc(c, { t: 'ADD_PROVIDER', entry }, { signal })));
      return { key, stored: results.filter((r) => r.status === 'fulfilled' && r.value?.ok).length };
    },

    /**
     * Current verified signed provider DIDs held locally for `key`, or null
     * when none are cached (never an empty zero; callers run a fresh check).
     * @param {string} key
     */
    cachedProviders: (key) => providers ? providers.lookup(key) : null,
    /** @param {string} key */
    cachedProviderClaims: (key) => providers ? providers.claims(key) : null,
    /** @param {import('./records.js').ProviderEntry} entry */
    recordLocalProvider: (entry) => providers ? providers.add(entry) : Promise.resolve({ ok: false, reason: 'no-provider-store' }),
    /** @param {string} key @param {string} did @param {{ maxTs?: number, maxSeq?: number }} [opts] */
    forgetProvider: (key, did, opts) => providers ? providers.remove(key, did, opts) : false,
    // Preserve the public DID list while content fetchers retain dial hints.
    /** @param {string} key */
    findProviders: async (key) => (await findProviderContacts(key)).map((contact) => contact.did),
    findProviderContacts,
  };
};
