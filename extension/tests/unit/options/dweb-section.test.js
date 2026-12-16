// @ts-check

import m from '/vendor/mithril/mithril.js';
import { describe, it, expect } from '../../framework.js';
import { DwebSection } from '/options/sections/dweb.js';
import browser from '/shared/browser-api.js';

const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  m.redraw.sync?.();
};

/** @param {() => boolean} pred @param {number} [ms] */
const waitFor = async (pred, ms = 3000) => {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
    m.redraw.sync?.();
  }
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

  it('B38: handles numeric phase with no ID, says connecting until connected, limits privacy claim, and hides tool jargon', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const state = { settings: { dwebEnabled: true, dwebAgentEnabled: false }, vault: { initialized: true, locked: false } };
    const status = /** @type {any} */ ({ available: true, phase: 1, did: null });
    m.mount(root, {
      view: () => m(DwebSection, {
        state,
        send: async () => ({ ok: true }),
        loadStatus: async () => status,
      }),
    });
    try {
      await settle();
      expect(root.querySelector('.set-row-label')?.textContent).toBe('Participate in the dweb');
      const fullText = root.textContent ?? '';
      expect(/core extension|ships on the stores|dweb overlay|dwapps|dweb rooms/i.test(fullText)).toBe(false);
      // No promise about chats staying on this computer; no message_actor or mesh tools jargon.
      expect(/chats\s+stay\s+on\s+this\s+computer|chats\s+are\s+never\s+shared/i.test(fullText)).toBe(false);
      expect(/message_actor|mesh\s+tools/i.test(fullText)).toBe(false);
      // Numeric phase 1 with no ID must still render Technical details with Protocol phase: 1.
      const details = root.querySelector('details.dweb-details');
      expect(details).toBeTruthy();
      expect(details?.hasAttribute('open')).toBe(false);
      expect(details?.textContent).toContain('Protocol phase: 1.');
      expect((details?.textContent ?? '').includes('Peer identity')).toBe(false);
      // Protocol phase must live inside details, not outside it.
      const clone = /** @type {HTMLElement} */ (root.cloneNode(true));
      for (const el of clone.querySelectorAll('details')) el.remove();
      const visibleText = clone.textContent ?? '';
      expect(/protocol phase/i.test(visibleText)).toBe(false);
      // Not yet connected -> must say connecting, NOT connected.
      expect(visibleText).toContain('Peerd is connecting');
      expect(visibleText.includes('Peerd is connected')).toBe(false);
      // Also check agent-on copy does not show message_actor.
      state.settings.dwebAgentEnabled = true;
      m.redraw.sync();
      expect(/message_actor|mesh\s+tools/i.test(root.textContent ?? '')).toBe(false);
    } finally {
      m.mount(root, null);
      root.remove();
    }

    // Connected state -> says connected and puts DID inside Technical details.
    const root2 = document.createElement('div');
    document.body.appendChild(root2);
    const connectedState = { settings: { dwebEnabled: true, dwebAgentEnabled: false }, vault: { initialized: true, locked: false } };
    m.mount(root2, {
      view: () => m(DwebSection, {
        state: connectedState,
        send: async () => ({ ok: true }),
        loadStatus: async () => ({
          available: true, phase: 1, did: 'did:key:z6MkTestDid1234',
          running: true, rendezvous: 'up', linkedCount: 1,
        }),
      }),
    });
    try {
      await settle();
      const details = root2.querySelector('details.dweb-details');
      expect(details?.textContent).toContain('Protocol phase: 1.');
      expect(details?.textContent).toContain('did:key:z6MkTestDid1234');
      const clone = /** @type {HTMLElement} */ (root2.cloneNode(true));
      for (const el of clone.querySelectorAll('details')) el.remove();
      const visibleText = clone.textContent ?? '';
      expect(visibleText).toContain('Peerd is connected');
      expect(/protocol phase|did:key:z6MkTestDid1234/i.test(visibleText)).toBe(false);
    } finally {
      m.mount(root2, null);
      root2.remove();
    }
  });

  it('B38: refreshes live status across Off -> On and On -> Off without reopening Settings when settings object is replaced', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    let state = {
      settings: { dwebEnabled: false, dwebAgentEnabled: false },
      vault: { initialized: true, locked: false },
    };
    /** @type {any[]} */
    const sent = [];
    let infoReply = {
      ok: true, running: true, rendezvous: 'up', linkedCount: 1,
      did: 'did:key:z6MkTransitionDid9999',
    };
    const send = async (/** @type {any} */ msg) => {
      sent.push(msg);
      if (msg.type === 'settings/update') {
        const nextSettings = { ...state.settings, ...msg.patch };
        // Match options.js:129, which replaces both currentState and settings.
        state = { ...state, settings: nextSettings };
        m.redraw();
        return { ok: true, settings: nextSettings };
      }
      if (msg.type === 'dweb/distributed/info') {
        return infoReply;
      }
      return { ok: true };
    };
    m.mount(root, { view: () => m(DwebSection, { state, send }) });
    try {
      await settle();
      expect(sent.filter((msg) => msg.type === 'dweb/distributed/info').length).toBe(0);
      expect(rowState(root).pill).toBe('OFF');

      // Off -> On without reopening Settings must read the current setting and refresh status.
      networkSwitch(root).click();
      await waitFor(() => (root.textContent ?? '').includes('Peerd is connected'));
      expect(sent.filter((msg) => msg.type === 'dweb/distributed/info').length).toBe(1);
      expect(rowState(root).pill).toBe('ON');
      const cloneOn = /** @type {HTMLElement} */ (root.cloneNode(true));
      for (const el of cloneOn.querySelectorAll('details')) el.remove();
      expect(cloneOn.textContent ?? '').toContain('Peerd is connected');
      expect((cloneOn.textContent ?? '').includes('Peerd is connecting')).toBe(false);
      expect(root.querySelector('details.dweb-details')?.textContent).toContain('did:key:z6MkTransitionDid9999');

      // On -> Off without reopening Settings must clear live connection state without querying info.
      networkSwitch(root).click();
      await waitFor(() => rowState(root).pill === 'OFF');
      expect(sent.filter((msg) => msg.type === 'dweb/distributed/info').length).toBe(1);
      expect(rowState(root).pill).toBe('OFF');
      expect(root.textContent ?? '').toContain('Off. Turn this on to discover, add, and share apps with other people.');
      expect((root.textContent ?? '').includes('Peerd is connected')).toBe(false);

      // Off -> On again while connecting must refresh and show connecting, not stale connected.
      infoReply = {
        ok: true, running: true, rendezvous: 'connecting', linkedCount: 0,
        did: 'did:key:z6MkTransitionDid9999',
      };
      networkSwitch(root).click();
      await waitFor(() => sent.filter((msg) => msg.type === 'dweb/distributed/info').length === 2
        && (root.textContent ?? '').includes('Peerd is connecting'));
      expect(sent.filter((msg) => msg.type === 'dweb/distributed/info').length).toBe(2);
      const cloneConnecting = /** @type {HTMLElement} */ (root.cloneNode(true));
      for (const el of cloneConnecting.querySelectorAll('details')) el.remove();
      expect(cloneConnecting.textContent ?? '').toContain('Peerd is connecting');
      expect((cloneConnecting.textContent ?? '').includes('Peerd is connected')).toBe(false);
    } finally {
      m.mount(root, null);
      root.remove();
    }
  });
});
