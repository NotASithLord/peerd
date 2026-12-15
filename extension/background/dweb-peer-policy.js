// @ts-check
import { withDeadline } from '/shared/cold-util.js';
import { MAX_USER_BANS, policyDid, peerPolicySnapshot } from '/shared/peer-policy.js';

export const USER_PEER_POLICY_KEY = 'dweb.userPeerPolicy';
export const A2A_APPROVED_DIDS_KEY = 'a2aApprovedDids';
export const A2A_PENDING_REVOCATIONS_KEY = 'a2aPendingRevocations';
/** @type {WeakMap<object,ReturnType<typeof createUserPeerPolicy>>} */
const owners = new WeakMap();
/** @param {{get:(key:string)=>Promise<any>,set:(key:string,value:any)=>Promise<any>}} kv */
export const userPeerPolicy = (kv) => {
  let owner = owners.get(kv);
  if (!owner) { owner = createUserPeerPolicy(kv); owners.set(kv, owner); }
  return owner;
};
/** @param {{get:(key:string)=>Promise<any>,set:(key:string,value:any)=>Promise<any>}} kv */
export const createUserPeerPolicy = (kv) => {
  let tail = Promise.resolve();
  let queued = 0;
  // why: storage admission must remain bounded even if its backing transaction
  // stalls. Saturation is local overload, never a reason to evict an existing ban.
  /** @template T @param {()=>Promise<T>} action */
  const ordered = (action) => {
    if (queued >= 32) return Promise.reject(new Error('peer-policy-busy'));
    queued++;
    const result = tail.then(action);
    const settled = () => { queued--; };
    tail = result.then(settled, settled);
    return result;
  };
  const read = async () => {
    const value = await kv.get(USER_PEER_POLICY_KEY);
    return peerPolicySnapshot(value ?? { v: 1, revision: 0, blocked: [] });
  };
  return {
    snapshot: () => ordered(read),
    /** @template T @param {string} did @param {()=>Promise<T>} operation */
    withPublisher: (did, operation) => ordered(async () => {
      policyDid(did);
      if ((await read()).blocked.includes(did)) throw new Error('publisher-user-blocked');
      return operation();
    }),
    /**
     * `enforce` learns whether this call wrote the policy: a block of a maker
     * already blocked, or an unblock of one who is not, writes nothing.
     * @param {string} did @param {boolean} blocked @param {(policy:any, changed:boolean)=>Promise<any>} [enforce] @param {()=>boolean} [current]
     */
    set: (did, blocked, enforce = async policy => policy, current = () => true) => ordered(async () => {
      if (!current()) throw new Error('peer-policy-authority-retired');
      policyDid(did);
      if (typeof blocked !== 'boolean') throw new Error('invalid-peer-policy-mutation');
      const old = await read();
      if (!current()) throw new Error('peer-policy-authority-retired');
      const entries = new Set(old.blocked);
      if (entries.has(did) === blocked) return enforce(old, false);
      if (blocked && entries.size >= MAX_USER_BANS) throw new Error('peer-policy-full');
      if (old.revision === Number.MAX_SAFE_INTEGER) throw new Error('peer-policy-revision-exhausted');
      if (blocked) entries.add(did); else entries.delete(did);
      const next = { v: /** @type {const} */ (1), revision: old.revision + 1, blocked: [...entries].sort() };
      await kv.set(USER_PEER_POLICY_KEY, next);
      return enforce(next, true);
    }),
  };
};

const recordPendingA2aRevocation = async (/** @type {any} */ sessionCache, /** @type {string} */ did) => {
  if (!sessionCache?.sessionGet || !sessionCache?.sessionSet) return false;
  const approved = await sessionCache.sessionGet(A2A_APPROVED_DIDS_KEY);
  if (Array.isArray(approved) && approved.includes(did)) {
    await sessionCache.sessionSet(
      A2A_APPROVED_DIDS_KEY,
      approved.filter((/** @type {unknown} */ entry) => typeof entry === 'string' && entry !== did),
    );
  }
  const pending = await sessionCache.sessionGet(A2A_PENDING_REVOCATIONS_KEY);
  const next = new Set(Array.isArray(pending) ? pending.filter((/** @type {unknown} */ entry) => typeof entry === 'string') : []);
  next.add(did);
  await sessionCache.sessionSet(A2A_PENDING_REVOCATIONS_KEY, [...next]);
  return true;
};

const clearPendingA2aRevocation = async (/** @type {any} */ sessionCache, /** @type {string} */ did) => {
  if (!sessionCache?.sessionGet || !sessionCache?.sessionSet) return;
  const pending = await sessionCache.sessionGet(A2A_PENDING_REVOCATIONS_KEY);
  if (!Array.isArray(pending) || !pending.includes(did)) return;
  await sessionCache.sessionSet(
    A2A_PENDING_REVOCATIONS_KEY,
    pending.filter((/** @type {unknown} */ entry) => typeof entry === 'string' && entry !== did),
  );
};

/** @param {Record<string,any>} deps @param {{did:string,block?:boolean}} args */
export const setUserPeerBlocked = async (deps, { did, block = true }) => {
  const current = () => deps.current?.() !== false;
  try {
    return await userPeerPolicy(deps.kv).set(did, block, async (policy, changed) => {
      // why `changed`: a caller that logs the decision must not log a no-op.
      const receipt = { durable: true, revision: policy.revision, changed };
      try {
        if (!current()) throw new Error('peer-policy-authority-retired');
        if (block) {
          let pendingPersisted = false;
          try { pendingPersisted = await recordPendingA2aRevocation(deps.sessionCache, did); }
          catch { pendingPersisted = false; }
          let liveRevoked = false;
          if (typeof deps.revokePeer === 'function') {
            try {
              await deps.revokePeer(did);
              liveRevoked = true;
              await clearPendingA2aRevocation(deps.sessionCache, did).catch(() => {});
            } catch { /* pending revocation stays recorded until agent resumes */ }
          }
          if (!liveRevoked && !pendingPersisted) {
            return { ...receipt, ok: false, error: 'peer-policy-revocation-unconfirmed', outcomeKnown: false };
          }
        }
        // why: an absent physical host needs no message and must not be created.
        // A subsequent startup hydrates the committed policy before joining.
        const contexts = await deps.browser.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
        if (Array.isArray(contexts) && contexts.length === 0) return { ...receipt, ok: true, inactive: true };
        const result = await withDeadline(() => deps.browser.runtime.sendMessage({ type: 'dweb/base-host/peer-policy', policy }),
          5_000, () => new Error('peer-policy-enforcement-timeout'));
        if (result?.ok && result.revision === policy.revision) return { ...receipt, ok: true };
      } catch { /* durable storage and live enforcement have separate receipts */ }
      return { ...receipt, ok: false, error: 'peer-policy-enforcement-unconfirmed', outcomeKnown: false };
    }, current);
  } catch (error) { return { ok: false, error: String(error), outcomeKnown: false }; }
};

// why: every settings entry point shares the same live receipt. Notifications
// contain no value and never acquire a host; the receiver reads current custody.
/** @param {{browser:any,settingsStore:{get:()=>Record<string,any>}}} deps
 * @param {()=>boolean} [current] */
export const refreshDiscoverySetting = async ({ browser, settingsStore }, current = () => true) => {
  let expired = false;
  const result = await withDeadline(async () => {
    if (!current()) throw new Error('discovery-authority-retired');
    const settings = settingsStore.get();
    const enabled = settings.dwebDiscoveryEnabled === true;
    const contexts = await browser.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (expired || !current()) throw new Error('discovery-authority-retired');
    if (contexts.length === 0) return { ok: true, inactive: true, enabled };
    // Master OFF may have persisted before a failed physical teardown.
    if (settings.dwebEnabled !== true) throw new Error('discovery-enforcement-unconfirmed');
    return browser.runtime.sendMessage({ type: 'dweb/base-host/set-discovery' });
  }, 5_000, () => { expired = true; return new Error('discovery-enforcement-timeout'); });
  if (!current() || !result?.ok || result.enabled !== (settingsStore.get().dwebDiscoveryEnabled === true)) {
    throw new Error('discovery-enforcement-unconfirmed');
  }
  return result;
};
