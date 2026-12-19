import { describe, expect, test } from 'bun:test';
import browser from '../../extension/shared/browser-api.js';
import { homeUrl, openHome, pickHomeTab, sameViewTabs } from '../../extension/shared/open-home.js';
import { isHomeSender } from '../../extension/shared/sender-trust.js';

const HOME = browser.runtime.getURL('home/home.html');

type Tab = { id: number, windowId: number, pinned: boolean, url: string };

// Swap the browser's tabs and windows for one call, then put them back.
const withBrowser = async (tabs: Tab[], currentWindow: number, run: () => Promise<void>) => {
  const native = browser as unknown as Record<string, unknown>;
  const saved = { tabs: native.tabs, windows: native.windows };
  const calls: (string | { url: string, windowId?: number })[] = [];
  native.tabs = {
    query: async () => tabs,
    update: async (id: number, properties: { active?: boolean, url?: string }) => {
      calls.push(`activate tab ${id}${properties.url ? ` at ${properties.url.slice(HOME.length)}` : ''}`);
    },
    create: async (tab: { url: string, windowId?: number }) => { calls.push(tab); },
  };
  native.windows = {
    getCurrent: async () => ({ id: currentWindow }),
    update: async (id: number) => { calls.push(`focus window ${id}`); },
  };
  try { await run(); } finally {
    native.tabs = saved.tabs;
    native.windows = saved.windows;
  }
  return calls;
};

describe('openHome', () => {
  test('picks the Home tab in the caller\'s window, the pinned one first', () => {
    const homes = [
      { id: 1, windowId: 10, pinned: true },
      { id: 2, windowId: 20, pinned: false },
      { id: 3, windowId: 20, pinned: true },
    ];
    expect(pickHomeTab(homes, 20)?.id).toBe(3);
    expect(pickHomeTab(homes, 10)?.id).toBe(1);
    // A window with no Home tab falls back to the first one anywhere.
    expect(pickHomeTab(homes, 30)?.id).toBe(1);
    expect(pickHomeTab([{ id: 2, windowId: 20 }, { id: 4, windowId: 20 }], 20)?.id).toBe(2);
    expect(pickHomeTab([], 20)).toBeUndefined();
  });

  test('Home uses the pinned tab in the event window or the current window', async () => {
    const tabs = [
      { id: 1, windowId: 10, pinned: true, url: HOME },
      { id: 5, windowId: 20, pinned: false, url: 'https://example.com/' },
      { id: 6, windowId: 20, pinned: true, url: `${HOME}#library` },
    ];
    const expected = ['activate tab 6 at #discover', 'focus window 20'];
    expect(await withBrowser(tabs, 20, () => openHome('discover'))).toEqual(expected);
    expect(await withBrowser(tabs, 10, () => openHome('discover', { windowId: 20 }))).toEqual(expected);
  });

  test('keeps the browser-shell mode of the tab it reuses', async () => {
    const calls = await withBrowser([
      { id: 7, windowId: 20, pinned: false, url: `${HOME}?shell=browser#start` },
    ], 20, () => openHome('library'));
    expect(calls).toEqual(['activate tab 7 at ?shell=browser#library', 'focus window 20']);
  });

  test('with no Home tab it opens one', async () => {
    const calls = await withBrowser([{ id: 5, windowId: 20, pinned: false, url: 'https://example.com/' }],
      20, () => openHome());
    expect(calls).toEqual([{ url: HOME }]);
  });

  test('a target with a tail travels whole in the fragment', async () => {
    const created = await withBrowser([], 20, () => openHome('discover/app/x'));
    expect(created).toEqual([{ url: `${HOME}#discover/app/x` }]);
    const reused = await withBrowser([
      { id: 6, windowId: 20, pinned: false, url: `${HOME}#library` },
    ], 20, () => openHome('library/manage/app-1'));
    expect(reused).toEqual(['activate tab 6 at #library/manage/app-1', 'focus window 20']);
  });

  test('the URL has the browser query only in the browser shell', () => {
    expect(homeUrl(HOME)).toBe(HOME);
    expect(homeUrl(HOME, 'library')).toBe(`${HOME}#library`);
    expect(homeUrl(HOME, 'discover/app/x', false)).toBe(`${HOME}#discover/app/x`);
    expect(homeUrl(HOME, undefined, true)).toBe(`${HOME}?shell=browser`);
    expect(homeUrl(HOME, 'discover/app/x', true)).toBe(`${HOME}?shell=browser#discover/app/x`);
  });

  test('the browser shell URL is a trusted Home sender', () => {
    const id = 'abcdefghijklmnopabcdefghijklmnop';
    const origin = `chrome-extension://${id}/`;
    const base = `${origin}home/home.html`;
    const trust = { runtimeId: id, extensionOrigin: origin, homeUrl: base };
    for (const target of [undefined, 'library', 'discover/app/x']) {
      expect(isHomeSender({ id, url: homeUrl(base, target, true), tab: { id: 1 } }, trust)).toBe(true);
    }
    expect(isHomeSender({ id, url: `${base}?shell=other#library`, tab: { id: 1 } }, trust)).toBe(false);
  });

  test('in the browser shell only a tab of the same view is reused', async () => {
    const tabs = [
      { id: 1, windowId: 20, pinned: false, url: `${HOME}?shell=browser#start` },
      { id: 2, windowId: 20, pinned: false, url: `${HOME}?shell=browser#library` },
      { id: 3, windowId: 20, pinned: false, url: `${HOME}?shell=browser#discover/app/x` },
    ];
    expect(sameViewTabs(tabs, 'library/manage/a').map((tab) => tab.id)).toEqual([2]);
    expect(sameViewTabs(tabs, 'discover').map((tab) => tab.id)).toEqual([3]);
    expect(sameViewTabs(tabs, undefined)).toEqual([]);
    const shell = { browserShell: true };
    expect(await withBrowser(tabs, 20, () => openHome('library', shell)))
      .toEqual(['activate tab 2 at ?shell=browser#library', 'focus window 20']);
    expect(await withBrowser(tabs, 20, () => openHome('discover/maker/m', shell)))
      .toEqual(['activate tab 3 at ?shell=browser#discover/maker/m', 'focus window 20']);
    // No tab shows Contacts: the New tab and the other sections stay as they are.
    expect(await withBrowser(tabs, 20, () => openHome('contacts', shell)))
      .toEqual([{ url: `${HOME}?shell=browser#contacts`, windowId: 20 }]);
    expect(await withBrowser(tabs.slice(0, 1), 20, () => openHome('library', shell)))
      .toEqual([{ url: `${HOME}?shell=browser#library`, windowId: 20 }]);
  });

  test('in the browser shell no target focuses a Home tab of the current window', async () => {
    const shell = { browserShell: true };
    const tabs = [
      { id: 1, windowId: 10, pinned: false, url: `${HOME}?shell=browser#start` },
      { id: 2, windowId: 20, pinned: false, url: 'https://example.com/' },
      { id: 3, windowId: 20, pinned: false, url: `${HOME}?shell=browser#library` },
      { id: 4, windowId: 20, pinned: true, url: `${HOME}?shell=browser#discover/app/x` },
    ];
    // The tab keeps its view: no URL is set.
    expect(await withBrowser(tabs, 20, () => openHome(undefined, shell)))
      .toEqual(['activate tab 4', 'focus window 20']);
    expect(await withBrowser(tabs.slice(0, 3), 20, () => openHome(undefined, shell)))
      .toEqual(['activate tab 3', 'focus window 20']);
  });

  test('Home opens in the requested window even when another window has Start', async () => {
    const shell = { browserShell: true };
    const tabs = [
      { id: 1, windowId: 10, pinned: true, url: `${HOME}?shell=browser#start` },
      { id: 2, windowId: 20, pinned: false, url: 'https://example.com/' },
    ];
    expect(await withBrowser(tabs, 10, () => openHome(undefined, { windowId: 20 }))).toEqual([{ url: HOME, windowId: 20 }]);
    for (const target of [undefined, 'start']) {
      expect(await withBrowser(tabs, 20, () => openHome(target, shell))).toEqual([{ url: `${HOME}?shell=browser#start`, windowId: 20 }]);
    }
    expect(await withBrowser([], 20, () => openHome(undefined, shell))).toEqual([{ url: `${HOME}?shell=browser#start`, windowId: 20 }]);
  });
});
