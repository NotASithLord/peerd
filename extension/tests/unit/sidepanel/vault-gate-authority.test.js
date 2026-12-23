// @ts-check
// Real post-WebAuthn authority failures. These tests register only under the
// CDP harness because opening a user's authenticator during a manual run would
// be hostile. The harness's virtual platform authenticator still performs the
// browser ceremony; only the service-worker reply is controlled here.

import { describe, it, expect } from '../../framework.js';
import m from '/vendor/mithril/mithril.js';
import { VaultGate } from '/sidepanel/components/vault-gate.js';

const HAVE_VIRTUAL_AUTHENTICATOR =
  !!(/** @type {Record<string, unknown>} */ (globalThis).__PEERD_VIRTUAL_AUTHENTICATOR__);

/** @typedef {{ type: string } & Record<string, any>} Message */
/** @typedef {(message: Message) => Promise<any>} Send */

/** @param {() => boolean} predicate @param {() => string} [describeFailure] */
const waitFor = async (predicate, describeFailure) => {
  const deadline = performance.now() + 5000;
  while (!predicate() && performance.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    m.redraw.sync();
  }
  if (!predicate()) {
    const detail = describeFailure ? `: ${describeFailure()}` : '';
    throw new Error(`vault gate did not settle${detail}`);
  }
};

/** @param {{initialized:boolean, prfEnrolled:boolean}} vault */
const stateFor = (vault) => /** @type {any} */ ({
  hydrated: true,
  vault: {
    ...vault, locked: true, hasRecovery: false, lockReason: null,
  },
  settings: { vaultAutoLockMs: 0 },
});

/** @param {any} state @param {Send} send */
const mountGate = (state, send) => {
  const root = document.createElement('div');
  document.body.append(root);
  m.mount(root, { view: () => m(VaultGate, { state, send }) });
  m.redraw.sync();
  return { root, unmount: () => { m.mount(root, null); root.remove(); } };
};

describe('sidepanel.vault-gate cleanup posture', () => {
  for (const initialized of [true, false]) {
    for (const cleanup of ['pending', 'unconfirmed', 'restart-required']) {
      it(`keeps ${initialized ? 'unlock' : 'setup'} unavailable while cleanup is ${cleanup}`, async () => {
        const state = stateFor({ initialized, prfEnrolled: false });
        state.vault.hasRecovery = initialized;
        state.vault.lockCleanup = cleanup;
        /** @type {Message[]} */ const sent = [];
        const { root, unmount } = mountGate(state, async message => {
          sent.push(message);
          return { ok: false, error: 'vault-cleanup-unconfirmed' };
        });
        try {
          expect(root.textContent).toContain('Vault locked.');
          expect(root.querySelector('input[type="password"]')).toBe(null);
          expect(!!root.querySelector('[role="status"]')).toBe(true);
          const retry = root.querySelector('button');
          if (cleanup === 'unconfirmed') {
            expect(retry?.textContent).toBe('Retry shutdown');
            retry?.click();
            await waitFor(() => root.querySelector('#vault-error') !== null);
            expect(sent).toEqual([{ type: 'vault/lock' }]);
            expect(root.querySelector('#vault-error')?.textContent).toContain('Quit and restart Peerd');
          } else expect(retry).toBe(null);
          if (cleanup === 'restart-required') expect(root.textContent).toContain('Fully quit and restart your browser');
        } finally { unmount(); }
      });
    }
  }
});

// why: a host with no WebAuthn goes straight to the passphrase paths.
const HAVE_WEBAUTHN = typeof PublicKeyCredential !== 'undefined'
  && typeof navigator.credentials?.create === 'function';

describe('sidepanel.vault-gate look and copy', () => {
  /** @param {ParentNode} root */
  const openPassphraseSetup = (root) => {
    if (!HAVE_WEBAUTHN) return;
    const link = [...root.querySelectorAll('button')].find((button) => button.textContent === 'Use a passphrase instead');
    if (!link) throw new Error('passphrase path missing');
    link.click();
    m.redraw.sync();
  };
  /** @param {ParentNode} root */
  const texts = (root) => [...root.querySelectorAll('button')].map((button) => button.textContent);
  /** @param {ParentNode} root */
  const noOldBrand = (root) => {
    expect(root.querySelectorAll('.vault-brand svg[aria-label="Peerd"]').length).toBe(1);
    expect(root.querySelector('.vault-lockmark, .brand-version, .brand-tagline, .wordmark, .block, canvas')).toBe(null);
    expect(root.querySelector('[style*="font-size"]')).toBe(null);
    expect((root.textContent ?? '').includes('Your browser. Your AI.')).toBe(false);
  };

  it('setup shows the wordmark, the plain heading and both vault paths', () => {
    const { root, unmount } = mountGate(stateFor({ initialized: false, prfEnrolled: false }), async () => ({ ok: true }));
    try {
      noOldBrand(root);
      if (HAVE_WEBAUTHN) {
        expect(root.querySelector('h2')?.textContent).toBe('Set up Peerd');
        expect(root.textContent).toContain('Create a vault with a passkey or a security key. '
          + 'It encrypts your keys and secrets on this computer. There is no passphrase to remember.');
        const primary = /** @type {HTMLButtonElement | null} */ (root.querySelector('.auth-actions button'));
        const passphraseLink = /** @type {HTMLButtonElement | undefined} */ (
          [...root.querySelectorAll('button')].find((button) => button.textContent === 'Use a passphrase instead'));
        expect(primary?.classList.contains('primary')).toBe(true);
        expect(primary?.disabled).toBe(true);
        expect(primary?.textContent).toBe('Preparing secure setup…');
        expect(passphraseLink?.disabled).toBe(false);
      }
      openPassphraseSetup(root);
      noOldBrand(root);
      expect(root.querySelector('h2')?.textContent).toBe('Set a passphrase');
      expect(root.textContent).toContain('We cannot recover it for you.');
      expect(root.querySelector('.passphrase-floor-hint')?.textContent).toBe('At least 8 characters');
      expect([...root.querySelectorAll('label')].map((label) => label.textContent)).toEqual(['Passphrase', 'Confirm passphrase']);
      expect(root.querySelector('button[type="submit"]')?.classList.contains('primary')).toBe(true);
      expect(texts(root)).toEqual(HAVE_WEBAUTHN ? ['Create vault', 'Use a passkey instead'] : ['Create vault']);
      // The floor is a told rule: a short passphrase marks the hint and sends nothing.
      /** @type {HTMLFormElement} */ (root.querySelector('form')).requestSubmit();
      m.redraw.sync();
      expect(root.querySelector('.passphrase-floor-hint')?.classList.contains('is-violated')).toBe(true);
    } finally { unmount(); }
  });

  it('passphrase setup still sends vault/initialize', async () => {
    /** @type {Message[]} */ const sent = [];
    const { root, unmount } = mountGate(stateFor({ initialized: false, prfEnrolled: false }),
      async message => { sent.push(message); return { ok: true }; });
    try {
      openPassphraseSetup(root);
      for (const id of ['#pass', '#pass2']) {
        const field = /** @type {HTMLInputElement} */ (root.querySelector(id));
        field.value = 'fixture passphrase';
        field.dispatchEvent(new Event('input', { bubbles: true }));
      }
      /** @type {HTMLFormElement} */ (root.querySelector('form')).requestSubmit();
      await waitFor(() => sent.some(({ type }) => type === 'vault/initialize'));
      expect(sent.filter(({ type }) => type === 'vault/initialize'))
        .toEqual([{ type: 'vault/initialize', passphrase: 'fixture passphrase' }]);
    } finally { unmount(); }
  });

  it('the locked gate names the state and keeps each unlock path', () => {
    const passkey = stateFor({ initialized: true, prfEnrolled: true });
    passkey.vault.hasRecovery = true;
    passkey.vault.lockReason = 'idle';
    passkey.settings.vaultAutoLockMs = 15 * 60_000;
    const { root, unmount } = mountGate(passkey, async () => ({ ok: true }));
    try {
      noOldBrand(root);
      expect(root.querySelector('h2')?.textContent).toBe('Peerd is locked');
      expect(root.querySelector('.gate-lock-note')?.textContent)
        .toBe('Locked after 15 minutes without use. Your apps and chats are still here.');
      if (HAVE_WEBAUTHN) {
        expect(texts(root)).toEqual(['Unlock with passkey', 'Use recovery passphrase']);
        expect(root.querySelector('button')?.classList.contains('primary')).toBe(true);
        /** @type {HTMLButtonElement} */ (root.querySelectorAll('button')[1]).click();
        m.redraw.sync();
      }
      expect(root.querySelector('h2')?.textContent).toBe('Peerd is locked');
      expect(root.querySelector('label')?.textContent).toBe('Recovery passphrase');
      expect(texts(root)).toEqual(HAVE_WEBAUTHN ? ['Unlock', 'Use passkey'] : ['Unlock']);
      expect(root.querySelector('button[type="submit"]')?.classList.contains('primary')).toBe(true);
    } finally { unmount(); }
  });
});

describe('sidepanel.vault-gate passphrase errors', () => {
  it('keeps focus through repeated wrong replies and permits one corrected retry', async () => {
    const state = stateFor({ initialized: true, prfEnrolled: false });
    state.vault.hasRecovery = true;
    /** @type {Message[]} */ const sent = [];
    /** @type {(reply: any) => void} */ let finish = () => {};
    const { root, unmount } = mountGate(state, async message => {
      sent.push(message);
      return new Promise(resolve => { finish = resolve; });
    });
    try {
      const field = /** @type {HTMLInputElement} */ (root.querySelector('#pass'));
      const form = /** @type {HTMLFormElement} */ (root.querySelector('form'));
      for (let attempt = 0; attempt < 2; attempt += 1) {
        field.value = `wrong passphrase ${attempt}`;
        field.dispatchEvent(new Event('input', { bubbles: true }));
        field.focus();
        form.requestSubmit();
        m.redraw.sync();
        expect(field.disabled).toBe(false);
        expect(field.readOnly).toBe(true);
        expect(field.getAttribute('aria-busy')).toBe('true');
        expect(document.activeElement).toBe(field);
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        expect(sent.length).toBe(attempt + 1);
        finish({ ok: false, error: 'wrong-passphrase' });
        await waitFor(() => !field.readOnly);
        const error = root.querySelector('#vault-error');
        expect(error?.textContent).toBe('That passphrase is wrong.');
        expect(error?.getAttribute('role')).toBe('alert');
        expect(field.getAttribute('aria-invalid')).toBe('true');
        expect(field.getAttribute('aria-describedby')).toBe(error?.id);
        expect(document.activeElement).toBe(field);
        expect(root.querySelector('#pass')).toBe(field);
      }
      field.value = 'correct fixture passphrase';
      field.dispatchEvent(new Event('input', { bubbles: true }));
      form.requestSubmit();
      m.redraw.sync();
      expect(field.getAttribute('aria-invalid')).toBe(null);
      expect(field.getAttribute('aria-describedby')).toBe(null);
      expect(root.querySelector('#vault-error')).toBe(null);
      finish({ ok: true });
      await waitFor(() => !field.readOnly);
      expect(field.value).toBe('');
      expect(sent).toEqual([
        { type: 'vault/unlock', passphrase: 'wrong passphrase 0' },
        { type: 'vault/unlock', passphrase: 'wrong passphrase 1' },
        { type: 'vault/unlock', passphrase: 'correct fixture passphrase' },
      ]);
    } finally { unmount(); }
  });

  it('does not take focus back after the user leaves a pending field', async () => {
    const state = stateFor({ initialized: true, prfEnrolled: false });
    state.vault.hasRecovery = true;
    /** @type {(reply: any) => void} */ let finish = () => {};
    const { root, unmount } = mountGate(state, async () => new Promise(resolve => { finish = resolve; }));
    const other = document.createElement('button');
    other.textContent = 'Other control';
    document.body.append(other);
    try {
      const field = /** @type {HTMLInputElement} */ (root.querySelector('#pass'));
      field.value = 'wrong passphrase';
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.focus();
      root.querySelector('form')?.requestSubmit();
      m.redraw.sync();
      expect(field.readOnly).toBe(true);
      other.focus();
      finish({ ok: false, error: 'wrong-passphrase' });
      await waitFor(() => !field.readOnly);
      expect(document.activeElement).toBe(other);
    } finally { other.remove(); unmount(); }
  });

  it('keeps the readiness fence and does not mark an authority failure as an invalid passphrase', async () => {
    const state = stateFor({ initialized: true, prfEnrolled: false });
    state.vault.hasRecovery = true;
    state.hydrated = false;
    /** @type {Message[]} */ const sent = [];
    const { root, unmount } = mountGate(state, async message => {
      sent.push(message);
      return { ok: false, error: 'vault authority bootstrap timed out' };
    });
    try {
      const field = /** @type {HTMLInputElement} */ (root.querySelector('#pass'));
      const form = /** @type {HTMLFormElement} */ (root.querySelector('form'));
      expect(field.disabled).toBe(true);
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      expect(sent.length).toBe(0);
      state.hydrated = true;
      m.redraw.sync();
      expect(field.disabled).toBe(false);
      field.value = 'fixture passphrase';
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.focus();
      form.requestSubmit();
      await waitFor(() => root.querySelector('#vault-error') !== null);
      expect(root.querySelector('#vault-error')?.textContent).toBe('Vault unlock could not be completed.');
      expect(field.getAttribute('aria-invalid')).toBe(null);
      expect(field.getAttribute('aria-describedby')).toBe(null);
      expect(field.classList.contains('is-error')).toBe(false);
      expect(document.activeElement).toBe(field);
      expect(sent.length).toBe(1);
    } finally { unmount(); }
  });

  it('B25: keeps creation disabled until status confirms no vault exists, offers unlock when one exists, and blocks extra passkey or initialize retries', async () => {
    /** @type {Message[]} */ const sent = [];
    let nextReply = /** @type {any} */ ({
      ok: false,
      code: 'vault-authority-channel-lost',
      error: 'vault authority lease changed',
    });
    let statusReply = /** @type {any} */ ({
      ok: true,
      enrolled: false,
      vault: { initialized: false, locked: true },
    });
    const { root, unmount } = mountGate(stateFor({ initialized: false, prfEnrolled: false }), async (message) => {
      sent.push(message);
      if (message.type === 'vault/prfStatus') return statusReply;
      return nextReply;
    });
    try {
      if (HAVE_WEBAUTHN) {
        const link = [...root.querySelectorAll('button')].find((button) => button.textContent === 'Use a passphrase instead');
        link?.click();
        m.redraw.sync();
      }
      for (const id of ['#pass', '#pass2']) {
        const field = /** @type {HTMLInputElement} */ (root.querySelector(id));
        field.value = 'fixture passphrase';
        field.dispatchEvent(new Event('input', { bubbles: true }));
      }
      /** @type {HTMLFormElement} */ (root.querySelector('form')).requestSubmit();
      await waitFor(() => root.querySelector('#vault-error') !== null);
      const firstErr = root.querySelector('#vault-error')?.textContent ?? '';
      expect(firstErr).toContain('restarted before it could confirm');
      expect(firstErr).toContain('Check status');
      expect(firstErr.includes('Peerd reconciles')).toBe(false);
      // Never auto-replays vault/initialize, and keeps creation disabled until status check confirms no vault exists.
      expect(sent.filter(({ type }) => type === 'vault/initialize').length).toBe(1);
      const createBtn = /** @type {HTMLButtonElement | null} */ (root.querySelector('button[type="submit"]'));
      expect(createBtn?.disabled).toBe(true);
      /** @type {HTMLFormElement} */ (root.querySelector('form')).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 15));
      expect(sent.filter(({ type }) => type === 'vault/initialize').length).toBe(1);

      // Explicit Check status confirms no vault exists and re-enables creation without replaying initialize.
      const checkBtn = [...root.querySelectorAll('button')].find((button) => button.textContent === 'Check status');
      expect(!!checkBtn).toBe(true);
      checkBtn?.click();
      await waitFor(() => sent.some(({ type }) => type === 'vault/prfStatus') && createBtn?.disabled === false);
      expect(sent.filter(({ type }) => type === 'vault/initialize').length).toBe(1);

      // Next attempt returns uncertain outcome: creation is disabled again until status check runs.
      nextReply = {
        ok: false,
        code: 'vault-authority-channel-lost',
        error: 'vault authority lease changed',
        outcomeKnown: false,
      };
      statusReply = {
        ok: true,
        enrolled: false,
        vault: { initialized: true, locked: true, prfEnrolled: false, hasRecovery: true },
      };
      /** @type {HTMLFormElement} */ (root.querySelector('form')).requestSubmit();
      await waitFor(() => root.querySelector('#vault-error')?.textContent?.includes('did not confirm whether that finished') === true);
      expect(root.querySelector('#vault-error')?.textContent).toContain('Check status');
      expect(sent.filter(({ type }) => type === 'vault/initialize').length).toBe(2);
      expect(/** @type {HTMLButtonElement | null} */ (root.querySelector('button[type="submit"]'))?.disabled).toBe(true);

      // Check status discovers an existing locked vault: offers unlock (not creation), and submitting again NEVER sends a third vault/initialize.
      const checkBtn2 = [...root.querySelectorAll('button')].find((button) => button.textContent === 'Check status');
      expect(!!checkBtn2).toBe(true);
      checkBtn2?.click();
      await waitFor(() => root.querySelector('#vault-error')?.textContent?.includes('already exists') === true);
      expect(root.querySelector('button[type="submit"]')?.textContent).toBe('Unlock');
      /** @type {HTMLFormElement} */ (root.querySelector('form')).requestSubmit();
      await new Promise((r) => setTimeout(r, 20));
      expect(sent.filter(({ type }) => type === 'vault/initialize').length).toBe(2);
    } finally { unmount(); }
  });

  if (HAVE_WEBAUTHN) it('B25: passkey setup stays disabled until Check status confirms no vault exists, offers unlock when one exists, and never requests a second passkey', async () => {
    /** @type {Message[]} */ const sends = [];
    const origCreate = navigator.credentials.create;
    let createCalls = 0;
    navigator.credentials.create = async () => {
      createCalls += 1;
      return /** @type {any} */ ({
        rawId: new Uint8Array(16).fill(7).buffer,
        response: { getTransports: () => ['internal'] },
        getClientExtensionResults: () => ({
          prf: { enabled: true, results: { first: new Uint8Array(32).fill(9).buffer } },
        }),
      });
    };
    const send = async (/** @type {Message} */ message) => {
      sends.push(message);
      if (message.type === 'vault/initializeWithPasskey') {
        return { ok: false, outcomeKnown: false, code: 'vault-authority-timeout' };
      }
      if (message.type === 'vault/prfStatus') {
        return {
          ok: true,
          enrolled: true,
          vault: { initialized: true, locked: true, prfEnrolled: true, hasRecovery: false },
        };
      }
      return { ok: true };
    };
    const { root, unmount } = mountGate(stateFor({ initialized: false, prfEnrolled: false }), send);
    try {
      const leadBtn = () => /** @type {HTMLButtonElement | null} */ (root.querySelector('button.primary'));
      await waitFor(() => leadBtn() !== null && !leadBtn()?.disabled);
      leadBtn()?.click();
      await waitFor(() => root.querySelector('#vault-error')?.textContent?.includes('Check status') === true);
      expect(createCalls).toBe(1);
      expect(leadBtn()?.disabled).toBe(true);

      // Clicking the disabled passkey creation button must never request a second passkey.
      leadBtn()?.click();
      await new Promise((r) => setTimeout(r, 20));
      expect(createCalls).toBe(1);
      expect(sends.filter(({ type }) => type === 'vault/initializeWithPasskey').length).toBe(1);

      // Check status discovers an existing locked passkey vault -> offers unlock, no extra passkey requested.
      const checkBtn = [...root.querySelectorAll('button')].find((button) => button.textContent === 'Check status');
      expect(!!checkBtn).toBe(true);
      checkBtn?.click();
      await waitFor(() => root.textContent?.includes('Unlock with passkey') === true);
      expect(root.querySelector('#vault-error')?.textContent).toContain('already exists');
      expect(createCalls).toBe(1);
      expect(sends.filter(({ type }) => type === 'vault/initializeWithPasskey').length).toBe(1);
    } finally {
      navigator.credentials.create = origCreate;
      unmount();
    }
  });

  it('B25: two passphrase submits in the same frame before redraw send only one vault/initialize', async () => {
    /** @type {Message[]} */ const sent = [];
    /** @type {(reply: any) => void} */ let finishInit = () => {};
    const { root, unmount } = mountGate(stateFor({ initialized: false, prfEnrolled: false }), async (message) => {
      sent.push(message);
      if (message.type === 'vault/initialize') {
        return new Promise((resolve) => { finishInit = resolve; });
      }
      return { ok: true };
    });
    try {
      if (HAVE_WEBAUTHN) {
        const link = [...root.querySelectorAll('button')].find((button) => button.textContent === 'Use a passphrase instead');
        link?.click();
        m.redraw.sync();
      }
      for (const id of ['#pass', '#pass2']) {
        const field = /** @type {HTMLInputElement} */ (root.querySelector(id));
        field.value = 'fixture passphrase';
        field.dispatchEvent(new Event('input', { bubbles: true }));
      }
      const form = /** @type {HTMLFormElement} */ (root.querySelector('form'));
      // Submit twice synchronously before Mithril redraws with the first request still pending.
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 15));
      expect(sent.filter(({ type }) => type === 'vault/initialize').length).toBe(1);
      finishInit({ ok: true });
      await new Promise((r) => setTimeout(r, 15));
      expect(sent.filter(({ type }) => type === 'vault/initialize').length).toBe(1);
    } finally { unmount(); }
  });

  if (HAVE_WEBAUTHN) it('B25: two passkey setup clicks in the same frame before redraw call credentials.create and vault/initializeWithPasskey once', async () => {
    /** @type {Message[]} */ const sends = [];
    const origCreate = navigator.credentials.create;
    let createCalls = 0;
    /** @type {(cred: any) => void} */ let finishCreate = () => {};
    navigator.credentials.create = async () => {
      createCalls += 1;
      return new Promise((resolve) => {
        finishCreate = resolve;
      });
    };
    /** @type {(reply: any) => void} */ let finishInit = () => {};
    const send = async (/** @type {Message} */ message) => {
      sends.push(message);
      if (message.type === 'vault/initializeWithPasskey') {
        return new Promise((resolve) => { finishInit = resolve; });
      }
      return { ok: true };
    };
    const { root, unmount } = mountGate(stateFor({ initialized: false, prfEnrolled: false }), send);
    try {
      const leadBtn = () => /** @type {HTMLButtonElement | null} */ (root.querySelector('button.primary'));
      await waitFor(() => leadBtn() !== null && !leadBtn()?.disabled);
      const btn = /** @type {HTMLButtonElement} */ (leadBtn());
      // Two clicks synchronously in the same frame before any redraw disables the button.
      btn.click();
      btn.click();
      await waitFor(() => createCalls >= 1);
      await new Promise((r) => setTimeout(r, 20));
      expect(createCalls).toBe(1);
      finishCreate({
        rawId: new Uint8Array(16).fill(7).buffer,
        response: { getTransports: () => ['internal'] },
        getClientExtensionResults: () => ({
          prf: { enabled: true, results: { first: new Uint8Array(32).fill(9).buffer } },
        }),
      });
      await waitFor(() => sends.some(({ type }) => type === 'vault/initializeWithPasskey'));
      await new Promise((r) => setTimeout(r, 20));
      expect(createCalls).toBe(1);
      expect(sends.filter(({ type }) => type === 'vault/initializeWithPasskey').length).toBe(1);
      finishInit({ ok: true });
      await new Promise((r) => setTimeout(r, 15));
    } finally {
      navigator.credentials.create = origCreate;
      unmount();
    }
  });
});

if (HAVE_VIRTUAL_AUTHENTICATOR) describe('sidepanel.vault-gate post-credential authority', () => {
  /** @type {Message | null} */
  let enrollment = null;

  it('does not replay initialization when authority rejects after credential return', async () => {
    /** @type {Message[]} */
    const sends = [];
    const send = async (/** @type {Message} */ message) => {
      sends.push(message);
      if (message.type === 'vault/initializeWithPasskey') {
        enrollment = message;
        throw Object.assign(new Error('authority channel lost'), { outcomeKnown: false });
      }
      return { ok: true };
    };
    const { root, unmount } = mountGate(stateFor({
      initialized: false, prfEnrolled: false,
    }), send);
    try {
      // Wait for the capability probe to replace the generic picker with the
      // platform-only path. Otherwise Chrome may choose the deliberately
      // PRF-less USB authenticator that the harness also provisions.
      const platformButton = () => [...root.querySelectorAll('button')].find((button) =>
        button.textContent?.includes('this device')
        || button.textContent?.includes('Touch ID')
        || button.textContent?.includes('Windows Hello'));
      await waitFor(() => {
        const b = /** @type {HTMLButtonElement | undefined} */ (platformButton());
        return !!b && !b.disabled;
      });
      /** @type {HTMLButtonElement} */ (platformButton()).click();

      await waitFor(() => root.textContent?.includes(
        'did not confirm whether that finished') === true);
      const commits = sends.filter(({ type }) => type === 'vault/initializeWithPasskey');
      expect(commits.length).toBe(1);
      expect(typeof commits[0].credentialId).toBe('string');
      expect(typeof commits[0].prfSalt).toBe('string');
      expect(typeof commits[0].prfOutput).toBe('string');
      expect(root.textContent).toContain('Check status');
      expect(root.textContent?.includes('Peerd reconciles')).toBe(false);
      // B25: passkey creation stays disabled until Check status confirms no vault exists, so no second passkey is ever requested.
      const origCreate = navigator.credentials.create;
      let extraCreates = 0;
      navigator.credentials.create = function (/** @type {CredentialCreationOptions | undefined} */ options) {
        extraCreates += 1;
        return origCreate.call(this, options);
      };
      try {
        const retryBtn = /** @type {HTMLButtonElement | undefined} */ (platformButton());
        expect(retryBtn?.disabled).toBe(true);
        retryBtn?.click();
        await new Promise((r) => setTimeout(r, 20));
        expect(extraCreates).toBe(0);
      } finally {
        navigator.credentials.create = origCreate;
      }
    } finally { unmount(); }
  });

  it('does not replay unlock when authority reports an unknown outcome', async () => {
    if (!enrollment) throw new Error('missing prior virtual-authenticator enrollment');
    /** @type {Message[]} */
    const sends = [];
    const send = async (/** @type {Message} */ message) => {
      sends.push(message);
      if (message.type === 'vault/prfStatus') return {
        ok: true, enrolled: true,
        credentialId: enrollment?.credentialId,
        prfSalt: enrollment?.prfSalt,
        transports: enrollment?.transports,
      };
      if (message.type === 'vault/unlockPrf') {
        return { ok: false, outcomeKnown: false, error: 'vault-authority-timeout' };
      }
      return { ok: true };
    };
    const { root, unmount } = mountGate(stateFor({
      initialized: true, prfEnrolled: true,
    }), send);
    try {
      /** @type {HTMLButtonElement} */ (root.querySelector('button')).click();

      await waitFor(() => root.textContent?.includes(
        'did not confirm whether that finished') === true);
      expect(sends.filter(({ type }) => type === 'vault/prfStatus').length).toBe(1);
      expect(sends.filter(({ type }) => type === 'vault/unlockPrf').length).toBe(1);
      expect(root.textContent?.includes('Peerd reconciles')).toBe(false);
    } finally { unmount(); }
  });
});

describe('B41-B43: vault gate copy, enrollment errors, and prompt spacing', () => {
  it('B41: blank passphrase submit asks for passphrase on passphrase-only vaults and recovery passphrase when passkey is enrolled', () => {
    // 1. Passphrase-only vault (prfEnrolled: false)
    const plain = mountGate(stateFor({ initialized: true, prfEnrolled: false }), async () => ({ ok: true }));
    try {
      /** @type {HTMLFormElement} */ (plain.root.querySelector('form')).requestSubmit();
      m.redraw.sync();
      expect(plain.root.querySelector('#vault-error')?.textContent).toBe('Enter your passphrase.');
    } finally { plain.unmount(); }

    // 2. Passkey-enrolled vault with recovery passphrase (prfEnrolled: true, hasRecovery: true)
    const passkeyState = stateFor({ initialized: true, prfEnrolled: true });
    passkeyState.vault.hasRecovery = true;
    const enrolled = mountGate(passkeyState, async () => ({ ok: true }));
    try {
      if (HAVE_WEBAUTHN) {
        const useRecovery = [...enrolled.root.querySelectorAll('button')]
          .find((b) => b.textContent === 'Use recovery passphrase');
        useRecovery?.click();
        m.redraw.sync();
      }
      /** @type {HTMLFormElement} */ (enrolled.root.querySelector('form')).requestSubmit();
      m.redraw.sync();
      expect(enrolled.root.querySelector('#vault-error')?.textContent).toBe('Enter your recovery passphrase.');
    } finally { enrolled.unmount(); }
  });

  it('B42: security-key-only setup explains local encryption above the choices and uses consistent credential names', async () => {
    if (!HAVE_WEBAUTHN) return;
    const pkc = /** @type {any} */ (PublicKeyCredential);
    const origPlatform = pkc.isUserVerifyingPlatformAuthenticatorAvailable;
    const origCaps = pkc.getClientCapabilities;
    pkc.isUserVerifyingPlatformAuthenticatorAvailable = async () => false;
    pkc.getClientCapabilities = async () => ({ 'extension:prf': true, userVerifyingPlatformAuthenticator: false });
    const { root, unmount } = mountGate(stateFor({ initialized: false, prfEnrolled: false }), async () => ({ ok: true }));
    try {
      await waitFor(() => [...root.querySelectorAll('button')]
        .some((b) => b.textContent === 'Create vault with a security key'));
      const text = root.textContent ?? '';
      expect(text).toContain('encrypts your keys and secrets on this computer');
      expect(text).toContain('lose access to your security key');
      expect(text.includes('lose access to your passkey')).toBe(false);
      expect(text.toLowerCase().includes('password')).toBe(false);
    } finally {
      pkc.isUserVerifyingPlatformAuthenticatorAvailable = origPlatform;
      if (origCaps === undefined) delete pkc.getClientCapabilities;
      else pkc.getClientCapabilities = origCaps;
      unmount();
    }
  });

  it('B42: uses the selected key type (passkey vs security key) for ceremony, finishing, and cancellation when both options exist', async () => {
    if (!HAVE_WEBAUTHN) return;
    const pkc = /** @type {any} */ (PublicKeyCredential);
    const origPlatform = pkc.isUserVerifyingPlatformAuthenticatorAvailable;
    const origCaps = pkc.getClientCapabilities;
    const origCreate = navigator.credentials.create;
    /** @type {(v: boolean) => void} */ let resolveProbe = () => {};
    const probePromise = new Promise((resolve) => { resolveProbe = resolve; });
    pkc.isUserVerifyingPlatformAuthenticatorAvailable = () => probePromise;
    pkc.getClientCapabilities = async () => ({ 'extension:prf': true, userVerifyingPlatformAuthenticator: true });
    const fakeCred = () => ({
      rawId: new Uint8Array(16).fill(7).buffer,
      response: { getTransports: () => ['usb'] },
      getClientExtensionResults: () => ({
        prf: { enabled: true, results: { first: new Uint8Array(32).fill(9).buffer } },
      }),
    });
    let createCalls = 0;
    /** @type {(v: any) => void} */ let resolveCreate = () => {};
    /** @type {(e: any) => void} */ let rejectCreate = () => {};
    /** @type {(v: any) => void} */ let resolveInit = () => {};
    navigator.credentials.create = () => {
      createCalls += 1;
      return new Promise((resolve, reject) => {
        resolveCreate = resolve;
        rejectCreate = reject;
      });
    };
    const send = async (/** @type {Message} */ message) => {
      if (message.type === 'vault/initializeWithPasskey') {
        return new Promise((resolve) => { resolveInit = resolve; });
      }
      return { ok: true };
    };
    const { root, unmount } = mountGate(stateFor({ initialized: false, prfEnrolled: false }), send);
    try {
      const findBtn = (/** @type {(t: string) => boolean} */ match) =>
        /** @type {HTMLButtonElement | undefined} */ ([...root.querySelectorAll('button')]
          .find((b) => match(b.textContent ?? '')));
      const pendingBtn = /** @type {HTMLButtonElement | null} */ (root.querySelector('button.primary'));
      expect(pendingBtn?.disabled).toBe(true);
      pendingBtn?.click();
      m.redraw.sync();
      expect(createCalls).toBe(0);
      resolveProbe(true);
      await waitFor(() => findBtn((t) => t === 'Use a security key')?.disabled === false);

      // 1. Choose security key -> ceremony, finishing, and cancel all say security key.
      findBtn((t) => t === 'Use a security key')?.click();
      m.redraw.sync();
      expect(root.textContent).toContain('Waiting for security key…');
      expect((root.textContent ?? '').includes('Waiting for passkey…')).toBe(false);
      await waitFor(() => createCalls === 1);
      // Cancel security key ceremony (NotAllowedError -> PrfCancelledError).
      rejectCreate(new DOMException('cancelled', 'NotAllowedError'));
      await waitFor(() => !!root.querySelector('#vault-error'));
      expect(root.querySelector('#vault-error')?.textContent)
        .toBe('Security key setup was cancelled. Try again, or use a passphrase.');

      // Complete security key ceremony -> finishing status says Security key verified.
      findBtn((t) => t === 'Use a security key')?.click();
      m.redraw.sync();
      await waitFor(() => createCalls === 2);
      resolveCreate(fakeCred());
      await waitFor(() => root.textContent?.includes('Finishing secure vault setup…') === true);
      expect(root.textContent).toContain('Security key verified. Finishing secure vault setup…');
      expect((root.textContent ?? '').includes('Passkey verified.')).toBe(false);
      resolveInit({ ok: false, error: 'vault-cancelled' });
      await waitFor(() => {
        const b = findBtn((t) => t === 'Use a security key');
        return !!b && !b.disabled;
      });

      // 2. Choose platform passkey -> ceremony, cancel, and finishing all say passkey.
      findBtn((t) => t.startsWith('Create vault with '))?.click();
      m.redraw.sync();
      expect(root.textContent).toContain('Waiting for passkey…');
      expect((root.textContent ?? '').includes('Waiting for security key…')).toBe(false);
      await waitFor(() => createCalls === 3);
      rejectCreate(new DOMException('cancelled', 'NotAllowedError'));
      await waitFor(() => root.querySelector('#vault-error')?.textContent?.includes('Passkey setup was cancelled') === true);
      expect(root.querySelector('#vault-error')?.textContent)
        .toBe('Passkey setup was cancelled. Try again, or use a passphrase.');

      findBtn((t) => t.startsWith('Create vault with '))?.click();
      m.redraw.sync();
      await waitFor(() => createCalls === 4);
      resolveCreate(fakeCred());
      await waitFor(() => root.textContent?.includes('Finishing secure vault setup…') === true);
      expect(root.textContent).toContain('Passkey verified. Finishing secure vault setup…');
      resolveInit({ ok: true });
      await new Promise((r) => setTimeout(r, 10));
    } finally {
      navigator.credentials.create = origCreate;
      pkc.isUserVerifyingPlatformAuthenticatorAvailable = origPlatform;
      if (origCaps === undefined) delete pkc.getClientCapabilities;
      else pkc.getClientCapabilities = origCaps;
      unmount();
    }
  });

  it('B42: PRF unsupported error matches the selected choice for both Touch ID/passkey and security key', async () => {
    const pkc = /** @type {any} */ (globalThis).PublicKeyCredential;
    if (!pkc || !navigator.credentials) return;
    const origCreate = navigator.credentials.create;
    const origPlatform = pkc.isUserVerifyingPlatformAuthenticatorAvailable;
    const origCaps = pkc.getClientCapabilities;
    pkc.isUserVerifyingPlatformAuthenticatorAvailable = async () => true;
    pkc.getClientCapabilities = async () => ({ 'extension:prf': true });
    const noPrfCred = () => ({
      rawId: new Uint8Array(16).buffer,
      response: { getTransports: () => ['internal'] },
      getClientExtensionResults: () => ({ prf: { enabled: false } }),
    });
    navigator.credentials.create = async () => /** @type {any} */ (noPrfCred());
    const { root, unmount } = mountGate(stateFor({ initialized: false, prfEnrolled: false }), async () => ({ ok: true }));
    try {
      const findBtn = (/** @type {(t: string) => boolean} */ match) =>
        /** @type {HTMLButtonElement | undefined} */ ([...root.querySelectorAll('button')]
          .find((b) => match(b.textContent ?? '')));
      await waitFor(() => !!findBtn((t) => t === 'Use a security key'));

      // 1. Platform passkey / Touch ID without PRF -> error must NOT say "Try another security key".
      const platformBtn = findBtn((t) => t.startsWith('Create vault with '));
      expect(!!platformBtn).toBe(true);
      platformBtn?.click();
      await waitFor(() => !!root.querySelector('#vault-error'));
      const platformErr = root.querySelector('#vault-error')?.textContent ?? '';
      expect(platformErr.includes('Try another security key')).toBe(false);
      expect(/^(Touch ID|Windows Hello|This passkey) cannot protect the vault/.test(platformErr)).toBe(true);
      expect(platformErr).toContain('Use a security key or a passphrase.');

      // 2. Security key without PRF -> error says to try another security key or use a passphrase.
      findBtn((t) => t === 'Use a security key')?.click();
      await waitFor(() => root.querySelector('#vault-error')?.textContent === 'Try another security key or use a passphrase.');
      expect(root.querySelector('#vault-error')?.textContent)
        .toBe('Try another security key or use a passphrase.');
    } finally {
      navigator.credentials.create = origCreate;
      pkc.isUserVerifyingPlatformAuthenticatorAvailable = origPlatform;
      if (origCaps === undefined) delete pkc.getClientCapabilities;
      else pkc.getClientCapabilities = origCaps;
      unmount();
    }
  });

  it('B43: vault prompt resets brand page margin and uses shared backdrop and dialog padding', async () => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/sidepanel/styles.css';
    document.head.appendChild(link);
    const host = document.createElement('div');
    host.innerHTML = `<div class="vault-prompt-backdrop"><div class="vault-prompt-card"><div class="gate-card"><div class="vault-brand"></div></div></div></div>`
      + `<dialog class="pd-dialog vault-prompt-backdrop" open><div class="vault-prompt-card"><div class="gate-card"><div class="vault-brand"></div></div></div></dialog>`;
    document.body.appendChild(host);
    try {
      if (!link.sheet) {
        await new Promise((resolve) => {
          link.addEventListener('load', resolve, { once: true });
          link.addEventListener('error', resolve, { once: true });
        });
      }
      const brand = /** @type {HTMLElement} */ (host.querySelector('.vault-prompt-card .vault-brand'));
      const divBackdrop = /** @type {HTMLElement} */ (host.querySelector('div.vault-prompt-backdrop'));
      const dialog = /** @type {HTMLElement} */ (host.querySelector('dialog.pd-dialog.vault-prompt-backdrop'));
      const dialogCard = /** @type {HTMLElement} */ (dialog.querySelector('.vault-prompt-card'));
      expect(getComputedStyle(brand).marginTop).toBe('0px');
      // Shared backdrop is #10111a66 -> rgba(16, 17, 26, 0.4), NOT color-mix with --bg.
      expect(getComputedStyle(divBackdrop).backgroundColor).toBe('rgba(16, 17, 26, 0.4)');
      const expectedPad = window.innerWidth <= 480 ? '18px' : '26px';
      expect(getComputedStyle(dialog).paddingTop).toBe(expectedPad);
      expect(getComputedStyle(dialogCard).paddingTop).toBe('0px');
    } finally {
      host.remove();
      link.remove();
    }
  });
});
