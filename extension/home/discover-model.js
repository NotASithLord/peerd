// @ts-check
// home/discover-model.js - pure presentation rules for the Discover view.
//
// No sends, no DOM, no clock: every function maps reads the section already
// holds (heard cards, the Library catalog, saved contacts, network status) to
// the words and states the 2a design draws. Bun tests pin each rule.

/** @typedef {{ dwapp_id?: string, uri?: string, name?: string, slug?: string, seq?: number, publisher?: string, from?: string, version_id?: string, description?: string, size?: number, includes_wasm?: boolean|null, runtimeCompatibility?: {status:string,message:string}, retrieval?: {outcome:string,observedAt:number,expiresAt:number}|null, peopleSharing?: number|null, basedOn?: {publisher:string, dwappId:string, versionId:string|null}|null, originUnknown?: boolean, changes?: string, sharedAt?: number|null }} DwebApp */
/** @typedef {{action:'install'|'update', app:DwebApp, appId?:string, versionId:string|null, seq:number|null, uri:string|null}} PendingTarget */
/** What an app's own peerd.json asks of peerd (see verifiedDeclared). @typedef {{dweb:boolean, instructions:boolean, observeAct:boolean}} Declared */
/** @typedef {{appId?:string, notice?:string, failure?:string}} LinkOutcome */
/**
 * Effect custody that must outlive one mount of the section: the page says
 * "You can leave this page. The install keeps going." (see createEffects).
 * `link` holds the share-link install in flight. A view
 * mounted while it runs follows the same outcome. `reads` counts Library
 * reads as they start. `running` keeps each target across a remount.
 * `committed` holds each committed install or update with that
 * count at its commit, so a read that started earlier cannot bring back the
 * version the update replaced; its `declared` is the reply record's (see
 * verifiedDeclared).
 * @typedef {{
 *   busy: Record<string, string>,
 *   running: Map<string, {action:'install'|'update', app:DwebApp, appId?:string}>,
 *   unconfirmed: Map<string, PendingTarget>,
 *   installedId: Record<string, string|null>,
 *   notices: Record<string, string>,
 *   conflicts: Map<string, {token:number, versionId:string|null}>,
 *   link: {address:string, outcome:Promise<LinkOutcome>}|null,
 *   pendingLink?: ReturnType<typeof import('/shared/address/immutable-app-root.js').immutableAppRoot>|null,
 *   committed: Map<string, {appId:string, version_id:string|null, seq:number, read:number, uri?:string, declared?:unknown}>,
 *   reads: number,
 * }} DiscoverEffects
 */
/** @typedef {'all'|'updates'|'contacts'} Pill */
/** @typedef {{kind:'connected'|'looking'|'offline', linked:number}} NetworkState */
/** @typedef {{ok?:boolean, featureLeases?:{leases?:{dweb?:{status?:string}}}}} ReadyReply */
/** @typedef {{ok?:boolean, running?:unknown, linkedCount?:unknown, rendezvous?:unknown}} InfoReply */
/** @typedef {{id?:unknown, name?:unknown, createdAt?:unknown, thumbnail?:unknown, art?:unknown, dweb?:{uri?:unknown, dwapp_id?:unknown, publisher?:unknown, version_id?:unknown, seed?:unknown, based_on?:{publisher?:unknown, dwapp_id?:unknown, version_id?:unknown}|null, changes?:unknown}}} CatalogRecord */
/** @typedef {{id:string, name:string}} LibraryApp */
/** @typedef {'start'|'looking'|'empty'|'grid'|'offline'} RootView */
/** @typedef {'review'|'installing'|'installed'|'failed'|'unknown'} InstallState */
/** @typedef {'current'|'pending'|'done'|'working'|'failed'|'unknown'} StepState */
/**
 * The four sharing states shown for a release (never blank, never "0", never "Unavailable"):
 * - count: verified positive distinct suppliers (>= 1)
 * - checking: a fresh single-release check is queued or running (active: true only while running)
 * - zero: ONLY after a fresh completed single-release check confirmed zero
 * - failed: the check could not finish (offline, error, timeout, or uncertain)
 * @typedef {{kind:'count', count:number}|{kind:'zero'}|{kind:'checking', active?:boolean}|{kind:'failed'}} SharingState
 */
/** @typedef {{status:'checking', active?:boolean}|{status:'count', count:number}|{status:'zero'}|{status:'failed'}} SingleSharingCheck */

/** A fresh, empty custody record. The section keeps one per page load.
 * @returns {DiscoverEffects} */
export const createEffects = () => ({
  busy: {}, running: new Map(), unconfirmed: new Map(), installedId: {}, notices: {}, conflicts: new Map(), link: null,
  committed: new Map(), reads: 0,
});

const IN_FLIGHT = Object.freeze(['installing', 'updating']);
/** A busy value that is not a state word is a failure: FAILED, UNKNOWN, or
 * the reason the host gave for a runtime refusal.
 * @param {string|undefined} busy */
export const isFailure = (busy) => typeof busy === 'string' && busy !== 'installed' && !IN_FLIGHT.includes(busy);
// why markers, not the words: the line names the app ("peerd could not
// install Field notes."), and a name is peer text, so the view builds it.
export const FAILED = 'failed';
export const UNKNOWN = 'unknown';
// why its own marker: the host refuses the files of a maker the user blocked,
// and only the user can undo that.
export const BLOCKED = 'blocked';
/** The host's refusal of a blocked maker's files. */
export const BLOCKED_ERROR = 'publisher-user-blocked';

/**
 * The hint under a failed install or update. A runtime refusal keeps its
 * technical reason for Technical details only.
 * @param {string} busy a failure value (see isFailure)
 * @param {'install'|'update'} [action] what failed
 * @returns {{hint:string, runtime:string|null, cancelled?:boolean}}
 */
export const failureHint = (busy, action = 'install') => {
  if (busy === 'install-cancelled' || busy === 'update-cancelled') return { hint: 'Nothing was installed. Try again when you are ready.', runtime: null, cancelled: true };
  if (busy === BLOCKED) return { hint: `You blocked the maker of this app. To ${action} it, unblock them in Contacts.`, runtime: null };
  return busy === FAILED || busy === UNKNOWN
    ? { hint: 'The person who shares it may have gone offline. Try again in a moment.', runtime: null }
    : { hint: 'This browser cannot run it. Technical details says why.', runtime: busy };
};

/**
 * An install or update whose outcome peerd does not know. Neutral words: it
 * may still finish.
 * @param {'install'|'update'} action
 */
export const unknownLines = (action) => ({
  status: `Peerd is not sure the ${action} finished. It may still finish by itself.`,
  hint: `Check again before you try to ${action} it again.`,
});

/** @param {string} [name] */
export const letterOf = (name) => (Array.from(String(name ?? '').trim())[0] ?? '?').toUpperCase();

// why the last 8 characters: every Ed25519 did:key starts with z6Mk, so a
// prefix would show the same text for every maker.
/** @param {string} [did] */
export const shortKey = (did) => (typeof did === 'string' ? did.slice(-8) : '????????');

// why 1000: the design reads 48,213 bytes as "48 KB". A non-empty bundle
// never rounds down to "0 KB".
/** @param {unknown} size */
export const kbLabel = (size) => {
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) return null;
  if (size >= 1_000_000) return `${(size / 1_000_000).toFixed(1)} MB`;
  return `${Math.max(size > 0 ? 1 : 0, Math.round(size / 1000))} KB`;
};
/** @param {unknown} size */
export const bytesLabel = (size) => {
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) return null;
  return `${new Intl.NumberFormat().format(size)} ${size === 1 ? 'byte' : 'bytes'}`;
};
/** @param {boolean|null|undefined} includesWasm */
export const wasmLabel = (includesWasm) => includesWasm === true ? 'Includes WebAssembly'
  : includesWasm === false ? 'No detected WebAssembly files' : 'WebAssembly not specified';
/** @param {number} n */
export const peerCountLabel = (n) => `Connected to ${n} ${n === 1 ? 'person' : 'people'}`;
/** @param {number} n */
export const appCountLabel = (n) => `${n} ${n === 1 ? 'app' : 'apps'} shared`;
/**
 * The status line of a network-on root. The browser shell shows one only when
 * the user must act or wait: null while people are connected. Plain Chrome
 * keeps the line with its counts.
 * @param {{browser:boolean, offline:boolean, connected:boolean}} state
 * @returns {'offline'|'looking'|'counts'|null}
 */
export const statusLine = ({ browser, offline, connected }) => offline ? 'offline'
  : !browser ? 'counts' : connected ? null : 'looking';
/** What a search found, for a screen reader. @param {number} n */
export const resultCountLabel = (n) => `${n} ${n === 1 ? 'result' : 'results'}`;

/**
 * The lease decides first: 'starting' is still looking, any other inactive
 * lease is offline. An unreadable reply returns null so the caller keeps the
 * last known state instead of flashing a wrong one.
 * @param {ReadyReply|null|undefined} ready the 'bootstrap/ready' reply
 * @param {InfoReply|null|undefined} info the 'dweb/distributed/info' reply, read only while the lease is active
 * @returns {NetworkState|null}
 */
export const networkState = (ready, info) => {
  if (!ready?.ok) return null;
  const lease = ready.featureLeases?.leases?.dweb?.status;
  if (lease === 'starting') return { kind: 'looking', linked: 0 };
  if (lease !== 'active') return { kind: 'offline', linked: 0 };
  if (!info || info.ok === false || typeof info.running !== 'boolean') return null;
  if (!info.running) return { kind: 'offline', linked: 0 };
  const linked = info.linkedCount;
  if (typeof linked !== 'number' || !Number.isSafeInteger(linked) || linked < 0) return null;
  if (linked > 0) return { kind: 'connected', linked };
  if (info.rendezvous === 'down') return { kind: 'offline', linked: 0 };
  return { kind: 'looking', linked: 0 };
};

/**
 * @param {{enabled:boolean, net:NetworkState|null, heardCount:number, loading:boolean, failed:boolean}} input
 * @returns {RootView}
 */
export const rootView = ({ enabled, net, heardCount, loading, failed }) => {
  if (!enabled) return 'start';
  if (net?.kind === 'offline') return 'offline';
  if (heardCount > 0) return 'grid';
  // why: "No shared apps yet" is a claim. Make it only after a good read.
  return net?.kind === 'connected' && !loading && !failed ? 'empty' : 'looking';
};

/**
 * The Library line on the root and the app page. Until one catalog read
 * lands, an installed app looks new, so Install stays off. The offline root
 * offers no Install, so its lines name what it shows.
 * why "Try again in a moment": the poll reads the Library again, and so does
 * a manual refresh. why "peerd tries again by itself" offline: that root has
 * no Refresh, and its one Try again starts the peer network, not a read.
 * @param {{ready:boolean, failed:boolean, offline?:boolean}} library
 * @returns {string|null}
 */
export const libraryStatus = ({ ready, failed, offline = false }) => {
  if (!failed) return ready ? null : 'Checking your Library…';
  if (offline) {
    return ready ? 'Peerd could not refresh your Library. This list may be out of date. Peerd tries again by itself.'
      : 'Peerd could not read your Library. Peerd tries again by itself.';
  }
  return ready ? 'Peerd could not refresh your Library. This list may be out of date. Try again in a moment.'
    : 'Peerd could not read your Library. Install stays off until Peerd can read it. Try again in a moment.';
};

/**
 * Why the browse list is empty, and what to do. An empty pill says how its
 * apps get there; a search says that nothing matches. why "right now", never
 * "up to date": peerd knows only the versions that people share with it.
 * @param {{pill:Pill, searching:boolean}} grid
 * @returns {{title:string, text:string}}
 */
export const emptyBrowse = ({ pill, searching }) => {
  if (!searching && pill === 'updates') {
    return { title: 'No updates right now', text: 'When someone shares a new version of an app in your Library, it shows up here.' };
  }
  if (!searching && pill === 'contacts') {
    return { title: 'No apps from people you know yet',
      text: 'People you know are makers you added a name for. To add one, open an app and select who made it. '
        + 'Then open the menu on their page and choose Add a name.' };
  }
  return { title: 'No matching apps', text: 'Try another name, person or activity.' };
};

/**
 * The share row's words for a link the parser rejects. The parser's own text
 * names retired things ("App address", "dwapp URI", "manifest hash").
 * @param {unknown} message the immutableAppRoot error message
 * @returns {string}
 */
export const shareLinkError = (message) => String(message).startsWith('File paths are not supported')
  ? 'This link points to one file inside an app. Paste the link to the whole app.'
  : 'This is not a share link. Paste the whole link you were sent.';

/**
 * A newer version on offer for an installed app, other than the user's own:
 * 'update', or 'update-cant-run' when the new version needs a feature this
 * browser lacks. The installed version still opens either way.
 * @param {{installed:boolean, updatable:boolean, mine:boolean, incompatible:boolean}} card
 * @returns {'update'|'update-cant-run'|null}
 */
export const updateOffer = ({ installed, updatable, mine, incompatible }) => {
  if (!installed || !updatable || mine) return null;
  return incompatible ? 'update-cant-run' : 'update';
};

// why "cannot run" for an installed app only at this version: the runtime
// flag rides the card. An installed app of another version keeps working, so
// it offers Open. `sameVersion`: the Library holds this card's version.
// why the Library wins over a failure at this version: the install may have
// been done since from a share link or another tab. The failure is then stale,
// and a retry would send an update of the version the Library already holds.
/**
 * First match wins. In-flight tiles carry text and no button; failed and
 * unknown tiles say "See app" because the app page carries that state.
 * @param {{incompatible:boolean, busy?:string, uncertain:boolean, installed:boolean, sameVersion:boolean, updatable:boolean, mine:boolean}} card
 * @returns {{kind:'status', text:string}|{kind:'update'|'open'|'review'}}
 */
export const tileAction = (card) => {
  const { incompatible, busy, uncertain, installed, sameVersion } = card;
  if (incompatible && (!installed || sameVersion)) return { kind: 'status', text: 'This browser cannot run it' };
  if (busy === 'installing') return { kind: 'status', text: 'Adding…' };
  if (busy === 'updating') return { kind: 'status', text: 'Updating…' };
  if (uncertain || (isFailure(busy) && !(installed && sameVersion))) return { kind: 'review' };
  if (updateOffer(card) === 'update') return { kind: 'update' };
  if (installed) return { kind: 'open' };
  return { kind: 'review' };
};

/**
 * @param {{incompatible:boolean, conflict:boolean, busy?:string, uncertain:boolean, installed:boolean, sameVersion:boolean}} card
 * @returns {'cant-run'|'conflict'|InstallState}
 */
export const pageState = ({ incompatible, conflict, busy, uncertain, installed, sameVersion }) => {
  const have = installed || busy === 'installed';
  if (incompatible && (!have || sameVersion)) return 'cant-run';
  if (busy === 'installing' || busy === 'updating') return 'installing';
  if (uncertain) return 'unknown';
  if (conflict) return 'conflict';
  if (isFailure(busy) && !(have && sameVersion)) return 'failed';
  return have ? 'installed' : 'review';
};

const STEPS = Object.freeze([
  { title: 'Look at it', sub: 'You are here' },
  { title: 'Add', sub: 'Peerd checks every file, then adds the app to your Library' },
  { title: 'Open', sub: 'It opens in its own tab' },
]);
const UPDATE_STEP = Object.freeze({ title: 'Update', sub: 'Peerd checks every file, then updates the app in your Library' });
/** @type {Record<InstallState, StepState[]>} */
const STEP_STATES = {
  review: ['current', 'pending', 'pending'],
  installing: ['done', 'working', 'pending'],
  installed: ['done', 'done', 'current'],
  failed: ['done', 'failed', 'pending'],
  unknown: ['done', 'unknown', 'pending'],
};
// why a done step is a check and a title only: its line describes a step the
// user already left, as "You are here" under Look at it would.
// why `action`: an update page says update in its steps too, as in its status.
/** @param {InstallState} state @param {'install'|'update'} [action] the effect the panel shows */
export const installSteps = (state, action = 'install') => STEPS.map((step, i) => {
  const stepState = STEP_STATES[state][i];
  const { title, sub } = i === 1 && action === 'update' ? UPDATE_STEP : step;
  return { title, sub: stepState === 'done' ? null : sub, state: stepState };
});

// why hidden before the install in the browser shell: the page then shows
// only the action. The steps are progress, so they show while an install or
// update runs, fails or is not confirmed.
// why none for the user's own installed app: they made it, so it never went
// through the steps.
/** @param {{browser:boolean, state:InstallState|'cant-run'|'conflict', mine:boolean}} page */
export const stepsShown = ({ browser, state, mine }) => !(mine && state === 'installed')
  && (!browser || state === 'installing' || state === 'failed' || state === 'unknown');

/**
 * Normalize a supplier count from a single-release check:
 * - Positive integer: distinct suppliers with a current, verified, signed claim.
 * - Zero: only from a fresh, completed single-release service check finding no supplier.
 * - Otherwise null (uncertain).
 * @param {unknown} count
 * @returns {number|null}
 */
export const knownSharingCount = (count) =>
  typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : null;

/**
 * Positive supplier count only (>= 1). Used for batch reads, which never report zero.
 * @param {unknown} count
 * @returns {number|null}
 */
export const positiveSharingCount = (count) =>
  typeof count === 'number' && Number.isSafeInteger(count) && count > 0 ? count : null;

/**
 * Map an explicit single-release count into a SharingState (never blank).
 * @param {unknown} count
 * @returns {SharingState}
 */
export const sharingStateFromCount = (count) => {
  const known = knownSharingCount(count);
  if (known == null) return { kind: 'failed' };
  return known > 0 ? { kind: 'count', count: known } : { kind: 'zero' };
};

/**
 * Resolve the UI sharing state for a release.
 * A batch read or cache never produces 'zero': when the batch count is 0 or
 * null while online, the row enters 'checking' and runs a fresh single-release
 * check before showing 'Nobody sharing now' or 'Could not check'.
 * @param {{batchCount?:unknown, singleCheck?:SingleSharingCheck|null, offline:boolean, heardFailed:boolean, checkable:boolean}} input
 * @returns {SharingState}
 */
export const resolveSharingState = ({ batchCount, singleCheck, offline, heardFailed, checkable }) => {
  if (offline || heardFailed) return { kind: 'failed' };
  if (singleCheck) {
    if (singleCheck.status === 'checking') return { kind: 'checking', active: singleCheck.active === true };
    if (singleCheck.status === 'count') {
      const positive = positiveSharingCount(singleCheck.count);
      return positive != null ? { kind: 'count', count: positive } : { kind: 'failed' };
    }
    if (singleCheck.status === 'zero') return { kind: 'zero' };
    return { kind: 'failed' };
  }
  const positive = positiveSharingCount(batchCount);
  if (positive != null) return { kind: 'count', count: positive };
  return checkable ? { kind: 'checking', active: false } : { kind: 'failed' };
};

/**
 * Plain words for a SharingState in details/cards (never blank, never "0", never "Unavailable").
 * @param {SharingState} state
 * @returns {string}
 */
export const sharingStateText = (state) => {
  if (state.kind === 'count') return `${state.count} ${state.count === 1 ? 'person' : 'people'} sharing`;
  if (state.kind === 'checking') return 'Checking';
  if (state.kind === 'zero') return 'Nobody sharing now';
  return 'Could not check';
};

/**
 * The stats line of the app page: always includes the sharing state, then the size.
 * @param {{state?:SharingState|null, count?:number|null, size?:string|null}} stats
 * @returns {string}
 */
export const statsLine = ({ state, count, size }) => {
  const resolved = state ?? sharingStateFromCount(count);
  return [sharingStateText(resolved), size].filter(Boolean).join(' · ');
};

export const SHARING_NOTE = 'People can get a copy from you after you add this app.';
// why two lines: "below" must name a list that is on the page.
/** @param {boolean} otherShared Compare versions shows another version that people share */
export const nobodyNote = (otherShared) => otherShared ? 'No one is sharing this version now. Try another below.'
  : 'You can add it when someone who has it is online.';

/** @type {ReadonlyArray<[keyof Declared, string]>} */
const SAYS = Object.freeze([
  ['dweb', 'Uses the peer network'],
  ['instructions', 'Comes with instructions for Peerd'],
  ['observeAct', 'Lets Peerd see and use it'],
]);

/**
 * What peerd read from an app's own files, only for the version `version`
 * names: the host binds it to the hash it checked. A value for another
 * version, or of any other shape, is not known.
 * @param {unknown} value a share-link summary's or a Library record's `declared`
 * @param {unknown} version the version the page shows
 * @returns {Declared|null}
 */
export const verifiedDeclared = (value, version) => {
  const flags = /** @type {Record<string, unknown>|null} */ (value && typeof value === 'object' ? value : null);
  if (!flags || typeof version !== 'string' || !version || flags.hash !== version
      || SAYS.some(([key]) => typeof flags[key] !== 'boolean')) return null;
  return { dweb: flags.dweb === true, instructions: flags.instructions === true, observeAct: flags.observeAct === true };
};

/**
 * "The app says it". `checked` names where peerd read the app's own files: a
 * share link it looked at, or the version the Library holds, which peerd
 * installed or, on this visit, updated. Unchecked, the
 * page says how peerd finds out, never what an app or a peer claims. Checked
 * with nothing recorded (installed before peerd kept it), no section: "Not
 * known yet" would contradict "peerd checked" in What to know.
 * why strong: the agent can then see and use the app, the furthest reach.
 * why the note says when: an edit on this device can change the files after
 * the check, so the facts belong to that check. why `changed` for the
 * Library's copy: an edit keeps the version, so the facts show only while
 * the service worker says the files are still the ones peerd checked.
 * @param {{declared:Declared|null, checked:'link'|'installed'|'updated'|null, action?:'install'|'update', changed?:boolean|null}} input
 * @returns {{kind:'unknown'|'nothing'|'checked', chips:{text:string, strong:boolean}[], line:string|null, note:string|null}|null}
 */
export const saysIt = ({ declared, checked, action = 'install', changed = null }) => {
  if (!checked) {
    return { kind: 'unknown', chips: [], note: null,
      line: `Not known yet. Peerd reads this from the app itself when it checks it. Paste its link or ${action} it, and Peerd checks every file first.` };
  }
  if (!declared || (checked !== 'link' && changed !== false)) return null;
  const chips = SAYS.filter(([key]) => declared[key]).map(([key, text]) => ({ text, strong: key === 'observeAct' }));
  const note = `From the app’s own files, checked when Peerd ${checked === 'link' ? 'looked at it'
    : checked === 'updated' ? 'updated it' : 'installed it'}.`;
  return chips.length
    ? { kind: 'checked', chips, line: null, note }
    : { kind: 'nothing', chips, line: 'It does not use the peer network and has no instructions for Peerd.', note };
};

/**
 * Pending and unknown apps stay visible under every pill: unknown is not absent.
 * @template {DwebApp} T
 * @param {T[]} apps @param {Pill} pill
 * @param {{updatable:(app:T)=>boolean, pending:(app:T)=>boolean, contacts:ReadonlyMap<string,string>}} facts
 */
export const pillFilter = (apps, pill, { updatable, pending, contacts }) => {
  if (pill === 'all') return apps;
  return apps.filter(app => pending(app) || (pill === 'updates' ? updatable(app)
    : typeof app.publisher === 'string' && contacts.has(app.publisher)));
};

// why the store's rule: Contacts saves a name trimmed, with inner spaces
// collapsed and at most 64 characters, so a read shows it in this form.
/** @param {string} name */
export const savedNameForm = (name) => name.trim().replace(/\s+/g, ' ').slice(0, 64);

// why saved rows only, keyed by the full did: an unsaved row has no name the
// user chose, and a presence or card name is whatever the peer claims.
/** @param {unknown} rows the 'contacts/list' contacts */
export const savedContactNames = (rows) => {
  /** @type {Map<string, string>} */
  const names = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const name = typeof row?.name === 'string' ? row.name.trim() : '';
    if (row?.saved === true && typeof row.did === 'string' && name) names.set(row.did, name);
  }
  return names;
};

/**
 * What the maker page menu offers. A saved maker is renamed; an unsaved one
 * gets a name, as Contacts does. why Block needs the user's own key: a block
 * of yourself would hide your own apps and refuse your own files, so Block
 * waits until peerd knows the page is someone else's. A blocked maker is
 * unblocked in Contacts, so the page offers no second block.
 * @param {{did:string, myDid:string|null, saved:boolean, blocked:boolean}} maker
 * @returns {{rename:string, block:boolean}}
 */
export const makerMenu = ({ did, myDid, saved, blocked }) => ({
  rename: saved ? 'Rename' : 'Add a name',
  block: !blocked && typeof myDid === 'string' && !!myDid && myDid !== did,
});

/**
 * The heard cards the offline grid can still use: the latest read, plus
 * earlier cards that `keep` names (apps in the Library or with an effect in
 * flight). Without it the cache holds every card peers ever announced.
 * @param {ReadonlyMap<string, DwebApp>} cache @param {DwebApp[]} latest
 * @param {(id: string) => boolean} keep
 * @returns {Map<string, DwebApp>}
 */
export const keptCards = (cache, latest, keep) => {
  const next = new Map([...cache].filter(([id]) => keep(id)));
  for (const app of latest) if (app.dwapp_id) next.set(app.dwapp_id, app);
  return next;
};

/**
 * The description under an app's name. A heard card always carries the
 * maker's text, so an empty one means the maker gave none. With no card,
 * peerd does not know, so the line claims nothing.
 * @param {unknown} description a heard card's, or undefined without a card
 * @returns {{text:string, missing:boolean}|null}
 */
export const descriptionLine = (description) => typeof description !== 'string' ? null
  : description ? { text: description, missing: false } : { text: 'No description from the maker.', missing: true };

// why: Only show a local image for the exact copy. Never load an image from a peer URL.
/** @param {ReadonlyArray<CatalogRecord>} records */
export const libraryPreviews = records => {
  /** @type {Map<string, string>} */ const images = new Map();
  for (const { thumbnail, dweb } of records) {
    if (typeof dweb?.uri === 'string' && typeof thumbnail === 'string'
        && /^data:image\/(png|webp|jpeg);base64,[a-z0-9+/]+=*$/i.test(thumbnail)) images.set(dweb.uri, thumbnail);
  }
  /** @param {DwebApp} app */
  return app => app.publisher && app.version_id && app.uri === `peerd://${app.publisher}/${app.version_id}`
    ? images.get(app.uri) : undefined;
};

/** @param {CatalogRecord} app */
export const builtIn = app => !!app.dweb?.seed;

/**
 * Library records that came from peers, for the offline grid. The catalog
 * carries no description or size, so a card heard earlier this visit fills
 * them, but only on an exact maker, app and hash match. Stored verified origin
 * and change note survive offline; when neither the record nor an exact card
 * confirms origin, originUnknown stays true so the UI uses neutral credit.
 * @param {ReadonlyArray<CatalogRecord>} records the 'apps/list' apps
 * @param {ReadonlyMap<string, DwebApp>} heard last heard card per dwapp_id
 * @returns {DwebApp[]}
 */
export const libraryPeerApps = (records, heard) => records.flatMap(record => {
  const dweb = record?.dweb;
  if (typeof record?.id !== 'string' || builtIn(record) || typeof dweb?.uri !== 'string') return [];
  const latest = typeof dweb.dwapp_id === 'string' ? heard.get(dweb.dwapp_id) : undefined;
  const card = typeof dweb.dwapp_id === 'string'
    && typeof dweb.publisher === 'string'
    && typeof dweb.version_id === 'string'
    && latest?.dwapp_id === dweb.dwapp_id
    && latest?.publisher === dweb.publisher
    && latest?.version_id === dweb.version_id ? latest : undefined;
  const storedBase = dweb.based_on && typeof dweb.based_on.publisher === 'string'
    && typeof dweb.based_on.dwapp_id === 'string'
    ? {
        publisher: dweb.based_on.publisher,
        dwappId: dweb.based_on.dwapp_id,
        versionId: typeof dweb.based_on.version_id === 'string' ? dweb.based_on.version_id : null,
      }
    : dweb.based_on === null ? null : undefined;
  const basedOn = storedBase !== undefined ? storedBase : card ? (card.basedOn ?? null) : undefined;
  const changes = typeof dweb.changes === 'string' && dweb.changes ? dweb.changes
    : typeof card?.changes === 'string' && card.changes ? card.changes : undefined;
  return [{
    dwapp_id: typeof dweb.dwapp_id === 'string' ? dweb.dwapp_id : dweb.uri,
    uri: dweb.uri,
    name: typeof record.name === 'string' ? record.name : card?.name,
    publisher: typeof dweb.publisher === 'string' ? dweb.publisher : undefined,
    version_id: typeof dweb.version_id === 'string' ? dweb.version_id : undefined,
    description: card?.description,
    size: card?.size,
    ...(basedOn !== undefined ? { basedOn } : { originUnknown: true }),
    ...(changes !== undefined ? { changes } : {}),
  }];
});

export const COMMONS_NAME = 'Chat rooms';
// The names that Chat rooms had before. A Library copy from that time still
// has one. peerd gave that name, not the user, so Discover shows the new one.
const FORMER_COMMONS_NAMES = Object.freeze(['commons', 'Peerd-to-Peerd Commons']);

/**
 * The name Discover shows for a Library app: the name the Library holds, or
 * COMMONS_NAME for Chat rooms with no name or a former name. A name that the
 * user gave it stays.
 * @param {CatalogRecord|undefined} record
 * @returns {string} '' for another app with no name
 */
export const libraryName = (record) => {
  const name = typeof record?.name === 'string' ? record.name.trim() : '';
  return record?.dweb?.seed === 'commons' && (!name || FORMER_COMMONS_NAMES.includes(name)) ? COMMONS_NAME : name;
};

/** @param {CatalogRecord} record */
const addedAt = (record) => typeof record.createdAt === 'number' && Number.isFinite(record.createdAt) ? record.createdAt : null;

/**
 * The "Your apps" row lists Library apps except packaged copies, newest
 * first. A record with no time keeps its Library place after the dated ones.
 * `total` counts every app, so the row can link to the rest.
 * @param {ReadonlyArray<CatalogRecord>} records the 'apps/list' apps
 * @param {number} max
 * @returns {{apps: LibraryApp[], total: number}}
 */
export const yourApps = (records, max) => {
  /** @type {{record:CatalogRecord, id:string, at:number|null}[]} */
  const rows = records.flatMap(record => typeof record?.id === 'string' && record.id && !builtIn(record)
    ? [{ record, id: record.id, at: addedAt(record) }] : []);
  // why no tie-break: the sort is stable, so ties and records with no time keep their Library order.
  rows.sort((a, b) => (a.at === null || b.at === null ? Number(a.at === null) - Number(b.at === null) : b.at - a.at));
  return {
    total: rows.length,
    apps: rows.slice(0, max).map(({ record, id }) => ({ id, name: libraryName(record) || 'Unnamed app' })),
  };
};

/**
 * The no-picture rule: a section draws picture areas only when one of its
 * apps has a picture on this computer. Without one, every card is compact.
 * @template T
 * @param {ReadonlyArray<{art?:T|null}>} items the cards of one section
 * @param {(art:T|null|undefined) => boolean} hasPicture
 */
export const sectionHasPictures = (items, hasPicture) => items.some(item => hasPicture(item.art));

/** @type {Readonly<Record<Exclude<Pill, 'all'>, string>>} */
export const PILL_TITLES = Object.freeze({ contacts: 'From people you know', updates: 'Updates' });
export const CONTACTS_SHOWN = 4;

/**
 * Search separates Library apps from other shared apps.
 * @template A
 * @param {{pill:Pill, searching:boolean, offline:boolean, apps:A[],
 *   known:(app:A)=>boolean, inLibrary:(app:A)=>boolean}} input
 * @returns {{id:'library'|'shared'|'contacts'|'all'|'pill', title:string|null, apps:A[], seeAll:boolean}[]}
 */
export const browseSections = ({ pill, searching, offline, apps, known, inLibrary }) => {
  /** @param {'library'|'shared'|'contacts'|'all'|'pill'} id @param {string|null} title @param {A[]} list @param {boolean} [seeAll] */
  const shared = (id, title, list, seeAll = false) => ({ id, title, apps: list, seeAll });
  const people = apps.filter(known);
  const sections = searching ? [
    shared('library', 'In your Library', apps.filter(inLibrary)),
    shared('shared', 'Shared by people', apps.filter(app => !inLibrary(app))),
  ] : pill !== 'all' ? [shared('pill', PILL_TITLES[pill], apps)]
    : offline ? [shared('all', null, apps)]
      : [shared('contacts', PILL_TITLES.contacts, people.slice(0, CONTACTS_SHOWN), people.length > CONTACTS_SHOWN),
        shared('all', 'More shared apps', apps)];
  return sections.filter(section => section.apps.length > 0);
};

/**
 * The featured app and what "Show me another" does. Only an app with a
 * picture on this computer can be featured. `turn` counts the clicks, so the
 * next click shows the next app and the last one returns to the first.
 * @template A
 * @param {A[]} pictured the shown apps that have a picture, in grid order
 * @param {number} turn
 * @returns {{app:A, another:boolean}|null}
 */
export const featuredPick = (pictured, turn) => pictured.length
  ? { app: pictured[turn % pictured.length], another: pictured.length > 1 } : null;

/**
 * The tab title of an app page: the app, then its maker. Only the app when
 * no maker name is known: a short key is no name.
 * @param {string} name @param {string|null} [maker]
 */
export const pageTitle = (name, maker) => maker ? `${name} \u00b7 ${maker}` : name;

/** @typedef {'root'|'app'|'maker'|'link'} DiscoverPage */
const ID_PAGES = Object.freeze(['app', 'maker']);

/**
 * The Discover page that a route tail names: '' is the root, 'app/<dwapp_id>',
 * and 'maker/<did>' name one page each, and 'link' is the page
 * of a shared link. The link is never in the tail. A tail that names nothing
 * is the root.
 * @param {unknown} tail
 * @returns {{page:DiscoverPage, id:string}}
 */
export const parseDiscoverRoute = (tail) => {
  const text = typeof tail === 'string' ? tail : '';
  if (text === 'link') return { page: 'link', id: '' };
  const cut = text.indexOf('/');
  const page = /** @type {DiscoverPage} */ (text.slice(0, cut));
  const rest = text.slice(cut + 1);
  if (cut === -1 || !ID_PAGES.includes(page) || !rest || rest.includes('/')) return { page: 'root', id: '' };
  try {
    const id = decodeURIComponent(rest);
    return id ? { page, id } : { page: 'root', id: '' };
  } catch { return { page: 'root', id: '' }; }
};

/**
 * The route tail of a Discover page, the reverse of parseDiscoverRoute.
 * @param {{page:DiscoverPage, id?:string}} route
 */
export const discoverTail = ({ page, id = '' }) => page === 'link' ? 'link'
  : ID_PAGES.includes(page) && id ? `${page}/${encodeURIComponent(id)}` : '';
