// @ts-check
import m from '/vendor/mithril/mithril.js';
import { describe, it, expect } from '../../framework.js';
import { encodeDidKey } from '/shared/address/did.js';
import { StartSection } from '/home/start-section.js';
import { LibrarySection } from '/home/library-section.js';
import { opfsHelpers } from '/peerd-engine/opfs.js';

// Two apps, one favorited, distinct updatedAt so sort order is stable.
const FIXTURE = [
  { id: 'app-1', name: 'Calculator', tags: ['math'], entryFile: 'index.html',
    favorite: false, source: 'local', thumbnail: null, updatedAt: 2000 },
  { id: 'app-2', name: 'Snake Game', tags: ['game'], entryFile: 'index.html',
    favorite: true, source: 'local', thumbnail: null, updatedAt: 1000 },
];

/** @typedef {{ type: string } & Record<string, any>} Msg */
/** @typedef {Record<string, (msg: Msg) => any>} Overrides */
/** @typedef {((msg: Msg) => Promise<any>) & { calls: Msg[] }} FakeSend */

// Fake one-shot send(): records calls, answers apps/list with a CLONED
// fixture, lets a test override any route. Mirrors the denylist-view test.
/** @param {Overrides} [overrides] */
const makeSend = (overrides = {}) => {
  /** @type {Msg[]} */
  const calls = [];
  /** @type {FakeSend} */
  const send = Object.assign(
    /** @param {Msg} msg */
    async (msg) => {
      calls.push(msg);
      const override = overrides[msg.type];
      if (override) return override(msg);
      if (msg.type === 'apps/list') return { ok: true, apps: structuredClone(FIXTURE) };
      if (msg.type === 'apps/favorite') return { ok: true, app: { ...FIXTURE[0], favorite: msg.favorite } };
      if (msg.type === 'apps/rename') return { ok: true, app: { id: msg.appId, name: msg.name } };
      return { ok: true };
    },
    { calls },
  );
  return send;
};

const flush = async () => {
  await new Promise((r) => setTimeout(r, 0));
  m.redraw.sync();
};

// why: the view moves focus from inside its OWN requestAnimationFrame
// (focusLibraryAction), so awaiting a single frame races it - under CI load the
// test's frame can run first and read the pre-move element. Poll to a deadline
// instead. A genuine focus regression still fails the assertion that follows,
// just one budget later.
/**
 * @param {() => boolean} landed
 * @param {number} [budgetMs]
 */
const focusSettles = async (landed, budgetMs = 2000) => {
  const deadline = performance.now() + budgetMs;
  while (!landed() && performance.now() < deadline) {
    await new Promise((resolve) => { setTimeout(resolve, 16); });
  }
};

/** @param {string} action */
const focusedAction = (action) => () =>
  document.activeElement?.getAttribute('data-library-action') === action;

/** @param {() => boolean} done @param {number} [budgetMs] */
const until = async (done, budgetMs = 4000) => {
  const deadline = performance.now() + budgetMs;
  while (!done() && performance.now() < deadline) {
    await new Promise((resolve) => { setTimeout(resolve, 16); });
    m.redraw.sync();
  }
};

/**
 * @param {FakeSend} send
 * @param {{ dweb?: boolean, upload?: boolean, vaultLocked?: boolean, onRequireUnlock?: (scope?: 'agent'|'share'|'remove') => void,
 *   onDiscover?: () => void, onDetails?: (id: string) => void,
 *   manageId?: string | null, onManageShown?: () => void }} [attrs]
 */
const mountView = async (send, attrs = {}) => {
  const root = document.createElement('div');
  document.body.appendChild(root);
  m.mount(root, { view: () => m(LibrarySection, { send, ...attrs }) });
  await flush();
  return { root, unmount: () => { m.mount(root, null); root.remove(); } };
};

/** @param {ParentNode} root */
const names = (root) => [...root.querySelectorAll('.library-name')].map((n) => n.textContent);

// Find the first matching element whose text equals `text` — may be
// undefined (callers assert presence/absence).
/**
 * @param {ParentNode} root
 * @param {string} sel
 * @param {string} text
 * @returns {HTMLElement | undefined}
 */
const byText = (root, sel, text) =>
  /** @type {HTMLElement[]} */ ([...root.querySelectorAll(sel)]).find((b) => b.textContent === text);

// Query that asserts presence — a null here is a real test failure (same
// TypeError as the old direct .click()/.value access on a missing node).
/**
 * @template {HTMLElement} [T=HTMLElement]
 * @param {ParentNode} root
 * @param {string} sel
 * @param {new () => T} [_ctor]
 * @returns {T}
 */
const need = (root, sel, _ctor) => {
  const el = root.querySelector(sel);
  if (!el) throw new Error(`missing element: ${sel}`);
  return /** @type {T} */ (el);
};

// Open the Manage app dialog of the first card (or of one app).
/**
 * @param {ParentNode} root
 * @param {string} [appId]
 */
const openManage = async (root, appId) => {
  need(root, appId ? `[data-app-id="${appId}"] .library-kebab` : '.library-kebab').click();
  await flush();
};

/** @param {ParentNode} root */
const rowLabels = (root) => [...root.querySelectorAll('.library-manage .pd-menu-row')].map((row) => row.textContent);

const toastText = () => {
  const toast = document.getElementById('pd-toast');
  return toast && !toast.hidden ? toast.textContent : '';
};

// byText + click, asserting presence — mirrors the old `.find(...).click()`.
/**
 * @param {ParentNode} root
 * @param {string} sel
 * @param {string} text
 */
const clickText = (root, sel, text) => {
  const el = byText(root, sel, text);
  if (!el) throw new Error(`missing ${sel} with text: ${text}`);
  el.click();
};

describe('home.library', () => {
  it('renders saved apps, favorites first', async () => {
    const { root, unmount } = await mountView(makeSend());
    try {
      // Snake Game is favorited → sorts above the more-recently-updated Calculator.
      expect(names(root)).toEqual(['Snake Game', 'Calculator']);
    } finally { unmount(); }
  });
  it('shows the offline count, one overflow button and the maker in the browser', async () => {
    const page = document.documentElement;
    const previous = page.dataset.shell;
    const send = makeSend();
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      page.dataset.shell = 'browser';
      m.mount(root, { view: () => m(LibrarySection, { send }) });
      await flush();
      expect(need(root, '.library-heading p').textContent).toBe('2 apps available offline');
      expect(need(root, '.library-meta').textContent).toBe('You made this');
      expect(need(root, '.library-more').getAttribute('aria-label')).toBe('More actions');
      expect(root.querySelector('.library-refresh')).toBeFalsy();
      expect(root.querySelectorAll('.library-header button').length).toBe(1);
      let discovered = false;
      m.mount(root, { view: () => m(StartSection, { send, onDiscover: () => { discovered = true; } }) });
      await flush();
      expect(need(root, 'svg.start-wordmark').getAttribute('aria-label')).toBe('Peerd');
      expect(need(root, '.new-search').textContent).toBe('Search apps');
      expect(root.querySelector('input')).toBeFalsy();
      clickText(root, '.start-tile:last-child', 'Discover apps');
      expect(discovered).toBe(true);
    } finally {
      m.mount(root, null);
      root.remove();
      if (previous === undefined) delete page.dataset.shell;
      else page.dataset.shell = previous;
    }
  });

  it('rows show no star, no tag and no colored letter tile', async () => {
    const { root, unmount } = await mountView(makeSend());
    try {
      expect(root.querySelector('.library-star')).toBeFalsy();
      expect(root.querySelector('.library-tag')).toBeFalsy();
      expect(root.querySelector('.library-avatar')).toBeFalsy();
      expect(root.querySelectorAll('.library-card .app-mark--letter').length).toBe(2);
      expect(root.querySelector('.library-card')?.textContent?.includes('game')).toBe(false);
    } finally { unmount(); }
  });

  it('the overflow menu holds file import, Git import and the favorites filter', async () => {
    const { root, unmount } = await mountView(makeSend());
    try {
      const trigger = need(root, '.library-more', HTMLButtonElement);
      trigger.focus();
      trigger.click();
      await flush();
      const items = [...root.querySelectorAll('.library-menu button')];
      expect(items.map((item) => item.textContent)).toEqual(['Add from a file', 'Import from Git', 'Show favorites only']);
      expect(items.map((item) => item.getAttribute('role'))).toEqual(['menuitem', 'menuitem', 'menuitemcheckbox']);
      expect(document.activeElement?.textContent).toBe('Add from a file');
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      expect(document.activeElement?.textContent).toBe('Import from Git');
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await flush();
      await focusSettles(() => document.activeElement === trigger);
      expect(root.querySelector('.library-menu')).toBeFalsy();
      expect(document.activeElement).toBe(trigger);
    } finally { unmount(); }
  });

  it('imports a GitHub App from a discoverable Library form', async () => {
    const send = makeSend({
      'apps/import-git': (msg) => ({
        ok: true,
        record: { id: 'git-app', name: msg.name || 'Git App', entryFile: 'index.html' },
      }),
      'apps/open': () => ({ ok: true }),
    });
    const { root, unmount } = await mountView(send);
    try {
      need(root, '.library-more').click();
      await flush();
      clickText(root, '.library-menu button', 'Import from Git');
      await flush();
      const url = need(root, 'input[aria-label="Git repository URL"]', HTMLInputElement);
      const ref = need(root, 'input[aria-label="Git branch or tag"]', HTMLInputElement);
      const name = need(root, 'input[aria-label="Name for the imported app"]', HTMLInputElement);
      url.value = 'https://github.com/example/notes';
      ref.value = 'release';
      name.value = 'Shared Notes';
      url.dispatchEvent(new Event('input'));
      ref.dispatchEvent(new Event('input'));
      name.dispatchEvent(new Event('input'));
      await flush();
      clickText(root, 'button', 'Import');
      await flush();
      expect(send.calls.find((call) => call.type === 'apps/import-git')).toEqual({
        type: 'apps/import-git',
        url: 'https://github.com/example/notes',
        ref: 'release',
        name: 'Shared Notes',
      });
      expect(root.textContent).toContain('Imported Shared Notes from Git and opened it.');
    } finally { unmount(); }
  });

  it('adds a game from a picked folder: plain review, staged bytes, one small message, then open', async () => {
    const send = makeSend({
      'apps/import-files': (msg) => ({ ok: true, kind: 'app', id: 'game-app', name: msg.name }),
      'apps/open': () => ({ ok: true }),
    });
    const { root, unmount } = await mountView(send, { upload: true });
    let uploadId = '';
    try {
      need(root, '.library-more').click();
      await flush();
      clickText(root, 'button', 'Add a game');
      await flush();
      const wasm = Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
      const picked = new DataTransfer();
      picked.items.add(new File(['<title>Turtle Run</title><script src="https://cdn.example.com/x.js"></script>'], 'index.html'));
      picked.items.add(new File([wasm], 'game.wasm'));
      picked.items.add(new File(['x'], '.DS_Store'));
      const folder = need(root, 'input[aria-label="Game folder"]', HTMLInputElement);
      folder.files = picked.files;
      folder.dispatchEvent(new Event('change'));
      await until(() => !!root.querySelector('.library-upload-review'));
      const review = need(root, '.library-upload-review');
      expect(review.textContent).toContain('Turtle Run');
      expect(review.textContent).toContain('Runs offline in its own tab.');
      expect(review.textContent).toContain('These files came from your computer.');
      expect(review.textContent).toContain('loads code from the internet (cdn.example.com)');
      expect(review.textContent.includes('Comes with peerd')).toBe(false);
      const details = need(root, '.library-upload-details', HTMLDetailsElement);
      expect(details.open).toBe(false);
      expect(details.textContent).toContain('WebAssembly');
      expect(details.textContent).toContain('.DS_Store left out');
      clickText(root, 'button', 'Add to Library');
      await until(() => send.calls.some((call) => call.type === 'apps/open'));
      const add = send.calls.find((call) => call.type === 'apps/import-files');
      uploadId = add?.uploadId ?? '';
      expect(add).toEqual({ type: 'apps/import-files', uploadId, name: 'Turtle Run' });
      const staged = opfsHelpers(['peerd-app-uploads', uploadId]);
      expect((await staged.list()).map((file) => file.path).sort()).toEqual(['/game.wasm', '/index.html', '/peerd.json']);
      expect([...await staged.readBytes('game.wasm')]).toEqual([...wasm]);
      expect(JSON.parse(await staged.read('peerd.json')).runtime).toEqual({ schema: 1, target: 'browser-app', requires: ['wasm-core'] });
      expect(send.calls.find((call) => call.type === 'apps/open')).toEqual({ type: 'apps/open', appId: 'game-app' });
      expect(root.textContent).toContain('Added Turtle Run to your Library and opened it.');
    } finally {
      if (uploadId) await opfsHelpers(['peerd-app-uploads', uploadId]).nuke();
      unmount();
    }
  });

  it('offers Add a game only where the package allows it', async () => {
    const { root, unmount } = await mountView(makeSend());
    try {
      need(root, '.library-more').click();
      await flush();
      expect(byText(root, 'button', 'Add a game')).toBeFalsy();
      expect(byText(root, 'button', 'Import from Git')).toBeTruthy();
    } finally { unmount(); }
  });

  it('favorites-only filter hides non-favorites', async () => {
    const { root, unmount } = await mountView(makeSend());
    try {
      const filter = async () => {
        need(root, '.library-more').click();
        await flush();
        return /** @type {HTMLElement} */ (byText(root, '.library-menu button', 'Show favorites only'));
      };
      const off = await filter();
      expect(off.getAttribute('aria-checked')).toBe('false');
      off.click();
      await flush();
      expect(names(root)).toEqual(['Snake Game']);
      expect(root.querySelector('.library-menu')).toBeFalsy();
      const on = await filter();
      expect(on.getAttribute('aria-checked')).toBe('true');
      on.click();
      await flush();
      expect(names(root)).toEqual(['Snake Game', 'Calculator']);
    } finally { unmount(); }
  });

  it('the favorites filter with no favorite offers the full list', async () => {
    const plain = FIXTURE.map((app) => ({ ...app, favorite: false }));
    const { root, unmount } = await mountView(makeSend({ 'apps/list': () => ({ ok: true, apps: structuredClone(plain) }) }));
    try {
      need(root, '.library-more').click();
      await flush();
      clickText(root, '.library-menu button', 'Show favorites only');
      await flush();
      expect(need(root, '.empty-state h2').textContent).toBe('No favorites yet');
      clickText(root, '.empty-state button', 'Show all apps');
      await flush();
      expect(names(root).length).toBe(2);
    } finally { unmount(); }
  });

  it('the row button opens Manage app with every action for an app the user made', async () => {
    const { root, unmount } = await mountView(makeSend(), { dweb: true });
    try {
      const trigger = need(root, '.library-kebab', HTMLButtonElement);
      expect(trigger.getAttribute('aria-label')).toBe('More actions for Snake Game');
      trigger.focus();
      trigger.click();
      await flush();
      const dialog = need(root, 'dialog.library-manage', HTMLDialogElement);
      expect(dialog.open).toBe(true);
      expect(need(dialog, '.pd-dialog-title').textContent).toBe('Manage app');
      expect(need(dialog, '.library-manage-id > div').textContent).toBe('Snake GameYou made this');
      expect(rowLabels(root)).toEqual(['Share', 'Rename', 'History & Git', 'Export', 'Remove from favorites', 'Remove from Library']);
      expect(need(dialog, '.pd-menu-row--danger').textContent).toBe('Remove from Library');
      expect(root.querySelector('.pd-switch')).toBeFalsy();
      const done = need(dialog, '.pd-dialog-foot button.primary');
      expect(done.textContent).toBe('Done');
      done.click();
      await flush();
      expect(root.querySelector('dialog.library-manage')).toBeFalsy();
      expect(document.activeElement).toBe(trigger);
    } finally { unmount(); }
  });

  it('Manage app follows the app kind: details, share link, own version and size', async () => {
    const publisher = encodeDidKey(new Uint8Array(32));
    const version_id = 'a'.repeat(64);
    const dwapp_id = 'b'.repeat(64);
    const apps = [
      { ...FIXTURE[0], id: 'added', name: 'Notes', source: 'dweb', size: 4096,
        dweb: { dwapp_id, publisher, version_id, uri: `peerd://${publisher}/${version_id}` } },
      // Legacy starter record stays an ordinary Imported app with no special publisher trust.
      { ...FIXTURE[1], id: 'legacy-starter', name: 'Charts', source: 'imported', favorite: false, starterKey: 'csv-lab' },
    ];
    /** @type {string[]} */
    const opened = [];
    const send = makeSend({
      'apps/list': () => ({ ok: true, apps: structuredClone(apps) }),
      'contacts/list': () => ({ ok: true, contacts: [{ did: publisher, saved: true, name: 'Sam' }] }),
      'bootstrap/ready': () => ({ ok: true, featureLeases: { leases: { dweb: { status: 'active' } } } }),
      'dweb/distributed/info': () => ({ ok: true, running: true, announcedHashes: [version_id] }),
    });
    const { root, unmount } = await mountView(send, { dweb: true, onDetails: (id) => { opened.push(id); } });
    try {
      await openManage(root, 'added');
      expect(need(root, '.library-manage-id > div').textContent).toBe('NotesBy Sam \u00b7 Sharing \u00b7 4 KB');
      expect(rowLabels(root)).toEqual(['App details', 'Share link', 'Rename', 'Make your own version',
        'History & Git', 'Export', 'Add to favorites', 'Remove from Library']);
      clickText(root, '.pd-menu-row', 'App details');
      await flush();
      expect(opened).toEqual([dwapp_id]);
      expect(root.querySelector('dialog.library-manage')).toBeFalsy();
      await openManage(root, 'legacy-starter');
      expect(need(root, '.library-manage-id > div').textContent).toBe('ChartsImported');
      expect(rowLabels(root).includes('App details')).toBe(false);
      expect(rowLabels(root).includes('Make your own version')).toBe(false);
      need(root, '.pd-dialog-close').click();
      await flush();
      // The name opens the app page when the app has one, else the Manage dialog.
      need(root, '[data-app-id="added"] .library-identity').click();
      await flush();
      expect(opened).toEqual([dwapp_id, dwapp_id]);
      expect(root.querySelector('dialog.library-manage')).toBeFalsy();
      need(root, '[data-app-id="legacy-starter"] .library-identity').click();
      await flush();
      expect(need(root, '.library-manage-id > div').textContent).toBe('ChartsImported');
    } finally { unmount(); }
  });

  it('a named app opens its Manage dialog one time and tells the owner', async () => {
    let shown = 0;
    const { root, unmount } = await mountView(makeSend(), { manageId: 'app-1', onManageShown: () => { shown += 1; } });
    try {
      await flush();
      expect(need(root, '.library-manage-id > div').textContent).toBe('CalculatorYou made this');
      expect(shown).toBe(1);
      clickText(root, '.pd-dialog-foot button', 'Done');
      await flush();
      await flush();
      expect(root.querySelector('dialog.library-manage')).toBeFalsy();
      expect(shown).toBe(1);
    } finally { unmount(); }
  });

  it('Add to favorites dispatches apps/favorite and confirms with a toast', async () => {
    const send = makeSend();
    const { root, unmount } = await mountView(send);
    try {
      await openManage(root, 'app-1');
      clickText(root, '.pd-menu-row', 'Add to favorites');
      await flush();
      expect(send.calls.find((c) => c.type === 'apps/favorite'))
        .toEqual({ type: 'apps/favorite', appId: 'app-1', favorite: true });
      expect(toastText()).toBe('Added Calculator to favorites');
      await openManage(root, 'app-1');
      expect(rowLabels(root).includes('Remove from favorites')).toBe(true);
    } finally { unmount(); }
  });

  it('remove asks in a dialog, then dispatches apps/delete and shows a toast', async () => {
    const send = makeSend();
    const { root, unmount } = await mountView(send);
    try {
      const trigger = need(root, '.library-kebab', HTMLButtonElement);
      trigger.focus();
      trigger.click();
      await flush();
      clickText(root, '.pd-menu-row', 'Remove from Library');
      await flush();
      expect(root.querySelector('dialog.library-manage')).toBeFalsy();
      const dialog = need(root, 'dialog.library-remove', HTMLDialogElement);
      expect(need(dialog, '.pd-dialog-title').textContent).toBe('Remove Snake Game?');
      expect(need(dialog, '.pd-dialog-body').textContent).toBe('This removes the app from this computer.');
      expect([...dialog.querySelectorAll('.pd-dialog-foot button')].map((b) => `${b.className}:${b.textContent}`))
        .toEqual(['secondary:Cancel', 'primary:Remove']);
      expect(send.calls.some((c) => c.type === 'apps/delete')).toBe(false);
      clickText(dialog, '.pd-dialog-foot button', 'Remove');
      await flush();
      await focusSettles(focusedAction('open'));
      expect(send.calls.some((c) => c.type === 'apps/delete' && c.appId === 'app-2')).toBe(true);
      expect(toastText()).toBe('Removed Snake Game');
      expect(document.activeElement?.getAttribute('data-library-action')).toBe('open');
      expect(document.activeElement?.closest('.library-card')?.textContent).toContain('Calculator');
    } finally { unmount(); }
  });

  it('announces a failed delete and restores focus to the surviving card menu', async () => {
    const send = makeSend({
      'apps/delete': () => ({
        ok: false,
        code: 'dweb-unshare-failed',
        error: 'Could not stop sharing, so your Your copy is still on this computer. Try again when the dweb is available.',
      }),
    });
    const { root, unmount } = await mountView(send);
    try {
      const trigger = need(root, '.library-kebab', HTMLButtonElement);
      trigger.focus();
      trigger.click();
      await flush();
      clickText(root, '.pd-menu-row', 'Remove from Library');
      await flush();
      clickText(root, '.library-remove .pd-dialog-foot button', 'Remove');
      await flush();
      await focusSettles(focusedAction('more'));
      expect(root.querySelector('[role="alert"]')?.textContent).toContain('Your copy is still on this computer');
      expect(document.activeElement?.getAttribute('data-library-action')).toBe('more');
      expect(document.activeElement?.closest('.library-card')?.textContent).toContain('Snake Game');
    } finally { unmount(); }
  });

  it('a shared app says that the remove also stops sharing', async () => {
    const seeded = [{ id: 'app-9', name: 'Ping Pong', tags: ['dweb'], entryFile: 'index.html',
      favorite: false, source: 'local', thumbnail: null, updatedAt: 3000, shared: true }];
    const send = makeSend({ 'apps/list': () => ({ ok: true, apps: structuredClone(seeded) }) });
    const { root, unmount } = await mountView(send);
    try {
      await openManage(root);
      clickText(root, '.pd-menu-row', 'Remove from Library');
      await flush();
      expect(need(root, '.library-remove .pd-dialog-body').textContent)
        .toBe('This removes the app from this computer and stops sharing it. Other people keep their copies.');
      clickText(root, '.library-remove .pd-dialog-foot button', 'Remove');
      await flush();
      expect(send.calls.some((c) => c.type === 'apps/delete' && c.appId === 'app-9')).toBe(true);
    } finally { unmount(); }
  });

  it('Cancel and Escape close the remove dialog, send nothing and return focus', async () => {
    const send = makeSend();
    const { root, unmount } = await mountView(send);
    try {
      const trigger = need(root, '.library-kebab', HTMLButtonElement);
      for (const leave of ['cancel', 'escape']) {
        trigger.focus();
        trigger.click();
        await flush();
        clickText(root, '.pd-menu-row', 'Remove from Library');
        await flush();
        if (leave === 'cancel') clickText(root, '.library-remove .pd-dialog-foot button', 'Cancel');
        else need(root, 'dialog.library-remove').dispatchEvent(new Event('cancel', { cancelable: true }));
        await flush();
        expect(root.querySelector('dialog.library-remove')).toBeFalsy();
        expect(document.activeElement).toBe(trigger);
      }
      expect(send.calls.some((c) => c.type === 'apps/delete')).toBe(false);
    } finally { unmount(); }
  });

  it('Share renames the app and uses the new name for the address', async () => {
    const send = makeSend();
    const { root, unmount } = await mountView(send, { dweb: true });
    try {
      need(root, '.library-kebab').click();
      await flush();
      clickText(root, '.pd-menu-row', 'Share');
      await flush();
      expect(send.calls.some((c) => c.type === 'dweb/base/share-app')).toBe(false);
      const warning = need(root, '.library-share .library-publish').getAttribute('aria-describedby');
      expect(root.querySelector(`#${warning}`)?.textContent).toContain('Your ordinary saved data stays on this computer.');
      const input = need(root, '.library-share input', HTMLInputElement);
      expect([input.form, input.getAttribute('aria-describedby')]).toEqual([null, warning]);
      expect(input.disabled).toBe(false);        // editable on first share
      expect(need(root, '.library-share .pd-dialog-title').textContent).toBe('Share Snake Game');
      expect(root.querySelector('.library-share .library-share-id')).toBeFalsy();
      input.value = 'My Cool App!';
      input.dispatchEvent(new Event('input'));
      await flush();
      clickText(root, '.library-share button', 'Share');
      await flush();
      await focusSettles(focusedAction('more'));
      const call = send.calls.find((c) => c.type === 'dweb/base/share-app');
      expect(call?.slug).toBe('my-cool-app');    // slugified
      expect(document.activeElement?.getAttribute('data-library-action')).toBe('more');
    } finally { unmount(); }
  });
  it('an unconfirmed rename stops sharing and blocks further changes', async () => {
    const send = makeSend({
      'apps/list': () => ({ ok: true, apps: FIXTURE.map((app) => ({ ...app, lastOpenedAt: app.updatedAt })) }),
      'apps/rename': () => ({ ok: false, outcomeKnown: false }),
    });
    const { root, unmount } = await mountView(send, { dweb: true });
    try {
      await openManage(root);
      clickText(root, '.pd-menu-row', 'Share');
      await flush();
      const input = need(root, '.library-share input', HTMLInputElement);
      input.value = 'New name';
      input.dispatchEvent(new Event('input'));
      await flush();
      clickText(root, '.library-share button', 'Share');
      await flush();
      expect(send.calls.some(call => call.type === 'dweb/base/share-app')).toBe(false);
      m.mount(root, null);
      m.mount(root, { view: () => m(LibrarySection, { send }) });
      await flush();
      expect(need(root, '.library-card .library-open', HTMLButtonElement).disabled).toBe(true);
      expect(need(root, '.library-preview[aria-label="Open Snake Game"]', HTMLButtonElement).disabled).toBe(true);
      clickText(root, 'button', 'I checked. Allow changes');
      await flush();
      expect(need(root, '.library-card .library-open', HTMLButtonElement).disabled).toBe(false);
    } finally { byText(root, 'button', 'I checked. Allow changes')?.click(); unmount(); }
  });
  it('shares an update only after a file change and keeps the original address', async () => {
    const publisher = encodeDidKey(new Uint8Array(32));
    const version_id = 'a'.repeat(64);
    const seeded = [{ ...FIXTURE[0], shared: true, dweb: {
      slug: 'ping-pong', publisher, version_id, local: true, uri: `peerd://${publisher}/${version_id}`,
    } }];
    let changed = false;
    const send = makeSend({
      'apps/list': () => ({ ok: true, apps: structuredClone(seeded) }),
      'dweb/app-local-changes': () => ({ ok: true, changed }),
      'bootstrap/ready': () => ({ ok: true, featureLeases: { leases: { dweb: { status: 'active' } } } }),
      'dweb/distributed/info': () => ({ ok: true, running: true, announcedHashes: [version_id] }),
    });
    const { root, unmount } = await mountView(send, { dweb: true });
    try {
      for (const value of [false, true]) {
        changed = value;
        need(root, '.library-kebab').click();
        await flush();
        clickText(root, '.pd-menu-row', 'Share');
        await flush();
        const input = need(root, '.library-share input', HTMLInputElement);
        expect(input.readOnly).toBe(true);
        expect(need(root, '.library-share-id > div').textContent).toBe('CalculatorYou made this \u00b7 Sharing');
        expect(input.value).toBe(`dwapp://content/${publisher.slice(8)}/${version_id}`);
        expect(!!byText(root, 'button', 'Share an update')).toBe(value);
        if (!changed) { need(root, '.library-share [aria-label="Close"]').click(); await flush(); }
      }
      clickText(root, '.library-share button', 'Share an update');
      await flush();
      const call = send.calls.find((c) => c.type === 'dweb/base/share-app');
      expect(call?.slug).toBe('ping-pong');
    } finally { unmount(); }
  });
  it('copies an installed app, opens the version, then renames it before sharing', async () => {
    const publisher = encodeDidKey(new Uint8Array(32));
    const version_id = 'a'.repeat(64);
    const based_on = { dwapp_id: 'b'.repeat(64), publisher, version_id };
    const installed = { ...FIXTURE[0], source: 'dweb', shared: true,
      dweb: { ...based_on, uri: `peerd://${publisher}/${version_id}` } };
    const version = { ...FIXTURE[0], id: 'copy', name: 'My app', dweb: { local: true, based_on } };
    const send = makeSend({
      'apps/list': () => ({ ok: true, apps: [installed] }),
      'contacts/list': () => ({ ok: true, contacts: [{ did: publisher, saved: true, name: 'Sam' }] }),
      'apps/make-version': () => ({ ok: true, app: version }),
      'bootstrap/ready': () => ({ ok: true, featureLeases: { leases: { dweb: { status: 'active' } } } }),
      'dweb/distributed/info': () => ({ ok: true, running: true, announcedHashes: [version_id] }),
    });
    const { root, unmount } = await mountView(send, { dweb: true });
    try {
      expect(need(root, '.library-meta').textContent).toBe('By Sam \u00b7 Sharing');
      need(root, '.library-kebab').click();
      await flush();
      clickText(root, '.pd-menu-row', 'Share link');
      await flush();
      expect(need(root, '.library-share .pd-dialog-foot button.primary').textContent).toBe('Copy link');
      expect(root.querySelector('.library-share .library-publish')).toBeFalsy();
      need(root, '.library-share [aria-label="Close"]').click();
      await flush();
      need(root, '.library-kebab').click();
      await flush();
      clickText(root, '.pd-menu-row', 'Make your own version');
      await flush();
      expect(send.calls.at(-1)).toEqual({ type: 'apps/open', appId: 'copy' });
      expect(root.textContent).toContain('Your version of Calculator');
      need(root, '[data-app-id="copy"] .library-kebab').click();
      await flush();
      clickText(root, '.pd-menu-row', 'Share your version');
      await flush();
      expect(root.textContent).toContain('Based on Calculator by Sam');
      const submit = need(root, '.library-share .library-publish', HTMLButtonElement);
      expect(submit.disabled).toBe(true);
      const name = need(root, '.library-share input', HTMLInputElement);
      expect(name.value).toBe('My app');
      name.value = 'New name';
      name.dispatchEvent(new Event('input'));
      const changes = need(root, '.library-share input[maxlength="280"]', HTMLInputElement);
      changes.value = 'Added a graph';
      changes.dispatchEvent(new Event('input'));
      await flush();
      submit.click();
      await flush();
      expect(send.calls.slice(-2)).toEqual([
        { type: 'apps/rename', appId: 'copy', name: 'New name' },
        { type: 'dweb/base/share-app', appId: 'copy', changes: 'Added a graph' },
      ]);
    } finally { unmount(); }
  });
  it('Start opens the latest apps and offers Discover with or without apps', async () => {
    const many = Array.from({ length: 7 }, (_, index) => ({ ...FIXTURE[0], id: `app-${index}`, name: `App ${index}`, updatedAt: index }));
    const copies = [
      { id: 'rooms', name: 'Chat rooms', dweb: { seed: 'commons' }, updatedAt: 12 },
    ];
    for (const apps of [many, [], copies, [...copies, ...many]]) {
      const send = makeSend({ 'apps/list': () => ({ ok: true, apps }) });
      const root = document.createElement('div');
      document.body.appendChild(root);
      let discovered = false;
      try {
        m.mount(root, { view: () => m(StartSection, { send, onDiscover: () => { discovered = true; } }) });
        await flush();
        expect(root.querySelector('input')).toBeFalsy();
        const tiles = [...root.querySelectorAll('.start-tile')].map((tile) => tile.textContent);
        if (apps.length >= many.length) {
          expect(tiles).toEqual(['AApp 6', 'AApp 5', 'AApp 4', 'AApp 3', 'AApp 2', 'Discover apps']);
          need(root, '.start-tile').click();
          await flush();
          expect(send.calls.at(-1)).toEqual({ type: 'apps/open', appId: 'app-6' });
          expect(need(root, '.start-tile', HTMLButtonElement).disabled).toBe(false);
        } else {
          expect(tiles).toEqual(['Discover apps']);
          expect(need(root, '.start-empty').textContent).toBe('Apps you add show up here.');
        }
        expect(root.querySelector('button.primary, .library-primary')).toBeFalsy();
        clickText(root, '.start-tile', 'Discover apps');
        expect(discovered).toBe(true);
      } finally { m.mount(root, null); root.remove(); }
    }
  });
  it('Start keeps the error line and Try again when the apps do not load', async () => {
    let fail = true;
    const send = makeSend({ 'apps/list': () => (fail ? { ok: false } : { ok: true, apps: [] }) });
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      m.mount(root, { view: () => m(StartSection, { send }) });
      await flush();
      expect(need(root, 'p.error').textContent).toBe('Could not load your apps.');
      fail = false;
      clickText(root, 'button', 'Try again');
      await flush();
      expect(root.querySelector('p.error')).toBeFalsy();
      expect(root.querySelector('.start-tile')).toBeFalsy();
    } finally { m.mount(root, null); root.remove(); }
  });
  it('the find dialog opens an app, a page, a Discover search and a shared link', async () => {
    const link = `dwapp://content/${encodeDidKey(new Uint8Array(32)).slice(8)}/${'a'.repeat(64)}`;
    /** @type {unknown[]} */
    const seen = [];
    let networkOn = true;
    const send = makeSend();
    const root = document.createElement('div');
    document.body.appendChild(root);
    const rows = () => [...root.querySelectorAll('.find-row')].map((row) => row.textContent);
    /** @param {string} text */
    const find = async (text) => {
      if (!root.querySelector('dialog.find-dialog')) { need(root, '.new-search').click(); await flush(); }
      const input = need(root, '.find-dialog input', HTMLInputElement);
      input.value = text;
      input.dispatchEvent(new Event('input'));
      await flush();
      return input;
    };
    /** @param {HTMLElement} target @param {string} key */
    const press = async (target, key) => {
      target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      await flush();
    };
    try {
      m.mount(root, { view: () => m(StartSection, {
        send, dwebBuild: true, networkOn, onNavigate: (/** @type {string} */ view) => { seen.push(view); },
        onDiscoverHandoff: (/** @type {unknown} */ handoff) => { seen.push(handoff); },
      }) });
      await flush();
      expect(need(root, '.new-search').textContent).toBe('Search apps or open a shared link');
      const input = await find('');
      expect(need(root, '.pd-dialog-title').textContent).toBe('Find an app or page');
      expect(input.placeholder).toBe('App name or shared link');
      expect(document.activeElement).toBe(input);
      expect(rows()).toEqual(['Discover', 'Library', 'SSnake GameOpen', 'CCalculatorOpen']);
      await press(input, 'ArrowDown');
      expect(document.activeElement?.textContent).toBe('Discover');
      await press(/** @type {HTMLElement} */ (document.activeElement), 'ArrowDown');
      expect(document.activeElement?.textContent).toBe('Library');

      await press(await find('snake'), 'Enter');
      expect(send.calls.at(-1)).toEqual({ type: 'apps/open', appId: 'app-2' });
      expect(root.querySelector('dialog.find-dialog')).toBeFalsy();

      await press(await find('lib'), 'Enter');
      await find('charts');
      expect(rows()).toEqual(['Search Discover for "charts"']);
      need(root, '.find-row').click();
      await flush();
      await find(` ${link} `);
      expect(rows()).toEqual(['View app']);
      need(root, '.find-row').click();
      await flush();
      expect(seen).toEqual(['library', { query: 'charts' }, { link }]);

      networkOn = false;
      await find(link);
      expect(need(root, '.find-row', HTMLButtonElement).disabled).toBe(true);
      expect(need(root, '.find-rows [role="status"]').textContent).toBe('Turn on the peer network first.');
      await press(need(root, '.find-dialog input'), 'Enter');
      await find('zzz');
      expect(rows()).toEqual([]);
      expect(need(root, '.find-rows [role="status"]').textContent).toBe('No matching page or app.');
      expect(seen.length).toBe(3);
      expect(location.href.includes('dwapp')).toBe(false);
    } finally { m.mount(root, null); root.remove(); }
  });
  const installed = [{ id: 'app-7', name: 'Notes', tags: [], entryFile: 'index.html',
    favorite: false, source: 'dweb', thumbnail: null, updatedAt: 4000,
    dweb: { dwapp_id: 'D', version_id: 'v1', seq: 1, uri: 'peerd://x/v1' } }];
  it('Update ready installs the new release', async () => {
    const send = makeSend({
      'apps/list': () => ({ ok: true, apps: structuredClone(installed) }),
      'dweb/base/updates': () => ({ ok: true, updates: { 'app-7': { uri: 'peerd://x/v2', version_id: 'v2', seq: 2, name: 'Notes', slug: 'notes', dwapp_id: 'D' } } }),
    });
    const { root, unmount } = await mountView(send, { dweb: true });
    try {
      await flush();                               // let refreshUpdates resolve
      expect(root.textContent).toContain('Update ready');
      clickText(root, 'button', 'Update ready');
      await flush();
      await focusSettles(focusedAction('open'));
      const call = send.calls.find((c) => c.type === 'dweb/base/update-app');
      expect(call?.appId).toBe('app-7');
      expect(call?.uri).toBe('peerd://x/v2');
      expect(document.activeElement?.getAttribute('data-library-action')).toBe('open');
    } finally { unmount(); }
  });
  it('reports a committed update cleanup warning without calling the update failed', async () => {
    const send = makeSend({
      'apps/list': () => ({ ok: true, apps: structuredClone(installed) }),
      'dweb/base/updates': () => ({ ok: true, updates: { 'app-7': { uri: 'peerd://x/v2', version_id: 'v2', seq: 2, name: 'Notes', slug: 'notes', dwapp_id: 'D' } } }),
      'dweb/base/update-app': () => ({
        ok: true,
        app: { ...installed[0], dweb: { ...installed[0].dweb, version_id: 'v2', seq: 2 } },
        warning: 'previous-version-cleanup-pending',
        cleanupPending: true,
      }),
    });
    const { root, unmount } = await mountView(send, { dweb: true });
    try {
      await flush();
      clickText(root, 'button', 'Update ready');
      await flush();
      expect(root.textContent).toContain('The update was installed. Older shared bytes will be cleaned up');
      expect(root.textContent.includes('update failed')).toBe(false);
    } finally { unmount(); }
  });
  it('reports both audit and cleanup warnings after a committed update', async () => {
    const send = makeSend({
      'apps/list': () => ({ ok: true, apps: structuredClone(installed) }),
      'dweb/base/updates': () => ({ ok: true, updates: { 'app-7': { uri: 'peerd://x/v2', version_id: 'v2', seq: 2, name: 'Notes', slug: 'notes', dwapp_id: 'D' } } }),
      'dweb/base/update-app': () => ({
        ok: true,
        app: { ...installed[0], dweb: { ...installed[0].dweb, version_id: 'v2', seq: 2 } },
        warning: 'audit-write-failed',
        warnings: ['audit-write-failed', 'previous-version-cleanup-pending'],
        cleanupPending: true,
      }),
    });
    const { root, unmount } = await mountView(send, { dweb: true });
    try {
      await flush();
      clickText(root, 'button', 'Update ready');
      await flush();
      expect(root.textContent).toContain('security audit entry could not be written');
      expect(root.textContent).toContain('Older shared bytes will be cleaned up');
    } finally { unmount(); }
  });
  it('an update never overwrites local work without a fork-or-replace choice', async () => {
    let offered = true;
    const send = makeSend({
      'apps/list': () => ({ ok: true, apps: structuredClone(installed) }),
      'dweb/base/updates': () => ({ ok: true, updates: offered ? { 'app-7': { uri: 'peerd://x/v2', version_id: 'v2', seq: 2, name: 'Notes', slug: 'notes', dwapp_id: 'D', changelog: 'Improve sync' } } : undefined }),
      'dweb/base/update-app': (msg) => msg.strategy === 'fork'
        ? { ok: true, app: { dweb: { version_id: 'v2' } }, fork: { id: 'fork-1', name: 'Notes: local fork' } }
        : { ok: false, error: 'local-changes', conflictToken: 7 },
    });
    const { root, unmount } = await mountView(send, { dweb: true });
    try {
      expect(root.textContent).toContain('Improve sync');
      window.dispatchEvent(new Event('focus'));
      clickText(root, 'button', 'Update ready');
      await flush();
      expect(root.textContent).toContain('will not overwrite');
      offered = false;
      window.dispatchEvent(new Event('focus'));
      await flush();
      expect(root.querySelector('.library-update-conflict')).toBe(null);
      offered = true;
      window.dispatchEvent(new Event('focus'));
      await flush();
      clickText(root, 'button', 'Update ready');
      await flush();
      window.dispatchEvent(new Event('focus'));
      await flush();
      const start = send.calls.length;
      clickText(root, 'button', 'Keep a copy and update');
      m.redraw.sync();
      expect(root.querySelector('.library-update-conflict')).toBe(null);
      await flush();
      const last = send.calls.filter((c) => c.type === 'dweb/base/update-app').at(-1);
      expect([last?.strategy, last?.conflictToken]).toEqual(['fork', 7]);
      expect(send.calls.slice(start).some(call => call.type === 'apps/list')).toBe(true);
      expect(root.textContent).toContain('Kept your local work');
    } finally { unmount(); }
  });
  it('History & Git shows status/log and restore requires a second click', async () => {
    const send = makeSend({
      'apps/repository/status': () => ({ ok: true, status: { oid: 'abcdef123456', branch: 'main', dirty: true, changed: [{ path: 'index.html', status: 'modified' }] }, remote: { url: 'https://github.com/me/app.git', host: 'github.com' } }),
      'apps/repository/history': () => ({ ok: true, commits: [{ oid: 'abcdef123456', message: 'checkpoint', timestamp: Date.now() - 1000 }] }),
      'apps/repository/diff': () => ({ ok: true, diff: { files: [{ path: 'index.html', status: 'modified' }], patch: '--- a/index.html\n+++ b/index.html', truncated: false } }),
      'apps/repository/restore': () => ({ ok: true, result: { oid: 'restored', restored: true } }),
    });
    const { root, unmount } = await mountView(send);
    try {
      const trigger = need(root, '.library-kebab', HTMLButtonElement);
      trigger.click();
      await flush();
      clickText(root, '.pd-menu-row', 'History & Git');
      await flush();
      expect(need(root, '.library-card').classList.contains('is-expanded')).toBe(true);
      expect(need(root, '.library-repository', HTMLElement).getAttribute('role')).toBe('region');
      // why the RE-QUERY inside the poll (the #405 follow-up that finally
      // killed this flake): the panel claims focus from its own oncreate, which
      // only runs once the repository send has resolved and Mithril has
      // committed that redraw - and a LATER redraw can REPLACE the panel node.
      // Capturing the element once and comparing identity races that
      // replacement: focus lands on the live node while the captured one is
      // detached, and the assertion fails as two distinct objects with the
      // uninformative `actual: {} / expected: {}` signature that kept turning
      // Gecko shard 5/8 red. Poll for "the CURRENT panel is focused", then
      // assert against a fresh query.
      const panelFocused = () => {
        const live = root.querySelector('.library-repository');
        return !!live && document.activeElement === live;
      };
      // why a diagnosis string instead of toBe(true): this assertion has now
      // flaked in Chrome AND Gecko across three different focus-claim
      // implementations (the original one-shot oncreate, #412's claim-on-update,
      // and its corrected retry), so the claim logic is not the whole story and
      // `actual: false` tells us nothing. When it next fails, the actual value
      // names WHERE focus went and whether the panel was even in the DOM, which
      // is the evidence a real fix needs. Green runs are byte-identical to the
      // old assertion.
      const focusDiagnosis = () => {
        if (panelFocused()) return 'panel-focused';
        const active = document.activeElement;
        const name = !active || active === document.body
          ? 'body'
          : `${active.tagName.toLowerCase()}`
            + `${active.className ? `.${String(active.className).trim().split(/\s+/).join('.')}` : ''}`
            + `${active.getAttribute('data-library-action') ? `[action=${active.getAttribute('data-library-action')}]` : ''}`;
        return `focus-on:${name} panel-in-dom:${!!root.querySelector('.library-repository')}`;
      };
      await focusSettles(panelFocused);
      expect(focusDiagnosis()).toBe('panel-focused');
      expect(root.textContent).toContain('1 uncommitted change');
      expect(root.textContent).toContain('checkpoint');
      clickText(root, '.library-commit button', 'Diff');
      await flush();
      expect(root.textContent).toContain('--- a/index.html');
      clickText(root, '.library-commit button', 'Restore');
      await flush();
      expect(send.calls.some((c) => c.type === 'apps/repository/restore')).toBe(false);
      clickText(root, '.library-commit button', 'Restore?');
      await flush();
      expect(send.calls.some((c) => c.type === 'apps/repository/restore' && c.to === 'abcdef123456')).toBe(true);
      need(root, 'button[title="Close history"]').click();
      await flush();
      // Same re-query-inside-the-poll shape as the panel-focus assertion
      // above: the collapse redraw can replace the kebab node, so identity
      // against the early capture would race it.
      const kebabFocused = () => {
        const live = root.querySelector('.library-kebab');
        return !!live && document.activeElement === live;
      };
      await focusSettles(kebabFocused);
      expect(kebabFocused()).toBe(true);
    } finally { unmount(); }
  });
  it('invalidates a cached commit diff when repository state refreshes', async () => {
    let diffRead = 0;
    const send = makeSend({
      'apps/repository/status': () => ({ ok: true, status: { oid: 'abcdef123456', branch: 'main', dirty: true, changed: [{ path: 'index.html', status: 'modified' }] }, remote: null }),
      'apps/repository/history': () => ({ ok: true, commits: [{ oid: 'abcdef123456', message: 'checkpoint', timestamp: Date.now() - 1000 }] }),
      'apps/repository/diff': () => ({ ok: true, diff: { files: [], patch: `working-tree-${++diffRead}`, truncated: false } }),
      'apps/repository/commit': () => ({ ok: true, result: { oid: 'new-checkpoint', created: true } }),
    });
    const { root, unmount } = await mountView(send);
    try {
      need(root, '.library-kebab').click();
      await flush();
      clickText(root, '.pd-menu-row', 'History & Git');
      await flush();
      clickText(root, '.library-commit button', 'Diff');
      await flush();
      expect(root.textContent).toContain('working-tree-1');

      clickText(root, '.library-repository-dirty button', 'Checkpoint');
      await flush();
      await flush();
      clickText(root, '.library-commit button', 'Diff');
      await flush();
      expect(root.textContent).toContain('working-tree-2');
      expect(send.calls.filter((call) => call.type === 'apps/repository/diff').length).toBe(2);
    } finally { unmount(); }
  });
  it('uses a developer-supplied checkpoint message', async () => {
    const send = makeSend({
      'apps/repository/status': () => ({ ok: true, status: { oid: 'abcdef123456', branch: 'main', dirty: true, changed: [{ path: 'script.js', status: 'modified' }] }, remote: null }),
      'apps/repository/history': () => ({ ok: true, commits: [] }),
      'apps/repository/commit': () => ({ ok: true, result: { oid: 'new', created: true } }),
    });
    const { root, unmount } = await mountView(send);
    try {
      need(root, '.library-kebab').click();
      await flush();
      clickText(root, '.pd-menu-row', 'History & Git');
      await flush();
      const input = need(root, '.library-repository-dirty input', HTMLInputElement);
      input.value = 'Explain the renderer fix';
      input.dispatchEvent(new Event('input'));
      clickText(root, '.library-repository-dirty button', 'Checkpoint');
      await flush();
      expect(send.calls.some((c) => c.type === 'apps/repository/commit' && c.message === 'Explain the renderer fix')).toBe(true);
    } finally { unmount(); }
  });
  it('keeps an unknown Git mutation fenced until an explicit human acknowledgement', async () => {
    const send = makeSend({
      'apps/repository/status': () => ({ ok: true, status: { oid: 'abcdef123456', branch: 'main', dirty: true, changed: [{ path: 'script.js', status: 'modified' }] }, remote: null }),
      'apps/repository/history': () => ({ ok: true, commits: [] }),
      'apps/repository/commit': () => ({ ok: false, error: 'controller-channel-closed', outcomeKnown: false }),
    });
    const { root, unmount } = await mountView(send);
    try {
      need(root, '.library-kebab').click();
      await flush();
      clickText(root, '.pd-menu-row', 'History & Git');
      await flush();
      clickText(root, '.library-repository-dirty button', 'Checkpoint');
      await flush();
      expect(root.textContent).toContain('could not confirm whether save this checkpoint finished');
      expect(root.textContent).toContain('Recheck Git, look at the result');
      expect(root.textContent?.includes('controller-channel-closed')).toBe(false);
      const checkpoint = need(root, '.library-repository-dirty button', HTMLButtonElement);
      expect(checkpoint.disabled).toBe(true);
      checkpoint.click();
      await flush();
      expect(send.calls.filter((call) => call.type === 'apps/repository/commit').length).toBe(1);
      clickText(root, '.library-repository-head button', 'Recheck Git');
      await flush();
      expect(need(root, '.library-repository-dirty button', HTMLButtonElement).disabled).toBe(true);
      clickText(root, '.library-repository-warning button', 'I checked Git. Allow changes');
      await flush();
      expect(need(root, '.library-repository-dirty button', HTMLButtonElement).disabled).toBe(false);
    } finally { unmount(); }
  });
  it('treats a rejected Git mutation transport as unknown after Firefox discard', async () => {
    const send = makeSend({
      'apps/repository/status': () => ({ ok: true, status: { oid: 'abcdef123456', branch: 'main', dirty: true, changed: [{ path: 'script.js', status: 'modified' }] }, remote: null }),
      'apps/repository/history': () => ({ ok: true, commits: [] }),
      'apps/repository/commit': () => Promise.reject(new Error('message channel closed')),
    });
    const { root, unmount } = await mountView(send);
    try {
      need(root, '.library-kebab').click();
      await flush();
      clickText(root, '.pd-menu-row', 'History & Git');
      await flush();
      clickText(root, '.library-repository-dirty button', 'Checkpoint');
      await flush();
      expect(root.textContent).toContain('could not confirm whether save this checkpoint finished');
      expect(root.textContent).toContain('Recheck Git, look at the result');
      expect(root.textContent?.includes('message channel closed')).toBe(false);
      expect(need(root, '.library-repository-dirty button', HTMLButtonElement).disabled).toBe(true);
      expect(root.textContent).toContain('Recheck Git');
      expect(send.calls.filter((call) => call.type === 'apps/repository/commit').length).toBe(1);
    } finally { unmount(); }
  });
  it('shows bounded Retry and Close controls when a Git read transport disappears', async () => {
    const send = makeSend({
      'apps/repository/status': () => Promise.reject(new Error('raw-worker-port-error')),
      'apps/repository/history': () => ({ ok: true, commits: [] }),
    });
    const { root, unmount } = await mountView(send);
    try {
      need(root, '.library-kebab').click();
      await flush();
      clickText(root, '.pd-menu-row', 'History & Git');
      await flush();
      expect(root.textContent).toContain('Git took too long to respond');
      expect(root.textContent?.includes('raw-worker-port-error')).toBe(false);
      expect(root.textContent?.includes('Loading history')).toBe(false);
      expect(byText(root, 'button', 'Retry')).toBeTruthy();
      clickText(root, 'button', 'Close');
      await flush();
      expect(root.querySelector('.library-repository')).toBeFalsy();
    } finally { unmount(); }
  });
  it('Open dispatches apps/open with the app id', async () => {
    const send = makeSend();
    const { root, unmount } = await mountView(send);
    try {
      clickText(root, 'button', 'Open');
      await flush();
      expect(send.calls.some((c) => c.type === 'apps/open' && typeof c.appId === 'string')).toBe(true);
    } finally { unmount(); }
  });
  it('an empty Library keeps its heading and offers Discover and file import', async () => {
    let discovered = false;
    const send = makeSend({ 'apps/list': () => ({ ok: true, apps: [] }) });
    const { root, unmount } = await mountView(send, { onDiscover: () => { discovered = true; } });
    try {
      expect(need(root, '.library-heading h1').textContent).toBe('Library');
      expect(root.querySelector('.library-heading p')).toBeFalsy();
      expect(root.querySelector('.library-find')).toBeFalsy();
      expect(need(root, '.empty-state h2').textContent).toBe('Your Library is empty');
      expect(need(root, '.empty-state p').textContent).toBe('Apps you add stay here and open offline.');
      expect(root.querySelector('.empty-state svg')).toBeFalsy();
      expect([...root.querySelectorAll('.empty-state button')].map((b) => b.textContent))
        .toEqual(['Discover apps', 'Add from a file']);
      expect(need(root, '.empty-state button').classList.contains('primary')).toBe(true);
      clickText(root, '.empty-state button', 'Discover apps');
      expect(discovered).toBe(true);
    } finally { unmount(); }
    const plain = await mountView(send);
    try {
      expect([...plain.root.querySelectorAll('.empty-state button')].map((b) => b.textContent)).toEqual(['Add from a file']);
    } finally { plain.unmount(); }
  });

  it('search has a clear button, a result status and a no-match state', async () => {
    const { root, unmount } = await mountView(makeSend());
    try {
      const input = need(root, '.library-search', HTMLInputElement);
      expect(input.type).toBe('text');
      expect(root.querySelector('.library-clear')).toBeFalsy();
      expect(need(root, '[role="status"].sr-only').textContent).toBe('');
      /** @param {string} value */
      const type = async (value) => {
        input.value = value;
        input.dispatchEvent(new Event('input'));
        await flush();
      };
      // Tags still match, but they do not show.
      await type('math');
      expect(names(root)).toEqual(['Calculator']);
      expect(need(root, '.library-page > section > h2').textContent).toBe('Results');
      expect(need(root, '[role="status"].sr-only').textContent).toBe('1 app found');
      const clear = need(root, '.library-clear');
      expect(clear.getAttribute('aria-label')).toBe('Clear search');
      clear.click();
      await flush();
      expect(names(root).length).toBe(2);
      await type('zzz');
      expect(need(root, '.empty-state h2').textContent).toBe('No matching apps');
      expect(need(root, '.empty-state p').textContent).toBe('Try a different name.');
      expect(need(root, '[role="status"].sr-only').textContent).toBe('No matching apps');
      const reset = need(root, '.empty-state button.primary');
      expect(reset.textContent).toBe('Clear search');
      reset.click();
      await flush();
      expect(names(root).length).toBe(2);
      await type('snake');
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await flush();
      expect(need(root, '.library-search', HTMLInputElement).value).toBe('');
      expect(names(root).length).toBe(2);
    } finally { unmount(); }
  });

  it('the slash key focuses search only when no field has focus', async () => {
    const { root, unmount } = await mountView(makeSend());
    try {
      const input = need(root, '.library-search', HTMLInputElement);
      const press = () => {
        const event = new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true });
        (document.activeElement ?? document.body).dispatchEvent(event);
        return event.defaultPrevented;
      };
      need(root, '.library-open', HTMLButtonElement).focus();
      expect(press()).toBe(true);
      expect(document.activeElement).toBe(input);
      expect(press()).toBe(false);
    } finally { unmount(); }
  });

  it('Recent shows only opened apps, newest first, as compact cards with no pictures', async () => {
    const opened = [
      { ...FIXTURE[0], lastOpenedAt: 10 },
      { ...FIXTURE[1], lastOpenedAt: 30 },
      { ...FIXTURE[0], id: 'app-3', name: 'Timer', lastOpenedAt: 20 },
      { ...FIXTURE[0], id: 'app-4', name: 'Oldest', lastOpenedAt: 5 },
      { ...FIXTURE[0], id: 'app-5', name: 'Never opened' },
    ];
    const { root, unmount } = await mountView(makeSend({ 'apps/list': () => ({ ok: true, apps: structuredClone(opened) }) }));
    try {
      const recent = need(root, '.library-recent');
      expect([...recent.querySelectorAll('.library-caption strong')].map((n) => n.textContent))
        .toEqual(['Snake Game', 'Timer', 'Calculator']);
      expect(recent.classList.contains('is-compact')).toBe(true);
      expect(recent.querySelector('.app-picture')).toBeFalsy();
      expect(recent.querySelectorAll('.app-mark').length).toBe(3);
      expect(need(recent, '.library-caption > span:last-child').textContent).toBe('You made this');
      const input = need(root, '.library-search', HTMLInputElement);
      input.value = 'timer';
      input.dispatchEvent(new Event('input'));
      await flush();
      expect(root.querySelector('.library-recent')).toBeFalsy();
    } finally { unmount(); }
    const never = await mountView(makeSend());
    try {
      expect(never.root.querySelector('.library-recent')).toBeFalsy();
      expect(never.root.textContent?.includes('Recent')).toBe(false);
    } finally { never.unmount(); }
  });

  it('Recent shows the picture area when an opened app has a picture', async () => {
    const pixel = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    const apps = [{ ...FIXTURE[0], lastOpenedAt: 10, thumbnail: pixel }, { ...FIXTURE[1], lastOpenedAt: 5 }];
    const { root, unmount } = await mountView(makeSend({ 'apps/list': () => ({ ok: true, apps: structuredClone(apps) }) }));
    try {
      const recent = need(root, '.library-recent');
      expect(recent.classList.contains('is-compact')).toBe(false);
      expect(recent.querySelectorAll('.app-picture').length).toBe(2);
      expect(recent.querySelectorAll('.app-picture > img').length).toBe(1);
    } finally { unmount(); }
  });

  it('rename: Enter commits apps/rename and updates the name', async () => {
    const send = makeSend();
    const { root, unmount } = await mountView(send);
    try {
      // Snake Game (favorite) sorts first. Rename is a row of the Manage dialog.
      need(root, '.library-kebab').click();
      await flush();
      clickText(root, '.pd-menu-row', 'Rename');
      await flush();
      const input = need(root, '.library-card input', HTMLInputElement);
      // The field is named for assistive tech and opens with the whole name
      // selected, so a new name typed at once replaces it.
      expect(input.getAttribute('aria-label')).toBe('Rename Snake Game');
      expect([input.selectionStart, input.selectionEnd]).toEqual([0, 'Snake Game'.length]);
      input.value = 'Renamed';
      input.dispatchEvent(new Event('input'));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
      await flush();
      expect(send.calls.find((c) => c.type === 'apps/rename'))
        .toEqual({ type: 'apps/rename', appId: 'app-2', name: 'Renamed' });
      expect(names(root)).toContain('Renamed');
      // Enter hands focus back to the card's More actions button, as every
      // other Library action does, instead of dropping it on the page body.
      await focusSettles(focusedAction('more'));
      expect(focusedAction('more')()).toBe(true);
    } finally { unmount(); }
  });
  it('rename: Escape cancels without dispatching (the commit guard)', async () => {
    const send = makeSend();
    const { root, unmount } = await mountView(send);
    try {
      need(root, '.library-kebab').click();
      await flush();
      clickText(root, '.pd-menu-row', 'Rename');
      await flush();
      const input = need(root, '.library-card input', HTMLInputElement);
      input.value = 'ShouldNotStick';
      input.dispatchEvent(new Event('input'));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      await flush();
      expect(send.calls.some((c) => c.type === 'apps/rename')).toBe(false);
      expect(names(root)).toContain('Snake Game');
      await focusSettles(focusedAction('more'));
      expect(focusedAction('more')()).toBe(true);
    } finally { unmount(); }
  });
  it('favorite failure reverts the choice and shows an inline error (grid stays)', async () => {
    const send = makeSend({ 'apps/favorite': () => ({ ok: false, error: 'nope' }) });
    const { root, unmount } = await mountView(send);
    try {
      await openManage(root, 'app-1');
      clickText(root, '.pd-menu-row', 'Add to favorites');
      await flush();
      expect(names(root).length).toBe(2);
      expect(root.textContent).toContain('Peerd could not update this favorite. Try again.');
      expect(root.textContent.includes('nope')).toBe(false);
      await openManage(root, 'app-1');
      expect(rowLabels(root).includes('Add to favorites')).toBe(true);
    } finally { unmount(); }
  });

  it('unknown favorite custody survives stale Refresh until explicit inspection', async () => {
    const send = makeSend({
      'apps/favorite': () => ({
        ok: false, code: 'semantic-channel-lost', error: 'raw private transport text',
        outcomeKnown: false, outcomeKind: 'unknown', retryable: false,
      }),
    });
    const { root, unmount } = await mountView(send);
    try {
      /** @returns {Promise<HTMLButtonElement>} */
      const favoriteRow = async () => {
        await openManage(root, 'app-1');
        return /** @type {HTMLButtonElement} */ (byText(root, '.pd-menu-row', 'Add to favorites'));
      };
      (await favoriteRow()).click();
      await flush();
      expect(root.textContent).toContain('could not confirm whether update this favorite finished');
      expect(root.textContent.includes('raw private transport text')).toBe(false);
      const fenced = await favoriteRow();
      expect(fenced.disabled).toBe(true);
      fenced.click();
      await flush();
      expect(send.calls.filter((call) => call.type === 'apps/favorite').length).toBe(1);
      need(root, '.pd-dialog-close').click();
      await flush();
      need(root, 'button[aria-label="Refresh"]').click();
      await flush();
      const still = await favoriteRow();
      expect(still.disabled).toBe(true);
      need(root, '.pd-dialog-close').click();
      await flush();
      clickText(root, 'button', 'I checked. Allow changes');
      await flush();
      expect((await favoriteRow()).disabled).toBe(false);
    } finally { unmount(); }
  });

  it('export dispatches export/artifact for the app', async () => {
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const origClick = HTMLAnchorElement.prototype.click;
    /** @type {string[]} */
    const downloads = [];
    URL.createObjectURL = () => 'blob:test-export';
    URL.revokeObjectURL = () => {};
    HTMLAnchorElement.prototype.click = function click() {
      downloads.push(this.download);
    };
    const send = makeSend({ 'export/artifact': () => ({ ok: true, filename: 'x.peerd', envelope: { v: 1 } }) });
    const { root, unmount } = await mountView(send);
    try {
      need(root, '.library-kebab').click();
      await flush();
      clickText(root, '.pd-menu-row', 'Export');
      await flush();
      expect(send.calls.find((c) => c.type === 'export/artifact'))
        .toEqual({ type: 'export/artifact', kind: 'app', id: 'app-2' });
      expect(downloads).toEqual(['x.peerd']);
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      HTMLAnchorElement.prototype.click = origClick;
      unmount();
    }
  });

  it('removing a shared app while locked requests the remove unlock prompt scope', async () => {
    /** @type {Array<string | undefined>} */
    const scopes = [];
    const send = makeSend({
      'apps/delete': () => ({ ok: false, error: 'vault-locked' }),
    });
    const { root, unmount } = await mountView(send, {
      vaultLocked: true,
      onRequireUnlock: (/** @type {string | undefined} */ scope) => { scopes.push(scope); },
    });
    try {
      await openManage(root, 'app-2');
      clickText(root, '.pd-menu-row', 'Remove from Library');
      await flush();
      need(root, '.library-remove button.primary').click();
      await flush();
      expect(scopes).toEqual(['remove']);
    } finally {
      unmount();
    }
  });
  it('a load failure shows an error screen that Try again recovers', async () => {
    let firstCall = true;
    const send = makeSend({
      'apps/list': () => {
        if (firstCall) { firstCall = false; return { ok: false, error: 'boom' }; }
        return { ok: true, apps: structuredClone(FIXTURE) };
      },
    });
    const { root, unmount } = await mountView(send);
    try {
      expect(need(root, '[role="alert"]').textContent).toBe('Could not load your apps.');
      expect(root.querySelector('.library-more')).toBeFalsy();
      clickText(root, 'button', 'Try again');
      await flush();
      // Recovered: grid shows and the error cleared (refresh resets it).
      expect(names(root)).toEqual(['Snake Game', 'Calculator']);
      expect(root.textContent.includes('boom')).toBe(false);
    } finally { unmount(); }
  });

  it('B12: Library suppresses Sharing when host is stopped or release is not announced, and restores it only when announced', async () => {
    const publisher = encodeDidKey(new Uint8Array(32));
    const version_id = 'c'.repeat(64);
    const sharedApp = {
      ...FIXTURE[0], shared: true,
      dweb: { local: true, slug: 'calc', publisher, hash: version_id, version_id, uri: `peerd://${publisher}/${version_id}` },
    };
    let leaseStatus = 'idle';
    let infoReply = { ok: true, running: false, announcedHashes: /** @type {string[]} */ ([]) };
    const send = makeSend({
      'apps/list': () => ({ ok: true, apps: [structuredClone(sharedApp)] }),
      'bootstrap/ready': () => ({ ok: true, featureLeases: { leases: { dweb: { status: leaseStatus } } } }),
      'dweb/distributed/info': () => infoReply,
    });
    const { root, unmount } = await mountView(send, { dweb: true });
    try {
      // Host lease idle -> must NOT say Sharing even though dweb preference is enabled.
      expect(need(root, '.library-meta').textContent).toBe('You made this');

      // Host active and running, but release hash is NOT announced -> still must NOT say Sharing.
      leaseStatus = 'active';
      infoReply = { ok: true, running: true, announcedHashes: [] };
      window.dispatchEvent(new Event('focus'));
      await flush();
      expect(need(root, '.library-meta').textContent).toBe('You made this');

      // Host active, running, and locally announces this exact release hash -> shows Sharing.
      infoReply = { ok: true, running: true, announcedHashes: [version_id] };
      window.dispatchEvent(new Event('focus'));
      await flush();
      expect(need(root, '.library-meta').textContent).toBe('You made this \u00b7 Sharing');

      // Host stops -> suppresses Sharing again.
      infoReply = { ok: true, running: false, announcedHashes: [] };
      window.dispatchEvent(new Event('focus'));
      await flush();
      expect(need(root, '.library-meta').textContent).toBe('You made this');
    } finally { unmount(); }
  });

  it('B13: share dialogs explain save exclusion, other files warning, staying online, version placement and link opening', async () => {
    const publisher = encodeDidKey(new Uint8Array(32));
    const version_id = 'd'.repeat(64);
    const base = { dwapp_id: 'e'.repeat(64), publisher, version_id };
    const firstApp = { ...FIXTURE[0], id: 'app-first', name: 'Local app', source: 'local' };
    const versionApp = { ...FIXTURE[0], id: 'app-ver', name: 'My version', source: 'local', dweb: { local: true, based_on: base } };
    const linkApp = { ...FIXTURE[0], id: 'app-link', name: 'Peer app', source: 'dweb', shared: true, dweb: { ...base, uri: `peerd://${publisher}/${version_id}` } };
    const send = makeSend({
      'apps/list': () => ({ ok: true, apps: [firstApp, versionApp, linkApp] }),
      'bootstrap/ready': () => ({ ok: true, featureLeases: { leases: { dweb: { status: 'active' } } } }),
      'dweb/distributed/info': () => ({ ok: true, running: true, announcedHashes: [version_id] }),
    });
    const { root, unmount } = await mountView(send, { dweb: true });
    try {
      // First share dialog.
      await openManage(root, 'app-first');
      clickText(root, '.pd-menu-row', 'Share');
      await flush();
      const firstText = need(root, '.library-share').textContent ?? '';
      expect(firstText.includes('everything saved in this app')).toBe(false);
      expect(firstText).toContain('ordinary saved data');
      expect(firstText).toContain('Other files inside the app are shared');
      expect(firstText).toContain('Keep Peerd open');
      need(root, '.library-share [aria-label="Close"]').click();
      await flush();

      // Version share dialog.
      await openManage(root, 'app-ver');
      clickText(root, '.pd-menu-row', 'Share your version');
      await flush();
      const verText = need(root, '.library-share').textContent ?? '';
      expect(verText).toContain('If Discover lists the original app, it shows your version with it.');
      expect(verText).toContain('ordinary saved data');
      expect(verText).toContain('Keep Peerd open');
      need(root, '.library-share [aria-label="Close"]').click();
      await flush();

      // Link dialog explains how to open the link in Discover.
      await openManage(root, 'app-link');
      clickText(root, '.pd-menu-row', 'Share link');
      await flush();
      const linkText = need(root, '.library-share').textContent ?? '';
      expect(linkText).toContain('In Discover, select Open a shared link and paste the link.');
    } finally { unmount(); }
  });

  it('B14 & O05: imported app shows Imported (never You made this) and unknown maker shows short key in Library and Manage', async () => {
    const publisher = encodeDidKey(new Uint8Array(32).fill(7));
    const importedApp = { ...FIXTURE[0], id: 'app-imp', name: 'Imported tool', source: 'imported', lastOpenedAt: 5000 };
    const peerApp = {
      ...FIXTURE[1], id: 'app-peer', name: 'Peer tool', source: 'dweb',
      dweb: { publisher, dwapp_id: 'f'.repeat(64), version_id: '1'.repeat(64), uri: `peerd://${publisher}/${'1'.repeat(64)}` },
    };
    const send = makeSend({
      'apps/list': () => ({ ok: true, apps: [importedApp, peerApp] }),
      'contacts/list': () => ({ ok: true, contacts: [] }),
    });
    const { root, unmount } = await mountView(send, { dweb: true });
    try {
      const recentCaption = need(root, '.library-recent .library-caption').textContent ?? '';
      expect(recentCaption).toContain('Imported');
      expect(recentCaption.includes('You made this')).toBe(false);

      const impMeta = need(root, '[data-app-id="app-imp"] .library-meta').textContent ?? '';
      expect(impMeta).toBe('Imported');
      await openManage(root, 'app-imp');
      const impManage = need(root, '.library-manage-id').textContent ?? '';
      expect(impManage).toContain('Imported');
      expect(impManage.includes('You made this')).toBe(false);
      need(root, '.library-manage [aria-label="Close"]').click();
      await flush();

      const short = publisher.slice(-8);
      expect(need(root, '[data-app-id="app-peer"] .library-meta').textContent).toBe(`By ${short}`);
      await openManage(root, 'app-peer');
      expect(need(root, '.library-manage-id').textContent).toContain(`By ${short}`);
    } finally { unmount(); }
  });

  it('B15: Start and Find refresh when returning to the tab and show the latest successful list', async () => {
    let currentApps = [
      { ...FIXTURE[0], id: 'app-1', name: 'Old Name', updatedAt: 1000 },
    ];
    const send = makeSend({ 'apps/list': () => ({ ok: true, apps: structuredClone(currentApps) }) });
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      m.mount(root, { view: () => m(StartSection, { send }) });
      await flush();
      expect([...root.querySelectorAll('.start-tile')].map((t) => t.textContent)).toEqual(['OOld Name']);

      // Apps change in another tab (renamed + added).
      currentApps = [
        { ...FIXTURE[0], id: 'app-1', name: 'Renamed App', updatedAt: 2000 },
        { ...FIXTURE[1], id: 'app-2', name: 'Fresh App', updatedAt: 3000 },
      ];
      window.dispatchEvent(new Event('focus'));
      await flush();
      expect([...root.querySelectorAll('.start-tile')].map((t) => t.textContent)).toEqual(['FFresh App', 'RRenamed App']);

      // Remove Fresh App, open Find -> Find uses the latest list.
      currentApps = [{ ...FIXTURE[0], id: 'app-1', name: 'Renamed App', updatedAt: 2000 }];
      need(root, '.new-search').click();
      await flush();
      const dialogText = need(root, 'dialog.find-dialog').textContent ?? '';
      expect(dialogText).toContain('Renamed App');
      expect(dialogText.includes('Fresh App')).toBe(false);
    } finally { m.mount(root, null); root.remove(); }
  });

  it('B16: missing manageId consumes the request once after a good read and reports that the app is gone', async () => {
    let shownCalls = 0;
    const send = makeSend({ 'apps/list': () => ({ ok: true, apps: structuredClone(FIXTURE) }) });
    const { root, unmount } = await mountView(send, {
      manageId: 'app-deleted',
      onManageShown: () => { shownCalls += 1; },
    });
    try {
      expect(shownCalls).toBe(1);
      expect(root.querySelector('.library-manage')).toBeFalsy();
      expect(need(root, '[role="alert"]').textContent).toContain('no longer in your Library');
    } finally { unmount(); }
  });

  it('B12: Library reads current participation setting on refresh after turning dweb on elsewhere and requires an announcement for Chat rooms', async () => {
    const publisher = encodeDidKey(new Uint8Array(32));
    const version_id = 'c'.repeat(64);
    const sharedApp = {
      ...FIXTURE[0], id: 'app-shared', name: 'Shared app', shared: true,
      dweb: { local: true, slug: 'calc', publisher, hash: version_id, version_id, uri: `peerd://${publisher}/${version_id}` },
    };
    const chatRooms = {
      ...FIXTURE[1], id: 'app-commons', name: 'Chat rooms', source: 'dweb',
      dweb: { uri: null, publisher: null, hash: null, seed: 'commons' },
    };
    let dweb = false;
    let readyCalls = 0;
    let infoCalls = 0;
    const send = makeSend({
      'apps/list': () => ({ ok: true, apps: [structuredClone(sharedApp), structuredClone(chatRooms)] }),
      'bootstrap/ready': () => { readyCalls += 1; return { ok: true, featureLeases: { leases: { dweb: { status: 'active' } } } }; },
      'dweb/distributed/info': () => { infoCalls += 1; return { ok: true, running: true, announcedHashes: [version_id] }; },
    });
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      m.mount(root, { view: () => m(LibrarySection, { send, dweb }) });
      await flush();
      expect(readyCalls).toBe(0);
      expect(need(root, '[data-app-id="app-shared"] .library-meta').textContent).toBe('You made this');
      expect(need(root, '[data-app-id="app-commons"] .library-meta').textContent).toBe('By Peerd');

      // Participation is turned on elsewhere; returning to Library triggers focus refresh using the current setting.
      dweb = true;
      m.redraw.sync();
      await flush();
      const readyBeforeFocus = readyCalls;
      window.dispatchEvent(new Event('focus'));
      await flush();
      expect(readyCalls).toBeGreaterThan(readyBeforeFocus);
      expect(infoCalls).toBeGreaterThan(0);
      expect(need(root, '[data-app-id="app-shared"] .library-meta').textContent).toBe('You made this \u00b7 Sharing');
      // Built-in Chat rooms has no release hash/announcement so it must NOT show Sharing.
      expect(need(root, '[data-app-id="app-commons"] .library-meta').textContent).toBe('By Peerd');
    } finally { m.mount(root, null); root.remove(); }
  });

  it('B16: switching from a missing manageId to a valid one before apps/list resolves opens the valid app without clearing it or reporting it missing', async () => {
    /** @type {(value: any) => void} */
    let resolveList = () => {};
    let manageId = /** @type {string | null} */ ('app-missing');
    /** @type {Array<string | undefined>} */
    const shownCalls = [];
    const send = makeSend({
      'apps/list': () => new Promise((r) => { resolveList = r; }),
    });
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      m.mount(root, {
        view: () => m(LibrarySection, {
          send,
          manageId,
          onManageShown: (/** @type {string | undefined} */ shownId) => {
            shownCalls.push(shownId);
            if (!shownId || manageId === shownId) manageId = null;
          },
        }),
      });
      await flush();
      // Switch to a valid app before apps/list arrives.
      manageId = FIXTURE[0].id;
      m.redraw.sync();
      await flush();

      resolveList({ ok: true, apps: structuredClone(FIXTURE) });
      await flush();
      expect(root.querySelector('dialog.library-manage[open]')).toBeTruthy();
      expect(need(root, '.library-manage-id').textContent).toContain(FIXTURE[0].name);
      expect(root.querySelector('[role="alert"]')).toBeFalsy();
      expect(shownCalls.length).toBe(1);
    } finally { m.mount(root, null); root.remove(); }
  });

  it('B16: a later peerd:app-installed event does not reopen a closed Manage dialog', async () => {
    let manageId = /** @type {string | null} */ (FIXTURE[0].id);
    const send = makeSend({
      'apps/list': () => ({ ok: true, apps: structuredClone(FIXTURE) }),
    });
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      m.mount(root, {
        view: () => m(LibrarySection, {
          send,
          manageId,
          onManageShown: () => { manageId = null; m.redraw(); },
        }),
      });
      await flush();
      expect(root.querySelector('dialog.library-manage[open]')).toBeTruthy();

      // Close Manage dialog.
      need(root, '.library-manage [aria-label="Close"]').click();
      await flush();
      expect(root.querySelector('dialog.library-manage[open]')).toBeFalsy();

      // Later install event refreshes Library; Manage dialog must remain closed.
      window.dispatchEvent(new CustomEvent('peerd:app-installed', { detail: { appId: 'app-new' } }));
      await flush();
      expect(root.querySelector('dialog.library-manage[open]')).toBeFalsy();
    } finally { m.mount(root, null); root.remove(); }
  });

  it('B16: a Manage request arriving during an in-flight focus refresh clears stale state when confirmation returns empty and keeps timer refreshes running', async () => {
    let listCall = 0;
    /** @type {Array<(value: any) => void>} */
    const pendingLists = [];
    let manageId = /** @type {string | null} */ (null);
    /** @type {Array<string | undefined>} */
    const shownCalls = [];
    const newApp = { ...FIXTURE[0], id: 'app-42', name: 'New App 42' };
    const send = makeSend({
      'apps/list': () => {
        listCall += 1;
        if (listCall === 1) return { ok: true, apps: [] };
        return new Promise((r) => { pendingLists.push(r); });
      },
    });
    let listTick = /** @type {(() => void) | null} */ (null);
    const realSetInterval = window.setInterval;
    window.setInterval = /** @type {typeof window.setInterval} */ ((/** @type {TimerHandler} */ handler, /** @type {number | undefined} */ timeout) => {
      if (timeout === 15000) listTick = /** @type {() => void} */ (handler);
      return realSetInterval(() => {}, timeout);
    });
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      try {
        m.mount(root, {
          view: () => m(LibrarySection, {
            send,
            manageId,
            onManageShown: (/** @type {string | undefined} */ shownId) => {
              shownCalls.push(shownId);
              if (!shownId || manageId === shownId) manageId = null;
            },
          }),
        });
      } finally { window.setInterval = realSetInterval; }
      await flush();
      expect(listCall).toBe(1);
      expect(typeof listTick).toBe('function');

      // Start a focus refresh before #library/manage/app-42 arrives.
      window.dispatchEvent(new Event('focus'));
      await flush();
      expect(pendingLists.length).toBe(1);

      // Open #library/manage/app-42 before the focus refresh replies.
      manageId = 'app-42';
      m.redraw.sync();
      await flush();

      // Must not prematurely clear manageId or report the app missing.
      expect(manageId).toBe('app-42');
      expect(shownCalls.length).toBe(0);
      expect(root.querySelector('[role="alert"]')).toBeFalsy();
      expect(pendingLists.length).toBe(2);

      // Focus refresh resolves with app-42 -> Manage opens cleanly.
      pendingLists[0]({ ok: true, apps: [structuredClone(newApp)] });
      await flush();
      expect(root.querySelector('dialog.library-manage[open]')).toBeTruthy();
      expect(need(root, '.library-manage-id').textContent).toContain('New App 42');
      expect(root.querySelector('[role="alert"]')).toBeFalsy();
      expect(shownCalls).toEqual(['app-42']);
      expect(manageId).toBe(null);

      // Newer confirmation read returns empty -> clear stale Manage state and report missing once.
      pendingLists[1]({ ok: true, apps: [] });
      await flush();
      expect(root.querySelector('dialog.library-manage[open]')).toBeFalsy();
      expect(need(root, '[role="alert"]').textContent).toContain('That app is no longer in your Library.');
      expect(shownCalls).toEqual(['app-42']);
      expect(manageId).toBe(null);

      // Automatic 15-second Library refreshes must keep sending apps/list.
      listTick?.();
      await flush();
      expect(listCall).toBe(4);
      pendingLists[2]({ ok: true, apps: [] });
      await flush();
      expect(shownCalls).toEqual(['app-42']);

      listTick?.();
      await flush();
      expect(listCall).toBe(5);
    } finally { m.mount(root, null); root.remove(); }
  });

  it('B16: stale focus reply followed by empty confirmation before the next render reports missing once and keeps timer refreshes running', async () => {
    let listCall = 0;
    /** @type {Array<(value: any) => void>} */
    const pendingLists = [];
    let manageId = /** @type {string | null} */ (null);
    /** @type {Array<string | undefined>} */
    const shownCalls = [];
    const newApp = { ...FIXTURE[0], id: 'app-42', name: 'New App 42' };
    const send = makeSend({
      'apps/list': () => {
        listCall += 1;
        if (listCall === 1) return { ok: true, apps: [] };
        return new Promise((r) => { pendingLists.push(r); });
      },
    });
    let listTick = /** @type {(() => void) | null} */ (null);
    const realSetInterval = window.setInterval;
    window.setInterval = /** @type {typeof window.setInterval} */ ((/** @type {TimerHandler} */ handler, /** @type {number | undefined} */ timeout) => {
      if (timeout === 15000) listTick = /** @type {() => void} */ (handler);
      return realSetInterval(() => {}, timeout);
    });
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      try {
        m.mount(root, {
          view: () => m(LibrarySection, {
            send,
            manageId,
            onManageShown: (/** @type {string | undefined} */ shownId) => {
              shownCalls.push(shownId);
              if (!shownId || manageId === shownId) manageId = null;
            },
          }),
        });
      } finally { window.setInterval = realSetInterval; }
      await flush();

      window.dispatchEvent(new Event('focus'));
      await flush();
      manageId = 'app-42';
      m.redraw.sync();
      await flush();
      expect(pendingLists.length).toBe(2);

      // Both replies arrive before the next render.
      pendingLists[0]({ ok: true, apps: [structuredClone(newApp)] });
      pendingLists[1]({ ok: true, apps: [] });
      await flush();

      expect(root.querySelector('dialog.library-manage[open]')).toBeFalsy();
      expect(need(root, '[role="alert"]').textContent).toContain('That app is no longer in your Library.');
      expect(shownCalls).toEqual(['app-42']);
      expect(manageId).toBe(null);

      listTick?.();
      await flush();
      expect(listCall).toBe(4);
      pendingLists[2]({ ok: true, apps: [] });
      await flush();

      listTick?.();
      await flush();
      expect(listCall).toBe(5);
    } finally { m.mount(root, null); root.remove(); }
  });

  it('B16: a cached Manage match stays pending until a later read confirms it, reports missing once after the next render, and keeps timer refreshes running', async () => {
    let listCall = 0;
    /** @type {Array<(value: any) => void>} */
    const pendingLists = [];
    let manageId = /** @type {string | null} */ (null);
    /** @type {Array<string | undefined>} */
    const shownCalls = [];
    const cachedApp = { ...FIXTURE[0], id: 'app-42', name: 'Cached App 42' };
    const send = makeSend({
      'apps/list': () => {
        listCall += 1;
        if (listCall === 1) return { ok: true, apps: [structuredClone(cachedApp)] };
        return new Promise((r) => { pendingLists.push(r); });
      },
    });
    let listTick = /** @type {(() => void) | null} */ (null);
    const realSetInterval = window.setInterval;
    window.setInterval = /** @type {typeof window.setInterval} */ ((/** @type {TimerHandler} */ handler, /** @type {number | undefined} */ timeout) => {
      if (timeout === 15000) listTick = /** @type {() => void} */ (handler);
      return realSetInterval(() => {}, timeout);
    });
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      try {
        m.mount(root, {
          view: () => m(LibrarySection, {
            send,
            manageId,
            onManageShown: (/** @type {string | undefined} */ shownId) => {
              shownCalls.push(shownId);
              if (!shownId || manageId === shownId) manageId = null;
            },
          }),
        });
      } finally { window.setInterval = realSetInterval; }
      await flush();
      expect(listCall).toBe(1);
      expect(typeof listTick).toBe('function');

      // Start an earlier focus refresh before #library/manage/app-42 arrives.
      window.dispatchEvent(new Event('focus'));
      await flush();
      expect(pendingLists.length).toBe(1);

      // Open #library/manage/app-42 while app-42 is still in the cached list.
      manageId = 'app-42';
      m.redraw.sync();
      await flush();

      // Manage opens from cache and Home returns to #library, while a fresh read starts after the request.
      expect(root.querySelector('dialog.library-manage[open]')).toBeTruthy();
      expect(need(root, '.library-manage-id').textContent).toContain('Cached App 42');
      expect(shownCalls).toEqual(['app-42']);
      expect(manageId).toBe(null);
      expect(pendingLists.length).toBe(2);

      // The focus read started before the request must not confirm the cached match.
      pendingLists[0]({ ok: true, apps: [structuredClone(cachedApp)] });
      await flush();
      expect(root.querySelector('dialog.library-manage[open]')).toBeTruthy();
      expect(root.querySelector('[role="alert"]')).toBeFalsy();

      // Fresh read started after the request returns empty -> close Manage and report missing once.
      pendingLists[1]({ ok: true, apps: [] });
      await flush();
      expect(root.querySelector('dialog.library-manage[open]')).toBeFalsy();
      expect(need(root, '[role="alert"]').textContent).toContain('That app is no longer in your Library.');
      expect(shownCalls).toEqual(['app-42']);
      expect(manageId).toBe(null);

      // Automatic 15-second Library refreshes must keep sending apps/list.
      listTick?.();
      await flush();
      expect(listCall).toBe(4);
      pendingLists[2]({ ok: true, apps: [] });
      await flush();
      expect(shownCalls).toEqual(['app-42']);

      listTick?.();
      await flush();
      expect(listCall).toBe(5);
    } finally { m.mount(root, null); root.remove(); }
  });

  it('B16: a cached Manage match whose fresh empty reply arrives before the next render reports missing once and keeps timer refreshes running', async () => {
    let listCall = 0;
    /** @type {Array<(value: any) => void>} */
    const pendingLists = [];
    let manageId = /** @type {string | null} */ (null);
    /** @type {Array<string | undefined>} */
    const shownCalls = [];
    const cachedApp = { ...FIXTURE[0], id: 'app-42', name: 'Cached App 42' };
    const send = makeSend({
      'apps/list': () => {
        listCall += 1;
        if (listCall === 1) return { ok: true, apps: [structuredClone(cachedApp)] };
        return new Promise((r) => { pendingLists.push(r); });
      },
    });
    let listTick = /** @type {(() => void) | null} */ (null);
    const realSetInterval = window.setInterval;
    window.setInterval = /** @type {typeof window.setInterval} */ ((/** @type {TimerHandler} */ handler, /** @type {number | undefined} */ timeout) => {
      if (timeout === 15000) listTick = /** @type {() => void} */ (handler);
      return realSetInterval(() => {}, timeout);
    });
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      try {
        m.mount(root, {
          view: () => m(LibrarySection, {
            send,
            manageId,
            onManageShown: (/** @type {string | undefined} */ shownId) => {
              shownCalls.push(shownId);
              if (!shownId || manageId === shownId) manageId = null;
            },
          }),
        });
      } finally { window.setInterval = realSetInterval; }
      await flush();
      expect(listCall).toBe(1);

      // Open #library/manage/app-42 while app-42 is in the cached list; reply arrives before the next render.
      manageId = 'app-42';
      m.redraw.sync();
      expect(pendingLists.length).toBe(1);
      pendingLists[0]({ ok: true, apps: [] });
      await flush();

      expect(root.querySelector('dialog.library-manage[open]')).toBeFalsy();
      expect(need(root, '[role="alert"]').textContent).toContain('That app is no longer in your Library.');
      expect(shownCalls).toEqual(['app-42']);
      expect(manageId).toBe(null);

      listTick?.();
      await flush();
      expect(listCall).toBe(3);
      pendingLists[1]({ ok: true, apps: [] });
      await flush();

      listTick?.();
      await flush();
      expect(listCall).toBe(4);
    } finally { m.mount(root, null); root.remove(); }
  });

  it('B16: explicit Manage dismissal on a cached match stays closed without an alert when the confirmation read returns empty', async () => {
    let listCall = 0;
    /** @type {Array<(value: any) => void>} */
    const pendingLists = [];
    let manageId = /** @type {string | null} */ (null);
    /** @type {Array<string | undefined>} */
    const shownCalls = [];
    const cachedApp = { ...FIXTURE[0], id: 'app-42', name: 'Cached App 42' };
    const send = makeSend({
      'apps/list': () => {
        listCall += 1;
        if (listCall === 1) return { ok: true, apps: [structuredClone(cachedApp)] };
        return new Promise((r) => { pendingLists.push(r); });
      },
    });
    let listTick = /** @type {(() => void) | null} */ (null);
    const realSetInterval = window.setInterval;
    window.setInterval = /** @type {typeof window.setInterval} */ ((/** @type {TimerHandler} */ handler, /** @type {number | undefined} */ timeout) => {
      if (timeout === 15000) listTick = /** @type {() => void} */ (handler);
      return realSetInterval(() => {}, timeout);
    });
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      try {
        m.mount(root, {
          view: () => m(LibrarySection, {
            send,
            manageId,
            onManageShown: (/** @type {string | undefined} */ shownId) => {
              shownCalls.push(shownId);
              if (!shownId || manageId === shownId) manageId = null;
            },
          }),
        });
      } finally { window.setInterval = realSetInterval; }
      await flush();

      manageId = 'app-42';
      m.redraw.sync();
      await flush();
      expect(root.querySelector('dialog.library-manage[open]')).toBeTruthy();
      expect(pendingLists.length).toBe(1);

      need(root, '.library-manage [aria-label="Close"]').click();
      await flush();
      expect(root.querySelector('dialog.library-manage[open]')).toBeFalsy();

      pendingLists[0]({ ok: true, apps: [] });
      await flush();
      expect(root.querySelector('dialog.library-manage[open]')).toBeFalsy();
      expect(root.querySelector('[role="alert"]')).toBeFalsy();
      expect(shownCalls).toEqual(['app-42']);

      listTick?.();
      await flush();
      expect(listCall).toBe(3);
    } finally { m.mount(root, null); root.remove(); }
  });

  it('B16: explicit Manage dismissal stays closed when the confirmation read arrives', async () => {
    let listCall = 0;
    /** @type {Array<(value: any) => void>} */
    const pendingLists = [];
    let manageId = /** @type {string | null} */ (null);
    /** @type {Array<string | undefined>} */
    const shownCalls = [];
    const newApp = { ...FIXTURE[0], id: 'app-42', name: 'New App 42' };
    const send = makeSend({
      'apps/list': () => {
        listCall += 1;
        if (listCall === 1) return { ok: true, apps: [] };
        return new Promise((r) => { pendingLists.push(r); });
      },
    });
    let listTick = /** @type {(() => void) | null} */ (null);
    const realSetInterval = window.setInterval;
    window.setInterval = /** @type {typeof window.setInterval} */ ((/** @type {TimerHandler} */ handler, /** @type {number | undefined} */ timeout) => {
      if (timeout === 15000) listTick = /** @type {() => void} */ (handler);
      return realSetInterval(() => {}, timeout);
    });
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      try {
        m.mount(root, {
          view: () => m(LibrarySection, {
            send,
            manageId,
            onManageShown: (/** @type {string | undefined} */ shownId) => {
              shownCalls.push(shownId);
              if (!shownId || manageId === shownId) manageId = null;
            },
          }),
        });
      } finally { window.setInterval = realSetInterval; }
      await flush();

      window.dispatchEvent(new Event('focus'));
      await flush();
      manageId = 'app-42';
      m.redraw.sync();
      await flush();
      expect(pendingLists.length).toBe(2);

      // Focus reply opens Manage, then the user explicitly closes it.
      pendingLists[0]({ ok: true, apps: [structuredClone(newApp)] });
      await flush();
      expect(root.querySelector('dialog.library-manage[open]')).toBeTruthy();
      need(root, '.library-manage [aria-label="Close"]').click();
      await flush();
      expect(root.querySelector('dialog.library-manage[open]')).toBeFalsy();

      // Confirmation read arrives with app-42 -> Manage must remain closed and timer must keep ticking.
      pendingLists[1]({ ok: true, apps: [structuredClone(newApp)] });
      await flush();
      expect(root.querySelector('dialog.library-manage[open]')).toBeFalsy();
      expect(root.querySelector('[role="alert"]')).toBeFalsy();
      expect(shownCalls).toEqual(['app-42']);

      listTick?.();
      await flush();
      expect(listCall).toBe(4);
    } finally { m.mount(root, null); root.remove(); }
  });

  it('B16: confirms a missing Manage target only with a list read started after the request', async () => {
    let listCall = 0;
    /** @type {Array<(value: any) => void>} */
    const pendingLists = [];
    let manageId = /** @type {string | null} */ (null);
    /** @type {Array<string | undefined>} */
    const shownCalls = [];
    const send = makeSend({
      'apps/list': () => {
        listCall += 1;
        if (listCall === 1) return { ok: true, apps: [] };
        return new Promise((r) => { pendingLists.push(r); });
      },
    });
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      m.mount(root, {
        view: () => m(LibrarySection, {
          send,
          manageId,
          onManageShown: (/** @type {string | undefined} */ shownId) => {
            shownCalls.push(shownId);
            if (!shownId || manageId === shownId) manageId = null;
          },
        }),
      });
      await flush();

      // Start focus refresh (listCall 2) before manage request.
      window.dispatchEvent(new Event('focus'));
      await flush();
      expect(pendingLists.length).toBe(1);

      // Navigate to missing target before focus refresh finishes.
      manageId = 'app-missing-42';
      m.redraw.sync();
      await flush();

      // Focus refresh resolves empty: it started BEFORE the request, so it cannot confirm missing.
      pendingLists[0]({ ok: true, apps: [] });
      await flush();
      expect(shownCalls.length).toBe(0);
      expect(manageId).toBe('app-missing-42');
      expect(root.querySelector('[role="alert"]')).toBeFalsy();
      expect(pendingLists.length).toBe(2);

      // Confirmation read (started AFTER the request) resolves empty -> now report missing and consume request.
      pendingLists[1]({ ok: true, apps: [] });
      await flush();
      expect(shownCalls).toEqual(['app-missing-42']);
      expect(manageId).toBe(null);
      expect(root.querySelector('dialog.library-manage[open]')).toBeFalsy();
      expect(need(root, '[role="alert"]').textContent).toContain('That app is no longer in your Library.');
    } finally { m.mount(root, null); root.remove(); }
  });

  it('B17: Share keeps the draft across network changes and unlock until Cancel', async () => {
    const publisher = encodeDidKey(new Uint8Array(32));
    const versionApp = {
      ...FIXTURE[0], id: 'app-ver', name: 'Draft app', source: 'local',
      dweb: { local: true, based_on: { dwapp_id: 'b'.repeat(64), publisher, version_id: 'a'.repeat(64) } },
    };
    /** @type {string[]} */
    const scopes = [];
    const send = makeSend({ 'apps/list': () => ({ ok: true, apps: [structuredClone(versionApp)] }) });
    const attrs = { dweb: true, vaultLocked: true,
      onRequireUnlock: (/** @type {string | undefined} */ scope) => { scopes.push(scope ?? ''); } };
    const { root, unmount } = await mountView(send, attrs);
    const openShare = async () => {
      await openManage(root, 'app-ver');
      clickText(root, '.pd-menu-row', 'Share your version');
      await flush();
      return /** @type {HTMLInputElement[]} */ ([...root.querySelectorAll('.library-share input')]);
    };
    try {
      const [nameInput, noteInput] = await openShare();
      nameInput.value = 'Custom timer';
      nameInput.dispatchEvent(new Event('input'));
      noteInput.value = 'Added pause button';
      noteInput.dispatchEvent(new Event('input'));
      await flush();
      attrs.dweb = false;
      m.redraw.sync();
      attrs.dweb = true;
      m.redraw.sync();
      expect(root.querySelector('.library-share')).toBeFalsy();
      await openShare();
      clickText(root, '.library-share button', 'Share my version');
      await flush();
      expect(scopes).toEqual(['share']);
      expect(send.calls.some((c) => c.type === 'dweb/base/share-app')).toBe(false);

      // Unlock and reopen Share: draft is restored without auto-publishing.
      attrs.vaultLocked = false;
      m.redraw.sync();
      await flush();
      expect(send.calls.some((c) => c.type === 'dweb/base/share-app')).toBe(false);
      const [restoredName, restoredNote] = await openShare();
      expect(restoredName.value).toBe('Custom timer');
      expect(restoredNote.value).toBe('Added pause button');

      clickText(root, '.library-share button', 'Share my version');
      attrs.dweb = false;
      m.redraw.sync();
      await flush();
      expect(send.calls.some(c => c.type === 'dweb/base/share-app')).toBe(false);
      attrs.dweb = true;
      m.redraw.sync();
      expect((await openShare())[1].value).toBe('Added pause button');
      clickText(root, '.library-share button', 'Cancel');
      await flush();
      const [freshName, freshNote] = await openShare();
      expect(freshName.value).toBe('Custom timer');
      expect(freshNote.value).toBe('');
    } finally { unmount(); }
  });

  it('B18: locked Git import keeps URL, ref and name, offers unlock, and requires a new Import action', async () => {
    let vaultLocked = true;
    /** @type {string[]} */
    const scopes = [];
    let importCalls = 0;
    const send = makeSend({
      'apps/import-git': () => {
        importCalls += 1;
        if (vaultLocked) return { ok: false, error: 'vault-locked' };
        return { ok: true, record: { id: 'app-git-1', name: 'My Repo' } };
      },
      'apps/open': () => ({ ok: true }),
    });
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      m.mount(root, {
        view: () => m(LibrarySection, {
          send, vaultLocked,
          onRequireUnlock: (/** @type {string | undefined} */ scope) => { scopes.push(scope ?? ''); },
        }),
      });
      await flush();
      need(root, '.library-more').click();
      await flush();
      clickText(root, '.library-menu-item', 'Import from Git');
      await flush();
      const [urlInput, refInput, nameInput] = /** @type {HTMLInputElement[]} */ ([...root.querySelectorAll('.library-git-import input')]);
      urlInput.value = 'https://github.com/example/demo-app';
      urlInput.dispatchEvent(new Event('input'));
      refInput.value = 'main';
      refInput.dispatchEvent(new Event('input'));
      nameInput.value = 'My Repo';
      nameInput.dispatchEvent(new Event('input'));
      await flush();

      clickText(root, '.library-git-import button', 'Import');
      await flush();
      expect(scopes).toEqual(['import']);
      const formText = need(root, '.library-git-import').textContent ?? '';
      expect(formText).toContain('locked');
      expect(formText.includes('Try again')).toBe(false);
      expect(byText(root, '.library-git-import button', 'Unlock')).toBeTruthy();
      const [keptUrl, keptRef, keptName] = /** @type {HTMLInputElement[]} */ ([...root.querySelectorAll('.library-git-import input')]);
      expect([keptUrl.value, keptRef.value, keptName.value]).toEqual(['https://github.com/example/demo-app', 'main', 'My Repo']);

      // After unlock, fields stay intact and nothing auto-imports.
      vaultLocked = false;
      m.redraw.sync();
      await flush();
      expect(importCalls).toBe(0);

      // Explicit second Import succeeds.
      clickText(root, '.library-git-import button', 'Import');
      await flush();
      expect(importCalls).toBe(1);
    } finally { m.mount(root, null); root.remove(); }
  });

  it('B18: lock reply while Home still reports unlocked refreshes lock state and keeps warning until Peerd confirms unlock', async () => {
    let vaultLocked = false;
    /** @type {string[]} */
    const scopes = [];
    let reconcileCalls = 0;
    /** @type {(value: any) => void} */
    let resolveReconcile = () => {};
    const send = makeSend({
      'apps/import-git': () => ({ ok: false, error: 'vault-locked' }),
    });
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      m.mount(root, {
        view: () => m(LibrarySection, {
          send, vaultLocked,
          refreshState: () => {
            reconcileCalls += 1;
            return new Promise((r) => { resolveReconcile = r; });
          },
          onRequireUnlock: (/** @type {string | undefined} */ scope) => { scopes.push(scope ?? ''); },
        }),
      });
      await flush();
      need(root, '.library-more').click();
      await flush();
      clickText(root, '.library-menu-item', 'Import from Git');
      await flush();
      const [urlInput, refInput, nameInput] = /** @type {HTMLInputElement[]} */ ([...root.querySelectorAll('.library-git-import input')]);
      urlInput.value = 'https://github.com/example/demo-app';
      urlInput.dispatchEvent(new Event('input'));
      refInput.value = 'main';
      refInput.dispatchEvent(new Event('input'));
      nameInput.value = 'My Repo';
      nameInput.dispatchEvent(new Event('input'));
      await flush();

      clickText(root, '.library-git-import button', 'Import');
      await flush();

      // Next render still reports vaultLocked: false -> lock warning and Unlock button must stay visible.
      m.redraw.sync();
      await flush();
      expect(reconcileCalls).toBe(1);
      expect(scopes).toEqual(['import']);
      const formText = need(root, '.library-git-import').textContent ?? '';
      expect(formText).toContain('Peerd is locked');
      expect(byText(root, '.library-git-import button', 'Unlock')).toBeTruthy();

      // Reconcile confirms locked -> warning remains until Peerd confirms unlock.
      resolveReconcile({ ok: true, state: { vault: { initialized: true, locked: true } } });
      vaultLocked = true;
      m.redraw.sync();
      await flush();
      expect(need(root, '.library-git-import').textContent ?? '').toContain('Peerd is locked');

      // Peerd confirms unlock -> warning clears while keeping inputs intact.
      vaultLocked = false;
      m.redraw.sync();
      await flush();
      expect((need(root, '.library-git-import').textContent ?? '').includes('Peerd is locked')).toBe(false);
      const [keptUrl, keptRef, keptName] = /** @type {HTMLInputElement[]} */ ([...root.querySelectorAll('.library-git-import input')]);
      expect([keptUrl.value, keptRef.value, keptName.value]).toEqual(['https://github.com/example/demo-app', 'main', 'My Repo']);
    } finally { m.mount(root, null); root.remove(); }
  });

  it('B35: Recent stacks caption labels above the narrow breakpoint when combined width exceeds the tile', async () => {
    const links = ['/shared/coop.css', '/home/library.css'].map((href) => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = href;
      document.head.appendChild(link);
      return link;
    });
    const publisher = encodeDidKey(new Uint8Array(32));
    const longOriginApp = {
      ...FIXTURE[0], id: 'app-long-ver', name: 'Focus timer copy', source: 'local', lastOpenedAt: 300,
      dweb: { local: true, based_on: { publisher, dwapp_id: 'dw-focus' } },
    };
    const origApp = {
      ...FIXTURE[1], id: 'app-orig-focus', name: 'Focus timer', source: 'dweb', lastOpenedAt: 200,
      dweb: { local: false, publisher, dwapp_id: 'dw-focus' },
    };
    const shortApp = {
      ...FIXTURE[2], id: 'app-short', name: 'Pad', source: 'imported', lastOpenedAt: 100,
    };
    const send = makeSend({
      'apps/list': () => ({ ok: true, apps: [structuredClone(longOriginApp), structuredClone(origApp), structuredClone(shortApp)] }),
      'contacts/list': () => ({ ok: true, contacts: [{ did: publisher, name: 'Ana', saved: true }] }),
    });
    const root = document.createElement('div');
    root.style.width = '920px';
    document.body.appendChild(root);
    const prevShell = document.documentElement.getAttribute('data-shell');
    document.documentElement.dataset.shell = 'browser';
    try {
      await Promise.all(links.map((link) => link.sheet ? Promise.resolve() : new Promise((resolve) => {
        link.addEventListener('load', resolve, { once: true });
        link.addEventListener('error', resolve, { once: true });
      })));
      m.mount(root, { view: () => m(LibrarySection, { send, dweb: true }) });
      await flush();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const captions = [...root.querySelectorAll('.library-recent .library-caption')];
      expect(captions.length).toBe(3);
      // Tile 1 ("Focus timer copy" + "Your version of Focus timer") overflows one line at 920px so it stacks.
      expect(captions[0].classList.contains('is-stacked')).toBe(true);
      expect(getComputedStyle(captions[0]).display).toBe('grid');
      // Tile 3 ("Pad" + "Imported") fits comfortably on one line and stays unstacked.
      expect(captions[2].classList.contains('is-stacked')).toBe(false);
    } finally {
      m.mount(root, null);
      root.remove();
      for (const link of links) link.remove();
      if (prevShell === null) document.documentElement.removeAttribute('data-shell');
      else document.documentElement.setAttribute('data-shell', prevShell);
    }
  });

  it('B36: Manage shows the release size immediately after publishing and omits unknown sizes', async () => {
    const publisher = encodeDidKey(new Uint8Array(32));
    const versionHash = 'a'.repeat(64);
    const localApp = { ...FIXTURE[0], id: 'app-pub-size', name: 'Size Demo', source: 'local', shared: false };
    const unknownApp = { ...FIXTURE[1], id: 'app-no-size', name: 'Unshared Draft', source: 'local', shared: false };
    const send = makeSend({
      'apps/list': () => ({ ok: true, apps: [structuredClone(localApp), structuredClone(unknownApp)] }),
      'dweb/base/share-app': () => ({
        ok: true, uri: `peerd://${publisher}/${versionHash}`, hash: versionHash,
        size: 18432, slug: 'size-demo', dwapp_id: 'dw-size', seq: 1, publisher,
      }),
      'dweb/distributed/info': () => ({ ok: true, running: true, announcedHashes: [versionHash] }),
    });
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      m.mount(root, { view: () => m(LibrarySection, { send, dweb: true }) });
      await flush();
      // Unpublished app has genuinely unknown size -> omitted.
      need(root, '[data-app-id="app-no-size"] .library-kebab').click();
      await flush();
      expect((need(root, '.library-manage-id').textContent ?? '').includes('KB')).toBe(false);
      need(root, '.library-manage [aria-label="Close"]').click();
      await flush();

      // Share localApp -> response carries size: 18432 (18 KB).
      need(root, '[data-app-id="app-pub-size"] .library-kebab').click();
      await flush();
      clickText(root, '.library-manage .pd-menu-row', 'Share');
      await flush();
      clickText(root, '.library-share button.primary', 'Share');
      await flush();

      // Open Manage immediately after publish -> must show 18 KB without reload.
      need(root, '[data-app-id="app-pub-size"] .library-kebab').click();
      await flush();
      expect(need(root, '.library-manage-id').textContent).toContain('18 KB');
    } finally { m.mount(root, null); root.remove(); }
  });

  it('B37: removing an app clears a previous share notice in the same Library view', async () => {
    const publisher = encodeDidKey(new Uint8Array(32));
    const versionHash = 'b'.repeat(64);
    const localApp = { ...FIXTURE[0], id: 'app-share-del', name: 'Temp Tool', source: 'local', shared: false };
    const send = makeSend({
      'apps/list': () => ({ ok: true, apps: [structuredClone(localApp), structuredClone(FIXTURE[1])] }),
      'dweb/base/share-app': () => ({
        ok: true, uri: `peerd://${publisher}/${versionHash}`, hash: versionHash,
        size: 4096, slug: 'temp-tool', dwapp_id: 'dw-temp', seq: 1, publisher,
      }),
      'apps/delete': () => ({ ok: true }),
    });
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      m.mount(root, { view: () => m(LibrarySection, { send, dweb: true }) });
      await flush();
      need(root, '[data-app-id="app-share-del"] .library-kebab').click();
      await flush();
      clickText(root, '.library-manage .pd-menu-row', 'Share');
      await flush();
      clickText(root, '.library-share button.primary', 'Share');
      await flush();
      expect(root.querySelector('.library-notice')?.textContent).toContain('Shared Temp Tool.');

      // Remove the same app -> old share notice must be gone.
      need(root, '[data-app-id="app-share-del"] .library-kebab').click();
      await flush();
      clickText(root, '.library-manage .pd-menu-row', 'Remove from Library');
      await flush();
      clickText(root, '.library-remove button.primary', 'Remove');
      await flush();
      expect(root.querySelector('.library-notice')).toBe(null);
    } finally { m.mount(root, null); root.remove(); }
  });
});
