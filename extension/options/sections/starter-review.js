// @ts-check
import m from '/vendor/mithril/mithril.js';
import { packagedStarter, loadPackagedStarter } from '/shared/starter-catalog.js';
import { openHome } from '/shared/open-home.js';
import { Dialog } from '/shared/ui/dialog.js';
import { isUnknownMutationOutcome } from '../mutation-custody.js';
/** @typedef {import('./reset-row.js').Send} Send */
// why one function for the lines: the page and the dialog say the same things
// about an app, and each one names the product in its own way.
/**
 * @param {string} product @param {unknown} starter
 * @param {{loading:boolean, checkFailed:boolean, addFailed:boolean, unknown:boolean}} review
 */
const reviewLines = (product, starter, { loading, checkFailed, addFailed, unknown }) => [
  packagedStarter(starter)?.description ? m('p.starter-review-what', packagedStarter(starter)?.description) : null,
  m('p', `Comes with ${product}. It runs on this device and needs no network.`),
  loading ? m('p', { role: 'status' }, 'Checking the app…') : null,
  checkFailed ? m('p', { role: 'alert' }, `${product} could not check this app. Reload the page, then try again.`) : null,
  addFailed ? m('p', { role: 'alert' }, `${product} could not add the app to your Library. Reload the page, then try again.`) : null,
  unknown ? m('p', { role: 'status' }, `${product} is not sure the app was added. Check your Library before you add it again.`) : null,
];
// why these words: Discover's "Try" opens this page, so it says what the app
// is and does, and adds it in one step. peerd still checks the packaged files first.
// why Go to Library leads after an add: the app opens from there, and peerd
// cannot tell a second add from the first, so the line says what it makes.
export const StarterReview = () => {
  let dead = false, loading = true, busy = false, unknown = false, installed = false;
  let checkFailed = false, addFailed = false;
  /** @type {any} */ let envelope = null;
  /** @param {Send} send */
  const apply = async send => {
    if (!envelope || busy || unknown || installed) return;
    busy = true; addFailed = false; m.redraw();
    try {
      const result = await send({ type: 'import/apply', envelope });
      if (result?.ok && result.kind === 'app' && typeof result.id === 'string' && result.id.length > 0) installed = true;
      else if (!result || result.ok !== false || isUnknownMutationOutcome(result)) unknown = true;
      else addFailed = true;
    } catch { unknown = true; }
    finally {
      envelope = null; busy = false;
      if (!dead) m.redraw();
    }
  };
  return {
    /** @param {{attrs:{starter:unknown,send:Send}}} vnode */
    async oninit({ attrs: { starter, send } }) {
      try {
        const value = await loadPackagedStarter(starter);
        if (dead) return;
        const reply = await send({ type: 'import/inspect', envelope: value });
        if (!reply?.ok || reply.summary?.kind !== 'app') throw new Error('starter-inspection-failed');
        envelope = value;
      } catch { checkFailed = true; }
      finally { loading = false; if (!dead) m.redraw(); }
    },
    onremove: () => { dead = true; },
    /** @param {{attrs:{starter:unknown,send:Send}}} vnode */
    view: ({ attrs: { starter, send } }) => m('section.starter-review', [
      m('h3', packagedStarter(starter)?.name ?? 'Unknown app'),
      reviewLines('Peerd', starter, { loading, checkFailed, addFailed, unknown }),
      installed ? m('p', { role: 'status' }, 'Added to your Library. Open it from there. If you add it again, you get a second copy.') : null,
      envelope && !installed && !unknown ? m('button.secondary', { disabled: busy, onclick: () => apply(send) }, busy ? 'Adding…' : 'Add to Library') : null,
      m(installed ? 'button.primary' : 'button.secondary', { onclick: () => openHome('library') }, 'Go to Library'),
    ]),
  };
};

// why key-only routes: Home may add a packaged app, but it never sends app
// bytes. The background reads the packaged files for the key itself.
export const StarterReviewDialog = () => {
  let dead = false, loading = true, checked = false, busy = false, unknown = false;
  let checkFailed = false, addFailed = false;
  /** @param {{starterKey:unknown, send:Send, onDone:(record:unknown)=>void}} attrs */
  const add = async ({ starterKey, send, onDone }) => {
    if (!checked || busy || unknown) return;
    busy = true; addFailed = false; m.redraw();
    try {
      const result = await send({ type: 'starters/add', key: starterKey });
      if (result?.ok && result.kind === 'app' && typeof result.id === 'string' && result.id.length > 0) {
        if (!dead) onDone(result);
      } else if (!result || result.ok !== false || isUnknownMutationOutcome(result)) unknown = true;
      else addFailed = true;
    } catch { unknown = true; }
    finally {
      busy = false;
      if (!dead) m.redraw();
    }
  };
  return {
    /** @param {{attrs:{starterKey:unknown,send:Send}}} vnode */
    async oninit({ attrs: { starterKey, send } }) {
      try {
        const reply = await send({ type: 'starters/inspect', key: starterKey });
        if (!reply?.ok || reply.summary?.kind !== 'app') throw new Error('starter-inspection-failed');
        checked = true;
      } catch { checkFailed = true; }
      finally { loading = false; if (!dead) m.redraw(); }
    },
    onremove: () => { dead = true; },
    /** @param {{attrs:{starterKey:unknown,send:Send,onDone:(record:unknown)=>void,onClose:()=>void}}} vnode */
    view: ({ attrs }) => m(Dialog, {
      title: `Add ${packagedStarter(attrs.starterKey)?.name ?? 'this app'} to Library`,
      class: 'starter-review-dialog',
      locked: busy,
      onclose: attrs.onClose,
      footer: checked && !unknown ? [
        m('button.secondary', { type: 'button', disabled: busy, onclick: attrs.onClose }, 'Cancel'),
        m('button.primary', { type: 'button', disabled: busy, onclick: () => add(attrs) }, busy ? 'Adding…' : 'Add to Library'),
      ] : null,
    }, reviewLines('Peerd', attrs.starterKey, { loading, checkFailed, addFailed, unknown })),
  };
};
