// @ts-check
// The shared dialog: it opens as a modal, closes on Escape and on a backdrop
// click, refuses both while locked, and gives focus back to the opener.

import m from '/vendor/mithril/mithril.js';
import { describe, it, expect } from '../../framework.js';
import { Dialog } from '/shared/ui/dialog.js';

/**
 * @param {() => unknown} view  Builds the Dialog vnode, so a test can render again.
 */
const mount = (view) => {
  const opener = document.createElement('button');
  opener.textContent = 'Open';
  const root = document.createElement('div');
  document.body.append(opener, root);
  opener.focus();
  const render = () => m.render(root, view());
  render();
  const dialog = /** @type {HTMLDialogElement} */ (root.querySelector('dialog'));
  return {
    opener, root, dialog, render,
    unmount: () => { m.render(root, null); root.remove(); opener.remove(); },
  };
};

/** @param {HTMLDialogElement} dialog */
const clickBackdrop = (dialog) => {
  for (const type of ['mousedown', 'click']) {
    dialog.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: 0, clientY: 0 }));
  }
};

/** @param {HTMLDialogElement} dialog */
const clickPadding = (dialog) => {
  const box = dialog.getBoundingClientRect();
  for (const type of ['mousedown', 'click']) {
    dialog.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: box.left + 4, clientY: box.top + 4 }));
  }
};

/** @param {HTMLDialogElement} dialog */
const pressEscape = (dialog) => dialog.dispatchEvent(new Event('cancel', { cancelable: true }));

describe('shared.ui.dialog', () => {
  it('opens as a modal with its title as the name, and shows body and footer', () => {
    const page = mount(() => m(Dialog, {
      title: 'Rename', onclose: () => {}, class: 'extra', footer: m('button.primary', { type: 'button' }, 'Save'),
    }, m('p', 'Body text')));
    try {
      expect(page.dialog.open).toBe(true);
      expect(page.dialog.matches(':modal')).toBe(true);
      expect(page.dialog.classList.contains('pd-dialog')).toBe(true);
      expect(page.dialog.classList.contains('extra')).toBe(true);
      const title = page.dialog.querySelector('h2.pd-dialog-title');
      expect(title?.textContent).toBe('Rename');
      expect(page.dialog.getAttribute('aria-labelledby')).toBe(title?.id);
      expect(page.dialog.querySelector('.pd-dialog-body p')?.textContent).toBe('Body text');
      expect(page.dialog.querySelector('.pd-dialog-foot button.primary')?.textContent).toBe('Save');
      expect(page.dialog.querySelector('.pd-dialog-close')?.getAttribute('aria-label')).toBe('Close');
    } finally { page.unmount(); }
  });

  it('Escape, a backdrop click and the Close button each ask to close', () => {
    let closes = 0;
    const page = mount(() => m(Dialog, { title: 'Share', onclose: () => { closes += 1; } }, m('p', 'Body')));
    try {
      pressEscape(page.dialog);
      expect(closes).toBe(1);
      clickBackdrop(page.dialog);
      expect(closes).toBe(2);
      /** @type {HTMLButtonElement} */ (page.dialog.querySelector('.pd-dialog-close')).click();
      expect(closes).toBe(3);
      expect(page.dialog.open).toBe(true);
    } finally { page.unmount(); }
  });

  it('a click inside the box does not close, including on the padding', () => {
    let closes = 0;
    const page = mount(() => m(Dialog, { title: 'Share', onclose: () => { closes += 1; } }, m('p', 'Body')));
    try {
      clickPadding(page.dialog);
      /** @type {HTMLElement} */ (page.dialog.querySelector('.pd-dialog-body p')).click();
      expect(closes).toBe(0);
    } finally { page.unmount(); }
  });

  it('a locked dialog has no Close button and refuses Escape and the backdrop', async () => {
    let closes = 0;
    const page = mount(() => m(Dialog, { title: 'Working', locked: true, onclose: () => { closes += 1; } },
      m('p', 'Body')));
    try {
      expect(page.dialog.querySelector('.pd-dialog-close')).toBe(null);
      const cancel = new Event('cancel', { cancelable: true });
      page.dialog.dispatchEvent(cancel);
      expect(cancel.defaultPrevented).toBe(true);
      clickBackdrop(page.dialog);
      expect(closes).toBe(0);
      // A close that the browser forces opens the locked dialog again.
      page.dialog.close();
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      expect(page.dialog.open).toBe(true);
      expect(closes).toBe(0);
    } finally { page.unmount(); }
  });

  it('focus goes to [autofocus], else the first input or switch, else the Close button', () => {
    const marked = mount(() => m(Dialog, { title: 'A', onclose: () => {} },
      [m('input', { type: 'text' }), m('button#marked', { type: 'button', autofocus: true }, 'Copy')]));
    try { expect(document.activeElement?.id).toBe('marked'); } finally { marked.unmount(); }

    const withInput = mount(() => m(Dialog, { title: 'B', onclose: () => {}, footer: m('button', { type: 'button' }, 'Save') },
      m('input#name', { type: 'text' })));
    try { expect(document.activeElement?.id).toBe('name'); } finally { withInput.unmount(); }

    const plain = mount(() => m(Dialog, { title: 'C', onclose: () => {} }, m('p', 'Body')));
    try { expect(document.activeElement?.classList.contains('pd-dialog-close')).toBe(true); } finally { plain.unmount(); }
  });

  it('a redraw keeps focus on the same control', () => {
    let note = 'one';
    const page = mount(() => m(Dialog, { title: 'Edit', onclose: () => {}, footer: m('button#save', { type: 'button' }, 'Save') },
      [m('input', { type: 'text' }), m('p', note)]));
    try {
      const save = /** @type {HTMLButtonElement} */ (page.dialog.querySelector('#save'));
      save.focus();
      note = 'two';
      page.render();
      expect(page.dialog.querySelector('.pd-dialog-body p')?.textContent).toBe('two');
      expect(document.activeElement).toBe(save);
    } finally { page.unmount(); }
  });

  it('focus returns to the opener on remove', () => {
    const page = mount(() => m(Dialog, { title: 'Share', onclose: () => {} }, m('p', 'Body')));
    expect(document.activeElement === page.opener).toBe(false);
    m.render(page.root, null);
    try { expect(document.activeElement).toBe(page.opener); } finally { page.unmount(); }
  });
});
