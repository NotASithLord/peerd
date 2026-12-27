import { describe, expect, test } from 'bun:test';
import { createTabTracker, ENGINE_TAB_GROUP_TITLE } from '../../extension/background/tab-tracker.js';
import { APP_TAB_PATH, NOTEBOOK_TAB_PATH } from '../../extension/peerd-engine/background.js';
import { ACTIVITY_GROUP_TITLE, groupDrivenTab } from '../../extension/background/page-activity.js';

const world = ({ tabPath = APP_TAB_PATH, browserShell = false }: { tabPath?: string, browserShell?: boolean } = {}) => {
  const calls: unknown[][] = [];
  let nextTabId = 10;
  const live = new Map<number, { id: number, windowId: number }>();
  const tabs = {
    get: async (tabId: number) => {
      const tab = live.get(tabId);
      if (!tab) throw new Error('No tab');
      return tab;
    },
    create: async (options: { url: string, active: boolean }) => {
      const tab = { id: nextTabId++, windowId: 3 };
      live.set(tab.id, tab);
      calls.push(['create', options.active]);
      return tab;
    },
    update: async (tabId: number, patch: unknown) => { calls.push(['activate', tabId, patch]); },
  };
  const tracker = createTabTracker({
    tabPath, readyTimeoutMs: 1_000,
    closedError: () => new Error('closed'), notReadyMessage: () => 'not ready',
    tabs: tabs as any,
    windows: { update: async (windowId: number, patch: unknown) => { calls.push(['focus', windowId, patch]); } } as any,
    browserShell,
    group: async (tabId, title) => { calls.push(['group', tabId, title]); },
    announce: (tabId) => { calls.push(['announce', tabId]); },
  });
  const open = async (id: string, opts: { active?: boolean, groupTitle?: string }) => {
    const pending = tracker.ensureTab(id, opts);
    await Promise.resolve();
    await Promise.resolve();
    const tabId = tracker.getTabId(id);
    if (tabId != null && !tracker.isReady(id)) tracker.onTabReady(id, tabId);
    return pending;
  };
  return { calls, tracker, open, live };
};

describe('G-04: a user open selects the tab that exists', () => {
  test('focus true activates the existing tab and its window and makes no second tab', async () => {
    const { calls, open } = world();
    const tabId = await open('app-1', { active: true });
    calls.length = 0;
    expect(await open('app-1', { active: true })).toBe(tabId);
    expect(calls).toEqual([['activate', tabId, { active: true }], ['focus', 3, { focused: true }]]);
  });

  test('focus false leaves the existing tab in the background', async () => {
    const { calls, open } = world();
    const tabId = await open('app-1', { active: true });
    calls.length = 0;
    expect(await open('app-1', { active: false })).toBe(tabId);
    expect(await open('app-1', {})).toBe(tabId);
    expect(calls).toEqual([['announce', tabId], ['announce', tabId]]);
  });

  test('a closed tab is replaced by a new one', async () => {
    const { calls, open, live } = world();
    const first = await open('app-1', { active: true });
    live.delete(first);
    calls.length = 0;
    const second = await open('app-1', { active: true });
    expect(second).not.toBe(first);
    expect(calls).toEqual([['create', true]]);
  });
});

describe('G-05: tab groups follow the browser shell flag', () => {
  test('plain Chrome keeps app tabs in the one group', async () => {
    const { calls, open } = world({ browserShell: false });
    const tabId = await open('app-1', { active: true, groupTitle: 'peerd' });
    expect(calls).toContainEqual(['group', tabId, 'Peerd']);
  });

  test('the Peerd browser puts no app tab in a group', async () => {
    const { calls, open } = world({ browserShell: true });
    await open('app-1', { active: true, groupTitle: 'peerd' });
    await open('app-2', { active: false, groupTitle: 'peerd' });
    expect(calls.filter(([name]) => name === 'group')).toEqual([]);
  });

  test('agent tabs keep one group named Peerd in both builds', async () => {
    for (const browserShell of [false, true]) {
      const { calls, open } = world({ tabPath: NOTEBOOK_TAB_PATH, browserShell });
      const tabId = await open('notebook-1', { active: false, groupTitle: 'peerd' });
      expect(calls).toContainEqual(['group', tabId, ENGINE_TAB_GROUP_TITLE]);
    }
    expect(ENGINE_TAB_GROUP_TITLE).toBe('Peerd');
    expect(ACTIVITY_GROUP_TITLE).toBe(ENGINE_TAB_GROUP_TITLE);
  });

  test('a driven page joins the group named Peerd', async () => {
    const updates: unknown[] = [];
    const queries: unknown[] = [];
    await groupDrivenTab(7, {
      tabs: { get: async () => ({ id: 7, windowId: 1, index: 2, groupId: -1 }), group: async () => 42 },
      tabGroups: {
        query: async (query: unknown) => { queries.push(query); return []; },
        update: async (groupId: number, patch: unknown) => { updates.push([groupId, patch]); },
      },
      scripting: {},
    });
    expect(queries).toEqual([{ title: 'Peerd', windowId: 1 }]);
    expect(updates).toEqual([[42, { title: 'Peerd', color: 'grey', collapsed: false }]]);
  });
});
