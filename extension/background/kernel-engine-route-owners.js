// @ts-check
import { makeEngineRoutes } from './routes/engine.js';
import { makeKernelLazyOwner } from './kernel-lazy-owner.js';
import {
  kernelUnknownOutcome, makeKernelEffectState, settleKernelEffect, trackKernelEffect,
} from './kernel-route-effect.js';
import { makeSerialLane } from '../shared/cold-util.js';
import {
  KERNEL_ARTIFACT_READ_ROUTE_NAMES,
  KERNEL_POD_ROUTE_NAMES,
  KERNEL_WEB_FETCH_ROUTE_NAMES,
} from '../shared/kernel-feature-route-inventory.js';

/** @param {Record<string,any>} deps @param {readonly string[]} names @param {string} refused
 * @param {(route:string,message:any,sender:any)=>boolean} admit
 * @param {(deps:Record<string,any>)=>Record<string,any>} [decorate] */
const makeOwner = (deps, names, refused, admit, decorate = (live) => live) => {
  if (typeof admit !== 'function') throw new TypeError('kernel-engine-route-provenance-required');
  const load = makeKernelLazyOwner(deps, (live) => makeEngineRoutes(decorate(live)));
  return Object.freeze(Object.fromEntries(names.map((name) => [name, async (
    /** @type {any} */ message = {}, /** @type {any} */ sender = undefined,
  ) => {
    if (!admit(name, message, sender)) {
      return { ok: false, error: refused, outcomeKnown: true };
    }
    return (await load())[name](message, sender);
  }])));
};

/** @param {Record<string,any>} live */
const preserveNetworkUnknown = (live) => ({
  ...live,
  vmHttpFetch: async (/** @type {any} */ request) => {
    try { return await live.vmHttpFetch(request); }
    catch (cause) {
      const method = String(request?.method ?? 'GET').toUpperCase();
      if (method !== 'GET' || /** @type {{outcomeKnown?:unknown}} */ (cause)?.outcomeKnown === false) {
        return kernelUnknownOutcome('engine-network-outcome-unknown');
      }
      throw cause;
    }
  },
});

/** @param {Record<string,any>} deps */
export const makeKernelPodRoutes = (deps) => makeOwner(
  deps, KERNEL_POD_ROUTE_NAMES, 'pod-route-unauthorized', deps.isAllowed, preserveNetworkUnknown,
);

/** @param {Record<string,any>} deps */
export const makeKernelWebFetchRoutes = (deps) => makeOwner(
  deps, KERNEL_WEB_FETCH_ROUTE_NAMES, 'web-fetch-route-unauthorized', deps.isAllowed,
  preserveNetworkUnknown,
);

/** @param {Record<string,any>} deps
 * @returns {Readonly<Record<string,(message?:any,sender?:any)=>Promise<any>>>} */
export const makeKernelArtifactRoutes = (deps) => {
  const read = makeOwner(
    deps, KERNEL_ARTIFACT_READ_ROUTE_NAMES, 'artifact-route-unauthorized', deps.isAllowed,
  );
  const load = makeKernelLazyOwner(deps, (live) => live);
  const write = makeSerialLane();
  const apply = (/** @type {'import/apply'|'apps/import-files'} */ name) => async (
    /** @type {any} */ message = {}, /** @type {any} */ sender = undefined,
  ) => {
    if (!deps.isAllowed(name, message, sender)) {
      return { ok: false, error: 'artifact-route-unauthorized', outcomeKnown: true };
    }
    return write(async () => {
      const live = await load();
      const state = makeKernelEffectState();
      const canWrite = live.canWrite ?? null;
      const appClient = {
        ...live.appClient,
        create: trackKernelEffect(live.appClient.create.bind(live.appClient), state, canWrite),
      };
      const jsRegistry = {
        ...live.jsRegistry,
        create: trackKernelEffect(live.jsRegistry.create.bind(live.jsRegistry), state, canWrite),
      };
      const vmRegistry = {
        ...live.vmRegistry,
        create: trackKernelEffect(live.vmRegistry.create.bind(live.vmRegistry), state, canWrite),
      };
      const browser = {
        ...live.browser,
        storage: {
          ...live.browser.storage,
          local: {
            ...live.browser.storage.local,
            set: trackKernelEffect(
              live.browser.storage.local.set.bind(live.browser.storage.local), state, canWrite,
            ),
          },
        },
      };
      const opfsHelpers = (/** @type {string[]} */ root) => {
        const opfs = live.opfsHelpers(root);
        return {
          ...opfs,
          write: trackKernelEffect(opfs.write.bind(opfs), state, canWrite),
        };
      };
      const pushState = () => {
        try { Promise.resolve(live.pushState()).catch(() => {}); }
        catch {}
      };
      const route = makeEngineRoutes({
        ...live, appClient, jsRegistry, vmRegistry, browser, opfsHelpers, pushState,
      })[name];
      return settleKernelEffect(
        () => route(message, sender), state, 'artifact-import-outcome-unknown', true,
      );
    });
  };
  return Object.freeze({
    ...read, 'import/apply': apply('import/apply'), 'apps/import-files': apply('apps/import-files'),
  });
};

/** @param {Record<string,any>} deps
 * @returns {Readonly<Record<string,(message?:any,sender?:any)=>Promise<any>>>} */
export const makeKernelAppMutationRoutes = (deps) => {
  const load = makeKernelLazyOwner(deps, (live) => live);
  const write = makeSerialLane();
  return Object.freeze({
    ...makeOwner(deps, ['apps/make-version'], 'app-version-unauthorized', deps.isAllowed),
    ...makeOwner(deps, ['apps/art'], 'app-art-unauthorized', deps.isAllowed),
    'apps/delete': async (/** @type {any} */ message = {}, /** @type {any} */ sender = undefined, /** @type {any} */ context = undefined) => {
      if (!deps.isAllowed('apps/delete', message, sender)) {
        return { ok: false, error: 'app-delete-unauthorized', outcomeKnown: true };
      }
      const unlockedAtEntry = typeof context?.unlockedAtEntry === 'boolean'
        ? context.unlockedAtEntry
        : (typeof deps.captureUnlockAuthority === 'function' ? deps.captureUnlockAuthority()() : undefined);
      return write(async () => {
        const live = await load();
        const state = makeKernelEffectState();
        const canWrite = live.canWrite ?? null;
        canWrite?.();
        const appClient = {
          ...live.appClient,
          delete: async (/** @type {any[]} */ ...args) => {
            try {
              const deleted = await live.appClient.delete(...args);
              if (deleted) state.completed = true;
              return deleted;
            } catch (cause) {
              state.lost = true;
              throw cause;
            }
          },
        };
        const browser = {
          ...live.browser,
          runtime: {
            ...live.browser.runtime,
            sendMessage: async (/** @type {any[]} */ ...args) => {
              try { return await live.browser.runtime.sendMessage(...args); }
              catch (cause) { state.lost = true; throw cause; }
            },
          },
        };
        const route = makeEngineRoutes({ ...live, appClient, browser })['apps/delete'];
        return settleKernelEffect(
          () => route(message, sender, unlockedAtEntry !== undefined ? { unlockedAtEntry } : undefined),
          state, 'app-delete-outcome-unknown', true,
        );
      });
    },
  });
};
