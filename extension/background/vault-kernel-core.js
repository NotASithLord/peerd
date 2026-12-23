// @ts-check
// Pure cold-vault assembly shared with differential tests.

import { makeVaultRoutes } from './routes/vault.js';
import {
  KERNEL_STATE_DEFERRED_FIELDS,
  KERNEL_STATE_PROVENANCE,
  KERNEL_STATE_SCHEMA,
  validateKernelStateProjection,
} from '../shared/kernel-state-contract.js';
export { createVaultPostureIndex } from './vault-posture-index.js';
export { createKernelSessionReader } from './kernel-session-reader.js';
export { makeSystemReadRoutes } from './routes/system-read.js';

/** @param {{admit:(name:string,message:any,sender:any)=>boolean,vault:{isLocked:()=>boolean},ready:Promise<any>}} deps */
export const makeSessionSupportPreflight = (deps) => async (
  /** @type {string} */ name, /** @type {any} */ message, /** @type {any} */ sender,
) => {
  if (!deps.admit(name, message, sender)) {
    return { ok: false, error: 'kernel-route-unauthorized', outcomeKnown: true };
  }
  if (name === 'session/setModel') await deps.ready;
  return deps.vault.isLocked()
    ? { ok: false, error: 'locked' } : null;
};

const PROFILE_ID = 'default';
const PROFILE_STORE = 'profiles';
const MEMORY_STORE = 'agents_memory';
const MAX_DOC_CHARS = 24_000;
const normalizePeerName = (/** @type {unknown} */ value) => {
  const clean = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 32).trim() : '';
  return clean || 'Peerd';
};
const normalizeFacts = (/** @type {unknown} */ value) => {
  if (value == null) return { ok: true, callMe: '', notes: '' };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false };
  const { callMe = '', notes = '' } = /** @type {{callMe?:unknown,notes?:unknown}} */ (value);
  if (typeof callMe !== 'string' || typeof notes !== 'string'
      || callMe.length > MAX_DOC_CHARS || notes.length > MAX_DOC_CHARS) return { ok: false };
  return { ok: true, callMe: callMe.replace(/\s+/g, ' ').trim(), notes: notes.trim() };
};
const validProfile = (/** @type {any} */ value) => value?.id === PROFILE_ID
  && typeof value.peerName === 'string' && value.peerName.length > 0 && value.peerName.length <= 32
  && Number.isFinite(value.createdAt) && typeof value.onboardingComplete === 'boolean'
  && (value.onboardingInferred === undefined || typeof value.onboardingInferred === 'boolean');
const userDocBody = (/** @type {{callMe:string,notes:string}} */ facts,
  /** @type {unknown} */ prior) => {
  if (!facts.callMe && !facts.notes) return '';
  const section = ['## About the user', ...(facts.callMe
    ? [`- Prefers to be called: ${facts.callMe}`] : []), ...(facts.notes ? ['', facts.notes] : [])]
    .join('\n');
  const before = typeof prior === 'string' ? prior.trim() : '';
  return before ? `${before}\n\n${section}\n` : `# User memory\n\n${section}\n`;
};
const normalizeMemoryBody = (/** @type {string} */ body) => {
  const normalized = body.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n');
  return normalized.length <= MAX_DOC_CHARS ? normalized : null;
};

/** @param {any} deps */
export const createKernelProfileAuthority = ({ idb, sessions, now = Date.now }) => {
  if (typeof idb?.get !== 'function' || typeof idb?.transact !== 'function'
      || typeof sessions?.hasChat !== 'function') throw new TypeError('kernel-profile-config-invalid');
  /** @type {any} */ let current = null;
  /** @type {Promise<any>|null} */ let loading = null;
  const read = async () => {
    if (current) return current;
    if (!loading) loading = idb.transact([PROFILE_STORE], (/** @type {Record<string,IDBObjectStore>} */ handles) => {
      /** @type {any} */ let result;
      const request = handles[PROFILE_STORE].get(PROFILE_ID);
      request.onsuccess = () => {
        const stored = request.result;
        if (stored !== undefined && !validProfile(stored)) {
          result = { error: 'profile-record-invalid' }; return;
        }
        result = stored ?? {
          id: PROFILE_ID, peerName: 'Peerd', createdAt: now(), onboardingComplete: false,
        };
        if (!stored) handles[PROFILE_STORE].put(result);
      };
      return () => result;
    }).then((/** @type {any} */ result) => {
      if (result?.error) throw new Error(result.error);
      current = result;
      return result;
    }).finally(() => { loading = null; });
    return loading;
  };
  const latch = async (/** @type {unknown} */ peerName, facts = null, inferred = false) => {
    const normalized = normalizeFacts(facts);
    if (!normalized.ok) return { ok: false, error: 'onboarding-facts-invalid' };
    const seed = normalized.callMe || normalized.notes;
    const stores = seed ? [PROFILE_STORE, MEMORY_STORE] : [PROFILE_STORE];
    return idb.transact(stores, (/** @type {Record<string,IDBObjectStore>} */ handles) => {
      /** @type {any} */ let result;
      const profileRequest = handles[PROFILE_STORE].get(PROFILE_ID);
      const memoryRequest = seed ? handles[MEMORY_STORE].get('user') : null;
      let pending = seed ? 2 : 1;
      const finish = () => {
        if (--pending !== 0) return;
        const prior = profileRequest.result;
        if (prior !== undefined && !validProfile(prior)) {
          result = { ok: false, error: 'profile-record-invalid' }; return;
        }
        if (prior?.onboardingComplete && !(prior.onboardingInferred === true && !inferred)) {
          result = { ok: true, profile: prior }; return;
        }
        const timestamp = now();
        const profile = {
          ...(prior ?? { id: PROFILE_ID, createdAt: timestamp }),
          peerName: normalizePeerName(peerName ?? prior?.peerName),
          onboardingComplete: true, onboardedAt: timestamp, onboardingInferred: inferred,
        };
        if (seed) {
          const memory = memoryRequest?.result;
          const body = normalizeMemoryBody(userDocBody(
            /** @type {any} */ (normalized), memory?.body,
          ));
          if (body === null) {
            result = { ok: false, error: 'onboarding-facts-too-large' }; return;
          }
          handles[MEMORY_STORE].put({
            id: 'user', kind: 'user', workspace: '', body,
            createdAt: Number.isFinite(memory?.createdAt) ? memory.createdAt : timestamp,
            updatedAt: timestamp,
          });
        }
        handles[PROFILE_STORE].put(profile);
        result = { ok: true, profile };
      };
      profileRequest.onsuccess = finish;
      if (memoryRequest) memoryRequest.onsuccess = finish;
      return () => result;
    });
  };
  return Object.freeze({
    get: read,
    reconcile: async () => {
      const profile = await read();
      if (profile.onboardingComplete || !await sessions.hasChat()) return profile;
      const result = await latch(profile.peerName, null, true);
      if (!result.ok) throw new Error(result.error);
      current = result.profile;
      return result.profile;
    },
    complete: async (/** @type {any} */ input = {}) => {
      if (!normalizeFacts(input.facts).ok) {
        return { ok: false, error: 'onboarding-facts-invalid' };
      }
      if (loading) await loading;
      if (current?.onboardingComplete && current.onboardingInferred !== true) {
        return { ok: true, profile: current };
      }
      const result = await latch(input.peerName, input.facts);
      if (result.ok) current = result.profile;
      return result;
    },
  });
};

/** @param {any} input */
export const buildVaultKernelState = ({
  kernel, status, locked, unlockedAt, lockReason, autoLockMs,
  settings, session, providers, composer, profile = null,
  generation = 1, actorHost = 'offscreen-document-worker', runtimeCapabilities = {},
  actorProjection = null, actorIsolation = null, lockCleanup = null,
}) => {
  if (!locked && !profile) throw new TypeError('kernel-profile-required');
  const state = {
    kernel: Object.freeze({ ...kernel }),
    hydrated: true,
    vault: {
      initialized: status.initialized,
      locked,
      unlockedAt: locked ? 0 : unlockedAt,
      prfEnrolled: status.prfEnrolled,
      hasRecovery: status.hasRecovery,
      lockReason,
      ...(lockCleanup ? { lockCleanup } : {}),
    },
    session,
    providers,
    composer,
    actors: actorProjection?.actors ?? {},
    actorProjectionEpoch: actorProjection?.actorProjectionEpoch ?? null,
    actorProjectionRevision: actorProjection?.actorProjectionRevision ?? 0,
    spawned: actorProjection?.spawned ?? { byToolUse: {}, sessions: {} },
    asyncTasks: actorProjection?.asyncTasks ?? {},
    ...(!locked ? { profile } : {}),
    capabilities: {
      ...runtimeCapabilities,
      actorExecution: actorIsolation ?? {
        status: 'not-started', host: actorHost, reason: null, retryable: false,
      },
    },
    settings: locked
      ? {
        ...Object.fromEntries(
          ['dwebEnabled', 'dwebDiscoveryEnabled', 'dwebChoiceMade', 'firstTabEnabled', 'firstTabOffered']
            .filter((k) => typeof settings?.[k] === 'boolean').map((k) => [k, settings[k]]),
        ),
        vaultAutoLockMs: autoLockMs,
      }
      : { ...settings, vaultAutoLockMs: autoLockMs },
    projection: {
      schema: KERNEL_STATE_SCHEMA,
      provenance: KERNEL_STATE_PROVENANCE,
      authorityEpoch: kernel.kernelEpoch,
      generation,
      settings: 'hydrated',
      actorIsolation: 'hydrated',
      semanticController: 'required',
      deferredFields: [...KERNEL_STATE_DEFERRED_FIELDS],
      failures: [],
    },
  };
  const checked = validateKernelStateProjection(state);
  if (!checked.ok) throw new TypeError(checked.error);
  return state;
};

// why: a locked worker must answer the first-paint authority route without
// starting the semantic controller or projecting provider/model metadata.
// Empty identities are intentional: the vault shell only needs the fixed
// denial posture, and the rich application cannot mount until unlock.
export const LOCKED_PROVIDER_AUTHORITY_VIEW = Object.freeze({
  providers: Object.freeze({ current: '', model: '', hasKey: false }),
  composer: Object.freeze({
    provider: '', model: '', keyless: false, credentialReady: false,
    localReady: false, canSend: false, reason: 'vault-locked',
  }),
});

/** @param {any} session @param {unknown} cachedMode @param {unknown} cachedConfirm */
export const resolveKernelPermission = (session, cachedMode, cachedConfirm) => {
  const rawMode = session?.permissionMode ?? cachedMode ?? 'act';
  const storedConfirm = typeof session?.confirmActions === 'boolean'
    ? session.confirmActions
    : typeof session?.actTier === 'string' && session.actTier
      ? session.actTier !== 'full-auto' : undefined;
  return {
    mode: rawMode === 'act' ? 'act' : 'plan',
    confirmActions: storedConfirm
      ?? (typeof cachedConfirm === 'boolean' ? cachedConfirm : false),
  };
};

const PRF_STATUS_ROUTE = 'vault/prfStatus';

export const VAULT_KERNEL_ROUTE_NAMES = Object.freeze([
  'vault/initialize',
  'vault/unlock',
  'vault/initializeWithPasskey',
  'vault/setRecoveryPassphrase',
  'vault/lock',
  PRF_STATUS_ROUTE,
  'vault/enrollPrf',
  'vault/unlockPrf',
  'vault/disablePrf',
]);

export const VAULT_KERNEL_HUMAN_ROUTE_NAMES = Object.freeze([
  ...VAULT_KERNEL_ROUTE_NAMES,
  'settings/update',
  'settings/reset',
]);

/**
 */
/** Exact document ownership; handler-pinned routes stay outside. @param {any} deps */
export const makeKernelRouteProvenance = ({
  humanUi, homeUi, sidepanelUi, optionsUi, appUi, voiceUi,
  appTabUi = () => false,
  offscreenUi = () => false, micUi = () => false,
  evalUi = () => false, activityStopUi = () => false,
  actorSpawnUi = () => false, vaultRoutes,
}) => {
  /** @type {Map<string,(sender:any,message:any)=>boolean>} */
  const table = new Map();
  const add = (/** @type {string[]} */ names,
    /** @type {(sender:any,message:any)=>boolean} */ admits) => {
    for (const name of names) {
      if (table.has(name)) throw new Error(`kernel-route-provenance-duplicate:${name}`);
      table.set(name, admits);
    }
  };
  const anyHumanUi = (/** @type {any} */ sender) => humanUi(sender) || optionsUi(sender);
  // why: the Lab consumes only these fixed requests. Its document is not a
  // general Settings surface and cannot select another session or model here.
  const exactKeys = (/** @type {any} */ value, /** @type {string[]} */ keys) => value !== null
    && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
  const parameterless = (/** @type {any} */ message) => exactKeys(message, ['type']);
  const evalRequest = (/** @type {any} */ sender, /** @type {any} */ message) =>
    evalUi(sender) && parameterless(message);
  const appUnlockRoutes = new Set([
    PRF_STATUS_ROUTE, 'vault/unlock', 'vault/unlockPrf',
    'vault/initialize', 'vault/initializeWithPasskey',
  ]);
  add([
    'settings/reset', 'provider/setKey', 'provider/test',
    ...vaultRoutes.filter((/** @type {string} */ r) => !appUnlockRoutes.has(r)),
    'session/list', 'permission/set', 'audit/list', 'cost/total',
  ], anyHumanUi);
  add(
    vaultRoutes.filter((/** @type {string} */ r) => appUnlockRoutes.has(r)),
    (sender) => anyHumanUi(sender) || appTabUi(sender),
  );
  add(['state/get', 'provider/status', 'models/options'],
    (sender, message) => anyHumanUi(sender) || evalRequest(sender, message));
  add(['settings/update'], (sender, message) => anyHumanUi(sender)
    || evalUi(sender) && exactKeys(message, ['type', 'patch'])
      && exactKeys(message.patch, ['runnerModel'])
      && typeof message.patch.runnerModel === 'string');
  add(['audit/voice-fetch'], voiceUi);
  add(['voice/init', 'voice/listen', 'voice/stop', 'voice/silence', 'voice/teardown'], voiceUi);
  add(['voice/chunk', 'voice/auto-stop', 'voice/error', 'dweb/base-host/generation',
    'dweb/app-authority-generations'], offscreenUi);
  add(['voice/permission-result'], micUi);
  add(['contacts/list', 'contacts/set', 'contacts/forget'], homeUi);
  add([
    'session/get', 'session/setModel', 'session/contextSnapshots', 'commands/list',
    'onboarding/complete',
    'composer/files', 'composer/tabs', 'apps/list', 'apps/favorite',
    'apps/rename', 'apps/open', 'apps/import-git', 'apps/repository/status',
    'apps/repository/history', 'apps/repository/diff', 'apps/repository/commit',
    'apps/repository/restore', 'apps/repository/branch', 'apps/repository/checkout',
    'apps/repository/link', 'apps/repository/fetch', 'apps/repository/push',
  ], humanUi);
  // why: these shared controls also live in the exact Settings document;
  // admitting them must not widen unrelated session, App, or actor routes.
  add([
    'denylist/list', 'denylist/add', 'denylist/remove',
    'learned/list', 'learned/forget', 'learned/clear',
  ], anyHumanUi);
  add([
    'skills/list', 'skills/setEnabled', 'skills/remove',
    'skills/installLocal',
    'hooks/list', 'hooks/save', 'hooks/remove', 'hooks/toggle',
  ], (sender) => sidepanelUi(sender) || optionsUi(sender));
  add(['actor-isolation/retry'], anyHumanUi);
  add(['agent/send'], (sender) => humanUi(sender) || evalUi(sender));
  add(['debug/originLock', 'debug/pacing'], (sender) => sidepanelUi(sender) || evalUi(sender));
  add(['agent/stop'], (sender, message) => humanUi(sender) || evalUi(sender)
    || activityStopUi(sender, message));
  add(['actor/spawn'], actorSpawnUi);
  add(['session/debugBundle'], anyHumanUi);
  add(['session/archive', 'session/switch'], (sender) => sidepanelUi(sender) || homeUi(sender));
  add(['session/reset'], (sender) => sidepanelUi(sender) || homeUi(sender) || evalUi(sender));
  add([
    'git-cred/list', 'git-cred/set', 'git-cred/delete', 'openrouter/models',
    'origin-cred/list', 'origin-cred/set', 'origin-cred/delete',
    'site-client/list', 'site-client/delete',
    'paced/list', 'paced/forget', 'paced/clear',
    'memory/init',
    'memory/export', 'memory/deleteAll', 'memory/write', 'memory/delete',
    'memory/suggestions', 'memory/suggestions/approve', 'memory/suggestions/dismiss',
  ], optionsUi);
  add(['local-model/catalog'], (sender, message) => optionsUi(sender)
    || homeUi(sender) && parameterless(message));
  add(['local-model/status'], (sender, message) => optionsUi(sender)
    || homeUi(sender) && parameterless(message) || evalRequest(sender, message));
  add(['local-model/probe', 'local-model/init'], (sender, message) => optionsUi(sender)
    || evalRequest(sender, message));
  add([
    'app/editor/read', 'app/editor/list', 'app/editor/write', 'app/editor/delete',
    'app/editor-write', 'app/editor-delete',
  ], (sender, message) => typeof message?.appId === 'string' && appUi(sender, message.appId));
  return table;
};

/**
 * @param {{ ready: Promise<unknown>, deps: Record<string, any> }} input
 */
export const makeVaultKernelRoutes = ({ ready, deps }) => {
  const legacy = makeVaultRoutes(deps);
  return Object.freeze(Object.fromEntries(VAULT_KERNEL_ROUTE_NAMES.map((name) => [
    name,
    async (/** @type {any} */ message = {}) => {
      await ready;
      return legacy[name](message);
    },
  ])));
};

/** @param {{ session: { sessionGet: (k: string) => Promise<any>, sessionSet: (k: string, v: any) => Promise<void> }, key?: string }} deps */
export const createVaultLockEpoch = ({ session, key = 'vaultLockEpoch.v1' }) => {
  /** @type {number | null} */ let epoch = null;
  let loaded = false, broken = false, needWrite = false, floor = 0, pending = 0, tail = Promise.resolve();
  /** @param {() => Promise<number | null>} op */
  const enqueue = (op) => {
    const next = tail.then(op, op);
    tail = next.then(() => undefined, () => undefined);
    return next;
  };
  const fail = () => (loaded = broken = true, epoch = null);
  const read = async () => {
    const raw = await session.sessionGet(key);
    return raw === undefined ? 0 : (Number.isSafeInteger(raw) && raw >= 0 ? raw : null);
  };
  const writeBump = async () => {
    needWrite = true;
    try {
      const base = loaded && !broken && epoch !== null ? epoch : await read();
      if (base === null) return fail();
      const next = Math.max(base, floor) + 1;
      await session.sessionSet(key, next);
      loaded = true; broken = false; needWrite = false; floor = next;
      return (epoch = next);
    } catch { return fail(); }
  };
  const ensure = async () => {
    if (needWrite) return writeBump();
    if (broken) return null;
    if (!loaded) {
      try {
        const v = await read();
        if (v === null) return fail();
        loaded = true; epoch = v; floor = Math.max(floor, v);
      } catch { return fail(); }
    }
    return epoch;
  };
  /** @returns {Promise<number | null>} */
  const current = () => enqueue(ensure).then((v) => (pending > 0 ? current() : v));
  return Object.freeze({
    load: () => enqueue(ensure),
    bump: () => {
      pending += 1;
      return enqueue(async () => {
        try { return await writeBump(); }
        finally { pending -= 1; }
      });
    },
    current,
  });
};

/**
 * Keep the nonsecret first-paint index coherent even when a vault mutation
 * rejects after partial storage work. Failed lock uses cached authority to
 * avoid reacquiring its retiring host. Reconciliation preserves the route error.
 *
 * @param {{routes:Record<string,(message?:any)=>Promise<any>>,posture:any,vault:any,pushState:(authority?:any)=>any,vaultStateMeta?:()=>Promise<Record<string,unknown>>|Record<string,unknown>,lockCleanup?:()=>string|null}} input
 */
export const makeIndexedVaultRoutes = ({ routes, posture, vault, pushState, vaultStateMeta, lockCleanup }) => {
  const buildVault = async (/** @type {any} */ base) => {
    const meta = await vaultStateMeta?.();
    return { ...base, ...vault.snapshot?.(), ...meta, lockCleanup: lockCleanup?.() ?? null };
  };
  return Object.freeze(Object.fromEntries(Object.entries(routes).map(([name, handler]) => [
    name,
    async (/** @type {any} */ message = {}) => {
      const indexed = posture.snapshot() ?? await posture.read();
      if (name === PRF_STATUS_ROUTE && indexed?.initialized === false
          && !vault.isInitialized()) {
        return message?.includeVault
          ? { ok: true, enrolled: false, vault: await buildVault(vault.snapshot()) }
          : { ok: true, enrolled: false };
      }
      try {
        const result = await handler(message);
        const discoveredExistingVault = (name === 'vault/initialize'
          || name === 'vault/initializeWithPasskey')
          && result?.error === 'already-initialized';
        let status = null;
        if (name !== 'vault/lock' && (result?.ok === true || discoveredExistingVault)) {
          status = await vault.status();
          await posture.write(status);
        }
        if (name === PRF_STATUS_ROUTE && message?.includeVault && result?.ok === true) {
          return { ...result, vault: await buildVault({ ...result.vault, ...status }) };
        }
        return result;
      } catch (cause) {
        let authority;
        try {
          authority = name === 'vault/lock' ? vault.snapshot() : await vault.status();
          await posture.write(authority);
        }
        catch (error) { console.error('[kernel] vault posture reconciliation failed', error); }
        try { await Promise.resolve(pushState(name === 'vault/lock' && authority?.locked ? authority : undefined)); }
        catch (error) { console.error('[kernel] vault state reconciliation failed', error); }
        throw cause;
      }
    },
  ])));
};

/** @param {unknown} value @param {number} fallback */
export const resolveVaultAutoLockMs = (value, fallback) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;

const KERNEL_OUTCOME_UNKNOWN_MESSAGE = 'Peerd could not confirm whether the requested change '
  + 'finished. Refresh to reconcile before trying again.';

const unknownOutcome = (outcomeKind = 'unknown') => ({
  error: KERNEL_OUTCOME_UNKNOWN_MESSAGE, outcomeKnown: false, outcomeKind, retryable: false,
});

/** @param {Record<string, unknown>} reply */
const normalizeKernelReply = (reply) => reply?.ok === false && reply?.outcomeKnown === false
  ? { ...reply, ...unknownOutcome(/** @type {string} */ (reply.outcomeKind ?? 'unknown')) } : reply;

/** @param {unknown} cause */
const kernelRouteFailure = (cause) => {
  const error = /** @type {{code?:unknown,message?:unknown,outcomeKnown?:unknown}} */ (cause);
  const code = typeof error?.code === 'string'
      && /^[a-z0-9][a-z0-9-]{0,127}$/.test(error.code)
    ? error.code : null;
  const message = typeof error?.message === 'string'
    ? error.message.slice(0, 256) : String(cause).slice(0, 256);
  return {
    ok: false,
    error: message,
    ...(code ? { code } : {}),
    ...(error?.outcomeKnown === false
      ? unknownOutcome()
      : {}),
  };
};

/** @param {any} deps */
export const makeVaultKernelMessageHandler = ({
  routes, trusted, humanUi, humanRoutes = new Set(VAULT_KERNEL_HUMAN_ROUTE_NAMES),
  routeProvenance = new Map(),
  bindReply = (/** @type {any} */ reply) => reply,
  isVaultLocked,
}) => (
  /** @type {any} */ message,
  /** @type {any} */ sender,
  /** @type {(reply: any) => void} */ sendResponse,
) => {
  if (!message || typeof message.type !== 'string') {
    sendResponse({ ok: false, error: 'malformed-message' });
    return false;
  }
  const exactProvenance = routeProvenance.get(message.type);
  if (!trusted(sender) && !(exactProvenance && exactProvenance(sender, message))) {
    sendResponse({ ok: false, error: 'untrusted-sender' });
    return false;
  }
  if ((exactProvenance && !exactProvenance(sender, message))
      || (!exactProvenance && humanRoutes.has(message.type) && !humanUi(sender))) {
    sendResponse({ ok: false, error: 'vault-route-unauthorized-sender' });
    return false;
  }
  const route = routes[message.type];
  if (!route) return false;
  const settle = (/** @type {Record<string, unknown>} */ reply) =>
    Promise.resolve(bindReply(normalizeKernelReply(reply))).then((bound) => sendResponse(
      message.type === PRF_STATUS_ROUTE && message.includeVault && bound?.ok === true
        && bound.vault && typeof bound.vault === 'object' && isVaultLocked?.() === true
        ? Object.freeze({ ...bound, vault: { ...bound.vault, locked: true } }) : bound,
    ), () => sendResponse({
      ok: false,
      code: 'kernel-generation-retired',
      ...unknownOutcome('transport-lost'),
    }));
  // Exact routes refine the immutable browser sender after ingress admission.
  Promise.resolve(route(message, sender)).then(
    (reply) => settle(reply ?? { ok: true }),
    (error) => settle(kernelRouteFailure(error)),
  );
  return true;
};

/** @param {any} deps */
export const prepareVaultKernel = async ({
  applyPosture, readSettings, setAutoLockMs, attemptResume, defaultAutoLockMs,
}) => {
  const posture = await applyPosture();
  const settings = await readSettings().catch(() => null);
  const autoLockMs = resolveVaultAutoLockMs(
    settings?.vaultAutoLockMs,
    defaultAutoLockMs,
  );
  await setAutoLockMs(autoLockMs);
  const resumed = await attemptResume();
  return Object.freeze({ posture, autoLockMs, resumed });
};
