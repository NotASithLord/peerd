// @ts-check

/**
 * @param {Record<string, unknown>} patch
 * @returns {{ vaultAutoLockMs?: number }}
 */
export const normalizeVaultAutoLockPatch = (patch) => {
  if (patch.vaultAutoLockMs === undefined) return {};
  const value = Number(patch.vaultAutoLockMs);
  return {
    vaultAutoLockMs: (Number.isFinite(value) && value > 0)
      ? Math.min(Math.max(value, 60_000), 24 * 60 * 60 * 1000)
      : 0,
  };
};

/**
 * Normalize a settings patch into the subset of keys we accept, each
 * validated + clamped. Returns a plain object (possibly empty); the caller
 * decides what to do with an empty result and applies vaultAutoLockMs to the
 * live vault.
 *
 * @param {Record<string, unknown>} patch
 * @param {{
 *   knownProviderNames: string[],
 *   reasoningEffortLevels: readonly string[],
 *   dwebEnabled: boolean,
 *   autoUpdateAvailable: boolean,
 *   normalizeVariant: (v: string) => string,
 *   normalizeEngine: (v: string) => string,
 * }} deps
 * @returns {Record<string, unknown>}
 */
export const normalizeSettingsPatch = (patch, {
  knownProviderNames,
  reasoningEffortLevels,
  dwebEnabled,
  autoUpdateAvailable,
  normalizeVariant,
  normalizeEngine,
}) => {
  /** @type {Record<string, unknown>} */
  const next = {};
  for (const key of [
    'voiceEnabled', 'voiceOnboardingDismissed', 'ocrEnabled', 'devMode',
    'reasoningEnabled', 'advancedAutomationEnabled', 'autoMemoryEnabled',
    'watchAgentTab', 'confirmWebWrites', 'schemaValidatedReplies',
    'autoResumeInterruptedTurns', 'providerFailoverEnabled',
    'prewalkEnabled', 'enginePrewalkEnabled', 'firstTabEnabled', 'firstTabOffered',
  ]) {
    if (typeof patch[key] === 'boolean') next[key] = patch[key];
  }
  if (typeof patch.voiceVariant === 'string') {
    next.voiceVariant = normalizeVariant(patch.voiceVariant);
  }
  if (typeof patch.voiceEngine === 'string') {
    next.voiceEngine = normalizeEngine(patch.voiceEngine);
  }
  if (typeof patch.voiceSilenceMs === 'number' && Number.isFinite(patch.voiceSilenceMs)) {
    next.voiceSilenceMs = Math.max(250, Math.min(30_000, Math.round(patch.voiceSilenceMs)));
  }
  if (typeof patch.reasoningEffort === 'string'
      && reasoningEffortLevels.includes(patch.reasoningEffort)) {
    next.reasoningEffort = patch.reasoningEffort;
  }
  if (patch.webActorActionSurface === 'tools' || patch.webActorActionSurface === 'code') {
    next.webActorActionSurface = patch.webActorActionSurface;
  }
  if (typeof patch.providerName === 'string'
      && knownProviderNames.includes(patch.providerName)) {
    next.providerName = patch.providerName;
  }
  if (typeof patch.providerModel === 'string') {
    next.providerModel = patch.providerModel.trim().slice(0, 200);
  }
  if (Array.isArray(patch.openrouterModels)) {
    const seen = new Set();
    const cleaned = [];
    for (const raw of patch.openrouterModels) {
      if (typeof raw !== 'string') continue;
      const id = raw.trim();
      if (!id || id.length > 200 || seen.has(id)) continue;
      seen.add(id);
      cleaned.push(id);
      if (cleaned.length >= 200) break;
    }
    next.openrouterModels = cleaned;
  }
  if (patch.frontDoorView === 'panel' || patch.frontDoorView === 'home') {
    next.frontDoorView = patch.frontDoorView;
  }
  if (Array.isArray(patch.providerFallbacks)) {
    const valid = new Set(knownProviderNames);
    next.providerFallbacks = [...new Set(patch.providerFallbacks)]
      .filter((n) => typeof n === 'string' && valid.has(n))
      .slice(0, 8);
  }
  if (typeof patch.runnerModel === 'string') {
    next.runnerModel = patch.runnerModel.trim().slice(0, 200);
  }
  if (typeof patch.prewalkExecutorModel === 'string') {
    next.prewalkExecutorModel = patch.prewalkExecutorModel.trim().slice(0, 200);
  }
  Object.assign(next, normalizeVaultAutoLockPatch(patch));
  if (typeof patch.auditLogMaxEntries === 'number' && Number.isFinite(patch.auditLogMaxEntries)) {
    next.auditLogMaxEntries = Math.min(1_000_000, Math.max(1, Math.floor(patch.auditLogMaxEntries)));
  }
  if (patch.spendLimitUsd !== undefined) {
    const v = Number(patch.spendLimitUsd);
    next.spendLimitUsd = Number.isFinite(v) && v > 0 ? Math.min(v, 100_000) : 0;
  }
  if (patch.pricingOverrides && typeof patch.pricingOverrides === 'object') {
    /** @type {Record<string, Record<string, number>>} */
    const clean = {};
    for (const [model, rates] of Object.entries(patch.pricingOverrides)) {
      if (!rates || typeof rates !== 'object') continue;
      /** @type {Record<string, number>} */
      const r = {};
      for (const k of ['input', 'output', 'cacheRead', 'cacheWrite']) {
        const n = Number(/** @type {Record<string, unknown>} */ (rates)[k]);
        if (Number.isFinite(n) && n >= 0) r[k] = n;
      }
      if (Object.keys(r).length > 0) clean[String(model).slice(0, 200)] = r;
    }
    next.pricingOverrides = clean;
  }
  if (dwebEnabled && typeof patch.dwebEnabled === 'boolean') {
    next.dwebEnabled = patch.dwebEnabled;
  }
  if (dwebEnabled && typeof patch.dwebDiscoveryEnabled === 'boolean') next.dwebDiscoveryEnabled = patch.dwebDiscoveryEnabled;
  if (dwebEnabled && typeof patch.dwebAgentEnabled === 'boolean') {
    next.dwebAgentEnabled = patch.dwebAgentEnabled;
  }
  if (autoUpdateAvailable && typeof patch.autoUpdateEnabled === 'boolean') {
    next.autoUpdateEnabled = patch.autoUpdateEnabled;
  }
  if (typeof patch.ollamaHost === 'string') {
    try {
      const u = new URL(patch.ollamaHost.trim());
      if (u.protocol === 'http:' || u.protocol === 'https:') next.ollamaHost = u.origin;
    } catch { /* not a valid URL — drop the key */ }
  }
  return next;
};

const LOCKED_WRITABLE_SETTINGS_KEYS = new Set(['dwebEnabled', 'dwebDiscoveryEnabled', 'dwebChoiceMade']);
const LOCKED_BROWSING_SETTINGS_KEYS = [
  'dwebEnabled', 'dwebDiscoveryEnabled', 'dwebChoiceMade',
  'firstTabEnabled', 'firstTabOffered', 'vaultAutoLockMs',
];

/** @param {Record<string, any>} settings */
export const pickLockedBrowsingSettings = (settings) => {
  /** @type {Record<string, any>} */
  const out = {};
  for (const key of LOCKED_BROWSING_SETTINGS_KEYS) {
    if (Object.hasOwn(settings, key)) out[key] = settings[key];
  }
  return out;
};

/**
 * Native authority-owned settings mutations. Validation is pure; the injected
 * lifecycle hook owns effects such as vault deadlines and feature teardown.
 * @param {Object} deps
 * @param {Promise<unknown>} deps.ready
 * @param {{get:()=>Record<string,any>,update:(patch:Record<string,any>,current?:()=>boolean)=>Promise<any>,reset:(keys:string[],current?:()=>boolean)=>Promise<any>}} deps.settingsStore
 * @param {Record<string,any>} deps.defaults
 * @param {string[]} deps.knownProviderNames
 * @param {boolean} deps.dwebEnabled
 * @param {(value:string)=>string} deps.normalizeVariant
 * @param {(value:string)=>string} deps.normalizeEngine
 * @param {()=>boolean} [deps.isVaultLocked]
 * @param {()=>()=>boolean} [deps.captureUnlockAuthority]
 * @param {(patch:Record<string,any>)=>void} [deps.onChanging]
 * @param {(patch:Record<string,any>)=>Promise<void>|void} [deps.onChanged]
 * @param {()=>void} [deps.pushState]
 */
export const makeKernelSettingsRoutes = ({
  ready, settingsStore, defaults, knownProviderNames, dwebEnabled,
  normalizeVariant, normalizeEngine, isVaultLocked = () => false,
  captureUnlockAuthority = () => (isVaultLocked() ? () => false : () => !isVaultLocked()),
  onChanging = () => {},
  onChanged = () => {}, pushState = () => {},
}) => {
  const projectedSettings = () => (isVaultLocked()
    ? pickLockedBrowsingSettings(settingsStore.get())
    : { ...settingsStore.get() });
  const failure = (/** @type {string} */ code, /** @type {string} */ action) => ({
    ok: false,
    error: `Peerd could not confirm whether ${action} finished. Refresh settings before trying again.`,
    code, outcomeKnown: false, outcomeKind: 'unknown', retryable: false,
    settings: projectedSettings(),
  });
  return Object.freeze({
    'settings/update': async (/** @type {{patch?:unknown}} */ { patch } = {}) => {
      const entryAuthority = captureUnlockAuthority();
      await ready;
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        return { ok: false, error: 'invalid-patch' };
      }
      const next = normalizeSettingsPatch(
        /** @type {Record<string,unknown>} */ (patch), {
          knownProviderNames,
          reasoningEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
          dwebEnabled,
          autoUpdateAvailable: Object.hasOwn(defaults, 'autoUpdateEnabled'),
          normalizeVariant,
          normalizeEngine,
        },
      );
      if (Object.keys(next).length === 0) {
        return { ok: false, error: 'no-known-keys-in-patch' };
      }
      const isPrivate = Object.keys(next).some((key) => !LOCKED_WRITABLE_SETTINGS_KEYS.has(key));
      const isCurrent = isPrivate ? () => entryAuthority() && !isVaultLocked() : () => true;
      if (isPrivate && !isCurrent()) {
        return { ok: false, error: 'vault-locked' };
      }
      try {
        onChanging(next);
        await settingsStore.update(next, isCurrent);
        await onChanged(next);
        pushState();
        return { ok: true, settings: projectedSettings() };
      } catch (cause) {
        pushState();
        if (isPrivate && !isCurrent()
            && /** @type {{ message?: string }} */ (cause)?.message === 'settings-authority-retired') {
          return { ok: false, error: 'vault-locked', outcomeKnown: true };
        }
        return failure('settings-update-outcome-unknown', 'the settings update');
      }
    },
    'settings/reset': async (/** @type {{keys?:unknown}} */ { keys } = {}) => {
      const entryAuthority = captureUnlockAuthority();
      await ready;
      if (!Array.isArray(keys) || keys.length === 0) {
        return { ok: false, error: 'keys-required' };
      }
      const known = keys.filter((key) => typeof key === 'string'
        && Object.hasOwn(defaults, key));
      if (known.length === 0) return { ok: false, error: 'no-known-keys' };
      const isPrivate = known.some((key) => !LOCKED_WRITABLE_SETTINGS_KEYS.has(key));
      const isCurrent = isPrivate ? () => entryAuthority() && !isVaultLocked() : () => true;
      if (isPrivate && !isCurrent()) {
        return { ok: false, error: 'vault-locked' };
      }
      const changed = Object.fromEntries(known.map((key) => [key, defaults[key]]));
      try {
        if (changed.dwebEnabled === false) onChanging(changed);
        await settingsStore.reset(known, isCurrent);
        for (const key of known) changed[key] = settingsStore.get()[key];
        await onChanged(changed);
        pushState();
        return { ok: true, settings: projectedSettings() };
      } catch (cause) {
        pushState();
        if (isPrivate && !isCurrent()
            && /** @type {{ message?: string }} */ (cause)?.message === 'settings-authority-retired') {
          return { ok: false, error: 'vault-locked', outcomeKnown: true };
        }
        return failure('settings-reset-outcome-unknown', 'resetting settings');
      }
    },
  });
};
