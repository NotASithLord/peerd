// @ts-check

import {
  applyAppsSurface,
  applySessionsSurface,
  captureAppsSurface,
  shapeMemorySurface,
  shapeSessionsSurface,
  shapeSettingsSurface,
  SurfaceApplyPartialError,
} from '/peerd-runtime/transfer/self-sync-surfaces.js';
import { makeDwebRoutes } from './routes/dweb.js';
import { makeDwebSelfRoutes } from './routes/dweb-self.js';
import { createDwebRollbackGuard, DWEB_HIGH_WATER_KEY } from './dweb-rollback-guard.js';
import { makeDwebShare } from './dweb-share.js';
import { createKernelDwebReseedOwner } from './kernel-dweb-reseed-owner.js';

const base64FileBytes = (/** @type {string} */ value) => {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
};

/** @param {Record<string,any>} deps */
export const createKernelDwebRouteOwner = (deps) => {
  // why the revoke relay is required: a Home block that kept the agent's A2A
  // consent would be weaker than dweb_block, so the routes never load without it.
  if (!deps?.enabled || !deps.engine || !deps.relays || !deps.transfer
      || typeof deps.ensureDwebFeature !== 'function'
      || typeof deps.withIdentityMutation !== 'function'
      || typeof deps.currentDwebHostEpoch !== 'function'
      || typeof deps.relays.revokeDwebPeer !== 'function') {
    throw new TypeError('kernel-dweb-route-runtime-config-invalid');
  }
  const { engine, relays, transfer } = deps;
  const active = () => deps.settingsStore.get().dwebEnabled === true;
  const dwebReady = async () => {
    try { await deps.ensureSettingsReady(); }
    catch { return false; }
    return active();
  };
  // why separate gate for self-sync: same-user device sync reads and writes
  // chats, memory, and vault-encrypted self-device secrets, so it stays behind
  // vault unlock even while public Discover/Library/sharing run locked.
  const dwebSelfReady = async () => (await dwebReady()) && !deps.vault.isLocked();
  const sendMessage = (/** @type {any} */ message) => deps.browser.runtime.sendMessage(message);
  const callBaseHost = (/** @type {string} */ type, /** @type {any} */ payload = {}) =>
    sendMessage({ type, ...payload });
  const applySettings = async (/** @type {any} */ patch) => {
    const { dwebEnabled: _transportControl, ...portablePatch } = patch ?? {};
    const normalized = transfer.normalizeImportedSettings(portablePatch);
    if (Object.keys(normalized).length === 0) return { written: 0 };
    transfer.onSettingsChanging(normalized);
    await deps.settingsStore.update(normalized);
    try {
      await transfer.onSettingsChanged(normalized);
      await deps.pushState();
    } catch (cause) {
      throw new SurfaceApplyPartialError('settings', {
        written: Object.keys(normalized).length, sideEffectsCompleted: 0,
      }, /** @type {Error} */ (cause));
    }
    return { written: Object.keys(normalized).length };
  };
  const surfaceShapers = {
    sessions: async () => shapeSessionsSurface({ sessions: await relays.sessions.list() }),
    memory: async () => shapeMemorySurface({ memory: await transfer.memory.exportAll() }),
    settings: async () => shapeSettingsSurface({ settings: deps.settingsStore.stored() }),
    apps: async () => captureAppsSurface({
      records: await engine.appRegistry.list(),
      snapshotApp: async (/** @type {any} */ record) => {
        const snapshot = await engine.appClient.snapshotFilesBase64({ appId: record.id });
        return {
          id: record.id,
          name: record.name,
          entryFile: snapshot.record.entryFile,
          fileKinds: snapshot.record.fileKinds,
          files: Object.fromEntries(Object.entries(snapshot.files).map(
            ([path, file]) => [path, /** @type {any} */ (file).base64],
          )),
        };
      },
    }),
  };
  const surfaceAppliers = {
    sessions: async (/** @type {any} */ payload) => applySessionsSurface(payload, {
      existingIds: new Set((await relays.sessions.list()).map(
        (/** @type {any} */ session) => session.sessionId,
      )),
      putSession: (/** @type {any} */ session) => relays.sessions.importPortable(session),
    }),
    memory: async (/** @type {any} */ payload) => {
      if (!payload || payload.v !== 1 || !Object.hasOwn(payload, 'memory')) {
        throw new Error('memory surface payload is malformed or unsupported');
      }
      return transfer.memory.importAll(payload.memory);
    },
    settings: async (/** @type {any} */ payload) => {
      if (!payload || payload.v !== 1 || !payload.settings
          || typeof payload.settings !== 'object' || Array.isArray(payload.settings)) {
        throw new Error('settings surface payload is malformed or unsupported');
      }
      return applySettings(payload.settings);
    },
    apps: async (/** @type {any} */ payload) => applyAppsSurface(payload, {
      existingHashes: new Set((await engine.appRegistry.list())
        .flatMap((/** @type {any} */ app) => [app.syncContentHash, app.dweb?.hash])
        .filter(Boolean)),
      installApp: (/** @type {any} */ app) => engine.appClient.create({
        name: app.name,
        syncContentHash: app.contentHash,
        entryFile: app.entryFile,
        fileKinds: app.fileKinds,
        files: Object.fromEntries(Object.entries(app.files ?? {}).map(
          ([path, bytes]) => [path, base64FileBytes(/** @type {string} */ (bytes))],
        )),
      }),
    }),
  };
  const shareLocalApp = makeDwebShare({
    enabled: true,
    active,
    withDwebPublication: engine.withDwebPublication,
    withIdentityMutation: deps.withIdentityMutation,
    withAppLifecycle: engine.withAppLifecycle,
    withAppWriteLock: (/** @type {string} */ appId, /** @type {()=>Promise<any>} */ operation) =>
      engine.appQuiescence.runUnlocked(
        appId, () => engine.appClient.withWriteLock(appId, operation),
      ),
    appRegistry: engine.appRegistry,
    repositories: engine.repositories,
    deriveAppArt: (/** @type {string} */ appId) => engine.appClient.deriveArt(appId),
    prepareRuntime: async () => {
      await deps.ensureDwebFeature();
      return sendMessage({ type: 'dweb/base-host/start' });
    },
    sendMessage,
    isLocked: () => deps.vault.isLocked(),
  });
  const routes = Object.freeze({
    ...makeDwebRoutes({
      vault: deps.vault,
      auditLog: deps.auditLog,
      kv: deps.kv,
      idb: deps.idb,
      sessionCache: deps.sessionCache,
      decodeAppSeedHandoff: (/** @type {any} */ seed, /** @type {any} */ dweb) =>
        engine.artifactEngine.decodeAppSeedHandoff(seed, dweb),
      ensureDwebFeature: deps.ensureDwebFeature,
      browser: deps.browser,
      appRegistry: engine.appRegistry,
      appClient: engine.appClient,
      appTabTracker: engine.appTabTracker,
      appQuiescence: engine.appQuiescence,
      settingsStore: deps.settingsStore,
      shareLocalApp,
      DWEB_ENABLED: true,
      APP_TAB_GROUP_TITLE: 'peerd',
      disableDweb: async () => {
        const patch = { dwebEnabled: false };
        transfer.onSettingsChanging(patch);
        await deps.settingsStore.update(patch);
        await transfer.onSettingsChanged(patch);
        await deps.pushState();
        return { ok: true, running: false };
      },
      withDwebPublication: engine.withDwebPublication,
      withAppLifecycle: engine.withAppLifecycle,
      ensureSettingsReady: deps.ensureSettingsReady,
      repositories: engine.repositories,
      isOffscreenSender: deps.isOffscreenSender,
      createDwebRollbackGuard,
      getCurrentSessionId: deps.getCurrentSessionId,
      dwebPublicationGeneration: engine.dwebPublicationGeneration,
      ensureAppTrackerReady: deps.ensureAppTrackerReady,
      revokePeer: relays.revokeDwebPeer,
    }),
    ...makeDwebSelfRoutes({
      dwebReady: dwebSelfReady,
      isOffscreenSender: deps.isOffscreenSender,
      callBaseHost,
      surfaceShapers,
      surfaceAppliers,
      auditLog: deps.auditLog,
    }),
  });
  const reseed = createKernelDwebReseedOwner({
    active,
    locked: () => false,
    appRegistry: engine.appRegistry,
    readSeedBundle: async (/** @type {string} */ appId, /** @type {string} */ hash) =>
      (await deps.idb.get('apps', `dweb-seed:${appId}`))?.value?.[hash],
    withDwebReseedPublication: engine.withDwebReseedPublication,
    withAppLifecycle: engine.withAppLifecycle,
    repositories: engine.repositories,
    sendMessage,
    currentHostEpoch: deps.currentDwebHostEpoch,
    readHighWater: async (/** @type {string} */ dwappId) =>
      (await deps.kv.get(DWEB_HIGH_WATER_KEY))?.entries?.[dwappId] ?? null,
  });
  return Object.freeze({ routes, reseed });
};
