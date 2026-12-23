import { describe, test, expect } from 'bun:test';
import {
  makeKernelSettingsRoutes,
  normalizeSettingsPatch,
} from '../../extension/background/settings-patch.js';
import { createDwebPublicationFence } from '../../extension/background/dweb-publication-fence.js';
import { normalizeVaultAutoLockPatch } from '../../extension/background/settings-patch.js';

// These pin the contract the `settings/update` route used to inline: only
// whitelisted keys survive, every leaf is clamped/coerced, and a bad value can
// never persist. The route had no unit coverage before extraction — this is it.

const deps = {
  knownProviderNames: ['anthropic', 'openrouter', 'ollama'],
  reasoningEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] as const,
  dwebEnabled: true,
  autoUpdateAvailable: true,
  normalizeVariant: (_v: string) => 'base',
  normalizeEngine: (v: string) => (['auto', 'web-speech', 'moonshine'].includes(v) ? v : 'auto'),
};

const norm = (patch: Record<string, unknown>, over: Partial<typeof deps> = {}) =>
  normalizeSettingsPatch(patch, { ...deps, ...over });

describe('normalizeSettingsPatch — whitelist', () => {
  test('drops unknown keys entirely', () => {
    expect(norm({ hackerKey: 1, providerModel: 'x', dwebChoiceMade: true })).toEqual({ providerModel: 'x' });
  });
  test('a JSON-parsed __proto__ payload cannot pollute Object.prototype', () => {
    // JSON.parse puts __proto__ as a real own key (unlike an object literal),
    // which is the actual attack surface for a settings blob from storage/import.
    const malicious = JSON.parse('{"__proto__":{"polluted":true},"providerModel":"x"}');
    const out = norm(malicious);
    expect(out).toEqual({ providerModel: 'x' });
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(({} as any).polluted).toBeUndefined(); // global prototype untouched
  });
  test('empty patch → empty object', () => {
    expect(norm({})).toEqual({});
  });
  test('garbage-typed known keys are dropped, not coerced to junk', () => {
    expect(norm({ voiceEnabled: 'yes', devMode: 1, reasoningEnabled: null })).toEqual({});
  });
});

describe('normalizeSettingsPatch — booleans + enums', () => {
  test('preserves the OCR install intent used by historical backups', () => {
    expect(norm({ ocrEnabled: true })).toEqual({ ocrEnabled: true });
    expect(norm({ ocrEnabled: 'yes' })).toEqual({});
  });
  test('passes real booleans through', () => {
    expect(norm({ voiceEnabled: true, devMode: false, advancedAutomationEnabled: true, autoMemoryEnabled: false }))
      .toEqual({ voiceEnabled: true, devMode: false, advancedAutomationEnabled: true, autoMemoryEnabled: false });
  });
  test('voiceVariant always coerced through normalizeVariant', () => {
    expect(norm({ voiceVariant: 'whatever' })).toEqual({ voiceVariant: 'base' });
  });
  test('voiceEngine coerces unknown to auto, keeps valid', () => {
    expect(norm({ voiceEngine: 'bogus' })).toEqual({ voiceEngine: 'auto' });
    expect(norm({ voiceEngine: 'moonshine' })).toEqual({ voiceEngine: 'moonshine' });
  });
  test('reasoningEffort gated to known levels', () => {
    expect(norm({ reasoningEffort: 'high' })).toEqual({ reasoningEffort: 'high' });
    expect(norm({ reasoningEffort: 'ultra' })).toEqual({});
  });
  test('the first tab switch and its one-time offer answer are booleans only', () => {
    expect(norm({ firstTabEnabled: true, firstTabOffered: true }))
      .toEqual({ firstTabEnabled: true, firstTabOffered: true });
    expect(norm({ firstTabEnabled: false })).toEqual({ firstTabEnabled: false });
    expect(norm({ firstTabEnabled: 'yes', firstTabOffered: 1 })).toEqual({});
  });
  test('frontDoorView gated to panel|home; anything else dropped', () => {
    expect(norm({ frontDoorView: 'panel' })).toEqual({ frontDoorView: 'panel' });
    expect(norm({ frontDoorView: 'home' })).toEqual({ frontDoorView: 'home' });
    expect(norm({ frontDoorView: 'popup' })).toEqual({});
    expect(norm({ frontDoorView: true })).toEqual({});
  });
});

describe('normalizeSettingsPatch — providers + models', () => {
  test('providerName gated to known providers', () => {
    expect(norm({ providerName: 'anthropic' })).toEqual({ providerName: 'anthropic' });
    expect(norm({ providerName: 'evilcorp' })).toEqual({});
  });
  test('providerModel trims + caps at 200; empty string allowed (means default)', () => {
    expect(norm({ providerModel: '  m  ' })).toEqual({ providerModel: 'm' });
    expect(norm({ providerModel: '' })).toEqual({ providerModel: '' });
    expect((norm({ providerModel: 'x'.repeat(500) }).providerModel as string).length).toBe(200);
  });
  test('openrouterModels: strings only, trimmed, de-duped, capped at 200', () => {
    expect(norm({ openrouterModels: ['a', ' a ', 2, '', 'b', null] })).toEqual({ openrouterModels: ['a', 'b'] });
    const big = Array.from({ length: 300 }, (_, i) => `m${i}`);
    expect((norm({ openrouterModels: big }).openrouterModels as string[]).length).toBe(200);
  });
  test('runnerModel trims + caps; "" means inherit', () => {
    expect(norm({ runnerModel: '  fast  ' })).toEqual({ runnerModel: 'fast' });
    expect(norm({ runnerModel: '' })).toEqual({ runnerModel: '' });
  });
});

describe('normalizeSettingsPatch — numeric clamps', () => {
  test('preserves and bounds historical audit retention settings', () => {
    expect(norm({ auditLogMaxEntries: 100_000 })).toEqual({ auditLogMaxEntries: 100_000 });
    expect(norm({ auditLogMaxEntries: 0 })).toEqual({ auditLogMaxEntries: 1 });
    expect(norm({ auditLogMaxEntries: 2_000_000 })).toEqual({ auditLogMaxEntries: 1_000_000 });
  });
  test('voiceSilenceMs clamped to [250, 30000] and rounded', () => {
    expect(norm({ voiceSilenceMs: 10 })).toEqual({ voiceSilenceMs: 250 });
    expect(norm({ voiceSilenceMs: 999999 })).toEqual({ voiceSilenceMs: 30_000 });
    expect(norm({ voiceSilenceMs: 1000.7 })).toEqual({ voiceSilenceMs: 1001 });
    expect(norm({ voiceSilenceMs: 'x' })).toEqual({});
  });
  test('vaultAutoLockMs: 0/garbage → 0 (never); else clamp [60000, 24h]', () => {
    expect(norm({ vaultAutoLockMs: 0 })).toEqual({ vaultAutoLockMs: 0 });
    expect(norm({ vaultAutoLockMs: 'nope' })).toEqual({ vaultAutoLockMs: 0 });
    expect(norm({ vaultAutoLockMs: 1000 })).toEqual({ vaultAutoLockMs: 60_000 });
    expect(norm({ vaultAutoLockMs: 999_999_999 })).toEqual({ vaultAutoLockMs: 24 * 60 * 60 * 1000 });
    // present-but-undefined is still "not present" — key omitted
    expect(norm({ vaultAutoLockMs: undefined })).toEqual({});
  });
  test('vault-only normalizer is byte-for-value identical to the full settings route', () => {
    for (const value of [undefined, 0, -1, 1_000, 60_001, 999_999_999, 'nope']) {
      expect(normalizeVaultAutoLockPatch({ vaultAutoLockMs: value }))
        .toEqual(norm({ vaultAutoLockMs: value }));
    }
  });
  test('spendLimitUsd: positive clamps to <=100000; 0/garbage/negative → 0', () => {
    expect(norm({ spendLimitUsd: 5 })).toEqual({ spendLimitUsd: 5 });
    expect(norm({ spendLimitUsd: 1e9 })).toEqual({ spendLimitUsd: 100_000 });
    expect(norm({ spendLimitUsd: -3 })).toEqual({ spendLimitUsd: 0 });
    expect(norm({ spendLimitUsd: 'x' })).toEqual({ spendLimitUsd: 0 });
  });
});

describe('normalizeSettingsPatch — pricingOverrides sanitize', () => {
  test('keeps only finite non-negative rate leaves; drops junk keys + NaN', () => {
    expect(norm({
      pricingOverrides: {
        'm1': { input: 1, output: 2, cacheRead: 0, cacheWrite: 3, evil: 9 },
        'm2': { input: -1, output: 'x' },        // all leaves invalid → model dropped
        'm3': 'not-an-object',
      },
    })).toEqual({ pricingOverrides: { m1: { input: 1, output: 2, cacheRead: 0, cacheWrite: 3 } } });
  });
  test('non-object pricingOverrides dropped', () => {
    expect(norm({ pricingOverrides: 'x' })).toEqual({});
  });
});

describe('normalizeSettingsPatch — dweb gate', () => {
  test('dwebEnabled honored only when the build flag is on', () => {
    expect(norm({ dwebEnabled: true })).toEqual({ dwebEnabled: true });
    expect(norm({ dwebEnabled: true }, { dwebEnabled: false })).toEqual({});
  });
  test('non-boolean dwebEnabled dropped even when build flag on', () => {
    expect(norm({ dwebEnabled: 'yes' })).toEqual({});
  });
});

describe('normalizeSettingsPatch - auto-update gate (preview-only key)', () => {
  test('autoUpdateEnabled honored only where the package carries the key', () => {
    expect(norm({ autoUpdateEnabled: false })).toEqual({ autoUpdateEnabled: false });
    expect(norm({ autoUpdateEnabled: true }, { autoUpdateAvailable: false })).toEqual({});
  });
  test('non-boolean autoUpdateEnabled dropped even when available', () => {
    expect(norm({ autoUpdateEnabled: 'yes' })).toEqual({});
  });
});

describe('normalizeSettingsPatch — ollamaHost (issue #104)', () => {
  test('keeps a valid http(s) origin', () => {
    expect(norm({ ollamaHost: 'http://localhost:11434' })).toEqual({ ollamaHost: 'http://localhost:11434' });
    expect(norm({ ollamaHost: 'http://192.168.1.4:11434' })).toEqual({ ollamaHost: 'http://192.168.1.4:11434' });
    expect(norm({ ollamaHost: 'https://ollama.example.com' })).toEqual({ ollamaHost: 'https://ollama.example.com' });
  });
  test('canonicalizes to the ORIGIN — strips path/query/trailing slash, trims whitespace', () => {
    expect(norm({ ollamaHost: 'http://192.168.1.4:11434/' })).toEqual({ ollamaHost: 'http://192.168.1.4:11434' });
    expect(norm({ ollamaHost: 'http://192.168.1.4:11434/api/tags' })).toEqual({ ollamaHost: 'http://192.168.1.4:11434' });
    expect(norm({ ollamaHost: '  http://192.168.1.4:11434  ' })).toEqual({ ollamaHost: 'http://192.168.1.4:11434' });
  });
  test('drops a non-http(s) scheme, a malformed URL, a bare host, and a non-string', () => {
    expect(norm({ ollamaHost: 'ftp://192.168.1.4:11434' })).toEqual({});  // only http(s)
    expect(norm({ ollamaHost: 'file:///etc/passwd' })).toEqual({});
    expect(norm({ ollamaHost: '192.168.1.4:11434' })).toEqual({});         // missing scheme
    expect(norm({ ollamaHost: 'not a url' })).toEqual({});
    expect(norm({ ollamaHost: '' })).toEqual({});
    expect(norm({ ollamaHost: 123 })).toEqual({});
  });
});

describe('native authority settings routes', () => {
  const harness = (fail = false) => {
    const defaults = {
      providerName: '', providerModel: '', voiceEnabled: false,
      dwebEnabled: true, vaultAutoLockMs: 2_700_000,
    };
    let current: Record<string, any> = {
      ...defaults,
    };
    const calls: string[] = [];
    const routes = makeKernelSettingsRoutes({
      ready: Promise.resolve(),
      settingsStore: {
        get: () => current,
        update: async (patch) => {
          calls.push(`persist:${Object.keys(patch).sort().join(',')}`);
          if (fail) throw new Error('private-storage-detail');
          current = { ...current, ...patch };
        },
        reset: async (keys) => {
          calls.push(`reset:${keys.sort().join(',')}`);
          if (fail) throw new Error('private-storage-detail');
          current = { ...current };
          for (const key of keys) current[key] = defaults[key as keyof typeof defaults];
        },
      },
      defaults,
      knownProviderNames: ['anthropic', 'ollama'],
      dwebEnabled: true,
      normalizeVariant: () => 'base',
      normalizeEngine: (value) => value === 'moonshine' ? value : 'auto',
      onChanging: (patch) => calls.push(`changing:${Object.keys(patch).sort().join(',')}`),
      onChanged: async (patch) => { calls.push(`changed:${Object.keys(patch).sort().join(',')}`); },
      pushState: () => calls.push('state'),
    });
    return { routes, calls, current: () => current };
  };

  test('normalizes, persists, fences lifecycle effects, and returns the merged view', async () => {
    const h = harness();
    await expect(h.routes['settings/update']({ patch: {
      providerName: 'anthropic', providerModel: '  claude  ', dwebEnabled: false,
      invented: 'drop-me',
    } })).resolves.toMatchObject({
      ok: true,
      settings: { providerName: 'anthropic', providerModel: 'claude', dwebEnabled: false },
    });
    expect(h.calls).toEqual([
      'changing:dwebEnabled,providerModel,providerName',
      'persist:dwebEnabled,providerModel,providerName',
      'changed:dwebEnabled,providerModel,providerName', 'state',
    ]);
  });

  test('OFF then ON cannot revive a publication admitted before the settings change', async () => {
    const fence = createDwebPublicationFence();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    let admitted!: () => boolean;
    const publication = fence.run(async (current) => {
      admitted = current;
      enter();
      await held;
      return current();
    });
    await entered;
    let current = { dwebEnabled: true };
    const routes = makeKernelSettingsRoutes({
      ready: Promise.resolve(),
      settingsStore: {
        get: () => current,
        update: async (patch) => { current = { ...current, ...patch }; },
        reset: async () => {},
      },
      defaults: { dwebEnabled: true },
      knownProviderNames: [],
      dwebEnabled: true,
      normalizeVariant: () => 'base',
      normalizeEngine: () => 'auto',
      onChanging: (patch) => {
        if (patch.dwebEnabled === false) fence.invalidate();
      },
      onChanged: async () => {},
      pushState: () => {},
    });
    expect(admitted()).toBe(true);
    await routes['settings/update']({ patch: { dwebEnabled: false } });
    await routes['settings/update']({ patch: { dwebEnabled: true } });
    expect(admitted()).toBe(false);
    release();
    expect(await publication).toBe(false);
  });

  test('reset uses package defaults and any post-dispatch loss stays unknown', async () => {
    const h = harness();
    await expect(h.routes['settings/reset']({ keys: ['providerName', 'unknown'] }))
      .resolves.toMatchObject({ ok: true, settings: { providerName: '' } });
    const failed = harness(true);
    await expect(failed.routes['settings/update']({ patch: { voiceEnabled: true } }))
      .resolves.toMatchObject({
        ok: false, code: 'settings-update-outcome-unknown', outcomeKnown: false,
        retryable: false,
      });
    expect(JSON.stringify(await failed.routes['settings/update']({ patch: { voiceEnabled: true } })))
      .not.toContain('private-storage-detail');
  });
});

test('discovery preference is a preview-only strict boolean and cannot grant transport consent', () => {
  for (const enabled of [true, false]) {
    expect(norm({ dwebDiscoveryEnabled: enabled })).toEqual({ dwebDiscoveryEnabled: enabled });
    expect(norm({ dwebDiscoveryEnabled: enabled }, { dwebEnabled: false })).toEqual({});
  }
  for (const enabled of [undefined, null, 'true', 'false', 1, 0]) {
    expect(norm({ dwebDiscoveryEnabled: enabled })).toEqual({});
  }
});

test('locked settings routes admit only browsing network keys and refuse agent configuration changes', async () => {
  let locked = true;
  let current: Record<string, any> = {
    dwebEnabled: false, dwebDiscoveryEnabled: false,
    confirmWebWrites: true, dwebAgentEnabled: false,
    advancedAutomationEnabled: false, autoMemoryEnabled: false,
    providerName: 'anthropic',
  };
  const routes = makeKernelSettingsRoutes({
    ready: Promise.resolve(),
    settingsStore: {
      get: () => current,
      update: async (patch) => { current = { ...current, ...patch }; },
      reset: async (keys) => { for (const k of keys) current[k] = false; },
    },
    defaults: { ...current },
    knownProviderNames: ['anthropic', 'openai'],
    dwebEnabled: true,
    normalizeVariant: () => 'base',
    normalizeEngine: () => 'auto',
    isVaultLocked: () => locked,
  });

  // Browsing network toggles stay writable while locked and return ONLY browsing settings.
  const lockedUpdate = await routes['settings/update']({ patch: { dwebEnabled: true } });
  expect(lockedUpdate).toEqual({ ok: true, settings: { dwebEnabled: true, dwebDiscoveryEnabled: false } });
  const updatedSettings = lockedUpdate.settings ?? {};
  expect(Object.hasOwn(updatedSettings, 'confirmWebWrites')).toBe(false);
  expect(Object.hasOwn(updatedSettings, 'providerName')).toBe(false);
  expect(Object.hasOwn(updatedSettings, 'dwebAgentEnabled')).toBe(false);

  const lockedReset = await routes['settings/reset']({ keys: ['dwebEnabled'] });
  expect(lockedReset).toEqual({ ok: true, settings: { dwebEnabled: false, dwebDiscoveryEnabled: false } });
  const resetSettings = lockedReset.settings ?? {};
  expect(Object.hasOwn(resetSettings, 'confirmWebWrites')).toBe(false);
  expect(Object.hasOwn(resetSettings, 'providerName')).toBe(false);

  // Agent protections and configuration refuse while locked.
  for (const patch of [
    { confirmWebWrites: false },
    { dwebAgentEnabled: true },
    { advancedAutomationEnabled: true },
    { autoMemoryEnabled: true },
    { providerName: 'openai' },
    { dwebEnabled: true, confirmWebWrites: false },
  ]) {
    await expect(routes['settings/update']({ patch })).resolves.toEqual({ ok: false, error: 'vault-locked' });
  }
  await expect(routes['settings/reset']({ keys: ['dwebEnabled', 'dwebAgentEnabled'] }))
    .resolves.toEqual({ ok: false, error: 'vault-locked' });
  expect(current.confirmWebWrites).toBe(true);
  expect(current.dwebAgentEnabled).toBe(false);

  // Unlock permits agent settings again.
  locked = false;
  await expect(routes['settings/update']({ patch: { dwebAgentEnabled: true } }))
    .resolves.toMatchObject({ ok: true, settings: { dwebAgentEnabled: true } });
});

test('delayed settingsStore hydrate read aborts private settings/update and settings/reset on lock with zero writes while public browsing keys remain writable', async () => {
  const { makeSettingsStore } = await import('../../extension/background/settings-store.js');
  let locked = false;
  let unlockGen = 1;
  let releaseRead!: () => void;
  const readGate = new Promise<void>((r) => { releaseRead = r; });
  const kvWrites: any[] = [];
  const store = makeSettingsStore({
    kv: {
      get: async () => { await readGate; return { confirmWebWrites: true, dwebEnabled: false }; },
      set: async (k: string, v: any) => { kvWrites.push({ k, v }); },
    },
    key: 'settings.v1',
    defaults: { confirmWebWrites: true, dwebEnabled: false, dwebDiscoveryEnabled: false },
  });
  const routes = makeKernelSettingsRoutes({
    ready: Promise.resolve(),
    settingsStore: store,
    defaults: { confirmWebWrites: true, dwebEnabled: false, dwebDiscoveryEnabled: false },
    knownProviderNames: ['anthropic'],
    dwebEnabled: true,
    normalizeVariant: () => 'base',
    normalizeEngine: () => 'auto',
    isVaultLocked: () => locked,
    captureUnlockAuthority: () => {
      if (locked) return () => false;
      const g = unlockGen;
      return () => !locked && unlockGen === g;
    },
  });

  const updateTask = routes['settings/update']({ patch: { confirmWebWrites: false } });
  const resetTask = routes['settings/reset']({ keys: ['confirmWebWrites'] });
  await new Promise((r) => setTimeout(r, 15));
  locked = true;
  unlockGen += 1;
  releaseRead();

  expect(await updateTask).toMatchObject({ ok: false, error: 'vault-locked' });
  expect(await resetTask).toMatchObject({ ok: false, error: 'vault-locked' });
  expect(kvWrites).toHaveLength(0);
  expect(store.get().confirmWebWrites).toBe(true);

  // Public browsing toggle still succeeds while locked!
  const publicRes = await routes['settings/update']({ patch: { dwebEnabled: true } });
  expect(publicRes).toEqual({ ok: true, settings: { dwebEnabled: true, dwebDiscoveryEnabled: false } });
  expect(kvWrites).toHaveLength(1);
});
