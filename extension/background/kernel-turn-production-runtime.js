// @ts-check

import { createKernelTurnRuntime } from './kernel-turn-runtime.js';

export const KERNEL_TURN_RELAY_ROUTE_NAMES = Object.freeze([
  'a2a/call', 'actors/list', 'actors/call', 'site-fetch/call',
]);

const requiredFunction = (/** @type {Record<string,any>} */ value, /** @type {string} */ key) => {
  if (typeof value?.[key] !== 'function') {
    throw new TypeError(`kernel-turn-production-${key}-invalid`);
  }
};

/** @param {any} deps */
export const createKernelTurnProductionRuntime = async (deps) => {
  if (!deps?.seams || !deps.browser || !deps.idb || !deps.kv || !deps.sessionCache
      || !deps.vault || !deps.auditLog || !deps.settingsStore || !deps.uiPorts
      || !deps.factories || !deps.goal || !deps.custody?.shared
      || typeof deps.custody.bindActorRuntime !== 'function'
      || typeof deps.custody.isActivityStopSender !== 'function') {
    throw new TypeError('kernel-turn-production-config-invalid');
  }
  for (const key of [
    'makeDriverDeps', 'makeRouteDeps', 'makeActorRuntime',
    'makeDriver', 'makeGoals',
  ]) {
    requiredFunction(deps.factories, key);
  }
  if (!Number.isSafeInteger(deps.factories.goalMaxIterations)
      || deps.factories.goalMaxIterations < 1
      || typeof deps.factories.composeAuthority?.authorize !== 'function'
      || typeof deps.factories.composeAuthority?.handleKernelCall !== 'function') {
    throw new TypeError('kernel-turn-production-goalMaxIterations-invalid');
  }
  /** @type {any} */
  let runtime = null;
  const shared = deps.custody.shared;
  const actorRuntime = await deps.factories.makeActorRuntime(shared);
  if (!actorRuntime || typeof actorRuntime.actorCount !== 'function'
      || typeof actorRuntime.actorOverview !== 'function') {
    throw new TypeError('kernel-turn-production-actors-invalid');
  }
  const driverDeps = deps.factories.makeDriverDeps({ ...shared, actorRuntime });
  const routeDeps = deps.factories.makeRouteDeps({ ...shared, actorRuntime });
  if (!driverDeps || !routeDeps?.turn || !routeDeps?.session || !routeDeps?.isolation) {
    throw new TypeError('kernel-turn-production-deps-invalid');
  }
  const relays = {
    ...(actorRuntime.relays ?? {}),
    sessions: shared.sessions,
    turnSlots: shared.turnSlots,
    pageActivity: shared.pageActivity,
    isActivityStopSender: deps.custody.isActivityStopSender,
    activeGoalStates: () => runtime?.goalRunner.activeStates?.() ?? [],
    resumeRecovery: async (/** @type {string|null} */ currentSessionId) => {
      // Goal recovery must claim its durable runs before ordinary interrupted-
      // turn recovery checks goalActiveFor, or one chat can be driven twice.
      await relays.resumeSchedules();
      if (!runtime) throw new Error('kernel-turn-production-runtime-not-ready');
      await runtime.maybeAutoResume(currentSessionId);
    },
  };
  if (!relays.scriptRuns || !relays.sessions) {
    throw new TypeError('kernel-turn-production-relay-state-invalid');
  }
  if (!relays.engineReady || typeof relays.engineReady.then !== 'function') {
    throw new TypeError('kernel-turn-production-engine-ready-invalid');
  }
  if (!relays.relayRoutes || KERNEL_TURN_RELAY_ROUTE_NAMES.some(
    (name) => typeof relays.relayRoutes[name] !== 'function',
  )) {
    throw new TypeError('kernel-turn-production-relay-routes-invalid');
  }
  for (const key of [
    'validateGeneration', 'retireStale',
    'actorSnapshot', 'actorSnapshots', 'appActorChat', 'activeGoalStates',
    'broadcastAgentTab', 'onUiConnect',
    'showWebTabHint', 'isDrivenSource', 'webActorSessionForTab',
    'resumeSchedules', 'resumeRecovery',
  ]) {
    if (typeof relays[key] !== 'function') {
      throw new TypeError(`kernel-turn-production-relay-${key}-invalid`);
    }
  }
  for (const key of [
    'onCreated', 'onUpdated', 'onRemoved', 'onActivated',
    'onNavigationTarget', 'onBeforeRequest', 'reconcile',
  ]) {
    if (typeof relays.eventOwners?.[key] !== 'function') {
      throw new TypeError(`kernel-turn-production-event-${key}-invalid`);
    }
  }
  const releaseCustody = deps.custody.bindActorRuntime(actorRuntime);
  try {
    const turnRuntime = createKernelTurnRuntime({
      seams: deps.seams,
      turnDriverDeps: { ...driverDeps, ...shared },
      turnRouteDeps: {
        ...routeDeps.turn,
        ...shared,
        ...(typeof deps.captureUnlockAuthority === 'function'
          ? { captureUnlockAuthority: deps.captureUnlockAuthority } : {}),
      },
      sessionDeps: { ...routeDeps.session, ...shared },
      isolationDeps: { ...routeDeps.isolation },
      goal: deps.goal,
      ensureReady: deps.ensureReady,
      actorProjection: actorRuntime,
      relays,
      makeDriver: deps.factories.makeDriver,
      makeGoals: deps.factories.makeGoals,
      goalMaxIterations: deps.factories.goalMaxIterations,
      onClose: async () => {
        await releaseCustody();
        await actorRuntime.close?.();
        await deps.onClose?.();
      },
    });
    runtime = Object.freeze({
      ...turnRuntime,
      composeAuthority: deps.factories.composeAuthority,
    });
  } catch (cause) {
    await releaseCustody();
    await actorRuntime.close?.();
    throw cause;
  }
  return runtime;
};
