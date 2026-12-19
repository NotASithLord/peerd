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
 * @property {() => void} [fallbackFocus] Called on close if the opener is gone or disabled.
 */

/**
 * @typedef {{
 *   'aria-label': string,
 *   onclose: () => void,
 *   locked?: boolean,
 *   class?: string,
 *   fallbackFocus?: () => void,
 * }} ModalDialogAttrs
 */

/**
 * @typedef {object} DialogState
 * @property {string} titleId
 * @property {Element | null} opener
 * @property {boolean} pressedOutside
 * @property {boolean} sawAutofocus
 */

/** @typedef {{ attrs: DialogAttrs, state: DialogState, dom: HTMLDialogElement, children?: unknown }} DialogVnode */
/** @typedef {{ attrs: ModalDialogAttrs, state: DialogState, dom: HTMLDialogElement, children?: unknown }} ModalDialogVnode */

let dialogCount = 0;

/** @param {HTMLDialogElement} dialog @param {MouseEvent} event */
const isOutside = (dialog, event) => {
  if (event.target !== dialog) return false;
  const box = dialog.getBoundingClientRect();
  return event.clientX < box.left || event.clientX > box.right
    || event.clientY < box.top || event.clientY > box.bottom;
};

const FOCUSABLE_SELECTOR = 'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])';

/** @param {Element | null} el @returns {el is HTMLElement} */
const isUsableControl = (el) => el instanceof HTMLElement
  && el !== document.body
  && el !== document.documentElement
  && el.isConnected
  && !el.hasAttribute('hidden')
  && !el.closest('[hidden]')
  && !el.closest('[inert]')
  && !(/** @type {HTMLButtonElement} */ (el).disabled)
  && (el.matches(FOCUSABLE_SELECTOR) || el.tabIndex >= 0 || el.hasAttribute('tabindex') || el.isContentEditable);

/** @param {HTMLDialogElement} dialog */
const focusableElements = (dialog) =>
  /** @type {HTMLElement[]} */ ([...dialog.querySelectorAll(FOCUSABLE_SELECTOR)]
    .filter((el) => isUsableControl(el) && el.tabIndex >= 0));

/** @param {HTMLDialogElement} dialog @param {KeyboardEvent} event */
const trapTab = (dialog, event) => {
  if (event.key !== 'Tab') return;
  const items = focusableElements(dialog);
  if (items.length === 0) {
    event.preventDefault();
    return;
  }
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement;
  if (event.shiftKey) {
    if (active === first || !(active instanceof Node) || !dialog.contains(active)) {
      event.preventDefault();
      last.focus({ preventScroll: true });
    }
  } else if (active === last || !(active instanceof Node) || !dialog.contains(active)) {
    event.preventDefault();
    first.focus({ preventScroll: true });
  }
};

/** @param {HTMLDialogElement} dialog */
const focusFirst = (dialog) => {
  const candidates = [
    dialog.querySelector('[autofocus]'),
    ...dialog.querySelectorAll('input, textarea, select, button[role="switch"]'),
    dialog.querySelector('.pd-dialog-close'),
    ...focusableElements(dialog),
  ];
  for (const target of candidates) {
    if (!isUsableControl(target)) continue;
    /** @type {HTMLElement} */ (target).focus({ preventScroll: true });
    if (document.activeElement === target && isUsableControl(document.activeElement)) return;
  }
};

/** @param {Element | null} opener @param {(() => void) | undefined} fallbackFocus */
const restoreFocus = (opener, fallbackFocus) => {
  if (isUsableControl(opener)) {
    /** @type {HTMLElement} */ (opener).focus({ preventScroll: true });
    if (document.activeElement === opener && isUsableControl(document.activeElement)) return;
  }
  if (typeof fallbackFocus === 'function') fallbackFocus();
};

/** @param {DialogVnode | ModalDialogVnode} vnode */
const modalProps = (vnode) => {
  const { attrs, state } = vnode;
  const locked = attrs.locked === true;
  const requestClose = () => {
    if (locked) return;
    attrs.onclose();
    // why: When Escape fires a non-cancelable cancel event (CloseWatcher
    // without user activation), Chromium closes <dialog> and restores focus
    // synchronously before rAF. Flushing Mithril now unmounts the dialog in
    // the same turn so it cannot linger closed in the DOM or fire onclose twice.
    m.redraw.sync();
  };
  return {
    locked,
    requestClose,
    attrs: {
      class: attrs.class,
      onkeydown: (/** @type {KeyboardEvent} */ event) => {
        trapTab(/** @type {HTMLDialogElement} */ (event.currentTarget), event);
      },
      oncancel: (/** @type {Event} */ event) => { event.preventDefault(); requestClose(); },
      // why: The browser closes a dialog on a second Escape even when the
      // first one was refused. A locked dialog opens again; an unlocked one
      // tells its owner.
      onclose: (/** @type {Event} */ event) => {
        const dialog = /** @type {HTMLDialogElement} */ (event.currentTarget);
        if (!dialog.isConnected || dialog.open) return;
        if (locked) dialog.showModal();
        else {
          attrs.onclose();
          m.redraw.sync();
        }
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
    },
  };
};

export const Dialog = {
  /** @param {DialogVnode} vnode */
  oninit: (vnode) => {
    dialogCount += 1;
    vnode.state.titleId = `pd-dialog-title-${dialogCount}`;
    vnode.state.opener = null;
    vnode.state.pressedOutside = false;
    vnode.state.sawAutofocus = false;
  },

  /** @param {DialogVnode} vnode */
  oncreate: (vnode) => {
    const active = document.activeElement;
    vnode.state.opener = isUsableControl(active) ? active : null;
    vnode.dom.showModal();
    focusFirst(vnode.dom);
  },

  /** @param {DialogVnode} vnode */
  onremove: (vnode) => {
    const { opener } = vnode.state;
    // why: The page is inert while the modal is open, so close it before
    // focus goes back to the opener.
    if (vnode.dom.open) vnode.dom.close();
    restoreFocus(opener, vnode.attrs.fallbackFocus);
  },

  /** @param {DialogVnode} vnode */
  view: (vnode) => {
    const { attrs, state } = vnode;
    const { locked, requestClose, attrs: shared } = modalProps(vnode);
    return m('dialog.pd-dialog', {
      ...shared,
      'aria-labelledby': state.titleId,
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

export const ModalDialog = {
  /** @param {ModalDialogVnode} vnode */
  oninit: (vnode) => {
    vnode.state.titleId = '';
    vnode.state.opener = null;
    vnode.state.pressedOutside = false;
    vnode.state.sawAutofocus = false;
  },

  /** @param {ModalDialogVnode} vnode */
  oncreate: (vnode) => {
    const active = document.activeElement;
    vnode.state.opener = isUsableControl(active) ? active : null;
    vnode.dom.showModal();
    vnode.state.sawAutofocus = !!vnode.dom.querySelector('[autofocus]');
    focusFirst(vnode.dom);
  },

  /** @param {ModalDialogVnode} vnode */
  onupdate: (vnode) => {
    // Lazy dialog content (such as VaultGate) mounts its [autofocus] field
    // after the shell opens. Focus it once when it arrives.
    if (vnode.state.sawAutofocus) return;
    const auto = vnode.dom.querySelector('[autofocus]');
    if (!isUsableControl(auto)) return;
    vnode.state.sawAutofocus = true;
    const active = document.activeElement;
    if (!(active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement)) {
      /** @type {HTMLElement} */ (auto).focus({ preventScroll: true });
    }
  },

  /** @param {ModalDialogVnode} vnode */
  onremove: (vnode) => {
    const { opener } = vnode.state;
    if (vnode.dom.open) vnode.dom.close();
    restoreFocus(opener, vnode.attrs.fallbackFocus);
  },

  /** @param {ModalDialogVnode} vnode */
  view: (vnode) => {
    const { attrs: shared } = modalProps(vnode);
    return m('dialog.pd-dialog', {
      ...shared,
      'aria-label': vnode.attrs['aria-label'],
    }, vnode.children);
  },
};
