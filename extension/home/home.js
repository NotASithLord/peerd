// @ts-check
// peerd — the home page. A standalone full-tab SPA (NOT the options page):
// a left rail switches between the agent Chat and the Library / Discover /
// Network sections. The Chat is an EQUAL live view of the same SW session the
// side panel shows (DESIGN-12): home connects a 'home' port and folds the SAME
// pushes through the SHARED reduceChat, so switching between home and the side
// panel never loses history — they're two projections of one worker session.
// "Pop to the side" hands the chat to the window-global side panel so it
// follows you across tabs while the agent drives the browser.
//
// Opened from the side-panel header (▦) — or the toolbar icon, when the
// frontDoorView setting is 'home' (the default front door is the side panel).
// Settings is a link from the rail (configuration stays distinct from the
// home surface).

import m from '/vendor/mithril/mithril.js';
import browser from '/shared/browser-api.js';
import { makeUiStatePort } from '/shared/cold-port-recovery.js';
import { makeUiRuntimeClient } from '/shared/ui-runtime-client.js';
import {
  createPageVaultTracker, makeReconciledUiSender, putUiEffectFailureNotice, settleUiEffect, redrawForRuntimeMessage,
} from '/shared/ui-effects.js';
import { makeConfirmationAnswer } from '/sidepanel/confirmation-answer.js';
import { APP_FILE_UPLOAD_ENABLED, DWEB_ENABLED } from '/shared/channel-config.js';
import { BROWSER } from '/shared/build-config.js';
import { openOptions } from '/shared/open-options.js';
import { icon } from '/shared/icons.js';
import { wordmark } from '/shared/peerd-logo.js';
import {
  availableView, browserMode, contentFocusStep, hashForRoute, homeView, manageIdFromRoute, networkChoicePage,
  pageRegionLabel, pageTitle, postSetupRoute, restoreView, routeFromHash, setupGateVisible,
  sidePanelOpenForWindow,
} from './home-model.js';
import { NetworkSection } from './network-section.js';
import { ContactsSection } from './contacts-section.js';
import { ActorsSection } from './actors-section.js';
// EvalSection (the Lab) is LAZY-loaded — see loadEvalSection below.
import { INITIAL_STATE, clearPrivateStateOnLock, reduceChat, putSpawnedSession } from '../sidepanel/chat-reducer.js';
import { ChatView } from '../sidepanel/components/chat-view.js';
import { ConfirmModal, NoticeBar, StateRuntimeFailure } from '../sidepanel/components/app.js';
import { ActorIsolationBanner } from '../sidepanel/components/actor-isolation-banner.js';
import { VaultGate } from '../sidepanel/components/vault-gate-lazy.js';
import { ModalDialog } from '/shared/ui/dialog.js';
import { peerNotifications } from '/shared/peer-notifications.js';
import {
  INITIAL_PRESENCE, clearReply, firstTabHintVisible, firstTabOfferVisible, nextPresence,
  presenceAfterPortLoss, presenceIcon, presenceTitle, setupPending, viewBesidePanel,
} from './first-tab.js';
import { FirstTabHint, FirstTabOffer } from './first-tab-prompts.js';

/** @typedef {import('./library-section.js').Send} Send */

// why a typed accessor: the Chrome-only sidePanel namespace isn't on the
// webextension-polyfill `Browser` type (it proxies to chrome.* at runtime, but
// the type omits it). Same pattern as shared/pull-in-peerd.js.
const sidePanelApi = () =>
  /** @type {{ sidePanel?: typeof chrome.sidePanel }} */ (
    /** @type {unknown} */ (browser)
  ).sidePanel;

// Live, SW-fed state (was a one-shot snapshot). Starts at INITIAL_STATE; the
// first 'state' push over the port corrects the vault/session truth.
/** @type {any} */
let currentState = INITIAL_STATE;
let booted = false;          // first state push arrived — until then, show "Loading…"
// activeView persists across refreshes (localStorage) so you land on the tab you
// were on. Dweb views only restore where DWEB_ENABLED; anything unknown → 'chat'.
const VIEW_KEY = 'peerd.home.activeView';
const inBrowser = browserMode(new URLSearchParams(location.search).get('shell'));
// The Lab (eval-section.js) is loaded ON DEMAND. why: it statically imports the
// eval/ dir, which packaging prunes from the store build — a static import at the
// top of home.js would 404 and black-screen the ENTIRE home page (the whole
// module graph fails to load). Importing it only when the Lab view opens keeps
// home always-mountable and degrades the Lab to "unavailable" where eval/ is
// absent (store), while preview (eval/ shipped) loads it normally.
/** @type {any} */
let EvalSection = null;
/** @type {'idle'|'loading'|'ready'|'unavailable'} */
let evalLoadState = 'idle';
const loadEvalSection = () => {
  if (evalLoadState !== 'idle') return;
  evalLoadState = 'loading';
  import('./eval-section.js')
    .then((mod) => { EvalSection = mod.EvalSection; evalLoadState = 'ready'; m.redraw(); })
    .catch(() => { evalLoadState = 'unavailable'; m.redraw(); });
};

// why: established profiles do not need the provider setup and onboarding
// component graph on every Home visit. Load it only after state requires it.
/** @type {any} */
let OnboardingGate = null;
/** @type {any} */
let PeerNetworkStep = null;
let onboardingLoading = false;
let onboardingFailed = false;
// Where setup lands once it ends. The network step sets it.
/** @type {string | null} */
let landingView = null;
const loadOnboarding = () => {
  if ((OnboardingGate && PeerNetworkStep) || onboardingLoading) return;
  onboardingLoading = true;
  onboardingFailed = false;
  import('../sidepanel/components/onboarding-view.js')
    .then((mod) => { OnboardingGate = mod.OnboardingGate; PeerNetworkStep = mod.PeerNetworkStep; })
    .catch(() => { onboardingFailed = true; })
    .finally(() => { onboardingLoading = false; m.redraw(); });
};

// why: address parsing and details belong only to the explicit Discover surface.
/** @type {any} */ let DiscoverSection = null;
let discoverLoading = false, discoverFailed = false;
const loadDiscover = () => {
  if (DiscoverSection || discoverLoading) return;
  discoverLoading = true;
  import('./discover-section.js').then(mod => { DiscoverSection = mod.DiscoverSection; discoverFailed = false; })
    .catch(() => { discoverFailed = true; })
    .finally(() => { discoverLoading = false; m.redraw(); });
};
// A "New app to install" notification carries the app's dwapp_id. Discover
// answers it once: at once when the app is already heard, otherwise with the
// first heard read that starts after the click, success or failure, unless
// the user navigates first. Then it clears this.
/** @type {string | null} */
let discoverOpenKey = null;
/** @param {import('/shared/peer-notifications.js').PeerNotification} n */
const keepDiscoverKey = (n) => { if (n.link === 'discover' && n.key) discoverOpenKey = n.key; };

// why: Keep the catalog and address parser off the chat startup path.
/** @type {typeof import('./library-section.js').LibrarySection | undefined} */
let LibrarySection;
/** @type {typeof import('./start-section.js').StartSection | undefined} */
let StartSection;
let loadingApps = false, appsFailed = false;
const loadApps = async () => {
  if (loadingApps) return;
  loadingApps = true;
  appsFailed = false;
  try {
    if (activeView === 'start') ({ StartSection } = await import('./start-section.js'));
    else ({ LibrarySection } = await import('./library-section.js'));
  } catch { appsFailed = true; }
  finally { loadingApps = false; m.redraw(); }
};
// A `#view` or `#view/tail` fragment is an explicit deep-link (openHome('library')
// → "Open Library"). It wins over the stored view; the rail layout consumes it
// (clears the hash) so a later rail click + refresh isn't dragged back to the
// deep-linked view.
/** @returns {{ view: string, tail: string } | null} */
const routeFromLocation = () => {
  try {
    const { view, tail } = routeFromHash(location.hash);
    const valid = homeView(view, inBrowser, DWEB_ENABLED);
    // why: a view that the shell replaces (chat in the browser shell) has no tail.
    return valid ? { view: valid, tail: valid === view ? tail : '' } : null;
  } catch { return null; }
};
// replaceState (not assigning location.hash) — strips the fragment WITHOUT
// firing another hashchange, so consuming a deep-link doesn't loop.
// why browser-shell mode keeps it: the URL contract keeps the active view as
// the first segment of the fragment so a host shell can identify Discover or
// Library and reuse this tab across reloads or restarts. The tail names the
// page inside the section.
/** @param {{ push?: boolean }} [how] push adds a history entry, so Back returns to the page before */
const syncHash = ({ push = false } = {}) => {
  if (!explicitRoute && inBrowser && location.hash === '#setup') return;
  const next = `${location.pathname}${location.search}${inBrowser ? hashForRoute(activeView, routeTail) : ''}`;
  try {
    if (`${location.pathname}${location.search}${location.hash}` === next) return;
    if (push) history.pushState(null, '', next); else history.replaceState(null, '', next);
  } catch { /* history API unavailable */ }
};
const readRoute = () => {
  const fromHash = routeFromLocation();
  if (fromHash) return { ...fromHash, explicitRoute: true };
  let stored = null;
  try { stored = localStorage.getItem(VIEW_KEY); } catch { /* storage disabled */ }
  return { view: restoreView(stored, inBrowser, DWEB_ENABLED), tail: '', explicitRoute: false };
};
let { view: activeView, tail: routeTail, explicitRoute } = readRoute();
// The Library opens this app for management ('#library/manage/<appId>').
/** @type {string | null} */
let manageId = manageIdFromRoute(activeView, routeTail);
// The name that a section gives its page (an app page), for the tab title.
/** @type {string | null} */
let titleDetail = null;
// What the New tab hands to Discover (a search, a link). Discover clears it.
/** @type {unknown} */
let discoverHandoff = null;
/** @type {'agent' | 'share' | 'remove' | 'contact' | 'import' | null} */
let homeUnlockPromptScope = null;
/** @param {'agent' | 'share' | 'remove' | 'contact' | 'import'} [scope] @param {{ refreshed?: boolean }} [opts] */
const openHomeUnlockPrompt = (scope = 'share', opts = undefined) => {
  homeUnlockPromptScope = scope;
  const currentlyLocked = !currentState.vault?.initialized || currentState.vault.locked === true;
  if (!currentlyLocked) {
    pageVault.onVaultSignal(true);
    currentState = clearPrivateStateOnLock(currentState);
    refreshPresence();
    if (!opts?.refreshed) void reconcileState().catch(() => {});
  }
  m.redraw();
};
syncHash();                   // deep-link consumed at boot (kept in the browser shell); see routeFromLocation
if (!inBrowser && explicitRoute) try { localStorage.setItem(VIEW_KEY, activeView); } catch { /* ignore */ }
/**
 * @param {string} v @param {string} [tail]
 * @param {{ push?: boolean, explicit?: boolean }} [how]
 */
const setView = (v, tail = '', { push = false, explicit = true } = {}) => {
  if (v !== activeView || tail !== routeTail) {
    titleDetail = null;
    homeUnlockPromptScope = null;
  }
  activeView = v;
  routeTail = tail;
  explicitRoute = explicit;
  manageId = manageIdFromRoute(v, tail);
  syncHash({ push });
  showTitle();
  // why: explicit navigation retires the automatic return to chat.
  stashedChatView = null;
  // A notification's app page is a request for this visit to Discover only.
  if (v !== 'discover') discoverOpenKey = null;
  if (!inBrowser) try { localStorage.setItem(VIEW_KEY, v); } catch { /* ignore */ }
};
// SPA navigation keeps the rail mounted, so explicitly land keyboard and AT
// users in the new content instead of leaving focus on a now-stale trigger.
// why the check: a view that placed focus in its content while it rendered
// (Discover opening a notification's app page on its back link) keeps it.
// why it can wait: a section that loads on demand (Discover, the Library) has
// no heading in the first frame. The move stays open until the heading shows.
/** @type {{ before: Element | null } | null} */
let contentFocus = null;
const settleContentFocus = () => {
  if (!contentFocus) return;
  const active = document.activeElement;
  // why skip the first tab prompts: they sit first in the content, and a
  // view change must land in the view, not on a prompt's heading.
  // why skip a dialog: its title is not the page heading.
  const target = [...document.querySelectorAll('.home-content textarea, .home-content h1, .home-content h2')]
    .find((element) => !element.closest('.first-tab-hint, .first-tab-offer, dialog'));
  const step = contentFocusStep({
    placedByPage: !!active && active !== contentFocus.before && active !== document.body && !!active.closest('.home-content'),
    hasTarget: target instanceof HTMLElement,
    loading: !!document.querySelector('.home-content .home-status'),
  });
  if (step === 'wait') return;
  contentFocus = null;
  if (step !== 'focus' || !(target instanceof HTMLElement)) return;
  if (!target.matches('textarea, button, input, select, a[href]')) target.setAttribute('tabindex', '-1');
  target.focus();
};
const focusActiveContent = () => {
  contentFocus = { before: document.activeElement };
  requestAnimationFrame(settleContentFocus);
};
/**
 * A move to another section, or to a page in one ('discover', 'app/<id>').
 * It adds a history entry in the browser shell, so Back returns.
 * @param {string} view @param {string} [tail]
 */
const navigateHome = (view, tail = '') => {
  setView(view, tail, { push: true });
  m.redraw();
  focusActiveContent();
};
// A section moves inside itself: the tail changes, the view stays.
/** @param {string} tail @param {{ replace?: boolean }} [how] */
const onRoute = (tail, { replace = false } = {}) => {
  if (tail === routeTail) return;
  setView(activeView, tail, { push: !replace });
  m.redraw();
};
// Single-homed chat (DESIGN-12, owner 2026-06-18): when a side panel is open it
// OWNS Chat + Chats, and home shows only the tool sections. The SW broadcasts
// this on every surface connect/disconnect.
let sidePanelOpen = false;
/** @type {string | null} */
let stashedChatView = null;  // the chat/chats view we auto-left when the panel opened — restored on close
// Only a panel opened by an "Open ↗" tab card auto-closes when you come back to
// home (glance at the agent's tab, then return). A panel you opened yourself,
// from the toolbar or with "Pop to side", STAYS until you bring the chat back or
// close the sidebar. why a card flag and not a sticky-pop flag: every panel boot
// flaps the surfaces broadcast open, closed, open within a few ms, so a flag
// that resets on close is gone before you ever return.
let panelOpenedByCard = false;
// The recent-chats list column is collapsible (it gets noisy) — persisted.
let chatListCollapsed = (() => { try { return localStorage.getItem('peerd.home.chatsCollapsed') === '1'; } catch { return false; } })();
const toggleChatList = () => {
  chatListCollapsed = !chatListCollapsed;
  try { localStorage.setItem('peerd.home.chatsCollapsed', chatListCollapsed ? '1' : '0'); } catch { /* private mode */ }
  m.redraw();
};

// ---- "Keep peerd as the first tab" (rules: ./first-tab.js) -----------------
// A pinned tab shows only its icon, so Home's icon and title show what peerd
// is doing. why outside Mithril: a hidden tab gets no animation frame, so a
// view hook would not run until the user came back.
let sawSetup = false;        // this document showed the first-run gate
let offerAnswered = false;
let presenceState = INITIAL_PRESENCE;
let shownPresence = INITIAL_PRESENCE.presence;
// One origin, so every open Home tab shares these two keys.
const LOOKED_KEY = 'peerd.home.lookedAt';
const HINT_KEY = 'peerd.home.firstTabHintSeen';
const readHintSeen = () => { try { return localStorage.getItem(HINT_KEY) === '1'; } catch { return false; } };
let hintSeen = readHintSeen();
// why redraw first, then focus the content: the prompt that had focus must
// be gone before focus moves, or focus lands on the prompt's own heading.
const dismissHint = () => {
  hintSeen = true;
  try { localStorage.setItem(HINT_KEY, '1'); } catch { /* private mode */ }
  m.redraw.sync();
  focusActiveContent();
};
// After "Keep it" this tab is pinned. Read it again, so the hint shows here.
const answerOffer = () => {
  offerAnswered = true;
  m.redraw.sync();
  focusActiveContent();
  readHomeTab();
};
// "Keep it" makes this tab the pinned one at the start, so the user sees the
// result here, and the kernel adds a tab only to the other windows.
const pinThisTab = async () => {
  try {
    const tab = await browser.tabs.getCurrent();
    if (typeof tab?.id !== 'number') return;
    await browser.tabs.update(tab.id, { pinned: true });
    await browser.tabs.move(tab.id, { index: 0 });
  } catch { /* the kernel adds a pinned tab instead */ }
};
// why tell the other Home tabs: each window can have its own pinned Home, and
// the user saw the reply once they look at any of them.
const markLooked = () => {
  try { localStorage.setItem(LOOKED_KEY, String(Date.now())); } catch { /* private mode */ }
};
// The tab title: the page name, or what Peerd is doing while it works.
const showTitle = () => {
  const title = presenceTitle(shownPresence, pageTitle(activeView, inBrowser, titleDetail), BROWSER === 'firefox');
  if (document.title !== title) document.title = title;
};
/** @param {import('./first-tab.js').TabPresence} presence */
const showPresence = (presence) => {
  if (presence === shownPresence) return;
  shownPresence = presence;
  showTitle();
  let link = /** @type {HTMLLinkElement | null} */ (document.querySelector('link[rel="icon"]'));
  if (!link) {
    link = document.createElement('link');
    link.rel = 'icon';
    document.head.append(link);
  }
  link.href = presenceIcon(presence);
};
const refreshPresence = () => {
  presenceState = nextPresence(presenceState, {
    streaming: currentState.streaming === true,
    sessionId: currentState.session?.sessionId ?? null,
    hidden: document.hidden,
    panelOpen: sidePanelOpen,
  });
  if (presenceState.looked) markLooked();
  showPresence(presenceState.presence);
};
/** @param {StorageEvent} event */
const onStorage = (event) => {
  if (event.key === LOOKED_KEY) {
    presenceState = clearReply(presenceState);
    showPresence(presenceState.presence);
  } else if (event.key === HINT_KEY) {
    hintSeen = readHintSeen();
    m.redraw();
  }
};

// ---- live port to the SW (home is an equal live surface, DESIGN-12) -------
const pageVault = createPageVaultTracker();
const getVaultSnapshot = () => pageVault.snapshot(currentState);
/** @param {any} msg @returns {boolean} */
const handlePortMessage = (msg) => {
  if (!msg || typeof msg.type !== 'string') return false;
  // Voice is side-panel-only (no mic surface here) — ignore voice/* pushes.
  if (msg.type.startsWith('voice/')) return true;
  if (msg.type === 'vault/state') {
    if (msg.locked === true) {
      pageVault.onVaultSignal(true);
      if (currentState.vault) {
        currentState = clearPrivateStateOnLock(currentState, msg);
        refreshPresence();
        m.redraw();
      }
    } else if (msg.locked === false) {
      pageVault.onVaultSignal(false);
    }
    return true;
  }
  // Surface presence (not chat state, so it bypasses the reducer): when a side
  // panel opens in THIS window, hand Chat + Chats to it and drop to a tool view;
  // when it closes, take chat back to where we were.
  if (msg.type === 'surfaces') {
    lastSurfaceMsg = {
      sidePanelOpen: !!msg.sidePanelOpen,
      sidePanelWindowIds: Array.isArray(msg.sidePanelWindowIds)
        ? msg.sidePanelWindowIds.filter((/** @type {unknown} */ id) => typeof id === 'number' && Number.isInteger(id) && id >= 0)
        : null,
    };
    applySidePanelOpen(sidePanelOpenForWindow(lastSurfaceMsg, homeTab?.windowId, {
      hasWindowLookup: typeof browser.tabs?.getCurrent === 'function',
    }));
    refreshPresence();
    return true;
  }
  // §4e: tag which surface this fold is FOR, so the answering surface doesn't
  // transcript-line its own click (mirrors the side panel).
  const folded = msg.type === 'confirm/resolved' ? { ...msg, confirmSurface: 'home' } : msg;
  const next = reduceChat(currentState, folded);
  if (next === currentState) return msg.type === 'state';
  currentState = next;
  pageVault.sync(currentState);
  if (msg.type === 'state') { booted = true; }
  if (setupPending(currentState, DWEB_ENABLED)) sawSetup = true;
  refreshPresence();
  redrawForRuntimeMessage(m.redraw, msg);
  return true;
};

const resetAfterDisconnect = () => {
  // SW restart — reset to the locked default (don't show stale "unlocked")
  // and reconnect, mirroring the side panel.
  pageVault.onPortLoss();
  currentState = INITIAL_STATE;
  booted = false;
  actorFetchInFlight.clear();
  presenceState = presenceAfterPortLoss(presenceState);
  showPresence(presenceState.presence);
  m.redraw();
};

const uiRuntime = makeUiRuntimeClient({ browser });
const statePort = makeUiStatePort({
  browser,
  name: 'home',
  isHydrated: () => booted || currentState.hydrated,
  onMessage: handlePortMessage,
  onDisconnect: resetAfterDisconnect,
  onStatusChange: () => m.redraw(),
});
const reconcileState = () => statePort.reconcile(() => uiRuntime.send({ type: 'state/get' }));
/** @param {any} _message @param {unknown} cause */
const showEffectFailure = (_message, cause) => {
  currentState = {
    ...currentState,
    notices: putUiEffectFailureNotice(currentState.notices, cause),
  };
  m.redraw();
};
const send = makeReconciledUiSender({
  send: (/** @type {any} */ msg) => uiRuntime.send(msg),
  fold: () => {}, reconcile: reconcileState, afterReply: () => false,
  onEffectFailure: showEffectFailure,
});
/** @param {object} message @param {()=>unknown} [onSuccess] */
const settleSessionEffect = (message, onSuccess = () => {}) => {
  const effect = send(message);
  settleUiEffect(effect);
  void effect.then((reply) => { if (reply?.ok) onSuccess(); }).catch(() => {});
};

// ---- chat-component uiActions (the subset home needs; no voice) -----------
/** @type {Set<string>} */
const actorFetchInFlight = new Set();
/** @param {string} sessionId @param {boolean} [retry] */
const loadActor = (sessionId, retry = false) => {
  if (!sessionId) return;
  const current = currentState.spawned.sessions[sessionId];
  if (current?.messages?.length || (!retry && current?.loadError)) return;
  if (actorFetchInFlight.has(sessionId)) return;
  actorFetchInFlight.add(sessionId);
  send({ type: 'session/get', sessionId }).then((/** @type {any} */ resp) => {
    actorFetchInFlight.delete(sessionId);
    if (resp?.ok && resp.session) {
      currentState = putSpawnedSession(currentState, { ...resp.session, loadError: undefined });
    } else {
      currentState = putSpawnedSession(currentState, {
        sessionId, messages: [], loadError: resp?.error ?? 'Temporarily unavailable. Try again.',
      });
    }
    m.redraw();
  }).catch(() => {
    actorFetchInFlight.delete(sessionId);
    currentState = putSpawnedSession(currentState, {
      sessionId, messages: [], loadError: 'Temporarily unavailable. Try again.',
    });
    m.redraw();
  });
};
const confirmAnswer = makeConfirmationAnswer({
  send,
  reconcile: reconcileState,
  getState: () => currentState,
  setState: (/** @type {import('/sidepanel/chat-reducer.js').ChatState} */ state) => {
    currentState = state;
  },
  redraw: () => m.redraw(),
});
/** @param {string} id */
const dismissNotice = (id) => {
  currentState = { ...currentState, notices: currentState.notices.filter((/** @type {any} */ n) => n.id !== id) };
  m.redraw();
};
// The grant-debugger nudge's one-click enable (mirrors the side panel): turn on
// advanced automation, then clear (or soften) the notice.
/** @param {string} [noticeId] */
const requestDebugger = async (noticeId) => {
  let ok = false;
  try { ok = !!(await send({ type: 'settings/update', patch: { advancedAutomationEnabled: true } }))?.ok; }
  catch (e) { console.warn('[home] advanced-automation enable failed', e); }
  currentState = ok
    ? { ...currentState, notices: currentState.notices.filter((/** @type {any} */ n) => n.action?.kind !== 'grant-debugger') }
    : (noticeId != null
        ? { ...currentState, notices: currentState.notices.map((/** @type {any} */ n) => (n.id === noticeId
            ? { ...n, text: 'Advanced automation stays off. You can turn it on later in Settings → Advanced.', action: null } : n)) }
        : currentState);
  m.redraw();
  return ok;
};
// "Open ↗" on a "peerd opened a tab" card: focus the agent's background tab AND
// open the side panel — BOTH inside this click gesture, the only moment Chrome
// lets us open the panel (DESIGN-12). A card-opened panel follows you to that
// tab and auto-closes when you come back to home (onVisibility). The card itself
// persists (tracks the live tab).
/**
 * @param {number} tabId
 * @param {number} [windowId]
 */
const openAgentTab = (tabId, windowId) => {
  // Panel FIRST — sidePanel.open() must run synchronously in the click gesture,
  // before any other call, or Chrome drops the activation. Open it in THIS window
  // (where the click is); the agent's tab opened in the same window.
  const wid = homeTab?.windowId ?? windowId;
  try {
    const p = sidePanelApi()?.open?.(wid != null ? { windowId: wid } : { tabId });
    if (p?.catch) p.catch((/** @type {unknown} */ e) => console.warn('[home] open panel failed', e));
  } catch (e) { console.warn('[home] open panel threw', e); }
  panelOpenedByCard = true;
  try { browser.tabs.update(tabId, { active: true }); } catch (e) { console.warn('[home] focus tab failed', e); }
  // why no dismiss: the agent-tab card PERSISTS after click — it tracks the live
  // agent tab so you can jump back any time; it clears itself when the tab closes.
};
// Same §4c prefill contract as the side panel: a card action types the user's
// likely next message into the composer and never sends it.
let prefillNonce = 0;
/** @param {string} text */
const prefillComposer = (text) => {
  if (typeof text !== 'string' || !text.trim()) return;
  prefillNonce += 1;
  currentState = { ...currentState, composerPrefill: { text, nonce: prefillNonce } };
  m.redraw();
};
const uiActions = { loadActor, confirmAnswer, dismissNotice, requestDebugger, openAgentTab, prefillComposer };

// Cache this tab's own window id at boot so "Pop to side" can pass a REAL
// windowId synchronously inside the click gesture — sidePanel.open() rejects
// the WINDOW_ID_CURRENT sentinel, and tabs.getCurrent() is async (too late for
// the gesture).
// Re-read when the tab comes back into view: the user may have pinned or
// unpinned it, and the first-tab hint shows only in a pinned tab.
/** @type {import('webextension-polyfill').Tabs.Tab | null} */
let homeTab = null;
/** @type {{ sidePanelOpen: boolean, sidePanelWindowIds: number[] | null } | null} */
let lastSurfaceMsg = null;
const syncHomeSurfaceWindow = () => {
  if (!lastSurfaceMsg) return;
  applySidePanelOpen(sidePanelOpenForWindow(lastSurfaceMsg, homeTab?.windowId, {
    hasWindowLookup: typeof browser.tabs?.getCurrent === 'function',
  }));
  refreshPresence();
};
const readHomeTab = () => {
  try {
    browser.tabs?.getCurrent?.()?.then?.((t) => {
      const pinnedChanged = !!t?.pinned !== !!homeTab?.pinned;
      const windowChanged = t?.windowId !== homeTab?.windowId;
      homeTab = t ?? null;
      if (windowChanged) syncHomeSurfaceWindow();
      if (!pinnedChanged) return;
      // The view picked when the panel took the chat depends on the pin.
      if (sidePanelOpen && stashedChatView) activeView = besidePanel();
      m.redraw();
    });
  } catch { /* no tabs API in this context */ }
};
readHomeTab();
try {
  browser.tabs?.onAttached?.addListener?.((tabId, attachInfo) => {
    if (homeTab && tabId === homeTab.id && typeof attachInfo?.newWindowId === 'number') {
      homeTab = { ...homeTab, windowId: attachInfo.newWindowId };
      syncHomeSurfaceWindow();
    }
  });
} catch { /* no tabs API in this context */ }

// "Pop the chat to the side" - open the window-global side panel so the chat
// follows across tabs (DESIGN-12). sidePanel.open() needs a user gesture, so
// this MUST run synchronously inside the click handler (no await before it).
const popToSide = () => {
  try {
    if (homeTab?.windowId == null) return; // id not resolved yet - no-op beats a reject
    const p = sidePanelApi()?.open?.({ windowId: homeTab.windowId });
    if (p?.catch) p.catch((/** @type {unknown} */ e) => console.warn('[home] sidePanel.open failed', e));
  } catch (e) { console.warn('[home] sidePanel.open threw', e); }
};
// Bring the chat back from the panel into home (the inverse of pop-to-side / the
// "go to tab" card). The panel's own close button does the same.
// why stash 'chat' here: the user asked for the chat, so the close must land on
// Chat even after they navigated meanwhile (setView cleared the stash) or when
// the panel opened while home was already on a tool view (nothing was stashed).
const closeLocalPanelMessage = () => (typeof homeTab?.windowId === 'number' && Number.isInteger(homeTab.windowId) && homeTab.windowId >= 0
  ? { type: 'sidepanel/close', windowId: homeTab.windowId }
  : { type: 'sidepanel/close' });
const bringChatHome = () => { stashedChatView = 'chat'; settleUiEffect(send(closeLocalPanelMessage())); };

// Actor Space spans every session, but its room action still lands on one
// concrete chat. When home owns chat, navigate there; when the side panel owns
// it, switching the shared session is enough; the visible panel updates live.
/** @param {string} sessionId */
const openActorSession = (sessionId) => settleSessionEffect(
  { type: 'session/switch', sessionId },
  () => {
    if (!sidePanelOpen) setView('chat');
    m.redraw();
    if (!sidePanelOpen) focusActiveContent();
  },
);

// Auto-close a CARD-opened side panel when the user RETURNS to the home tab (a
// hidden to visible transition): "watch the agent on its tab" closes when you
// come back and chat renders here again. A panel you opened yourself (toolbar,
// "Pop to side") STAYS until you bring it back or close the sidebar. The card
// flag is spent on that first return either way. (Auto-OPENING the panel when
// the agent creates a tab is impossible: Chrome only opens the panel during a
// user gesture.)
let homeWasHidden = (typeof document !== 'undefined' && document.hidden);
const onVisibility = () => {
  const hidden = document.hidden;
  if (homeWasHidden && !hidden) {
    if (!inBrowser && sidePanelOpen && panelOpenedByCard) settleUiEffect(send(closeLocalPanelMessage()));
    panelOpenedByCard = false;
    readHomeTab();
    markLooked();
  }
  homeWasHidden = hidden;
  refreshPresence();
};

const besidePanel = () => viewBesidePanel({
  pinned: homeTab?.pinned, discover: DWEB_ENABLED && currentState.settings?.dwebEnabled === true,
});

// Apply the SW's side-panel-open signal — chat is SINGLE-HOMED: when the panel is
// open it owns Chat + Chats, so home drops to a tool view (stashing where we were
// so closing the panel brings us back). No-op if nothing changed.
/** @param {boolean} open */
function applySidePanelOpen(open) {
  if (open === sidePanelOpen) return;
  sidePanelOpen = open;
  if (open) {
    // Chat in the side panel + instance-wide Actors on the full tab is the
    // complementary two-level view: local work beside the page, global runtime
    // topology on home. A pinned Home tab shows the apps instead.
    if (activeView === 'chat') { stashedChatView = activeView; activeView = besidePanel(); }
  } else if (stashedChatView) { activeView = stashedChatView; stashedChatView = null; }
  m.redraw();
}

// The pre-boot "Loading…" placeholder. Setup + unlock are NOT a redirect to the
// panel anymore — home is the SPA's primary surface, so it hosts the VaultGate
// itself (below); this is only the brief wait for the first state push.
/**
 * @param {string | null} heading
 * @param {string} copy
 */
const gate = (heading, copy) => m('.options-gate', m('.options-gate-card', [
  wordmark({ clipId: 'peerd-wm-home-gate', class: 'home-wordmark home-wordmark--gate' }),
  heading ? m('h2', heading) : null,
  m('p.home-status', { role: 'status' }, copy),
]));

// The rail's nav items. Chat is present only when home OWNS the chat; Actors is
// permanent because its scope is the whole instance, not the selected session.
// (no side panel open — single-homed). Discover/Network/Contacts are dweb-only
// (absent on the store build and when the user switches dweb off).
/** @param {boolean} showDweb */
const navItems = (showDweb) => [
  // "Chats" is the top-level rail item; the chat page itself carries the
  // recent-chats list + "New chat" column (ChatListPanel, ChatGPT-style).
  ...(sidePanelOpen ? [] : [{ id: 'chat', label: 'Chats', group: 'agent' }]),
  { id: 'actors', label: 'Actors', group: 'agent' },
  { id: 'library', label: 'Library', group: 'create' },
  { id: 'eval', label: 'Lab', group: 'create' },
  ...(DWEB_ENABLED ? [{ id: 'discover', label: 'Discover', group: 'network' }] : []),
  ...(showDweb ? [
    { id: 'contacts', label: 'Contacts', group: 'network' },
    { id: 'network', label: 'Network', group: 'network' },
  ] : []),
];

const NAV_GROUPS = Object.freeze([
  { id: 'agent', label: 'Agent' },
  { id: 'create', label: 'Create' },
  { id: 'network', label: 'Network' },
]);

/** @param {ReturnType<typeof navItems>} items */
const groupedNavItems = (items) => NAV_GROUPS
  .map((group) => ({ ...group, items: items.filter((item) => item.group === group.id) }))
  .filter((group) => group.items.length > 0);

let reportedActorCount = 0;
/** @type {Set<(count: number) => void>} */
const actorCountListeners = new Set();

/** @param {number} value */
const reportActorCount = (value) => {
  const next = Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
  if (next === reportedActorCount) return;
  reportedActorCount = next;
  for (const listener of actorCountListeners) listener(next);
};

// The Actors destination doubles as a quiet instance activity lamp. This
// intentionally polls slower than the open monitor: it is a navigation hint,
// not a second live console. While the monitor is open, its fresher snapshot
// feeds this badge so the rail and empty state can never contradict each other.
const ActorsNavCount = () => {
  let count = reportedActorCount;
  let inFlight = false;
  let active = true;
  /** @type {ReturnType<typeof setInterval>|null} */
  let timer = null;
  /** @param {number} next */
  const updateCount = (next) => {
    if (!active || next === count) return;
    count = next;
    m.redraw();
  };
  const load = async () => {
    if (inFlight || document.hidden || activeView === 'actors'
        || !currentState.vault?.initialized || currentState.vault.locked) return;
    inFlight = true;
    try {
      const result = await send({ type: 'actors/count' });
      if (!active || !result?.ok) return;
      reportActorCount(result.activeActors);
    } catch { /* the destination remains useful without its optional count */ }
    finally { inFlight = false; }
  };
  return {
    oninit: () => {
      actorCountListeners.add(updateCount);
      void load();
    },
    oncreate: () => { timer = setInterval(() => { void load(); }, 4_000); },
    onremove: () => {
      active = false;
      if (timer) clearInterval(timer);
      actorCountListeners.delete(updateCount);
    },
    view: () => count > 0
      ? m.fragment({}, [
          m('span.home-nav-count', { 'aria-hidden': 'true' }, String(count)),
          m('span.sr-only', `${count} active actors`),
        ])
      : null,
  };
};

// The chat switcher — Chats live INSIDE the chat page (owner 2026-06-18): the
// current chat's title + a dropdown of all chats and "+ New chat". Switching is
// session/switch; new is session/reset. The composer draft is preserved per-chat
// (input-bar), so a half-typed message survives a switch or a click-away.
/** @param {number} [ms] */
const fmtAgo = (ms) => {
  if (typeof ms !== 'number' || !ms) return '';
  const min = Math.round((Date.now() - ms) / 60000);
  if (min < 1) return 'now';
  if (min < 60) return `${min}m`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr}h`;
  const day = Math.round(hr / 24);
  if (day < 30) return `${day}d`;
  try { return new Date(ms).toLocaleDateString(); } catch { return ''; }
};

// The recent-chats list column (ChatGPT-style): "+ New chat" + every chat,
// newest-active first. Lives to the LEFT of the chat, off the rail. Selecting a
// chat switches the SW session; "New chat" resets to a fresh one. Refreshed on
// state changes so a freshly-titled chat (the agent titles it) updates.
const ChatListPanel = () => {
  /** @type {any[] | null} */
  let sessions = null;
  let error = '';
  /** @type {string|null} */
  let sessionStamp = null;
  let queued = false;
  const loadVisible = () => { if (!document.hidden) load(); };
  /** @type {string | null} */
  let deletingId = null;   // the row currently playing its delete animation
  const load = () => {
    if (!currentState.vault?.initialized || currentState.vault.locked) {
      sessions = null;
      error = '';
      m.redraw();
      return;
    }
    send({ type: 'session/list' })
    .then((/** @type {any} */ r) => {
      if (r?.ok) {
        sessions = r.sessions ?? [];
        error = '';
      } else error = r?.error ?? 'Temporarily unavailable. Try again.';
      m.redraw();
    }).catch(() => {
      error = 'Temporarily unavailable. Try again.';
      m.redraw();
    });
  };
  // Animate the row out, THEN archive it (a deleted chat leaves the list). If it
  // was the current chat, drop into a fresh one so the view isn't left on a
  // now-deleted session.
  /**
   * @param {string} sessionId
   * @param {boolean} isCurrent
   */
  const deleteChat = (sessionId, isCurrent) => {
    if (deletingId) return;
    deletingId = sessionId;
    m.redraw();
    setTimeout(async () => {
      try {
        const archive = send({ type: 'session/archive', sessionId });
        settleUiEffect(archive);
        if (!(await archive)?.ok) return;
        if (isCurrent) {
          const reset = send({ type: 'session/reset' });
          settleUiEffect(reset);
          if (!(await reset)?.ok) return;
        }
      } catch (e) { console.warn('[home] delete chat failed', e); }
      finally {
        deletingId = null;
        load();
      }
    }, 340);   // ≈ the reverse-type backspace (190ms) + row collapse (130ms)
  };
  return {
    oninit: load,
    oncreate() {
      document.addEventListener('visibilitychange', loadVisible);
      window.addEventListener('focus', load);
    },
    onremove() {
      document.removeEventListener('visibilitychange', loadVisible);
      window.removeEventListener('focus', load);
    },
    /** @param {{ attrs: { state: any } }} vnode */
    view: ({ attrs: { state } }) => {
      const vaultLocked = !state.vault?.initialized || state.vault.locked === true;
      if (vaultLocked) {
        sessions = null;
        error = '';
        sessionStamp = null;
        return m('.chat-list', [
          m('.chat-list-head', [
            m('span.chat-list-head-title', 'Chats'),
            m('button.chat-list-toggle', { title: 'Hide chats', 'aria-label': 'Hide chats', onclick: toggleChatList }, '«'),
          ]),
          m('.chat-list-items', m('.chat-list-empty.muted', 'Unlock Peerd to view past chats.')),
        ]);
      }
      if (sessions === null && !error) queueMicrotask(load);
      const cur = state.session?.sessionId;
      const nextStamp = `${cur ?? ''}:${state.session?.title ?? ''}:${state.session?.messages?.length ?? 0}`;
      if (sessionStamp === null) sessionStamp = nextStamp;
      else if (sessions !== null && sessionStamp !== nextStamp && !queued) {
        sessionStamp = nextStamp;
        queued = true;
        queueMicrotask(() => { queued = false; load(); });
      }
      const visible = (sessions ?? []).filter((/** @type {any} */ s) => !s.archived)
        .sort((/** @type {any} */ a, /** @type {any} */ b) => (b.lastMessageAt ?? b.createdAt ?? 0) - (a.lastMessageAt ?? a.createdAt ?? 0));
      return m('.chat-list', [
        m('.chat-list-head', [
          m('span.chat-list-head-title', 'Chats'),
          m('button.chat-list-toggle', { title: 'Hide chats', 'aria-label': 'Hide chats', onclick: toggleChatList }, '«'),
        ]),
        m('button.chat-list-new', {
          onclick: () => settleSessionEffect({ type: 'session/reset' }, load),
        }, '＋ New chat'),
        m('.chat-list-items', error
          ? m('button.chat-list-empty.muted', { type: 'button', onclick: load }, error)
          : sessions === null
            ? m('.chat-list-empty.muted', 'Loading…')
            : visible.length
          ? visible.map((/** @type {any} */ s) => {
              const title = (s.title && s.title.trim()) || 'New chat';
              // why two sibling buttons (the side panel's SessionRow shape): a
              // role=button div never opened on Enter or Space, and a delete
              // button nested inside it was an invisible Tab stop that folded
              // "Delete chat" into the row's accessible name.
              return m('.chat-list-item', {
                key: s.sessionId,
                class: [s.sessionId === cur ? 'is-active' : '', deletingId === s.sessionId ? 'is-deleting' : ''].filter(Boolean).join(' '),
              }, [
                m('button.chat-list-item-main', {
                  'aria-current': s.sessionId === cur ? 'true' : undefined,
                  onclick: () => {
                    if (deletingId || s.sessionId === cur) return;
                    settleSessionEffect({ type: 'session/switch', sessionId: s.sessionId }, load);
                  },
                }, [
                  m('span.chat-list-item-title', title),
                  m('span.chat-list-item-meta', fmtAgo(s.lastMessageAt ?? s.createdAt)),
                ]),
                // Hover affordance: a 3-dot that turns into a red trash; click deletes.
                m('button.chat-item-del', {
                  title: 'Delete chat', 'aria-label': `Delete chat “${title}”`,
                  onclick: () => deleteChat(s.sessionId, s.sessionId === cur),
                }),
              ]);
            })
            : m('.chat-list-empty.muted', 'No chats yet.')),
      ]);
    },
  };
};

// peerd notifications bell (rail): unseen count + a dropdown of new peers / apps,
// each linking to Network / Discover. Subscribes to the shared feed so a live
// event redraws the badge wherever you are.
const NotificationsBell = () => {
  let open = false;
  /** @type {(() => void) | null} */
  let offSub = null;
  /** @type {((e: MouseEvent) => void) | null} */
  let onDoc = null;
  return {
    oncreate() {
      offSub = peerNotifications.subscribe(() => m.redraw());
      onDoc = (e) => { if (open && !(/** @type {Element} */ (e.target)).closest('.notif')) { open = false; m.redraw(); } };
      document.addEventListener('mousedown', onDoc);
    },
    onremove() { offSub?.(); if (onDoc) document.removeEventListener('mousedown', onDoc); },
    view() {
      const items = peerNotifications.list();
      const unseen = peerNotifications.unseen();
      return m('.notif', {
        // why Escape + focusout: the menu is a disclosure, so it closes the way
        // every other peerd popup does (Escape, focus leaving it), not only on
        // an outside mousedown. A null relatedTarget is a click on the menu's
        // own padding (or a window blur), which stays with that mousedown rule.
        onkeydown: (/** @type {KeyboardEvent} */ e) => {
          if (e.key !== 'Escape' || !open) return;
          e.preventDefault();
          open = false;
          /** @type {HTMLElement | null} */ ((/** @type {Element} */ (e.currentTarget)).querySelector('.notif-bell'))?.focus();
        },
        onfocusout: (/** @type {FocusEvent} */ e) => {
          if (open && e.relatedTarget instanceof Node && !(/** @type {Element} */ (e.currentTarget)).contains(e.relatedTarget)) open = false;
        },
      }, [
        m('button.home-nav-item.notif-bell', {
          'aria-expanded': String(open),
          onclick: () => { open = !open; if (open) peerNotifications.markAllSeen(); },
        }, [
          m('span.home-action-icon', { 'aria-hidden': 'true' }, icon('bell', 16)),
          m('span.home-action-label', 'Notifications'),
          unseen ? m('span.notif-badge', String(unseen > 9 ? '9+' : unseen)) : null,
        ]),
        open ? m('.notif-menu', items.length
          ? items.map((n) => m('button.notif-item', {
              key: n.id,
              onclick: () => { open = false; keepDiscoverKey(n); navigateHome(n.link); },
            }, [m('.notif-item-title', n.title), m('.notif-item-body', n.body)]))
          : m('.notif-empty.muted', 'Nothing yet. New peers and apps show up here.')) : null,
      ]);
    },
  };
};

// The newest notification, surfaced as a banner in the chat — "in the chat" per
// the owner ask. View navigates to Network / Discover; × clears it.
/** @param {import('/shared/peer-notifications.js').PeerNotification} n */
const notifBanner = (n) => m('.notif-banner', [
  m('span.notif-banner-text', [m('strong', n.title), n.body ? ` — ${n.body}` : '']),
  m('button.home-popout', {
    onclick: () => { keepDiscoverKey(n); setView(n.link); peerNotifications.dismiss(n.id); },
  }, n.link === 'discover' ? 'View in Discover' : 'View network'),
  m('button.notif-banner-x', { 'aria-label': 'Dismiss', onclick: () => peerNotifications.dismiss(n.id) }, '×'),
]);

const openSetup = async () => {
  // why: keep Library / Manage / Discover tabs undisturbed by opening setup in
  // its own entry tab; from Start, enter setup directly in this tab.
  if (manageId || activeView !== 'start') {
    const prefix = `${location.origin}${location.pathname}`;
    const url = `${prefix}${location.search}#setup`;
    try {
      const tabs = (await browser.tabs?.query?.({})) ?? [];
      const existing = tabs.find((t) => typeof t.url === 'string' && t.url.startsWith(prefix) && t.url.endsWith('#setup'));
      if (existing?.id != null) {
        await browser.tabs.update(existing.id, { active: true });
        if (existing.windowId != null) await browser.windows?.update?.(existing.windowId, { focused: true });
        return;
      }
      await browser.tabs?.create?.({ url });
    } catch { /* ignore */ }
    return;
  }
  explicitRoute = false;
  try {
    const next = `${location.pathname}${location.search}#setup`;
    if (`${location.pathname}${location.search}${location.hash}` !== next) history.pushState(null, '', next);
  } catch { /* history API unavailable */ }
  m.redraw();
};

/** @param {boolean} showDweb @param {boolean} holdNudges a first tab prompt shows */
const content = (showDweb, holdNudges) => {
  // Defensive: if a panel opened while the chat view was somehow still active, say
  // where the chat went rather than render a second live chat (single-homed).
  if (activeView === 'chat' && sidePanelOpen) {
    return m('.home-chat', m('.peerd-net-empty', { style: 'margin:48px 16px;' },
      'Chat is open in the side panel. Close the panel to bring it back here.'));
  }
  if (activeView === 'chat') {
    const vaultLocked = !currentState.vault?.initialized || currentState.vault.locked === true;
    // ChatGPT-style: a recent-chats column on the left, the live chat on the
    // right. Collapsible — when hidden it's a thin strip with new-chat + expand.
    return m('.home-chat-layout', [
      chatListCollapsed
        ? m('.chat-list.is-collapsed', [
            m('button.chat-list-toggle', { title: 'Show chats', 'aria-label': 'Show chats', onclick: toggleChatList }, '»'),
            !vaultLocked ? m('button.chat-list-toggle', {
              title: 'New chat', 'aria-label': 'New chat',
              onclick: () => settleSessionEffect({ type: 'session/reset' }),
            }, '＋') : null,
          ])
        : m(ChatListPanel, { state: currentState }),
      m('.home-chat', [
        m('.home-chat-bar', [
          m('span.home-chat-title', vaultLocked ? 'New chat' : ((currentState.session?.title && currentState.session.title.trim()) || 'New chat')),
          m('.spacer', { style: 'flex:1;' }),
          sidePanelApi() ? m('button.home-popout.home-popout--pop', {
            title: 'Open this chat in the side panel — it follows you to the tab the agent opens',
            onclick: popToSide,
          }, 'Pop to side ⇥') : null,
        ]),
        // Newest peerd notification, surfaced in the chat.
        peerNotifications.list()[0] ? notifBanner(peerNotifications.list()[0]) : null,
        m(ChatView, { state: currentState, send, voiceManager: undefined, uiActions, surface: 'home', holdNudges, getVaultSnapshot }),
      ]),
    ]);
  }
  if (activeView === 'actors') {
    if (!currentState.vault?.initialized || currentState.vault.locked) {
      return m('.options-gate', m(VaultGate, { state: currentState, send, promptScope: 'agent' }));
    }
    return m(ActorsSection, {
      send,
      onActiveActorCount: reportActorCount,
      onOpenSession: openActorSession,
      currentSessionId: currentState.session?.sessionId,
      chatOwnedBySidePanel: sidePanelOpen,
    });
  }
  if (activeView === 'start' || activeView === 'library') {
    const onDiscover = DWEB_ENABLED ? () => navigateHome('discover') : undefined;
    if (activeView === 'start' && StartSection) {
      return m(StartSection, {
        send, onDiscover, onNavigate: navigateHome, dwebBuild: DWEB_ENABLED, networkOn: !!showDweb,
        onDiscoverHandoff: (/** @type {unknown} */ handoff) => { discoverHandoff = handoff; navigateHome('discover'); },
      }, wordmark({ clipId: 'peerd-wm-home-start', class: 'home-wordmark home-wordmark--start' }));
    }
    if (activeView === 'library' && LibrarySection) return m(LibrarySection, {
      send, dweb: showDweb, upload: APP_FILE_UPLOAD_ENABLED, onDiscover, refreshState: reconcileState,
      vaultLocked: !currentState.vault?.initialized || currentState.vault.locked === true,
      onRequireUnlock: (/** @type {'agent' | 'share' | 'remove' | 'contact' | 'import'} */ scope = 'share', /** @type {{ refreshed?: boolean }} */ opts) => openHomeUnlockPrompt(scope, opts),
      // why a history entry: Back returns from the app page to the Library.
      onDetails: (/** @type {string} */ dwappId) => navigateHome('discover', `app/${encodeURIComponent(dwappId)}`),
      manageId,
      onManageShown: (/** @type {string} */ shownId) => { if (manageId && (!shownId || manageId === shownId)) setView('library'); },
    });
    if (appsFailed) return m('button.secondary', { onclick: loadApps }, 'Try again');
    void loadApps();
    return m('p.home-status', { role: 'status' }, 'Loading apps…');
  }
  if (activeView === 'eval') {
    if (!currentState.vault?.initialized || currentState.vault.locked) {
      return m('.options-gate', m(VaultGate, { state: currentState, send, promptScope: 'agent' }));
    }
    loadEvalSection();
    if (evalLoadState === 'ready' && EvalSection) return m(EvalSection, { send });
    return m('p.home-status', { role: 'status' },
      evalLoadState === 'unavailable' ? 'The Lab is not available in this build.' : 'Loading the Lab…');
  }
  if (activeView === 'discover' && DWEB_ENABLED) {
    // The C-09 rule: with the peer network off, only the Discover root shows
    // the network choice page. App and maker pages still open
    // so users can see app details from the Library offline.
    if (networkChoicePage({ browser: inBrowser, view: activeView, tail: routeTail, dwebBuild: DWEB_ENABLED, dwebEnabled: !!showDweb })) {
      if (PeerNetworkStep) return m(PeerNetworkStep, {
        send, reconcileState, page: true,
        onChosen: (/** @type {boolean} */ enabled) => navigateHome(enabled ? 'discover' : 'start'),
      });
      if (!onboardingFailed) loadOnboarding();
      return onboardingFailed
        ? m('button.secondary', { onclick: loadOnboarding }, 'Try again')
        : m('p.home-status', { role: 'status' }, 'Loading…');
    }
    if (!discoverFailed) loadDiscover();
    if (!DiscoverSection) return discoverFailed
      ? m('button.secondary', { onclick: loadDiscover }, 'Try again')
      : m('p.home-status', { role: 'status' }, 'Loading Discover…');
    return m(DiscoverSection, {
      send, enabled: !!showDweb, reconcileState, openKey: discoverOpenKey,
      vaultLocked: !currentState.vault?.initialized || currentState.vault.locked === true,
      onRequireUnlock: (/** @type {'agent' | 'share' | 'remove' | 'contact' | 'import'} */ scope = 'contact', /** @type {{ refreshed?: boolean }} */ opts) => openHomeUnlockPrompt(scope, opts),
      onOpenKey: () => { discoverOpenKey = null; }, onLibrary: () => navigateHome('library'),
      route: routeTail, onRoute,
      handoff: discoverHandoff, onHandoff: () => { discoverHandoff = null; },
      onTitle: (/** @type {string | null} */ text) => {
        const next = text || null;
        if (next === titleDetail) return;
        titleDetail = next;
        showTitle();
      },
      onManage: (/** @type {string} */ appId) => navigateHome('library', `manage/${encodeURIComponent(appId)}`),
    });
  }
  if (activeView === 'contacts' && showDweb) return m(ContactsSection, {
    send,
    vaultLocked: !currentState.vault?.initialized || currentState.vault.locked === true,
    onRequireUnlock: (/** @type {'agent' | 'share'} */ scope = 'agent') => openHomeUnlockPrompt(scope),
  });
  if (activeView === 'network' && showDweb) return m(NetworkSection, { send });
  return null;
};

const HomeApp = {
  onupdate: settleContentFocus,
  view() {
    if (!booted && statePort.failed) return m('.options-gate', m('.options-gate-card',
      m(StateRuntimeFailure, { retry: statePort.retry, lead: wordmark({ clipId: 'peerd-wm-home-retry', class: 'home-wordmark home-wordmark--gate' }) })));
    if (!booted) return gate(null, 'Loading…');
    const vaultLocked = !currentState.vault?.initialized || currentState.vault.locked === true;
    if (!vaultLocked && currentState.hydrated !== false && homeUnlockPromptScope !== null) {
      homeUnlockPromptScope = null;
    }

    // Onboarding runs only once the vault is unlocked and only on its own
    // entry tab; never replace explicit public pages (Start, Library,
    // Discover, #library/manage/<id>) or discard their route tail.
    const pendingSetup = setupPending(currentState, DWEB_ENABLED);
    if (setupGateVisible({ vaultLocked, pending: pendingSetup, view: activeView, explicitRoute })) {
      if (OnboardingGate) return m('.options-gate', m(OnboardingGate, {
        state: currentState, send, reconcileState,
        // The first page after setup in the browser shell: Discover when the
        // user joined the peer network, the New tab when not.
        onNetworkChoice: (/** @type {boolean} */ enabled) => {
          if (inBrowser) landingView = enabled && DWEB_ENABLED ? 'discover' : 'start';
        },
      }));
      if (!onboardingFailed) loadOnboarding();
      return m('.options-gate', onboardingFailed
        ? m('button.secondary', { onclick: loadOnboarding }, 'Try again')
        : m('p.home-status', { role: 'status' }, 'Loading setup…'));
    }
    if (!pendingSetup && landingView) {
      const next = postSetupRoute({ landingView, view: activeView, tail: routeTail, explicitRoute });
      landingView = null;
      if (next) {
        setView(next.view, next.tail);
        focusActiveContent();
      }
    }

    const showDweb = DWEB_ENABLED && currentState.settings?.dwebEnabled;
    const hintShown = firstTabHintVisible({ pinned: homeTab?.pinned, seen: hintSeen, inBrowser });
    const offerShown = firstTabOfferVisible({ sawSetup, answered: offerAnswered, settings: currentState.settings, inBrowser });
    const items = navItems(showDweb);
    const shownView = availableView(activeView, inBrowser, items);
    if (shownView !== activeView) {
      activeView = shownView; routeTail = ''; manageId = null; titleDetail = null;
      syncHash();
      showTitle();
    }
    const rail = inBrowser ? null : m('nav.home-rail', [
      m('.home-rail-mark', wordmark({ clipId: 'peerd-wm-home-rail', class: 'home-wordmark' })),
      m('.home-nav', groupedNavItems(items).map((group) =>
        m('.home-nav-group', {
          key: group.id,
          role: 'group',
          'data-nav-group': group.id,
          'aria-labelledby': `home-nav-group-${group.id}`,
        }, [
          m('span.home-nav-group-label', { id: `home-nav-group-${group.id}` }, group.label),
          m('.home-nav-group-items', group.items.map((it) =>
            m('button.home-nav-item', {
              key: it.id,
              class: it.id === activeView ? 'is-active' : '',
              'data-home-view': it.id,
              'aria-current': it.id === activeView ? 'page' : undefined,
              onclick: () => { navigateHome(it.id); },
            }, [
              m('span.home-nav-label', it.label),
              it.id === 'actors' ? m(ActorsNavCount) : null,
            ]))),
        ]))),
      m('.spacer', { style: 'flex:1;' }),
      // peerd notifications — new peers / apps on the dweb (preview only).
      showDweb ? m(NotificationsBell) : null,
      // Manual lock when unlocked (locks agent/secrets without blanking
      // Discover, Library, New tab, or app tabs).
      !vaultLocked ? m('button.home-nav-item.home-rail-action.home-rail-lock', {
        'aria-label': 'Lock',
        onclick: () => settleUiEffect(send({ type: 'vault/lock' })),
      }, [
        m('span.home-action-icon', { 'aria-hidden': 'true' }, icon('lock', 16)),
        m('span.home-action-label', 'Lock'),
      ]) : null,
      m('button.home-nav-item.home-rail-action.home-rail-settings', {
        'aria-label': 'Settings', onclick: () => openOptions(),
      }, [
        m('span.home-action-icon', { 'aria-hidden': 'true' }, icon('set', 16)),
        m('span.home-action-label', 'Settings'),
      ]),
    ]);

    return [
      m('.home-shell', { class: inBrowser ? 'home-shell--browser' : '' }, [
        rail,
        m('main.home-content', { class: `home-content--${activeView}`, 'aria-label': pageRegionLabel(activeView, inBrowser) }, [
          hintShown ? m(FirstTabHint, { onDismiss: dismissHint }) : null,
          offerShown ? m(FirstTabOffer, { send, onAnswered: answerOffer, beforeKeep: pinThisTab }) : null,
          // System notices (/init progress, the grant-debugger nudge) — the SW
          // broadcasts these to every surface (DESIGN-12), so home must render
          // them too, not just the side panel's App.
          !vaultLocked && currentState.notices?.length
            ? m(NoticeBar, { notices: currentState.notices, uiActions })
            : null,
          !vaultLocked ? m(ActorIsolationBanner, { capability: currentState.capabilities?.actorExecution, send }) : null,
          !vaultLocked && pendingSetup
            ? m('.home-panel-bar.home-setup-banner', { role: 'region', 'aria-label': 'Finish setup' }, [
                m('span', 'Finish setting up Peerd.'),
                m('button.home-popout', {
                  type: 'button',
                  'data-home-action': 'finish-setup',
                  onclick: openSetup,
                }, 'Finish setup'),
              ])
            : null,
          // Chat is single-homed: when the side panel owns it, home shows tools
          // only — so give an obvious way to bring chat back (the inverse of
          // "Pop to side", since that button rode away with the chat). Closing
          // the sidebar yourself does the same.
          sidePanelOpen && !inBrowser
            ? m('.home-panel-bar', [
                m('span', 'Chat is in the side panel.'),
                m('button.home-popout', { onclick: bringChatHome }, 'Bring it here ⇤'),
              ])
            : null,
          // why hold the nudges: one first-run card at a time.
          content(showDweb, hintShown || offerShown),
        ]),
      ]),
      // The agent's permission prompt — broadcast to every open surface
      // (DESIGN-12); render it here so it's answerable from home too.
      !vaultLocked && currentState.pendingConfirm
        ? m(ConfirmModal, { prompt: currentState.pendingConfirm, uiActions })
        : null,
      vaultLocked && homeUnlockPromptScope ? m(ModalDialog, {
        class: 'vault-prompt-backdrop',
        'aria-label': homeUnlockPromptScope === 'share'
          ? (currentState.vault?.initialized ? 'Unlock to share' : 'Set up your vault')
          : homeUnlockPromptScope === 'remove'
            ? (currentState.vault?.initialized ? 'Unlock to remove' : 'Set up your vault')
            : homeUnlockPromptScope === 'contact'
              ? (currentState.vault?.initialized ? 'Unlock to save' : 'Set up your vault')
              : homeUnlockPromptScope === 'import'
                ? (currentState.vault?.initialized ? 'Unlock to import' : 'Set up your vault')
                : (currentState.vault?.initialized ? 'Unlock your agent' : 'Set up your agent'),
        onclose: () => { homeUnlockPromptScope = null; },
        fallbackFocus: focusActiveContent,
      }, m('.vault-prompt-card', [
        m(VaultGate, {
          state: currentState,
          send,
          promptScope: homeUnlockPromptScope,
          onUnlocked: () => { homeUnlockPromptScope = null; m.redraw(); },
        }),
        m('.vault-prompt-actions', m('button.secondary', {
          type: 'button',
          onclick: () => { homeUnlockPromptScope = null; },
        }, 'Cancel')),
      ])) : null,
    ];
  },
};

// A deep-link to an ALREADY-open home tab (openHome('library') focusing this
// tab, or a direct fragment update) changes only the fragment, with no
// reload, and Back and Forward move between the pages of a section. Both
// events read the view AND the tail through the one parser. The rail layout
// then clears the fragment, so it stays a one-shot jump.
const onLocationChange = () => {
  if (location.hash === '#setup') {
    explicitRoute = false;
    m.redraw();
    return;
  }
  const route = routeFromLocation();
  if (!route) { syncHash(); return; }
  if (route.view === activeView && route.tail === routeTail) { explicitRoute = true; syncHash(); m.redraw(); return; }
  // why only for another section: Discover places focus for its own pages.
  const moved = route.view !== activeView;
  setView(route.view, route.tail);
  m.redraw();
  if (moved) focusActiveContent();
};
let started = false;
export const startHome = () => {
  if (started) return () => {};
  if (document.documentElement.dataset.peerdBootStage === 'failed') return () => {};
  const root = document.getElementById('app');
  if (!root) throw new Error('home: #app missing from HTML');
  started = true;
  statePort.start();
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('hashchange', onLocationChange);
  window.addEventListener('popstate', onLocationChange);
  showTitle();
  window.addEventListener('storage', onStorage);
  m.mount(root, HomeApp);
  return () => {
    if (!started) return;
    started = false;
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('hashchange', onLocationChange);
    window.removeEventListener('popstate', onLocationChange);
    window.removeEventListener('storage', onStorage);
    m.mount(root, null);
  };
};
