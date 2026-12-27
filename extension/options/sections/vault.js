// @ts-check
// Options → Vault & unlock — passkey enrollment, recovery passphrase,
// idle auto-lock.
//
// Ported from the panel's "Vault & unlock" section. Enrollment
// ceremonies (WebAuthn PRF) are fine in a full tab — arguably better
// than the panel for the platform-authenticator sheet. UNLOCK ceremonies
// stay in the panel's VaultGate; this page only ever renders when the
// vault is already unlocked (the options shell gates on locked).

import m from '/vendor/mithril/mithril.js';
import {
  enrollWithPrf,
  isWebAuthnAvailable,
  probeWebAuthnCapabilities,
  planEnrollment,
  platformAuthenticatorLabel,
  PrfCancelledError,
  PrfNotSupportedError,
  PrfUnsupportedByAuthenticatorError,
} from '/peerd-egress/ui.js';
import { bytesToBase64 } from '/shared/util.js';
import {
  isUnknownMutationOutcome, mutationFailureCopy, unknownMutationCopy,
} from '../mutation-custody.js';

/** @typedef {import('./reset-row.js').Send} Send */

export const VaultSection = {
  /** @param {{ state: any }} vnode */
  oninit(vnode) {
    vnode.state.prfBusy = false;
    vnode.state.prfUncertain = false;
    vnode.state.prfMessage = null;
    vnode.state.prfError = null;
    // Capability probe → enrollment plan (pure planEnrollment in
    // peerd-egress). null while the async probes resolve (milliseconds);
    // the section renders the generic single button meanwhile.
    vnode.state.prfProbe = null;
    probeWebAuthnCapabilities().then((/** @type {any} */ p) => {
      vnode.state.prfProbe = p;
      m.redraw();
    }).catch(() => { /* keep generic button */ });
    // Recovery-passphrase form state
    vnode.state.recoveryPass = '';
    vnode.state.recoveryConfirm = '';
    vnode.state.recoveryBusy = false;
    vnode.state.recoveryUncertain = false;
    vnode.state.recoveryMessage = null;
    vnode.state.recoveryError = null;
    vnode.state.autoLockBusy = false;
    vnode.state.autoLockUncertain = false;
    vnode.state.autoLockError = null;
  },

  /** @param {{ attrs: { state: any, send: Send }, state: any }} vnode */
  view: ({ attrs: { state, send }, state: ui }) => {
    const prfEnrolled = !!state.vault?.prfEnrolled;
    const hasRecovery = !!state.vault?.hasRecovery;
    const webauthnAvailable = isWebAuthnAvailable();
    // Enrollment choices from the capability probe (null while the
    // probe resolves → generic single button, the legacy behavior).
    const prfPlan = ui.prfProbe ? planEnrollment(ui.prfProbe) : null;
    // LABEL only — never behavior. navigator.userAgentData is
    // Chromium-only (not in the TS DOM lib); navigator.platform is the
    // universal fallback.
    const uaData = /** @type {{ userAgentData?: { platform?: string } }} */ (navigator).userAgentData;
    const platformLabel = platformAuthenticatorLabel(
      uaData?.platform || navigator.platform || '');

    // flavor: 'platform' | 'security-key' | undefined (browser's picker).
    /** @param {import('/peerd-egress/vault/enroll-options.js').EnrollFlavor} [flavor] */
    const enrollPasskey = async (flavor) => {
      if (ui.prfBusy || ui.prfUncertain) return;
      ui.prfBusy = true;
      ui.prfError = null;
      ui.prfMessage = null;
      let commitDispatched = false;
      try {
        const { credentialId, prfSalt, prfOutput, transports } =
          await enrollWithPrf({ flavor });
        commitDispatched = true;
        const reply = await send({
          type: 'vault/enrollPrf',
          credentialId: bytesToBase64(credentialId),
          prfSalt:      bytesToBase64(prfSalt),
          prfOutput:    bytesToBase64(prfOutput),
          transports,
        });
        if (reply?.ok) {
          ui.prfUncertain = false;
          ui.prfMessage = 'Passkey added. You can now unlock with a tap.';
        } else {
          ui.prfUncertain = isUnknownMutationOutcome(reply);
          ui.prfError = mutationFailureCopy(reply, {
            action: 'adding the passkey', fallback: 'The passkey could not be added.',
            messages: { locked: 'Vault is locked; unlock in the Peerd panel first.' },
          });
        }
      } catch (e) {
        if (commitDispatched) {
          ui.prfUncertain = true;
          ui.prfError = unknownMutationCopy('adding the passkey');
        } else if (e instanceof PrfCancelledError) {
          // User cancelled — silent.
        } else if (e instanceof PrfUnsupportedByAuthenticatorError) {
          // PRF honesty: the ceremony worked but THIS authenticator can't
          // produce the vault KEK - nothing was enrolled.
          ui.prfError = 'This key cannot unlock the vault because it does not '
            + 'support vault encryption. Try a different key '
            + '(such as a YubiKey 5 or newer).';
        } else if (e instanceof PrfNotSupportedError) {
          ui.prfError = 'This browser cannot use passkeys or security keys to unlock the vault.';
        } else {
          console.error('[options] enroll passkey threw', e);
          ui.prfError = 'Passkey enrollment failed.';
        }
      } finally {
        ui.prfBusy = false;
        m.redraw();
      }
    };

    const disableTouchId = async () => {
      if (ui.prfBusy || ui.prfUncertain) return;
      ui.prfBusy = true;
      ui.prfError = null;
      ui.prfMessage = null;
      try {
        let reply;
        try { reply = await send({ type: 'vault/disablePrf' }); }
        catch { reply = { ok: false, outcomeKnown: false }; }
        if (reply?.ok) {
          ui.prfUncertain = false;
          ui.prfMessage = 'Passkey removed. Your recovery passphrase is now required to unlock.';
        } else {
          ui.prfUncertain = isUnknownMutationOutcome(reply);
          ui.prfError = mutationFailureCopy(reply, {
            action: 'removing the passkey', fallback: 'The passkey could not be removed.',
            messages: {
              'recovery-not-set': 'Set a recovery passphrase first; it would be your only way back in.',
            },
          });
        }
      } finally {
        ui.prfBusy = false;
        m.redraw();
      }
    };

    /** @param {Event} [e] */
    const setRecovery = async (e) => {
      e?.preventDefault?.();
      if (ui.recoveryBusy || ui.recoveryUncertain) return;
      ui.recoveryError = null;
      ui.recoveryMessage = null;
      if (ui.recoveryPass.length < 8) {
        ui.recoveryError = 'Passphrase must be at least 8 characters.';
        return;
      }
      if (ui.recoveryPass !== ui.recoveryConfirm) {
        ui.recoveryError = 'Passphrases do not match.';
        return;
      }
      ui.recoveryBusy = true;
      try {
        let reply;
        try {
          reply = await send({ type: 'vault/setRecoveryPassphrase', passphrase: ui.recoveryPass });
        } catch { reply = { ok: false, outcomeKnown: false }; }
        if (reply?.ok) {
          ui.recoveryUncertain = false;
          ui.recoveryPass = '';
          ui.recoveryConfirm = '';
          ui.recoveryMessage = hasRecovery
            ? 'Recovery passphrase updated.'
            : 'Recovery passphrase set. Keep it somewhere safe; we can\'t recover it for you.';
        } else {
          ui.recoveryUncertain = isUnknownMutationOutcome(reply);
          ui.recoveryError = mutationFailureCopy(reply, {
            action: 'saving the recovery passphrase',
            fallback: 'The recovery passphrase could not be saved.',
            messages: { locked: 'Vault is locked; unlock in the Peerd panel first.' },
          });
        }
      } finally {
        ui.recoveryBusy = false;
        m.redraw();
      }
    };

    return m('div', [
      m('h3', 'Passkey'),
      m('p', prfEnrolled
        ? 'A passkey is set up. Unlock is a single tap on this device or a hardware security key.'
        : prfPlan && prfPlan.paths.length === 0
          // Definite client-level "no PRF" (getClientCapabilities):
          // no authenticator could protect the vault key here, so be
          // honest instead of offering a button that can only fail.
          ? 'This browser cannot use passkeys to protect the vault. Use your passphrase to unlock.'
          : webauthnAvailable
            ? `Add a passkey so you can unlock without typing a passphrase. ${
              prfPlan?.paths?.includes('platform')
                ? `${platformLabel ?? 'This device’s built-in unlock method'} works, and so does a hardware security key.`
                : 'A compatible hardware security key (such as a YubiKey 5) works; no built-in unlock method was detected on this device.'}`
            : 'Passkeys and security keys are not available in this browser. Use your passphrase to unlock.'),
      m('details.dweb-details', { style: 'margin-bottom:10px;' }, [
        m('summary', 'Details'),
        m('p.hint', 'Requires a browser and passkey or FIDO2 security key that support WebAuthn PRF key derivation.'),
      ]),
      webauthnAvailable ? m('div', { style: 'display:flex; gap:8px; align-items:center; flex-wrap:wrap;' },
        prfEnrolled
          // why: only allow removing the passkey when a recovery
          // passphrase exists — otherwise it's the only factor and the
          // vault would be unrecoverable. The SW enforces this too.
          ? m('button.secondary', {
              type: 'button',
              disabled: ui.prfBusy || ui.prfUncertain || !hasRecovery,
              title: hasRecovery ? '' : 'Set a recovery passphrase first',
              onclick: disableTouchId,
            }, ui.prfBusy ? '…' : 'Remove passkey')
          // Choices from the pure plan: the platform authenticator
          // (labeled where recognizable — label only, never behavior)
          // leads when one exists; a security key is ALWAYS offered
          // (keys are pluggable, absence right now proves nothing).
          // Probe pending/failed → the generic single button (legacy
          // full-picker behavior). Plan says no paths → no buttons
          // (copy above explains why).
          : (prfPlan
              ? prfPlan.paths.map((flavor, i) =>
                  m(i === 0 ? 'button.primary' : 'button.secondary', {
                    type: 'button',
                    disabled: ui.prfBusy || ui.prfUncertain,
                    onclick: () => enrollPasskey(flavor),
                  }, ui.prfBusy ? '…'
                    : flavor === 'platform' ? `Add ${platformLabel ?? 'a passkey (this device)'}`
                    : 'Add a security key'))
              : [m('button.primary', { type: 'button', disabled: ui.prfBusy || ui.prfUncertain, onclick: () => enrollPasskey(undefined) },
                  ui.prfBusy ? '…' : 'Add passkey')])
      ) : null,
      // why "recent" and no version trivia: PRF via Windows Hello
      // depends on OS plumbing older Windows lacks; the honest,
      // durable statement is "recent Windows 11".
      (!prfEnrolled && platformLabel === 'Windows Hello' && prfPlan?.paths?.includes('platform')) ? m('p.hint',
        'Windows Hello can protect the vault on recent Windows 11. If enrollment fails, use a security key.') : null,
      (prfEnrolled && !hasRecovery) ? m('p.hint',
        'Your passkey is the only way into this vault. Set a recovery passphrase below as a backup.') : null,
      ui.prfError   ? m('p.error', ui.prfError) : null,
      ui.prfMessage ? m('p', { style: 'color: var(--ok-ink);' }, ui.prfMessage) : null,

      m('.settings-divider'),
      m('h3', 'Recovery passphrase'),
      m('p', hasRecovery
        ? 'A recovery passphrase is set. It can unlock the vault if you lose access to your passkey. Enter a new one below to replace it.'
        : 'Optional backup factor. Set a passphrase you can use to unlock the vault if you ever lose access to your passkey — we cannot recover it for you.'),
      m('form', { onsubmit: setRecovery }, [
        m('.input-row', [
          m('label', { for: 'recpass' }, hasRecovery ? 'New recovery passphrase' : 'Recovery passphrase'),
          m('input', {
            id: 'recpass',
            type: 'password',
            autocomplete: 'new-password',
            value: ui.recoveryPass,
            disabled: ui.recoveryBusy || ui.recoveryUncertain,
            oninput: (/** @type {{ target: HTMLInputElement }} */ e) => { ui.recoveryPass = e.target.value; },
          }),
        ]),
        m('.input-row', [
          m('label', { for: 'recpass2' }, 'Confirm passphrase'),
          m('input', {
            id: 'recpass2',
            type: 'password',
            autocomplete: 'new-password',
            value: ui.recoveryConfirm,
            disabled: ui.recoveryBusy || ui.recoveryUncertain,
            oninput: (/** @type {{ target: HTMLInputElement }} */ e) => { ui.recoveryConfirm = e.target.value; },
          }),
        ]),
        m('div', { style: 'display:flex; gap:8px; align-items:center;' }, [
          m('button.primary', { type: 'submit', disabled: ui.recoveryBusy || ui.recoveryUncertain },
            ui.recoveryBusy ? '…' : hasRecovery ? 'Update recovery passphrase' : 'Set recovery passphrase'),
        ]),
        ui.recoveryError   ? m('p.error', ui.recoveryError) : null,
        ui.recoveryMessage ? m('p', { style: 'color: var(--ok-ink);' }, ui.recoveryMessage) : null,
      ]),

      m('.settings-divider'),
      m('h3', 'Auto-lock'),
      m('p', 'Lock the vault after a period of inactivity. While unlocked, your decrypted key is held in memory; auto-lock bounds that window. Re-unlocking is a single tap with a passkey - in the Peerd panel.'),
      m('.input-row', [
        m('label', { for: 'autolock' }, 'Lock when idle for'),
        m('select', {
          id: 'autolock',
          disabled: ui.autoLockBusy || ui.autoLockUncertain,
          value: String(state.settings?.vaultAutoLockMs ?? 2700000),
          onchange: async (/** @type {{ target: HTMLSelectElement }} */ e) => {
            if (ui.autoLockBusy || ui.autoLockUncertain) return;
            ui.autoLockBusy = true;
            ui.autoLockError = null;
            try {
              let reply;
              try {
                reply = await send({
                  type: 'settings/update', patch: { vaultAutoLockMs: Number(e.target.value) },
                });
              } catch { reply = { ok: false, outcomeKnown: false }; }
              if (reply?.ok) ui.autoLockUncertain = false;
              else {
                ui.autoLockUncertain = isUnknownMutationOutcome(reply);
                ui.autoLockError = mutationFailureCopy(reply, {
                  action: 'changing the auto-lock policy',
                  fallback: 'The auto-lock policy could not be changed.',
                });
              }
            } finally {
              ui.autoLockBusy = false;
              m.redraw();
            }
          },
        }, [
          [60000, '1 minute'],
          [300000, '5 minutes'],
          [900000, '15 minutes'],
          [1800000, '30 minutes'],
          [2700000, '45 minutes'],
          [3600000, '1 hour'],
          [0, 'Never'],
        ].map(([ms, label]) => m('option', { value: String(ms) }, label))),
      ]),
      ui.autoLockError ? m('p.error', ui.autoLockError) : null,
    ]);
  },
};
