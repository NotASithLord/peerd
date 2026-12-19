import { describe, expect, test } from 'bun:test';
import { ICONS } from '../../../extension/shared/icons.js';
import { DEFAULT_FAVICON, appFaviconHref, manageView } from '../../../extension/engine-tabs/app-tab/tab-identity.js';

const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const page = (name: string) => Bun.file(`./extension/engine-tabs/${name}`).text();

describe('App tab identity', () => {
  test('the favicon is the icon of the App when the reply has a safe one', () => {
    expect(appFaviconHref({ ok: true, art: { 'app-1': { icon: PNG } } }, 'app-1')).toBe(PNG);
  });

  test('the favicon stays the Peerd icon for a refusal, a missing icon and an unsafe value', () => {
    for (const reply of [
      null,
      { ok: false, error: 'vault-locked' },
      { ok: true, art: {} },
      { ok: true, art: { 'app-1': null } },
      { ok: true, art: { 'app-1': { preview: PNG } } },
      { ok: true, art: { 'app-2': { icon: PNG } } },
      { ok: false, art: { 'app-1': { icon: PNG } } },
      { ok: true, art: { 'app-1': { icon: 'data:image/svg+xml;base64,PHN2Zz4=' } } },
      { ok: true, art: { 'app-1': { icon: 'https://example.test/icon.png' } } },
    ]) expect(appFaviconHref(reply, 'app-1')).toBe(DEFAULT_FAVICON);
    expect(appFaviconHref({ ok: true, art: { toString: { icon: PNG } } }, 'constructor')).toBe(DEFAULT_FAVICON);
  });

  test('Manage this app opens the Library view of that App', () => {
    expect(manageView('app-1')).toBe('library/manage/app-1');
    expect(manageView('a/b c')).toBe('library/manage/a%2Fb%20c');
  });

  test('the tab shows the App name alone and asks for the art of its own id only', async () => {
    const host = await page('app-tab/app-tab.js');
    const html = await page('app-tab/index.html');
    expect(html).toContain('<title>App</title>');
    expect(html).toContain('<link rel="icon" id="app-favicon" type="image/png" href="/icons/icon32.png">');
    expect(host).toContain('if (appMeta?.name) document.title = appMeta.name;');
    expect(host).toContain("uiRuntime.send({ type: 'apps/art', appIds: [appId] })");
    expect(host).toContain("byId('app-favicon').setAttribute('href', appFaviconHref(reply, appId))");
    expect(host).toContain('openHome(manageView(appId))');
    // why: a pinned tile is a tab that the user pinned. The page pins nothing.
    expect(host).not.toContain('pinned:');
  });
});

describe('App tab host controls', () => {
  test('one group holds the five named icon buttons', async () => {
    const html = await page('app-tab/index.html');
    const group = html.slice(html.indexOf('<div id="host-controls"'), html.indexOf('<script src="/engine-tabs/app-tab/app-tab.js"'));
    const buttons = [...group.matchAll(/<button id="([^"]+)" type="button" aria-label="([^"]+)" title="([^"]+)"/g)]
      .map(([, id, label, title]) => [id, label, title]);
    expect(buttons).toEqual([
      ['manage-btn', 'Manage this app', 'Manage this app'],
      ['fullscreen-btn', 'Full screen', 'Full screen'],
      ['actor-chat-toggle', 'Chat with this app', 'Chat with this app'],
      ['export-btn', 'Export', 'Export'],
      ['mode-toggle', 'Edit', 'Edit'],
    ]);
    expect(group.match(/<button /g)?.length).toBe(5);
    expect(html).toContain('@media (max-width: 539px) { #host-controls #manage-btn { display: none; } }');
    // why the buttons: the e2e full-screen check reads the display of each button.
    expect(html).toContain(':root:fullscreen #host-controls button,');
  });

  test('the icons that the shared set has come from it', async () => {
    const host = await page('app-tab/app-tab.js');
    expect(host).toContain('drawIcon(manageBtn, ICONS.settings);');
    expect(host).toContain('drawIcon(exportBtn, ICONS.download);');
    expect(host).toContain("name === 'Edit' ? ICONS.edit : VIEW_ICON");
    for (const name of ['settings', 'download', 'edit'] as const) expect(ICONS[name].length).toBeGreaterThan(0);
  });

  test('the page reads the shared tokens and sets no inline style', async () => {
    const html = await page('app-tab/index.html');
    const host = await page('app-tab/app-tab.js');
    const consent = await page('app-tab/consent-bar.js');
    expect(html).toContain('<link rel="stylesheet" href="/shared/brand.css">');
    expect(html).not.toMatch(/ style="/);
    expect(html).not.toMatch(/#a78bfa|#101112|#1a0e0e/i);
    expect(`${host}${consent}`).not.toContain('cssText');
    expect(consent).toContain("bar.className = 'app-consent';");
    expect(consent).toContain("b.className = val ? 'primary' : 'secondary';");
    expect(html).toContain('.app-consent button { min-height: 44px;');
  });
});

describe('Engine tab brand', () => {
  const pages = ['app-tab/index.html', 'vm-tab/index.html', 'notebook-tab/index.html', 'pod-tab/index.html'];

  test('no engine tab has letter spans or its own favicon drawing', async () => {
    for (const name of pages) {
      const html = await page(name);
      expect(html).not.toContain('peerd-brand');
      expect(html).not.toContain('b-e2');
      expect(html).not.toContain('rel="icon" type="image/svg+xml"');
      expect(html).toContain('href="/icons/icon32.png"');
      expect(html).toContain('<svg class="wordmark" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 500 100" role="img" aria-label="Peerd">');
    }
  });

  test('the inline wordmark is the shared drawing', async () => {
    const drawing = (await Bun.file('./extension/shared/brand/wordmark.svg').text()).trim();
    const paths = [...drawing.matchAll(/ d="([^"]+)"/g)].map(match => match[1]);
    const fills = [...drawing.matchAll(/<rect[^>]* fill="([^"]+)"/g)].map(match => match[1]);
    expect(paths).toHaveLength(5);
    expect(fills).toEqual(['#00B7EB', '#EF4444', '#F59E0B', '#22C55E', '#D946EF']);
    for (const name of pages) {
      const html = await page(name);
      for (const path of paths) expect(html).toContain(`d="${path}"`);
      for (const fill of fills) expect(html).toContain(`fill="${fill}"`);
    }
  });

  test('the spinners are one accent arc and the code surfaces set the dark values', async () => {
    for (const name of ['vm-tab/styles.css', 'notebook-tab/styles.css', 'pod-tab/styles.css']) {
      const css = await page(name);
      expect(css).not.toContain('conic-gradient');
      expect(css).not.toMatch(/#00b7eb|#ef4444|#f59e0b|#22c55e|#d946ef|#34d399/i);
      expect(css).toContain('color-scheme: dark;');
      expect(css).toContain('--accent: #91A5FF;');
      expect(css).toContain('--border: #373947;');
      expect(css).not.toContain('prefers-color-scheme: light');
    }
  });

  test('the terminal banner writes the name in the default color', async () => {
    const vm = await page('vm-tab/vm-tab.js');
    expect(vm).toContain("const BRAND = '\\x1b[1mPeerd\\x1b[0m';");
    expect(vm).not.toContain('38;2;');
  });
});
