// @ts-check
// home/discover-section.js - the Discover view (dweb preview only).
//
// Apps peers SHARE on the always-on base network show up here: their record
// (name + publisher + content uri) rides gossip (re-announced so late joiners
// hear it) and is durable in the DHT. Installing fetches the signed bundle
// over the base mesh, verifies it, and adds it to your Library, peer to peer,
// with no server. A pure CLIENT (SW routes only; never imports the dweb
// module), so the store build prunes nothing here but it never mounts
// (DWEB_ENABLED gate).
//
// One component, four pages: the root (start list while the peer network is
// off; looking, empty, tile grid or offline grid while it is on), an app
// page, a share-link page and a maker page. Pure rules live in
// discover-model.js (blocked makers in blocked-makers.js, shared with
// Contacts) and view pieces in discover-pages.js.

import m from '/vendor/mithril/mithril.js';
import { transferPanel } from './install-transfer.js';
import { immutableAppRoot } from '/shared/address/immutable-app-root.js';
import { disarmText } from '/shared/disarm-text.js';
import { primeAppArt } from '/shared/app-art-cache.js';
import { peerNotifications } from '/shared/peer-notifications.js';
import { appPicture, hasPicture } from '/shared/ui/app-mark.js';
import { blockedSet, effectOutcome, withoutBlocked } from './blocked-makers.js';
import { discoveryAddress } from './discovery-address.js';
import { exploreOrder, EXPLORE_WINDOW } from './explore-order.js';
import { groupVersions, otherShared, sortFamilies } from './discover-versions.js';
import {
  BLOCKED, BLOCKED_ERROR, browseSections, bytesLabel, createEffects, discoverTail, emptyBrowse, FAILED, failureHint, featuredPick, isFailure,
  kbLabel, keptCards, knownSharingCount, libraryPeerApps, libraryStatus, makerMenu, networkState, nobodyNote, pageState,
  pageTitle, parseDiscoverRoute, pillFilter, positiveSharingCount, resolveSharingState,
  appCountLabel, peerCountLabel, resultCountLabel, rootView, savedContactNames, savedNameForm, saysIt, sectionHasPictures, shareLinkError,
  SHARING_NOTE, shortKey, statusLine, stepsShown, tileAction, UNKNOWN, unknownLines, updateOffer, verifiedDeclared, wasmLabel, yourApps,
} from './discover-model.js';
import {
  actionView, appHead, appRow, backLink, blockDialog, blockedLine, cantRunPanel, cardSection, conflictPanel, emptyState,
  keyedParts, makerHead, makerMenuView, makerMeta, noteBox, pills, refreshButton, renameForm, safetyLines, saysItSection,
  searchInput, secondaryButton, shareDialog, shareRow, startRow, statusRow, techDetails, tile, updatePanel,
  appTable, browserIcon, descriptionView, featuredApp, layoutSwitch, linkDialog, listRow, notificationsButton, sharingCount, statsView, versionTable,
  yourAppsRow,
} from './discover-pages.js';

/** @typedef {import('../options/sections/reset-row.js').Send} Send */
/** @typedef {import('./discover-versions.js').HeardApp} DwebApp */
/** @typedef {import('./discover-versions.js').SortColumn} SortColumn */
/** @typedef {import('./discover-pages.js').Layout} Layout */
/** @typedef {import('./discover-model.js').DiscoverEffects} DiscoverEffects */
/** @typedef {import('./discover-model.js').LinkOutcome} LinkOutcome */
/** @typedef {import('./discover-model.js').NetworkState} NetworkState */
/** @typedef {import('./discover-model.js').Pill} Pill */
/** @typedef {import('./discover-model.js').SharingState} SharingState */
/** @typedef {import('./discover-pages.js').Fact} Fact */
/** @typedef {import('./discover-pages.js').ButtonProps} ButtonProps */
/** @typedef {{page:'root'}|{page:'app', key:string}|{page:'link'}|{page:'maker', did:string}} Route */
/** @typedef {ReturnType<typeof immutableAppRoot>} LinkTarget */
/** What a page keeps for a return to it. @typedef {{tail:string, query:string, pill:Pill, scroll:number, limit:number, makerLimit:number, featureTurn:number}} RouteMemory */
/** @typedef {LinkTarget & {name:string|null, decodedBytes?:number, containsWasm?:boolean, runtimeCompatibility?:{status:string,message:string}, declared?:unknown}} LinkSummary */
/** @typedef {{id:string, name?:string, art?:unknown, thumbnail?:unknown, dweb?:{uri?:string, dwapp_id?:string, version_id?:string|null, seq?:number, seed?:string, hash?:string, publisher?:string, declared?:unknown, local?:boolean}}} LibraryRecord */
/**
 * @typedef {{
 *   send: Send,
 *   enabled: boolean,
 *   reconcileState?: () => Promise<unknown>,
 *   openKey?: string|null,
 *   onOpenKey?: () => void,
 *   onLibrary?: () => void,
 *   route?: string,
 *   onRoute?: (tail: string, how?: {replace?: boolean}) => void,
 *   handoff?: unknown,
 *   onHandoff?: () => void,
 *   onManage?: (appId: string) => void,
 *   onTitle?: (title: string|null) => void,
 *   vaultLocked?: boolean,
 *   onRequireUnlock?: (scope?: 'agent'|'share'|'remove'|'contact'|'import', opts?: { refreshed?: boolean }) => void,
 *   routeMemory?: Map<string, RouteMemory>,
 *   entryKey?: () => string|null,
 *   initialSeed?: number,
 *   effects?: DiscoverEffects,
 *   notifications?: Pick<typeof peerNotifications, 'list'|'unseen'|'subscribe'|'markAllSeen'>,
 * }} Attrs
 */

const PENDING_KEY = 'peerd.manual-app-install.pending';
const LAYOUT_KEY = 'peerd.discover.layout';
const RUNTIME_CODES = Object.freeze(['app-runtime-invalid', 'app-runtime-unsupported', 'app-runtime-mismatch']);
// why: each count read checks every remote supplier. Keep local checks at four seconds.
const POLL_MS = 30_000;
const SHARING_CHECK_CONCURRENCY = 3;
const COPIED_MS = 2000;
const TECH_ID = 'disc-tech-facts';
const CHOICE_ERROR = 'Peerd could not confirm that the peer network is on. Check again before you try again.';
const RECEIPT_HELD = 'Peerd is not sure the install finished. It may still finish by itself. Install stays off until Peerd knows.';
const KEEPS_GOING = 'You can leave this page.';
const CHECKING_LINK = 'Checking the link. Peerd downloads the app and checks every file…';
// why the words of every other Open: the line sits in the tile, which may
// carry the name the Library gave the app.
const OPEN_FAILED = 'Peerd could not open this app. Try again.';
const OPEN_UNKNOWN = 'Peerd is not sure the app opened. Check your tabs.';
const NEEDS_NETWORK = 'New apps need the peer network.';
const NETWORK_OFF = 'Turn on the peer network first.';
const OFFLINE_EMPTY = `You can still open the apps in your Library. ${NEEDS_NETWORK}`;
const MAKER_EMPTY = 'This maker’s apps show up here when the people you are connected to share them.';
const OWN_EMPTY = 'Your apps show up here when the people you are connected to share them.';
const AUDIT_FAILED = 'Peerd could not add it to the security log.';
/** @param {number|undefined} size */
const sharingNote = size => {
  const label = kbLabel(size);
  return `${label ? `${label}. ` : ''}${SHARING_NOTE}`;
};
const BLOCKED_LINK = 'You blocked the maker of this app. To look at it, unblock them in Contacts.';
const LOOKING = 'Looking for people who share apps…';
const CLEAR_FILTERS = 'Clear search and filters';
// The link field: in the share row, or in the dialog of the browser shell.
const LINK_INPUT = '.disc-start-form input, .disc-link-form input';
// why prefixes: an Open in the Your apps row reports in its own row, and a
// copy in the share dialog in the dialog, never under Technical details.
const YOURS = 'yours:';
const SHARE = 'share:';
const YOURS_MAX = 6;
// why a marker: the receipt could not be kept, so the install was never sent.
const RECEIPT_FAILED = 'receipt-failed';
// why: a heard card carries the maker's own WebAssembly claim. A share link
// shows what peerd found in the files instead.
const WASM_HINT = 'The WebAssembly hint comes from the maker. Peerd does not check it.';

// why module scope: the app page says "You can leave this page. The install
// keeps going." A rail switch unmounts this view, and dweb/base/install has no
// dedupe, so the busy/unknown fences must outlive the component or a second
// click can mint a duplicate install. A reload still drops them; the share
// link keeps its sessionStorage receipt for that.
const sharedEffects = createEffects();
// why module scope: Back can return to a Discover page after another section
// was on screen, and that return mounts this view again.
/** @type {Map<string, RouteMemory>} */ const sharedMemory = new Map();
const MEMORY_MAX = 50;

/** The Discover view, mounted on the home page (DWEB_ENABLED only).
 * @param {{attrs: Attrs}} initialVnode */
export const DiscoverSection = (initialVnode) => {
  const browser = document.documentElement.dataset.shell === 'browser';
  let attrs = initialVnode.attrs;
  const effects = attrs.effects ?? sharedEffects;
  const { busy, running, notices, unconfirmed, installedId, conflicts, committed } = effects;
  let dead = false;
  /** @type {Element|null} */ let rootDom = null;
  let viewEnabled = attrs.enabled;
  const memory = attrs.routeMemory ?? sharedMemory;
  // why: with no route from Home, the pages stay in this view only.
  const routed = () => typeof attrs.route === 'string';
  /** @type {string|undefined} */ let seenTail = attrs.route;
  /** @type {unknown} */ let seenHandoff = null;
  /** @type {string|null} */ let heldKey = null;
  /** @type {number|null} */ let restoreScroll = null;
  /** @type {Route|null} */ let offReadFor = null;

  /** @type {DwebApp[]} */ let apps = [];
  /** @type {Map<string, DwebApp>} */ let heardCache = new Map();
  /**
   * Fresh single-release supplier checks, keyed by release URI.
   * Bounded concurrency + de-duplicated; re-run on normal refresh.
   * @typedef {{
   *   uri: string,
   *   publisher: string | undefined,
   *   status: 'checking' | 'count' | 'zero' | 'failed',
   *   count?: number,
   *   refreshId: number,
   *   inFlight: boolean,
   *   queued: boolean,
   *   awaitingRefresh: boolean,
   *   superseded: boolean,
   *   sawPositive: boolean,
   * }} SharingCheckEntry
   */
  /** @type {Map<string, SharingCheckEntry>} */ const sharingChecks = new Map();
  /** @type {string[]} */ const sharingQueue = [];
  let sharingActive = 0;
  let sharingRefreshId = 0;
  let loading = true;
  let heardFailed = false;
  let localReady = false;
  let localFailed = false;
  /** @type {LibraryRecord[]} */ let records = [];
  /** @type {Map<string, string>} */ let installedByUri = new Map();
  /** @type {Map<string, {appId:string, version_id:string|null, seq:number}>} */ let installedByDwappId = new Map();
  /** @type {Map<string, string>} */ let contactNames = new Map();
  // Makers the user blocked, by full did: their apps leave every Discover list.
  /** @type {Set<string>} */ let blockedDids = new Set();
  // why counts: a read that started before this view changed a list (a block,
  // a saved name) must not undo that change on screen.
  let blockedReads = 0;
  let blockedChanged = 0;
  let contactReads = 0;
  let contactsChanged = 0;
  /** @type {string|null} */ let myDid = null;
  // What the service worker says of an installed copy, by app id and version:
  // true (its files changed on this device), false (they are the release
  // peerd checked), null (not known yet, or the read failed). `epoch` is the
  // ask the value answers; `asking` is a read in flight.
  /** @type {Map<string, {value:boolean|null, epoch:number, asking:boolean}>} */ const localChanges = new Map();
  let localChangesEpoch = 0;
  /** @type {NetworkState|null} */ let net = null;
  let retrying = false;

  let choiceBusy = false;
  let choiceRefreshing = false;
  let choiceAttempt = 0;
  /** @type {string|null} */ let choiceError = null;
  /** @type {ReturnType<typeof setTimeout>|null} */ let choiceTimer = null;

  /** @type {Route} */ let route = { page: 'root' };
  /** @type {DwebApp|null} */ let pageApp = null;
  /** @type {{key:string, scroll:number}|null} */ let origin = null;
  // why: a maker page opened from an app's page returns there, and names it.
  /** @type {{route:Route, name:string}|null} */ let makerFrom = null;
  // The page key whose share dialog is open.
  /** @type {string|null} */ let shareFor = null;
  // The maker page's menu, name form and block confirm. Opening a page closes them.
  // why not Back: a name that a running save stores then shows at once.
  let menuOpen = false;
  /** @type {{did:string, value:string, busy:boolean, failed:boolean, locked:boolean, sawLocked?:boolean}|null} */ let renaming = null;
  /** @type {{did:string, name:string}|null} */ let renameUnknown = null;
  /** @type {string|null} */ let blockFor = null;
  let blockBusy = false;
  /** @type {'failed'|'unknown'|null} */ let blockIssue = null;
  // Installs this view finished, so their line says "Added." and names
  // the app. A remount or a later visit says only where the app is.
  /** @type {Set<string>} */ const fresh = new Set();
  // Updates this view finished: their page says update, not install, and its
  // line says "Updated.", as an install's says "Added.".
  /** @type {Set<string>} */ const updatedNow = new Set();
  let linkFresh = false;
  /** @type {{key:string, epoch:number, route:Route, answered:boolean}|null} */ let keyAsk = null;
  /** @type {{selector:string|null, scroll:number|null, fallback?:string, ifLost?:boolean}|null} */ let pendingFocus = null;
  /** @type {Pill} */ let pill = 'all';
  /** @type {Layout} */ let layout = 'pictures';
  /** @type {SortColumn} */ let column = 'sharing';
  let descending = true;
  /** @type {Set<string>} */ const expanded = new Set();
  /** @param {Layout} next */
  const chooseLayout = next => {
    layout = next;
    try { localStorage.setItem(LAYOUT_KEY, next); } catch { /* Keep the choice for this visit. */ }
  };
  /** @param {SortColumn} next */
  const sort = next => {
    descending = next === column ? !descending : next === 'sharing' || next === 'updated';
    column = next;
  };
  let query = '';
  const seed = attrs.initialSeed ?? crypto.getRandomValues(new Uint32Array(1))[0];
  let limit = EXPLORE_WINDOW;
  let makerLimit = EXPLORE_WINDOW;
  /** @type {string[]} */ let orderedIds = [];
  // How many times the user asked for another featured app.
  let featureTurn = 0;
  let refreshing = false;  // drives the manual Refresh spin (the poll stays silent)
  let techOpen = false;
  /** @type {{field:string, value:string, status:'pending'|'copied'|'failed'}|null} */ let copyState = null;
  /** @type {ReturnType<typeof setTimeout>|null} */ let copyTimer = null;
  /** @type {{key:string, text:string, unknown?:boolean}|null} */ let alertLine = null;

  let shareOpen = false;
  let linkInput = '';
  let linkEpoch = 0;
  /** @type {''|'inspect'|'install'|'reconcile'|'open'|'receipt'} */ let linkBusy = '';
  let linkError = '';
  let linkFailure = '';
  let linkNotice = '';
  /** @type {LinkSummary|null} */ let linkPreview = null;
  /** @type {LinkTarget|null} */ let linkPending = null;
  /** @type {string|null} */ let linkAppId = null;
  let linkCommittedRead = 0;

  // The tab title of the page on screen, and the one Home has.
  /** @type {string|null} */ let pageName = null;
  /** @type {string|null} */ let sentTitle = null;
  // The notifications list of the browser shell, and the app a click in it asked for.
  let notifsOpen = false;
  /** @type {string|null} */ let notifKey = null;
  /** @type {'missing'|'offline'|null} */ let missingNotif = null;
  /** @type {(() => void)|null} */ let offNotifs = null;
  /** @type {((event: KeyboardEvent) => void)|null} */ let onSlash = null;

  /** @type {ReturnType<typeof setInterval>|null} */ let timer = null;
  /** @type {ReturnType<typeof setInterval>|null} */ let localTimer = null;
  /** @type {(() => void)|null} */ let onVisible = null;
  /** @type {Promise<boolean>|null} */ let localInFlight = null;
  /** @type {Promise<boolean>|null} */ let refreshInFlight = null;
  let refreshEpoch = 0;
  let appliedRefreshEpoch = 0;
  let statusInFlight = false;
  let contactsInFlight = false;
  /** @type {Promise<boolean>|null} */ let blockedInFlight = null;

  const redraw = () => { if (!dead) m.redraw(); };
  const scrollHost = () => rootDom?.closest('.home-content') ?? document.scrollingElement;

  // Cross-reference the Library so Discover doesn't offer to "install" what's
  // already here AND can tell an installed app apart from a newer announce of
  // it. Best-effort: a failure keeps the last confirmed Library.
  const loadLocal = () => {
    if (localInFlight) return localInFlight;
    const started = ++effects.reads;
    localInFlight = (async () => {
      try {
        const list = await attrs.send({ type: 'apps/list' });
        // why: only the mounted view's own read refreshes the catalog on
        // screen. A closed view's read must not release custody that the
        // mounted view, with an older catalog, still needs.
        if (dead) return false;
        if (!list?.ok || !Array.isArray(list.apps)) throw new Error('app-catalog-unavailable');
        /** @type {LibraryRecord[]} */ const rows = list.apps;
        /** @type {Map<string, string>} */ const byUri = new Map();
        /** @type {Map<string, {appId:string, version_id:string|null, seq:number}>} */ const byId = new Map();
        for (const a of rows) {
          if (a?.dweb?.uri) byUri.set(a.dweb.uri, a.id);
          if (a?.dweb?.dwapp_id) byId.set(a.dweb.dwapp_id, { appId: a.id, version_id: a.dweb.version_id ?? null, seq: a.dweb.seq ?? 0 });
        }
        records = rows;
        void primeAppArt(attrs.send, rows, redraw);
        installedByUri = byUri;
        installedByDwappId = byId;
        const currentIds = new Set(rows.map(a => a.id));
        // why only a read that started later: an older read can omit an
        // install or list the version an update replaced.
        for (const [id, commit] of committed) if (started > commit.read) committed.delete(id);
        for (const [id, appId] of Object.entries(installedId)) {
          if (appId && !currentIds.has(appId) && !committed.has(id)
              && !unconfirmed.has(id) && !['installing', 'updating'].includes(busy[id])) {
            delete installedId[id];
            if (busy[id] === 'installed') delete busy[id];
            delete notices[id];
            fresh.delete(id);
            updatedNow.delete(id);
          }
        }
        for (const id of Object.keys(busy)) {
          if (busy[id] === 'installed' && !byId.has(id) && !installedId[id]
              && !committed.has(id) && !unconfirmed.has(id)) {
            delete busy[id];
            delete notices[id];
            fresh.delete(id);
            updatedNow.delete(id);
          }
        }
        if (linkAppId && !currentIds.has(linkAppId) && started > linkCommittedRead
            && !linkPending && linkBusy !== 'install') {
          linkAppId = null;
          linkFresh = false;
          linkNotice = '';
        }
        localReady = true;
        localFailed = false;
        for (const [id, target] of unconfirmed) {
          const local = byId.get(id);
          const identityMatches = !!local
            && (target.versionId === null || local.version_id === target.versionId)
            && (target.seq === null || local.seq >= target.seq);
          const uriOnlyMatches = target.action === 'install' && target.versionId === null
            && target.seq === null && !!target.uri && !!byUri.get(target.uri);
          if (identityMatches || uriOnlyMatches) {
            installedId[id] = local?.appId ?? /** @type {string} */ (byUri.get(/** @type {string} */ (target.uri)));
            busy[id] = 'installed';
            if (target.action === 'install') { fresh.add(id); updatedNow.delete(id); } else updatedNow.add(id);
            unconfirmed.delete(id);
          }
          // Absence is not a causal receipt: the original install/update send
          // may still be alive after the UI deadline and can commit later. Keep
          // the effect fenced until the exact App identity appears. Re-enabling
          // on an empty poll can mint duplicate installs with fresh App ids.
        }
        pruneConflicts();
        return true;
      } catch { localFailed = true; return false; /* retain the last confirmed Library */ }
      finally { localInFlight = null; redraw(); }
    })();
    return localInFlight;
  };
  // why after the read in flight: it can start before a commit, and its reply
  // would then show the Library without that commit until the next poll.
  const reloadLocal = () => (localInFlight ?? Promise.resolve()).then(() => loadLocal());

  /** @param {string} id @param {'install'|'update'} action @param {DwebApp} app */
  const markUnknown = (id, action, app) => {
    conflicts.delete(id);
    unconfirmed.set(id, {
      action,
      versionId: typeof app.version_id === 'string' ? app.version_id : null,
      seq: Number.isSafeInteger(app.seq) && /** @type {number} */ (app.seq) >= 0
        ? /** @type {number} */ (app.seq) : null,
      uri: typeof app.uri === 'string' ? app.uri : null,
    });
    busy[id] = UNKNOWN;
  };

  /** @param {string} id @param {'install'|'update'} action @param {DwebApp} app @param {unknown} result */
  const markFailure = (id, action, app, result) => {
    if (/** @type {{outcomeKnown?:boolean}} */ (result)?.outcomeKnown === false) {
      markUnknown(id, action, app);
      return;
    }
    unconfirmed.delete(id);
    conflicts.delete(id);
    const failure = /** @type {{code?:string,error?:string}} */ (result);
    // why keep the runtime reason: Technical details shows it.
    busy[id] = failure?.code === 'install-cancelled' ? 'install-cancelled' : RUNTIME_CODES.includes(failure?.code ?? '') && typeof failure?.error === 'string' ? failure.error
      : failure?.error === BLOCKED_ERROR ? BLOCKED : FAILED;
  };

  /** @param {string} uri */
  const removeFromSharingQueue = (uri) => {
    const idx = sharingQueue.indexOf(uri);
    if (idx !== -1) sharingQueue.splice(idx, 1);
  };

  const clearSharingChecks = () => {
    sharingQueue.length = 0;
    for (const [uri, entry] of sharingChecks) {
      entry.queued = false;
      entry.awaitingRefresh = false;
      if (entry.inFlight) {
        // Keep tracking running checks until they finish so a recovery read
        // never launches a second concurrent check for the same URI.
        entry.superseded = true;
        entry.status = 'failed';
        entry.count = undefined;
      } else {
        sharingChecks.delete(uri);
      }
    }
  };

  /**
   * Invalidate any earlier confirmed zero as soon as a refresh or new
   * announcement starts, so "Nobody sharing now" never stays on screen while
   * fresh reads run.
   * @param {boolean} awaitingRefresh
   */
  const invalidateZeroSharingChecks = (awaitingRefresh = false) => {
    let changed = false;
    for (const entry of sharingChecks.values()) {
      if (!entry.inFlight && entry.status === 'zero') {
        entry.status = 'checking';
        entry.count = undefined;
        entry.awaitingRefresh = awaitingRefresh;
        changed = true;
      }
    }
    return changed;
  };

  /** @param {string} uri */
  const isCurrentDetailUri = (uri) => {
    if (route.page === 'link') return (linkPreview ?? linkPending)?.uri === uri;
    if (route.page === 'app') {
      const activeKey = route.key;
      const current = apps.find(a => a.dwapp_id === activeKey) ?? (pageApp?.dwapp_id === activeKey ? pageApp : null);
      return current?.uri === uri;
    }
    return false;
  };

  const drainSharingQueue = () => {
    while (!dead && attrs.enabled && net?.kind !== 'offline' && !heardFailed
        && sharingActive < SHARING_CHECK_CONCURRENCY && sharingQueue.length > 0) {
      const uri = /** @type {string} */ (sharingQueue.shift());
      const entry = sharingChecks.get(uri);
      if (!entry || entry.inFlight || !entry.queued) continue;
      entry.queued = false;
      entry.inFlight = true;
      entry.awaitingRefresh = false;
      entry.superseded = false;
      entry.sawPositive = false;
      entry.status = 'checking';
      entry.count = undefined;
      sharingActive += 1;
      void (async () => {
        /** @type {'count'|'zero'|'failed'} */ let nextStatus = 'failed';
        /** @type {number|undefined} */ let nextCount;
        try {
          const reply = await attrs.send({
            type: 'dweb/base/check-sharing',
            uri: entry.uri,
            ...(entry.publisher ? { publisher: entry.publisher } : {}),
          });
          if (reply?.ok === true) {
            const known = knownSharingCount(reply.count);
            if (known != null && known > 0) {
              nextStatus = 'count';
              nextCount = known;
            } else if (known === 0) {
              nextStatus = 'zero';
            }
          }
        } catch {
          nextStatus = 'failed';
        } finally {
          sharingActive -= 1;
          entry.inFlight = false;
          if (!dead) {
            if (sharingChecks.get(uri) === entry) {
              if (!attrs.enabled || net?.kind === 'offline' || heardFailed || entry.superseded) {
                sharingChecks.delete(uri);
              } else if (nextStatus === 'zero' && entry.sawPositive) {
                // A positive count arrived after this check started; never land
                // an earlier check's zero without re-checking.
                entry.sawPositive = false;
                entry.status = 'checking';
                entry.count = undefined;
                entry.refreshId = sharingRefreshId;
                if (!entry.queued) {
                  entry.queued = true;
                  if (isCurrentDetailUri(uri)) sharingQueue.unshift(uri);
                  else sharingQueue.push(uri);
                }
              } else {
                entry.sawPositive = false;
                entry.status = nextStatus;
                entry.count = nextCount;
                entry.refreshId = sharingRefreshId;
              }
            }
            drainSharingQueue();
            redraw();
          }
        }
      })();
    }
  };

  /**
   * Queue a fresh single-release check for a URI (bounded concurrency, de-duplicated).
   * @param {string} uri
   * @param {string|undefined} publisher
   * @param {number} refreshId
   * @param {boolean} [priority]
   */
  const requestSharingCheck = (uri, publisher, refreshId, priority = false) => {
    if (!uri || dead || !attrs.enabled || net?.kind === 'offline' || heardFailed) return;
    let entry = sharingChecks.get(uri);
    if (!entry) {
      entry = {
        uri, publisher, status: 'checking', refreshId,
        inFlight: false, queued: false, awaitingRefresh: false, superseded: false, sawPositive: false,
      };
      sharingChecks.set(uri, entry);
    } else {
      if (publisher) entry.publisher = publisher;
      if (entry.inFlight) {
        // Keep the running check active without launching a duplicate or
        // discarding its result if a poll fires before it settles.
        entry.superseded = false;
        entry.awaitingRefresh = false;
        entry.status = 'checking';
        entry.count = undefined;
        return;
      }
      if (entry.awaitingRefresh && entry.refreshId === refreshId) {
        return;
      }
      if (entry.refreshId === refreshId && (entry.queued || entry.status !== 'checking')) {
        if (priority && entry.queued) {
          const index = sharingQueue.indexOf(uri);
          if (index > 0) {
            sharingQueue.splice(index, 1);
            sharingQueue.unshift(uri);
          }
        }
        return;
      }
      entry.status = 'checking';
      entry.count = undefined;
      entry.refreshId = refreshId;
      entry.awaitingRefresh = false;
      entry.superseded = false;
      entry.sawPositive = false;
    }
    if (!entry.queued) {
      entry.queued = true;
      if (priority) sharingQueue.unshift(uri);
      else sharingQueue.push(uri);
    }
    drainSharingQueue();
  };

  /** @param {Pick<DwebApp, 'uri'|'peopleSharing'>|null|undefined} app @param {boolean} offline @returns {SharingState} */
  const sharingStateOf = (app, offline) => {
    const uri = typeof app?.uri === 'string' && app.uri ? app.uri : null;
    const entry = uri ? sharingChecks.get(uri) : undefined;
    const activeEntry = entry && !entry.superseded ? entry : undefined;
    const singleCheck = activeEntry ? (activeEntry.status === 'count' && typeof activeEntry.count === 'number'
      ? { status: /** @type {'count'} */ ('count'), count: activeEntry.count }
      : {
          status: /** @type {'checking'|'zero'|'failed'} */ (activeEntry.status),
          ...(activeEntry.status === 'checking' ? { active: activeEntry.inFlight } : {}),
        }) : null;
    return resolveSharingState({
      batchCount: app?.peopleSharing,
      singleCheck,
      offline,
      heardFailed,
      checkable: !!uri,
    });
  };

  /**
   * Project the resolved sharing count onto a card for family grouping and sorting
   * (verified positive >= 1, verified single-release zero = 0, checking/failed = null).
   * @param {DwebApp} app @param {boolean} offline @returns {DwebApp}
   */
  const withResolvedCount = (app, offline) => {
    const state = sharingStateOf(app, offline);
    const peopleSharing = state.kind === 'count' ? state.count : state.kind === 'zero' ? 0 : null;
    return app.peopleSharing === peopleSharing ? app : { ...app, peopleSharing };
  };

  /**
   * Synchronize single-release checks for every release whose batch count is not positive.
   * @param {number} refreshId
   */
  const syncSharingChecks = (refreshId) => {
    if (!attrs.enabled || net?.kind === 'offline' || heardFailed) {
      clearSharingChecks();
      return;
    }
    /** @type {Set<string>} */ const activeUris = new Set();
    /** @type {Set<string>} */ const positiveUris = new Set();
    /** @type {Array<{uri:string, publisher?:string}>} */ const targets = [];
    for (const app of apps) {
      if (typeof app.uri !== 'string' || !app.uri) continue;
      activeUris.add(app.uri);
      if (positiveSharingCount(app.peopleSharing) != null) {
        positiveUris.add(app.uri);
        const existing = sharingChecks.get(app.uri);
        if (existing) {
          existing.queued = false;
          existing.awaitingRefresh = false;
          removeFromSharingQueue(app.uri);
          if (existing.inFlight) {
            existing.superseded = true;
            existing.sawPositive = true;
          } else {
            sharingChecks.delete(app.uri);
          }
        }
      } else {
        targets.push({ uri: app.uri, publisher: app.publisher });
      }
    }
    if (route.page === 'link') {
      const target = linkPreview ?? linkPending;
      if (target?.uri && !activeUris.has(target.uri)) {
        activeUris.add(target.uri);
        targets.push({ uri: target.uri, publisher: target.publisher });
      }
    } else if (route.page === 'app') {
      const activeKey = route.key;
      const fallback = offlineApps().find(a => a.dwapp_id === activeKey)
        ?? (pageApp?.dwapp_id === activeKey ? withoutBlocked([pageApp], blockedDids)[0] : null);
      if (fallback?.uri && !activeUris.has(fallback.uri)) {
        activeUris.add(fallback.uri);
        targets.push({ uri: fallback.uri, publisher: fallback.publisher });
      }
    }
    for (const [uri, entry] of sharingChecks) {
      if (!activeUris.has(uri)) {
        entry.queued = false;
        entry.awaitingRefresh = false;
        removeFromSharingQueue(uri);
        if (entry.inFlight) entry.superseded = true;
        else sharingChecks.delete(uri);
      }
    }
    for (const target of targets) {
      if (positiveUris.has(target.uri)) continue;
      requestSharingCheck(target.uri, target.publisher, refreshId, isCurrentDetailUri(target.uri));
    }
  };

  const refresh = () => {
    if (invalidateZeroSharingChecks(true)) redraw();
    if (refreshInFlight) return refreshInFlight;
    const epoch = ++refreshEpoch;
    refreshInFlight = (async () => {
      let heardRead = false;
      try {
        const r = await attrs.send({ type: 'dweb/base/heard' });
        if (r?.ok === false || !Array.isArray(r?.apps)) throw new Error('discover-unavailable');
        if (epoch >= appliedRefreshEpoch) {
          appliedRefreshEpoch = epoch;
          /** @type {Map<string, DwebApp>} */ const seen = new Map();
          // why: A batch read never produces zero; keep only verified positive counts
          // and mark zero/uncertain releases Checking for a fresh single-release check.
          for (const a of /** @type {DwebApp[]} */ (r.apps)) {
            if (a?.dwapp_id) seen.set(a.dwapp_id, { ...a, peopleSharing: positiveSharingCount(a.peopleSharing) });
          }
          const next = [...seen.values()];
          // A refresh is not an effect receipt. Retain the exact pending card,
          // including its version, until the mutation can be reconciled, while
          // using the latest positive count for the same URI (or uncertain if missing).
          /** @type {Map<string, number|null>} */ const countByUri = new Map();
          for (const a of next) {
            if (typeof a.uri === 'string') countByUri.set(a.uri, positiveSharingCount(a.peopleSharing));
          }
          const retained = new Map(apps.filter(app => app.dwapp_id
            && (unconfirmed.has(app.dwapp_id) || ['installing', 'updating'].includes(busy[app.dwapp_id])))
            .map(app => [app.dwapp_id, {
              ...app,
              peopleSharing: typeof app.uri === 'string' && countByUri.has(app.uri)
                ? countByUri.get(app.uri)
                : null,
            }]));
          // why here too: the host drops a blocked maker's cards on its own
          // policy read, which can come after this view's block.
          apps = withoutBlocked([...next.map(app => retained.get(app.dwapp_id) ?? app),
            ...[...retained.values()].filter(app => !seen.has(/** @type {string} */ (app.dwapp_id)))], blockedDids);
          heardCache = keptCards(heardCache, next, id => installedByDwappId.has(id) || unconfirmed.has(id)
            || ['installing', 'updating'].includes(busy[id]));
          heardFailed = false;
          pruneConflicts();
          sharingRefreshId += 1;
          syncSharingChecks(sharingRefreshId);
          heardRead = true;
        }
        return true;
      } catch {
        if (epoch >= appliedRefreshEpoch) {
          heardFailed = true;
          clearSharingChecks();
          // Keep cached descriptions, but clear availability until the next good read.
          apps = apps.map(app => app.peopleSharing == null ? app : { ...app, peopleSharing: null });
          if (pageApp && pageApp.peopleSharing != null) pageApp = { ...pageApp, peopleSharing: null };
        }
        return false;
      } finally {
        loading = false;
        refreshInFlight = null;
        // why here: the first heard read that starts after a notification
        // click answers it, success or failure (see answerKey).
        const ask = keyAsk;
        if (!dead && attrs.enabled && ask && !ask.answered && epoch > ask.epoch) {
          settleKey(ask, heardRead ? apps.find(app => app.dwapp_id === ask.key) : null, heardRead);
        }
        redraw();
      }
    })();
    return refreshInFlight;
  };

  // Read only: checking connection status never grants participation. The
  // lease decides first, so a stopped host is never started by this read.
  const readStatus = async () => {
    if (statusInFlight) return;
    statusInFlight = true;
    try {
      const ready = await attrs.send({ type: 'bootstrap/ready' });
      const lease = ready?.ok ? ready.featureLeases?.leases?.dweb?.status : null;
      const info = lease === 'active' ? await attrs.send({ type: 'dweb/distributed/info' }) : null;
      net = networkState(ready, info) ?? net;
      if (net?.kind === 'offline') clearSharingChecks();
      if (typeof info?.did === 'string') myDid = info.did;
    } catch { /* keep the last known state */ }
    finally { statusInFlight = false; redraw(); }
  };

  const loadContacts = async () => {
    if (contactsInFlight) return;
    contactsInFlight = true;
    const started = ++contactReads;
    try {
      const reply = await attrs.send({ type: 'contacts/list' });
      if (reply?.ok && started > contactsChanged) contactNames = savedContactNames(reply.contacts);
    } catch { /* "Made by" falls back to the short key */ }
    finally { contactsInFlight = false; redraw(); }
  };

  /** @param {Set<string>} next */
  const applyBlocked = (next) => {
    blockedDids = next;
    apps = withoutBlocked(apps, blockedDids);
  };
  // why with the contacts, not in the poll: Contacts unblocks in another view
  // or tab, and a return here reads again. Resolves whether the list was read.
  /** @returns {Promise<boolean>} */
  const loadBlocked = () => {
    if (blockedInFlight) return blockedInFlight;
    const started = ++blockedReads;
    blockedInFlight = (async () => {
      try {
        const next = blockedSet(await attrs.send({ type: 'dweb/blocked-peers' }));
        if (!next || dead) return false;
        if (started > blockedChanged) applyBlocked(next);
        return true;
      } catch { return false; /* keep the last list */ }
      finally { blockedInFlight = null; redraw(); }
    })();
    return blockedInFlight;
  };

  // why on demand, never in the poll: the check reads every file of the app,
  // under its write lock. A page change and a return to the tab ask again,
  // and so does a new version, as the key holds it. why not a manual refresh:
  // no page that shows a Library copy's facts offers one.
  // Keep a previous changed-copy warning while checking again, but never
  // present stale unchanged-copy facts after a return or navigation. why one read at a
  // time: each read waits for the app's lock, so a read that a later return
  // made stale answers nothing, and then one more read starts.
  const forgetLocalChanges = () => { localChangesEpoch++; };
  /** @param {string} appId @param {string|undefined} version @returns {boolean|null} */
  const localChangesOf = (appId, version) => {
    const key = `${appId}\0${version ?? ''}`;
    const entry = localChanges.get(key) ?? { value: null, epoch: -1, asking: false };
    if (!entry.asking && entry.epoch !== localChangesEpoch) {
      const epoch = localChangesEpoch;
      entry.asking = true;
      localChanges.set(key, entry);
      void (async () => {
        /** @type {boolean|null} */ let changed = null;
        try {
          const reply = await attrs.send({ type: 'dweb/app-local-changes', appId });
          if (reply?.ok && typeof reply.changed === 'boolean') changed = reply.changed;
        } catch { /* not known: the page claims nothing peerd checked */ }
        entry.asking = false;
        if (dead) return;
        if (epoch === localChangesEpoch) { entry.value = changed; entry.epoch = epoch; }
        // why a redraw for a stale answer too: the next draw asks once more.
        redraw();
      })();
    }
    return entry.epoch === localChangesEpoch || entry.value === true ? entry.value : null;
  };

  const poll = () => { void loadLocal(); void refresh(); void readStatus(); };
  // why only while enabled: with the peer network off Discover sends nothing.
  // Some dweb reads start the host, and the user has not chosen to join.
  const startPolling = () => {
    if (timer) return;
    poll();
    void loadContacts();
    void loadBlocked();
    timer = setInterval(() => { if (!document.hidden) void refresh(); }, POLL_MS);
    localTimer = setInterval(() => { if (!document.hidden) { void loadLocal(); void readStatus(); } }, 4000);
    // why contacts here, not in the poll: another Home tab can save a maker
    // as a contact meanwhile, and the read also walks the audit log.
    onVisible = () => { if (!document.hidden) { poll(); void loadContacts(); void loadBlocked(); forgetLocalChanges(); } };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
  };
  const stopPolling = () => {
    if (timer) clearInterval(timer);
    if (localTimer) clearInterval(localTimer);
    localTimer = timer = null;
    if (onVisible) {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
      onVisible = null;
    }
  };

  // The shipped network choice, enable only: "Not now" and "Turn off" live
  // in Settings and the Network view.
  const enableNetwork = () => {
    if (choiceBusy || choiceRefreshing || choiceError || dead) return;
    const token = ++choiceAttempt;
    choiceBusy = true;
    let finished = false;
    const current = () => !dead && token === choiceAttempt;
    /** @param {string|null} error */
    const settle = (error) => {
      if (!current() || finished) return;
      finished = true;
      choiceBusy = false;
      choiceError = error;
      if (choiceTimer) clearTimeout(choiceTimer);
      void attrs.reconcileState?.()?.catch(() => {});
      redraw();
    };
    // Startup can outlive the settings RPC. Confirm only the persisted
    // authority view, then let the user continue while transport connects.
    const confirm = async () => {
      try {
        const reply = await attrs.send({ type: 'state/get' });
        if (reply?.ok && reply.state?.settings?.dwebChoiceMade === true
            && reply.state.settings.dwebEnabled === true) settle(null);
      } catch { /* the mutation reply can still confirm persistence */ }
      if (current() && !finished) choiceTimer = setTimeout(confirm, 750);
    };
    attrs.send({ type: 'settings/update', patch: { dwebEnabled: true } })
      .then(reply => settle(reply?.ok ? null : CHOICE_ERROR), () => settle(CHOICE_ERROR));
    choiceTimer = setTimeout(confirm, 250);
    redraw();
  };

  const refreshChoice = async () => {
    if (choiceRefreshing) return;
    choiceRefreshing = true;
    const token = ++choiceAttempt;
    redraw();
    try {
      const reply = await attrs.send({ type: 'state/get' });
      if (dead || token !== choiceAttempt || !reply?.ok || !reply.state?.settings) return;
      choiceError = null;
      void attrs.reconcileState?.()?.catch(() => {});
    } catch { /* keep the unconfirmed outcome visible */ }
    finally {
      if (!dead && token === choiceAttempt) { choiceRefreshing = false; redraw(); }
    }
  };

  const retryConnection = async () => {
    if (retrying) return;
    retrying = true;
    redraw();
    try { await attrs.send({ type: 'dweb/base/start' }); }
    catch { /* show the read-back result rather than replaying a mutation */ }
    finally {
      retrying = false;
      await readStatus();
      if (net?.kind !== 'offline') void refresh();
      // why after the read-back: Try again went off while it ran, so focus
      // fell to the body. Land on it if still offline, else on Refresh.
      pendingFocus = { selector: net?.kind === 'offline' ? '.disc-status button' : '.disc-refresh', fallback: 'h1', scroll: null, ifLost: true };
      redraw();
    }
  };

  /** @param {string} appId */
  const announceInstalled = (appId) => {
    // Tell the Library (sibling section) to re-fetch. No shared store between
    // sections, so a page-level CustomEvent is the decoupled bus.
    try { window.dispatchEvent(new CustomEvent('peerd:app-installed', { detail: { appId } })); } catch { /* no-op */ }
  };

  // why: dweb/base/install has no uri dedupe. While a share-link install of
  // the same version runs or stays unconfirmed, a heard install of it could
  // add a second copy.
  /** @param {DwebApp} app */
  const linkHolds = (app) => !!linkPending && linkPending.uri === app.uri;
  // why the mirror: dweb/base/install-address does not see a heard install
  // or update of the same version that runs or stays unconfirmed. A
  // share-link install of it could add a second copy too.
  /** @param {string} uri */
  const heardHolds = (uri) => {
    const active = [...running.values()].find(target => target.uri === uri);
    const unknown = [...unconfirmed.values()].find(target => target.uri === uri);
    return active ? { action: active.action, running: true } : unknown ? { action: unknown.action, running: false } : null;
  };
  // why: a committed share-link install is in the Library before a Library
  // read shows it. Its id stands for the heard card of that version, so that
  // card never offers a second install. Only the card its publisher signed:
  // any peer can sign a card that names this uri.
  /** @param {DwebApp} app */
  const linkedId = (app) => (linkAppId && app.uri && linkPreview?.uri === app.uri && linkPreview.publisher === app.publisher
    ? linkAppId : null);
  // why the mirror: a settled heard install or update is in the Library
  // before a Library read shows it. Its receipt stands for the share-link
  // page of that version, so that page offers Open, as its app page does.
  /** @param {string} uri @returns {string|null} */
  const heardId = (uri) => [...committed.values()].find(target => target.uri === uri)?.appId ?? apps.filter(app => app.uri === uri).map(facts)
    .find(f => f.sameVersion && f.localId)?.localId ?? null;

  /** @param {DwebApp} app */
  const install = async (app) => {
    // why the guard: install is only ever wired to cards that carry a
    // dwapp_id (it keys every record + the busy/installed maps), and an
    // in-flight or unknown install must never be sent twice. Until one
    // Library read lands, an installed app looks new, so wait for it.
    const id = app.dwapp_id;
    if (!id || !localReady || app.runtimeCompatibility?.status === 'unsupported' || unconfirmed.has(id)
        || ['installing', 'updating'].includes(busy[id]) || linkHolds(app) || linkedId(app)) return;
    busy[id] = 'installing';
    running.set(id, { action: 'install', uri: app.uri });
    delete notices[id];
    alertLine = null;
    redraw();
    try {
      // Pass the card's version identity so the installed record can later be
      // matched against newer announces ("Update ready").
      const r = await attrs.send({ type: 'dweb/base/install', uri: app.uri, name: app.name, dwappId: id, slug: app.slug, seq: app.seq, publisher: app.publisher });
      if (r?.ok) {
        busy[id] = 'installed';
        fresh.add(id);
        updatedNow.delete(id);
        if (r.warning === 'audit-write-failed') notices[id] = `Added, but ${AUDIT_FAILED}`;
        installedId[id] = r.app?.id ?? r.appId ?? null;
        if (installedId[id]) {
          committed.set(id, { appId: installedId[id], version_id: app.version_id ?? null, seq: app.seq ?? 0, read: effects.reads, uri: app.uri,
            declared: r.app?.dweb?.declared });
        }
        announceInstalled(/** @type {string} */ (installedId[id]));
        if (route.page === 'app' && route.key === id) pendingFocus = { selector: '.disc-panel .disc-installed', scroll: null, ifLost: true };
        void reloadLocal();
      } else {
        markFailure(id, 'install', app, r);
      }
    } catch { markUnknown(id, 'install', app); }
    finally { running.delete(id); }
    // why no dead guard: the custody maps outlive this mount, so a remounted
    // view must see the settled state now, not on the next poll.
    m.redraw();
  };

  // Update an installed app in place to this newer announced version. With
  // local edits the host answers 'local-changes' and a token; the resend
  // carries the user's explicit strategy, as the Library does.
  /** @param {DwebApp} app @param {string} appId @param {'fork'|'replace'} [strategy] */
  const update = async (app, appId, strategy) => {
    const id = app.dwapp_id;
    if (!id || app.runtimeCompatibility?.status === 'unsupported' || unconfirmed.has(id)
        || ['installing', 'updating'].includes(busy[id])) return;
    const conflictToken = strategy ? liveConflict(app) : undefined;
    if (strategy && conflictToken === undefined) return;
    busy[id] = 'updating';
    running.set(id, { action: 'update', uri: app.uri });
    delete notices[id];
    alertLine = null;
    redraw();
    try {
      const r = await attrs.send({
        type: 'dweb/base/update-app', appId, uri: app.uri, name: app.name, dwappId: id, slug: app.slug, seq: app.seq,
        publisher: app.publisher, ...(strategy ? { strategy, conflictToken } : {}),
      });
      if (r?.ok) {
        busy[id] = 'installed';
        installedId[id] = appId;
        updatedNow.add(id);
        conflicts.delete(id);
        // why: until a Library read that starts after this commit lands, the
        // updated version is the one installed, whatever an older read says.
        committed.set(id, { appId, version_id: app.version_id ?? null, seq: app.seq ?? 0, read: effects.reads, uri: app.uri,
          declared: r.app?.dweb?.declared });
        const warnings = new Set(Array.isArray(r.warnings) ? r.warnings : []);
        if (r.warning) warnings.add(r.warning);
        const warningMessages = [];
        // why the isolates: the fork name holds the card name a peer signed.
        // FSI and PDI keep its direction inside the quotes, and the name loses
        // its own bidi controls first, so none can close the isolate early.
        const forkName = disarmText(r.fork?.name);
        if (forkName) warningMessages.push(`Kept your changed copy as “\u2068${forkName}\u2069” and updated this app.`);
        // why no plain "Updated." here: the installed line says it.
        if (warnings.has('audit-write-failed')) warningMessages.push(`Updated, but ${AUDIT_FAILED}`);
        // why: the host could not stop sharing the old version's files, and it
        // tries again at the next update or delete of this app.
        if (warnings.has('previous-version-cleanup-pending')) {
          warningMessages.push('Peerd still shares the old version. Sharing stops the next time you update or remove this app.');
        }
        if (warningMessages.length) notices[id] = warningMessages.join(' ');
        announceInstalled(appId);
        // why: the Update button is gone. Focus moves to the "Updated." line, as after an install.
        if (route.page === 'app' && route.key === id) pendingFocus = { selector: '.disc-panel .disc-installed', scroll: null, ifLost: true };
        void reloadLocal();
      } else if (r?.error === 'local-changes' && Number.isSafeInteger(r.conflictToken)) {
        conflicts.set(id, { token: r.conflictToken, versionId: app.version_id ?? null });
        delete busy[id];
      } else {
        markFailure(id, 'update', app, r);
      }
    } catch { markUnknown(id, 'update', app); }
    finally { running.delete(id); }
    m.redraw();
  };

  /** @param {string|null} appId @param {string} key */
  const openApp = async (appId, key) => {
    if (!appId) return;
    alertLine = null;
    try {
      const result = await attrs.send({ type: 'apps/open', appId });
      if (result?.outcomeKnown === false) throw new Error('app-open-outcome-unknown');
      if (!result?.ok) alertLine = { key, text: OPEN_FAILED };
    } catch { alertLine = { key, text: OPEN_UNKNOWN, unknown: true }; }
    redraw();
  };

  // The manual Refresh: spin while a one-shot re-sync runs. The background
  // poll stays silent (it would flicker the spinner every tick).
  const manualRefresh = async () => {
    if (refreshing) return;
    refreshing = true;
    redraw();
    await Promise.allSettled([loadLocal(), refresh(), readStatus(), loadContacts(), loadBlocked()]);
    refreshing = false;
    redraw();
  };

  /** @param {string} field @param {string} value */
  const copy = async (field, value) => {
    if (dead || copyState?.status === 'pending') return;
    const attempt = { field, value, status: /** @type {'pending'|'copied'|'failed'} */ ('pending') };
    copyState = attempt;
    if (copyTimer) clearTimeout(copyTimer);
    redraw();
    try {
      await navigator.clipboard.writeText(value);
      if (!dead && copyState === attempt) attempt.status = 'copied';
    } catch {
      if (!dead && copyState === attempt) attempt.status = 'failed';
    } finally {
      if (!dead && copyState === attempt && attempt.status === 'copied') {
        copyTimer = setTimeout(() => { if (copyState === attempt) { copyState = null; redraw(); } }, COPIED_MS);
      }
      redraw();
    }
  };
  // why match the value too: a write that started before the facts changed
  // copied the old value, so it must never label the new one as copied.
  /** @param {string} field @param {string} value @returns {ButtonProps} */
  const copyButton = (field, value) => ({
    label: copyState?.field === field && copyState.value === value && copyState.status === 'copied' ? 'Copied' : 'Copy',
    disabled: copyState?.status === 'pending',
    onclick: () => { void copy(field, value); },
  });
  const copyNote = () => copyState?.status === 'failed' && !copyState.field.startsWith(SHARE)
    ? 'Could not copy. Select the text and copy it yourself.' : null;

  const forgetPending = () => { sessionStorage.removeItem(PENDING_KEY); linkPending = null; };

  // why: a share link must pin its signer and entire app revision, and the
  // summary must echo exactly what was parsed before anything is shown.
  const inspectLink = async () => {
    if (!attrs.enabled || linkBusy) return;
    if (linkPending) { openPage({ page: 'link' }, 'paste'); return; }
    if (net?.kind === 'offline') return;
    linkError = ''; linkPreview = null; linkAppId = null; linkFailure = ''; linkNotice = ''; linkFresh = false;
    let target;
    try { target = immutableAppRoot(linkInput); }
    catch (cause) { linkError = shareLinkError(/** @type {Error} */ (cause).message); return; }
    // why no send: the host refuses a blocked maker's files, so the check would only fail.
    if (blockedDids.has(target.publisher)) { linkError = BLOCKED_LINK; return; }
    const requestEpoch = ++linkEpoch;
    // why the route too: a check can take many seconds. Its page opens only
    // if the user is still where they asked; a page they opened meanwhile
    // stays, and the result is dropped.
    const from = route;
    linkBusy = 'inspect';
    redraw();
    try {
      const reply = await attrs.send({ type: 'dweb/base/inspect-address', address: target.address });
      if (dead || !attrs.enabled || requestEpoch !== linkEpoch) return;
      if (reply?.ok && reply.summary?.address === target.address
          && reply.summary?.uri === target.uri && reply.summary?.publisher === target.publisher
          && reply.summary?.hash === target.hash) {
        const catalog = await attrs.send({ type: 'apps/list' });
        if (dead || !attrs.enabled || requestEpoch !== linkEpoch || route !== from) return;
        if (!catalog?.ok || !Array.isArray(catalog.apps)) throw new Error('catalog-unavailable');
        linkPreview = reply.summary;
        linkAppId = /** @type {LibraryRecord[]} */ (catalog.apps).find(app => app.dweb?.uri === target.uri
          && app.dweb?.hash === target.hash && app.dweb?.publisher === target.publisher)?.id ?? null;
        openPage({ page: 'link' }, 'paste');
      } else {
        // why no host text: the share row has no Technical details to hold it.
        linkError = RUNTIME_CODES.includes(reply?.code) ? 'Peerd could not check this app. This browser cannot run it.'
          : reply?.error === BLOCKED_ERROR ? BLOCKED_LINK
            : 'Peerd could not check this app. The link may be wrong, or the people who have it may be offline. Check the link, then try again.';
      }
    } catch {
      if (requestEpoch === linkEpoch) linkError = 'Peerd could not check this app. Wait until the peer network is connected, then try again.';
    } finally {
      linkBusy = '';
      // why: Check link went off while the check ran, so focus fell to the
      // body. A failure returns it to the link, where the fix is.
      if (linkError) pendingFocus = { selector: LINK_INPUT, scroll: null, ifLost: true };
      redraw();
    }
  };

  // why: an uncertain install may commit after the renderer deadline or a
  // reload. Absence from a catalog read is not a receipt for another install.
  // Only a success or a known failure releases the receipt.
  /** @param {string} address @returns {Promise<LinkOutcome>} */
  const sendLink = async (address) => {
    try {
      const reply = await attrs.send({ type: 'dweb/base/install-address', address });
      if (reply?.ok && typeof reply.app?.id === 'string') {
        sessionStorage.removeItem(PENDING_KEY);
        announceInstalled(reply.app.id);
        return { appId: reply.app.id, notice: reply.warning === 'audit-write-failed' ? `Added, but ${AUDIT_FAILED}` : '' };
      }
      if (reply?.ok === false && reply?.outcomeKnown !== false && reply?.performed !== true
          && !['effect-completed', 'host-lost', 'transport-lost'].includes(reply?.outcomeKind)) {
        sessionStorage.removeItem(PENDING_KEY);
        return { failure: reply?.code === 'install-cancelled' ? 'install-cancelled' : RUNTIME_CODES.includes(reply?.code) && typeof reply.error === 'string' ? reply.error
          : reply.error === BLOCKED_ERROR ? BLOCKED : FAILED };
      }
    } catch { /* no receipt: keep the exact pending address fenced */ }
    return {};
  };
  /** @param {NonNullable<DiscoverEffects['link']>} link */
  const followLink = async (link) => {
    const { appId, notice, failure } = await link.outcome;
    if (dead) return;
    linkBusy = '';
    if (appId || failure) {
      // why keep the target: after a remount the receipt is all the page
      // knows about this app, and the page must stay to offer Open or Try again.
      if (linkPending) linkPreview ??= { ...linkPending, name: null };
      linkPending = null;
    }
    if (appId) {
      linkAppId = appId;
      linkCommittedRead = effects.reads;
      linkFresh = true;
      linkNotice = notice ?? '';
      if (route.page === 'link') pendingFocus = { selector: '.disc-panel .disc-installed', scroll: null, ifLost: true };
      // why: the heard page of this app reads the Library. Read it again, so
      // that page keeps the app after the user enters another link.
      void reloadLocal();
    }
    if (failure) linkFailure = failure;
    redraw();
  };
  const installLink = async () => {
    if (!attrs.enabled || net?.kind === 'offline' || linkBusy || linkPending || !linkPreview || heardHolds(linkPreview.uri)) return;
    const target = immutableAppRoot(linkInput);
    if (target.address !== linkPreview.address) return;
    linkPending = target;
    // Persist BEFORE sending so reload keeps its UI receipt; the host owns cross-tab deduplication.
    try { sessionStorage.setItem(PENDING_KEY, target.address); }
    catch { linkPending = null; linkFailure = RECEIPT_FAILED; return; }
    linkBusy = 'install'; linkFailure = ''; linkNotice = '';
    redraw();
    // why in the effects: the page says "You can leave this page. The install
    // keeps going." A view mounted while it runs follows the same outcome.
    const link = { address: target.address, outcome: sendLink(target.address) };
    effects.link = link;
    await followLink(link);
    if (effects.link === link) effects.link = null;
  };

  const reconcileLink = async (quiet = false) => {
    if (!linkPending || linkBusy) return;
    const pending = linkPending;
    linkBusy = 'reconcile'; linkNotice = '';
    redraw();
    try {
      const result = await attrs.send({ type: 'apps/list' });
      const match = result?.ok && Array.isArray(result.apps) && /** @type {LibraryRecord[]} */ (result.apps).find(app =>
        app.dweb?.uri === pending.uri && app.dweb?.hash === pending.hash
        && app.dweb?.publisher === pending.publisher);
      // why keep the target: after a reload the receipt is all the page
      // knows about this app, and the page must stay to offer Open. The
      // Library read shows it on its heard page too, as after an install.
      if (match && typeof match.id === 'string') {
        linkPreview ??= { ...pending, name: null }; linkAppId = match.id; linkCommittedRead = effects.reads; linkFresh = true; forgetPending(); void reloadLocal();
      } else if (!quiet) linkNotice = 'Peerd still cannot tell if the install finished. It may still finish by itself. Install stays off until Peerd knows.';
    } catch { if (!quiet) linkNotice = 'Peerd could not read your Library. Check again in a moment.'; }
    finally { linkBusy = ''; redraw(); }
  };

  /** @param {boolean} cancelled */
  const checkLink = async (cancelled) => {
    if (!linkPending || linkBusy) return;
    if (!cancelled) return reconcileLink(true);
    linkPreview ??= { ...linkPending, name: null };
    forgetPending();
    linkFailure = 'install-cancelled';
    linkNotice = '';
  };

  // why openApp: the share-link page says what the app page says.
  /** @param {string|null} appId */
  const openLinkApp = async (appId) => {
    if (!appId || linkBusy) return;
    linkBusy = 'open';
    redraw();
    try { await openApp(appId, 'link'); } finally { linkBusy = ''; redraw(); }
  };

  // The route. Home holds it as a tail and, in the browser shell, writes it
  // to the address, so Back, Forward and a reload work. A shared link is never
  // in the tail. Leaving the root keeps its scroll and the tile that opened
  // the page, so the Back link can return both.
  /** @param {Route} of */
  const tailOf = (of) => discoverTail({
    page: of.page, id: of.page === 'app' ? of.key : of.page === 'maker' ? of.did : '',
  });
  // why the history entry: Back returns to the entry that holds the search and
  // the scroll, and a click on the Discover tile makes a new entry with none.
  // Only the browser shell writes an entry for each page.
  const entryKey = () => {
    if (attrs.entryKey) return attrs.entryKey();
    if (!browser) return null;
    const key = /** @type {{navigation?: {currentEntry?: {key?: unknown}|null}}} */ (globalThis).navigation?.currentEntry?.key;
    return typeof key === 'string' ? key : null;
  };
  /** @param {string} tail */
  const memoryKey = (tail) => entryKey() ?? (tail ? `tail:${tail}` : null);
  const remember = () => {
    if (!routed() || !heldKey) return;
    memory.delete(heldKey);
    memory.set(heldKey, { tail: tailOf(route), query, pill, scroll: scrollHost()?.scrollTop ?? 0, limit, makerLimit, featureTurn });
    if (memory.size > MEMORY_MAX) memory.delete(/** @type {string} */ (memory.keys().next().value));
  };
  // Tell Home the page on screen. Home ignores a tail that it holds.
  /** @param {boolean} [replace] */
  const publish = (replace = false) => {
    if (!routed()) return;
    const tail = tailOf(route);
    attrs.onRoute?.(tail, { replace });
    heldKey = memoryKey(tail);
    restoreScroll = null;
  };
  // A page that Home names: Back, Forward, a reload, a fragment navigation, or
  // App details in the Library. Correct obsolete links in place.
  /** @param {string} tail @param {boolean} [moved] false at mount, where Home places focus */
  const showTail = (tail, moved = true) => {
    remember();
    const { page, id } = parseDiscoverRoute(tail);
    /** @type {Route} */ const next = page === 'app' ? { page, key: id } : page === 'maker' ? { page, did: id }
      : page === 'link' ? { page } : { page: 'root' };
    if (route.page === 'link' && next.page !== 'link' && (browser || !linkPending)) shareOpen = false;
    if (next.page !== 'app' || pageApp?.dwapp_id !== next.key) pageApp = null;
    route = next;
    origin = null; techOpen = false; copyState = null; alertLine = null; shareFor = null; makerFrom = null;
    closeMakerParts(next);
    forgetLocalChanges();
    if (next.page === 'maker') { void loadContacts(); void loadBlocked(); }
    if (tail && page === 'root') publish(true);
    else heldKey = memoryKey(tail);
    const held = heldKey ? memory.get(heldKey) : undefined;
    // why the tail too: outside the browser shell every page has one entry.
    const kept = held?.tail === tailOf(next) ? held : null;
    query = kept?.query ?? ''; pill = kept?.pill ?? 'all'; featureTurn = kept?.featureTurn ?? 0;
    limit = kept?.limit ?? EXPLORE_WINDOW; makerLimit = kept?.makerLimit ?? EXPLORE_WINDOW; orderedIds = [];
    restoreScroll = kept?.scroll ?? 0;
    // why ifLost: the control that had focus can be on the page that left.
    pendingFocus = moved ? { selector: null, fallback: 'h1', scroll: null, ifLost: true } : null;
  };
  // What the New tab hands over: a shared link to check, or a search.
  /** @param {unknown} handoff */
  const takeHandoff = (handoff) => {
    const { link, query: text } = /** @type {{link?: unknown, query?: unknown}} */ (handoff);
    const held = !!linkPending || linkBusy === 'receipt';
    if (typeof link === 'string') {
      shareOpen = true;
      if (!held) {
        linkInput = link; linkEpoch++; linkPreview = null; linkAppId = null;
        linkError = ''; linkFailure = ''; linkNotice = ''; linkFresh = false;
        pendingFocus = { selector: LINK_INPUT, scroll: null };
        // why after this draw: the check draws again when it starts.
        void Promise.resolve().then(() => { if (!dead) void inspectLink(); });
      }
    } else if (typeof text === 'string') setQuery(text);
    else return;
    if (route.page !== 'root' && !(held && route.page === 'link')) {
      remember();
      route = { page: 'root' };
      origin = null;
      publish();
    }
  };
  // why not a block in flight: its outcome still lands, on whatever page is open.
  // why a save that runs or failed, or whose outcome is not known, stays for
  // its maker's page: Back keeps it, and only that page can say how it ended.
  /** @param {Route} next */
  const closeMakerParts = (next) => {
    const same = next.page === 'maker' ? next.did : null;
    menuOpen = false;
    if (!(renaming?.did === same && (renaming.busy || renaming.failed || renaming.locked))) renaming = null;
    if (renameUnknown?.did !== same) renameUnknown = null;
    if (!blockBusy) { blockFor = null; blockIssue = null; }
  };
  /** @param {Route} next @param {string} originKey */
  const openPage = (next, originKey) => {
    remember();
    if (route.page === 'root') origin = { key: originKey, scroll: scrollHost()?.scrollTop ?? 0 };
    route = next;
    techOpen = false;
    copyState = null;
    alertLine = null;
    missingNotif = null;
    shareFor = null;
    makerFrom = null;
    closeMakerParts(next);
    forgetLocalChanges();
    publish();
    pendingFocus = { selector: '.disc-back', scroll: 0 };
  };
  /** @param {DwebApp} app @param {string} [originKey] */
  const openAppPage = (app, originKey) => {
    if (!app.dwapp_id) return;
    // Never retain an old sharing count on the fallback snapshot; if the live
    // card disappears while details are open, the URI must be re-checked.
    pageApp = { ...app, peopleSharing: null };
    openPage({ page: 'app', key: app.dwapp_id }, originKey ?? app.dwapp_id);
  };
  /** @param {string} did @param {string} name the page it opens from */
  const openMaker = (did, name) => {
    const from = route;
    openPage({ page: 'maker', did }, did);
    makerLimit = EXPLORE_WINDOW;
    makerFrom = { route: from, name };
    void loadContacts();
    void loadBlocked();
  };
  const goBack = () => {
    remember();
    if (route.page === 'maker' && makerFrom) {
      route = makerFrom.route;
      makerFrom = null;
      techOpen = false;
      copyState = null;
      alertLine = null;
      publish();
      // why the maker link: it opened the maker page, so Back lands there.
      pendingFocus = { selector: '.disc-app-maker', fallback: 'h1', scroll: null };
      return;
    }
    // why always in the browser shell: there the link form is a dialog over
    // the page, and Back must return to the page, not under a dialog.
    if (route.page === 'link' && (browser || !linkPending)) shareOpen = false;
    const key = origin?.key ?? null;
    route = { page: 'root' };
    techOpen = false;
    copyState = null;
    alertLine = null;
    shareFor = null;
    publish();
    // why the heading as fallback: the tile may be gone (filtered, past the
    // window, or no longer heard). The heading lands focus at the top of the
    // root, as home.js does for a view change.
    pendingFocus = {
      selector: key === 'paste' ? (shareOpen ? '.disc-start-form button' : '[data-paste-link]')
        : key ? `[data-key="${CSS.escape(key)}"] .disc-tile-open` : null,
      fallback: 'h1',
      scroll: origin?.scroll ?? 0,
    };
    origin = null;
  };
  const openShare = () => { shareOpen = true; pendingFocus = { selector: LINK_INPUT, scroll: null }; };
  // why the focus moves: the dialog is modal, so focus goes in, and Close,
  // Escape or a click outside returns it to the Share button.
  /** @param {string} key */
  const openShareDialog = (key) => { shareFor = key; pendingFocus = { selector: '[data-share-copy]', scroll: null }; };
  const closeShareDialog = () => { shareFor = null; pendingFocus = { selector: '[data-share-open]', scroll: null }; };
  // why the epoch: a check still running must not open its page after the
  // row closed. The typed link stays for the next open, as after Back.
  // why the receipt error stays: it says to reload, and nothing else on the page does.
  const closeShare = () => {
    linkEpoch++; shareOpen = false;
    if (linkBusy !== 'receipt') linkError = '';
    pendingFocus = { selector: '[data-paste-link]', scroll: null };
  };

  // The maker menu. Escape, Cancel and a finished name return focus to its
  // button, as the Library's menu does.
  const MENU_BUTTON = '[data-maker-menu]';
  /** @param {boolean} refocus */
  const closeMenu = (refocus) => {
    if (!menuOpen) return;
    menuOpen = false;
    if (refocus) pendingFocus = { selector: MENU_BUTTON, scroll: null };
  };
  /** @param {string} did */
  const startRename = (did) => {
    menuOpen = false;
    renaming = { did, value: contactNames.get(did) ?? '', busy: false, failed: false, locked: false, sawLocked: false };
    renameUnknown = null;
    pendingFocus = { selector: '.disc-rename input', scroll: null };
  };
  const cancelRename = () => { renaming = null; pendingFocus = { selector: MENU_BUTTON, scroll: null }; };
  // why one write and then a read, never a replay: a lost reply may have saved it.
  /** @param {string} did */
  const saveName = async (did) => {
    const form = renaming;
    const name = form?.value.trim() ?? '';
    if (!form || form.did !== did || form.busy || !name) return;
    form.busy = true; form.failed = false; form.locked = false;
    redraw();
    /** @type {'done'|'failed'|'unknown'|'locked'} */ let outcome = 'unknown';
    /** @type {string|null} */ let kept = null;
    try {
      const reply = await attrs.send({ type: 'contacts/set', did, name });
      if (reply?.error === 'vault-locked' && reply?.outcomeKnown !== false) {
        outcome = 'locked';
      } else {
        outcome = effectOutcome(reply);
        kept = typeof reply?.contact?.name === 'string' ? reply.contact.name : null;
      }
    } catch { /* unknown */ }
    if (dead || renaming !== form) return;
    form.busy = false;
    if (outcome === 'locked') {
      form.locked = true;
      form.sawLocked = attrs.vaultLocked === true;
      const refreshed = attrs.reconcileState?.();
      attrs.onRequireUnlock?.('contact', { refreshed: !!refreshed });
      if (refreshed) {
        void Promise.resolve(refreshed).then((reply) => {
          if (dead || renaming !== form || !form.locked) return;
          const state = /** @type {{ok?:boolean, state?:{vault?:{initialized?:boolean, locked?:boolean}}}} */ (reply);
          if (state?.ok && state.state?.vault) {
            const locked = !state.state.vault.initialized || state.state.vault.locked === true;
            if (locked) form.sawLocked = true;
            else form.locked = false;
            redraw();
          }
        }).catch(() => {});
      }
    } else if (outcome === 'failed') {
      form.failed = true;
      // why Save: the line says to try again, as Block does in its confirm.
      pendingFocus = { selector: '.disc-rename button[type="submit"]', scroll: null, ifLost: true };
    } else {
      renaming = null;
      // why the reply's name, else the store's form of it: a read shows the name as the store saved it.
      if (outcome === 'done') { contactsChanged = contactReads; contactNames = new Map(contactNames).set(did, kept ?? savedNameForm(name)); }
      else { renameUnknown = { did, name: savedNameForm(name) }; void loadContacts(); }
      pendingFocus = { selector: MENU_BUTTON, scroll: null, ifLost: true };
    }
    redraw();
  };

  // The block confirm. It opens on Cancel, and Escape or Cancel returns focus
  // to the menu button. A block is one write; Check again only reads.
  /** @param {string} did */
  const askBlock = (did) => {
    menuOpen = false; renaming = null; blockFor = did; blockIssue = null;
    pendingFocus = { selector: '[data-block-cancel]', scroll: null };
  };
  const cancelBlock = () => {
    if (blockBusy) return;
    blockFor = null; blockIssue = null;
    pendingFocus = { selector: MENU_BUTTON, scroll: null };
  };
  /** @param {string} did @param {'done'|'failed'|'unknown'} outcome */
  const settleBlock = (did, outcome) => {
    if (outcome === 'done') {
      blockedChanged = blockedReads;
      applyBlocked(new Set([...blockedDids, did]));
      blockFor = null; blockIssue = null;
      // why: Back would return to an app of theirs, and their apps left Discover.
      if (route.page === 'maker' && route.did === did) makerFrom = null;
      pendingFocus = { selector: '.disc-blocked', scroll: null };
    } else {
      blockIssue = outcome;
      // why no ifLost: while it ran, focus could only rest on the dialog.
      pendingFocus = { selector: outcome === 'unknown' ? '[data-block-check]' : '[data-block-confirm]', scroll: null };
    }
  };
  // why the dialog takes focus: every control in it goes off while a block or
  // a check runs, and focus must not fall to the page behind the modal.
  const holdBlockFocus = () => { pendingFocus = { selector: '.disc-block-dialog', scroll: null }; };
  /** @param {string} did */
  const blockMaker = async (did) => {
    if (blockBusy || blockFor !== did) return;
    blockBusy = true; blockIssue = null;
    holdBlockFocus();
    redraw();
    /** @type {'done'|'failed'|'unknown'} */ let outcome = 'unknown';
    try { outcome = effectOutcome(await attrs.send({ type: 'dweb/peer-block', did })); } catch { /* unknown */ }
    blockBusy = false;
    if (dead) return;
    settleBlock(did, outcome);
    redraw();
  };
  // why a read that starts after the block reply: the stored list is the
  // receipt. It names the maker, or the block did not happen.
  /** @param {string} did */
  const checkBlock = async (did) => {
    if (blockBusy || blockFor !== did) return;
    blockBusy = true;
    holdBlockFocus();
    redraw();
    await blockedInFlight;
    const read = await loadBlocked();
    blockBusy = false;
    if (dead) return;
    if (read) settleBlock(did, blockedDids.has(did) ? 'done' : 'failed');
    else pendingFocus = { selector: '[data-block-check]', scroll: null };
    redraw();
  };
  // why: Show more goes away after the last batch, and the new tiles start
  // where it stood.
  /** @param {DwebApp} app */
  const focusTile = (app) => { pendingFocus = { selector: `[data-key="${CSS.escape(app.dwapp_id ?? '')}"] .disc-tile-open`, scroll: null }; };
  // A "New app to install" notification names its dwapp_id. The click is an
  // explicit request, so an app already in the heard list opens from any
  // page, a restored share-link page too. The bell can be clicked before the
  // next poll hears that card: then the first heard read that starts after
  // the click answers it, success or failure. It opens the page only if it
  // hears the app and the user is still where the click left them. A failed
  // read or any navigation drops the request, so a card heard later never
  // swaps a page under the user. Answered once, then cleared.
  /** @param {{key:string, epoch:number, route:Route, answered:boolean}} ask @param {DwebApp|null|undefined} target @param {boolean} [checked] */
  const settleKey = (ask, target, checked = false) => {
    ask.answered = true;
    if (target && route === ask.route) {
      missingNotif = null;
      openAppPage(target);
    } else if (route === ask.route) {
      if (net?.kind === 'offline') missingNotif = 'offline';
      else if (checked) missingNotif = 'missing';
    }
    notifKey = null;
    attrs.onOpenKey?.();
  };
  /** @param {string|null|undefined} key */
  const answerKey = (key) => {
    if (!attrs.enabled || !key) { keyAsk = null; return; }
    if (keyAsk?.key === key) {
      if (!keyAsk.answered && route !== keyAsk.route) settleKey(keyAsk, null, false);
      return;
    }
    const ask = { key, epoch: refreshEpoch, route, answered: false };
    keyAsk = ask;
    const heard = apps.find(app => app.dwapp_id === key);
    if (heard) { settleKey(ask, heard, true); return; }
    // why after the read in flight: it started before the request.
    void (refreshInFlight ?? Promise.resolve()).then(() => { if (!dead && attrs.enabled && keyAsk === ask) void refresh(); });
  };
  const rootOf = () => rootView({
    enabled: attrs.enabled, net, heardCount: apps.length, loading, failed: heardFailed,
  });
  /** @param {Pill} next */
  const selectPill = (next) => {
    pill = next; limit = EXPLORE_WINDOW; orderedIds = [];
  };
  /** @param {string} value */
  const setQuery = (value) => { query = value; limit = EXPLORE_WINDOW; orderedIds = []; };
  const clearFilters = () => {
    query = ''; pill = 'all'; limit = EXPLORE_WINDOW; orderedIds = [];
    pendingFocus = { selector: '.disc-search', fallback: 'h1', scroll: null };
  };

  // why the Library too: the host names the user's key only while it runs. A
  // share from this device marks its record (dweb.local), and an install never
  // does, so the maker of that record is the user.
  const ownDid = () => myDid ?? records.find(record => record?.dweb?.local === true && typeof record.dweb.publisher === 'string')
    ?.dweb?.publisher ?? null;

  /** @param {DwebApp} app */
  const facts = (app) => {
    const id = app.dwapp_id ?? '';
    const tracked = committed.get(id) ?? installedByDwappId.get(id);
    const linked = linkedId(app);
    // why the publisher in the uri: any peer can sign a card that names
    // another maker's uri. Only a card under its own publisher stands for the
    // Library record at that uri, as the share-link page borrows a name only
    // from the card its publisher signed.
    const byUri = app.uri && app.publisher && app.uri.startsWith(`peerd://${app.publisher}/`) ? installedByUri.get(app.uri) ?? null : null;
    const localId = installedId[id] || byUri || tracked?.appId || linked || null;
    // why: until the Library shows the app, a share-link install of it decides
    // its state here too: running, or unconfirmed with Check again.
    const held = !localId && linkHolds(app);
    const self = ownDid();
    return {
      id, localId,
      // why: the Library can hold another version of this app. Only this
      // version may be called "this version" or flagged as unable to run.
      // The catalog's version decides, as it does for an update offer.
      sameVersion: tracked ? !!app.version_id && tracked.version_id === app.version_id
        : !!installedId[id] || !!byUri || !!linked,
      updatable: !!tracked && !!app.version_id
        && app.version_id !== tracked.version_id && (app.seq ?? 0) > (tracked.seq ?? 0),
      uncertain: unconfirmed.has(id) || (held && linkBusy !== 'install'),
      incompatible: app.runtimeCompatibility?.status === 'unsupported',
      mine: (!!self && (app.publisher === self || app.from === self))
        || (!!localId && records.find(record => record.id === localId)?.dweb?.local === true),
      state: held ? (linkBusy === 'install' ? 'installing' : UNKNOWN) : busy[id],
    };
  };
  // why bound to the version: the token answers one update offer, as in the
  // Library. Once the Library holds that version, or peers announce another
  // one, the offer is gone and so is its token.
  /** @param {DwebApp} app @returns {number|undefined} */
  const liveConflict = (app) => {
    const entry = conflicts.get(app.dwapp_id ?? '');
    return entry && entry.versionId === (app.version_id ?? null) && facts(app).updatable ? entry.token : undefined;
  };
  const pruneConflicts = () => {
    for (const id of conflicts.keys()) {
      const app = apps.find(a => a.dwapp_id === id);
      if (!app || liveConflict(app) === undefined) conflicts.delete(id);
    }
  };
  // why: a pending mutation must remain visible until its receipt resolves,
  // even if polling already finds it in the Library. Unknown is not absent.
  /** @param {DwebApp} app */
  const pending = (app) => {
    const id = app.dwapp_id;
    return !!id && (unconfirmed.has(id) || !!notices[id] || liveConflict(app) !== undefined
      || ['installing', 'updating'].includes(busy[id]));
  };
  // why the commit first: until a Library read that starts after an install
  // or update lands, its reply is the record of the version installed.
  /** @param {DwebApp} app @param {string} localId */
  const installedDeclared = (app, localId) => {
    const commit = committed.get(app.dwapp_id ?? '');
    return verifiedDeclared(commit?.appId === localId ? commit.declared
      : records.find(record => record.id === localId)?.dweb?.declared, app.version_id);
  };
  /** @param {string|undefined} did */
  const makerOf = (did) => typeof did === 'string'
    ? { name: contactNames.get(did) ?? null, key: shortKey(did), you: did === ownDid() } : null;
  /** @param {DwebApp} app */
  const nameOf = (app) => app.name || (app.dwapp_id ?? '').slice(0, 12);
  // why the Library record: pictures exist only for apps on this computer.
  // Without a record the mark is the first letter of the name.
  /** @param {string|null} localId @param {string} name */
  const artOfRecord = (localId, name) => {
    const record = localId ? records.find(row => row.id === localId) : null;
    return record ? { id: record.id, art: record.art, thumbnail: record.thumbnail, name } : { name };
  };
  // why the same version only: the picture of another version is not this app's picture.
  /** @param {DwebApp} app */
  const artOf = (app) => {
    const f = facts(app);
    return artOfRecord(f.sameVersion ? f.localId : null, nameOf(app));
  };

  /**
   * `row`: a row on the maker page, which already names the maker.
   * @param {DwebApp} app @param {boolean} offline @param {boolean} [row] @param {boolean} [contact]
   */
  const appTileProps = (app, offline, row = false, contact = false) => {
    const f = facts(app);
    const action = offline ? /** @type {const} */ ({ kind: 'open' }) : tileAction({
      incompatible: f.incompatible, busy: f.state, uncertain: f.uncertain,
      installed: !!f.localId, sameVersion: f.sameVersion, updatable: f.updatable, mine: f.mine,
    });
    const name = nameOf(app);
    const maker = makerOf(app.publisher);
    // why distinct keys: Back returns to the card that opened the page.
    const key = contact ? `contact:${f.id}` : f.id;
    const onOpen = () => openAppPage(app, key);
    // why the offline grid too: it lists only what the Library holds.
    const where = offline || f.localId
      ? `In your Library${action.kind === 'update' ? ' · new version ready' : ''}` : null;
    return {
      key, name, art: artOfRecord(f.sameVersion ? f.localId : null, name),
      browser, maker,
      meta: where ?? (row ? kbLabel(app.size) : makerMeta(maker, kbLabel(app.size))),
      description: app.description,
      error: rootAlert(key, true),
      // why keyed by kind: a poll can turn a focused Open into Update, or
      // "See app" into Open. A new node drops the focus, so one key press
      // never runs an action the user did not choose.
      action: keyedParts({ [action.kind]: actionView(action, {
        onOpen: () => { void openApp(f.localId, key); },
        onReview: onOpen,
        onUpdate: () => { onOpen(); if (f.localId) void update(app, f.localId); },
      }) }),
      onOpen,
    };
  };

  // why the Library's apps of a blocked maker too: they stay in the Library
  // (and in Your apps), but leave Discover with the rest of their apps.
  /** @returns {DwebApp[]} */
  const offlineApps = () => withoutBlocked(libraryPeerApps(records, heardCache), blockedDids);

  /** @param {DwebApp} app */
  const hasUpdate = (app) => {
    const f = facts(app);
    return updateOffer({ installed: !!f.localId, updatable: f.updatable, mine: f.mine, incompatible: f.incompatible }) === 'update';
  };
  /** @param {DwebApp[]} list @param {boolean} offline */
  const ordered = (list, offline) => {
    const candidates = pillFilter(list, pill, { updatable: app => !offline && hasUpdate(app), pending, contacts: contactNames });
    const balanced = exploreOrder(candidates, { query, seed, names: contactNames });
    const byId = new Map(balanced.map(app => [app.dwapp_id, app]));
    const ids = orderedIds.filter(id => byId.has(id));
    const known = new Set(ids);
    for (const app of balanced) if (app.dwapp_id && !known.has(app.dwapp_id)) ids.push(app.dwapp_id);
    // why online only: the offline grid holds only Library apps. Kept, its
    // order would move them ahead of the rest when the network returns.
    if (!offline) orderedIds = ids;
    return ids.map(id => /** @type {DwebApp} */ (byId.get(id)));
  };

  const toLibrary = () => attrs.onLibrary?.();
  const libraryButton = () => secondaryButton({ label: 'Go to Library', onclick: toLibrary });
  /** @param {() => void} onclick */
  const showMore = (onclick) => secondaryButton({ label: 'Show more', onclick, attrs: { class: 'disc-more' } });
  /** @param {boolean} inStatus */
  const pasteButton = (inStatus) => m('button.secondary', {
    type: 'button', class: inStatus ? '' : 'disc-btn', 'data-paste-link': '', onclick: openShare,
  }, [browser ? browserIcon('link') : null, 'Open a shared link']);
  const linkForm = () => ({
    value: linkInput,
    inputDisabled: !!linkPending || linkBusy === 'receipt',
    checkDisabled: !attrs.enabled || !!linkBusy || (!linkPending && (!linkInput || net?.kind === 'offline')),
    status: linkPending ? (linkBusy === 'install' ? KEEPS_GOING : RECEIPT_HELD) : linkBusy === 'inspect' ? CHECKING_LINK : null,
    note: !attrs.enabled ? NETWORK_OFF : (!linkPending && net?.kind === 'offline' ? NEEDS_NETWORK : null),
    error: linkError,
    onCancel: linkPending || linkBusy === 'receipt' ? null : closeShare,
    oninput: (/** @type {string} */ value) => {
      linkInput = value; linkEpoch++; linkPreview = null; linkAppId = null;
      linkError = ''; linkFailure = ''; linkNotice = ''; linkFresh = false;
    },
    onCheck: () => { void inspectLink(); },
  });
  const openShareRow = () => shareRow(linkForm());
  // why locked: a held receipt keeps the form, as the share row does. View app
  // then opens the page of that install, which says how it ended.
  // why View app stays on while locked: it is the only way out of the dialog,
  // and the page of the install opens while the install runs too.
  // why no lock with the network off: that page cannot open then, and a
  // locked dialog would cover Turn on.
  const openLinkDialog = () => {
    const locked = !!linkPending && attrs.enabled;
    return linkDialog({
      ...linkForm(), locked, onClose: closeShare,
      ...(locked ? { checkDisabled: false, onCheck: () => openPage({ page: 'link' }, 'paste') } : {}),
    });
  };

  const feed = () => attrs.notifications ?? peerNotifications;
  // why seen on close: the count button shows only unread items, so it stays
  // while its list is open.
  /** @param {boolean} refocus */
  const closeNotifs = (refocus) => {
    if (!notifsOpen) return;
    notifsOpen = false;
    feed().markAllSeen();
    if (refocus) pendingFocus = { selector: '[data-notifs]', fallback: 'h1', scroll: null };
  };
  // why only an app opens: Discover has the app page. A new person is on
  // another page, which this view cannot open.
  const notifsButton = () => {
    const count = browser ? feed().unseen() : 0;
    if (!count && !notifsOpen) return null;
    return notificationsButton({
      count, open: notifsOpen,
      items: feed().list().map(item => ({
        id: item.id, title: item.title, body: item.body,
        onOpen: item.link === 'discover' && item.key ? () => { closeNotifs(false); notifKey = item.key ?? null; } : null,
      })),
      onToggle: () => { if (notifsOpen) closeNotifs(true); else notifsOpen = true; },
      onClose: closeNotifs,
    });
  };
  const heardError = () => heardFailed
    ? m('p.error', { role: 'alert', 'aria-live': 'assertive' }, 'Peerd could not check for new apps. Try again in a moment.')
    : null;
  /** @param {boolean} [offline] */
  const missingNotifBanner = (offline = false) => missingNotif
    ? m('.disc-missing-notif', { role: 'status', 'aria-live': 'polite' }, [
        m('span', offline
          ? 'That app cannot be opened while the peer network is offline.'
          : missingNotif === 'offline'
            ? 'That app could not be opened while offline.'
            : 'That app is no longer listed in Discover.'),
        m('button.secondary', {
          type: 'button',
          disabled: offline ? retrying : refreshing,
          onclick: () => {
            missingNotif = null;
            void (offline ? retryConnection() : manualRefresh());
          },
        }, offline ? (retrying ? 'Connecting…' : 'Try again') : 'Refresh'),
      ])
    : null;
  /** @param {string} [key] @param {boolean} [small] */
  const rootAlert = (key, small = false) => alertLine && (!key || alertLine.key === key)
    ? m(small ? 'p.type-small' : 'p', { class: alertLine.unknown ? 'type-body-sm' : 'error', role: alertLine.unknown ? 'status' : 'alert' }, alertLine.text) : null;
  // why not a Your apps line: that row shows its own, next to its Open.
  const strayAlert = () => alertLine?.key.startsWith(YOURS) ? null : rootAlert();
  /** @param {boolean} offline */
  const libraryLine = (offline) => {
    const note = libraryStatus({ ready: localReady, failed: localFailed, offline });
    return note ? m('p.type-small.disc-footnote', { role: 'status' }, note) : null;
  };
  // why the network-on roots only: with the network off Discover sends
  // nothing, so it has no Library read to show.
  const yoursRow = () => {
    const { apps: mine, total } = yourApps(records, YOURS_MAX);
    return mine.length ? yourAppsRow({
      apps: mine.map(app => ({
        id: app.id, name: app.name, art: artOfRecord(app.id, app.name),
        onOpen: () => { void openApp(app.id, `${YOURS}${app.id}`); }, error: rootAlert(`${YOURS}${app.id}`, true),
      })),
      onMore: total > mine.length ? toLibrary : null,
    }) : null;
  };

  const startView = () => m('.disc-home.disc-view.disc-start-view', { key: 'start' }, [
    m('header.disc-intro', [
      m('h1.type-hero', 'Discover'),
      m('p.type-body', 'Small apps that people share with each other. They run in your browser, and nothing installs until you choose.'),
    ]),
    m('ul.disc-start-list', [
      startRow({
        icon: 'globe', title: 'See apps other people share',
        text: 'Turn on the peer network to connect straight to other people who use Peerd. There is no central store.',
        note: 'It uses some internet and storage, and other people can see your network address. Your files, chats and keys stay private.',
        action: secondaryButton({
          label: 'Turn on', onclick: enableNetwork, disabled: choiceBusy || !!choiceError,
          attrs: { 'data-network-choice': 'enable', 'aria-label': 'Turn on the peer network' },
        }),
        extra: choiceError ? [
          m('p.error', { role: 'alert' }, choiceError),
          secondaryButton({ label: choiceRefreshing ? 'Checking…' : 'Check again', onclick: () => { void refreshChoice(); }, disabled: choiceRefreshing }),
        ] : null,
      }),
      shareOpen && !browser ? openShareRow() : startRow({
        icon: 'ext', title: 'Open an app a friend sent you',
        text: 'Paste the link they shared. You can look at the app before you install it. This needs the peer network.',
        action: pasteButton(false),
      }),
    ]),
    shareOpen && browser ? openLinkDialog() : null,
    noteBox({ icon: 'lock', text: 'Apps run in their own tab and cannot reach the internet by themselves. You can remove an app from your Library at any time.' }),
  ]);

  // why one key for every root while the network is on: a poll can swap the
  // looking, empty, grid and offline roots under the user. Each named part
  // keeps its DOM node across the swap, so focus and typed text in the status
  // row, the share row and the search stay put.
  /** @param {Record<string, unknown>} parts */
  const rootFrame = (parts) => m('.disc-home.disc-view', { key: 'root' }, keyedParts(parts));
  const shareList = () => !shareOpen ? null : browser ? openLinkDialog() : m('ul.disc-start-list', openShareRow());

  // why the status row when connected: a failed heard read keeps this root
  // with peers linked, and "Looking for people…" would then be false. The
  // share row sits under the head, as on the other roots, so it never jumps.
  // why Open a shared link here only without the status row: that row has its own.
  // why the looking line titles the waiting block: its text goes on from it.
  const lookingView = () => {
    const connected = net?.kind === 'connected';
    return rootFrame({
      title: m('h1.type-page-title', 'Discover'),
      status: connected ? statusFor('connected') : null,
      heardError: heardError(),
      missingNotif: missingNotifBanner(),
      share: shareList(),
      yours: yoursRow(),
      waiting: emptyState({
        title: connected ? undefined : LOOKING, waiting: !connected,
        text: 'This can take a minute.',
        actions: [shareOpen || connected ? null : pasteButton(false)],
      }),
    });
  };

  /** @param {'connected'|'offline'} kind */
  const statusFor = (kind) => {
    const line = statusLine({ browser, offline: kind === 'offline', connected: net?.kind === 'connected' });
    if (!line) return null;
    if (line === 'looking') return statusRow({ text: LOOKING, count: null, buttons: {} });
    if (line === 'offline') {
      return statusRow({ text: 'Peer network is offline', count: null, buttons: {
        retry: m('button.secondary', { type: 'button', disabled: retrying, onclick: () => { void retryConnection(); } }, retrying ? 'Connecting…' : 'Try again'),
      } });
    }
    return statusRow({
      text: net?.kind === 'connected' ? peerCountLabel(net.linked) : LOOKING,
      count: apps.length ? appCountLabel(apps.length) : null,
      buttons: {
        // why not in the browser shell: there the head always has it.
        paste: browser || shareOpen || apps.length ? null : pasteButton(true),
        refresh: refreshButton({ spinning: refreshing, onclick: () => { void manualRefresh(); } }),
      },
    });
  };

  const emptyView = () => rootFrame({
    title: m('h1.type-page-title', 'Discover'),
    status: statusFor('connected'),
    missingNotif: missingNotifBanner(),
    alert: strayAlert(),
    share: shareList(),
    yours: yoursRow(),
    none: emptyState({
      title: 'No shared apps yet',
      text: 'Apps show up here when the people you are connected to share them. You can share one of yours from your Library.',
      actions: [libraryButton()],
    }),
  });

  /** @param {import('./discover-versions.js').Family[]} families @param {boolean} offline */
  const tableView = (families, offline) => {
    const now = Date.now();
    const rows = families.flatMap(({ lead, others, busiest }) => {
      const key = lead.dwapp_id ?? '';
      const open = expanded.has(key);
      return [
        listRow({
          item: appTileProps(lead, offline), app: lead, sharing: sharingStateOf(lead, offline), now, offline,
          versions: others.length, expanded: open, toggle: () => { if (open) expanded.delete(key); else expanded.add(key); },
          busiest: busiest && { count: busiest.count, name: contactNames.get(busiest.app.publisher ?? '') ?? null },
        }),
        ...others.filter(app => open || pending(app)).map(app => listRow({
          item: appTileProps(app, offline), app, sharing: sharingStateOf(app, offline), now, offline, child: true,
        })),
      ];
    });
    return appTable({ column, descending, browser, sort, rows });
  };

  /** @param {boolean} offline */
  const gridView = (offline) => {
    const list = offline ? offlineApps() : apps;
    const shownApps = ordered(list, offline).map(app => withResolvedCount(app, offline));
    const searching = !!query.trim();
    // why offline only in the browser shell: there the list draws a Library
    // app with Could not check, and plain Chrome keeps the offline grid.
    const asList = layout === 'list' && (browser || !offline);
    // why filter first: a matching version must stay reachable without its original.
    // why only the list sorts: the pictures keep the explore order, which is
    // stable between polls and gives each maker one place per round.
    const families = asList ? sortFamilies(groupVersions(shownApps), column, descending, app => makerOf(app.publisher))
      : groupVersions(shownApps);
    const hasApps = shownApps.length > 0;
    const browse = !offline || list.length > 0 || pill !== 'all' || !!query;
    const unfiltered = browser && !offline && pill === 'all' && !searching;
    const empty = browse && !hasApps && !unfiltered ? emptyBrowse({ pill, searching }) : null;
    const pick = browser && !asList && pill === 'all' && !searching
      ? featuredPick(shownApps.filter(app => hasPicture(artOf(app))), featureTurn) : null;
    const featured = pick?.app ?? null;
    const featuredFamily = featured ? families.find(group => group.lead === featured || group.others.includes(featured)) : null;
    // why a claim only after a good read: see rootView.
    const noneYet = unfiltered && rootOf() === 'empty';
    /** @type {DwebApp|null} */ let firstHidden = null;
    const sections = !browse || !hasApps || asList ? [] : browseSections({
      pill, searching, offline, apps: shownApps,
      known: app => !!app.publisher && contactNames.has(app.publisher), inLibrary: app => !!facts(app).localId,
    }).map(section => {
      const contact = section.id === 'contacts';
      // why no window on the few from people you know: the full list follows.
      const groups = contact ? section.apps.map(app => ({ lead: app, others: /** @type {DwebApp[]} */ ([]) })) : groupVersions(section.apps);
      firstHidden ??= groups[limit]?.lead ?? null;
      const cards = groups.slice(0, limit).flatMap(({ lead, others }) => [
        { ...appTileProps(lead, offline, false, contact), sharing: sharingStateOf(lead, offline), versions: others.length, contact },
        // why separate: an unresolved add must stay visible even when it is a version.
        ...others.filter(pending).map(app => ({ ...appTileProps(app, offline), sharing: sharingStateOf(app, offline) })),
      ]);
      const pictures = sectionHasPictures(cards, hasPicture);
      return [`section:${section.id}`, cardSection({
        id: section.id, title: section.title, pictures,
        more: section.seeAll ? m('button.linklike.disc-see-all', { type: 'button', onclick: () => selectPill('contacts') }, 'See all') : null,
        cards: cards.map(card => tile({ ...card, pictures })),
      })];
    });
    const hidden = asList ? families[limit]?.lead ?? null : firstHidden;
    return rootFrame({
      title: m('header.disc-browse-head', [
        m('h1.type-page-title', 'Discover'),
        browse ? searchInput({ browser, value: query, oninput: setQuery }) : null,
        // why it stays in the browser shell: the dialog opens over the page, so the button keeps its place.
        !offline && (browser || !shareOpen) ? pasteButton(false) : null,
        notifsButton(),
      ]),
      share: shareList(),
      pills: m('.disc-filters', [
        pills({ value: pill, updates: pill === 'updates' || (!offline && list.some(hasUpdate)), onSelect: selectPill }),
        offline && !(browser && hasApps) ? null : layoutSwitch({ browser, value: layout, onSelect: chooseLayout }),
      ]),
      // why over the featured app: the offline line says why the list is short.
      status: statusFor(offline ? 'offline' : 'connected'),
      heardError: offline ? null : heardError(),
      missingNotif: missingNotifBanner(offline),
      feature: featured ? featuredApp({
        app: featured, name: nameOf(featured), maker: makerOf(featured.publisher), art: artOf(featured),
        versions: featuredFamily?.others.length ?? 0,
        onView: () => openAppPage(featured, `feature:${featured.dwapp_id}`),
        onVersions: () => {
          const key = featuredFamily?.lead.dwapp_id ?? '';
          chooseLayout('list'); expanded.add(key);
          pendingFocus = { selector: `[data-key="${CSS.escape(key)}"] .disc-expand`, fallback: 'h1', scroll: null };
        },
        onAnother: pick?.another ? () => { featureTurn++; } : null,
      }) : null,
      // why a stable status node: a live region must exist before its text changes.
      featureStatus: browser ? m('p.sr-only', { role: 'status' }, featured && featureTurn ? `Featured app, ${nameOf(featured)}` : '') : null,
      library: libraryLine(offline),
      // why not in the browser shell: the Library holds these apps.
      // why not offline with Library apps from peers: the grid then lists them, each with Open.
      yours: browser || (offline && list.length) ? null : yoursRow(),
      // why a stable status node: a live region must exist before its text
      // changes, and the empty block below is new each time the list empties.
      // why the count: a search changes the list with no other word for a screen reader.
      emptyStatus: m('p.sr-only', { role: 'status' }, empty ? `${empty.title}. ${empty.text}`
        : searching && hasApps ? resultCountLabel(families.length) : ''),
      // why after a good read only: the line says what the Library holds.
      // Until then the Library line says it is checking or could not read it.
      offlineEmpty: browse || !localReady ? null : emptyState({ text: OFFLINE_EMPTY, actions: [] }),
      none: noneYet ? emptyState({
        title: 'No shared apps yet',
        text: 'Apps show up here when the people you are connected to share them. You can share one of yours from your Library.',
        actions: [m('button.primary', { type: 'button', onclick: toLibrary }, 'Go to Library')],
      }) : null,
      tiles: browse && hasApps && asList ? tableView(families.slice(0, limit), offline) : null,
      ...Object.fromEntries(sections),
      noMatch: empty ? emptyState({
        ...empty, actions: [m('button.primary', { type: 'button', onclick: clearFilters }, CLEAR_FILTERS)],
      }) : null,
      more: hidden ? showMore(() => { focusTile(hidden); limit += EXPLORE_WINDOW; }) : null,
    });
  };

  /** @param {Fact[]} list @param {string|null} [footnote] */
  const techView = (list, footnote = null) => techDetails({
    id: TECH_ID, open: techOpen, onToggle: () => { techOpen = !techOpen; }, facts: list, footnote, note: copyNote(),
  });

  /** `runtime`: the reason a runtime refusal gave, which outranks the card's claim.
   * @param {DwebApp} app @param {string|null} runtime */
  const appFacts = (app, runtime) => {
    const id = app.dwapp_id ?? '';
    const address = discoveryAddress(app);
    const bytes = bytesLabel(app.size);
    /** @type {Fact[]} */ const list = [];
    if (app.publisher) list.push({ label: 'Made by', value: app.publisher, code: true, copy: copyButton(`${id}:did`, app.publisher) });
    if (typeof app.version_id === 'string') list.push({ label: 'Version', value: app.version_id, code: true });
    if (address) list.push({ label: 'Share link', value: address, code: true, copy: copyButton(`${id}:link`, address) });
    if (bytes) list.push({ label: 'Size', value: bytes });
    list.push({ label: 'WebAssembly', value: wasmLabel(app.includes_wasm) });
    list.push({ label: 'Runtime', value: runtime ?? app.runtimeCompatibility?.message ?? 'Runtime requirements not specified.' });
    return list;
  };

  // why the copy guard: "Link copied." names only the link on screen. A copy
  // that started before the link changed copied the old one.
  /** @param {string} key @param {{name:string, art:import('./discover-pages.js').Art, address:string, maker:{name:string|null, key:string}|null, variant?:boolean}} props */
  const shareView = (key, props) => {
    const field = `${SHARE}${key}`;
    const mine = copyState?.field === field ? copyState : null;
    return shareDialog({
      ...props,
      status: mine?.status === 'copied' && mine.value === props.address ? 'copied' : mine?.status === 'failed' ? 'failed' : null,
      copyDisabled: copyState?.status === 'pending',
      onCopy: () => { void copy(field, props.address); },
      onClose: closeShareDialog,
    });
  };

  // why both fields: a maker can claim another app as the source. Only
  // link to a heard card under the publisher the claim names.
  // why a heard source: an unchecked claim must not put a saved name on the page.
  /** @param {DwebApp} app @returns {DwebApp|null} */
  const sourceOf = (app) => {
    const base = app.basedOn;
    return (base && !blockedDids.has(base.publisher)
      ? apps.find(a => a.dwapp_id === base.dwappId && a.publisher === base.publisher && a !== app) : null) ?? null;
  };
  /** The maker name of the tab title: a saved name of another person. @param {{name:string|null, you?:boolean}|null} maker */
  const titleMaker = (maker) => maker && !maker.you ? maker.name : null;

  /**
   * The layout of an app page: two columns next to a picture, one without.
   * `share` opens the share dialog. `sharing` is the sharing state shown in
   * `.disc-stats` (browser shell) or `.disc-offer` (plain shell). `extra`
   * follows the summary: the versions and what is different.
   * @param {{key:string, art:import('./discover-pages.js').Art, head:unknown, panel:unknown, tech:unknown, share?:(()=>void)|null,
   *   description?:string, size?:string|null, sharing:SharingState, safety?:unknown, permissions?:unknown, extra?:unknown[], dialog?:unknown}} props
   */
  const detailsView = ({ key, art, head, panel, tech, share = null, description, size = null, sharing, safety = null, permissions = null, extra = [], dialog = null }) => {
    const back = backLink({ onclick: goBack, browser });
    // why one column without a picture: a neutral pane shows only next to a real picture.
    const pictured = hasPicture(art);
    return m('.disc-home.disc-view.disc-page.disc-details', { key }, [
      browser ? m('.disc-detail-nav', [back, share ? m('button.secondary.disc-share-open', {
        type: 'button', 'data-share-open': '', onclick: share,
      }, [browserIcon('link'), 'Share link']) : null]) : back,
      browser ? null : head,
      m('.disc-detail-content', { class: pictured ? '' : 'disc-detail-content--text' }, [
        pictured ? m('.disc-picture', appPicture(art)) : null,
        m('aside.disc-side', [
          browser ? head : null,
          browser ? descriptionView(description, 'p.disc-app-desc') : null,
          browser ? statsView({ sharing, size }) : null,
          m('.disc-offer', [
            browser ? null : sharingCount(sharing, 'page'),
            panel,
          ]),
          browser ? null : safety,
          browser ? null : permissions,
        ]),
        ...extra,
      ]),
      browser ? [safety, permissions] : null,
      tech,
      dialog,
    ]);
  };

  /** @param {string} key */
  const appPage = (key) => {
    // why the Library first while offline: the offline root shows only what
    // the Library holds, and a card heard before may name a newer version.
    // why the same with the peer network off: then only the Library is read.
    const offline = net?.kind === 'offline' || !attrs.enabled;
    const sources = offline ? [offlineApps(), apps] : [apps, offlineApps()];
    // why the page it opened with too: a blocked maker's apps leave Discover, an open page with them.
    const app = sources.flat().find(a => a.dwapp_id === key)
      ?? (pageApp?.dwapp_id === key ? withoutBlocked([pageApp], blockedDids)[0] : null);
    if (!app) {
      // why wait: after a reload the page is here before the reads that hold its app.
      if (routed() && ((attrs.enabled && loading) || (!localReady && !localFailed))) {
        return m('.disc-home.disc-view.disc-page', { key: `wait:${key}` }, m('p.home-status', { role: 'status' }, 'Loading…'));
      }
      route = { page: 'root' };
      publish(true);
      return null;
    }
    const f = facts(app);
    const state = pageState({
      incompatible: f.incompatible, conflict: liveConflict(app) !== undefined, busy: f.state, uncertain: f.uncertain,
      installed: !!f.localId, sameVersion: f.sameVersion,
    });
    const name = nameOf(app);
    const effectBusy = ['installing', 'updating'].includes(f.state ?? '') || f.uncertain;
    const localId = f.localId;
    // why its own panel: the steps and the installed line would claim the
    // new version, which the user does not have yet.
    const offer = state === 'installed' && localId
      ? updateOffer({ installed: true, updatable: f.updatable, mine: f.mine, incompatible: f.incompatible }) : null;
    const base = app.basedOn;
    const source = sourceOf(app);
    const original = source && base ? makerOf(base.publisher) : null;
    const onOriginal = source ? () => openAppPage(source) : null;
    const resolvedApps = apps.map(item => withResolvedCount(item, offline));
    const resolvedApp = resolvedApps.find(item => item.dwapp_id === app.dwapp_id) ?? withResolvedCount(app, offline);
    const family = groupVersions(resolvedApps).find(group => group.lead.dwapp_id === app.dwapp_id
      || group.others.some(other => other.dwapp_id === app.dwapp_id));
    if (!offline && !heardFailed && typeof app.uri === 'string' && app.uri && positiveSharingCount(app.peopleSharing) == null) {
      requestSharingCheck(app.uri, app.publisher, sharingRefreshId, true);
    }
    const sharing = sharingStateOf(app, offline);
    const nobody = sharing.kind === 'zero' && state === 'review';
    const versionsShown = !!family?.others.length;
    const seeOriginal = nobody && onOriginal;
    // why the Library decides the word: Try again updates when it holds another version.
    const action = f.localId ? 'update' : 'install';
    // why one word in the panel: its steps name the effect that runs, failed,
    // may still finish or finished on this visit, as its status lines do.
    const effect = state === 'installing' ? (f.state === 'updating' ? 'update' : 'install')
      : state === 'unknown' ? unconfirmed.get(f.id)?.action ?? 'install' : state === 'failed' ? action
        : state === 'installed' && updatedNow.has(f.id) ? 'update' : 'install';
    const failure = state === 'failed' && isFailure(f.state) ? failureHint(/** @type {string} */ (f.state), action) : null;
    // why no Try again for a blocked maker: only an unblock in Contacts helps,
    // and the hint says so.
    const blockedMaker = state === 'failed' && f.state === BLOCKED;
    /** @type {ButtonProps|null} */ let primary = null;
    /** @type {ButtonProps} */ const add = {
      label: nobody ? 'Try to add it' : 'Add to Library', disabled: !app.uri || !localReady || offline, onclick: () => { void install(app); },
    };
    // why the original first: nobody shares this version, so the original is the action that works.
    if (state === 'review') primary = seeOriginal ? { label: 'See original', onclick: seeOriginal } : add;
    if (state === 'installed') primary = { label: 'Open', open: !browser, disabled: !localId, onclick: () => { void openApp(localId, f.id); } };
    if (state === 'failed' && !blockedMaker) {
      primary = { label: 'Try again', disabled: offline, onclick: () => { void (f.localId ? update(app, f.localId) : install(app)); } };
    }
    // why off with the network: the check reads what peers share.
    if (state === 'unknown') primary = { label: 'Check again', disabled: refreshing || !attrs.enabled, onclick: () => { void manualRefresh(); } };
    // why Open next to them on an update page: the installed version still runs.
    /** @type {ButtonProps|null} */ const open = localId ? { label: 'Open', onclick: () => { void openApp(localId, f.id); } } : null;
    const secondary = (state === 'failed' || state === 'unknown') && primary ? open : seeOriginal && state === 'review' ? add : null;
    if (blockedMaker && open) primary = { ...open, open: !browser };
    const notice = notices[f.id] ?? (state === 'review' && !localReady ? libraryStatus({ ready: false, failed: localFailed })
      // why: an install needs the peer network, so it waits, and the line says so.
      : offline && (state === 'review' || state === 'failed') ? (attrs.enabled ? NEEDS_NETWORK : NETWORK_OFF) : null);
    const error = rootAlert(f.id);
    // why checked only for the version the Library holds: peerd checked
    // every file of it when it installed it. A card heard from peers is only
    // what they said, so it never fills The app says it, whatever it claims.
    // An app the user made here has no facts recorded, so it gets no section.
    // why the service worker's word on the copy: an edit on this device keeps
    // the version, so only the files can say it is still the one peerd checked.
    const checked = f.localId && f.sameVersion ? (updatedNow.has(f.id) ? 'updated' : 'installed') : null;
    const changed = checked && f.localId && !f.mine ? localChangesOf(f.localId, app.version_id) : null;
    const address = discoveryAddress(app);
    const request = running.get(f.id) ?? unconfirmed.get(f.id);
    const panel = state === 'cant-run' ? cantRunPanel()
      : state === 'conflict' ? conflictPanel({
        disabled: effectBusy || !f.localId,
        onFork: () => { if (f.localId) void update(app, f.localId, 'fork'); },
        onReplace: () => { if (f.localId) void update(app, f.localId, 'replace'); },
        onCancel: () => { conflicts.delete(f.id); goBack(); },
      })
        : offer && localId ? updatePanel({
          update: offer === 'update' ? { label: 'Update', onclick: () => { void update(app, localId); } } : null,
          open: { label: 'Open', onclick: () => { void openApp(localId, f.id); } }, notice, error,
        })
          : transferPanel({
            state, name, fresh: fresh.has(f.id), updated: updatedNow.has(f.id), changed: changed === true, action: effect,
            send: attrs.send,
            target: linkHolds(app) && linkPending ? { address: linkPending.address, kind: 'address' }
              : address && request && request.uri === app.uri ? { address, kind: effect, ...(effect === 'update' && localId ? { appId: localId } : {}) } : null,
            reconcile: async (cancelled) => {
              if (linkHolds(app)) return checkLink(cancelled);
              if (!cancelled) return reloadLocal();
              if (request && unconfirmed.get(f.id) === request) markFailure(f.id, effect, app, { code: 'install-cancelled' });
            },
            message: effect === 'update' ? 'You can leave this page. The update keeps going.' : KEEPS_GOING,
            failure: failure ? { action, ...failure } : null,
            unknown: state === 'unknown' ? unknownLines(effect) : null,
            notice, error, primary, secondary, otherVersion: !!f.localId && !f.sameVersion,
            steps: stepsShown({ browser, state, mine: f.mine }),
            sharing: state !== 'review' ? null : nobody ? nobodyNote(versionsShown && otherShared(family, resolvedApp))
              : sharingNote(browser ? undefined : app.size),
            onLibrary: toLibrary, onManage: localId && attrs.onManage ? () => attrs.onManage?.(localId) : null,
          });
    if (shareFor === f.id && !address) shareFor = null;
    const maker = makerOf(app.publisher);
    const art = artOfRecord(f.sameVersion ? f.localId : null, name);
    const says = saysIt({ declared: checked && f.localId ? installedDeclared(app, f.localId) : null, checked, action, changed });
    const showSafety = state !== 'cant-run' && state !== 'conflict' && offer !== 'update-cant-run';
    const share = address ? () => openShareDialog(f.id) : null;
    const size = kbLabel(app.size);
    const variant = app.originUnknown ? undefined : !!base;
    pageName = pageTitle(name, titleMaker(maker));
    return detailsView({
      key: `app:${key}`, art, share, description: app.description, sharing, size, panel,
      head: appHead({
        name, art, maker, original, onOriginal, browser, variant,
        onMaker: () => { if (app.publisher) openMaker(app.publisher, name); },
        meta: browser ? null : f.localId ? 'In your Library' : size, modified: state === 'conflict' || changed === true,
        description: browser ? undefined : app.description, onShare: browser ? null : share,
      }),
      safety: showSafety ? safetyLines({ maker, checked, action, mine: f.mine, installed: !!f.localId, changed: changed === true }) : null,
      permissions: showSafety && says && !(says.kind === 'unknown' && effectBusy) ? saysItSection(says) : null,
      extra: [
        versionsShown && family ? versionTable({
          browser, apps: [family.lead, ...family.others], current: resolvedApp, makerOf,
          sharingOf: (item) => sharingStateOf(item, offline), onView: openAppPage,
        }) : null,
        // why not with the list in the browser shell: the row of this version carries the text.
        base && app.changes && !(browser && versionsShown) ? m('section.disc-section.disc-changes', [
          m('h3', 'What is different'), m('p', { dir: 'auto' }, app.changes),
        ]) : null,
      ],
      tech: techView(appFacts(app, failure?.runtime ?? null), typeof app.includes_wasm === 'boolean' ? WASM_HINT : null),
      dialog: shareFor === f.id && address ? shareView(f.id, { name, art, address, maker, variant }) : null,
    });
  };

  const linkPage = () => {
    const target = linkPreview ?? linkPending;
    if (!target) { route = { page: 'root' }; publish(true); return null; }
    // why the full address: any peer can sign a card that names this uri.
    // Borrow a name only from the card its own publisher signed.
    const card = apps.find(app => discoveryAddress(app) === target.address);
    const name = linkPreview?.name ?? card?.name ?? 'Unnamed app';
    // why: a heard install or update of this version decides this page until
    // it settles: running, or unconfirmed with Check again, as on its app page.
    const held = heardHolds(target.uri);
    const installing = (!!linkPending && linkBusy === 'install') || held?.running === true;
    const localId = linkAppId ?? installedByUri.get(target.uri) ?? heardId(target.uri);
    // A share link names one exact version, so an installed one is this version.
    const state = pageState({
      incompatible: linkPreview?.runtimeCompatibility?.status === 'unsupported', conflict: false,
      busy: installing ? 'installing' : linkFailure || undefined,
      uncertain: !installing && (!!linkPending || !!held), installed: !!localId, sameVersion: true,
    });
    const failure = state === 'failed' && linkFailure ? (linkFailure === RECEIPT_FAILED
      ? { hint: 'Reload the page, then try again.', runtime: null } : failureHint(linkFailure)) : null;
    const offline = net?.kind === 'offline' || !attrs.enabled;
    const blocked = !attrs.enabled || !!linkBusy || offline;
    // why no Try again for a blocked maker: only an unblock in Contacts helps, and the hint says so.
    /** @type {ButtonProps|null} */ const primary = state === 'review'
      ? { label: 'Add to Library', disabled: blocked || !linkPreview, onclick: () => { void installLink(); } }
      : state === 'failed' ? (linkFailure === BLOCKED ? null
        : { label: 'Try again', disabled: blocked || !linkPreview, onclick: () => { void installLink(); } })
        : state === 'unknown' ? { label: 'Check again', disabled: !!linkBusy || refreshing, onclick: () => { void (linkPending ? reconcileLink() : manualRefresh()); } }
          : state === 'installed' ? { label: 'Open', open: !browser, disabled: !!linkBusy, onclick: () => { void openLinkApp(localId); } } : null;
    const bytes = bytesLabel(linkPreview?.decodedBytes);
    /** @type {Fact[]} */ const list = [
      { label: 'Made by', value: target.publisher, code: true, copy: copyButton('link:did', target.publisher) },
      { label: 'Version', value: target.hash, code: true },
      { label: 'Share link', value: target.address, code: true, copy: copyButton('link:address', target.address) },
    ];
    if (bytes) list.push({ label: 'Size', value: bytes });
    list.push({ label: 'WebAssembly', value: wasmLabel(linkPreview?.containsWasm) });
    list.push({ label: 'Runtime', value: failure?.runtime ?? linkPreview?.runtimeCompatibility?.message ?? 'Runtime requirements not specified.' });
    const maker = makerOf(target.publisher);
    const mine = !!maker?.you;
    // why the Library's copy even with the link's own check: Open runs that
    // copy, and an edit on this device can change it after the install.
    const changed = localId && !mine ? localChangesOf(localId, target.hash) : null;
    // why the link's own check first: it read this exact version's files. A
    // page restored after a reload has only the Library's record of them.
    const fromLink = verifiedDeclared(linkPreview?.declared, target.hash);
    const says = localId && changed !== false ? null : saysIt(fromLink ? { declared: fromLink, checked: 'link' } : {
      declared: localId ? verifiedDeclared(records.find(record => record.id === localId)?.dweb?.declared, target.hash) : null,
      checked: 'installed', changed,
    });
    // A heard card of this exact version adds what the link does not carry:
    // the description, the count and the other versions.
    const resolvedApps = apps.map(item => withResolvedCount(item, offline));
    const resolvedCard = card ? resolvedApps.find(item => item.dwapp_id === card.dwapp_id) ?? withResolvedCount(card, offline) : null;
    const family = resolvedCard ? groupVersions(resolvedApps).find(group => group.lead === resolvedCard || group.others.includes(resolvedCard)) : null;
    const linkTargetCard = card ?? { uri: target.uri, publisher: target.publisher, peopleSharing: null };
    if (!offline && !heardFailed && typeof linkTargetCard.uri === 'string' && linkTargetCard.uri
        && positiveSharingCount(linkTargetCard.peopleSharing) == null) {
      requestSharingCheck(linkTargetCard.uri, linkTargetCard.publisher, sharingRefreshId, true);
    }
    const sharing = sharingStateOf(linkTargetCard, offline);
    const versionsShown = !!family?.others.length;
    const source = card ? sourceOf(card) : null;
    const size = kbLabel(linkPreview?.decodedBytes);
    const art = artOfRecord(localId ?? null, name);
    const variant = card ? !!card.basedOn : undefined;
    const share = () => openShareDialog('link');
    const showSafety = state !== 'cant-run';
    pageName = pageTitle(name, titleMaker(maker));
    return detailsView({
      key: 'link', art, share, description: card?.description, sharing, size,
      head: appHead({
        name, art, maker, browser, variant, onMaker: () => openMaker(target.publisher, name),
        original: source && card?.basedOn ? makerOf(card.basedOn.publisher) : null, onOriginal: source ? () => openAppPage(source) : null,
        meta: browser ? null : localId ? 'In your Library' : size, modified: changed === true,
        description: browser ? undefined : card?.description, onShare: browser ? null : share,
      }),
      panel: state === 'cant-run' ? cantRunPanel() : transferPanel({
        state: state === 'conflict' ? 'review' : state, name, fresh: linkFresh, changed: changed === true, action: held?.action ?? 'install',
        send: attrs.send, target: linkPending ? { address: target.address, kind: 'address' } : null, reconcile: checkLink,
        message: held?.action === 'update' ? 'You can leave this page. The update keeps going.' : KEEPS_GOING,
        failure: failure ? { action: 'install', ...failure } : null,
        unknown: state === 'unknown' ? unknownLines(held?.action ?? 'install') : null,
        notice: linkNotice || (offline && (state === 'review' || state === 'failed')
          ? (attrs.enabled ? NEEDS_NETWORK : NETWORK_OFF) : null),
        error: rootAlert('link'),
        primary, steps: stepsShown({ browser, state: state === 'conflict' ? 'review' : state, mine }),
        sharing: state === 'review' ? sharingNote(browser ? undefined : linkPreview?.decodedBytes) : null,
        onLibrary: toLibrary, onManage: localId && attrs.onManage ? () => attrs.onManage?.(localId) : null,
      }),
      // why checked: the page opens only after Peerd checked every file of the link.
      // why `mine`: a link to the user's own app speaks to them, as its app page does.
      safety: showSafety ? safetyLines({ maker, checked: 'link', mine, installed: !!localId, changed: changed === true }) : null,
      permissions: showSafety && says ? saysItSection(says) : null,
      extra: [
        versionsShown && family && resolvedCard ? versionTable({
          browser, apps: [family.lead, ...family.others], current: resolvedCard, makerOf,
          sharingOf: (item) => sharingStateOf(item, offline), onView: openAppPage,
        }) : null,
        card?.basedOn && card.changes && !(browser && versionsShown) ? m('section.disc-section.disc-changes', [
          m('h3', 'What is different'), m('p', { dir: 'auto' }, card.changes),
        ]) : null,
      ],
      tech: techView(list),
      dialog: shareFor === 'link' ? shareView('link', { name, art, address: target.address, maker, variant }) : null,
    });
  };

  /** @param {string} did */
  const makerPage = (did) => {
    const name = contactNames.get(did) ?? null;
    // why "You" on the user's own page: their key is a code, so it stays in Technical details.
    const you = did === ownDid();
    const title = you ? 'You' : name ?? shortKey(did);
    // why the Library list offline: the offline root lists only Library apps,
    // each with Open, and a card heard before may name a version to fetch.
    const offline = net?.kind === 'offline' || !attrs.enabled;
    const made = (offline ? offlineApps() : apps).filter(app => app.publisher === did);
    const maker = { name, key: shortKey(did), you };
    const isBlocked = blockedDids.has(did);
    const menu = makerMenu({ did, myDid, saved: !!name, blocked: isBlocked });
    const form = renaming?.did === did ? renaming : null;
    return m('.disc-home.disc-view.disc-page', { key: `maker:${did}` }, [
      backLink({ onclick: goBack, browser, label: makerFrom?.name ?? 'Discover' }),
      makerHead({
        title, saved: !!name, you: maker.you,
        menu: makerMenuView({
          maker, open: menuOpen, rename: menu.rename, block: menu.block,
          onToggle: () => { menuOpen = !menuOpen; }, onClose: closeMenu,
          onRename: () => startRename(did), onBlock: () => askBlock(did),
        }),
      }),
      form ? renameForm({
        value: form.value, busy: form.busy, failed: form.failed,
        locked: form.locked,
        canSave: !!form.value.trim() && form.value.trim() !== (name ?? ''),
        oninput: (value) => { form.value = value; }, onSave: () => { void saveName(did); }, onCancel: cancelRename,
        onUnlock: attrs.onRequireUnlock ? () => attrs.onRequireUnlock?.('contact') : null,
      }) : null,
      // why only until a read shows the name: then peerd knows it was saved.
      renameUnknown?.did === did && contactNames.get(did) !== renameUnknown.name
        ? m('p.type-body-sm', { role: 'status' }, 'Peerd is not sure the name was saved. Check Contacts before you try again.') : null,
      isBlocked ? blockedLine({ maker }) : m('.disc-section.disc-section--tight', [
        m('.type-label-strong', you ? 'Apps you made' : ['Apps from ', name ? m('bdi', name) : m('bdi.type-code.disc-maker-key', title)]),
        // why a line: a share link's maker often has no app that peers share.
        made.length ? m('ul.disc-app-list', made.slice(0, makerLimit).map(app => appRow(appTileProps(app, offline, true))))
          : m('p.type-body-sm.disc-footnote', you ? OWN_EMPTY : MAKER_EMPTY),
      ]),
      made.length > makerLimit ? showMore(() => { focusTile(made[makerLimit]); makerLimit += EXPLORE_WINDOW; }) : null,
      techView([{ label: 'Made by', value: did, code: true, copy: copyButton(`maker:${did}:did`, did) }]),
      blockFor === did ? blockDialog({
        maker, busy: blockBusy, issue: blockIssue,
        onConfirm: () => { void blockMaker(did); }, onCancel: cancelBlock, onCheck: () => { void checkBlock(did); },
      }) : null,
    ]);
  };

  const rootPage = () => {
    const view = rootOf();
    if (browser && (view === 'looking' || view === 'empty')) return gridView(false);
    return view === 'start' ? startView() : view === 'looking' ? lookingView() : view === 'empty' ? emptyView()
      : gridView(view === 'offline');
  };

  // why once for each page: with the peer network off Discover does not
  // poll. These reads stay on this computer and start no host.
  const readOffline = () => {
    if (!routed() || route.page === 'root' || offReadFor === route) return;
    offReadFor = route;
    void loadLocal();
    void loadContacts(); void loadBlocked();
  };
  // why after the reads: a page with no apps yet is too short to scroll.
  const settleScroll = () => {
    if (restoreScroll === null || !rootDom) return;
    if (attrs.enabled ? loading || (!localReady && !localFailed) : route.page !== 'root' && !localReady && !localFailed) return;
    const host = scrollHost();
    if (host) host.scrollTop = restoreScroll;
    restoreScroll = null;
  };
  /** @param {{dom: Element|null}} vnode */
  const afterRender = (vnode) => {
    rootDom = vnode.dom;
    if (attrs.enabled) startPolling(); else { stopPolling(); readOffline(); }
    // why here: Home writes the tab title, so the page tells it after the draw.
    if (pageName !== sentTitle) { sentTitle = pageName; attrs.onTitle?.(pageName); }
    settleFocus();
    settleScroll();
  };
  const settleFocus = () => {
    if (!pendingFocus || !rootDom) return;
    const { selector, scroll, fallback, ifLost } = pendingFocus;
    pendingFocus = null;
    const host = scrollHost();
    if (host && scroll !== null) host.scrollTop = scroll;
    // why ifLost: a settled install moves focus to its status line only when
    // focus fell off the removed button, never from a control the user moved
    // to meanwhile.
    if (ifLost && document.activeElement && document.activeElement !== document.body) return;
    const target = (selector ? rootDom.querySelector(selector) : null) ?? (fallback ? rootDom.querySelector(fallback) : null);
    if (!(target instanceof HTMLElement)) return;
    // why tabindex -1: a heading takes focus only with it, as in home.js.
    if (target.matches('h1')) target.setAttribute('tabindex', '-1');
    target.focus({ preventScroll: scroll !== null });
  };

  return {
    oninit() {
      // why separate from the receipt: a missing preference must never block an add.
      try { if (localStorage.getItem(LAYOUT_KEY) === 'list') layout = 'list'; } catch { /* Use Pictures. */ }
      // why: only the fences (in-flight and unknown effects) outlive a mount,
      // and an unknown one keeps its marker, so the page says why install stays off.
      // A settled outcome describes the Library as it was, and the user may
      // have deleted or updated the app there since, so the catalog decides.
      for (const id of Object.keys(busy)) if (!['installing', 'updating'].includes(busy[id]) && !unconfirmed.has(id)) delete busy[id];
      for (const id of Object.keys(installedId)) delete installedId[id];
      for (const id of Object.keys(notices)) delete notices[id];
      conflicts.clear();
      try {
        const saved = sessionStorage.getItem(PENDING_KEY);
        if (saved) {
          linkPending = immutableAppRoot(saved);
          linkInput = linkPending.address;
          shareOpen = true;
          route = { page: 'link' };
          // why replace: the receipt decides the page, whatever the address said.
          publish(true);
          // why: an install sent before a rail switch still runs. Follow it,
          // so the page keeps going and then shows its outcome.
          if (effects.link?.address === saved) { linkBusy = 'install'; void followLink(effects.link); }
        }
      } catch {
        linkError = 'Peerd could not check an earlier install. Reload the page before you install.';
        linkBusy = 'receipt';
        shareOpen = true;
      }
      if (routed() && route.page !== 'link') showTail(attrs.route ?? '', false);
    },
    /** @param {{dom: Element|null}} vnode */
    oncreate(vnode) {
      if (browser) {
        let lastNotifId = feed().list()[0]?.id ?? null;
        offNotifs = feed().subscribe(() => {
          const nextId = feed().list()[0]?.id ?? null;
          if (nextId && nextId !== lastNotifId) {
            lastNotifId = nextId;
            invalidateZeroSharingChecks(false);
            if (attrs.enabled && net?.kind !== 'offline' && !heardFailed) void refresh();
          }
          redraw();
        });
      }
      // why not in a field or under a dialog: there "/" is text, or the page is inert.
      onSlash = (event) => {
        const target = event.target;
        if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented) return;
        if (target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))) return;
        if (document.querySelector('dialog[open], [aria-modal="true"]')) return;
        const field = rootDom?.querySelector('.disc-search');
        if (!(field instanceof HTMLElement)) return;
        event.preventDefault();
        field.focus();
      };
      document.addEventListener('keydown', onSlash);
      afterRender(vnode);
    },
    onupdate: afterRender,
    onremove() {
      // why: Home can show another section with no route change in this view,
      // and Back then returns to this entry.
      remember();
      dead = true;
      if (sentTitle !== null) attrs.onTitle?.(null);
      offNotifs?.();
      if (onSlash) document.removeEventListener('keydown', onSlash);
      linkEpoch++;
      choiceAttempt++;
      stopPolling();
      if (choiceTimer) clearTimeout(choiceTimer);
      if (copyTimer) clearTimeout(copyTimer);
    },
    /** @param {{attrs: Attrs}} vnode */
    view(vnode) {
      attrs = vnode.attrs;
      if (renaming?.locked) {
        if (attrs.vaultLocked === true) renaming.sawLocked = true;
        else if (attrs.vaultLocked === false && renaming.sawLocked) renaming.locked = false;
      }
      pageName = null;
      // why an app or a maker page stays with a route: it shows what this computer holds.
      if (viewEnabled && !attrs.enabled) {
        clearSharingChecks();
        linkEpoch++; linkPreview = null;
        if (!routed() || route.page === 'link') { route = { page: 'root' }; publish(true); }
      }
      if (attrs.route !== seenTail) {
        seenTail = attrs.route;
        if (typeof attrs.route === 'string' && attrs.route !== tailOf(route)) showTail(attrs.route);
      }
      // why only with the peer network on: a link check and the root need it, so Home keeps the hand-off until then.
      if (attrs.enabled && attrs.handoff && attrs.handoff !== seenHandoff) {
        seenHandoff = attrs.handoff;
        takeHandoff(attrs.handoff); attrs.onHandoff?.();
      } else if (!attrs.handoff) seenHandoff = null;
      // why the heading: Turn on went off while it saved, so focus fell to
      // the body. Land on the new root, as home.js does.
      if (!viewEnabled && attrs.enabled) pendingFocus = { selector: 'h1', scroll: null, ifLost: true };
      viewEnabled = attrs.enabled;
      answerKey(notifKey ?? attrs.openKey);
      if (!attrs.enabled && !(routed() && (route.page === 'app' || route.page === 'maker'))) return [startView()];
      const page = route.page === 'app' ? appPage(route.key) : route.page === 'link' ? linkPage()
        : route.page === 'maker' ? makerPage(route.did) : null;
      return [page ?? (attrs.enabled ? rootPage() : startView())];
    },
  };
};
