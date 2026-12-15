// @ts-check
import { immutableAppRoot } from '/shared/address/immutable-app-root.js';
import { matchingApps } from './library-model.js';

/** @typedef {import('./library-model.js').App} App */
/**
 * @typedef {{id:string, kind:'page', label:string, view:'discover'|'library'}
 *   | {id:string, kind:'app', label:string, app:App}
 *   | {id:string, kind:'search', label:string, query:string}
 *   | {id:string, kind:'link', label:string, link:string, disabled:boolean}} FindRow
 */
/** @typedef {{dwebBuild:boolean, networkOn:boolean}} FindScope */

/** @param {FindScope} scope true when a shared link can be checked now */
const linksWork = ({ dwebBuild, networkOn }) => dwebBuild && networkOn;

/** @param {FindScope} scope */
export const searchLabel = scope => (linksWork(scope) ? 'Search apps or open a shared link' : 'Search apps');

/** @param {FindScope} scope */
export const findPlaceholder = scope => (linksWork(scope) ? 'App name or shared link' : 'App name');

// why the prefix too: a link that lost a part still goes to Discover, which
// has the one check and the one error text.
/** @param {string} text */
const isShareLink = (text) => {
  try { immutableAppRoot(text); return true; } catch { return /^(web\+)?dwapp:\/\//.test(text); }
};

/**
 * The rows of the find dialog, in order, and the one line under them.
 * @param {{query:string, apps:App[]} & FindScope} input
 * @returns {{rows:FindRow[], note:string}}
 */
export const findRows = ({ query, apps, dwebBuild, networkOn }) => {
  const text = query.trim();
  if (dwebBuild && isShareLink(text)) {
    return {
      rows: [{ id: 'link', kind: 'link', label: 'View app', link: text, disabled: !networkOn }],
      note: networkOn ? '' : 'Turn on the peer network first.',
    };
  }
  const term = text.toLowerCase();
  /** @type {FindRow[]} */
  const pages = [
    ...(dwebBuild ? [/** @type {FindRow} */ ({ id: 'page:discover', kind: 'page', label: 'Discover', view: 'discover' })] : []),
    { id: 'page:library', kind: 'page', label: 'Library', view: 'library' },
  ];
  /** @type {FindRow[]} */
  const rows = [
    ...pages.filter(page => page.label.toLowerCase().includes(term)),
    ...matchingApps(apps, text, false).map(app => /** @type {FindRow} */ ({ id: `app:${app.id}`, kind: 'app', label: app.name, app })),
    ...(linksWork({ dwebBuild, networkOn }) && text
      ? [/** @type {FindRow} */ ({ id: 'search', kind: 'search', label: `Search Discover for "${text}"`, query: text })] : []),
  ];
  return { rows, note: rows.length ? '' : 'No matching page or app.' };
};
