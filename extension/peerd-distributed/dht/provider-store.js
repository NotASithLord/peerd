// @ts-check
// peerd-distributed/dht/provider-store.js — the content provider set.
//
// What a node holds of "who serves what": for each content key (H(content_addr))
// a set of self-signed provider claims, each with its own TTL. This is the
// directory half of Plane 2 (PROPAGATION.md) — the DHT stores WHO has the bytes,
// never the bytes (the liability firewall, THREAT-MODEL §2). A provider re-PUTs
// periodically (BEP-44 self-healing); a provider that leaves stops re-PUTting and
// ages out — popularity = availability, enforced at the directory.
//
// Self-certifying: every entry is signed by its own provider, so a holder serves
// the set but can never fabricate a membership. IO is injected (omit for memory).

import { verifyProvider } from './records.js';

export const PROVIDER_TTL_MS = 60 * 60 * 1000; // 1h, then re-PUT
const MAX_KEYS = 4096;       // content keys one node will index
const MAX_PER_KEY = 64;      // providers tracked per key (the swarm only needs a few)

/**
 * @param {{ now?: () => number, ttl?: number, maxKeys?: number, maxPerKey?: number }} [opts]
 */
export const createProviderStore = ({
  now = Date.now, ttl = PROVIDER_TTL_MS, maxKeys = MAX_KEYS, maxPerKey = MAX_PER_KEY,
} = {}) => {
  /** @typedef {Map<string, { ts: number, addedAt: number, seq: number, entry: import('./records.js').ProviderEntry }>} ProviderBucket */
  /** @type {Map<string, ProviderBucket>} */
  const byKey = new Map(); // key -> Map<providerDid, { ts, addedAt, seq, entry }>
  let nextSeq = 0;

  /** @param {ProviderBucket} bucket @param {number} [t] */
  const live = (bucket, t = now()) => {
    for (const [did, v] of bucket) {
      if (t - v.addedAt >= ttl) bucket.delete(did);
    }
    return bucket;
  };

  /**
   * Cached verified provider DIDs for a content key, or null when no live
   * signed claim is held. Under the supplier count rule, an empty cache
   * always means unknown (null) and never zero, triggering a fresh check.
   * @param {string} key
   * @returns {string[] | null}
   */
  const lookup = (key) => {
    const bucket = byKey.get(key);
    if (!bucket) return null;
    live(bucket);
    if (bucket.size === 0) { byKey.delete(key); return null; }
    return [...bucket.keys()];
  };

  return {
    /**
     * Apply an ADD_PROVIDER. Verifies the self-signature; TTL + caps enforced.
     * @param {unknown} entry - a wire-decoded provider claim (verified below)
     * @param {{ ageMs?: number, elapsedMs?: number }} [opts]
     */
    async add(entry, { ageMs = 0, elapsedMs = 0 } = {}) {
      const receivedAt = now();
      // why narrow after the await: an async type predicate doesn't flow
      // through `await`, but verifyProvider has now confirmed the shape.
      if (!(await verifyProvider(entry))) return { ok: false, reason: 'bad-signature' };
      const claim = /** @type {import('./records.js').ProviderEntry} */ (entry);
      if (typeof ageMs !== 'number' || !Number.isFinite(ageMs) || typeof elapsedMs !== 'number' || !Number.isFinite(elapsedMs)) {
        return { ok: false, reason: 'expired' };
      }
      const verifiedAt = now();
      const verifyElapsed = Math.max(0, verifiedAt - receivedAt);
      const age = Math.max(0, ageMs) + Math.max(0, elapsedMs) + verifyElapsed;
      if (age >= ttl) return { ok: false, reason: 'expired' };
      let bucket = byKey.get(claim.key);
      if (!bucket) {
        if (byKey.size >= maxKeys) return { ok: false, reason: 'full' };
        bucket = new Map();
        byKey.set(claim.key, bucket);
      }
      live(bucket, verifiedAt);
      const existing = bucket.get(claim.provider);
      // why: forwarding an already-held claim from GET_PROVIDERS must never
      // extend its TTL past the original lease.
      if (existing && claim.ts <= existing.ts) {
        return { ok: true };
      }
      if (!existing && bucket.size >= maxPerKey) {
        // Evict the oldest to make room - a busy key keeps its freshest providers.
        /** @type {[string, { ts: number, addedAt: number, seq: number, entry: import('./records.js').ProviderEntry }] | null} */
        let oldest = null;
        for (const [did, v] of bucket) if (!oldest || v.addedAt < oldest[1].addedAt) oldest = [did, v];
        if (oldest) bucket.delete(oldest[0]);
      }
      bucket.set(claim.provider, { ts: claim.ts, addedAt: verifiedAt - age, seq: ++nextSeq, entry: claim });
      return { ok: true };
    },

    /**
     * Drop one provider claim (for example after a local unshare or confirmed absence).
     * When `maxTs` or `maxSeq` is provided, a newer signed claim is never deleted.
     * @param {string} key
     * @param {string} provider
     * @param {{ maxTs?: number, maxSeq?: number }} [opts]
     */
    remove(key, provider, opts = {}) {
      const bucket = byKey.get(key);
      if (!bucket) return false;
      const existing = bucket.get(provider);
      if (!existing) return false;
      if (opts.maxTs !== undefined && existing.ts > opts.maxTs) return false;
      if (opts.maxSeq !== undefined && existing.seq > opts.maxSeq) return false;
      const removed = bucket.delete(provider);
      live(bucket);
      if (bucket.size === 0) byKey.delete(key);
      return removed;
    },

    lookup,

    /**
     * Current live claim timestamps and sequence numbers for a content key, or
     * null when no live signed claim is held.
     * @param {string} key
     * @returns {Map<string, { ts: number, seq: number }> | null}
     */
    claims(key) {
      const bucket = byKey.get(key);
      if (!bucket) return null;
      live(bucket);
      if (bucket.size === 0) { byKey.delete(key); return null; }
      return new Map([...bucket.entries()].map(([did, v]) => [did, { ts: v.ts, seq: v.seq }]));
    },

    /**
     * Signed live provider claims for a content key, with local age so relayed
     * claims never extend an expiring lease.
     * @param {string} key
     * @returns {Array<{ entry: import('./records.js').ProviderEntry, ageMs: number }>}
     */
    entries(key) {
      const bucket = byKey.get(key);
      if (!bucket) return [];
      live(bucket);
      if (bucket.size === 0) { byKey.delete(key); return []; }
      const t = now();
      return [...bucket.values()].map((v) => ({ entry: v.entry, ageMs: Math.max(0, t - v.addedAt) }));
    },

    /**
     * Live provider dids for a content key (expired entries dropped).
     * @param {string} key
     */
    list(key) {
      return lookup(key) ?? [];
    },

    sweep() {
      for (const [key, bucket] of byKey) { live(bucket); if (bucket.size === 0) byKey.delete(key); }
    },
    size: () => byKey.size,
  };
};
