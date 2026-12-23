// @ts-check
// The real Discover component against a fake host. Each case gets a fresh
// effects object, so no custody leaks between cases.
import m from '/vendor/mithril/mithril.js';
import { describe, it, expect } from '../../framework.js';
import { encodeDidKey } from '/shared/address/did.js';
import { formatDwappUri } from '/shared/address/dwapp-uri.js';
import { immutableAppRoot } from '/shared/address/immutable-app-root.js';
import { discoveryAddress } from '/home/discovery-address.js';
import { createEffects, shortKey } from '/home/discover-model.js';
import { DiscoverSection } from '/home/discover-section.js';
import { transferLabel } from '/home/install-transfer.js';

/** @typedef {import('/home/discover-versions.js').HeardApp} DwebApp */
/** @typedef {import('/home/discover-section.js').Attrs} Attrs */
/** @typedef {{type:string} & Record<string, unknown>} Message */
/** @typedef {{id:string, name?:string, thumbnail?:string, dweb?:Record<string, unknown>}} LibraryRow */
/** @typedef {{did:string, name:string, saved:boolean}} ContactRow */
/**
 * `changedHere`: Library app ids whose files changed on this device.
 * @typedef {{heard:DwebApp[], library:LibraryRow[], contacts:ContactRow[], blocked:string[], linked:number, running:boolean,
 *   lease:string, heardFails:boolean, libraryFails:boolean, changedHere:string[]}} HostState
 */

const KEY = 'peerd.manual-app-install.pending';
const READS = Object.freeze(['bootstrap/ready', 'dweb/distributed/info', 'dweb/base/heard', 'dweb/base/check-sharing', 'apps/list', 'contacts/list', 'dweb/blocked-peers',
  'dweb/app-local-changes', 'dweb/base/install-status']);
const UNKNOWN_INSTALL = 'Peerd is not sure the install finished. It may still finish by itself.';
const RECEIPT_HELD = 'Peerd is not sure the install finished. It may still finish by itself. Install stays off until Peerd knows.';
const MAKER_EMPTY = 'This maker’s apps show up here when the people you are connected to share them.';
const OFFLINE_EMPTY = 'You can still open the apps in your Library. New apps need the peer network.';
const KEEPS_GOING = 'You can leave this page.';
const OPEN_FAILED = 'Peerd could not open this app. Try again.';
const WASM_HINT = 'The WebAssembly hint comes from the maker. Peerd does not check it.';
/** @param {number} n */
const didOf = (n) => encodeDidKey(new Uint8Array(32).fill(n));
const ANA = didOf(1);
const BOB = didOf(2);
const CARL = didOf(3);
const SELF = didOf(9);

/**
 * A heard card. The host gives every card a description string, empty when
 * the maker gave none.
 * @param {string} id @param {string} name @param {string} publisher @param {Partial<DwebApp>} [extra]
 * @returns {DwebApp}
 */
const card = (id, name, publisher, extra = {}) => {
  const version = extra.version_id ?? `${id}-v1`;
  return {
    dwapp_id: id, name, publisher, slug: id, seq: 1, version_id: version, uri: `peerd://${publisher}/${version}`, description: '', ...extra,
  };
};
/** @param {string} id @param {DwebApp} app @param {Record<string, unknown>} [dweb] @returns {LibraryRow} */
const local = (id, app, dweb = {}) => ({
  id, name: app.name,
  dweb: { uri: app.uri, dwapp_id: app.dwapp_id, version_id: app.version_id, seq: app.seq, publisher: app.publisher, ...dweb },
});

/**
 * A fake host. Read routes answer from `state`; `routes` answer the rest.
 * Any other message throws, which a case can see in `calls`.
 * @param {Partial<HostState>} [initial] @param {Record<string, (message: Message) => unknown>} [routes]
 */
const fakeHost = (initial = {}, routes = {}) => {
  /** @type {HostState} */
  const state = {
    heard: [], library: [], contacts: [], blocked: [], linked: 3, running: true, lease: 'active',
    heardFails: false, libraryFails: false, changedHere: [], ...initial,
  };
  /** @type {Message[]} */ const calls = [];
  /** @param {Message} message */
  const send = async (message) => {
    calls.push(message);
    const route = routes[message.type];
    if (route) return route(message);
    if (message.type === 'bootstrap/ready') return { ok: true, featureLeases: { leases: { dweb: { status: state.lease } } } };
    // why no key while it is not running: the real host answers did: null then.
    if (message.type === 'dweb/distributed/info') return { ok: true, running: state.running, linkedCount: state.linked, did: state.running ? SELF : null };
    if (message.type === 'dweb/base/heard') {
      return state.heardFails ? { ok: false, error: 'raw offscreen host epoch' } : { ok: true, apps: state.heard };
    }
    if (message.type === 'dweb/base/check-sharing') {
      const row = state.heard.find(app => app.uri === message.uri);
      const count = typeof row?.peopleSharing === 'number' && Number.isSafeInteger(row.peopleSharing) && row.peopleSharing >= 0
        ? row.peopleSharing : null;
      return { ok: true, count };
    }
    if (message.type === 'apps/list') return state.libraryFails ? { ok: false } : { ok: true, apps: state.library };
    if (message.type === 'contacts/list') return { ok: true, contacts: state.contacts };
    if (message.type === 'dweb/blocked-peers') return { ok: true, blocked: state.blocked };
    if (message.type === 'dweb/app-local-changes') return { ok: true, changed: state.changedHere.includes(String(message.appId)) };
    throw new Error(`unexpected ${message.type}`);
  };
  /** @param {string} type */
  const count = (type) => calls.filter(call => call.type === type).length;
  const writes = () => calls.filter(call => !READS.includes(call.type));
  return { state, calls, send, count, writes };
};

/** @template T @returns {{promise: Promise<T>, resolve: (value: T) => void, reject: (reason: unknown) => void}} */
const deferred = () => {
  /** @type {(value: T) => void} */ let resolve = () => {};
  /** @type {(reason: unknown) => void} */ let reject = () => {};
  /** @type {Promise<T>} */ const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
};

/**
 * @param {Partial<Attrs> & {send: Attrs['send']}} initial
 * @param {{keepReceipt?: boolean, parent?: HTMLElement}} [options]
 */
const mount = (initial, { keepReceipt = false, parent = document.body } = {}) => {
  if (!keepReceipt) sessionStorage.removeItem(KEY);
  const root = document.createElement('div');
  parent.append(root);
  /** @type {Attrs} */ const attrs = { enabled: true, effects: createEffects(), initialSeed: 42, ...initial };
  m.mount(root, { view: () => m(DiscoverSection, attrs) });
  return {
    root, attrs,
    /** @param {Partial<Attrs>} next */
    set: (next) => { Object.assign(attrs, next); m.redraw.sync(); },
    close: () => { m.mount(root, null); root.remove(); },
  };
};

const settle = async () => { await new Promise(resolve => setTimeout(resolve, 0)); m.redraw.sync(); };
/** @param {() => boolean} ready */
const until = async (ready) => {
  const end = performance.now() + 5000;
  while (!ready()) {
    if (performance.now() > end) throw new Error('Discover did not settle');
    await settle();
  }
};
/** @param {ParentNode} root @param {string} selector @returns {HTMLElement} */
const el = (root, selector) => {
  const node = root.querySelector(selector);
  if (!(node instanceof HTMLElement)) throw new Error(`missing ${selector}`);
  return node;
};
/** @param {ParentNode} root @param {string} label @returns {HTMLButtonElement|undefined} */
const button = (root, label) => /** @type {HTMLButtonElement[]} */ ([...root.querySelectorAll('button')])
  .find(node => node.textContent?.trim() === label);
/** @param {ParentNode} root @param {string} label */
const click = async (root, label) => {
  const target = button(root, label);
  if (!target) throw new Error(`no button "${label}"`);
  target.click();
  await settle();
};
/** A real click focuses the control first. @param {ParentNode} root @param {string} label */
const press = async (root, label) => { button(root, label)?.focus(); await click(root, label); };
/**
 * A press on a control that then goes off. Chrome drops its focus (the focus
 * fixup rule); Gecko keeps it on the disabled control. Discover ships on
 * Chrome, so the test settles on its state.
 * @param {ParentNode} root @param {string} label
 */
const pressOff = async (root, label) => {
  await press(root, label);
  const active = document.activeElement;
  if (active instanceof HTMLButtonElement && active.disabled) active.blur();
};
/** @param {Node} root */
const text = (root) => root.textContent ?? '';
/** @param {ParentNode} root @param {string} key */
const tileOf = (root, key) => root.querySelector(`[data-key="${CSS.escape(key)}"]`);
/** @param {ParentNode} root @param {string} key */
const openTile = async (root, key) => { el(root, `[data-key="${CSS.escape(key)}"] .disc-tile-open`).click(); await settle(); };
/** Every action of a tile or row, in order. @param {ParentNode} root @param {string} key */
const tileAction = (root, key) => [...el(root, `[data-key="${CSS.escape(key)}"] .disc-actions, [data-key="${CSS.escape(key)}"] .disc-app-row-action`).children]
  .map(node => text(node).trim()).join(' | ');
/** @param {ParentNode} root @returns {Element[]} */
const sharedTiles = (root) => [...root.querySelectorAll('.disc-tile')];
/** The shared apps' cards. @param {ParentNode} root */
const tileKeys = (root) => sharedTiles(root).map(node => node.getAttribute('data-key'));
/** @param {ParentNode} root @param {string} value */
const enterLink = (root, value) => {
  const input = /** @type {HTMLInputElement} */ (el(root, '.disc-start-form input'));
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  m.redraw.sync();
};
/** @param {ParentNode} root @param {string} value */
const search = (root, value) => {
  const input = /** @type {HTMLInputElement} */ (el(root, 'input.disc-search'));
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  m.redraw.sync();
};
/** @param {ParentNode} root */
const facts = (root) => [...root.querySelectorAll('dl.disc-facts dt')].map(dt => [text(dt), text(/** @type {Element} */ (dt.nextElementSibling))]);
/** @param {ParentNode} root */
const panel = (root) => el(root, '.disc-panel');
/** @param {ParentNode} root */
const libraryLine = (root) => root.querySelector('.disc-footnote[role="status"]');
/** A committed warning, not the installed line. @param {ParentNode} root */
const panelNotice = (root) => text(el(root, '.disc-panel .disc-footnote[role="status"]'));
/** @param {ParentNode} root */
const tileNames = (root) => sharedTiles(root).map(node => text(el(node, '.disc-tile-name')));
const focusPoll = async () => { window.dispatchEvent(new Event('focus')); await settle(); };
/** A stray Enter on whatever has focus. */
const strayEnter = async () => { /** @type {HTMLElement} */ (document.activeElement).click(); await settle(); };

describe('home.discover start list', () => {
  it('network off: renders the start list and sends no message', async () => {
    const host = fakeHost({ heard: [card('a', 'App', ANA)], library: [{ id: 'local-a', name: 'App' }] });
    const view = mount({ send: host.send, enabled: false });
    try {
      await settle();
      window.dispatchEvent(new Event('focus'));
      await settle();
      expect(el(view.root, 'h1').textContent).toBe('Discover');
      expect(view.root.querySelectorAll('li.disc-start-row').length).toBe(2);
      for (const line of ['See apps other people share', 'Open an app a friend sent you',
        'Turn on the peer network to connect straight to other people who use Peerd. There is no central store.',
        'It uses some internet and storage, and other people can see your network address. Your files, chats and keys stay private.',
        'Paste the link they shared. You can look at the app before you install it. This needs the peer network.']) {
        expect(text(view.root)).toContain(line);
      }
      expect(text(el(view.root, '.disc-note-box'))).toBe('Apps run in their own tab and cannot reach the internet by themselves. You can remove an app from your Library at any time.');
      const enable = el(view.root, '[data-network-choice="enable"]');
      expect([enable.textContent, enable.getAttribute('aria-label')]).toEqual(['Turn on', 'Turn on the peer network']);
      // With the network off Discover reads nothing, so it has no Library to list.
      expect(view.root.querySelector('.disc-yours')).toBe(null);
      expect(host.calls.length).toBe(0);
    } finally { view.close(); }
  });

  it('Turn on sends one settings write, stays disabled while saving, and shows a failure', async () => {
    const save = deferred();
    let reconciles = 0;
    const host = fakeHost({}, {
      'settings/update': () => save.promise,
      'state/get': () => ({ ok: true, state: { settings: { dwebChoiceMade: true, dwebEnabled: false } } }),
    });
    const view = mount({ send: host.send, enabled: false, reconcileState: async () => { reconciles++; } });
    try {
      const enable = /** @type {HTMLButtonElement} */ (el(view.root, '[data-network-choice="enable"]'));
      enable.click(); await settle();
      expect(enable.disabled).toBe(true);
      enable.click(); await settle();
      expect(host.calls).toEqual([{ type: 'settings/update', patch: { dwebEnabled: true } }]);
      save.resolve({ ok: false }); await settle();
      expect(text(el(view.root, '[role="alert"]'))).toBe('Peerd could not confirm that the peer network is on. Check again before you try again.');
      expect(enable.disabled).toBe(true);
      expect(reconciles).toBe(1);
      await click(view.root, 'Check again');
      expect(host.count('state/get')).toBe(1);
      expect(view.root.querySelector('[role="alert"]')).toBe(null);
      expect(enable.disabled).toBe(false);
      expect(reconciles).toBe(2);
      expect(host.count('settings/update')).toBe(1);
    } finally { save.resolve({ ok: false }); view.close(); }
  });

  it('Open a shared link opens the share row in place; with the network off Check link stays disabled', async () => {
    const host = fakeHost();
    const view = mount({ send: host.send, enabled: false });
    try {
      await click(view.root, 'Open a shared link');
      expect(view.root.querySelectorAll('li.disc-start-row').length).toBe(2);
      expect(view.root.querySelector('li.disc-start-row.is-open')).toBeTruthy();
      expect(button(view.root, 'Open a shared link')).toBe(undefined);
      expect(document.activeElement).toBe(view.root.querySelector('.disc-start-form input'));
      expect(el(view.root, '.disc-start-form input').getAttribute('aria-label')).toBe('Share link');
      enterLink(view.root, formatDwappUri({ did: ANA, hash: 'a'.repeat(64) }));
      expect(button(view.root, 'Check link')?.disabled).toBe(true);
      expect(text(view.root)).toContain('Turn on the peer network first.');
      button(view.root, 'Check link')?.click(); await settle();
      expect(host.calls.length).toBe(0);
    } finally { view.close(); }
  });
});

describe('home.discover versions', () => {
  const layoutKey = 'peerd.discover.layout';
  const source = card('source', 'Trip planner', BOB, { peopleSharing: 3, size: 64000 });
  const version = card('version', 'Routes', ANA, {
    basedOn: { publisher: BOB, dwappId: 'source', versionId: null },
    peopleSharing: 8, changes: 'Adds stops.', size: 68000,
  });
  const contacts = [{ did: ANA, name: 'Ana', saved: true }];
  const other = card('other', 'Budget', CARL, { peopleSharing: 6, size: 32000 });

  it('shows a matching preview and compares versions in the browser', async () => {
    const root = document.documentElement;
    const shell = root.getAttribute('data-shell');
    const prior = localStorage.getItem(layoutKey);
    const thumbnail = document.createElement('canvas').toDataURL();
    const library = [{ ...local('saved', version), thumbnail }];
    const host = fakeHost({ heard: [source, version, other], contacts, library });
    root.dataset.shell = 'browser';
    localStorage.setItem(layoutKey, 'pictures');
    const view = mount({ send: host.send });
    try {
      await settle();
      expect(el(view.root, '.disc-search').getAttribute('placeholder')).toBe('Search apps and games');
      expect(text(el(view.root, '.disc-contact .disc-credit'))).toBe('By Ana');
      expect(text(el(view.root, '.disc-feature h2'))).toBe(version.name);
      // The picture is a button that opens the app's page.
      const art = el(view.root, 'button.disc-feature-art');
      expect(art.getAttribute('aria-label')).toBe(`View ${version.name}`);
      expect(el(art, 'img').getAttribute('src')).toBe(thumbnail);
      // Only one app has a picture, so there is no other app to show.
      expect([...view.root.querySelectorAll('.disc-feature-actions button')].map(text)).toEqual(['See app']);
      expect(text(el(view.root, 'button.disc-feature-versions'))).toBe('1 other version');
      // The browser shell has no Your apps row: the Library holds those apps.
      expect(view.root.querySelector('.disc-yours')).toBe(null);
      // A section with a picture draws the picture area on every card. A section with none is compact.
      const pictures = (/** @type {string} */ id) => view.root.querySelectorAll(`[data-section="${id}"] .disc-picture`).length;
      expect([pictures('contacts'), pictures('all')]).toEqual([1, 0]);
      expect(el(view.root, '[data-section="contacts"] .disc-picture img').getAttribute('src')).toBe(thumbnail);
      expect([...view.root.querySelectorAll('.disc-section-head h2')].map(text)).toEqual(['From people you know', 'More shared apps']);
      art.click(); await settle();
      expect(text(el(view.root, '.disc-app-title'))).toBe(version.name);
      await click(view.root, 'Discover');
      await openTile(view.root, 'feature:version');
      expect(el(view.root, '.disc-picture img').getAttribute('src')).toBe(thumbnail);
      expect(text(el(view.root, '.disc-versions h3'))).toBe('Compare versions');
      expect(text(el(view.root, '.disc-version[aria-current]'))).toContain('Ana’s version');
      // The row of this version carries the change note, so no section repeats it.
      expect(text(el(view.root, '.disc-version[aria-current] .disc-version-desc'))).toBe('Adds stops.');
      expect(view.root.querySelector('.disc-changes')).toBe(null);
      expect(el(view.root, '.disc-detail-content').classList.contains('disc-detail-content--text')).toBe(false);
      el(view.root, 'button.disc-version').click(); await settle();
      expect(text(el(view.root, '.disc-app-maker'))).toBe(`Original by ${shortKey(BOB)}`);
      // An app without a picture has one column and no picture pane.
      expect(view.root.querySelector('.disc-picture')).toBe(null);
      expect(el(view.root, '.disc-detail-content').classList.contains('disc-detail-content--text')).toBe(true);
      await click(view.root, 'Discover');
      search(view.root, 'Budget');
      expect(view.root.querySelector('.disc-feature')).toBe(null);
      search(view.root, '');
      // The versions count opens the list with that family open, and focus follows.
      await click(view.root, '1 other version');
      expect(el(view.root, 'button[aria-label="List view"]').getAttribute('aria-pressed')).toBe('true');
      expect(view.root.querySelector('.disc-feature')).toBe(null);
      expect(text(el(view.root, '.disc-child .disc-tile-open'))).toBe('Ana’s version');
      const toggle = el(view.root, '[data-key="source"] .disc-expand');
      expect([toggle.getAttribute('aria-expanded'), document.activeElement === toggle]).toEqual(['true', true]);
      expect(host.writes()).toEqual([]);
    } finally {
      view.close();
      if (shell === null) root.removeAttribute('data-shell'); else root.dataset.shell = shell;
      if (prior === null) localStorage.removeItem(layoutKey); else localStorage.setItem(layoutKey, prior);
    }
  });

  it('shows contact versions above families until a filter applies', async () => {
    const host = fakeHost({ heard: [other, source, version], contacts });
    const view = mount({ send: host.send });
    try {
      await settle();
      // why sorted: the pictures keep the explore order, not the order by count.
      expect(tileKeys(view.root).sort()).toEqual(['other', 'source']);
      expect(text(el(view.root, '.disc-contact .disc-footer'))).toContain('8 people sharing');
      expect(text(el(view.root, '[data-key="source"] .disc-footer'))).toContain('3 people sharing · 1 version');
      await openTile(view.root, 'contact:version');
      await click(view.root, 'Discover');
      expect(document.activeElement).toBe(view.root.querySelector('.disc-contact .disc-tile-open'));
      search(view.root, 'Routes');
      expect(view.root.querySelector('.disc-contact')).toBe(null);
      expect(tileKeys(view.root)).toEqual(['version']);
      search(view.root, '');
      await click(view.root, 'From people you know');
      expect(view.root.querySelector('.disc-contact')).toBe(null);
      expect(tileKeys(view.root)).toEqual(['version']);
      expect(host.writes()).toEqual([]);
    } finally { view.close(); }
  });

  it('sorts and expands the list, then remembers the layout', async () => {
    const prior = localStorage.getItem(layoutKey);
    const host = fakeHost({ heard: [source, version, other], contacts, library: [local('saved', version)] });
    let view = mount({ send: host.send });
    const rows = () => [...view.root.querySelectorAll('.disc-list tbody tr')].map(row => row.getAttribute('data-key') ?? '');
    try {
      await settle();
      el(view.root, 'button[aria-label="List"]').click(); await settle();
      expect(el(view.root, 'button[aria-label="List"]').getAttribute('aria-pressed')).toBe('true');
      expect(rows()).toEqual(['source', 'other']);
      expect(text(el(view.root, '[data-key="source"] small'))).toBe('8 in Ana’s version');
      await click(view.root, '1 version');
      expect(rows()).toEqual(['source', 'version', 'other']);
      expect(text(el(view.root, '.disc-child'))).toContain('You know them');
      expect(tileAction(view.root, 'version')).toBe('Open');
      await click(view.root, 'App');
      expect(rows()).toEqual(['other', 'source', 'version']);
      await click(view.root, 'People sharing');
      expect(rows()).toEqual(['source', 'version', 'other']);
      await openTile(view.root, 'version');
      await click(view.root, 'Discover');
      expect(document.activeElement).toBe(view.root.querySelector('.disc-child .disc-tile-open'));
      view.close();
      view = mount({ send: host.send });
      await settle();
      expect(rows()).toEqual(['source', 'other']);
      el(view.root, 'button[aria-label="Pictures"]').click(); await settle();
      expect(localStorage.getItem(layoutKey)).toBe('pictures');
      expect(host.writes()).toEqual([]);
    } finally {
      view.close();
      if (prior === null) localStorage.removeItem(layoutKey); else localStorage.setItem(layoutKey, prior);
    }
  });

  it('opens the original or retries the exact version when nobody shares it', async () => {
    const host = fakeHost({ heard: [source, { ...version, peopleSharing: 0 }], contacts }, {
      'dweb/base/install': () => ({ ok: false, outcomeKnown: false }),
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'source');
      await click(view.root, 'View');
      expect(text(el(view.root, '.disc-byline'))).toContain(`Ana’s version, based on the app by ${shortKey(BOB)}`);
      expect(text(el(view.root, '.disc-changes p'))).toBe('Adds stops.');
      expect(text(el(view.root, '.disc-versions [aria-current]'))).toContain('This one');
      expect(text(view.root)).toContain('Nobody sharing now');
      // One primary action: the original. The retry of this version is next to it.
      expect([...panel(view.root).querySelectorAll('.disc-panel-actions button')].map(node => [text(node), node.classList.contains('primary')]))
        .toEqual([['See original', true], ['Try to add it', false]]);
      expect(text(el(view.root, '.disc-panel-cta .disc-footnote'))).toBe('No one is sharing this version now. Try another below.');
      await click(view.root, 'See original');
      expect(text(el(view.root, '.disc-offer'))).toContain('3 people sharing now');
      await click(view.root, 'View');
      await click(view.root, 'Try to add it');
      expect(host.writes().map(message => message.dwappId)).toEqual(['version']);
      expect(button(view.root, 'Try to add it')).toBe(undefined);
      expect(text(panel(view.root))).toContain(UNKNOWN_INSTALL);
    } finally { view.close(); }
  });

  it('omits missing counts, hides blocked originals and never adds the user twice', async () => {
    const host = fakeHost({ heard: [source, version, card('old', 'Notes', CARL)], blocked: [BOB],
      library: [local('saved', version)] });
    const view = mount({ send: host.send });
    try {
      await settle();
      expect(text(el(view.root, '[data-key="old"] .disc-footer'))).toContain('Could not check');
      expect(el(view.root, '[data-key="old"] .disc-footer').querySelector('.disc-sharing')).toBe(null);
      await openTile(view.root, 'version');
      expect(view.root.querySelector('.disc-versions')).toBe(null);
      expect(text(el(view.root, '.disc-byline')).includes(shortKey(BOB))).toBe(false);
      expect(text(el(view.root, '.disc-offer'))).toContain('8 people sharing now');
      expect(button(view.root, 'Show in Library')).toBeTruthy();
    } finally { view.close(); }
  });
});

describe('home.discover root states', () => {
  it('a heard failure shows a bounded alert, never the raw error, an empty-network claim or a false looking line', async () => {
    const host = fakeHost({ heardFails: true });
    const view = mount({ send: host.send });
    try {
      await settle();
      expect(text(el(view.root, '[role="alert"]'))).toContain('could not check for new apps');
      expect(text(view.root).includes('raw offscreen host epoch')).toBe(false);
      expect(text(view.root).includes('No shared apps yet')).toBe(false);
      // Peers are linked: the status row says so and offers Refresh, with one Open a shared link.
      expect(text(el(view.root, '.disc-status-live'))).toBe('Connected to 3 people');
      expect(text(view.root).includes('Looking for people')).toBe(false);
      expect(view.root.querySelectorAll('[data-paste-link]').length).toBe(1);
      host.state.heardFails = false;
      host.state.heard = [card('a', 'App A', ANA)];
      el(view.root, 'button.disc-refresh').click(); await settle();
      expect(tileKeys(view.root)).toEqual(['a']);
      expect(view.root.querySelector('[role="alert"]')).toBe(null);
    } finally { view.close(); }
  });

  it('shows the connected, looking, empty and offline roots; Try again starts once', async () => {
    const two = [card('a', 'App A', ANA), card('b', 'App B', BOB)];
    const connected = fakeHost({ heard: two, linked: 1 });
    let view = mount({ send: connected.send });
    try {
      await settle();
      expect(text(el(view.root, '.disc-status-live'))).toBe('Connected to 1 person');
      expect(text(el(view.root, '.disc-status-count'))).toBe('2 apps shared');
      expect(tileKeys(view.root).length).toBe(2);
      expect([...view.root.querySelectorAll('.disc-section-head h2')].map(text)).toEqual(['More shared apps']);
      // The order is fixed for the visit: there is no Shuffle.
      expect(button(view.root, 'Shuffle')).toBe(undefined);
    } finally { view.close(); }

    /** @param {ParentNode} root */
    const boxActions = (root) => [...el(root, '.disc-empty').querySelectorAll('button')].map(node => text(node).trim());
    view = mount({ send: fakeHost({ lease: 'starting' }).send });
    try {
      await settle();
      // The waiting block says what is happening, with a spinner, and its text goes on from it.
      const waiting = el(view.root, '.disc-empty');
      const title = el(waiting, 'h2');
      expect([text(title), title.getAttribute('role')]).toEqual(['Looking for people who share apps…', 'status']);
      expect(waiting.querySelector('.peerd-spinner')?.getAttribute('aria-hidden')).toBe('true');
      expect(text(el(waiting, 'p'))).toBe('This can take a minute.');
      expect(text(el(view.root, 'h1'))).toBe('Discover');
      expect(boxActions(view.root)).toEqual(['Open a shared link']);
      expect(view.root.querySelector('input.disc-search')).toBe(null);
      expect(view.root.querySelector('.disc-pills')).toBe(null);
    } finally { view.close(); }

    let library = 0;
    view = mount({ send: fakeHost({ linked: 3 }).send, onLibrary: () => { library++; } });
    try {
      await settle();
      expect(text(el(view.root, '.disc-empty h2'))).toBe('No shared apps yet');
      expect(view.root.querySelector('.disc-pills')).toBe(null);
      expect(text(view.root)).toContain('Apps show up here when the people you are connected to share them. You can share one of yours from your Library.');
      expect(boxActions(view.root)).toEqual(['Go to Library']);
      await click(view.root, 'Go to Library');
      expect(library).toBe(1);
    } finally { view.close(); }

    const start = deferred();
    const offline = fakeHost({ heard: two, running: false }, { 'dweb/base/start': () => start.promise });
    view = mount({ send: offline.send });
    try {
      await settle();
      expect(text(el(view.root, '.disc-status-live'))).toBe('Peer network is offline');
      expect(view.root.querySelector('.disc-status-count')).toBe(null);
      expect(view.root.querySelector('.disc-refresh')).toBe(null);
      // No Library app from peers: one line under the pills, and no new button.
      const empty = el(view.root, '.disc-empty');
      expect(text(empty)).toBe(OFFLINE_EMPTY);
      expect(empty.classList.contains('disc-empty--boxed')).toBe(false);
      expect(empty.querySelector('button')).toBe(null);
      await click(view.root, 'Try again');
      expect(button(view.root, 'Connecting…')?.disabled).toBe(true);
      button(view.root, 'Connecting…')?.click(); await settle();
      expect(offline.count('dweb/base/start')).toBe(1);
      offline.state.running = true;
      start.resolve({ ok: true }); await settle();
      expect(text(el(view.root, '.disc-status-live'))).toBe('Connected to 3 people');
      expect(offline.count('dweb/base/start')).toBe(1);
    } finally { start.resolve({ ok: true }); view.close(); }
  });

  it('browser shell: one frame for every root, the empty block with one action, See all, and Show me another', async () => {
    const root = document.documentElement;
    const shell = root.getAttribute('data-shell');
    const layoutKey = 'peerd.discover.layout';
    const prior = localStorage.getItem(layoutKey);
    root.dataset.shell = 'browser';
    localStorage.setItem(layoutKey, 'pictures');
    /** @param {ParentNode} view */
    const frame = (view) => [!!view.querySelector('h1'), !!view.querySelector('input.disc-search'), !!button(view, 'Open a shared link'),
      [...view.querySelectorAll('.disc-pill')].map(text), view.querySelectorAll('.disc-layout button').length];
    const whole = [true, true, true, ['All', 'From people you know'], 2];
    let view = mount({ send: fakeHost({ lease: 'starting' }).send });
    try {
      await settle();
      // Looking: the same frame, with one waiting line.
      expect(frame(view.root)).toEqual(whole);
      expect(text(el(view.root, '.disc-status-live'))).toBe('Looking for people who share apps…');
      expect([view.root.querySelector('.disc-empty'), view.root.querySelector('.disc-start-list'), tileKeys(view.root).length]).toEqual([null, null, 0]);
      view.close();

      let library = 0;
      view = mount({ send: fakeHost({ linked: 3 }).send, onLibrary: () => { library++; } });
      await settle();
      // Empty: the same frame, then the empty block with one main action.
      expect(frame(view.root)).toEqual(whole);
      const none = el(view.root, '.disc-empty.empty-state');
      expect(text(el(none, 'h2'))).toBe('No shared apps yet');
      expect([...none.querySelectorAll('button')].map(node => [text(node), node.classList.contains('primary')])).toEqual([['Go to Library', true]]);
      await click(view.root, 'Go to Library');
      expect([library, tileKeys(view.root).length]).toEqual([1, 0]);
      view.close();

      const thumbnail = document.createElement('canvas').toDataURL();
      const heard = ['one', 'two', 'three', 'four', 'five'].map(id => card(id, `App ${id}`, ANA));
      const host = fakeHost({
        heard, contacts: [{ did: ANA, name: 'Ana', saved: true }],
        library: [{ ...local('l-one', heard[0]), thumbnail }, { ...local('l-two', heard[1]), thumbnail }],
      });
      view = mount({ send: host.send });
      await settle();
      expect(frame(view.root)).toEqual(whole);
      // More than four apps from people the user knows: the section shows four and a way to the rest.
      expect(view.root.querySelectorAll('[data-section="contacts"] .disc-contact').length).toBe(4);
      const featured = () => text(el(view.root, '.disc-feature h2'));
      const said = () => text(el(view.root, '.disc-view > p.sr-only[role="status"]'));
      const first = featured();
      expect(said()).toBe('');
      // Two apps have a picture, so the hero can show the other one, and it stays on the page.
      await press(view.root, 'Show me another');
      const second = featured();
      expect([first, second].sort()).toEqual(['App one', 'App two']);
      expect(said()).toBe(`Featured app, ${second}`);
      expect(document.activeElement).toBe(button(view.root, 'Show me another'));
      await click(view.root, 'Show me another');
      expect(featured()).toBe(first);
      await click(view.root, 'See all');
      expect(button(view.root, 'From people you know')?.getAttribute('aria-pressed')).toBe('true');
      expect([tileKeys(view.root).length, view.root.querySelector('.disc-feature')]).toEqual([5, null]);
      expect(host.writes()).toEqual([]);
    } finally {
      view.close();
      if (shell === null) root.removeAttribute('data-shell'); else root.dataset.shell = shell;
      if (prior === null) localStorage.removeItem(layoutKey); else localStorage.setItem(layoutKey, prior);
    }
  });

  it('offline grid shows only Library apps from peers, each with Open', async () => {
    const kept = card('kept', 'Kept app', ANA, { description: 'Already here.' });
    const newer = card('kept', 'Kept app', ANA, { version_id: 'kept-v2', seq: 2, uri: `peerd://${ANA}/kept-v2` });
    const host = fakeHost({
      heard: [newer, card('new', 'New app', BOB)], running: false,
      library: [local('local-kept', kept), { id: 'local-only', name: 'Made here' }],
    }, { 'apps/open': () => ({ ok: true }) });
    const view = mount({ send: host.send });
    try {
      await settle();
      expect(tileKeys(view.root)).toEqual(['kept']);
      expect(tileAction(view.root, 'kept')).toBe('Open');
      // Offline, a tile says where the app is and offers no update.
      expect(text(el(view.root, '[data-key="kept"] .disc-tile-meta'))).toBe('In your Library');
      expect(text(view.root).includes('new version ready')).toBe(false);
      el(view.root, '[data-key="kept"] .disc-tile-action').click(); await settle();
      expect(host.writes()).toEqual([{ type: 'apps/open', appId: 'local-kept' }]);
    } finally { view.close(); }
  });

  it('offline, the line about Library apps waits for a good Library read', async () => {
    const first = deferred();
    /** @type {unknown[]} */ const replies = [first.promise, { ok: false }];
    const host = fakeHost({ running: false }, { 'apps/list': () => replies.length ? replies.shift() : { ok: true, apps: [] } });
    const view = mount({ send: host.send });
    try {
      await settle();
      expect(text(el(view.root, '.disc-status-live'))).toBe('Peer network is offline');
      expect(text(/** @type {Element} */ (libraryLine(view.root)))).toBe('Checking your Library…');
      expect(text(view.root).includes(OFFLINE_EMPTY)).toBe(false);
      first.resolve({ ok: false }); await settle();
      // The offline root offers no Install, so the line names what it shows.
      expect(text(/** @type {Element} */ (libraryLine(view.root))))
        .toBe('Peerd could not read your Library. Peerd tries again by itself.');
      expect(text(view.root).includes(OFFLINE_EMPTY)).toBe(false);
      await focusPoll();
      expect(text(view.root).includes(OFFLINE_EMPTY)).toBe(false);
      await focusPoll();
      expect(libraryLine(view.root)).toBe(null);
      expect(text(el(view.root, '.disc-empty'))).toBe(OFFLINE_EMPTY);
      // A failed refresh keeps the list and says it may be out of date.
      replies.push({ ok: false });
      await focusPoll();
      expect(text(/** @type {Element} */ (libraryLine(view.root))))
        .toBe('Peerd could not refresh your Library. This list may be out of date. Peerd tries again by itself.');
      expect(text(el(view.root, '.disc-empty'))).toBe(OFFLINE_EMPTY);
      expect(host.writes().length).toBe(0);
    } finally { first.resolve({ ok: false }); view.close(); }
  });

  it('an offline blip keeps the order of the online grid', async () => {
    const d = card('d', 'D', didOf(4));
    const e = card('e', 'E', didOf(5));
    const host = fakeHost({
      heard: [card('a', 'A', ANA), card('b', 'B', BOB), card('c', 'C', CARL), d, e], library: [local('lib-d', d), local('lib-e', e)],
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      const before = tileKeys(view.root);
      host.state.running = false;
      await focusPoll();
      expect(tileKeys(view.root).sort()).toEqual(['d', 'e']);
      host.state.running = true;
      await focusPoll();
      expect(tileKeys(view.root)).toEqual(before);
    } finally { view.close(); }
  });

  it('offline, an app page shows the version in the Library and offers no update', async () => {
    const installed = card('a', 'App A', ANA);
    const host = fakeHost({ heard: [card('a', 'App A', ANA, { version_id: 'a-v2', seq: 2 })], library: [local('lib-a', installed)] }, {
      'apps/open': () => ({ ok: true }),
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      expect(tileAction(view.root, 'a')).toBe('Update | Open');
      // The heard read fails while the network is offline, so the newer card stays in memory.
      host.state.running = false;
      host.state.heardFails = true;
      await focusPoll();
      expect(tileAction(view.root, 'a')).toBe('Open');
      await openTile(view.root, 'a');
      expect(button(view.root, 'Update')).toBe(undefined);
      expect(text(panel(view.root))).toContain('In your Library');
      await click(view.root, 'Technical details');
      expect(facts(view.root).find(([label]) => label === 'Version')?.[1]).toBe('a-v1');
      await click(view.root, 'Open');
      expect(host.writes()).toEqual([{ type: 'apps/open', appId: 'lib-a' }]);
    } finally { view.close(); }
  });

  it('a card that left the heard list before it reached the Library is not kept', async () => {
    const gone = card('gone', 'Gone app', BOB, { description: 'Only peers said this.' });
    const host = fakeHost({ heard: [gone] });
    const view = mount({ send: host.send });
    try {
      await settle();
      host.state.heard = [];
      await focusPoll();
      host.state.library = [local('local-gone', gone)];
      host.state.running = false;
      await focusPoll();
      expect(tileKeys(view.root)).toEqual(['gone']);
      // Nothing peers said is kept, and peerd does not know what the maker
      // said, so the tile claims nothing: never that the maker gave none.
      expect(el(view.root, '[data-key="gone"]').querySelector('.disc-tile-desc')).toBe(null);
      expect(text(view.root).includes('No description from the maker.')).toBe(false);
    } finally { view.close(); }
  });

  it('the offline grid keeps what peers said about a Library app after its card leaves the heard list', async () => {
    const kept = card('kept', 'Kept app', ANA, { description: 'Still described.' });
    const host = fakeHost({ heard: [kept, card('gone', 'Gone app', BOB)], library: [local('local-kept', kept)] });
    const view = mount({ send: host.send });
    try {
      await settle();
      host.state.heard = [];
      await focusPoll();
      host.state.running = false;
      await focusPoll();
      expect(tileKeys(view.root)).toEqual(['kept']);
      expect(text(el(view.root, '[data-key="kept"] .disc-tile-desc'))).toBe('Still described.');
    } finally { view.close(); }
  });

  it('a root change under the user keeps focus and typed text in the share row, the search and the status row', async () => {
    // Looking for people while typing a link, then someone shares an app.
    const looking = fakeHost({ lease: 'starting' });
    let view = mount({ send: looking.send });
    try {
      await settle();
      await press(view.root, 'Open a shared link');
      const input = /** @type {HTMLInputElement} */ (el(view.root, '.disc-start-form input'));
      expect(document.activeElement).toBe(input);
      // The share row sits under the head, above the waiting block, as on every root.
      expect(!!(input.compareDocumentPosition(el(view.root, '.disc-empty')) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
      enterLink(view.root, 'dwapp://content/partial');
      looking.state.lease = 'active';
      looking.state.heard = [card('a', 'App A', ANA)];
      await focusPoll();
      expect(tileKeys(view.root)).toEqual(['a']);
      expect(el(view.root, '.disc-start-form input')).toBe(input);
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe('dwapp://content/partial');
      // Then the peer network goes offline: an open row stays where it was.
      looking.state.running = false;
      await focusPoll();
      expect(text(el(view.root, '.disc-status-live'))).toBe('Peer network is offline');
      expect(el(view.root, '.disc-start-form input')).toBe(input);
      expect(document.activeElement).toBe(input);
    } finally { view.close(); }

    // Typing a search, then the peer network goes offline.
    const app = card('a', 'App A', ANA);
    const offline = fakeHost({ heard: [app], library: [local('local-a', app)] });
    view = mount({ send: offline.send });
    try {
      await settle();
      const box = /** @type {HTMLInputElement} */ (el(view.root, 'input.disc-search'));
      box.focus();
      search(view.root, 'app');
      offline.state.running = false;
      await focusPoll();
      expect(text(el(view.root, '.disc-status-live'))).toBe('Peer network is offline');
      expect(el(view.root, 'input.disc-search')).toBe(box);
      expect(document.activeElement).toBe(box);
      expect(box.value).toBe('app');
    } finally { view.close(); }

    // On Refresh in the connected-empty root, then the first app is shared.
    const empty = fakeHost({ linked: 3 });
    view = mount({ send: empty.send });
    try {
      await settle();
      expect(text(view.root)).toContain('No shared apps yet');
      const status = el(view.root, '.disc-status');
      const refresh = el(view.root, 'button.disc-refresh');
      refresh.focus();
      empty.state.heard = [card('a', 'App A', ANA)];
      await focusPoll();
      expect(tileKeys(view.root)).toEqual(['a']);
      expect(el(view.root, '.disc-status')).toBe(status);
      expect(document.activeElement).toBe(refresh);
    } finally { view.close(); }

    // On the status-row Open a shared link, then the network goes offline: Try
    // again is a new node, so a stray key press never starts the network.
    const offlineLater = fakeHost({ heard: [card('a', 'App A', ANA)] }, { 'dweb/base/start': () => ({ ok: true }) });
    view = mount({ send: offlineLater.send });
    try {
      await settle();
      button(view.root, 'Open a shared link')?.focus();
      offlineLater.state.running = false;
      await focusPoll();
      expect(text(el(view.root, '.disc-status-live'))).toBe('Peer network is offline');
      expect(document.activeElement === button(view.root, 'Try again')).toBe(false);
      await strayEnter();
      expect(offlineLater.count('dweb/base/start')).toBe(0);
    } finally { view.close(); }
  });
});

describe('home.discover cards', () => {
  it('shows shared apps and leaves seed copies in the Library', async () => {
    const library = [
      { id: 'rooms', dweb: { seed: 'commons' }, name: 'Chat rooms' },
    ];
    const host = fakeHost({ library, heard: [card('shared', 'Chat rooms', ANA)] });
    const view = mount({ send: host.send });
    try {
      await settle();
      expect(tileKeys(view.root)).toEqual(['shared']);
      expect(view.root.querySelector('.disc-yours, [data-section="included"]')).toBe(null);
      expect(button(view.root, 'Made by Peerd')).toBe(undefined);
      expect(host.writes()).toEqual([]);
      expect(library.length).toBe(1);
    } finally { view.close(); }
  });

  it('cards: the name is a heading with one button, a neutral letter mark, and no picture area without a local picture', async () => {
    const host = fakeHost({ heard: [card('a', 'App A', ANA, { description: 'Does a thing.' })] });
    const view = mount({ send: host.send });
    try {
      await settle();
      const tile = el(view.root, '[data-key="a"]');
      expect(el(tile, '.disc-tile-name').tagName).toBe('H3');
      expect(tile.querySelectorAll('.disc-tile-name button.disc-tile-open').length).toBe(1);
      const mark = el(tile, '.app-mark');
      expect([text(mark), mark.classList.contains('app-mark--letter'), mark.getAttribute('style')?.includes('background') ?? false]).toEqual(['A', true, false]);
      expect([tile.classList.contains('disc-compact'), tile.querySelector('.disc-picture')]).toEqual([true, null]);
      expect(view.root.querySelector('.disc-letter')).toBe(null);
      expect(view.root.querySelector('.disc-feature')).toBe(null);
    } finally { view.close(); }
  });
});

describe('home.discover your apps', () => {
  /** @param {string} id @param {string} name @param {number} [createdAt] @param {Record<string, unknown>} [dweb] @returns {LibraryRow & {createdAt?:number}} */
  const row = (id, name, createdAt, dweb) => ({ id, name, ...(createdAt === undefined ? {} : { createdAt }), ...(dweb ? { dweb } : {}) });
  /** @param {ParentNode} root */
  const yours = (root) => [...root.querySelectorAll('.disc-yours-item')].map(item => item.getAttribute('data-app-id'));

  it('lists the Library apps above browsing, the most recently added first, each with Open; never as tiles', async () => {
    const peer = card('peer', 'Peer app', BOB);
    const host = fakeHost({
      heard: [peer],
      library: [row('older', 'Older app', 100), row('undated', 'Undated app'), row('newest', 'Newest app', 300), local('lib-peer', peer)],
    }, { 'apps/open': () => ({ ok: true }) });
    const view = mount({ send: host.send });
    try {
      await settle();
      expect(text(el(view.root, '.disc-yours h2'))).toBe('Your apps');
      // Dated records newest first; a record with no time keeps its Library place after them.
      expect(yours(view.root)).toEqual(['newest', 'older', 'undated', 'lib-peer']);
      expect([...view.root.querySelectorAll('.disc-yours-name')].map(node => text(node))).toEqual(['Newest app', 'Older app', 'Undated app', 'Peer app']);
      expect(el(view.root, '.disc-yours').querySelector('.disc-card, .disc-tile, [data-key]')).toBe(null);
      expect(tileKeys(view.root)).toEqual(['peer']);
      // The search comes first.
      expect(!!(el(view.root, 'input.disc-search').compareDocumentPosition(el(view.root, '.disc-yours')) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
      expect(button(el(view.root, '.disc-yours'), 'See all in Library')).toBe(undefined);
      el(view.root, '[data-app-id="undated"] button').click(); await settle();
      expect(host.writes()).toEqual([{ type: 'apps/open', appId: 'undated' }]);
      expect(view.root.querySelector('.disc-back')).toBe(null);
    } finally { view.close(); }
  });

  it('shows at most six, with a link to the rest of the Library', async () => {
    const library = Array.from({ length: 8 }, (_, i) => row(`app-${i}`, `App ${i}`, i));
    let opened = 0;
    const view = mount({ send: fakeHost({ library }).send, onLibrary: () => { opened++; } });
    try {
      await settle();
      expect(yours(view.root)).toEqual(['app-7', 'app-6', 'app-5', 'app-4', 'app-3', 'app-2']);
      await click(el(view.root, '.disc-yours'), 'See all in Library');
      expect(opened).toBe(1);
    } finally { view.close(); }
  });

  it('shows on the looking, empty and offline roots, and stays hidden while the Library holds nothing', async () => {
    const library = [row('mine', 'My app', 1)];
    for (const initial of [{ lease: 'starting' }, { linked: 3 }, { running: false }]) {
      const view = mount({ send: fakeHost({ ...initial, library }).send });
      try {
        await settle();
        expect(yours(view.root)).toEqual(['mine']);
      } finally { view.close(); }
    }
    const empty = mount({ send: fakeHost({ heard: [card('a', 'App A', ANA)] }).send });
    try {
      await settle();
      expect(empty.root.querySelector('.disc-yours')).toBe(null);
    } finally { empty.close(); }
  });

  it('offline with Library apps from peers, the grid lists each with Open, so Your apps does not list them twice', async () => {
    const peer = card('peer', 'Peer app', BOB);
    const view = mount({ send: fakeHost({ running: false, library: [local('lib-peer', peer), row('mine', 'My app', 1)] }).send });
    try {
      await settle();
      expect(text(el(view.root, '.disc-status-live'))).toBe('Peer network is offline');
      expect(tileKeys(view.root)).toEqual(['peer']);
      expect(tileAction(view.root, 'peer')).toBe('Open');
      expect(view.root.querySelector('.disc-yours')).toBe(null);
    } finally { view.close(); }
  });

  it('an Open that fails or may not have opened says so in its own row only', async () => {
    let outcome = 'failed';
    const host = fakeHost({ linked: 3, library: [row('mine', 'My app', 1)] }, {
      'apps/open': () => { if (outcome === 'lost') throw new Error('renderer deadline'); return { ok: false, outcomeKnown: true }; },
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      expect(text(el(view.root, '.disc-empty h2'))).toBe('No shared apps yet');
      el(view.root, '[data-app-id="mine"] button').click(); await settle();
      expect(text(el(view.root, '[data-app-id="mine"] [role="alert"]'))).toBe(OPEN_FAILED);
      expect(view.root.querySelectorAll('[role="alert"]').length).toBe(1);
      outcome = 'lost';
      el(view.root, '[data-app-id="mine"] button').click(); await settle();
      const line = el(view.root, '[data-app-id="mine"] [role="status"]');
      expect([text(line), line.classList.contains('error')]).toEqual(['Peerd is not sure the app opened. Check your tabs.', false]);
      expect(host.count('apps/open')).toBe(2);
    } finally { view.close(); }
  });
});

describe('home.discover tiles and filters', () => {
  it('tile ladder: can not run, then Update with Open, then Open, then See app; a tile with no button opens from the keyboard', async () => {
    const old = card('upd', 'Updater', BOB);
    const mineOld = card('mine', 'Mine', SELF);
    const host = fakeHost({
      heard: [
        card('cant', 'Cant run', CARL, { version_id: 'cant-v2', seq: 2, runtimeCompatibility: { status: 'unsupported', message: 'Unsupported App runtime target: wasi.' } }),
        card('upd', 'Updater', BOB, { version_id: 'upd-v2', seq: 2, uri: `peerd://${BOB}/upd-v2` }),
        card('open', 'Opener', ANA),
        card('rev', 'Reviewer', ANA),
        card('mine', 'Mine', SELF, { version_id: 'mine-v2', seq: 2 }),
      ],
      library: [local('local-upd', old), local('local-open', card('open', 'Opener', ANA)), local('local-mine', mineOld)],
    }, { 'apps/open': () => ({ ok: true }) });
    const view = mount({ send: host.send });
    try {
      await settle();
      expect(tileAction(view.root, 'cant')).toBe('This browser cannot run it');
      expect(el(view.root, '[data-key="cant"] .disc-actions').querySelector('button')).toBe(null);
      // An installed app says where it is; the one with a newer version says so too.
      expect(tileAction(view.root, 'upd')).toBe('Update | Open');
      /** @param {string} key */
      const meta = (key) => text(el(view.root, `[data-key="${key}"] .disc-tile-meta`));
      expect(meta('upd')).toBe('In your Library · new version ready');
      expect(meta('open')).toBe('In your Library');
      expect(meta('rev')).toBe(`Made by ${shortKey(ANA)}`);
      expect(tileAction(view.root, 'open')).toBe('Open');
      expect(tileAction(view.root, 'rev')).toBe('See app');
      expect(tileAction(view.root, 'mine')).toBe('Open');
      expect(text(view.root).includes('Update ready')).toBe(false);

      el(view.root, '[data-key="open"] .disc-tile-action').click(); await settle();
      expect(host.writes()).toEqual([{ type: 'apps/open', appId: 'local-open' }]);
      expect(view.root.querySelector('.disc-back')).toBe(null);
      // Open next to Update runs the version the Library holds, and stays on the root.
      el(view.root, '[data-key="upd"] .disc-actions button.secondary').click(); await settle();
      expect(host.writes().at(-1)).toEqual({ type: 'apps/open', appId: 'local-upd' });
      expect(view.root.querySelector('.disc-back')).toBe(null);

      const name = el(view.root, '[data-key="cant"] .disc-tile-open');
      expect(name.tagName).toBe('BUTTON');
      name.focus();
      expect(document.activeElement).toBe(name);
      name.click(); await settle();
      expect(text(view.root)).toContain('This browser cannot run this app.');
      expect(host.writes().length).toBe(2);
    } finally { view.close(); }
  });

  it('a tile with no description says the maker gave none', async () => {
    const host = fakeHost({ heard: [card('bare', 'Bare app', ANA), card('said', 'Said app', BOB, { description: 'Says what it does.' })] });
    const view = mount({ send: host.send });
    try {
      await settle();
      const bare = el(view.root, '[data-key="bare"] .disc-tile-desc');
      expect([text(bare), bare.classList.contains('is-missing')]).toEqual(['No description from the maker.', true]);
      expect(text(el(view.root, '[data-key="said"] .disc-tile-desc'))).toBe('Says what it does.');
      expect(el(view.root, '[data-key="said"] .disc-tile-desc').classList.contains('is-missing')).toBe(false);
    } finally { view.close(); }
  });

  it('the search asks what the user wants to do, and a task finds an app by any of its words', async () => {
    const host = fakeHost({ heard: [
      card('split', 'Expense splitter', ANA, { description: 'Split shared costs and settle up with friends.' }),
      card('trip', 'Trip planner', BOB, { description: 'Plan routes, stops and packing lists.' }),
      card('chess', 'Chess clock', CARL, { description: 'A two-player clock.' }),
    ] });
    const view = mount({ send: host.send });
    try {
      await settle();
      const input = /** @type {HTMLInputElement} */ (el(view.root, 'input.disc-search'));
      const label = el(view.root, `label[for="${input.id}"]`);
      expect(text(label)).toBe('What do you want to do?');
      expect(input.getAttribute('aria-label')).toBe(null);
      expect(input.placeholder).toBe('What do you want to do?');
      // The search sits above the pills, as drawn.
      expect(!!(input.compareDocumentPosition(el(view.root, '.disc-pills')) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
      search(view.root, 'split a bill');
      expect(tileKeys(view.root)).toEqual(['split']);
      search(view.root, 'plan a trip');
      expect(tileKeys(view.root)).toEqual(['trip']);
      search(view.root, 'cl');
      expect(tileKeys(view.root)).toEqual(['chess']);
      expect(host.writes().length).toBe(0);
    } finally { view.close(); }
  });

  it('a search on All finds shared apps and skips packaged apps', async () => {
    const host = fakeHost({ heard: [card('group', 'Group chat', ANA), card('trip', 'Trip planner', BOB)] });
    const view = mount({ send: host.send });
    try {
      await settle();
      expect(tileKeys(view.root).sort()).toEqual(['group', 'trip']);
      const titles = () => [...view.root.querySelectorAll('.disc-section-head h2')].map(text);
      search(view.root, 'chat');
      expect(tileNames(view.root)).toEqual(['Group chat']);
      expect(titles()).toEqual(['Shared by people']);
      search(view.root, 'chart');
      expect(tileNames(view.root)).toEqual([]);
      expect(titles()).toEqual([]);
      expect(text(el(view.root, '.disc-empty'))).toContain('No matching apps');
      await click(view.root, 'From people you know');
      expect(text(el(view.root, '.disc-empty'))).toContain('No matching apps');
      await click(view.root, 'Clear search and filters');
      expect(tileKeys(view.root).sort()).toEqual(['group', 'trip']);
      expect(host.writes().length).toBe(0);
    } finally { view.close(); }
  });

  it('pills: All, From people you know (saved only), Updates while an update exists, and Clear search and filters', async () => {
    const host = fakeHost({
      heard: [
        card('upd', 'Updater', CARL, { version_id: 'upd-v2', seq: 2 }),
        card('ana', 'Ana app', ANA),
        card('bob', 'Bob app', BOB),
        card('new', 'New app', CARL),
      ],
      library: [local('local-upd', card('upd', 'Updater', CARL))],
      contacts: [{ did: ANA, name: 'Ana', saved: true }, { did: BOB, name: 'Bob', saved: false }],
    });
    const view = mount({ send: host.send });
    /** @param {string} label */
    const pressed = (label) => button(view.root, label)?.getAttribute('aria-pressed');
    try {
      await settle();
      const group = el(view.root, '.disc-pills');
      expect([group.getAttribute('role'), group.getAttribute('aria-label')]).toEqual(['group', 'Filter apps']);
      expect([...view.root.querySelectorAll('.disc-pill')].map(node => text(node))).toEqual(['All', 'From people you know', 'Updates']);
      expect(pressed('All')).toBe('true');
      expect(tileKeys(view.root).length).toBe(4);
      await click(view.root, 'Updates');
      expect(pressed('Updates')).toBe('true');
      expect(pressed('All')).toBe('false');
      expect(tileKeys(view.root)).toEqual(['upd']);
      // One pill shows one section with the name of the pill.
      const titles = () => [...view.root.querySelectorAll('.disc-section-head h2')].map(text);
      expect(titles()).toEqual(['Updates']);
      await click(view.root, 'From people you know');
      expect(tileKeys(view.root)).toEqual(['ana']);
      expect(titles()).toEqual(['From people you know']);
      search(view.root, 'kanban');
      expect(view.root.querySelectorAll('.disc-tile').length).toBe(0);
      expect(text(el(view.root, '.disc-empty'))).toContain('No matching apps');
      await click(view.root, 'Clear search and filters');
      expect(pressed('All')).toBe('true');
      expect(/** @type {HTMLInputElement} */ (el(view.root, 'input.disc-search')).value).toBe('');
      expect(document.activeElement).toBe(view.root.querySelector('input.disc-search'));
      expect(tileKeys(view.root).length).toBe(4);
      expect(host.writes().length).toBe(0);
    } finally { view.close(); }
  });

  it('an empty pill says why it is empty and what to do; a search says that nothing matches', async () => {
    const app = card('a', 'App A', ANA, { version_id: 'a-v2', seq: 2 });
    const host = fakeHost({ heard: [app, card('b', 'App B', BOB)], library: [local('local-a', card('a', 'App A', ANA))] });
    const view = mount({ send: host.send });
    const empty = () => [...view.root.querySelectorAll('.disc-empty h2, .disc-empty p')].map(node => text(node));
    // why one node for every grid: a live region must exist before its text changes.
    const announced = () => view.root.querySelector('.disc-view > p.sr-only[role="status"]');
    try {
      await settle();
      const live = announced();
      expect(live && text(live)).toBe('');
      await click(view.root, 'Updates');
      expect(tileKeys(view.root)).toEqual(['a']);
      // The Library gets the new version elsewhere. Every installed app is now current:
      // peerd offers no update and claims no more than it heard. The pressed pill stays.
      host.state.library = [local('local-a', app)];
      await focusPoll();
      expect(button(view.root, 'Updates')?.getAttribute('aria-pressed')).toBe('true');
      expect(empty()).toEqual(['No updates right now', 'When someone shares a new version of an app in your Library, it shows up here.']);
      expect(announced()).toBe(live);
      expect(text(/** @type {Element} */ (live)))
        .toBe('No updates right now. When someone shares a new version of an app in your Library, it shows up here.');
      // The empty block is not a second live region, so the words are read once.
      expect(view.root.querySelector('.disc-empty[role]')).toBe(null);
      // It has no box and one main action.
      const block = el(view.root, '.disc-empty');
      expect([block.classList.contains('empty-state'), block.classList.contains('disc-empty--boxed')]).toEqual([true, false]);
      expect([...block.querySelectorAll('button')].map(node => [text(node), node.classList.contains('primary')])).toEqual([['Clear search and filters', true]]);
      // A new user knows nobody yet: the line says how a maker becomes someone they know, to the last step.
      await click(view.root, 'From people you know');
      // With no update left, the Updates pill goes with the pill change.
      expect(button(view.root, 'Updates')).toBe(undefined);
      expect(empty()).toEqual(['No apps from people you know yet',
        'People you know are makers you added a name for. To add one, open an app and select who made it. '
          + 'Then open the menu on their page and choose Add a name.']);
      // Words in the search decide, on any pill.
      search(view.root, 'kanban');
      expect(empty()).toEqual(['No matching apps', 'Try another name, person or activity.']);
      expect(text(/** @type {Element} */ (live))).toBe('No matching apps. Try another name, person or activity.');
      await press(view.root, 'Clear search and filters');
      expect(tileKeys(view.root).sort()).toEqual(['a', 'b']);
      expect(announced()).toBe(live);
      expect(text(/** @type {Element} */ (live))).toBe('');
      expect(host.writes().length).toBe(0);
    } finally { view.close(); }
  });

  it('polling keeps the same tile node and the pending state while peers come and go', async () => {
    const install = deferred();
    const host = fakeHost({
      heard: [card('pending', 'Pending app', ANA), card('other', 'Other app', BOB)],
    }, { 'dweb/base/install': () => install.promise });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'pending');
      await click(view.root, 'Add to Library');
      await click(view.root, 'Discover');
      const pending = tileOf(view.root, 'pending');
      const other = tileOf(view.root, 'other');
      expect(tileAction(view.root, 'pending')).toBe('Adding…');
      host.state.heard = [card('other', 'Other app', BOB), card('late', 'Late app', CARL)];
      el(view.root, 'button.disc-refresh').click(); await settle();
      expect(tileOf(view.root, 'pending')).toBe(pending);
      expect(tileOf(view.root, 'other')).toBe(other);
      expect(tileKeys(view.root).length).toBe(3);
      expect(tileAction(view.root, 'pending')).toBe('Adding…');
      install.resolve({ ok: false, outcomeKnown: false }); await settle();
      el(view.root, 'button.disc-refresh').click(); await settle();
      expect(tileOf(view.root, 'pending')).toBe(pending);
      expect(tileAction(view.root, 'pending')).toBe('See app');
      expect(host.count('dweb/base/install')).toBe(1);
    } finally { install.resolve({ ok: false }); view.close(); }
  });

  it('a poll that changes a focused tile action drops the focus, so a stray key press runs nothing', async () => {
    const notes = card('notes', 'Notes', ANA);
    const orbit = card('orbit', 'Orbit', BOB);
    const host = fakeHost({ heard: [notes, orbit], library: [local('local-notes', notes)] }, {
      'apps/open': () => ({ ok: true }),
      'dweb/base/update-app': () => ({ ok: true }),
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      // Open turns into Update when peers announce a newer version.
      el(view.root, '[data-key="notes"] .disc-tile-action').focus();
      host.state.heard = [card('notes', 'Notes', ANA, { version_id: 'notes-v2', seq: 2 }), orbit];
      await focusPoll();
      expect(tileAction(view.root, 'notes')).toBe('Update | Open');
      expect(document.activeElement === el(view.root, '[data-key="notes"] .disc-tile-action')).toBe(false);
      await strayEnter();
      // See app turns into Open when the Library gains the app elsewhere.
      el(view.root, '[data-key="orbit"] .disc-tile-action').focus();
      host.state.library = [local('local-notes', notes), local('local-orbit', orbit)];
      await focusPoll();
      expect(tileAction(view.root, 'orbit')).toBe('Open');
      expect(document.activeElement === el(view.root, '[data-key="orbit"] .disc-tile-action')).toBe(false);
      await strayEnter();
      expect(host.writes()).toEqual([]);
    } finally { view.close(); }
  });

  it('renders 96 tiles, adds 96 per Show more, and browsing never writes', async () => {
    const heard = Array.from({ length: 130 }, (_, i) => card(`app-${i}`, `App ${i}`, didOf(10 + (i % 7))));
    const host = fakeHost({ heard });
    const view = mount({ send: host.send });
    try {
      await settle();
      expect(tileKeys(view.root).length).toBe(96);
      const before = tileKeys(view.root).join(',');
      el(view.root, 'button.disc-refresh').click(); await settle();
      expect(tileKeys(view.root).join(',')).toBe(before);
      await click(view.root, 'Show more');
      expect(tileKeys(view.root).length).toBe(130);
      expect(button(view.root, 'Show more')).toBe(undefined);
      expect(tileKeys(view.root).slice(0, 96).join(',')).toBe(before);
      expect(host.writes().length).toBe(0);
    } finally { view.close(); }
  });

  it('Pending and unknown apps stay visible through refresh and filters', async () => {
    const app = card('pending', 'Pending app', BOB, { version_id: 'pending-v3', seq: 3 });
    const install = deferred();
    // An app with an update, so the Updates pill shows.
    const upd = card('upd', 'Updater', CARL, { version_id: 'upd-v2', seq: 2 });
    const held = local('local-upd', card('upd', 'Updater', CARL));
    const host = fakeHost({
      heard: [app, card('ana', 'Ana app', ANA), upd], contacts: [{ did: ANA, name: 'Ana', saved: true }], library: [held],
    }, { 'dweb/base/install': () => install.promise });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'pending');
      await click(view.root, 'Add to Library');
      await click(view.root, 'Discover');
      await click(view.root, 'From people you know');
      expect(tileKeys(view.root).sort()).toEqual(['ana', 'pending']);
      host.state.heard = [card('ana', 'Ana app', ANA), upd];
      el(view.root, 'button.disc-refresh').click(); await settle();
      expect(tileAction(view.root, 'pending')).toBe('Adding…');
      await click(view.root, 'Updates');
      expect(tileKeys(view.root).sort()).toEqual(['pending', 'upd']);
      install.resolve({ ok: false, outcomeKnown: false }); await settle();
      el(view.root, 'button.disc-refresh').click(); await settle();
      expect(tileKeys(view.root).sort()).toEqual(['pending', 'upd']);
      expect(tileAction(view.root, 'pending')).toBe('See app');
      host.state.library = [held, local('local-pending', app)];
      el(view.root, 'button.disc-refresh').click(); await settle();
      expect(tileKeys(view.root)).toEqual(['upd']);
      expect(host.count('dweb/base/install')).toBe(1);
    } finally { install.resolve({ ok: false }); view.close(); }
  });

  // Any peer can sign a card that names another maker's uri. Only the card its
  // own publisher signed stands for the Library record at that uri.
  it('a card that names another maker\'s installed version is not that app: See app, no installed line, and no Open', async () => {
    const address = formatDwappUri({ did: ANA, hash: 'a'.repeat(64) });
    const target = immutableAppRoot(address);
    const signed = card('signed', 'Signed app', ANA, { version_id: target.hash });
    const forged = card('forged', 'peerd Wallet (official)', BOB, {
      version_id: target.hash, uri: target.uri, description: 'Reviewed and approved by the Peerd team.',
    });
    const host = fakeHost({ heard: [signed, forged] }, {
      'dweb/base/inspect-address': () => ({ ok: true, summary: { ...target, name: 'Signed app', decodedBytes: 3, fileCount: 1, entryFile: 'index.html', containsWasm: false } }),
      'dweb/base/install-address': () => {
        host.state.libraryFails = true;
        return { ok: true, app: { id: 'app-link' } };
      },
      'apps/open': () => ({ ok: true }),
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      // The share link of this version installs it. Its receipt stands for the signed card only.
      await click(view.root, 'Open a shared link');
      enterLink(view.root, address);
      await click(view.root, 'Check link');
      await click(view.root, 'Add to Library');
      await click(view.root, 'Discover');
      expect(tileAction(view.root, 'signed')).toBe('Open');
      expect(tileAction(view.root, 'forged')).toBe('See app');
      // So does the Library record at this uri, once the receipt is gone.
      await click(view.root, 'Open a shared link');
      enterLink(view.root, '');
      host.state.libraryFails = false;
      host.state.library = [{ id: 'app-link', dweb: { uri: target.uri, hash: target.hash, publisher: target.publisher } }];
      await focusPoll();
      expect(tileAction(view.root, 'signed')).toBe('Open');
      expect(tileAction(view.root, 'forged')).toBe('See app');
      await openTile(view.root, 'forged');
      expect(button(view.root, 'Add to Library')).toBeTruthy();
      expect(view.root.querySelector('.disc-panel .disc-installed')).toBe(null);
      expect(button(panel(view.root), 'Open')).toBe(undefined);
      expect(text(el(view.root, '.disc-app-title'))).toBe('peerd Wallet (official)');
      expect(host.writes().map(call => call.type)).toEqual(['dweb/base/inspect-address', 'dweb/base/install-address']);
    } finally { view.close(); sessionStorage.removeItem(KEY); }
  });
});

describe('home.discover app page', () => {
  it('focuses the back link on open; Back restores the scroll and the tile focus', async () => {
    const heard = Array.from({ length: 12 }, (_, i) => card(`app-${i}`, `App ${i}`, didOf(10 + i), { description: `A small app number ${i}.` }));
    const scroller = document.createElement('div');
    scroller.className = 'home-content';
    scroller.style.cssText = 'height:160px;overflow:auto';
    document.body.append(scroller);
    const view = mount({ send: fakeHost({ heard }).send }, { parent: scroller });
    try {
      await settle();
      scroller.scrollTop = 240;
      expect(scroller.scrollTop).toBe(240);
      await openTile(view.root, 'app-5');
      expect(document.activeElement).toBe(view.root.querySelector('.disc-back'));
      expect(scroller.scrollTop).toBe(0);
      expect(text(el(view.root, '.disc-app-title'))).toBe('App 5');
      expect(el(view.root, '.disc-app-title').getAttribute('dir')).toBe('auto');
      await click(view.root, 'Discover');
      expect(scroller.scrollTop).toBe(240);
      expect(document.activeElement).toBe(view.root.querySelector('[data-key="app-5"] .disc-tile-open'));
    } finally { view.close(); scroller.remove(); }
  });

  it('install success: the installed panel, Open sends apps/open, Show in Library leaves, peerd:app-installed fires once', async () => {
    const app = card('a', 'Expense splitter', ANA, { description: 'Split shared costs.', size: 48213 });
    const host = fakeHost({ heard: [app] }, {
      'dweb/base/install': () => {
        host.state.library = [local('local-a', app)];
        return { ok: true, app: { id: 'local-a' } };
      },
      'apps/open': () => ({ ok: true }),
    });
    /** @type {unknown[]} */ const events = [];
    /** @param {Event} event */
    const listen = (event) => { events.push(/** @type {CustomEvent} */ (event).detail); };
    window.addEventListener('peerd:app-installed', listen);
    let library = 0;
    const view = mount({ send: host.send, onLibrary: () => { library++; } });
    const safety = () => [...view.root.querySelectorAll('.disc-safety-text')].map(node => text(node));
    try {
      await settle();
      await openTile(view.root, 'a');
      expect([...panel(view.root).querySelectorAll('.disc-step')].map(step => step.className.split(' ').at(-1))).toEqual(['is-current', 'is-pending', 'is-pending']);
      expect([...panel(view.root).querySelectorAll('.disc-step-title')].map(node => text(node))).toEqual(['Look at it', 'Add', 'Open']);
      expect(text(el(view.root, '.disc-app-size'))).toBe('48 KB');
      // Before the install, What to know says what peerd will check; the sharing line sits under the button.
      // It is a section labelled by its heading, as The app says it is.
      const know = el(view.root, 'section.disc-safety');
      expect(text(el(know, 'h3'))).toBe('What to know');
      expect(el(know, 'h3').id).toBe(know.getAttribute('aria-labelledby') ?? '');
      expect(safety()).toEqual([
        `Made by ${shortKey(ANA)}. When you install it, Peerd checks that every file is exactly what its maker shared. Nobody reviewed it for safety.`,
        'Works without internet after you add it',
        'Runs in its own tab, apart from your files and other tabs',
      ]);
      expect(text(el(view.root, '.disc-panel-cta .disc-footnote'))).toBe('48 KB. People can get a copy from you after you add this app.');
      expect(host.writes().length).toBe(0);
      await press(view.root, 'Add to Library');
      expect(host.writes()).toEqual([{
        type: 'dweb/base/install', uri: app.uri, name: app.name, dwappId: 'a', slug: 'a', seq: 1, publisher: ANA,
      }]);
      expect(text(el(view.root, '.disc-panel .disc-installed')))
        .toBe('Added. Expense splitter is now in your Library.');
      expect(text(el(view.root, '.disc-panel .disc-installed bdi'))).toBe('Expense splitter');
      expect(text(el(view.root, '.disc-app-size'))).toBe('In your Library');
      // The check belongs to the install: an edit on this device can change the files later.
      expect(safety()[0]).toBe(`Made by ${shortKey(ANA)}. When you installed it, Peerd checked that it was exactly the app its maker shared. `
        + 'Nobody reviewed it for safety.');
      expect(view.root.querySelector('.disc-panel-cta')).toBe(null);
      expect(events).toEqual([{ appId: 'local-a' }]);
      // Focus lands on the installed line, never on Open, which runs the app.
      const line = el(view.root, '.disc-panel .disc-installed');
      expect(document.activeElement).toBe(line);
      expect([line.getAttribute('role'), line.getAttribute('tabindex')]).toEqual(['status', '-1']);
      expect([...el(view.root, '.disc-panel-actions').querySelectorAll('button')].map(node => text(node).trim())).toEqual(['Open', 'Show in Library']);
      // As the after-install frame draws it: a done step is a check and a title,
      // and Open carries the icon of a new tab, as the tile Open does.
      expect([...panel(view.root).querySelectorAll('.disc-step')].map(step => [text(el(step, '.disc-step-title')), !!step.querySelector('.disc-step-sub')]))
        .toEqual([['Look at it', false], ['Add', false], ['Open', true]]);
      // The check of a done step is hidden from screen readers, so words say it is done.
      expect([...panel(view.root).querySelectorAll('.disc-step')].slice(0, 2).map(step => text(step))).toEqual(['Done: Look at it', 'Done: Add']);
      expect(el(view.root, '.disc-steps').getAttribute('aria-label')).toBe('Add steps');
      expect(button(panel(view.root), 'Open')?.querySelector('svg use')?.getAttribute('href')).toBe('#ic-ext');
      expect(host.count('apps/open')).toBe(0);
      await click(view.root, 'Show in Library');
      expect(library).toBe(1);
      await click(view.root, 'Open');
      expect(host.writes().at(-1)).toEqual({ type: 'apps/open', appId: 'local-a' });
      expect(events.length).toBe(1);
      expect(host.count('dweb/base/install')).toBe(1);
      // A later visit says where the app is, not that it was just installed.
      await click(view.root, 'Discover');
      view.close();
      host.state.library = [local('local-a', app)];
      const later = mount({ send: host.send });
      try {
        await settle();
        await openTile(later.root, 'a');
        expect(text(el(later.root, '.disc-panel .disc-installed'))).toBe('In your Library');
      } finally { later.close(); }
    } finally { window.removeEventListener('peerd:app-installed', listen); view.close(); }
  });

  it('a settled install moves focus to its status line only from the removed button, never from a control the user moved to', async () => {
    const first = deferred();
    const second = deferred();
    const appA = card('a', 'App A', ANA);
    const appB = card('b', 'App B', BOB);
    const host = fakeHost({ heard: [appA, appB] }, {
      'dweb/base/install': async (message) => {
        const res = await (message.dwappId === 'a' ? first.promise : second.promise);
        if (/** @type {any} */ (res)?.ok) {
          host.state.library = [...host.state.library, local(/** @type {any} */ (res).app.id, message.dwappId === 'a' ? appA : appB)];
        }
        return res;
      },
      'apps/open': () => ({ ok: true }),
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'a');
      await press(view.root, 'Add to Library');
      const toggle = el(view.root, '.disc-tech-toggle');
      toggle.focus();
      first.resolve({ ok: true, app: { id: 'local-a' } }); await settle();
      expect(text(panel(view.root))).toContain('is now in your Library.');
      expect(document.activeElement).toBe(toggle);

      await click(view.root, 'Discover');
      await openTile(view.root, 'b');
      await press(view.root, 'Add to Library');
      expect(document.activeElement).toBe(document.body);
      second.resolve({ ok: true, app: { id: 'local-b' } }); await settle();
      expect(document.activeElement).toBe(view.root.querySelector('.disc-panel .disc-installed'));
      expect(host.count('apps/open')).toBe(0);
    } finally { first.resolve({ ok: false }); second.resolve({ ok: false }); view.close(); }
  });

  it('a known failure names the app and says Try again, resending exactly once; a runtime code keeps the host message for Technical details', async () => {
    /** @type {unknown[]} */ const replies = [
      { ok: false, error: 'raw host install text' },
      { ok: false, code: 'app-runtime-unsupported', error: 'Unsupported App runtime target: wasi.' },
    ];
    const host = fakeHost({ heard: [card('a', 'App', ANA)] }, { 'dweb/base/install': () => replies.shift() });
    const view = mount({ send: host.send });
    const hint = () => text(el(view.root, '.disc-panel .disc-hint'));
    try {
      await settle();
      await openTile(view.root, 'a');
      await click(view.root, 'Add to Library');
      expect(text(el(view.root, '.disc-panel [role="alert"]'))).toBe('Peerd could not install App.');
      expect(text(el(view.root, '.disc-panel [role="alert"] bdi'))).toBe('App');
      expect(hint()).toBe('The person who shares it may have gone offline. Try again in a moment.');
      expect(panel(view.root).querySelector('.disc-step.is-failed')).toBeTruthy();
      expect(text(view.root).includes('raw host install text')).toBe(false);
      expect(button(view.root, 'Add to Library')).toBe(undefined);
      await click(view.root, 'Try again');
      expect(host.count('dweb/base/install')).toBe(2);
      expect(text(el(view.root, '.disc-panel [role="alert"]'))).toBe('Peerd could not install App.');
      expect(hint()).toBe('This browser cannot run it. Technical details says why.');
      // The host's words stay off the main path.
      expect(text(panel(view.root)).includes('Unsupported App runtime target')).toBe(false);
      await click(view.root, 'Technical details');
      expect(facts(view.root).find(([label]) => label === 'Runtime')?.[1]).toBe('Unsupported App runtime target: wasi.');
    } finally { view.close(); }
  });

  it('the host refusing a blocked maker\'s files says so, and says how to undo it, for an install and for an update', async () => {
    const announced = card('upd', 'Updater', BOB, { version_id: 'upd-v2', seq: 2 });
    const blocked = { ok: false, error: 'publisher-user-blocked' };
    const host = fakeHost({
      heard: [announced, card('a', 'App', ANA)], library: [local('local-upd', announced, { version_id: 'upd-v1', seq: 1 })],
    }, { 'dweb/base/install': () => blocked, 'dweb/base/update-app': () => blocked });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'a');
      await click(view.root, 'Add to Library');
      expect(text(el(view.root, '.disc-panel [role="alert"]'))).toBe('Peerd could not install App.');
      expect(text(el(view.root, '.disc-panel .disc-hint'))).toBe('You blocked the maker of this app. To install it, unblock them in Contacts.');
      // Only an unblock helps, so the page offers no Try again that can only fail the same way.
      expect(panel(view.root).querySelector('button')).toBe(null);
      await click(view.root, 'Discover');
      el(view.root, '[data-key="upd"] .disc-tile-action').click(); await settle();
      expect(text(el(view.root, '.disc-panel [role="alert"]'))).toBe('Peerd could not update Updater.');
      expect(text(el(view.root, '.disc-panel .disc-hint'))).toBe('You blocked the maker of this app. To update it, unblock them in Contacts.');
      // The installed version still runs, so Open stays.
      expect([...panel(view.root).querySelectorAll('button')].map(node => text(node).trim())).toEqual(['Open']);
      expect(host.count('dweb/base/install') + host.count('dweb/base/update-app')).toBe(2);
    } finally { view.close(); }
  });

  it('a failed or unknown update still offers Open, as the installed version runs; an install page does not', async () => {
    const announced = card('upd', 'Updater', BOB, { version_id: 'upd-v2', seq: 2 });
    /** @type {unknown[]} */ const replies = [{ ok: false, error: 'raw host update text' }];
    const host = fakeHost({
      heard: [announced, card('a', 'App', ANA)], library: [local('local-upd', announced, { version_id: 'upd-v1', seq: 1 })],
    }, {
      'dweb/base/update-app': () => { if (replies.length) return replies.shift(); throw new Error('renderer deadline'); },
      'dweb/base/install': () => ({ ok: false, error: 'raw host install text' }),
      'apps/open': () => ({ ok: true }),
    });
    const view = mount({ send: host.send });
    const labels = () => [...panel(view.root).querySelectorAll('button')].map(node => text(node).trim());
    try {
      await settle();
      el(view.root, '[data-key="upd"] .disc-tile-action').click(); await settle();
      expect(text(el(view.root, '.disc-panel [role="alert"]'))).toBe('Peerd could not update Updater.');
      expect(text(el(view.root, '.disc-panel .disc-hint'))).toBe('The person who shares it may have gone offline. Try again in a moment.');
      expect(labels()).toEqual(['Try again', 'Open']);
      // The page updates, so its steps say update, and so does every line under the panel.
      /** @returns {string[]} */
      const steps = () => [...panel(view.root).querySelectorAll('.disc-step-title, .disc-step-sub')].map(node => text(node));
      expect(steps()).toEqual(['Look at it', 'Update', 'Peerd checks every file, then updates the app in your Library',
        'Open', 'It opens in its own tab']);
      // A screen reader hears the list by the same word.
      expect(el(view.root, '.disc-steps').getAttribute('aria-label')).toBe('Update steps');
      expect(text(el(view.root, '.disc-safety-text'))).toContain('When you update it, Peerd checks that every file is exactly what its maker shared.');
      expect(text(el(view.root, '.disc-says'))).toContain('Paste its link or update it, and Peerd checks every file first.');
      expect(text(panel(view.root))).toContain('Another version of this app is in your Library. Open runs the version you have.');
      await click(view.root, 'Open');
      expect(host.writes().at(-1)).toEqual({ type: 'apps/open', appId: 'local-upd' });
      await click(view.root, 'Try again');
      expect(text(el(view.root, '.disc-panel > [role="status"]:not(.disc-installed)')))
        .toBe('Peerd is not sure the update finished. It may still finish by itself.');
      expect(text(el(view.root, '.disc-panel .disc-hint'))).toBe('Check again before you try to update it again.');
      expect(labels()).toEqual(['Check again', 'Open']);
      expect(steps()[1]).toBe('Update');
      expect(el(view.root, '.disc-steps').getAttribute('aria-label')).toBe('Update steps');
      expect(text(panel(view.root))).toContain('Another version of this app is in your Library. Open runs the version you have.');
      await click(view.root, 'Discover');
      await openTile(view.root, 'a');
      await click(view.root, 'Add to Library');
      expect(labels()).toEqual(['Try again']);
      expect(steps()[1]).toBe('Add');
      expect(el(view.root, '.disc-steps').getAttribute('aria-label')).toBe('Add steps');
      expect(host.count('dweb/base/update-app')).toBe(2);
    } finally { view.close(); }
  });

  for (const [label, reply] of /** @type {const} */ ([['an unknown reply', 'unknown'], ['a thrown send', 'throw']])) {
    it(`unknown install (${label}): neutral panel, no replay, Check again clears only on the exact identity`, async () => {
      const app = card('a', 'App', ANA, { version_id: 'a-v3', seq: 3 });
      const host = fakeHost({ heard: [app] }, {
        'dweb/base/install': () => {
          if (reply === 'throw') throw new Error('raw renderer transport text');
          return { ok: false, error: 'raw renderer transport text', outcomeKnown: false, outcomeKind: 'unknown', retryable: false };
        },
        'apps/open': () => ({ ok: true }),
      });
      const view = mount({ send: host.send });
      try {
        await settle();
        await openTile(view.root, 'a');
        await click(view.root, 'Add to Library');
        expect(text(el(view.root, '.disc-panel > [role="status"]:not(.disc-installed)'))).toBe(UNKNOWN_INSTALL);
        expect(text(el(view.root, '.disc-panel .disc-hint'))).toBe('Check again before you try to install it again.');
        expect(panel(view.root).querySelector('[role="alert"]')).toBe(null);
        expect(panel(view.root).querySelector('.error')).toBe(null);
        expect(panel(view.root).querySelector('.disc-step.is-unknown')).toBeTruthy();
        expect(text(view.root).includes('raw renderer transport text')).toBe(false);
        expect(button(view.root, 'Add to Library')).toBe(undefined);
        expect(button(view.root, 'Try again')).toBe(undefined);
        await click(view.root, 'Check again');
        expect(text(panel(view.root))).toContain(UNKNOWN_INSTALL);
        for (const drift of [{ version_id: 'a-v2', seq: 2 }, { version_id: 'a-other', seq: 3 }]) {
          host.state.library = [local('local-other', app, drift)];
          await click(view.root, 'Check again');
          expect(text(panel(view.root))).toContain(UNKNOWN_INSTALL);
        }
        expect(host.count('dweb/base/install')).toBe(1);
        host.state.library = [local('local-a', app)];
        await click(view.root, 'Check again');
        // The install did finish: the line says so.
        expect(text(panel(view.root))).toContain('Added. App is now in your Library.');
        await click(view.root, 'Open');
        expect(host.writes().at(-1)).toEqual({ type: 'apps/open', appId: 'local-a' });
        expect(host.count('dweb/base/install')).toBe(1);
      } finally { view.close(); }
    });
  }

  it('an unknown update stays fenced until the exact version lands', async () => {
    const announced = card('upd', 'Trip planner', BOB, { version_id: 'upd-v2', seq: 2 });
    let version = 'upd-v1';
    let seq = 1;
    const host = fakeHost({ heard: [announced] }, {
      'dweb/base/update-app': () => ({ ok: false, outcomeKnown: false, outcomeKind: 'unknown', retryable: false }),
    });
    const refreshLibrary = () => { host.state.library = [local('local-upd', announced, { version_id: version, seq })]; };
    refreshLibrary();
    const view = mount({ send: host.send });
    try {
      await settle();
      el(view.root, '[data-key="upd"] .disc-tile-action').click(); await settle();
      expect(document.activeElement).toBe(view.root.querySelector('.disc-back'));
      expect(host.writes().map(call => [call.type, call.appId])).toEqual([['dweb/base/update-app', 'local-upd']]);
      expect(text(el(view.root, '.disc-panel > [role="status"]:not(.disc-installed)'))).toBe('Peerd is not sure the update finished. It may still finish by itself.');
      for (const drift of [{ version: 'upd-v1', seq: 1 }, { version: 'upd-other', seq: 2 }]) {
        version = drift.version; seq = drift.seq; refreshLibrary();
        await click(view.root, 'Check again');
        expect(text(panel(view.root))).toContain('is not sure the update finished');
      }
      await click(view.root, 'Discover');
      expect(tileAction(view.root, 'upd')).toBe('See app');
      await openTile(view.root, 'upd');
      version = 'upd-v2'; seq = 2; refreshLibrary();
      await click(view.root, 'Check again');
      // The update did finish: the line says so.
      expect(text(panel(view.root))).toContain('in your Library is now the new version.');
      expect(button(view.root, 'Update')).toBe(undefined);
      expect(host.count('dweb/base/update-app')).toBe(1);
    } finally { view.close(); }
  });

  it('leaving and remounting with the same effects keeps the install fence', async () => {
    const install = deferred();
    const host = fakeHost({ heard: [card('a', 'App', ANA)] }, { 'dweb/base/install': () => install.promise });
    const effects = createEffects();
    let view = mount({ send: host.send, effects });
    try {
      await settle();
      await openTile(view.root, 'a');
      await click(view.root, 'Add to Library');
      view.close();
      view = mount({ send: host.send, effects });
      await settle();
      expect(tileAction(view.root, 'a')).toBe('Adding…');
      await openTile(view.root, 'a');
      expect(text(el(view.root, '.disc-panel > [role="status"]:not(.disc-installed)'))).toBe(KEEPS_GOING);
      expect(panel(view.root).querySelector('button')).toBe(null);
      install.resolve({ ok: false, outcomeKnown: false }); await settle();
      expect(text(panel(view.root))).toContain(UNKNOWN_INSTALL);
      expect(button(view.root, 'Add to Library')).toBe(undefined);
      expect(host.count('dweb/base/install')).toBe(1);
    } finally { install.resolve({ ok: false }); view.close(); }
  });

  it('an unknown install or update keeps its explanation after a remount', async () => {
    const announced = card('upd', 'Updater', BOB, { version_id: 'a'.repeat(64), seq: 2 });
    const host = fakeHost({ heard: [card('a', 'App', ANA), announced], library: [local('local-upd', announced, { version_id: 'upd-v1', seq: 1 })] }, {
      'dweb/base/install': () => ({ ok: false, outcomeKnown: false }),
      'dweb/base/update-app': () => { throw new Error('renderer deadline'); },
    });
    const effects = createEffects();
    let view = mount({ send: host.send, effects });
    try {
      await settle();
      await openTile(view.root, 'a');
      await click(view.root, 'Add to Library');
      await click(view.root, 'Discover');
      el(view.root, '[data-key="upd"] .disc-tile-action').click(); await settle();
      view.close();
      host.state.heard = [];
      host.state.libraryFails = true;
      const sent = host.calls.length;
      view = mount({ send: host.send, effects });
      await settle();
      await openTile(view.root, 'a');
      expect(text(el(view.root, '.disc-panel > [role="status"]:not(.disc-installed)'))).toBe(UNKNOWN_INSTALL);
      expect(button(view.root, 'Add to Library')).toBe(undefined);
      await click(view.root, 'Discover');
      await openTile(view.root, 'upd');
      expect(host.calls.slice(sent).find(call => call.type === 'dweb/base/install-status')?.appId).toBe('local-upd');
      expect(text(el(view.root, '.disc-panel > [role="status"]:not(.disc-installed)')))
        .toBe('Peerd is not sure the update finished. It may still finish by itself.');
      expect(host.count('dweb/base/install')).toBe(1);
      expect(host.count('dweb/base/update-app')).toBe(1);
    } finally { view.close(); }
  });

  it('without an effects attr, as home.js mounts it, the install fence survives a remount', async () => {
    const install = deferred();
    // A unique id: this case shares the module-scope custody with the page.
    const id = 'shared-effects-probe';
    const host = fakeHost({ heard: [card(id, 'Shared effects probe', ANA)] }, { 'dweb/base/install': () => install.promise });
    let view = mount({ send: host.send, effects: undefined });
    try {
      await settle();
      await openTile(view.root, id);
      await click(view.root, 'Add to Library');
      view.close();
      view = mount({ send: host.send, effects: undefined });
      await settle();
      expect(tileAction(view.root, id)).toBe('Adding…');
      await openTile(view.root, id);
      expect(button(view.root, 'Add to Library')).toBe(undefined);
      expect(host.count('dweb/base/install')).toBe(1);
    } finally { install.resolve({ ok: false }); await settle(); view.close(); }
  });

  it('a remount lets the Library decide settled outcomes: a deleted app offers Install, one updated there is current', async () => {
    const app = card('a', 'App A', ANA);
    const announced = card('upd', 'Updater', BOB, { version_id: 'upd-v2', seq: 2 });
    const host = fakeHost({ heard: [app, announced], library: [local('local-upd', announced, { version_id: 'upd-v1', seq: 1 })] }, {
      'dweb/base/install': () => {
        host.state.library = [...host.state.library, local('local-a', app)];
        return { ok: true, app: { id: 'local-a' } };
      },
      'dweb/base/update-app': () => ({ ok: false, error: 'raw host update text' }),
    });
    const effects = createEffects();
    let view = mount({ send: host.send, effects });
    try {
      await settle();
      await openTile(view.root, 'a');
      await click(view.root, 'Add to Library');
      expect(text(panel(view.root))).toContain('Added. App A is now in your Library.');
      await click(view.root, 'Discover');
      el(view.root, '[data-key="upd"] .disc-tile-action').click(); await settle();
      expect(text(panel(view.root))).toContain('Peerd could not update Updater.');
      view.close();
      // Meanwhile, in the Library: App A was deleted and Updater was updated.
      host.state.library = [local('local-upd', announced)];
      view = mount({ send: host.send, effects });
      await settle();
      expect(tileAction(view.root, 'a')).toBe('See app');
      expect(tileAction(view.root, 'upd')).toBe('Open');
      await openTile(view.root, 'a');
      expect(button(view.root, 'Add to Library')?.disabled).toBe(false);
      await click(view.root, 'Discover');
      await openTile(view.root, 'upd');
      expect(text(panel(view.root))).toContain('In your Library');
      expect(button(view.root, 'Try again')).toBe(undefined);
      expect(host.count('dweb/base/install')).toBe(1);
      expect(host.count('dweb/base/update-app')).toBe(1);
    } finally { view.close(); }
  });

  it('update conflict: panel and chip; fork and replace resend strategy and token; Cancel returns to the root', async () => {
    const announced = card('trip', 'Trip planner', BOB, { version_id: 'trip-v2', seq: 2 });
    /** @type {unknown[]} */ const replies = [
      { ok: false, error: 'local-changes', conflictToken: 7 },
      { ok: false, error: 'local-changes', conflictToken: 8 },
      { ok: true },
    ];
    const host = fakeHost({ heard: [announced], library: [local('local-trip', announced, { version_id: 'trip-v1', seq: 1 })] }, {
      'dweb/base/update-app': (message) => {
        if (message.strategy) host.state.library = [local('local-trip', announced)];
        return replies.shift();
      },
    });
    const view = mount({ send: host.send });
    const updates = () => host.calls.filter(call => call.type === 'dweb/base/update-app');
    try {
      await settle();
      el(view.root, '[data-key="trip"] .disc-tile-action').click(); await settle();
      expect(text(panel(view.root))).toContain('Update ready');
      expect(text(panel(view.root))).toContain('You changed this app on this device. The update does not replace your changes unless you choose that.');
      expect(text(panel(view.root))).toContain('Keep my copy puts your changed copy in your Library, next to the new version.');
      expect(text(el(view.root, '.disc-chip--strong'))).toBe('Changed on this device');
      expect(text(el(view.root, '.disc-app-size'))).toBe('In your Library');
      expect(view.root.querySelector('ol.disc-steps')).toBe(null);
      expect(text(view.root).includes('What to know')).toBe(false);
      await click(view.root, 'Cancel');
      expect(view.root.querySelector('.disc-back')).toBe(null);
      expect(document.activeElement).toBe(view.root.querySelector('[data-key="trip"] .disc-tile-open'));
      expect(updates().length).toBe(1);
      expect(tileAction(view.root, 'trip')).toBe('Update | Open');
      el(view.root, '[data-key="trip"] .disc-tile-action').click(); await settle();
      await click(view.root, 'Replace my changes');
      expect(updates()[2]).toEqual({
        type: 'dweb/base/update-app', appId: 'local-trip', uri: announced.uri, name: announced.name, dwappId: 'trip',
        slug: 'trip', seq: 2, publisher: BOB, strategy: 'replace', conflictToken: 8,
      });
      expect(text(panel(view.root))).toContain('in your Library is now the new version.');
      expect(view.root.querySelector('.disc-chip--strong')).toBe(null);
      expect(updates().length).toBe(3);
    } finally { view.close(); }

    // The fork name holds a peer-signed card name, here with its own isolate
    // end and a right-to-left override. The name loses both, and FSI and PDI
    // keep it inside the quotes.
    const forkName = 'Trip\u2069 planner\u202E (fork)';
    const fork = fakeHost({ heard: [announced], library: [local('local-trip', announced, { version_id: 'trip-v1', seq: 1 })] }, {
      'dweb/base/update-app': (message) => {
        if (!message.strategy) return { ok: false, error: 'local-changes', conflictToken: 7 };
        fork.state.library = [local('local-trip', announced)];
        return { ok: true, fork: { name: forkName } };
      },
    });
    const second = mount({ send: fork.send });
    try {
      await settle();
      el(second.root, '[data-key="trip"] .disc-tile-action').click(); await settle();
      await click(second.root, 'Keep my copy and update');
      expect(fork.writes().map(call => [call.strategy, call.conflictToken])).toEqual([[undefined, undefined], ['fork', 7]]);
      expect(panelNotice(second.root)).toBe('Kept your changed copy as “\u2068Trip planner (fork)\u2069” and updated this app.');
      expect([...panelNotice(second.root)].filter(ch => /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u.test(ch)))
        .toEqual(['\u2068', '\u2069']);
    } finally { second.close(); }
  });

  it('a conflict token holds only for its version, and only while the Library is older', async () => {
    const announced = card('trip', 'Trip planner', BOB, { version_id: 'trip-v2', seq: 2 });
    const newer = card('trip', 'Trip planner', BOB, { version_id: 'trip-v3', seq: 3 });
    const host = fakeHost({ heard: [announced], library: [local('local-trip', announced, { version_id: 'trip-v1', seq: 1 })] }, {
      'dweb/base/update-app': () => ({ ok: false, error: 'local-changes', conflictToken: 7 }),
    });
    const view = mount({ send: host.send });
    const updates = () => host.calls.filter(call => call.type === 'dweb/base/update-app');
    try {
      await settle();
      el(view.root, '[data-key="trip"] .disc-tile-action').click(); await settle();
      expect(text(el(view.root, '.disc-chip--strong'))).toBe('Changed on this device');
      // Peers announce a newer version: the token answered the older offer.
      host.state.heard = [newer];
      await focusPoll();
      expect(view.root.querySelector('.disc-chip--strong')).toBe(null);
      expect(button(view.root, 'Replace my changes')).toBe(undefined);
      await click(view.root, 'Update');
      expect(updates().map(call => [call.seq, call.conflictToken])).toEqual([[2, undefined], [3, undefined]]);
      expect(text(el(view.root, '.disc-chip--strong'))).toBe('Changed on this device');
      // The update is resolved in the Library: the offer and its token are gone.
      host.state.library = [local('local-trip', newer)];
      await focusPoll();
      expect(view.root.querySelector('.disc-chip--strong')).toBe(null);
      expect(button(view.root, 'Replace my changes')).toBe(undefined);
      expect(text(panel(view.root))).toContain('In your Library');
      expect(button(view.root, 'Update')).toBe(undefined);
      expect(updates().length).toBe(2);
    } finally { view.close(); }
  });

  it('shows committed install and update warnings in the panel status line', async () => {
    const fresh = card('fresh', 'Fresh app', BOB);
    const announced = card('upd', 'Updater', BOB, { version_id: 'upd-v2', seq: 2 });
    const host = fakeHost({ heard: [fresh, announced], library: [local('local-upd', announced, { version_id: 'upd-v1', seq: 1 })] }, {
      'dweb/base/install': () => {
        host.state.library = [...host.state.library, local('local-fresh', fresh)];
        return { ok: true, appId: 'local-fresh', warning: 'audit-write-failed' };
      },
      'dweb/base/update-app': () => {
        host.state.library = [local('local-fresh', fresh), local('local-upd', announced)];
        return { ok: true, warning: 'audit-write-failed', warnings: ['audit-write-failed', 'previous-version-cleanup-pending'] };
      },
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'fresh');
      await click(view.root, 'Add to Library');
      expect(panelNotice(view.root)).toBe('Added, but Peerd could not add it to the security log.');
      await click(view.root, 'Discover');
      await click(view.root, 'From people you know');
      expect(tileKeys(view.root)).toEqual(['fresh']);
      await click(view.root, 'All');
      el(view.root, '[data-key="upd"] .disc-tile-action').click(); await settle();
      const status = panelNotice(view.root);
      expect(status).toContain('Updated, but Peerd could not add it to the security log.');
      // The old version's files stay shared until the next update or delete: plain words, no bytes.
      expect(status).toContain('Peerd still shares the old version. Sharing stops the next time you update or remove this app.');
      expect(status.includes('bytes')).toBe(false);
    } finally { view.close(); }
  });

  it('until the Library is read, the root says so and Install stays off', async () => {
    const app = card('a', 'App', ANA);
    const host = fakeHost({ heard: [app], library: [local('local-a', app)], libraryFails: true }, {
      'dweb/base/install': () => ({ ok: true, app: { id: 'local-a2' } }),
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      // What failed, why Install is off, then what to do.
      const line = 'Peerd could not read your Library. Install stays off until Peerd can read it. Try again in a moment.';
      expect(text(/** @type {Element} */ (libraryLine(view.root)))).toBe(line);
      await openTile(view.root, 'a');
      const install = /** @type {HTMLButtonElement} */ (button(view.root, 'Add to Library'));
      expect(install.disabled).toBe(true);
      expect(text(el(view.root, '.disc-panel .disc-footnote[role="status"]'))).toBe(line);
      install.disabled = false;
      install.click(); await settle();
      expect(host.count('dweb/base/install')).toBe(0);
      host.state.libraryFails = false;
      await focusPoll();
      expect(button(view.root, 'Add to Library')).toBe(undefined);
      expect(text(panel(view.root))).toContain('In your Library');
      await click(view.root, 'Discover');
      expect(tileAction(view.root, 'a')).toBe('Open');
      expect(libraryLine(view.root)).toBe(null);
    } finally { view.close(); }
  });

  // A Library read that starts before a commit answers with the Library as it was.
  for (const effect of /** @type {const} */ (['an install', 'an update'])) {
    it(`${effect} that commits during a Library read reads the Library again after it`, async () => {
      const app = card('a', 'App', ANA, { version_id: 'a-v2', seq: 2 });
      const before = effect === 'an update' ? [local('local-a', app, { version_id: 'a-v1', seq: 1 })] : [];
      const commit = deferred();
      const early = deferred();
      let hold = false;
      const host = fakeHost({ heard: [app], library: before }, {
        'apps/list': () => hold ? early.promise : { ok: true, apps: host.state.library },
        'dweb/base/install': () => commit.promise,
        'dweb/base/update-app': () => commit.promise,
      });
      const view = mount({ send: host.send });
      try {
        await settle();
        await openTile(view.root, 'a');
        await click(view.root, effect === 'an update' ? 'Update' : 'Add to Library');
        hold = true;
        await focusPoll();
        hold = false;
        host.state.library = [local('local-a', app)];
        commit.resolve(effect === 'an install' ? { ok: true, app: { id: 'local-a' } } : { ok: true });
        await settle();
        const reads = host.count('apps/list');
        early.resolve({ ok: true, apps: before }); await settle();
        expect(host.count('apps/list')).toBeGreaterThan(reads);
        expect(button(view.root, 'Update')).toBe(undefined);
      } finally { commit.resolve({ ok: false }); early.resolve({ ok: false }); view.close(); }
    });
  }

  it('a Library read that started before an update committed never offers that update again', async () => {
    const app = card('a', 'App', ANA, { version_id: 'a-v2', seq: 2 });
    const before = [local('local-a', app, { version_id: 'a-v1', seq: 1 })];
    const commit = deferred();
    const early = deferred();
    const fresh = deferred();
    /** @type {unknown[]} */ const held = [];
    const host = fakeHost({ heard: [app], library: before }, {
      'apps/list': () => held.length ? held.shift() : { ok: true, apps: host.state.library },
      'dweb/base/update-app': () => commit.promise,
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'a');
      await click(view.root, 'Update');
      held.push(early.promise, fresh.promise);
      await focusPoll();
      host.state.library = [local('local-a', app)];
      commit.resolve({ ok: true }); await settle();
      // The read that started before the commit lands with the older version.
      early.resolve({ ok: true, apps: before }); await settle();
      expect(button(view.root, 'Update')).toBe(undefined);
      expect(text(panel(view.root))).toContain('App in your Library is now the new version. Other people can get it from you');
      await click(view.root, 'Discover');
      expect(tileAction(view.root, 'a')).toBe('Open');
      expect(text(view.root).includes('new version ready')).toBe(false);
      // The read that started after the commit decides from now on.
      fresh.resolve({ ok: true, apps: [] }); await settle();
      expect(tileAction(view.root, 'a')).toBe('See app');
      expect(host.count('dweb/base/update-app')).toBe(1);
    } finally { commit.resolve({ ok: false }); early.resolve({ ok: false }); fresh.resolve({ ok: false }); view.close(); }
  });

  // Only the mounted view's own Library read refreshes the catalog it shows.
  for (const outcome of /** @type {const} */ (['committed', 'unknown'])) {
    it(`an update that settles after a remount keeps its custody until the mounted view reads the Library (${outcome})`, async () => {
      const app = card('a', 'App', ANA, { version_id: 'a-v2', seq: 2 });
      const commit = deferred();
      const late = deferred();
      let hold = false;
      const host = fakeHost({ heard: [app], library: [local('local-a', app, { version_id: 'a-v1', seq: 1 })] }, {
        'apps/list': () => hold ? late.promise : { ok: true, apps: host.state.library },
        'dweb/base/update-app': () => commit.promise,
      });
      const effects = createEffects();
      const custody = outcome === 'committed' ? effects.committed : effects.unconfirmed;
      let view = mount({ send: host.send, effects });
      try {
        await settle();
        await openTile(view.root, 'a');
        await click(view.root, 'Update');
        if (outcome === 'committed') {
          expect(text(el(panel(view.root), '.disc-step.is-working .disc-step-title'))).toBe('Update');
          expect(text(panel(view.root))).toContain('You can leave this page. The update keeps going.');
        }
        if (outcome === 'unknown') {
          commit.reject(new Error('renderer deadline')); await settle();
          // A Library read of this view is still in flight when it closes.
          hold = true; await focusPoll(); hold = false;
        }
        view.close();
        host.state.heardFails = true;
        view = mount({ send: host.send, effects });
        await settle();
        expect(tileAction(view.root, 'a')).toBe(outcome === 'committed' ? 'Updating…' : 'See app');
        host.state.heardFails = false;
        host.state.library = [local('local-a', app)];
        const reads = host.count('apps/list');
        // The closed view reads the Library after the commit, or its read in flight lands.
        if (outcome === 'committed') commit.resolve({ ok: true });
        else late.resolve({ ok: true, apps: host.state.library });
        await settle();
        expect(host.count('apps/list')).toBe(reads + (outcome === 'committed' ? 1 : 0));
        expect(tileAction(view.root, 'a')).toBe(outcome === 'committed' ? 'Open' : 'See app');
        expect(custody.has('a')).toBe(true);
        await focusPoll();
        expect(custody.has('a')).toBe(false);
        expect(tileAction(view.root, 'a')).toBe('Open');
        expect(host.count('dweb/base/update-app')).toBe(1);
      } finally { commit.resolve({ ok: false }); late.resolve({ ok: false }); view.close(); }
    });
  }

  it('a failed Open says so in an alert inside its tile and never offers Install again', async () => {
    const app = card('a', 'App A', ANA);
    let openOutcome = 'failed';
    const host = fakeHost({ heard: [app], library: [local('local-a', app)] }, {
      'apps/open': () => {
        if (openOutcome === 'lost') throw new Error('renderer deadline');
        return { ok: false, outcomeKnown: openOutcome !== 'unknown' };
      },
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      el(view.root, '[data-key="a"] .disc-tile-action').click(); await settle();
      // why inside the tile: a line above a long grid sits off screen for the tile the user clicked.
      expect(text(el(view.root, '[data-key="a"] [role="alert"]'))).toBe(OPEN_FAILED);
      expect(el(view.root, '[data-key="a"] [role="alert"]').classList.contains('error')).toBe(true);
      expect(view.root.querySelector('.disc-view > [role="alert"]')).toBe(null);
      expect(tileAction(view.root, 'a')).toBe('Open');
      await openTile(view.root, 'a');
      await click(view.root, 'Open');
      expect(text(el(view.root, '.disc-panel [role="alert"]'))).toBe(OPEN_FAILED);
      expect(button(view.root, 'Add to Library')).toBe(undefined);
      expect(button(view.root, 'Try again')).toBe(undefined);
      expect(button(panel(view.root), 'Open')?.disabled).toBe(false);
      expect(host.writes()).toEqual([{ type: 'apps/open', appId: 'local-a' }, { type: 'apps/open', appId: 'local-a' }]);
      // A row on the maker page says so too, inside that row.
      await click(view.root, `By ${shortKey(ANA)}`);
      el(view.root, '[data-key="a"] .disc-tile-action').click(); await settle();
      expect(text(el(view.root, '[data-key="a"] [role="alert"]'))).toBe(OPEN_FAILED);
      expect(host.count('apps/open')).toBe(3);
      for (openOutcome of ['unknown', 'lost']) {
        el(view.root, '[data-key="a"] .disc-tile-action').click(); await settle();
        expect(text(el(view.root, '[data-key="a"] [role="status"]'))).toBe('Peerd is not sure the app opened. Check your tabs.');
        expect(el(view.root, '[data-key="a"]').querySelector('.error')).toBe(null);
        await openTile(view.root, 'a');
        await click(view.root, 'Open');
        expect(text(panel(view.root))).toContain('Peerd is not sure the app opened. Check your tabs.');
        expect(panel(view.root).querySelector('.error')).toBe(null);
        await click(view.root, `By ${shortKey(ANA)}`);
      }
    } finally { view.close(); }
  });

  it('an installed app with a newer version offers Update and Open, and claims nothing about the new version', async () => {
    const announced = card('trip', 'Trip planner', BOB, { version_id: 'trip-v2', seq: 2 });
    const host = fakeHost({ heard: [announced], library: [local('local-trip', announced, { version_id: 'trip-v1', seq: 1 })] }, {
      'apps/open': () => ({ ok: true }),
      'dweb/base/update-app': () => { host.state.library = [local('local-trip', announced)]; return { ok: true }; },
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'trip');
      expect(text(panel(view.root))).toContain('Update ready');
      // Update installs and shares, so What to know stays, about the version peers announce.
      expect(text(view.root)).toContain('What to know');
      expect(text(el(view.root, '.disc-safety-text'))).toContain('When you update it, Peerd checks that every file is exactly what its maker shared.');
      // The panel says update, never share, so its footnote says what an update does.
      expect(text(panel(view.root))).toContain('After you update, other people can get the new version from you while your peer network is on.');
      expect(text(el(view.root, '.disc-panel .disc-primary'))).toBe('Update');
      expect(button(panel(view.root), 'Open')?.classList.contains('disc-primary')).toBe(false);
      expect(panel(view.root).querySelector('ol.disc-steps')).toBe(null);
      expect(text(view.root).includes('Other people can get it from you')).toBe(false);
      await click(view.root, 'Open');
      expect(host.writes()).toEqual([{ type: 'apps/open', appId: 'local-trip' }]);
      await click(view.root, 'Update');
      await until(() => text(panel(view.root)).includes('in your Library is now the new version.'));
      expect(host.count('dweb/base/update-app')).toBe(1);
      expect(button(panel(view.root), 'Update')).toBe(undefined);
    } finally { view.close(); }
  });

  it('an installed app whose new version can not run still opens; its page says the update can not run and offers no Update', async () => {
    const installed = card('wasi', 'WASI app', CARL);
    const host = fakeHost({
      heard: [card('wasi', 'WASI app', CARL, { version_id: 'wasi-v2', seq: 2, uri: `peerd://${CARL}/wasi-v2`,
        runtimeCompatibility: { status: 'unsupported', message: 'Unsupported App runtime target: wasi.' } })],
      library: [local('local-wasi', installed)],
    }, { 'apps/open': () => ({ ok: true }) });
    const view = mount({ send: host.send });
    try {
      await settle();
      expect(tileAction(view.root, 'wasi')).toBe('Open');
      expect(text(view.root).includes('new version ready')).toBe(false);
      // A version that can not run is no update, so there is no Updates pill.
      expect(button(view.root, 'Updates')).toBe(undefined);
      el(view.root, '[data-key="wasi"] .disc-tile-action').click(); await settle();
      expect(host.writes()).toEqual([{ type: 'apps/open', appId: 'local-wasi' }]);
      await openTile(view.root, 'wasi');
      expect(text(panel(view.root))).toContain('This browser cannot run the new version.');
      expect(text(view.root).includes('This browser cannot run this app.')).toBe(false);
      expect(button(view.root, 'Update')).toBe(undefined);
      expect(text(view.root).includes('What to know')).toBe(false);
      // Only the head says the app is in the Library; nothing claims the new version.
      expect(text(el(view.root, '.disc-app-size'))).toBe('In your Library');
      expect(text(panel(view.root)).includes('In your Library')).toBe(false);
      await click(view.root, 'Open');
      expect(host.writes().at(-1)).toEqual({ type: 'apps/open', appId: 'local-wasi' });
      expect(host.count('dweb/base/update-app')).toBe(0);
    } finally { view.close(); }
  });

  it('an update offer that turns runnable never turns a focused Open into Update', async () => {
    const installed = card('wasi', 'WASI app', CARL);
    const flagged = card('wasi', 'WASI app', CARL, { version_id: 'wasi-v2', seq: 2,
      runtimeCompatibility: { status: 'unsupported', message: 'Unsupported App runtime target: wasi.' } });
    const runnable = card('wasi', 'WASI app', CARL, { version_id: 'wasi-v3', seq: 3 });
    const host = fakeHost({ heard: [flagged], library: [local('local-wasi', installed)] }, {
      'apps/open': () => ({ ok: true }), 'dweb/base/update-app': () => ({ ok: true }),
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'wasi');
      button(panel(view.root), 'Open')?.focus();
      expect(document.activeElement).toBe(button(panel(view.root), 'Open'));
      host.state.heard = [runnable];
      await focusPoll();
      expect(text(panel(view.root))).toContain('Update ready');
      await strayEnter();
      expect(host.count('dweb/base/update-app')).toBe(0);
    } finally { view.close(); }
  });

  it('the installed line claims this version only when the Library holds it', async () => {
    // The user's own app shared at a newer version from another device, and a
    // card older than the version in the Library.
    const host = fakeHost({
      heard: [card('mine', 'Mine', SELF, { version_id: 'mine-v2', seq: 2 }), card('trip', 'Trip planner', BOB)],
      library: [local('local-mine', card('mine', 'Mine', SELF)), local('local-trip', card('trip', 'Trip planner', BOB, { version_id: 'trip-v2', seq: 2 }))],
    }, { 'apps/open': () => ({ ok: true }) });
    const view = mount({ send: host.send });
    try {
      await settle();
      for (const [key, appId] of /** @type {const} */ ([['mine', 'local-mine'], ['trip', 'local-trip']])) {
        await openTile(view.root, key);
        expect(text(panel(view.root))).toContain('Another version of this app is in your Library. Open runs the version you have.');
        expect(text(view.root).includes('Other people can get it from you')).toBe(false);
        await click(view.root, 'Open');
        expect(host.writes().at(-1)).toEqual({ type: 'apps/open', appId });
        await click(view.root, 'Discover');
      }
    } finally { view.close(); }
  });

  it('the user made the app: What to know says so, and never that an install checked it against its maker', async () => {
    // Made here and shared, so the Library record has no facts from an install.
    const mine = card('mine', 'My app', SELF);
    const host = fakeHost({ heard: [mine], library: [local('local-mine', mine, { local: true })], changedHere: ['local-mine'] });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'mine'); await settle();
      expect(text(panel(view.root))).toContain('In your Library');
      // The user made it, so it never went through the steps of an install: the panel draws none.
      expect(panel(view.root).querySelector('.disc-steps')).toBe(null);
      expect([...panel(view.root).querySelectorAll('button')].map(node => text(node).trim())).toEqual(['Open', 'Show in Library']);
      expect(text(el(view.root, '.disc-safety-text'))).toBe('You made this app. Other people get the files you share from your Library.');
      expect(text(el(view.root, '.disc-safety')).includes('Peerd checked')).toBe(false);
      expect(view.root.querySelector('.disc-says')).toBe(null);
      // No install checked its files, so peerd asks nothing about them, and edits made here are not news.
      expect(text(el(view.root, '.disc-app-head')).includes('Changed on this device')).toBe(false);
      expect(host.count('dweb/app-local-changes')).toBe(0);
      expect(host.writes().length).toBe(0);
    } finally { view.close(); }
  });

  it('offline, the user\'s own shared app stays theirs: peerd knows them from the Library and asks nothing about its files', async () => {
    const mine = card('mine', 'My app', SELF);
    // A share from this device whose record names no maker: the share alone says the user made it.
    const unsigned = card('unsigned', 'Notes to self', SELF);
    // why both: a host that is not running knows no key, and Discover asks no key of a lease that is not active.
    for (const initial of [{ running: false }, { lease: 'idle' }]) {
      const host = fakeHost({ ...initial, changedHere: ['local-mine', 'local-unsigned'],
        library: [local('local-mine', mine, { local: true, hash: mine.version_id, git_oid: 'g1' }),
          local('local-unsigned', unsigned, { local: true, publisher: undefined, hash: unsigned.version_id, git_oid: 'g2' })] });
      const view = mount({ send: host.send });
      try {
        await settle();
        expect(text(el(view.root, '.disc-status-live'))).toBe('Peer network is offline');
        await openTile(view.root, 'mine'); await settle();
        expect(text(el(view.root, '.disc-app-maker'))).toBe('By you');
        expect(text(el(view.root, '.disc-safety-text'))).toBe('You made this app. Other people get the files you share from your Library.');
        expect(text(el(view.root, '.disc-safety')).includes('Peerd checked')).toBe(false);
        expect(text(el(view.root, '.disc-app-head')).includes('Changed on this device')).toBe(false);
        // No install checked its files, so peerd asks nothing about them.
        expect(host.count('dweb/app-local-changes')).toBe(0);
        await click(view.root, 'By you');
        expect(text(el(view.root, '.disc-person-head h2'))).toBe('You');
        await click(view.root, 'My app');
        await click(view.root, 'Discover');
        await openTile(view.root, 'unsigned'); await settle();
        expect(text(el(view.root, '.disc-safety-text'))).toBe('You made this app. Other people get the files you share from your Library.');
        expect(host.count('dweb/app-local-changes')).toBe(0);
        expect(host.writes()).toEqual([]);
      } finally { view.close(); }
    }
  });

  it('an installed app whose own version can not run here shows the can not run state', async () => {
    const flagged = card('wasi', 'WASI app', CARL, { runtimeCompatibility: { status: 'unsupported', message: 'Unsupported App runtime target: wasi.' } });
    const host = fakeHost({ heard: [flagged], library: [local('local-wasi', flagged)] });
    const view = mount({ send: host.send });
    try {
      await settle();
      expect(tileAction(view.root, 'wasi')).toBe('This browser cannot run it');
      await openTile(view.root, 'wasi');
      expect(text(panel(view.root))).toContain('This browser cannot run this app.');
      expect(button(view.root, 'Open')).toBe(undefined);
      // The catalog's version decides, even when a record shares the card's uri.
      host.state.library = [local('local-wasi', flagged, { version_id: 'wasi-v0', seq: 0 })];
      await focusPoll();
      expect(text(panel(view.root))).toContain('This browser cannot run the new version.');
      expect(button(panel(view.root), 'Open')).toBeTruthy();
      expect(host.writes().length).toBe(0);
    } finally { view.close(); }
  });

  it('can not run: no install button, and the Runtime fact carries the message', async () => {
    const host = fakeHost({ heard: [card('wasi', 'WASI app', CARL, {
      runtimeCompatibility: { status: 'unsupported', message: 'Unsupported App runtime target: wasi.' },
    })] });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'wasi');
      expect(text(panel(view.root))).toContain('This browser cannot run this app.');
      expect(button(view.root, 'Add to Library')).toBe(undefined);
      expect(view.root.querySelector('ol.disc-steps')).toBe(null);
      expect(text(view.root).includes('What to know')).toBe(false);
      expect(text(view.root)).toContain('No description from the maker.');
      await click(view.root, 'Technical details');
      expect(facts(view.root).find(([label]) => label === 'Runtime')?.[1]).toBe('Unsupported App runtime target: wasi.');
      expect(host.writes().length).toBe(0);
    } finally { view.close(); }
  });
});

describe('home.discover the app says it', () => {
  const NOT_KNOWN = 'Not known yet. Peerd reads this from the app itself when it checks it. Paste its link or install it, and Peerd checks every file first.';
  const ALL = { dweb: true, instructions: true, observeAct: true };
  /** What a host records after it checked the files of the version `hash` names.
   * @param {string|undefined} hash @param {Partial<typeof ALL>} [flags] */
  const declared = (hash, flags = {}) => ({ hash, dweb: false, instructions: false, observeAct: false, ...flags });
  /** @param {ParentNode} root */
  const says = (root) => root.querySelector('.disc-says');
  /** @param {ParentNode} root */
  const chips = (root) => [...root.querySelectorAll('.disc-says li')].map(node => [text(node), node.classList.contains('is-strong')]);

  it('heard only: Not known yet, whatever the card or the Library row of another version claims; opening sends nothing', async () => {
    // A card is only what peers say, so a flag on it never becomes a chip.
    const heard = Object.assign(card('a', 'Expense splitter', ANA), { declared: declared('a-v1', ALL) });
    const newer = card('trip', 'Trip planner', BOB, { version_id: 'trip-v2', seq: 2 });
    const host = fakeHost({ heard: [heard, newer], library: [
      local('local-trip', newer, { version_id: 'trip-v1', seq: 1, hash: 'trip-v1', declared: declared('trip-v1', ALL) }),
    ] });
    const view = mount({ send: host.send });
    try {
      await settle();
      const calls = host.calls.length;
      await openTile(view.root, 'a');
      expect(text(el(view.root, '.disc-says h3'))).toBe('The app says it');
      expect(text(el(view.root, '.disc-says p'))).toBe(NOT_KNOWN);
      expect(chips(view.root)).toEqual([]);
      // In the order the frame draws: What to know, then The app says it, then Technical details.
      expect(el(view.root, '.disc-safety').nextElementSibling).toBe(says(view.root));
      // why: The page now has a side column, so Technical details follows it in page order.
      expect((says(view.root)?.compareDocumentPosition(el(view.root, '.disc-tech-toggle')) ?? 0)
        & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      // The Library's facts name the version it holds, never the new one on offer.
      await click(view.root, 'Discover');
      await openTile(view.root, 'trip');
      expect(text(panel(view.root))).toContain('Update ready');
      expect(text(el(view.root, '.disc-says p'))).toBe(NOT_KNOWN.replace('install it', 'update it'));
      expect(chips(view.root)).toEqual([]);
      // Neither page sent anything to find out: no check, no download.
      expect(host.calls.length).toBe(calls);
    } finally { view.close(); }
  });

  it('installed: the facts peerd read when it installed this version, the strongest last; none recorded, no section', async () => {
    const app = card('a', 'Expense splitter', ANA);
    const plain = card('b', 'Reading list', BOB);
    const kept = card('c', 'Chess clock', CARL);
    const older = card('d', 'Recipe box', CARL);
    const host = fakeHost({ heard: [app, plain, kept, older], library: [
      local('local-a', app, { hash: app.version_id, declared: declared(app.version_id, ALL) }),
      local('local-b', plain, { hash: plain.version_id, declared: declared(plain.version_id) }),
      // Kept from the version it was first installed at, so it names no version on screen.
      local('local-c', kept, { hash: kept.version_id, declared: declared('c-v0', ALL) }),
      // Installed before peerd kept the facts.
      local('local-d', older, { hash: older.version_id }),
    ] });
    const view = mount({ send: host.send });
    try {
      await settle();
      const calls = host.calls.length;
      // why a second settle after each open: the facts wait for peerd's answer about the copy.
      await openTile(view.root, 'a'); await settle();
      expect(chips(view.root)).toEqual([
        ['Uses the peer network', false], ['Comes with instructions for Peerd', false], ['Lets Peerd see and use it', true],
      ]);
      expect(text(el(view.root, '.disc-says .disc-footnote'))).toBe('From the app’s own files, checked when Peerd installed it.');
      await click(view.root, 'Discover');
      await openTile(view.root, 'b'); await settle();
      expect(chips(view.root)).toEqual([]);
      expect(text(el(view.root, '.disc-says p'))).toBe('It does not use the peer network and has no instructions for Peerd.');
      // The facts belong to the install: an edit on this device can change the files later.
      expect(text(el(view.root, '.disc-says .disc-footnote'))).toBe('From the app’s own files, checked when Peerd installed it.');
      // What to know says peerd checked it, so no "Not known yet" sits under it.
      for (const key of ['c', 'd']) {
        await click(view.root, 'Discover');
        await openTile(view.root, key); await settle();
        expect(text(el(view.root, '.disc-safety'))).toContain('When you installed it, Peerd checked that it was exactly the app');
        expect(says(view.root)).toBe(null);
      }
      // Each page only asked whether its copy changed on this device: no check, no download.
      expect(host.calls.slice(calls).map(call => [call.type, call.appId]))
        .toEqual(['local-a', 'local-b', 'local-c', 'local-d'].map(appId => ['dweb/app-local-changes', appId]));
    } finally { view.close(); }
  });

  it('just installed: the install reply names the facts before a Library read lands', async () => {
    const app = card('a', 'Expense splitter', ANA);
    const row = local('local-a', app, { hash: app.version_id, declared: declared(app.version_id, { dweb: true }) });
    const read = deferred();
    let hold = false;
    const host = fakeHost({ heard: [app] }, {
      'dweb/base/install': () => { hold = true; return { ok: true, app: row }; },
      'apps/list': () => hold ? read.promise : { ok: true, apps: [] },
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'a');
      expect(text(el(view.root, '.disc-says p'))).toBe(NOT_KNOWN);
      await press(view.root, 'Add to Library'); await settle();
      expect(text(panel(view.root))).toContain('is now in your Library.');
      expect(chips(view.root)).toEqual([['Uses the peer network', false]]);
      read.resolve({ ok: true, apps: [row] }); await settle();
      expect(chips(view.root)).toEqual([['Uses the peer network', false]]);
      expect(host.writes().map(call => call.type)).toEqual(['dweb/base/install']);
    } finally { read.resolve({ ok: false }); view.close(); }
  });

  it('just updated: the update reply names the facts of the new version before a Library read lands', async () => {
    const newer = card('upd', 'Trip planner', BOB, { version_id: 'upd-v2', seq: 2 });
    const older = local('local-upd', newer, { version_id: 'upd-v1', seq: 1, hash: 'upd-v1', declared: declared('upd-v1', ALL) });
    const row = local('local-upd', newer, { hash: newer.version_id, declared: declared(newer.version_id, { dweb: true }) });
    const read = deferred();
    let hold = false;
    const host = fakeHost({ heard: [newer] }, {
      'dweb/base/update-app': () => { hold = true; return { ok: true, app: row }; },
      'apps/list': () => hold ? read.promise : { ok: true, apps: [older] },
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'upd');
      expect(text(el(view.root, '.disc-says p'))).toBe(NOT_KNOWN.replace('install it', 'update it'));
      await press(view.root, 'Update'); await settle();
      expect(text(panel(view.root))).toContain('in your Library is now the new version.');
      expect(chips(view.root)).toEqual([['Uses the peer network', false]]);
      read.resolve({ ok: true, apps: [row] }); await settle();
      expect(chips(view.root)).toEqual([['Uses the peer network', false]]);
      expect(host.writes().map(call => call.type)).toEqual(['dweb/base/update-app']);
    } finally { read.resolve({ ok: false }); view.close(); }
  });

  it('share link: the facts from the link check, only for the version the link names', async () => {
    const [first, second] = ['a', 'b'].map(c => formatDwappUri({ did: ANA, hash: c.repeat(64) }));
    /** @param {string} link @param {unknown} flags */
    const inspected = (link, flags) => ({ ok: true, summary: {
      ...immutableAppRoot(link), name: 'Signed app', decodedBytes: 3, fileCount: 1, entryFile: 'index.html', containsWasm: false, declared: flags,
    } });
    /** @type {unknown[]} */ const replies = [
      inspected(first, declared('a'.repeat(64), { dweb: true, observeAct: true })),
      inspected(second, declared('b'.repeat(64))),
      inspected(first, declared('b'.repeat(64), ALL)),
      inspected(first, null),
    ];
    const host = fakeHost({}, { 'dweb/base/inspect-address': () => replies.shift() });
    const view = mount({ send: host.send });
    /** @param {string} link */
    const check = async (link) => {
      await click(view.root, 'Open a shared link');
      enterLink(view.root, link);
      await click(view.root, 'Check link');
    };
    try {
      await settle();
      await check(first);
      expect(chips(view.root)).toEqual([['Uses the peer network', false], ['Lets Peerd see and use it', true]]);
      expect(text(el(view.root, '.disc-says .disc-footnote'))).toBe('From the app’s own files, checked when Peerd looked at it.');
      await click(view.root, 'Discover');
      await check(second);
      expect(text(el(view.root, '.disc-says p'))).toBe('It does not use the peer network and has no instructions for Peerd.');
      // Facts for another version, or none the check could read: no section under "peerd checked".
      for (let i = 0; i < 2; i++) {
        await click(view.root, 'Discover');
        await check(first);
        expect(text(el(view.root, '.disc-safety'))).toContain('Peerd checked that this is exactly the app');
        expect(says(view.root)).toBe(null);
      }
      expect(host.writes().map(call => call.type)).toEqual(Array.from({ length: 4 }, () => 'dweb/base/inspect-address'));
    } finally { view.close(); sessionStorage.removeItem(KEY); }
  });

  it('a share-link page restored after a reload takes the facts from the Library record of that version', async () => {
    const address = formatDwappUri({ did: ANA, hash: 'a'.repeat(64) });
    const target = immutableAppRoot(address);
    sessionStorage.setItem(KEY, address);
    const copyRead = deferred();
    let checkingChange = false;
    const host = fakeHost({ library: [{ id: 'app-link', dweb: {
      uri: target.uri, hash: target.hash, publisher: target.publisher, declared: declared(target.hash, { instructions: true }),
    } }] }, { 'dweb/app-local-changes': () => checkingChange ? copyRead.promise : { ok: true, changed: false } });
    const view = mount({ send: host.send }, { keepReceipt: true });
    try {
      await settle();
      await click(view.root, 'Check again');
      expect(button(panel(view.root), 'Open')?.disabled).toBe(false);
      expect(chips(view.root)).toEqual([['Comes with instructions for Peerd', false]]);
      expect(text(el(view.root, '.disc-says .disc-footnote'))).toBe('From the app’s own files, checked when Peerd installed it.');
      // Changed on this device since: once peerd's next check answers, the Library's facts no longer stand for it.
      checkingChange = true;
      await focusPoll(); await settle();
      expect(says(view.root)).toBe(null);
      copyRead.resolve({ ok: true, changed: true }); await settle();
      expect(says(view.root)).toBe(null);
      expect(text(el(view.root, '.disc-app-head'))).toContain('Changed on this device');
      expect(host.writes()).toEqual([]);
    } finally { copyRead.resolve({ ok: false }); view.close(); sessionStorage.removeItem(KEY); }
  });

  it('a copy changed on this device says so, and shows none of the facts Peerd checked when it installed it', async () => {
    const app = card('a', 'Expense splitter', ANA);
    const host = fakeHost({
      heard: [app], contacts: [{ did: ANA, name: 'Ana', saved: true }], changedHere: ['local-a'],
      library: [local('local-a', app, { hash: app.version_id, declared: declared(app.version_id) })],
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'a'); await settle();
      expect(text(el(view.root, '.disc-app-head'))).toContain('Changed on this device');
      expect(text(el(view.root, '.disc-safety-text'))).toBe('Made by Ana. It changed on this device after you installed it. '
        + 'It is no longer exactly the app Ana shared. Nobody reviewed it for safety.');
      expect(text(el(view.root, '.disc-safety')).includes('Peerd checked')).toBe(false);
      // "It does not use the peer network…" would be a claim about files that changed since.
      expect(says(view.root)).toBe(null);
      // Peers get the version peerd checked from the user, never the edits, and the panel says so.
      expect(text(el(view.root, '.disc-panel .disc-installed'))).toBe('In your Library. Other people can get the version its maker shared '
        + 'from you while your peer network is on. They do not get your changes.');
      expect(host.writes()).toEqual([]);
    } finally { view.close(); }
  });

  it('each visit to the page of an installed copy asks about the copy again', async () => {
    const app = card('a', 'Expense splitter', ANA);
    const host = fakeHost({ heard: [app], library: [local('local-a', app, { hash: app.version_id, declared: declared(app.version_id) })] });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'a'); await settle();
      expect(text(el(view.root, '.disc-says p'))).toBe('It does not use the peer network and has no instructions for Peerd.');
      // Changed meanwhile, with no return to this tab: the next visit asks again.
      await click(view.root, 'Discover');
      host.state.changedHere = ['local-a'];
      await openTile(view.root, 'a'); await settle();
      expect(says(view.root)).toBe(null);
      expect(text(el(view.root, '.disc-app-head'))).toContain('Changed on this device');
      expect(host.count('dweb/app-local-changes')).toBe(2);
      expect(host.writes()).toEqual([]);
    } finally { view.close(); }
  });

  it('a return rechecks one read at a time, hides stale facts, and retains a changed-copy warning', async () => {
    const app = card('a', 'Expense splitter', ANA);
    /** @type {{promise: Promise<unknown>, resolve: (value: unknown) => void}[]} */ const reads = [];
    const host = fakeHost({ heard: [app], library: [local('local-a', app, { hash: app.version_id, declared: declared(app.version_id, ALL) })] }, {
      'dweb/app-local-changes': () => { const read = deferred(); reads.push(read); return read.promise; },
    });
    const view = mount({ send: host.send });
    const head = () => text(el(view.root, '.disc-app-head'));
    const safety = () => text(el(view.root, '.disc-safety'));
    try {
      await settle();
      await openTile(view.root, 'a');
      // Not known yet: What to know says what the install checked, and no fact shows.
      expect(safety()).toContain('When you installed it, Peerd checked that it was exactly the app');
      expect(says(view.root)).toBe(null);
      // Back to the tab again and again while the first read runs: each read waits for
      // the app's write lock, so no second one starts beside it.
      for (let i = 0; i < 5; i++) await focusPoll();
      expect(reads.length).toBe(1);
      // Its answer is about the time before those returns, so it counts for nothing, and one more read starts.
      reads[0].resolve({ ok: true, changed: false }); await settle(); await settle();
      expect(says(view.root)).toBe(null);
      expect(reads.length).toBe(2);
      reads[1].resolve({ ok: true, changed: false }); await settle();
      expect(chips(view.root).length).toBe(3);
      // An edit in the app's own tab: hide stale unchanged-copy facts while the new check waits.
      await focusPoll();
      expect(reads.length).toBe(3);
      expect(says(view.root)).toBe(null);
      reads[2].resolve({ ok: true, changed: true }); await settle();
      expect(says(view.root)).toBe(null);
      expect(safety()).toContain('It changed on this device after you installed it.');
      expect(head()).toContain('Changed on this device');
      // The warning stays on screen while peerd checks again.
      await focusPoll();
      expect(reads.length).toBe(4);
      expect(head()).toContain('Changed on this device');
      expect(safety()).toContain('It changed on this device after you installed it.');
      // A read that fails, or finds no release to compare, claims nothing either way.
      reads[3].resolve({ ok: false, error: 'vault-locked' }); await settle();
      expect(says(view.root)).toBe(null);
      expect(head().includes('Changed on this device')).toBe(false);
      expect(safety()).toContain('When you installed it, Peerd checked');
      await focusPoll();
      reads[4].resolve({ ok: true, changed: null }); await settle();
      expect(says(view.root)).toBe(null);
      expect(head().includes('Changed on this device')).toBe(false);
      expect(reads.length).toBe(5);
      expect(host.writes()).toEqual([]);
    } finally { for (const read of reads) read.resolve({ ok: false }); view.close(); }
  });

  it('a new version asks about the copy again, so a changed copy that an update replaced no longer says it changed', async () => {
    const v1 = card('upd', 'Trip planner', BOB);
    const v2 = card('upd', 'Trip planner', BOB, { version_id: 'upd-v2', seq: 2 });
    const host = fakeHost({
      heard: [v1], changedHere: ['local-upd'],
      library: [local('local-upd', v1, { hash: v1.version_id, declared: declared(v1.version_id) })],
    }, {
      // The update replaces the files that changed on this device.
      'dweb/base/update-app': () => {
        host.state.changedHere = [];
        host.state.library = [local('local-upd', v2, { hash: v2.version_id, declared: declared(v2.version_id, { dweb: true }) })];
        return { ok: true, app: host.state.library[0] };
      },
    });
    // why the poll by hand: a return to the tab asks about the copy anyway,
    // so only the 4 s poll brings a new version to an open page without a new ask.
    /** @type {(() => void)[]} */ const ticks = [];
    const realInterval = window.setInterval;
    window.setInterval = /** @type {typeof window.setInterval} */ (/** @type {unknown} */ (
      (/** @type {() => void} */ tick, /** @type {number} */ ms) => { ticks.push(tick); return realInterval.call(window, tick, ms); }));
    const view = (() => { try { return mount({ send: host.send }); } finally { window.setInterval = realInterval; } })();
    try {
      await settle();
      await openTile(view.root, 'upd'); await settle();
      expect(text(el(view.root, '.disc-app-head'))).toContain('Changed on this device');
      // Peers share a new version while the page is open, and the user updates.
      host.state.heard = [v2];
      for (const tick of ticks) tick();
      await until(() => !!button(view.root, 'Update'));
      await press(view.root, 'Update');
      await until(() => chips(view.root).length > 0);
      expect(text(el(view.root, '.disc-app-head')).includes('Changed on this device')).toBe(false);
      expect(chips(view.root)).toEqual([['Uses the peer network', false]]);
      expect(host.count('dweb/app-local-changes')).toBe(2);
      expect(host.writes().map(call => call.type)).toEqual(['dweb/base/update-app']);
    } finally { view.close(); }
  });

  it('a share link to an installed copy that changed here says so, and its own check claims nothing for the copy Open runs', async () => {
    const address = formatDwappUri({ did: ANA, hash: 'a'.repeat(64) });
    const target = immutableAppRoot(address);
    const asks = declared(target.hash);
    const host = fakeHost({
      changedHere: ['app-link'],
      library: [{ id: 'app-link', name: 'Signed app', dweb: {
        uri: target.uri, hash: target.hash, version_id: target.hash, publisher: target.publisher, git_oid: 'g1', declared: asks,
      } }],
    }, {
      'dweb/base/inspect-address': () => ({ ok: true, summary: {
        ...target, name: 'Signed app', decodedBytes: 3, fileCount: 1, entryFile: 'index.html', containsWasm: false, declared: asks,
      } }),
      'apps/open': () => ({ ok: true }),
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      await click(view.root, 'Open a shared link');
      enterLink(view.root, address);
      await click(view.root, 'Check link'); await settle();
      expect(text(el(view.root, '.disc-app-head'))).toContain('Changed on this device');
      expect(text(el(view.root, '.disc-safety-text'))).toBe(`Made by ${shortKey(ANA)}. It changed on this device after you installed it. `
        + 'It is no longer exactly the app its maker shared. Nobody reviewed it for safety.');
      // The link's facts are true of the version it names, not of the copy Open runs.
      expect(says(view.root)).toBe(null);
      expect(text(el(view.root, '.disc-panel .disc-installed'))).toBe('In your Library. Other people can get the version its maker shared '
        + 'from you while your peer network is on. They do not get your changes.');
      expect(host.calls.filter(call => call.type === 'dweb/app-local-changes').map(call => call.appId)).toEqual(['app-link']);
      await click(panel(view.root), 'Open');
      expect(host.writes().map(call => call.type)).toEqual(['dweb/base/inspect-address', 'apps/open']);
    } finally { view.close(); sessionStorage.removeItem(KEY); }
  });

  it('a finished update says update throughout: its line, its steps, What to know and when Peerd read the facts', async () => {
    const newer = card('upd', 'Trip planner', BOB, { version_id: 'upd-v2', seq: 2 });
    const older = local('local-upd', newer, { version_id: 'upd-v1', seq: 1, hash: 'upd-v1' });
    const row = local('local-upd', newer, { hash: newer.version_id, declared: declared(newer.version_id, { dweb: true }) });
    const host = fakeHost({ heard: [newer], library: [older] }, {
      'dweb/base/update-app': () => { host.state.library = [row]; return { ok: true, app: row }; },
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'upd');
      await press(view.root, 'Update'); await settle(); await settle();
      expect(text(el(view.root, '.disc-panel .disc-installed')))
        .toBe('Updated. Trip planner in your Library is now the new version. Other people can get it from you while your peer network is on.');
      expect(text(el(view.root, '.disc-panel .disc-installed bdi'))).toBe('Trip planner');
      expect([...panel(view.root).querySelectorAll('.disc-step-title')].map(node => text(node))).toEqual(['Look at it', 'Update', 'Open']);
      expect(el(view.root, '.disc-steps').getAttribute('aria-label')).toBe('Update steps');
      expect(text(el(view.root, '.disc-safety-text'))).toBe(`Made by ${shortKey(BOB)}. When you updated it, Peerd checked that it was `
        + 'exactly the app its maker shared. Nobody reviewed it for safety.');
      expect(chips(view.root)).toEqual([['Uses the peer network', false]]);
      expect(text(el(view.root, '.disc-says .disc-footnote'))).toBe('From the app’s own files, checked when Peerd updated it.');
      // A plain update adds no line of its own: the installed line says it.
      expect(panel(view.root).querySelector('.disc-footnote[role="status"]')).toBe(null);
      expect(host.writes().map(call => call.type)).toEqual(['dweb/base/update-app']);
    } finally { view.close(); }
  });

  it('a finished update moves focus from the Update button that is gone to its Updated. line, as an install does', async () => {
    const newer = card('upd', 'Trip planner', BOB, { version_id: 'upd-v2', seq: 2 });
    const reply = deferred();
    const host = fakeHost({ heard: [newer], library: [local('local-upd', newer, { version_id: 'upd-v1', seq: 1 })] }, {
      'dweb/base/update-app': () => reply.promise,
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'upd');
      await press(view.root, 'Update');
      expect(document.activeElement).toBe(document.body);
      host.state.library = [local('local-upd', newer)];
      reply.resolve({ ok: true, app: { id: 'local-upd' } }); await settle();
      const line = el(view.root, '.disc-panel .disc-installed');
      expect(text(line).startsWith('Updated.')).toBe(true);
      expect(document.activeElement).toBe(line);
    } finally { reply.resolve({ ok: false }); view.close(); }
  });
});

describe('home.discover technical details', () => {
  const hash = 'a'.repeat(64);
  const app = card('copy', 'Copy app', ANA, { version_id: hash, uri: `peerd://${ANA}/${hash}`, size: 48213, includes_wasm: false });
  /**
   * @param {unknown} clipboard
   * @param {(view: ReturnType<typeof mount>, host: ReturnType<typeof fakeHost>) => Promise<void>} run
   * @param {DwebApp} [shown]
   */
  const withClipboard = async (clipboard, run, shown = app) => {
    const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard });
    const host = fakeHost({ heard: [shown] });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, shown.dwapp_id ?? '');
      await run(view, host);
    } finally {
      view.close();
      if (original) Object.defineProperty(navigator, 'clipboard', original);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  };
  /** @param {ParentNode} root @param {string} label */
  const copyFor = (root, label) => {
    const dt = [...root.querySelectorAll('dl.disc-facts dt')].find(node => text(node) === label);
    return /** @type {HTMLButtonElement} */ (dt?.nextElementSibling?.querySelector('button'));
  };

  it('toggles with aria-expanded, lists the facts, and Copy writes the full did and the share link', async () => {
    /** @type {string[]} */ const writes = [];
    await withClipboard({ writeText: async (/** @type {string} */ value) => { writes.push(value); } }, async (view, host) => {
      const toggle = el(view.root, 'button.disc-tech-toggle');
      const list = el(view.root, 'dl.disc-facts');
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(toggle.getAttribute('aria-controls')).toBe(list.id);
      expect(list.hidden).toBe(true);
      toggle.click(); await settle();
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      expect(list.hidden).toBe(false);
      expect(facts(view.root)).toEqual([
        ['Made by', `${ANA}Copy`],
        ['Version', hash],
        ['Share link', `${discoveryAddress(app)}Copy`],
        ['Size', `${new Intl.NumberFormat().format(48213)} bytes`],
        ['WebAssembly', 'No detected WebAssembly files'],
        ['Runtime', 'Runtime requirements not specified.'],
      ]);
      expect(text(view.root)).toContain(WASM_HINT);
      copyFor(view.root, 'Made by').click(); await settle();
      expect(text(copyFor(view.root, 'Made by'))).toBe('Copied');
      copyFor(view.root, 'Share link').click(); await settle();
      expect(text(copyFor(view.root, 'Share link'))).toBe('Copied');
      expect(text(copyFor(view.root, 'Made by'))).toBe('Copy');
      expect(writes).toEqual([ANA, discoveryAddress(app)]);
      expect(host.writes().length).toBe(0);
    });
  });

  it('hides the Share link row when the coordinates disagree', async () => {
    await withClipboard({ writeText: async () => {} }, async (view) => {
      await click(view.root, 'Technical details');
      expect(facts(view.root).map(([label]) => label)).toEqual(['Made by', 'Version', 'WebAssembly', 'Runtime']);
    }, card('drift', 'Drift app', ANA, { version_id: hash, uri: 'peerd://other/hash' }));
  });

  for (const clipboard of [undefined, { writeText: async () => { throw new Error('permission denied raw error'); } }]) {
    it('reports unavailable or rejected clipboard access without claiming success', async () => {
      await withClipboard(clipboard, async (view) => {
        await click(view.root, 'Technical details');
        copyFor(view.root, 'Share link').click(); await settle();
        expect(text(el(view.root, '.disc-section [role="status"]'))).toBe('Could not copy. Select the text and copy it yourself.');
        expect(text(view.root).includes('Copied')).toBe(false);
        expect(text(view.root).includes('permission denied raw error')).toBe(false);
        expect(copyFor(view.root, 'Share link').disabled).toBe(false);
      });
    });
  }

  it('never labels a refreshed version as copied when an older write completes', async () => {
    const release = deferred();
    /** @type {string[]} */ const writes = [];
    const clipboard = { writeText: async (/** @type {string} */ value) => { writes.push(value); await release.promise; } };
    await withClipboard(clipboard, async (view, host) => {
      try {
        await click(view.root, 'Technical details');
        copyFor(view.root, 'Share link').click(); await settle();
        expect(copyFor(view.root, 'Made by').disabled).toBe(true);
        const next = 'b'.repeat(64);
        const newer = { ...app, seq: 2, version_id: next, uri: `peerd://${ANA}/${next}` };
        host.state.heard = [newer];
        window.dispatchEvent(new Event('focus'));
        await settle();
        expect(facts(view.root).find(([label]) => label === 'Version')?.[1]).toBe(next);
        release.resolve(undefined); await settle();
        expect(text(copyFor(view.root, 'Share link'))).toBe('Copy');
        copyFor(view.root, 'Share link').click(); await settle();
        expect(writes).toEqual([discoveryAddress(app), discoveryAddress(newer)]);
      } finally { release.resolve(undefined); }
    });
  });
});

describe('home.discover share dialog', () => {
  const hash = 'a'.repeat(64);
  const app = card('share', 'Expense splitter', ANA, { version_id: hash, uri: `peerd://${ANA}/${hash}` });
  /**
   * @param {unknown} clipboard
   * @param {(view: ReturnType<typeof mount>, host: ReturnType<typeof fakeHost>) => Promise<void>} run
   * @param {Partial<HostState>} [initial]
   */
  const withShare = async (clipboard, run, initial = {}) => {
    const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard });
    const host = fakeHost({ heard: [app], ...initial });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, initial.heard?.[0]?.dwapp_id ?? 'share');
      await run(view, host);
    } finally {
      view.close();
      if (original) Object.defineProperty(navigator, 'clipboard', original);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  };
  /** @param {ParentNode} root @returns {HTMLDialogElement|null} */
  const dialog = (root) => root.querySelector('dialog.disc-share-dialog');
  /** Escape, as the browser reports it to a modal dialog. @param {ParentNode} root */
  const escape = async (root) => { dialog(root)?.dispatchEvent(new Event('cancel', { cancelable: true })); await settle(); };

  it('Share opens a dialog with the app and its link; Copy link copies it and says so; Escape returns focus to Share; nothing is sent', async () => {
    /** @type {string[]} */ const writes = [];
    await withShare({ writeText: async (/** @type {string} */ value) => { writes.push(value); } }, async (view, host) => {
      expect(text(el(view.root, '[data-share-open]')).trim()).toBe('Share');
      expect(dialog(view.root)).toBe(null);
      await press(view.root, 'Share');
      const box = /** @type {HTMLDialogElement} */ (el(view.root, 'dialog.disc-share-dialog'));
      // A modal dialog: the page behind it is inert, and Tab stays inside.
      expect([box.open, box.matches(':modal')]).toEqual([true, true]);
      expect(text(el(view.root, `#${box.getAttribute('aria-labelledby')}`))).toBe('Share link');
      // The app row: the mark, the name and the byline.
      const row = el(box, '.disc-share-app');
      expect([text(el(row, '.app-mark')), text(el(row, 'strong')), text(el(row, 'p'))]).toEqual(['E', 'Expense splitter', `Original by ${shortKey(ANA)}`]);
      const input = /** @type {HTMLInputElement} */ (el(box, 'input'));
      expect([input.getAttribute('aria-label'), input.value, input.readOnly]).toEqual(['Share link', discoveryAddress(app), true]);
      expect(text(box)).toContain('Send this link to a friend. They open it in Peerd with the peer network on, and can look at the app before they install it.');
      expect(text(box)).toContain('The link points to this exact version. If its maker updates the app later, your friend gets the version you shared.');
      expect(text(box).includes('tour')).toBe(false);
      // Focus moves into the dialog, onto its one action, in the footer.
      const copy = el(box, '.pd-dialog-foot button.primary');
      expect([text(copy), document.activeElement]).toEqual(['Copy link', copy]);
      const status = el(box, '[role="status"]');
      expect(text(status)).toBe('');
      await click(box, 'Copy link');
      expect(writes).toEqual([discoveryAddress(app)]);
      expect(el(box, '[role="status"]')).toBe(status);
      expect(text(status)).toBe('Link copied.');
      // A click on the link selects all of it, so copying it by hand is one step.
      // why the event itself: a script focus brings back the old selection after it.
      input.dispatchEvent(new FocusEvent('focus'));
      expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length]);
      await escape(view.root);
      expect(dialog(view.root)).toBe(null);
      expect(document.activeElement).toBe(el(view.root, '[data-share-open]'));
      expect(host.writes().length).toBe(0);
    });
  });

  it('Close and a click outside close the dialog and return focus to Share; a click inside keeps it', async () => {
    await withShare({ writeText: async () => {} }, async (view) => {
      await press(view.root, 'Share');
      el(view.root, 'dialog.disc-share-dialog button[aria-label="Close"]').click(); await settle();
      expect(dialog(view.root)).toBe(null);
      expect(document.activeElement).toBe(el(view.root, '[data-share-open]'));
      await press(view.root, 'Share');
      el(view.root, 'dialog.disc-share-dialog p').click(); await settle();
      expect(dialog(view.root)).toBeTruthy();
      // A press and a release outside the box are a click on the backdrop.
      const box = el(view.root, 'dialog.disc-share-dialog');
      for (const type of ['mousedown', 'click']) box.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: -5, clientY: -5 }));
      await settle();
      expect(dialog(view.root)).toBe(null);
      expect(document.activeElement).toBe(el(view.root, '[data-share-open]'));
    });
  });

  it('a saved maker is named, and an app with no share link has no Share', async () => {
    await withShare({ writeText: async () => {} }, async (view) => {
      await press(view.root, 'Share');
      expect(text(el(view.root, 'dialog.disc-share-dialog'))).toContain('If Ana updates the app later, your friend gets the version you shared.');
      expect(text(el(view.root, '.disc-share-app p'))).toBe('Original by Ana');
    }, { contacts: [{ did: ANA, name: 'Ana', saved: true }] });
    await withShare({ writeText: async () => {} }, async (view) => {
      expect(view.root.querySelector('[data-share-open]')).toBe(null);
    }, { heard: [card('drift', 'Drift app', ANA, { version_id: hash, uri: 'peerd://other/hash' })] });
  });

  it('a share dialog whose link goes away closes, and stays closed when the link comes back', async () => {
    await withShare({ writeText: async () => {} }, async (view, host) => {
      await press(view.root, 'Share');
      expect(dialog(view.root)).toBeTruthy();
      // Peers now send a card whose coordinates disagree, so it has no share link.
      host.state.heard = [{ ...app, uri: 'peerd://other/hash' }];
      await focusPoll();
      expect(dialog(view.root)).toBe(null);
      expect(view.root.querySelector('[data-share-open]')).toBe(null);
      host.state.heard = [app];
      await focusPoll();
      expect(view.root.querySelector('[data-share-open]')).toBeTruthy();
      expect(dialog(view.root)).toBe(null);
      expect(host.writes().length).toBe(0);
    });
  });

  for (const clipboard of [undefined, { writeText: async () => { throw new Error('permission denied raw error'); } }]) {
    it('a failed copy says what to do in the dialog and never claims a copy', async () => {
      await withShare(clipboard, async (view) => {
        await press(view.root, 'Share');
        await click(view.root, 'Copy link');
        const box = el(view.root, 'dialog.disc-share-dialog');
        expect(text(el(box, '[role="status"]'))).toBe('Peerd could not copy the link. Select it and copy it yourself.');
        expect(text(view.root).includes('Link copied.')).toBe(false);
        expect(text(view.root).includes('permission denied raw error')).toBe(false);
        expect(button(box, 'Copy link')?.disabled).toBe(false);
        // The note under Technical details is for its own Copy buttons.
        await escape(view.root);
        await click(view.root, 'Technical details');
        expect(text(view.root).includes('Could not copy.')).toBe(false);
      });
    });
  }

  it('never says Link copied for a newer version when an older copy completes', async () => {
    const release = deferred();
    /** @type {string[]} */ const writes = [];
    const clipboard = { writeText: async (/** @type {string} */ value) => { writes.push(value); await release.promise; } };
    await withShare(clipboard, async (view, host) => {
      try {
        await press(view.root, 'Share');
        await click(view.root, 'Copy link');
        expect(button(view.root, 'Copy link')?.disabled).toBe(true);
        const next = 'b'.repeat(64);
        const newer = { ...app, seq: 2, version_id: next, uri: `peerd://${ANA}/${next}` };
        host.state.heard = [newer];
        await focusPoll();
        expect(/** @type {HTMLInputElement} */ (el(view.root, 'dialog.disc-share-dialog input')).value).toBe(discoveryAddress(newer));
        release.resolve(undefined); await settle();
        expect(text(el(view.root, 'dialog.disc-share-dialog [role="status"]'))).toBe('');
        await click(view.root, 'Copy link');
        expect(writes).toEqual([discoveryAddress(app), discoveryAddress(newer)]);
        expect(text(el(view.root, 'dialog.disc-share-dialog [role="status"]'))).toBe('Link copied.');
      } finally { release.resolve(undefined); }
    });
  });

  it('the share-link page shares the link it checked', async () => {
    const address = formatDwappUri({ did: ANA, hash: 'c'.repeat(64) });
    const target = immutableAppRoot(address);
    const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    /** @type {string[]} */ const writes = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (/** @type {string} */ value) => { writes.push(value); } } });
    const host = fakeHost({ contacts: [{ did: ANA, name: 'Ana', saved: true }] }, {
      'dweb/base/inspect-address': () => ({ ok: true, summary: { ...target, name: 'Linked app', decodedBytes: 3, fileCount: 1, entryFile: 'index.html', containsWasm: false } }),
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      await click(view.root, 'Open a shared link');
      enterLink(view.root, address);
      await click(view.root, 'Check link');
      await press(view.root, 'Share');
      const box = el(view.root, 'dialog.disc-share-dialog');
      // No heard card says if it is an original or a version, so the byline says only who made it.
      expect([text(el(box, 'h2')), text(el(box, '.disc-share-app'))]).toEqual(['Share link', 'LLinked appBy Ana']);
      expect(/** @type {HTMLInputElement} */ (el(box, 'input')).value).toBe(address);
      await click(box, 'Copy link');
      expect(writes).toEqual([address]);
      expect(host.writes().map(call => call.type)).toEqual(['dweb/base/inspect-address']);
    } finally {
      view.close();
      if (original) Object.defineProperty(navigator, 'clipboard', original);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });
});

describe('home.discover share link', () => {
  const address = formatDwappUri({ did: ANA, hash: 'a'.repeat(64) });
  const target = immutableAppRoot(address);
  const summary = { ...target, name: 'Signed app', decodedBytes: 3, fileCount: 1, entryFile: 'index.html', containsWasm: false };
  const peerApp = card('peer', 'Peer app', BOB);

  it('rejects file paths, drops a late inspection, rejects a mismatched summary, and keeps inspect, install and open separate', async () => {
    const late = deferred();
    /** @type {unknown[]} */ const inspections = [late.promise, { ok: true, summary: { ...summary, publisher: BOB } }];
    const host = fakeHost({ heard: [peerApp] }, {
      'dweb/base/inspect-address': () => inspections.length ? inspections.shift() : { ok: true, summary },
      'dweb/base/install-address': () => {
        host.state.library = [{ id: 'app-test', dweb: { uri: target.uri, hash: target.hash, publisher: target.publisher } }];
        return { ok: true, app: { id: 'app-test' } };
      },
      'apps/open': () => ({ ok: true }),
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      await click(view.root, 'Open a shared link');
      expect(document.activeElement).toBe(view.root.querySelector('.disc-start-form input'));
      enterLink(view.root, `${address}/index.html`);
      await click(view.root, 'Check link');
      expect(text(el(view.root, '.disc-start-row [role="alert"]'))).toBe('This link points to one file inside an app. Paste the link to the whole app.');
      // The parser's own words ("Invalid dwapp URI") never reach the row.
      enterLink(view.root, 'hello');
      await click(view.root, 'Check link');
      expect(text(el(view.root, '.disc-start-row [role="alert"]'))).toBe('This is not a share link. Paste the whole link you were sent.');
      expect(host.count('dweb/base/inspect-address')).toBe(0);

      enterLink(view.root, address);
      await click(view.root, 'Check link');
      enterLink(view.root, formatDwappUri({ did: ANA, hash: 'b'.repeat(64) }));
      late.resolve({ ok: true, summary }); await settle();
      expect(view.root.querySelector('.disc-back')).toBe(null);
      expect(host.count('dweb/base/inspect-address')).toBe(1);

      enterLink(view.root, address);
      await click(view.root, 'Check link');
      expect(text(el(view.root, '.disc-start-row [role="alert"]'))).toBe('Peerd could not check this app. The link may be wrong, or the people who have it may be offline. Check the link, then try again.');
      expect(view.root.querySelector('.disc-back')).toBe(null);

      await click(view.root, 'Check link');
      expect(document.activeElement).toBe(view.root.querySelector('.disc-back'));
      expect(text(el(view.root, '.disc-app-title'))).toBe('Signed app');
      expect(host.count('dweb/base/install-address')).toBe(0);
      await click(view.root, 'Technical details');
      const details = text(el(view.root, 'dl.disc-facts'));
      for (const part of [target.publisher, target.hash, '3 bytes']) expect(details).toContain(part);

      await click(view.root, 'Add to Library');
      expect(host.count('dweb/base/install-address')).toBe(1);
      expect(sessionStorage.getItem(KEY)).toBe(null);
      expect(host.count('apps/open')).toBe(0);
      await click(view.root, 'Open');
      expect(host.writes().at(-1)).toEqual({ type: 'apps/open', appId: 'app-test' });

      await click(view.root, 'Discover');
      expect(view.root.querySelector('.disc-start-form')).toBe(null);
      await click(view.root, 'Open a shared link');
      enterLink(view.root, address);
      await click(view.root, 'Check link');
      expect(button(view.root, 'Add to Library')).toBe(undefined);
      expect(button(panel(view.root), 'Open')?.disabled).toBe(false);
      expect(host.count('dweb/base/install-address')).toBe(1);
    } finally { late.resolve({ ok: false }); view.close(); sessionStorage.removeItem(KEY); }
  });

  it('a link this browser cannot run says so in plain words; the host text reaches only Technical details', async () => {
    /** @type {unknown[]} */ const inspections = [
      { ok: false, code: 'app-runtime-unsupported', error: 'Unsupported App runtime target: wasi.' },
      { ok: true, summary },
    ];
    const host = fakeHost({ heard: [peerApp] }, {
      'dweb/base/inspect-address': () => inspections.shift(),
      'dweb/base/install-address': () => ({ ok: false, code: 'app-runtime-mismatch', error: 'App runtime requirements do not match the signed version.' }),
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      await click(view.root, 'Open a shared link');
      enterLink(view.root, address);
      await click(view.root, 'Check link');
      expect(text(el(view.root, '.disc-start-row [role="alert"]'))).toBe('Peerd could not check this app. This browser cannot run it.');
      expect(text(view.root).includes('Unsupported App runtime target')).toBe(false);
      await click(view.root, 'Check link');
      await click(view.root, 'Add to Library');
      expect(text(el(view.root, '.disc-panel [role="alert"]'))).toBe('Peerd could not install Signed app.');
      expect(text(el(view.root, '.disc-panel .disc-hint'))).toBe('This browser cannot run it. Technical details says why.');
      expect(text(panel(view.root)).includes('do not match')).toBe(false);
      await click(view.root, 'Technical details');
      expect(facts(view.root).find(([label]) => label === 'Runtime')?.[1]).toBe('App runtime requirements do not match the signed version.');
    } finally { view.close(); sessionStorage.removeItem(KEY); }
  });

  it('an install that cannot keep its receipt sends nothing and says to reload', async () => {
    const host = fakeHost({ heard: [peerApp] }, { 'dweb/base/inspect-address': () => ({ ok: true, summary }) });
    const view = mount({ send: host.send });
    const original = Storage.prototype.setItem;
    try {
      await settle();
      await click(view.root, 'Open a shared link');
      enterLink(view.root, address);
      await click(view.root, 'Check link');
      Storage.prototype.setItem = () => { throw new Error('quota exceeded'); };
      await click(view.root, 'Add to Library');
      Storage.prototype.setItem = original;
      expect(text(el(view.root, '.disc-panel [role="alert"]'))).toBe('Peerd could not install Signed app.');
      expect(text(el(view.root, '.disc-panel .disc-hint'))).toBe('Reload the page, then try again.');
      expect(host.writes().map(call => call.type)).toEqual(['dweb/base/inspect-address']);
    } finally { Storage.prototype.setItem = original; view.close(); sessionStorage.removeItem(KEY); }
  });

  for (const receipt of [null, { outcomeKnown: false }, { performed: true },
    { outcomeKind: 'effect-completed' }, { outcomeKind: 'host-lost' }, { outcomeKind: 'transport-lost' }]) {
    it(`an uncertain install (${JSON.stringify(receipt)}) survives a remount; only the exact receipt unlocks it`, async () => {
      /** @type {(string|null)[]} */ const keptBeforeSend = [];
      let exact = false;
      const host = fakeHost({ heard: [peerApp] }, {
        'dweb/base/inspect-address': () => ({ ok: true, summary }),
        'dweb/base/install-address': () => {
          keptBeforeSend.push(sessionStorage.getItem(KEY));
          if (receipt === null) throw new Error('renderer deadline');
          return { ok: false, ...receipt };
        },
        'apps/list': () => ({ ok: true, apps: [{ id: 'app-receipt', dweb: {
          uri: exact ? target.uri : 'other', hash: target.hash, publisher: target.publisher,
        } }] }),
        'apps/open': () => ({ ok: true }),
      });
      const effects = createEffects();
      let view = mount({ send: host.send, effects });
      try {
        await settle();
        await click(view.root, 'Open a shared link');
        enterLink(view.root, address);
        await click(view.root, 'Check link');
        await click(view.root, 'Add to Library');
        expect(keptBeforeSend).toEqual([address]);
        expect(text(panel(view.root))).toContain(UNKNOWN_INSTALL);
        expect(button(view.root, 'Add to Library')).toBe(undefined);
        view.close();
        view = mount({ send: host.send, effects }, { keepReceipt: true });
        await settle();
        expect(view.root.querySelector('.disc-back')).toBeTruthy();
        expect(text(el(view.root, '.disc-app-title'))).toBe('Unnamed app');
        expect(text(panel(view.root))).toContain(UNKNOWN_INSTALL);
        expect(button(view.root, 'Add to Library')).toBe(undefined);
        await click(view.root, 'Check again');
        expect(text(panel(view.root))).toContain('Peerd still cannot tell if the install finished.');
        expect(sessionStorage.getItem(KEY)).toBe(address);
        await click(view.root, 'Discover');
        expect(/** @type {HTMLInputElement} */ (el(view.root, '.disc-start-form input')).disabled).toBe(true);
        await click(view.root, 'Check link');
        exact = true;
        await click(view.root, 'Check again');
        expect(sessionStorage.getItem(KEY)).toBe(null);
        expect(button(panel(view.root), 'Open')?.disabled).toBe(false);
        // Check again confirms the install the user started, so the line says so and names it.
        expect(text(el(view.root, '.disc-panel .disc-installed')))
          .toBe('Added. Unnamed app is now in your Library.');
        expect(host.count('dweb/base/install-address')).toBe(1);
      } finally { view.close(); sessionStorage.removeItem(KEY); }
    });
  }

  it('a slow link check never replaces a page the user opened meanwhile; Check link runs it again', async () => {
    const slow = deferred();
    let hold = true;
    const host = fakeHost({ heard: [peerApp] }, {
      'dweb/base/inspect-address': () => hold ? slow.promise : { ok: true, summary },
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      await click(view.root, 'Open a shared link');
      enterLink(view.root, address);
      await click(view.root, 'Check link');
      await openTile(view.root, 'peer');
      hold = false;
      slow.resolve({ ok: true, summary }); await settle();
      expect(text(el(view.root, '.disc-app-title'))).toBe('Peer app');
      await click(view.root, 'Discover');
      expect(/** @type {HTMLInputElement} */ (el(view.root, '.disc-start-form input')).value).toBe(address);
      await click(view.root, 'Check link');
      expect(text(el(view.root, '.disc-app-title'))).toBe('Signed app');
      expect(host.count('dweb/base/inspect-address')).toBe(2);
      expect(host.count('dweb/base/install-address')).toBe(0);
    } finally { slow.resolve({ ok: false }); view.close(); }
  });

  it('a failed share-link install keeps the preview; Try again sends the install again, never a new check', async () => {
    /** @type {unknown[]} */ const replies = [{ ok: false, error: 'raw host install text' }, { ok: true, app: { id: 'app-link' } }];
    const host = fakeHost({ heard: [peerApp] }, {
      'dweb/base/inspect-address': () => ({ ok: true, summary }),
      'dweb/base/install-address': () => {
        const res = /** @type {any} */ (replies.shift());
        if (res?.ok) host.state.library = [{ id: res.app.id, dweb: { uri: target.uri, hash: target.hash, publisher: target.publisher } }];
        return res;
      },
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      await click(view.root, 'Open a shared link');
      enterLink(view.root, address);
      await click(view.root, 'Check link');
      await click(view.root, 'Add to Library');
      expect(text(el(view.root, '.disc-panel [role="alert"]'))).toBe('Peerd could not install Signed app.');
      expect(text(el(view.root, '.disc-panel .disc-hint'))).toBe('The person who shares it may have gone offline. Try again in a moment.');
      expect(text(view.root).includes('raw host install text')).toBe(false);
      expect(text(el(view.root, '.disc-app-title'))).toBe('Signed app');
      expect(sessionStorage.getItem(KEY)).toBe(null);
      await click(view.root, 'Try again');
      expect(host.count('dweb/base/install-address')).toBe(2);
      expect(host.count('dweb/base/inspect-address')).toBe(1);
      expect(button(panel(view.root), 'Open')?.disabled).toBe(false);
    } finally { view.close(); sessionStorage.removeItem(KEY); }
  });

  it('a share-link install moves focus to the installed line, never to Open, and offers Show in Library', async () => {
    const host = fakeHost({ heard: [peerApp] }, {
      'dweb/base/inspect-address': () => ({ ok: true, summary }),
      'dweb/base/install-address': () => {
        host.state.library = [{ id: 'app-link', dweb: { uri: target.uri, hash: target.hash, publisher: target.publisher } }];
        return { ok: true, app: { id: 'app-link' } };
      },
    });
    let library = 0;
    const view = mount({ send: host.send, onLibrary: () => { library++; } });
    try {
      await settle();
      await click(view.root, 'Open a shared link');
      enterLink(view.root, address);
      await click(view.root, 'Check link');
      // The page opens after peerd checked every file, so What to know says so.
      expect(text(el(view.root, '.disc-safety-text'))).toBe(`Made by ${shortKey(ANA)}. Peerd checked that this is exactly the app its maker shared. Nobody reviewed it for safety.`);
      expect(text(el(view.root, '.disc-panel-cta .disc-footnote'))).toBe('1 KB. People can get a copy from you after you add this app.');
      await press(view.root, 'Add to Library');
      expect(document.activeElement).toBe(view.root.querySelector('.disc-panel .disc-installed'));
      expect(text(el(view.root, '.disc-panel .disc-installed')))
        .toBe('Added. Signed app is now in your Library.');
      expect(text(el(view.root, '.disc-app-size'))).toBe('In your Library');
      expect([...el(view.root, '.disc-panel-actions').querySelectorAll('button')].map(node => text(node).trim())).toEqual(['Open', 'Show in Library']);
      // Open runs the app in its own tab, so it carries that icon, as on the app page.
      expect(button(panel(view.root), 'Open')?.querySelector('svg use')?.getAttribute('href')).toBe('#ic-ext');
      await click(view.root, 'Show in Library');
      expect(library).toBe(1);
      expect(host.count('apps/open')).toBe(0);
      // A new check of the same link says where the app is, not that this check installed it.
      host.state.library = [{ id: 'app-link', dweb: { uri: target.uri, hash: target.hash, publisher: target.publisher } }];
      await click(view.root, 'Discover');
      await click(view.root, 'Open a shared link');
      await click(view.root, 'Check link');
      expect(text(el(view.root, '.disc-panel .disc-installed'))).toBe('In your Library');
      expect(host.count('dweb/base/install-address')).toBe(1);
    } finally { view.close(); sessionStorage.removeItem(KEY); }
  });

  it('a link from a maker the user blocked says so and how to undo it: before a check, when the host refuses one, and on an install', async () => {
    const BLOCKED_LINK = 'You blocked the maker of this app. To look at it, unblock them in Contacts.';
    /** @type {unknown[]} */ const inspections = [{ ok: false, error: 'publisher-user-blocked' }, { ok: true, summary }];
    const host = fakeHost({ blocked: [ANA] }, {
      'dweb/base/inspect-address': () => inspections.shift(),
      'dweb/base/install-address': () => ({ ok: false, error: 'publisher-user-blocked' }),
    });
    const view = mount({ send: host.send });
    const shareError = () => text(el(view.root, '.disc-start-row.is-open [role="alert"]'));
    try {
      await settle();
      await click(view.root, 'Open a shared link');
      enterLink(view.root, address);
      await click(view.root, 'Check link');
      // peerd knows the block, so it sends no check: the host would refuse their files.
      expect(shareError()).toBe(BLOCKED_LINK);
      expect(host.count('dweb/base/inspect-address')).toBe(0);
      // Blocked in another tab before this view read the list: the host refuses the check.
      host.state.blocked = [];
      await focusPoll();
      await click(view.root, 'Check link');
      expect(shareError()).toBe(BLOCKED_LINK);
      // Blocked after the check: the install fails, and says why.
      await click(view.root, 'Check link');
      await click(view.root, 'Add to Library');
      expect(text(el(view.root, '.disc-panel [role="alert"]'))).toBe('Peerd could not install Signed app.');
      expect(text(el(view.root, '.disc-panel .disc-hint'))).toBe('You blocked the maker of this app. To install it, unblock them in Contacts.');
      expect(button(panel(view.root), 'Try again')).toBe(undefined);
      expect(host.writes().map(call => call.type)).toEqual(['dweb/base/inspect-address', 'dweb/base/inspect-address', 'dweb/base/install-address']);
    } finally { view.close(); sessionStorage.removeItem(KEY); }
  });

  it('a failed Open on the share-link page says what the app page says', async () => {
    /** @type {unknown[]} */ const opens = [{ ok: false, outcomeKnown: true }, { ok: false, outcomeKnown: false }];
    const host = fakeHost({ heard: [peerApp] }, {
      'dweb/base/inspect-address': () => ({ ok: true, summary }),
      'dweb/base/install-address': () => {
        host.state.library = [{ id: 'app-link', dweb: { uri: target.uri, hash: target.hash, publisher: target.publisher } }];
        return { ok: true, app: { id: 'app-link' } };
      },
      'apps/open': () => { if (opens.length) return opens.shift(); throw new Error('renderer deadline'); },
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      await click(view.root, 'Open a shared link');
      enterLink(view.root, address);
      await click(view.root, 'Check link');
      await click(view.root, 'Add to Library');
      await click(view.root, 'Open');
      expect(text(el(view.root, '.disc-panel [role="alert"]'))).toBe(OPEN_FAILED);
      expect(el(view.root, '.disc-panel [role="alert"]').classList.contains('error')).toBe(true);
      // An admitted failure or a lost reply can leave the App open.
      for (const expectedCount of [2, 3]) {
        await click(view.root, 'Open');
        expect(text(panel(view.root))).toContain('Peerd is not sure the app opened. Check your tabs.');
        expect(panel(view.root).querySelector('.error')).toBe(null);
        expect([...panel(view.root).querySelectorAll('[role="status"]')].some(node => text(node) === 'Peerd is not sure the app opened. Check your tabs.')).toBe(true);
        expect(host.count('apps/open')).toBe(expectedCount);
      }
    } finally { view.close(); sessionStorage.removeItem(KEY); }
  });

  for (const outcome of /** @type {const} */ (['installed', 'failed'])) {
    it(`a share-link install keeps going across a remount, and the next view shows it ${outcome}`, async () => {
      const install = deferred();
      const host = fakeHost({ heard: [peerApp] }, {
        'dweb/base/inspect-address': () => ({ ok: true, summary }),
        'dweb/base/install-address': async () => {
          const res = await install.promise;
          if (/** @type {any} */ (res)?.ok) {
            host.state.library = [{ id: /** @type {any} */ (res).app.id, dweb: { uri: target.uri, hash: target.hash, publisher: target.publisher } }];
          }
          return res;
        },
        'apps/open': () => ({ ok: true }),
      });
      const effects = createEffects();
      let view = mount({ send: host.send, effects });
      try {
        await settle();
        await click(view.root, 'Open a shared link');
        enterLink(view.root, address);
        await click(view.root, 'Check link');
        await click(view.root, 'Add to Library');
        expect(text(el(view.root, '.disc-panel > [role="status"]:not(.disc-installed)'))).toBe(KEEPS_GOING);
        view.close();
        view = mount({ send: host.send, effects }, { keepReceipt: true });
        await settle();
        expect(text(el(view.root, '.disc-panel > [role="status"]:not(.disc-installed)'))).toBe(KEEPS_GOING);
        expect(panel(view.root).querySelector('button')).toBe(null);
        install.resolve(outcome === 'installed' ? { ok: true, app: { id: 'app-link' } } : { ok: false, error: 'raw host install text' });
        await settle();
        expect(sessionStorage.getItem(KEY)).toBe(null);
        expect(text(view.root).includes(UNKNOWN_INSTALL)).toBe(false);
        if (outcome === 'installed') {
          expect(text(panel(view.root))).toContain('Added. Unnamed app is now in your Library.');
          await click(view.root, 'Open');
          expect(host.writes().at(-1)).toEqual({ type: 'apps/open', appId: 'app-link' });
        } else {
          expect(text(el(view.root, '.disc-panel [role="alert"]'))).toBe('Peerd could not install Unnamed app.');
          await click(view.root, 'Try again');
          expect(host.count('dweb/base/install-address')).toBe(2);
          await click(view.root, 'Discover');
          await click(view.root, 'Open a shared link');
          expect(/** @type {HTMLInputElement} */ (el(view.root, '.disc-start-form input')).disabled).toBe(false);
        }
        expect(host.count('dweb/base/inspect-address')).toBe(1);
      } finally { install.resolve({ ok: false }); view.close(); sessionStorage.removeItem(KEY); }
    });
  }

  it('Back during a share-link install says it keeps going; only an unknown outcome says it could not confirm', async () => {
    const install = deferred();
    const host = fakeHost({ heard: [peerApp] }, {
      'dweb/base/inspect-address': () => ({ ok: true, summary }),
      'dweb/base/install-address': () => install.promise,
    });
    const view = mount({ send: host.send });
    const status = () => text(el(view.root, '.disc-start-row.is-open [role="status"]'));
    try {
      await settle();
      await click(view.root, 'Open a shared link');
      enterLink(view.root, address);
      await click(view.root, 'Check link');
      await click(view.root, 'Add to Library');
      await click(view.root, 'Discover');
      expect(status()).toBe(KEEPS_GOING);
      install.resolve({ ok: false, outcomeKnown: false }); await settle();
      expect(status()).toBe(RECEIPT_HELD);
      // The row explains the held receipt, so it cannot be closed.
      expect(button(view.root, 'Cancel')).toBe(undefined);
      expect(host.count('dweb/base/install-address')).toBe(1);
    } finally { install.resolve({ ok: false }); view.close(); sessionStorage.removeItem(KEY); }
  });

  // dweb/base/install has no uri dedupe, so a second install would add a second copy.
  for (const outcome of /** @type {const} */ (['installed', 'unknown'])) {
    it(`a share-link install holds the heard page of the same app, which never sends a second install (${outcome})`, async () => {
      const same = card('same', 'Same app', ANA, { version_id: target.hash });
      const record = { id: 'app-link', dweb: { uri: target.uri, hash: target.hash, publisher: target.publisher } };
      const install = deferred();
      // A Library read that starts before the commit answers with the Library as it was.
      const early = deferred();
      let hold = false;
      const host = fakeHost({ heard: [same] }, {
        'dweb/base/inspect-address': () => ({ ok: true, summary }),
        'dweb/base/install-address': () => install.promise,
        'apps/list': () => hold ? early.promise : { ok: true, apps: host.state.library },
      });
      const view = mount({ send: host.send });
      const earlyRead = async () => { hold = true; await focusPoll(); hold = false; host.state.library = [record]; };
      try {
        await settle();
        await openTile(view.root, 'same');
        // The heard page as drawn before the share-link install.
        const stale = /** @type {HTMLButtonElement} */ (button(view.root, 'Add to Library'));
        expect(stale.disabled).toBe(false);
        await click(view.root, 'Discover');
        await click(view.root, 'Open a shared link');
        enterLink(view.root, address);
        await click(view.root, 'Check link');
        await click(view.root, 'Add to Library');
        await click(view.root, 'Discover');
        expect(tileAction(view.root, 'same')).toBe('Adding…');
        await openTile(view.root, 'same');
        expect(text(el(view.root, '.disc-panel > [role="status"]:not(.disc-installed)'))).toBe(KEEPS_GOING);
        expect(panel(view.root).querySelector('button')).toBe(null);
        stale.click(); await settle();
        expect(host.writes().map(call => call.type)).toEqual(['dweb/base/inspect-address', 'dweb/base/install-address']);
        if (outcome === 'installed') {
          await earlyRead();
          install.resolve({ ok: true, app: { id: 'app-link' } }); await settle();
        } else {
          install.resolve({ ok: false, outcomeKnown: false }); await settle();
          expect(text(el(view.root, '.disc-panel > [role="status"]:not(.disc-installed)'))).toBe(UNKNOWN_INSTALL);
          await click(view.root, 'Check again');
          expect(text(el(view.root, '.disc-panel > [role="status"]:not(.disc-installed)'))).toBe(UNKNOWN_INSTALL);
          expect(button(view.root, 'Add to Library')).toBe(undefined);
          // The share-link Check again finds the exact receipt.
          await earlyRead();
          await click(view.root, 'Discover');
          await click(view.root, 'Check link');
          await click(view.root, 'Check again');
          await click(view.root, 'Discover');
          await openTile(view.root, 'same');
        }
        // The early read has not landed, and the heard page shows the app at once.
        expect(text(el(view.root, '.disc-panel .disc-installed')))
          .toBe('In your Library');
        expect(button(panel(view.root), 'Open')?.disabled).toBe(false);
        stale.click(); await settle();
        // It lands with the Library as it was. A fresh read follows it, so
        // the tile stays Open when the link is cleared.
        early.resolve({ ok: true, apps: [] }); await settle();
        await click(view.root, 'Discover');
        // Back from a link page with no receipt left closes the share row.
        if (outcome === 'unknown') await click(view.root, 'Open a shared link');
        enterLink(view.root, '');
        expect(tileAction(view.root, 'same')).toBe('Open');
        expect(host.count('dweb/base/install')).toBe(0);
        expect(host.count('dweb/base/install-address')).toBe(1);
      } finally { install.resolve({ ok: false }); early.resolve({ ok: false }); view.close(); sessionStorage.removeItem(KEY); }
    });
  }

  // The mirror: dweb/base/install-address does not see a heard install or
  // update that runs or stays unconfirmed, so a second install would add a
  // second copy. Once it settles, the page says what its app page says.
  for (const effect of /** @type {const} */ (['an install', 'an unknown install', 'an update', 'an unknown update'])) {
    it(`${effect} from the heard page holds the share-link page of that version, which never sends a second install`, async () => {
      const update = effect.endsWith('update');
      const unknown = effect.includes('unknown');
      const same = card('same', 'Same app', ANA, { version_id: target.hash, seq: 2 });
      const type = update ? 'dweb/base/update-app' : 'dweb/base/install';
      const appId = update ? 'local-same' : 'app-same';
      const reply = deferred();
      // A Library read that starts after the effect settles, held so the page shows the receipt alone.
      const read = deferred();
      let hold = false;
      const host = fakeHost({
        heard: [same], library: update ? [local(appId, same, { uri: 'peerd://older', version_id: 'same-v1', seq: 1 })] : [],
      }, {
        'dweb/base/inspect-address': () => ({ ok: true, summary }), [type]: () => reply.promise,
        'apps/list': () => hold ? read.promise : { ok: true, apps: host.state.library },
        'apps/open': () => ({ ok: true }),
      });
      const view = mount({ send: host.send });
      const IN_LIBRARY = 'In your Library';
      const installed = () => text(el(view.root, '.disc-panel .disc-installed'));
      try {
        await settle();
        await click(view.root, 'Open a shared link');
        enterLink(view.root, address);
        await click(view.root, 'Check link');
        // The share-link page as drawn before the heard effect.
        const stale = /** @type {HTMLButtonElement} */ (button(view.root, 'Add to Library'));
        expect(stale.disabled).toBe(false);
        await click(view.root, 'Discover');
        await openTile(view.root, 'same');
        await click(view.root, update ? 'Update' : 'Add to Library');
        if (unknown) { reply.resolve({ ok: false, outcomeKnown: false }); await settle(); }
        await click(view.root, 'Discover');
        await click(view.root, 'Open a shared link');
        await click(view.root, 'Check link');
        const message = unknown ? `Peerd is not sure the ${update ? 'update' : 'install'} finished. It may still finish by itself.`
          : update ? 'You can leave this page. The update keeps going.' : KEEPS_GOING;
        expect(text(el(view.root, '.disc-panel > [role="status"]:not(.disc-installed)'))).toBe(message);
        expect(button(view.root, 'Add to Library')).toBe(undefined);
        stale.click(); await settle();
        if (unknown) {
          // Check again reads the Library again. It does not hold this version yet.
          const reads = host.count('apps/list');
          await click(view.root, 'Check again');
          expect(host.count('apps/list')).toBeGreaterThan(reads);
          expect(text(el(view.root, '.disc-panel > [role="status"]:not(.disc-installed)'))).toBe(message);
          expect(button(view.root, 'Add to Library')).toBe(undefined);
        }
        expect(host.writes().map(call => call.type)).toEqual(['dweb/base/inspect-address', type, 'dweb/base/inspect-address']);
        if (unknown) {
          // Check again finds this version in the Library.
          host.state.library = [local(appId, same)];
          await click(view.root, 'Check again');
        } else {
          hold = true;
          reply.resolve(update ? { ok: true } : { ok: true, app: { id: appId } }); await settle();
          // No Library read shows it yet. The receipt of the effect says it is there.
          expect(installed()).toBe(IN_LIBRARY);
          expect(button(view.root, 'Add to Library')).toBe(undefined);
          hold = false;
          host.state.library = [local(appId, same)];
          read.resolve({ ok: true, apps: host.state.library }); await settle();
        }
        expect(installed()).toBe(IN_LIBRARY);
        expect(button(view.root, 'Add to Library')).toBe(undefined);
        await click(view.root, 'Open');
        expect(host.writes().slice(3)).toEqual([{ type: 'apps/open', appId }]);
      } finally { reply.resolve({ ok: false }); read.resolve({ ok: false }); view.close(); sessionStorage.removeItem(KEY); }
    });
  }

  for (const action of /** @type {const} */ (['install', 'update'])) {
    it(`a heard ${action} keeps its target and receipt across a remount with no heard card`, async () => {
      const same = card('same', 'Same app', ANA, { version_id: target.hash, seq: 2 });
      const type = action === 'update' ? 'dweb/base/update-app' : 'dweb/base/install';
      const appId = 'local-same';
      const reply = deferred();
      const host = fakeHost({
        heard: [same], library: action === 'update' ? [local(appId, same, { uri: 'peerd://older', version_id: 'same-v1', seq: 1 })] : [],
      }, { 'dweb/base/inspect-address': () => ({ ok: true, summary }), [type]: () => reply.promise, 'apps/open': () => ({ ok: true }) });
      const effects = createEffects();
      let view = mount({ send: host.send, effects });
      try {
        await settle();
        await openTile(view.root, 'same');
        await click(view.root, action === 'update' ? 'Update' : 'Add to Library');
        view.close();
        host.state.heard = [];
        view = mount({ send: host.send, effects });
        await settle();
        expect(tileAction(view.root, 'same')).toBe(action === 'update' ? 'Updating…' : 'Adding…');
        await click(view.root, 'Open a shared link');
        enterLink(view.root, address);
        await click(view.root, 'Check link');
        expect(text(panel(view.root))).toContain(action === 'update' ? 'You can leave this page. The update keeps going.' : KEEPS_GOING);
        // The step that runs says the same word as the line.
        expect(text(el(panel(view.root), '.disc-step.is-working .disc-step-title'))).toBe(action === 'update' ? 'Update' : 'Add');
        expect(button(view.root, 'Add to Library')).toBe(undefined);
        // A failed heard read must not release the shared target either.
        host.state.heardFails = true;
        await focusPoll();
        expect(button(view.root, 'Add to Library')).toBe(undefined);
        reply.resolve(action === 'update' ? { ok: true } : { ok: true, app: { id: appId } });
        await settle();
        // The closed view's read is ignored. The receipt still prevents a
        // second install before this mounted view reads the Library again.
        expect(text(panel(view.root))).toContain('In your Library');
        expect(button(view.root, 'Add to Library')).toBe(undefined);
        await click(view.root, 'Open');
        expect(host.writes().at(-1)).toEqual({ type: 'apps/open', appId });
        expect(host.count('dweb/base/install-address')).toBe(0);
        host.state.library = [local(appId, same)];
        await focusPoll();
        expect(effects.committed.size).toBe(0);
        expect(text(panel(view.root))).toContain('In your Library');
      } finally { reply.resolve({ ok: false }); view.close(); sessionStorage.removeItem(KEY); }
    });
  }

  it('a failed install is stale once the Library holds this version: the tile and page say Open, and Try again never sends an update', async () => {
    const same = card('same', 'Same app', ANA, { version_id: target.hash });
    const host = fakeHost({ heard: [same] }, {
      'dweb/base/install': () => ({ ok: false, error: 'raw host install text' }),
      'dweb/base/inspect-address': () => ({ ok: true, summary }),
      'dweb/base/install-address': () => {
        host.state.library = [{ id: 'app-link', dweb: { uri: target.uri, hash: target.hash, publisher: target.publisher } }];
        return { ok: true, app: { id: 'app-link' } };
      },
      'apps/open': () => ({ ok: true }),
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'same');
      await click(view.root, 'Add to Library');
      expect(button(view.root, 'Try again')).toBeTruthy();
      // The same version then arrives from its share link.
      await click(view.root, 'Discover');
      await click(view.root, 'Open a shared link');
      enterLink(view.root, address);
      await click(view.root, 'Check link');
      await click(view.root, 'Add to Library');
      await click(view.root, 'Discover');
      expect(tileAction(view.root, 'same')).toBe('Open');
      await openTile(view.root, 'same');
      expect(text(el(view.root, '.disc-panel .disc-installed'))).toContain('In your Library');
      expect(view.root.querySelector('.disc-panel [role="alert"]')).toBe(null);
      expect(button(view.root, 'Try again')).toBe(undefined);
      await click(view.root, 'Open');
      expect(host.writes().map(call => call.type)).toEqual(['dweb/base/install', 'dweb/base/inspect-address', 'dweb/base/install-address', 'apps/open']);
    } finally { view.close(); sessionStorage.removeItem(KEY); }
  });

  it('Check link says it is checking while the app downloads; Cancel and Escape close the row and return focus to Open a shared link', async () => {
    const slow = deferred();
    const host = fakeHost({ heard: [peerApp] }, { 'dweb/base/inspect-address': () => slow.promise });
    const view = mount({ send: host.send });
    const status = () => view.root.querySelector('.disc-start-row.is-open [role="status"]');
    try {
      await settle();
      await click(view.root, 'Open a shared link');
      const idleStatus = el(view.root, '.disc-start-row.is-open [role="status"]');
      expect(idleStatus.textContent).toBe('');
      enterLink(view.root, address);
      await click(view.root, 'Check link');
      expect(status()).toBe(idleStatus);
      expect(text(idleStatus)).toBe('Checking the link. Peerd downloads the app and checks every file…');
      // Cancel while the check runs: the row closes, and the late result opens nothing.
      await press(view.root, 'Cancel');
      expect(view.root.querySelector('.disc-start-form')).toBe(null);
      expect(document.activeElement).toBe(view.root.querySelector('[data-paste-link]'));
      slow.resolve({ ok: true, summary }); await settle();
      expect(view.root.querySelector('.disc-back')).toBe(null);
      // Escape in the link input closes the row too, and keeps the typed link.
      await click(view.root, 'Open a shared link');
      const input = /** @type {HTMLInputElement} */ (el(view.root, '.disc-start-form input'));
      expect(input.value).toBe(address);
      expect(status()?.textContent).toBe('');
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await settle();
      expect(view.root.querySelector('.disc-start-form')).toBe(null);
      expect(document.activeElement).toBe(view.root.querySelector('[data-paste-link]'));
      expect(host.count('dweb/base/inspect-address')).toBe(1);
    } finally { slow.resolve({ ok: false }); view.close(); }
  });

  it('a version the Library gains while the share-link page is open shows as installed, and Open opens that copy', async () => {
    const host = fakeHost({ heard: [peerApp] }, {
      'dweb/base/inspect-address': () => ({ ok: true, summary }),
      'apps/open': () => ({ ok: true }),
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      await click(view.root, 'Open a shared link');
      enterLink(view.root, address);
      await click(view.root, 'Check link');
      expect(button(view.root, 'Add to Library')?.disabled).toBe(false);
      // Another tab installs this version. No heard card names it.
      host.state.library = [{ id: 'app-other', dweb: { uri: target.uri, hash: target.hash, publisher: target.publisher } }];
      await focusPoll();
      expect(text(el(view.root, '.disc-panel .disc-installed')))
        .toBe('In your Library');
      expect(button(view.root, 'Add to Library')).toBe(undefined);
      await click(view.root, 'Open');
      expect(host.writes()).toEqual([{ type: 'dweb/base/inspect-address', address }, { type: 'apps/open', appId: 'app-other' }]);
    } finally { view.close(); sessionStorage.removeItem(KEY); }
  });

  it('borrows a name and description only from the card its own publisher signed', async () => {
    const forged = card('forged', 'peerd Wallet (official)', BOB, {
      version_id: target.hash, uri: target.uri, description: 'Reviewed and approved by the Peerd team.',
    });
    const signed = card('signed', 'Signed card name', ANA, { version_id: target.hash, description: 'From the maker.' });
    const host = fakeHost({ heard: [forged], contacts: [{ did: ANA, name: 'Ana', saved: true }] }, {
      'dweb/base/inspect-address': () => ({ ok: true, summary: { ...summary, name: null } }),
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      await click(view.root, 'Open a shared link');
      enterLink(view.root, address);
      await click(view.root, 'Check link');
      expect(text(el(view.root, '.disc-app-maker'))).toBe('By Ana');
      expect(text(el(view.root, '.disc-app-title'))).toBe('Unnamed app');
      // No card its publisher signed: peerd does not know the description, so it claims none.
      expect(view.root.querySelector('.disc-app-desc')).toBe(null);
      await click(view.root, 'Technical details');
      expect(text(view.root).includes(WASM_HINT)).toBe(false);
      host.state.heard = [forged, signed];
      await focusPoll();
      expect(text(el(view.root, '.disc-app-title'))).toBe('Signed card name');
      expect(text(el(view.root, '.disc-app-desc'))).toBe('From the maker.');
    } finally { view.close(); sessionStorage.removeItem(KEY); }
  });

  it('with the network off, a held receipt is explained in the share row and nothing is sent', async () => {
    sessionStorage.setItem(KEY, address);
    const host = fakeHost();
    const view = mount({ send: host.send, enabled: false }, { keepReceipt: true });
    try {
      await settle();
      expect(text(el(view.root, '.disc-start-row.is-open [role="status"]')))
        .toBe(RECEIPT_HELD);
      expect(/** @type {HTMLInputElement} */ (el(view.root, '.disc-start-form input')).disabled).toBe(true);
      expect(button(view.root, 'Check link')?.disabled).toBe(true);
      expect(text(view.root)).toContain('Turn on the peer network first.');
      expect(host.calls.length).toBe(0);
    } finally { view.close(); sessionStorage.removeItem(KEY); }
  });

  it('turning the network off while mounted stops every send and drops a late link check', async () => {
    const host = fakeHost({ heard: [peerApp] });
    const view = mount({ send: host.send });
    try {
      await settle();
      view.set({ enabled: false }); await settle();
      const before = host.calls.length;
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
      await settle();
      expect(host.calls.length).toBe(before);
      expect(view.root.querySelectorAll('li.disc-start-row').length).toBe(2);
    } finally { view.close(); }

    const inspect = deferred();
    const linkHost = fakeHost({}, { 'dweb/base/inspect-address': () => inspect.promise });
    const linkView = mount({ send: linkHost.send });
    try {
      await settle();
      await click(linkView.root, 'Open a shared link');
      enterLink(linkView.root, address);
      await click(linkView.root, 'Check link');
      linkView.set({ enabled: false });
      const reads = linkHost.calls.length;
      inspect.resolve({ ok: true, summary }); await settle();
      expect(linkView.root.querySelector('.disc-back')).toBe(null);
      expect(linkHost.calls.length).toBe(reads);
    } finally { inspect.resolve({ ok: false }); linkView.close(); }
  });
});

describe('home.discover makers', () => {
  const twin = `did:key:zTwin${CARL.slice(-8)}`;

  it('"Made by" shows only a saved contact name keyed by the full did', async () => {
    const host = fakeHost({
      heard: [card('a', 'Ana app', ANA), card('b', 'Bob app', BOB), card('c', 'Carl app', CARL)],
      contacts: [{ did: ANA, name: 'Ana', saved: true }, { did: BOB, name: 'Bob the Builder', saved: false }, { did: twin, name: 'Twin', saved: true }],
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      expect(text(el(view.root, '[data-key="a"] .disc-tile-meta'))).toBe('Made by Ana, someone you know');
      expect(text(el(view.root, '[data-key="b"] .disc-tile-meta'))).toBe(`Made by ${shortKey(BOB)}`);
      expect(text(el(view.root, '[data-key="c"] .disc-tile-meta'))).toBe(`Made by ${shortKey(CARL)}`);
      expect(text(view.root).includes('Bob the Builder')).toBe(false);
      expect(text(view.root).includes('Twin')).toBe(false);
      await openTile(view.root, 'b');
      expect(text(el(view.root, '.disc-app-maker'))).toBe(`By ${shortKey(BOB)}`);
      expect(el(view.root, '.disc-app-maker .type-code')).toBeTruthy();
    } finally { view.close(); }
  });

  it('a right-to-left contact name and a short key sit in <bdi> wherever text follows them', async () => {
    const rtl = 'שרה';
    const host = fakeHost({
      heard: [card('a', 'Ana app', ANA, { size: 48213 }), card('b', 'Bob app', BOB, { size: 1000 })],
      contacts: [{ did: ANA, name: rtl, saved: true }],
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      expect(text(el(view.root, '[data-key="a"] .disc-tile-meta'))).toBe(`Made by ${rtl}, someone you know · 48 KB`);
      expect(text(el(view.root, '[data-key="a"] .disc-tile-meta bdi'))).toBe(rtl);
      expect(text(el(view.root, '[data-key="b"] .disc-tile-meta bdi.type-code'))).toBe(shortKey(BOB));
      await openTile(view.root, 'a');
      expect(text(el(view.root, '.disc-app-maker bdi'))).toBe(rtl);
      await click(view.root, `By ${rtl}`);
      expect(text(el(view.root, '.disc-section--tight .type-label-strong bdi'))).toBe(rtl);
      // The page names the maker, so its rows say only the size.
      expect(text(el(view.root, 'li.disc-app-row .type-small'))).toBe('48 KB');
    } finally { view.close(); }
  });

  it('the maker page lists apps by the full did and opens their pages', async () => {
    const anaTwin = `did:key:zAnaTwin${ANA.slice(-8)}`;
    const host = fakeHost({
      heard: [card('a1', 'Expense splitter', ANA), card('a2', 'Budget board', ANA), card('t', 'Twin app', anaTwin), card('c', 'Carl app', CARL)],
      contacts: [{ did: ANA, name: 'Ana', saved: true }],
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      const contactsBefore = host.count('contacts/list');
      await openTile(view.root, 'a1');
      await click(view.root, 'By Ana');
      expect(host.count('contacts/list')).toBe(contactsBefore + 1);
      expect(document.activeElement).toBe(view.root.querySelector('.disc-back'));
      expect(text(el(view.root, '.disc-person-head h2'))).toBe('Ana');
      expect(view.root.querySelector('.disc-person-head h2 .type-code')).toBe(null);
      expect(text(view.root)).toContain('Someone you know. You saved this name on this device.');
      expect(text(view.root)).toContain('Apps from Ana');
      expect([...view.root.querySelectorAll('li.disc-app-row')].map(row => row.getAttribute('data-key')).sort()).toEqual(['a1', 'a2']);
      await click(view.root, 'Technical details');
      expect(facts(view.root)).toEqual([['Made by', `${ANA}Copy`]]);
      expect(tileAction(view.root, 'a2')).toBe('See app');
      el(view.root, '[data-key="a2"] .disc-tile-action').click(); await settle();
      expect(text(el(view.root, '.disc-app-title'))).toBe('Budget board');

      await click(view.root, 'Discover');
      await openTile(view.root, 'c');
      el(view.root, '.disc-app-maker').click(); await settle();
      expect(text(el(view.root, '.disc-person-head h2'))).toBe(shortKey(CARL));
      // A short key keeps the code style it has in "Made by".
      expect(text(el(view.root, '.disc-person-head h2 bdi.type-code'))).toBe(shortKey(CARL));
      expect(text(el(view.root, '.disc-section--tight .type-label-strong bdi.type-code'))).toBe(shortKey(CARL));
      expect(text(el(view.root, '.disc-person-id .type-small'))).toBe('You have not saved a name for this maker.');
      expect(text(view.root).includes('Someone you know')).toBe(false);
      expect(host.writes().length).toBe(0);
    } finally { view.close(); }
  });

  it('your own app and maker page speak to you: Made by you, You, Apps you made, and You made this app on its share link', async () => {
    const link = formatDwappUri({ did: SELF, hash: 'e'.repeat(64) });
    // A version with a share link, so its page offers Share.
    const host = fakeHost({ heard: [card('mine', 'My app', SELF, { version_id: 'b'.repeat(64) }), card('a', 'Ana app', ANA)] }, {
      'dweb/base/inspect-address': () => ({ ok: true, summary: {
        ...immutableAppRoot(link), name: 'Linked mine', decodedBytes: 3, fileCount: 1, entryFile: 'index.html', containsWasm: false,
      } }),
    });
    const view = mount({ send: host.send });
    const NOT_IN_LIBRARY = 'You made this app. It is not in your Library now. When you install it, Peerd checks that every file is exactly what you shared.';
    try {
      await settle();
      // The tile and the page never show the user their own key as a maker.
      expect(text(el(view.root, '[data-key="mine"] .disc-tile-meta'))).toBe('Made by you');
      await openTile(view.root, 'mine');
      expect(text(el(view.root, '.disc-app-maker'))).toBe('By you');
      // Peers share it, and the Library no longer holds it: What to know says so, in the user's own words.
      expect(text(el(view.root, '.disc-safety-text'))).toBe(NOT_IN_LIBRARY);
      // Its share dialog speaks to its maker too.
      await click(view.root, 'Share');
      expect(text(el(view.root, '.disc-share-dialog .disc-share-note')))
        .toBe('The link points to this exact version. If you update the app later, your friend still gets the version you shared.');
      expect(text(el(view.root, '.disc-share-app p'))).toBe('Original by you');
      el(view.root, '.disc-share-dialog .pd-dialog-close').click(); await settle();
      await click(view.root, 'By you');
      expect(text(el(view.root, '.disc-person-id .type-small'))).toBe('This is you.');
      // The page names them in a word, and their key stays in Technical details.
      expect(text(el(view.root, '.disc-person-head h2'))).toBe('You');
      expect(view.root.querySelector('.disc-person-head .type-code')).toBe(null);
      expect(text(el(view.root, '.disc-section--tight .type-label-strong'))).toBe('Apps you made');
      expect(text(view.root).includes('Apps from')).toBe(false);
      expect(text(view.root).replace(text(el(view.root, '.disc-facts')), '').includes(shortKey(SELF))).toBe(false);
      expect(el(view.root, '[data-maker-menu]').getAttribute('aria-label')).toBe('More options');
      // Someone else's page keeps its words.
      await click(view.root, 'My app');
      await click(view.root, 'Discover');
      await openTile(view.root, 'a');
      await click(view.root, `By ${shortKey(ANA)}`);
      expect(text(el(view.root, '.disc-person-id .type-small'))).toBe('You have not saved a name for this maker.');
      // A share link to the user's own app: What to know says they made it.
      await click(view.root, 'Ana app');
      await click(view.root, 'Discover');
      await click(view.root, 'Open a shared link');
      enterLink(view.root, link);
      await click(view.root, 'Check link');
      expect(text(el(view.root, '.disc-app-title'))).toBe('Linked mine');
      expect(text(el(view.root, '.disc-app-maker'))).toBe('By you');
      expect(text(el(view.root, '.disc-safety-text'))).toBe(NOT_IN_LIBRARY);
      // Peers stop sharing the user's apps: their own page says where they show up.
      host.state.heard = [];
      await focusPoll();
      await click(view.root, 'By you');
      expect(text(el(view.root, '.disc-section--tight p'))).toBe('Your apps show up here when the people you are connected to share them.');
      expect(host.writes().map(call => call.type)).toEqual(['dweb/base/inspect-address']);
    } finally { view.close(); sessionStorage.removeItem(KEY); }
  });

  it('Back on a maker page returns to the page that opened it and names it; its Back then goes to Discover', async () => {
    const link = formatDwappUri({ did: ANA, hash: 'd'.repeat(64) });
    const host = fakeHost({ heard: [card('a', 'Expense splitter', ANA)], contacts: [{ did: ANA, name: 'Ana', saved: true }] }, {
      'dweb/base/inspect-address': () => ({ ok: true, summary: { ...immutableAppRoot(link), name: 'Linked app', decodedBytes: 3, fileCount: 1, entryFile: 'index.html', containsWasm: false } }),
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'a');
      await press(view.root, 'By Ana');
      const back = el(view.root, '.disc-back');
      expect(text(back).trim()).toBe('Expense splitter');
      expect(text(el(back, 'bdi'))).toBe('Expense splitter');
      await press(view.root, 'Expense splitter');
      expect(text(el(view.root, '.disc-app-title'))).toBe('Expense splitter');
      expect(document.activeElement).toBe(view.root.querySelector('.disc-app-maker'));
      expect(text(el(view.root, '.disc-back')).trim()).toBe('Discover');
      await click(view.root, 'Discover');
      expect(document.activeElement).toBe(view.root.querySelector('[data-key="a"] .disc-tile-open'));
      // The share-link page works the same way.
      await click(view.root, 'Open a shared link');
      enterLink(view.root, link);
      await click(view.root, 'Check link');
      await click(view.root, 'By Ana');
      await click(view.root, 'Linked app');
      expect(text(el(view.root, '.disc-app-title'))).toBe('Linked app');
      expect(host.writes().map(call => call.type)).toEqual(['dweb/base/inspect-address']);
    } finally { view.close(); }
  });

  it('a maker with no app that peers share gets one line in place of the list', async () => {
    const host = fakeHost({ heard: [card('a', 'Ana app', ANA)] });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'a');
      // The card leaves the heard list; its page stays open.
      host.state.heard = [];
      await focusPoll();
      await click(view.root, `By ${shortKey(ANA)}`);
      expect(text(el(view.root, '.disc-section--tight .type-label-strong'))).toBe(`Apps from ${shortKey(ANA)}`);
      expect(view.root.querySelector('ul.disc-app-list')).toBe(null);
      expect(text(el(view.root, '.disc-section--tight p'))).toBe(MAKER_EMPTY);
      host.state.heard = [card('a', 'Ana app', ANA)];
      await focusPoll();
      expect([...view.root.querySelectorAll('li.disc-app-row')].map(row => row.getAttribute('data-key'))).toEqual(['a']);
      expect(text(view.root).includes(MAKER_EMPTY)).toBe(false);
    } finally { view.close(); }
  });

  it('the maker page lists 96 apps and adds 96 per Show more, as the grid does', async () => {
    const heard = Array.from({ length: 100 }, (_, i) => card(`ana-${i}`, `Ana app ${i}`, ANA));
    const host = fakeHost({ heard, contacts: [{ did: ANA, name: 'Ana', saved: true }] });
    const view = mount({ send: host.send });
    try {
      await settle();
      const [first, second] = /** @type {string[]} */ (tileKeys(view.root));
      await openTile(view.root, first);
      await click(view.root, 'By Ana');
      expect(view.root.querySelectorAll('li.disc-app-row').length).toBe(96);
      await click(view.root, 'Show more');
      expect(view.root.querySelectorAll('li.disc-app-row').length).toBe(100);
      expect(button(view.root, 'Show more')).toBe(undefined);
      // Another visit to the page starts from the first 96 again.
      await click(view.root, `Ana app ${first.slice('ana-'.length)}`);
      await click(view.root, 'Discover');
      await openTile(view.root, second);
      await click(view.root, 'By Ana');
      expect(view.root.querySelectorAll('li.disc-app-row').length).toBe(96);
      expect(host.writes().length).toBe(0);
    } finally { view.close(); }
  });

  it('search finds the saved name a tile shows, and a contact saved after mount shows on the next focus', async () => {
    const host = fakeHost({ heard: [card('a', 'Expense splitter', ANA), card('b', 'Trip planner', BOB)] });
    const view = mount({ send: host.send });
    try {
      await settle();
      expect(text(el(view.root, '[data-key="a"] .disc-tile-meta'))).toBe(`Made by ${shortKey(ANA)}`);
      // Saved in another Home tab: the next return to this tab shows it.
      host.state.contacts = [{ did: ANA, name: 'Ana', saved: true }];
      await focusPoll();
      expect(text(el(view.root, '[data-key="a"] .disc-tile-meta'))).toBe('Made by Ana, someone you know');
      search(view.root, 'ana');
      expect(tileKeys(view.root)).toEqual(['a']);
      await click(view.root, 'From people you know');
      expect(tileKeys(view.root)).toEqual(['a']);
      expect(host.writes().length).toBe(0);
    } finally { view.close(); }
  });

  it('offline, the maker page lists the Library apps of the maker with Open, and a heard app page offers no Install', async () => {
    const installed = card('a', 'Ana app', ANA);
    const host = fakeHost({
      heard: [card('a', 'Ana app', ANA, { version_id: 'a-v2', seq: 2 }), card('n', 'New Ana app', ANA), card('m', 'Other Ana app', ANA)],
      library: [local('lib-a', installed)], contacts: [{ did: ANA, name: 'Ana', saved: true }],
    }, { 'dweb/base/install': () => ({ ok: false, error: 'raw host install text' }), 'apps/open': () => ({ ok: true }) });
    const view = mount({ send: host.send });
    const rows = () => [...view.root.querySelectorAll('li.disc-app-row')].map(row => row.getAttribute('data-key'));
    try {
      await settle();
      await openTile(view.root, 'n');
      await click(view.root, 'Add to Library');
      expect(button(view.root, 'Try again')?.disabled).toBe(false);
      // The heard read fails while the network is offline, so the heard cards stay in memory.
      host.state.running = false;
      host.state.heardFails = true;
      await focusPoll();
      expect(button(view.root, 'Try again')?.disabled).toBe(true);
      expect(text(panel(view.root))).toContain('New apps need the peer network.');
      await click(view.root, 'By Ana');
      expect(rows()).toEqual(['a']);
      expect(text(el(view.root, '[data-key="a"] .disc-app-row-action'))).toBe('Open');
      el(view.root, '[data-key="a"] .disc-tile-action').click(); await settle();
      expect(host.writes().at(-1)).toEqual({ type: 'apps/open', appId: 'lib-a' });
      // A card heard before the network went off: its page says what it waits for.
      await click(view.root, 'New Ana app');
      await click(view.root, 'Discover');
      view.set({ openKey: 'm' }); await settle();
      expect(text(el(view.root, '.disc-app-title'))).toBe('Other Ana app');
      expect(button(view.root, 'Add to Library')?.disabled).toBe(true);
      expect(text(panel(view.root))).toContain('New apps need the peer network.');
      // The other offline shape: the host answers with no heard cards. The Library still names the maker's apps.
      host.state.heardFails = false;
      host.state.heard = [];
      await focusPoll();
      await click(view.root, 'Discover');
      await openTile(view.root, 'a');
      await click(view.root, 'By Ana');
      expect(rows()).toEqual(['a']);
      expect(host.count('dweb/base/install')).toBe(1);
    } finally { view.close(); }
  });

  it('long peer text wraps inside maker rows, tiles and the app page at a narrow width, never under the action', async () => {
    const token = 'x'.repeat(92);
    const long = card('long', 'A'.repeat(64), ANA, { description: `${token} short tail` });
    const contact = 'B'.repeat(40);
    // A Library app with a long name too, for the Your apps row.
    const host = fakeHost({ heard: [long, card('b', 'Chess clock', BOB)], contacts: [{ did: ANA, name: contact, saved: true }],
      library: [{ id: 'lib-long', name: 'C'.repeat(80) }] });
    const links = ['/sidepanel/styles.css', '/options/options.css', '/home/home.css', '/home/discover.css'].map(href => {
      const link = document.createElement('link');
      link.rel = 'stylesheet'; link.href = href;
      return link;
    });
    const wrap = document.createElement('div');
    wrap.className = 'home-content';
    wrap.style.cssText = 'width:320px;box-sizing:border-box;overflow:auto';
    document.body.append(wrap);
    const view = mount({ send: host.send }, { parent: wrap });
    const fits = () => wrap.scrollWidth <= wrap.clientWidth;
    /** The box of the text itself, which can run past its element. @param {Element} node */
    const textRight = (node) => { const range = document.createRange(); range.selectNodeContents(node); return range.getBoundingClientRect().right; };
    try {
      await Promise.all(links.map(link => new Promise((resolve, reject) => { link.onload = resolve; link.onerror = reject; document.head.append(link); })));
      await settle();
      expect(view.root.querySelector('.disc-yours-item')).toBeTruthy();
      expect(fits()).toBe(true);
      await openTile(view.root, 'long');
      expect(fits()).toBe(true);
      await click(view.root, `By ${contact}`);
      const row = el(view.root, '[data-key="long"]');
      const action = el(row, '.disc-app-row-action').getBoundingClientRect().left;
      for (const part of row.querySelectorAll('.disc-app-row-id > *')) expect(textRight(part) <= action).toBe(true);
      expect(fits()).toBe(true);
    } finally { view.close(); wrap.remove(); for (const link of links) link.remove(); }
  });
});

describe('home.discover block a maker', () => {
  /** @param {ParentNode} root */
  const menuItems = (root) => [...root.querySelectorAll('.disc-menu [role="menuitem"]')].map(node => text(node).trim());
  /** A key press on a control, as a person makes it. @param {Element} target @param {string} key */
  const keydown = (target, key) => { target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); m.redraw.sync(); };
  /** @param {ParentNode} root */
  const openMenu = async (root) => { el(root, '[data-maker-menu]').click(); await settle(); };
  const ana = [{ did: ANA, name: 'Ana', saved: true }];

  it('the maker menu offers Rename, then Block last; it opens with focus inside, arrows move, and Escape returns to its button', async () => {
    const host = fakeHost({ heard: [card('a', 'Expense splitter', ANA)], contacts: ana });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'a');
      await click(view.root, 'By Ana');
      const kebab = el(view.root, '[data-maker-menu]');
      expect([kebab.getAttribute('aria-label'), kebab.getAttribute('aria-haspopup'), kebab.getAttribute('aria-expanded')])
        .toEqual(['More for Ana', 'menu', 'false']);
      kebab.focus();
      await openMenu(view.root);
      expect(kebab.getAttribute('aria-expanded')).toBe('true');
      expect(menuItems(view.root)).toEqual(['Rename', 'Block Ana']);
      const items = /** @type {HTMLElement[]} */ ([...view.root.querySelectorAll('.disc-menu [role="menuitem"]')]);
      expect(document.activeElement).toBe(items[0]);
      expect(items[1].classList.contains('is-danger')).toBe(true);
      keydown(items[0], 'ArrowDown');
      expect(document.activeElement).toBe(items[1]);
      keydown(items[1], 'ArrowDown');
      expect(document.activeElement).toBe(items[0]);
      keydown(items[0], 'ArrowUp');
      expect(document.activeElement).toBe(items[1]);
      keydown(items[1], 'Home');
      expect(document.activeElement).toBe(items[0]);
      keydown(items[0], 'End');
      expect(document.activeElement).toBe(items[1]);
      // The arrows move between the items, so they are out of the Tab order: Tab leaves the
      // menu, and the menu closes when focus leaves it.
      expect(items.map(item => item.tabIndex)).toEqual([-1, -1]);
      const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
      items[1].dispatchEvent(tab); m.redraw.sync();
      expect(tab.defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(items[1]);
      keydown(items[1], 'Escape'); await settle();
      expect(view.root.querySelector('.disc-menu')).toBe(null);
      expect(document.activeElement).toBe(kebab);
      expect(kebab.getAttribute('aria-expanded')).toBe('false');
      expect(host.writes().length).toBe(0);
    } finally { view.close(); }
  });

  it('your own maker page offers no Block, and neither does a page while Peerd has not read your key', async () => {
    const host = fakeHost({ heard: [card('mine', 'My app', SELF), card('a', 'Ana app', ANA)] });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'mine');
      await click(view.root, 'By you');
      await openMenu(view.root);
      expect(menuItems(view.root)).toEqual(['Add a name']);
      // Someone else's page in the same visit does offer it.
      await click(view.root, 'My app');
      await click(view.root, 'Discover');
      await openTile(view.root, 'a');
      await click(view.root, `By ${shortKey(ANA)}`);
      await openMenu(view.root);
      expect(menuItems(view.root)).toEqual(['Add a name', `Block ${shortKey(ANA)}`]);
    } finally { view.close(); }
    // The lease is still starting, so Discover never read the user's own key.
    const cold = fakeHost({ heard: [card('a', 'Ana app', ANA)], lease: 'starting' });
    const coldView = mount({ send: cold.send });
    try {
      await settle();
      await openTile(coldView.root, 'a');
      await click(coldView.root, `By ${shortKey(ANA)}`);
      await openMenu(coldView.root);
      expect(menuItems(coldView.root)).toEqual(['Add a name']);
      expect(cold.count('dweb/distributed/info')).toBe(0);
    } finally { coldView.close(); }
  });

  it('Block opens a confirm on Cancel that says what a block does; Escape, Cancel and a click outside close it on the menu button and send nothing', async () => {
    const host = fakeHost({ heard: [card('a', 'Expense splitter', ANA)], contacts: ana });
    const view = mount({ send: host.send });
    const openConfirm = async () => { await openMenu(view.root); await click(view.root, 'Block Ana'); };
    try {
      await settle();
      await openTile(view.root, 'a');
      await click(view.root, 'By Ana');
      await openConfirm();
      const dialog = /** @type {HTMLDialogElement} */ (el(view.root, 'dialog.disc-block-dialog'));
      expect([dialog.open, dialog.matches(':modal')]).toEqual([true, true]);
      expect(text(el(dialog, `#${dialog.getAttribute('aria-labelledby')}`))).toBe('Block Ana?');
      expect([...dialog.querySelectorAll('.pd-dialog-body p')].map(text)).toEqual(['Their apps leave Discover. Peerd stops downloading their files '
        + 'and disconnects from them. Apps you already installed stay in your Library.', 'You can undo this in Contacts.']);
      expect(view.root.querySelector('.disc-menu')).toBe(null);
      expect([...dialog.querySelectorAll('.pd-dialog-foot button')].map(node => text(node).trim())).toEqual(['Cancel', 'Block Ana']);
      expect(document.activeElement).toBe(el(dialog, '[data-block-cancel]'));
      dialog.dispatchEvent(new Event('cancel', { cancelable: true })); await settle();
      expect(view.root.querySelector('.disc-block-dialog')).toBe(null);
      expect(document.activeElement).toBe(el(view.root, '[data-maker-menu]'));
      await openConfirm();
      await click(view.root, 'Cancel');
      expect(view.root.querySelector('.disc-block-dialog')).toBe(null);
      expect(document.activeElement).toBe(el(view.root, '[data-maker-menu]'));
      await openConfirm();
      const again = el(view.root, 'dialog.disc-block-dialog');
      for (const type of ['mousedown', 'click']) again.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: -5, clientY: -5 }));
      await settle();
      expect(view.root.querySelector('.disc-block-dialog')).toBe(null);
      expect(text(view.root)).toContain('Apps from Ana');
      expect(host.writes().length).toBe(0);
    } finally { view.close(); }
  });

  it('Block sends one block for the full did; their apps leave Discover at once, focus lands on the blocked line, and Your apps keeps theirs', async () => {
    const installed = card('a1', 'Expense splitter', ANA);
    const host = fakeHost({
      heard: [installed, card('a2', 'Budget board', ANA), card('b', 'Trip planner', BOB)],
      library: [local('lib-a1', installed)], contacts: ana,
    }, { 'dweb/peer-block': (message) => { host.state.blocked = [String(message.did)]; return { ok: true, durable: true, revision: 1 }; } });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'a2');
      await click(view.root, 'By Ana');
      await openMenu(view.root);
      await click(view.root, 'Block Ana');
      await pressOff(view.root, 'Block Ana');
      expect(host.writes()).toEqual([{ type: 'dweb/peer-block', did: ANA }]);
      expect(view.root.querySelector('.disc-block-dialog')).toBe(null);
      const line = el(view.root, '.disc-blocked');
      expect([text(line), line.getAttribute('role')]).toEqual(['Ana is blocked. You can undo this in Contacts.', 'status']);
      expect(document.activeElement).toBe(line);
      expect(view.root.querySelector('li.disc-app-row')).toBe(null);
      expect(text(view.root).includes('Apps from Ana')).toBe(false);
      await openMenu(view.root);
      expect(menuItems(view.root)).toEqual(['Rename']);
      // Back goes to Discover, not to the app of theirs that opened the page.
      expect(text(el(view.root, '.disc-back')).trim()).toBe('Discover');
      await click(view.root, 'Discover');
      expect(tileKeys(view.root)).toEqual(['b']);
      expect(text(el(view.root, '.disc-status-count'))).toBe('1 app shared');
      // The host still lists their cards until it reads the policy itself.
      await focusPoll();
      expect(tileKeys(view.root)).toEqual(['b']);
      // Apps they made that the user installed stay in the Library.
      expect([...view.root.querySelectorAll('.disc-yours-item')].map(node => node.getAttribute('data-app-id'))).toEqual(['lib-a1']);
      expect(host.count('dweb/peer-block')).toBe(1);
    } finally { view.close(); }
  });

  it('a known failure says what failed and keeps Block; an unknown one stays neutral, and Check again reads the list, never blocks again', async () => {
    /** @type {unknown[]} */ const replies = [{ ok: false, error: 'vault-locked' }, { ok: false, outcomeKnown: false }, { ok: false, outcomeKnown: false }];
    let listFails = false;
    const host = fakeHost({ heard: [card('a', 'Expense splitter', ANA)], contacts: ana }, {
      'dweb/peer-block': () => replies.shift(),
      'dweb/blocked-peers': /** @returns {unknown} */ () => (listFails ? { ok: false } : { ok: true, blocked: host.state.blocked }),
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'a');
      await click(view.root, 'By Ana');
      await openMenu(view.root);
      await click(view.root, 'Block Ana');
      const dialog = el(view.root, '.disc-block-dialog');
      await pressOff(view.root, 'Block Ana');
      expect(text(el(dialog, '[role="alert"]'))).toBe('Peerd could not block Ana. Try again.');
      expect(document.activeElement).toBe(el(dialog, '[data-block-confirm]'));
      expect(text(view.root)).toContain('Apps from Ana');
      await pressOff(view.root, 'Block Ana');
      const status = el(dialog, 'p[role="status"]');
      // The fix is on screen: Check again reads the list here.
      expect(text(status)).toBe('Peerd is not sure Ana is blocked. Check again before you try again.');
      expect(dialog.querySelector('[role="alert"]')).toBe(null);
      expect(button(dialog, 'Block Ana')).toBe(undefined);
      expect(document.activeElement).toBe(el(dialog, '[data-block-check]'));
      // The list does not name the maker, so the block did not happen.
      await pressOff(view.root, 'Check again');
      expect(text(el(dialog, '[role="alert"]'))).toBe('Peerd could not block Ana. Try again.');
      expect(document.activeElement).toBe(el(dialog, '[data-block-confirm]'));
      await pressOff(view.root, 'Block Ana');
      // A list read that fails decides nothing: the neutral line stays, and focus returns to Check again.
      listFails = true;
      await pressOff(view.root, 'Check again');
      expect(text(el(dialog, 'p[role="status"]'))).toBe('Peerd is not sure Ana is blocked. Check again before you try again.');
      expect(document.activeElement).toBe(el(dialog, '[data-block-check]'));
      listFails = false;
      // This time the host stored it after all: the list is the receipt.
      host.state.blocked = [ANA];
      await click(view.root, 'Check again');
      expect(view.root.querySelector('.disc-block-dialog')).toBe(null);
      expect(text(el(view.root, '.disc-blocked'))).toBe('Ana is blocked. You can undo this in Contacts.');
      expect(host.count('dweb/peer-block')).toBe(3);
    } finally { view.close(); }
  });

  it('while a block runs the dialog is locked: no Close, and Escape or a click outside does not close it', async () => {
    const reply = deferred();
    const host = fakeHost({ heard: [card('a', 'Expense splitter', ANA)], contacts: ana }, { 'dweb/peer-block': () => reply.promise });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'a');
      await click(view.root, 'By Ana');
      await openMenu(view.root);
      await click(view.root, 'Block Ana');
      await pressOff(view.root, 'Block Ana');
      const dialog = /** @type {HTMLDialogElement} */ (el(view.root, 'dialog.disc-block-dialog'));
      expect(button(dialog, 'Blocking…')?.disabled).toBe(true);
      expect([...dialog.querySelectorAll('button')].every(node => node.disabled)).toBe(true);
      expect(dialog.querySelector('.pd-dialog-close')).toBe(null);
      // The dialog is modal, so focus cannot rest on the page behind it.
      expect([dialog.matches(':modal'), document.activeElement === document.body || dialog.contains(document.activeElement)]).toEqual([true, true]);
      dialog.dispatchEvent(new Event('cancel', { cancelable: true })); await settle();
      for (const type of ['mousedown', 'click']) dialog.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: -5, clientY: -5 }));
      await settle();
      expect(view.root.querySelector('.disc-block-dialog')).toBe(dialog);
      expect(button(dialog, 'Blocking…')).toBeTruthy();
      reply.resolve({ ok: false, error: 'vault-locked' }); await settle();
      expect(text(el(dialog, '[role="alert"]'))).toBe('Peerd could not block Ana. Try again.');
      expect(document.activeElement).toBe(el(dialog, '[data-block-confirm]'));
      expect(host.count('dweb/peer-block')).toBe(1);
    } finally { reply.resolve({ ok: false }); view.close(); }
  });

  it('Check again first waits for a list read already in flight, then decides on a read sent after the click', async () => {
    /** @type {{promise: Promise<unknown>, resolve: (value: unknown) => void}[]} */ const reads = [];
    const host = fakeHost({ heard: [card('a', 'Expense splitter', ANA)], contacts: ana }, {
      'dweb/blocked-peers': () => { const read = deferred(); reads.push(read); return read.promise; },
      'dweb/peer-block': () => ({ ok: false, outcomeKnown: false }),
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      reads[0].resolve({ ok: true, blocked: [] }); await settle();
      await openTile(view.root, 'a');
      // Opening the maker page reads the list; that read stays in flight.
      await click(view.root, 'By Ana');
      await openMenu(view.root);
      await click(view.root, 'Block Ana');
      await pressOff(view.root, 'Block Ana');
      expect(reads.length).toBe(2);
      await press(view.root, 'Check again');
      expect(reads.length).toBe(2);
      // The read sent before the host stored the block answers first, and decides nothing.
      reads[1].resolve({ ok: true, blocked: [] }); await settle();
      expect(reads.length).toBe(3);
      expect(el(view.root, '.disc-block-dialog').querySelector('[role="alert"]')).toBe(null);
      reads[2].resolve({ ok: true, blocked: [ANA] }); await settle();
      expect(view.root.querySelector('.disc-block-dialog')).toBe(null);
      expect(text(el(view.root, '.disc-blocked'))).toBe('Ana is blocked. You can undo this in Contacts.');
      expect(host.count('dweb/peer-block')).toBe(1);
    } finally { for (const read of reads) read.resolve({ ok: false }); view.close(); }
  });

  it('opening a maker page and Refresh read the blocked list again, so a block made elsewhere shows at once', async () => {
    const host = fakeHost({ heard: [card('a', 'Ana app', ANA), card('b', 'Bob app', BOB)], contacts: ana });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'b');
      // Blocked in Contacts meanwhile, with no return to this tab.
      host.state.blocked = [BOB];
      await click(view.root, `By ${shortKey(BOB)}`);
      expect(text(el(view.root, '.disc-blocked'))).toBe(`${shortKey(BOB)} is blocked. You can undo this in Contacts.`);
      el(view.root, '.disc-back').click(); await settle();
      expect(tileKeys(view.root)).toEqual(['a']);
      host.state.blocked = [BOB, ANA];
      el(view.root, 'button.disc-refresh').click(); await settle();
      expect(tileKeys(view.root)).toEqual([]);
      expect(host.writes()).toEqual([]);
    } finally { view.close(); }
  });

  it('the maker menu closes when focus leaves it, and focus stays where it went', async () => {
    const host = fakeHost({ heard: [card('a', 'Expense splitter', ANA)], contacts: ana });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'a');
      await click(view.root, 'By Ana');
      await openMenu(view.root);
      const item = el(view.root, '.disc-menu [role="menuitem"]');
      expect(document.activeElement).toBe(item);
      // Tab moves focus out, as a person makes it: a headless page may not fire focus events itself.
      const back = el(view.root, '.disc-back');
      back.focus();
      item.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: back }));
      await settle();
      expect(view.root.querySelector('.disc-menu')).toBe(null);
      expect(document.activeElement).toBe(back);
    } finally { view.close(); }
  });

  it('a page change closes the name form, so a later visit to the maker page opens without it', async () => {
    const host = fakeHost({ heard: [card('a', 'Expense splitter', ANA)], contacts: ana });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'a');
      await click(view.root, 'By Ana');
      await openMenu(view.root);
      await click(view.root, 'Rename');
      expect(view.root.querySelector('.disc-rename')).toBeTruthy();
      // One of their apps, then their page again.
      el(view.root, 'li.disc-app-row .disc-tile-open').click(); await settle();
      expect(text(el(view.root, '.disc-app-title'))).toBe('Expense splitter');
      await click(view.root, 'By Ana');
      expect(view.root.querySelector('.disc-rename')).toBe(null);
      expect(host.writes()).toEqual([]);
    } finally { view.close(); }
  });

  it('Back while a name saves: the saved name shows at once, and the maker page then opens without the form', async () => {
    const save = deferred();
    const host = fakeHost({ heard: [card('a', 'Expense splitter', ANA)], contacts: ana }, { 'contacts/set': () => save.promise });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'a');
      await click(view.root, 'By Ana');
      await openMenu(view.root);
      await click(view.root, 'Rename');
      const input = /** @type {HTMLInputElement} */ (el(view.root, '.disc-rename input'));
      input.value = 'Ana Lopez';
      input.dispatchEvent(new Event('input', { bubbles: true })); await settle();
      await click(view.root, 'Save');
      el(view.root, '.disc-back').click(); await settle();
      host.state.contacts = [{ did: ANA, name: 'Ana Lopez', saved: true }];
      save.resolve({ ok: true, contact: { name: 'Ana Lopez' } }); await settle();
      // The store saved the name, so the page the user went back to says so.
      expect(text(el(view.root, '.disc-app-maker'))).toBe('By Ana Lopez');
      await click(view.root, 'By Ana Lopez');
      expect(text(el(view.root, '.disc-person-id h2'))).toBe('Ana Lopez');
      expect(view.root.querySelector('.disc-rename')).toBe(null);
      expect(host.writes().map(call => call.type)).toEqual(['contacts/set']);
    } finally { save.resolve({ ok: false }); view.close(); }
  });

  it('a name save that fails, or may not have finished, after Back says so when the maker page opens again', async () => {
    for (const reply of [{ ok: false, outcomeKnown: true }, { ok: false, outcomeKnown: false }]) {
      const save = deferred();
      const host = fakeHost({ heard: [card('a', 'Expense splitter', ANA)], contacts: ana }, { 'contacts/set': () => save.promise });
      const view = mount({ send: host.send });
      try {
        await settle();
        await openTile(view.root, 'a');
        await click(view.root, 'By Ana');
        await openMenu(view.root);
        await click(view.root, 'Rename');
        const input = /** @type {HTMLInputElement} */ (el(view.root, '.disc-rename input'));
        input.value = 'Ana Lopez';
        input.dispatchEvent(new Event('input', { bubbles: true })); await settle();
        await click(view.root, 'Save');
        el(view.root, '.disc-back').click(); await settle();
        save.resolve(reply); await settle();
        // The page the user went back to keeps its words: the store kept the old name.
        expect(text(el(view.root, '.disc-app-maker'))).toBe('By Ana');
        await click(view.root, 'By Ana');
        if (reply.outcomeKnown) {
          // The form comes back as the user left it, with the line that says what failed.
          expect(text(el(view.root, '.disc-rename [role="alert"]'))).toBe('Peerd could not save the name. Try again.');
          expect(/** @type {HTMLInputElement} */ (el(view.root, '.disc-rename input')).value).toBe('Ana Lopez');
        } else {
          expect(view.root.querySelector('.disc-rename')).toBe(null);
          expect([...view.root.querySelectorAll('.disc-page p[role="status"]')].map(node => text(node)))
            .toContain('Peerd is not sure the name was saved. Check Contacts before you try again.');
        }
        expect(host.count('contacts/set')).toBe(1);
      } finally { save.resolve({ ok: false }); view.close(); }
    }
  });

  it('a block that runs while the page changes keeps its confirm, which comes back with the maker page and shows the outcome', async () => {
    const reply = deferred();
    const host = fakeHost({ heard: [card('a', 'Expense splitter', ANA), card('a2', 'Budget board', ANA)], contacts: ana },
      { 'dweb/peer-block': () => reply.promise });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'a');
      await click(view.root, 'By Ana');
      await openMenu(view.root);
      await click(view.root, 'Block Ana');
      await press(view.root, 'Block Ana');
      // A notification opens one of their apps while the block runs.
      view.set({ openKey: 'a2' }); await settle();
      expect(text(el(view.root, '.disc-app-title'))).toBe('Budget board');
      await click(view.root, 'By Ana');
      expect(button(el(view.root, '.disc-block-dialog'), 'Blocking…')?.disabled).toBe(true);
      reply.resolve({ ok: false, error: 'vault-locked' }); await settle();
      expect(text(el(view.root, '.disc-block-dialog [role="alert"]'))).toBe('Peerd could not block Ana. Try again.');
      expect(host.count('dweb/peer-block')).toBe(1);
    } finally { reply.resolve({ ok: false }); view.close(); }
  });

  it('Save stays off for the saved name, and Enter on it sends nothing', async () => {
    const host = fakeHost({ heard: [card('a', 'Expense splitter', ANA)], contacts: ana }, { 'contacts/set': () => ({ ok: true }) });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'a');
      await click(view.root, 'By Ana');
      await openMenu(view.root);
      await click(view.root, 'Rename');
      const form = el(view.root, '.disc-rename');
      expect(/** @type {HTMLInputElement} */ (el(form, 'input')).value).toBe('Ana');
      expect(button(form, 'Save')?.disabled).toBe(true);
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); await settle();
      expect(host.count('contacts/set')).toBe(0);
      expect(view.root.querySelector('.disc-rename')).toBe(form);
    } finally { view.close(); }
  });

  it('a lost rename reply stays unsure only until a read shows the name as the store saves it', async () => {
    const unsure = 'Peerd is not sure the name was saved. Check Contacts before you try again.';
    const host = fakeHost({ heard: [card('b', 'Trip planner', BOB)] }, { 'contacts/set': (message) => {
      // The store trims the name and collapses its inner spaces.
      host.state.contacts = [{ did: BOB, name: String(message.name).trim().replace(/\s+/g, ' '), saved: true }];
      return { ok: false, outcomeKnown: false };
    } });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'b');
      await click(view.root, `By ${shortKey(BOB)}`);
      await openMenu(view.root);
      await click(view.root, 'Add a name');
      const input = /** @type {HTMLInputElement} */ (el(view.root, '.disc-rename input'));
      input.value = 'Bob  Smith';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      m.redraw.sync();
      await pressOff(view.root, 'Save');
      await focusPoll();
      expect(text(el(view.root, '.disc-person-head h2'))).toBe('Bob Smith');
      expect(text(view.root).includes(unsure)).toBe(false);
      expect(host.count('contacts/set')).toBe(1);
    } finally { view.close(); }
  });

  it('makers blocked before this visit stay out of the grid, app pages and the offline grid, and come back after an unblock', async () => {
    const installed = card('a', 'Expense splitter', ANA);
    const bob = card('b', 'Trip planner', BOB);
    const host = fakeHost({
      heard: [installed, card('a2', 'Budget board', ANA), bob], library: [local('lib-a', installed), local('lib-b', bob)], blocked: [ANA],
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      expect(tileKeys(view.root)).toEqual(['b']);
      // A notification for their app opens no page.
      view.set({ openKey: 'a2' }); await settle();
      expect(view.root.querySelector('.disc-back')).toBe(null);
      // Offline, the grid lists the Library apps of other makers only, each with Open. Their app stays in the Library.
      host.state.running = false;
      await focusPoll();
      expect(tileKeys(view.root)).toEqual(['b']);
      expect(view.root.querySelector('.disc-yours')).toBe(null);
      // Unblocked in Contacts: their apps come back the next time peerd hears from them.
      host.state.running = true;
      host.state.blocked = [];
      await focusPoll();
      await focusPoll();
      expect(tileKeys(view.root).sort()).toEqual(['a', 'a2', 'b']);
    } finally { view.close(); }
  });

  it('a list read that started before the block cannot bring their apps back', async () => {
    /** @type {{promise: Promise<unknown>, resolve: (value: unknown) => void}[]} */ const reads = [];
    const host = fakeHost({ heard: [card('a', 'Ana app', ANA), card('b', 'Bob app', BOB)], contacts: ana }, {
      'dweb/blocked-peers': () => { const read = deferred(); reads.push(read); return read.promise; },
      'dweb/peer-block': () => ({ ok: true, durable: true, revision: 1 }),
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'a');
      await click(view.root, 'By Ana');
      await openMenu(view.root);
      await click(view.root, 'Block Ana');
      await click(view.root, 'Block Ana');
      expect(text(el(view.root, '.disc-blocked'))).toBe('Ana is blocked. You can undo this in Contacts.');
      // The read sent at mount answers now, from before the block.
      expect(reads.length).toBe(1);
      reads[0].resolve({ ok: true, blocked: [] }); await settle();
      expect(text(el(view.root, '.disc-blocked'))).toBe('Ana is blocked. You can undo this in Contacts.');
      await click(view.root, 'Discover');
      expect(tileKeys(view.root)).toEqual(['b']);
    } finally { for (const read of reads) read.resolve({ ok: false }); view.close(); }
  });

  it('a maker blocked in another tab takes an open page of their app with them', async () => {
    const host = fakeHost({ heard: [card('a', 'Ana app', ANA), card('b', 'Bob app', BOB)] });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'a');
      expect(text(el(view.root, '.disc-app-title'))).toBe('Ana app');
      host.state.blocked = [ANA];
      await focusPoll();
      expect(view.root.querySelector('.disc-back')).toBe(null);
      expect(tileKeys(view.root)).toEqual(['b']);
    } finally { view.close(); }
  });

  it('a contacts read that started before a saved name cannot undo it', async () => {
    /** @type {{promise: Promise<unknown>, resolve: (value: unknown) => void}[]} */ const lists = [];
    const host = fakeHost({ heard: [card('b', 'Trip planner', BOB)] }, {
      'contacts/list': () => { const read = deferred(); lists.push(read); return read.promise; },
      'contacts/set': () => ({ ok: true, contact: { did: BOB, name: 'Bob' } }),
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'b');
      await click(view.root, `By ${shortKey(BOB)}`);
      await openMenu(view.root);
      await click(view.root, 'Add a name');
      const input = /** @type {HTMLInputElement} */ (el(view.root, '.disc-rename input'));
      input.value = 'Bob';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      m.redraw.sync();
      await click(view.root, 'Save');
      expect(text(el(view.root, '.disc-person-head h2'))).toBe('Bob');
      // The read sent at mount answers now, from before the name was saved.
      expect(lists.length).toBe(1);
      lists[0].resolve({ ok: true, contacts: [] }); await settle();
      expect(text(el(view.root, '.disc-person-head h2'))).toBe('Bob');
    } finally { for (const read of lists) read.resolve({ ok: false }); view.close(); }
  });

  it('Add a name saves it for the full did and shows it at once; a failure keeps the form; an unknown outcome stays neutral', async () => {
    /** @type {unknown[]} */ const replies = [
      { ok: false, error: 'did-required' }, { ok: true, contact: { did: BOB, name: 'Bob' } }, { ok: false, outcomeKnown: false },
    ];
    const host = fakeHost({ heard: [card('b', 'Trip planner', BOB)] }, { 'contacts/set': (message) => {
      const reply = replies.shift();
      if (/** @type {{ok?:boolean}} */ (reply)?.ok) host.state.contacts = [{ did: BOB, name: String(message.name).trim(), saved: true }];
      return reply;
    } });
    const view = mount({ send: host.send });
    /** @param {string} value */
    const type = (value) => {
      const input = /** @type {HTMLInputElement} */ (el(view.root, '.disc-rename input'));
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      m.redraw.sync();
    };
    try {
      await settle();
      await openTile(view.root, 'b');
      await click(view.root, `By ${shortKey(BOB)}`);
      await openMenu(view.root);
      await click(view.root, 'Add a name');
      const input = el(view.root, '.disc-rename input');
      expect(document.activeElement).toBe(input);
      expect([input.getAttribute('placeholder'), text(el(view.root, '.disc-rename label'))]).toEqual(['Add a name…', 'Name']);
      // Contacts keeps at most 64 characters of a name, so the field takes no more.
      expect(/** @type {HTMLInputElement} */ (input).maxLength).toBe(64);
      expect(button(view.root, 'Save')?.disabled).toBe(true);
      // Escape leaves the form, back on the menu button.
      keydown(input, 'Escape'); await settle();
      expect(view.root.querySelector('.disc-rename')).toBe(null);
      expect(document.activeElement).toBe(el(view.root, '[data-maker-menu]'));
      await openMenu(view.root);
      await click(view.root, 'Add a name');
      type('  Bob  ');
      await pressOff(view.root, 'Save');
      expect(text(el(view.root, '.disc-rename [role="alert"]'))).toBe('Peerd could not save the name. Try again.');
      expect(document.activeElement).toBe(button(view.root, 'Save'));
      await pressOff(view.root, 'Save');
      expect(host.writes()).toEqual([{ type: 'contacts/set', did: BOB, name: 'Bob' }, { type: 'contacts/set', did: BOB, name: 'Bob' }]);
      expect(view.root.querySelector('.disc-rename')).toBe(null);
      expect(text(el(view.root, '.disc-person-head h2'))).toBe('Bob');
      expect(text(el(view.root, '.disc-person-id .type-small'))).toBe('Someone you know. You saved this name on this device.');
      expect(document.activeElement).toBe(el(view.root, '[data-maker-menu]'));
      // Renamed, and the reply is lost: the page says it is not sure until a read shows the name.
      await openMenu(view.root);
      await click(view.root, 'Rename');
      expect(/** @type {HTMLInputElement} */ (el(view.root, '.disc-rename input')).value).toBe('Bob');
      type('Bobby');
      await pressOff(view.root, 'Save');
      const unsure = 'Peerd is not sure the name was saved. Check Contacts before you try again.';
      expect(text(el(view.root, '.disc-page > p[role="status"]'))).toBe(unsure);
      expect(text(el(view.root, '.disc-person-head h2'))).toBe('Bob');
      host.state.contacts = [{ did: BOB, name: 'Bobby', saved: true }];
      await focusPoll();
      expect(text(el(view.root, '.disc-person-head h2'))).toBe('Bobby');
      expect(text(view.root).includes(unsure)).toBe(false);
      expect(host.count('contacts/set')).toBe(3);
    } finally { view.close(); }
  });
});

describe('home.discover keyboard focus', () => {
  const address = formatDwappUri({ did: ANA, hash: 'a'.repeat(64) });

  it('Turn on lands focus on the heading of the new root', async () => {
    const save = deferred();
    // The lease is still starting, as it is right after the choice, so the looking root stays.
    const host = fakeHost({ lease: 'starting' }, {
      'settings/update': () => save.promise,
      'state/get': () => ({ ok: true, state: { settings: { dwebChoiceMade: true, dwebEnabled: true } } }),
    });
    const view = mount({ send: host.send, enabled: false, reconcileState: async () => {} });
    try {
      await settle();
      await pressOff(view.root, 'Turn on');
      // The button is off while the choice saves, so focus fell to the body.
      expect(document.activeElement).toBe(document.body);
      save.resolve({ ok: true }); await settle();
      // home.js turns the view on once the choice is saved.
      view.set({ enabled: true }); await settle();
      const heading = el(view.root, 'h1');
      expect(document.activeElement).toBe(heading);
      expect(heading.getAttribute('tabindex')).toBe('-1');
    } finally { save.resolve({ ok: false }); view.close(); }
  });

  it('Try again lands on itself while still offline, and on Refresh once connected', async () => {
    /** @type {unknown[]} */ const starts = [{ ok: false, error: 'signaling: websocket error' }, { ok: true }];
    const host = fakeHost({ heard: [card('a', 'App', ANA)], running: false }, { 'dweb/base/start': () => starts.shift() });
    const view = mount({ send: host.send });
    try {
      await settle();
      await press(view.root, 'Try again');
      expect(document.activeElement).toBe(button(view.root, 'Try again'));
      host.state.running = true;
      await press(view.root, 'Try again');
      expect(text(el(view.root, '.disc-status-live'))).toBe('Connected to 3 people');
      expect(document.activeElement).toBe(view.root.querySelector('.disc-refresh'));
      expect(host.count('dweb/base/start')).toBe(2);
    } finally { view.close(); }
  });

  it('a failed Check link returns focus to the link; Show more lands on the first new tile; Back to a missing tile lands on the heading', async () => {
    const heard = Array.from({ length: 100 }, (_, i) => card(`app-${i}`, `App ${i}`, ANA));
    const inspect = deferred();
    const host = fakeHost({ heard }, { 'dweb/base/inspect-address': () => inspect.promise });
    const view = mount({ send: host.send });
    try {
      await settle();
      await click(view.root, 'Open a shared link');
      enterLink(view.root, address);
      await pressOff(view.root, 'Check link');
      // The button is off while the check runs, so focus fell to the body.
      expect(document.activeElement).toBe(document.body);
      inspect.resolve({ ok: false }); await settle();
      expect(text(el(view.root, '.disc-start-row [role="alert"]'))).toContain('Peerd could not check this app.');
      expect(document.activeElement).toBe(view.root.querySelector('.disc-start-form input'));
      await press(view.root, 'Show more');
      const keys = /** @type {string[]} */ (tileKeys(view.root));
      expect(keys.length).toBe(100);
      expect(document.activeElement).toBe(view.root.querySelector(`[data-key="${keys[96]}"] .disc-tile-open`));
      // Back from the page of a card that left the heard list meanwhile.
      await openTile(view.root, keys[0]);
      host.state.heard = heard.slice(1);
      await focusPoll();
      await click(view.root, 'Discover');
      expect(document.activeElement).toBe(el(view.root, 'h1'));
      // The maker page adds rows the same way.
      await openTile(view.root, keys[1]);
      await click(view.root, `By ${shortKey(ANA)}`);
      await press(view.root, 'Show more');
      const rows = [...view.root.querySelectorAll('li.disc-app-row')].map(row => row.getAttribute('data-key'));
      expect(rows.length).toBe(99);
      expect(document.activeElement).toBe(view.root.querySelector(`[data-key="${rows[96]}"] .disc-tile-open`));
      expect(host.writes().map(call => call.type)).toEqual(['dweb/base/inspect-address']);
    } finally { inspect.resolve({ ok: false }); view.close(); }
  });
});

describe('home.discover entry points', () => {
  it('openKey: a heard app opens from any page; one not heard yet waits for the next read, and any navigation drops it', async () => {
    const both = () => [card('a', 'App A', ANA), card('b', 'App B', BOB)];
    let cleared = 0;
    /**
     * @param {ReturnType<typeof fakeHost>} host @param {Partial<Attrs>} [extra]
     * @returns {ReturnType<typeof mount>}
     */
    const mountKeyed = (host, extra = {}) => {
      /** @type {ReturnType<typeof mount>|null} */ let view = null;
      view = mount({ send: host.send, onOpenKey: () => { cleared++; if (view) view.attrs.openKey = null; }, ...extra });
      return view;
    };

    const heard = fakeHost({ heard: both() });
    let view = mountKeyed(heard, { openKey: 'b' });
    try {
      await settle();
      expect(text(el(view.root, '.disc-app-title'))).toBe('App B');
      expect(document.activeElement).toBe(view.root.querySelector('.disc-back'));
      expect(cleared).toBe(1);
      await click(view.root, 'Discover');
      expect(view.root.querySelector('.disc-back')).toBe(null);
      expect(cleared).toBe(1);
    } finally { view.close(); }

    // Not heard on the first read: the request is dropped, so a card heard
    // later never swaps out the page the user opened meanwhile.
    const late = fakeHost({ heard: [card('a', 'App A', ANA)] });
    view = mountKeyed(late, { openKey: 'b' });
    try {
      await settle();
      expect(view.root.querySelector('.disc-back')).toBe(null);
      expect(cleared).toBe(2);
      await openTile(view.root, 'a');
      late.state.heard = both();
      await focusPoll(); await settle();
      expect(text(el(view.root, '.disc-app-title'))).toBe('App A');
      expect(cleared).toBe(2);
    } finally { view.close(); }

    // Already heard: the click opens that page at once from another app's
    // page, with no extra read.
    const shown = fakeHost({ heard: both() });
    view = mountKeyed(shown);
    try {
      await settle();
      await openTile(view.root, 'a');
      const reads = shown.count('dweb/base/heard');
      view.set({ openKey: 'b' }); await settle();
      expect(text(el(view.root, '.disc-app-title'))).toBe('App B');
      expect(document.activeElement).toBe(view.root.querySelector('.disc-back'));
      expect(shown.count('dweb/base/heard')).toBe(reads);
      expect(cleared).toBe(3);
    } finally { view.close(); }

    // Not heard yet while on a sub-page: the first read after the click
    // answers it there too, and it hears the app.
    const sub = fakeHost({ heard: [card('a', 'App A', ANA)] });
    view = mountKeyed(sub);
    try {
      await settle();
      await openTile(view.root, 'a');
      sub.state.heard = both();
      view.set({ openKey: 'b' }); await settle();
      expect(text(el(view.root, '.disc-app-title'))).toBe('App B');
      expect(document.activeElement).toBe(view.root.querySelector('.disc-back'));
      expect(cleared).toBe(4);
    } finally { view.close(); }

    // Not heard yet on the root: the bell can name a card heard after the
    // last poll, so the request starts its own read, which answers it.
    const mounted = fakeHost({ heard: [card('a', 'App A', ANA)] });
    view = mountKeyed(mounted);
    try {
      await settle();
      const reads = mounted.count('dweb/base/heard');
      mounted.state.heard = both();
      view.set({ openKey: 'b' }); await settle();
      expect(text(el(view.root, '.disc-app-title'))).toBe('App B');
      expect(mounted.count('dweb/base/heard')).toBe(reads + 1);
      expect(cleared).toBe(5);
    } finally { view.close(); }

    // A read already in flight started before the request, so the next read answers it.
    const early = deferred();
    /** @type {unknown[]} */ const replies = [];
    let heardNow = [card('a', 'App A', ANA)];
    const racing = fakeHost({}, { 'dweb/base/heard': () => replies.length ? replies.shift() : { ok: true, apps: heardNow } });
    view = mountKeyed(racing);
    try {
      await settle();
      replies.push(early.promise);
      window.dispatchEvent(new Event('focus'));
      view.set({ openKey: 'b' });
      heardNow = both();
      early.resolve({ ok: true, apps: [card('a', 'App A', ANA)] }); await settle();
      expect(text(el(view.root, '.disc-app-title'))).toBe('App B');
      expect(cleared).toBe(6);
    } finally { early.resolve({ ok: false }); view.close(); }

    // The user opens a page before that read lands: the request is dropped
    // right then, and their page stays when the read lands.
    const held = deferred();
    let hold = false;
    const slow = fakeHost({}, { 'dweb/base/heard': () => hold ? held.promise : { ok: true, apps: [card('a', 'App A', ANA)] } });
    view = mountKeyed(slow);
    try {
      await settle();
      hold = true;
      view.set({ openKey: 'b' }); await settle();
      expect(cleared).toBe(6);
      await openTile(view.root, 'a');
      expect(cleared).toBe(7);
      held.resolve({ ok: true, apps: both() }); await settle();
      expect(text(el(view.root, '.disc-app-title'))).toBe('App A');
      expect(cleared).toBe(7);
    } finally { held.resolve({ ok: false }); view.close(); }

    const off = fakeHost({ heard: [card('a', 'App A', ANA)] });
    view = mountKeyed(off, { enabled: false, openKey: 'a' });
    try {
      await settle();
      expect(view.root.querySelector('.disc-back')).toBe(null);
      expect(off.calls.length).toBe(0);
      expect(cleared).toBe(7);
    } finally { view.close(); }
  });

  it('openKey: a failed first read after the click drops the request, so a later good read opens nothing', async () => {
    let cleared = 0;
    const host = fakeHost({ heard: [card('a', 'App A', ANA)] });
    /** @type {ReturnType<typeof mount>|null} */ let view = null;
    view = mount({ send: host.send, onOpenKey: () => { cleared++; if (view) view.attrs.openKey = null; } });
    try {
      await settle();
      host.state.heardFails = true;
      view.set({ openKey: 'b' }); await settle();
      expect(cleared).toBe(1);
      expect(view.root.querySelector('.disc-back')).toBe(null);
      host.state.heardFails = false;
      host.state.heard = [card('a', 'App A', ANA), card('b', 'App B', BOB)];
      await focusPoll();
      expect(tileKeys(view.root).sort()).toEqual(['a', 'b']);
      expect(view.root.querySelector('.disc-back')).toBe(null);
      expect(cleared).toBe(1);
    } finally { view.close(); }
  });

  it('openKey: with a share-link receipt held, a heard app opens from the restored page and the receipt stays', async () => {
    const address = formatDwappUri({ did: ANA, hash: 'a'.repeat(64) });
    let cleared = 0;
    const host = fakeHost({ heard: [card('b', 'App B', BOB)] });
    sessionStorage.setItem(KEY, address);
    /** @type {ReturnType<typeof mount>|null} */ let view = null;
    view = mount({
      send: host.send, openKey: 'b', onOpenKey: () => { cleared++; if (view) view.attrs.openKey = null; },
    }, { keepReceipt: true });
    try {
      await settle();
      expect(text(el(view.root, '.disc-app-title'))).toBe('App B');
      expect(document.activeElement).toBe(view.root.querySelector('.disc-back'));
      expect(cleared).toBe(1);
      expect(sessionStorage.getItem(KEY)).toBe(address);
      // Back and Check link still reach the receipt, as before.
      await click(view.root, 'Discover');
      expect(text(el(view.root, '.disc-start-row.is-open [role="status"]'))).toBe(RECEIPT_HELD);
      await click(view.root, 'Check link');
      expect(text(el(view.root, '.disc-app-title'))).toBe('Unnamed app');
      expect(text(panel(view.root))).toContain(UNKNOWN_INSTALL);
      expect(host.writes().length).toBe(0);
    } finally { view.close(); sessionStorage.removeItem(KEY); }
  });

  it('openKey: a key heard by a read in flight before the request opens nothing after the user opens a page', async () => {
    const both = () => [card('a', 'App A', ANA), card('b', 'App B', BOB)];
    let cleared = 0;
    const early = deferred();
    const late = deferred();
    /** @type {unknown[]} */ const replies = [];
    const host = fakeHost({}, { 'dweb/base/heard': () => replies.length ? replies.shift() : { ok: true, apps: [card('a', 'App A', ANA)] } });
    /** @type {ReturnType<typeof mount>|null} */ let view = null;
    view = mount({ send: host.send, onOpenKey: () => { cleared++; if (view) view.attrs.openKey = null; } });
    try {
      await settle();
      replies.push(early.promise, late.promise);
      window.dispatchEvent(new Event('focus'));
      view.set({ openKey: 'b' });
      // The read in flight hears App B, but it started before the request.
      early.resolve({ ok: true, apps: both() }); await settle();
      expect(view.root.querySelector('.disc-back')).toBe(null);
      expect(cleared).toBe(0);
      await openTile(view.root, 'a');
      expect(cleared).toBe(1);
      expect(text(el(view.root, '.disc-app-title'))).toBe('App A');
      late.resolve({ ok: true, apps: both() }); await settle();
      expect(text(el(view.root, '.disc-app-title'))).toBe('App A');
    } finally { early.resolve({ ok: false }); late.resolve({ ok: false }); view.close(); }
  });

  it('openKey: a read that lands before the next redraw keeps the page the user just opened', async () => {
    const held = deferred();
    let hold = false;
    let cleared = 0;
    const first = card('a', 'App A', ANA);
    const host = fakeHost({}, {
      'dweb/base/heard': () => hold ? held.promise : { ok: true, apps: [first] },
    });
    /** @type {ReturnType<typeof mount>|null} */ let view = null;
    view = mount({ send: host.send, onOpenKey: () => { cleared++; if (view) view.attrs.openKey = null; } });
    try {
      await settle();
      hold = true;
      view.set({ openKey: 'b' }); await settle();
      expect(cleared).toBe(0);
      // No redraw between this click and the reply: settleKey must check the route.
      el(view.root, '[data-key="a"] .disc-tile-open').click();
      held.resolve({ ok: true, apps: [first, card('b', 'App B', BOB)] });
      await settle();
      expect(text(el(view.root, '.disc-app-title'))).toBe('App A');
      expect(cleared).toBe(1);
    } finally { held.resolve({ ok: false }); view.close(); }
  });
});

describe('home.discover browser shell: status, search, link dialog, list and notifications', () => {
  const layoutKey = 'peerd.discover.layout';
  /**
   * Run a case in browser-shell mode, then put the page back.
   * @param {'pictures'|'list'} layout @param {() => Promise<void>} run
   */
  const inShell = async (layout, run) => {
    const root = document.documentElement;
    const shell = root.getAttribute('data-shell');
    const prior = localStorage.getItem(layoutKey);
    root.dataset.shell = 'browser';
    localStorage.setItem(layoutKey, layout);
    try { await run(); } finally {
      if (shell === null) root.removeAttribute('data-shell'); else root.dataset.shell = shell;
      if (prior === null) localStorage.removeItem(layoutKey); else localStorage.setItem(layoutKey, prior);
    }
  };
  /** @param {ParentNode} root */
  const dialog = (root) => /** @type {HTMLDialogElement|null} */ (root.querySelector('dialog.disc-link-dialog'));
  /** @param {ParentNode} root @param {string} value */
  const typeLink = (root, value) => {
    const input = /** @type {HTMLInputElement} */ (el(root, '.disc-link-form input'));
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    m.redraw.sync();
  };
  /** The cells of one list row, as text. @param {ParentNode} root @param {string} key */
  const cells = (root, key) => [...el(root, `tr[data-key="${CSS.escape(key)}"]`).children].slice(1, 5).map(text);
  /** @param {ParentNode} root */
  const rowKeys = (root) => [...root.querySelectorAll('.disc-list tbody tr')].map(row => row.getAttribute('data-key') ?? '');
  /**
   * A notifications feed a case owns.
   * @param {{id:string, kind:string, key?:string, title:string, body:string, link:string}[]} entries
   */
  const fakeFeed = (entries) => {
    let items = entries.map(entry => ({ ts: 1, seen: false, ...entry }));
    /** @type {Set<() => void>} */ const subs = new Set();
    return {
      list: () => items,
      unseen: () => items.filter(item => !item.seen).length,
      /** @param {() => void} cb */
      subscribe: (cb) => { subs.add(cb); return () => subs.delete(cb); },
      markAllSeen: () => { items = items.map(item => ({ ...item, seen: true })); for (const cb of subs) cb(); },
      subscribers: () => subs.size,
    };
  };

  it('shows no status row while connected, and one line for each problem', () => inShell('pictures', async () => {
    const app = card('one', 'App one', ANA);
    const host = fakeHost({ heard: [app] });
    const view = mount({ send: host.send });
    try {
      await settle();
      // Connected with apps: no counts line and no manual refresh.
      expect([view.root.querySelector('.disc-status'), view.root.querySelector('.disc-refresh'), view.root.querySelector('.disc-view > .error')])
        .toEqual([null, null, null]);
      expect(text(view.root).includes('Connected to')).toBe(false);
      expect(libraryLine(view.root)).toBe(null);
      // A failed heard read: the error line, and still no status row.
      host.state.heardFails = true;
      await focusPoll();
      expect(text(el(view.root, '.disc-view > .error'))).toBe('Peerd could not check for new apps. Try again in a moment.');
      expect(view.root.querySelector('.disc-status')).toBe(null);
      host.state.heardFails = false;
      // A failed Library read: the Library note.
      host.state.libraryFails = true;
      await focusPoll();
      expect(text(/** @type {Element} */ (libraryLine(view.root)))).toContain('Peerd could not refresh your Library.');
      expect(view.root.querySelector('.disc-status')).toBe(null);
      expect(host.writes()).toEqual([]);
    } finally { view.close(); }
  }));

  it('offline: one line with Try again, and the list draws Library apps with no count', () => inShell('list', async () => {
    const kept = card('kept', 'Kept app', ANA, { peopleSharing: 4, size: 2048 });
    const host = fakeHost({ heard: [kept], library: [local('l-kept', kept)], lease: 'failed', running: false });
    const view = mount({ send: host.send });
    try {
      await settle();
      expect(text(el(view.root, '.disc-status-live'))).toBe('Peer network is offline');
      expect([...el(view.root, '.disc-status').querySelectorAll('button')].map(text)).toEqual(['Try again']);
      // The layout switch stays, and the list is the table.
      const group = el(view.root, '.disc-layout');
      expect([group.getAttribute('aria-label'), ...[...group.querySelectorAll('button')].map(node => `${node.getAttribute('aria-label')}:${node.title}:${node.getAttribute('aria-pressed')}`)])
        .toEqual(['Layout', 'Grid view:Grid view:false', 'List view:List view:true']);
      expect(rowKeys(view.root)).toEqual(['kept']);
      // Offline cannot check sharing counts, so the cell shows Could not check (never blank).
      expect(cells(view.root, 'kept')[1]).toBe('Could not check');
      expect(tileAction(view.root, 'kept')).toBe('Open');
      el(view.root, 'button[aria-label="Grid view"]').click(); await settle();
      expect([localStorage.getItem(layoutKey), view.root.querySelector('.disc-list')]).toEqual(['pictures', null]);
      expect(host.writes()).toEqual([]);
    } finally { view.close(); }
  }));

  it('search has its own clear button, a result count, and the slash key', () => inShell('pictures', async () => {
    const host = fakeHost({ heard: [card('one', 'Budget', ANA), card('two', 'Trip planner', BOB)] });
    const view = mount({ send: host.send });
    try {
      await settle();
      const input = /** @type {HTMLInputElement} */ (el(view.root, 'input.disc-search'));
      const said = () => [...view.root.querySelectorAll('.disc-view > p.sr-only[role="status"]')].map(text).filter(Boolean);
      expect([input.placeholder, view.root.querySelector('.disc-search-clear'), said()]).toEqual(['Search apps and games', null, []]);
      // "/" moves focus to the field when no field has it.
      input.blur();
      const slash = new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true });
      document.body.dispatchEvent(slash);
      expect([document.activeElement === input, slash.defaultPrevented]).toEqual([true, true]);
      // In the field "/" is text.
      const typed = new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true });
      input.dispatchEvent(typed);
      expect(typed.defaultPrevented).toBe(false);
      search(view.root, 'Budget');
      expect(said()).toEqual(['1 result']);
      const clear = el(view.root, '.disc-search-clear');
      expect(clear.getAttribute('aria-label')).toBe('Clear search');
      clear.click(); await settle();
      expect([input.value, view.root.querySelector('.disc-search-clear'), document.activeElement === input, said()]).toEqual(['', null, true, []]);
      search(view.root, 'zzzz');
      expect(said()).toEqual(['No matching apps. Try another name, person or activity.']);
      // Under a dialog the page is inert, so "/" does nothing there.
      search(view.root, '');
      input.blur();
      await click(view.root, 'Open a shared link');
      /** @type {HTMLElement} */ (document.activeElement).blur();
      const under = new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true });
      document.body.dispatchEvent(under);
      expect(under.defaultPrevented).toBe(false);
      expect(host.writes()).toEqual([]);
    } finally { view.close(); }
  }));

  it('Open a shared link opens a dialog: a bad link says so there, a good link opens the app page', () => inShell('pictures', async () => {
    const address = formatDwappUri({ did: ANA, hash: 'a'.repeat(64) });
    const target = immutableAppRoot(address);
    const host = fakeHost({ heard: [card('one', 'App one', BOB)] }, {
      'dweb/base/inspect-address': () => ({ ok: true, summary: { ...target, name: 'Linked app', decodedBytes: 3, containsWasm: false } }),
    });
    const view = mount({ send: host.send });
    try {
      await settle();
      expect(dialog(view.root)).toBe(null);
      await press(view.root, 'Open a shared link');
      const box = /** @type {HTMLDialogElement} */ (dialog(view.root));
      expect([box.open, text(el(box, 'h2')), box.querySelectorAll('input').length]).toEqual([true, 'Open a shared link', 1]);
      expect(document.activeElement).toBe(box.querySelector('input'));
      // The header button keeps its place under the dialog, and the old row is not drawn.
      expect([!!view.root.querySelector('[data-paste-link]'), view.root.querySelector('.disc-start-form')]).toEqual([true, null]);
      expect([...el(box, '.pd-dialog-foot').querySelectorAll('button')].map(node => [text(node), node.className, node.disabled]))
        .toEqual([['Cancel', 'secondary', false], ['View app', 'primary', true]]);
      expect([text(box).includes('tour'), el(box, 'input').getAttribute('placeholder')?.includes('demo')]).toEqual([false, false]);
      typeLink(view.root, 'not a link');
      await click(box, 'View app');
      expect(text(el(box, '.disc-link-error')).length > 0).toBe(true);
      expect([el(box, 'input').getAttribute('aria-invalid'), host.count('dweb/base/inspect-address'), !!dialog(view.root)]).toEqual(['true', 0, true]);
      // Cancel closes it and keeps the typed link for the next open.
      await click(box, 'Cancel');
      expect(dialog(view.root)).toBe(null);
      await click(view.root, 'Open a shared link');
      expect([/** @type {HTMLInputElement} */ (el(view.root, '.disc-link-form input')).value, text(el(view.root, '.disc-link-error'))]).toEqual(['not a link', '']);
      // Escape closes it too.
      /** @type {HTMLDialogElement} */ (dialog(view.root)).dispatchEvent(new Event('cancel', { cancelable: true })); await settle();
      expect(dialog(view.root)).toBe(null);
      await click(view.root, 'Open a shared link');
      typeLink(view.root, address);
      await click(view.root, 'View app');
      expect([dialog(view.root), text(el(view.root, '.disc-app-title')), host.count('dweb/base/inspect-address')]).toEqual([null, 'Linked app', 1]);
      // Back returns to the page, not under the dialog.
      await click(view.root, 'Discover');
      expect([dialog(view.root), document.activeElement === view.root.querySelector('[data-paste-link]')]).toEqual([null, true]);
      expect(host.writes().map(call => call.type)).toEqual(['dweb/base/inspect-address']);
    } finally { view.close(); }
  }));

  it('the link dialog shows the check while it runs, and the peer network note when it is off', () => inShell('pictures', async () => {
    const address = formatDwappUri({ did: ANA, hash: 'a'.repeat(64) });
    /** @type {ReturnType<typeof deferred<unknown>>} */ const reply = deferred();
    const host = fakeHost({}, { 'dweb/base/inspect-address': () => reply.promise });
    let view = mount({ send: host.send });
    try {
      await settle();
      await click(view.root, 'Open a shared link');
      typeLink(view.root, address);
      await click(view.root, 'View app');
      expect(text(el(view.root, '.disc-link-status'))).toBe('Checking the link. Peerd downloads the app and checks every file…');
      expect(button(view.root, 'View app')?.disabled).toBe(true);
      reply.resolve({ ok: false }); await settle();
      expect(text(el(view.root, '.disc-link-error'))).toContain('Peerd could not check this app.');
      expect(text(el(view.root, '.disc-link-status'))).toBe('');
      view.close();

      const off = fakeHost();
      view = mount({ send: off.send, enabled: false });
      await click(view.root, 'Open a shared link');
      expect(view.root.querySelectorAll('li.disc-start-row').length).toBe(2);
      expect(text(el(view.root, '.disc-link-note'))).toBe('Turn on the peer network first.');
      typeLink(view.root, address);
      expect(button(view.root, 'View app')?.disabled).toBe(true);
      expect(off.calls.length).toBe(0);
    } finally { reply.resolve({ ok: false }); view.close(); }
  }));

  it('a held receipt locks the link dialog: only View app leaves it, to the page of that install', () => inShell('pictures', async () => {
    const address = formatDwappUri({ did: ANA, hash: 'a'.repeat(64) });
    sessionStorage.setItem(KEY, address);
    const host = fakeHost({ heard: [card('one', 'App one', BOB)] });
    const view = mount({ send: host.send }, { keepReceipt: true });
    try {
      await settle();
      // The receipt opens its page, with no dialog over it.
      expect([dialog(view.root), !!view.root.querySelector('.disc-back')]).toEqual([null, true]);
      await click(view.root, 'Discover');
      expect(dialog(view.root)).toBe(null);
      await click(view.root, 'Open a shared link');
      const box = /** @type {HTMLDialogElement} */ (dialog(view.root));
      expect(text(el(box, '.disc-link-status'))).toBe(RECEIPT_HELD);
      expect([/** @type {HTMLInputElement} */ (el(box, 'input')).disabled, /** @type {HTMLInputElement} */ (el(box, 'input')).value]).toEqual([true, address]);
      expect([box.querySelector('.pd-dialog-close'), [...box.querySelectorAll('button')].map(text)]).toEqual([null, ['View app']]);
      box.dispatchEvent(new Event('cancel', { cancelable: true })); await settle();
      expect(dialog(view.root)?.open).toBe(true);
      await click(box, 'View app');
      expect([dialog(view.root), !!view.root.querySelector('.disc-back')]).toEqual([null, true]);
      expect(host.writes()).toEqual([]);
    } finally { view.close(); sessionStorage.removeItem(KEY); }
  }));

  it('a held receipt does not lock the link dialog while the peer network is off: Cancel closes it', () => inShell('pictures', async () => {
    const address = formatDwappUri({ did: ANA, hash: 'a'.repeat(64) });
    sessionStorage.setItem(KEY, address);
    const host = fakeHost();
    const view = mount({ send: host.send, enabled: false }, { keepReceipt: true });
    try {
      await settle();
      const box = /** @type {HTMLDialogElement} */ (dialog(view.root));
      expect(/** @type {HTMLInputElement} */ (el(box, 'input')).disabled).toBe(true);
      expect([...el(box, '.pd-dialog-foot').querySelectorAll('button')].map(node => [text(node), node.disabled]))
        .toEqual([['Cancel', false], ['View app', true]]);
      await click(box, 'Cancel');
      expect(dialog(view.root)).toBe(null);
      expect(button(view.root, 'Turn on')?.disabled).toBe(false);
      expect(sessionStorage.getItem(KEY)).toBe(address);
      expect(host.calls.length).toBe(0);
    } finally { view.close(); sessionStorage.removeItem(KEY); }
  }));

  it('list: Made by sorts, and the count words are true', () => inShell('list', async () => {
    const zero = card('zero', 'Alpha', BOB, { peopleSharing: 0, size: 2048 });
    const some = card('some', 'Beta', ANA, { peopleSharing: 5, size: 4096 });
    const unknown = card('unknown', 'Gamma', CARL);
    const version = card('version', 'Beta two', CARL, { basedOn: { publisher: ANA, dwappId: 'some', versionId: null }, peopleSharing: 9 });
    const host = fakeHost({ heard: [zero, some, unknown, version], contacts: [{ did: ANA, name: 'Ana', saved: true }] });
    const view = mount({ send: host.send });
    try {
      await settle();
      const table = el(view.root, 'table.disc-list');
      expect(table.getAttribute('aria-label')).toBe('Apps and versions');
      expect([...table.querySelectorAll('thead th')].map(th => [text(th), !!th.querySelector('button')]))
        .toEqual([['App', true], ['Made by', true], ['People sharing', true], ['Size', true], ['Updated', true], ['Action', false]]);
      // Made by, people sharing, size, updated.
      expect(cells(view.root, 'some')).toEqual(['Ana', '59 in another version', '4 KB', '']);
      expect(cells(view.root, 'zero')).toEqual([shortKey(BOB), 'Nobody sharing now', '2 KB', '']);
      expect(cells(view.root, 'unknown')).toEqual([shortKey(CARL), 'Could not check', '', '']);
      expect(text(table).includes('You know them')).toBe(false);
      expect(text(table).includes('Unavailable')).toBe(false);
      expect(view.root.querySelector('tr[data-key="some"] .app-mark')?.getAttribute('style')).toContain('37px');
      // A saved name sorts before a key, and keys sort by their text.
      const byKey = [[shortKey(BOB), 'zero'], [shortKey(CARL), 'unknown']].sort(([a], [b]) => a.localeCompare(b)).map(([, id]) => id);
      await click(table, 'Made by');
      expect([el(table, 'th:nth-child(2)').getAttribute('aria-sort'), rowKeys(view.root)]).toEqual(['ascending', ['some', ...byKey]]);
      await click(table, 'Made by');
      expect([el(table, 'th:nth-child(2)').getAttribute('aria-sort'), rowKeys(view.root)]).toEqual(['descending', [...byKey.reverse(), 'some']]);
      await click(view.root, '1 other version');
      expect(text(el(view.root, '.disc-child .disc-tile-open'))).toBe(`${shortKey(CARL)}’s version`);
      expect(host.writes()).toEqual([]);
    } finally { view.close(); }
  }));

  it('unread notifications: a count button opens the list, and an app item opens its page', () => inShell('pictures', async () => {
    const app = card('one', 'App one', ANA);
    const feed = fakeFeed([
      { id: 'n1', kind: 'app', key: 'one', title: 'New app to install', body: 'App one', link: 'discover' },
      { id: 'n2', kind: 'peer', key: BOB, title: 'New peer connected', body: 'Bob', link: 'network' },
    ]);
    const host = fakeHost({ heard: [app] });
    const view = mount({ send: host.send, notifications: feed });
    try {
      await settle();
      const opener = el(view.root, '[data-notifs]');
      expect([opener.getAttribute('aria-label'), text(opener), opener.getAttribute('aria-expanded'), view.root.querySelector('.disc-notifs-list')])
        .toEqual(['Notifications, 2 new', '2', 'false', null]);
      opener.focus(); opener.click(); await settle();
      const rows = [...el(view.root, '.disc-notifs-list').querySelectorAll('.pd-menu-row')];
      expect(rows.map(row => [row.tagName, text(row)])).toEqual([['BUTTON', 'New app to installApp one'], ['DIV', 'New peer connectedBob']]);
      // The list is open, so the items stay unread and the button stays.
      expect(feed.unseen()).toBe(2);
      // Escape closes it. The items are then read, so the button goes and focus lands on the heading.
      el(view.root, '.disc-notifs').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); await settle();
      expect([feed.unseen(), view.root.querySelector('[data-notifs]'), document.activeElement === view.root.querySelector('h1')]).toEqual([0, null, true]);
      expect(host.writes()).toEqual([]);
    } finally { view.close(); }
    expect(feed.subscribers()).toBe(0);

    const again = fakeFeed([{ id: 'n3', kind: 'app', key: 'one', title: 'New app to install', body: 'App one', link: 'discover' }]);
    const next = mount({ send: host.send, notifications: again });
    try {
      await settle();
      el(next.root, '[data-notifs]').click(); await settle();
      await click(next.root, 'New app to installApp one');
      expect([text(el(next.root, '.disc-app-title')), again.unseen()]).toEqual(['App one', 0]);
      await click(next.root, 'Discover');
      expect(next.root.querySelector('[data-notifs]')).toBe(null);
    } finally { next.close(); }
  }));

  it('no unread notification: no button. Plain Chrome draws none either', async () => {
    const host = fakeHost({ heard: [card('one', 'App one', ANA)] });
    await inShell('pictures', async () => {
      const view = mount({ send: host.send, notifications: fakeFeed([]) });
      try { await settle(); expect(view.root.querySelector('.disc-notifs')).toBe(null); } finally { view.close(); }
    });
    const feed = fakeFeed([{ id: 'n1', kind: 'app', key: 'one', title: 'New app to install', body: 'App one', link: 'discover' }]);
    const view = mount({ send: host.send, notifications: feed });
    try {
      await settle();
      expect([view.root.querySelector('.disc-notifs'), !!view.root.querySelector('.disc-status'), feed.subscribers()]).toEqual([null, true, 0]);
    } finally { view.close(); }
  });
});

describe('home.discover routes', () => {
  /**
   * Discover as Home mounts it: Home holds the route tail and one history
   * entry for each page. `go` is a move that Home makes (Back, Forward, or a
   * fragment update): `entry` is the history entry that it lands on.
   * @param {Partial<Attrs> & {send: Attrs['send']}} initial @param {Parameters<typeof mount>[1]} [options]
   */
  const mountRouted = (initial, options) => {
    /** @type {{tail:string, replace:boolean}[]} */ const moves = [];
    const history = { entry: 0, last: 0 };
    /** @type {ReturnType<typeof mount>|null} */ let view = null;
    const mounted = mount({
      route: '', routeMemory: new Map(), entryKey: () => `entry-${history.entry}`,
      onRoute: (tail, how) => {
        moves.push({ tail, replace: how?.replace === true });
        if (!how?.replace) history.entry = ++history.last;
        if (view) view.attrs.route = tail;
      },
      ...initial,
    }, options);
    view = mounted;
    return {
      ...mounted, moves, history,
      /** @param {string} tail @param {number} [entry] a new entry when left out */
      go: async (tail, entry) => {
        history.entry = entry ?? ++history.last;
        mounted.set({ route: tail });
        await settle();
      },
    };
  };
  /** @param {ParentNode} root */
  const title = (root) => root.querySelector('.disc-app-title')?.textContent ?? null;
  /** @param {ParentNode} root */
  const searchText = (root) => /** @type {HTMLInputElement} */ (el(root, 'input.disc-search')).value;
  /** @param {ParentNode} root */
  const pressedPill = (root) => root.querySelector('.disc-pill[aria-pressed="true"]')?.textContent ?? null;
  const both = () => [card('a', 'App A', ANA), card('b', 'App B', BOB)];
  /** The shared apps on the root, in a fixed order. @param {ParentNode} root */
  const shown = (root) => tileKeys(root).sort();

  it('a page that opens tells Home its tail; a tail from Home opens its page and tells Home nothing', async () => {
    const host = fakeHost({ heard: both() });
    const view = mountRouted({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'a');
      expect([title(view.root), view.moves]).toEqual(['App A', [{ tail: 'app/a', replace: false }]]);
      el(view.root, '.disc-app-maker button, button.disc-app-maker').click(); await settle();
      expect(view.moves.at(-1)).toEqual({ tail: `maker/${encodeURIComponent(ANA)}`, replace: false });
      await click(view.root, 'App A');
      expect([title(view.root), view.moves.at(-1)]).toEqual(['App A', { tail: 'app/a', replace: false }]);
      await click(view.root, 'Discover');
      expect([title(view.root), view.moves.at(-1), view.moves.length]).toEqual([null, { tail: '', replace: false }, 4]);

      await view.go('app/b');
      expect(title(view.root)).toBe('App B');
      await view.go(`maker/${encodeURIComponent(BOB)}`);
      expect([title(view.root), text(el(view.root, '.disc-person-id h2'))]).toEqual([null, shortKey(BOB)]);
      expect(text(el(view.root, '.disc-back'))).toContain('Discover');
      await view.go('');
      expect([view.root.querySelector('.disc-back'), shown(view.root)]).toEqual([null, ['a', 'b']]);
      await view.go('starter/csv-lab');
      expect([view.root.querySelector('.disc-back'), shown(view.root), view.moves.at(-1), view.moves.length])
        .toEqual([null, ['a', 'b'], { tail: '', replace: true }, 5]);
    } finally { view.close(); }
  });

  it('a tail that names no page here shows the root and corrects the address without a new entry', async () => {
    const host = fakeHost({ heard: both() });
    const view = mountRouted({ send: host.send });
    try {
      await settle();
      await view.go('app/gone');
      expect([title(view.root), shown(view.root), view.moves]).toEqual([null, ['a', 'b'], [{ tail: '', replace: true }]]);
      await view.go('link');
      expect([view.root.querySelector('.disc-back'), view.moves.at(-1), view.moves.length]).toEqual([null, { tail: '', replace: true }, 2]);
    } finally { view.close(); }
  });

  it('a reload on an app page waits for the reads, then shows the app', async () => {
    const heard = deferred();
    const host = fakeHost({}, { 'dweb/base/heard': () => heard.promise });
    const view = mountRouted({ send: host.send, route: 'app/b' });
    try {
      await settle();
      expect([title(view.root), text(el(view.root, '[role="status"]'))]).toEqual([null, 'Loading…']);
      heard.resolve({ ok: true, apps: both() });
      await until(() => title(view.root) === 'App B');
      expect(view.moves).toEqual([]);
    } finally { view.close(); }
  });

  it('Back returns the search, the filter and the scroll of its entry; a new entry for the root has none', async () => {
    const heard = Array.from({ length: 12 }, (_, i) => card(`app-${i}`, `App ${i}`, didOf(10 + i), { description: `A small app number ${i}.` }));
    const scroller = document.createElement('div');
    scroller.className = 'home-content';
    scroller.style.cssText = 'height:160px;overflow:auto';
    document.body.append(scroller);
    const view = mountRouted({ send: fakeHost({ heard }).send }, { parent: scroller });
    try {
      await settle();
      search(view.root, 'App');
      scroller.scrollTop = 240;
      await openTile(view.root, 'app-5');
      expect([title(view.root), scroller.scrollTop, view.history.entry]).toEqual(['App 5', 0, 1]);
      // Back to the entry of the root.
      await view.go('', 0);
      expect([title(view.root), searchText(view.root), scroller.scrollTop]).toEqual([null, 'App', 240]);
      // Forward to the app page, then the Discover tile: a new entry.
      await view.go('app/app-5', 1);
      expect(title(view.root)).toBe('App 5');
      await view.go('');
      expect([title(view.root), searchText(view.root), pressedPill(view.root), scroller.scrollTop]).toEqual([null, '', 'All', 0]);

      await click(view.root, 'From people you know');
      expect(pressedPill(view.root)).toBe('From people you know');
      const rootEntry = view.history.entry;
      await view.go('app/app-5');
      await view.go('', rootEntry);
      expect(pressedPill(view.root)).toBe('From people you know');
      await view.go('app/app-5', rootEntry + 1);
      await view.go('');
      expect(pressedPill(view.root)).toBe('All');
      expect(view.moves).toEqual([{ tail: 'app/app-5', replace: false }]);
    } finally { view.close(); scroller.remove(); }
  });

  it('a return to Discover from another section restores the root of that entry', async () => {
    const host = fakeHost({ heard: both() });
    const routeMemory = new Map();
    const first = mountRouted({ send: host.send, routeMemory });
    try {
      await settle();
      search(first.root, 'App B');
      // Home shows the Library: this view goes with no route change.
    } finally { first.close(); }
    const back = mountRouted({ send: host.send, routeMemory });
    try {
      await settle();
      expect([searchText(back.root), tileKeys(back.root)]).toEqual(['App B', ['b']]);
    } finally { back.close(); }
  });

  it('hand-off: a link opens the link form with the link and checks it; the link is never in the route', async () => {
    const address = formatDwappUri({ did: ANA, hash: 'c'.repeat(64) });
    const target = immutableAppRoot(address);
    const checked = deferred();
    const host = fakeHost({ heard: both() }, { 'dweb/base/inspect-address': () => checked.promise });
    let taken = 0;
    /** @type {ReturnType<typeof mountRouted>|null} */ let view = null;
    view = mountRouted({ send: host.send, handoff: { link: address }, onHandoff: () => { taken++; if (view) view.attrs.handoff = null; } });
    try {
      await until(() => host.count('dweb/base/inspect-address') === 1);
      expect(/** @type {HTMLInputElement} */ (el(view.root, '.disc-start-form input')).value).toBe(address);
      expect([taken, view.moves]).toEqual([1, []]);
      checked.resolve({ ok: true, summary: { ...target, name: 'Linked app', decodedBytes: 3, fileCount: 1, entryFile: 'index.html', containsWasm: false } });
      await until(() => title(view?.root ?? document) === 'Linked app');
      expect([taken, host.count('dweb/base/inspect-address')]).toEqual([1, 1]);
      expect(view.moves).toEqual([{ tail: 'link', replace: false }]);
      await click(view.root, 'Discover');
      expect(view.moves.map(move => move.tail)).toEqual(['link', '']);
      expect(host.writes().map(call => call.type)).toEqual(['dweb/base/inspect-address']);
    } finally { view.close(); }
  });

  it('hand-off: a search fills the search field, from an inner page too, and is taken once', async () => {
    const host = fakeHost({ heard: both() });
    let taken = 0;
    /** @type {ReturnType<typeof mountRouted>|null} */ let view = null;
    const onHandoff = () => { taken++; if (view) view.attrs.handoff = null; };
    view = mountRouted({ send: host.send, handoff: { query: 'App B' }, onHandoff });
    try {
      await settle();
      expect([searchText(view.root), tileKeys(view.root), taken, view.moves]).toEqual(['App B', ['b'], 1, []]);
      await openTile(view.root, 'b');
      view.set({ handoff: { query: 'App A' } }); await settle();
      expect([title(view.root), searchText(view.root), tileKeys(view.root), taken]).toEqual([null, 'App A', ['a'], 2]);
      expect(view.moves.map(move => move.tail)).toEqual(['app/b', '']);
    } finally { view.close(); }
  });

  it('hand-off: with the peer network off it stays with Home until the network is on', async () => {
    const app = card('a', 'App A', ANA);
    const host = fakeHost({ heard: both(), library: [local('local-a', app)] });
    let taken = 0;
    /** @type {ReturnType<typeof mountRouted>|null} */ let view = null;
    const onHandoff = () => { taken++; if (view) view.attrs.handoff = null; };
    view = mountRouted({ send: host.send, enabled: false, route: 'app/a', handoff: { query: 'App B' }, onHandoff });
    try {
      await until(() => title(view?.root ?? document) === 'App A');
      expect([taken, view.moves]).toEqual([0, []]);
      view.set({ enabled: true }); await settle();
      expect([taken, searchText(view.root), view.moves.map(move => move.tail)]).toEqual([1, 'App B', ['']]);
    } finally { view.close(); }
  });

  it('network off: the page of a Library app opens from local reads only; the root of this view stays the start list', async () => {
    const app = card('a', 'App A', ANA);
    const host = fakeHost({ heard: both(), library: [local('local-a', app)] }, { 'apps/open': () => ({ ok: true }) });
    const view = mountRouted({ send: host.send, enabled: false, route: 'app/a' });
    try {
      await until(() => title(view.root) === 'App A');
      expect(button(panel(view.root), 'Open')?.disabled).toBe(false);
      await view.go(`maker/${encodeURIComponent(ANA)}`);
      expect(text(el(view.root, '.disc-person-id h2'))).toBe(shortKey(ANA));
      expect(text(el(view.root, '.disc-app-list'))).toContain('App A');
      // An app that this computer does not hold has no page with the network off.
      await view.go('app/b');
      await until(() => view.moves.length === 1);
      expect([view.moves, title(view.root), !!view.root.querySelector('[data-network-choice="enable"]')])
        .toEqual([[{ tail: '', replace: true }], null, true]);
      expect([...new Set(host.calls.map(call => call.type))].sort())
        .toEqual(['apps/list', 'contacts/list', 'dweb/app-local-changes', 'dweb/blocked-peers']);
    } finally { view.close(); }
  });

  it('network turned off on an app page: the page stays, and Add to Library is off with the reason', async () => {
    const host = fakeHost({ heard: both() });
    const view = mountRouted({ send: host.send, route: 'app/b' });
    try {
      await until(() => title(view.root) === 'App B');
      expect(button(view.root, 'Add to Library')?.disabled).toBe(false);
      view.set({ enabled: false }); await settle();
      expect([title(view.root), button(view.root, 'Add to Library')?.disabled]).toEqual(['App B', true]);
      expect(text(panel(view.root))).toContain('Turn on the peer network first.');
      // No new prompt and no steps: only the reason and the helper line.
      expect([...panel(view.root).querySelectorAll('button')].map(node => text(node).trim())).toEqual(['Add to Library']);
      expect(view.moves).toEqual([]);
    } finally { view.close(); }
  });

  it('a held install receipt decides the page at mount and replaces the tail with link', async () => {
    const address = formatDwappUri({ did: ANA, hash: 'd'.repeat(64) });
    sessionStorage.setItem(KEY, address);
    const host = fakeHost({ heard: both() });
    const view = mountRouted({ send: host.send }, { keepReceipt: true });
    try {
      await settle();
      expect(view.moves).toEqual([{ tail: 'link', replace: true }]);
      expect(text(view.root)).toContain(UNKNOWN_INSTALL);
      expect(JSON.stringify(view.moves).includes(address)).toBe(false);
    } finally { view.close(); sessionStorage.removeItem(KEY); }
  });
});

describe('home.discover app page in the browser shell', () => {
  /** @param {() => Promise<void>} run */
  const inBrowserShell = async (run) => {
    const root = document.documentElement;
    const shell = root.getAttribute('data-shell');
    root.dataset.shell = 'browser';
    try { await run(); } finally {
      if (shell === null) root.removeAttribute('data-shell'); else root.dataset.shell = shell;
    }
  };
  /** @param {ParentNode} root */
  const stats = (root) => root.querySelector('.disc-stats')?.textContent ?? null;
  /** The buttons of the panel: label, and whether it is the primary one. @param {ParentNode} root */
  const actions = (root) => [...panel(root).querySelectorAll('.disc-panel-actions button')]
    .map(node => [text(node).trim(), node.classList.contains('primary')]);
  const source = card('source', 'Trip planner', BOB, { peopleSharing: 3, size: 64000 });
  const version = card('version', 'Routes', ANA, {
    basedOn: { publisher: BOB, dwappId: 'source', versionId: null }, peopleSharing: 0, changes: 'Adds stops.', size: 68000,
  });

  it('an app without a picture is one column: title, description, stats, the action and one helper line', () => inBrowserShell(async () => {
    const app = card('a', 'Expense splitter', ANA, { description: 'Split shared costs.', size: 48213, peopleSharing: 12 });
    const host = fakeHost({ heard: [app] });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'a');
      expect(view.root.querySelector('.disc-picture')).toBe(null);
      expect(el(view.root, '.disc-detail-content').classList.contains('disc-detail-content--text')).toBe(true);
      expect([...view.root.querySelectorAll('h1')].map(text)).toEqual(['Expense splitter']);
      expect(el(view.root, '.disc-app-head .app-mark').style.getPropertyValue('--app-mark-size')).toBe('56px');
      expect(text(el(view.root, 'p.disc-app-desc'))).toBe('Split shared costs.');
      expect(stats(view.root)).toBe('12 people sharing · 48 KB');
      // No steps and no status sentence before the install.
      expect(view.root.querySelector('.disc-steps')).toBe(null);
      expect(el(view.root, '.disc-offer').querySelector('strong')).toBe(null);
      expect(actions(view.root)).toEqual([['Add to Library', true]]);
      expect([...view.root.querySelectorAll('.disc-offer .disc-footnote')].map(text)).toEqual(['People can get a copy from you after you add this app.']);
      // The safety sections stay on the page, after the summary.
      expect([...view.root.querySelectorAll('.disc-details > .disc-section h3')].map(text)).toEqual(['What to know', 'The app says it']);
      expect(view.root.querySelector('.disc-side .disc-safety')).toBe(null);
      expect(button(view.root, 'Technical details')).toBeTruthy();
      expect(host.writes()).toEqual([]);
    } finally { view.close(); }
  }));

  it('an app with a local picture has the picture pane next to the summary', () => inBrowserShell(async () => {
    const app = card('a', 'Expense splitter', ANA, { size: 48213, peopleSharing: 2 });
    const thumbnail = document.createElement('canvas').toDataURL();
    const host = fakeHost({ heard: [app], library: [{ ...local('local-a', app), thumbnail }] });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'a');
      expect(el(view.root, '.disc-detail-content > .disc-picture .app-picture img').getAttribute('src')).toBe(thumbnail);
      expect(el(view.root, '.disc-detail-content').classList.contains('disc-detail-content--text')).toBe(false);
      // The picture is never the icon.
      expect(view.root.querySelector('.disc-app-head .app-mark img')).toBe(null);
    } finally { view.close(); }
  }));

  it('the stats line always shows a sharing state: people, checking, nobody, or could not check', () => inBrowserShell(async () => {
    const checking = deferred();
    const checkingCard = card('checking', 'Checking', CARL, { size: 590000 });
    const host = fakeHost({ heard: [
      card('one', 'One', ANA, { size: 608000, peopleSharing: 1 }), card('none', 'None', BOB, { size: 590000, peopleSharing: 0 }),
      checkingCard, card('bare', 'Bare', CARL),
    ] }, {
      'dweb/base/check-sharing': (message) => message.uri === checkingCard.uri
        ? checking.promise
        : { ok: true, count: message.uri === `peerd://${BOB}/none-v1` ? 0 : null },
    });
    const view = mount({ send: host.send });
    /** @param {string} key */
    const statsOf = async (key) => {
      await openTile(view.root, key);
      const line = stats(view.root);
      await click(view.root, 'Discover');
      return line;
    };
    try {
      await settle();
      expect([await statsOf('one'), await statsOf('none'), await statsOf('checking'), await statsOf('bare')])
        .toEqual(['1 person sharing · 608 KB', 'Nobody sharing now · 590 KB', 'Checking · 590 KB', 'Could not check']);
      await openTile(view.root, 'checking');
      expect(!!view.root.querySelector('.disc-stats .peerd-spinner')).toBe(true);
      checking.resolve({ ok: true, count: null });
      await settle();
      expect([stats(view.root), !!view.root.querySelector('.disc-stats .peerd-spinner')]).toEqual(['Could not check · 590 KB', false]);
      await click(view.root, 'Discover');
      await openTile(view.root, 'none');
      expect(text(view.root).includes('We see nobody sharing this now')).toBe(false);
    } finally { view.close(); }
  }));

  it('the steps show while an install runs, then the installed app has Open and Manage', () => inBrowserShell(async () => {
    const app = card('a', 'Expense splitter', ANA, { size: 48213, peopleSharing: 2 });
    /** @type {ReturnType<typeof deferred<unknown>>} */ const install = deferred();
    const host = fakeHost({ heard: [app] }, {
      'dweb/base/install': async () => {
        const res = await install.promise;
        if (/** @type {any} */ (res)?.ok) host.state.library = [local(/** @type {any} */ (res).app.id, app)];
        return res;
      },
      'apps/open': () => ({ ok: true }),
    });
    /** @type {string[]} */ const managed = [];
    let library = 0;
    const view = mount({ send: host.send, onManage: (id) => { managed.push(id); }, onLibrary: () => { library++; } });
    try {
      await settle();
      await openTile(view.root, 'a');
      expect(view.root.querySelector('.disc-steps')).toBe(null);
      await pressOff(view.root, 'Add to Library');
      expect([...panel(view.root).querySelectorAll('.disc-step')].map(step => step.className.split(' ').at(-1))).toEqual(['is-done', 'is-working', 'is-pending']);
      install.resolve({ ok: true, app: { id: 'local-a' } });
      await until(() => !!view.root.querySelector('.disc-installed'));
      expect(view.root.querySelector('.disc-steps')).toBe(null);
      expect(text(el(view.root, '.disc-panel .disc-installed'))).toBe('Added. Expense splitter is now in your Library.');
      expect(document.activeElement).toBe(el(view.root, '.disc-panel .disc-installed'));
      expect(actions(view.root)).toEqual([['Open', true], ['Manage', false]]);
      expect(button(panel(view.root), 'Open')?.querySelector('svg')).toBe(null);
      expect(view.root.querySelector('.pd-switch')).toBe(null);
      await click(view.root, 'Manage');
      expect([managed, library]).toEqual([['local-a'], 0]);
      await click(view.root, 'Open');
      expect(host.writes().at(-1)).toEqual({ type: 'apps/open', appId: 'local-a' });
    } finally { view.close(); }
  }));

  it('a failed install shows the steps with Try again', () => inBrowserShell(async () => {
    const host = fakeHost({ heard: [card('a', 'Expense splitter', ANA, { peopleSharing: 2 })] }, { 'dweb/base/install': () => ({ ok: false }) });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'a');
      await press(view.root, 'Add to Library');
      expect([...panel(view.root).querySelectorAll('.disc-step')].map(step => step.className.split(' ').at(-1))).toEqual(['is-done', 'is-failed', 'is-pending']);
      expect(actions(view.root)).toEqual([['Try again', true]]);
    } finally { view.close(); }
  }));

  it('a version nobody shares: See original first when the original is heard, and a helper line that names a real list', () => inBrowserShell(async () => {
    const host = fakeHost({ heard: [source, version] }, { 'dweb/base/install': () => ({ ok: false, outcomeKnown: false }) });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'source');
      el(view.root, 'button.disc-version').click(); await settle();
      expect(text(el(view.root, '.disc-app-maker'))).toBe(`${shortKey(ANA)}’s version`);
      expect(stats(view.root)).toBe('Nobody sharing now · 68 KB');
      expect(actions(view.root)).toEqual([['See original', true], ['Try to add it', false]]);
      expect([...view.root.querySelectorAll('.disc-offer .disc-footnote')].map(text)).toEqual(['No one is sharing this version now. Try another below.']);
      expect(text(view.root).includes('Another version of this app is in your Library')).toBe(false);
      await click(view.root, 'See original');
      expect(text(el(view.root, '.disc-app-maker'))).toBe(`Original by ${shortKey(BOB)}`);
      expect(actions(view.root)).toEqual([['Add to Library', true]]);
      el(view.root, 'button.disc-version').click(); await settle();
      await click(view.root, 'Try to add it');
      expect(host.writes().map(message => message.dwappId)).toEqual(['version']);
      expect(text(panel(view.root))).toContain(UNKNOWN_INSTALL);
    } finally { view.close(); }
  }));

  it('a version nobody shares, with no other version that people share: one button and no pointer to a list', () => inBrowserShell(async () => {
    const lone = card('lone', 'Notes', CARL, { peopleSharing: 0, size: 1000 });
    const host = fakeHost({ heard: [{ ...source, peopleSharing: 0 }, version, lone] });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'lone');
      expect(view.root.querySelector('.disc-versions')).toBe(null);
      expect(actions(view.root)).toEqual([['Try to add it', true]]);
      expect([...view.root.querySelectorAll('.disc-offer .disc-footnote')].map(text)).toEqual(['You can add it when someone who has it is online.']);
      await click(view.root, 'Discover');
      // The list is on the page, but no version in it has people who share it.
      await openTile(view.root, 'source');
      el(view.root, 'button.disc-version').click(); await settle();
      expect(actions(view.root)).toEqual([['See original', true], ['Try to add it', false]]);
      expect([...view.root.querySelectorAll('.disc-offer .disc-footnote')].map(text)).toEqual(['You can add it when someone who has it is online.']);
    } finally { view.close(); }
  }));

  it('What is different shows only without the Compare versions list', () => inBrowserShell(async () => {
    // The original is not heard, so the page has no list.
    const host = fakeHost({ heard: [{ ...version, peopleSharing: 4 }] });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'version');
      expect(view.root.querySelector('.disc-versions')).toBe(null);
      expect(text(el(view.root, '.disc-changes p'))).toBe('Adds stops.');
    } finally { view.close(); }
  }));
});

describe('home.discover link page layout and tab title', () => {
  /** @param {() => Promise<void>} run */
  const inBrowserShell = async (run) => {
    const root = document.documentElement;
    const shell = root.getAttribute('data-shell');
    root.dataset.shell = 'browser';
    try { await run(); } finally {
      if (shell === null) root.removeAttribute('data-shell'); else root.dataset.shell = shell;
    }
  };
  /** The buttons of the panel: label, and whether it is the primary one. @param {ParentNode} root */
  const actions = (root) => [...root.querySelectorAll('.disc-offer .disc-panel-actions button')]
    .map(node => [text(node).trim(), node.classList.contains('primary')]);
  const hash = 'd'.repeat(64);
  const address = formatDwappUri({ did: ANA, hash });
  const summary = { ...immutableAppRoot(address), name: 'Linked app', decodedBytes: 48213, fileCount: 1, entryFile: 'index.html', containsWasm: false };
  const heardCard = card('linked', 'Linked app', ANA, { version_id: hash, uri: `peerd://${ANA}/${hash}`, description: 'Splits a bill.', peopleSharing: 3 });
  const otherVersion = card('fork', 'Linked app two', BOB, {
    basedOn: { publisher: ANA, dwappId: 'linked', versionId: null }, changes: 'Adds tips.', peopleSharing: 1,
  });
  /** @param {ReturnType<typeof mount>} view */
  const openLink = async (view) => {
    await click(view.root, 'Open a shared link');
    const input = /** @type {HTMLInputElement} */ (el(view.root, '.disc-start-form input, .disc-link-form input'));
    input.value = address;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    m.redraw.sync();
    await click(view.root, button(view.root, 'View app') ? 'View app' : 'Check link');
    await settle();
  };

  for (const shell of ['plain', 'browser']) {
    const within = shell === 'browser' ? inBrowserShell : (/** @type {() => Promise<void>} */ run) => run();
    it(`${shell}: a pasted link opens a page with the app page layout; with no heard card it shows no description, count or versions`, () => within(async () => {
      const host = fakeHost({}, { 'dweb/base/inspect-address': () => ({ ok: true, summary }) });
      const view = mount({ send: host.send });
      try {
        await settle();
        await openLink(view);
        const page = el(view.root, '.disc-details');
        expect(text(el(page, '.disc-app-title'))).toBe('Linked app');
        // One column: a link has no picture on this computer before the add.
        expect(el(page, '.disc-detail-content').classList.contains('disc-detail-content--text')).toBe(true);
        expect(actions(view.root)).toEqual([['Add to Library', true]]);
        expect(text(el(page, '.disc-safety h3'))).toBe('What to know');
        expect(['.disc-app-desc', '.disc-versions', '.disc-changes', '.disc-offer .disc-sharing'].map(selector => page.querySelector(selector)))
          .toEqual([null, null, null, null]);
        if (shell === 'browser') {
          expect([...el(page, '.disc-detail-nav').querySelectorAll('button')].map(node => text(node).trim())).toEqual(['Discover', 'Share link']);
          expect([text(el(page, '.disc-byline')), text(el(page, '.disc-stats'))]).toEqual([`By ${shortKey(ANA)}`, 'Could not check · 48 KB']);
          expect(page.querySelector('.disc-side .disc-safety')).toBe(null);
        } else {
          expect(text(el(page, '[data-share-open]')).trim()).toBe('Share');
          expect(page.querySelector('.disc-side .disc-safety')).toBeTruthy();
        }
      } finally { view.close(); }
    }));

    it(`${shell}: a heard card with the same address adds its description, the count and the version list to the link page`, () => within(async () => {
      const host = fakeHost({ heard: [heardCard, otherVersion] }, {
        'dweb/base/inspect-address': () => ({ ok: true, summary }), 'dweb/base/install-address': () => ({ ok: false, error: 'refused' }),
      });
      const view = mount({ send: host.send });
      try {
        await settle();
        await openLink(view);
        const page = el(view.root, '.disc-details');
        expect(text(el(page, '.disc-app-desc'))).toBe('Splits a bill.');
        expect(page.querySelector('.disc-versions')).toBeTruthy();
        if (shell === 'browser') {
          expect([text(el(page, '.disc-byline')), text(el(page, '.disc-stats'))]).toEqual([`Original by ${shortKey(ANA)}`, '3 people sharing · 48 KB']);
          expect(page.querySelectorAll('.disc-compare .disc-version').length).toBe(2);
        } else {
          expect(text(el(page, '.disc-offer .disc-sharing'))).toBe('3 people sharing now');
        }
        // The link still decides the add: the page sends the link's install, never the card's.
        await click(view.root, 'Add to Library');
        expect(host.writes().map(call => call.type)).toEqual(['dweb/base/inspect-address', 'dweb/base/install-address']);
      } finally { view.close(); }
    }));
  }

  it('the tab title follows the app: name and saved maker, name only without one, and nothing after the page', async () => {
    /** @type {(string|null)[]} */ const titles = [];
    const host = fakeHost({
      heard: [card('a', 'App A', ANA), card('b', 'App B', BOB), card('mine', 'My app', SELF)],
      contacts: [{ did: ANA, name: 'Ana', saved: true }],
    }, { 'dweb/base/inspect-address': () => ({ ok: true, summary }) });
    const view = mount({ send: host.send, onTitle: (title) => { titles.push(title); } });
    try {
      await settle();
      expect(titles).toEqual([]);
      await openTile(view.root, 'a');
      await click(view.root, 'Discover');
      // A short key is no name, and the user's own app needs none.
      await openTile(view.root, 'b');
      await click(view.root, 'Discover');
      await openTile(view.root, 'mine');
      await click(view.root, 'Discover');
      await openLink(view);
      // The maker page is no app page.
      await click(view.root, 'By Ana');
      expect(titles).toEqual(['App A · Ana', null, 'App B', null, 'My app', null, 'Linked app · Ana', null]);
      await click(view.root, 'Linked app');
      expect(titles.at(-1)).toBe('Linked app · Ana');
      view.close();
      expect(titles.at(-1)).toBe(null);
    } finally { view.close(); }
  });

  it('the maker page in the browser shell: the back link of the shell, and Save is the primary action of the name form', () => inBrowserShell(async () => {
    const host = fakeHost({ heard: [card('a', 'Expense splitter', ANA)] });
    const view = mount({ send: host.send });
    try {
      await settle();
      await openTile(view.root, 'a');
      el(view.root, 'button.disc-app-maker').click(); await settle();
      expect(view.root.querySelector('.disc-back .disc-flip')).toBe(null);
      expect(el(view.root, '.disc-back').querySelector('svg')).toBeTruthy();
      el(view.root, '[data-maker-menu]').click(); await settle();
      await click(view.root, 'Add a name');
      expect(el(view.root, '.disc-rename button[type="submit"]').classList.contains('primary')).toBe(true);
    } finally { view.close(); }
  }));

  it('B32: install transfer connecting copy uses plain words instead of peer', () => {
    const label = transferLabel({ progress: { phase: 'connecting' } });
    expect(label.toLowerCase().includes('peer')).toBe(false);
    expect(label).toContain('sharing this app');
  });

  it('B34: featured preview fits the full screenshot with contain while grid previews keep cover', () => inBrowserShell(async () => {
    const links = ['/shared/coop.css', '/home/discover.css'].map((href) => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = href;
      document.head.appendChild(link);
      return link;
    });
    const host = document.createElement('div');
    host.className = 'disc-home disc-view';
    host.innerHTML = `<article class="disc-feature"><button class="disc-feature-art" type="button"><span class="app-picture"><img alt=""></span></button></article>`
      + `<div class="disc-grid"><article class="disc-card disc-tile"><div class="disc-picture"><span class="app-picture"><img alt=""></span></div></article></div>`;
    document.body.appendChild(host);
    try {
      await Promise.all(links.map((link) => link.sheet ? Promise.resolve() : new Promise((resolve) => {
        link.addEventListener('load', resolve, { once: true });
        link.addEventListener('error', resolve, { once: true });
      })));
      const featureImg = el(host, '.disc-feature-art > .app-picture > img');
      const gridImg = el(host, '.disc-grid .app-picture > img');
      expect(getComputedStyle(featureImg).objectFit).toBe('contain');
      expect(getComputedStyle(gridImg).objectFit).toBe('cover');
    } finally {
      host.remove();
      for (const link of links) link.remove();
    }
  }));
});
