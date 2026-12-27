// @ts-check

import { createKernelIdentity } from '/shared/kernel-identity.js';
import {
  BROWSER, CHANNEL, CHANNEL_DEFAULTS, CONTROLLER_BUILD_DIGEST, DWEB_ENABLED,
} from '/shared/build-config.js';
import browser from '/shared/browser-api.js';
import { base64ToBytes, withDeadline } from '/shared/cold-util.js';
import { makeBoundedModuleLoader } from '/shared/bounded-module-load.js';
import {
  KERNEL_ADMINISTRATIVE_ROUTE_NAMES,
  KERNEL_CREDENTIAL_ROUTE_NAMES,
  KERNEL_DEMAND_SUPPORT_ROUTE_NAMES,
  KERNEL_DWEB_ROUTE_NAMES,
  KERNEL_EXECUTABLE_ROUTE_NAMES,
  KERNEL_SESSION_SUPPORT_ROUTE_NAMES,
  KERNEL_SEMANTIC_OWNER_ROUTE_NAMES,
  KERNEL_TRANSFER_ROUTE_NAMES,
} from '/shared/kernel-feature-route-inventory.js';
import {
  PRIVATE_NETWORK_RULE_DIGESTS,
  PRIVATE_NETWORK_RULE_IDS,
} from '/shared/private-network-rule-ids.js';
import {
  createAuditLog,
  DEFAULT_AUDIT_MAX_ENTRIES,
  DEFAULT_AUTO_LOCK_MS,
  idb as rawIdb,
  kv as rawKv,
  PrfNotEnrolledError,
  PrfUnlockFailedError,
  purgeVaultBlob,
  RecoveryPassphraseNotSetError,
  sessionCache,
  applyStoreBootPosture,
  makeWriteGuard,
  VERSION_STAMP_KEY,
  VaultAlreadyInitializedError,
  VaultLockedError,
  VaultNotInitializedError,
  WrongPassphraseError,
} from '/peerd-egress/kernel-storage.js';
import { makeUiPorts } from './ui-ports.js';
import { makeActorIsolationStateStore, readColdActorIsolation } from './actor-isolation-state.js';
import { ACTOR_WORKER_PROTOCOL } from '/shared/actor-worker-protocol.js';
import { createKernelBrowserNetworkRuntime } from './kernel-browser-network-authority.js';
import { createKernelControllerGateway } from './kernel-controller-gateway.js';
import {
  makeSerializedDnrSessionRules,
  makeStartupPopupNetworkGuard,
} from './startup-popup-network-guard.js';
import { makeSettingsStore } from './settings-store.js';
import {
  createKernelDenylistPolicy,
  makeKernelDenylistRoutes,
} from './kernel-denylist-policy.js';
import { createKernelSenderPolicy } from './kernel-sender-policy.js';
import { createKernelConfirmation } from './kernel-confirmation.js';
import {
  createKernelColdReceipts,
  makeKernelGenerationLifecycle,
} from './kernel-cold-receipts.js';
import { createKernelFeatureHost } from './kernel-feature-host.js';
import { createKernelBrowserChildOutcomes } from './kernel-browser-child-outcomes.js';
import { attachKernelFrontDoor } from './kernel-front-door.js';
import { attachKernelFirstTab } from './kernel-first-tab.js';
import { makeKernelDemandRoutes } from './kernel-demand-routes.js';
import {
  createKernelPortOwners,
  createKernelPortRouter,
  createKernelUiPortOwner,
} from './kernel-port-owners.js';
import {
  attachKernelLifecycleEvents,
  attachKernelTabEvents,
  createKernelBrowserEventOwners,
  createKernelBrowserNetworkOwner,
  createKernelTabCustody,
  INERT_CHILD_REQUEST_GUARD,
} from './kernel-tab-events.js';
import { makePrivateTransferOpenRoute, makePrivateTransferPort } from './private-transfer-port.js';
import { createKernelProviderProjection } from './kernel-provider-projection.js';
import { PROVIDER_EGRESS_MANIFEST } from './provider-egress-manifest.js';
import { createKernelRecoveryCustody } from './kernel-recovery-custody.js';
import { createKernelVoiceCustody } from './kernel-voice-custody.js';
import { createContextSnapshots } from '../shared/model-context-snapshot.js';
import { resolveRuntimeCapabilities } from '../shared/runtime-capability-hosts.js';
import { createScriptRunRegistry } from './script-runs.js';
import { createVaultKernelAssemblyReport } from './vault-kernel-assembly.js';
import {
  makeKernelRouteProvenance,
  makeVaultKernelMessageHandler,
  makeIndexedVaultRoutes,
  makeVaultKernelRoutes,
  makeSystemReadRoutes,
  prepareVaultKernel,
  createVaultLockEpoch,
  createVaultPostureIndex,
  createKernelSessionReader,
  createKernelProfileAuthority,
  buildVaultKernelState,
  LOCKED_PROVIDER_AUTHORITY_VIEW,
  resolveKernelPermission,
  makeSessionSupportPreflight,
} from './vault-kernel-core.js';
import { openHome } from '/shared/open-home.js';
import { createVaultLockLifecycle } from './routes/vault.js';

const TARGET_RUNTIME_MODULE_KEYS = Object.freeze([
  'controllerClient',
  'demandPlane',
  'productionRuntime',
  'sessionAuthority',
  'supportControl',
  'turnFactories',
]);

/**
 * Install the shared authority kernel with one browser-exact module owner.
 * Chrome supplies static factories; Firefox supplies its supported demand
 * loaders. The exact keys prevent this composition seam becoming a function
 * bag or feature registry.
 * @param {Record<string,()=>Promise<any>>} runtimeModules
 */
export const installVaultKernel = (runtimeModules) => {
const requiredRuntimeModuleKeys = BROWSER === 'firefox'
  ? [...TARGET_RUNTIME_MODULE_KEYS, 'artifactCodec', 'directActorHost']
  : TARGET_RUNTIME_MODULE_KEYS;
const runtimeModuleKeys = Object.keys(runtimeModules ?? {}).sort();
if (runtimeModuleKeys.length !== requiredRuntimeModuleKeys.length
    || requiredRuntimeModuleKeys.some((name) => typeof runtimeModules?.[name] !== 'function')
    || runtimeModuleKeys.some((name) => !requiredRuntimeModuleKeys.includes(name))) {
  throw new TypeError('kernel-runtime-module-owner-invalid');
}
const kernelClockNow = () => globalThis.performance?.now?.() ?? Date.now();
const kernelModuleEvaluatedAt = kernelClockNow();
/** @type {number|null} */
let kernelVaultReadyAt = null;
/** @type {number|null} */
let kernelReadyAt = null;
const runtimeId = browser.runtime.id;
const kernelManifest = /** @type {any} */ (browser.runtime.getManifest());
const kernelFirefox = BROWSER === 'firefox';
const actorHost = kernelFirefox ? 'background-page-worker' : 'offscreen-document-worker';
const actorIsolationState = makeActorIsolationStateStore({ storage: browser.storage.local, protocol: ACTOR_WORKER_PROTOCOL });
const makeFirefoxGuard = /** @type {any} */ (
  globalThis)[Symbol.for('peerd.kernel.firefox-addon.v1')];
if (kernelFirefox !== !!makeFirefoxGuard) {
  throw new Error('kernel-firefox-addon-invalid');
}
const targetAddon = /** @type {any} */ (globalThis)[Symbol.for('peerd.kernel.target-addon.v1')];
if (targetAddon && (targetAddon.target !== 'preview-chrome'
    || typeof targetAddon.update !== 'function'
    || typeof targetAddon.dwebCustody !== 'function'
    || typeof targetAddon.contributor !== 'function')) {
  throw new Error('kernel-target-addon-invalid');
}
if (DWEB_ENABLED !== !!targetAddon) throw new Error('kernel-target-addon-mismatch');
const kernelSelfHostedChrome = !!kernelManifest.update_url
  && typeof browser.runtime.requestUpdateCheck === 'function';
const kernelBuild = `${kernelManifest.version}:${CONTROLLER_BUILD_DIGEST}`;
const kernelIdentity = createKernelIdentity({ buildId: kernelBuild });
const extensionOrigin = browser.runtime.getURL('');
const sidepanelUrl = browser.runtime.getURL('sidepanel/sidepanel.html');
const homeUrl = browser.runtime.getURL('home/home.html');
const optionsUrl = browser.runtime.getURL('options/options.html');
const evalRunnerUrl = browser.runtime.getURL('eval/runner.html');
const micUrl = browser.runtime.getURL('permissions/mic.html');
const notebookTabUrl = browser.runtime.getURL('engine-tabs/notebook-tab/index.html');
const vmTabUrl = browser.runtime.getURL('engine-tabs/vm-tab/index.html');
const podTabUrl = browser.runtime.getURL('engine-tabs/pod-tab/index.html');
const offscreenPath = 'offscreen/offscreen.html';
const offscreenUrl = browser.runtime.getURL(offscreenPath);
const listActorHostClients = () => {
  const clientsApi = /** @type {any} */ (globalThis).clients;
  return clientsApi?.matchAll
    ? clientsApi.matchAll({ type: 'window', includeUncontrolled: true }) : Promise.resolve([]);
};
const appTabUrl = browser.runtime.getURL('engine-tabs/app-tab/index.html');
const packagedFetch = (/** @type {string|URL|Request} */ input,
  /** @type {RequestInit|undefined} */ init = undefined) => globalThis.fetch(input, init);
const {
  trusted, sidepanelUi, homeUi, humanUi, optionsUi, evalUi, voiceUi, micUi,
  notebookUi, appUi, appTabUi, offscreenUi, sidepanelPortUi,
} = createKernelSenderPolicy({
  runtimeId, extensionOrigin, sidepanelUrl, homeUrl, optionsUrl, evalRunnerUrl,
  notebookTabUrl, offscreenUrl, appTabUrl, micUrl,
});
const writeGuard = makeWriteGuard();
const kv = writeGuard.wrapKv(rawKv);
const idb = writeGuard.wrapIdb(rawIdb);
// why: direct upgrades can skip the old build that first removed Ralph. Keep
// its two exact orphaned records from surviving indefinitely; failure retries
// on the next kernel boot and never delays listener registration or readiness.
for (const deadKey of ['ralph.plan.v1', 'ralph.loop.v1']) {
  void Promise.resolve(kv.delete(deadKey)).catch(() => {});
}
let autoLockMs = DEFAULT_AUTO_LOCK_MS;
const settingsStore = makeSettingsStore({
  kv, key: 'settings.v1', defaults: CHANNEL_DEFAULTS,
});
const vaultPosture = createVaultPostureIndex({ kv });
const auditLog = createAuditLog({ idb, maxEntries: DEFAULT_AUDIT_MAX_ENTRIES });
const uiPorts = makeUiPorts();
const postChatNote = (/** @type {string} */ text, /** @type {any} */ action = null,
  /** @type {string|null} */ sessionId = null) => {
  if (uiPorts.size < 1) return;
  uiPorts.broadcast({
    type: 'turn/system-note', text,
    ...(action ? { action } : {}), ...(sessionId ? { sessionId } : {}),
  });
};
const browserChildOutcomes = createKernelBrowserChildOutcomes({
  audit: (entry) => auditLog.append(entry),
  noteBlank: (tabId) => controllerRelays()?.noteAgentTab?.(tabId, {
    label: 'blank child', opened: true, protected: true,
  }),
});
const confirmation = createKernelConfirmation({
  browser,
  uiPorts,
  sessionCache,
  isSidepanelSender: sidepanelUi,
  isHomeSender: homeUi,
});
const denylistPolicy = createKernelDenylistPolicy({
  kv,
  readSeed: async () => {
    const response = await packagedFetch(
      browser.runtime.getURL('peerd-egress/denylist/default.json'),
    );
    if (!response.ok) throw new Error(`denylist seed fetch failed: ${response.status}`);
    return response.json();
  },
});
const generation = makeKernelGenerationLifecycle({
  session: sessionCache,
  identity: kernelIdentity,
});
/** @type {ReturnType<typeof featureHost.attachFirefoxActorLifetime>|null} */
let firefoxActorLifetime = null;
let retireControllerOnHostLoss = () => {};
let signalVaultLockRevocation = () => {};
const featureHost = createKernelFeatureHost({
  browser,
  identity: kernelIdentity,
  vaultUnlocked: false,
  dwebEnabled: () => DWEB_ENABLED && settingsStore.get().dwebEnabled === true,
  vaultStorage: { kv, idb, sessionCache },
  vaultErrorTypes: {
    'already-initialized': VaultAlreadyInitializedError,
    'wrong-passphrase': WrongPassphraseError,
    'not-initialized': VaultNotInitializedError,
    'recovery-not-set': RecoveryPassphraseNotSetError,
    'prf-not-enrolled': PrfNotEnrolledError,
    'prf-unlock-failed': PrfUnlockFailedError,
    locked: VaultLockedError,
  },
  onError: (error) => {
    firefoxActorLifetime?.fail(error);
    console.error('[kernel] feature host recovery failed', error);
  },
  // why: Chrome does not reliably emit MessagePort close when its offscreen
  // renderer dies. The authenticated feature-host Port is the lifetime oracle.
  onHostLost: () => retireControllerOnHostLoss(),
  onVaultRevoke: () => signalVaultLockRevocation(),
  loadFirefoxLifetime: kernelFirefox
    ? () => Promise.resolve(makeFirefoxGuard.firefoxLifetime) : undefined,
});
const controllerGateway = createKernelControllerGateway({
  loadController: runtimeModules.controllerClient,
  controller: {
    browser,
    ensureOffscreen: featureHost.ensureOffscreen,
    offscreenUrl,
    firefoxDirect: kernelFirefox,
    dwebEnabled: DWEB_ENABLED,
    kernelIdentity,
    withControllerLease: (/** @type {()=>any} */ operation) =>
      featureHost.runtime.runWithLease('controller', operation, {
        reason: 'controller-demand',
      }),
    withDirectLifetime: (/** @type {()=>any} */ operation, /** @type {any} */ options) => {
      if (!kernelFirefox) return operation();
      if (!firefoxActorLifetime) {
        return Promise.reject(Object.assign(new Error('firefox controller lifetime unavailable'), {
          code: 'controller-firefox-lifetime-unavailable',
          outcomeKnown: true,
          phase: 'startup',
          retryable: true,
        }));
      }
      return firefoxActorLifetime.run(operation, options);
    },
    connectDirectController: kernelFirefox
      ? makeFirefoxGuard?.connectDirectController : undefined,
    fetchFn: packagedFetch,
  },
});
retireControllerOnHostLoss = controllerGateway.retire;
const vault = featureHost.vault;
const kernelSessions = createKernelSessionReader(idb);
const kernelProfile = createKernelProfileAuthority({ idb, sessions: kernelSessions });
const contextSnapshots = createContextSnapshots();
const scriptRuns = createScriptRunRegistry();

const vaultReady = prepareVaultKernel({
  applyPosture: () => applyStoreBootPosture({
    read: async () => (await kv.get(VERSION_STAMP_KEY)) ?? undefined,
    write: (map) => kv.set(VERSION_STAMP_KEY, map),
    block: (blocked) => writeGuard.block(blocked),
  }),
  readSettings: () => settingsStore.load(),
  setAutoLockMs: (/** @type {number} */ value) => {
    autoLockMs = value;
    return vault.setAutoLockMs(value);
  },
  attemptResume: async () => {
    const indexed = await vaultPosture.loadForBoot();
    if (indexed?.initialized === false) return false;
    const boot = await vault.boot(autoLockMs);
    await vaultPosture.write(boot.status);
    return boot.resumed;
  },
  defaultAutoLockMs: DEFAULT_AUTO_LOCK_MS,
});
void vaultReady.then(() => { kernelVaultReadyAt = kernelClockNow(); });
const vaultLockEpoch = createVaultLockEpoch({ session: sessionCache });
let lockEpochBumpedForLock = true;
const recordRealLock = () => {
  if (lockEpochBumpedForLock) return;
  lockEpochBumpedForLock = true;
  void vaultLockEpoch.bump();
};
let vaultTransitionSeq = 0;
let bootCleanupUnconfirmed = false;
const captureUnlockAuthority = () => {
  if (vault.isLocked()) return () => false;
  const seq = vaultTransitionSeq;
  return () => !vault.isLocked() && vaultTransitionSeq === seq;
};
const noop = () => {};
let settled = false, settleVault = noop, failVault = (/** @type {any} */ _e) => {};
let resolveBootRecovery = (/** @type {any} */ _v) => {};
const bootRecovery = new Promise((r) => { resolveBootRecovery = r; });
const vaultBoot = new Promise((r, j) => { settleVault = () => { settled = true; r(undefined); }; failVault = j; });
const featureHostReady = vaultReady.then(async ({ resumed }) => {
  try {
    if (resumed) {
      lockEpochBumpedForLock = false;
      await vaultLockEpoch.load();
    }
    const result = await featureHost.settleVaultBoot({
      resumed,
      onBootLocked: async () => {
        const seq = ++vaultTransitionSeq;
        lockEpochBumpedForLock = true;
        await vaultLockEpoch.bump();
        broadcastVaultState(true);
        if (!dwebCustodyOwner) return { ok: true };
        return dwebCustodyOwner.onVaultLocked(seq).catch(() => ({ ok: false, error: 'dweb-self-stop-unconfirmed' }));
      },
      onVaultSettled: settleVault,
    });
    if (result && 'ok' in result && result.ok === false) {
      throw new Error(typeof result.error === 'string' ? result.error : 'vault-cleanup-unconfirmed');
    }
    return result;
  } catch (e) {
    if (!settled) {
      bootCleanupUnconfirmed = true;
      lockLifecycle.markUnconfirmed();
      failVault(e);
      return bootRecovery;
    }
    throw e;
  }
});
const baseReady = [generation.ready(), vaultReady];
const kernelStateReady = Promise.all([...baseReady, vaultBoot.catch(noop)]);
const kernelReady = Promise.all([...baseReady, featureHostReady]);
void kernelReady.then(() => { kernelReadyAt = kernelClockNow(); }, noop);
const ensureDwebFeature = () => featureHost.ensureDwebFeature(kernelReady);
const coldReceipts = createKernelColdReceipts({
  store: {
    get: async (key) => { await vaultReady; return kv.get(key); },
    set: async (key, value) => { await vaultReady; await kv.set(key, value); },
  },
  identity: kernelIdentity,
  firefox: kernelFirefox,
  selfHostedChrome: kernelSelfHostedChrome,
});
const kernelEvents = coldReceipts;
const firstTab = attachKernelFirstTab({
  browser, events: kernelEvents, session: sessionCache, store: kv, ready: vaultReady, homeUrl,
  isEnabled: () => settingsStore.get().firstTabEnabled === true,
  closeLoneWindows: kernelFirefox,
});
kernelEvents.event(
  'runtime.onInstalled', browser.runtime.onInstalled, 'kernel-vault-posture-install',
)?.addListener((/** @type {any} */ details) => {
  if (details?.reason === 'install') {
    void vaultPosture.markFreshInstall().catch((error) => {
      console.error('[kernel] fresh-install vault posture failed', error);
    });
  }
  // why: unloading peerd for an update closes its tabs, the pinned ones too.
  if (details?.reason === 'update') void firstTab.restoreAfterUpdate();
});
firefoxActorLifetime = kernelFirefox
  ? featureHost.attachFirefoxActorLifetime(kernelEvents)
  : null;
if (firefoxActorLifetime) {
  coldReceipts.registerRecovery({
    event: 'storage.session.onChanged',
    owner: 'kernel-firefox-actor-lifetime',
    reconcile: () => firefoxActorLifetime?.stop(),
  });
}

const forwardVoiceEvent = (/** @type {any} */ event) => {
  uiPorts.broadcast(event);
  if (event?.type === 'voice/error') {
    void voiceCustody.teardown().catch(noop);
  }
  return { ok: true };
};
const voiceCustody = createKernelVoiceCustody({
  featureHost,
  offscreenUrl,
  firefox: kernelFirefox,
  emit: forwardVoiceEvent,
  getFirefoxLifetime: () => firefoxActorLifetime,
  createFirefoxHost: kernelFirefox ? makeFirefoxGuard.createVoiceHost : undefined,
});

const kernelUpdateContext = {
  browser, kernelReady, settingsStore, uiPorts, featureHost, offscreenUrl,
};
const kernelUpdateCustody = kernelSelfHostedChrome && targetAddon
  ? targetAddon.update(kernelUpdateContext)
  : kernelFirefox && typeof makeFirefoxGuard.update === 'function'
    ? makeFirefoxGuard.update({
      runtime: browser.runtime,
      session: {
        get: async (/** @type {string} */ key) =>
          (await browser.storage.session.get(key))?.[key],
        set: async (/** @type {string} */ key, /** @type {any} */ value) => {
          await browser.storage.session.set({ [key]: value });
        },
      },
      fetchFn: packagedFetch,
      ready: async () => { await kernelReady; },
      isEnabled: () => settingsStore.get().autoUpdateEnabled === true,
      notify: (/** @type {string} */ text, /** @type {any} */ action) => {
        if (uiPorts.size < 1) return false;
        uiPorts.broadcast({ type: 'turn/system-note', text, action });
        return true;
      },
      log: (/** @type {any[]} */ ...args) => console.log('[kernel]', ...args),
    }) : null;
if (kernelSelfHostedChrome && kernelUpdateCustody) {
  coldReceipts.registerRecovery({
    event: 'runtime.onUpdateAvailable',
    owner: 'kernel-update-custody',
    reconcile: kernelUpdateCustody.recover,
  });
}

const { closePanel: closeKernelPanel } = attachKernelFrontDoor({
  browser, events: kernelEvents, uiPorts, settingsStore, openHome, ready: vaultReady,
});

const providerProjection = createKernelProviderProjection({
  settingsStore,
  vault,
  browser,
  localModels: !kernelFirefox,
  projectSemantic: async (/** @type {Record<string,any>} */ snapshot) =>
    (await loadDemandPlane()).projectProviderState(snapshot),
  pushState: () => pushState(),
});
const runtimeCapabilities = resolveRuntimeCapabilities({
  offscreenDocument: !kernelFirefox,
  moonshineVoiceDocument: true,
  dwebPackaged: DWEB_ENABLED,
});
const pendingProviderView = (/** @type {Record<string,any>} */ settings,
  /** @type {any} */ session) => {
  const provider = typeof session?.provider === 'string'
    ? session.provider : String(settings.providerName ?? '');
  const model = typeof session?.model === 'string'
    ? session.model : String(settings.providerModel ?? '');
  return Object.freeze({
    providers: Object.freeze({
      current: String(settings.providerName ?? ''),
      model: String(settings.providerModel ?? ''),
      hasKey: false,
    }),
    composer: Object.freeze({
      provider, model, keyless: false, credentialReady: false,
      localReady: false, canSend: false, reason: 'controller-not-ready',
    }),
  });
};
let stateProjectionGeneration = 0;
/** @param {any} [authority] */
const stateSnapshot = async (authority = lockLifecycle.state() && vault.isLocked() ? vault.snapshot() : null) => {
  const projectionGeneration = ++stateProjectionGeneration;
  // why: a cold state read can wait on storage and semantic provider shaping
  // longer than a short actor turn. Freeze topology before the first await,
  // then select only the authority-proven current root below.
  const capturedActorProjections = controllerRelays()?.actorSnapshots?.() ?? {};
  if (!authority) {
    await kernelStateReady;
    const current = await generation.reconcile();
    if (!current.ok) throw new Error(current.error);
    const indexed = vaultPosture.snapshot() ?? await vaultPosture.read();
    authority = indexed?.initialized === false && !vault.isInitialized()
      ? vault.snapshot() : await vault.status();
    providerProjection.observeLocked(authority.locked);
    if (authority.initialized || indexed?.initialized !== false) {
      await vaultPosture.write(authority);
    }
  }
  // This is a read-only projection, never a writable preference. Defaults
  // are not consent; settings-store persists only explicit user overrides.
  const settings = settingsStore.get();
  const emptySession = {
    sessionId: null, messages: [], cost: null,
    permission: { mode: 'act', confirmActions: false },
    provider: null, customSystemPrompt: null, toolManifest: null, goalStopNote: null,
    title: null, todos: null,
  };
  let session = { ...emptySession };
  let profile = null;
  let currentSession = null;
  if (!authority.locked) {
    const sessionId = await sessionCache.sessionGet('currentSessionId');
    currentSession = typeof sessionId === 'string'
      ? await kernelSessions.get(sessionId) : null;
    const mode = await sessionCache.sessionGet('currentPermissionMode');
    const cachedConfirm = await sessionCache.sessionGet('currentConfirmActions');
    const permission = resolveKernelPermission(currentSession, mode, cachedConfirm);
    session = {
      sessionId: currentSession?.sessionId ?? null,
      messages: currentSession?.messages ?? [],
      cost: currentSession?.cost ?? null,
      permission,
      provider: currentSession?.provider ?? null,
      customSystemPrompt: currentSession?.customSystemPrompt ?? null,
      toolManifest: currentSession?.toolManifest ?? null,
      goalStopNote: currentSession?.goalStopNote ?? null,
      // why title + todos: home's chat header reads session.title and the
      // TodoCard reads session.todos off this snapshot, and the reducer
      // replaces the whole session on every 'state' push, so a field missing
      // here is a field lost on the next push.
      title: currentSession?.title ?? null,
      todos: currentSession?.todos ?? null,
    };
    const durableProfile = await kernelProfile.reconcile();
    profile = {
      id: durableProfile.id,
      peerName: durableProfile.peerName,
      onboardingComplete: durableProfile.onboardingComplete,
    };
  }
  const providerView = authority.locked
    ? LOCKED_PROVIDER_AUTHORITY_VIEW
    : await providerProjection.peek(currentSession, false)
      ?? pendingProviderView(settings, currentSession);
  const coldActorIsolation = controllerRelays() ? null : await readColdActorIsolation(actorIsolationState, actorHost);
  if (!authority.locked && vault.isLocked()) {
    authority = vault.snapshot();
    session = { ...emptySession };
    profile = null;
  }
  const effectiveProviderView = authority.locked ? LOCKED_PROVIDER_AUTHORITY_VIEW : providerView;
  const actorProjection = !authority.locked && typeof session.sessionId === 'string'
    ? capturedActorProjections[session.sessionId]
      ?? controllerRelays()?.actorSnapshot?.(session.sessionId) ?? null
    : null;
  return buildVaultKernelState({
    kernel: generation.identity, status: authority, ...authority, autoLockMs,
    generation: projectionGeneration,
    actorHost,
    runtimeCapabilities, lockCleanup: lockLifecycle.state(),
    settings: { ...settings, dwebChoiceMade: typeof settingsStore.stored().dwebEnabled === 'boolean' },
    session, ...effectiveProviderView, profile,
    actorProjection,
    // why: re-read the live owner after storage IO so its newer health wins.
    actorIsolation: controllerRelays()?.getActorIsolation?.() ?? coldActorIsolation,
  });
};

/** @param {any} [authority] */
const pushState = async (authority) => {
  const state = await stateSnapshot(authority);
  const ownerSessionId = typeof state.session?.sessionId === 'string'
    ? state.session.sessionId : null;
  const pendingConfirm = confirmation.coordinator.getPendingForOwner(ownerSessionId);
  uiPorts.broadcast(generation.bind({ type: 'state', state }));
  if (pendingConfirm) uiPorts.broadcast({ type: 'confirm/request', prompt: pendingConfirm });
  if (ownerSessionId) uiPorts.broadcast({ type: 'turn/streaming', sessionId: ownerSessionId,
    streaming: controllerRelays()?.turnSlots?.isBusy(ownerSessionId) === true,
    replay: true, projection: state.projection });
  return state;
};

const normalizeVoiceEngine = (/** @type {string} */ value) =>
  ['auto', 'web-speech', 'moonshine'].includes(value) ? value : 'auto';
let firstTabWasOn = false;
const onKernelSettingsChanging = (/** @type {Record<string,any>} */ patch) => {
  firstTabWasOn = settingsStore.get().firstTabEnabled === true;
  if (patch.dwebEnabled === false) {
    demandPlane?.invalidateDwebPublications?.();
    void featureHost.runtime.disable('dweb');
  }
};
const onKernelSettingsChanged = async (/** @type {Record<string,any>} */ patch) => {
  if (Object.hasOwn(patch, 'providerName') || Object.hasOwn(patch, 'providerModel')) {
    providerProjection.bumpRevision();
  }
  if (Object.hasOwn(patch, 'vaultAutoLockMs')) {
    autoLockMs = settingsStore.get().vaultAutoLockMs ?? DEFAULT_AUTO_LOCK_MS;
    await vault.setAutoLockMs(autoLockMs);
  }
  if (patch.voiceEnabled === false) await voiceCustody.teardown();
  // why only from off to on: an import or a sync that repeats "on" must not
  // put back a tab the user closed.
  if (patch.firstTabEnabled === true && !firstTabWasOn) void firstTab.coverEveryWindow();
  if (Object.hasOwn(patch, 'autoUpdateEnabled')) {
    await kernelUpdateCustody?.onSettingsChanged();
  }
  if (patch.dwebEnabled === false) await featureHost.runtime.disable('dweb');
  else if (patch.dwebEnabled === true) {
    if (vault.isLocked()) await featureHost.runtime.bootLocked({ dwebEnabled: true });
    else await featureHost.runtime.resume({ dwebEnabled: true });
  }
};
const vaultStateMeta = async () => ({ lockEpoch: await vaultLockEpoch.current() });
const broadcastVaultState = (/** @type {boolean} */ locked) => {
  const m = { type: 'vault/state', locked, initialized: vault.isInitialized(), lockCleanup: lockLifecycle.state() };
  uiPorts.broadcast(m);
  try { void browser.runtime.sendMessage(m).catch(noop); } catch {}
};
signalVaultLockRevocation = () => {
  const seq = ++vaultTransitionSeq;
  recordRealLock();
  controllerGateway.retire();
  broadcastVaultState(true);
  dwebCustodyOwner?.signalVaultLocked?.(seq);
};
const lockLifecycle = createVaultLockLifecycle({
  revoke: () => {
    signalVaultLockRevocation();
  },
  voice: () => voiceCustody.teardown(),
  stop: async () => {
    const dwebStopTask = dwebCustodyOwner
      ? Promise.resolve(dwebCustodyOwner.onVaultLocked(vaultTransitionSeq))
          .catch(() => ({ ok: false, error: 'dweb-self-stop-unconfirmed' }))
      : Promise.resolve({ ok: true });
    const hostStopTask = withDeadline(
      () => Promise.resolve(featureHost.vaultLocked()),
      10_000,
      () => new Error('feature-host-lock-timeout'),
    ).catch(() => [{ ok: false, error: 'feature-host-lock-failed' }]);
    const [selfStop, hostResults] = await Promise.all([dwebStopTask, hostStopTask]);
    const allHostOk = Array.isArray(hostResults) && hostResults.every((r) => r?.ok === true);
    if (selfStop?.ok === true && allHostOk) {
      const wasBootUnconfirmed = bootCleanupUnconfirmed;
      bootCleanupUnconfirmed = false;
      if ((selfStop?.retired || wasBootUnconfirmed) && settingsStore.get().dwebEnabled === true) {
        const restart = featureHost.runtime.bootLocked({ dwebEnabled: true });
        if (wasBootUnconfirmed) resolveBootRecovery(restart);
        else void restart.catch(noop);
      } else if (wasBootUnconfirmed) {
        resolveBootRecovery(undefined);
      }
    }
    return [selfStop, ...(Array.isArray(hostResults) ? hostResults : [{ ok: false }])];
  },
  firefox: kernelFirefox,
  publish: () => {
    if (vault.isLocked()) {
      void pushState(vault.snapshot()).catch(noop);
      broadcastVaultState(true);
    }
  },
});
const lockFeatureHost = lockLifecycle.run;
const afterVaultOpen = async (/** @type {boolean} */ init) => {
  lockEpochBumpedForLock = false;
  const seq = ++vaultTransitionSeq;
  const current = () => seq === vaultTransitionSeq && !vault.isLocked();
  if (!current()) return;
  await vaultLockEpoch.current();
  if (!current()) return;
  if (init) {
    await sessionCache.sessionDelete('currentSessionId').catch(noop);
    if (!current()) return;
  }
  await featureHost.runtime.revoke('controller').catch(noop);
  if (!current()) return;
  if (!init) {
    if (demandPlane && !await demandPlane.hydrateKeyedOrigins()) {
      throw new Error('kernel-keyed-origin-hydration-failed');
    }
    if (!current()) return;
  }
  await dwebCustodyOwner?.onVaultUnlocked?.(seq);
  if (!current()) return;
  const res = init
    ? await featureHost.vaultInitialized({ isCurrent: current })
    : await featureHost.vaultUnlocked({ isCurrent: current });
  if (!current()) return;
  broadcastVaultState(false);
  if (init) return res;
  const sessionId = await sessionCache.sessionGet('currentSessionId');
  if (!current()) return;
  await recoveryCustody.resume(sessionId);
};
const recoveryCustody = createKernelRecoveryCustody({
  kv,
  alarms: browser.alarms,
  dwebActive: () => DWEB_ENABLED
    && settingsStore.get().dwebEnabled === true
    && settingsStore.get().dwebAgentEnabled === true,
  load: async (/** @type {string|null} */ currentSessionId) => {
    const plane = await loadDemandPlane();
    if (!await plane.hydrateKeyedOrigins()) {
      throw new Error('kernel-keyed-origin-hydration-failed');
    }
    return (await plane.getControllerRelays()).resumeRecovery(currentSessionId);
  },
});


// why: a worker wake must resume interrupted work without loading every chat.
void kernelReady.then(async () => {
  if (vault.isLocked() || !settingsStore.get().autoResumeInterruptedTurns) return;
  const sessionId = await sessionCache.sessionGet('currentSessionId');
  const last = typeof sessionId === 'string' ? (await kernelSessions.get(sessionId))?.messages?.at(-1) : null;
  if (last?.role === 'assistant' && (last.streaming === true
      || last.stopReason === 'incomplete' || last.stopReason === 'tool_use' && last.toolUses?.length)
      || last?.role === 'user' && last.toolResults?.length) await recoveryCustody.resume(sessionId);
}).catch((error) => console.warn('[kernel] interrupted turn recovery failed', error));

const vaultRoutes = makeVaultKernelRoutes({
  ready: kernelStateReady,
  deps: {
    vault, auditLog, kv, idb, base64ToBytes, purgeVaultBlob, sessionCache,
    pushState,
    VaultAlreadyInitializedError, WrongPassphraseError, VaultNotInitializedError,
    RecoveryPassphraseNotSetError, PrfNotEnrolledError, PrfUnlockFailedError,
    VaultLockedError,
    onInitialized: () => afterVaultOpen(true),
    onUnlocked: () => afterVaultOpen(false),
    onLocked: lockFeatureHost,
    skipVaultLockOnRetry: () => bootCleanupUnconfirmed && vault.isLocked(),
    beforeUnlock: () => lockLifecycle.state()
      ? { ok: false, error: `vault-cleanup-${lockLifecycle.state()}` } : null,
  },
});
const indexedVaultRoutes = makeIndexedVaultRoutes({
  routes: vaultRoutes, posture: vaultPosture, vault, pushState, vaultStateMeta, lockCleanup: lockLifecycle.state,
});
const routeProvenance = makeKernelRouteProvenance({
  humanUi, homeUi, sidepanelUi, optionsUi, evalUi, appUi, appTabUi, voiceUi, offscreenUi, micUi,
  actorSpawnUi: notebookUi,
  vaultRoutes: Object.keys(indexedVaultRoutes),
});

const systemReadRoutes = makeSystemReadRoutes({
  vault,
  auditLog,
  sessions: kernelSessions,
  buildStateSnapshot: stateSnapshot,
  uiPorts,
});
const loadProductionRuntimeModule = makeBoundedModuleLoader(
  runtimeModules.productionRuntime,
  {
    timeoutMs: 15_000,
    loadCode: 'kernel-production-runtime-load-failed',
    timeoutCode: 'kernel-production-runtime-load-timeout',
  },
);
/** @type {any} */
let demandPlane = null;
/** @type {any} */
let targetContributor = null;
const loadDemandPlane = makeBoundedModuleLoader(async () => {
  const createKernelDemandPlane = await runtimeModules.demandPlane();
  demandPlane = createKernelDemandPlane({
    createProductionRuntime: async (/** @type {any} */ deps) => {
      const [createKernelProductionRuntime, createKernelTurnAuthorityAdapter] = await Promise.all([
        loadProductionRuntimeModule(), runtimeModules.turnFactories(),
      ]);
      return createKernelProductionRuntime({
        ...deps,
        createTurnFactories: createKernelTurnAuthorityAdapter,
      });
    },
    browser, idb, kv, sessionCache, vault, auditLog, settingsStore, uiPorts,
    denylist: denylistPolicy,
    firefox: kernelFirefox,
    dwebEnabled: DWEB_ENABLED,
    firefoxAddon: makeFirefoxGuard,
    loadDirectActorHost: kernelFirefox ? runtimeModules.directActorHost : undefined,
    importArtifactCodec: kernelFirefox ? runtimeModules.artifactCodec : undefined,
    getFirefoxLifetime: () => firefoxActorLifetime,
    featureHost,
    offscreenUrl,
    // why: Chrome's isolated actor channel transfers a MessagePort to the
    // exact offscreen WindowClient. Keep that client enumeration in the SW
    // authority shell; the sealed actor receives neither the list nor a proxy.
    listActorHostClients,
    appTabUrl, notebookTabUrl, vmTabUrl, podTabUrl, optionsUrl,
    isAppSender: appUi,
    isHomeSender: homeUi,
    isNotebookSender: notebookUi,
    isOffscreenSender: offscreenUi,
    isTrustedSender: trusted,
    isOptionsSender: optionsUi,
    isVoiceSender: voiceUi,
    ready: vaultReady,
    vaultReady,
    kernelReady,
    providerProjection,
    closePanel: closeKernelPanel,
    pushState,
    postChatNote,
    confirmation: confirmation.coordinator,
    isLockedError: (/** @type {unknown} */ cause) => cause instanceof VaultLockedError,
    settingsDefaults: CHANNEL_DEFAULTS,
    knownProviderNames: Object.keys(PROVIDER_EGRESS_MANIFEST),
    normalizeVariant: () => 'base',
    normalizeEngine: normalizeVoiceEngine,
    onSettingsChanging: onKernelSettingsChanging,
    onSettingsChanged: onKernelSettingsChanged,
    captureUnlockAuthority,
    sessions: kernelSessions,
    contextSnapshots,
    scriptRuns,
    resolvePermission: resolveKernelPermission,
    runtimeId,
    channel: CHANNEL,
    kernelIdentity,
    controllerGateway,
    contributorAuthority: (/** @type {string} */ operation,
      /** @type {unknown} */ payload, /** @type {any} */ context) =>
      targetContributor?.handleKernelCall?.(operation, payload, context)
        ?? { ok: false, code: 'semantic-kernel-operation-denied', outcomeKnown: true },
    fetchFn: packagedFetch,
    ensureDwebFeature,
    getDwebLive: () => dwebCustodyOwner?.getDwebLive() ?? null,
    canWrite: (/** @type {string} */ store) => writeGuard.assertWritable(store),
    ensureBrowserNetworkGuard,
    armBrowserChildQuarantine,
    acquireBrowserNetworkGuardLease,
    releaseBrowserNetworkGuardLease,
    updateBrowserNetworkGuardOrigin,
    networkCustody: () => networkCustody,
    bindNetwork: (/** @type {string} */ projectionGeneration) =>
      networkOwner.bind(projectionGeneration),
    updateBrowserSourceProjection: (/** @type {unknown} */ bindings,
      /** @type {unknown} */ projection, /** @type {any} */ identity) =>
      networkOwner.updateSourceProjection(bindings, projection, identity),
    consumeBrowserChildPolicyNotice: browserChildOutcomes.consume,
    waitForBrowserChildPolicyNotice: browserChildOutcomes.wait,
    hasPendingBrowserChildPolicy: browserChildOutcomes.has,
    reserveBrowserChildPolicyAction: browserChildOutcomes.reserveAction,
    consumeBrowserChildPolicyAction: browserChildOutcomes.consumeAction,
    waitForBrowserChildPolicyAction: browserChildOutcomes.waitAction,
    releaseBrowserChildPolicyAction: browserChildOutcomes.releaseAction,
    childGuard: () => childGuard,
    contributor: targetContributor ? Object.freeze({
      arm: () => targetContributor.arm(),
      recordWebSettlement: (/** @type {any} */ input) =>
        targetContributor.recordWebSettlement(input),
    }) : null,
    VaultLockedError,
  });
  return demandPlane;
}, {
  timeoutMs: 15_000,
  loadCode: 'kernel-demand-plane-load-failed',
  timeoutCode: 'kernel-demand-plane-load-timeout',
});
const controllerRelays = () => demandPlane?.controllerRelays() ?? null;
const supportAdmitted = (/** @type {string} */ name, /** @type {any} */ message,
  /** @type {any} */ sender) => routeProvenance.get(name)?.(sender, message) === true;
const loadSessionSupport = makeBoundedModuleLoader(async () => {
  const [createKernelSessionAuthority, createKernelSupportControl] = await Promise.all([
    runtimeModules.sessionAuthority(),
    runtimeModules.supportControl(),
  ]);
  const authority = createKernelSessionAuthority({
    ready: vaultReady,
    vault,
    sessions: kernelSessions,
    contextSnapshots,
    sessionCache,
    auditLog,
    resolvePermission: resolveKernelPermission,
    pushState,
    admitRoute: supportAdmitted,
  });
  /** @type {ReturnType<typeof controllerGateway.bindFeature>|null} */
  let binding = null;
  const control = createKernelSupportControl({
    callFeature: (/** @type {unknown} */ payload, /** @type {any} */ options) => {
      if (!binding) throw new Error('kernel-session-support-binding-unavailable');
      return binding.callFeature(payload, options);
    },
    admit: authority.admit,
    effectAllowed: authority.effectAllowed,
    effects: authority.effects,
  });
  binding = controllerGateway.bindFeature('support', {
    authorize: control.authorize,
    handle: control.handleKernelCall,
  });
  return control;
}, {
  timeoutMs: 15_000,
  loadCode: 'kernel-session-support-load-failed',
  timeoutCode: 'kernel-session-support-load-timeout',
});
const sessionSupportRoutes = makeKernelDemandRoutes({
  names: KERNEL_SESSION_SUPPORT_ROUTE_NAMES,
  loadCode: 'kernel-session-support-routes-load-failed',
  timeoutCode: 'kernel-session-support-routes-load-timeout',
  beforeLoad: makeSessionSupportPreflight({ admit: supportAdmitted, vault, ready: vaultReady }),
  load: async () => (await loadSessionSupport()).routes,
});
const demandRouteNames = Object.freeze([
  ...KERNEL_DEMAND_SUPPORT_ROUTE_NAMES,
  'provider/setKey',
  ...KERNEL_CREDENTIAL_ROUTE_NAMES,
  ...KERNEL_SEMANTIC_OWNER_ROUTE_NAMES,
  ...KERNEL_EXECUTABLE_ROUTE_NAMES,
  ...(DWEB_ENABLED ? KERNEL_DWEB_ROUTE_NAMES : []),
  ...KERNEL_ADMINISTRATIVE_ROUTE_NAMES,
  'debug/originLock',
]);
const demandRoutes = makeKernelDemandRoutes({
  names: demandRouteNames,
  loadCode: 'kernel-demand-routes-load-failed',
  timeoutCode: 'kernel-demand-routes-load-timeout',
  captureContext: (n) => /^(app(s\/delete|\/actor-chat)|dweb\/base\/(share-app|room|announce))$/.test(n)
    ? { unlockedAtEntry: !vault.isLocked() } : undefined,
  interrupt: {
    name: 'agent/stop', guards: ['agent/send'],
    refusal: () => ({
      ok: false, error: 'agent-send-stopped-before-dispatch',
      code: 'agent-send-stopped-before-dispatch', outcomeKnown: true,
      phase: 'pre-dispatch', retryable: false,
    }),
  },
  load: async () => (await loadDemandPlane()).routes,
});
const disabledDwebRoute = async () => ({
  ok: false, error: 'dweb-disabled', outcomeKnown: true,
});
const disabledDwebRoutes = DWEB_ENABLED ? {} : Object.fromEntries(
  KERNEL_DWEB_ROUTE_NAMES.map((name) => [name, disabledDwebRoute]),
);
const browserDnr = /** @type {any} */ (
  /** @type {any} */ (globalThis).chrome?.declarativeNetRequest
  ?? /** @type {any} */ (browser).declarativeNetRequest
);
const serializedBrowserDnr = browserDnr?.updateSessionRules
  ? makeSerializedDnrSessionRules(browserDnr) : browserDnr;
const startupPopupNetworkGuard = makeStartupPopupNetworkGuard(
  serializedBrowserDnr, PRIVATE_NETWORK_RULE_IDS, {
    loadPending: () => sessionCache.sessionGet('startupPopupCleanup'),
    savePending: (/** @type {{tabId:number,sourceTabId:number}[]} */ rows) =>
      sessionCache.sessionSet('startupPopupCleanup', rows),
    loadTabs: () => browser.tabs.query({}),
    ruleDigests: PRIVATE_NETWORK_RULE_DIGESTS,
  },
);
/** @type {any} */ let childGuard = INERT_CHILD_REQUEST_GUARD;
const networkOwner = createKernelBrowserNetworkOwner({
  firefox: kernelFirefox, browser, dnr: serializedBrowserDnr, sessionCache,
  denylist: denylistPolicy, kernelIdentity, appTabUrl,
  createAuthority: createKernelBrowserNetworkRuntime,
  startupGuard: startupPopupNetworkGuard,
  onPopupBlocked: browserChildOutcomes.recordBlocked,
  onPopupFailed: browserChildOutcomes.recordFailed,
  onPopupBlank: browserChildOutcomes.recordUnverified,
  beginOutcome: browserChildOutcomes.begin,
  containOutcome: browserChildOutcomes.contain,
  settleOutcome: browserChildOutcomes.settle,
  releaseOutcome: browserChildOutcomes.release,
  audit: (/** @type {any} */ entry) => { void auditLog.append(entry).catch(noop); },
  guardFirefoxChildRequest: (/** @type {any} */ event) =>
    childGuard.onNavigationTarget(event),
  releaseChild: (/** @type {number} */ tabId) => childGuard.release(tabId),
  onError: (/** @type {unknown} */ error) => {
    console.error('[kernel] browser network authority failed', error);
  },
});
const {
  custody: networkCustody,
  ensureBrowserNetworkGuard,
  armBrowserChildQuarantine,
  acquireBrowserNetworkGuardLease,
  releaseBrowserNetworkGuardLease,
  updateBrowserNetworkGuardOrigin,
} = networkOwner;
childGuard = makeFirefoxGuard?.({
  isDrivenSource: (/** @type {number} */ tabId) =>
    networkOwner.relays()?.isDrivenSource?.(tabId) ?? false,
  isSourceReady: () => networkOwner.sourceProjectionReady?.() === true,
  waitForSourceEvidence: (/** @type {number} */ tabId) =>
    startupPopupNetworkGuard.sourceEvidence(tabId),
  waitForSourceAuthority: async (/** @type {number} */ tabId) => {
    if (!await networkOwner.waitForSourceProjection()) {
      throw new Error('kernel-firefox-source-projection-unavailable');
    }
    return networkOwner.relays()?.isDrivenSource?.(tabId) === true;
  },
  ensureSourceAuthority: async (/** @type {number} */ tabId) => {
    if (!await networkOwner.ensureSourceProjection()) {
      throw new Error('kernel-firefox-source-projection-unavailable');
    }
    return networkOwner.relays()?.isDrivenSource?.(tabId) === true;
  },
  onBlocked: (/** @type {any} */ event) => {
    if (typeof event?.flowToken === 'symbol') {
      browserChildOutcomes.recordRequestBlocked(event);
      return;
    }
    const token = browserChildOutcomes.begin(event.sourceTabId, event.tabId);
    browserChildOutcomes.recordRequestBlocked({ ...event, flowToken: token });
    browserChildOutcomes.settle(event.sourceTabId, event.tabId, token);
  },
  isSensitiveHost: (/** @type {string} */ hostname) => denylistPolicy.blocks(hostname),
  isPolicyReady: denylistPolicy.isReady,
  waitForPolicyReady: async () => (await denylistPolicy.ready()).ok === true,
  turnSlots: () => controllerRelays()?.turnSlots,
  webActorSessionForTab: (/** @type {number} */ tabId) =>
    networkOwner.relays()?.webActorSessionForTab?.(tabId) ?? null,
  closeTab: (/** @type {number} */ tabId) => browser.tabs.remove(tabId),
  noteUnavailable: postChatNote,
}) ?? INERT_CHILD_REQUEST_GUARD;
const browserEventOwners = createKernelBrowserEventOwners({
  ready: kernelReady,
  resumeRecovery: recoveryCustody.resume,
  firefox: kernelFirefox,
  receipts: coldReceipts,
  tabCustody: createKernelTabCustody({
    browser, firefox: kernelFirefox, network: networkOwner, child: childGuard,
    getRelays: controllerRelays,
  }),
});
attachKernelLifecycleEvents({
  browser,
  registry: kernelEvents,
  firefox: kernelFirefox,
  selfHostedChrome: kernelSelfHostedChrome,
  onStartup: () => {
    void firstTab.browserStarted();
    return browserEventOwners.lifecycle.onStartup();
  },
  alarmName: 'peerd-schedule',
  onAlarm: browserEventOwners.lifecycle.onAlarm,
  onUpdateAvailable: kernelSelfHostedChrome
    ? kernelUpdateCustody?.onUpdateAvailable
      ?? (() => Promise.reject(new Error('kernel-update-custody-unavailable')))
    : undefined,
});
attachKernelTabEvents({
  browser,
  registry: kernelEvents,
  firefox: kernelFirefox,
  ...browserEventOwners.tabs,
  // The first tab notes each window where the user closed or unpinned it.
  ...firstTab.watchTabs(browserEventOwners.tabs),
});
if (kernelFirefox) {
  void browser.tabs.query({}).then((tabs) => childGuard.reconcile(tabs))
    .catch(() => { /* restored exact markers remain fail-closed */ });
}
targetContributor = (targetAddon || makeFirefoxGuard)?.contributor?.({
  kv, optionsUi, sidepanelUi, homeUi, offscreenUrl, featureHost,
  callSemanticRoute: async (/** @type {string} */ route, /** @type {any} */ message) =>
    (await loadDemandPlane()).dispatchContributor(route, message),
  validateFeedback: async (/** @type {any} */ message) =>
    (await loadDemandPlane()).validateContributorFeedback(message),
}) ?? null;
const targetContributorRoutes = targetContributor?.routes ?? {};

const assemblyReport = () => Object.freeze({
  ...createVaultKernelAssemblyReport({
    identity: kernelIdentity,
    firefox: kernelFirefox,
    selfHostedChrome: kernelSelfHostedChrome,
    dweb: DWEB_ENABLED,
    eventOwners: kernelEvents.owners(),
    portOwners: portOwners.owners,
    failClosedPorts: portOwners.failClosedPorts,
  }),
});

const transferAuthorization = Symbol('kernel-private-transfer');
const privateTransfer = makePrivateTransferPort({
  authorization: transferAuthorization,
  handlers: Object.fromEntries(KERNEL_TRANSFER_ROUTE_NAMES.map((name) => [name, async (
    /** @type {any} */ message = {},
  ) => {
    const locked = { ok: false, error: 'vault-locked', outcomeKnown: true };
    const gated = name === 'transfer/import' || name === 'transfer/export';
    const isCurrent = gated ? captureUnlockAuthority() : () => true;
    if (gated && !isCurrent()) return locked;
    let routes;
    try {
      routes = await (await loadDemandPlane()).makeTransferRoutes(transferAuthorization);
    } catch (cause) {
      return {
        ok: false,
        error: 'Temporarily unavailable. Try again.',
        code: /** @type {{code?:string}} */ (cause)?.code
          ?? 'kernel-executable-runtime-load-failed',
        outcomeKnown: true,
        phase: 'startup',
        retryable: true,
      };
    }
    if (gated && !isCurrent()) return locked;
    try {
      const reply = await routes[name](message, gated ? { isCurrent } : undefined);
      return name === 'transfer/export' && !isCurrent() ? locked : reply;
    }
    catch {
      return {
        ok: false,
        error: 'The operation outcome could not be confirmed.',
        code: 'kernel-executable-dispatch-failed',
        outcomeKnown: false,
        outcomeKind: 'unknown',
        retryable: false,
      };
    }
  }])),
});
const attachPrivateTransfer = (/** @type {any} */ port, /** @type {any} */ context = {}) => {
  if (!optionsUi(context.sender ?? port?.sender)) {
    try { port?.disconnect?.(); } catch {}
    try { port?.close?.(); } catch {}
    return false;
  }
  privateTransfer.attach(port);
  return true;
};
const privateTransferRoutes = kernelFirefox ? {} : {
  'private-transfer/open': makePrivateTransferOpenRoute({
    isOptionsSender: optionsUi,
    listWindowClients: async () => {
      const clientsApi = /** @type {any} */ (globalThis).clients;
      return clientsApi?.matchAll ? clientsApi.matchAll({ type: 'window' }) : [];
    },
    optionsUrl,
    attach: privateTransfer.attach,
  }),
};

/** @type {Record<string, (message?: any, sender?: any) => Promise<any>|any>} */
const routes = {
  'bootstrap/ready': async () => {
    const replyFromWorkerTimeOriginMs = kernelClockNow();
    return {
      ok: true,
      kernel: true,
      assembly: assemblyReport(),
      featureLeases: featureHost.runtime.snapshot(),
      browserCustody: childGuard.status(),
      timing: Object.freeze({
        clock: 'worker-performance-now-diagnostic',
        moduleEvaluationMs: Math.max(0, kernelModuleEvaluatedAt),
        vaultReadyAfterModuleMs: kernelVaultReadyAt === null
          ? null : Math.max(0, kernelVaultReadyAt - kernelModuleEvaluatedAt),
        kernelReadyAfterModuleMs: kernelReadyAt === null
          ? null : Math.max(0, kernelReadyAt - kernelModuleEvaluatedAt),
        replyAfterModuleMs: Math.max(0, replyFromWorkerTimeOriginMs - kernelModuleEvaluatedAt),
        replyFromWorkerTimeOriginMs: Math.max(0, replyFromWorkerTimeOriginMs),
      }),
    };
  },
  ...systemReadRoutes,
  ...sessionSupportRoutes,
  ...demandRoutes,
  ...disabledDwebRoutes,
  ...targetContributorRoutes,
  'repository/kernel-fetch': async () => ({
    ok: false, error: 'repository-private-channel-required', outcomeKnown: true,
  }),
  'sidepanel/close': (msg, sender) => {
    const win = (/** @type {unknown} */ v) => typeof v === 'number' && Number.isInteger(v) && v >= 0;
    if (sender?.tab && sender.tab.windowId !== undefined && !win(sender.tab.windowId)) {
      return { ok: true, closed: false };
    }
    if (msg?.windowId !== undefined && msg?.windowId !== null && !win(msg.windowId)) {
      return { ok: true, closed: false };
    }
    const windowId = win(sender?.tab?.windowId)
      ? sender.tab.windowId
      : (win(msg?.windowId) ? msg.windowId : uiPorts.windowIdForDocument(sender?.documentId));
    return win(windowId) ? closeKernelPanel(windowId) : { ok: true, closed: false };
  },
  ...indexedVaultRoutes,
  ...confirmation.routes,
  ...privateTransferRoutes,
  ...voiceCustody.routes,
  'voice/chunk': forwardVoiceEvent,
  'voice/auto-stop': forwardVoiceEvent,
  'voice/error': forwardVoiceEvent,
  'voice/permission-result': forwardVoiceEvent,
  ...(DWEB_ENABLED ? {
    'dweb/base-host/generation': async (message = {}) => {
      await kernelReady;
      return (await loadDemandPlane()).reseedDwebShares(message);
    },
  } : {}),
  'onboarding/complete': async (message = {}) => {
    await vaultReady;
    if (vault.isLocked()) return { ok: false, error: 'vault-locked' };
    const result = await kernelProfile.complete(message);
    if (result.ok) await pushState();
    return result;
  },
  ...makeKernelDenylistRoutes({
    policy: denylistPolicy,
    networkCustody,
    auditLog,
    isVaultLocked: () => vault.isLocked(),
  }),
};

kernelEvents.event(
  'runtime.onMessage', browser.runtime.onMessage, 'vault-kernel-message-router',
)
  .addListener(/** @type {any} */ (makeVaultKernelMessageHandler({
  routes,
  trusted,
  humanUi,
  humanRoutes: new Set(),
  routeProvenance,
  bindReply: generation.bindCurrent,
  isVaultLocked: () => vault.isLocked(),
})));

const broadcastSurfaces = () => {
  const sidePanelOpen = uiPorts.hasNamed('sidepanel');
  const sidePanelWindowIds = uiPorts.sidePanelWindowIds();
  uiPorts.broadcast({ type: 'surfaces', sidePanelOpen, sidePanelWindowIds });
  try {
    void browser.runtime.sendMessage({
      type: 'surfaces/changed', sidePanelOpen, sidePanelWindowIds,
    }).catch(noop);
  } catch {}
};
const syncNativePanelWindow = async (/** @type {any} */ port) => {
  if (port?.name !== 'sidepanel') return;
  if (port.sender && typeof port.sender === 'object' && 'tab' in port.sender) return;
  const getContexts = /** @type {any} */ (browser.runtime)?.getContexts;
  if (typeof getContexts !== 'function') return;
  try {
    const contexts = await getContexts.call(browser.runtime, { contextTypes: ['SIDE_PANEL'] });
    if (!Array.isArray(contexts) || contexts.length === 0) return;
    const docId = typeof port.sender?.documentId === 'string' && port.sender.documentId
      ? port.sender.documentId : null;
    const match = docId
      ? contexts.find((/** @type {any} */ c) => c?.documentId === docId) ?? null
      : (contexts.length === 1 && !contexts[0]?.documentId ? contexts[0] : null);
    if (typeof match?.windowId === 'number' && Number.isInteger(match.windowId) && match.windowId >= 0
        && uiPorts.setSurface(port, { windowId: match.windowId })) {
      broadcastSurfaces();
    }
  } catch { /* panel surface message reports the window id directly */ }
};
const uiPortOwner = createKernelUiPortOwner({
  uiPorts,
  pushState,
  broadcastSurfaces,
  broadcastAgentTab: () => {
    const replay = controllerRelays()?.broadcastAgentTab;
    if (typeof replay === 'function') replay();
    else uiPorts.broadcast({ type: 'agent/tab', tab: null });
  },
  activeGoalStates: () => {
    const replay = controllerRelays()?.activeGoalStates;
    if (typeof replay !== 'function') return [];
    const states = replay();
    return Array.isArray(states) ? states : [];
  },
  onUiConnect: async (/** @type {any} */ port, /** @type {Promise<unknown>} */ hydrated) => {
    void syncNativePanelWindow(port);
    const replay = controllerRelays()?.onUiConnect?.(port, hydrated);
    await kernelUpdateCustody?.onUiConnect();
    await replay;
  },
  onQuiet: async () => {
    await kernelUpdateCustody?.onQuiet();
  },
  getActiveTab: async () => (await browser.tabs.query({ active: true, currentWindow: true }))[0],
  showWebTabHint: (/** @type {number} */ tabId) =>
    controllerRelays()?.showWebTabHint?.(tabId),
});
const dwebCustodyOwner = DWEB_ENABLED ? targetAddon.dwebCustody({
  enabled: true,
  ensureDwebFeature,
  retireDwebHost: () => featureHost.runtime.retireActiveHost('dweb-custody-unknown'),
  active: () => settingsStore.get().dwebEnabled === true,
  vault,
  kv,
  idb,
  notifyHost: (/** @type {any} */ msg) => browser.runtime.sendMessage(msg),
  hasOffscreen: featureHost.hasOffscreen,
  auditLog,
  listApps: async () => (await loadDemandPlane()).listApps(),
}) : null;
const portOwners = createKernelPortOwners({
  firefox: kernelFirefox, dweb: DWEB_ENABLED,
  attachUi: uiPortOwner.attach,
  attachPrivateTransfer,
  attachFeatureLease: featureHost.handleKeepalive,
  attachDwebCustody: dwebCustodyOwner?.attachDwebCustody,
});
const portRouter = createKernelPortRouter({
  identity: kernelIdentity,
  provenance: {
    'private-transfer': optionsUi,
    sidepanel: sidepanelPortUi,
    home: homeUi,
    eval: evalUi,
    'feature-lease-keepalive': offscreenUi,
    'dweb-custody': offscreenUi,
  },
  handlers: portOwners.handlers,
});
kernelEvents.event(
  'runtime.onConnect', browser.runtime.onConnect, 'kernel-port-router',
)?.addListener((/** @type {any} */ port) => {
  portRouter.route(port);
});

vault.subscribe((event) => {
  if (event?.type === 'locked') {
    ++vaultTransitionSeq;
    recordRealLock();
    broadcastVaultState(true);
    demandPlane?.abortProviderTests();
    void lockFeatureHost().catch(noop);
  } else if (event?.type === 'unlocked' || event?.type === 'initialized') {
    if (!vault.isLocked()) {
      lockEpochBumpedForLock = false;
      ++vaultTransitionSeq;
      broadcastVaultState(false);
      void pushState().catch(noop);
    }
  } else void pushState().catch(noop);
});

void kernelReady.then(() => coldReceipts.recover()).catch((error) => {
  console.error('[kernel] cold receipt recovery failed', error);
});
void kernelUpdateCustody?.start().catch((/** @type {unknown} */ error) => {
  console.error('[kernel] update custody start failed', error);
});
};
