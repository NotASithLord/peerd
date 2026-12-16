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
      expect(rowState(root).pill).toBe('');
      expect(rowState(root).checked).toBe('true');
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
      expect(rowState(root).pill).toBe('');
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
    const status = /** @type {any} */ ({
      available: true, phase: 1, did: null,
      running: true, rendezvous: 'connecting', linkedCount: 0,
    });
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
      expect(rowState(root).pill).toBe('');
      expect(rowState(root).checked).toBe('false');

      // Off -> On without reopening Settings must read the current setting and refresh status.
      networkSwitch(root).click();
      await waitFor(() => (root.textContent ?? '').includes('Peerd is connected'));
      expect(sent.filter((msg) => msg.type === 'dweb/distributed/info').length).toBe(1);
      expect(rowState(root).pill).toBe('');
      expect(rowState(root).checked).toBe('true');
      const cloneOn = /** @type {HTMLElement} */ (root.cloneNode(true));
      for (const el of cloneOn.querySelectorAll('details')) el.remove();
      expect(cloneOn.textContent ?? '').toContain('Peerd is connected');
      expect((cloneOn.textContent ?? '').includes('Peerd is connecting')).toBe(false);
      expect(root.querySelector('details.dweb-details')?.textContent).toContain('did:key:z6MkTransitionDid9999');

      // On -> Off without reopening Settings must clear live connection state without querying info.
      networkSwitch(root).click();
      await waitFor(() => rowState(root).checked === 'false');
      expect(sent.filter((msg) => msg.type === 'dweb/distributed/info').length).toBe(1);
      expect(rowState(root).pill).toBe('');
      expect(rowState(root).checked).toBe('false');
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

  it('B38: keeps polling at Home interval while visible and stops when hidden or closed', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    let nextTimerId = 900_000;
    /** @type {Map<number, { fn: () => void, ms: number }>} */
    const scheduled = new Map();
    /** @type {number[]} */
    const delays = [];
    globalThis.setTimeout = /** @type {any} */ ((/** @type {any} */ fn, /** @type {number} */ ms = 0, /** @type {any[]} */ ...args) => {
      if (typeof ms === 'number' && ms >= 1000) {
        const id = ++nextTimerId;
        delays.push(ms);
        scheduled.set(id, { fn: () => fn(...args), ms });
        return id;
      }
      return realSetTimeout(fn, ms, ...args);
    });
    globalThis.clearTimeout = /** @type {any} */ ((/** @type {any} */ id) => {
      if (scheduled.has(id)) {
        scheduled.delete(id);
        return;
      }
      realClearTimeout(id);
    });
    const flushPoll = () => {
      const first = scheduled.entries().next();
      if (first.done) return false;
      const [id, entry] = first.value;
      scheduled.delete(id);
      entry.fn();
      return true;
    };
    const hiddenDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden')
      ?? Object.getOwnPropertyDescriptor(document, 'hidden');
    const visDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState')
      ?? Object.getOwnPropertyDescriptor(document, 'visibilityState');
    let pageHidden = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => pageHidden });
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (pageHidden ? 'hidden' : 'visible'),
    });
    const state = {
      settings: { dwebEnabled: true, dwebAgentEnabled: false },
      vault: { initialized: true, locked: false },
    };
    let infoCalls = 0;
    /** @type {any} */
    let infoReply = {
      ok: true, running: true, rendezvous: 'connecting', linkedCount: 0,
      did: 'did:key:z6MkPollDid1',
    };
    const send = async (/** @type {any} */ msg) => {
      if (msg.type === 'dweb/distributed/info') {
        infoCalls += 1;
        return infoReply;
      }
      return { ok: true };
    };
    try {
      m.mount(root, { view: () => m(DwebSection, { state, send }) });
      await waitFor(() => infoCalls === 1 && (root.textContent ?? '').includes('Peerd is connecting'));
      expect(delays[0]).toBe(3000);
      expect(scheduled.size).toBe(1);

      // Connected must keep polling at Home's 3s interval so a dropped connection is noticed.
      infoReply = {
        ok: true, running: true, rendezvous: 'up', linkedCount: 1,
        did: 'did:key:z6MkPollDid1',
      };
      expect(flushPoll()).toBe(true);
      await waitFor(() => infoCalls === 2 && (root.textContent ?? '').includes('Peerd is connected'));
      expect(scheduled.size).toBe(1);
      expect(delays[delays.length - 1]).toBe(3000);

      // Connection drops without switching Off: Settings must stop saying "connected".
      infoReply = {
        ok: true, running: true, rendezvous: 'connecting', linkedCount: 0,
        did: 'did:key:z6MkPollDid1',
      };
      expect(flushPoll()).toBe(true);
      await waitFor(() => infoCalls === 3 && (root.textContent ?? '').includes('Peerd is connecting'));
      expect((root.textContent ?? '').includes('Peerd is connected')).toBe(false);
      expect(scheduled.size).toBe(1);

      // Hidden tab stops polling; becoming visible resumes polling.
      pageHidden = true;
      document.dispatchEvent(new Event('visibilitychange'));
      expect(scheduled.size).toBe(0);
      expect(infoCalls).toBe(3);

      pageHidden = false;
      document.dispatchEvent(new Event('visibilitychange'));
      await waitFor(() => infoCalls === 4);
      expect(infoCalls).toBe(4);
      expect(scheduled.size).toBe(1);

      // Closing the section cancels the timer and removes visibility polling.
      m.mount(root, null);
      expect(scheduled.size).toBe(0);
      document.dispatchEvent(new Event('visibilitychange'));
      await settle();
      expect(infoCalls).toBe(4);
    } finally {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
      if (hiddenDesc) Object.defineProperty(document, 'hidden', hiddenDesc);
      else delete /** @type {any} */ (document).hidden;
      if (visDesc) Object.defineProperty(document, 'visibilityState', visDesc);
      else delete /** @type {any} */ (document).visibilityState;
      m.mount(root, null);
      root.remove();
    }
  });

  it('B38: failed or empty live reads show neutral text, keep retrying, and recover without reopening Settings', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    let nextTimerId = 910_000;
    /** @type {Map<number, { fn: () => void, ms: number }>} */
    const scheduled = new Map();
    globalThis.setTimeout = /** @type {any} */ ((/** @type {any} */ fn, /** @type {number} */ ms = 0, /** @type {any[]} */ ...args) => {
      if (typeof ms === 'number' && ms >= 1000) {
        const id = ++nextTimerId;
        scheduled.set(id, { fn: () => fn(...args), ms });
        return id;
      }
      return realSetTimeout(fn, ms, ...args);
    });
    globalThis.clearTimeout = /** @type {any} */ ((/** @type {any} */ id) => {
      if (scheduled.has(id)) {
        scheduled.delete(id);
        return;
      }
      realClearTimeout(id);
    });
    const flushPoll = () => {
      const first = scheduled.entries().next();
      if (first.done) return false;
      const [id, entry] = first.value;
      scheduled.delete(id);
      entry.fn();
      return true;
    };
    const state = {
      settings: { dwebEnabled: true, dwebAgentEnabled: false },
      vault: { initialized: true, locked: false },
    };
    /** @type {Array<() => Promise<any>>} */
    const replies = [
      async () => { throw new Error('ui-runtime-transport-lost'); },
      async () => ({}),
      async () => null,
      async () => ({ ok: false, error: 'dweb-status-unavailable', running: false }),
      async () => ({
        ok: true, running: true, rendezvous: 'up', linkedCount: 1,
        did: 'did:key:z6MkRecoveredDid',
      }),
      async () => { throw new Error('ui-runtime-transport-lost'); },
    ];
    let infoCalls = 0;
    const send = async (/** @type {any} */ msg) => {
      if (msg.type === 'dweb/distributed/info') {
        const handler = replies[Math.min(infoCalls, replies.length - 1)];
        infoCalls += 1;
        return handler();
      }
      return { ok: true };
    };
    const expectNeutral = () => {
      const text = root.textContent ?? '';
      expect(text).toContain('On. Discover, add, and share apps with other people.');
      expect(text.includes('Peerd is connecting')).toBe(false);
      expect(text.includes('Peerd is connected')).toBe(false);
    };
    try {
      m.mount(root, { view: () => m(DwebSection, { state, send }) });
      // 1. Rejected promise / transport lost -> neutral text + keeps retrying.
      await waitFor(() => infoCalls === 1 && scheduled.size === 1);
      await settle();
      expectNeutral();
      expect(scheduled.size).toBe(1);

      // 2. Empty object reply -> neutral text + keeps retrying.
      expect(flushPoll()).toBe(true);
      await waitFor(() => infoCalls === 2 && scheduled.size === 1);
      await settle();
      expectNeutral();
      expect(scheduled.size).toBe(1);

      // 3. Null reply -> neutral text + keeps retrying.
      expect(flushPoll()).toBe(true);
      await waitFor(() => infoCalls === 3 && scheduled.size === 1);
      await settle();
      expectNeutral();
      expect(scheduled.size).toBe(1);

      // 4. Explicit error reply -> neutral text + keeps retrying.
      expect(flushPoll()).toBe(true);
      await waitFor(() => infoCalls === 4 && scheduled.size === 1);
      await settle();
      expectNeutral();
      expect(scheduled.size).toBe(1);

      // 5. Recovers to connected without reopening Settings.
      expect(flushPoll()).toBe(true);
      await waitFor(() => infoCalls === 5 && (root.textContent ?? '').includes('Peerd is connected'));
      expect(root.textContent ?? '').toContain('Peerd is connected');
      expect(scheduled.size).toBe(1);

      // 6. Transport loss after connected drops back to neutral text and keeps retrying.
      expect(flushPoll()).toBe(true);
      await waitFor(() => infoCalls === 6 && !(root.textContent ?? '').includes('Peerd is connected'));
      await settle();
      expectNeutral();
      expect(scheduled.size).toBe(1);
    } finally {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
      m.mount(root, null);
      root.remove();
    }
  });

  it('B38: does not claim a saved identity or offer backup without confirmed storage and refreshes ID on unlock', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    let state = {
      settings: { dwebEnabled: true, dwebAgentEnabled: false },
      vault: { initialized: true, locked: true, unlockedAt: 0 },
    };
    let infoCalls = 0;
    /** @type {any} */
    let infoReply = {
      ok: true, running: true, rendezvous: 'up', linkedCount: 1,
      did: 'did:key:z6MkTempLockedId', identitySaved: false,
    };
    const send = async (/** @type {any} */ msg) => {
      if (msg.type === 'dweb/distributed/info') {
        infoCalls += 1;
        return infoReply;
      }
      return { ok: true };
    };
    try {
      m.mount(root, { view: () => m(DwebSection, { state, send }) });
      await waitFor(() => infoCalls === 1 && (root.textContent ?? '').includes('Peerd is connected'));
      // Locked vault with a temporary live ID must not claim saved identity or offer backup.
      const lockedText = root.textContent ?? '';
      expect(lockedText.includes('saved on this computer')).toBe(false);
      expect(lockedText.includes('created when you first join')).toBe(false);
      expect(root.querySelector('a[href="#!/transfer"]')).toBe(null);
      expect(root.querySelector('details.dweb-details')?.textContent).toContain('did:key:z6MkTempLockedId');

      // Unlocking while the host still holds the temporary ID (or omits identitySaved)
      // must keep hiding the saved-identity claim and backup link.
      state = {
        ...state,
        vault: { initialized: true, locked: false, unlockedAt: 1234 },
      };
      m.redraw.sync();
      await waitFor(() => infoCalls === 2 && (root.textContent ?? '').includes('Peerd is connected'));
      expect(infoCalls).toBe(2);
      const stillTempText = root.textContent ?? '';
      expect(stillTempText.includes('saved on this computer')).toBe(false);
      expect(stillTempText.includes('created when you first join')).toBe(false);
      expect(root.querySelector('a[href="#!/transfer"]')).toBe(null);
      expect(root.querySelector('details.dweb-details')?.textContent).toContain('did:key:z6MkTempLockedId');

      // Same temporary ID after unlock with no storage flag at all never counts as saved.
      infoReply = {
        ok: true, running: true, rendezvous: 'up', linkedCount: 1,
        did: 'did:key:z6MkTempLockedId',
      };
      state = {
        ...state,
        vault: { initialized: true, locked: false, unlockedAt: 1235 },
      };
      m.redraw.sync();
      await waitFor(() => infoCalls === 3 && (root.textContent ?? '').includes('Peerd is connected'));
      expect(infoCalls).toBe(3);
      const unprovenText = root.textContent ?? '';
      expect(unprovenText.includes('saved on this computer')).toBe(false);
      expect(root.querySelector('a[href="#!/transfer"]')).toBe(null);

      // Once the host replaces the ID with the confirmed saved vault identity,
      // Settings shows the new ID, the saved claim, and the backup link.
      infoReply = {
        ok: true, running: true, rendezvous: 'up', linkedCount: 1,
        did: 'did:key:z6MkSavedUnlockedId', identitySaved: true,
      };
      state = {
        ...state,
        vault: { initialized: true, locked: false, unlockedAt: 1236 },
      };
      m.redraw.sync();
      await waitFor(() => infoCalls === 4
        && (root.querySelector('details.dweb-details')?.textContent ?? '').includes('did:key:z6MkSavedUnlockedId'));
      expect(infoCalls).toBe(4);
      const detailsText = root.querySelector('details.dweb-details')?.textContent ?? '';
      expect(detailsText).toContain('did:key:z6MkSavedUnlockedId');
      expect(detailsText.includes('did:key:z6MkTempLockedId')).toBe(false);
      expect(root.textContent ?? '').toContain('Your sharing identity is saved on this computer.');
      expect(root.querySelector('a[href="#!/transfer"]')?.textContent).toBe('Back up or restore this identity.');
    } finally {
      m.mount(root, null);
      root.remove();
    }

    // Missing vault state -> Settings cannot tell -> say nothing about saving, no backup offer.
    const rootUnknown = document.createElement('div');
    document.body.appendChild(rootUnknown);
    try {
      m.mount(rootUnknown, {
        view: () => m(DwebSection, {
          state: { settings: { dwebEnabled: true, dwebAgentEnabled: false } },
          send: async (/** @type {any} */ msg) => (msg.type === 'dweb/distributed/info'
            ? { ok: true, running: true, rendezvous: 'up', linkedCount: 1, did: 'did:key:z6MkUnknownVaultDid', identitySaved: true }
            : { ok: true }),
        }),
      });
      await waitFor(() => (rootUnknown.textContent ?? '').includes('Peerd is connected'));
      const unknownText = rootUnknown.textContent ?? '';
      expect(unknownText.includes('saved on this computer')).toBe(false);
      expect(unknownText.includes('created when you first join')).toBe(false);
      expect(rootUnknown.querySelector('a[href="#!/transfer"]')).toBe(null);
    } finally {
      m.mount(rootUnknown, null);
      rootUnknown.remove();
    }

    // Host reporting identitySaved: false while unlocked -> say nothing about saving, no backup offer.
    const rootTemp = document.createElement('div');
    document.body.appendChild(rootTemp);
    try {
      m.mount(rootTemp, {
        view: () => m(DwebSection, {
          state: {
            settings: { dwebEnabled: true, dwebAgentEnabled: false },
            vault: { initialized: true, locked: false, unlockedAt: 1234 },
          },
          send: async (/** @type {any} */ msg) => (msg.type === 'dweb/distributed/info'
            ? {
              ok: true, running: true, rendezvous: 'up', linkedCount: 1,
              did: 'did:key:z6MkExplicitTempDid', identitySaved: false,
            }
            : { ok: true }),
        }),
      });
      await waitFor(() => (rootTemp.textContent ?? '').includes('Peerd is connected'));
      const tempText = rootTemp.textContent ?? '';
      expect(tempText.includes('saved on this computer')).toBe(false);
      expect(tempText.includes('created when you first join')).toBe(false);
      expect(rootTemp.querySelector('a[href="#!/transfer"]')).toBe(null);
    } finally {
      m.mount(rootTemp, null);
      rootTemp.remove();
    }
  });
});
