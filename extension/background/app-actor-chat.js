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

/** @param {string} [operationId] @param {string} [status] */
const unknownReply = (operationId, status = 'unknown') => ({
  ok: false, outcomeKnown: false, status,
  ...(operationId ? { operationId } : {}),
  retryable: false,
});

/** @param {string} [operationId] */
const storageUnavailableReply = (operationId) => ({
  ...unknownReply(operationId),
  error: 'app_actor_chat_storage_unavailable', retryable: true,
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
  /** @type {Map<string, Set<Promise<void>>>} */ const inflightSaves = new Map();
  let receiptWriteFailed = false;
  let pendingWriteFailed = false;
  let persistTail = Promise.resolve();
  const hasCache = typeof sessionCache?.sessionGet === 'function' && typeof sessionCache?.sessionSet === 'function';

  /** @template T @param {string} scopeKey @param {() => Promise<T>} fn @returns {Promise<T>} */
  const trackInflightSave = (scopeKey, fn) => {
    let set = inflightSaves.get(scopeKey);
    if (!set) { set = new Set(); inflightSaves.set(scopeKey, set); }
    const run = fn();
    const tracked = run.then(() => {}, () => {});
    set.add(tracked);
    tracked.finally(() => {
      const current = inflightSaves.get(scopeKey);
      if (!current) return;
      current.delete(tracked);
      if (current.size === 0) inflightSaves.delete(scopeKey);
    });
    return run;
  };

  /** @param {string} scopeKey */
  const waitForInflightSaves = async (scopeKey) => {
    while (true) {
      const active = inflightSaves.get(scopeKey);
      if (!active || active.size === 0) return;
      await Promise.all([...active]);
    }
  };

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

  /** @param {string} key @param {Record<string, any>} data */
  const writeStore = async (key, data) => {
    try {
      await sessionCache.sessionSet(key, data);
      if (key === RECEIPTS_KEY) receiptWriteFailed = false;
      else pendingWriteFailed = false;
    } catch (err) {
      if (key === RECEIPTS_KEY) receiptWriteFailed = true;
      else pendingWriteFailed = true;
      throw err;
    }
  };

  /** @param {string} key @param {(value: unknown, clock: number) => boolean} isValid @param {number} clock */
  const readValidMap = async (key, isValid, clock) => {
    const raw = await sessionCache.sessionGet(key);
    /** @type {Record<string, any>} */ const map = {};
    let pruned = false;
    if (isPlainObject(raw)) {
      for (const [k, v] of Object.entries(raw)) {
        if (isValid(v, clock)) map[k] = v; else pruned = true;
      }
    }
    return { map, pruned };
  };

  /** @param {Record<string, any>} kept */
  const pruneInMemoryReceipts = (kept) => {
    for (const k of [...receipts.keys()]) {
      if (!Object.hasOwn(kept, k)) receipts.delete(k);
    }
  };

  /** @param {string} operationId @param {any} receipt @param {any} failureReply @param {number} clock */
  const markSettledFailure = (operationId, receipt, failureReply, clock) => {
    receipt.state = 'settled';
    receipt.reply = failureReply;
    receipt.at = clock;
    receipt.claimed = true;
    receipts.set(operationId, receipt);
  };

  /** @param {number} clock */
  const flushDirtyLocked = async (clock) => {
    if (!hasCache) return;
    if (dirtyReceipts.size > 0) {
      const { map: next } = await readValidMap(RECEIPTS_KEY, validReceipt, clock);
      for (const opId of dirtyReceipts) {
        const live = receipts.get(opId);
        if (live && !isExpired(live.at, clock)) next[opId] = snapshotReceipt(live);
      }
      let evictedInFlush = false;
      if (Object.keys(next).length > maxReceipts) {
        const { map: rawPending } = await readValidMap(PENDING_KEY, validPending, clock);
        const protectedOpIds = new Set();
        for (const [scopeKey, v] of Object.entries(rawPending)) {
          const clearOp = dirtyPendingClears.get(scopeKey);
          const cleared = dirtyPendingClears.has(scopeKey) && (clearOp === null || clearOp === v.operationId);
          if (!cleared) protectedOpIds.add(v.operationId);
        }
        for (const v of pendingOps.values()) {
          if (validPending(v, clock)) protectedOpIds.add(v.operationId);
        }
        evictClaimedReceipts(next, maxReceipts, protectedOpIds);
        evictedInFlush = true;
      }
      await writeStore(RECEIPTS_KEY, next);
      if (evictedInFlush) pruneInMemoryReceipts(next);
      dirtyReceipts.clear();
    }
    if (dirtyPendingClears.size > 0) {
      const { map: next } = await readValidMap(PENDING_KEY, validPending, clock);
      for (const [scopeKey, opId] of dirtyPendingClears) {
        if (next[scopeKey] && (opId === null || next[scopeKey].operationId === opId)) {
          delete next[scopeKey];
        }
      }
      await writeStore(PENDING_KEY, next);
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
    /** @type {Record<string, any>} */ let nextPending = {};
    /** @type {Record<string, any>} */ let nextReceipts = {};
    if (hasCache) {
      await flushDirtyLocked(clock);
      nextPending = (await readValidMap(PENDING_KEY, validPending, clock)).map;
      nextReceipts = (await readValidMap(RECEIPTS_KEY, validReceipt, clock)).map;
    }
    for (const [k, v] of pendingOps) nextPending[k] = snapshotPending(v);
    for (const [k, v] of receipts) nextReceipts[k] = snapshotReceipt(v);
    return { nextPending, nextReceipts };
  };

  /** @param {string} scopeKey @param {string | null} operationId @param {number} clock */
  const clearPendingStoreLocked = async (scopeKey, operationId, clock) => {
    const { map: nextPending, pruned } = await readValidMap(PENDING_KEY, validPending, clock);
    let removed = false;
    if (nextPending[scopeKey] && (operationId === null || nextPending[scopeKey].operationId === operationId)) {
      delete nextPending[scopeKey];
      removed = true;
    }
    if (removed || pruned || pendingWriteFailed) {
      await writeStore(PENDING_KEY, nextPending);
    }
    const livePending = pendingOps.get(scopeKey);
    if (livePending && (operationId === null || livePending.operationId === operationId)) {
      pendingOps.delete(scopeKey);
    }
    dirtyPendingClears.delete(scopeKey);
  };

  /** @param {string} scopeKey @param {string} operationId @param {any} receipt @param {any} failureReply @param {number} clock */
  const settlePreDispatchFailureLocked = async (scopeKey, operationId, receipt, failureReply, clock) => {
    markSettledFailure(operationId, receipt, failureReply, clock);
    const livePending = pendingOps.get(scopeKey);
    if (livePending && livePending.operationId === operationId) {
      pendingOps.delete(scopeKey);
    }
    if (!hasCache) return { ok: true };
    let receiptStage = true;
    try {
      await flushDirtyLocked(clock);
      const { map: nextReceipts } = await readValidMap(RECEIPTS_KEY, validReceipt, clock);
      if (!isExpired(receipt.at, clock)) nextReceipts[operationId] = snapshotReceipt(receipt);
      await writeStore(RECEIPTS_KEY, nextReceipts);
      dirtyReceipts.delete(operationId);
      receiptStage = false;
      await clearPendingStoreLocked(scopeKey, operationId, clock);
      return { ok: true };
    } catch {
      if (receiptStage) dirtyReceipts.add(operationId);
      dirtyPendingClears.set(scopeKey, operationId);
      return { ok: false, reason: 'storage-failed' };
    }
  };

  /** @param {string} scopeKey @param {string} operationId @param {any} receipt @param {any} failureReply */
  const settlePreDispatchFailure = (scopeKey, operationId, receipt, failureReply) => enqueueStore(
    () => settlePreDispatchFailureLocked(scopeKey, operationId, receipt, failureReply, now()),
  );

  /** @param {{ scopeKey: string, operationId: string, pendingRecord: any, receipt: any, isAborted: () => boolean }} args */
  const reserveBeforeDispatch = ({ scopeKey, operationId, pendingRecord, receipt, isAborted }) => enqueueStore(async () => {
    const clock = now();
    let nextPending;
    let nextReceipts;
    try {
      ({ nextPending, nextReceipts } = await loadMergedStateLocked(clock));
    } catch {
      return { ok: false, reason: 'storage-failed' };
    }

    const existingPending = nextPending[scopeKey];
    if (existingPending) {
      return { ok: false, reason: 'pending-exists', operationId: existingPending.operationId };
    }
    if (Object.keys(nextPending).length >= maxPending) {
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

    const abortFailure = {
      ok: false, error: 'app_actor_chat_actor_unavailable',
      code: 'app-actor-chat-timeout', outcomeKnown: true,
    };
    const storageFailure = {
      ok: false, error: 'app_actor_chat_storage_unavailable', outcomeKnown: true,
    };
    if (isAborted()) {
      await settlePreDispatchFailureLocked(scopeKey, operationId, receipt, abortFailure, now());
      return { ok: false, reason: 'aborted' };
    }

    nextReceipts[operationId] = snapshotReceipt(receipt);
    nextPending[scopeKey] = snapshotPending(pendingRecord);

    if (hasCache) {
      try {
        await writeStore(RECEIPTS_KEY, nextReceipts);
      } catch {
        markSettledFailure(operationId, receipt, isAborted() ? abortFailure : storageFailure, now());
        dirtyReceipts.add(operationId);
        return { ok: false, reason: isAborted() ? 'aborted' : 'storage-failed' };
      }
      if (isAborted()) {
        pruneInMemoryReceipts(nextReceipts);
        await settlePreDispatchFailureLocked(scopeKey, operationId, receipt, abortFailure, now());
        return { ok: false, reason: 'aborted' };
      }
      try {
        await writeStore(PENDING_KEY, nextPending);
      } catch {
        pruneInMemoryReceipts(nextReceipts);
        markSettledFailure(operationId, receipt, isAborted() ? abortFailure : storageFailure, now());
        nextReceipts[operationId] = snapshotReceipt(receipt);
        try {
          await writeStore(RECEIPTS_KEY, nextReceipts);
          dirtyReceipts.delete(operationId);
        } catch {
          dirtyReceipts.add(operationId);
        }
        return { ok: false, reason: isAborted() ? 'aborted' : 'storage-failed' };
      }
    }

    pruneInMemoryReceipts(nextReceipts);
    receipts.set(operationId, receipt);
    pendingOps.set(scopeKey, pendingRecord);
    if (isAborted()) {
      await settlePreDispatchFailureLocked(scopeKey, operationId, receipt, abortFailure, now());
      return { ok: false, reason: 'aborted' };
    }
    return { ok: true };
  });

  /** @param {string} operationId @param {any} receipt */
  const updateExistingReceipt = (operationId, receipt) => enqueueStore(async () => {
    const clock = now();
    receipts.set(operationId, receipt);
    if (!hasCache) return { ok: true };
    try {
      await flushDirtyLocked(clock);
      const { map: next } = await readValidMap(RECEIPTS_KEY, validReceipt, clock);
      if (!isExpired(receipt.at, clock)) next[operationId] = snapshotReceipt(receipt);
      await writeStore(RECEIPTS_KEY, next);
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
      pruneInMemoryReceipts(nextReceipts);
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
    let receiptStage = true;
    try {
      await flushDirtyLocked(clock);
      if (markReceiptClaimed && operationId) {
        const { map: nextReceipts } = await readValidMap(RECEIPTS_KEY, validReceipt, clock);
        const liveReceipt = receipts.get(operationId);
        const target = liveReceipt && !isExpired(liveReceipt.at, clock)
          ? snapshotReceipt(liveReceipt)
          : nextReceipts[operationId];
        if (target && !isExpired(target.at, clock)) {
          target.claimed = true;
          if (!liveReceipt) receipts.set(operationId, target);
          nextReceipts[operationId] = target;
          await writeStore(RECEIPTS_KEY, nextReceipts);
          if (liveReceipt) liveReceipt.claimed = true;
          dirtyReceipts.delete(operationId);
        } else if (receiptWriteFailed) {
          await writeStore(RECEIPTS_KEY, nextReceipts);
        }
      }
      receiptStage = false;
      await clearPendingStoreLocked(scopeKey, operationId, clock);
      return { ok: true };
    } catch {
      if (receiptStage && markReceiptClaimed && operationId) {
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

  /** @param {string} scopeKey @param {boolean} verifyWrite */
  const recoverPendingState = (scopeKey, verifyWrite) => enqueueStore(async () => {
    const clock = now();
    if (hasCache) {
      try {
        await flushDirtyLocked(clock);
        if (verifyWrite || receiptWriteFailed || pendingWriteFailed) {
          const { nextPending, nextReceipts } = await loadMergedStateLocked(clock);
          const protectedOpIds = new Set(Object.values(nextPending).map((p) => p.operationId));
          evictClaimedReceipts(nextReceipts, maxReceipts, protectedOpIds);
          await writeStore(RECEIPTS_KEY, nextReceipts);
          await writeStore(PENDING_KEY, nextPending);
        }
      } catch {
        return { ok: false, value: null, clock };
      }
    }
    let pending = pendingOps.get(scopeKey);
    if (pending && isExpired(pending.at, clock)) {
      pendingOps.delete(scopeKey);
      pending = null;
    }
    if (!pending && hasCache) {
      try {
        const { map: validMap, pruned } = await readValidMap(PENDING_KEY, validPending, clock);
        if (validMap[scopeKey]) pending = validMap[scopeKey];
        else if (pruned) {
          try { await sessionCache.sessionSet(PENDING_KEY, validMap); } catch { /* best-effort prune */ }
        }
      } catch {
        return { ok: false, value: null, clock };
      }
    }
    return { ok: true, value: pending ?? null, clock };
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
        if (!actorSessionId) return unknownReply();
        ownerRoot = (await sessions.get(actorSessionId))?.parentSessionId;
        if (typeof ownerRoot !== 'string' || appTabTracker.getOwnedTabId(appId, ownerRoot) !== tabId) {
          return { ok: false, error: 'app_actor_chat_owner_mismatch' };
        }
      } catch {
        return unknownReply();
      }

      await waitForInflightSaves(scopeKey);
      const clock = now();
      if (msg.recoverPending === true) {
        const recovered = await recoverPendingState(scopeKey, msg.verifyStorageWrite === true);
        if (!recovered.ok) return storageUnavailableReply();
        const pending = recovered.value;
        const recoverClock = recovered.clock;
        if (!pending || pending.tabId !== tabId || !matchesOwner(pending, appId, ownerClaim, ownerRoot)) {
          return { ok: true, status: 'idle', operationId: null };
        }
        const opId = pending.operationId;
        const live = receipts.get(opId);
        if (live && isExpired(live.at, recoverClock)) receipts.delete(opId);
        else if (live && matchesOwner(live, appId, ownerClaim, ownerRoot)) {
          const status = live.state === 'pending' || (live.state === 'settled' && isFinalReceipt(live.reply))
            ? 'pending' : 'unknown';
          return unknownReply(opId, status);
        }
        const storedReceiptRes = await readStored(RECEIPTS_KEY, opId);
        if (!storedReceiptRes.ok) return storageUnavailableReply();
        const storedReceipt = storedReceiptRes.value;
        const status = storedReceipt && !isExpired(storedReceipt.at, recoverClock)
          && matchesOwner(storedReceipt, appId, ownerClaim, ownerRoot)
          && storedReceipt.state === 'settled' && isFinalReceipt(storedReceipt.reply)
          ? 'pending' : 'unknown';
        return unknownReply(opId, status);
      }

      if (hasCache && (dirtyReceipts.size > 0 || dirtyPendingClears.size > 0)) {
        await enqueueStore(() => flushDirtyLocked(clock)).catch(() => {});
      }

      if (msg.ackPending === true) {
        if (!operationId) return unknownReply();
        let entry = receipts.get(operationId);
        if (entry && isExpired(entry.at, clock)) { receipts.delete(operationId); entry = null; }
        if (!entry) {
          const persistedRes = await readStored(RECEIPTS_KEY, operationId);
          if (!persistedRes.ok) return storageUnavailableReply(operationId);
          if (persistedRes.value && !isExpired(persistedRes.value.at, clock)) {
            entry = persistedRes.value;
          }
        }
        if (entry && matchesOwner(entry, appId, ownerClaim, ownerRoot)) {
          if (entry.state !== 'settled' || !isFinalReceipt(entry.reply)) {
            return unknownReply(operationId, entry.state === 'pending' ? 'pending' : 'unknown');
          }
          const cleared = await clearPendingAndClaim(scopeKey, operationId, true);
          if (!cleared.ok) return storageUnavailableReply(operationId);
          return { ok: true, status: 'acknowledged', operationId };
        }
        // No receipt found (for example an already-cleared or pre-dispatch failure):
        // never clear a live pending record that still points to this operationId.
        const livePending = pendingOps.get(scopeKey);
        if (livePending && !isExpired(livePending.at, clock) && livePending.operationId === operationId) {
          return unknownReply(operationId);
        }
        const storedPendingRes = await readStored(PENDING_KEY, scopeKey);
        if (!storedPendingRes.ok) return storageUnavailableReply(operationId);
        if (storedPendingRes.value && validPending(storedPendingRes.value, clock)
            && storedPendingRes.value.operationId === operationId) {
          return unknownReply(operationId);
        }
        return { ok: true, status: 'acknowledged', operationId };
      }

      if (!operationId) return unknownReply();
      const inMemory = receipts.get(operationId);
      if (inMemory && isExpired(inMemory.at, clock)) receipts.delete(operationId);
      else if (inMemory && matchesOwner(inMemory, appId, ownerClaim, ownerRoot)) {
        return statusFromReceipt(inMemory, true, operationId);
      }
      const persistedRes = await readStored(RECEIPTS_KEY, operationId);
      if (!persistedRes.ok) return storageUnavailableReply(operationId);
      const persisted = persistedRes.value;
      if (persisted && !isExpired(persisted.at, clock) && matchesOwner(persisted, appId, ownerClaim, ownerRoot)) {
        return statusFromReceipt(persisted, false, operationId);
      }
      return unknownReply(operationId);
    }

    if (!prompt) return { ok: false, error: 'app_actor_chat_message_required' };
    if (prompt.length > messageChars) return { ok: false, error: 'app_actor_chat_message_too_large' };

    const controller = new AbortController();
    let deliveryStarted = false;
    /** @type {any} */ let receipt = null;
    /** @type {any} */ let pendingRecord = null;
    const abortFailure = {
      ok: false, error: 'app_actor_chat_actor_unavailable',
      code: 'app-actor-chat-timeout', outcomeKnown: true,
    };
    try {
      const result = await withDeadline(async () => {
        if (operationId) {
          const startedAt = now();
          const candidateReceipt = {
            appId, ownerClaim, ownerRoot: /** @type {string | null} */ (null),
            state: 'pending', reply: /** @type {any} */ (null),
            at: startedAt, claimed: false,
          };
          const candidatePending = {
            tabId, appId, ownerClaim, ownerRoot: /** @type {string | null} */ (null),
            operationId, at: startedAt,
          };
          const reserved = await trackInflightSave(scopeKey, () => reserveBeforeDispatch({
            scopeKey, operationId, pendingRecord: candidatePending, receipt: candidateReceipt,
            isAborted: () => controller.signal.aborted,
          }));
          if (!reserved.ok) {
            if (reserved.reason === 'aborted') controller.signal.throwIfAborted();
            if (reserved.reason === 'pending-exists') {
              return {
                ok: false, error: 'app_actor_chat_pending_exists',
                outcomeKnown: true, pendingOperationId: reserved.operationId,
              };
            }
            if (reserved.reason === 'capacity-full') {
              return { ok: false, error: 'app_actor_chat_pending_limit', outcomeKnown: true };
            }
            return storageUnavailableReply();
          }
          receipt = candidateReceipt;
          pendingRecord = candidatePending;
        }

        const actorSessionId = await ensureAppActorBinding(appId, ownerClaim);
        controller.signal.throwIfAborted();
        if (!actorSessionId) {
          const failure = { ok: false, error: 'app_actor_chat_actor_unavailable', outcomeKnown: true };
          if (operationId && receipt) {
            await trackInflightSave(scopeKey, () => settlePreDispatchFailure(scopeKey, operationId, receipt, failure));
          }
          return failure;
        }
        const ownerRoot = (await sessions.get(actorSessionId))?.parentSessionId;
        controller.signal.throwIfAborted();
        if (typeof ownerRoot !== 'string' || appTabTracker.getOwnedTabId(appId, ownerRoot) !== tabId) {
          const failure = { ok: false, error: 'app_actor_chat_owner_mismatch', outcomeKnown: true };
          if (operationId && receipt) {
            await trackInflightSave(scopeKey, () => settlePreDispatchFailure(scopeKey, operationId, receipt, failure));
          }
          return failure;
        }
        if (isVaultLocked()) {
          const failure = { ok: false, error: 'vault-locked', outcomeKnown: true };
          if (operationId && receipt) {
            await trackInflightSave(scopeKey, () => settlePreDispatchFailure(scopeKey, operationId, receipt, failure));
          }
          return failure;
        }
        if (receipt) receipt.ownerRoot = ownerRoot;
        if (pendingRecord) pendingRecord.ownerRoot = ownerRoot;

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
          void trackInflightSave(scopeKey, () => settlePreDispatchFailure(scopeKey, operationId, receipt, abortFailure));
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
      const failure = { ok: false, error: 'app_actor_chat_actor_unavailable', outcomeKnown: true };
      if (operationId && receipt) {
        await trackInflightSave(scopeKey, () => settlePreDispatchFailure(scopeKey, operationId, receipt, failure));
      } else if (operationId) {
        await recordPreDispatchFailedReceipt(operationId, {
          appId, ownerClaim, ownerRoot: null, state: 'settled',
          reply: failure, at: now(), claimed: true,
        });
      }
      return failure;
    }
  };
};
