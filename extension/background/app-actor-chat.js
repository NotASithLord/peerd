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

  /** @param {Map<string, any>} map @param {number} limit @param {number} clock */
  const pruneMap = (map, limit, clock) => {
    for (const [k, v] of map) if (isExpired(v.at, clock)) map.delete(k);
    while (map.size > limit) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  };

  /** @param {string} storeKey @param {number} limit @param {(v:any, clock:number)=>boolean} isValid @param {(next:Record<string,any>, clock:number)=>boolean|void} mutate */
  const updateStore = (storeKey, limit, isValid, mutate) => {
    if (!hasCache) return Promise.resolve();
    const write = persistTail.then(async () => {
      const clock = now();
      const existing = await sessionCache.sessionGet(storeKey);
      /** @type {Record<string, any>} */ const next = {};
      let pruned = false;
      if (isPlainObject(existing)) {
        for (const [k, v] of Object.entries(existing)) {
          if (isValid(v, clock)) next[k] = v; else pruned = true;
        }
      }
      const changed = mutate(next, clock) !== false;
      const keys = Object.keys(next);
      while (keys.length > limit) {
        const oldest = keys.shift();
        if (oldest !== undefined) { delete next[oldest]; pruned = true; }
      }
      if (changed || pruned) await sessionCache.sessionSet(storeKey, next);
    });
    persistTail = write.catch(() => {});
    return persistTail;
  };

  /** @param {string} key @param {any} value */
  const persistReceipt = (key, value) => {
    const snap = {
      appId: value.appId, ownerClaim: value.ownerClaim, ownerRoot: value.ownerRoot ?? null,
      state: value.state, reply: value.reply ?? null, at: value.at,
    };
    return updateStore(RECEIPTS_KEY, maxReceipts, (v, clock) => isPlainObject(v) && !isExpired(v.at, clock), (next, clock) => {
      delete next[key];
      if (!isExpired(snap.at, clock)) next[key] = snap;
    });
  };

  /** @param {string} key @param {any} value */
  const putReceipt = (key, value) => {
    receipts.delete(key);
    receipts.set(key, value);
    pruneMap(receipts, maxReceipts, now());
    return persistReceipt(key, value);
  };

  /** @param {string} key @param {any} value */
  const persistPending = (key, value) => {
    const snap = {
      tabId: value.tabId, appId: value.appId, ownerClaim: value.ownerClaim,
      ownerRoot: value.ownerRoot ?? null, operationId: value.operationId, at: value.at,
    };
    return updateStore(PENDING_KEY, maxPending, validPending, (next, clock) => {
      delete next[key];
      if (validPending(snap, clock)) next[key] = snap;
    });
  };

  /** @param {string} key @param {any} value */
  const putPending = (key, value) => {
    pendingOps.delete(key);
    pendingOps.set(key, value);
    pruneMap(pendingOps, maxPending, now());
    return persistPending(key, value);
  };

  /** @param {string} key @param {string | null} [operationId] */
  const clearPending = (key, operationId = null) => {
    const live = pendingOps.get(key);
    if (live && (operationId === null || live.operationId === operationId)) pendingOps.delete(key);
    return updateStore(PENDING_KEY, maxPending, validPending, (next) => {
      if (next[key] && (operationId === null || next[key].operationId === operationId)) {
        delete next[key];
        return true;
      }
      return false;
    });
  };

  /** @param {string} storeKey @param {string} key */
  const readStored = async (storeKey, key) => {
    if (typeof sessionCache?.sessionGet !== 'function') return null;
    try {
      await persistTail;
      const stored = await sessionCache.sessionGet(storeKey);
      return isPlainObject(stored) && isPlainObject(stored[key]) ? stored[key] : null;
    } catch { return null; }
  };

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
      if (msg.recoverPending === true) {
        let pending = pendingOps.get(scopeKey);
        if (pending && isExpired(pending.at, clock)) {
          pendingOps.delete(scopeKey);
          void clearPending(scopeKey, pending.operationId);
          pending = null;
        }
        if (!pending) {
          const stored = await readStored(PENDING_KEY, scopeKey);
          if (stored && !validPending(stored, clock)) {
            void clearPending(scopeKey, typeof stored.operationId === 'string' ? stored.operationId : null);
          } else if (stored) pending = stored;
        }
        if (!pending || pending.tabId !== tabId || !matchesOwner(pending, appId, ownerClaim, ownerRoot)) {
          return { ok: true, status: 'idle', operationId: null };
        }
        const opId = pending.operationId;
        const live = receipts.get(opId);
        if (live && isExpired(live.at, clock)) receipts.delete(opId);
        else if (live && matchesOwner(live, appId, ownerClaim, ownerRoot)) {
          if (live.state === 'pending') live.unconfirmedByClient = true;
          const status = live.state === 'pending' || (live.state === 'settled' && isFinalReceipt(live.reply))
            ? 'pending' : 'unknown';
          return { ok: false, outcomeKnown: false, status, operationId: opId, retryable: false };
        }
        const storedReceipt = await readStored(RECEIPTS_KEY, opId);
        const status = storedReceipt && !isExpired(storedReceipt.at, clock)
          && matchesOwner(storedReceipt, appId, ownerClaim, ownerRoot)
          && storedReceipt.state === 'settled' && isFinalReceipt(storedReceipt.reply)
          ? 'pending' : 'unknown';
        return { ok: false, outcomeKnown: false, status, operationId: opId, retryable: false };
      }

      if (!operationId) return { ok: false, outcomeKnown: false, status: 'unknown', retryable: false };
      const inMemory = receipts.get(operationId);
      if (inMemory && isExpired(inMemory.at, clock)) receipts.delete(operationId);
      else if (inMemory && matchesOwner(inMemory, appId, ownerClaim, ownerRoot)) {
        if (inMemory.state === 'pending') inMemory.unconfirmedByClient = true;
        const status = statusFromReceipt(inMemory, true, operationId);
        if (isFinalReceipt(status)) await clearPending(scopeKey, operationId);
        return status;
      }
      const persisted = await readStored(RECEIPTS_KEY, operationId);
      if (persisted && !isExpired(persisted.at, clock) && matchesOwner(persisted, appId, ownerClaim, ownerRoot)) {
        const status = statusFromReceipt(persisted, false, operationId);
        if (isFinalReceipt(status)) await clearPending(scopeKey, operationId);
        return status;
      }
      return { ok: false, outcomeKnown: false, status: 'unknown', retryable: false };
    }

    if (!prompt) return { ok: false, error: 'app_actor_chat_message_required' };
    if (prompt.length > messageChars) return { ok: false, error: 'app_actor_chat_message_too_large' };

    const startedAt = now();
    const receipt = operationId
      ? { appId, ownerClaim, ownerRoot: /** @type {string | null} */ (null), state: 'pending', reply: /** @type {any} */ (null), at: startedAt, unconfirmedByClient: false }
      : null;
    const pendingRecord = operationId
      ? { tabId, appId, ownerClaim, ownerRoot: /** @type {string | null} */ (null), operationId, at: startedAt }
      : null;
    if (operationId && receipt) void putReceipt(operationId, receipt);
    if (operationId && pendingRecord) void putPending(scopeKey, pendingRecord);

    const controller = new AbortController();
    let deliveryStarted = false;
    try {
      const result = await withDeadline(async () => {
        const actorSessionId = await ensureAppActorBinding(appId, ownerClaim);
        controller.signal.throwIfAborted();
        if (!actorSessionId) return { ok: false, error: 'app_actor_chat_actor_unavailable', outcomeKnown: true };
        const ownerRoot = (await sessions.get(actorSessionId))?.parentSessionId;
        controller.signal.throwIfAborted();
        if (typeof ownerRoot !== 'string' || appTabTracker.getOwnedTabId(appId, ownerRoot) !== tabId) {
          return { ok: false, error: 'app_actor_chat_owner_mismatch', outcomeKnown: true };
        }
        if (isVaultLocked()) return { ok: false, error: 'vault-locked', outcomeKnown: true };
        if (receipt) receipt.ownerRoot = ownerRoot;
        if (pendingRecord) {
          pendingRecord.ownerRoot = ownerRoot;
          void persistPending(scopeKey, pendingRecord);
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
              void persistReceipt(operationId, receipt);
              if (isFinalReceipt(settled) && appTabTracker.getTabId(appId) !== tabId) {
                void clearPending(scopeKey, operationId);
              }
            },
            () => {
              receipt.state = 'unknown'; receipt.reply = null; receipt.at = now();
              void persistReceipt(operationId, receipt);
            },
          );
        }
        return delivery;
      }, timeoutMs, () => controller.abort());
      if (operationId && receipt) {
        if (receipt.state === 'pending') {
          receipt.state = 'settled'; receipt.reply = result; receipt.at = now();
        }
        await persistReceipt(operationId, receipt);
        if (isFinalReceipt(result) && (!receipt.unconfirmedByClient || appTabTracker.getTabId(appId) !== tabId)) {
          await clearPending(scopeKey, operationId);
        }
      }
      return result;
    } catch {
      if (controller.signal.aborted) {
        if (operationId && receipt && !deliveryStarted && receipt.state === 'pending') {
          receipt.state = 'unknown'; receipt.at = now();
          void persistReceipt(operationId, receipt);
        }
        return { ok: false, error: 'app_actor_chat_outcome_unconfirmed', code: 'app-actor-chat-timeout', outcomeKnown: false, outcomeKind: 'unknown', retryable: false };
      }
      if (deliveryStarted) {
        if (operationId && receipt && receipt.state === 'pending') {
          receipt.state = 'unknown'; receipt.reply = null; receipt.at = now();
          void persistReceipt(operationId, receipt);
        }
        return { ok: false, error: 'app_actor_chat_outcome_unconfirmed', outcomeKnown: false, outcomeKind: 'unknown', retryable: false };
      }
      if (operationId && receipt && receipt.state === 'pending') {
        receipt.state = 'settled';
        receipt.reply = { ok: false, error: 'app_actor_chat_actor_unavailable', outcomeKnown: true };
        receipt.at = now();
        void persistReceipt(operationId, receipt);
        await clearPending(scopeKey, operationId);
      }
      return { ok: false, error: 'app_actor_chat_actor_unavailable', outcomeKnown: true };
    }
  };
};
