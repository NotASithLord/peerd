// @ts-check
import { makeKernelLazyOwner } from './kernel-lazy-owner.js';

/** @param {Record<string,any>} deps */
export const makeKernelAppActorChatRoutes = (deps) => {
  if (typeof deps.isAllowed !== 'function') {
    throw new TypeError('kernel-app-actor-chat-provenance-required');
  }
  const load = makeKernelLazyOwner(deps, (live) => {
    if (typeof live.appActorChat !== 'function') {
      throw new TypeError('kernel-app-actor-chat-handler-invalid');
    }
    return live.appActorChat;
  });
  return Object.freeze({
    'app/actor-chat': async (
      /** @type {any} */ message = {}, /** @type {any} */ sender = undefined,
      /** @type {{ unlockedAtEntry?: boolean } | undefined} */ context = undefined,
    ) => {
      if (!deps.isAllowed(sender, message)) {
        return { ok: false, error: 'app_actor_chat_unauthorized', outcomeKnown: true };
      }
      const unlockedAtEntry = typeof context?.unlockedAtEntry === 'boolean'
        ? context.unlockedAtEntry
        : (typeof deps.captureUnlockAuthority === 'function'
          ? deps.captureUnlockAuthority()() : true);
      if (!unlockedAtEntry) {
        return { ok: false, error: 'vault-locked', outcomeKnown: true };
      }
      return (await load())(message, sender);
    },
  });
};
