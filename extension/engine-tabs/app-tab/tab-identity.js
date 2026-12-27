// @ts-check
// app-tab/tab-identity.js: what the browser tab of an App shows, and the Home
// view that manages the App.
//
// why a module (not inline in app-tab.js): app-tab.js is a page script, so
// these choices would have no automated guard.

import { safeImageDataUri } from '/shared/app-art.js';

export const DEFAULT_FAVICON = '/icons/icon32.png';

/**
 * The favicon for an App tab: the icon of that App when the 'apps/art' reply
 * has a safe one, else the Peerd icon.
 * @param {unknown} reply @param {string} appId
 * @returns {string}
 */
export const appFaviconHref = (reply, appId) => {
  const { ok, art } = /** @type {{ok?:unknown, art?:Record<string, {icon?:unknown}|null>|null}} */ (reply ?? {});
  const stored = ok === true && art && typeof art === 'object' && Object.hasOwn(art, appId) ? art[appId] : null;
  return safeImageDataUri(stored?.icon, 'icon') ?? DEFAULT_FAVICON;
};

/**
 * The Home view that opens the Manage dialog of one App in the Library.
 * @param {string} appId
 */
export const manageView = (appId) => `library/manage/${encodeURIComponent(appId)}`;
