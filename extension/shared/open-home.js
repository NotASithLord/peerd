// @ts-check
// Focus the existing Home surface or create it. A requested view travels in
// the hash so a live tab can switch sections without reloading.

import browser from '/shared/browser-api.js';
import { CHANNEL_DEFAULTS } from '/shared/channel-config.js';

const HOME_PATH = 'home/home.html';

/**
 * The Home tab to focus: one in the caller's window, the pinned one first,
 * else the first one in any window. With "Keep peerd as the first tab" on,
 * every window has one, and a jump to another window would lose the user.
 * @template {{ windowId?: number, pinned?: boolean }} T
 * @param {T[]} homes @param {number | undefined} windowId
 * @returns {T | undefined}
 */
export const pickHomeTab = (homes, windowId) => {
  const here = homes.filter((tab) => tab.windowId === windowId);
  return here.find((tab) => tab.pinned) ?? here[0] ?? homes[0];
};

/** @param {string} url the tab's URL @returns {string} the first word of its fragment */
const fragmentView = (url) => {
  const at = url.indexOf('#');
  return at === -1 ? '' : url.slice(at + 1).split('/')[0];
};

/**
 * The Home URL for a target, 'view' or 'view/tail'. The browser shell adds
 * the exact query that shared/sender-trust.js accepts.
 * @param {string} base @param {string} [target] @param {boolean} [browserShell]
 */
export const homeUrl = (base, target, browserShell = false) =>
  `${base}${browserShell ? '?shell=browser' : ''}${target ? `#${target}` : ''}`;

/**
 * In the browser shell each section is its own tab, so only a tab that
 * already shows the requested view is reused. The user's New tab and the
 * tabs of other sections stay as they are.
 * @template {{ url?: string }} T
 * @param {T[]} homes @param {string} [target]
 * @returns {T[]}
 */
export const sameViewTabs = (homes, target) => {
  const view = (target ?? '').split('/')[0];
  return view ? homes.filter((tab) => fragmentView(String(tab.url)) === view) : [];
};

/**
 * @param {string} [target] a view, or 'view/tail'
 * @param {{ browserShell?: boolean }} [channel] the build's shell flag (tests give their own)
 */
export const openHome = async (target, { browserShell = !!CHANNEL_DEFAULTS.browserShell } = {}) => {
  try {
    const base = browser.runtime.getURL(HOME_PATH);
    // why: with no target the browser shell opens its start page.
    const url = homeUrl(base, target ?? (browserShell ? 'start' : undefined), browserShell);
    const tabs = (await browser.tabs?.query?.({})) ?? [];
    /** @type {number | undefined} */
    let windowId;
    // why: in the worker this is the last focused window.
    try { windowId = (await browser.windows?.getCurrent?.())?.id; } catch { /* none */ }
    const homes = tabs.filter((t) => typeof t.url === 'string' && t.url.startsWith(base));
    // why: with no target the browser shell reuses a Home tab of this window
    // only. Another window keeps its own tabs.
    const inShell = target ? sameViewTabs(homes, target) : homes.filter((tab) => tab.windowId === windowId);
    const existing = pickHomeTab(browserShell ? inShell : homes, windowId);
    if (existing?.id != null) {
      // why: Keep the tab's own page mode (browser-shell mode has a query).
      const page = String(existing.url).split('#')[0];
      await browser.tabs.update(existing.id, { active: true, ...(target ? { url: `${page}#${target}` } : {}) });
      if (existing.windowId != null) await browser.windows?.update?.(existing.windowId, { focused: true });
      return;
    }
    await browser.tabs.create({ url });
  } catch (e) {
    console.warn('[open-home] failed', e);
  }
};
