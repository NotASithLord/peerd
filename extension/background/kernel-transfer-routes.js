// @ts-check
import { makeSettingsRoutes } from './routes/settings.js';
import { makeSystemRoutes } from './routes/system.js';
import { makeKernelLazyOwner } from './kernel-lazy-owner.js';
import {
  makeKernelEffectState, settleKernelEffect, trackKernelEffect,
} from './kernel-route-effect.js';
import { makeSerialLane } from '../shared/cold-util.js';

/** @param {Record<string,any>} deps */
export const makeKernelTransferRoutes = (deps) => {
  if (typeof deps.privateTransferAuthorization !== 'symbol') {
    throw new TypeError('kernel-transfer-authorization-required');
  }
  const admitted = (/** @type {any} */ message) =>
    message?.privateTransferAuthorization === deps.privateTransferAuthorization;
  const refused = Object.freeze({ ok: false, error: 'private-transfer-required' });
  const locked = Object.freeze({ ok: false, error: 'vault-locked', outcomeKnown: true });
  const load = makeKernelLazyOwner(deps, (live) => live);
  const inspect = makeKernelLazyOwner(deps, (live) => makeSystemRoutes({
    ...live, privateTransferAuthorization: deps.privateTransferAuthorization,
  })['transfer/inspectImport']);
  /** @param {{isCurrent?:()=>boolean}|undefined} context */
  const captureEntryAuthority = (context) => {
    const caller = typeof context?.isCurrent === 'function' ? context.isCurrent : null;
    const outer = typeof deps.captureUnlockAuthority === 'function'
      ? deps.captureUnlockAuthority() : null;
    return () => (!caller || caller()) && (!outer || outer());
  };
  const bindLiveAuthority = (/** @type {()=>boolean} */ entry, /** @type {any} */ live) => {
    const liveAuth = typeof live.captureUnlockAuthority === 'function'
      ? live.captureUnlockAuthority() : () => !live.vault.isLocked();
    return () => entry() && liveAuth() && !live.vault.isLocked();
  };
  const write = makeSerialLane();
  return Object.freeze({
    'transfer/export': async (/** @type {any} */ message = {}, /** @type {any} */ context = undefined) => {
      if (!admitted(message)) return refused;
      const entry = captureEntryAuthority(context);
      if (!entry()) return locked;
      const live = await load();
      const isCurrent = bindLiveAuthority(entry, live);
      if (!isCurrent()) return locked;
      const exportRoute = makeSettingsRoutes({
        ...live,
        captureUnlockAuthority: () => isCurrent,
        privateTransferAuthorization: deps.privateTransferAuthorization,
      })['transfer/export'];
      const reply = await exportRoute(message);
      return isCurrent() ? reply : locked;
    },
    'transfer/inspectImport': async (/** @type {any} */ message = {}) => admitted(message)
      ? (await inspect())(message) : refused,
    'transfer/import': async (/** @type {any} */ message = {}, /** @type {any} */ context = undefined) => {
      if (!admitted(message)) return refused;
      const entry = captureEntryAuthority(context);
      if (!entry()) return locked;
      return write(async () => {
        if (!entry()) return locked;
        const live = await load();
        const isCurrent = bindLiveAuthority(entry, live);
        if (!isCurrent()) return locked;
        const state = makeKernelEffectState();
        const known = (/** @type {unknown} */ cause) =>
          live.isWriteRefusal?.(cause) === true
          || /** @type {{code?:string}} */ (cause)?.code === 'vault-locked'
          || /** @type {{message?:string}} */ (cause)?.message === 'settings-authority-retired';
        const canWrite = () => {
          live.canWrite?.();
          if (!isCurrent()) {
            throw Object.assign(new Error('vault-locked'), { code: 'vault-locked' });
          }
        };
        const onSettingsChanging = (/** @type {any[]} */ ...args) => {
          try { canWrite(); }
          catch (cause) { state.refusal = cause; throw cause; }
          try { return live.onSettingsChanging?.(...args); }
          catch (cause) { state.lost = true; throw cause; }
        };
        const onSettingsChanged = async (/** @type {any[]} */ ...args) => {
          try { return await live.onSettingsChanged?.(...args); }
          catch (cause) { state.lost = true; throw cause; }
        };
        const onProviderConfigChanged = (/** @type {any[]} */ ...args) => {
          try { return live.onProviderConfigChanged?.(...args); }
          catch (cause) { state.lost = true; throw cause; }
        };
        const checkUnlockedOnly = () => {
          if (!isCurrent()) {
            throw Object.assign(new Error('vault-locked'), { code: 'vault-locked' });
          }
        };
        const settingsStore = {
          update: trackKernelEffect(
            (/** @type {any} */ patch, /** @type {(()=>boolean)|undefined} */ current) =>
              live.settingsStore.update(patch, () => isCurrent() && (current ? current() : true)),
            state, checkUnlockedOnly, known,
          ),
        };
        const kv = {
          get: live.kv.get.bind(live.kv),
          set: trackKernelEffect(live.kv.set.bind(live.kv), state, canWrite, known),
        };
        const vault = {
          isLocked: () => !isCurrent(),
          setSecret: trackKernelEffect(
            live.vault.setSecret.bind(live.vault), state, canWrite, known,
          ),
        };
        const memory = {
          importAll: trackKernelEffect(
            (/** @type {any} */ payload, /** @type {{isCurrent?:()=>boolean}} */ opts = {}) =>
              live.memory.importAll(payload, {
                isCurrent: () => {
                  try { canWrite(); } catch { return false; }
                  return opts.isCurrent ? opts.isCurrent() : true;
                },
              }),
            state, canWrite, known,
          ),
        };
        const saveUserHook = trackKernelEffect(live.saveUserHook, state, canWrite, known);
        const dwebTransfer = live.dwebTransfer ? {
          prepareRecord: live.dwebTransfer.prepareRecord.bind(live.dwebTransfer),
          adoptRecord: async (/** @type {any[]} */ ...args) => args[2]?.prepareOnly
            ? live.dwebTransfer.adoptRecord(...args)
            : trackKernelEffect(
                live.dwebTransfer.adoptRecord.bind(live.dwebTransfer), state, canWrite, known,
              )(...args),
        } : live.dwebTransfer;
        const pushState = () => {
          try { Promise.resolve(live.pushState()).catch(() => {}); }
          catch {}
        };
        const route = makeSystemRoutes({
          ...live, settingsStore, kv, vault, memory, saveUserHook, dwebTransfer, pushState,
          onSettingsChanging, onSettingsChanged, onProviderConfigChanged,
          captureUnlockAuthority: () => isCurrent,
          privateTransferAuthorization: deps.privateTransferAuthorization,
        })['transfer/import'];
        try {
          return await settleKernelEffect(
            () => route(message), state, 'transfer-import-outcome-unknown',
          );
        } catch (cause) {
          if (!state.refusal) throw cause;
          return {
            ok: false,
            error: /** @type {{message?:string}} */ (cause)?.message ?? 'write-refused',
            code: /** @type {{code?:string}} */ (cause)?.code ?? 'transfer-import-refused',
            outcomeKnown: true,
          };
        }
      });
    },
  });
};
