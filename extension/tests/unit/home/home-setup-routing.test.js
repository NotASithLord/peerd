// @ts-check
// Home setup routing behavior verified directly through /home/home.js:
// 1) Discover with a declined network choice before vault creation renders only
//    the peer-network choice (never the full setup wizard or provider step).
// 2) Start after vault creation stays visible and offers a visible Finish setup
//    action that enters setup without requiring a manual #setup URL.
// 3) #library/manage/<id> keeps its Manage dialog through pending setup and
//    setup completion, and Finish setup from Library opens a separate #setup tab.

import m from '/vendor/mithril/mithril.js';
import { describe, it, expect } from '../../framework.js';
import {
  KERNEL_STATE_DEFERRED_FIELDS,
  KERNEL_STATE_PROVENANCE,
  KERNEL_STATE_SCHEMA,
  validateKernelStateProjection,
} from '/shared/kernel-state-contract.js';

let caseSeq = 0;

/**
 * @param {() => boolean} pred
 * @param {number} [budgetMs]
 */
const waitUntil = async (pred, budgetMs = 4_000) => {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return pred();
};

/**
 * Mount the real /home/home.js module against a live DOM root and fake
 * runtime port/messages so every assertion exercises home.js directly.
 * @param {{
 *   query?: string,
 *   hash?: string,
 *   state: any,
 *   onMessage?: (msg: any) => any,
 * }} opts
 */
const mountRealHome = async ({ query = '?shell=browser', hash = '#start', state, onMessage }) => {
  const origUrl = `${location.pathname}${location.search}${location.hash}`;
  const origShell = document.documentElement.dataset.shell;
  const origView = localStorage.getItem('peerd.home.activeView');
  const runtime = /** @type {any} */ (globalThis.chrome.runtime);
  const chromeAny = /** @type {any} */ (globalThis.chrome);
  const origConnect = runtime.connect;
  const origSendMessage = runtime.sendMessage;
  const origTabs = chromeAny.tabs;
  const origWindows = chromeAny.windows;

  const existingApp = document.getElementById('app');
  const root = document.createElement('div');
  root.id = 'app';
  if (existingApp) existingApp.id = 'app-stashed-for-home-test';
  document.body.appendChild(root);

  /** @type {Set<(msg: any) => void>} */
  const portListeners = new Set();
  /** @type {Array<{ url?: string }>} */
  const createdTabs = [];
  /** @type {Array<any>} */
  const sentMessages = [];

  runtime.connect = () => ({
    name: 'home',
    onMessage: {
      /** @param {(msg: any) => void} fn */
      addListener: (fn) => { portListeners.add(fn); },
      /** @param {(msg: any) => void} fn */
      removeListener: (fn) => { portListeners.delete(fn); },
    },
    onDisconnect: { addListener: () => {}, removeListener: () => {} },
    postMessage: () => {},
    disconnect: () => {},
  });
  runtime.sendMessage = async (/** @type {any} */ msg) => {
    sentMessages.push(msg);
    if (onMessage) {
      const custom = await onMessage(msg);
      if (custom !== undefined) return custom;
    }
    if (msg?.type === 'bootstrap/ready') return { ok: true };
    if (msg?.type === 'state/get') return { ok: true, state };
    if (msg?.type === 'apps/list') return { ok: true, apps: [] };
    if (msg?.type === 'dweb/base/heard') return { ok: true, apps: [] };
    return { ok: true };
  };
  chromeAny.tabs = {
    query: async () => [],
    getCurrent: async () => ({ id: 1, windowId: 1, pinned: false, url: location.href }),
    create: async (/** @type {{ url?: string }} */ opts) => { createdTabs.push(opts); return { id: 99, ...opts }; },
    update: async () => ({}),
  };
  chromeAny.windows = {
    getCurrent: async () => ({ id: 1 }),
    update: async () => ({}),
  };

  history.replaceState(null, '', `${location.pathname}${query}${hash}`);
  if (query.includes('shell=browser')) document.documentElement.dataset.shell = 'browser';
  else delete document.documentElement.dataset.shell;

  /** @type {(() => void) | undefined} */
  let stop;
  try {
    const mod = await import(`/home/home.js?homeRoutingCase=${++caseSeq}`);
    stop = mod.startHome();
    const pushState = (/** @type {any} */ nextState) => {
      for (const fn of [...portListeners]) fn({ type: 'state', state: nextState });
      m.redraw.sync();
    };
    pushState(state);
    return {
      root,
      createdTabs,
      sentMessages,
      pushState,
      cleanup: () => {
        try { stop?.(); } catch {}
        try { m.mount(root, null); } catch {}
        root.remove();
        if (existingApp) existingApp.id = 'app';
        runtime.connect = origConnect;
        runtime.sendMessage = origSendMessage;
        chromeAny.tabs = origTabs;
        chromeAny.windows = origWindows;
        if (origShell === undefined) delete document.documentElement.dataset.shell;
        else document.documentElement.dataset.shell = origShell;
        if (origView === null) localStorage.removeItem('peerd.home.activeView');
        else localStorage.setItem('peerd.home.activeView', origView);
        history.replaceState(null, '', origUrl);
      },
    };
  } catch (err) {
    try { stop?.(); } catch {}
    try { m.mount(root, null); } catch {}
    root.remove();
    if (existingApp) existingApp.id = 'app';
    runtime.connect = origConnect;
    runtime.sendMessage = origSendMessage;
    chromeAny.tabs = origTabs;
    chromeAny.windows = origWindows;
    if (origShell === undefined) delete document.documentElement.dataset.shell;
    else document.documentElement.dataset.shell = origShell;
    if (origView === null) localStorage.removeItem('peerd.home.activeView');
    else localStorage.setItem('peerd.home.activeView', origView);
    history.replaceState(null, '', origUrl);
    throw err;
  }
};

let stateGen = 1;
const makeKernelState = ({ settingsPatch = {}, onboardingComplete = false } = {}) => {
  const state = {
    projection: {
      schema: KERNEL_STATE_SCHEMA,
      provenance: KERNEL_STATE_PROVENANCE,
      authorityEpoch: 'home-routing-test-epoch',
      generation: ++stateGen,
      settings: 'hydrated',
      actorIsolation: 'hydrated',
      semanticController: 'required',
      deferredFields: [...KERNEL_STATE_DEFERRED_FIELDS],
      failures: [],
    },
    hydrated: true,
    vault: {
      initialized: true, locked: false, unlockedAt: 100,
      prfEnrolled: false, hasRecovery: true, lockReason: null,
    },
    settings: {
      vaultAutoLockMs: 900_000,
      dwebChoiceMade: false,
      dwebEnabled: false,
      ...settingsPatch,
    },
    session: {
      sessionId: null,
      messages: [],
      permission: { mode: 'act', confirmActions: false },
      provider: null,
    },
    providers: { current: 'anthropic', model: 'claude-sonnet-4-6', hasKey: false },
    composer: {
      provider: 'anthropic', model: 'claude-sonnet-4-6',
      keyless: false, credentialReady: false, localReady: false, canSend: false,
      reason: 'missing-api-key', warning: null,
    },
    profile: { id: 'default', peerName: 'Peerd', onboardingComplete },
    capabilities: {
      actorExecution: {
        status: 'available', host: 'offscreen-document-worker', reason: null, retryable: false,
      },
    },
    actors: {},
    spawned: { byToolUse: {}, sessions: {} },
    asyncTasks: {},
    actorProjectionEpoch: null,
    actorProjectionRevision: 0,
  };
  const checked = validateKernelStateProjection(state);
  if (!checked.ok) throw new Error(`invalid test state: ${checked.error}`);
  return state;
};

describe('home.js: setup routing keeps public pages and Manage through setup', () => {
  it('renders only the network choice on Discover when the network was declined before vault creation', async () => {
    const h = await mountRealHome({
      query: '?shell=browser',
      hash: '#discover',
      state: makeKernelState({ settingsPatch: { dwebChoiceMade: true, dwebEnabled: false } }),
    });
    try {
      const ready = await waitUntil(() => !!h.root.querySelector('[data-network-choice="enable"]'));
      expect(ready).toBe(true);
      expect(h.root.querySelector('.options-gate')).toBe(null);
      expect(h.root.querySelector('.onboarding-view')).toBe(null);
      expect(h.root.querySelector('.onboarding-card')).toBe(null);
      expect(!!h.root.querySelector('.first-visit')).toBe(true);
      expect(!!h.root.querySelector('[data-network-choice="skip"]')).toBe(true);
    } finally { h.cleanup(); }
  });

  it('keeps Start visible after vault creation and provides a visible Finish setup action into setup', async () => {
    const h = await mountRealHome({
      query: '?shell=browser',
      hash: '#start',
      state: makeKernelState({ settingsPatch: { dwebChoiceMade: false, dwebEnabled: false } }),
    });
    try {
      const startReady = await waitUntil(() =>
        !!h.root.querySelector('.start-page') && !!h.root.querySelector('[data-home-action="finish-setup"]'));
      expect(startReady).toBe(true);
      expect(h.root.querySelector('.options-gate')).toBe(null);

      /** @type {HTMLButtonElement} */ (h.root.querySelector('[data-home-action="finish-setup"]')).click();
      const setupReady = await waitUntil(() =>
        !!h.root.querySelector('.options-gate') && !!h.root.querySelector('[data-network-choice="enable"]'));
      expect(setupReady).toBe(true);
      expect(location.hash).toBe('#setup');
    } finally { h.cleanup(); }
  });

  it('opens a separate #setup tab from Finish setup on Library with no modal open', async () => {
    const appRecord = {
      id: 'app-42', name: 'Pre-vault note', entry: 'index.html',
      createdAt: 1, updatedAt: 1, files: { 'index.html': '<h1>Hi</h1>' },
    };
    const h = await mountRealHome({
      query: '?shell=browser',
      hash: '#library',
      state: makeKernelState({ settingsPatch: { dwebChoiceMade: false, dwebEnabled: false } }),
      onMessage: (msg) => {
        if (msg?.type === 'apps/list') return { ok: true, apps: [appRecord] };
        return undefined;
      },
    });
    try {
      const libraryReady = await waitUntil(() =>
        !!h.root.querySelector('.library-page')
        && !!h.root.querySelector('[data-home-action="finish-setup"]'));
      expect(libraryReady).toBe(true);
      expect(h.root.querySelector('.options-gate')).toBe(null);
      expect(h.root.querySelector('dialog[open]')).toBe(null);

      const finishBtn = /** @type {HTMLButtonElement | null} */ (h.root.querySelector('[data-home-action="finish-setup"]'));
      expect(!!finishBtn).toBe(true);
      finishBtn?.click();
      await waitUntil(() => h.createdTabs.length > 0);
      expect(h.createdTabs.some((tab) => String(tab.url).endsWith('#setup'))).toBe(true);
      expect(location.hash).toBe('#library');
      expect(h.root.querySelector('.options-gate')).toBe(null);
    } finally { h.cleanup(); }
  });

  it('keeps #library/manage/<id> open through pending setup and setup completion', async () => {
    const appRecord = {
      id: 'app-42', name: 'Pre-vault note', entry: 'index.html',
      createdAt: 1, updatedAt: 1, files: { 'index.html': '<h1>Hi</h1>' },
    };
    const h = await mountRealHome({
      query: '?shell=browser',
      hash: '#library/manage/app-42',
      state: makeKernelState({ settingsPatch: { dwebChoiceMade: false, dwebEnabled: false } }),
      onMessage: (msg) => {
        if (msg?.type === 'apps/list') return { ok: true, apps: [appRecord] };
        return undefined;
      },
    });
    try {
      const manageReady = await waitUntil(() =>
        !!h.root.querySelector('dialog.library-manage[open]')
        && (h.root.querySelector('dialog.library-manage')?.textContent ?? '').includes('Pre-vault note'));
      expect(manageReady).toBe(true);
      expect(h.root.querySelector('.options-gate')).toBe(null);

      // When setup finishes in another tab, the Manage dialog stays open and the setup banner disappears.
      h.pushState(makeKernelState({
        settingsPatch: { dwebChoiceMade: true, dwebEnabled: true },
        onboardingComplete: true,
      }));
      const settled = await waitUntil(() => !h.root.querySelector('[data-home-action="finish-setup"]'));
      expect(settled).toBe(true);
      expect(h.root.querySelector('.options-gate')).toBe(null);
      expect(h.root.querySelector('dialog.library-manage[open]')?.textContent).toContain('Pre-vault note');
    } finally { h.cleanup(); }
  });

  it('persists deep-linked rail views across reload and isolates browser-shell view storage', async () => {
    const origView = localStorage.getItem('peerd.home.activeView');
    localStorage.setItem('peerd.home.activeView', 'discover');
    try {
      const rail = await mountRealHome({
        query: '',
        hash: '#chat',
        state: makeKernelState({
          settingsPatch: { dwebChoiceMade: true, dwebEnabled: true },
          onboardingComplete: true,
        }),
      });
      try {
        expect(location.hash).toBe('');
        expect(localStorage.getItem('peerd.home.activeView')).toBe('chat');
      } finally { rail.cleanup(); }

      localStorage.setItem('peerd.home.activeView', 'chat');
      const shell = await mountRealHome({
        query: '?shell=browser',
        hash: '#library',
        state: makeKernelState({
          settingsPatch: { dwebChoiceMade: true, dwebEnabled: true },
          onboardingComplete: true,
        }),
      });
      try {
        history.replaceState(null, '', `${location.pathname}?shell=browser#discover`);
        window.dispatchEvent(new HashChangeEvent('hashchange'));
        await waitUntil(() => location.hash === '#discover');
        expect(localStorage.getItem('peerd.home.activeView')).toBe('chat');
      } finally { shell.cleanup(); }
    } finally {
      if (origView === null) localStorage.removeItem('peerd.home.activeView');
      else localStorage.setItem('peerd.home.activeView', origView);
    }
  });
});
