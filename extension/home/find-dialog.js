// @ts-check
import m from '/vendor/mithril/mithril.js';
import { icon } from '/shared/icons.js';
import { appMark } from '/shared/ui/app-mark.js';
import { Dialog } from '/shared/ui/dialog.js';
import { findPlaceholder, findRows } from './find-model.js';

/** @typedef {import('./find-model.js').FindRow} FindRow */
/**
 * @typedef {{apps:import('./library-model.js').App[], dwebBuild:boolean, networkOn:boolean,
 *   onPick:(row:FindRow)=>void, onclose:()=>void}} FindAttrs
 */

/** @param {FindRow} row */
const rowMark = row => (row.kind === 'app' ? appMark(row.app, 25)
  : icon(row.kind === 'page' ? row.view : row.kind, 18));

export const FindDialog = () => {
  let query = '';
  return {
    /** @param {{attrs:FindAttrs}} vnode */
    view: ({ attrs }) => {
      const { rows, note } = findRows({ query, apps: attrs.apps, dwebBuild: attrs.dwebBuild, networkOn: attrs.networkOn });
      return m(Dialog, { title: 'Find an app or page', class: 'find-dialog', onclose: attrs.onclose }, [
        m('input', {
          type: 'text', autocomplete: 'off', spellcheck: false, 'aria-label': 'Find an app or page',
          placeholder: findPlaceholder(attrs), value: query,
          oninput: (/** @type {InputEvent} */ event) => { query = /** @type {HTMLInputElement} */ (event.target).value; },
          onkeydown: (/** @type {KeyboardEvent} */ event) => {
            if (event.isComposing) return;
            const first = /** @type {HTMLElement} */ (event.target).parentElement?.querySelector('.find-row');
            if (!(first instanceof HTMLButtonElement)) return;
            if (event.key === 'Enter') first.click();
            else if (event.key === 'ArrowDown') { event.preventDefault(); first.focus(); }
          },
        }),
        m('.find-rows', {
          onkeydown: (/** @type {KeyboardEvent} */ event) => {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
            const row = /** @type {HTMLElement} */ (event.target);
            const next = event.key === 'ArrowDown' ? row.nextElementSibling
              : row.previousElementSibling ?? row.closest('.pd-dialog-body')?.querySelector('input');
            if (!(next instanceof HTMLElement) || next.tagName === 'P') return;
            event.preventDefault();
            next.focus();
          },
        }, [
          rows.map(row => m('button.find-row', {
            key: row.id, type: 'button', disabled: row.kind === 'link' && row.disabled,
            onclick: () => attrs.onPick(row),
          }, [rowMark(row), m('span', row.label), row.kind === 'app' ? m('small', 'Open') : null])),
          note ? m('p', { role: 'status' }, note) : null,
        ]),
      ]);
    },
  };
};
