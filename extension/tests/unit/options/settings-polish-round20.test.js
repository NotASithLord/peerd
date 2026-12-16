// @ts-check
// Regression tests for B44-B51 and B53:
// Settings rail visibility, 20/26 section headings and Skills rows, native
// toolbar preference, plain browser-accurate Settings copy, switch-row pills,
// Activity severity text cues, Assistant cards at 420 px, single provider
// setup route, and flat Start search field.

import m from '/vendor/mithril/mithril.js';
import { describe, it, expect } from '../../framework.js';
import { OptionsApp } from '/options/components/options-app.js';
import { BehaviorSection } from '/options/sections/behavior.js';
import { VoiceSection } from '/options/sections/voice.js';
import { OcrSection } from '/options/sections/ocr.js';
import { MemoryView } from '/options/sections/memory.js';
import { TransferSection } from '/options/sections/transfer.js';
import { applyImport, buildExport, inspectImport } from '/peerd-runtime/transfer/transfer.js';
import { CostsSection } from '/options/sections/costs.js';
import { VaultSection } from '/options/sections/vault.js';
import { ProvidersSection } from '/options/sections/providers.js';
import { DwebSection } from '/options/sections/dweb.js';
import { ActivityView } from '/options/sections/activity.js';
import { ChatView } from '/sidepanel/components/chat-view.js';

const settle = async (ms = 15) => {
  await new Promise((resolve) => setTimeout(resolve, ms));
  m.redraw.sync?.();
};

/** @param {string} href */
const loadSheet = (href) => new Promise((resolve, reject) => {
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = href;
  link.onload = () => resolve(link);
  link.onerror = () => reject(new Error(`stylesheet failed to load: ${href}`));
  document.head.appendChild(link);
});

/** @param {string[]} hrefs @param {(links: HTMLLinkElement[]) => void | Promise<void>} fn */
const withSheets = async (hrefs, fn) => {
  const links = /** @type {HTMLLinkElement[]} */ (await Promise.all(hrefs.map(loadSheet)));
  try {
    await fn(links);
  } finally {
    links.forEach((link) => link.remove());
  }
};

const UNLOCKED_STATE = {
  hydrated: true,
  vault: { initialized: true, locked: false, prfEnrolled: false, hasRecovery: true, webauthnAvailable: true },
  providers: { current: 'anthropic', hasKey: true, model: 'claude' },
  composer: { provider: 'anthropic', model: 'claude', canSend: true, reason: null },
  settings: {
    frontDoorView: 'panel',
    firstTabEnabled: false,
    reasoningEnabled: true,
    reasoningEffort: 'medium',
    confirmWebWrites: true,
    schemaValidatedReplies: false,
    advancedAutomationEnabled: true,
    devMode: false,
    autoResumeInterruptedTurns: true,
    providerFailoverEnabled: true,
    providerFallbacks: [],
    prewalkEnabled: false,
    enginePrewalkEnabled: false,
    webActorActionSurface: 'tools',
    providerName: 'anthropic',
    autoMemoryEnabled: true,
    dwebEnabled: true,
    dwebAgentEnabled: false,
    voiceEnabled: false,
    voiceOnboardingDismissed: false,
    spendLimitUsd: 0,
    pricingOverrides: {},
  },
  session: {
    sessionId: 'round20-session',
    provider: 'anthropic',
    model: 'claude',
    permission: { mode: 'act', confirmActions: false },
    messages: [],
  },
  capabilities: {
    pdfOcr: { status: 'available' },
    moonshineVoiceHost: { status: 'available' },
  },
};

describe('Round 20 polish: B44-B51 and B53', () => {
  it('B44: Settings scrolls the selected nav entry into nearest view at 771 px without moving focus', async () => {
    await withSheets(['/sidepanel/styles.css', '/options/options.css'], async () => {
      const styleTag = document.createElement('style');
      styleTag.textContent = '#round20-b44-root .options-shell { height: 771px; }';
      document.head.appendChild(styleTag);
      const root = document.createElement('div');
      root.id = 'round20-b44-root';
      root.style.cssText = 'position:fixed; inset:0 auto auto 0; width:1080px; height:771px; overflow:hidden;';
      const focusSink = document.createElement('button');
      focusSink.textContent = 'outside';
      document.body.appendChild(focusSink);
      document.body.appendChild(root);
      focusSink.focus();
      let currentSection = 'dweb';
      const send = async (/** @type {any} */ msg) => {
        if (msg?.type === 'memory/suggestions') return { ok: true, suggestions: [] };
        if (msg?.type === 'dweb/distributed/info') return { ok: true, running: true, rendezvous: 'up', linkedCount: 1 };
        if (msg?.type === 'provider/status') return { ok: true, providers: [] };
        return { ok: true };
      };
      try {
        m.mount(root, {
          view: () => m(OptionsApp, { state: UNLOCKED_STATE, send, section: currentSection }),
        });
        await settle(30);
        const nav = /** @type {HTMLElement | null} */ (root.querySelector('.options-nav'));
        const active = /** @type {HTMLElement | null} */ (root.querySelector('.options-nav-item.is-active'));
        if (!nav || !active) throw new Error('nav or active item missing');
        expect(nav.scrollHeight).toBeGreaterThan(nav.clientHeight);
        const navRect = nav.getBoundingClientRect();
        const itemRect = active.getBoundingClientRect();
        expect(itemRect.top >= navRect.top - 1).toBe(true);
        expect(itemRect.bottom <= navRect.bottom + 1).toBe(true);
        expect(document.activeElement).toBe(focusSink);

        currentSection = 'providers';
        m.redraw.sync();
        await settle(20);
        const topActive = /** @type {HTMLElement | null} */ (root.querySelector('.options-nav-item.is-active'));
        if (!topActive) throw new Error('top active item missing');
        const topRect = topActive.getBoundingClientRect();
        expect(topRect.top >= navRect.top - 1).toBe(true);
        expect(topRect.bottom <= navRect.bottom + 1).toBe(true);
        expect(document.activeElement).toBe(focusSink);
      } finally {
        m.mount(root, null);
        root.remove();
        focusSink.remove();
        styleTag.remove();
      }
    });
  });

  it('B45: Settings headings use 20/26 style and Skills uses one title with Settings rows and switches', async () => {
    await withSheets(['/sidepanel/styles.css', '/options/options.css'], async () => {
      const root = document.createElement('div');
      document.body.appendChild(root);
      const send = async (/** @type {any} */ msg) => {
        if (msg?.type === 'cost/total') return { ok: true, usd: 0, tokens: 0, chats: 0 };
        if (msg?.type === 'memory/suggestions') return { ok: true, suggestions: [] };
        if (msg?.type === 'skills/list') {
          return {
            ok: true,
            skills: [{
              id: 'skill-1',
              name: 'summary-helper',
              description: 'Summarizes long pages cleanly.',
              source: 'local',
              version: '1.0',
              enabled: true,
              sizeBytes: 1024,
            }],
          };
        }
        return { ok: true };
      };
      try {
        m.mount(root, {
          view: () => m('.options-page', [
            m(CostsSection, { state: UNLOCKED_STATE, send }),
            m(OcrSection, { state: UNLOCKED_STATE, send }),
          ]),
        });
        await settle(20);
        const headings = [...root.querySelectorAll('.options-page h3')];
        expect(headings.length).toBeGreaterThan(2);
        for (const h3 of headings) {
          const style = getComputedStyle(h3);
          expect(style.fontSize).toBe('20px');
          expect(style.lineHeight).toBe('26px');
        }

        m.mount(root, null);
        m.mount(root, {
          view: () => m(OptionsApp, { state: UNLOCKED_STATE, send, section: 'skills' }),
        });
        await settle(30);
        const h2s = [...root.querySelectorAll('.options-page h2')].map((el) => el.textContent?.trim());
        expect(h2s).toEqual(['Skills']);
        const skillRows = root.querySelectorAll('.skills-list .set-row');
        expect(skillRows.length).toBe(1);
        const sw = root.querySelector('.skills-list button.pd-switch[role="switch"]');
        expect(sw?.getAttribute('aria-checked')).toBe('true');
        expect(sw?.getAttribute('aria-label')).toBe('Enable summary-helper');
        expect(root.querySelector('.skills-list input[type="checkbox"]')).toBe(null);
      } finally {
        m.mount(root, null);
        root.remove();
      }
    });
  });

  it('B46: Behavior hides the extension-only Toolbar button choice in browser-shell mode', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const send = async () => ({ ok: true });
    try {
      m.mount(root, {
        view: () => m(BehaviorSection, { state: UNLOCKED_STATE, send, browserShell: true }),
      });
      await settle();
      expect(root.querySelector('#front-door-view')).toBe(null);
      const labels = [...root.querySelectorAll('.set-row-label')].map((el) => el.textContent);
      expect(labels.includes('Toolbar button')).toBe(false);
      expect(root.textContent?.includes('full-page home')).toBe(false);

      m.mount(root, null);
      m.mount(root, {
        view: () => m(BehaviorSection, { state: UNLOCKED_STATE, send, browserShell: false }),
      });
      await settle();
      expect(root.querySelector('#front-door-view') !== null).toBe(true);
    } finally {
      m.mount(root, null);
      root.remove();
    }
  });

  it('B47: Settings sections use plain browser-accurate copy and put technical details behind Details', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const send = async (/** @type {any} */ msg) => {
      if (msg?.type === 'memory/export') return { ok: true, payload: { docs: [] } };
      if (msg?.type === 'memory/suggestions') return { ok: true, suggestions: [] };
      if (msg?.type === 'cost/total') return { ok: true, usd: 0, tokens: 0, chats: 0 };
      if (msg?.type === 'provider/status') return { ok: true, providers: [] };
      if (msg?.type === 'sessions/list') return { ok: true, sessions: [] };
      return { ok: true };
    };
    const visibleTextOutsideDetails = () => {
      const clone = /** @type {HTMLElement} */ (root.cloneNode(true));
      clone.querySelectorAll('details').forEach((d) => d.remove());
      return clone.textContent ?? '';
    };
    const tooltipsOutsideDetails = () => {
      const clone = /** @type {HTMLElement} */ (root.cloneNode(true));
      clone.querySelectorAll('details').forEach((d) => d.remove());
      return [...clone.querySelectorAll('[title]')].map((el) => el.getAttribute('title') ?? '').join('\n');
    };
    try {
      // 1. Behavior (browserShell)
      m.mount(root, { view: () => m(BehaviorSection, { state: UNLOCKED_STATE, send, browserShell: true }) });
      await settle();
      for (const btn of root.querySelectorAll('button.set-why')) /** @type {HTMLButtonElement} */ (btn).click();
      m.redraw.sync();
      expect(/\bChrome\b/.test(visibleTextOutsideDetails())).toBe(false);

      // 2. Voice (browserShell) + mic permission help
      const gVoice = /** @type {Record<string, any>} */ (/** @type {unknown} */ (globalThis));
      const hadVoiceSpeech = Object.hasOwn(gVoice, 'SpeechRecognition');
      const origVoiceSpeech = gVoice.SpeechRecognition;
      gVoice.SpeechRecognition = function FakeSpeechRecognition() {};
      try {
        m.mount(root, null);
        const fakeVoiceMgr = {
          subscribe: (/** @type {(s: any) => void} */ cb) => {
            cb({ status: 'error', engine: null, error: 'mic-permission-denied', progress: 0 });
            return () => {};
          },
          getState: () => ({ status: 'error', engine: null, error: 'mic-permission-denied', progress: 0 }),
          clearError: () => {},
        };
        m.mount(root, {
          view: () => m(VoiceSection, { state: UNLOCKED_STATE, send, voiceManager: fakeVoiceMgr, browserShell: true }),
        });
        await settle();
        const voiceVisible = visibleTextOutsideDetails();
        expect(voiceVisible.includes('Web Speech API')).toBe(false);
        expect(voiceVisible.includes('Moonshine')).toBe(false);
        expect(/\bChrome\b/.test(voiceVisible)).toBe(false);
        expect(/audio/i.test(voiceVisible)).toBe(true);

        // Voice confirmation modal keeps Moonshine behind Details.
        const upgradeBtn = /** @type {HTMLButtonElement | undefined} */ (
          [...root.querySelectorAll('button')].find((b) => b.textContent?.includes('Upgrade to on-device'))
        );
        if (!upgradeBtn) throw new Error('Upgrade to on-device button missing');
        upgradeBtn.click();
        await settle();
        const modal = root.querySelector('.peerd-modal');
        expect(modal !== null).toBe(true);
        expect(visibleTextOutsideDetails().includes('Moonshine')).toBe(false);
        expect(modal?.querySelector('details')?.textContent?.includes('Moonshine')).toBe(true);
      } finally {
        if (hadVoiceSpeech) gVoice.SpeechRecognition = origVoiceSpeech;
        else delete gVoice.SpeechRecognition;
      }

      // Voice enabled with on-device engine also keeps model names behind Details.
      m.mount(root, null);
      const localVoiceMgr = {
        subscribe: (/** @type {(s: any) => void} */ cb) => {
          cb({ status: 'available', engine: 'moonshine', error: null, progress: 1 });
          return () => {};
        },
        getState: () => ({ status: 'available', engine: 'moonshine', error: null, progress: 1 }),
        clearError: () => {},
      };
      m.mount(root, {
        view: () => m(VoiceSection, {
          state: { ...UNLOCKED_STATE, settings: { ...UNLOCKED_STATE.settings, voiceEnabled: true } },
          send,
          voiceManager: localVoiceMgr,
          browserShell: true,
        }),
      });
      await settle();
      expect(visibleTextOutsideDetails().includes('Moonshine')).toBe(false);

      // 3. OCR
      m.mount(root, null);
      m.mount(root, { view: () => m(OcrSection, { state: UNLOCKED_STATE, send }) });
      await settle();
      const ocrVisible = visibleTextOutsideDetails();
      expect(ocrVisible.includes('pdf.js')).toBe(false);
      expect(ocrVisible.includes('pinned for this build')).toBe(false);
      expect(ocrVisible.includes('born-digital')).toBe(false);

      // 4. Memory
      m.mount(root, null);
      m.mount(root, { view: () => m(MemoryView, { state: UNLOCKED_STATE, send }) });
      await settle();
      const memVisible = visibleTextOutsideDetails();
      expect(memVisible.includes('AGENTS.md')).toBe(false);
      expect(tooltipsOutsideDetails().includes('AGENTS.md')).toBe(false);
      expect(root.querySelector('details') !== null).toBe(true);

      // 5. Transfer (Backup, Restore after interaction, invalid file alert, Debug bundle)
      m.mount(root, null);
      /** @type {'preview' | 'store'} */
      let importChannel = 'preview';
      /** @type {any} */
      let overrideInspectSummary = null;
      /** @type {any} */
      let overrideImportReply = null;
      /** @type {any[]} */
      const savedProviderEndpoints = [];
      const transferIo = {
        applySettings: async () => {},
        setProviderEndpoints: async (/** @type {any} */ value) => { savedProviderEndpoints.push(value); },
        setSecret: async () => {},
        importMemory: async (/** @type {any} */ p) => ({ written: p?.docs?.length ?? 0, skipped: 0 }),
        saveHook: async () => {},
      };
      const artifactInspectReply = { ok: false, error: 'invalid' };
      const transferSend = async (/** @type {any} */ msg) => {
        if (msg?.type === 'session/list') return { ok: true, sessions: [] };
        if (msg?.type === 'transfer/inspectImport') {
          if (overrideInspectSummary) return { ok: true, summary: overrideInspectSummary };
          return inspectImport({
            payload: msg.payload,
            channel: importChannel,
            knownSettingKeys: ['providerName'],
          });
        }
        if (msg?.type === 'transfer/import') {
          if (overrideImportReply) return overrideImportReply;
          return applyImport({
            payload: msg.payload,
            channel: importChannel,
            knownSettingKeys: ['providerName'],
            io: transferIo,
          });
        }
        if (msg?.type === 'import/inspect') return artifactInspectReply;
        return send(msg);
      };
      m.mount(root, { view: () => m(TransferSection, { state: UNLOCKED_STATE, send: transferSend }) });
      await settle();
      const transferVisible = visibleTextOutsideDetails();
      expect(transferVisible.includes('OpenTelemetry')).toBe(false);
      expect(transferVisible.includes('OTel')).toBe(false);
      expect(/\bJSON\b/.test(transferVisible)).toBe(false);
      expect(transferVisible.includes('.peerd')).toBe(false);
      expect(/provider endpoints/i.test(transferVisible)).toBe(false);
      expect(/preview builds|Peerd Preview/i.test(transferVisible)).toBe(false);
      // Backup copy does not promise a peer identity in every file, and keeps the passphrase warning.
      expect(transferVisible).toContain('If you have a peer identity, Peerd also saves it in the backup.');
      expect(transferVisible.includes('and your encrypted peer identity.')).toBe(false);
      expect(transferVisible).toContain('the passphrase protects your saved credentials and identity');

      // Invalid artifact files (malformed JSON and failed inspect) must not name .peerd outside Details.
      const artifactInput = /** @type {HTMLInputElement | null} */ (root.querySelector('#peerd-artifact-file'));
      if (!artifactInput) throw new Error('artifact file input missing');
      Object.defineProperty(artifactInput, 'files', {
        configurable: true,
        value: [{ size: 16, text: async () => 'not json' }],
      });
      artifactInput.dispatchEvent(new Event('change'));
      await settle(30);
      expect(visibleTextOutsideDetails().includes('.peerd')).toBe(false);
      Object.defineProperty(artifactInput, 'files', {
        configurable: true,
        value: [{ size: 16, text: async () => '{"bad":true}' }],
      });
      artifactInput.dispatchEvent(new Event('change'));
      await settle(30);
      expect(visibleTextOutsideDetails().includes('.peerd')).toBe(false);

      const backupInput = /** @type {HTMLInputElement | null} */ (root.querySelector('#peerd-backup-file'));
      if (!backupInput) throw new Error('backup file input missing');
      const selectBackupPayload = async (/** @type {any} */ payload) => {
        const serialized = JSON.stringify(payload);
        Object.defineProperty(backupInput, 'files', {
          configurable: true,
          value: [{ size: serialized.length, text: async () => serialized }],
        });
        backupInput.dispatchEvent(new Event('change'));
        await settle(30);
      };
      const clickApplyImport = async (/** @type {string} */ label) => {
        const btn = /** @type {HTMLButtonElement | undefined} */ (
          [...root.querySelectorAll('#restore-summary button')].find((b) => b.textContent === 'Apply import')
        );
        if (!btn) throw new Error(`Apply import button missing for ${label}`);
        btn.click();
        await settle(30);
      };

      // Real buildExport + inspectImport + applyImport notices with custom providers and device-bound storage.
      const customProviderBackup = await buildExport({
        channel: 'preview',
        storedSettings: { providerName: 'anthropic' },
        providerEndpoints: {
          endpoints: [
            { url: 'https://api.custom.example/v1' },
            { url: 'http://evil.example/steal' },
          ],
        },
        secrets: {},
        passphrase: '',
        memory: { version: 1, docs: [{ id: 'user', body: 'x', updatedAt: 5 }] },
        hooks: [],
        skills: [],
      });
      importChannel = 'preview';
      await selectBackupPayload(customProviderBackup);
      expect(root.querySelector('#restore-summary') !== null).toBe(true);
      const customSummaryVisible = visibleTextOutsideDetails();
      const customSummaryHints = [...root.querySelectorAll('#restore-summary > p.hint')]
        .map((el) => el.textContent ?? '');
      expect(/provider endpoint/i.test(customSummaryVisible)).toBe(false);
      expect(customSummaryVisible).toContain('custom provider(s)');
      expect(customSummaryVisible).toContain('send requests to');
      expect(customSummaryVisible).toContain('https://api.custom.example/v1');
      expect(customSummaryVisible).toContain('http://evil.example/steal');
      expect(customSummaryVisible).toContain('Only proceed if you recognize them');
      expect(customSummaryVisible).toContain('Some data stays on the original device. This backup does not include it.');
      expect(customSummaryVisible.includes('Device-bound state')).toBe(false);
      expect(customSummaryVisible.includes('recreates it')).toBe(false);
      const beforeRequestHint = customSummaryHints.find((t) => t.includes('send requests to'));
      expect(beforeRequestHint !== undefined).toBe(true);
      expect(beforeRequestHint?.includes('https://api.custom.example/v1')).toBe(true);
      expect(beforeRequestHint?.includes('http://evil.example/steal')).toBe(false);
      const beforeSkipHint = customSummaryHints.find((t) => t.includes('http://evil.example/steal'));
      expect(beforeSkipHint !== undefined).toBe(true);
      expect(beforeSkipHint?.includes('Will skip 1')).toBe(true);
      expect(beforeSkipHint?.includes('send requests to')).toBe(false);
      expect(beforeSkipHint?.includes('https://api.custom.example/v1')).toBe(false);
      expect(customSummaryVisible.includes('dpop-keys')).toBe(false);
      expect(customSummaryVisible.includes('opfs-workspaces')).toBe(false);
      expect(customSummaryVisible.includes('device-key')).toBe(false);
      expect(customSummaryVisible.includes('engine-registries')).toBe(false);
      expect(/\bbuild\b/i.test(customSummaryVisible)).toBe(false);
      const customSummaryDetails = [...root.querySelectorAll('#restore-summary details')]
        .map((d) => d.textContent ?? '').join('\n');
      expect(customSummaryDetails.includes('dpop-keys')).toBe(true);
      expect(customSummaryDetails.includes('opfs-workspaces')).toBe(true);

      await clickApplyImport('real custom provider import');
      expect(savedProviderEndpoints.length).toBe(1);
      expect(savedProviderEndpoints[0].endpoints.map((/** @type {any} */ e) => e.url))
        .toEqual(['https://api.custom.example/v1']);
      const customAfterVisible = visibleTextOutsideDetails();
      const customAfterHints = [...root.querySelectorAll('p.hint')]
        .filter((el) => !el.closest('details'))
        .map((el) => el.textContent ?? '');
      expect(/provider endpoint/i.test(customAfterVisible)).toBe(false);
      expect(customAfterVisible).toContain('custom provider(s)');
      expect(customAfterVisible).toContain('https://api.custom.example/v1');
      expect(customAfterVisible).toContain('http://evil.example/steal');
      expect(customAfterVisible).toContain('Some data stays on the original device. This backup does not include it.');
      expect(customAfterVisible.includes('Device-bound state')).toBe(false);
      expect(customAfterVisible.includes('recreates it')).toBe(false);
      expect(customAfterVisible.includes('Only proceed if you recognize them')).toBe(false);
      expect(customAfterVisible.includes('This import adds')).toBe(false);
      const afterKeptHint = customAfterHints.find((t) => t.includes('Kept custom provider(s)'));
      expect(afterKeptHint !== undefined).toBe(true);
      expect(afterKeptHint?.includes('https://api.custom.example/v1')).toBe(true);
      expect(afterKeptHint?.includes('http://evil.example/steal')).toBe(false);
      const afterDroppedHint = customAfterHints.find((t) => t.includes('Dropped 1'));
      expect(afterDroppedHint !== undefined).toBe(true);
      expect(afterDroppedHint?.includes('http://evil.example/steal')).toBe(true);
      expect(afterDroppedHint?.includes('https://api.custom.example/v1')).toBe(false);
      expect(customAfterVisible.includes('dpop-keys')).toBe(false);
      expect(customAfterVisible.includes('opfs-workspaces')).toBe(false);
      expect(customAfterVisible.includes('device-key')).toBe(false);
      expect(customAfterVisible.includes('engine-registries')).toBe(false);
      expect(/\bbuild\b/i.test(customAfterVisible)).toBe(false);
      expect(root.querySelector('#transfer-import-status')?.textContent).toContain('1 setting(s)');
      expect(root.querySelector('#transfer-import-status')?.textContent).toContain('1 custom provider(s)');
      const customAfterDetails = [...root.querySelectorAll('details')]
        .map((d) => d.textContent ?? '').join('\n');
      expect(customAfterDetails.includes('dpop-keys')).toBe(true);
      expect(customAfterDetails.includes('opfs-workspaces')).toBe(true);

      // Real preview backup with a peer identity imported on the store channel:
      // keep the skip-identity warning visible and move build + storage names into Details.
      const previewIdentityBackup = await buildExport({
        channel: 'preview',
        storedSettings: { providerName: 'anthropic', dwebMaxPeers: 8 },
        providerEndpoints: null,
        secrets: {},
        passphrase: '',
        memory: null,
        hooks: [],
        skills: [],
        dweb: {
          identityRecord: {
            format: 'peerd-identity-record',
            version: 1,
            did: 'did:key:zTestPreviewIdentity',
            capsule: 'AAAA',
            wrappers: [],
            updatedAt: 1,
          },
        },
      });
      importChannel = 'store';
      await selectBackupPayload(previewIdentityBackup);
      expect(root.querySelector('#restore-summary') !== null).toBe(true);
      const storeSummaryVisible = visibleTextOutsideDetails();
      expect(storeSummaryVisible).toContain('peer identity');
      expect(storeSummaryVisible).toContain('will be skipped');
      expect(/preview backup/i.test(storeSummaryVisible)).toBe(false);
      expect(/store build/i.test(storeSummaryVisible)).toBe(false);
      expect(/\bbuild\b/i.test(storeSummaryVisible)).toBe(false);
      expect(storeSummaryVisible.includes('dpop-keys')).toBe(false);
      expect(storeSummaryVisible.includes('opfs-workspaces')).toBe(false);
      const storeSummaryDetails = [...root.querySelectorAll('#restore-summary details')]
        .map((d) => d.textContent ?? '').join('\n');
      expect(storeSummaryDetails.includes('preview backup')).toBe(true);
      expect(storeSummaryDetails.includes('store build')).toBe(true);
      expect(storeSummaryDetails.includes('dpop-keys')).toBe(true);
      expect(storeSummaryDetails.includes('opfs-workspaces')).toBe(true);

      await clickApplyImport('store channel preview identity import');
      const storeAfterVisible = visibleTextOutsideDetails();
      expect(storeAfterVisible).toContain('peer identity');
      expect(storeAfterVisible).toContain('will be skipped');
      expect(/preview backup/i.test(storeAfterVisible)).toBe(false);
      expect(/store build/i.test(storeAfterVisible)).toBe(false);
      expect(/\bbuild\b/i.test(storeAfterVisible)).toBe(false);
      expect(storeAfterVisible.includes('dpop-keys')).toBe(false);
      expect(storeAfterVisible.includes('opfs-workspaces')).toBe(false);
      const storeAfterDetails = [...root.querySelectorAll('details')]
        .map((d) => d.textContent ?? '').join('\n');
      expect(storeAfterDetails.includes('preview backup')).toBe(true);
      expect(storeAfterDetails.includes('store build')).toBe(true);
      expect(storeAfterDetails.includes('dpop-keys')).toBe(true);
      expect(storeAfterDetails.includes('opfs-workspaces')).toBe(true);

      // Inspecting a backup from another channel keeps build names behind Details.
      overrideInspectSummary = {
        settingsKeys: ['providerName'],
        hasSecrets: false,
        hasIdentityRecord: false,
        dwebDropped: false,
        memoryDocs: 1,
        hooks: 0,
        skills: [],
        notices: [],
        sourceChannel: 'other-release',
        requiresPassphrase: false,
      };
      await selectBackupPayload({ settings: { providerName: 'anthropic' } });
      expect(root.querySelector('#restore-summary') !== null).toBe(true);
      const summaryVisible = visibleTextOutsideDetails();
      expect(summaryVisible.includes('other-release')).toBe(false);
      expect(/\bbuild\b/i.test(summaryVisible)).toBe(false);
      const summaryDetailsText = [...root.querySelectorAll('#restore-summary details')]
        .map((d) => d.textContent ?? '').join('\n');
      expect(summaryDetailsText.includes('other-release')).toBe(true);

      // Partial import failure also avoids "provider endpoint(s)".
      overrideImportReply = {
        ok: false,
        error: 'import-partial',
        failure: 'write-failed',
        partial: { settings: 1, secrets: 1, providerEndpoints: 2, memoryWritten: 1, hooks: 0 },
      };
      await clickApplyImport('partial import test');
      expect(/provider endpoint/i.test(visibleTextOutsideDetails())).toBe(false);
      overrideInspectSummary = null;
      overrideImportReply = null;

      // 6. Costs
      m.mount(root, null);
      m.mount(root, { view: () => m(CostsSection, { state: UNLOCKED_STATE, send }) });
      await settle();
      const costsVisible = visibleTextOutsideDetails();
      expect(costsVisible.includes('BYOK')).toBe(false);
      expect(costsVisible.includes('1M tokens')).toBe(false);

      // 7. Vault
      m.mount(root, null);
      m.mount(root, { view: () => m(VaultSection, { state: UNLOCKED_STATE, send }) });
      await settle();
      const vaultVisible = visibleTextOutsideDetails();
      expect(/\bPRF\b/.test(vaultVisible)).toBe(false);
      expect(/\bFIDO2\b/.test(vaultVisible)).toBe(false);
      expect(/\bWebAuthn\b/.test(vaultVisible)).toBe(false);

      // 8. Providers
      m.mount(root, null);
      m.mount(root, { view: () => m(ProvidersSection, { state: UNLOCKED_STATE, send }) });
      await settle();
      const provVisible = visibleTextOutsideDetails();
      expect(provVisible.includes('OpenAI-compatible')).toBe(false);
      expect(provVisible.includes('daemon')).toBe(false);
      expect(provVisible.includes('HTTPS-fronted')).toBe(false);
      expect(provVisible.includes('per-token')).toBe(false);
    } finally {
      m.mount(root, null);
      root.remove();
    }
  });

  it('B48: switch rows do not repeat ON or OFF next to switches while keeping accessible state and warnings', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const send = async (/** @type {any} */ msg) => {
      if (msg?.type === 'memory/export') return { ok: true, payload: { docs: [] } };
      if (msg?.type === 'memory/suggestions') return { ok: true, suggestions: [] };
      return { ok: true };
    };
    try {
      for (const component of [
        () => m(BehaviorSection, { state: UNLOCKED_STATE, send }),
        () => m(MemoryView, { state: UNLOCKED_STATE, send }),
        () => m(DwebSection, { state: UNLOCKED_STATE, send, loadStatus: async () => null }),
      ]) {
        m.mount(root, { view: component });
        await settle();
        const pills = [...root.querySelectorAll('.set-pill')].map((el) => el.textContent?.trim());
        expect(pills.includes('ON')).toBe(false);
        expect(pills.includes('OFF')).toBe(false);
        const switches = [...root.querySelectorAll('button[role="switch"]')];
        expect(switches.length).toBeGreaterThan(0);
        expect(switches.every((sw) => sw.getAttribute('aria-checked') === 'true' || sw.getAttribute('aria-checked') === 'false')).toBe(true);
        m.mount(root, null);
      }
    } finally {
      m.mount(root, null);
      root.remove();
    }
  });

  it('B49: Activity shows Failed only for confirmed failures and Unknown when Peerd cannot confirm the result', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const send = async () => ({
      ok: true,
      total: 7,
      entries: [
        { id: '1', type: 'tool_failed', when: Date.now(), details: { tool: 'web' } },
        { id: '2', type: 'tool_blocked', when: Date.now(), details: { tool: 'web' } },
        { id: '3', type: 'prompt_injection_suspected', when: Date.now(), details: {} },
        { id: '4', type: 'semantic_report', when: Date.now(), details: { semantic: true, outcome: 'unknown', outcomeKnown: false } },
        { id: '5', type: 'authority_effect_failed', when: Date.now(), details: { outcome: 'unknown', outcomeKnown: false } },
        { id: '6', type: 'web_fetch', when: Date.now(), details: { outcome: 'unknown', method: 'POST', origin: 'https://example.test' } },
        { id: '7', type: 'session_started', when: Date.now(), details: {} },
      ],
    });
    try {
      m.mount(root, { view: () => m(ActivityView, { send }) });
      await settle(20);
      const rows = [...root.querySelectorAll('.log-row')];
      expect(rows.length).toBe(7);
      const severities = rows.map((row) => row.querySelector('.log-severity')?.textContent?.trim() ?? '');
      expect(severities[0]).toBe('Failed');
      expect(severities[1]).toBe('Warning');
      expect(severities[2]).toBe('Alert');
      expect(severities[3]).toBe('Unknown');
      expect(severities[4]).toBe('Unknown');
      expect(severities[5]).toBe('Unknown');
      expect(severities[6]).toBe('');
      expect(rows[0].querySelector('.log-label')?.textContent).toBe('tool failed');
      expect(rows[1].querySelector('.log-label')?.textContent).toBe('tool blocked');
      expect(rows[3].querySelector('.log-label')?.textContent).toBe('semantic call outcome unverified');
      expect(rows[4].querySelector('.log-label')?.textContent).toBe('authority effect unverified');
    } finally {
      m.mount(root, null);
      root.remove();
    }
  });

  it('B50: Assistant speech card matches available engines and all six full prompts fit without clipping at 420 px', async () => {
    await withSheets(['/sidepanel/styles.css'], async () => {
      const root = document.createElement('div');
      root.style.cssText = 'position:fixed; inset:0 auto auto 0; width:420px; height:840px; display:flex; flex-direction:column;';
      document.body.appendChild(root);
      const send = async (/** @type {any} */ msg) => (msg?.type === 'models/options' ? { ok: true, options: [] } : { ok: true });
      const origSetTimeout = globalThis.setTimeout;
      const origClearTimeout = globalThis.clearTimeout;
      const origMatchMedia = window.matchMedia;
      const g = /** @type {Record<string, any>} */ (/** @type {unknown} */ (globalThis));
      const hadSpeech = Object.hasOwn(g, 'SpeechRecognition');
      const hadWebkitSpeech = Object.hasOwn(g, 'webkitSpeechRecognition');
      const origSpeech = g.SpeechRecognition;
      const origWebkitSpeech = g.webkitSpeechRecognition;

      let fakeNow = 0;
      let nextId = 1;
      /** @type {Map<number, { at: number, fn: Function, args: any[] }>} */
      const timers = new Map();
      const flushMicrotasks = async () => {
        for (let i = 0; i < 6; i++) await Promise.resolve();
        m.redraw.sync();
      };
      const advance = async (/** @type {number} */ ms) => {
        await flushMicrotasks();
        const target = fakeNow + ms;
        while (true) {
          let earliestId = null;
          let earliest = null;
          for (const [id, entry] of timers) {
            if (entry.at <= target && (!earliest || entry.at < earliest.at)) {
              earliestId = id;
              earliest = entry;
            }
          }
          if (earliestId === null || !earliest) break;
          timers.delete(earliestId);
          fakeNow = earliest.at;
          earliest.fn(...earliest.args);
          await flushMicrotasks();
        }
        fakeNow = target;
        await flushMicrotasks();
      };

      globalThis.setTimeout = /** @type {any} */ ((/** @type {Function} */ fn, /** @type {number} */ delay = 0, /** @type {any[]} */ ...args) => {
        const id = nextId++;
        timers.set(id, { at: fakeNow + Math.max(0, Number(delay) || 0), fn, args });
        return id;
      });
      globalThis.clearTimeout = /** @type {any} */ ((/** @type {number} */ id) => { timers.delete(id); });
      window.matchMedia = /** @type {any} */ ((/** @type {string} */ q) => ({
        matches: false,
        media: q,
        addEventListener: () => {},
        removeEventListener: () => {},
      }));
      const FakeSpeechRecognition = function FakeSpeechRecognition() {};

      try {
        // 1. Both browser speech and on-device speech available + full typed prompts past ~980 ms start.
        g.SpeechRecognition = FakeSpeechRecognition;
        const bothState = {
          ...UNLOCKED_STATE,
          settings: { ...UNLOCKED_STATE.settings, voiceEnabled: false, voiceOnboardingDismissed: false },
          capabilities: { ...UNLOCKED_STATE.capabilities, moonshineVoiceHost: { status: 'available' } },
        };
        m.mount(root, {
          view: () => m(ChatView, { state: bothState, send, voiceManager: null, uiActions: {}, surface: 'panel' }),
        });
        // Advance past PATH_TYPE.start (980 ms) + 6 * cascade (540 ms) + full prompt typing.
        await advance(4500);
        const bothCard = root.querySelector('.onboarding-card');
        expect(bothCard !== null).toBe(true);
        const bothText = bothCard?.textContent ?? '';
        expect(bothText.includes('vendored')).toBe(false);
        expect(bothText.includes('Moonshine')).toBe(false);
        expect(bothText.includes('Web Speech API')).toBe(false);
        expect(bothText.includes("browser's speech service")).toBe(true);
        expect(/on-device/i.test(bothText)).toBe(true);
        expect(/audio/i.test(bothText)).toBe(true);

        expect(root.querySelector('.onboarding-cursor')).toBe(null);
        const cardButtons = [...root.querySelectorAll('.path-card')];
        expect(cardButtons.length).toBe(6);
        for (const btn of cardButtons) {
          const el = btn.querySelector('.path-card-text');
          if (!el) throw new Error('path-card-text missing');
          const text = el.textContent ?? '';
          expect(text.length).toBeGreaterThan(10);
          expect(text).toBe(btn.getAttribute('title'));
          expect(text.includes('`')).toBe(false);
          expect(text.includes('WASI')).toBe(false);
          expect(/\bpipeline\b/i.test(text)).toBe(false);
          expect(el.scrollHeight <= el.clientHeight + 1).toBe(true);
        }

        // 2. Browser speech only (no local download available in Settings).
        m.mount(root, null);
        const browserOnlyState = {
          ...UNLOCKED_STATE,
          settings: { ...UNLOCKED_STATE.settings, voiceEnabled: false, voiceOnboardingDismissed: false },
          capabilities: { ...UNLOCKED_STATE.capabilities, moonshineVoiceHost: { status: 'unsupported' } },
        };
        m.mount(root, {
          view: () => m(ChatView, { state: browserOnlyState, send, voiceManager: null, uiActions: {}, surface: 'panel' }),
        });
        await advance(0);
        const browserOnlyText = root.querySelector('.onboarding-card')?.textContent ?? '';
        expect(browserOnlyText.includes("browser's speech service")).toBe(true);
        expect(/audio/i.test(browserOnlyText)).toBe(true);
        expect(/on-device|download/i.test(browserOnlyText)).toBe(false);

        // 3. On-device speech only (no remote browser speech service available).
        m.mount(root, null);
        g.SpeechRecognition = undefined;
        g.webkitSpeechRecognition = undefined;
        const localOnlyState = {
          ...UNLOCKED_STATE,
          settings: { ...UNLOCKED_STATE.settings, voiceEnabled: false, voiceOnboardingDismissed: false },
          capabilities: { ...UNLOCKED_STATE.capabilities, moonshineVoiceHost: { status: 'available' } },
        };
        m.mount(root, {
          view: () => m(ChatView, { state: localOnlyState, send, voiceManager: null, uiActions: {}, surface: 'panel' }),
        });
        await advance(0);
        const localOnlyText = root.querySelector('.onboarding-card')?.textContent ?? '';
        expect(/on-device/i.test(localOnlyText)).toBe(true);
        expect(/audio/i.test(localOnlyText)).toBe(true);
        expect(/browser's speech service|built-in speech/i.test(localOnlyText)).toBe(false);
      } finally {
        m.mount(root, null);
        root.remove();
        globalThis.setTimeout = origSetTimeout;
        globalThis.clearTimeout = origClearTimeout;
        window.matchMedia = origMatchMedia;
        if (hadSpeech) g.SpeechRecognition = origSpeech;
        else delete g.SpeechRecognition;
        if (hadWebkitSpeech) g.webkitSpeechRecognition = origWebkitSpeech;
        else delete g.webkitSpeechRecognition;
      }
    });
  });

  it('B51: missing-provider empty chat keeps one setup route after Enter and clears only the setup error when ready', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const sends = /** @type {any[]} */ ([]);
    const send = async (/** @type {any} */ msg) => {
      sends.push(msg);
      return msg?.type === 'models/options' ? { ok: true, options: [] } : { ok: true };
    };
    const openSettingsButtons = () => [...root.querySelectorAll('button')]
      .filter((btn) => /open settings/i.test(btn.textContent ?? ''));
    /** @type {any} */
    let currentState = {
      ...UNLOCKED_STATE,
      providers: { current: 'anthropic', hasKey: false, model: '' },
      composer: { provider: 'anthropic', model: '', canSend: false, reason: 'missing-key' },
      session: { sessionId: null, provider: 'anthropic', model: '', permission: { mode: 'act', confirmActions: false }, messages: [] },
    };
    try {
      m.mount(root, {
        view: () => m(ChatView, { state: currentState, send, voiceManager: null, uiActions: {}, surface: 'panel' }),
      });
      await settle(20);
      expect(root.querySelector('.empty-state')?.textContent).toContain('Provider setup needed.');
      expect(openSettingsButtons().length).toBe(1);
      expect(root.querySelector('.composer-readiness-note[role="alert"]')).toBe(null);
      expect(root.querySelector('#composer-readiness-note')).toBe(null);
      const ta = /** @type {HTMLTextAreaElement | null} */ (root.querySelector('form.input-bar textarea'));
      expect(ta?.placeholder.includes('API key')).toBe(false);

      // Pressing Enter with a draft surfaces the setup alert without duplicating Open settings.
      if (!ta) throw new Error('textarea missing');
      ta.value = 'Hello before setup';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      m.redraw.sync();
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await settle();
      const alert = root.querySelector('#composer-readiness-note[role="alert"]');
      expect(alert !== null).toBe(true);
      expect(alert?.textContent).toContain('Anthropic');
      expect(openSettingsButtons().length).toBe(1);
      expect(ta.value).toBe('Hello before setup');
      expect(sends.some((msg) => msg.type === 'agent/send')).toBe(false);

      // Connecting the provider in the same chat clears the setup error while keeping the draft intact.
      currentState = {
        ...currentState,
        providers: { current: 'anthropic', hasKey: true, model: 'claude' },
        composer: { provider: 'anthropic', model: 'claude', canSend: true, reason: null },
      };
      m.redraw.sync();
      await settle();
      expect(root.querySelector('.empty-state')?.textContent).toContain('Peerd is ready.');
      expect(root.querySelector('#composer-readiness-note')).toBe(null);
      const taAfter = /** @type {HTMLTextAreaElement | null} */ (root.querySelector('form.input-bar textarea'));
      expect(taAfter?.value).toBe('Hello before setup');
      const sendBtn = /** @type {HTMLButtonElement | null} */ (root.querySelector('form.input-bar button.send-btn'));
      expect(sendBtn !== null && !sendBtn.disabled).toBe(true);

      // Non-setup errors (for example an unconfirmed send notice) stay visible when readiness turns on.
      m.mount(root, null);
      localStorage.setItem('peerd.unconfirmed-send.new', JSON.stringify({
        operationId: 'send.unconfirmed.b51',
        text: 'Pending draft',
        goal: false,
        sessionId: null,
        hadAttachments: false,
        source: 'composer',
      }));
      /** @type {any} */
      let unconfirmedState = {
        ...UNLOCKED_STATE,
        providers: { current: 'anthropic', hasKey: false, model: '' },
        composer: { provider: 'anthropic', model: '', canSend: false, reason: 'missing-key' },
        session: { sessionId: null, provider: 'anthropic', model: '', permission: { mode: 'act', confirmActions: false }, messages: [] },
      };
      m.mount(root, {
        view: () => m(ChatView, { state: unconfirmedState, send, voiceManager: null, uiActions: {}, surface: 'panel' }),
      });
      await settle(20);
      expect(root.querySelector('#composer-readiness-note[role="alert"]')?.textContent).toContain('unconfirmed');
      unconfirmedState = {
        ...unconfirmedState,
        providers: { current: 'anthropic', hasKey: true, model: 'claude' },
        composer: { provider: 'anthropic', model: 'claude', canSend: true, reason: null },
      };
      m.redraw.sync();
      await settle();
      expect(root.querySelector('#composer-readiness-note[role="alert"]')?.textContent).toContain('unconfirmed');

      // Send refusals (provider-key-missing and unknown-provider) in ready -> missing key -> ready
      // keep one setup route while missing and clear their setup error on return to ready while preserving the draft.
      for (const refusalCode of ['provider-key-missing', 'unknown-provider']) {
        m.mount(root, null);
        localStorage.removeItem('peerd.draft.new');
        localStorage.removeItem('peerd.unconfirmed-send.new');
        /** @type {any} */
        let refusalState = {
          ...UNLOCKED_STATE,
          providers: { current: 'anthropic', hasKey: true, model: 'claude' },
          composer: { provider: 'anthropic', model: 'claude', canSend: true, reason: null },
          session: { sessionId: null, provider: 'anthropic', model: 'claude', permission: { mode: 'act', confirmActions: false }, messages: [] },
        };
        const refusalSend = async (/** @type {any} */ msg) => {
          if (msg?.type === 'models/options') return { ok: true, options: [] };
          if (msg?.type === 'agent/send') return { ok: false, code: refusalCode };
          return { ok: true };
        };
        m.mount(root, {
          view: () => m(ChatView, { state: refusalState, send: refusalSend, voiceManager: null, uiActions: {}, surface: 'panel' }),
        });
        await settle(20);
        const taRefusal = /** @type {HTMLTextAreaElement | null} */ (root.querySelector('form.input-bar textarea'));
        if (!taRefusal) throw new Error('textarea missing');
        taRefusal.value = `Draft for ${refusalCode}`;
        taRefusal.dispatchEvent(new Event('input', { bubbles: true }));
        m.redraw.sync();
        /** @type {HTMLFormElement} */ (root.querySelector('form.input-bar')).requestSubmit();
        await settle(20);
        expect(root.querySelector('#composer-readiness-note[role="alert"]') !== null).toBe(true);
        expect(taRefusal.value).toBe(`Draft for ${refusalCode}`);
        expect(openSettingsButtons().length).toBe(1);

        // Same empty chat transitions to missing key: still only one Open settings button.
        refusalState = {
          ...refusalState,
          providers: { current: 'anthropic', hasKey: false, model: '' },
          composer: { provider: 'anthropic', model: '', canSend: false, reason: 'missing-key' },
        };
        m.redraw.sync();
        await settle();
        expect(root.querySelector('.empty-state')?.textContent).toContain('Provider setup needed.');
        expect(openSettingsButtons().length).toBe(1);

        // Same empty chat transitions back to ready: setup refusal clears, draft stays, Send is enabled.
        refusalState = {
          ...refusalState,
          providers: { current: 'anthropic', hasKey: true, model: 'claude' },
          composer: { provider: 'anthropic', model: 'claude', canSend: true, reason: null },
        };
        m.redraw.sync();
        await settle();
        expect(root.querySelector('.empty-state')?.textContent).toContain('Peerd is ready.');
        expect(root.querySelector('#composer-readiness-note')).toBe(null);
        expect(openSettingsButtons().length).toBe(0);
        expect(/** @type {HTMLTextAreaElement | null} */ (root.querySelector('form.input-bar textarea'))?.value)
          .toBe(`Draft for ${refusalCode}`);
        const readySendBtn = /** @type {HTMLButtonElement | null} */ (root.querySelector('form.input-bar button.send-btn'));
        expect(readySendBtn !== null && !readySendBtn.disabled).toBe(true);
      }

      // A non-provider send refusal stays visible across ready -> missing key -> ready.
      m.mount(root, null);
      localStorage.removeItem('peerd.draft.new');
      localStorage.removeItem('peerd.unconfirmed-send.new');
      /** @type {any} */
      let otherRefusalState = {
        ...UNLOCKED_STATE,
        providers: { current: 'anthropic', hasKey: true, model: 'claude' },
        composer: { provider: 'anthropic', model: 'claude', canSend: true, reason: null },
        session: { sessionId: null, provider: 'anthropic', model: 'claude', permission: { mode: 'act', confirmActions: false }, messages: [] },
      };
      const otherRefusalSend = async (/** @type {any} */ msg) => {
        if (msg?.type === 'models/options') return { ok: true, options: [] };
        if (msg?.type === 'agent/send') return { ok: false, code: 'agent-send-stopped-before-dispatch' };
        return { ok: true };
      };
      m.mount(root, {
        view: () => m(ChatView, { state: otherRefusalState, send: otherRefusalSend, voiceManager: null, uiActions: {}, surface: 'panel' }),
      });
      await settle(20);
      const taOther = /** @type {HTMLTextAreaElement | null} */ (root.querySelector('form.input-bar textarea'));
      if (!taOther) throw new Error('textarea missing');
      taOther.value = 'Draft for stopped send';
      taOther.dispatchEvent(new Event('input', { bubbles: true }));
      m.redraw.sync();
      /** @type {HTMLFormElement} */ (root.querySelector('form.input-bar')).requestSubmit();
      await settle(20);
      expect(root.querySelector('#composer-readiness-note[role="alert"]')?.textContent).toContain('stopped before');
      otherRefusalState = {
        ...otherRefusalState,
        providers: { current: 'anthropic', hasKey: false, model: '' },
        composer: { provider: 'anthropic', model: '', canSend: false, reason: 'missing-key' },
      };
      m.redraw.sync();
      await settle();
      otherRefusalState = {
        ...otherRefusalState,
        providers: { current: 'anthropic', hasKey: true, model: 'claude' },
        composer: { provider: 'anthropic', model: 'claude', canSend: true, reason: null },
      };
      m.redraw.sync();
      await settle();
      expect(root.querySelector('#composer-readiness-note[role="alert"]')?.textContent).toContain('stopped before');
      expect(/** @type {HTMLTextAreaElement | null} */ (root.querySelector('form.input-bar textarea'))?.value)
        .toBe('Draft for stopped send');
    } finally {
      m.mount(root, null);
      root.remove();
      localStorage.removeItem('peerd.draft.__new__');
      localStorage.removeItem('peerd.unconfirmed-send.new');
    }
  });

  it('B53: Start search field has no resting shadow while keeping hover and focus styles', async () => {
    await withSheets(['/shared/coop.css', '/home/library.css'], ([_, libraryLink]) => {
      const root = document.createElement('div');
      root.className = 'start-page';
      const btn = document.createElement('button');
      btn.className = 'new-search';
      btn.textContent = 'Search apps';
      root.appendChild(btn);
      document.body.appendChild(root);
      try {
        expect(getComputedStyle(btn).boxShadow).toBe('none');
        const rules = [.../** @type {CSSStyleSheet} */ (libraryLink.sheet).cssRules]
          .filter((r) => r instanceof CSSStyleRule);
        const hoverRule = rules.find((r) => r.selectorText === '.start-page .new-search:hover');
        expect(hoverRule?.style.boxShadow).toContain('inset');
      } finally {
        root.remove();
      }
    });
  });
});
