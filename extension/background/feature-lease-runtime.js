// @ts-check

import {
  createFeatureLeaseCoordinator,
  FEATURE_LEASE_INTENT_KEY,
  FEATURE_LEASE_SCOPES,
  LOCK_RETAINED_LEASE_SCOPES,
  VAULT_FREE_LEASE_SCOPES,
} from './feature-lease-coordinator.js';
import {
  FEATURE_LEASE_HOST_PROTOCOL,
  OFFSCREEN_FEATURE_LEASE_SCOPES,
} from '../shared/feature-lease-protocol.js';
import { makeSerialLane, withDeadline } from '../shared/cold-util.js';

const OFFSCREEN_SCOPES = new Set(OFFSCREEN_FEATURE_LEASE_SCOPES);
const VAULT_FREE = new Set(VAULT_FREE_LEASE_SCOPES);
const LOCK_RETAINED = new Set(LOCK_RETAINED_LEASE_SCOPES);
export const FEATURE_HOST_RETIREMENT_KEY = 'feature-leases.host-retirement.v1';
const HOST_RETIREMENT_SCHEMA = 1;
const LEASE_KEYS = Object.freeze([
  'schema', 'scope', 'leaseId', 'generation', 'buildId', 'bootId',
  'kernelEpoch', 'hostEpoch',
]);
const leaseCapability = (/** @type {any} */ result) => Object.freeze(
  Object.fromEntries(LEASE_KEYS.map((key) => [key, result[key]])),
);

/**
 * @param {Object} deps
 * @param {import('../shared/kernel-identity.js').KernelIdentity} deps.identity
 * @param {{get:(key:string)=>Promise<any>,set:(key:string,value:any)=>Promise<void>}} deps.store
 * @param {(scope:string)=>Promise<void>} deps.ensureOffscreen
 * @param {()=>Promise<boolean>|boolean} deps.hasOffscreen
 * @param {()=>Promise<void>} deps.closeOffscreen
 * @param {(message:any)=>Promise<any>} deps.sendHostMessage
 * @param {(ms:number)=>Promise<void>} [deps.wait]
 * @param {number} [deps.hostStatusTimeoutMs]
 * @param {number} [deps.hostEffectTimeoutMs]
 * @param {number} [deps.recoveryAttempts]
 * @param {typeof setTimeout} [deps.setTimeoutFn]
 * @param {typeof clearTimeout} [deps.clearTimeoutFn]
 * @param {() => string} [deps.newId]
 * @param {boolean} [deps.vaultUnlocked]
 */
export const createProductionFeatureLeaseRuntime = ({
  identity,
  store,
  ensureOffscreen,
  hasOffscreen,
  closeOffscreen,
  sendHostMessage,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  hostStatusTimeoutMs = 500,
  hostEffectTimeoutMs = 15_000,
  recoveryAttempts = 6,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  newId,
  vaultUnlocked = false,
}) => {
  if (!Number.isFinite(hostStatusTimeoutMs) || hostStatusTimeoutMs <= 0
      || !Number.isFinite(hostEffectTimeoutMs) || hostEffectTimeoutMs <= 0
      || !Number.isSafeInteger(recoveryAttempts) || recoveryAttempts < 1
      || recoveryAttempts > 12) {
    throw new TypeError('feature-lease-host-timeout-invalid');
  }
  /** @template T @param {()=>Promise<T>|T} operation @param {number} timeoutMs @param {string} phase */
  const hostDeadline = (operation, timeoutMs, phase) => withDeadline(
    operation, timeoutMs, () => {
      const error = /** @type {Error & {code?:string,outcomeKnown?:boolean}} */ (
        new Error(`feature lease host ${phase} timed out`)
      );
      error.code = `feature-lease-host-${phase}-timeout`;
      error.outcomeKnown = phase === 'status';
      return error;
    }, setTimeoutFn, clearTimeoutFn,
  );
  const hostStatus = (/** @type {()=>Promise<any>|any} */ operation) =>
    hostDeadline(operation, hostStatusTimeoutMs, 'status');
  const hostEffect = (/** @type {()=>Promise<any>|any} */ operation,
    /** @type {'start'|'stop'|'close'|'ensure'} */ phase) =>
    hostDeadline(operation, hostEffectTimeoutMs, phase);
  const retirementStore = (/** @type {()=>Promise<any>} */ operation) => withDeadline(
    operation, hostEffectTimeoutMs,
    () => Object.assign(new Error('feature-host-retirement-store-timeout'), {
      code: 'feature-host-retirement-store-timeout', outcomeKnown: false,
    }),
    setTimeoutFn, clearTimeoutFn,
  );
  /** @type {Map<string, number>} */
  const scopeUsers = new Map();
  /** @type {Set<string>} */
  const durableScopes = new Set();
  const hostLane = makeSerialLane();
  /** @type {{schema:1,buildId:string,hostEpoch:string,reason:string}|null} */
  let hostRetirement = null;
  let hostRetirementLoaded = false;
  /** @type {Map<string, number>} */
  const retryTokens = new Map();
  /** @type {string|null} */
  let residentHostEpoch = null;
  const cancelRecovery = (/** @type {string} */ scope) => {
    retryTokens.set(scope, (retryTokens.get(scope) ?? 0) + 1);
  };
  const waitForHostClose = async () => {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const present = await hostStatus(hasOffscreen).catch(() => true);
      if (!present) return;
      await wait(25);
    }
    throw Object.assign(new Error('feature-lease-host-close-timeout'), {
      code: 'feature-lease-host-close-timeout', outcomeKnown: false,
    });
  };

  const parseHostRetirement = (/** @type {any} */ value) => {
    if (value == null) return null;
    if (value?.schema !== HOST_RETIREMENT_SCHEMA
        || typeof value?.buildId !== 'string' || value.buildId.length < 8
        || typeof value?.hostEpoch !== 'string' || value.hostEpoch.length < 8
        || typeof value?.reason !== 'string' || value.reason.length < 1
        || value.reason.length > 160) {
      throw Object.assign(new Error('feature-host-retirement-record-invalid'), {
        code: 'feature-host-retirement-record-invalid', outcomeKnown: false,
      });
    }
    return Object.freeze({
      schema: /** @type {1} */ (HOST_RETIREMENT_SCHEMA),
      buildId: value.buildId,
      hostEpoch: value.hostEpoch,
      reason: value.reason,
    });
  };

  const readRetirement = async () => {
    if (hostRetirementLoaded) return hostRetirement;
    try {
      hostRetirement = parseHostRetirement(await retirementStore(
        () => store.get(FEATURE_HOST_RETIREMENT_KEY),
      ));
      hostRetirementLoaded = true;
      return hostRetirement;
    } catch (cause) {
      hostRetirementLoaded = false;
      throw Object.assign(new Error('feature-host-retirement-read-failed', { cause }), {
        code: 'feature-host-retirement-read-failed', outcomeKnown: false,
      });
    }
  };

  /** @param {string} hostEpoch @param {string} reason */
  const writeRetirement = async (hostEpoch, reason) => {
    if (typeof hostEpoch !== 'string' || hostEpoch.length < 8
        || typeof reason !== 'string' || reason.length < 1 || reason.length > 160) {
      throw new TypeError('feature-host-retirement-invalid');
    }
    const existing = await readRetirement();
    if (existing && existing.hostEpoch !== hostEpoch) {
      throw Object.assign(new Error('feature-host-retirement-conflict'), {
        code: 'feature-host-retirement-conflict', outcomeKnown: false,
      });
    }
    if (existing) return existing;
    const record = Object.freeze({
      schema: /** @type {1} */ (HOST_RETIREMENT_SCHEMA),
      buildId: identity.buildId,
      hostEpoch,
      reason,
    });
    try {
      await retirementStore(() => store.set(FEATURE_HOST_RETIREMENT_KEY, record));
    }
    catch (cause) {
      hostRetirementLoaded = false;
      throw Object.assign(new Error('feature-host-retirement-write-failed', { cause }), {
        code: 'feature-host-retirement-write-failed', outcomeKnown: false,
      });
    }
    hostRetirement = record;
    hostRetirementLoaded = true;
    return record;
  };

  /** @param {string} hostEpoch */
  const clearRetirement = async (hostEpoch) => {
    const existing = await readRetirement();
    if (!existing) return false;
    if (existing.hostEpoch !== hostEpoch) {
      throw Object.assign(new Error('feature-host-retirement-conflict'), {
        code: 'feature-host-retirement-conflict', outcomeKnown: false,
      });
    }
    try {
      await retirementStore(() => store.set(FEATURE_HOST_RETIREMENT_KEY, null));
    }
    catch (cause) {
      hostRetirementLoaded = false;
      throw Object.assign(new Error('feature-host-retirement-clear-failed', { cause }), {
        code: 'feature-host-retirement-clear-failed', outcomeKnown: false,
      });
    }
    hostRetirement = null;
    hostRetirementLoaded = true;
    return true;
  };

  const readHost = async (/** @type {boolean} */ create,
    /** @type {string} */ scope = 'controller') => {
    if (create) await hostEffect(() => ensureOffscreen(scope), 'ensure');
    else if (!await hostStatus(hasOffscreen)) return null;
    const query = () => hostStatus(() => sendHostMessage({
      type: 'feature-lease/host-status', protocol: FEATURE_LEASE_HOST_PROTOCOL,
    }));
    const valid = () => reply?.ok === true
      && reply.protocol === FEATURE_LEASE_HOST_PROTOCOL
      && reply.buildId === identity.buildId
      && typeof reply.hostEpoch === 'string';
    const incompatible = () => reply?.ok === true
      && (reply.protocol !== FEATURE_LEASE_HOST_PROTOCOL
        || reply.buildId !== identity.buildId
        || typeof reply.hostEpoch !== 'string');
    /** @type {any} */
    let reply = null;
    // why: Chrome exposes the new offscreen context before its module has
    // connected the exact control Port. Wait through that real startup gap.
    const attempts = create ? 40 : 1;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      reply = await query().catch(() => null);
      if (valid() || incompatible()) break;
      if (attempt + 1 < attempts) await wait(25);
    }
    if (!valid() && create && incompatible()) {
      await hostEffect(closeOffscreen, 'close').catch(() => {});
      await hostEffect(() => ensureOffscreen(scope), 'ensure');
      reply = await query().catch(() => null);
    }
    if (!valid()) {
      throw new Error('feature-lease-host-status-invalid');
    }
    residentHostEpoch = reply.hostEpoch;
    return /** @type {any} */ (reply);
  };

  const offscreenDispatcher = {
    prepare: (/** @type {any} */ lease) => ({
      dispatch: async () => hostEffect(() => sendHostMessage({
        type: 'feature-lease/host-start',
        protocol: FEATURE_LEASE_HOST_PROTOCOL,
        lease,
      }), 'start'),
    }),
    stop: async (/** @type {any} */ lease) => hostEffect(() => sendHostMessage({
      type: 'feature-lease/host-stop',
      protocol: FEATURE_LEASE_HOST_PROTOCOL,
      lease,
    }), 'stop'),
  };

  /** @type {Record<string, any>} */
  const dispatchers = {};
  for (const scope of FEATURE_LEASE_SCOPES) {
    dispatchers[scope] = offscreenDispatcher;
  }

  const coordinator = createFeatureLeaseCoordinator({
    identity,
    store,
    dispatchers,
    resolveHostEpoch: async (scope) => {
      if (!OFFSCREEN_SCOPES.has(scope)) return `kernel:${scope}:${identity.kernelEpoch}`;
      return (await readHost(true, scope)).hostEpoch;
    },
    ...(newId ? { newId } : {}),
    vaultUnlocked,
  });

  const stopOrphans = async (
    /** @type {Iterable<string>} */ scopes,
  ) => {
    const status = await readHost(false).catch(() => null);
    if (!status) return [];
    const wanted = new Set(scopes);
    const active = coordinator.snapshot().leases;
    const results = [];
    for (const lease of status.leases ?? []) {
      const cur = active[lease?.scope];
      if (!wanted.has(lease?.scope) || (cur?.status === 'active'
          && cur.leaseId === lease.leaseId && cur.generation === lease.generation
          && cur.hostEpoch === lease.hostEpoch)) continue;
      results.push(await hostEffect(() => sendHostMessage({
        type: 'feature-lease/host-stop',
        protocol: FEATURE_LEASE_HOST_PROTOCOL,
        lease,
      }), 'stop').catch((cause) => ({
        ok: false,
        error: cause instanceof Error ? cause.message : String(cause),
      })));
    }
    return results;
  };

  /** @param {string} hostEpoch */
  const retireHost = async (hostEpoch) => {
    const attempts = Math.min(3, recoveryAttempts);
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const present = await hostStatus(hasOffscreen).catch(() => null);
      if (present === false) {
        coordinator.confirmHostRetired(hostEpoch);
        if (residentHostEpoch === hostEpoch) residentHostEpoch = null;
        return true;
      }
      const status = present === true ? await readHost(false).catch(() => null) : null;
      const observedEpoch = status?.hostEpoch ?? residentHostEpoch;
      if (typeof observedEpoch === 'string' && observedEpoch !== hostEpoch) {
        coordinator.confirmHostRetired(hostEpoch);
        return false;
      }
      if (observedEpoch !== hostEpoch) return false;
      await hostEffect(closeOffscreen, 'close').catch(() => {});
      try {
        await waitForHostClose();
        coordinator.confirmHostRetired(hostEpoch);
        if (residentHostEpoch === hostEpoch) residentHostEpoch = null;
        return true;
      } catch (cause) {
        if (attempt + 1 >= attempts) throw cause;
        await wait(Math.min(500, 50 * (2 ** attempt)));
      }
    }
    return false;
  };

  const retireError = (/** @type {string} */ code, /** @type {unknown} */ cause) =>
    Object.assign(new Error(code, { cause }), { code, outcomeKnown: false });
  /**
   * A durable retirement marker is stronger than an ordinary host-loss hint:
   * an unreadable status cannot prove that the effectful renderer disappeared,
   * so close the one physical offscreen realm and verify its absence.
   * @param {string} hostEpoch
   */
  const retireMarked = async (hostEpoch) => {
    const attempts = Math.min(3, recoveryAttempts);
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const present = await hostStatus(hasOffscreen).catch(() => null);
      if (present === false) {
        coordinator.confirmHostRetired(hostEpoch);
        if (residentHostEpoch === hostEpoch) residentHostEpoch = null;
        return true;
      }
      const status = present === true ? await readHost(false).catch(() => null) : null;
      if (typeof status?.hostEpoch === 'string' && status.hostEpoch !== hostEpoch) {
        coordinator.confirmHostRetired(hostEpoch);
        return false;
      }
      try {
        await hostEffect(closeOffscreen, 'close');
        await waitForHostClose();
        coordinator.confirmHostRetired(hostEpoch);
        if (residentHostEpoch === hostEpoch) residentHostEpoch = null;
        return true;
      } catch (cause) {
        if (attempt + 1 >= attempts) throw retireError('feature-host-retirement-failed', cause);
        await wait(Math.min(500, 50 * (2 ** attempt)));
      }
    }
    return false;
  };

  const settleRetirement = async () => {
    await coordinator.ready;
    let record;
    try { record = await readRetirement(); }
    catch (cause) {
      if (/** @type {any} */ (cause)?.cause?.code
          !== 'feature-host-retirement-record-invalid') throw cause;
      // why: a malformed write-ahead marker cannot identify one generation.
      // Retire the single physical realm before clearing it; deleting the
      // marker first could admit work beside an untracked effectful host.
      const attempts = Math.min(3, recoveryAttempts);
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        const present = await hostStatus(hasOffscreen).catch(() => null);
        if (present !== false) {
          await hostEffect(closeOffscreen, 'close').catch(() => {});
          try { await waitForHostClose(); }
          catch (retirementCause) {
            if (attempt + 1 < attempts) {
              await wait(Math.min(500, 50 * (2 ** attempt)));
              continue;
            }
            throw retireError('feature-host-retirement-failed', retirementCause);
          }
        }
        try {
          await retirementStore(() => store.set(FEATURE_HOST_RETIREMENT_KEY, null));
        } catch (clearCause) {
          hostRetirementLoaded = false;
          throw retireError('feature-host-retirement-clear-failed', clearCause);
        }
        hostRetirement = null;
        hostRetirementLoaded = true;
        residentHostEpoch = null;
        return Object.freeze({ ok: true, retired: true, malformed: true });
      }
      throw new Error('feature-host-retirement-failed');
    }
    if (!record) return Object.freeze({ ok: true, retired: false });
    await retireMarked(record.hostEpoch);
    await clearRetirement(record.hostEpoch);
    return Object.freeze({ ok: true, retired: true, hostEpoch: record.hostEpoch });
  };

  const ensureHostRetirement = () => hostLane(settleRetirement);

  /** @param {string} hostEpoch @param {string} [reason] */
  const armHostRetirement = (hostEpoch, reason = 'dweb-reseed-in-flight') =>
    hostLane(async () => {
      await coordinator.ready;
      await settleRetirement();
      return writeRetirement(hostEpoch, reason);
    });

  /** @param {string} hostEpoch */
  const disarmHostRetirement = (hostEpoch) => hostLane(async () => {
    await coordinator.ready;
    return clearRetirement(hostEpoch);
  });

  const closeIdleHost = async () => {
    const present = await hostStatus(hasOffscreen).catch(() => null);
    if (present === false) return false;
    const status = present === true ? await readHost(false).catch(() => null) : null;
    if (status && (status.leases?.length ?? 0) > 0) return false;
    // why: startup publishes its lease only when settled. An empty host snapshot
    // can still contain starting scopes; closing it would cancel unrelated work.
    if (Object.entries(coordinator.snapshot().leases).some(([scope, lease]) =>
      OFFSCREEN_SCOPES.has(scope) && ['starting', 'active'].includes(lease.status))) return false;
    const exactEpoch = status?.hostEpoch ?? residentHostEpoch;
    return typeof exactEpoch === 'string' ? retireHost(exactEpoch) : false;
  };

  /** @param {string} hostEpoch @param {readonly any[]} affected */
  const recoverDurable = async (hostEpoch, affected) => {
    if (!affected.length) return Object.freeze({ hostEpoch, affected, results: [] });
    const work = new Map();
    const pending = new Set();
    /** @param {readonly any[]} items */
    const enqueue = (items) => {
      for (const { scope, durable } of items) {
        if (!durable) continue;
        if (!work.has(scope)) {
          const token = (retryTokens.get(scope) ?? 0) + 1;
          retryTokens.set(scope, token);
          work.set(scope, { token, attempts: 0 });
        }
        pending.add(scope);
      }
    };
    enqueue([...affected].sort((a, b) =>
      Number(b.scope === 'vault-authority') - Number(a.scope === 'vault-authority')));
    while (pending.size) {
      // why: every replacement needs its vault before dweb can read identity.
      const scope = pending.has('vault-authority')
        ? 'vault-authority' : pending.values().next().value;
      pending.delete(scope);
      const state = work.get(scope);
      const posture = coordinator.snapshot();
      const cancelled = retryTokens.get(scope) !== state.token
        || (posture.locked && !VAULT_FREE.has(scope))
        || posture.disabled.includes(scope);
      if (cancelled || state.attempts >= recoveryAttempts) {
        state.result = Object.freeze({ ok: false, outcomeKnown: true, scope,
          code: `feature-lease-recovery-${cancelled ? 'cancelled' : 'exhausted'}` });
        continue;
      }
      const attempt = state.attempts++;
      state.result = await acquireUnsafe(scope, { reason: 'host-replaced' });
      if (state.result?.ok) continue;
      pending.add(scope);
      if (state.result?.outcomeKnown === false) {
        // why: retire unknown starts even beside a live vault. Preserve retry
        // budgets and cancellation tokens across replacement realms.
        for (const retirement of await hostLane(retirePoisoned)) {
          enqueue(retirement.affected);
        }
      } else await closeIdleHost();
      await wait(Math.min(2_000, 100 * (2 ** attempt)));
    }
    await closeIdleHost();
    return Object.freeze({ hostEpoch, affected,
      results: [...work.values()].map((state) => state.result) });
  };

  const poisonedEpochs = () => [...new Set(Object.entries(coordinator.snapshot().leases)
    .filter(([scope, state]) => OFFSCREEN_SCOPES.has(scope)
      && typeof state?.poisonedHostEpoch === 'string')
    .map(([, state]) => /** @type {string} */ (state.poisonedHostEpoch)))];

  const dropDurable = (/** @type {readonly any[]} */ items) => {
    for (const item of items) durableScopes.delete(item.scope);
  };
  const retirePoisoned = async () => {
    const retirements = [];
    for (const hostEpoch of poisonedEpochs()) {
      const affected = coordinator.hostLost(hostEpoch);
      dropDurable(affected);
      if (affected.length > 0) await retireHost(hostEpoch);
      retirements.push(Object.freeze({ hostEpoch, affected }));
    }
    return retirements;
  };

  /** @param {readonly {hostEpoch:string,affected:readonly any[]}[]} retirements */
  const recoverRetired = async (retirements) => {
    const results = [];
    for (const { hostEpoch, affected } of retirements) {
      results.push(await recoverDurable(hostEpoch, affected));
    }
    return results;
  };

  const finishRevoke = async (/** @type {string} */ scope,
    /** @type {Promise<any>} */ resultPromise) => {
    const result = await resultPromise;
    if (OFFSCREEN_SCOPES.has(scope)) {
      if (result?.outcomeKnown === false) {
        return Object.freeze({ result, retirements: await retirePoisoned() });
      }
      await stopOrphans([scope]);
      await closeIdleHost();
    }
    return Object.freeze({ result, retirements: [] });
  };

  const revokeUnsafe = (/** @type {string} */ scope,
    /** @type {string} */ reason = 'feature-disabled') => {
    durableScopes.delete(scope);
    return finishRevoke(scope, coordinator.revoke(scope, reason));
  };

  const finishLock = async (/** @type {Promise<any[]>} */ resultsPromise) => {
    const results = await resultsPromise;
    const retirements = await retirePoisoned();
    await stopOrphans(OFFSCREEN_FEATURE_LEASE_SCOPES.filter((scope) => !LOCK_RETAINED.has(scope)));
    await closeIdleHost();
    return Object.freeze({ results, retirements });
  };

  const runWithLease = async (/** @type {string} */ scope,
    /** @type {(lease:any)=>Promise<any>|any} */ operation,
    /** @type {any} */ options = {}) => {
    if (!OFFSCREEN_SCOPES.has(scope) || typeof operation !== 'function') {
      throw new TypeError('feature-lease-scoped-operation-invalid');
    }
    scopeUsers.set(scope, (scopeUsers.get(scope) ?? 0) + 1);
    let acquired = false;
    try {
      const lease = await hostLane(async () => {
        await settleRetirement();
        return coordinator.acquire(scope, { ...options, durable: false });
      });
      if (!lease?.ok) {
        if (lease?.outcomeKnown === false) {
          await retireActiveHost('feature-lease-start-outcome-unknown');
        }
        return lease;
      }
      acquired = true;
      return await operation(leaseCapability(lease));
    } finally {
      const remaining = Math.max(0, (scopeUsers.get(scope) ?? 1) - 1);
      if (remaining === 0) scopeUsers.delete(scope);
      else scopeUsers.set(scope, remaining);
      if (acquired && remaining === 0) {
        const finished = await hostLane(async () => {
          if (!durableScopes.has(scope) && (scopeUsers.get(scope) ?? 0) === 0) {
            return revokeUnsafe(scope, 'feature-disabled');
          }
          return null;
        }).catch(() => null);
        if (finished) await recoverRetired(finished.retirements).catch(() => {});
      }
    }
  };

  const rememberDurable = (/** @type {any[]} */ results) => {
    for (const result of results) {
      if (result?.ok && OFFSCREEN_SCOPES.has(result.scope)) durableScopes.add(result.scope);
    }
    return results;
  };

  const retireUnknownStart = (/** @type {any[]} */ results, /** @type {string} */ reason) =>
    results.some((r) => r?.outcomeKnown === false && OFFSCREEN_SCOPES.has(r?.scope))
      ? retireActiveHost(reason) : undefined;

  const acquireUnsafe = async (/** @type {string} */ scope, /** @type {any} */ options = {}) => {
    let result = await coordinator.acquire(scope, { ...options, durable: true });
    if (result?.ok && OFFSCREEN_SCOPES.has(scope)
        && coordinator.snapshot().leases[scope]?.durable !== true) {
      result = await coordinator.acquire(scope, { ...options, durable: true });
    }
    if (result?.ok && OFFSCREEN_SCOPES.has(scope)) durableScopes.add(scope);
    return result?.ok
      ? Object.freeze({ ...result, lease: leaseCapability(result) })
      : result;
  };

  const acquire = async (/** @type {string} */ scope, /** @type {any} */ options = {}) => {
    // why: dweb startup needs a nested vault lease. Release the host lane
    // before its receipt settles; the coordinator still serializes the scope.
    const pending = await hostLane(async () => {
      if (OFFSCREEN_SCOPES.has(scope)) await settleRetirement();
      const result = acquireUnsafe(scope, options);
      if (scope !== 'dweb') await result;
      return { result };
    });
    const result = await pending.result;
    if (!result?.ok && result?.outcomeKnown === false) {
      await retireActiveHost('feature-lease-start-outcome-unknown');
    }
    return result;
  };
  const settleRevoke = async (/** @type {string} */ scope,
    /** @type {Promise<any>} */ result) => {
    const finished = await hostLane(() => finishRevoke(scope, result));
    await recoverRetired(finished.retirements);
    return finished.result;
  };
  const revoke = (/** @type {string} */ scope,
    /** @type {string} */ reason = 'feature-disabled') => {
    cancelRecovery(scope);
    durableScopes.delete(scope);
    const result = coordinator.revoke(scope, reason);
    return settleRevoke(scope, result);
  };
  /** @type {Set<Promise<any>>} */
  const repairs = new Set();
  const trackLoss = (/** @type {Promise<any>} */ work) => {
    repairs.add(work);
    const clear = () => { repairs.delete(work); };
    void work.then(clear, clear);
    return work;
  };
  /** @type {Map<string,Promise<any>>} */
  const disabling = new Map();
  const disable = (/** @type {string} */ scope) => {
    cancelRecovery(scope);
    durableScopes.delete(scope);
    const result = coordinator.disable(scope);
    // why: OFF joins prior vault recovery outside the host lane.
    const finished = Promise.all([
      disabling.get(scope), settleRevoke(scope, result), ...repairs,
    ]).then(async ([, value]) => {
      await Promise.all(repairs);
      return value;
    });
    disabling.set(scope, finished);
    const clear = () => { if (disabling.get(scope) === finished) disabling.delete(scope); };
    void finished.then(clear, clear);
    return finished;
  };
  let lockEpoch = 0;
  const lock = async () => {
    lockEpoch += 1;
    for (const scope of FEATURE_LEASE_SCOPES) {
      if (!LOCK_RETAINED.has(scope)) {
        cancelRecovery(scope);
        durableScopes.delete(scope);
      }
    }
    const results = coordinator.lock();
    const finished = await hostLane(() => finishLock(results));
    await recoverRetired(finished.retirements);
    return finished.results;
  };
  const reconcile = async () => {
    // why: saved dweb recovery must release hostLane before starting scopes.
    await hostLane(settleRetirement);
    const results = rememberDurable(await coordinator.reconcile());
    await retireUnknownStart(results, 'feature-reconcile-start-outcome-unknown');
    await hostLane(async () => {
      const stored = await store.get(FEATURE_LEASE_INTENT_KEY).catch(() => null);
      const intended = new Set((stored?.intents ?? []).map((/** @type {any} */ i) => i?.scope));
      const status = await readHost(false).catch(() => null);
      for (const lease of status?.leases ?? []) {
        if (lease?.orphaned !== true || intended.has(lease.scope)) continue;
        await hostEffect(() => sendHostMessage({
          type: 'feature-lease/host-stop', protocol: FEATURE_LEASE_HOST_PROTOCOL, lease,
        }), 'stop').catch(() => null);
      }
      await closeIdleHost();
    });
    return results;
  };
  const runTransition = async (/** @type {'initialize'|'unlock'|'resume'} */ transition,
    /** @type {{dwebEnabled?:boolean}} */ options = {}) => {
    if (options.dwebEnabled) await hostLane(settleRetirement);
    const results = rememberDurable(await coordinator.runTransition(transition, options));
    await retireUnknownStart(results, 'feature-transition-start-outcome-unknown');
    return results;
  };
  const handleHostLoss = (/** @type {string} */ hostEpoch) => {
    const affected = coordinator.hostLost(hostEpoch);
    dropDurable(affected);
    if (affected.length === 0) return recoverDurable(hostEpoch, affected);
    return trackLoss(hostLane(() => retireHost(hostEpoch))
      .then(() => recoverDurable(hostEpoch, affected)));
  };

  /** @param {string} hostEpoch @param {string|undefined} reason */
  const retireHostEpoch = (hostEpoch, reason) => trackLoss(hostLane(async () => {
    await coordinator.ready;
    await writeRetirement(hostEpoch, reason ?? 'operation-outcome-unknown');
    const affected = coordinator.hostLost(hostEpoch);
    dropDurable(affected);
    await retireMarked(hostEpoch);
    await clearRetirement(hostEpoch);
    return Object.freeze({ hostEpoch, affected });
  }).then(({ hostEpoch: retiredHostEpoch, affected }) =>
    recoverDurable(retiredHostEpoch, affected)));

  const closedReceipt = (/** @type {any} */ hostEpoch, /** @type {readonly any[]} */ affected = [], closed = true) =>
    Object.freeze({ hostEpoch, affected, results: [], closed });
  const retireActiveHost = (/** @type {string|undefined} */ reason) => {
    const snapshot = coordinator.snapshot();
    const entries = Object.entries(snapshot.leases);
    const live = entries.find(([scope, state]) => OFFSCREEN_SCOPES.has(scope)
      && typeof state?.hostEpoch === 'string'
      && ['starting', 'active', 'unknown'].includes(state.status))?.[1];
    const poisoned = entries.find(([scope, state]) => OFFSCREEN_SCOPES.has(scope)
      && typeof state?.poisonedHostEpoch === 'string')?.[1];
    const epoch = live?.hostEpoch ?? poisoned?.poisonedHostEpoch;
    if (typeof epoch !== 'string') {
      return trackLoss(hostLane(async () => {
        const result = await settleRetirement();
        const present = await hostStatus(hasOffscreen).catch(() => null);
        if (present === false) {
          residentHostEpoch = null;
          return closedReceipt('hostEpoch' in result ? result.hostEpoch : null);
        }
        const status = present === true ? await readHost(false).catch(() => null) : null;
        const liveEpoch = typeof status?.hostEpoch === 'string'
          ? status.hostEpoch : residentHostEpoch;
        if (typeof liveEpoch === 'string') {
          await writeRetirement(liveEpoch, reason ?? 'operation-outcome-unknown');
          const affected = coordinator.hostLost(liveEpoch);
          dropDurable(affected);
          const closed = await retireMarked(liveEpoch);
          await clearRetirement(liveEpoch);
          return closedReceipt(liveEpoch, affected, closed);
        }
        await hostEffect(closeOffscreen, 'close');
        await waitForHostClose();
        residentHostEpoch = null;
        return closedReceipt(null);
      }));
    }
    return retireHostEpoch(epoch, reason);
  };

  const staleResume = (/** @type {any} */ reconciled = null) =>
    Object.freeze({ reconciled, transitioned: null, stale: true });
  const resume = async (/** @type {{dwebEnabled?:boolean,isCurrent?:()=>boolean}} */ {
    dwebEnabled = false,
    isCurrent = () => true,
  } = {}) => {
    const myEpoch = lockEpoch;
    const stillCurrent = () => myEpoch === lockEpoch && isCurrent();
    if (!stillCurrent()) return staleResume();
    if (dwebEnabled) {
      await ensureHostRetirement();
      if (!stillCurrent()) return staleResume();
      coordinator.enable('dweb');
    } else {
      await disable('dweb');
      if (!stillCurrent()) return staleResume();
    }
    coordinator.unlock();
    const reconciled = await reconcile();
    if (!stillCurrent()) return staleResume(reconciled);
    const transitioned = await runTransition('resume', { dwebEnabled });
    return Object.freeze({ reconciled, transitioned });
  };

  const bootLocked = async (/** @type {{dwebEnabled?:boolean}} */ { dwebEnabled = false } = {}) => {
    if (dwebEnabled) { await ensureHostRetirement(); coordinator.enable('dweb'); }
    else await disable('dweb');
    const reconciled = await reconcile();
    const started = dwebEnabled ? [await acquire('dweb', { reason: 'feature-demand', durable: true })] : [];
    return Object.freeze({ reconciled, started });
  };

  return Object.freeze({
    ready: coordinator.ready,
    acquire,
    revoke,
    disable,
    enable: coordinator.enable,
    lock,
    bootLocked,
    reconcile,
    runTransition,
    runWithLease,
    handleHostLoss,
    retireHostEpoch,
    retireActiveHost,
    ensureHostRetirement,
    armHostRetirement,
    disarmHostRetirement,
    resume,
    snapshot: coordinator.snapshot,
  });
};
