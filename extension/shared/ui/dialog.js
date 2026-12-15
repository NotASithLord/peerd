// @ts-check
// The one Peerd dialog: a native <dialog> with a title, a Close button, a body
// and an optional footer. Styles are the .pd-dialog rules in /shared/coop.css.
//
// why: A native modal dialog keeps keyboard focus inside it and makes the rest
// of the page inert with no code here. Each caller gives only the title, the
// body and the buttons.

import m from '/vendor/mithril/mithril.js';

/**
 * @typedef {object} DialogAttrs
 * @property {string} title
 * @property {() => void} onclose  The user asked to close (Escape, backdrop, Close button).
 * @property {boolean} [locked]    true while work runs: nothing closes the dialog.
 * @property {string} [class]      Extra class names for the <dialog>.
 * @property {unknown} [footer]    Mithril children for the footer row.
 */

/**
 * @typedef {object} DialogState
 * @property {string} titleId
 * @property {Element | null} opener
 * @property {boolean} pressedOutside
 */

/** @typedef {{ attrs: DialogAttrs, state: DialogState, dom: HTMLDialogElement, children?: unknown }} DialogVnode */

let dialogCount = 0;

/** @param {HTMLDialogElement} dialog @param {MouseEvent} event */
const isOutside = (dialog, event) => {
  if (event.target !== dialog) return false;
  const box = dialog.getBoundingClientRect();
  return event.clientX < box.left || event.clientX > box.right
    || event.clientY < box.top || event.clientY > box.bottom;
};

/** @param {HTMLDialogElement} dialog */
const focusFirst = (dialog) => {
  const target = dialog.querySelector('[autofocus]')
    ?? dialog.querySelector('input, textarea, select, button[role="switch"]')
    ?? dialog.querySelector('.pd-dialog-close')
    ?? dialog.querySelector('button');
  if (target instanceof HTMLElement) target.focus({ preventScroll: true });
};

export const Dialog = {
  /** @param {DialogVnode} vnode */
  oninit: (vnode) => {
    dialogCount += 1;
    vnode.state.titleId = `pd-dialog-title-${dialogCount}`;
    vnode.state.opener = null;
    vnode.state.pressedOutside = false;
  },

  /** @param {DialogVnode} vnode */
  oncreate: (vnode) => {
    vnode.state.opener = document.activeElement;
    vnode.dom.showModal();
    focusFirst(vnode.dom);
  },

  /** @param {DialogVnode} vnode */
  onremove: (vnode) => {
    const { opener } = vnode.state;
    // why: The page is inert while the modal is open, so close it before
    // focus goes back to the opener.
    if (vnode.dom.open) vnode.dom.close();
    if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
  },

  /** @param {DialogVnode} vnode */
  view: (vnode) => {
    const { attrs, state } = vnode;
    const locked = attrs.locked === true;
    const requestClose = () => { if (!locked) attrs.onclose(); };
    return m('dialog.pd-dialog', {
      class: attrs.class,
      'aria-labelledby': state.titleId,
      oncancel: (/** @type {Event} */ event) => { event.preventDefault(); requestClose(); },
      // why: The browser closes a dialog on a second Escape even when the
      // first one was refused. A locked dialog opens again; an unlocked one
      // tells its owner.
      onclose: (/** @type {Event} */ event) => {
        const dialog = /** @type {HTMLDialogElement} */ (event.currentTarget);
        if (!dialog.isConnected || dialog.open) return;
        if (locked) dialog.showModal();
        else attrs.onclose();
      },
      // why: A click counts as a backdrop click only when the press and the
      // release are both outside the box. A text selection that ends outside
      // does not close the dialog, and neither does a click on the padding.
      onmousedown: (/** @type {MouseEvent} */ event) => {
        state.pressedOutside = isOutside(/** @type {HTMLDialogElement} */ (event.currentTarget), event);
      },
      onclick: (/** @type {MouseEvent} */ event) => {
        const outside = state.pressedOutside && isOutside(/** @type {HTMLDialogElement} */ (event.currentTarget), event);
        state.pressedOutside = false;
        if (outside) requestClose();
      },
    }, [
      m('.pd-dialog-head', [
        m('h2.pd-dialog-title', { id: state.titleId }, attrs.title),
        locked ? null : m('button.pd-dialog-close', { type: 'button', 'aria-label': 'Close', onclick: requestClose },
          m('svg', { viewBox: '0 0 24 24', width: 20, height: 20, fill: 'none', stroke: 'currentColor',
            'stroke-width': 1.8, 'stroke-linecap': 'round', 'aria-hidden': 'true' },
          m('path', { d: 'M6 6L18 18M18 6L6 18' }))),
      ]),
      m('.pd-dialog-body', vnode.children),
      attrs.footer ? m('.pd-dialog-foot', attrs.footer) : null,
    ]);
  },
};
