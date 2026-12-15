// @ts-check
// The one Peerd toast: a short result line at the bottom of the page, with one
// optional action. Styles are the #pd-toast rules in /shared/coop.css.
//
// why: A toast goes away by itself, so it carries only a result the user does
// not have to act on. An error stays next to the control that failed.

const PLAIN_MS = 3300;
const ACTION_MS = 5200;

/** @typedef {{ label: string, onclick: () => void }} ToastAction */

/** @type {HTMLElement | null} */
let node = null;
/** @type {ReturnType<typeof setTimeout> | null} */
let timer = null;
let waitMs = PLAIN_MS;
/** @type {MutationObserver | null} */
let watch = null;

const stopTimer = () => {
  if (timer !== null) clearTimeout(timer);
  timer = null;
};

export const clearToast = () => {
  stopTimer();
  watch?.disconnect();
  watch = null;
  if (!node) return;
  node.hidden = true;
  node.replaceChildren();
};

const startTimer = () => {
  stopTimer();
  timer = setTimeout(clearToast, waitMs);
};

// why: The timer waits while the pointer or the keyboard focus is on the
// toast, so the action does not go away under the user.
const isHeld = () => Boolean(node && (node.matches(':hover') || node.contains(document.activeElement)));

// why: An open modal dialog draws above the page and makes the rest of it
// inert. The toast goes into that dialog, and back to the page when the
// dialog closes or leaves the page.
/** @param {HTMLElement} toast */
const place = (toast) => {
  const host = [...document.querySelectorAll('dialog:modal')].at(-1) ?? document.body;
  if (toast.parentElement !== host) host.appendChild(toast);
  watch?.disconnect();
  watch = null;
  if (host === document.body) return;
  watch = new MutationObserver(() => {
    if (!toast.isConnected || !host.matches(':modal')) place(toast);
  });
  watch.observe(document.body, { childList: true, subtree: true });
  watch.observe(host, { attributes: true, attributeFilter: ['open'] });
};

const ensureNode = () => {
  if (node) return node;
  const created = document.createElement('div');
  created.id = 'pd-toast';
  created.setAttribute('role', 'status');
  created.hidden = true;
  created.addEventListener('mouseenter', stopTimer);
  created.addEventListener('focusin', stopTimer);
  created.addEventListener('mouseleave', () => { if (!created.hidden && !isHeld()) startTimer(); });
  created.addEventListener('focusout', () => {
    // why: document.activeElement changes after this event, so check later.
    setTimeout(() => { if (!created.hidden && !isHeld()) startTimer(); }, 0);
  });
  node = created;
  return created;
};

/**
 * Show one result line. A new call replaces the toast on screen.
 * @param {string} text
 * @param {{ action?: ToastAction }} [options]
 */
export const showToast = (text, { action } = {}) => {
  const toast = ensureNode();
  place(toast);
  const line = document.createElement('span');
  line.textContent = text;
  const parts = [line];
  if (action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'pd-toast-action';
    button.textContent = action.label;
    button.addEventListener('click', () => { clearToast(); action.onclick(); });
    parts.push(button);
  }
  toast.replaceChildren(...parts);
  toast.hidden = false;
  waitMs = action ? ACTION_MS : PLAIN_MS;
  stopTimer();
  if (!isHeld()) startTimer();
};
