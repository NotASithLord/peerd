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

  it('B24: traps Tab and Shift-Tab inside the dialog and uses fallbackFocus when the opener is gone or disabled', async () => {
    const mod = await import('/shared/ui/dialog.js');
    const ModalDialog = /** @type {any} */ (mod).ModalDialog;
    expect(typeof ModalDialog).toBe('function' === typeof ModalDialog ? 'function' : 'object');
    expect(!!ModalDialog).toBe(true);
    const fallback = document.createElement('button');
    fallback.textContent = 'Fallback';
    document.body.append(fallback);
    const page = mount(() => m(ModalDialog, {
      class: 'vault-prompt-backdrop',
      'aria-label': 'Unlock your agent',
      onclose: () => {},
      fallbackFocus: () => fallback.focus(),
    }, [
      m('input#first', { type: 'password' }),
      m('button#last', { type: 'button' }, 'Cancel'),
    ]));
    try {
      expect(page.dialog.matches(':modal')).toBe(true);
      const first = /** @type {HTMLInputElement} */ (page.dialog.querySelector('#first'));
      const last = /** @type {HTMLButtonElement} */ (page.dialog.querySelector('#last'));
      expect(document.activeElement).toBe(first);

      // Shift+Tab from first wraps to last inside dialog.
      first.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
      expect(document.activeElement).toBe(last);

      // Tab from last wraps back to first inside dialog.
      last.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
      expect(document.activeElement).toBe(first);

      // Disabling the opener falls back to the next valid control on close.
      page.opener.disabled = true;
      m.render(page.root, null);
      expect(document.activeElement).toBe(fallback);
    } finally {
      fallback.remove();
      page.unmount();
    }
  });

  it('B24: runs fallbackFocus when opener disappeared before mount (activeElement was body) or cannot receive focus on close', async () => {
    const mod = await import('/shared/ui/dialog.js');
    const ModalDialog = /** @type {any} */ (mod).ModalDialog;
    const fallback = document.createElement('button');
    fallback.textContent = 'Fallback control';
    const root = document.createElement('div');
    document.body.append(fallback, root);
    try {
      // Case 1: opener disappeared before the dialog mounted, leaving focus on document.body.
      const transient = document.createElement('button');
      document.body.append(transient);
      transient.focus();
      transient.remove();
      expect(document.activeElement).toBe(document.body);

      m.render(root, m(ModalDialog, {
        class: 'vault-prompt-backdrop',
        'aria-label': 'Unlock your agent',
        onclose: () => {},
        fallbackFocus: () => fallback.focus(),
      }, [
        m('input#b24-pass', { type: 'password' }),
        m('button#b24-cancel', { type: 'button' }, 'Cancel'),
      ]));
      m.render(root, null);
      expect(document.activeElement).toBe(fallback);

      // Case 2: opener was focused at mount, then became hidden via CSS before close so focus() cannot move to it.
      const hiddenOpener = document.createElement('button');
      hiddenOpener.textContent = 'Opener';
      document.body.append(hiddenOpener);
      try {
        hiddenOpener.focus();
        m.render(root, m(ModalDialog, {
          class: 'vault-prompt-backdrop',
          'aria-label': 'Unlock your agent',
          onclose: () => {},
          fallbackFocus: () => fallback.focus(),
        }, [
          m('input#b24-pass-2', { type: 'password' }),
        ]));
        hiddenOpener.style.display = 'none';
        m.render(root, null);
        expect(document.activeElement).toBe(fallback);
      } finally {
        hiddenOpener.remove();
      }
    } finally {
      m.render(root, null);
      root.remove();
      fallback.remove();
    }
  });

  it('unmounts synchronously on non-cancelable Escape cancel without double onclose or lingering closed dialog', async () => {
    const opener = document.createElement('button');
    opener.textContent = 'Search';
    const root = document.createElement('div');
    document.body.append(opener, root);
    let open = true;
    let closeCalls = 0;
    try {
      opener.focus();
      m.mount(root, {
        view: () => (open ? m(Dialog, {
          title: 'Find an app or page',
          class: 'find-dialog',
          onclose: () => { closeCalls += 1; open = false; },
        }, m('input', { type: 'text' })) : null),
      });
      const dialog = /** @type {HTMLDialogElement | null} */ (root.querySelector('dialog.find-dialog'));
      expect(dialog?.open).toBe(true);
      // Simulate Chrome CloseWatcher when Escape arrives without history user activation:
      // cancel is non-cancelable, followed synchronously by native dialog.close().
      dialog?.dispatchEvent(new Event('cancel', { cancelable: false }));
      if (dialog?.open) dialog.close();
      // Immediately (before requestAnimationFrame), the dialog must already be unmounted
      // and focus must already be back on the opener.
      expect(root.querySelector('dialog.find-dialog')).toBe(null);
      expect(document.activeElement).toBe(opener);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(closeCalls).toBe(1);
    } finally {
      m.mount(root, null);
      root.remove();
      opener.remove();
    }
  });
});
