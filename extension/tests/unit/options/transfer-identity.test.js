// @ts-check
// Options → Backup/restore: the identity-only path must still ask for the file
// passphrase, and a different local did requires an explicit keep/replace choice.

import m from '/vendor/mithril/mithril.js';
import { describe, it, expect } from '../../framework.js';
import { TransferSection } from '/options/sections/transfer.js';
import { PrivateTransferPortError } from '/options/private-transfer-client.js';

const RECORD = { did: 'did:key:zIncomingPortable' };
const SUMMARY = Object.freeze({
  settingsKeys: [], hasSecrets: false, hasIdentityRecord: true,
  requiresPassphrase: true, identityDid: RECORD.did,
  memoryDocs: 0, hooks: 0, skills: [], notices: [], sourceChannel: 'preview',
});

const flush = async () => { await new Promise((resolve) => setTimeout(resolve, 0)); m.redraw.sync(); };

/**
 * @param {(msg: any, calls: any[]) => any} importReply
 * @param {(msg: any, calls: any[]) => any} [inspectReply]
 * @param {Record<string, any>} [stateOverrides]
 */
const mount = async (importReply, inspectReply, stateOverrides = {}) => {
  const calls = /** @type {any[]} */ ([]);
  const send = async (/** @type {any} */ msg) => {
    calls.push(msg);
    if (msg.type === 'transfer/import') return importReply(msg, calls);
    if (msg.type === 'transfer/inspectImport' && inspectReply) return inspectReply(msg, calls);
    return { ok: true };
  };
  const root = document.createElement('div');
  document.body.appendChild(root);
  const state = {
    exportPass: '', exportConfirm: '', exportBusy: false, exportMsg: null,
    importPayload: { dweb: { identityRecord: RECORD } }, importSummary: SUMMARY,
    importPass: '', importBusy: false, importInspectBusy: false, importMsg: null, importNotices: [],
    identityConflict: null, replacementPending: false, importFileInput: null,
    importInspectGeneration: 0, restoreFocusToReview: false, focusImportFileOnUpdate: false,
    focusImportStatusOnUpdate: false,
    artifactEnvelope: null, artifactSummary: null, artifactInspectGeneration: 0,
    artifactBusy: false, artifactMsg: null,
    debugSessions: [], debugSessionId: '', debugBusy: false, debugMsg: null,
    ...stateOverrides,
  };
  m.mount(root, { view: () => TransferSection.view({ attrs: { send }, state }) });
  await flush();
  return { root, calls, unmount: () => { m.mount(root, null); root.remove(); } };
};

/** @param {(msg: any) => Promise<any>} send */
const mountWhole = async (send) => {
  const root = document.createElement('div');
  document.body.appendChild(root);
  m.mount(root, { view: () => m(TransferSection, { send }) });
  await flush();
  return { root, unmount: () => { m.mount(root, null); root.remove(); } };
};

const flushUntil = async (/** @type {() => boolean} */ ready, /** @type {string} */ stage) => {
  // A cold dynamic import is not bounded by a number of event-loop ticks.
  // Wait for the tested effect; the watchdog fails explicitly if it never arrives.
  const deadline = performance.now() + 5_000;
  while (!ready()) {
    if (performance.now() >= deadline) throw new Error(`Artifact test did not reach: ${stage}`);
    await flush();
  }
};

describe('options.transfer: artifact import', () => {
  it('loads the artifact rail on demand and inspects a small selected file', async () => {
    const calls = /** @type {any[]} */ ([]);
    let reads = 0;
    const send = async (/** @type {any} */ message) => {
      calls.push(message);
      if (message.type === 'session/list') return { ok: true, sessions: [] };
      if (message.type === 'import/inspect') return {
        ok: true,
        summary: { kind: 'app', name: 'Fixture', size: 12, fileCount: 1 },
      };
      return { ok: true };
    };
    const { root, unmount } = await mountWhole(send);
    try {
      const input = /** @type {HTMLInputElement} */ (root.querySelector('#peerd-artifact-file'));
      Object.defineProperty(input, 'files', {
        configurable: true,
        value: [{ size: 12, text: async () => { reads += 1; return '{"fixture":true}'; } }],
      });
      input.dispatchEvent(new Event('change'));
      await flushUntil(() => root.textContent?.includes('Name: Fixture') === true, 'small-file inspection rendered');
      expect(reads).toBe(1);
      expect(calls.filter((call) => call.type === 'import/inspect')).toEqual([
        { type: 'import/inspect', envelope: { fixture: true } },
      ]);
      expect(root.textContent).toContain('Name: Fixture');
    } finally { unmount(); }
  });

  it('rejects an oversized artifact before reading or sending it', async () => {
    const calls = /** @type {any[]} */ ([]);
    let reads = 0;
    const send = async (/** @type {any} */ message) => {
      calls.push(message);
      return message.type === 'session/list' ? { ok: true, sessions: [] } : { ok: true };
    };
    const { root, unmount } = await mountWhole(send);
    try {
      const input = /** @type {HTMLInputElement} */ (root.querySelector('#peerd-artifact-file'));
      Object.defineProperty(input, 'files', {
        configurable: true,
        value: [{ size: Number.MAX_SAFE_INTEGER, text: async () => { reads += 1; return '{}'; } }],
      });
      input.dispatchEvent(new Event('change'));
      await flushUntil(() => root.textContent?.includes('too large to import safely') === true, 'oversize rejection rendered');
      expect(root.textContent).toContain('96 MB maximum');
      expect(reads).toBe(0);
      expect(calls.some((call) => call.type === 'import/inspect')).toBe(false);
    } finally { unmount(); }
  });

  it('keeps the newer artifact when an older inspection resolves last', async () => {
    /** @type {(value: any) => void} */ let resolveA = () => {};
    const replyA = new Promise((resolve) => { resolveA = resolve; });
    const applies = /** @type {any[]} */ ([]);
    const inspections = /** @type {any[]} */ ([]);
    const send = async (/** @type {any} */ message) => {
      if (message.type === 'session/list') return { ok: true, sessions: [] };
      if (message.type === 'import/inspect') {
        inspections.push(message.envelope);
        return message.envelope.id === 'A' ? replyA : {
          ok: true, summary: { kind: 'app', name: 'B', size: 12, fileCount: 1 },
        };
      }
      if (message.type === 'import/apply') {
        applies.push(message.envelope);
        return { ok: true, kind: 'app', id: 'app-b' };
      }
      return { ok: true };
    };
    const { root, unmount } = await mountWhole(send);
    try {
      const input = /** @type {HTMLInputElement} */ (root.querySelector('#peerd-artifact-file'));
      const select = (/** @type {string} */ id) => {
        Object.defineProperty(input, 'files', {
          configurable: true,
          value: [{ size: 12, text: async () => JSON.stringify({ id }) }],
        });
        input.dispatchEvent(new Event('change'));
      };
      select('A');
      await flushUntil(() => inspections.some((envelope) => envelope.id === 'A'), 'first inspection dispatched');
      select('B');
      await flushUntil(() => root.textContent?.includes('Name: B') === true, 'newer inspection rendered');
      resolveA({
        ok: true, summary: { kind: 'app', name: 'A', size: 12, fileCount: 1 },
      });
      await flush();
      await flush();
      expect(root.textContent).toContain('Name: B');
      expect(root.textContent?.includes('Name: A')).toBe(false);
      /** @type {HTMLButtonElement} */ ([...root.querySelectorAll('button')]
        .find((button) => button.textContent === 'Apply import')).click();
      await flush();
      expect(applies).toEqual([{ id: 'B' }]);
    } finally { unmount(); }
  });

  it('B19: file-import target focuses the artifact file chooser in both unlocked and locked states', async () => {
    for (const locked of [false, true]) {
      const root = document.createElement('div');
      document.body.appendChild(root);
      const send = async (/** @type {any} */ message) => (
        message.type === 'session/list' ? { ok: true, sessions: [] } : { ok: true }
      );
      try {
        m.mount(root, {
          view: () => m(TransferSection, {
            send,
            target: 'file-import',
            state: { vault: { initialized: true, locked } },
          }),
        });
        await flush();
        expect(document.activeElement?.id).toBe('peerd-artifact-file');
      } finally {
        m.mount(root, null);
        root.remove();
      }
    }
  });

  it('B20: clears the file input value immediately after reading so cancelling allows selecting the same file again', async () => {
    let inspects = 0;
    const send = async (/** @type {any} */ message) => {
      if (message.type === 'session/list') return { ok: true, sessions: [] };
      if (message.type === 'import/inspect') {
        inspects += 1;
        return { ok: true, summary: { kind: 'app', name: 'Repeat app', size: 12, fileCount: 1 } };
      }
      return { ok: true };
    };
    const { root, unmount } = await mountWhole(send);
    try {
      const input = /** @type {HTMLInputElement} */ (root.querySelector('#peerd-artifact-file'));
      let simulatedValue = 'C:\\fakepath\\repeat.peerd';
      Object.defineProperty(input, 'value', {
        configurable: true,
        get: () => simulatedValue,
        set: (v) => { simulatedValue = String(v); },
      });
      Object.defineProperty(input, 'files', {
        configurable: true,
        value: [{ size: 12, text: async () => '{"ok":1}' }],
      });
      input.dispatchEvent(new Event('change'));
      await flushUntil(() => root.textContent?.includes('Name: Repeat app') === true, 'first inspect rendered');
      // Value must be cleared right after taking the File so re-selecting the same path fires change again.
      expect(simulatedValue).toBe('');
      /** @type {HTMLButtonElement} */ ([...root.querySelectorAll('button')]
        .find((button) => button.textContent === 'Cancel')).click();
      await flush();
      expect(root.textContent?.includes('Name: Repeat app')).toBe(false);
      // Select same file again.
      simulatedValue = 'C:\\fakepath\\repeat.peerd';
      input.dispatchEvent(new Event('change'));
      await flushUntil(() => inspects === 2 && root.textContent?.includes('Name: Repeat app') === true, 'second inspect rendered');
      expect(simulatedValue).toBe('');
    } finally { unmount(); }
  });

  it('B39: uses plain wording for invalid files and isolation, and names the imported app instead of its record ID', async () => {
    const send = async (/** @type {any} */ message) => {
      if (message.type === 'session/list') return { ok: true, sessions: [] };
      if (message.type === 'import/inspect') return {
        ok: true,
        summary: { kind: 'app', name: 'Focus timer', size: 2048, fileCount: 3 },
      };
      if (message.type === 'import/apply') return { ok: true, kind: 'app', id: 'app-internal-99' };
      return { ok: true };
    };
    const { root, unmount } = await mountWhole(send);
    try {
      const input = /** @type {HTMLInputElement} */ (root.querySelector('#peerd-artifact-file'));
      // 1. Invalid file -> plain error without "envelope".
      Object.defineProperty(input, 'files', {
        configurable: true,
        value: [{ size: 16, text: async () => 'not json at all' }],
      });
      input.dispatchEvent(new Event('change'));
      await flushUntil(() => !!root.querySelector('[role="alert"]'), 'invalid file error rendered');
      const errText = root.querySelector('[role="alert"]')?.textContent ?? '';
      expect(errText.toLowerCase().includes('envelope')).toBe(false);
      expect(errText.includes('.peerd')).toBe(false);
      expect(errText).toContain('Peerd export file');

      // 2. Valid file review -> plain isolation copy without "sandboxed realm".
      Object.defineProperty(input, 'files', {
        configurable: true,
        value: [{ size: 32, text: async () => '{"valid":true}' }],
      });
      input.dispatchEvent(new Event('change'));
      await flushUntil(() => root.textContent?.includes('Name: Focus timer') === true, 'valid review rendered');
      const reviewText = root.querySelector('.import-summary')?.textContent ?? '';
      expect(reviewText.toLowerCase().includes('realm')).toBe(false);

      // 3. Apply import -> identifies app by its checked name, NOT internal record ID.
      /** @type {HTMLButtonElement} */ ([...root.querySelectorAll('button')]
        .find((button) => button.textContent === 'Apply import')).click();
      await flushUntil(() => !!root.querySelector('[role="status"]'), 'apply confirmation rendered');
      const statusText = root.querySelector('[role="status"]')?.textContent ?? '';
      expect(statusText).toContain('Focus timer');
      expect(statusText.includes('app-internal-99')).toBe(false);
    } finally { unmount(); }
  });

  it('B39: VM import describes only the start and size check without promising full verification before first boot', async () => {
    const send = async (/** @type {any} */ message) => {
      if (message.type === 'session/list') return { ok: true, sessions: [] };
      if (message.type === 'import/inspect') return {
        ok: true,
        summary: { kind: 'vm', name: 'Debian workbench', size: 4096, fileCount: 1 },
      };
      if (message.type === 'import/apply') return { ok: true, kind: 'vm', id: 'vm-internal-42' };
      return { ok: true };
    };
    const { root, unmount } = await mountWhole(send);
    try {
      const input = /** @type {HTMLInputElement} */ (root.querySelector('#peerd-artifact-file'));
      Object.defineProperty(input, 'files', {
        configurable: true,
        value: [{ size: 32, text: async () => '{"kind":"vm"}' }],
      });
      input.dispatchEvent(new Event('change'));
      await flushUntil(() => root.textContent?.includes('Name: Debian workbench') === true, 'vm review rendered');
      const reviewText = root.querySelector('.import-summary')?.textContent ?? '';
      expect(/verified before first boot|checks its base image before first boot/i.test(reviewText)).toBe(false);
      expect(reviewText).toContain('start of its base disk image');
      expect(reviewText).toContain('size when available');
      expect(reviewText).toContain('if the check is skipped');

      /** @type {HTMLButtonElement} */ ([...root.querySelectorAll('button')]
        .find((button) => button.textContent === 'Apply import')).click();
      await flushUntil(() => !!root.querySelector('[role="status"]'), 'vm apply rendered');
      const statusText = root.querySelector('[role="status"]')?.textContent ?? '';
      expect(statusText).toContain('Debian workbench');
      expect(statusText.includes('vm-internal-42')).toBe(false);
      expect(/verified before first boot/i.test(statusText)).toBe(false);
      expect(statusText).toContain('start and size');
    } finally { unmount(); }
  });
});

describe('B21: options.transfer - identity-in-use conflict guidance', () => {
  it('explains the conflict without naming Unshare and offers Keep current identity when other sections exist', async () => {
    const summaryWithSettings = { ...SUMMARY, settingsKeys: ['theme'] };
    const { root, calls, unmount } = await mount((msg) => msg.skipDwebIdentity
      ? { ok: true, imported: { settings: 1, secrets: 0, memoryWritten: 0, hooks: 0, dwebIdentity: 0 }, identityOutcome: 'kept-local', notices: [] }
      : {
          ok: false, error: 'dweb-identity-in-use',
          conflict: { existingDid: 'did:key:zPublisher', incomingDid: RECORD.did },
        }, undefined, {
      importPayload: { settings: { theme: 'dark' }, dweb: { identityRecord: RECORD } },
      importSummary: summaryWithSettings,
    });
    try {
      const passphrase = /** @type {HTMLInputElement} */ (root.querySelector('#imppass'));
      passphrase.value = 'backup-passphrase';
      passphrase.dispatchEvent(new Event('input'));
      await flush();
      /** @type {HTMLButtonElement} */ ([...root.querySelectorAll('button')]
        .find((button) => button.textContent === 'Apply import')).click();
      await flush();
      const text = root.textContent ?? '';
      const conflictText = root.querySelector('#identity-conflict')?.textContent ?? '';
      expect(text).toContain('Identity conflict');
      expect(conflictText).toContain('Your current identity is');
      expect(conflictText).toContain('You used this identity to share apps. Keep it to import the rest of the backup, or cancel.');
      expect(/this install/i.test(conflictText)).toBe(false);
      expect(text.includes('Unshare')).toBe(false);
      expect(text.includes('Review identity replacement')).toBe(false);
      const keepBtn = /** @type {HTMLButtonElement} */ ([...root.querySelectorAll('button')]
        .find((button) => button.textContent === 'Keep current identity & import rest'));
      expect(keepBtn).toBeTruthy();
      keepBtn.click();
      await flush();
      const imports = calls.filter((c) => c.type === 'transfer/import');
      expect(imports.at(-1).skipDwebIdentity).toBe(true);
      expect(root.querySelector('[role=status]')?.textContent).toContain('local peer identity was kept');
    } finally { unmount(); }
  });

  it('omits Keep current identity & import rest when an identity-only backup hits identity-in-use', async () => {
    const { root, unmount } = await mount(() => ({
      ok: false, error: 'dweb-identity-in-use',
      conflict: { existingDid: 'did:key:zPublisher', incomingDid: RECORD.did },
    }));
    try {
      const passphrase = /** @type {HTMLInputElement} */ (root.querySelector('#imppass'));
      passphrase.value = 'backup-passphrase';
      passphrase.dispatchEvent(new Event('input'));
      await flush();
      /** @type {HTMLButtonElement} */ ([...root.querySelectorAll('button')]
        .find((button) => button.textContent === 'Apply import')).click();
      await flush();
      const text = root.textContent ?? '';
      const conflictText = root.querySelector('#identity-conflict')?.textContent ?? '';
      expect(text).toContain('Identity conflict');
      expect(conflictText).toContain('Your current identity is');
      expect(conflictText).toContain('You used this identity to share apps');
      expect(/this install/i.test(conflictText)).toBe(false);
      expect(text.includes('Unshare')).toBe(false);
      expect(text.includes('Keep current identity & import rest')).toBe(false);
      expect(text.includes('Review identity replacement')).toBe(false);
      expect([...root.querySelectorAll('button')].some((b) => b.textContent === 'Cancel')).toBe(true);
    } finally { unmount(); }
  });
});

describe('options.transfer — portable identity restore', () => {
  it('shows and retries a chat-list startup failure', async () => {
    let attempts = 0;
    const send = async (/** @type {any} */ msg) => {
      if (msg.type !== 'session/list') return { ok: true };
      attempts += 1;
      return attempts === 1 ? { ok: false, error: 'Temporarily unavailable. Try again.' }
        : { ok: true, sessions: [{ sessionId: 'chat-1', title: 'Chat', createdAt: 1 }] };
    };
    const root = document.createElement('div');
    document.body.appendChild(root);
    m.mount(root, { view: () => m(TransferSection, { send }) });
    try {
      await flush();
      const retry = /** @type {HTMLButtonElement} */ ([...root.querySelectorAll('button')]
        .find((button) => button.textContent === 'Temporarily unavailable. Try again.'));
      expect(retry).toBeTruthy();
      retry.click();
      await flush();
      expect(root.querySelector('#dbgsess')?.textContent).toContain('Chat');
    } finally { m.mount(root, null); root.remove(); }
  });

  it('asks for a passphrase even when the backup carries no API keys', async () => {
    const { root, unmount } = await mount(() => ({ ok: false, error: 'unused' }));
    try {
      expect(root.textContent).toContain('Peer identity');
      expect(root.querySelector('#imppass')).toBeTruthy();
      expect(root.textContent).toContain('restoring it may replace an identity');
    } finally { unmount(); }
  });

  it('shows complete long setting values inside a compact disclosure', async () => {
    const value = { fallbacks: Array.from({ length: 40 }, (_, index) => `model-${index}`) };
    const { root, unmount } = await mount(() => ({ ok: false }), undefined, {
      importPayload: { settings: { providerFallbacks: value }, dweb: { identityRecord: RECORD } },
      importSummary: { ...SUMMARY, settingsKeys: ['providerFallbacks'] },
    });
    try {
      const details = root.querySelector('details.import-setting-values');
      expect(details).toBeTruthy();
      expect(details?.textContent).toContain(JSON.stringify(value));
      expect(details?.textContent).toContain('model-39');
    } finally { unmount(); }
  });

  it('stops on a conflict and keeps the local identity only after explicit choice', async () => {
    const { root, calls, unmount } = await mount((msg) => msg.skipDwebIdentity
      ? { ok: true, imported: { settings: 0, secrets: 0, memoryWritten: 0, hooks: 0, dwebIdentity: 0 }, identityOutcome: 'kept-local', notices: [] }
      : {
          ok: false, error: 'dweb-identity-conflict',
          conflict: { existingDid: 'did:key:zExistingLocal', incomingDid: RECORD.did },
        });
    try {
      const passphrase = /** @type {HTMLInputElement} */ (root.querySelector('#imppass'));
      passphrase.value = 'backup-passphrase';
      passphrase.dispatchEvent(new Event('input'));
      await flush();
      const apply = /** @type {HTMLButtonElement} */ ([...root.querySelectorAll('button')]
        .find((button) => button.textContent === 'Apply import'));
      apply.click();
      await flush();
      expect(root.querySelector('#identity-conflict')?.textContent).toContain('Identity conflict');
      expect(root.querySelector('#identity-conflict')?.getAttribute('role')).toBe('alert');
      expect(root.textContent).toContain('did:key:zExistingLocal');
      expect(root.textContent).toContain(RECORD.did);
      expect(root.textContent).toContain('Keep current identity & import rest');
      expect(root.textContent).toContain('Review identity replacement');

      const keep = /** @type {HTMLButtonElement} */ ([...root.querySelectorAll('button')]
        .find((button) => button.textContent === 'Keep current identity & import rest'));
      keep.click();
      await flush();
      const imports = calls.filter((call) => call.type === 'transfer/import');
      expect(imports[1].skipDwebIdentity).toBe(true);
      expect(imports[1].replaceDwebIdentity).toBe(false);
      expect(root.querySelector('[role=status]')?.textContent).toContain('local peer identity was kept');
    } finally { unmount(); }
  });

  it('requires a second destructive confirmation before replacement', async () => {
    const { root, calls, unmount } = await mount(() => ({
      ok: false, error: 'dweb-identity-conflict',
      conflict: { existingDid: 'did:key:zExistingLocal', incomingDid: RECORD.did },
    }));
    try {
      const passphrase = /** @type {HTMLInputElement} */ (root.querySelector('#imppass'));
      passphrase.value = 'backup-passphrase';
      passphrase.dispatchEvent(new Event('input'));
      await flush();
      /** @type {HTMLButtonElement} */ ([...root.querySelectorAll('button')]
        .find((button) => button.textContent === 'Apply import')).click();
      await flush();
      /** @type {HTMLButtonElement} */ ([...root.querySelectorAll('button')]
        .find((button) => button.textContent === 'Review identity replacement')).click();
      await flush();
      expect(root.querySelector('#identity-replace-confirmation')?.textContent).toContain('Existing peers will see a new identity');
      expect(root.textContent).toContain('Permanently replace identity');
      expect(root.querySelector('button.danger')).toBeTruthy();
      /** @type {HTMLButtonElement} */ ([...root.querySelectorAll('button')]
        .find((button) => button.textContent === 'Permanently replace identity')).click();
      await flush();
      const replacement = calls.filter((/** @type {any} */ call) => call.type === 'transfer/import').at(-1);
      expect(replacement.approvedExistingDwebDid).toBe('did:key:zExistingLocal');
      expect(replacement.approvedIncomingDwebDid).toBe(RECORD.did);
    } finally { unmount(); }
  });

  it('recovers from a rejected extension message instead of wedging controls', async () => {
    const { root, unmount } = await mount(() => Promise.reject(new Error('worker restarted')));
    try {
      const passphrase = /** @type {HTMLInputElement} */ (root.querySelector('#imppass'));
      passphrase.value = 'backup-passphrase';
      passphrase.dispatchEvent(new Event('input'));
      await flush();
      const apply = /** @type {HTMLButtonElement} */ ([...root.querySelectorAll('button')]
        .find((button) => button.textContent === 'Apply import'));
      apply.click();
      await flush();
      expect(root.textContent).toContain('final state is unknown');
      expect(root.querySelector('#restore-summary')).toBeFalsy();
      await new Promise((resolve) => requestAnimationFrame(resolve));
      expect(root.querySelector('#peerd-backup-file')).toBe(document.activeElement);
    } finally { unmount(); }
  });

  it('keeps the inspected backup when the private restore connection never starts', async () => {
    const { root, unmount } = await mount(() => Promise.reject(new PrivateTransferPortError(
      'private-transfer-channel-target-missing', 'channel-request-failed',
    )));
    try {
      const passphrase = /** @type {HTMLInputElement} */ (root.querySelector('#imppass'));
      passphrase.value = 'backup-passphrase';
      passphrase.dispatchEvent(new Event('input'));
      await flush();
      /** @type {HTMLButtonElement} */ ([...root.querySelectorAll('button')]
        .find((button) => button.textContent === 'Apply import')).click();
      await flush();
      expect(root.querySelector('[role=alert]')?.textContent).toContain('Restore did not start');
      expect(root.querySelector('#restore-summary')).toBeTruthy();
      expect(/** @type {HTMLInputElement} */ (root.querySelector('#imppass')).value)
        .toBe('backup-passphrase');
    } finally { unmount(); }
  });

  it('discards an older inspection reply when a newer file was selected', async () => {
    /** @type {(value: any) => void} */ let resolveA = () => {};
    /** @type {(value: any) => void} */ let resolveB = () => {};
    const replyA = new Promise((resolve) => { resolveA = resolve; });
    const replyB = new Promise((resolve) => { resolveB = resolve; });
    const { root, unmount } = await mount(() => ({ ok: false }), (msg) =>
      msg.payload.id === 'A' ? replyA : replyB);
    try {
      const input = /** @type {HTMLInputElement} */ (root.querySelector('#peerd-backup-file'));
      const select = (/** @type {string} */ id) => {
        Object.defineProperty(input, 'files', {
          configurable: true,
          value: [{ size: 10, text: async () => JSON.stringify({ id }) }],
        });
        input.dispatchEvent(new Event('change'));
      };
      select('A');
      await flush();
      select('B');
      await flush();
      resolveB({ ok: true, summary: { ...SUMMARY, identityDid: 'did:key:zNewestBackup' } });
      await flush();
      resolveA({ ok: true, summary: { ...SUMMARY, identityDid: 'did:key:zStaleBackup' } });
      await flush();
      expect(root.textContent).toContain('did:key:zNewestBackup');
      expect(root.textContent?.includes('did:key:zStaleBackup')).toBe(false);
    } finally { unmount(); }
  });

  it('lets the user cancel a stalled inspection and ignores its late reply', async () => {
    /** @type {(value: any) => void} */ let resolveInspect = () => {};
    const inspect = new Promise((resolve) => { resolveInspect = resolve; });
    const { root, unmount } = await mount(() => ({ ok: false }), () => inspect);
    try {
      const input = /** @type {HTMLInputElement} */ (root.querySelector('#peerd-backup-file'));
      Object.defineProperty(input, 'files', {
        configurable: true,
        value: [{ size: 10, text: async () => JSON.stringify({ id: 'slow' }) }],
      });
      input.dispatchEvent(new Event('change'));
      await flush();
      expect(root.querySelector('[role=status]')?.textContent).toContain('Inspecting backup');
      const cancel = /** @type {HTMLButtonElement} */ ([...root.querySelectorAll('button')]
        .find((button) => button.textContent === 'Cancel inspection'));
      cancel.click();
      await flush();
      expect(root.textContent?.includes('Inspecting backup')).toBe(false);
      expect(document.activeElement?.id).toBe('peerd-backup-file');
      resolveInspect({ ok: true, summary: SUMMARY });
      await flush();
      expect(root.querySelector('#restore-summary')).toBeFalsy();
    } finally { unmount(); }
  });

  it('reports completed section counts when final identity adoption fails', async () => {
    const { root, unmount } = await mount(() => ({
      ok: false,
      error: 'import-partial',
      failure: 'dweb-identity-stop-failed',
      partial: { settings: 2, secrets: 1, memoryWritten: 3, hooks: 4, dwebIdentity: 0 },
      identityOutcome: 'not-changed',
    }));
    try {
      const passphrase = /** @type {HTMLInputElement} */ (root.querySelector('#imppass'));
      passphrase.value = 'backup-passphrase';
      passphrase.dispatchEvent(new Event('input'));
      await flush();
      /** @type {HTMLButtonElement} */ ([...root.querySelectorAll('button')]
        .find((button) => button.textContent === 'Apply import')).click();
      await flush();
      expect(root.textContent).toContain('2 setting(s), 1 stored credential(s), 0 custom provider(s), 3 memory doc(s), and 4 hook(s)');
      expect(root.textContent).toContain('peer identity was not changed');
      expect(root.textContent).toContain('peer network could not be paused safely');
      expect(root.querySelector('#restore-summary')).toBeFalsy();
    } finally { unmount(); }
  });

  it('never reports an uncertain final identity commit as unchanged', async () => {
    const { root, unmount } = await mount(() => ({
      ok: false, error: 'import-partial', outcomeKnown: false,
      failure: 'dweb-identity-identity-store-outcome-unknown',
      partial: { settings: 2, secrets: 1, dwebIdentity: 0 },
      identityOutcome: 'unknown',
    }));
    try {
      const passphrase = /** @type {HTMLInputElement} */ (root.querySelector('#imppass'));
      passphrase.value = 'backup-passphrase';
      passphrase.dispatchEvent(new Event('input'));
      await flush();
      /** @type {HTMLButtonElement} */ ([...root.querySelectorAll('button')]
        .find((button) => button.textContent === 'Apply import')).click();
      await flush();
      expect(root.textContent).toContain('could not confirm');
      expect(root.textContent?.includes('identity was not changed')).toBe(false);
      expect(root.querySelector('#restore-summary')).toBeFalsy();
    } finally { unmount(); }
  });

  it('restores focus to the replacement review action after going back', async () => {
    const { root, unmount } = await mount(() => ({
      ok: false, error: 'dweb-identity-conflict',
      conflict: { existingDid: 'did:key:zExistingLocal', incomingDid: RECORD.did },
    }));
    try {
      const passphrase = /** @type {HTMLInputElement} */ (root.querySelector('#imppass'));
      passphrase.value = 'backup-passphrase';
      passphrase.dispatchEvent(new Event('input'));
      await flush();
      /** @type {HTMLButtonElement} */ ([...root.querySelectorAll('button')]
        .find((button) => button.textContent === 'Apply import')).click();
      await flush();
      /** @type {HTMLButtonElement} */ ([...root.querySelectorAll('button')]
        .find((button) => button.textContent === 'Review identity replacement')).click();
      await flush();
      /** @type {HTMLButtonElement} */ ([...root.querySelectorAll('button')]
        .find((button) => button.textContent === 'Go back')).click();
      await flush();
      expect(document.activeElement?.textContent).toBe('Review identity replacement');
    } finally { unmount(); }
  });

  it('moves focus to the result after a successful restore', async () => {
    const { root, unmount } = await mount(() => ({
      ok: true,
      imported: { settings: 0, secrets: 0, providerEndpoints: 0, memoryWritten: 0, hooks: 0, dwebIdentity: 1 },
      identityOutcome: 'restored', notices: [],
    }));
    try {
      const passphrase = /** @type {HTMLInputElement} */ (root.querySelector('#imppass'));
      passphrase.value = 'backup-passphrase';
      passphrase.dispatchEvent(new Event('input'));
      await flush();
      /** @type {HTMLButtonElement} */ ([...root.querySelectorAll('button')]
        .find((button) => button.textContent === 'Apply import')).click();
      await flush();
      expect(document.activeElement?.id).toBe('transfer-import-status');
      expect(root.querySelector('[role=status]')?.textContent).toContain('peer identity was restored');
    } finally { unmount(); }
  });

  it('binds repair of an unreadable local identity to its reviewed revision', async () => {
    const { root, calls, unmount } = await mount(() => ({
      ok: false, error: 'dweb-identity-conflict',
      conflict: {
        existingDid: null, incomingDid: RECORD.did,
        existingUnreadable: true, existingRevision: 'revision-a',
      },
    }));
    try {
      const passphrase = /** @type {HTMLInputElement} */ (root.querySelector('#imppass'));
      passphrase.value = 'backup-passphrase';
      passphrase.dispatchEvent(new Event('input'));
      await flush();
      /** @type {HTMLButtonElement} */ ([...root.querySelectorAll('button')]
        .find((button) => button.textContent === 'Apply import')).click();
      await flush();
      expect(root.textContent).toContain('local peer identity is unreadable');
      /** @type {HTMLButtonElement} */ ([...root.querySelectorAll('button')]
        .find((button) => button.textContent === 'Review identity replacement')).click();
      await flush();
      const confirm = /** @type {HTMLButtonElement} */ ([...root.querySelectorAll('button')]
        .find((button) => button.textContent === 'Discard damaged identity and restore'));
      expect(confirm).toBeTruthy();
      confirm.click();
      await flush();
      expect(calls.filter((call) => call.type === 'transfer/import').at(-1)
        .approvedExistingDwebRevision).toBe('revision-a');
    } finally { unmount(); }
  });

  it('turns expected internal failures into recovery guidance', async () => {
    const { root, unmount } = await mount(() => ({
      ok: false, error: 'dweb-identity-identity-changed',
    }));
    try {
      const passphrase = /** @type {HTMLInputElement} */ (root.querySelector('#imppass'));
      passphrase.value = 'backup-passphrase';
      passphrase.dispatchEvent(new Event('input'));
      await flush();
      /** @type {HTMLButtonElement} */ ([...root.querySelectorAll('button')]
        .find((button) => button.textContent === 'Apply import')).click();
      await flush();
      expect(root.textContent).toContain('identity changed after review');
      expect(root.textContent?.includes('dweb-identity-identity-changed')).toBe(false);
    } finally { unmount(); }
  });
});

for (const [code, guidance] of [
  ['identity-export-network-off', 'Turn it on in Settings > Decentralized web, then try again.'],
  ['identity-export-failed', 'retry after reopening Peerd.'],
]) {
  describe(`options backup failure: ${code}`, () => {
    it('keeps the passphrase and uses the correct existing error surface', async () => {
      /** @type {any[]} */ const calls = [];
      const { root, unmount } = await mountWhole(async (message) => {
        calls.push(message);
        return message.type === 'transfer/export' ? { ok: false, error: code } : { ok: true, sessions: [] };
      });
      try {
        for (const id of ['exppass', 'exppass2']) {
          const input = /** @type {HTMLInputElement} */ (root.querySelector(`#${id}`));
          input.value = 'long-enough-for-backup'; input.dispatchEvent(new Event('input'));
        }
        await flush();
        const download = /** @type {HTMLButtonElement} */ ([...root.querySelectorAll('button')]
          .find((button) => button.textContent === 'Download backup'));
        download.click();
        await flushUntil(() => root.textContent?.includes(guidance) === true, 'backup failure guidance');
        expect(root.textContent?.includes(code)).toBe(false);
        expect(root.textContent).toContain('Nothing was downloaded');
        expect(/** @type {HTMLInputElement} */ (root.querySelector('#exppass')).value).toBe('long-enough-for-backup');
        expect(/** @type {HTMLInputElement} */ (root.querySelector('#exppass2')).value).toBe('long-enough-for-backup');
        expect(download.disabled).toBe(false);
        expect(calls.filter((message) => message.type !== 'session/list')).toEqual([
          { type: 'transfer/export', passphrase: 'long-enough-for-backup' },
        ]);
      } finally { unmount(); }
    });
  });
}
