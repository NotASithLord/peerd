// @ts-check

import m from '/vendor/mithril/mithril.js';
import { describe, it, expect } from '../../framework.js';
import { DwebSection } from '/options/sections/dweb.js';
import browser from '/shared/browser-api.js';

const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  m.redraw.sync?.();
};

// The switch carries no text - its accessible name is the assertion surface,
// which is also what a screen reader announces. That is the point of the row:
// the control states WHERE YOU STAND, so the test can read the same string the
// user hears instead of an imperative like "Disable dweb".
/** @param {HTMLElement} root */
const networkSwitch = (root) => /** @type {HTMLButtonElement} */ (
  root.querySelector('button[role="switch"]')
);
/** @param {HTMLElement} root */
const rowState = (root) => ({
  name: networkSwitch(root)?.getAttribute('aria-label') ?? '',
  checked: networkSwitch(root)?.getAttribute('aria-checked') ?? '',
  pill: root.querySelector('.set-pill')?.textContent ?? '',
  badge: root.querySelector('.set-badge')?.textContent ?? '',
});

describe('options.dweb live-stop status', () => {
  it('opens Contacts and Network status without offering Chat rooms or changing network consent', async () => {
    const root = document.createElement('div'); document.body.appendChild(root);
    const state = {settings:{dwebEnabled:true,dwebAgentEnabled:false}};
    let writes = 0;
    let opened = '';
    // The HTTP runner provides runtime.getURL, but no tabs namespace. Own the
    // minimal namespace for this test and restore its original absence too.
    const api = /** @type {any} */ (browser);
    const originalTabs = Object.getOwnPropertyDescriptor(api, 'tabs');
    const tabs = api.tabs ?? {};
    const originalQuery = tabs.query, originalCreate = tabs.create;
    try {
      if (!api.tabs) api.tabs = tabs;
      tabs.query = async () => [];
      tabs.create = async (/** @type {{url:string}} */ options) => {opened=options.url; return {id:1};};
      m.mount(root,{view:()=>m(DwebSection,{state,send:async()=>{writes++;return {ok:true};},loadStatus:async()=>null})});
      expect(/chat rooms|commons|same named room|pre-loaded|dweb demo/i.test(root.textContent ?? '')).toBe(false);
      // Contacts and Network status are Home views; each link opens its view.
      for (const [name, view] of [['Contacts', 'contacts'], ['Network status', 'network']]) {
        /** @type {HTMLButtonElement} */ ([...root.querySelectorAll('.dweb-home-links button')].find(button=>button.textContent===name)).click();
        await settle();
        expect(opened).toBe(`${browser.runtime.getURL('home/home.html')}#${view}`);
      }
      expect(writes).toBe(0);
      expect(rowState(root).checked).toBe('true');
    } finally {
      tabs.query = originalQuery; tabs.create = originalCreate;
      if (originalTabs) Object.defineProperty(api, 'tabs', originalTabs);
      else delete api.tabs;
      m.mount(root,null);root.remove();
    }
  });

  it('reports an incomplete stop and keeps the retry explicit', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const state = { settings: { dwebEnabled: true, dwebAgentEnabled: false } };
    /** @type {any[]} */
    const calls = [];
    let attempt = 0;
    const send = async (/** @type {any} */ message) => {
      calls.push(message);
      attempt += 1;
      const reply = attempt === 1
        ? { ok: false, error: 'dweb-stop-failed', settings: { ...state.settings, dwebEnabled: false } }
        : { ok: true, settings: { ...state.settings, dwebEnabled: false } };
      state.settings = reply.settings;
      return reply;
    };
    m.mount(root, { view: () => m(DwebSection, { state, send, loadStatus: async () => null }) });
    try {
      expect(rowState(root).pill).toBe('ON');
      networkSwitch(root).click();
      await settle();

      // The setting persisted Off but the network did not stop. The row must
      // NOT read as a clean OFF - the badge is what carries the disagreement.
      const alert = root.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain('live network could not be stopped');
      expect(rowState(root).badge).toBe('STILL RUNNING');
      const retry = [...root.querySelectorAll('button')]
        .find((button) => button.textContent === 'Retry stop');
      expect(!!retry).toBe(true);
      expect(retry?.disabled).toBe(false);

      retry?.click();
      await settle();
      expect(root.querySelector('[role="alert"]')).toBe(null);
      expect(rowState(root).badge).toBe('');
      expect(rowState(root).pill).toBe('OFF');
      expect(rowState(root).checked).toBe('false');
      expect(calls.map((call) => call.patch)).toEqual([
        { dwebEnabled: false },
        { dwebEnabled: false },
      ]);
    } finally {
      m.mount(root, null);
      root.remove();
    }
  });

  it('shows the Contacts and Network status links only while the peer network is on', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const state = { settings: { dwebEnabled: false, dwebAgentEnabled: false } };
    m.mount(root, { view: () => m(DwebSection, { state, send: async () => ({ ok: true }), loadStatus: async () => null }) });
    try {
      expect(root.querySelector('.dweb-home-links')).toBe(null);
      state.settings.dwebEnabled = true;
      m.redraw.sync();
      expect([...root.querySelectorAll('.dweb-home-links button')].map((button) => button.textContent))
        .toEqual(['Contacts', 'Network status']);
    } finally {
      m.mount(root, null);
      root.remove();
    }
  });

  it('unknown lifecycle custody offers only read-only reload reconciliation', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const state = { settings: { dwebEnabled: true, dwebAgentEnabled: false } };
    let calls = 0;
    const send = async () => {
      calls += 1;
      return {
        ok: false, error: 'raw host transport failure', outcomeKnown: false,
        outcomeKind: 'unknown', retryable: false,
      };
    };
    m.mount(root, { view: () => m(DwebSection, { state, send, loadStatus: async () => null }) });
    try {
      networkSwitch(root).click();
      await settle();
      expect(root.textContent).toContain('could not confirm whether the dweb change finished');
      expect(root.textContent.includes('raw host transport failure')).toBe(false);
      expect([...root.querySelectorAll('button')].some((button) =>
        button.textContent === 'Reload dweb status')).toBe(true);
      expect(rowState(root).badge).toBe('STATUS UNKNOWN');
      expect(rowState(root).name.includes('retry stopping')).toBe(false);
      expect([...root.querySelectorAll('button')].some((button) =>
        button.textContent === 'Reset section to defaults')).toBe(false);
      expect([...root.querySelectorAll('button[role="switch"]')].every((button) =>
        button.hasAttribute('disabled'))).toBe(true);
      expect(calls).toBe(1);
    } finally {
      m.mount(root, null);
      root.remove();
    }
  });
});
