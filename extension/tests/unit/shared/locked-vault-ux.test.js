// @ts-check

import m from '/vendor/mithril/mithril.js';
import { describe, it, expect } from '../../framework.js';
import {
  DWEB_SIGNING_KEY_ID,
  DWEB_SIGNING_KEY_STORE,
  DWEB_SIGNING_KEY_SYNC_KEY,
  DWEB_VAULT_IDENTITY_SECRET,
  loadVerifiedMigratedSigningKey,
  migrateVaultIdentityToIdb,
  usableDwebSigningKey,
  verifyDwebSigningKey,
} from '/shared/dweb-signing-key.js';
import { identityFromSigningKeyRecord } from '/offscreen/dweb-vault-seq-fence.js';
import { ChatView } from '/sidepanel/components/chat-view.js';
import { createPageVaultTracker } from '/shared/ui-effects.js';
import { VaultGate } from '/sidepanel/components/vault-gate.js';
import { resetChatAfterRuntimeLoss } from '/sidepanel/chat-reducer.js';
import { startVaultShell } from '/sidepanel/vault-shell.js';
import { makeOptionsApp } from '/options/components/options-app-core.js';
import { TransferSection } from '/options/sections/transfer.js';
import { ContactsSection } from '/home/contacts-section.js';
import { bytesToBase64 } from '/shared/cold-util.js';
import { encodeDidKey } from '/shared/address/did.js';

const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 15));
  m.redraw.sync?.();
};

const domainBytes = (/** @type {string} */ domain, /** @type {string} */ body) => {
  const enc = new TextEncoder();
  const d = enc.encode(domain);
  const b = enc.encode(body);
  const out = new Uint8Array(d.length + 1 + b.length);
  out.set(d, 0);
  out[d.length] = 0;
  out.set(b, d.length + 1);
  return out;
};

/** Open a disposable IDB database with the same 'vault' store schema as Peerd. */
const openTempIdb = async () => {
  const name = `peerd-test-signing-key-${crypto.randomUUID()}`;
  /** @type {IDBDatabase} */
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(DWEB_SIGNING_KEY_STORE, { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return {
    get: (/** @type {string} */ store, /** @type {string} */ key) => new Promise((resolve, reject) => {
      const tx = db.transaction(store, 'readonly');
      const req = tx.objectStore(store).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error);
    }),
    put: (/** @type {string} */ store, /** @type {any} */ value) => new Promise((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite');
      const req = tx.objectStore(store).put(value);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }),
    cleanup: () => new Promise((resolve) => {
      db.close();
      const del = indexedDB.deleteDatabase(name);
      del.onsuccess = () => resolve(undefined);
      del.onerror = () => resolve(undefined);
    }),
  };
};

describe('locked-vault UX and non-extractable IDB signing key (in-browser)', () => {
  it('migrates vault identity to real IndexedDB, verifies before reuse, and signs with the non-extractable handle while locked', async () => {
    const idb = await openTempIdb();
    const kvMap = new Map();
    const kv = {
      get: async (/** @type {string} */ k) => kvMap.get(k) ?? null,
      set: async (/** @type {string} */ k, /** @type {any} */ v) => { kvMap.set(k, v); },
    };
    try {
      // Fresh locked profile creates NO permanent key in IndexedDB.
      const freshLocked = await loadVerifiedMigratedSigningKey({ idb, kv, hasVaultSeed: false });
      expect(freshLocked).toEqual({ record: null, reason: 'no-vault-seed' });

      const pair = /** @type {CryptoKeyPair} */ (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']));
      const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
      const seed = pkcs8.slice(pkcs8.length - 32);
      const pub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
      const legacyDid = encodeDidKey(pub);
      const materialJson = JSON.stringify({ v: 1, seed: bytesToBase64(seed), pub: bytesToBase64(pub), did: legacyDid });

      let locked = false;
      const vault = {
        isLocked: () => locked,
        getSecret: async (/** @type {string} */ name) => {
          if (locked) throw new Error('vault-locked');
          return name === DWEB_VAULT_IDENTITY_SECRET ? materialJson : null;
        },
      };

      const migrated = await migrateVaultIdentityToIdb({ vault, idb, kv });
      expect(migrated).toEqual({ migrated: true, did: legacyDid });
      expect(kvMap.get(DWEB_SIGNING_KEY_SYNC_KEY)).toEqual({ status: 'ready', did: legacyDid });

      const raw = await idb.get(DWEB_SIGNING_KEY_STORE, DWEB_SIGNING_KEY_ID);
      expect(usableDwebSigningKey(raw)).toBe(true);
      expect(await verifyDwebSigningKey(raw, { expectedDid: legacyDid })).toBe(true);
      expect(raw.privateKey.extractable).toBe(false);
      let exportRejected = false;
      try { await crypto.subtle.exportKey('pkcs8', raw.privateKey); }
      catch { exportRejected = true; }
      expect(exportRejected).toBe(true);

      // Re-lock: verified migrated key signs directly for the single owner network.
      locked = true;
      const afterRelock = await loadVerifiedMigratedSigningKey({ idb, kv, hasVaultSeed: true });
      expect(afterRelock.reason).toBe('ok');
      expect(afterRelock.record?.did).toBe(legacyDid);
      if (!afterRelock.record) throw new Error('expected migrated record');

      const identity = identityFromSigningKeyRecord(afterRelock.record);
      const manifestMsg = domainBytes('peerd/manifest/v2', JSON.stringify({ publisher: legacyDid, type: 'app', v: 2 }));
      const sig = new Uint8Array(await identity.sign(manifestMsg));
      expect(await crypto.subtle.verify({ name: 'Ed25519' }, pair.publicKey, sig, manifestMsg)).toBe(true);
    } finally {
      await idb.cleanup();
    }
  });

  it('uses an isolated locked composer with null session, clears private state on disconnect, and never auto-sends on unlock', async () => {
    const restoredSessionId = `restored-chat-${crypto.randomUUID()}`;
    const priorNewDraft = localStorage.getItem('peerd.draft.new');
    const priorNewUnconfirmed = localStorage.getItem('peerd.unconfirmed-send.new');
    localStorage.setItem('peerd.draft.new', 'SECRET PRIVATE NEW DRAFT');
    localStorage.setItem('peerd.unconfirmed-send.new', JSON.stringify({
      operationId: 'op-secret', text: 'SECRET UNCONFIRMED', goal: false,
      sessionId: null, hadAttachments: false, source: 'composer',
    }));
    localStorage.setItem(`peerd.draft.${restoredSessionId}`, 'RESTORED CHAT DRAFT');

    let state = /** @type {any} */ ({
      hydrated: true,
      vault: { initialized: true, locked: true, prfEnrolled: false, webauthnAvailable: false },
      session: {
        sessionId: null, provider: null, model: null,
        permission: { mode: 'act', confirmActions: false },
        messages: [],
        customSystemPrompt: null,
      },
      providers: { current: 'anthropic', hasKey: false, model: '' },
      composer: { provider: '', model: '', canSend: false, reason: 'vault-locked' },
      settings: { voiceOnboardingDismissed: true, voiceEnabled: false },
      capabilities: {}, goalRuns: {}, streaming: false,
    });
    /** @type {any[]} */ const sent = [];
    const send = async (/** @type {any} */ msg) => {
      sent.push(msg);
      if (msg.type === 'models/options') return { ok: true, options: [] };
      if (msg.type === 'vault/unlock') {
        state = {
          ...state,
          hydrated: true,
          vault: { ...state.vault, locked: false },
          session: {
            sessionId: restoredSessionId, provider: 'anthropic', model: 'claude-sonnet-4-5',
            permission: { mode: 'act', confirmActions: false },
            messages: [{ id: 'm1', role: 'user', content: 'Earlier private turn' }],
            customSystemPrompt: 'Private instructions',
          },
          composer: { provider: 'anthropic', model: 'claude-sonnet-4-5', canSend: true, reason: null },
        };
        return { ok: true };
      }
      return { ok: true };
    };
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      m.mount(root, { view: () => m(ChatView, { state, send, voiceManager: null, uiActions: {}, surface: 'sidepanel' }) });
      await settle();

      // 1. Null locked session starts EMPTY and NEVER reads private new-chat drafts or unconfirmed sends.
      const textarea = /** @type {HTMLTextAreaElement | null} */ (root.querySelector('textarea'));
      expect(Boolean(textarea)).toBe(true);
      expect(textarea?.disabled).toBe(false);
      expect(textarea?.value).toBe('');
      expect(root.textContent?.includes('SECRET PRIVATE NEW DRAFT')).toBe(false);
      expect(root.textContent?.includes('SECRET UNCONFIRMED')).toBe(false);
      expect(root.querySelector('.vault-prompt-backdrop')).toBe(null);
      localStorage.removeItem('peerd.unconfirmed-send.new');

      // 2. Submit while locked opens "Unlock your agent" dialog and dispatches NO agent/send.
      if (!textarea) throw new Error('textarea missing');
      textarea.value = 'Summarize this page';
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      m.redraw.sync?.();
      const form = root.querySelector('form.input-bar');
      form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await settle();

      expect(sent.filter((msg) => msg.type === 'agent/send').length).toBe(0);
      expect(root.querySelector('.vault-prompt-backdrop h2')?.textContent).toBe('Unlock your agent');

      // 3. Cancel closes dialog and preserves locked composer text.
      const cancelBtn = /** @type {HTMLButtonElement | null} */ (root.querySelector('.vault-prompt-actions button'));
      cancelBtn?.click();
      await settle();
      expect(root.querySelector('.vault-prompt-backdrop')).toBe(null);
      expect(textarea.value).toBe('Summarize this page');

      // 4. Re-submit, then simulate UNLOCK FROM ANOTHER SURFACE (global state changes without this dialog unlocking):
      //    must NOT auto-send and must restore the existing chat's own draft untouched!
      form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await settle();
      expect(Boolean(root.querySelector('.vault-prompt-backdrop'))).toBe(true);

      state = {
        ...state,
        hydrated: true,
        vault: { ...state.vault, locked: false },
        session: {
          sessionId: restoredSessionId, provider: 'anthropic', model: 'claude-sonnet-4-5',
          permission: { mode: 'act', confirmActions: false },
          messages: [{ id: 'm1', role: 'user', content: 'Earlier private turn' }],
          customSystemPrompt: 'Private instructions',
        },
        composer: { provider: 'anthropic', model: 'claude-sonnet-4-5', canSend: true, reason: null },
      };
      m.redraw.sync?.();
      await settle();

      expect(root.querySelector('.vault-prompt-backdrop')).toBe(null);
      expect(sent.filter((msg) => msg.type === 'agent/send').length).toBe(0);
      expect(textarea.value).toBe('RESTORED CHAT DRAFT');
      expect(root.textContent?.includes('Earlier private turn')).toBe(true);

      // 5. Worker disconnect clears transcript, session instructions, and draft immediately!
      state = resetChatAfterRuntimeLoss(state);
      m.redraw.sync?.();
      await settle();
      expect(root.textContent?.includes('Earlier private turn')).toBe(false);
      expect(root.querySelector('.session-sys-badge')).toBe(null);
      expect(textarea.value).toBe('');

      // 6. Unlock FROM THIS PROMPT keeps the typed text in the composer WITHOUT auto-sending;
      //    user explicitly presses Send afterward.
      state = { ...state, hydrated: true };
      m.redraw.sync?.();
      await settle();
      textarea.value = 'Draft typed while locked';
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      m.redraw.sync?.();
      form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await settle();
      const passInput = /** @type {HTMLInputElement | null} */ (root.querySelector('.vault-prompt-backdrop #pass'));
      if (!passInput) throw new Error('expected #pass input in unlock prompt');
      passInput.value = 'correct-passphrase';
      passInput.dispatchEvent(new Event('input', { bubbles: true }));
      passInput.closest('form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await settle();

      expect(root.querySelector('.vault-prompt-backdrop')).toBe(null);
      expect(sent.filter((msg) => msg.type === 'agent/send').length).toBe(0);
      expect(textarea.value).toBe('Draft typed while locked');
      expect(localStorage.getItem('peerd.draft.new')).toBe('SECRET PRIVATE NEW DRAFT');

      // Explicit Send now dispatches ONLY the locked message and preserves the restored session draft!
      form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await settle();
      expect(sent.filter((msg) => msg.type === 'agent/send').map((msg) => msg.text))
        .toEqual(['Draft typed while locked']);
      expect(localStorage.getItem(`peerd.draft.${restoredSessionId}`)).toBe('RESTORED CHAT DRAFT');
      expect(textarea.value).toBe('RESTORED CHAT DRAFT');
    } finally {
      m.mount(root, null);
      root.remove();
      localStorage.removeItem('peerd.locked-draft.v1');
      if (priorNewDraft === null) localStorage.removeItem('peerd.draft.new');
      else localStorage.setItem('peerd.draft.new', priorNewDraft);
      if (priorNewUnconfirmed === null) localStorage.removeItem('peerd.unconfirmed-send.new');
      else localStorage.setItem('peerd.unconfirmed-send.new', priorNewUnconfirmed);
      localStorage.removeItem(`peerd.draft.${restoredSessionId}`);
      localStorage.removeItem(`peerd.unconfirmed-send.${restoredSessionId}`);
    }
  });

  it('keeps both drafts separate across unlocked-snapshot-first reply order, close and reopen, and choice toggle', async () => {
    const sid = `dual-draft-${crypto.randomUUID()}`;
    const otherSid = `other-chat-${crypto.randomUUID()}`;
    localStorage.setItem(`peerd.draft.${sid}`, 'SAVED SESSION DRAFT');
    localStorage.setItem(`peerd.draft.${otherSid}`, 'OTHER CHAT DRAFT');
    localStorage.removeItem('peerd.locked-draft.v1');

    let state = /** @type {any} */ ({
      hydrated: true,
      vault: { initialized: true, locked: true, prfEnrolled: false, webauthnAvailable: false },
      session: { sessionId: null, messages: [], permission: { mode: 'act', confirmActions: false } },
      composer: { provider: '', model: '', canSend: false, reason: 'vault-locked' },
      providers: { current: '', model: '', hasKey: false },
      settings: {},
      capabilities: {},
    });
    /** @type {{ fn: (() => void) | null }} */
    const unlockRef = { fn: null };
    const send = (/** @type {any} */ msg) => {
      if (msg.type === 'vault/unlock') {
        // Order 2: unlocked state snapshot lands BEFORE vault/unlock RPC reply settles!
        state = {
          ...state,
          vault: { ...state.vault, locked: false },
          session: {
            sessionId: sid, provider: 'anthropic', model: 'claude-sonnet-4-5',
            permission: { mode: 'act', confirmActions: false },
            messages: [{ id: 'm1', role: 'user', content: 'hi' }],
          },
          composer: { provider: 'anthropic', model: 'claude-sonnet-4-5', canSend: true, reason: null },
        };
        m.redraw.sync?.();
        return new Promise((resolve) => {
          unlockRef.fn = () => resolve({ ok: true });
        });
      }
      return Promise.resolve({ ok: true });
    };

    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      const mount = () => m.mount(root, {
        view: () => m(ChatView, { state, send, voiceManager: null, surface: 'sidepanel' }),
      });
      mount();
      await settle();

      const textarea = /** @type {HTMLTextAreaElement} */ (root.querySelector('form.input-bar textarea'));
      textarea.value = 'LOCKED TYPED MESSAGE';
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      m.redraw.sync?.();
      root.querySelector('form.input-bar')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await settle();

      const passInput = /** @type {HTMLInputElement} */ (root.querySelector('.vault-prompt-backdrop #pass'));
      passInput.value = 'correct-passphrase';
      passInput.dispatchEvent(new Event('input', { bubbles: true }));
      passInput.closest('form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await settle();

      // Snapshot already landed unlocked; now resolve the delayed vault/unlock reply!
      unlockRef.fn?.();
      await settle();

      // Locked message is preserved AND saved session draft is untouched!
      const areaAfterUnlock = /** @type {HTMLTextAreaElement} */ (root.querySelector('form.input-bar textarea'));
      expect(areaAfterUnlock.value).toBe('LOCKED TYPED MESSAGE');
      expect(localStorage.getItem(`peerd.draft.${sid}`)).toBe('SAVED SESSION DRAFT');
      expect(Boolean(root.querySelector('.draft-choice-bar'))).toBe(true);

      // Switch sessions -> original session's saved draft is NOT overwritten!
      state = { ...state, session: { ...state.session, sessionId: otherSid } };
      m.redraw.sync?.();
      await settle();
      expect(localStorage.getItem(`peerd.draft.${sid}`)).toBe('SAVED SESSION DRAFT');
      expect(localStorage.getItem(`peerd.draft.${otherSid}`)).toBe('OTHER CHAT DRAFT');

      // Switch back, then close (unmount) and reopen (remount) -> BOTH drafts still survive!
      state = { ...state, session: { ...state.session, sessionId: sid } };
      m.redraw.sync?.();
      await settle();
      m.mount(root, null);
      await settle();
      expect(localStorage.getItem(`peerd.draft.${sid}`)).toBe('SAVED SESSION DRAFT');
      expect(localStorage.getItem('peerd.locked-draft.v1')).toBe('LOCKED TYPED MESSAGE');

      mount();
      await settle();
      const areaAfterReopen = /** @type {HTMLTextAreaElement} */ (root.querySelector('form.input-bar textarea'));
      expect(areaAfterReopen.value).toBe('LOCKED TYPED MESSAGE');

      // User chooses "Switch to saved draft" -> composer shows saved draft without losing locked draft.
      const switchBtn = /** @type {HTMLButtonElement | null} */ (root.querySelector('.draft-choice-bar button'));
      switchBtn?.click();
      await settle();
      expect(areaAfterReopen.value).toBe('SAVED SESSION DRAFT');
      expect(localStorage.getItem('peerd.locked-draft.v1')).toBe('LOCKED TYPED MESSAGE');
    } finally {
      m.mount(root, null);
      root.remove();
      localStorage.removeItem(`peerd.draft.${sid}`);
      localStorage.removeItem(`peerd.draft.${otherSid}`);
      localStorage.removeItem('peerd.locked-draft.v1');
    }
  });

  it('blank visible draft never falls back to hidden session draft on Enter, Send, or goal mode', async () => {
    const sid = `blank-staged-${crypto.randomUUID()}`;
    localStorage.setItem(`peerd.draft.${sid}`, 'HIDDEN SAVED SESSION DRAFT');
    localStorage.setItem('peerd.locked-draft.v1', 'LOCKED DRAFT');

    /** @type {any[]} */ const sent = [];
    const state = /** @type {any} */ ({
      hydrated: true,
      vault: { initialized: true, locked: false, prfEnrolled: false, webauthnAvailable: false },
      session: {
        sessionId: sid, provider: 'anthropic', model: 'claude-sonnet-4-5',
        permission: { mode: 'act', confirmActions: false },
        messages: [{ id: 'm1', role: 'user', content: 'hi' }],
      },
      composer: { provider: 'anthropic', model: 'claude-sonnet-4-5', canSend: true, reason: null },
      providers: { current: 'anthropic', model: 'claude-sonnet-4-5', hasKey: true },
      settings: {},
      capabilities: {},
    });
    const send = async (/** @type {any} */ msg) => { sent.push(msg); return { ok: true }; };
    let goalArmed = false;

    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      const { InputBar } = await import('/sidepanel/components/input-bar.js');
      m.mount(root, {
        view: () => m(InputBar, { state, send, voiceManager: null, goalArmed }),
      });
      await settle();

      const textarea = /** @type {HTMLTextAreaElement} */ (root.querySelector('form.input-bar textarea'));
      expect(textarea.value).toBe('LOCKED DRAFT');

      // Replace the visible staged draft with a single space.
      textarea.value = ' ';
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      m.redraw.sync?.();
      await settle();

      const sendBtn = /** @type {HTMLButtonElement} */ (root.querySelector('button.send-btn'));
      expect(textarea.value).toBe(' ');
      expect(sendBtn.disabled).toBe(true);

      // 1. Pressing Enter MUST NOT send the hidden session draft!
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await settle();
      expect(sent.filter((msg) => msg.type === 'agent/send').length).toBe(0);
      expect(localStorage.getItem(`peerd.draft.${sid}`)).toBe('HIDDEN SAVED SESSION DRAFT');

      // 2. Form submit (Send) MUST NOT send the hidden session draft!
      root.querySelector('form.input-bar')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await settle();
      expect(sent.filter((msg) => msg.type === 'agent/send').length).toBe(0);
      expect(localStorage.getItem(`peerd.draft.${sid}`)).toBe('HIDDEN SAVED SESSION DRAFT');

      // 3. Goal mode Enter / submit with blank staged draft MUST NOT send the hidden session draft!
      goalArmed = true;
      m.redraw.sync?.();
      await settle();
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      root.querySelector('form.input-bar')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await settle();
      expect(sent.filter((msg) => msg.type === 'agent/send').length).toBe(0);
      expect(localStorage.getItem(`peerd.draft.${sid}`)).toBe('HIDDEN SAVED SESSION DRAFT');

      // 4. Clearing the visible staged draft to empty string "" keeps it selected
      // BEFORE and AFTER redraw; Enter, form submit, and goal mode send nothing and
      // leave the hidden saved session draft untouched until the user switches explicitly.
      goalArmed = false;
      m.redraw.sync?.();
      textarea.value = '';
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      // BEFORE redraw:
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      root.querySelector('form.input-bar')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await settle();
      expect(sent.filter((msg) => msg.type === 'agent/send').length).toBe(0);
      expect(localStorage.getItem(`peerd.draft.${sid}`)).toBe('HIDDEN SAVED SESSION DRAFT');

      // AFTER redraw:
      m.redraw.sync?.();
      await settle();
      expect(textarea.value).toBe('');
      expect(Boolean(root.querySelector('.draft-choice-bar'))).toBe(true);
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      root.querySelector('form.input-bar')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      goalArmed = true;
      m.redraw.sync?.();
      await settle();
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      root.querySelector('form.input-bar')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await settle();
      expect(sent.filter((msg) => msg.type === 'agent/send').length).toBe(0);
      expect(localStorage.getItem(`peerd.draft.${sid}`)).toBe('HIDDEN SAVED SESSION DRAFT');

      // 5. Typing real text in staged draft and submitting in goal mode sends ONLY the staged draft and preserves the saved session draft!
      textarea.value = 'REAL LOCKED GOAL';
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      m.redraw.sync?.();
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await settle();
      const agentSends = sent.filter((msg) => msg.type === 'agent/send');
      expect(agentSends.length).toBe(1);
      expect(agentSends[0].text).toBe('REAL LOCKED GOAL');
      expect(agentSends[0].goal).toBe(true);
      expect(localStorage.getItem(`peerd.draft.${sid}`)).toBe('HIDDEN SAVED SESSION DRAFT');
    } finally {
      m.mount(root, null);
      root.remove();
      localStorage.removeItem(`peerd.draft.${sid}`);
      localStorage.removeItem('peerd.locked-draft.v1');
    }
  });

  it('ContactsSection clears private rows on lock and discards delayed unlocked list when locked refresh fails', async () => {
    let vaultLocked = false;
    /** @type {{ fn: ((val: any) => void) | null }} */
    const delayedListRef = { fn: null };
    let listCall = 0;
    const send = async (/** @type {any} */ msg) => {
      if (msg.type === 'contacts/list') {
        listCall += 1;
        if (listCall === 1) {
          return {
            ok: true,
            contacts: [{
              did: 'did:key:z6MkAlice111111111111111111111111111111111111',
              name: 'Alice', notes: 'Private note', tags: ['vip'], favorite: true, saved: true,
              activity: { appsInstalled: [], appCount: 0, installCount: 2, updateCount: 0, eventCount: 2, firstEventAt: 100, lastEventAt: 200 },
            }],
          };
        }
        if (listCall === 2) {
          // Delayed unlocked list that resolves AFTER lock!
          return new Promise((resolve) => { delayedListRef.fn = resolve; });
        }
        // Locked refresh fails!
        return { ok: false, error: 'offline' };
      }
      if (msg.type === 'dweb/blocked-peers') return { ok: true, blocked: [] };
      return { ok: true };
    };

    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      m.mount(root, {
        view: () => m(ContactsSection, { send, vaultLocked, pollMs: 25, requestTimeoutMs: 500 }),
      });
      await settle();
      expect(Boolean(root.querySelector('.contact-fav'))).toBe(true);

      // Wait for poll #2 (delayed unlocked list) to enter flight, then lock BEFORE it resolves!
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(Boolean(delayedListRef.fn)).toBe(true);

      // Flipping vaultLocked clears private rows immediately and issues locked refresh #3 (which fails).
      vaultLocked = true;
      m.redraw.sync?.();
      await settle();

      expect(root.querySelector('.contact-fav')).toBe(null);
      expect(root.querySelector('.contact-row')).toBe(null);

      // Even if a stale unlocked reply resolves afterwards, it is discarded!
      delayedListRef.fn?.({
        ok: true,
        contacts: [{
          did: 'did:key:z6MkAlice111111111111111111111111111111111111',
          name: 'Alice', notes: 'Stale leak', tags: ['vip'], favorite: true, saved: true,
          activity: { appsInstalled: [], appCount: 0, installCount: 2, updateCount: 0, eventCount: 2, firstEventAt: 100, lastEventAt: 200 },
        }],
      });
      await settle();
      expect(root.querySelector('.contact-fav')).toBe(null);
      expect(root.textContent?.includes('Stale leak')).toBe(false);
    } finally {
      m.mount(root, null);
      root.remove();
    }
  });

  it('VaultGate uses supported cleanup retry without vault/lock and uses plain copy without PRF/authenticator jargon', async () => {
    /** @type {any[]} */ const sent = [];
    let retried = 0;
    const state = /** @type {any} */ ({
      hydrated: true,
      vault: { initialized: true, locked: true, lockCleanup: 'unconfirmed', prfEnrolled: false, hasRecovery: true },
      settings: {},
    });
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      m.mount(root, {
        view: () => m(VaultGate, {
          state,
          send: async (/** @type {any} */ msg) => { sent.push(msg); return { ok: true }; },
          promptScope: 'agent',
          onRetryCleanup: async () => { retried += 1; },
        }),
      });
      await settle();

      const btn = /** @type {HTMLButtonElement | null} */ (root.querySelector('button.primary'));
      expect(btn?.textContent?.trim()).toBe('Check status');
      btn?.click();
      await settle();
      expect(retried).toBe(1);
      expect(sent.filter((msg) => msg.type === 'vault/lock').length).toBe(0);

      // Setup without built-in platform authenticator renders plain copy + Help disclosure,
      // and an authenticator without PRF renders "Try another security key or use a passphrase."
      const pkc = /** @type {any} */ (globalThis).PublicKeyCredential;
      const origUvpa = pkc?.isUserVerifyingPlatformAuthenticatorAvailable;
      const origCaps = pkc?.getClientCapabilities;
      const origCreate = navigator.credentials?.create?.bind(navigator.credentials);
      if (pkc && navigator.credentials) {
        try {
          pkc.isUserVerifyingPlatformAuthenticatorAvailable = async () => false;
          pkc.getClientCapabilities = async () => ({ 'extension:prf': true });
          navigator.credentials.create = async () => /** @type {any} */ ({
            rawId: new Uint8Array(16).buffer,
            response: { getTransports: () => ['usb'] },
            getClientExtensionResults: () => ({ prf: { enabled: false } }),
          });
          const setupState = /** @type {any} */ ({
            hydrated: true,
            vault: { initialized: false, locked: true, prfEnrolled: false, hasRecovery: false },
            settings: {},
          });
          m.mount(root, {
            view: () => m(VaultGate, {
              state: setupState,
              send: async () => ({ ok: true }),
              promptScope: 'agent',
            }),
          });
          await new Promise((resolve) => setTimeout(resolve, 60));
          m.redraw.sync?.();
          const setupText = root.textContent ?? '';
          expect(setupText.includes('Set up your agent')).toBe(true);
          expect(setupText.includes('No built-in authenticator was detected on this machine.')).toBe(false);
          expect(root.querySelector('details.vault-help summary')?.textContent).toBe('Help');
          expect(root.querySelector('details.vault-help')?.textContent?.includes('FIDO2 with PRF')).toBe(true);

          const keyBtn = /** @type {HTMLButtonElement | null} */ (root.querySelector('button.primary'));
          keyBtn?.click();
          await new Promise((resolve) => setTimeout(resolve, 60));
          m.redraw.sync?.();
          expect(root.querySelector('#vault-error')?.textContent).toBe('Try another security key or use a passphrase.');
        } finally {
          if (origUvpa !== undefined) pkc.isUserVerifyingPlatformAuthenticatorAvailable = origUvpa;
          if (origCaps !== undefined) pkc.getClientCapabilities = origCaps;
          if (origCreate) navigator.credentials.create = origCreate;
        }
      }
    } finally {
      m.mount(root, null);
      root.remove();
    }
  });

  it('removes private Settings sections on lock and restores unsaved Memory edits after unlock', async () => {
    const OptionsApp = makeOptionsApp(null);
    let state = /** @type {any} */ ({
      hydrated: true,
      vault: { initialized: true, locked: false, prfEnrolled: false, webauthnAvailable: false },
      settings: { dwebEnabled: true, confirmWebWrites: true, autoMemoryEnabled: true },
      capabilities: {},
    });
    const send = async (/** @type {any} */ msg) => {
      if (msg.type === 'memory/export') {
        return { ok: true, payload: { docs: [{ id: 'user', kind: 'user', body: 'Saved baseline' }] } };
      }
      if (msg.type === 'memory/suggestions') return { ok: true, suggestions: [] };
      return { ok: true };
    };
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      m.mount(root, { view: () => m(OptionsApp, { state, send, section: 'memory' }) });
      await settle();
      const editor = /** @type {HTMLTextAreaElement | null} */ (root.querySelector('textarea.memory-editor'));
      if (!editor) throw new Error('Memory editor did not mount');
      editor.value = 'Unsaved private memory note';
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      m.redraw.sync?.();

      // Lock immediately removes the private Memory section and shows the inline gate.
      state = { ...state, vault: { ...state.vault, locked: true } };
      m.redraw.sync?.();
      await settle();
      expect(root.querySelector('textarea.memory-editor')).toBe(null);
      expect(root.textContent?.includes('Unsaved private memory note')).toBe(false);
      expect(root.querySelector('.vault-inline-section h2')?.textContent).toBe('Unlock your agent');

      // Unlock remounts Memory and restores the unsaved draft from the draft store.
      state = { ...state, vault: { ...state.vault, locked: false } };
      m.redraw.sync?.();
      await settle();
      const restored = /** @type {HTMLTextAreaElement | null} */ (root.querySelector('textarea.memory-editor'));
      expect(restored?.value).toBe('Unsaved private memory note');
    } finally {
      m.mount(root, null);
      root.remove();
    }
  });

  it('keeps the neutral loading screen when allowLocked is true and the worker is delayed', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    /** @type {{ deliver: ((msg: any) => void) | null }} */
    const portControl = { deliver: null };
    let appLoaded = false;
    const fakeBrowser = {
      storage: {
        local: {
          get: async () => ({
            'peerd.vault.posture.v1': { v: 1, initialized: true, prfEnrolled: false, hasRecovery: true },
          }),
        },
      },
      runtime: {
        connect: () => ({
          onMessage: { addListener: (/** @type {any} */ fn) => { portControl.deliver = fn; } },
          onDisconnect: { addListener: () => {} },
          disconnect: () => {},
        }),
        sendMessage: () => new Promise(() => {}),
      },
    };
    try {
      startVaultShell({
        root,
        browserApi: /** @type {any} */ (fakeBrowser),
        portName: 'home',
        allowLocked: true,
        appSelector: '.loaded-public-app',
        loadApplication: async () => () => {
          appLoaded = true;
          m.mount(root, { view: () => m('.loaded-public-app', 'Ready') });
        },
      });
      await settle();
      // While the worker has not answered yet, NO setup or unlock form flashes.
      expect(Boolean(root.querySelector('.boot-shell'))).toBe(true);
      expect(root.querySelector('#pass')).toBe(null);
      expect(root.querySelector('.gate-card')).toBe(null);
      expect(appLoaded).toBe(false);

      // Authoritative locked state arrives -> loads the public application.
      portControl.deliver?.({
        type: 'state',
        state: {
          projection: {
            schema: 2,
            provenance: 'authority-kernel-readonly',
            authorityEpoch: 'epoch-test-1',
            generation: 1,
            settings: 'hydrated',
            actorIsolation: 'hydrated',
            semanticController: 'required',
            deferredFields: ['pendingConfirm', 'confirmSettleNotes', 'streaming', 'goalRuns', 'runtimeCapabilities'],
            failures: [],
          },
          hydrated: true,
          vault: { initialized: true, locked: true, unlockedAt: 0, prfEnrolled: false, hasRecovery: true, lockReason: null },
          settings: { vaultAutoLockMs: 0 },
          session: { sessionId: null, messages: [], permission: { mode: 'act', confirmActions: false } },
          providers: { current: 'anthropic', model: '', hasKey: false },
          composer: { provider: '', model: '', keyless: false, credentialReady: false, localReady: false, canSend: false, reason: 'vault-locked' },
          capabilities: { actorExecution: { status: 'not-started', host: 'offscreen-document-worker', reason: null, retryable: false } },
          actors: {},
          spawned: { byToolUse: {}, sessions: {} },
          asyncTasks: {},
          actorProjectionEpoch: null,
          actorProjectionRevision: 0,
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(appLoaded).toBe(true);
      expect(Boolean(root.querySelector('.loaded-public-app'))).toBe(true);
    } finally {
      m.mount(root, null);
      root.remove();
    }
  });

  it('keeps .peerd artifact import open in Transfer settings while gating secret backup inline when locked', async () => {
    /** @type {any[]} */ const sent = [];
    const send = async (/** @type {any} */ msg) => {
      sent.push(msg);
      return { ok: true };
    };
    const state = {
      vault: { initialized: true, locked: true, prfEnrolled: false, webauthnAvailable: false },
      dweb: { enabled: true },
    };
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      m.mount(root, { view: () => m(TransferSection, { send, state }) });
      await settle();

      // Artifact .peerd file input is directly available without unlocking.
      expect(Boolean(root.querySelector('#peerd-artifact-file'))).toBe(true);
      // Secret-backed session list is NOT requested while locked.
      expect(sent.filter((msg) => msg.type === 'session/list').length).toBe(0);
      // Export-with-secrets button is not rendered while locked.
      const buttons = [...root.querySelectorAll('button')].map((b) => b.textContent?.trim() ?? '');
      expect(buttons.some((label) => label.includes('Download backup'))).toBe(false);
    } finally {
      m.mount(root, null);
      root.remove();
    }
  });

  it('TransferSection aborts backup download when vault locks while transfer/export is in flight', async () => {
    /** @type {{ fn: ((v: any) => void) | null }} */
    const exportRef = { fn: null };
    let state = /** @type {any} */ ({
      hydrated: true,
      vault: { initialized: true, locked: false, unlockedAt: 100, prfEnrolled: false, webauthnAvailable: false },
      dweb: { enabled: false },
    });
    const send = (/** @type {any} */ msg) => {
      if (msg.type === 'session/list') return Promise.resolve({ ok: true, sessions: [] });
      if (msg.type === 'transfer/export') {
        return new Promise((resolve) => { exportRef.fn = resolve; });
      }
      return Promise.resolve({ ok: true });
    };
    const origCreateObjectURL = URL.createObjectURL;
    let blobUrlsCreated = 0;
    URL.createObjectURL = () => { blobUrlsCreated += 1; return 'blob:blocked'; };
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      m.mount(root, { view: () => m(TransferSection, { send, state }) });
      await settle();

      const passInputs = /** @type {NodeListOf<HTMLInputElement>} */ (root.querySelectorAll('input[type="password"]'));
      passInputs[0].value = 'a-very-long-backup-passphrase';
      passInputs[0].dispatchEvent(new Event('input', { bubbles: true }));
      passInputs[1].value = 'a-very-long-backup-passphrase';
      passInputs[1].dispatchEvent(new Event('input', { bubbles: true }));
      m.redraw.sync?.();
      const exportBtn = [...root.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('Export') || (b.textContent ?? '').includes('Download backup'));
      expect(Boolean(exportBtn)).toBe(true);
      /** @type {HTMLButtonElement} */ (exportBtn).click();
      await settle();
      expect(Boolean(exportRef.fn)).toBe(true);

      // Lock while transfer/export is in flight, then resolve with readable Memory payload!
      state = { ...state, vault: { ...state.vault, locked: true, unlockedAt: 0 } };
      m.redraw.sync?.();
      exportRef.fn?.({ ok: true, payload: { version: 1, memory: { docs: [{ id: 'user', body: 'PRIVATE' }] } } });
      await settle();

      expect(blobUrlsCreated).toBe(0);
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      m.mount(root, null);
      root.remove();
    }
  });

  it('TransferSection invalidates pending backup and debug downloads on section removal, pre-redraw lock, and unlock cycle', async () => {
    const origCreateObjectURL = URL.createObjectURL;
    let blobUrlsCreated = 0;
    URL.createObjectURL = () => { blobUrlsCreated += 1; return 'blob:blocked'; };
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      for (const scenario of ['remove', 'lock-before-redraw', 'unlock-cycle']) {
        /** @type {{ fn: ((v: any) => void) | null }} */
        const exportRef = { fn: null };
        /** @type {{ fn: ((v: any) => void) | null }} */
        const debugRef = { fn: null };
        let liveVault = { locked: false, unlockedAt: 100, unlockEpoch: 1 };
        const state = /** @type {any} */ ({
          hydrated: true,
          vault: { initialized: true, locked: false, unlockedAt: 100, prfEnrolled: false, webauthnAvailable: false },
          dweb: { enabled: false },
        });
        const send = (/** @type {any} */ msg) => {
          if (msg.type === 'session/list') {
            return Promise.resolve({ ok: true, sessions: [{ sessionId: 'sess-1', title: 'Secret chat', createdAt: 1000 }] });
          }
          if (msg.type === 'transfer/export') return new Promise((resolve) => { exportRef.fn = resolve; });
          if (msg.type === 'session/debugBundle') return new Promise((resolve) => { debugRef.fn = resolve; });
          return Promise.resolve({ ok: true });
        };

        m.mount(root, { view: () => m(TransferSection, { send, state, getVaultSnapshot: () => liveVault }) });
        await settle();

        // Start backup export.
        const passInputs = /** @type {NodeListOf<HTMLInputElement>} */ (root.querySelectorAll('input[type="password"]'));
        passInputs[0].value = 'a-very-long-backup-passphrase';
        passInputs[0].dispatchEvent(new Event('input', { bubbles: true }));
        passInputs[1].value = 'a-very-long-backup-passphrase';
        passInputs[1].dispatchEvent(new Event('input', { bubbles: true }));
        m.redraw.sync?.();
        const exportBtn = [...root.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('Download backup'));
        expect(Boolean(exportBtn)).toBe(true);
        /** @type {HTMLButtonElement} */ (exportBtn).click();

        // Start debug bundle export.
        const debugBtn = [...root.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('Export debug bundle'));
        expect(Boolean(debugBtn)).toBe(true);
        /** @type {HTMLButtonElement} */ (debugBtn).click();
        await settle();
        expect(Boolean(exportRef.fn)).toBe(true);
        expect(Boolean(debugRef.fn)).toBe(true);

        if (scenario === 'remove') {
          m.mount(root, null);
          liveVault = { locked: true, unlockedAt: 0, unlockEpoch: 2 };
        } else if (scenario === 'lock-before-redraw') {
          // Mutate live page lock state WITHOUT calling m.redraw.sync().
          liveVault = { locked: true, unlockedAt: 0, unlockEpoch: 2 };
          state.vault.locked = true;
          state.vault.unlockedAt = 0;
        } else {
          // Lock and unlock again (new unlock epoch + unlockedAt) before replies arrive.
          liveVault = { locked: false, unlockedAt: 200, unlockEpoch: 3 };
          state.vault.unlockedAt = 200;
        }

        exportRef.fn?.({ ok: true, payload: { version: 1, memory: { docs: [{ id: 'user', body: 'PRIVATE' }] } } });
        debugRef.fn?.({ ok: true, bundle: { session: { sessionId: 'sess-1', messages: [{ content: 'SECRET' }] } } });
        await settle();
        expect(blobUrlsCreated).toBe(0);
        m.mount(root, null);
      }
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      m.mount(root, null);
      root.remove();
    }
  });

  it('ChatView debug export checks live page vault on lock signal, port loss, and unlock cycle for both json and otlp before redraw', async () => {
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const origClick = HTMLAnchorElement.prototype.click;
    let blobUrlsCreated = 0;
    URL.createObjectURL = () => { blobUrlsCreated += 1; return 'blob:chat-debug'; };
    URL.revokeObjectURL = () => {};
    HTMLAnchorElement.prototype.click = () => {};
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      for (const format of /** @type {const} */ (['json', 'otlp'])) {
        const label = format === 'json' ? 'export debug bundle (.json)' : 'export OTel trace (.json)';
        for (const scenario of /** @type {const} */ (['lock-signal-before-redraw', 'port-loss-before-redraw', 'unlock-cycle-before-redraw', 'ok'])) {
          blobUrlsCreated = 0;
          const tracker = createPageVaultTracker();
          let currentState = /** @type {any} */ ({
            hydrated: true,
            vault: { initialized: true, locked: false, unlockedAt: 100, prfEnrolled: false, hasRecovery: true },
            session: { sessionId: 'sess-chat-1', messages: [{ id: 'm1', role: 'user', content: 'hi' }], permission: { mode: 'act' }, cost: null },
            providers: { current: 'anthropic', hasKey: true, model: 'claude' },
            composer: { provider: 'anthropic', model: 'claude', keyless: false, credentialReady: true, localReady: false, canSend: true, reason: null },
            settings: {},
            profile: { id: 'p1', peerName: 'Test', onboardingComplete: true },
            pendingConfirm: null,
            cost: { turn: null, session: null, limitUsd: 0, limitReached: false },
            lastError: null,
            streaming: false,
            rateLimit: null,
            pacing: null,
            notices: [],
            agentTab: null,
            agentTabEvents: [],
            confirmEvents: [],
            vmStreams: {},
            spawned: { byToolUse: {}, sessions: {} },
            actors: {},
            actorProjectionEpoch: null,
            actorProjectionRevision: 0,
            scriptOps: {},
            asyncTasks: {},
            goalRuns: {},
          });
          tracker.sync(currentState);
          /** @type {{ fn: ((v: any) => void) | null }} */
          const replyRef = { fn: null };
          const send = (/** @type {any} */ msg) => {
            if (msg.type === 'session/debugBundle') return new Promise((resolve) => { replyRef.fn = resolve; });
            return Promise.resolve({ ok: true });
          };
          m.mount(root, {
            view: () => m(ChatView, {
              state: currentState, send, voiceManager: null, uiActions: {}, surface: 'sidepanel',
              getVaultSnapshot: () => tracker.snapshot(currentState),
            }),
          });
          await settle();
          const trigger = /** @type {HTMLButtonElement | null} */ (root.querySelector('.debug-export-btn'));
          expect(Boolean(trigger)).toBe(true);
          trigger?.click();
          m.redraw.sync?.();
          const item = [...root.querySelectorAll('.debug-menu-item')]
            .find((b) => (b.textContent ?? '').trim() === label);
          expect(Boolean(item)).toBe(true);
          /** @type {HTMLButtonElement} */ (item).click();
          await settle();
          expect(Boolean(replyRef.fn)).toBe(true);

          // Invalidate page vault state WITHOUT calling m.redraw() so ChatView still holds prior rendered state!
          if (scenario === 'lock-signal-before-redraw') {
            tracker.onVaultSignal(true);
          } else if (scenario === 'port-loss-before-redraw') {
            tracker.onPortLoss();
            currentState = { ...currentState, hydrated: false, vault: { ...currentState.vault, locked: true, unlockedAt: 0 } };
          } else if (scenario === 'unlock-cycle-before-redraw') {
            tracker.onVaultSignal(true);
            tracker.onVaultSignal(false);
            currentState = { ...currentState, vault: { ...currentState.vault, locked: false, unlockedAt: 200 } };
            tracker.sync(currentState);
          }

          replyRef.fn?.({
            ok: true,
            bundle: {
              session: { sessionId: 'sess-chat-1', messages: [{ id: 'm1', role: 'user', content: 'SECRET' }] },
              children: [],
              audit: [],
            },
          });
          await settle();
          expect(blobUrlsCreated).toBe(scenario === 'ok' ? 1 : 0);
          m.mount(root, null);
        }
      }
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      HTMLAnchorElement.prototype.click = origClick;
      m.mount(root, null);
      root.remove();
    }
  });

  it('VaultGate renders distinct "Unlock to share", "Unlock to remove", and "Unlock to join" headings', async () => {
    const state = /** @type {any} */ ({
      hydrated: true,
      vault: { initialized: true, locked: true, prfEnrolled: false, hasRecovery: true },
      settings: {},
    });
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      m.mount(root, {
        view: () => m(VaultGate, { state, send: async () => ({ ok: true }), promptScope: 'share' }),
      });
      await settle();
      expect(root.querySelector('h2')?.textContent?.trim()).toBe('Unlock to share');

      m.mount(root, {
        view: () => m(VaultGate, { state, send: async () => ({ ok: true }), promptScope: 'remove' }),
      });
      await settle();
      expect(root.querySelector('h2')?.textContent?.trim()).toBe('Unlock to remove');

      m.mount(root, {
        view: () => m(VaultGate, { state, send: async () => ({ ok: true }), promptScope: 'join' }),
      });
      await settle();
      expect(root.querySelector('h2')?.textContent?.trim()).toBe('Unlock to join');
    } finally {
      m.mount(root, null);
      root.remove();
    }
  });

  it('first vault/state lock signal clears private session data in the reducer before full snapshot arrives', async () => {
    const { clearPrivateStateOnLock } = await import('/sidepanel/chat-reducer.js');
    const unlockedState = /** @type {any} */ ({
      hydrated: true,
      vault: { initialized: true, locked: false, unlockedAt: 100, prfEnrolled: false, hasRecovery: true },
      session: {
        sessionId: 'sess-private',
        title: 'Private chat title containing first message',
        messages: [{ id: 'm1', role: 'user', content: 'Private chat title containing first message' }],
        cost: { totalUsd: 0.12 },
      },
      providers: { current: 'anthropic', hasKey: true, model: 'claude' },
      composer: { provider: 'anthropic', model: 'claude', keyless: false, credentialReady: true, localReady: false, canSend: true, reason: null },
      settings: {},
      profile: { id: 'p1', peerName: 'PrivateUser', onboardingComplete: true },
      pendingConfirm: { id: 'c1', tool: 'click' },
      cost: { turn: { totalUsd: 0.01 }, session: { totalUsd: 0.12 }, limitUsd: 1, limitReached: false },
      lastError: 'private error',
      streaming: true,
      rateLimit: null,
      pacing: null,
      notices: [{ id: 1, text: 'private notice' }],
      agentTab: { tabId: 42 },
      agentTabEvents: [{ key: 'k1' }],
      confirmEvents: [{ id: 'ce1', sessionId: 'sess-private', text: 'approved', at: 1 }],
      composerPrefill: { text: 'secret prefill', nonce: 1 },
      vmStreams: { t1: { stdout: 'secret', stderr: '' } },
      spawned: { byToolUse: { t1: 'sp1' }, sessions: { sp1: { sessionId: 'sp1', messages: [] } } },
      actors: { t1: { sessionId: 'a1', messages: [] } },
      actorProjectionEpoch: 'ep1',
      actorProjectionRevision: 3,
      scriptOps: { t1: [] },
      asyncTasks: { a1: {} },
      goalRuns: { 'sess-private': { active: true, sessionId: 'sess-private', iteration: 1, maxIterations: 3, goal: 'secret', phase: 'run', summary: null } },
    });

    const lockedEarly = clearPrivateStateOnLock(unlockedState, { initialized: true, lockCleanup: 'pending' });
    expect(lockedEarly.vault.locked).toBe(true);
    expect(lockedEarly.vault.unlockedAt).toBe(0);
    expect(lockedEarly.session.sessionId).toBe(null);
    expect(lockedEarly.session.title).toBe(undefined);
    expect(lockedEarly.session.messages).toEqual([]);
    expect(lockedEarly.pendingConfirm).toBe(null);
    expect(lockedEarly.notices).toEqual([]);
    expect(lockedEarly.streaming).toBe(false);
    expect(lockedEarly.lastError).toBe(null);
  });

  it('B24: Assistant unlock prompt uses native modal dialog, closes on Escape, and restores caller focus', async () => {
    const state = /** @type {any} */ ({
      hydrated: true,
      vault: { initialized: true, locked: true, prfEnrolled: false, webauthnAvailable: false },
      session: {
        sessionId: null, provider: null, model: null,
        permission: { mode: 'act', confirmActions: false },
        messages: [],
        customSystemPrompt: null,
      },
      providers: { current: 'anthropic', hasKey: false, model: '' },
      composer: { provider: '', model: '', canSend: false, reason: 'vault-locked' },
      settings: { voiceOnboardingDismissed: true, voiceEnabled: false },
      capabilities: {}, goalRuns: {}, streaming: false,
    });
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      m.mount(root, {
        view: () => m(ChatView, { state, send: async () => ({ ok: true }), voiceManager: null, uiActions: {} }),
      });
      await settle();
      const textarea = /** @type {HTMLTextAreaElement | null} */ (root.querySelector('.input-bar textarea'));
      if (!textarea) throw new Error('composer textarea missing');
      textarea.value = 'Draft before unlock';
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      m.redraw.sync?.();
      textarea.focus();
      /** @type {HTMLFormElement} */ (root.querySelector('form.input-bar')).requestSubmit();
      await settle();

      const dialog = root.querySelector('.vault-prompt-backdrop');
      expect(dialog?.tagName).toBe('DIALOG');
      expect(dialog?.matches(':modal')).toBe(true);
      expect(dialog?.contains(document.activeElement)).toBe(true);

      // Escape dismisses the modal and returns focus to the caller (composer).
      dialog?.dispatchEvent(new Event('cancel', { cancelable: true }));
      await settle();
      expect(root.querySelector('.vault-prompt-backdrop')).toBe(null);
      expect(document.activeElement).toBe(textarea);
    } finally {
      m.mount(root, null);
      root.remove();
    }
  });
});
