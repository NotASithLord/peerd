// @ts-check
import m from '/vendor/mithril/mithril.js';
import { primeAppArt } from '/shared/app-art-cache.js';
import { icon } from '/shared/icons.js';
import { wordmark } from '/shared/peerd-logo.js';
import { appMark } from '/shared/ui/app-mark.js';
import { FindDialog } from './find-dialog.js';
import { searchLabel } from './find-model.js';
import { builtIn } from './discover-model.js';
import { recentApps } from './library-model.js';
import { needsCheck } from './library-check.js';

/** @typedef {import('./library-model.js').App} App */
/**
 * @typedef {{send:import('./library-section.js').Send, onDiscover?:()=>void,
 *   onNavigate?:(view:string)=>void, dwebBuild?:boolean, networkOn?:boolean,
 *   onDiscoverHandoff?:(handoff:{query:string}|{link:string})=>void}} StartAttrs
 */

const TILE_LIMIT = 5;

/** @param {{attrs:StartAttrs}} vnode */
export const StartSection = ({ attrs }) => {
  const inBrowser = document.documentElement.dataset.shell === 'browser';
  /** @type {App[]|null} */
  let apps = null;
  let error = '';
  let opening = false;
  let finding = false;
  let dead = false;
  let readSeq = 0;
  let appliedSeq = 0;
  /** @param {boolean} [quiet] */
  const fetchApps = async (quiet = false) => {
    const seq = ++readSeq;
    if (!quiet) error = '';
    let next = null;
    try {
      const result = await attrs.send({ type: 'apps/list' });
      if (result?.ok && Array.isArray(result.apps)) next = result.apps.filter((/** @type {App} */ app) => !builtIn(app));
    } catch { /* Keep the retry action available or retain the last good list. */ }
    if (dead || seq < appliedSeq) return;
    if (next) {
      appliedSeq = seq;
      apps = next;
      error = '';
      void primeAppArt(attrs.send, apps);
    } else if (!quiet && !apps) {
      error = 'Could not load your apps.';
    }
    m.redraw();
  };
  const load = () => fetchApps(false);
  const refresh = () => fetchApps(true);
  const onVisible = () => { if (!document.hidden) void refresh(); };
  /** @param {App} app */
  const open = async app => {
    if (opening) return;
    if (needsCheck(app.id)) return attrs.onNavigate?.('library');
    opening = true;
    error = '';
    try {
      const result = await attrs.send({ type: 'apps/open', appId: app.id });
      if (!result?.ok) error = result?.outcomeKnown === false ? 'Check your tabs before you try again.' : 'Could not open this app.';
    } catch { error = 'Check your tabs before you try again.'; }
    finally { opening = false; m.redraw(); }
  };
  /** @param {StartAttrs} now @param {import('./find-model.js').FindRow} row */
  const pick = (now, row) => {
    finding = false;
    if (row.kind === 'app') void open(row.app);
    else if (row.kind === 'page') now.onNavigate?.(row.view);
    else if (row.kind === 'search') now.onDiscoverHandoff?.({ query: row.query });
    else now.onDiscoverHandoff?.({ link: row.link });
  };
  return {
    oninit: load,
    oncreate() {
      document.addEventListener('visibilitychange', onVisible);
      window.addEventListener('focus', onVisible);
      window.addEventListener('peerd:app-installed', refresh);
    },
    onremove() {
      dead = true;
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
      window.removeEventListener('peerd:app-installed', refresh);
    },
    /** @param {{attrs:StartAttrs, children:unknown}} node */
    view: ({ attrs: now, children }) => {
      const scope = { dwebBuild: now.dwebBuild === true, networkOn: now.networkOn === true };
      return m('section.start-page', { 'aria-label': 'New tab' }, m('.start-group', [
        inBrowser ? wordmark({ clipId: 'peerd-wm-start-section', class: 'start-wordmark' }) : children,
        m('button.new-search', { type: 'button', onclick: () => { finding = true; void refresh(); } },
          [icon('search', 21), m('span', searchLabel(scope))]),
        error ? m('p.error', { role: 'alert' }, error) : null,
        !apps && error ? m('button.secondary', { type: 'button', onclick: load }, 'Try again') : null,
        apps ? m('.start-tiles', [
          ...recentApps(apps, TILE_LIMIT).map(app => m('button.start-tile', {
            type: 'button', onclick: () => open(app),
          }, [appMark(app, 54), m('span', app.name)])),
          now.onDiscover ? m('button.start-tile', { type: 'button', onclick: now.onDiscover },
            [m('span.start-more', icon('discover', 25)), m('span', 'Discover apps')]) : null,
        ]) : null,
        apps && !apps.length ? m('p.start-empty', 'Apps you add show up here.') : null,
        finding ? m(FindDialog, { apps: apps ?? [], ...scope, onPick: (/** @type {import('./find-model.js').FindRow} */ row) => pick(now, row), onclose: () => { finding = false; } }) : null,
      ]));
    },
  };
};
