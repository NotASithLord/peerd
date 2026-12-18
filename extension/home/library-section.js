// @ts-check
// The Library — the home page's "front door" to the Apps the agent (or
// the user) has built. Apps persist by default (IDB catalog + OPFS
// files), so this is the human surface for seeing, opening, favoriting,
// renaming, exporting, and deleting them. The agent reaches the same
// catalog through its app_* tools.
//
// Built to stay light under default persistence: it fetches CATALOG
// METADATA only (never OPFS file bodies), and all filtering/sorting is
// client-side over that small list. Open/delete route through the SW's
// appClient so tab lifecycle + OPFS teardown match the agent's tools.
// Export reuses the existing export/artifact route (a .peerd bundle —
// the same content-addressed format the dweb transfers).
//
import m from '/vendor/mithril/mithril.js';
import browser from '/shared/browser-api.js';
import { LibraryUpload, createUploadState } from './library-upload.js';
import { openOptions } from '/shared/open-options.js';
import { savedContactNames } from './discover-model.js';
import { discoveryAddress } from './discovery-address.js';
import { icon } from '/shared/icons.js';
import { primeAppArt } from '/shared/app-art-cache.js';
import { appMark, appPicture, hasPicture } from '/shared/ui/app-mark.js';
import { Dialog } from '/shared/ui/dialog.js';
import { showToast } from '/shared/ui/toast.js';
import {
  attribution, detailsId, installed, manageSummary, matchingApps, openedApps, removeMessage,
  resultStatus, shareLabel, shareMode, shareRequest,
} from './library-model.js';

/** @typedef {import('../options/sections/reset-row.js').Send} Send */
/** @typedef {import('./library-model.js').App} App */
/**
 * @typedef {{state:{
 *   apps:App[], query:string, favOnly:boolean, busyId:string|null, manageOpenId:string|null,
 *   removeId:string|null, headerMenuOpen:boolean, contacts:Map<string,string>,
 *   heard:import('./discover-model.js').DwebApp[],
 *   error:string|null, warning:string|null, notice:string|null, unconfirmedApps:Set<string>,
 *   shareEditId:string|null, draft:{name:string, changes:string, changed:boolean, copied:boolean, error:string},
 *   shareDrafts:Map<string, {name:string, changes:string}>,
 *   serving:{running:boolean, announcedHashes:Set<string>},
 *   manageShownId:string|null, listReadSeq:number, confirmedListRead:number,
 *   manageRequest:{id:string, afterRead:number, refreshed:boolean, shown:boolean}|null,
 *   refreshing:boolean, renamingId:string|null, renameValue:string,
 *   splitTabId:number|null, updates:Record<string,{changelog?:string}>, repositoryOpenId:string|null,
 *   upload:ReturnType<typeof createUploadState>|null,
 *   updateConflictId:string|null, gitImportOpen:boolean, gitImportUrl:string, gitImportName:string,
 *   gitImportRef:string, gitImportBusy:boolean, gitImportOutcomeUnknown:boolean, gitImportLocked:boolean,
 *   gitImportSawLocked:boolean, attrs?:LibraryAttrs, _lastDweb?:boolean, _dead?:boolean,
 *   _recentResizeObserver?:ResizeObserver|null
 * }, attrs:LibraryAttrs}} LibraryNode
 */
/**
 * @typedef {{send:Send, dweb?:boolean, upload?:boolean, vaultLocked?:boolean, refreshState?:()=>Promise<unknown>,
 *   onRequireUnlock?:(scope?:'agent'|'share'|'remove'|'contact'|'import', opts?:{refreshed?:boolean})=>void,
 *   onDiscover?:()=>void, onDetails?:(dwappId:string)=>void,
 *   manageId?:string|null, onManageShown?:(id?:string)=>void}} LibraryAttrs
 */

/** @param {{ state: any, attrs: any }} vnode */
const liveNode = (vnode) => ({ state: vnode.state, attrs: vnode.state.attrs ?? vnode.attrs });

// why: Only Settings can verify and import a .peerd file.
const addFromFile = () => openOptions('transfer?target=file-import');

/** @param {string} selector */
const focusSoon = (selector) => requestAnimationFrame(() => {
  const target = document.querySelector(selector);
  if (target instanceof HTMLElement) target.focus({ preventScroll: true });
});

// why: stack a Recent tile's title and origin when their combined width overflows
// the tile above the narrow breakpoint, and restore the single line if widened.
/** @param {Element} container */
const syncRecentCaptions = (container) => {
  for (const el of container.querySelectorAll('.library-caption')) {
    if (!(el instanceof HTMLElement)) continue;
    const title = el.querySelector('strong');
    const meta = el.lastElementChild;
    if (!(title instanceof HTMLElement) || !(meta instanceof HTMLElement)
        || meta === title || meta.classList.contains('app-mark')) {
      el.classList.remove('is-stacked');
      continue;
    }
    if (el.clientWidth <= 0) continue;
    el.classList.remove('is-stacked');
    if (title.scrollWidth > title.clientWidth + 1 || meta.scrollWidth > meta.clientWidth + 1) {
      el.classList.add('is-stacked');
    }
  }
};

/** @param {unknown} value @returns {number|undefined} */
const validSize = (value) => (typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined);

/** @param {EventTarget | null} target */
const isTextField = (target) => target instanceof HTMLElement
  && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));

/** @param {number} [ms] */
const fmtWhen = (ms) => {
  if (typeof ms !== 'number') return '';
  const diff = Date.now() - ms;
  const min = Math.round(diff / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.round(hr / 24);
  if (day < 30) return `${day}d ago`;
  try { return new Date(ms).toLocaleDateString(); } catch { return ''; }
};

/** @param {unknown} cause @param {string} action */
const mutationFailureCopy = (cause, action) =>
  /** @type {{outcomeKnown?:boolean}} */ (cause)?.outcomeKnown === false
    ? `Peerd could not confirm whether ${action} finished. Check your Library before you try again.`
    : `Peerd could not ${action}. Try again.`;

/** @param {unknown} cause */
const outcomeUnknown = (cause) =>
  /** @type {{outcomeKnown?:boolean}} */ (cause)?.outcomeKnown === false;

/**
 * Preserve an App effect's unknown custody in the UI. While an outcome is
 * unconfirmed, every effect control for that App is disabled; the existing
 * A catalog read is not a causal receipt: the timed-out send can still land
 * after that read. The card remains fenced until the user explicitly confirms
 * that they inspected the current Library state.
 * @param {{state:any}} vnode @param {App} app @param {unknown} cause
 * @param {string} action @param {boolean} [transportLost]
 */
const recordMutationFailure = (vnode, app, cause, action, transportLost = false) => {
  const unknown = transportLost || outcomeUnknown(cause);
  if (unknown) vnode.state.unconfirmedApps.add(app.id);
  vnode.state.error = mutationFailureCopy(
    unknown ? { outcomeKnown: false } : cause,
    action,
  );
};

/**
 * Git effects require Git state reconciliation, not merely an App catalog
 * refresh. Keep their latch separate so opening the App remains available.
 * @param {{state:any}} vnode @param {App} app @param {unknown} cause
 * @param {string} action @param {boolean} [transportLost]
 */
const recordRepositoryFailure = (vnode, app, cause, action, transportLost = false) => {
  const unknown = transportLost || outcomeUnknown(cause);
  if (unknown) vnode.state.repositoryUnconfirmed.add(app.id);
  vnode.state.error = unknown
    ? `Peerd could not confirm whether ${action} finished. Recheck Git, look at the result, then allow changes.`
    : mutationFailureCopy(cause, action);
};

// A rejected runtime-message promise has crossed browser dispatch but carries
// no host receipt. In Firefox an event-page discard takes exactly this shape;
// conservatively require reconciliation before any Git effect is retried.
/** @param {string} action */
const gitTransportFailureCopy = (action) => mutationFailureCopy(
  { outcomeKnown: false }, action,
);

/**
 * @param {string | undefined} filename
 * @param {any} envelope
 */
const downloadEnvelope = (filename, envelope) => {
  const blob = new Blob([JSON.stringify(envelope)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename || 'app.peerd';
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
};

/** @param {string} appId */
const appCardSelector = (appId) => `.library-card[data-app-id="${CSS.escape(appId)}"]`;

// why: restore intents can outlive their moment. requestAnimationFrame is
// throttled in background documents, so a callback may land long after the
// interaction that scheduled it. The token lets the newest intent supersede
// older ones no matter which callback fires first, and lastRestoredTarget
// distinguishes "our own previous restore parked focus here" (fine to move)
// from a claim some OTHER surface made, like the History & Git panel's
// oncreate focus. A stale restore must never steal that claim; that theft
// was the race behind the flaky repository-focus test.
let libraryRestoreToken = 0;
/** @type {Element | null} */
let lastRestoredTarget = null;

/**
 * Move focus after Mithril has committed a mutation result. The fallback keeps
 * keyboard users inside the Library when the original card no longer exists.
 * @param {string | null} appId
 * @param {string} action
 */
const focusLibraryAction = (appId, action) => {
  const token = ++libraryRestoreToken;
  requestAnimationFrame(() => {
    if (token !== libraryRestoreToken) return;   // a newer restore superseded this one
    const active = document.activeElement;
    const foreignClaim = active && active !== document.body
      && active !== document.documentElement && active !== lastRestoredTarget;
    if (foreignClaim) return;
    const card = appId ? document.querySelector(appCardSelector(appId)) : null;
    const target = card?.querySelector(`[data-library-action="${action}"]`)
      ?? document.querySelector('.library-search')
      ?? document.querySelector('.library-more');
    if (target instanceof HTMLElement) {
      lastRestoredTarget = target;
      target.focus({ preventScroll: true });
    }
  });
};

export const LibrarySection = {
  /** @param {{ state: any, attrs: LibraryAttrs }} vnode */
  oninit(vnode) {
    vnode.state.attrs = vnode.attrs;
    vnode.state._lastDweb = !!vnode.attrs.dweb;
    vnode.state._dead = false;
    vnode.state.apps = null;        // null = loading
    vnode.state.error = null;
    vnode.state.warning = null;
    vnode.state.query = '';
    vnode.state.favOnly = false;
    vnode.state.renamingId = null;
    vnode.state.renameValue = '';
    vnode.state.manageOpenId = null;   // the app whose Manage dialog is open
    vnode.state.removeId = null;       // the app whose remove dialog is open
    vnode.state.headerMenuOpen = false;
    vnode.state.busyId = null;
    vnode.state.shareEditId = null;    // the app whose share dialog is open
    vnode.state.shareDrafts = new Map();
    vnode.state.serving = { running: false, announcedHashes: new Set() };
    vnode.state.servingSeq = 0;
    vnode.state.contacts = new Map();
    vnode.state.heard = [];
    vnode.state.splitTabId = null;
    // why: Reading a split ID alone does not imply support for creating a split.
    if (typeof Reflect.get(browser.tabs ?? {}, 'createSplit') === 'function') {
      browser.tabs.getCurrent().then(tab => {
        if (tab?.id && Reflect.get(tab, 'splitViewId') === -1) {
          vnode.state.splitTabId = tab.id;
          m.redraw();
        }
      }).catch(() => {});
    }
    vnode.state.updates = {};          // appId -> { uri, version_id, seq, … } when a newer version exists
    vnode.state.repositoryOpenId = null;
    vnode.state.repositories = {};     // appId -> { status, remote, commits }
    vnode.state.repositoryErrors = {}; // appId -> bounded human retry message
    vnode.state.repositoryUnconfirmed = new Set(); // exact Git read reconciliation required
    vnode.state.remoteInput = '';
    vnode.state.repositoryMessage = '';
    vnode.state.repositoryBranch = '';
    vnode.state.repositoryCheckout = '';
    vnode.state.repositoryDiffs = {};   // `${appId}:${oid}` -> bounded diff result
    vnode.state.repositoryDiffKey = null;
    vnode.state.repositoryFocusId = null;
    vnode.state.armedRestore = null;    // { appId, oid, expiresAt }: never arms another App
    vnode.state.updateConflictId = null;
    vnode.state.upload = null;
    vnode.state.gitImportOpen = false;
    vnode.state.gitImportUrl = '';
    vnode.state.gitImportName = '';
    vnode.state.gitImportRef = '';
    vnode.state.gitImportBusy = false;
    vnode.state.gitImportOutcomeUnknown = false;
    vnode.state.gitImportLocked = false;
    vnode.state.gitImportSawLocked = false;
    vnode.state.notice = null;
    vnode.state.unconfirmedApps = new Set(); // App effects awaiting catalog reconciliation
    vnode.state.listReadSeq = 0;
    vnode.state.confirmedListRead = 0;
    vnode.state.manageRequest = vnode.attrs.manageId
      ? { id: vnode.attrs.manageId, afterRead: 0, refreshed: true, shown: false }
      : null;
    LibrarySection.refresh(vnode);
  },

  /** @param {{ state: any, attrs: { send: Send, dweb?: boolean } }} vnode */
  oncreate(vnode) {
    vnode.state.attrs = vnode.attrs;
    // ONE section-level outside-click closer for the header menu.
    // .closest keeps clicks inside the menu or on its trigger from closing it.
    vnode.state._onDocDown = (/** @type {MouseEvent} */ e) => {
      if (vnode.state.headerMenuOpen && !(/** @type {Element} */ (e.target)).closest('.library-menu, .library-more')) {
        vnode.state.headerMenuOpen = false; m.redraw();
      }
    };
    document.addEventListener('mousedown', vnode.state._onDocDown);
    // why: '/' is the search key only when the user is not typing in a field
    // and no dialog is open.
    vnode.state._onSlash = (/** @type {KeyboardEvent} */ e) => {
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || isTextField(e.target)
        || document.querySelector('dialog[open]')) return;
      const search = document.querySelector('.library-search');
      if (!(search instanceof HTMLElement)) return;
      e.preventDefault();
      search.focus();
    };
    document.addEventListener('keydown', vnode.state._onSlash);
    LibrarySection.showManageTarget(vnode);
    // A dweb install (Discover section) creates a new app in the catalog; re-fetch
    // so it appears here at once. Decoupled page-level bus — the sections share no
    // store.
    vnode.state._onInstalled = () => LibrarySection.refresh(liveNode(vnode));
    window.addEventListener('peerd:app-installed', vnode.state._onInstalled);
    // Poll for newer versions of installed dweb apps while the Library is open, so a
    // peer's reshare surfaces an "update" badge without a manual refresh. Light: one
    // cross-reference call, dweb-only, paused when the tab is hidden.
    vnode.state._updTimer = setInterval(() => {
      if (!document.hidden) LibrarySection.refreshUpdates(liveNode(vnode));
    }, 8000);
    // Auto-refresh the catalog itself: it changes out from under the page —
    // the agent builds an app, a headless job finishes, another tab renames
    // one. Poll quietly so the grid stays live without a manual ↻. Paused when
    // the tab's hidden (pointless) and skipped mid-interaction (an open menu /
    // live rename / share dialog / armed delete would be clobbered by a swap).
    vnode.state._listTimer = setInterval(() => {
      const s = vnode.state;
      if (document.hidden || s.headerMenuOpen || s.manageOpenId || s.removeId || s.renamingId || s.shareEditId
          || s.busyId || s.upload || s.gitImportOpen || s.gitImportBusy) return;
      LibrarySection.quietRefresh(liveNode(vnode));
    }, 15000);
    // Returning to the tab should feel current at once, not after the next tick.
    vnode.state._onVisible = () => { if (!document.hidden) LibrarySection.quietRefresh(liveNode(vnode)); };
    document.addEventListener('visibilitychange', vnode.state._onVisible);
    window.addEventListener('focus', vnode.state._onVisible);
  },
  /** @param {LibraryNode} vnode */
  onbeforeupdate(vnode) {
    vnode.state.attrs = vnode.attrs;
  },
  /** @param {LibraryNode} vnode */
  onupdate(vnode) {
    vnode.state.attrs = vnode.attrs;
    LibrarySection.showManageTarget(vnode);
    const nextDweb = !!vnode.attrs.dweb;
    if (vnode.state._lastDweb !== nextDweb) {
      vnode.state._lastDweb = nextDweb;
      LibrarySection.refreshServing(vnode);
      if (nextDweb) LibrarySection.refreshUpdates(vnode);
    }
  },
  /** @param {{ state: any }} vnode */
  onremove(vnode) {
    vnode.state._dead = true;
    document.removeEventListener('mousedown', vnode.state._onDocDown);
    document.removeEventListener('keydown', vnode.state._onSlash);
    window.removeEventListener('peerd:app-installed', vnode.state._onInstalled);
    document.removeEventListener('visibilitychange', vnode.state._onVisible);
    window.removeEventListener('focus', vnode.state._onVisible);
    if (vnode.state._updTimer) clearInterval(vnode.state._updTimer);
    if (vnode.state._listTimer) clearInterval(vnode.state._listTimer);
    if (vnode.state._restoreTimer) clearTimeout(vnode.state._restoreTimer);
  },

  // why: Another page can name one app to manage (the app page, the toolbar).
  // Open Manage as soon as the app is in the list, and keep tracking the
  // request until a Library read started after the request confirms it.
  /** @param {LibraryNode} vnode */
  showManageTarget(vnode) {
    const id = vnode.attrs.manageId;
    if (!id) {
      vnode.state.manageShownId = null;
      if (vnode.state.manageRequest && !vnode.state.manageRequest.shown) {
        vnode.state.manageRequest = null;
      }
    } else if (id !== vnode.state.manageShownId
      && (vnode.state.manageRequest?.id !== id || vnode.state.manageRequest.shown)) {
      vnode.state.manageRequest = { id, afterRead: vnode.state.listReadSeq, refreshed: false, shown: false };
    }
    const req = vnode.state.manageRequest;
    if (!req || !Array.isArray(vnode.state.apps)) return;
    const confirmed = vnode.state.confirmedListRead > req.afterRead;
    if (vnode.state.apps.some((/** @type {App} */ app) => app.id === req.id)) {
      if (!req.shown) {
        req.shown = true;
        vnode.state.manageShownId = req.id;
        vnode.state.manageOpenId = req.id;
        vnode.state.error = null;
        vnode.attrs.onManageShown?.(req.id);
        m.redraw();
      } else if (!vnode.state.manageOpenId) {
        vnode.state.manageOpenId = req.id;
        m.redraw();
      }
      if (vnode.state.manageRequest === req) {
        if (confirmed) {
          vnode.state.manageRequest = null;
        } else if (!req.refreshed) {
          req.refreshed = true;
          LibrarySection.confirmManageTarget(vnode);
        }
      }
      return;
    }
    if (confirmed) {
      const wasShown = req.shown;
      vnode.state.manageShownId = id === req.id ? req.id : null;
      vnode.state.manageRequest = null;
      if (vnode.state.manageOpenId === req.id) vnode.state.manageOpenId = null;
      vnode.state.error = 'That app is no longer in your Library.';
      if (!wasShown) vnode.attrs.onManageShown?.(req.id);
      m.redraw();
      return;
    }
    if (!req.refreshed) {
      req.refreshed = true;
      LibrarySection.confirmManageTarget(vnode);
    }
  },

  /** @param {LibraryNode} vnode */
  confirmManageTarget(vnode) {
    const current = liveNode(vnode);
    const readSeq = ++vnode.state.listReadSeq;
    current.attrs.send({ type: 'apps/list' }).then((/** @type {any} */ r) => {
      if (vnode.state._dead) return;
      if (r?.ok && Array.isArray(r.apps)) {
        if (readSeq >= vnode.state.confirmedListRead) {
          vnode.state.confirmedListRead = readSeq;
          vnode.state.apps = r.apps;
          if (vnode.state.manageOpenId && !r.apps.some((/** @type {App} */ app) => app.id === vnode.state.manageOpenId)) {
            vnode.state.manageOpenId = null;
          }
          void primeAppArt(current.attrs.send, r.apps);
        }
        LibrarySection.showManageTarget(liveNode(vnode));
        m.redraw();
      }
    }).catch(() => { /* failed confirmation read must not clear the request */ });
  },

  // Read only: check the dweb lease first so a stopped host is never started.
  /** @param {{ state: any, attrs: { send: Send, dweb?: boolean } }} vnode */
  refreshServing(vnode) {
    const seq = ++vnode.state.servingSeq;
    if (!vnode.attrs.dweb) {
      vnode.state.serving = { running: false, announcedHashes: new Set() };
      return;
    }
    vnode.attrs.send({ type: 'bootstrap/ready' }).then(async (/** @type {any} */ ready) => {
      if (vnode.state._dead || seq !== vnode.state.servingSeq) return;
      const lease = ready?.ok ? ready.featureLeases?.leases?.dweb?.status : null;
      if (lease !== 'active') {
        vnode.state.serving = { running: false, announcedHashes: new Set() };
        m.redraw();
        return;
      }
      const info = await vnode.attrs.send({ type: 'dweb/distributed/info' });
      if (vnode.state._dead || seq !== vnode.state.servingSeq) return;
      if (info?.ok !== false && info?.running === true && Array.isArray(info.announcedHashes)) {
        vnode.state.serving = { running: true, announcedHashes: new Set(info.announcedHashes) };
      } else {
        vnode.state.serving = { running: false, announcedHashes: new Set() };
      }
      m.redraw();
    }).catch(() => {
      if (vnode.state._dead || seq !== vnode.state.servingSeq) return;
      vnode.state.serving = { running: false, announcedHashes: new Set() };
      m.redraw();
    });
  },

  /** @param {{ state: any, attrs: { send: Send, dweb?: boolean } }} vnode */
  refresh(vnode) {
    // why: clearing the error here is what lets the Try again button (which
    // is the only control rendered on the error screen) recover the view.
    vnode.state.error = null;
    vnode.state.warning = null;
    vnode.state.refreshing = true;
    if (vnode.attrs.dweb) {
      vnode.attrs.send({ type: 'contacts/list' }).then(reply => {
        if (!vnode.state._dead && reply?.ok) { vnode.state.contacts = savedContactNames(reply.contacts); m.redraw(); }
      }).catch(() => {});
    }
    const readSeq = ++vnode.state.listReadSeq;
    vnode.attrs.send({ type: 'apps/list' }).then((/** @type {any} */ r) => {
      if (vnode.state._dead) return;
      if (r?.ok) {
        const current = liveNode(vnode);
        if (readSeq >= vnode.state.confirmedListRead) {
          vnode.state.confirmedListRead = readSeq;
          vnode.state.apps = r.apps ?? [];
          if (vnode.state.manageOpenId && !vnode.state.apps.some((/** @type {App} */ app) => app.id === vnode.state.manageOpenId)) {
            vnode.state.manageOpenId = null;
          }
        }
        LibrarySection.showManageTarget(current);
        void primeAppArt(current.attrs.send, vnode.state.apps);
        if (current.attrs.dweb && vnode.state.apps.some((/** @type {App} */ app) => app.dweb?.based_on)) {
          current.attrs.send({ type: 'dweb/base/heard' }).then((/** @type {any} */ reply) => {
            if (!vnode.state._dead && reply?.ok && Array.isArray(reply.apps)) { vnode.state.heard = reply.apps; m.redraw(); }
          }).catch(() => {});
        }
      }
      else vnode.state.error = 'Could not load your apps.';
    }).catch(() => { if (!vnode.state._dead) vnode.state.error = 'Could not load your apps.'; })
      .finally(() => { if (!vnode.state._dead) { vnode.state.refreshing = false; m.redraw(); } });
    LibrarySection.refreshUpdates(vnode);
    LibrarySection.refreshServing(vnode);
  },

  // The background poll's refetch: unlike refresh(), it never blanks the grid
  // to a spinner or clears a live mutation error — it swaps in the new list on
  // success and stays SILENT on failure (the manual ↻ is the loud path). Skips
  // when a manual refresh is already in flight so the two don't stack.
  /** @param {{ state: any, attrs: { send: Send, dweb?: boolean } }} vnode */
  quietRefresh(vnode) {
    if (vnode.state.refreshing || vnode.state.shareEditId || vnode.state.busyId) return;
    const current = liveNode(vnode);
    const readSeq = ++vnode.state.listReadSeq;
    current.attrs.send({ type: 'apps/list' }).then((/** @type {any} */ r) => {
      if (!vnode.state._dead && r?.ok && Array.isArray(r.apps)) {
        if (readSeq >= vnode.state.confirmedListRead) {
          vnode.state.confirmedListRead = readSeq;
          vnode.state.apps = r.apps;
          if (vnode.state.manageOpenId && !r.apps.some((/** @type {App} */ app) => app.id === vnode.state.manageOpenId)) {
            vnode.state.manageOpenId = null;
          }
          void primeAppArt(current.attrs.send, r.apps);
        }
        LibrarySection.showManageTarget(liveNode(vnode));
        m.redraw();
      }
    }).catch(() => { /* quiet — best-effort background sync */ });
    LibrarySection.refreshUpdates(current);
    LibrarySection.refreshServing(current);
  },

  // Which installed dweb apps have a newer version announced? dweb preview only —
  // the route is inert otherwise, so skip it. Drives the per-card "update" badge.
  /** @param {{ state: any, attrs: { send: Send, dweb?: boolean } }} vnode */
  refreshUpdates(vnode) {
    if (!vnode.attrs.dweb) return;
    vnode.attrs.send({ type: 'dweb/base/updates' }).then((/** @type {any} */ r) => {
      if (r?.ok) {
        const updates = r.updates ?? {};
        const id = vnode.state.updateConflictId;
        const current = vnode.state.updates[id];
        const fresh = updates[id];
        if (current && fresh && current.version_id === fresh.version_id && Number.isSafeInteger(current.conflictToken)) {
          fresh.conflictToken = current.conflictToken;
        }
        vnode.state.updates = updates;
        m.redraw();
      }
    }).catch(() => { /* best-effort — no badge on failure */ });
  },

  /**
   * @param {{ state: any, attrs: { send: Send } }} vnode
   * @param {App} app
   */
  async toggleFavorite(vnode, app) {
    vnode.state.notice = null;
    const next = !app.favorite;
    // why: optimistic — flip the star immediately so it feels instant,
    // then revert (and surface) if the SW write fails. The SW is the
    // source of truth; this just avoids a refetch round-trip flicker.
    app.favorite = next;
    m.redraw();
    try {
      const r = await vnode.attrs.send({ type: 'apps/favorite', appId: app.id, favorite: next });
      if (!r?.ok) {
        app.favorite = !next;
        recordMutationFailure(vnode, app, r, 'update this favorite');
      } else showToast(next ? `Added ${app.name} to favorites` : `Removed ${app.name} from favorites`);
    } catch (cause) {
      app.favorite = !next;
      recordMutationFailure(vnode, app, cause, 'update this favorite', true);
    } finally { m.redraw(); }
  },

  /**
   * @param {{ state: any, attrs: { send: Send } }} vnode
   * @param {App} app
   */
  openApp(vnode, app) {
    vnode.state.error = null;
    vnode.state.notice = null;
    vnode.state.busyId = app.id;
    vnode.attrs.send({ type: 'apps/open', appId: app.id }).then((/** @type {any} */ r) => {
      if (!r?.ok) recordMutationFailure(vnode, app, r, 'open this App');
    }).catch((cause) => {
      recordMutationFailure(vnode, app, cause, 'open this App', true);
    }).finally(() => {
      vnode.state.busyId = null;
      m.redraw();
    });
  },

  /**
   * @param {{ state: any }} vnode
   * @param {App} app
   */
  startRename(vnode, app) {
    vnode.state.renamingId = app.id;
    vnode.state.renameValue = app.name;
  },
  /**
   * @param {{ state: any, attrs: { send: Send } }} vnode
   * @param {App} app
   */
  async commitRename(vnode, app) {
    // why this guard: the input commits on BOTH Enter and blur, and an
    // Escape nulls renamingId then triggers blur. Gating on the active id
    // means only the live rename commits, exactly once — Escape cancels
    // (renamingId already null) and the Enter→blur pair fires only once.
    if (vnode.state.renamingId !== app.id) return;
    const name = vnode.state.renameValue.trim();
    vnode.state.renamingId = null;
    if (!name || name === app.name) { m.redraw(); return; }
    vnode.state.notice = null;
    try {
      const r = await vnode.attrs.send({ type: 'apps/rename', appId: app.id, name });
      if (r?.ok && r.app) app.name = r.app.name;
      else recordMutationFailure(vnode, app, r, 'rename this App');
    } catch (cause) {
      recordMutationFailure(vnode, app, cause, 'rename this App', true);
    } finally { m.redraw(); }
  },

  /**
   * @param {LibraryNode} vnode
   * @param {App} app
   */
  async confirmDelete(vnode, app) {
    const currentCard = document.querySelector(appCardSelector(app.id));
    const adjacentCard = currentCard?.nextElementSibling ?? currentCard?.previousElementSibling;
    const adjacentAppId = adjacentCard instanceof HTMLElement
      ? adjacentCard.dataset.appId ?? null
      : null;
    vnode.state.error = null;
    vnode.state.notice = null;
    vnode.state.warning = null;
    vnode.state.busyId = app.id;
    let deleted = false;
    try {
      const r = await vnode.attrs.send({ type: 'apps/delete', appId: app.id });
      deleted = r?.ok === true;
      if (deleted) {
        vnode.state.apps = (vnode.state.apps ?? []).filter((/** @type {App} */ a) => a.id !== app.id);
        vnode.state.shareDrafts.delete(app.id);
        showToast(`Removed ${app.name}`);
      } else if (r?.error === 'vault-locked' && !outcomeUnknown(r)) {
        vnode.attrs.onRequireUnlock?.('remove');
      } else if (r?.code === 'dweb-unshare-failed' && !outcomeUnknown(r)) {
        vnode.state.error = 'Peerd could not stop sharing. Your copy is still on this computer. Try again later.';
      } else recordMutationFailure(vnode, app, r, 'delete this App');
    } catch (cause) {
      recordMutationFailure(vnode, app, cause, 'delete this App', true);
    } finally {
      vnode.state.busyId = null;
      m.redraw();
      focusLibraryAction(deleted ? adjacentAppId : app.id, deleted ? 'open' : 'more');
    }
  },

  /**
   * @param {{ state: any, attrs: { send: Send } }} vnode
   * @param {App} app
   */
  async exportApp(vnode, app) {
    vnode.state.error = null;
    vnode.state.notice = null;
    vnode.state.busyId = app.id;
    try {
      const r = await vnode.attrs.send({ type: 'export/artifact', kind: 'app', id: app.id });
      if (r?.ok && r.envelope) downloadEnvelope(r.filename, r.envelope);
      else vnode.state.error = 'Peerd could not export this App. Try again.';
    } catch {
      vnode.state.error = 'The export service stopped responding. Nothing was downloaded; try again.';
    } finally {
      vnode.state.busyId = null;
      m.redraw();
    }
  },

  /** Clone a conforming App or dwapp repository through browser-native Git.
   * @param {{ state: any, attrs: LibraryAttrs }} vnode */
  async importGitApp(vnode) {
    const ui = vnode.state;
    const url = ui.gitImportUrl.trim();
    if (!url || ui.gitImportBusy) return;
    if (vnode.attrs.vaultLocked && typeof vnode.attrs.onRequireUnlock === 'function') {
      ui.gitImportLocked = true;
      ui.gitImportSawLocked = true;
      ui.error = null;
      vnode.attrs.onRequireUnlock('import');
      m.redraw();
      return;
    }
    ui.error = null;
    ui.notice = null;
    ui.gitImportLocked = false;
    ui.gitImportSawLocked = false;
    ui.gitImportBusy = true;
    m.redraw();
    try {
      const reply = await vnode.attrs.send({
        type: 'apps/import-git',
        url,
        ...(ui.gitImportName.trim() ? { name: ui.gitImportName.trim() } : {}),
        ...(ui.gitImportRef.trim() ? { ref: ui.gitImportRef.trim() } : {}),
      });
      if (!reply?.ok) {
        if (reply?.error === 'vault-locked' && !outcomeUnknown(reply)) {
          const current = liveNode(vnode);
          ui.gitImportLocked = true;
          ui.gitImportSawLocked = current.attrs.vaultLocked === true;
          const refreshed = current.attrs.refreshState?.();
          current.attrs.onRequireUnlock?.('import', { refreshed: !!refreshed });
          if (refreshed) {
            void Promise.resolve(refreshed).then((/** @type {any} */ stateReply) => {
              if (ui._dead || !ui.gitImportLocked) return;
              if (stateReply?.ok && stateReply.state?.vault) {
                const locked = !stateReply.state.vault.initialized || stateReply.state.vault.locked === true;
                if (locked) ui.gitImportSawLocked = true;
                else ui.gitImportLocked = false;
                m.redraw();
              }
            }).catch(() => {});
          }
          return;
        }
        const unknown = outcomeUnknown(reply);
        ui.gitImportOutcomeUnknown = unknown;
        ui.error = mutationFailureCopy(unknown ? { outcomeKnown: false } : reply, 'import this Git App');
        return;
      }
      const opened = await vnode.attrs.send({ type: 'apps/open', appId: reply.record.id });
      ui.gitImportOpen = false;
      ui.gitImportUrl = '';
      ui.gitImportName = '';
      ui.gitImportRef = '';
      ui.gitImportLocked = false;
      ui.gitImportSawLocked = false;
      ui.notice = opened?.ok
        ? `Imported ${reply.record?.name ?? 'the app'} from Git and opened it.`
        : `Imported ${reply.record?.name ?? 'the app'} from Git. Open it from your Library.`;
      LibrarySection.refresh(vnode);
    } catch {
      ui.gitImportOutcomeUnknown = true;
      ui.error = gitTransportFailureCopy('import this Git App');
    } finally {
      ui.gitImportBusy = false;
      m.redraw();
    }
  },

  /** Open/refresh the developer history panel without loading file bodies.
   * @param {{ state: any, attrs: { send: Send } }} vnode @param {App} app */
  async openRepository(vnode, app, refresh = false) {
    const ui = vnode.state;
    ui.error = null;
    if (!refresh) ui.notice = null;
    if (ui.repositoryOpenId === app.id && !refresh) {
      ui.repositoryOpenId = null;
      ui.armedRestore = null;
      ui.repositoryDiffKey = null;
      ui.repositoryFocusId = null;
      m.redraw();
      focusLibraryAction(app.id, 'more');
      return;
    }
    ui.repositoryOpenId = app.id;
    delete ui.repositoryErrors[app.id];
    ui.repositoryFocusId = refresh ? null : app.id;
    // A cached diff compares the selected commit to a mutable working tree.
    // Opening or refreshing Git is the synchronization boundary for edits made
    // in the App tab and for every repository mutation below, so no prior
    // commit-to-tree preview remains truthful past this point.
    for (const key of Object.keys(ui.repositoryDiffs)) {
      if (key.startsWith(`${app.id}:`)) delete ui.repositoryDiffs[key];
    }
    if (ui.repositoryDiffKey?.startsWith(`${app.id}:`)) ui.repositoryDiffKey = null;
    ui.busyId = app.id;
    try {
      const [statusReply, historyReply] = await Promise.all([
        vnode.attrs.send({ type: 'apps/repository/status', appId: app.id }),
        vnode.attrs.send({ type: 'apps/repository/history', appId: app.id, depth: 20 }),
      ]);
      if (statusReply?.ok && historyReply?.ok) {
        ui.repositories[app.id] = {
          status: statusReply.status, remote: statusReply.remote ?? null,
          branches: statusReply.branches ?? [], commits: historyReply.commits ?? [],
        };
        ui.remoteInput = statusReply.remote?.url ?? '';
        // why: this field creates a new branch; echoing the current branch into
        // it makes a disabled action look pre-filled and invites accidental
        // edits. Existing-branch state belongs in the adjacent selector.
        if (!refresh) ui.repositoryBranch = '';
        ui.repositoryCheckout = statusReply.status?.branch ?? '';
        delete ui.repositoryErrors[app.id];
      } else {
        ui.repositoryErrors[app.id] = 'Git history is temporarily unavailable. Try again.';
      }
    } catch {
      ui.repositoryErrors[app.id] = 'Git took too long to respond. Nothing was changed; try again.';
    } finally {
      ui.busyId = null;
      m.redraw();
    }
  },

  /** @param {{ state: any, attrs: { send: Send } }} vnode @param {App} app @param {string} [message] */
  async checkpointRepository(vnode, app, message = 'manual checkpoint') {
    const ui = vnode.state;
    ui.error = null; ui.busyId = app.id;
    try {
      const r = await vnode.attrs.send({ type: 'apps/repository/commit', appId: app.id, message });
      if (!r?.ok) { recordRepositoryFailure(vnode, app, r, 'save this checkpoint'); return; }
      ui.notice = r.result?.created ? 'Checkpoint saved.' : 'No changes to checkpoint.';
      if (r.result?.created) ui.repositoryMessage = '';
      await LibrarySection.openRepository(vnode, app, true);
    } catch (cause) {
      recordRepositoryFailure(vnode, app, cause, 'save this checkpoint', true);
    } finally {
      ui.busyId = null;
      m.redraw();
    }
  },

  /** Load a bounded, text-only diff from a commit to the current working tree.
   * @param {{ state: any, attrs: { send: Send } }} vnode @param {App} app @param {string} oid */
  async repositoryDiff(vnode, app, oid) {
    const ui = vnode.state;
    const key = `${app.id}:${oid}`;
    if (ui.repositoryDiffKey === key) { ui.repositoryDiffKey = null; m.redraw(); return; }
    ui.repositoryDiffKey = key;
    if (ui.repositoryDiffs[key]) { m.redraw(); return; }
    ui.error = null; ui.busyId = app.id;
    try {
      const r = await vnode.attrs.send({ type: 'apps/repository/diff', appId: app.id, from: oid, to: null });
      if (!r?.ok) ui.error = 'Peerd could not load this diff. Try again.';
      else ui.repositoryDiffs[key] = r.diff;
    } catch {
      ui.error = 'Peerd could not load this diff. Try again.';
    } finally {
      ui.busyId = null;
      m.redraw();
    }
  },

  /** @param {{ state: any, attrs: { send: Send } }} vnode @param {App} app */
  async repositoryCreateBranch(vnode, app) {
    const ui = vnode.state;
    const name = ui.repositoryBranch.trim();
    if (!name) return;
    ui.error = null; ui.busyId = app.id;
    try {
      const r = await vnode.attrs.send({ type: 'apps/repository/branch', appId: app.id, name, checkout: true });
      if (!r?.ok) recordRepositoryFailure(vnode, app, r, 'create this branch');
      else {
        ui.notice = `Created and checked out ${name}.`;
        ui.repositoryBranch = '';
        await LibrarySection.openRepository(vnode, app, true);
      }
    } catch (cause) {
      recordRepositoryFailure(vnode, app, cause, 'create this branch', true);
    } finally {
      ui.busyId = null;
      m.redraw();
    }
  },

  /** @param {{ state: any, attrs: { send: Send } }} vnode @param {App} app */
  async repositoryCheckoutBranch(vnode, app) {
    const ui = vnode.state;
    const name = ui.repositoryCheckout;
    if (!name || name === ui.repositories[app.id]?.status?.branch) return;
    ui.error = null; ui.busyId = app.id;
    try {
      const r = await vnode.attrs.send({ type: 'apps/repository/checkout', appId: app.id, name });
      if (!r?.ok) recordRepositoryFailure(vnode, app, r, 'check out this branch');
      else {
        ui.notice = `Checked out ${name}.`;
        await LibrarySection.openRepository(vnode, app, true);
      }
    } catch (cause) {
      recordRepositoryFailure(vnode, app, cause, 'check out this branch', true);
    } finally {
      ui.busyId = null;
      m.redraw();
    }
  },

  /** Link/fetch/push stays an explicit user gesture; secrets never return here.
   * @param {{ state: any, attrs: { send: Send } }} vnode @param {App} app
   * @param {'link'|'fetch'|'push'} op */
  async repositoryRemote(vnode, app, op) {
    const ui = vnode.state;
    ui.error = null; ui.notice = null; ui.busyId = app.id;
    try {
      const type = `apps/repository/${op}`;
      const r = await vnode.attrs.send({ type, appId: app.id, ...(op === 'link' ? { url: ui.remoteInput.trim() } : {}) });
      const action = op === 'link' ? 'link this remote' : op === 'fetch' ? 'fetch this remote' : 'push this branch';
      if (!r?.ok) recordRepositoryFailure(vnode, app, r, action);
      else {
        ui.notice = op === 'push' ? 'Pushed without force.' : op === 'fetch'
          ? 'Fetched remote history. Your working branch was not merged or changed.' : 'Remote linked.';
        await LibrarySection.openRepository(vnode, app, true);
      }
    } catch (cause) {
      const action = op === 'link' ? 'link this remote' : op === 'fetch' ? 'fetch this remote' : 'push this branch';
      recordRepositoryFailure(vnode, app, cause, action, true);
    } finally {
      ui.busyId = null;
      m.redraw();
    }
  },

  /** @param {{ state: any, attrs: { send: Send } }} vnode @param {App} app @param {string} oid */
  async restoreRepository(vnode, app, oid) {
    const ui = vnode.state;
    const now = Date.now();
    const armed = ui.armedRestore;
    if (!armed || armed.appId !== app.id || armed.oid !== oid || armed.expiresAt < now) {
      ui.armedRestore = { appId: app.id, oid, expiresAt: now + 10000 };
      if (ui._restoreTimer) clearTimeout(ui._restoreTimer);
      ui._restoreTimer = setTimeout(() => {
        if (ui.armedRestore?.appId === app.id && ui.armedRestore?.oid === oid) {
          ui.armedRestore = null; m.redraw();
        }
      }, 10000);
      m.redraw();
      return;
    }
    ui.armedRestore = null; ui.error = null; ui.busyId = app.id;
    try {
      const r = await vnode.attrs.send({ type: 'apps/repository/restore', appId: app.id, to: oid });
      if (!r?.ok) recordRepositoryFailure(vnode, app, r, 'restore this version');
      else if (r.result?.restored) ui.notice = r.result?.checkpointOid
        ? `Restored as a new commit. Your previous working tree is preserved in safety checkpoint ${String(r.result.checkpointOid).slice(0, 10)}.`
        : 'Restored as a new commit; the prior history is still available.';
      else if (r.result?.checkpointOid) ui.notice = `The target already matched this branch. Your previous working tree is preserved in safety checkpoint ${String(r.result.checkpointOid).slice(0, 10)}.`;
      else ui.notice = 'Already at that version.';
      if (r?.ok) await LibrarySection.openRepository(vnode, app, true);
    } catch (cause) {
      recordRepositoryFailure(vnode, app, cause, 'restore this version', true);
    } finally {
      ui.busyId = null;
      m.redraw();
    }
  },

  /** @param {LibraryNode} vnode @param {App} app */
  async makeVersion(vnode, app) {
    const ui = vnode.state;
    if (!vnode.attrs.dweb || !installed(app) || ui.busyId || ui.unconfirmedApps.has(app.id)) return;
    ui.error = null;
    ui.notice = null;
    ui.busyId = app.id;
    try {
      const result = await vnode.attrs.send({ type: 'apps/make-version', appId: app.id });
      if (!result?.ok || !result.app?.id) {
        recordMutationFailure(vnode, app, result, 'make a version');
        return;
      }
      ui.query = '';
      ui.favOnly = false;
      ui.notice = `Added ${result.app.name} to your Library.`;
      ui.apps = [result.app, ...ui.apps.filter(row => row.id !== result.app.id)];
      LibrarySection.openApp(vnode, result.app);
    } catch (cause) {
      recordMutationFailure(vnode, app, cause, 'make a version', true);
    } finally {
      if (ui.busyId === app.id) ui.busyId = null;
      m.redraw();
    }
  },

  /** @param {LibraryNode} vnode @param {App} app */
  openShare(vnode, app) {
    const ui = vnode.state;
    ui.error = null;
    ui.shareEditId = app.id;
    const saved = ui.shareDrafts.get(app.id);
    const draft = {
      name: saved ? saved.name : app.name,
      changes: saved ? saved.changes : '',
      changed: shareMode(app) === 'update',
      copied: false,
      error: '',
    };
    ui.draft = draft;
    // why: A rename or favorite also changes updatedAt. Compare the files.
    if (shareMode(app) === 'update') {
      vnode.attrs.send({ type: 'dweb/app-local-changes', appId: app.id }).then(reply => {
        // why: Offer the update unless peerd knows that no file changed.
        draft.changed = !(reply?.ok && reply.changed === false);
        m.redraw();
      }).catch(() => { draft.changed = true; m.redraw(); });
    }
  },

  /** @param {LibraryNode} vnode @param {App} app */
  async shareApp(vnode, app) {
    const ui = vnode.state;
    const { name, changes, changed } = ui.draft;
    const request = shareRequest(app, name, changes, changed);
    if (!request || !vnode.attrs.dweb || ui.shareEditId !== app.id || ui.busyId || ui.unconfirmedApps.has(app.id)) return;
    if (vnode.attrs.vaultLocked && typeof vnode.attrs.onRequireUnlock === 'function') {
      ui.shareDrafts.set(app.id, { name, changes });
      ui.shareEditId = null;
      vnode.attrs.onRequireUnlock('share');
      return;
    }
    ui.error = null;
    ui.notice = null;
    ui.warning = null;
    ui.busyId = app.id;
    let action = 'rename this app';
    let openedUnlock = false;
    try {
      if (shareMode(app) !== 'update' && name.trim() !== app.name) {
        const rename = await vnode.attrs.send({ type: 'apps/rename', appId: app.id, name: name.trim() });
        if (!rename?.ok || !rename.app) {
          recordMutationFailure(vnode, app, rename, action);
          return;
        }
        app.name = rename.app.name;
      }
      action = 'share this app';
      const r = await vnode.attrs.send(request);
      if (r?.ok) {
        ui.shareDrafts.delete(app.id);
        ui.notice = `Shared ${app.name}.`;
        app.shared = true;
        const size = validSize(r.size);
        app.dweb = { ...app.dweb, local: true, slug: r.slug, dwapp_id: r.dwapp_id,
          hash: r.hash, version_id: r.hash, seq: r.seq, publisher: r.publisher, uri: r.uri,
          ...(size !== undefined ? { size } : {}) };
        if (size !== undefined) app.size = size;
        if (typeof r.hash === 'string') LibrarySection.refreshServing(vnode);
        if (r.warning === 'previous-version-cleanup-pending') {
          ui.warning = 'The update was shared. Peerd will remove the old files the next time you share or remove this app.';
        }
      } else if (r?.error === 'vault-locked' && !outcomeUnknown(r)) {
        ui.shareDrafts.set(app.id, { name, changes });
        openedUnlock = true;
        vnode.attrs.onRequireUnlock?.('share');
      } else if (r?.error === 'dweb-disabled' && !outcomeUnknown(r)) {
        ui.error = 'Turn on the peer network to share this app.';
      } else recordMutationFailure(vnode, app, r, action);
    } catch (error) {
      recordMutationFailure(vnode, app, error, action, true);
    } finally {
      ui.busyId = null;
      ui.shareEditId = null;
      m.redraw();
      if (!openedUnlock) focusLibraryAction(app.id, 'more');
    }
  },

  // Pull a newer announced version of an installed app, overwriting it in place.
  /**
   * @param {{ state: any, attrs: { send: Send } }} vnode
   * @param {App} app
   * @param {'fork'|'replace'} [strategy]
   */
  async updateApp(vnode, app, strategy) {
    const up = vnode.state.updates[app.id];
    if (!up) return;
    vnode.state.error = null;
    vnode.state.notice = null;
    vnode.state.warning = null;
    vnode.state.busyId = app.id;
    let succeeded = false;
    try {
      const r = await vnode.attrs.send({ type: 'dweb/base/update-app', appId: app.id, uri: up.uri, name: up.name, dwappId: up.dwapp_id, slug: up.slug, seq: up.seq, publisher: up.publisher, ...(strategy ? { strategy, conflictToken: up.conflictToken } : {}) });
      if (r?.ok) {
        succeeded = true;
        delete vnode.state.updates[app.id];      // cleared: we're now on the new version
        if (r.app?.dweb) {
          app.dweb = r.app.dweb;
          const size = validSize(r.app.size) ?? validSize(r.app.dweb.size);
          if (size !== undefined) app.size = size;
          else delete app.size;
        }
        vnode.state.updateConflictId = null;
        vnode.state.notice = r.fork
          ? `Kept your local work as “${r.fork.name}” and updated this app.`
          : 'Updated this app.';
        if (r.fork) LibrarySection.quietRefresh(vnode);
        const warnings = new Set(Array.isArray(r.warnings) ? r.warnings : []);
        if (r.warning) warnings.add(r.warning);
        const notices = [];
        if (warnings.has('audit-write-failed')) {
          notices.push('The update was installed, but its security audit entry could not be written.');
        } else if (warnings.has('previous-version-cleanup-pending')) {
          notices.push('The update was installed.');
        }
        if (warnings.has('previous-version-cleanup-pending')) {
          notices.push('Older shared bytes will be cleaned up on the next update or delete.');
        }
        vnode.state.warning = notices.join(' ') || null;
      } else if (r?.error === 'local-changes' && Number.isSafeInteger(r.conflictToken)) {
        up.conflictToken = r.conflictToken;
        vnode.state.updateConflictId = app.id;
      } else {
        recordMutationFailure(vnode, app, r, 'update this App');
      }
    } catch (error) {
      recordMutationFailure(vnode, app, error, 'update this App', true);
    } finally {
      vnode.state.busyId = null;
      m.redraw();
      focusLibraryAction(app.id, succeeded ? 'open' : 'update');
    }
  },

  /** @param {LibraryNode} vnode */
  view(vnode) {
    const ui = vnode.state;
    ui.attrs = vnode.attrs;
    if (ui.gitImportLocked) {
      if (vnode.attrs.vaultLocked === true) ui.gitImportSawLocked = true;
      else if (vnode.attrs.vaultLocked === false && ui.gitImportSawLocked) ui.gitImportLocked = false;
    }
    const inBrowser = document.documentElement.dataset.shell === 'browser';

    const count = ui.apps?.length;
    const header = m('.library-header', [
      m('div.library-heading', [
        m('h1', 'Library'),
        count ? m('p', inBrowser ? `${count} ${count === 1 ? 'app' : 'apps'} available offline`
          : `${count} ${count === 1 ? 'app' : 'apps'} on this computer. ${count === 1 ? 'It opens' : 'They open'} without internet.`) : null,
      ]),
      count ? LibrarySection.searchField(vnode) : null,
      ui.apps === null ? null : LibrarySection.headerMenu(vnode),
      inBrowser || ui.apps === null ? null : m('button.icon.library-refresh', {
        type: 'button', 'aria-label': 'Refresh',
        class: ui.refreshing ? 'is-spinning' : '',
        onclick: () => LibrarySection.refresh(vnode),
      }, icon('refresh', 16)),
    ]);

    // A LOAD failure (nothing to show) gets the full error screen; a
    // transient MUTATION failure (a failed favorite/delete/export) rides
    // as an inline banner over the still-valid grid instead of blanking
    // it. Either way the next successful action clears ui.error.
    if (ui.apps === null) {
      return m(inBrowser ? '.library-page' : 'div', [
        header,
        ui.error ? m('.library-load-error', [
          m('p.error', { role: 'alert', 'aria-live': 'assertive' }, ui.error),
          m('button.secondary.library-btn', { type: 'button', onclick: () => LibrarySection.refresh(vnode) }, 'Try again'),
        ]) : m('p.muted', 'Loading…'),
        ui.warning ? m('p.muted', { role: 'status', 'aria-live': 'polite' }, ui.warning) : null,
      ]);
    }
    const banners = [
      ui.error ? m('p.error.library-banner', { role: 'alert', 'aria-live': 'assertive' }, ui.error) : null,
      ui.notice ? m('p.library-notice.library-banner', { role: 'status', 'aria-live': 'polite' }, ui.notice) : null,
      ui.warning ? m('p.muted.library-banner', { role: 'status', 'aria-live': 'polite' }, ui.warning) : null,
    ];
    const closeGitImport = () => {
      ui.gitImportOpen = false;
      ui.gitImportLocked = false;
      ui.gitImportSawLocked = false;
      focusSoon('.library-more');
    };
    const gitImport = ui.gitImportOpen ? m('form.library-git-import', {
      onsubmit: (/** @type {SubmitEvent} */ event) => {
        event.preventDefault();
        LibrarySection.importGitApp(vnode);
      },
    }, [
      m('strong', 'Import an app from Git'),
      m('p.muted', 'Use an HTTPS repository that contains peerd.json or index.html.'),
      m('div.library-git-import-row', [
        m('input', {
          type: 'url', required: true, spellcheck: false,
          placeholder: 'https://github.com/you/my-app',
          'aria-label': 'Git repository URL',
          value: ui.gitImportUrl,
          disabled: ui.gitImportBusy || ui.gitImportOutcomeUnknown,
          oncreate: (/** @type {{dom:HTMLInputElement}} */ v) => v.dom.focus({ preventScroll: true }),
          oninput: (/** @type {{target:HTMLInputElement}} */ event) => { ui.gitImportUrl = event.target.value; },
        }),
        m('input', {
          type: 'text', spellcheck: false, placeholder: 'Branch or tag (optional)',
          'aria-label': 'Git branch or tag',
          value: ui.gitImportRef,
          disabled: ui.gitImportBusy || ui.gitImportOutcomeUnknown,
          oninput: (/** @type {{target:HTMLInputElement}} */ event) => { ui.gitImportRef = event.target.value; },
        }),
        m('input', {
          type: 'text', maxlength: 80, placeholder: 'Name (optional)',
          'aria-label': 'Name for the imported app',
          value: ui.gitImportName,
          disabled: ui.gitImportBusy || ui.gitImportOutcomeUnknown,
          oninput: (/** @type {{target:HTMLInputElement}} */ event) => { ui.gitImportName = event.target.value; },
        }),
        m('button.primary.library-primary', {
          type: 'submit',
          disabled: ui.gitImportBusy || ui.gitImportOutcomeUnknown || !ui.gitImportUrl.trim(),
        }, ui.gitImportBusy ? 'Importing…' : 'Import'),
        m('button.secondary.library-btn', { type: 'button', disabled: ui.gitImportBusy, onclick: closeGitImport }, 'Cancel'),
      ]),
      m('p.muted.library-repository-help', 'Private repositories use the token for their Git host from Settings. The app never gets the token.'),
      ui.gitImportLocked ? m('.library-repository-warning', {
        role: 'alert', 'aria-live': 'assertive',
      }, [
        m('p', 'Peerd is locked. Unlock to import this app from Git.'),
        typeof vnode.attrs.onRequireUnlock === 'function' ? m('button.secondary.library-btn', {
          type: 'button',
          onclick: () => vnode.attrs.onRequireUnlock?.('import'),
        }, 'Unlock') : null,
      ]) : null,
      ui.gitImportOutcomeUnknown ? m('.library-repository-warning', {
        role: 'alert', 'aria-live': 'assertive',
      }, [
        m('p', 'Peerd could not confirm the last import. Check your Library before you import again.'),
        m('button.library-btn', {
          type: 'button',
          onclick: () => {
            ui.gitImportOutcomeUnknown = false;
            ui.error = null;
            m.redraw();
          },
        }, 'I checked. Allow another import'),
      ]) : null,
    ]) : null;
    const upload = vnode.attrs.upload && ui.upload ? m(LibraryUpload, {
      state: ui.upload,
      send: vnode.attrs.send,
      onCancel: () => { ui.upload = null; focusSoon('.library-more'); },
      onAdded: (/** @type {string} */ notice) => {
        ui.upload = null;
        ui.notice = notice;
        LibrarySection.refresh(liveNode(vnode));
      },
    }) : null;
    const onDiscover = vnode.attrs.onDiscover;
    if (!count) {
      return m('.library-page', [header, ...banners, gitImport, upload, m('.empty-state.library-empty', [
        m('h2', 'Your Library is empty'),
        m('p', 'Apps you add stay here and open offline.'),
        m('div.library-empty-actions', [
          onDiscover ? m('button.primary.library-primary', { type: 'button', onclick: onDiscover }, 'Discover apps') : null,
          m('button.secondary.library-btn', { type: 'button', onclick: addFromFile }, 'Add from a file'),
        ]),
      ])]);
    }
    const shown = matchingApps(ui.apps, ui.query, ui.favOnly);
    const searching = !!ui.query.trim();
    const noMatch = searching || !ui.favOnly
      ? m('.empty-state.library-empty', [
        m('h2', 'No matching apps'),
        m('p', 'Try a different name.'),
        m('button.primary.library-primary', {
          type: 'button', onclick: () => { ui.query = ''; focusSoon('.library-search'); },
        }, 'Clear search'),
      ])
      : m('.empty-state.library-empty', [
        m('h2', 'No favorites yet'),
        m('p', 'Add an app to favorites from its More actions button.'),
        m('button.primary.library-primary', {
          type: 'button', onclick: () => { ui.favOnly = false; focusSoon('.library-more'); },
        }, 'Show all apps'),
      ]);
    return m('.library-page', [
      header, ...banners, gitImport, upload,
      m('div.sr-only', { role: 'status' }, resultStatus(shown.length, ui.query, ui.favOnly)),
      !shown.length ? noMatch : [
        searching || ui.favOnly ? null : LibrarySection.recent(vnode),
        m('section', [
          m('h2', searching ? 'Results' : 'All apps'),
          m('.library-grid', shown.map(app => LibrarySection.card(vnode, app))),
        ]),
      ],
      m('div.library-dialogs', LibrarySection.dialogs(vnode)),
    ]);
  },

  /** @param {{ state: LibraryNode["state"] }} vnode */
  searchField(vnode) {
    const ui = vnode.state;
    return m('.library-find', [
      icon('search', 17),
      m('input.library-search', {
        type: 'text', placeholder: 'Find an app', 'aria-label': 'Find an app in your Library',
        autocomplete: 'off', spellcheck: false,
        value: ui.query,
        oninput: (/** @type {{ target: HTMLInputElement }} */ e) => { ui.query = e.target.value; },
        onkeydown: (/** @type {KeyboardEvent} */ e) => {
          if (e.key === 'Escape' && ui.query) { e.preventDefault(); ui.query = ''; }
        },
      }),
      ui.query ? m('button.library-clear', {
        type: 'button', 'aria-label': 'Clear search',
        onclick: () => { ui.query = ''; focusSoon('.library-search'); },
      }, icon('close', 13)) : null,
    ]);
  },

  /** @param {LibraryNode} vnode */
  headerMenu(vnode) {
    const ui = vnode.state;
    const open = ui.headerMenuOpen === true;
    /** @param {() => void} action */
    const choose = (action) => () => { ui.headerMenuOpen = false; action(); };
    return m('.library-more-wrap', [
      m('button.icon.library-more', {
        type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': String(open), 'aria-label': 'More actions',
        onclick: (/** @type {Event} */ e) => { e.stopPropagation(); ui.headerMenuOpen = !open; },
      }, icon('more', 18)),
      open ? m('.library-menu', {
        role: 'menu', 'aria-label': 'More actions',
        oncreate: (/** @type {{dom:HTMLElement}} */ v) => {
          const first = v.dom.querySelector('button:not(:disabled)');
          if (first instanceof HTMLElement) first.focus({ preventScroll: true });
        },
        onkeydown: (/** @type {KeyboardEvent} */ e) => {
          const menu = /** @type {HTMLElement} */ (e.currentTarget);
          const items = Array.from(menu.querySelectorAll('button:not(:disabled)'));
          const active = document.activeElement;
          const index = active ? items.indexOf(active) : -1;
          let target = null;
          if (e.key === 'ArrowDown') target = items[(index + 1 + items.length) % items.length];
          else if (e.key === 'ArrowUp') target = items[(index - 1 + items.length) % items.length];
          else if (e.key === 'Home') target = items[0];
          else if (e.key === 'End') target = items.at(-1);
          else if (e.key === 'Escape') {
            ui.headerMenuOpen = false;
            m.redraw();
            focusSoon('.library-more');
          } else return;
          e.preventDefault();
          if (target instanceof HTMLElement) target.focus({ preventScroll: true });
        },
      }, [
        m('button.library-menu-item', { type: 'button', role: 'menuitem', onclick: choose(addFromFile) },
          [icon('file', 16), 'Add from a file']),
        m('button.library-menu-item', {
          type: 'button', role: 'menuitem',
          onclick: choose(() => { ui.gitImportOpen = true; ui.error = null; }),
        }, [icon('download', 16), 'Import from Git']),
        vnode.attrs.upload ? m('button.library-menu-item', {
          type: 'button', role: 'menuitem', disabled: !!ui.upload,
          onclick: choose(() => {
            if (vnode.attrs.vaultLocked) return vnode.attrs.onRequireUnlock?.('import');
            ui.upload = createUploadState();
            ui.notice = ui.error = null;
            focusSoon('.library-upload-pick button');
          }),
        }, [icon('plus', 16), 'Add a game']) : null,
        ui.apps?.length ? m('button.library-menu-item', {
          type: 'button', role: 'menuitemcheckbox', 'aria-checked': String(!!ui.favOnly),
          onclick: choose(() => { ui.favOnly = !ui.favOnly; focusSoon('.library-more'); }),
        }, [icon(ui.favOnly ? 'check' : 'star', 16), 'Show favorites only']) : null,
      ]) : null,
    ]);
  },

  /** @param {LibraryNode} vnode */
  recent(vnode) {
    const ui = vnode.state;
    const rows = openedApps(ui.apps, 3);
    if (!rows.length) return null;
    // why: A gray box is not a picture. With no real picture in the row, the
    // cards have no picture area.
    const pictures = rows.some(hasPicture);
    return m('section', [
      m('h2', 'Recent'),
      m('.library-recent', {
        class: pictures ? '' : 'is-compact',
        oncreate: (/** @type {{dom:HTMLElement}} */ v) => {
          syncRecentCaptions(v.dom);
          if (typeof ResizeObserver === 'function') {
            ui._recentResizeObserver?.disconnect();
            ui._recentResizeObserver = new ResizeObserver(() => syncRecentCaptions(v.dom));
            ui._recentResizeObserver.observe(v.dom);
          }
        },
        onupdate: (/** @type {{dom:HTMLElement}} */ v) => syncRecentCaptions(v.dom),
        onremove: () => {
          ui._recentResizeObserver?.disconnect();
          ui._recentResizeObserver = null;
        },
      }, rows.map(app => {
        // why: The card has room for the maker only. The row below shows the
        // sharing state.
        const line = attribution(app, ui.apps, ui.contacts, ui.heard).line;
        return m('button.library-preview', {
          key: app.id, type: 'button', 'aria-label': `Open ${app.name}`,
          disabled: !!ui.busyId || ui.unconfirmedApps.has(app.id),
          onclick: () => LibrarySection.openApp(vnode, app),
        }, [
          pictures ? appPicture(app) : null,
          m('span.library-caption', [appMark(app, 30), m('strong', app.name), line ? m('span', line) : null]),
        ]);
      })),
    ]);
  },

  /**
   * @param {LibraryNode} vnode
   * @param {App} app
   */
  card(vnode, app) {
    const ui = vnode.state;
    const busy = !!ui.busyId || ui.unconfirmedApps.has(app.id);
    const renaming = ui.renamingId === app.id;

    const info = attribution(app, ui.apps, ui.contacts, ui.heard, vnode.attrs.dweb ? ui.serving : false);
    const update = vnode.attrs.dweb ? ui.updates[app.id] : undefined;
    const expanded = ui.repositoryOpenId === app.id || ui.updateConflictId === app.id;
    const onDetails = vnode.attrs.onDetails;
    const details = onDetails ? detailsId(app) : null;
    const openManage = () => { ui.manageOpenId = app.id; };

    return m('.library-card', { key: app.id, class: expanded ? 'is-expanded' : '', 'data-app-id': app.id }, [
      m('.library-head', [
        renaming
          ? [
              appMark(app, 38),
              m('.library-description', m('input', {
                'aria-label': `Rename ${app.name}`,
                value: ui.renameValue,
                // why select: the field opens holding the current name, and a
                // new name typed at once must replace it, not append to it.
                oncreate: (/** @type {{ dom: HTMLInputElement }} */ v) => { v.dom.focus(); v.dom.select(); },
                oninput: (/** @type {{ target: HTMLInputElement }} */ e) => { ui.renameValue = e.target.value; },
                // why redraw before the restore: focusLibraryAction runs next
                // frame and yields to a foreign focus owner; without a queued
                // redraw the input still holds focus then and the restore is
                // skipped. Blur (a click elsewhere) keeps the user's target.
                onkeydown: (/** @type {KeyboardEvent} */ e) => {
                  if (e.key === 'Enter') { LibrarySection.commitRename(vnode, app); m.redraw(); focusLibraryAction(app.id, 'more'); }
                  if (e.key === 'Escape') { ui.renamingId = null; m.redraw(); focusLibraryAction(app.id, 'more'); }
                },
                onblur: () => LibrarySection.commitRename(vnode, app),
              })),
            ]
          // why: The name opens the app's page. An app with no page opens its
          // Manage dialog, so the name always does something.
          : m('button.library-identity', {
              type: 'button', 'data-library-action': 'identity',
              onclick: () => { if (details && onDetails) onDetails(details); else openManage(); },
            }, [
              appMark(app, 38),
              m('span.library-description', [
                m('span.library-name', { title: app.name }, app.name),
                info.line ? m('span.library-meta', info.line) : null,
              ]),
            ]),
        update ? m('button.library-update', {
          type: 'button', disabled: busy, 'data-library-action': 'update',
          onclick: () => LibrarySection.updateApp(vnode, app),
        }, 'Update ready') : null,
        m('button.library-open', {
          type: 'button', disabled: busy, 'data-library-action': 'open', 'aria-label': `Open ${app.name}`,
          onclick: () => LibrarySection.openApp(vnode, app),
        }, 'Open'),
        m('button.icon.library-kebab', {
          type: 'button', 'aria-haspopup': 'dialog', 'aria-label': `More actions for ${app.name}`,
          'data-library-action': 'more',
          onclick: openManage,
        }, icon('more', 18)),
      ]),
      ui.unconfirmedApps.has(app.id) ? m('.library-repository-warning', {
        role: 'alert', 'aria-live': 'assertive',
      }, [
        m('p', 'Peerd could not confirm the last change to this app. Check the app before you change it again.'),
        m('button.library-btn', {
          type: 'button',
          onclick: () => {
            ui.unconfirmedApps.delete(app.id);
            ui.error = null;
            m.redraw();
          },
        }, 'I checked. Allow changes'),
      ]) : null,
      update?.changelog ? m('.library-changelog', update.changelog) : null,
      ui.repositoryOpenId === app.id ? LibrarySection.repositoryPanel(vnode, app) : null,
      ui.updateConflictId === app.id ? LibrarySection.updateConflict(vnode, app) : null,
    ]);
  },

  // why: Each dialog has a key, so a change from one dialog to the next makes
  // a new dialog. The old one gives focus back before the new one opens.
  /** @param {LibraryNode} vnode */
  dialogs(vnode) {
    const ui = vnode.state;
    /** @param {string|null} id @returns {App|undefined} */
    const find = id => (id ? ui.apps?.find((/** @type {App} */ app) => app.id === id) : undefined);
    const manage = find(ui.manageOpenId);
    const remove = find(ui.removeId);
    const share = vnode.attrs.dweb ? find(ui.shareEditId) : undefined;
    return [
      manage ? LibrarySection.manageDialog(vnode, manage) : null,
      remove ? LibrarySection.removeDialog(vnode, remove) : null,
      share ? LibrarySection.shareDialog(vnode, share) : null,
    ].filter(Boolean);
  },

  /** @param {LibraryNode} vnode @param {App} app */
  manageDialog(vnode, app) {
    const ui = vnode.state;
    const { dweb, onDetails } = vnode.attrs;
    const busy = !!ui.busyId || ui.unconfirmedApps.has(app.id);
    const info = attribution(app, ui.apps, ui.contacts, ui.heard, dweb ? ui.serving : false);
    const summary = manageSummary(info.line, validSize(app.size) ?? validSize(app.dweb?.size));
    const details = onDetails ? detailsId(app) : null;
    const close = () => {
      ui.manageOpenId = null;
      if (ui.manageRequest?.id === app.id) ui.manageRequest = null;
    };
    /**
     * @param {string} label @param {() => void} action
     * @param {{next?:boolean, enabled?:boolean, danger?:boolean, name?:string}} [options]
     */
    const row = (label, action, { next = false, enabled = false, danger = false, name } = {}) =>
      m('button.pd-menu-row', {
        type: 'button', class: danger ? 'pd-menu-row--danger' : '', disabled: busy && !enabled,
        'data-library-action': name,
        onclick: () => { close(); action(); },
      }, [label, next ? icon('next', 16) : null]);
    const openBeside = async () => {
      const options = {
        url: browser.runtime.getURL(`engine-tabs/app-tab/index.html#${encodeURIComponent(app.id)}`),
        splitWithTabId: ui.splitTabId,
      };
      try { await browser.tabs.create(options); ui.splitTabId = null; }
      catch { ui.error = 'Could not open this app beside this tab.'; }
      m.redraw();
    };
    return m(Dialog, {
      key: `manage:${app.id}`, title: 'Manage app', class: 'library-manage', onclose: close,
      footer: m('button.primary', { type: 'button', onclick: close }, 'Done'),
    }, [
      m('.library-manage-id', [
        appMark(app, 45),
        m('div', [m('strong', app.name), summary ? m('p', summary) : null]),
      ]),
      details && onDetails ? row('App details', () => onDetails(details), { next: true, enabled: true }) : null,
      dweb ? row(shareLabel(app), () => LibrarySection.openShare(vnode, app), { next: true, name: 'share' }) : null,
      ui.splitTabId ? row('Open beside this tab', () => { void openBeside(); }) : null,
      row('Rename', () => LibrarySection.startRename(vnode, app)),
      dweb && installed(app) && app.dweb?.dwapp_id && app.dweb.publisher
        ? row('Make your own version', () => { void LibrarySection.makeVersion(vnode, app); }) : null,
      row('History & Git', () => { void LibrarySection.openRepository(vnode, app); }, { next: true }),
      row('Export', () => { void LibrarySection.exportApp(vnode, app); }),
      row(app.favorite ? 'Remove from favorites' : 'Add to favorites',
        () => { void LibrarySection.toggleFavorite(vnode, app); }),
      row('Remove from Library', () => { ui.removeId = app.id; }, { danger: true }),
    ]);
  },

  /** @param {LibraryNode} vnode @param {App} app */
  removeDialog(vnode, app) {
    const ui = vnode.state;
    const cancel = () => { ui.removeId = null; };
    return m(Dialog, {
      key: `remove:${app.id}`, title: `Remove ${app.name}?`, class: 'library-remove', onclose: cancel,
      footer: [
        m('button.secondary', { type: 'button', onclick: cancel }, 'Cancel'),
        m('button.primary', {
          type: 'button',
          onclick: () => { ui.removeId = null; void LibrarySection.confirmDelete(vnode, app); },
        }, 'Remove'),
      ],
    }, m('p', removeMessage(app)));
  },

  /** @param {LibraryNode} vnode @param {App} app */
  shareDialog(vnode, app) {
    const ui = vnode.state;
    const draft = ui.draft;
    const mode = shareMode(app);
    const version = mode === 'version';
    const link = mode === 'link' || mode === 'update';
    const info = attribution(app, ui.apps, ui.contacts, ui.heard, vnode.attrs.dweb ? ui.serving : false);
    const address = discoveryAddress(app.dweb ?? {});
    const busy = ui.busyId === app.id;
    const publishes = !link || draft.changed;
    const formId = `library-share-form-${app.id}`;
    const cancel = () => {
      if (busy) return;
      ui.shareDrafts.delete(app.id);
      ui.shareEditId = null;
      m.redraw();
      focusLibraryAction(app.id, 'more');
    };
    const copy = async () => {
      if (!address) return;
      try { await navigator.clipboard.writeText(address); draft.copied = true; draft.error = ''; }
      catch { draft.error = 'Select the link and copy it.'; }
      m.redraw();
    };
    // why: The link dialog has one action, so Copy link is its primary button.
    // When the dialog can also share, the share button is the primary one.
    const copyButton = address ? m(publishes ? 'button.secondary' : 'button.primary', {
      type: 'button', autofocus: true, onclick: copy,
    }, draft.copied ? 'Link copied' : 'Copy link') : null;
    return m(Dialog, {
      key: `share:${app.id}`, class: 'library-share', locked: busy, onclose: cancel,
      title: version ? 'Share your version' : `Share ${app.name}`,
      footer: publishes ? [
        m('button.secondary', { type: 'button', disabled: busy, onclick: cancel }, 'Cancel'),
        m('button.primary', {
          type: 'submit', form: formId,
          disabled: !!ui.busyId || !shareRequest(app, draft.name, draft.changes, draft.changed),
        }, version ? 'Share my version' : link ? 'Share an update' : 'Share'),
      ] : copyButton,
    }, m('form', {
      id: formId,
      onsubmit: (/** @type {Event} */ event) => { event.preventDefault(); void LibrarySection.shareApp(vnode, app); },
    }, [
      version && info.basedOn ? m('p.library-share-note', info.basedOn) : null,
      link ? [
        m('.library-manage-id.library-share-id', [
          appMark(app, 39),
          m('div', [m('strong', app.name), info.line ? m('p', info.line) : null]),
        ]),
        address ? [
          m('input', { type: 'text', readonly: true, value: address, 'aria-label': 'Share link',
            onfocus: (/** @type {{target:HTMLInputElement}} */ e) => e.target.select() }),
          publishes ? copyButton : null,
          m('p', 'The link points to this exact version. In Discover, select Open a shared link and paste the link.'),
          draft.error ? m('p.error', { role: 'alert' }, draft.error) : null,
        ] : m('p', 'No share link is available for this app.'),
        mode === 'link' ? m('p', 'To share changes, choose Make your own version first.') : null,
      ] : [
        m('label', ['Name', m('input', {
          type: 'text', value: draft.name, maxlength: 80, required: true, autofocus: true, disabled: busy,
          oninput: (/** @type {{target:HTMLInputElement}} */ e) => { draft.name = e.target.value; },
        })]),
        version ? m('label', ['What is different?', m('input', {
          type: 'text', value: draft.changes, maxlength: 280, required: true, disabled: busy,
          oninput: (/** @type {{target:HTMLInputElement}} */ e) => { draft.changes = e.target.value; },
        })]) : null,
      ],
      publishes ? m('ul.library-facts', [
        !link ? m('li', version
          ? 'If Discover lists the original app, it shows your version with it.'
          : 'People can find it in Discover and add it, or open the link you share in Discover.') : null,
        m('li', link
          ? 'Keep Peerd open until someone else adds this new version from your computer.'
          : 'Keep Peerd open until someone else adds a copy from your computer.'),
        m('li', 'Your ordinary saved data stays on this computer. Other files inside the app are shared, so remove anything private first.'),
      ]) : null,
    ]));
  },

  /** @param {{ state: any, attrs: { send: Send } }} vnode @param {App} app */
  repositoryPanel(vnode, app) {
    const ui = vnode.state;
    const effectBusy = ui.busyId === app.id || ui.repositoryUnconfirmed.has(app.id);
    const repo = ui.repositories[app.id];
    const panelAttrs = {
      role: 'region', 'aria-label': `History and Git for ${app.name}`, tabindex: '-1',
      'data-library-repository-id': app.id,
      oncreate: (/** @type {{dom:HTMLElement}} */ v) => {
        if (ui.repositoryFocusId !== app.id) return;
        ui.repositoryFocusId = null;
        v.dom.focus({ preventScroll: true });
      },
    };
    if (!repo) {
      const failure = ui.repositoryErrors[app.id];
      return m('.library-repository', panelAttrs, [
        m('.library-repository-head', [
          m('strong', 'History & Git'),
          m('button.icon', {
            title: 'Close history', 'aria-label': `Close Git history for ${app.name}`,
            onclick: () => {
              ui.repositoryOpenId = null;
              delete ui.repositoryErrors[app.id];
              focusLibraryAction(app.id, 'more');
            },
          }, icon('close', 16)),
        ]),
        failure ? m('p.muted', { role: 'alert' }, failure)
          : m('p.muted', { role: 'status', 'aria-live': 'polite' }, 'Loading history…'),
        failure ? m('.library-actions', [
          m('button.library-btn', {
            type: 'button',
            onclick: () => LibrarySection.openRepository(vnode, app, true),
          }, 'Retry'),
          m('button.library-btn', {
            type: 'button',
            onclick: () => {
              ui.repositoryOpenId = null;
              delete ui.repositoryErrors[app.id];
              focusLibraryAction(app.id, 'more');
            },
          }, 'Close'),
        ]) : null,
      ]);
    }
    const changed = repo.status?.changed ?? [];
    const isArmed = (/** @type {string} */ oid) => ui.armedRestore?.appId === app.id
      && ui.armedRestore?.oid === oid && ui.armedRestore?.expiresAt >= Date.now();
    return m('.library-repository', panelAttrs, [
      m('.library-repository-head', [
        m('strong', 'History & Git'),
        m('span.muted', `${repo.status?.branch ?? 'detached'} · ${String(repo.status?.oid ?? '').slice(0, 10) || 'empty'}`),
        m('button.icon', {
          title: 'Close history', 'aria-label': `Close Git history for ${app.name}`,
          onclick: () => {
            ui.repositoryOpenId = null; ui.armedRestore = null; ui.repositoryDiffKey = null;
            ui.repositoryFocusId = null;
            focusLibraryAction(app.id, 'more');
          },
        }, icon('close', 16)),
        m('button.library-btn', {
          type: 'button', disabled: ui.busyId === app.id,
          title: 'Re-read branch, remote, working tree, and history',
          onclick: () => LibrarySection.openRepository(vnode, app, true),
        }, ui.repositoryUnconfirmed.has(app.id) ? 'Recheck Git' : 'Refresh Git'),
      ]),
      ui.repositoryUnconfirmed.has(app.id) ? m('.library-repository-warning', {
        role: 'alert', 'aria-live': 'assertive',
      }, [
        m('p', 'Peerd could not confirm the last Git change. It can still finish later. Check the history before you change it again.'),
        m('button.library-btn', {
          type: 'button', disabled: ui.busyId === app.id,
          onclick: () => {
            ui.repositoryUnconfirmed.delete(app.id);
            ui.error = null;
            m.redraw();
          },
        }, 'I checked Git. Allow changes'),
      ]) : null,
      changed.length
        ? m('.library-repository-dirty', [
            m('span', `${changed.length} uncommitted change${changed.length === 1 ? '' : 's'}`),
            m('input', {
              type: 'text', value: ui.repositoryMessage, maxlength: 160,
              placeholder: 'What changed? (no secrets)',
              'aria-label': `Checkpoint message for ${app.name}`,
              disabled: effectBusy,
              oninput: (/** @type {{target:HTMLInputElement}} */ e) => { ui.repositoryMessage = e.target.value; },
              onkeydown: (/** @type {KeyboardEvent} */ e) => {
                if (e.key === 'Enter') LibrarySection.checkpointRepository(vnode, app, ui.repositoryMessage.trim() || 'manual checkpoint');
              },
            }),
            m('button.library-btn', {
              disabled: effectBusy,
              onclick: () => LibrarySection.checkpointRepository(vnode, app, ui.repositoryMessage.trim() || 'manual checkpoint'),
            }, 'Checkpoint'),
          ])
        : m('p.muted.library-repository-clean', 'Working tree clean.'),
      changed.length ? m('.library-change-list', changed.slice(0, 8).map((/** @type {any} */ row) => m('code', `${row.status}  ${row.path}`))) : null,
      m('.library-branch-row', [
        repo.branches?.length > 1 ? m('select', {
          value: ui.repositoryCheckout,
          'aria-label': `Existing Git branch for ${app.name}`,
          disabled: effectBusy || repo.status?.dirty,
          onchange: (/** @type {{target:HTMLSelectElement}} */ e) => { ui.repositoryCheckout = e.target.value; },
        }, repo.branches.map((/** @type {string} */ name) => m('option', { value: name }, name))) : null,
        repo.branches?.length > 1 ? m('button.library-btn', {
          disabled: !ui.repositoryCheckout || ui.repositoryCheckout === repo.status?.branch || repo.status?.dirty || effectBusy,
          onclick: () => LibrarySection.repositoryCheckoutBranch(vnode, app),
        }, 'Switch') : null,
        m('input', {
          type: 'text', spellcheck: false, value: ui.repositoryBranch,
          placeholder: 'feature/my-change', 'aria-label': `New branch name for ${app.name}`,
          disabled: effectBusy,
          oninput: (/** @type {{target:HTMLInputElement}} */ e) => { ui.repositoryBranch = e.target.value; },
        }),
        m('button.library-btn', {
          disabled: !ui.repositoryBranch.trim() || ui.repositoryBranch.trim() === repo.status?.branch || effectBusy,
          onclick: () => LibrarySection.repositoryCreateBranch(vnode, app),
        }, 'New branch'),
      ]),
      m('.library-remote-row', [
        m('input', {
          type: 'url', spellcheck: false, placeholder: 'https://github.com/you/repo',
          'aria-label': `Git remote URL for ${app.name}`,
          value: ui.remoteInput,
          oninput: (/** @type {{target:HTMLInputElement}} */ e) => { ui.remoteInput = e.target.value; },
        }),
        m('button.library-btn', { disabled: !ui.remoteInput.trim() || effectBusy, onclick: () => LibrarySection.repositoryRemote(vnode, app, 'link') }, repo.remote ? 'Relink' : 'Link'),
      ]),
      repo.remote ? m('.library-remote-actions', [
        m('span.muted', repo.remote.url),
        m('button.library-btn', { disabled: effectBusy, onclick: () => LibrarySection.repositoryRemote(vnode, app, 'fetch') }, 'Fetch'),
        m('button.library-btn', { disabled: effectBusy, onclick: () => LibrarySection.repositoryRemote(vnode, app, 'push') }, 'Push'),
      ]) : m('p.muted.library-repository-clean', 'Link a new, empty HTTPS remote for backup. For a private repository, add a token for its host in Settings, under API integrations.'),
      m('p.muted.library-repository-help', [
        'Fetch downloads remote history. It does not merge and does not change this app. Push saves a checkpoint and sends every file, including data/*.json. Use Import from Git for a repository that already holds an app. A repository that needs LFS, submodules, symlinks or a long history belongs in a WebVM.',
      ]),
      m('.library-commit-list', repo.commits.map((/** @type {any} */ commit) => {
        const key = `${app.id}:${commit.oid}`;
        const diff = ui.repositoryDiffs[key];
        const open = ui.repositoryDiffKey === key;
        return m('.library-commit-block', { key: commit.oid }, [
          m('.library-commit', [
            m('code', commit.oid.slice(0, 10)),
            m('span.library-commit-message', [commit.safety ? m('span', { title: 'Private recovery checkpoint' }, 'safety · ') : null, commit.message || '(no message)']),
            m('span.muted', fmtWhen(commit.timestamp)),
            commit.safety ? null : m('button.library-btn', {
              disabled: effectBusy,
              'aria-expanded': String(open),
              'aria-label': `${open ? 'Hide' : 'Show'} changes since ${commit.message || commit.oid.slice(0, 10)}`,
              onclick: () => LibrarySection.repositoryDiff(vnode, app, commit.oid),
            }, open ? 'Hide diff' : 'Diff'),
            m('button.library-btn', {
              class: isArmed(commit.oid) ? 'is-armed' : '',
              disabled: effectBusy,
              'aria-label': `${isArmed(commit.oid) ? 'Confirm restore' : 'Restore'} ${app.name} to ${commit.message || commit.oid.slice(0, 10)}`,
              onclick: () => LibrarySection.restoreRepository(vnode, app, commit.oid),
            }, isArmed(commit.oid) ? 'Restore?' : 'Restore'),
          ]),
          open ? m('.library-diff', { 'aria-live': 'polite' }, [
            diff
              ? [m('.muted.library-diff-summary', `${diff.files?.length ?? 0} changed file${diff.files?.length === 1 ? '' : 's'}${diff.truncated ? ' · preview truncated' : ''}`),
                  m('pre', diff.patch || (diff.files?.length ? 'Binary or large-file changes cannot be previewed.' : 'No changes.'))]
              : m('p.muted', 'Loading diff…'),
          ]) : null,
        ]);
      })),
    ]);
  },

  /** @param {{ state: any, attrs: { send: Send } }} vnode @param {App} app */
  updateConflict(vnode, app) {
    const ui = vnode.state;
    const effectBusy = ui.busyId === app.id || ui.unconfirmedApps.has(app.id);
    return m('.library-update-conflict', { role: 'group', 'aria-live': 'assertive', 'aria-label': `Resolve update conflict for ${app.name}` }, [
      m('strong', 'You changed this app locally.'),
      m('p', 'Peerd will not overwrite your changes without asking. Keep a separate copy or replace your files.'),
      m('.library-actions', [
        m('button.library-open', { disabled: effectBusy, onclick: () => LibrarySection.updateApp(vnode, app, 'fork') }, 'Keep a copy and update'),
        m('button.library-btn', { disabled: effectBusy, onclick: () => LibrarySection.updateApp(vnode, app, 'replace') }, 'Replace local copy'),
        m('button.library-btn', { onclick: () => { ui.updateConflictId = null; } }, 'Cancel'),
      ]),
    ]);
  },
};
