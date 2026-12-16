// @ts-check
import { builtIn, shortKey } from './discover-model.js';

/**
 * @typedef {{ publisher:string, dwapp_id:string, version_id?:string|null }} Original
 * @typedef {{
 *   id:string, name:string, favorite?:boolean, tags?:string[], thumbnail?:string|null,
 *   lastOpenedAt?:number, updatedAt?:number, createdAt?:number, source?:string, shared?:boolean,
 *   starterKey?:string, size?:number, art?:unknown,
 *   dweb?:{ local?:boolean, seed?:string, hash?:string|null, uri?:string|null, slug?:string,
 *     publisher?:string|null, dwapp_id?:string, version_id?:string, seq?:number, size?:number,
 *     based_on?:Original, changes?:string }
 * }} App
 */

/** @param {App} app */
const touched = app => app.lastOpenedAt ?? app.updatedAt ?? app.createdAt ?? 0;

/** @param {App[]} apps @param {number} limit */
export const recentApps = (apps, limit) =>
  [...apps].sort((a, b) => touched(b) - touched(a)).slice(0, limit);

// why: Recent means apps that the user opened. An app that was only added or
// changed is not recent.
/** @param {App[]} apps @param {number} limit */
export const openedApps = (apps, limit) =>
  apps.filter(app => typeof app.lastOpenedAt === 'number')
    .sort((a, b) => (b.lastOpenedAt ?? 0) - (a.lastOpenedAt ?? 0)).slice(0, limit);

/** @param {App[]} apps @param {string} query @param {boolean} favorites */
export const matchingApps = (apps, query, favorites) => {
  const term = query.trim().toLowerCase();
  return apps.filter(app => (!favorites || app.favorite)
    && `${app.name} ${(app.tags ?? []).join(' ')}`.toLowerCase().includes(term))
    .sort((a, b) => Number(!!b.dweb?.seed) - Number(!!a.dweb?.seed)
      || Number(!!b.favorite) - Number(!!a.favorite) || touched(b) - touched(a));
};

/** @param {App} app */
export const installed = app => app.dweb?.local !== true && (!!app.dweb?.publisher || app.source === 'dweb');

// why: This computer gives the app's files to other people in each of these cases.
/** @param {App} [app] */
export const isSeeded = app => !!(app?.shared || app?.dweb?.version_id || app?.dweb?.seed);

/**
 * @typedef {{ running: boolean, announcedHashes?: ReadonlySet<string> | readonly string[] | null }} ServingState
 */

/**
 * True when this computer is actively sharing this app's current release.
 * When `serving` is a live host snapshot, require both a running host and a
 * local announcement for the app's release hash.
 * @param {App} app
 * @param {boolean | ServingState | null | undefined} serving
 */
export const isActivelySharing = (app, serving) => {
  if (!isSeeded(app) || !serving) return false;
  if (serving === true) return true;
  if (!serving.running) return false;
  const hash = app.dweb?.hash || app.dweb?.version_id || null;
  if (!hash) return false;
  const announced = serving.announcedHashes;
  if (announced instanceof Set) return announced.has(hash);
  if (Array.isArray(announced)) return announced.includes(hash);
  return false;
};

/**
 * The one maker wording for Recent cards, rows and the Manage dialog.
 * @param {App} app @param {App[]} apps @param {Map<string,string>} contacts
 * @param {import('./discover-model.js').DwebApp[]} heard
 * @param {boolean | ServingState} [serving] live host serving state (or boolean)
 */
export const attribution = (app, apps, contacts, heard, serving = false) => {
  const meta = app.dweb;
  const base = meta?.based_on;
  const sharing = isActivelySharing(app, serving);
  /** @param {string} line */
  const withState = line => (line && sharing ? `${line} · Sharing` : line);
  if (base && !installed(app)) {
    // why: A name can change. Match both parts of the original identity.
    const name = apps.find(row => row.dweb?.dwapp_id === base.dwapp_id
      && row.dweb?.publisher === base.publisher)?.name
      || heard.find(row => row.dwapp_id === base.dwapp_id && row.publisher === base.publisher)?.name;
    const maker = contacts.get(base.publisher) || shortKey(base.publisher);
    return {
      line: withState(name ? `Your version of ${name}` : 'Your version'),
      basedOn: name ? `Based on ${name} by ${maker}` : `Based on an app by ${maker}`,
    };
  }
  const maker = meta?.publisher ? (contacts.get(meta.publisher) || shortKey(meta.publisher)) : '';
  const line = builtIn(app) ? 'By Peerd'
    : installed(app) ? (maker ? `By ${maker}` : '')
      : app.source === 'imported' ? 'Imported'
        : app.source === 'local' ? 'You made this' : '';
  return { line: withState(line), basedOn: '' };
};

/** @param {string} line @param {number} [size] bytes */
export const manageSummary = (line, size) => {
  const kb = typeof size === 'number' && Number.isFinite(size) && size > 0
    ? `${Math.max(1, Math.round(size / 1024))} KB` : '';
  return [line, kb].filter(Boolean).join(' · ');
};

/** @param {App} app */
export const removeMessage = app => (isSeeded(app)
  ? 'This removes the app from this computer and stops sharing it. Other people keep their copies.'
  : 'This removes the app from this computer.');

// why: Only an app with a network identity has a page in Discover.
/** @param {App} app */
export const detailsId = app => app.dweb?.dwapp_id || null;

/** @param {number} count @param {string} query @param {boolean} favorites */
export const resultStatus = (count, query, favorites) => {
  if (!query.trim() && !favorites) return '';
  return count ? `${count} ${count === 1 ? 'app' : 'apps'} found` : 'No matching apps';
};

/** @param {App} app */
export const shareMode = app => installed(app) ? 'link'
  : app.shared || app.dweb?.version_id ? 'update'
    : app.dweb?.based_on ? 'version' : 'first';

/** @param {App} app */
export const shareLabel = app => {
  const mode = shareMode(app);
  return mode === 'link' ? 'Share link' : mode === 'version' ? 'Share your version' : 'Share';
};

/** @param {string} name */
const slugify = name => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'app';

/** @param {App} app @param {string} name @param {string} changes @param {boolean} changed */
export const shareRequest = (app, name, changes, changed) => {
  const mode = shareMode(app);
  if (mode === 'link' || (mode === 'update' && !changed) || !name.trim()) return null;
  const request = { type: 'dweb/base/share-app', appId: app.id };
  if (mode === 'version') {
    if (!changes.trim() || changes.length > 280 || /[\r\n]/.test(changes)) return null;
    return { ...request, changes: changes.trim() };
  }
  // why: A rename must not change the published address.
  return { ...request, slug: app.dweb?.slug || slugify(name.trim()) };
};
