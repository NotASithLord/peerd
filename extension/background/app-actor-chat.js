// @ts-check
// Trusted App parent -> bound actor. Re-pin the live tab, owner root, and
// current manifest binding; App code never receives browser/provider access.

import { withDeadline } from '../shared/cold-util.js';

const DEFAULT_MESSAGE_CHARS = 12_000;
const DEFAULT_TIMEOUT_MS = 180_000;
const MAX_RECEIPTS = 64;
const RECEIPTS_KEY = 'appActorChatReceipts.v1';

/** @param {unknown} value */
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * @param {any} entry
 * @param {boolean} inMemory
 * @param {string} operationId
 */
const statusFromReceipt = (entry, inMemory, operationId) => {
  if (entry.state === 'pending') {
    return {
      ok: false,
      outcomeKnown: false,
      status: inMemory ? 'pending' : 'unknown',
      operationId,
      retryable: false,
    };
  }
  if (entry.state === 'settled' && entry.reply?.ok === true && typeof entry.reply.content === 'string') {
    return { ok: true, outcomeKnown: true, status: 'replied', operationId, content: entry.reply.content };
  }
  if (entry.state === 'settled' && entry.reply && entry.reply.ok === false) {
    const known = entry.reply.outcomeKnown !== false;
    return {
      ...entry.reply,
      outcomeKnown: known,
      status: known ? 'failed' : 'unknown',
      operationId,
      retryable: false,
    };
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
}) => {
  /** @type {Map<string, { appId: string, ownerClaim: string, state: 'pending' | 'settled' | 'unknown', reply: any, at: number }>} */
  const receipts = new Map();
  let persistTail = Promise.resolve();

  /** @param {string} key @param {{ appId: string, ownerClaim: string, state: 'pending' | 'settled' | 'unknown', reply: any, at: number }} value */
  const persistReceipt = (key, value) => {
    if (typeof sessionCache?.sessionGet !== 'function' || typeof sessionCache?.sessionSet !== 'function') {
      return Promise.resolve();
    }
    const snapshot = {
      appId: value.appId,
      ownerClaim: value.ownerClaim,
      state: value.state,
      reply: value.reply ?? null,
      at: value.at,
    };
    const write = persistTail.then(async () => {
      const existing = await sessionCache.sessionGet(RECEIPTS_KEY);
      /** @type {Record<string, any>} */
      const next = isPlainObject(existing) ? { ...existing } : {};
      delete next[key];
      next[key] = snapshot;
      const keys = Object.keys(next);
      while (keys.length > MAX_RECEIPTS) {
        const oldest = keys.shift();
        if (oldest !== undefined) delete next[oldest];
      }
      await sessionCache.sessionSet(RECEIPTS_KEY, next);
    });
    persistTail = write.catch(() => {});
    return persistTail;
  };

  /** @param {string} key @param {{ appId: string, ownerClaim: string, state: 'pending' | 'settled' | 'unknown', reply: any, at: number }} value */
  const putReceipt = (key, value) => {
    receipts.delete(key);
    receipts.set(key, value);
    if (receipts.size > MAX_RECEIPTS) {
      const oldest = receipts.keys().next().value;
      if (oldest !== undefined) receipts.delete(oldest);
    }
    return persistReceipt(key, value);
  };

  /** @param {string} key */
  const readPersistedReceipt = async (key) => {
    if (typeof sessionCache?.sessionGet !== 'function') return null;
    try {
      await persistTail;
      const stored = await sessionCache.sessionGet(RECEIPTS_KEY);
      if (!isPlainObject(stored)) return null;
      const entry = stored[key];
      return isPlainObject(entry) ? entry : null;
    } catch {
      return null;
    }
  };

  return async (/** @type {any} */ msg, /** @type {any} */ sender) => {
    if (msg?.type !== 'app/actor-chat') return false;
    if (!isTrustedSender(sender)) return { ok: false, error: 'app_actor_chat_unauthorized' };

    const tabId = sender?.tab?.id;
    const tabUrl = sender?.tab?.url;
    const appId = typeof msg.appId === 'string' ? msg.appId : '';
    if (!appId || appId !== appTabTracker.parseIdFromUrl(tabUrl) || tabId == null || appTabTracker.getTabId(appId) !== tabId) {
      return { ok: false, error: 'app_actor_chat_tab_mismatch' };
    }
    const ownerClaim = appTabTracker.parseOwnerFromUrl(tabUrl);
    if (!ownerClaim) return { ok: false, error: 'app_actor_chat_owner_missing' };
    if (isVaultLocked()) return { ok: false, error: 'vault-locked', outcomeKnown: true };

    const operationId = typeof msg.operationId === 'string' && msg.operationId.length > 0 && msg.operationId.length <= 128
      ? msg.operationId : null;
    const prompt = typeof msg.message === 'string' ? msg.message.trim() : '';

    if (msg.checkOnly === true) {
      try {
        const actorSessionId = await ensureAppActorBinding(appId, ownerClaim);
        if (!actorSessionId) return { ok: false, outcomeKnown: false, status: 'unknown', retryable: false };
        const session = await sessions.get(actorSessionId);
        const ownerRoot = session?.parentSessionId;
        if (typeof ownerRoot !== 'string' || appTabTracker.getOwnedTabId(appId, ownerRoot) !== tabId) {
          return { ok: false, error: 'app_actor_chat_owner_mismatch' };
        }
      } catch {
        return { ok: false, outcomeKnown: false, status: 'unknown', retryable: false };
      }
      if (!operationId) {
        return { ok: false, outcomeKnown: false, status: 'unknown', retryable: false };
      }
      const inMemory = receipts.get(operationId);
      if (inMemory && inMemory.appId === appId && inMemory.ownerClaim === ownerClaim) {
        return statusFromReceipt(inMemory, true, operationId);
      }
      const persisted = await readPersistedReceipt(operationId);
      if (persisted && persisted.appId === appId && persisted.ownerClaim === ownerClaim) {
        return statusFromReceipt(persisted, false, operationId);
      }
      return { ok: false, outcomeKnown: false, status: 'unknown', retryable: false };
    }

    if (!prompt) return { ok: false, error: 'app_actor_chat_message_required' };
    if (prompt.length > messageChars) return { ok: false, error: 'app_actor_chat_message_too_large' };

    const receipt = operationId
      ? {
          appId,
          ownerClaim,
          state: /** @type {'pending' | 'settled' | 'unknown'} */ ('pending'),
          reply: /** @type {any} */ (null),
          at: Date.now(),
        }
      : null;
    if (operationId && receipt) void putReceipt(operationId, receipt);

    const controller = new AbortController();
    let deliveryStarted = false;
    try {
      const result = await withDeadline(async () => {
        const actorSessionId = await ensureAppActorBinding(appId, ownerClaim);
        controller.signal.throwIfAborted();
        if (!actorSessionId) return { ok: false, error: 'app_actor_chat_actor_unavailable', outcomeKnown: true };
        const ownerRoot = (await sessions.get(actorSessionId))?.parentSessionId;
        controller.signal.throwIfAborted();
        if (typeof ownerRoot !== 'string'
            || appTabTracker.getOwnedTabId(appId, ownerRoot) !== tabId) {
          return { ok: false, error: 'app_actor_chat_owner_mismatch', outcomeKnown: true };
        }
        if (isVaultLocked()) return { ok: false, error: 'vault-locked', outcomeKnown: true };
        deliveryStarted = true;
        const delivery = Promise.resolve(messageActor({
          to: appId,
          message: prompt,
          senderSessionId: ownerRoot,
          inbound: false,
          awaitReply: true,
          bareReply: true,
          trustedAppTab: true,
          via: 'app-native',
          awaitSignal: controller.signal,
        }));
        if (operationId && receipt) {
          void delivery.then(
            (settled) => {
              receipt.state = 'settled';
              receipt.reply = settled;
              receipt.at = Date.now();
              void persistReceipt(operationId, receipt);
            },
            () => {
              receipt.state = 'unknown';
              receipt.reply = null;
              receipt.at = Date.now();
              void persistReceipt(operationId, receipt);
            },
          );
        }
        return delivery;
      }, timeoutMs, () => controller.abort());
      if (operationId && receipt) {
        if (receipt.state === 'pending') {
          receipt.state = 'settled';
          receipt.reply = result;
          receipt.at = Date.now();
        }
        await persistReceipt(operationId, receipt);
      }
      return result;
    } catch {
      if (controller.signal.aborted) {
        if (operationId && receipt && !deliveryStarted && receipt.state === 'pending') {
          receipt.state = 'unknown';
          receipt.at = Date.now();
          void persistReceipt(operationId, receipt);
        }
        return {
          ok: false,
          error: 'app_actor_chat_outcome_unconfirmed',
          code: 'app-actor-chat-timeout',
          outcomeKnown: false,
          outcomeKind: 'unknown',
          retryable: false,
        };
      }
      if (deliveryStarted) {
        if (operationId && receipt && receipt.state === 'pending') {
          receipt.state = 'unknown';
          receipt.reply = null;
          receipt.at = Date.now();
          void persistReceipt(operationId, receipt);
        }
        return {
          ok: false,
          error: 'app_actor_chat_outcome_unconfirmed',
          outcomeKnown: false,
          outcomeKind: 'unknown',
          retryable: false,
        };
      }
      if (operationId && receipt && receipt.state === 'pending') {
        receipt.state = 'settled';
        receipt.reply = { ok: false, error: 'app_actor_chat_actor_unavailable', outcomeKnown: true };
        receipt.at = Date.now();
        void persistReceipt(operationId, receipt);
      }
      return { ok: false, error: 'app_actor_chat_actor_unavailable', outcomeKnown: true };
    }
  };
};
