// @ts-check
// Options page entry point — the full-tab settings surface.
//
// Options needs no streaming events. It reads one authoritative snapshot on
// load/resume and folds mutation receipts locally; unknown effects reconcile
// with one read and are never replayed.

import m from '/vendor/mithril/mithril.js';
import browser from '/shared/browser-api.js';
import { recoverColdPortState } from '/shared/cold-port-recovery.js';
import { normalizeColdStateSnapshot } from '/shared/kernel-state-shell.js';
import { makeUiRuntimeClient } from '/shared/ui-runtime-client.js';
import { makeReconciledUiSender } from '/shared/ui-effects.js';
import { isServiceWorkerSender } from '/shared/messaging.js';
import { CHANNEL, CHANNEL_DEFAULTS, DWEB_ENABLED } from '/shared/channel-config.js';
import { iconSprite } from '/shared/icons.js';
import { OptionsApp } from './components/options-app.js';
import { callPrivateTransfer } from './private-transfer-session.js';

// null until the first snapshot lands — the shell renders a loading
// gate rather than guessing at vault state (a flash of "set up peerd"
// on every open would be a lie for established installs).
/** @type {any} */
let currentState = null;
let stateLoadFailed = false;
/** @type {Promise<boolean>|null} */
let stateFetchPromise = null;
let stateFetchQueued = false;
let stateEpoch = 0;
let pageUnlockEpoch = 0;
let pageVaultLocked = true;
let pageUnlockedAt = 0;
/** @param {any} state */
const syncPageVaultTracking = (state) => {
  const locked = !state?.vault?.initialized || state.vault.locked === true;
  const unlockedAt = locked ? 0 : (state?.vault?.unlockedAt ?? 0);
  if (locked !== pageVaultLocked || unlockedAt !== pageUnlockedAt) {
    pageVaultLocked = locked;
    pageUnlockedAt = unlockedAt;
    pageUnlockEpoch += 1;
  }
};
const getVaultSnapshot = () => ({
  locked: pageVaultLocked || !currentState?.vault?.initialized || currentState.vault.locked === true,
  unlockedAt: pageVaultLocked ? 0 : (currentState?.vault?.unlockedAt ?? pageUnlockedAt),
  unlockEpoch: pageUnlockEpoch,
});
const uiRuntime = makeUiRuntimeClient({ browser });

const fetchState = () => {
  if (stateFetchPromise) {
    stateFetchQueued = true;
    return stateFetchPromise;
  }
  const myEpoch = stateEpoch;
  stateLoadFailed = false;
  m.redraw();
  stateFetchPromise = (async () => {
    try {
      /** @type {any} */ let state = null;
      const recovered = await recoverColdPortState({
        browser,
        isCurrent: () => myEpoch === stateEpoch,
        isHydrated: () => false,
        adoptState: (raw) => {
          if (myEpoch !== stateEpoch) return false;
          state = normalizeColdStateSnapshot(raw);
          return !!state;
        },
        requestTimeoutMs: 4_000,
        overallTimeoutMs: 20_000,
        maxAttempts: 4,
      });
      if (myEpoch !== stateEpoch) {
        stateFetchQueued = true;
        return false;
      }
      if (!recovered || !state) throw new Error('options-state-unavailable');
      currentState = state;
      syncPageVaultTracking(currentState);
      stateLoadFailed = false;
      m.redraw();
      return true;
    } catch (error) {
      if (myEpoch !== stateEpoch) {
        stateFetchQueued = true;
        return false;
      }
      console.warn('[options] state fetch failed', error);
      if (!currentState) {
        stateLoadFailed = true;
        m.redraw();
      }
      return false;
    } finally {
      stateFetchPromise = null;
      m.redraw();
      if (stateFetchQueued) {
        stateFetchQueued = false;
        void fetchState();
      }
    }
  })();
  return stateFetchPromise;
};

// Fold a mutation's reply into the snapshot so the page reflects the
// write without waiting for the next focus refetch.
/**
 * @param {{ type: string } & Record<string, any>} msg
 * @param {any} reply
 */
const foldReply = (msg, reply) => {
  if (!currentState) return;
  // A settings write can commit before its live side effect fails. The reply
  // carries the durable value even when ok:false, so keep the page honest about
  // what will apply on the next boot while the owning section reports the live
  // failure and offers a retry.
  if (!reply?.ok) {
    if ((msg.type === 'settings/update' || msg.type === 'settings/reset') && reply?.settings) {
      currentState = { ...currentState, settings: reply.settings };
    }
    return;
  }
  switch (msg.type) {
    case 'settings/update':
    case 'settings/reset': {
      if (reply.settings) {
        currentState = { ...currentState, settings: reply.settings };
      }
      // why the refetch: state.providers ({current, hasKey, model}) is
      // DERIVED SW-side from providerName/providerModel — folding the
      // settings object alone leaves the provider select and the
      // Ollama-recommendation gate stale until the next focus refetch.
      const touched = msg.type === 'settings/update'
        ? Object.keys(msg.patch ?? {})
        : (msg.keys ?? []);
      if (touched.includes('providerName') || touched.includes('providerModel')) {
        fetchState();
      }
      break;
    }
    case 'permission/set':
      // why the nesting: permission/set replies with the permission
      // sub-shape only; it belongs under session, never at the root.
      if (reply.permission) {
        currentState = {
          ...currentState,
          session: { ...(currentState.session ?? {}), permission: reply.permission },
        };
      }
      break;
    case 'vault/initialize':
    case 'vault/initializeWithPasskey':
    case 'vault/unlock':
    case 'vault/unlockPrf':
    case 'vault/lock':
    case 'vault/enrollPrf':
    case 'vault/disablePrf':
    case 'vault/setRecoveryPassphrase':
      // why refetch instead of fold: locked/prfEnrolled/hasRecovery are vault
      // snapshot facts the replies don't carry — one cheap round-trip
      // beats re-deriving the SW's shape here.
      fetchState();
      break;
    default:
      break;
  }
  m.redraw();
};

/**
 * One-shot sendMessage for typed request/response, with reply folding.
 * @param {{ type: string } & Record<string, any>} msg
 * @returns {Promise<any>}
 */
const send = makeReconciledUiSender({
  send: (msg) => msg.type.startsWith('transfer/') ? callPrivateTransfer(msg) : uiRuntime.send(msg),
  fold: foldReply,
  reconcile: fetchState,
  afterReply: (msg, reply) => msg.type === 'transfer/import' && (reply?.ok || reply?.partial),
});

fetchState();
browser.runtime.onMessage.addListener((/** @type {any} */ message, /** @type {any} */ sender) => {
  if (!isServiceWorkerSender(sender) || message?.type !== 'vault/state') return;
  stateEpoch += 1;
  if (message.locked === true) {
    pageVaultLocked = true;
    pageUnlockedAt = 0;
    pageUnlockEpoch += 1;
  } else if (message.locked === false) {
    pageUnlockEpoch += 1;
  }
  if (message.locked === true && currentState) {
    const s = currentState.settings ?? {};
    currentState = {
      ...currentState,
      vault: {
        ...(currentState.vault ?? {}),
        locked: true,
        unlockedAt: 0,
      },
      profile: null,
      settings: {
        ...(typeof s.dwebEnabled === 'boolean' ? { dwebEnabled: s.dwebEnabled } : {}),
        ...(typeof s.dwebDiscoveryEnabled === 'boolean' ? { dwebDiscoveryEnabled: s.dwebDiscoveryEnabled } : {}),
        ...(typeof s.dwebChoiceMade === 'boolean' ? { dwebChoiceMade: s.dwebChoiceMade } : {}),
        ...(typeof s.firstTabEnabled === 'boolean' ? { firstTabEnabled: s.firstTabEnabled } : {}),
        ...(typeof s.firstTabOffered === 'boolean' ? { firstTabOffered: s.firstTabOffered } : {}),
        ...(Number.isFinite(s.vaultAutoLockMs) ? { vaultAutoLockMs: s.vaultAutoLockMs } : {}),
      },
    };
    m.redraw.sync();
  }
  void fetchState();
});
window.addEventListener('focus', fetchState);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') fetchState();
});

const root = document.getElementById('app');
if (!root) throw new Error('options: #app missing from HTML');

// why: in browser-shell mode the tab title is the page name alone.
if (CHANNEL_DEFAULTS.browserShell) document.title = 'Settings';
const icons = document.getElementById('icons');
if (icons) m.render(icons, iconSprite());

// why ONE shared component for every section (not page(id) per route): the
// nav rail — wordmark, preview badge, section list — doesn't change between
// sections, so mapping each route to its own resolver object made Mithril
// REMOUNT OptionsApp on every section click (replaying the wordmark intro and
// resetting the hand-off phase). Pointing all routes at the SAME `Root` makes
// Mithril DIFF the shell in place; the active section is read from the route.
// NB: every nav id MUST appear here — Mithril's router bounces an unregistered
// route to the default (/providers), which reads as a dead nav item. (That is
// exactly why git-credentials + api-integrations were un-clickable.)
const SECTIONS = ['providers', 'behavior', 'voice', 'skills', 'hooks',
  'memory', 'costs', 'transfer', 'vault', 'api-integrations', 'denylist',
  'learned-sites', 'paced-sites', 'activity'];
const Root = {
  view: () => {
    const rawRoute = m.route.get().replace(/^\//, '');
    const [pathPart, queryPart = ''] = rawRoute.split('?');
    const section = pathPart.split('/')[0] || 'providers';
    const target = queryPart ? new URLSearchParams(queryPart).get('target') : null;
    return m(OptionsApp, {
      state: currentState,
      send,
      section,
      target,
      stateLoadFailed,
      retryState: fetchState,
      getVaultSnapshot,
    });
  },
};
/** @type {Record<string, typeof Root>} */
const routes = {};
for (const id of SECTIONS) routes[`/${id}`] = Root;
// Contributor Metrics is deliberately preview/dev-only until the separate
// store go/no-go. Omitting the route makes a guessed store hash fall back to
// Providers instead of mounting a hidden consent surface.
if (CHANNEL === 'preview' || CHANNEL === 'dev') routes['/contributor-metrics'] = Root;
// Build-time literal: the store artifact has DWEB_ENABLED=false, so this route
// (like the nav entry) is structurally dead code there.
// codeql[js/trivial-conditional]
if (DWEB_ENABLED) routes['/dweb'] = Root;

m.route(root, '/providers', routes);
