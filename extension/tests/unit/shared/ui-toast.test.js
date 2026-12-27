// @ts-check
// The shared toast: one status node, one toast at a time, an optional action,
// and text that is never parsed as HTML.

import { describe, it, expect } from '../../framework.js';
import { showToast, clearToast } from '/shared/ui/toast.js';

const toastNodes = () => [...document.querySelectorAll('#pd-toast')];
const toast = () => /** @type {HTMLElement} */ (document.querySelector('#pd-toast'));

describe('shared.ui.toast', () => {
  it('shows the text in one role=status node on the body', () => {
    try {
      showToast('Link copied');
      expect(toastNodes().length).toBe(1);
      expect(toast().parentElement).toBe(document.body);
      expect(toast().getAttribute('role')).toBe('status');
      expect(toast().hidden).toBe(false);
      expect(toast().textContent).toBe('Link copied');
      expect(toast().querySelector('button')).toBe(null);
    } finally { clearToast(); }
  });

  it('a second toast replaces the first in the same node', () => {
    try {
      showToast('First');
      const first = toast();
      showToast('Second');
      expect(toastNodes().length).toBe(1);
      expect(toast()).toBe(first);
      expect(toast().textContent).toBe('Second');
    } finally { clearToast(); }
  });

  it('the action button runs its handler once and closes the toast', () => {
    let runs = 0;
    try {
      showToast('Removed', { action: { label: 'Undo', onclick: () => { runs += 1; } } });
      const button = /** @type {HTMLButtonElement} */ (toast().querySelector('button.pd-toast-action'));
      expect(button.textContent).toBe('Undo');
      expect(button.type).toBe('button');
      button.click();
      expect(runs).toBe(1);
      expect(toast().hidden).toBe(true);
      expect(toast().childElementCount).toBe(0);
    } finally { clearToast(); }
  });

  it('text and action label are not parsed as HTML', () => {
    const markup = '<img src=x><b>bold</b>';
    try {
      showToast(markup, { action: { label: markup, onclick: () => {} } });
      expect(toast().querySelector('img, b')).toBe(null);
      expect(toast().querySelector('span')?.textContent).toBe(markup);
      expect(toast().querySelector('button')?.textContent).toBe(markup);
    } finally { clearToast(); }
  });

  it('goes into an open modal dialog, and back to the page when it closes', async () => {
    const dialog = document.createElement('dialog');
    document.body.appendChild(dialog);
    let runs = 0;
    try {
      dialog.showModal();
      showToast('Removed', { action: { label: 'Undo', onclick: () => { runs += 1; } } });
      expect(toastNodes().length).toBe(1);
      expect(toast().parentElement).toBe(dialog);
      const box = toast().getBoundingClientRect();
      const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      expect(toast().contains(top)).toBe(true);
      /** @type {HTMLButtonElement} */ (toast().querySelector('button')).click();
      expect(runs).toBe(1);
      showToast('Saved');
      dialog.close();
      await Promise.resolve();
      expect(toast().parentElement).toBe(document.body);
      expect(toast().textContent).toBe('Saved');
    } finally { clearToast(); dialog.remove(); }
  });

  it('stays on the page when its dialog is removed', async () => {
    const dialog = document.createElement('dialog');
    document.body.appendChild(dialog);
    try {
      dialog.showModal();
      showToast('Saved');
      expect(toast().parentElement).toBe(dialog);
      dialog.remove();
      await Promise.resolve();
      expect(toastNodes().length).toBe(1);
      expect(toast().parentElement).toBe(document.body);
      expect(toast().hidden).toBe(false);
      expect(toast().textContent).toBe('Saved');
    } finally { clearToast(); dialog.remove(); }
  });

  it('clearToast hides the toast and removes its content', () => {
    showToast('Saved');
    clearToast();
    expect(toast().hidden).toBe(true);
    expect(toast().textContent).toBe('');
  });
});
