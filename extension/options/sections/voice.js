// @ts-check
// Options → Voice — enable/disable, engine status, on-device upgrade,
// silence slider, mic-permission help.
//
// Engine posture (2026-06-14, DECISIONS #22): the browser Web Speech API is
// the DEFAULT, instant, no-download engine; Moonshine (~250 MB, fully local)
// is an OPT-IN PRIVACY UPGRADE. When Web Speech is available, "Enable voice"
// turns it on instantly with an inline cloud-audio disclosure, and a separate
// upgrade block offers Moonshine with the rationale shown BEFORE any download.
// Without Web Speech, Moonshine is offered only when the runtime has a host.
//
// Ported from the panel's "Voice input" section. The one structural
// difference: this page owns its OWN voice manager instead of receiving
// the panel's. The SW forwards voice/chunk + voice/error pushes only to
// the panel port, so the subscription here is a deliberate no-op —
// enable() awaits its sends and drives Moonshine download progress
// locally (manager.js onProgress), which is everything this page needs.
// Live LISTENING stays a panel affair (the mic button lives there).

import m from '/vendor/mithril/mithril.js';
import browser from '/shared/browser-api.js';
import { CHANNEL_DEFAULTS } from '/shared/channel-config.js';
import { confirmationDialogAttrs } from '/shared/ui-effects.js';
import { createVoiceManager, detectVoiceCapability } from '/peerd-runtime/options.js';
import { mutationFailureCopy } from '../mutation-custody.js';
import { resetRow } from './reset-row.js';
// OCR shares this tab (both are heavy on-device model downloads), but lives in
// its own section file — one section, one file.
import { OcrSection } from './ocr.js';

/** @typedef {import('./reset-row.js').Send} Send */

export const VoiceSection = {
  /** @param {{ state: any, attrs: { state: any, send: Send, voiceManager?: any } }} vnode */
  oninit(vnode) {
    vnode.state.voiceConfirmOpen = false;     // Moonshine download confirmation modal
    vnode.state.voiceBusy = false;
    vnode.state.voiceError = null;
    vnode.state.voiceState = null;            // subscribed snapshot
    vnode.state.runtimeState = vnode.attrs.state;
    // why the no-op onMessage: SW voice pushes ride the panel port only;
    // this page never listens, so there is nothing to subscribe to.
    vnode.state.mgr = vnode.attrs.voiceManager ?? createVoiceManager({
      send: vnode.attrs.send,
      onMessage: () => () => {},
      moonshineHostAvailable: () => vnode.state.runtimeState?.capabilities?.moonshineVoiceHost?.status === 'available',
    });
    vnode.state.voiceUnsub = vnode.state.mgr.subscribe((/** @type {any} */ s) => {
      vnode.state.voiceState = s;
      m.redraw();
    });
  },

  /** @param {{ state: any }} vnode */
  onremove(vnode) {
    vnode.state.voiceUnsub?.();
  },

  /** @param {{ attrs: { state: any, send: Send, browserShell?: boolean }, state: any }} vnode */
  view: ({ attrs: { state, send, browserShell }, state: ui }) => {
    const isBrowserShell = typeof browserShell === 'boolean' ? browserShell : !!CHANNEL_DEFAULTS.browserShell;
    ui.runtimeState = state;
    const voiceManager = ui.mgr;
    const voiceEnabled = !!state.settings?.voiceEnabled;
    const voiceVariant = state.settings?.voiceVariant ?? 'base';
    const voiceEngine = state.settings?.voiceEngine ?? 'auto';
    const voiceSilenceMs = state.settings?.voiceSilenceMs ?? 1500;
    const voice = ui.voiceState ?? voiceManager?.getState?.() ?? null;
    const voiceStatus = voice?.status ?? 'idle';
    const voiceProgress = voice?.progress ?? 0;
    // Capability snapshot for the CURRENT preference. Reports both
    // availabilities so we can offer the on-device upgrade independently of
    // the live engine.
    const capability = detectVoiceCapability(voiceEngine, {
      moonshineHostAvailable: state.capabilities?.moonshineVoiceHost?.status === 'available',
    });
    // Active engine — live state from the manager. Only set after enable.
    const activeEngine = voice?.engine ?? null;
    const cloudVendor = voice?.cloudVendor ?? capability.cloudVendor ?? 'the browser vendor\'s cloud service';
    // The on-device upgrade is offered whenever Moonshine is available and is
    // not already the live engine.
    const canUpgrade = capability.moonshine && activeEngine !== 'moonshine';
    const closeConfirmation = () => { ui.voiceConfirmOpen = false; m.redraw(); };

    // Enable voice. With no `engine` arg it uses the stored preference (instant
    // Web Speech under 'auto'); with engine === 'moonshine' it persists the
    // preference and downloads the on-device model (the upgrade).
    /** @param {string} [engine] */
    const enableVoice = async (engine) => {
      if (ui.voiceBusy) return;
      ui.voiceBusy = true;
      ui.voiceError = null;
      ui.voiceConfirmOpen = false;
      m.redraw();
      let managerEnabled = false;
      try {
        if (engine && engine !== voiceEngine) {
          await send({ type: 'settings/update', patch: { voiceEngine: engine } });
        }
        // why disable first: switching engines (Web Speech → Moonshine) must
        // tear down the live transcriber before the new one inits.
        if (voiceEnabled) await voiceManager?.disable?.();
        await voiceManager?.enable?.({ variant: voiceVariant, engine: engine ?? voiceEngine });
        managerEnabled = true;
        await send({ type: 'settings/update', patch: { voiceEnabled: true } });
      } catch (e) {
        ui.voiceError = mutationFailureCopy(e, {
          action: 'enabling voice',
          fallback: 'Voice could not be enabled. Check the current setting before trying again.',
        });
        // The persisted enable may have committed even when its receipt was
        // lost. Stop only this page's live manager and let the centralized
        // state read reconcile durable intent; never issue a blind inverse
        // settings mutation.
        if (managerEnabled) {
          try { await voiceManager?.disable?.(); } catch { /* state reconciliation owns the result */ }
        }
      } finally {
        ui.voiceBusy = false;
        m.redraw();
      }
    };

    return m('div', [
      m('.voice-section', [
        // Lead paragraph - set expectations for the resolved engine.
        m('p', capability.engine === null
          ? 'Voice input is unavailable in this browser. Type in the composer instead.'
          : voiceEnabled
            ? activeEngine === 'moonshine'
              ? 'Voice input is on. Speech recognition runs completely on this device.'
              : activeEngine === 'web-speech'
                ? `Voice input is on using built-in browser speech recognition. Your audio is sent to ${cloudVendor} to turn speech into text.${capability.moonshine ? ' You can switch to on-device recognition below.' : ''}`
                : 'Voice input is on. Click the mic next to any text field in the Peerd panel, then speak.'
            : capability.webSpeech
              ? `Talk to Peerd instead of typing. Built-in speech recognition works right away, and typically sends your audio to ${cloudVendor} to turn speech into text.`
              : 'Talk to Peerd instead of typing. On-device speech recognition downloads once (~250 MB) and then runs completely on this device.'),

        // Moonshine download progress (after opt-in).
        voiceStatus === 'downloading' ? m('div', [
          m('.voice-status', activeEngine === 'moonshine'
            ? `Downloading voice model… ${Math.round(voiceProgress * 100)}%`
            : 'Preparing…'),
          activeEngine === 'moonshine' ? m('.voice-progress',
            m('.voice-progress-fill', { style: `width: ${Math.round(voiceProgress * 100)}%` }),
          ) : null,
        ]) : null,

        voiceStatus === 'available' || voiceStatus === 'listening'
          ? m('.voice-status.is-ok', activeEngine === 'moonshine'
              ? '✓ Voice ready (on-device)'
              : '✓ Voice ready (browser speech service)')
          : null,

        voice?.error === 'mic-permission-denied'
          ? m(MicPermissionHelp, { voiceManager, isBrowserShell })
          : voice?.error ? m('.voice-status.is-err',
              voice.error === 'mic-hardware-error'
                ? 'No microphone detected, or the browser could not open one. Check that a mic is connected and try again.'
                : voice.error === 'transcriber-network-error'
                  ? 'The browser\'s speech service could not be reached. Check your network connection.'
                  : voice.error === 'model-integrity-check-failed'
                    ? 'The voice download could not be verified and was discarded. Try again or update Peerd.'
                    : voice.error === 'voice-not-supported-in-this-build'
                      ? 'On-device voice recognition is not included in this version of Peerd.'
                      : `Error: ${voice.error}`,
            ) : null,
        ui.voiceError ? m('.voice-status.is-err', ui.voiceError) : null,

        voiceEnabled || capability.engine !== null
          ? m('div', { style: 'display:flex; gap:8px; align-items:center; margin-top:8px;' }, [
          voiceEnabled
            ? m('button.secondary', {
                type: 'button',
                disabled: ui.voiceBusy,
                onclick: async () => {
                  if (ui.voiceBusy) return;
                  ui.voiceBusy = true;
                  ui.voiceError = null;
                  try {
                    await voiceManager?.disable?.();
                    await send({ type: 'settings/update', patch: { voiceEnabled: false } });
                  } catch (e) {
                    ui.voiceError = mutationFailureCopy(e, {
                      action: 'disabling voice',
                      fallback: 'Voice could not be disabled. Check the current setting before trying again.',
                    });
                  } finally {
                    ui.voiceBusy = false;
                    m.redraw();
                  }
                },
              }, 'Disable voice')
            : m('button.primary', {
                type: 'button',
                disabled: ui.voiceBusy || voiceStatus === 'downloading'
                  || (!capability.webSpeech && !capability.moonshine),
                onclick: () => {
                  // why: Web Speech is instant, so enable it with the inline
                  // disclosure above. Without Web Speech, Moonshine needs an
                  // explicit download confirmation first.
                  if (capability.webSpeech) enableVoice();
                  else { ui.voiceConfirmOpen = true; m.redraw(); }
                },
              }, capability.webSpeech ? 'Enable voice' : 'Enable voice (downloads model)'),
          ])
          : null,

        // ---- Upgrade to on-device transcription (Moonshine) ----------------
        // Always visible when Moonshine is available and not the live engine.
        // The privacy rationale + the ~250 MB cost are shown HERE, BEFORE the
        // user triggers any download (owner requirement).
        canUpgrade ? m('div', {
          style: 'border:1px solid var(--border); border-radius:var(--radius); padding:10px 12px; background:var(--bg-elev); margin-top:12px;',
        }, [
          m('p', { style: 'margin:0 0 4px; font-weight:600;' }, 'Upgrade to on-device transcription'),
          m('p.muted', { style: 'margin:0 0 8px;' }, [
            'Built-in speech recognition needs no download, but it typically ',
            m('strong', 'sends your audio to the browser vendor\'s servers'),
            ' to turn speech into text. On-device recognition downloads once (~250 MB) so your audio stays on this device.',
          ]),
          m('button.secondary', {
            type: 'button',
            disabled: ui.voiceBusy || voiceStatus === 'downloading',
            onclick: () => { ui.voiceConfirmOpen = true; m.redraw(); },
          }, 'Upgrade to on-device'),
        ]) : null,

        m('details.dweb-details', [
          m('summary', 'Details'),
          m('p.hint', capability.webSpeech
            ? 'Built-in recognition uses the browser Web Speech API. On-device recognition uses the Moonshine base model (~250 MB, stored locally in browser storage).'
            : 'On-device recognition uses the Moonshine base model (~250 MB, stored locally in browser storage).'),
        ]),

        // Silence threshold (only when enabled). The Model line is Moonshine-
        // specific, so it only shows when Moonshine is the live engine.
        voiceEnabled ? m('div', { style: 'margin-top:14px; display:flex; flex-direction:column; gap:6px;' }, [
          activeEngine === 'moonshine' ? m('label', { style: 'font-size:13px;' }, 'On-device voice') : null,
          activeEngine === 'moonshine'
            ? m('p.muted', { style: 'margin:0;' }, 'Downloaded once (~250 MB) and stored on this device.')
            : null,
          m('label', { for: 'voice-silence', style: 'font-size:13px; margin-top:8px;' },
            `Stop on silence: ${(voiceSilenceMs / 1000).toFixed(1)}s`),
          m('input', {
            id: 'voice-silence',
            type: 'range',
            min: 500, max: 5000, step: 100,
            value: voiceSilenceMs,
            // why valuetext: the raw value is milliseconds; the label reads in seconds.
            'aria-valuetext': `${(voiceSilenceMs / 1000).toFixed(1)}s`,
            disabled: ui.voiceBusy,
            onchange: async (/** @type {{ target: HTMLInputElement }} */ e) => {
              if (ui.voiceBusy) return;
              const ms = Number(e.target.value);
              ui.voiceBusy = true;
              ui.voiceError = null;
              voiceManager?.setSilenceThreshold?.(ms);
              m.redraw();
              try {
                const reply = await send({
                  type: 'settings/update', patch: { voiceSilenceMs: ms },
                });
                if (!reply?.ok) throw reply;
              } catch (cause) {
                voiceManager?.setSilenceThreshold?.(voiceSilenceMs);
                ui.voiceError = mutationFailureCopy(cause, {
                  action: 'changing the silence threshold',
                  fallback: 'The silence threshold could not be changed. Try again.',
                });
              } finally {
                ui.voiceBusy = false;
                m.redraw();
              }
            },
          }),
        ]) : null,

        // ---- Moonshine download confirmation modal ------------------------
        // Reached from "Upgrade to on-device" (Chrome) or "Enable voice"
        // (Firefox, where it's required). Always about the on-device model.
        ui.voiceConfirmOpen ? m('.peerd-modal-backdrop', {
          onclick: (/** @type {Event} */ e) => { if (e.target === e.currentTarget) closeConfirmation(); },
        }, m('.peerd-modal', confirmationDialogAttrs('voice-confirm-title', closeConfirmation, ui), [
          m('h3#voice-confirm-title', 'Download on-device voice model?'),
          m('p', 'Peerd will download an open-source local speech recognition model so speech is turned into text on this device.'),
          m('ul', [
            m('li', 'Download size: ~250 MB (one time, saved on this device)'),
            m('li', m('strong', 'After download: 100% on-device - your audio never leaves this device')),
            m('li', 'Verified before use so damaged downloads are rejected'),
          ]),
          m('details.dweb-details', { style: 'margin:8px 0 0;' }, [
            m('summary', 'Details'),
            m('p.hint', [
              'Uses ',
              m('a', {
                href: 'https://github.com/moonshine-ai/moonshine',
                target: '_blank',
                rel: 'noopener noreferrer',
              }, 'Moonshine'),
              ', an open-source local speech recognition model.',
            ]),
          ]),
          !capability.webSpeech
            ? m('p.muted', { style: 'margin:8px 0 0;' },
                'This browser has no built-in speech service, so the on-device download is required for voice.')
            : null,
          m('.peerd-modal-actions', [
            m('button.secondary', { type: 'button', 'data-confirm-reject': '', disabled: ui.voiceBusy, onclick: closeConfirmation }, 'Cancel'),
            m('button.primary', {
              type: 'button',
              disabled: ui.voiceBusy || !capability.moonshine,
              onclick: () => enableVoice('moonshine'),
            }, 'Download & enable'),
          ]),
        ])) : null,
      ]),
      m('hr', { style: 'border:none; border-top:1px solid var(--border); margin:20px 0;' }),
      m(OcrSection, { state, send }),
      resetRow(send, ['voiceEnabled', 'voiceVariant', 'voiceEngine', 'voiceSilenceMs', 'voiceOnboardingDismissed', 'ocrEnabled']),
    ]);
  },
};

// ---- mic permission help -------------------------------------------------
//
// Shown when state.error === 'mic-permission-denied'. The two situations
// that put us here are:
//   1. The user denied the browser prompt (or denied it earlier and the
//      browser cached the rejection).
//   2. Chrome itself doesn't have OS-level mic permission. On macOS,
//      that's System Settings → Privacy → Microphone → Chrome.
// Neither is fixable from extension code. The button below opens
// chrome://settings/content/microphone in a new tab so the user is one
// click away from the relevant browser-level setting. The text walks
// them through the OS-level case in parallel — we can't detect which
// of the two it is, so we name both.

const platformLabel = () => {
  const ua = navigator.userAgent ?? '';
  if (/Mac OS X|Macintosh/.test(ua)) return 'mac';
  if (/Windows/.test(ua)) return 'windows';
  if (/Linux/.test(ua)) return 'linux';
  return 'other';
};

const MicPermissionHelp = {
  /** @param {{ attrs: { voiceManager: any, isBrowserShell?: boolean } }} vnode */
  view: ({ attrs: { voiceManager, isBrowserShell = !!CHANNEL_DEFAULTS.browserShell } }) => {
    const platform = platformLabel();
    const appName = isBrowserShell ? 'Peerd' : 'your browser';
    return m('div', { style: 'border:1px solid var(--warn); border-radius:var(--radius); padding:10px 12px; background:var(--bg-elev); margin-top:8px;' }, [
      m('p', { style: 'margin:0 0 8px; font-weight:600; color:var(--warn);' },
        'Microphone access is blocked.'),
      m('p.muted', { style: 'font-size:12px; margin:0 0 8px;' },
        'Settings cannot always show the microphone prompt directly. '
        + 'Click the button below to open a dedicated permission page - your browser '
        + 'will show the prompt there, and permission carries back to '
        + 'every Peerd page and the panel.'),
      m('p.muted', { style: 'font-size:12px; margin:0 0 8px;' },
        'If that page also does not prompt, your operating system may be blocking microphone access:'),
      m('ol', { style: 'font-size:12px; padding-left:18px; margin:0 0 10px;' }, [
        platform === 'mac' ? m('li', { style: 'margin-bottom:6px;' }, [
          m('strong', 'macOS:'),
          ` System Settings -> Privacy & Security -> Microphone -> enable ${appName}.`,
        ]) : platform === 'windows' ? m('li', { style: 'margin-bottom:6px;' }, [
          m('strong', 'Windows:'),
          ` Settings -> Privacy & security -> Microphone -> allow ${appName}.`,
        ]) : m('li', { style: 'margin-bottom:6px;' },
          `Allow ${appName} to access the microphone in your system privacy settings.`),
      ]),
      m('div', { style: 'display:flex; gap:8px; align-items:center; flex-wrap:wrap;' }, [
        m('button', {
          type: 'button',
          onclick: () => {
            // why: opening a dedicated extension page in a real tab works
            // where panel/options prompts don't — the grant lands at
            // chrome-extension://<id> origin and every extension surface
            // inherits it for subsequent calls.
            try {
              browser.tabs.create({ url: browser.runtime.getURL('permissions/mic.html') });
            } catch (e) {
              console.warn('[options] open grant page failed', e);
            }
          },
        }, 'Grant microphone access'),
        // why the guard: chrome://settings/* only exists on Chromium, and
        // Firefox refuses tabs.create for its privileged about: pages —
        // there is no equivalent deep link to offer, so on Firefox the
        // shortcut is omitted rather than shipped broken.
        browser.runtime.getURL('').startsWith('chrome-extension://')
          ? m('button.secondary', {
            type: 'button',
            onclick: () => {
              try {
                browser.tabs.create({ url: 'chrome://settings/content/microphone' });
              } catch (e) {
                console.warn('[options] open browser settings failed', e);
              }
            },
          }, 'Open browser mic settings')
          : null,
        m('button.secondary', {
          type: 'button',
          onclick: () => {
            // Clear the cached error so the UI returns to a clean
            // state. The next enable/mic attempt re-runs the prompt; if
            // the user fixed the underlying setting in the meantime, it
            // goes through.
            voiceManager?.clearError?.();
          },
        }, 'Clear error & retry'),
      ]),
    ]);
  },
};
