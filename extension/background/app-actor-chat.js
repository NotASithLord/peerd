// @ts-check
// Trusted App parent -> bound actor. Re-pin the live tab, owner root, and
// current manifest binding; App code never receives browser/provider access.

import { withDeadline } from '../shared/cold-util.js';

const DEFAULT_MESSAGE_CHARS = 12_000;
const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_RECEIPT_TTL_MS = 86_400_000;
const MAX_RECEIPTS = 64;
const MAX_PENDING = 64;
const RECEIPTS_KEY = 'appActorChatReceipts.v1';
const PENDING_KEY = 'appActorChatPending.v1';

/** @param {unknown} value @returns {value is Record<string, any>} */
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** @param {any} reply */
const isFinalReceipt = (reply) => (
  (reply?.ok === true && typeof reply.content === 'string')
  || (reply?.ok === false && reply.outcomeKnown !== false)
);

/** @param {any} entry @param {Set<string>} protectedOpIds @param {string} opId */
const isEvictableReceipt = (entry, protectedOpIds, opId) => (
  !protectedOpIds.has(opId)
  && entry?.state === 'settled'
  && isFinalReceipt(entry.reply)
  && entry.claimed === true
);

/** @param {any} entry @param {boolean} inMemory @param {string} operationId */
const statusFromReceipt = (entry, inMemory, operationId) => {
  if (entry.state === 'pending') {
    return { ok: false, outcomeKnown: false, status: inMemory ? 'pending' : 'unknown', operationId, retryable: false };
  }
  if (entry.state === 'settled' && entry.reply?.ok === true && typeof entry.reply.content === 'string') {
    return { ok: true, outcomeKnown: true, status: 'replied', operationId, content: entry.reply.content };
  }
  if (entry.state === 'settled' && entry.reply && entry.reply.ok === false) {
    const known = entry.reply.outcomeKnown !== false;
    return { ...entry.reply, outcomeKnown: known, status: known ? 'failed' : 'unknown', operationId, retryable: false };
  }
  return { ok: false, outcomeKnown: false, status: 'unknown', operationId, retryable: false };
};

/** @param {any} value */
const snapshotReceipt = (value) => ({
  appId: value.appId,
  ownerClaim: value.ownerClaim,
  ownerRoot: value.ownerRoot ?? null,
  state: value.state,
  reply: value.reply ?? null,
  at: value.at,
  claimed: value.claimed === true,
});

/** @param {any} value */
const snapshotPending = (value) => ({
  tabId: value.tabId,
  appId: value.appId,
  ownerClaim: value.ownerClaim,
  ownerRoot: value.ownerRoot ?? null,
  operationId: value.operationId,
  at: value.at,
});

/** @param {any} deps */
export const makeAppActorChatHandler = ({
  isTrustedSender,
  isVaultLocked = () => false,
  appTabTracker,
  ensureAppActorBinding,
  sessions,
  sessionCache = null,
  messageActor,
  messageChars = DEFAULT_MESSAGE_CHARS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  receiptTtlMs = DEFAULT_RECEIPT_TTL_MS,
  maxReceipts = MAX_RECEIPTS,
  maxPending = MAX_PENDING,
  now = Date.now,
}) => {
  /** @type {Map<string, any>} */ const receipts = new Map();
  /** @type {Map<string, any>} */ const pendingOps = new Map();
  /** @type {Set<string>} */ const dirtyReceipts = new Set();
  /** @type {Map<string, string | null>} */ const dirtyPendingClears = new Map();
  let persistTail = Promise.resolve();
  const hasCache = typeof sessionCache?.sessionGet === 'function' && typeof sessionCache?.sessionSet === 'function';

  /** @param {unknown} at @param {number} clock */
  const isExpired = (at, clock) => typeof at !== 'number' || !Number.isFinite(at)
    || clock - at > receiptTtlMs || at - clock > 300_000;

  /** @param {unknown} value @param {number} clock */
  const validPending = (value, clock) => isPlainObject(value)
    && typeof value.tabId === 'number' && Number.isSafeInteger(value.tabId)
    && typeof value.appId === 'string' && value.appId.length > 0
    && typeof value.ownerClaim === 'string' && value.ownerClaim.length > 0
    && (value.ownerRoot == null || (typeof value.ownerRoot === 'string' && value.ownerRoot.length > 0))
    && typeof value.operationId === 'string' && value.operationId.length > 0 && value.operationId.length <= 128
    && !isExpired(value.at, clock);

  /** @param {unknown} value @param {number} clock */
  const validReceipt = (value, clock) => isPlainObject(value) && !isExpired(value.at, clock);

  /** @template T @param {() => Promise<T>} fn @returns {Promise<T>} */
  const enqueueStore = (fn) => {
    const run = persistTail.then(fn, fn);
    persistTail = run.then(() => {}, () => {});
    return run;
  };

  /** @param {Record<string, any>} mapObj @param {number} targetMax @param {Set<string>} protectedOpIds */
  const evictClaimedReceipts = (mapObj, targetMax, protectedOpIds) => {
    const keys = Object.keys(mapObj);
    if (keys.length <= targetMax) return;
    const evictable = keys
      .filter((k) => isEvictableReceipt(mapObj[k], protectedOpIds, k))
      .sort((a, b) => (mapObj[a].at ?? 0) - (mapObj[b].at ?? 0));
    let remaining = keys.length;
    for (const k of evictable) {
      if (remaining <= targetMax) break;
      delete mapObj[k];
      remaining -= 1;
    }
  };

  /** @param {number} clock */
  const flushDirtyLocked = async (clock) => {
    if (!hasCache) return;
    if (dirtyReceipts.size > 0) {
      const existing = await sessionCache.sessionGet(RECEIPTS_KEY);
      /** @type {Record<string, any>} */ const next = {};
      if (isPlainObject(existing)) {
        for (const [k, v] of Object.entries(existing)) {
          if (validReceipt(v, clock)) next[k] = v;
        }
      }
      for (const opId of dirtyReceipts) {
        const live = receipts.get(opId);
        if (live && !isExpired(live.at, clock)) next[opId] = snapshotReceipt(live);
      }
      await sessionCache.sessionSet(RECEIPTS_KEY, next);
      dirtyReceipts.clear();
    }
    if (dirtyPendingClears.size > 0) {
      const existing = await sessionCache.sessionGet(PENDING_KEY);
      /** @type {Record<string, any>} */ const next = {};
      if (isPlainObject(existing)) {
        for (const [k, v] of Object.entries(existing)) {
          if (validPending(v, clock)) next[k] = v;
        }
      }
      for (const [scopeKey, opId] of dirtyPendingClears) {
        if (next[scopeKey] && (opId === null || next[scopeKey].operationId === opId)) {
          delete next[scopeKey];
        }
      }
      await sessionCache.sessionSet(PENDING_KEY, next);
      for (const [scopeKey, opId] of dirtyPendingClears) {
        const live = pendingOps.get(scopeKey);
        if (live && (opId === null || live.operationId === opId)) pendingOps.delete(scopeKey);
      }
      dirtyPendingClears.clear();
    }
  };

  /** @param {number} clock */
  const loadMergedStateLocked = async (clock) => {
    for (const [k, v] of pendingOps) if (!validPending(v, clock)) pendingOps.delete(k);
    for (const [k, v] of receipts) if (!validReceipt(v, clock)) receipts.delete(k);
    /** @type {Record<string, any>} */ const nextPending = {};
    /** @type {Record<string, any>} */ const nextReceipts = {};
    if (hasCache) {
      await flushDirtyLocked(clock);
      const rawPending = await sessionCache.sessionGet(PENDING_KEY);
      if (isPlainObject(rawPending)) {
        for (const [k, v] of Object.entries(rawPending)) {
          if (validPending(v, clock)) nextPending[k] = v;
        }
      }
      const rawReceipts = await sessionCache.sessionGet(RECEIPTS_KEY);
      if (isPlainObject(rawReceipts)) {
        for (const [k, v] of Object.entries(rawReceipts)) {
          if (validReceipt(v, clock)) nextReceipts[k] = v;
        }
      }
    }
    for (const [k, v] of pendingOps) nextPending[k] = snapshotPending(v);
    for (const [k, v] of receipts) nextReceipts[k] = snapshotReceipt(v);
    return { nextPending, nextReceipts };
  };

  /** @param {{ scopeKey: string, operationId: string, pendingRecord: any, receipt: any }} args */
  const reserveBeforeDispatch = ({ scopeKey, operationId, pendingRecord, receipt }) => enqueueStore(async () => {
    const clock = now();
    let nextPending;
    let nextReceipts;
    try {
      ({ nextPending, nextReceipts } = await loadMergedStateLocked(clock));
    } catch {
      return { ok: false, reason: 'storage-failed' };
    }

    const hasExistingScope = Object.hasOwn(nextPending, scopeKey);
    if (!hasExistingScope && Object.keys(nextPending).length >= maxPending) {
      return { ok: false, reason: 'capacity-full' };
    }

    const protectedOpIds = new Set(Object.values(nextPending).map((p) => p.operationId));
    protectedOpIds.add(operationId);
    const hasExistingReceipt = Object.hasOwn(nextReceipts, operationId);
    if (!hasExistingReceipt) {
      evictClaimedReceipts(nextReceipts, Math.max(0, maxReceipts - 1), protectedOpIds);
      if (Object.keys(nextReceipts).length >= maxReceipts) {
        return { ok: false, reason: 'capacity-full' };
      }
    }

    const prevReceipts = { ...nextReceipts };
    nextReceipts[operationId] = snapshotReceipt(receipt);
    nextPending[scopeKey] = snapshotPending(pendingRecord);

    if (hasCache) {
      try {
        await sessionCache.sessionSet(RECEIPTS_KEY, nextReceipts);
      } catch {
        return { ok: false, reason: 'storage-failed' };
      }
      try {
        await sessionCache.sessionSet(PENDING_KEY, nextPending);
      } catch {
        try { await sessionCache.sessionSet(RECEIPTS_KEY, prevReceipts); } catch { /* best-effort rollback */ }
        return { ok: false, reason: 'storage-failed' };
      }
    }

    for (const k of [...receipts.keys()]) {
      if (!Object.hasOwn(nextReceipts, k)) receipts.delete(k);
    }
    receipts.set(operationId, receipt);
    pendingOps.set(scopeKey, pendingRecord);
    return { ok: true };
  });

  /** @param {string} operationId @param {any} receipt */
  const updateExistingReceipt = (operationId, receipt) => enqueueStore(async () => {
    const clock = now();
    receipts.set(operationId, receipt);
    if (!hasCache) return { ok: true };
    try {
      await flushDirtyLocked(clock);
      const existing = await sessionCache.sessionGet(RECEIPTS_KEY);
      /** @type {Record<string, any>} */ const next = {};
      if (isPlainObject(existing)) {
        for (const [k, v] of Object.entries(existing)) {
          if (validReceipt(v, clock)) next[k] = v;
        }
      }
      if (!isExpired(receipt.at, clock)) next[operationId] = snapshotReceipt(receipt);
      await sessionCache.sessionSet(RECEIPTS_KEY, next);
      dirtyReceipts.delete(operationId);
      return { ok: true };
    } catch {
      dirtyReceipts.add(operationId);
      return { ok: false, reason: 'storage-failed' };
    }
  });

  /** @param {string} operationId @param {any} receipt */
  const recordPreDispatchFailedReceipt = (operationId, receipt) => enqueueStore(async () => {
    const clock = now();
    const claimedReceipt = { ...receipt, claimed: true };
    try {
      const { nextPending, nextReceipts } = await loadMergedStateLocked(clock);
      const protectedOpIds = new Set(Object.values(nextPending).map((p) => p.operationId));
      if (!Object.hasOwn(nextReceipts, operationId)) {
        evictClaimedReceipts(nextReceipts, Math.max(0, maxReceipts - 1), protectedOpIds);
        if (Object.keys(nextReceipts).length >= maxReceipts) return;
      }
      nextReceipts[operationId] = snapshotReceipt(claimedReceipt);
      if (hasCache) await sessionCache.sessionSet(RECEIPTS_KEY, nextReceipts);
      for (const k of [...receipts.keys()]) {
        if (!Object.hasOwn(nextReceipts, k)) receipts.delete(k);
      }
      receipts.set(operationId, claimedReceipt);
    } catch { /* pre-dispatch refusal already returns outcomeKnown: true */ }
  });

  /** @param {string} scopeKey @param {string | null} operationId @param {boolean} [markReceiptClaimed] */
  const clearPendingAndClaim = (scopeKey, operationId, markReceiptClaimed = true) => enqueueStore(async () => {
    const clock = now();
    if (!hasCache) {
      if (markReceiptClaimed && operationId) {
        const liveReceipt = receipts.get(operationId);
        if (liveReceipt) liveReceipt.claimed = true;
      }
      const livePending = pendingOps.get(scopeKey);
      if (livePending && (operationId === null || livePending.operationId === operationId)) {
        pendingOps.delete(scopeKey);
      }
      return { ok: true };
    }
    try {
      await flushDirtyLocked(clock);
      if (markReceiptClaimed && operationId) {
        const rawReceipts = await sessionCache.sessionGet(RECEIPTS_KEY);
        /** @type {Record<string, any>} */ const nextReceipts = {};
        if (isPlainObject(rawReceipts)) {
          for (const [k, v] of Object.entries(rawReceipts)) {
            if (validReceipt(v, clock)) nextReceipts[k] = v;
          }
        }
        const liveReceipt = receipts.get(operationId);
        const target = liveReceipt && !isExpired(liveReceipt.at, clock)
          ? snapshotReceipt(liveReceipt)
          : nextReceipts[operationId];
        if (target && !isExpired(target.at, clock)) {
          target.claimed = true;
          nextReceipts[operationId] = target;
          await sessionCache.sessionSet(RECEIPTS_KEY, nextReceipts);
          if (liveReceipt) liveReceipt.claimed = true;
          dirtyReceipts.delete(operationId);
        }
      }
      const rawPending = await sessionCache.sessionGet(PENDING_KEY);
      /** @type {Record<string, any>} */ const nextPending = {};
      let pruned = false;
      if (isPlainObject(rawPending)) {
        for (const [k, v] of Object.entries(rawPending)) {
          if (validPending(v, clock)) nextPending[k] = v; else pruned = true;
        }
      }
      let removed = false;
      if (nextPending[scopeKey] && (operationId === null || nextPending[scopeKey].operationId === operationId)) {
        delete nextPending[scopeKey];
        removed = true;
      }
      if (removed || pruned) await sessionCache.sessionSet(PENDING_KEY, nextPending);
      const livePending = pendingOps.get(scopeKey);
      if (livePending && (operationId === null || livePending.operationId === operationId)) {
        pendingOps.delete(scopeKey);
      }
      dirtyPendingClears.delete(scopeKey);
      return { ok: true };
    } catch {
      if (markReceiptClaimed && operationId) {
        const liveReceipt = receipts.get(operationId);
        if (liveReceipt) {
          liveReceipt.claimed = true;
          dirtyReceipts.add(operationId);
        }
      }
      dirtyPendingClears.set(scopeKey, operationId);
      return { ok: false, reason: 'storage-failed' };
    }
  });

  /** @param {string} storeKey @param {string} key */
  const readStored = (storeKey, key) => enqueueStore(async () => {
    if (!hasCache) return { ok: true, value: null };
    try {
      await flushDirtyLocked(now());
      const stored = await sessionCache.sessionGet(storeKey);
      return {
        ok: true,
        value: isPlainObject(stored) && isPlainObject(stored[key]) ? stored[key] : null,
      };
    } catch {
      return { ok: false, value: null };
    }
  });

  /** @param {any} entry @param {string} appId @param {string} ownerClaim @param {string} ownerRoot */
  const matchesOwner = (entry, appId, ownerClaim, ownerRoot) => entry.appId === appId
    && entry.ownerClaim === ownerClaim && (entry.ownerRoot == null || entry.ownerRoot === ownerRoot);

  return async (/** @type {any} */ msg, /** @type {any} */ sender) => {
    if (msg?.type !== 'app/actor-chat') return false;
    if (!isTrustedSender(sender)) return { ok: false, error: 'app_actor_chat_unauthorized' };

    const tabId = sender?.tab?.id;
    const tabUrl = sender?.tab?.url;
    const appId = typeof msg.appId === 'string' ? msg.appId : '';
    if (!appId || appId !== appTabTracker.parseIdFromUrl(tabUrl)
        || typeof tabId !== 'number' || !Number.isSafeInteger(tabId)
        || appTabTracker.getTabId(appId) !== tabId) {
      return { ok: false, error: 'app_actor_chat_tab_mismatch' };
    }
    const ownerClaim = appTabTracker.parseOwnerFromUrl(tabUrl);
    if (!ownerClaim) return { ok: false, error: 'app_actor_chat_owner_missing' };
    if (isVaultLocked()) return { ok: false, error: 'vault-locked', outcomeKnown: true };

    const operationId = typeof msg.operationId === 'string' && msg.operationId.length > 0 && msg.operationId.length <= 128
      ? msg.operationId : null;
    const prompt = typeof msg.message === 'string' ? msg.message.trim() : '';
    const scopeKey = JSON.stringify([tabId, appId, ownerClaim]);

    if (msg.checkOnly === true) {
      let ownerRoot;
      try {
        const actorSessionId = await ensureAppActorBinding(appId, ownerClaim);
        if (!actorSessionId) return { ok: false, outcomeKnown: false, status: 'unknown', retryable: false };
        ownerRoot = (await sessions.get(actorSessionId))?.parentSessionId;
        if (typeof ownerRoot !== 'string' || appTabTracker.getOwnedTabId(appId, ownerRoot) !== tabId) {
          return { ok: false, error: 'app_actor_chat_owner_mismatch' };
        }
      } catch {
        return { ok: false, outcomeKnown: false, status: 'unknown', retryable: false };
      }

      const clock = now();
      if (hasCache && (dirtyReceipts.size > 0 || dirtyPendingClears.size > 0)) {
        await enqueueStore(() => flushDirtyLocked(clock)).catch(() => {});
      }
      if (msg.recoverPending === true) {
        let pending = pendingOps.get(scopeKey);
        if (pending && isExpired(pending.at, clock)) {
          pendingOps.delete(scopeKey);
          void clearPendingAndClaim(scopeKey, pending.operationId, false);
          pending = null;
        }
        if (!pending) {
          const storedRes = await readStored(PENDING_KEY, scopeKey);
          if (!storedRes.ok) {
            return {
              ok: false, outcomeKnown: false, status: 'unknown',
              error: 'app_actor_chat_storage_unavailable', retryable: true,
            };
          }
          const stored = storedRes.value;
          if (stored && !validPending(stored, clock)) {
            void clearPendingAndClaim(scopeKey, typeof stored.operationId === 'string' ? stored.operationId : null, false);
          } else if (stored) pending = stored;
        }
        if (!pending || pending.tabId !== tabId || !matchesOwner(pending, appId, ownerClaim, ownerRoot)) {
          return { ok: true, status: 'idle', operationId: null };
        }
        const opId = pending.operationId;
        const live = receipts.get(opId);
        if (live && isExpired(live.at, clock)) receipts.delete(opId);
        else if (live && matchesOwner(live, appId, ownerClaim, ownerRoot)) {
          const status = live.state === 'pending' || (live.state === 'settled' && isFinalReceipt(live.reply))
            ? 'pending' : 'unknown';
          return { ok: false, outcomeKnown: false, status, operationId: opId, retryable: false };
        }
        const storedReceiptRes = await readStored(RECEIPTS_KEY, opId);
        const storedReceipt = storedReceiptRes.ok ? storedReceiptRes.value : null;
        const status = storedReceipt && !isExpired(storedReceipt.at, clock)
          && matchesOwner(storedReceipt, appId, ownerClaim, ownerRoot)
          && storedReceipt.state === 'settled' && isFinalReceipt(storedReceipt.reply)
          ? 'pending' : 'unknown';
        return { ok: false, outcomeKnown: false, status, operationId: opId, retryable: false };
      }

      if (msg.ackPending === true) {
        if (!operationId) return { ok: false, outcomeKnown: false, status: 'unknown', retryable: false };
        let entry = receipts.get(operationId);
        if (entry && isExpired(entry.at, clock)) { receipts.delete(operationId); entry = null; }
        if (!entry) {
          const persistedRes = await readStored(RECEIPTS_KEY, operationId);
          if (!persistedRes.ok) {
            return {
              ok: false, outcomeKnown: false, status: 'unknown', operationId,
              error: 'app_actor_chat_storage_unavailable', retryable: true,
            };
          }
          if (persistedRes.value && !isExpired(persistedRes.value.at, clock)) {
            entry = persistedRes.value;
          }
        }
        if (entry && matchesOwner(entry, appId, ownerClaim, ownerRoot)) {
          if (entry.state !== 'settled' || !isFinalReceipt(entry.reply)) {
            return {
              ok: false, outcomeKnown: false,
              status: entry.state === 'pending' ? 'pending' : 'unknown',
              operationId, retryable: false,
            };
          }
          const cleared = await clearPendingAndClaim(scopeKey, operationId, true);
          if (!cleared.ok) {
            return {
              ok: false, outcomeKnown: false, status: 'unknown', operationId,
              error: 'app_actor_chat_storage_unavailable', retryable: true,
            };
          }
          return { ok: true, status: 'acknowledged', operationId };
        }
        // No receipt found (for example an already-cleared or pre-dispatch failure):
        // never clear a live pending record that still points to this operationId.
        const livePending = pendingOps.get(scopeKey);
        if (livePending && !isExpired(livePending.at, clock) && livePending.operationId === operationId) {
          return { ok: false, outcomeKnown: false, status: 'unknown', operationId, retryable: false };
        }
        const storedPendingRes = await readStored(PENDING_KEY, scopeKey);
        if (!storedPendingRes.ok) {
          return {
            ok: false, outcomeKnown: false, status: 'unknown', operationId,
            error: 'app_actor_chat_storage_unavailable', retryable: true,
          };
        }
        if (storedPendingRes.value && validPending(storedPendingRes.value, clock)
            && storedPendingRes.value.operationId === operationId) {
          return { ok: false, outcomeKnown: false, status: 'unknown', operationId, retryable: false };
        }
        return { ok: true, status: 'acknowledged', operationId };
      }

      if (!operationId) return { ok: false, outcomeKnown: false, status: 'unknown', retryable: false };
      const inMemory = receipts.get(operationId);
      if (inMemory && isExpired(inMemory.at, clock)) receipts.delete(operationId);
      else if (inMemory && matchesOwner(inMemory, appId, ownerClaim, ownerRoot)) {
        return statusFromReceipt(inMemory, true, operationId);
      }
      const persistedRes = await readStored(RECEIPTS_KEY, operationId);
      if (!persistedRes.ok) {
        return {
          ok: false, outcomeKnown: false, status: 'unknown', operationId,
          error: 'app_actor_chat_storage_unavailable', retryable: true,
        };
      }
      const persisted = persistedRes.value;
      if (persisted && !isExpired(persisted.at, clock) && matchesOwner(persisted, appId, ownerClaim, ownerRoot)) {
        return statusFromReceipt(persisted, false, operationId);
      }
      return { ok: false, outcomeKnown: false, status: 'unknown', operationId, retryable: false };
    }

    if (!prompt) return { ok: false, error: 'app_actor_chat_message_required' };
    if (prompt.length > messageChars) return { ok: false, error: 'app_actor_chat_message_too_large' };

    const controller = new AbortController();
    let deliveryStarted = false;
    /** @type {any} */ let receipt = null;
    try {
      const result = await withDeadline(async () => {
        const actorSessionId = await ensureAppActorBinding(appId, ownerClaim);
        controller.signal.throwIfAborted();
        if (!actorSessionId) {
          if (operationId) {
            await recordPreDispatchFailedReceipt(operationId, {
              appId, ownerClaim, ownerRoot: null, state: 'settled',
              reply: { ok: false, error: 'app_actor_chat_actor_unavailable', outcomeKnown: true },
              at: now(), claimed: true,
            });
          }
          return { ok: false, error: 'app_actor_chat_actor_unavailable', outcomeKnown: true };
        }
        const ownerRoot = (await sessions.get(actorSessionId))?.parentSessionId;
        controller.signal.throwIfAborted();
        if (typeof ownerRoot !== 'string' || appTabTracker.getOwnedTabId(appId, ownerRoot) !== tabId) {
          return { ok: false, error: 'app_actor_chat_owner_mismatch', outcomeKnown: true };
        }
        if (isVaultLocked()) return { ok: false, error: 'vault-locked', outcomeKnown: true };

        if (operationId) {
          const startedAt = now();
          const candidateReceipt = {
            appId, ownerClaim, ownerRoot,
            state: 'pending', reply: /** @type {any} */ (null),
            at: startedAt, claimed: false,
          };
          const pendingRecord = {
            tabId, appId, ownerClaim, ownerRoot, operationId, at: startedAt,
          };
          const reserved = await reserveBeforeDispatch({
            scopeKey, operationId, pendingRecord, receipt: candidateReceipt,
          });
          if (!reserved.ok) {
            if (reserved.reason === 'capacity-full') {
              return { ok: false, error: 'app_actor_chat_pending_limit', outcomeKnown: true };
            }
            return {
              ok: false, outcomeKnown: false, status: 'unknown',
              error: 'app_actor_chat_storage_unavailable', retryable: true,
            };
          }
          if (controller.signal.aborted) {
            void clearPendingAndClaim(scopeKey, operationId, true);
            controller.signal.throwIfAborted();
          }
          receipt = candidateReceipt;
        }

        deliveryStarted = true;
        const delivery = Promise.resolve(messageActor({
          to: appId, message: prompt, senderSessionId: ownerRoot, inbound: false,
          awaitReply: true, bareReply: true, trustedAppTab: true, via: 'app-native',
          awaitSignal: controller.signal,
        }));
        if (operationId && receipt) {
          void delivery.then(
            (settled) => {
              receipt.state = 'settled'; receipt.reply = settled; receipt.at = now();
              if (isFinalReceipt(settled) && appTabTracker.getTabId(appId) !== tabId) {
                receipt.claimed = true;
                void clearPendingAndClaim(scopeKey, operationId, true);
              } else {
                void updateExistingReceipt(operationId, receipt);
              }
            },
            () => {
              receipt.state = 'unknown'; receipt.reply = null; receipt.at = now();
              void updateExistingReceipt(operationId, receipt);
            },
          );
        }
        return delivery;
      }, timeoutMs, () => controller.abort());
      if (deliveryStarted && operationId && receipt) {
        if (receipt.state === 'pending') {
          receipt.state = 'settled'; receipt.reply = result; receipt.at = now();
        }
        if (isFinalReceipt(result) && appTabTracker.getTabId(appId) !== tabId) {
          receipt.claimed = true;
          await clearPendingAndClaim(scopeKey, operationId, true);
        } else {
          await updateExistingReceipt(operationId, receipt);
        }
      }
      return result;
    } catch {
      if (controller.signal.aborted) {
        if (operationId && receipt && !deliveryStarted && receipt.state === 'pending') {
          receipt.state = 'unknown'; receipt.at = now();
          void updateExistingReceipt(operationId, receipt);
        }
        return { ok: false, error: 'app_actor_chat_outcome_unconfirmed', code: 'app-actor-chat-timeout', outcomeKnown: false, outcomeKind: 'unknown', retryable: false };
      }
      if (deliveryStarted) {
        if (operationId && receipt && receipt.state === 'pending') {
          receipt.state = 'unknown'; receipt.reply = null; receipt.at = now();
          await updateExistingReceipt(operationId, receipt);
        }
        return { ok: false, error: 'app_actor_chat_outcome_unconfirmed', outcomeKnown: false, outcomeKind: 'unknown', retryable: false };
      }
      if (operationId) {
        await recordPreDispatchFailedReceipt(operationId, {
          appId, ownerClaim, ownerRoot: null, state: 'settled',
          reply: { ok: false, error: 'app_actor_chat_actor_unavailable', outcomeKnown: true },
          at: now(), claimed: true,
        });
      }
      return { ok: false, error: 'app_actor_chat_actor_unavailable', outcomeKnown: true };
    }
  };
};
