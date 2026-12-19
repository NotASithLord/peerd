// @ts-check
// First-run / locked-vault gate.
//
// A passkey (WebAuthn PRF — Touch ID, Windows Hello, or a hardware
// security key) is the DEFAULT and only factor at sign-up. A recovery
// passphrase is OPTIONAL and added later from settings; it exists as a
// fallback for losing access to the passkey.
//
// First-run states
// ----------------
//   - WebAuthn available: passkey-only sign-up — one ceremony →
//     `vault/initializeWithPasskey`. A capability probe (pure planning
//     in peerd-egress enroll-options) decides which choices to show:
//     the platform authenticator leads when one exists (labeled "Touch
//     ID"/"Windows Hello" where the platform is recognizable — label
//     only, never behavior), and a security key (YubiKey or any FIDO2
//     key with PRF) is ALWAYS offered, since keys are pluggable. A
//     quiet "Use a passphrase instead" link drops to the passphrase
//     path (also the automatic fallback if the browser can't do PRF).
//   - WebAuthn unavailable, the client can't do PRF, or the user chose
//     the fallback: passphrase-only init (`vault/initialize`). A
//     passkey can be added later from settings.
//
// Locked states
// -------------
//   - Passkey enrolled + WebAuthn available: lead with "Unlock with
//     passkey". The recovery-passphrase form is offered only when a
//     recovery passphrase actually exists (state.vault.hasRecovery).
//   - Otherwise: passphrase form.
//
// All real validation happens in the SW (the vault throws typed errors
// on bad passphrase / already-initialized / no-recovery-set). UI shows
// the SW's reply verbatim where it's actionable.

import m from '/vendor/mithril/mithril.js';
import { base64ToBytes, bytesToBase64 } from '/shared/util.js';
import { wordmark } from '/shared/peerd-logo.js';

/** @typedef {import('/peerd-egress/vault/enroll-options.js').CapabilityProbe} CapabilityProbe */

/** @type {Promise<typeof import('/peerd-egress/ui.js')>|null} */
let vaultUiPromise = null;
const loadVaultUi = () => (vaultUiPromise ??= import('/peerd-egress/ui.js')
  .catch((cause) => { vaultUiPromise = null; throw cause; }));
const isWebAuthnAvailable = () => typeof navigator !== 'undefined'
  && typeof navigator.credentials?.create === 'function'
  && typeof PublicKeyCredential !== 'undefined';
/** @param {unknown} platform */
const platformAuthenticatorLabel = (platform) => {
  if (typeof platform !== 'string') return null;
  const normalized = platform.toLowerCase();
  return normalized.includes('mac') ? 'Touch ID'
    : normalized.includes('win') ? 'Windows Hello' : null;
};
/** @param {CapabilityProbe} probe @returns {{paths:EnrollFlavor[],prfHint:string}} */
const planEnrollment = ({ webAuthnAvailable, platformAuthenticator, clientCapabilities }) => {
  if (!webAuthnAvailable) return { paths: [], prfHint: 'unknown' };
  const prf = clientCapabilities?.['extension:prf'];
  const prfHint = prf === true ? 'supported' : prf === false ? 'unsupported' : 'unknown';
  if (prfHint === 'unsupported') return { paths: [], prfHint };
  const platform = platformAuthenticator === true
    || clientCapabilities?.userVerifyingPlatformAuthenticator === true;
  return { paths: platform ? ['platform', 'security-key'] : ['security-key'], prfHint };
};
/** @param {unknown} error @param {string} name */
const isPrfError = (error, name) => /** @type {{name?:unknown}} */ (error)?.name === name;

// LABEL only (the enrollment flow is identical everywhere):
// navigator.userAgentData is Chromium-only; navigator.platform is the
// universal fallback. Unknown platforms render generic "passkey" copy.
const PLATFORM_LABEL = platformAuthenticatorLabel(
  (typeof navigator !== 'undefined'
    && (/** @type {{ userAgentData?: { platform?: string } }} */ (navigator).userAgentData?.platform
      || navigator.platform)) || '');

// why: the gate has no top bar, so this wordmark is its one brand mark. It
// takes the text color; the width is in the style sheet.
const BrandHeader = {
  view: () => m('.vault-brand', wordmark({ clipId: 'peerd-wm-vault-gate', class: 'vault-wordmark' })),
};

/** @type {Record<string, string>} */
const ERROR_MESSAGES = {
  'wrong-passphrase':    'That passphrase is wrong.',
  'not-initialized':     'Vault has not been set up yet.',
  'already-initialized': 'A vault already exists on this profile.',
  'locked':              'Vault is locked.',
  'prf-not-enrolled':    'No passkey is enrolled for this vault.',
  'prf-unlock-failed':   'Your passkey could not unlock the vault.',
  'recovery-not-set':    'No recovery passphrase has been set — unlock with your passkey.',
  'invalid-passphrase':  'Passphrase must be at least 8 characters.',
  'invalid-prf-payload': 'Passkey setup did not return usable credentials.',
  'vault-authority-timeout': 'The secure vault did not confirm whether the operation finished. Select Check status before trying again.',
  'vault-authority-channel-lost': 'The secure vault restarted before it could confirm the result. Select Check status before trying again.',
  'vault-cleanup-pending': 'Stopping active features. Wait a moment and try again.',
  'vault-cleanup-unconfirmed': 'Feature shutdown could not be confirmed. Retry shutdown, or quit and restart Peerd.',
  'vault-cleanup-restart-required': 'Voice shutdown could not be confirmed. Fully quit and restart Peerd before unlocking.',
};

/** @param {unknown} cause @param {{ canCheckStatus?: boolean }} [opts] */
const authorityUncertainMessage = (cause, { canCheckStatus = false } = {}) => {
  const error = /** @type {{code?:string,outcomeKnown?:boolean}} */ (cause);
  if (error?.outcomeKnown === false || error?.code === 'vault-authority-timeout') {
    return canCheckStatus
      ? 'The secure vault did not confirm whether that finished. Select Check status before trying again.'
      : 'The secure vault did not confirm whether that finished. Wait a moment, then try again.';
  }
  return null;
};

/** @param {unknown} reply @param {string} fallback @param {{ canCheckStatus?: boolean }} [opts] */
const vaultReplyErrorMessage = (reply, fallback, opts = {}) => {
  const r = /** @type {{ code?: string, error?: string, outcomeKnown?: boolean } | null | undefined} */ (reply);
  const uncertain = authorityUncertainMessage(r, opts);
  if (uncertain) return uncertain;
  const code = typeof r?.code === 'string' ? r.code : (typeof r?.error === 'string' ? r.error : '');
  if (!opts.canCheckStatus && code === 'vault-authority-channel-lost') {
    return 'The secure vault restarted before it could confirm the result. Wait a moment, then try again.';
  }
  if (!opts.canCheckStatus && code === 'vault-authority-timeout') {
    return 'The secure vault did not confirm whether the operation finished. Wait a moment, then try again.';
  }
  return (typeof r?.code === 'string' ? ERROR_MESSAGES[r.code] : undefined)
    ?? (typeof r?.error === 'string' ? ERROR_MESSAGES[r.error] : undefined)
    ?? fallback;
};

/** @param {unknown} reply */
const needsSetupStatusRecheck = (reply) => {
  const r = /** @type {{ code?: string, error?: string, outcomeKnown?: boolean } | null | undefined} */ (reply);
  return r?.outcomeKnown === false
    || r?.code === 'vault-authority-timeout'
    || r?.code === 'vault-authority-channel-lost'
    || r?.code === 'already-initialized'
    || r?.error === 'vault-authority-timeout'
    || r?.error === 'vault-authority-channel-lost'
    || r?.error === 'already-initialized';
};

/** @typedef {import('../chat-reducer.js').ChatState} ChatState */
/** @typedef {(msg: object) => Promise<any>} Send */
/** @typedef {import('/peerd-egress/vault/enroll-options.js').EnrollFlavor} EnrollFlavor */

/**
 * Component-local UI state for the vault gate.
 * @typedef {Object} VaultGateState
 * @property {string} passphrase
 * @property {string} confirmPassphrase
 * @property {string|null} error
 * @property {'wrong'|'neutral'} errorKind  §5f: only a WRONG ANSWER is red
 *   (the mismatch, the wrong passphrase); every other message is a condition
 *   and takes the neutral treatment.
 * @property {boolean} floorViolated  §5d: the 8-character floor is announced
 *   up front and a violation emphasizes the hint - it is not an error.
 * @property {boolean} busy
 * @property {EnrollFlavor|null} activeFlavor
 * @property {'idle'|'ceremony'|'finishing'} passkeyStage
 * @property {boolean} showPassphrase
 * @property {boolean} forcePassphrase
 * @property {boolean} probeStarted
 * @property {CapabilityProbe|null} probe
 * @property {boolean} needsStatusRecheck
 * @property {boolean} checkingStatus
 * @property {{ initialized: boolean, locked?: boolean, prfEnrolled?: boolean, hasRecovery?: boolean, lockReason?: string | null } | null} confirmedVault
 */

/** @typedef {{ state: VaultGateState, attrs: { state: ChatState, send: Send, promptScope?: 'agent' | 'share' | 'remove' | 'join' | 'contact' | 'import', onUnlocked?: () => void, onRetryCleanup?: () => Promise<void> | void } }} VaultGateVnode */

export const VaultGate = {
  // Component-local UI state. The "real" vault state lives in the SW.
  /** @param {VaultGateVnode} vnode */
  oninit(vnode) {
    vnode.state.passphrase = '';
    vnode.state.confirmPassphrase = '';
    vnode.state.error = null;
    vnode.state.errorKind = 'neutral';
    vnode.state.floorViolated = false;
    vnode.state.busy = false;
    vnode.state.activeFlavor = null;
    vnode.state.passkeyStage = 'idle';
    // Unlock-state: with a passkey enrolled, the recovery-passphrase
    // form is collapsed behind a link. Persisted for the component mount
    // so a single cancelled passkey tap doesn't yank the form away.
    vnode.state.showPassphrase = false;
    // First-run-state: when WebAuthn is available, sign-up is passkey-
    // only by default. The user can fall back to a passphrase-only vault
    // (the only path when WebAuthn is unavailable). Forced true on a
    // PrfNotSupported result so the user is never stranded.
    vnode.state.forcePassphrase = false;
    // Capability probe → enrollment plan (pure planEnrollment). null
    // while the async probes run (they resolve in milliseconds — well
    // before a human can click); the UI renders the generic single
    // passkey button meanwhile, which is the legacy behavior.
    vnode.state.probe = null;
    vnode.state.probeStarted = false;
    vnode.state.needsStatusRecheck = false;
    vnode.state.checkingStatus = false;
    vnode.state.confirmedVault = null;
  },

  /** @param {VaultGateVnode} vnode */
  view: ({ attrs: { state, send, promptScope, onUnlocked, onRetryCleanup }, state: ui }) => {
    const setupHeading = promptScope === 'agent'
      ? 'Set up your agent'
      : (promptScope === 'share' || promptScope === 'remove' || promptScope === 'join' || promptScope === 'contact' || promptScope === 'import')
        ? 'Set up your vault'
        : 'Set up Peerd';
    const unlockHeading = promptScope === 'agent'
      ? 'Unlock your agent'
      : promptScope === 'share'
        ? 'Unlock to share'
        : promptScope === 'remove'
          ? 'Unlock to remove'
          : promptScope === 'join'
            ? 'Unlock to join'
            : promptScope === 'contact'
              ? 'Unlock to save'
              : promptScope === 'import'
                ? 'Unlock to import'
                : 'Peerd is locked';
    // The gate is one centered column on every surface (Home, Settings and
    // the side panel): the wordmark, a heading and the action, with no box.
    /** @param {any} kids */
    const shell = (kids) => m('.gate-card', kids);
    // §5f: one message element, two severities. A red line is reserved for a
    // WRONG ANSWER; conditions render the same line in the neutral voice.
    const gateError = () => (ui.error
      ? m('p#vault-error.gate-msg[role=alert]', { class: ui.errorKind === 'wrong' ? 'is-wrong' : '' }, [
          m('span.gate-msg-dot', { 'aria-hidden': 'true' }),
          ui.error,
        ])
      : null);
    // §5f: the ceremony hands control to the browser - say so while it is
    // pending. The spec marks this sentence as the non-negotiable part.
    const waitNote = () => (ui.busy && ui.passkeyStage !== 'finishing'
      ? m('p.muted.gate-wait-note', 'Your browser is asking. Nothing has been sent anywhere.')
      : null);
    // §5g: say WHY it locked - only for an idle lock (a manual lock was the
    // user's own act, and a fresh session has no reason to explain), quoting
    // the user's own configured interval. The one genuine anxiety this
    // screen creates is whether the conversation survived. It did.
    const idleLockNote = () => {
      if (state.vault.lockReason !== 'idle') return null;
      const ms = Number(state.settings?.vaultAutoLockMs);
      const minutes = Number.isFinite(ms) && ms > 0 ? Math.round(ms / 60_000) : null;
      return m('p.muted.gate-lock-note',
        `Locked after ${minutes ?? 'a few'} minutes without use. Your apps and chats are still here.`);
    };
    const vaultView = state.vault.initialized ? state.vault : (ui.confirmedVault ?? state.vault);
    const isFirstRun = !vaultView.initialized;
    const prfEnrolled = !!vaultView.prfEnrolled;
    const hasRecovery = !!vaultView.hasRecovery;
    // INITIAL_STATE is only a paint-safe placeholder. Do not let a user finish
    // WebAuthn before the background has loaded and sent its authoritative
    // vault snapshot; otherwise the post-credential request can appear stuck
    // behind a cold service-worker module graph.
    const backendReady = state.hydrated === true;
    if (backendReady && !ui.probeStarted) {
      ui.probeStarted = true;
      loadVaultUi().then(({ probeWebAuthnCapabilities }) => probeWebAuthnCapabilities())
        .then((probe) => { ui.probe = probe; m.redraw(); })
        .catch(() => { /* keep the generic passkey path */ });
    }
    const backendWait = () => (!backendReady ? m('p.muted', {
      role: 'status',
      'aria-live': 'polite',
    }, 'Starting the secure vault service. This may take a moment on first launch…') : null);
    const webauthnAvailable = isWebAuthnAvailable();
    // What this machine offers, per the capability probe. null while the
    // probe is in flight → the generic single passkey button (legacy).
    const plan = ui.probe ? planEnrollment(ui.probe) : null;
    // Definite client-level "no PRF" (getClientCapabilities) — no
    // authenticator could ever produce the vault KEK through this
    // browser, so sign-up routes straight to the passphrase with honest
    // copy instead of letting every ceremony fail.
    const passkeyBlocked = !!plan && plan.paths.length === 0;
    // Passkey sign-up is the default whenever WebAuthn is available and
    // the user hasn't explicitly fallen back to a passphrase.
    const usePasskeySignup = isFirstRun && webauthnAvailable && !ui.forcePassphrase && !passkeyBlocked;
    const usePasskeyUnlock = !isFirstRun && prfEnrolled && webauthnAvailable && !ui.showPassphrase;

    /** Check whether a vault was already created without replaying setup. */
    const recheckSetupStatus = async () => {
      if (ui.busy || ui.checkingStatus || !backendReady) return 'error';
      ui.checkingStatus = true;
      m.redraw();
      try {
        const status = await send({ type: 'vault/prfStatus', includeVault: true });
        if (!status?.ok) {
          ui.error = vaultReplyErrorMessage(status, 'Could not check vault status. Select Check status to try again.', { canCheckStatus: true });
          ui.errorKind = 'neutral';
          return 'error';
        }
        if (status.vault?.initialized === true) {
          ui.needsStatusRecheck = false;
          ui.confirmedVault = {
            initialized: true,
            locked: status.vault.locked !== false,
            prfEnrolled: typeof status.vault.prfEnrolled === 'boolean'
              ? status.vault.prfEnrolled : status.enrolled === true,
            hasRecovery: typeof status.vault.hasRecovery === 'boolean'
              ? status.vault.hasRecovery : status.enrolled !== true,
            lockReason: status.vault.lockReason ?? null,
          };
          ui.error = ERROR_MESSAGES['already-initialized'];
          ui.errorKind = 'neutral';
          if (status.vault.locked === false) onUnlocked?.();
          return 'initialized';
        }
        if (status.vault?.initialized === false) {
          ui.needsStatusRecheck = false;
          ui.confirmedVault = null;
          ui.error = 'No vault was created yet. You can try again.';
          ui.errorKind = 'neutral';
          return 'not-initialized';
        }
        ui.error = 'Could not confirm vault status. Select Check status to try again.';
        ui.errorKind = 'neutral';
        return 'error';
      } catch (err) {
        ui.error = vaultReplyErrorMessage(err, 'Could not check vault status. Select Check status to try again.', { canCheckStatus: true });
        ui.errorKind = 'neutral';
        return 'error';
      } finally {
        ui.checkingStatus = false;
        m.redraw();
      }
    };

    const isSetupBlocked = () => ui.busy
      || ui.checkingStatus
      || !backendReady
      || ui.needsStatusRecheck
      || !isFirstRun
      || ui.confirmedVault?.initialized === true;
    const setupBlocked = isSetupBlocked();

    const setupRecheckControl = () => (ui.needsStatusRecheck ? m('.auth-actions', m('button.secondary', {
      type: 'button',
      disabled: ui.busy || ui.checkingStatus || !backendReady,
      onclick: () => { void recheckSetupStatus(); },
    }, ui.checkingStatus ? 'Checking…' : 'Check status')) : null);

    // ---------- First-run: passkey-only --------------------------------
    // flavor: 'platform' | 'security-key' | undefined (browser's picker).
    /** @param {EnrollFlavor} [flavor] */
    const setupWithPasskey = async (flavor) => {
      if (isSetupBlocked()) return;
      const usingSecurityKey = flavor === 'security-key';
      ui.error = null;
      ui.errorKind = 'neutral';
      ui.busy = true;
      ui.activeFlavor = flavor ?? null;
      ui.passkeyStage = 'ceremony';
      // A hardware authenticator can keep the browser prompt open long enough
      // for an extension SW to become idle. A cheap status request keeps the
      // already-hydrated backend warm until the credential is ready to commit.
      const keepBackendWarm = setInterval(() => {
        send({ type: 'vault/prfStatus' }).catch(() => {});
      }, 20_000);
      let commitDispatched = false;
      m.redraw();
      try {
        // Run the ceremony FIRST while the click is the active gesture -
        // create() needs user activation, which a SW round-trip can lose.
        const { enrollWithPrf } = await loadVaultUi();
        const { credentialId, prfSalt, prfOutput, transports } = await enrollWithPrf({ flavor });
        ui.passkeyStage = 'finishing';
        // This is the credential-return boundary, not generic progress. Paint
        // its aria-live status before the fast local vault commit can replace
        // the gate, so users and host-monotonic acceptance both observe it.
        m.redraw.sync();
        commitDispatched = true;
        const reply = await send({
          type: 'vault/initializeWithPasskey',
          credentialId: bytesToBase64(credentialId),
          prfSalt:      bytesToBase64(prfSalt),
          prfOutput:    bytesToBase64(prfOutput),
          transports,
        });
        if (reply?.ok) {
          ui.needsStatusRecheck = false;
          ui.confirmedVault = null;
          onUnlocked?.();
        } else {
          if (needsSetupStatusRecheck(reply)) ui.needsStatusRecheck = true;
          ui.error = vaultReplyErrorMessage(reply, 'Setup could not be completed.', { canCheckStatus: true });
        }
        // on success the SW unlocks → state push flips us out of the gate
      } catch (err) {
        if (commitDispatched) {
          ui.needsStatusRecheck = true;
          ui.error = authorityUncertainMessage({ outcomeKnown: false }, { canCheckStatus: true });
        } else if (isPrfError(err, 'PrfCancelledError')) {
          ui.error = usingSecurityKey
            ? 'Security key setup was cancelled. Try again, or use a passphrase.'
            : 'Passkey setup was cancelled. Try again, or use a passphrase.';
        } else if (isPrfError(err, 'PrfUnsupportedByAuthenticatorError')) {
          ui.error = usingSecurityKey
            ? 'Try another security key or use a passphrase.'
            : flavor === 'platform' && PLATFORM_LABEL
              ? `${PLATFORM_LABEL} cannot protect the vault on this computer. Use a security key or a passphrase.`
              : 'This passkey cannot protect the vault. Use a security key or a passphrase.';
        } else if (isPrfError(err, 'PrfNotSupportedError')) {
          // The BROWSER can't do WebAuthn PRF - there's nothing to retry
          // with any authenticator. Drop to the passphrase path so the
          // user can still get a vault.
          ui.error = usingSecurityKey
            ? 'This browser can’t use security keys for the vault. Set a passphrase instead.'
            : 'This browser can’t use passkeys for the vault. Set a passphrase instead.';
          ui.forcePassphrase = true;
        } else {
          const uncertain = authorityUncertainMessage(err, { canCheckStatus: true });
          if (uncertain) {
            ui.needsStatusRecheck = true;
            ui.error = uncertain;
            return;
          }
          console.error('[vault-gate] passkey setup threw', err);
          ui.error = usingSecurityKey
            ? 'Security key setup failed. Try again, or use a passphrase.'
            : 'Passkey setup failed. Try again, or use a passphrase.';
        }
      } finally {
        clearInterval(keepBackendWarm);
        ui.busy = false;
        ui.activeFlavor = null;
        ui.passkeyStage = 'idle';
        m.redraw();
      }
    };

    /** @param {Event} [e] */
    const setupWithPassphrase = async (e) => {
      e?.preventDefault?.();
      if (isSetupBlocked()) return;
      ui.error = null;
      ui.errorKind = 'neutral';
      ui.floorViolated = false;
      // §5d: two failure kinds, two treatments. The floor was announced up
      // front (the hint under the confirm field), so violating it only
      // emphasizes the hint - a violated rule you were told about is neutral.
      // A mismatch is a wrong answer, and takes the sanctioned red.
      if (ui.passphrase.length < 8) {
        ui.floorViolated = true;
        return;
      }
      if (ui.passphrase !== ui.confirmPassphrase) {
        ui.error = 'Passphrases do not match.';
        ui.errorKind = 'wrong';
        return;
      }
      ui.busy = true;
      try {
        const reply = await send({ type: 'vault/initialize', passphrase: ui.passphrase });
        if (reply?.ok) {
          ui.needsStatusRecheck = false;
          ui.confirmedVault = null;
          ui.passphrase = '';
          ui.confirmPassphrase = '';
          onUnlocked?.();
        } else if (reply?.code === 'invalid-passphrase' || reply?.error === 'invalid-passphrase') {
          ui.floorViolated = true;
        } else {
          if (needsSetupStatusRecheck(reply)) ui.needsStatusRecheck = true;
          ui.error = vaultReplyErrorMessage(reply, 'Vault setup could not be completed.', { canCheckStatus: true });
        }
      } catch (error) {
        console.error('[vault-gate] passphrase setup failed', error);
        // send() crossed the authority boundary before this promise could
        // reject, so a missing reply can never be advertised as safe replay.
        ui.needsStatusRecheck = true;
        ui.error = authorityUncertainMessage({ outcomeKnown: false }, { canCheckStatus: true });
      } finally {
        ui.busy = false;
        m.redraw();
      }
    };

    // ---------- Unlock paths ------------------------------------------
    const unlockWithPasskey = async () => {
      if (ui.busy || !backendReady) return;
      ui.error = null;
      ui.errorKind = 'neutral';
      ui.busy = true;
      let unlockDispatched = false;
      m.redraw();
      try {
        const status = await send({ type: 'vault/prfStatus' });
        if (!status?.ok || !status.enrolled) {
          ui.error = !status?.ok
            ? vaultReplyErrorMessage(status, ERROR_MESSAGES['prf-not-enrolled'])
            : ERROR_MESSAGES['prf-not-enrolled'];
          if (hasRecovery) ui.showPassphrase = true;
          return;
        }
        const { getPrfOutput } = await loadVaultUi();
        const prfOutput = await getPrfOutput({
          credentialId: base64ToBytes(status.credentialId),
          prfSalt:      base64ToBytes(status.prfSalt),
          // Recorded at enrollment (when the authenticator reported
          // them); routes the browser prompt to the right authenticator
          // class — absent on older enrollments, which keeps today's
          // try-everything prompt.
          transports:   status.transports,
        });
        unlockDispatched = true;
        const reply = await send({
          type: 'vault/unlockPrf',
          prfOutput: bytesToBase64(prfOutput),
        });
        if (reply?.ok) {
          onUnlocked?.();
        } else {
          ui.error = vaultReplyErrorMessage(reply, 'Passkey unlock could not be completed.');
        }
      } catch (err) {
        if (unlockDispatched) {
          ui.error = authorityUncertainMessage({ outcomeKnown: false });
        } else if (isPrfError(err, 'PrfCancelledError')) {
          // User dismissed the prompt. Offer the recovery passphrase if
          // one exists; otherwise leave them on the passkey screen.
          if (hasRecovery) ui.showPassphrase = true;
        } else if (isPrfError(err, 'PrfNotSupportedError')) {
          ui.error = 'Passkeys are not supported in this browser.';
          if (hasRecovery) ui.showPassphrase = true;
        } else {
          const uncertain = authorityUncertainMessage(err);
          if (uncertain) {
            ui.error = uncertain;
            return;
          }
          console.error('[vault-gate] passkey unlock threw', err);
          ui.error = hasRecovery
            ? 'Your passkey could not be used. Use your recovery passphrase.'
            : 'Your passkey could not be used. Try again.';
          if (hasRecovery) ui.showPassphrase = true;
        }
      } finally {
        ui.busy = false;
        m.redraw();
      }
    };

    /** @param {Event} [e] */
    const unlockWithPassphrase = async (e) => {
      e?.preventDefault?.();
      if (ui.busy || !backendReady) return;
      ui.error = null;
      ui.errorKind = 'neutral';
      if (!ui.passphrase) {
        ui.error = prfEnrolled ? 'Enter your recovery passphrase.' : 'Enter your passphrase.';
        return;
      }
      ui.busy = true;
      try {
        const reply = await send({ type: 'vault/unlock', passphrase: ui.passphrase });
        if (reply?.ok) {
          ui.passphrase = '';
          onUnlocked?.();
        } else {
          ui.error = vaultReplyErrorMessage(reply, 'Vault unlock could not be completed.');
          // §5f: the wrong passphrase is the one WRONG ANSWER on this
          // screen - everything else that can land here is a condition.
          ui.errorKind = (reply?.code === 'wrong-passphrase' || reply?.error === 'wrong-passphrase')
            ? 'wrong' : 'neutral';
        }
      } catch (error) {
        console.error('[vault-gate] passphrase unlock failed', error);
        ui.error = authorityUncertainMessage({ outcomeKnown: false });
        ui.errorKind = 'neutral';
      } finally {
        ui.busy = false;
        m.redraw();
      }
    };

    // ---------- Render: lock cleanup gate -----------------------------
    if (state.vault.lockCleanup) return shell([
      m(BrandHeader),
      m('p', { role: 'status' }, state.vault.lockCleanup === 'pending'
        ? 'Vault locked. Stopping active features…'
        : state.vault.lockCleanup === 'restart-required'
          ? 'Vault locked. Voice shutdown could not be confirmed. Fully quit and restart your browser before unlocking.'
          : 'Vault locked. Feature shutdown could not be confirmed. Retry shutdown, or quit and restart Peerd.'),
      state.vault.lockCleanup === 'unconfirmed' ? m('button.primary', {
        type: 'button', disabled: ui.busy, onclick: async () => {
          if (ui.busy) return;
          ui.busy = true;
          ui.error = null;
          try {
            if (typeof onRetryCleanup === 'function') {
              await onRetryCleanup();
              if (state.vault.lockCleanup === 'unconfirmed') {
                ui.error = 'Open Peerd to retry shutdown, or quit and restart Peerd, then check status again.';
              }
            } else {
              const reply = await send({ type: 'vault/lock' });
              if (!reply?.ok) {
                ui.error = 'Shutdown could not be confirmed. Quit and restart Peerd.';
              }
            }
          } catch {
            ui.error = typeof onRetryCleanup === 'function'
              ? 'Could not refresh vault status. Try again.'
              : 'Shutdown could not be confirmed. Quit and restart Peerd.';
          } finally { ui.busy = false; m.redraw(); }
        },
      }, typeof onRetryCleanup === 'function' ? 'Check status' : 'Retry shutdown') : null,
      gateError(),
    ]);

    // ---------- Render: first-run -------------------------------------
    if (isFirstRun) {
      /** @type {Array<EnrollFlavor|undefined>} */
      const paths = plan?.paths?.length ? plan.paths : [undefined];
      const leadsWithPlatform = paths[0] === 'platform';
      const securityKeyOnly = !!plan && !leadsWithPlatform && paths.includes('security-key');
      const selectedSecurityKey = ui.activeFlavor === 'security-key'
        || (!ui.activeFlavor && securityKeyOnly);
      if (usePasskeySignup) {
        // Ordered choices from the pure plan. Probe still in flight (or
        // failed) → [undefined] = one generic button driving the
        // browser's full picker, exactly the pre-probe behavior.
        const passkeyBusyLabel = ui.passkeyStage === 'finishing'
          ? 'Finishing setup…'
          : selectedSecurityKey ? 'Waiting for security key…' : 'Waiting for passkey…';
        /**
         * @param {EnrollFlavor|undefined} flavor
         * @param {boolean} isLead
         */
        const buttonLabel = (flavor, isLead) => {
          if (flavor === 'platform') {
            return `Create vault with ${PLATFORM_LABEL ?? 'a passkey on this device'}`;
          }
          if (flavor === 'security-key') {
            return isLead
              ? 'Create vault with a security key'
              : 'Use a security key';
          }
          return 'Create vault with passkey';
        };
        return shell([
          m(BrandHeader),
          m('h2', setupHeading),
          m('p.muted', securityKeyOnly
            ? 'Create a vault with a security key or a passphrase. It encrypts ' +
              'your keys and secrets on this computer.'
            : 'Create a vault with a passkey or a security key. It encrypts ' +
              'your keys and secrets on this computer. There is no passphrase ' +
              'to remember.'),
          m('.auth-actions', [
            ...paths.map((flavor, i) => m(i === 0 ? 'button.primary' : 'button.secondary', {
              type: 'button',
              disabled: setupBlocked,
              onclick: () => setupWithPasskey(flavor),
            }, !backendReady ? 'Preparing secure setup…'
              : (ui.busy && (ui.activeFlavor === flavor || paths.length === 1))
                ? passkeyBusyLabel
                : buttonLabel(flavor, i === 0))),
            m('button.linklike', {
              type: 'button',
              disabled: setupBlocked,
              onclick: () => { ui.forcePassphrase = true; ui.error = null; ui.errorKind = 'neutral'; ui.floorViolated = false; m.redraw(); },
            }, 'Use a passphrase instead'),
          ]),
          paths.includes('security-key') ? m('details.vault-help', [
            m('summary', 'Help'),
            m('p.muted.gate-note', 'Security keys need FIDO2 with PRF support, such as a YubiKey 5.'),
          ]) : null,
          // why "recent" and no version trivia: PRF support via Windows
          // Hello depends on OS plumbing that older Windows lacks; the
          // honest, durable statement is "recent Windows 11".
          (leadsWithPlatform && PLATFORM_LABEL === 'Windows Hello') ? m('p.muted.gate-note',
            'Windows Hello can protect the vault on recent Windows 11. ' +
            'If setup fails, use a security key or a passphrase.') : null,
          m('p.muted.gate-note', securityKeyOnly
            ? 'You can add a recovery passphrase later in Settings, in case ' +
              'you lose access to your security key.'
            : paths.includes('security-key')
              ? 'You can add a recovery passphrase later in Settings, in case ' +
                'you lose access to your passkey or security key.'
              : 'You can add a recovery passphrase later in Settings, in case ' +
                'you lose access to your passkey.'),
          backendWait(),
          ui.passkeyStage === 'finishing' ? m('p.muted', {
            role: 'status',
            'aria-live': 'polite',
          }, selectedSecurityKey
            ? 'Security key verified. Finishing secure vault setup…'
            : 'Passkey verified. Finishing secure vault setup…') : null,
          waitNote(),
          gateError(),
          setupRecheckControl(),
        ]);
      }

      // Passphrase-only first-run - WebAuthn unavailable, the client
      // can't do PRF, or the user chose the fallback. This vault has no
      // passkey factor (one can be enrolled later from settings).
      return shell([
        m(BrandHeader),
        m('h2', 'Set a passphrase'),
        m('p.muted',
          'This passphrase encrypts your keys and secrets on this computer. ' +
          'We cannot recover it for you.'),
        // Capability honesty: tell the user WHY there is no passkey
        // option rather than silently hiding it. §5d draws it as a
        // callout - the absent option's replacement, not a footnote.
        passkeyBlocked ? m('p.muted.gate-callout',
          'This browser cannot use a passkey for the vault, so a ' +
          'passphrase is required.') : null,
        m('form', { onsubmit: setupWithPassphrase }, [
          m('.input-row', [
            m('label', { for: 'pass' }, 'Passphrase'),
            m('input', {
              id: 'pass',
              type: 'password',
              autocomplete: 'new-password',
              value: ui.passphrase,
              disabled: ui.busy,
              oninput: (/** @type {Event} */ e) => { ui.passphrase = /** @type {HTMLInputElement} */ (e.target).value; },
              autofocus: true,
            }),
          ]),
          m('.input-row', [
            m('label', { for: 'pass2' }, 'Confirm passphrase'),
            m('input', {
              id: 'pass2',
              type: 'password',
              autocomplete: 'new-password',
              value: ui.confirmPassphrase,
              disabled: ui.busy,
              // §5f: the wrong answer marks the field it contradicts.
              class: ui.errorKind === 'wrong' && ui.error ? 'is-error' : '',
              oninput: (/** @type {Event} */ e) => { ui.confirmPassphrase = /** @type {HTMLInputElement} */ (e.target).value; },
            }),
          ]),
          // §5d: the 8-character floor moves up front - discoverable by
          // reading, not by failing. A violation emphasizes this line.
          m('p.passphrase-floor-hint', { class: ui.floorViolated ? 'is-violated' : '' },
            'At least 8 characters'),
          gateError(),
          setupRecheckControl(),
          m('.auth-actions.auth-actions--row', [
            m('button.primary', { type: 'submit', disabled: setupBlocked },
              !backendReady ? 'Preparing secure setup…' : ui.busy ? '…' : 'Create vault'),
            // No passkey toggle when the client definitively can't do
            // PRF - offering a path that can only fail is worse than
            // not offering it.
            (webauthnAvailable && !passkeyBlocked) ? m('button.secondary', {
              type: 'button',
              disabled: setupBlocked,
              onclick: () => { ui.forcePassphrase = false; ui.error = null; ui.errorKind = 'neutral'; ui.floorViolated = false; m.redraw(); },
            }, securityKeyOnly ? 'Use a security key instead' : 'Use a passkey instead') : null,
          ]),
          backendWait(),
        ]),
      ]);
    }

    // ---------- Render: unlock ----------------------------------------
    if (usePasskeyUnlock) {
      return shell([
        m(BrandHeader),
        m('h2', unlockHeading),
        idleLockNote(),
        m('.auth-actions.auth-actions--row', [
          m('button.primary', {
            type: 'button',
            disabled: ui.busy || !backendReady,
            onclick: unlockWithPasskey,
          }, !backendReady ? 'Preparing secure unlock…'
            : ui.busy ? '…' : 'Unlock with passkey'),
          // Recovery passphrase is only an option if one was ever set.
          hasRecovery ? m('button.secondary', {
            type: 'button',
            disabled: ui.busy || !backendReady,
            onclick: () => { ui.showPassphrase = true; ui.error = null; ui.errorKind = 'neutral'; m.redraw(); },
          }, 'Use recovery passphrase') : null,
        ]),
        waitNote(),
        backendWait(),
        gateError(),
      ]);
    }

    // Passphrase unlock — no passkey enrolled, or the user chose their
    // recovery passphrase this time.
    return shell([
      m(BrandHeader),
      m('h2', unlockHeading),
      idleLockNote(),
      m('form', { onsubmit: unlockWithPassphrase }, [
        m('.input-row', [
          m('label', { for: 'pass' }, prfEnrolled ? 'Recovery passphrase' : 'Passphrase'),
          m('input#pass[type=password][autocomplete=current-password]', {
            value: ui.passphrase,
            // why: Read-only keeps focus while the submit guard blocks duplicate unlocks.
            disabled: !backendReady, readOnly: ui.busy, 'aria-busy': String(ui.busy),
            // §5f: only the wrong answer marks the field.
            class: ui.errorKind === 'wrong' && ui.error ? 'is-error' : '',
            'aria-invalid': ui.errorKind === 'wrong' && ui.error ? 'true' : undefined,
            'aria-describedby': ui.errorKind === 'wrong' && ui.error ? 'vault-error' : undefined,
            oninput: (/** @type {Event} */ e) => { ui.passphrase = /** @type {HTMLInputElement} */ (e.target).value; },
            autofocus: true,
          }),
        ]),
        gateError(),
        m('.auth-actions.auth-actions--row', [
          m('button.primary', { type: 'submit', disabled: ui.busy || !backendReady },
            !backendReady ? 'Preparing secure unlock…' : ui.busy ? '…' : 'Unlock'),
          (prfEnrolled && webauthnAvailable) ? m('button.secondary', {
            type: 'button',
            disabled: ui.busy || !backendReady,
            onclick: () => { ui.showPassphrase = false; ui.error = null; ui.errorKind = 'neutral'; m.redraw(); },
          }, 'Use passkey') : null,
        ]),
        backendWait(),
      ]),
    ]);
  },
};
