// @ts-check

import { makeBoundedModuleLoader } from '../shared/bounded-module-load.js';
import { isPrivateOrLocalHost } from '../shared/private-network.js';
import {
  KERNEL_ADMINISTRATIVE_ROUTE_NAMES,
  KERNEL_CREDENTIAL_ROUTE_NAMES,
  KERNEL_DEMAND_SUPPORT_ROUTE_NAMES,
  KERNEL_DWEB_ROUTE_NAMES,
  KERNEL_EXECUTABLE_ROUTE_NAMES,
  KERNEL_REPOSITORY_ROUTE_NAMES,
  KERNEL_SEMANTIC_OWNER_ROUTE_NAMES,
} from '../shared/kernel-feature-route-inventory.js';
import { createKernelAdministrativeControl } from './kernel-administrative-control.js';
import { guardKernelContributorFeedback } from './kernel-contributor-feedback-guard.js';
import { createKernelDemandSupport } from './kernel-demand-support.js';
import { createKernelExecutableControl } from './kernel-executable-owner.js';
import { createKernelExecutableRuntime } from './kernel-executable-runtime.js';
import { createKernelMemoryInitProbe } from './kernel-memory-init-probe.js';
import { createKernelRichEffectAuthority } from './kernel-rich-effect-authority.js';
import { createKernelSemanticRuntime } from './kernel-semantic-runtime.js';
import { createKernelSkillPersistence } from './kernel-skill-persistence.js';
import { createKernelTurnCustody } from './kernel-turn-custody.js';
import { createLocalModelGenerationAuthority } from './local-model-generation-authority.js';
import { makeKernelDemandRoutes } from './kernel-demand-routes.js';
import { createProviderEgressAuthority } from './provider-egress-authority.js';
import { HARDCODED_ALLOWLIST, isRedirect, makeSafeFetch } from '/peerd-egress/background.js';
import { costOf, hasPricing } from '/peerd-provider/background.js';
import { createAuthorityEffectScheduler } from './authority-effect-scheduler.js';
import { createAppDwebAuthority } from './app-dweb-authority.js';
import { refreshDiscoverySetting, userPeerPolicy } from './dweb-peer-policy.js';

const OPTIONAL_CONTROLLER_ROUTES = new Set([
  'provider/test', 'models/options', 'openrouter/models',
  'local-model/catalog', 'local-model/init', 'local-model/probe', 'local-model/status',
]);
// Non-secret App, Contact, and local Repository routes used by Discover,
// Library, New tab, and App tabs while the vault is locked. Remote Git routes
// that may read vault-stored Git credentials stay behind vault.isLocked().
const VAULT_GATED_REPOSITORY_ROUTES = new Set([
  'apps/import-git', 'apps/repository/fetch', 'apps/repository/push',
]);
const UNLOCKED_SEMANTIC_ROUTES = new Set([
  'app/get-meta', 'apps/list', 'apps/favorite', 'apps/open', 'apps/rename',
  'contacts/list',
  ...KERNEL_REPOSITORY_ROUTE_NAMES.filter((name) => !VAULT_GATED_REPOSITORY_ROUTES.has(name)),
]);

/** @param {Record<string,any>} deps */
export const createKernelDemandPlane = (deps) => {
  // why: discovery belongs to the demand owner. Shared kernel startup must not
  // load Chrome-only peer policy into Firefox's otherwise inert cold graph.
  const onSettingsChanged = async (/** @type {Record<string,any>} */ patch) => {
    await deps.onSettingsChanged?.(patch);
    if (deps.dwebEnabled && Object.hasOwn(patch, 'dwebDiscoveryEnabled')) {
      await refreshDiscoverySetting({ browser: deps.browser, settingsStore: deps.settingsStore });
    }
  };
  const authorityScheduler = createAuthorityEffectScheduler();
  /** @type {ReturnType<typeof createAppDwebAuthority>|null} */
  let appDwebAuthority = null;
  const getAppDwebAuthority = () => appDwebAuthority ??= createAppDwebAuthority({
    storage: deps.browser.storage.session,
    tabIds: async (appId) => (await deps.browser.tabs.query({ url: `${deps.appTabUrl}*` }))
      .filter((/** @type {any} */ tab) => {
        try {
          const actual = new URL(tab.url);
          const expected = new URL(deps.appTabUrl);
          return Number.isInteger(tab.id) && actual.origin === expected.origin
            && actual.pathname === expected.pathname
            && actual.hash.slice(1).split('?', 1)[0] === appId;
        } catch { return false; }
      }).map((/** @type {any} */ tab) => tab.id),
    stopTab: async (appId, tabId) => {
      const reply = await deps.browser.tabs.sendMessage(tabId, {
        type: 'app/quiesce', action: 'invalidate-dweb', appId,
      });
      if (!reply?.ok) throw new Error(reply?.error ?? 'App bridge did not stop');
    },
    closeTab: (tabId) => deps.browser.tabs.remove(tabId),
    purgeOwners: async (appId, appGeneration) => {
      if (!deps.dwebEnabled) return;
      // Do not start the network to revoke it. A successor host hydrates the
      // persisted floor before accepting any App room operation.
      const contexts = await deps.browser.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
      if (!contexts.some((/** @type {any} */ context) => context.documentUrl === deps.offscreenUrl)) return;
      const reply = await deps.browser.runtime.sendMessage({
        type: 'dweb/base-host/rotate-app-authority', appId, appGeneration,
      });
      if (!reply?.ok) throw new Error(reply?.error ?? 'App room authority could not be retired');
    },
  });
  const withAppDwebAuthority = (/** @type {string} */ appId,
    /** @type {()=>Promise<any>} */ operation, /** @type {any} */ options = {}) =>
    deps.dwebEnabled ? getAppDwebAuthority().run(appId, operation, options) : operation();
  if (typeof deps.createProductionRuntime !== 'function'
      || !deps.controllerGateway || typeof deps.controllerGateway.withRun !== 'function') {
    throw new TypeError('kernel-demand-plane-config-invalid');
  }
  const reloadApp = async (/** @type {string} */ appId) => {
    const tabs = await deps.browser.tabs?.query?.({ url: `${deps.appTabUrl}*` }) ?? [];
    const tab = tabs.find((/** @type {any} */ candidate) => {
      if (typeof candidate?.url !== 'string') return false;
      try {
        return new URL(candidate.url).hash.slice(1).split('?', 1)[0] === appId;
      } catch { return false; }
    });
    if (typeof tab?.id !== 'number') return false;
    await deps.browser.tabs.reload(tab.id);
    return true;
  };
  const providerSafeFetch = makeSafeFetch({
    getAllowlist: () => {
      let ollamaOrigin = null;
      try { ollamaOrigin = new URL(deps.settingsStore.get().ollamaHost).origin; }
      catch { ollamaOrigin = null; }
      return ollamaOrigin ? [...HARDCODED_ALLOWLIST, ollamaOrigin] : HARDCODED_ALLOWLIST;
    },
    audit: deps.auditLog.append,
  });
  const localModelAuthority = !deps.firefox ? createLocalModelGenerationAuthority({
    featureHost: deps.featureHost,
    offscreenUrl: deps.offscreenUrl,
  }) : undefined;
  const providerEgress = createProviderEgressAuthority({
    safeFetch: providerSafeFetch,
    vault: deps.vault,
    settingsStore: deps.settingsStore,
    localModelAuthority,
  });
  const skillPersistence = createKernelSkillPersistence({
    idbFactory: deps.idbFactory,
    canWrite: () => deps.canWrite('skills'),
    isVaultLocked: () => deps.vault.isLocked(),
    audit: deps.auditLog.append,
    pushState: deps.pushState,
  });
  const withRepositoryHost = async (/** @type {(lease:any)=>Promise<any>} */ operation) => {
    let entered = false;
    const result = await deps.featureHost.runtime.runWithLease('controller', async (
      /** @type {any} */ lease,
    ) => {
      entered = true;
      return operation(lease);
    }, { reason: 'repository-demand' });
    if (entered) return result;
    const refusal = /** @type {any} */ (result);
    const error = /** @type {Error & {code?:string,outcomeKnown?:boolean}} */ (
      new Error(refusal?.code ?? 'repository host unavailable')
    );
    error.code = refusal?.code ?? 'repository-host-unavailable';
    error.outcomeKnown = refusal?.outcomeKnown === true;
    throw error;
  };
  const repositoryAudit = (/** @type {any} */ event) => {
    void deps.auditLog.append(event).catch(() => {});
  };
  const repositoryWebFetch = async (/** @type {string} */ url,
    /** @type {RequestInit} */ init = {}) => {
    const policy = await deps.denylist.ready();
    const target = new URL(url);
    if (target.protocol !== 'https:') {
      throw new Error('Git network request requires https:');
    }
    // why: repository remotes are controller-selected and may carry a bound
    // credential. The authority edge must reject LAN and metadata targets even
    // when the user confirms and the sensitive-origin denylist permits them.
    if (isPrivateOrLocalHost(target.hostname)) {
      throw new Error('Git network request is blocked by the private-network policy');
    }
    if (!policy.ok || deps.denylist.blocks(target.hostname)) {
      throw new Error('Git network request is blocked by the sensitive-origin policy');
    }
    const response = await globalThis.fetch(url, { ...init, redirect: 'manual' });
    // why: MV3 SW redirect:'manual' turns 3xx into type:'opaqueredirect' with status 0.
    if (isRedirect(response) || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel('Git redirects are blocked').catch(() => {});
      throw new Error('Git redirects are blocked');
    }
    repositoryAudit({ type: 'web_fetch', details: {
      origin: target.origin, path: target.pathname, method: init.method ?? 'GET',
    } });
    return response;
  };
  const support = createKernelDemandSupport({
    ...deps,
    onSettingsChanged,
    testProvider: (/** @type {any} */ message) => semanticRoutes['provider/test'](message),
    withAppDwebAuthority,
    denylist: deps.denylist,
    createFirefoxRepositoryClient: deps.firefoxAddon?.createFirefoxRepositoryClient,
    withFirefoxLifetime: (/** @type {()=>Promise<any>} */ operation,
      /** @type {any} */ options) => deps.getFirefoxLifetime()?.run(operation, options)
      ?? operation(),
    withRepositoryHost,
    repositoryWebFetch,
    repositoryAudit,
    retireRepositoryHost: (/** @type {string} */ reason,
      /** @type {string|undefined} */ hostEpoch) => typeof hostEpoch === 'string'
      ? deps.featureHost.runtime.retireHostEpoch(hostEpoch, reason)
      : deps.featureHost.runtime.retireActiveHost(reason),
    reloadApp,
  });
  const turnCustody = createKernelTurnCustody({
    browser: deps.browser,
    idb: deps.idb,
    kv: deps.kv,
    sessionCache: deps.sessionCache,
    vault: deps.vault,
    auditLog: deps.auditLog,
    settingsStore: deps.settingsStore,
    uiPorts: deps.uiPorts,
    pushState: deps.pushState,
    postChatNote: deps.postChatNote,
    onAbort: (/** @type {string} */ sessionId) =>
      deps.confirmation.declineSession?.(sessionId),
  });
  /** @type {any} */
  let controllerOwner = null;
  /** @type {any} */
  let liveProduction = null;
  /** @type {any} */
  let administrativeControl = null;
  /** @type {WeakMap<Record<string,any>,Record<string,any>>} */
  const productionOwners = new WeakMap();
  const controllerRelays = () => liveProduction?.relays ?? null;
  const richEffects = createKernelRichEffectAuthority({
    scriptRuns: deps.scriptRuns,
    sessions: deps.sessions,
    settingsStore: deps.settingsStore,
    vault: deps.vault,
    auditLog: deps.auditLog,
    contextSnapshots: deps.contextSnapshots,
    kv: deps.kv,
    fetchFn: deps.fetchFn,
    providerEgress,
    costOf,
    hasPricing,
  });
  const loadRichOwner = async (/** @type {any} */ seams) => {
    const sourceProjectionGeneration = crypto.randomUUID();
    let sourceProjectionRevision = 0;
    const runtime = await deps.controllerGateway.withRun(() => deps.createProductionRuntime({
      ...deps,
      onSettingsChanged,
      appDwebAuthority: getAppDwebAuthority(),
      authorityScheduler,
      seams,
      turnCustody,
      providerEgress,
      resolveProviderSelection: async (/** @type {string|null} */ sessionId = null) =>
        (await loadControllerOwner()).routes['models/options']({ sessionId }),
      confirmation: deps.confirmation,
      denylist: deps.denylist,
      repositories: support.repositories,
      originPacing: support.originPacing,
      learnedOrigins: support.learnedOrigins,
      reloadApp,
      appCatalog: support.appCatalog,
      bindAppRegistry: support.appCatalog.bindLiveRegistry,
      getDwebLive: async () => deps.getDwebLive(),
      ready: deps.kernelReady,
      settingsReady: deps.vaultReady,
      firefoxActorLifetime: deps.getFirefoxLifetime(),
      normalizeSettingsPatch: support.normalizeSettingsPatch,
      syncDenylistNetwork: deps.networkCustody().sync,
      networkCustody: deps.networkCustody(),
      updateBrowserSourceProjection: (/** @type {unknown} */ bindings,
        /** @type {unknown} */ projection) => deps.updateBrowserSourceProjection(
        bindings, projection, Object.freeze({
          bootId: deps.kernelIdentity.bootId,
          kernelEpoch: deps.kernelIdentity.kernelEpoch,
          generation: sourceProjectionGeneration,
          revision: ++sourceProjectionRevision,
        }),
      ),
      // why: /init semantics already live in the sealed administrative host.
      // The turn ingress reuses that exact finite route instead of assembling a
      // second memory initializer inside the service-worker turn graph.
      runMemoryInit: (/** @type {any} */ message = {}, /** @type {any} */ options = undefined) =>
        administrativeControl?.runMemoryInit?.(message, options)
        ?? Promise.resolve({ ok: false, error: 'memory-init-unavailable' }),
    }));
    const owner = Object.freeze({
      ...runtime,
      sourceProjectionGeneration,
    });
    productionOwners.set(owner.turnRuntime, owner);
    return owner;
  };
  const loadControllerOwner = makeBoundedModuleLoader(async () => {
    if (controllerOwner) return controllerOwner;
    controllerOwner = createKernelSemanticRuntime({
      ...deps,
      appLaunchSessions: turnCustody.shared.sessions,
      withAppDwebAuthority,
      appDwebGeneration: (/** @type {string} */ appId) => getAppDwebAuthority().generation(appId),
      skillPersistence,
      authorityScheduler,
      ready: deps.vaultReady,
      appCatalog: support.appCatalog,
      appFiles: support.appFiles,
      repositories: support.repositories,
      localModels: !deps.firefox,
      authorizeFeatureCall: (/** @type {unknown} */ payload) =>
        administrativeControl?.authorize(payload) ?? null,
      handleFeatureKernelCall: (/** @type {string} */ operation,
        /** @type {unknown} */ payload, /** @type {any} */ context) =>
        administrativeControl?.handleKernelCall(operation, payload, context)
          ?? { ok: false, code: 'kernel-operation-denied', outcomeKnown: true },
      handleRichKernelCall: richEffects.handle,
      providerEgress,
      ensureOffscreen: deps.featureHost.ensureOffscreen,
      loadTurnRuntime: async (/** @type {any} */ seams) =>
        (await loadRichOwner(seams)).turnRuntime,
      withProductionRun: deps.controllerGateway.withRun,
      onTurnRuntimeLoaded: async (/** @type {any} */ runtime, /** @type {any} */ custody) => {
        const owner = productionOwners.get(runtime);
        if (!owner) throw new Error('kernel-production-owner-missing');
        await runtime.relays.eventOwners.reconcile();
        if (!custody.isCurrent() || !custody.publish()) {
          throw new Error('kernel-production-generation-retired');
        }
        await runtime.relays.eventOwners.reconcile();
        if (!custody.isCurrent()) throw new Error('kernel-production-generation-retired');
        deps.bindNetwork(owner.sourceProjectionGeneration);
        liveProduction = owner;
        // why: publish health without waiting for this controller callback.
        void deps.pushState().catch(() => {});
      },
      withControllerLease: (/** @type {()=>any} */ operation) =>
        deps.featureHost.runtime.runWithLease(
          'controller', operation, { reason: 'semantic-demand' },
        ),
      withDirectLifetime: (/** @type {()=>any} */ operation, /** @type {any} */ options) =>
        deps.getFirefoxLifetime()?.run(operation, options) ?? operation(),
      connectDirectController: deps.firefox
        ? deps.firefoxAddon?.connectDirectController : undefined,
    });
    return controllerOwner;
  }, {
    timeoutMs: 15_000,
    loadCode: 'kernel-semantic-runtime-load-failed',
    timeoutCode: 'kernel-semantic-runtime-load-timeout',
  });
  const getControllerRelays = async () => {
    await (await loadControllerOwner()).getRelays();
    const relays = controllerRelays();
    if (!relays) throw new Error('kernel-rich-owner-unavailable');
    return relays;
  };
  const semanticRoutes = makeKernelDemandRoutes({
    names: KERNEL_SEMANTIC_OWNER_ROUTE_NAMES,
    loadCode: 'kernel-semantic-owner-load-failed',
    timeoutCode: 'kernel-semantic-owner-load-timeout',
    interrupt: {
      name: 'agent/stop', guards: ['agent/send'],
      refusal: () => ({
        ok: false,
        error: 'agent-send-stopped-before-dispatch',
        code: 'agent-send-stopped-before-dispatch',
        outcomeKnown: true,
        phase: 'pre-dispatch',
        retryable: false,
      }),
    },
    beforeLoad: async (name) => {
      if (OPTIONAL_CONTROLLER_ROUTES.has(name)) return null;
      if (deps.firefox && ['actor/spawn', 'agent/send'].includes(name)
          && !deps.childGuard().ready()) {
        return {
          ok: false, error: 'Web automation paused. Retry.',
          code: 'firefox-child-custody-unavailable', outcomeKnown: true,
          retryable: true, phase: 'startup',
        };
      }
      try { await deps.vaultReady; }
      catch {
        return {
          ok: false, error: 'Temporarily unavailable. Try again.',
          code: 'kernel-semantic-startup-failed', outcomeKnown: true,
          retryable: true, phase: 'startup',
        };
      }
      if (UNLOCKED_SEMANTIC_ROUTES.has(name)) return null;
      return deps.vault.isLocked() ? { ok: false, error: 'vault-locked' } : null;
    },
    load: async () => (await loadControllerOwner()).routes,
  });
  const getRichOwner = async () => {
    await getControllerRelays();
    if (!liveProduction) throw new Error('kernel-rich-owner-unavailable');
    return liveProduction;
  };
  const validateContributorFeedback = (/** @type {any} */ message) =>
    guardKernelContributorFeedback(message, {
      load: async () => (await getRichOwner()).turnRuntime?.turnDeps,
    });
  const executableOwner = createKernelExecutableControl({
    runtimeId: deps.runtimeId,
    firefox: deps.firefox,
    dweb: deps.dwebEnabled,
    privateTransfer: false,
    captureUnlockAuthority: deps.captureUnlockAuthority,
    createRuntime: createKernelExecutableRuntime,
    loadEngineLive: async () => (await getRichOwner()).executableLive,
    loadActorChatRelays: async () => (await getRichOwner()).relays,
    loadRelayRoutes: async () => {
      const owner = await getRichOwner();
      return { ...owner.relayRoutes, ...owner.relays?.engineRoutes };
    },
    loadTransferLive: async () => (await getRichOwner()).transferLive,
    loadDwebRoutes: async () => (await getRichOwner()).dwebRoutes,
    dispatchRuntimeRelay: async (/** @type {string} */ route,
      /** @type {unknown} */ message) =>
      (await loadControllerOwner()).runtime.relay(route, message),
    owns: {
      home: deps.isHomeSender,
      options: deps.isOptionsSender,
      offscreen: deps.isOffscreenSender,
      app: deps.isAppSender,
    },
    paths: {
      app: deps.appTabUrl,
      notebook: deps.notebookTabUrl,
      vm: deps.vmTabUrl,
      pod: deps.podTabUrl,
      options: deps.optionsUrl,
    },
  });
  const memoryInitProbe = createKernelMemoryInitProbe({
    tabs: deps.browser.tabs,
    scripting: deps.browser.scripting,
    resolveTab: async (/** @type {any} */ tab) => {
      if (typeof tab?.id !== 'number') return null;
      const [identity] = await deps.browser.scripting.executeScript({
        target: { tabId: tab.id }, func: () => globalThis.location.href,
      });
      const current = await deps.browser.tabs.get(tab.id);
      const documentId = /** @type {{documentId?:unknown}|undefined} */ (identity)?.documentId;
      if (typeof documentId !== 'string'
          || typeof identity?.result !== 'string'
          || identity.result !== current?.url) return null;
      return { ...current, peerdDocumentId: documentId };
    },
  });
  administrativeControl = createKernelAdministrativeControl({
    callFeature: async (/** @type {unknown} */ payload, /** @type {any} */ options) =>
      (await loadControllerOwner()).callFeature(payload, options),
    kv: deps.kv,
    idb: deps.idb,
    auditLog: deps.auditLog,
    canWrite: deps.canWrite,
    commitSkill: skillPersistence.commit,
    probeMemoryTab: memoryInitProbe.probeTab,
    listApps: support.appCatalog.list,
    sessionById: (/** @type {string} */ sessionId) => deps.sessions.get(sessionId),
    confirm: deps.confirmation.confirm,
    currentSessionId: () => deps.sessionCache.sessionGet('currentSessionId'),
    assertMemoryInitAllowed: async () => {
      if (deps.vault.isLocked()) throw new deps.VaultLockedError();
      if (!(await deps.denylist.ready()).ok) throw new Error('denylist policy unavailable');
    },
    isVaultLocked: () => deps.vault.isLocked(),
    vaultReady: deps.vaultReady,
    postChatNote: deps.postChatNote,
  });
  const debugRoutes = makeKernelDemandRoutes({
    names: ['debug/originLock'],
    loadCode: 'kernel-debug-owner-load-failed',
    timeoutCode: 'kernel-debug-owner-load-timeout',
    load: async () => ({
      'debug/originLock': (await getControllerRelays()).debugOriginLock,
    }),
  });
  // why: dweb startup reads peer policy before featureHostReady resolves.
  // Serve the authenticated offscreen read from loaded settings (vaultReady)
  // without waiting for network startup or booting the controller runtime.
  const dwebPeerPolicyRoute = deps.dwebEnabled ? {
    'dweb/peer-policy': async (/** @type {any} */ _message, /** @type {any} */ sender) => {
      if (deps.isOffscreenSender?.(sender) !== true) {
        return { ok: false, error: 'offscreen-sender-required', outcomeKnown: true };
      }
      try { await deps.vaultReady; }
      catch { return { ok: false, error: 'dweb-disabled', outcomeKnown: true }; }
      if (!deps.settingsStore.get().dwebEnabled) {
        return { ok: false, error: 'dweb-disabled', outcomeKnown: true };
      }
      try {
        return {
          ok: true,
          policy: await userPeerPolicy(deps.kv).snapshot(),
          discoveryEnabled: deps.settingsStore.get().dwebDiscoveryEnabled === true,
        };
      } catch (error) {
        const value = /** @type {any} */ (error);
        return {
          ok: false,
          error: value?.message ?? String(error),
          ...(typeof value?.code === 'string' ? { code: value.code } : {}),
        };
      }
    },
  } : {};
  const routes = Object.freeze({
    ...support.directRoutes,
    ...support.providerKeyRoutes,
    ...support.credentialRoutes,
    ...semanticRoutes,
    ...executableOwner.routes,
    ...dwebPeerPolicyRoute,
    ...administrativeControl.routes,
    ...debugRoutes,
  });
  const expected = [
    ...KERNEL_DEMAND_SUPPORT_ROUTE_NAMES,
    'provider/setKey',
    ...KERNEL_CREDENTIAL_ROUTE_NAMES,
    ...KERNEL_SEMANTIC_OWNER_ROUTE_NAMES,
    ...KERNEL_EXECUTABLE_ROUTE_NAMES,
    ...(deps.dwebEnabled ? KERNEL_DWEB_ROUTE_NAMES : []),
    ...KERNEL_ADMINISTRATIVE_ROUTE_NAMES,
    'debug/originLock',
  ];
  if (Object.keys(routes).sort().join('\0') !== expected.sort().join('\0')) {
    throw new TypeError('kernel-demand-plane-routes-invalid');
  }
  return Object.freeze({
    routes,
    dispatchContributor: async (/** @type {string} */ route, /** @type {any} */ message) =>
      (await loadControllerOwner()).dispatchContributor(route, message),
    projectProviderState: async (/** @type {Record<string,any>} */ snapshot) =>
      (await loadControllerOwner()).routes['models/state-projection'](snapshot),
    controllerRelays,
    getControllerRelays,
    hydrateKeyedOrigins: support.keyedOriginAuthority.hydrate,
    validateContributorFeedback,
    makeTransferRoutes: executableOwner.makeTransferRoutes,
    listApps: support.appCatalog.list,
    invalidateDwebPublications: () =>
      liveProduction?.executableLive?.invalidateDwebPublications?.(),
    reseedDwebShares: async (/** @type {any} */ generation) => {
      const owner = await getRichOwner();
      if (typeof owner.reseedDwebShares !== 'function') {
        return { ok: false, error: 'dweb-reseed-owner-unavailable' };
      }
      return owner.reseedDwebShares(generation);
    },
    abortProviderTests: () => controllerOwner?.abortProviderTests?.(),
  });
};
