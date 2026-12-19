// @ts-check
const networkViews = ['discover', 'contacts', 'network'];
const railViews = ['chat', 'chats', 'actors', 'eval'];
const publicViews = ['start', 'library', 'discover'];

/** @param {string|null} shell */
export const browserMode = shell => shell === 'browser';

/**
 * Explicit public destinations stay reachable through vault creation and
 * pending setup instead of being replaced by the setup wizard.
 * @param {{ view: string, explicitRoute: boolean }} input
 */
export const isPublicDestination = ({ view, explicitRoute }) =>
  explicitRoute && publicViews.includes(view);

/**
 * Show the full-tab setup wizard only on its own entry tab (bare Home,
 * `#setup`, or private agent views), never over an explicit public page.
 * @param {{ vaultLocked: boolean, pending: boolean, view: string, explicitRoute: boolean }} input
 */
export const setupGateVisible = ({ vaultLocked, pending, view, explicitRoute }) =>
  !vaultLocked && pending && !isPublicDestination({ view, explicitRoute });

/**
 * Resolve where Home lands when setup finishes. Explicit routes and route
 * tails (such as `#library/manage/<id>`) are always preserved.
 * @param {{ landingView: string | null, view: string, tail: string, explicitRoute: boolean }} input
 * @returns {{ view: string, tail: string } | null}
 */
export const postSetupRoute = ({ landingView, view, tail, explicitRoute }) => {
  if (!landingView) return null;
  if (tail || isPublicDestination({ view, explicitRoute })) return null;
  return { view: landingView, tail: '' };
};

/** @param {string|null} view @param {boolean} browser @param {boolean} dweb */
export const homeView = (view, browser, dweb) => {
  if (view === 'start' || view === 'library') return view;
  if (view && networkViews.includes(view)) return dweb ? view : null;
  if (view && railViews.includes(view)) return browser ? 'start' : view;
  return null;
};

/** @param {string|null} stored @param {boolean} browser @param {boolean} dweb */
export const restoreView = (stored, browser, dweb) => {
  // why: Start is a one-time deep link in the rail layout.
  if (!browser && stored === 'start') return 'chat';
  return homeView(stored, browser, dweb) ?? (browser ? 'start' : 'chat');
};

/** @param {string} view @param {boolean} browser @param {{id:string}[]} items */
export const availableView = (view, browser, items) => {
  if (view === 'start' || items.some(item => item.id === view && (!browser || !railViews.includes(view)))) return view;
  return browser ? 'start' : items[0]?.id ?? 'library';
};

/**
 * The fragment is '#<view>' or '#<view>/<tail>'. The first segment names the
 * active view, and the optional tail names a sub-page within it.
 * @param {string|null|undefined} hash
 * @returns {{ view: string, tail: string }}
 */
export const routeFromHash = hash => {
  const text = String(hash ?? '').replace(/^#/, '');
  const cut = text.indexOf('/');
  return cut === -1 ? { view: text, tail: '' } : { view: text.slice(0, cut), tail: text.slice(cut + 1) };
};

/** @param {string} view @param {string} [tail] */
export const hashForRoute = (view, tail = '') => `#${view}${tail ? `/${tail}` : ''}`;

/**
 * The app that the Library opens for management: 'manage/<appId>'.
 * @param {string} view @param {string} tail
 * @returns {string|null}
 */
export const manageIdFromRoute = (view, tail) => {
  if (view !== 'library' || !tail.startsWith('manage/')) return null;
  const id = tail.slice('manage/'.length);
  if (!id || id.includes('/')) return null;
  try { return decodeURIComponent(id) || null; } catch { return null; }
};

const pageNames = Object.freeze({
  start: 'New tab', discover: 'Discover', library: 'Library', contacts: 'Contacts', network: 'Network',
});

/**
 * The tab title. In browser-shell mode it is the page name alone, or the name
 * that a section gives (an app page); otherwise 'Peerd'.
 * @param {string} view @param {boolean} browser @param {string|null} [detail]
 */
export const pageTitle = (view, browser, detail = null) => {
  if (!browser) return 'Peerd';
  return detail || (Object.hasOwn(pageNames, view) ? pageNames[/** @type {keyof typeof pageNames} */ (view)] : 'Peerd');
};

/**
 * With the peer network off, only the Discover root shows the network choice
 * page. An app, maker or link page has a tail and still opens.
 * @param {{ browser: boolean, view: string, tail: string, dwebBuild: boolean, dwebEnabled: boolean }} input
 */
export const networkChoicePage = ({ browser, view, tail, dwebBuild, dwebEnabled }) =>
  browser && view === 'discover' && tail === '' && dwebBuild && !dwebEnabled;

/**
 * The accessible name of the page region in the browser shell: the page name.
 * The rail layout has its own navigation, so its region has no name.
 * @param {string} view @param {boolean} browser
 * @returns {string|undefined}
 */
export const pageRegionLabel = (view, browser) =>
  (browser && Object.hasOwn(pageNames, view) ? pageNames[/** @type {keyof typeof pageNames} */ (view)] : undefined);

/**
 * What to do with focus after a move to another page.
 * 'keep': the new page put focus in its own content while it drew.
 * 'focus': the page heading is on screen, so focus goes to it.
 * 'wait': the page still loads, so its heading is not on screen yet.
 * 'stop': the page is on screen and has no heading.
 * @param {{ placedByPage: boolean, hasTarget: boolean, loading: boolean }} input
 * @returns {'keep'|'focus'|'wait'|'stop'}
 */
export const contentFocusStep = ({ placedByPage, hasTarget, loading }) =>
  (placedByPage ? 'keep' : hasTarget ? 'focus' : loading ? 'wait' : 'stop');

/**
 * Decide whether the native side panel owns chat in Home's own browser window.
 * @param {{ sidePanelOpen?: unknown, sidePanelWindowIds?: unknown } | null | undefined} surface
 * @param {number | null | undefined} homeWindowId
 * @param {{ hasWindowLookup?: boolean }} [options]
 * @returns {boolean}
 */
export const sidePanelOpenForWindow = (surface, homeWindowId, { hasWindowLookup = false } = {}) => {
  if (!surface || typeof surface !== 'object') return false;
  if (Array.isArray(surface.sidePanelWindowIds)) {
    if (typeof homeWindowId === 'number' && Number.isInteger(homeWindowId)) {
      return surface.sidePanelWindowIds.includes(homeWindowId);
    }
    if (hasWindowLookup) return false;
  }
  return Boolean(surface.sidePanelOpen);
};
