// @ts-check
// Onboarding flow — first-run gate, skip persistence, peer-name label.
//
// In-browser because this is a real Mithril component exercised against
// real DOM: the input+mirror peer name (transparent input owns the
// caret; the mirror paints the shown name in the text color), the one-click
// Skip, and the assistant row label in the chat transcript. The SW side
// (profile store, user-doc seeding) is bun-tested; here we pin the
// component contract — what gets SENT and what gets RENDERED.

import { describe, it, expect } from '../../framework.js';
import m from '/vendor/mithril/mithril.js';
import { OnboardingView, OnboardingGate, needsOnboarding } from '/sidepanel/components/onboarding-view.js';
import { PeerNetworkStep, PeerNetworkStatus, BuiltInApps, needsPeerNetworkChoice, networkChoiceIsPage } from '/sidepanel/components/onboarding-network-step.js';
import { packagedStarter, starterKeys } from '/shared/starter-catalog.js';
import { DWEB_ENABLED } from '/shared/channel-config.js';
import { MessageList } from '/sidepanel/components/message-list.js';

/** @typedef {import('/sidepanel/components/onboarding-view.js').ChatState} ChatState */
/** @typedef {{ type: string } & Record<string, any>} Msg */
/** @typedef {(msg: Msg) => Promise<any>} Send */

/** @param {number} ms */
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// A minimal stand-in for the full ChatState — needsOnboarding only reads
// vault + profile, so cast the fixture to the production type.
/** @param {Record<string, any>} [over] */
const freshProfileState = (over = {}) => /** @type {ChatState} */ ({
  vault: { initialized: true, locked: false },
  profile: { id: 'default', peerName: 'peerd', onboardingComplete: false },
  ...over,
});

// Query that asserts presence — a null here is a real test failure. The
// optional ctor drives the return type so .value/.focus/etc. resolve.
/**
 * @template {HTMLElement} [T=HTMLElement]
 * @param {ParentNode} root
 * @param {string} sel
 * @param {new () => T} [_ctor]
 * @returns {T}
 */
const need = (root, sel, _ctor) => {
  const el = root.querySelector(sel);
  if (!el) throw new Error(`missing element: ${sel}`);
  return /** @type {T} */ (el);
};

// Mount into a real attached node (Mithril event handlers need the
// element in the document for .click() to behave like a user click).
/**
 * @param {any} component  a Mithril component (untyped — vendor m is any)
 * @param {{ state?: ChatState, send?: Send, reconcileState?:()=>Promise<any>,
 * messages?: object[], peerName?: string, onDone?:()=>void, page?: boolean, enabled?: boolean,
 * onNetworkChoice?:(enabled:boolean)=>void, onChosen?:(enabled:boolean)=>void }} attrs
 */
const mount = (component, attrs) => {
  const root = document.createElement('div');
  document.body.appendChild(root);
  m.mount(root, { view: () => m(component, attrs) });
  return { root, unmount: () => { m.mount(root, null); root.remove(); } };
};

// Let the component's async send → redraw settle.
const tick = () => new Promise((r) => setTimeout(r, 0));

// Click a step's Skip and wait out the slide transition.
// (Tests run WITHOUT reduced motion, so the 170ms out-phase is real.)
/** @param {ParentNode} root */
const skipStep = async (root) => {
  need(root, '.onboarding-skip').click();
  await wait(230);
  m.redraw.sync();
};

// Run a test in the browser shell, then put the page back as it was.
/** @param {() => Promise<void>} fn */
const inBrowserShell = async (fn) => {
  const page = document.documentElement;
  const before = page.getAttribute('data-shell');
  page.dataset.shell = 'browser';
  try { await fn(); } finally {
    if (before === null) page.removeAttribute('data-shell'); else page.dataset.shell = before;
  }
};

// §5h put the provider step in front of the greeting. The naming-funnel
// tests pass it the way a keyless user would - "I'll do this later" wears
// the same .onboarding-skip class and writes nothing.
/** @param {ParentNode} root */
const passProviderStep = async (root) => {
  await tick();          // provider/status resolves
  m.redraw.sync();
  await skipStep(root);
  if (root.querySelector('.onboarding-network')) await skipStep(root);
};

// The mount stubs answer every route, so raw send counts now include the
// provider step's provider/status probe - assertions read the completes.
/** @param {Msg[]} sends */
const completions = (sends) => sends.filter((s) => s.type === 'onboarding/complete');

describe('sidepanel.onboarding', () => {
  describe('needsOnboarding (route gate)', () => {
    it('fires only for an unlocked vault with the latch open', () => {
      expect(needsOnboarding(freshProfileState())).toBe(true);
    });
    it('stays closed when onboarding already completed', () => {
      expect(needsOnboarding(freshProfileState({
        profile: { id: 'default', peerName: 'peerd', onboardingComplete: true },
      }))).toBe(false);
    });
    it('stays closed while the vault is locked or uninitialized', () => {
      expect(needsOnboarding(freshProfileState({
        vault: { initialized: true, locked: true },
      }))).toBe(false);
      expect(needsOnboarding(freshProfileState({
        vault: { initialized: false, locked: true },
      }))).toBe(false);
    });
    it('stays closed before any SW push delivered a profile', () => {
      expect(needsOnboarding(freshProfileState({ profile: undefined }))).toBe(false);
    });
  });

  describe('first-run screen', () => {
    it('shows the greeting with an editable peer name in one color', async () => {
      const { root, unmount } = mount(OnboardingView, {
        state: freshProfileState(),
        send: async () => ({ ok: true }),
      });
      try {
        await passProviderStep(root);
        expect(root.textContent).toContain('Hello, I’m');
        // The name is a real input (it owns the caret) twinned with a
        // mirror; the input's text is transparent via CSS, so the mirror
        // is what the user actually reads.
        const input = need(root, '.peer-name-input', HTMLInputElement);
        expect(!!input).toBe(true);
        expect(input.value).toBe('peerd');
        expect(input.getAttribute('aria-label')).toContain('editable');
        const mirror = need(root, '.peer-name-mirror');
        expect(!!mirror).toBe(true);
        // One color: the mirror holds plain text, with no span per letter.
        expect(mirror.textContent).toBe('peerd');
        expect(mirror.querySelector('span')).toBe(null);
        // The mirror is decoration; the input is the control.
        expect(mirror.getAttribute('aria-hidden')).toBe('true');
        expect(root.querySelector('.onboarding-cursor')).toBe(null);
        expect(root.textContent).toContain('Click the name to change it. It shows in your chats.');
        // The FUNNEL shows one step at a time: at mount only the name
        // step exists — the questions arrive on later steps.
        expect(root.querySelector('#onb-call')).toBe(null);
        expect(root.querySelector('#onb-notes')).toBe(null);
        expect(!!root.querySelector('.onboarding-skip')).toBe(true);
        // No step dots and no card box.
        expect(root.querySelector('.onb-dot, .onb-dots, .card')).toBe(null);
        expect(need(root, '.onboarding-actions button').classList.contains('primary')).toBe(true);
        expect(need(root, '.onboarding-skip').classList.contains('secondary')).toBe(true);
      } finally { unmount(); }
    });

    it('caps the name at PEER_NAME_MAX via the input maxlength', async () => {
      const { root, unmount } = mount(OnboardingView, {
        state: freshProfileState(),
        send: async () => ({ ok: true }),
      });
      try {
        await passProviderStep(root);
        expect(need(root, '.peer-name-input').getAttribute('maxlength')).toBe('32');
      } finally { unmount(); }
    });

    it('B40: normal motion renders the complete editable name immediately and holds it past the old 1500 ms deletion timer', async () => {
      /** @type {Msg[]} */
      const sends = [];
      const origSetTimeout = globalThis.setTimeout;
      const origClearTimeout = globalThis.clearTimeout;
      let fakeNow = 0;
      let nextId = 1;
      /** @type {Map<number, { at: number, fn: Function, args: any[] }>} */
      const timers = new Map();
      const flushMicrotasks = async () => {
        for (let i = 0; i < 6; i++) await Promise.resolve();
        m.redraw.sync();
      };
      const advance = async (/** @type {number} */ ms) => {
        await flushMicrotasks();
        const target = fakeNow + ms;
        while (true) {
          let earliestId = null;
          let earliest = null;
          for (const [id, entry] of timers) {
            if (entry.at <= target && (!earliest || entry.at < earliest.at)) {
              earliestId = id;
              earliest = entry;
            }
          }
          if (earliestId === null || !earliest) break;
          timers.delete(earliestId);
          fakeNow = earliest.at;
          earliest.fn(...earliest.args);
          await flushMicrotasks();
        }
        fakeNow = target;
        await flushMicrotasks();
      };
      globalThis.setTimeout = /** @type {any} */ ((/** @type {Function} */ fn, /** @type {number} */ delay = 0, /** @type {any[]} */ ...args) => {
        const id = nextId++;
        timers.set(id, { at: fakeNow + Math.max(0, Number(delay) || 0), fn, args });
        return id;
      });
      globalThis.clearTimeout = /** @type {any} */ ((/** @type {number} */ id) => { timers.delete(id); });
      const { root, unmount } = mount(OnboardingView, {
        state: freshProfileState(),
        send: async (msg) => { sends.push(msg); return { ok: true }; },
      });
      try {
        // Settle provider/status probe and step into the greeting step.
        await advance(0);
        need(root, '.onboarding-skip').click();
        await advance(230);
        if (root.querySelector('.onboarding-network')) {
          need(root, '.onboarding-skip').click();
          await advance(230);
        }
        expect(need(root, '.peer-name-mirror').textContent).toBe('peerd');
        expect(need(root, '.peer-name-input', HTMLInputElement).value).toBe('peerd');
        // Hold the greeting past the old 1500 ms holdFull + 5*55 ms delete window (2000 ms total).
        for (const stepMs of [500, 1000, 1550, 1750, 2000]) {
          await advance(stepMs - (stepMs === 500 ? 0 : stepMs === 1000 ? 500 : stepMs === 1550 ? 1000 : stepMs === 1750 ? 1550 : 1750));
          expect(need(root, '.peer-name-mirror').textContent).toBe('peerd');
          expect(need(root, '.peer-name-input', HTMLInputElement).value).toBe('peerd');
        }
        need(root, '.onboarding-skip').click();
        await advance(230);
        need(root, '.onboarding-skip').click();
        await advance(230);
        need(root, '.onboarding-skip').click();
        await advance(230);
        await advance(0);
        expect(completions(sends)[0].peerName).toBe('peerd');
      } finally {
        unmount();
        globalThis.setTimeout = origSetTimeout;
        globalThis.clearTimeout = origClearTimeout;
      }
    });

    it('Enter in the name field advances the funnel without sending', async () => {
      /** @type {Msg[]} */
      const sends = [];
      const { root, unmount } = mount(OnboardingView, {
        state: freshProfileState(),
        send: async (msg) => { sends.push(msg); return { ok: true }; },
      });
      try {
        await passProviderStep(root);
        const input = need(root, '.peer-name-input', HTMLInputElement);
        input.focus();
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        await wait(220);
        m.redraw.sync();
        expect(completions(sends).length).toBe(0);
        // The call-me question is on screen at once, whole, with its field.
        expect(root.querySelector('.peer-name-input')).toBe(null);
        expect(need(root, 'h2.onb-ask').textContent).toBe('What should I call you?');
        expect(!!root.querySelector('#onb-call')).toBe(true);
        expect(root.textContent).toContain('Optional. You can change it later in Settings.');
      } finally { unmount(); }
    });

    it('an emptied name falls back to Peerd on blur - value AND mirror', async () => {
      const { root, unmount } = mount(OnboardingView, {
        state: freshProfileState(),
        send: async () => ({ ok: true }),
      });
      try {
        await passProviderStep(root);
        const input = need(root, '.peer-name-input', HTMLInputElement);
        input.focus();
        input.value = '';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
        await tick();
        m.redraw.sync();
        expect(input.value).toBe('Peerd');
        expect(need(root, '.peer-name-mirror').textContent).toBe('Peerd');
      } finally { unmount(); }
    });

    it('typing updates the mirror and keeps the typed name', async () => {
      const { root, unmount } = mount(OnboardingView, {
        state: freshProfileState(),
        send: async () => ({ ok: true }),
      });
      try {
        await passProviderStep(root);
        const input = need(root, '.peer-name-input', HTMLInputElement);
        input.value = 'Jarvis';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await tick();
        m.redraw.sync();
        expect(need(root, '.peer-name-mirror').textContent).toBe('Jarvis');
        await wait(120);
        m.redraw.sync();
        expect(need(root, '.peer-name-mirror').textContent).toBe('Jarvis');
      } finally { unmount(); }
    });
  });

  describe('skip', () => {
    it('skipping every step completes onboarding with facts:null (writes nothing)', async () => {
      /** @type {Msg[]} */
      const sends = [];
      const { root, unmount } = mount(OnboardingView, {
        state: freshProfileState(),
        send: async (msg) => { sends.push(msg); return { ok: true }; },
      });
      try {
        await passProviderStep(root);   // provider → name (writes nothing)
        await skipStep(root);
        await skipStep(root);
        await skipStep(root);
        await tick();
        const done = completions(sends);
        expect(done.length).toBe(1);
        expect(done[0].facts).toBe(null);
        expect(done[0].peerName).toBe('peerd');
      } finally { unmount(); }
    });

    it('an edited peer name survives skipping the rest', async () => {
      /** @type {Msg[]} */
      const sends = [];
      const { root, unmount } = mount(OnboardingView, {
        state: freshProfileState(),
        send: async (msg) => { sends.push(msg); return { ok: true }; },
      });
      try {
        await passProviderStep(root);
        const name = need(root, '.peer-name-input', HTMLInputElement);
        name.value = 'jarvis';
        name.dispatchEvent(new Event('input', { bubbles: true }));
        await skipStep(root);
        await skipStep(root);
        await skipStep(root);
        await tick();
        const done = completions(sends);
        expect(done[0].peerName).toBe('jarvis');
        expect(done[0].facts).toBe(null);
      } finally { unmount(); }
    });

    it('reconciles a committed completion when its state push is lost', async () => {
      /** @type {Msg[]} */ const sends = [];
      let reconciles = 0;
      const { root, unmount } = mount(OnboardingView, {
        state: freshProfileState(),
        send: async (msg) => { sends.push(msg); return { ok: true }; },
        reconcileState: async () => { reconciles += 1; },
      });
      try {
        await passProviderStep(root);
        await skipStep(root); await skipStep(root); await skipStep(root); await tick();
        expect(completions(sends).length).toBe(1);
        expect(reconciles).toBe(DWEB_ENABLED ? 2 : 1);
      } finally { unmount(); }
    });

    it('never replays an unknown completion and reconciles before releasing busy state', async () => {
      /** @type {Msg[]} */ const sends = [];
      let reconciles = 0;
      const { root, unmount } = mount(OnboardingView, {
        state: freshProfileState(),
        send: async (msg) => {
          sends.push(msg);
          if (msg.type === 'onboarding/complete') throw new Error('worker recycled');
          return { ok: true };
        },
        reconcileState: async () => { reconciles += 1; },
      });
      try {
        await passProviderStep(root);
        await skipStep(root); await skipStep(root); await skipStep(root); await tick();
        expect(completions(sends).length).toBe(1);
        expect(reconciles).toBe(DWEB_ENABLED ? 2 : 1);
        expect(root.textContent).toContain('could not confirm');
      } finally { unmount(); }
    });
  });

  describe('start with facts', () => {
    it('submits the basic facts for user-doc seeding', async () => {
      /** @type {Msg[]} */
      const sends = [];
      const { root, unmount } = mount(OnboardingView, {
        state: freshProfileState(),
        send: async (msg) => { sends.push(msg); return { ok: true }; },
      });
      try {
        /**
         * @param {string} sel
         * @param {string} value
         */
        const type = (sel, value) => {
          const el = /** @type {HTMLInputElement | HTMLTextAreaElement} */ (need(root, sel));
          el.value = value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
        };
        const continueStep = async () => {
          // The non-skip action button (first button in the actions row).
          need(root, '.onboarding-actions button').click();
          await wait(230);
          m.redraw.sync();
        };
        await passProviderStep(root);              // provider → name
        await continueStep();                      // name → call-me
        type('#onb-call', 'Ari');
        await continueStep();                      // call-me → notes
        type('#onb-notes', 'Keep answers terse.');
        await continueStep();                      // notes → finish (Start)
        await tick();
        const done = completions(sends);
        expect(done.length).toBe(1);
        expect(done[0].facts).toEqual({ callMe: 'Ari', notes: 'Keep answers terse.' });
      } finally { unmount(); }
    });
  });

  describe('peerName in the chat transcript', () => {
    const assistantMsg = { id: 'a1', role: 'assistant', content: 'hello there' };

    it('labels the assistant row with the profile peer name', () => {
      const { root, unmount } = mount(MessageList, {
        messages: [assistantMsg],
        peerName: 'jarvis',
      });
      try {
        const role = need(root, '.message-assistant .role');
        expect(role.textContent).toBe('jarvis');
      } finally { unmount(); }
    });

    it('falls back to the brand name when no peerName is set', () => {
      const { root, unmount } = mount(MessageList, {
        messages: [assistantMsg],
      });
      try {
        const role = need(root, '.message-assistant .role');
        expect(role.textContent).toBe('Peerd');
      } finally { unmount(); }
    });
  });
});


describe('peer-network onboarding consent', () => {
  it('asks existing profiles only when an explicit network choice is missing', () => {
    const state = freshProfileState({ settings: { dwebChoiceMade: false } });
    expect(needsPeerNetworkChoice(state)).toBe(true);
    expect(needsPeerNetworkChoice(freshProfileState({ settings: { dwebChoiceMade: true } }))).toBe(false);
    expect(needsPeerNetworkChoice(freshProfileState())).toBe(false);
    expect(needsPeerNetworkChoice({ ...state, vault: { ...state.vault, locked: true } })).toBe(false);
  });

  it('does not replay a persisted network decision after interrupted personal setup', async () => {
    /** @type {Msg[]} */ const sends = [];
    const { root, unmount } = mount(OnboardingView, {
      state: freshProfileState({ settings: { dwebChoiceMade: true, dwebEnabled: false } }),
      send: async message => { sends.push(message); return { ok: true }; },
    });
    try {
      await tick(); m.redraw.sync();
      await skipStep(root);
      expect(root.querySelector('.onboarding-network')).toBe(null);
      expect(!!root.querySelector('.peer-name-input')).toBe(true);
      expect(sends.filter(message => message.type === 'settings/update')).toEqual([]);
    } finally { unmount(); }
  });

  for (const [choice, enabled] of [['enable', true], ['skip', false]]) {
    it(`persists the explicit ${choice} choice without enabling agent execution`, async () => {
      /** @type {Msg[]} */ const sends = [];
      let completed = 0;
      const { root, unmount } = mount(PeerNetworkStep, {
        send: async (message) => { sends.push(message); return { ok: true }; },
        onDone: () => { completed += 1; },
      });
      try {
        await tick(); m.redraw.sync();
        expect(sends.length).toBe(0);
        need(root, `[data-network-choice="${choice}"]`).click();
        await tick(); m.redraw.sync();
        expect(sends.filter(message => message.type === 'settings/update')).toEqual([
          { type: 'settings/update', patch: { dwebEnabled: enabled } },
        ]);
        expect(completed).toBe(enabled ? 0 : 1);
        if (enabled) {
          need(root, '[data-network-choice="continue"]').click();
          expect(completed).toBe(1);
        }
      } finally { unmount(); }
    });
  }

  it('waits for persistence and does not advance or double-submit during a pending choice', async () => {
    let completed = 0;
    let sends = 0;
    /** @type {(value:unknown)=>void} */ let release = () => {};
    const pending = new Promise((resolve) => { release = resolve; });
    const { root, unmount } = mount(PeerNetworkStep, {
      send: async () => { sends += 1; return pending; },
      onDone: () => { completed += 1; },
    });
    try {
      need(root, '[data-network-choice="enable"]').click();
      need(root, '[data-network-choice="skip"]').click();
      await tick(); m.redraw.sync();
      expect(sends).toBe(1);
      expect(completed).toBe(0);
      expect(need(root, '[data-network-choice="enable"]', HTMLButtonElement).disabled).toBe(true);
      release({ ok: true }); await tick(); m.redraw.sync();
      expect(completed).toBe(0);
      need(root, '[data-network-choice="continue"]').click();
      expect(completed).toBe(1);
    } finally { release({ ok: false }); unmount(); }
  });

  it('reconciles failed persistence before permitting another choice', async () => {
    let completed = 0;
    let calls = 0;
    const { root, unmount } = mount(PeerNetworkStep, {
      send: async (message) => message.type === 'state/get'
        ? { ok: true, state: { settings: { dwebChoiceMade: false, dwebEnabled: false } } }
        : { ok: ++calls > 1 },
      onDone: () => { completed += 1; },
    });
    try {
      need(root, '[data-network-choice="enable"]').click(); await tick(); m.redraw.sync();
      expect(completed).toBe(0);
      expect(root.textContent).toContain('could not be confirmed');
      expect(need(root, '[data-network-choice="skip"]', HTMLButtonElement).disabled).toBe(true);
      need(root, '.onboarding-network .error + button').click(); await tick(); m.redraw.sync();
      need(root, '[data-network-choice="skip"]').click(); await tick(); m.redraw.sync();
      expect(completed).toBe(1);
    } finally { unmount(); }
  });
  it('allows continuing and disabling after persistence while startup remains pending', async () => {
    /** @type {Msg[]} */ const sends = [];
    let completed = 0;
    /** @type {(value:any)=>void} */ let release = () => {};
    const startup = new Promise(resolve => { release = resolve; });
    /** @type {(value:any)=>void} */ let releaseStatus = () => {};
    const status = new Promise(resolve => { releaseStatus = resolve; });
    /** @type {()=>void} */ let statusObserved = () => {};
    const statusRequested = new Promise(resolve => { statusObserved = () => resolve(undefined); });
    /** @type {()=>void} */ let observed = () => {};
    const persisted = new Promise(resolve => { observed = () => resolve(undefined); });
    const { root, unmount } = mount(PeerNetworkStep, {
      send: async message => {
        sends.push(message);
        if (message.type === 'bootstrap/ready') { statusObserved(); return status; }
        if (message.type === 'settings/update' && message.patch.dwebEnabled) return startup;
        if (message.type === 'state/get') {
          observed();
          return { ok: true, state: { settings: { dwebChoiceMade: true, dwebEnabled: true } } };
        }
        return { ok: true, running: false };
      },
      onDone: () => { completed += 1; },
    });
    try {
      need(root, '[data-network-choice="enable"]').click();
      await persisted; await tick(); m.redraw.sync();
      // Mounting the status child begins another asynchronous read. Observe
      // that read explicitly; persistence alone does not mean it has settled.
      await statusRequested;
      expect(root.textContent).toContain('Connecting to the peer network');
      releaseStatus({ ok: true });
      const deadline = performance.now() + 1_000;
      while (!root.textContent?.includes('offline') && performance.now() < deadline) {
        await tick(); m.redraw.sync();
      }
      expect(root.textContent).toContain('offline');
      expect(completed).toBe(0);
      expect(need(root, '[data-network-choice="continue"]', HTMLButtonElement).disabled).toBe(false);
      need(root, '.onboarding-actions button.secondary').click(); await tick(); m.redraw.sync();
      expect(sends.filter(message => message.type === 'settings/update')).toEqual([
        { type: 'settings/update', patch: { dwebEnabled: true } },
        { type: 'settings/update', patch: { dwebEnabled: false } },
      ]);
      expect(completed).toBe(1);
      release({ ok: true }); await tick(); m.redraw.sync();
      expect(completed).toBe(1);
      expect(root.querySelector('[data-network-choice="continue"]')).toBe(null);
    } finally { releaseStatus({ ok: false }); release({ ok: false }); unmount(); }
  });

  it('does not treat a legacy enabled default as consent or advance after unmount', async () => {
    /** @type {(value:any)=>void} */ let release = () => {};
    const startup = new Promise(resolve => { release = resolve; });
    /** @type {()=>void} */ let observed = () => {};
    const checked = new Promise(resolve => { observed = () => resolve(undefined); });
    let completed = 0;
    const { root, unmount } = mount(PeerNetworkStep, {
      send: async message => {
        if (message.type === 'settings/update') return startup;
        observed();
        return { ok: true, state: { settings: { dwebChoiceMade: false, dwebEnabled: true } } };
      },
      onDone: () => { completed += 1; },
    });
    try {
      need(root, '[data-network-choice="enable"]').click();
      await checked; await tick(); m.redraw.sync();
      expect(root.querySelector('[data-network-choice="continue"]')).toBe(null);
      expect(need(root, '[data-network-choice="enable"]', HTMLButtonElement).disabled).toBe(true);
    } finally { unmount(); }
    release({ ok: true }); await tick(); m.redraw.sync();
    expect(completed).toBe(0);
  });

  it('checks offline status without starting a host and retries only after a click', async () => {
    /** @type {Msg[]} */ const sends = [];
    const { root, unmount } = mount(PeerNetworkStatus, {
      send: async message => {
        sends.push(message);
        return { ok: true, featureLeases: { leases: { dweb: { status: 'idle' } } } };
      },
    });
    try {
      await tick(); m.redraw.sync();
      expect(root.textContent).toContain('offline');
      expect(sends).toEqual([{ type: 'bootstrap/ready' }]);
      need(root, 'button').click(); await tick(); m.redraw.sync();
      expect(sends.filter(message => message.type === 'dweb/base/start')).toEqual([
        { type: 'dweb/base/start' },
      ]);
    } finally { unmount(); }
  });

  for (const [info, expected] of [
    [{ running: true, rendezvous: 'up', linkedCount: 0 }, 'Looking for peers. No direct peer connections yet.'],
    [{ running: true, rendezvous: 'down', linkedCount: 1 }, 'Connected to 1 peer.'],
    [{ running: true, rendezvous: 'up', linkedCount: 3 }, 'Connected to 3 peers.'],
    [{ running: true, rendezvous: 'down', linkedCount: 0 }, 'The introduction service is unavailable'],
    [{ running: false, linkedCount: 0 }, 'Peer network is offline'],
    [{ running: true, rendezvous: 'up' }, 'Connection status unavailable'],
    [{ running: true, linkedCount: -1 }, 'Connection status unavailable'],
    [{ ok: false, running: true, linkedCount: 2 }, 'Connection status unavailable'],
  ]) {
    it(`reports observed peer connections: ${expected}`, async () => {
      /** @type {Msg[]} */ const sends = [];
      const { root, unmount } = mount(PeerNetworkStatus, {
        send: async message => {
          sends.push(message);
          return message.type === 'bootstrap/ready'
            ? { ok: true, featureLeases: { leases: { dweb: { status: 'active' } } } }
            : info;
        },
      });
      try {
        await tick(); m.redraw.sync();
        expect(need(root, '[role="status"]').textContent).toContain(expected);
        expect(sends).toEqual([{ type: 'bootstrap/ready' }, { type: 'dweb/distributed/info' }]);
      } finally { unmount(); }
    });
  }

  it('retains an unknown stop across persisted-off rendering and confirms an explicit stop retry', async () => {
    let completed = 0;
    let mutations = 0;
    let reads = 0;
    /** @type {(value:any)=>void} */ let release = () => {};
    const reading = new Promise(resolve => { release = resolve; });
    const attrs = {
      enabled: true,
      send: async (/** @type {Msg} */ message) => {
        if (message.type === 'settings/update') return { ok: ++mutations > 1 };
        if (message.type === 'state/get') { reads += 1; return reading; }
        return { ok: true };
      },
      onDone: () => { completed += 1; },
    };
    const { root, unmount } = mount(PeerNetworkStep, attrs);
    try {
      need(root, '.onboarding-actions button.secondary').click(); await tick(); m.redraw.sync();
      attrs.enabled = false; m.redraw.sync();
      expect(root.textContent).toContain('could not be confirmed');
      expect(need(root, '.onboarding-actions button.secondary', HTMLButtonElement).disabled).toBe(true);
      need(root, '.error + button').click();
      need(root, '.error + button').click();
      expect(reads).toBe(1);
      release({ ok: true, state: { settings: { dwebChoiceMade: true, dwebEnabled: false } } });
      await tick(); m.redraw.sync();
      expect(root.textContent).toContain('shutdown is unconfirmed');
      expect(completed).toBe(0);
      expect(need(root, '.onboarding-actions button').textContent).toBe('Retry stopping');
      need(root, '.onboarding-actions button').click(); await tick(); m.redraw.sync();
      expect(mutations).toBe(2);
      expect(completed).toBe(1);
      expect(root.querySelector('[role="alert"]')).toBe(null);
    } finally { release({ ok: false }); unmount(); }
  });

  it('uses the page variant only when asked for a page or in the browser shell', async () => {
    expect(networkChoiceIsPage({})).toBe(false);
    expect(networkChoiceIsPage({ page: true })).toBe(true);
    await inBrowserShell(async () => { expect(networkChoiceIsPage({})).toBe(true); });
  });

  it('draws the network choice page with the peer network copy and no built-in list', () => {
    const { root, unmount } = mount(PeerNetworkStep, { page: true, send: async () => ({ ok: true }) });
    try {
      expect(root.querySelector('.onboarding-network')).toBe(null);
      expect(need(root, '.first-visit h1').textContent).toBe('Find apps people share');
      expect(need(root, '.network-lead').textContent).toBe('Turn on the peer network to get apps directly from other people.');
      const terms = need(root, '.network-terms').textContent ?? '';
      expect(terms).toContain('Other people can see your IP address and get copies of apps you add from them.');
      expect(terms).toContain('Your private apps, files, chats and keys stay private.');
      expect(terms).toContain('You can turn the peer network off in Settings.');
      expect(terms).toContain('Letting peers trigger agent work is a separate choice.');
      const enable = need(root, '[data-network-choice="enable"]');
      const skip = need(root, '[data-network-choice="skip"]');
      expect(enable.textContent).toBe('Turn on the peer network');
      expect(enable.classList.contains('primary')).toBe(true);
      expect(skip.textContent).toBe('Continue without it');
      expect(skip.classList.contains('secondary')).toBe(true);
      expect((root.textContent ?? '').toLowerCase().includes('tour')).toBe(false);
      expect(root.querySelector('.first-visit-apps')).toBe(null);
    } finally { unmount(); }
  });

  for (const [choice, enabled] of /** @type {Array<[string, boolean]>} */ ([['enable', true], ['skip', false]])) {
    it(`the page reports the ${choice} choice and goes on only after the saved state confirms it`, async () => {
      /** @type {boolean[]} */ const network = [];
      /** @type {boolean[]} */ const chosen = [];
      let completed = 0;
      /** @type {(value:any)=>void} */ let release = () => {};
      const pending = new Promise((resolve) => { release = resolve; });
      const { root, unmount } = mount(PeerNetworkStep, {
        page: true,
        send: async (message) => message.type === 'settings/update' ? pending
          : { ok: true, state: { settings: { dwebChoiceMade: false, dwebEnabled: false } } },
        onNetworkChoice: (value) => { network.push(value); },
        onChosen: (value) => { chosen.push(value); },
        onDone: () => { completed += 1; },
      });
      try {
        const button = need(root, `[data-network-choice="${choice}"]`, HTMLButtonElement);
        const label = button.textContent;
        button.click(); await tick(); m.redraw.sync();
        expect(network).toEqual([]);
        expect(completed).toBe(0);
        // The pressed button keeps its name while the choice is saved.
        expect(button.disabled).toBe(true);
        expect(button.textContent).toBe(label);
        expect(need(root, '[role="status"]').textContent).toBe('Saving your choice…');
        release({ ok: true }); await tick(); m.redraw.sync();
        expect(network).toEqual([enabled]);
        expect(chosen).toEqual([enabled]);
        expect(completed).toBe(1);
      } finally { release({ ok: false }); unmount(); }
    });
  }

  it('reports no choice when the save is not confirmed, and shows the refresh path', async () => {
    /** @type {boolean[]} */ const network = [];
    let completed = 0;
    const { root, unmount } = mount(PeerNetworkStep, {
      page: true,
      send: async (message) => message.type === 'state/get'
        ? { ok: true, state: { settings: { dwebChoiceMade: false, dwebEnabled: false } } }
        : { ok: false },
      onNetworkChoice: (value) => { network.push(value); },
      onChosen: (value) => { network.push(value); },
      onDone: () => { completed += 1; },
    });
    try {
      need(root, '[data-network-choice="enable"]').click(); await tick(); m.redraw.sync();
      expect(need(root, '[role="alert"]').textContent)
        .toBe('Your choice could not be confirmed. Refresh status before choosing again.');
      expect(need(root, '.error + button').textContent).toBe('Refresh status');
      expect(network).toEqual([]);
      expect(completed).toBe(0);
      need(root, '.error + button').click(); await tick(); m.redraw.sync();
      expect(root.querySelector('[role="alert"]')).toBe(null);
      expect(need(root, '[data-network-choice="enable"]', HTMLButtonElement).disabled).toBe(false);
    } finally { unmount(); }
  });

  it('the narrow step reports a confirmed choice too', async () => {
    /** @type {boolean[]} */ const network = [];
    const { root, unmount } = mount(PeerNetworkStep, {
      send: async () => ({ ok: true }),
      onNetworkChoice: (value) => { network.push(value); },
    });
    try {
      expect(need(root, '.onboarding-network h2').textContent).toBe('Find apps people share');
      need(root, '[data-network-choice="enable"]').click(); await tick(); m.redraw.sync();
      expect(network).toEqual([true]);
    } finally { unmount(); }
  });

  it('an existing profile gets the page in the browser shell and the narrow step in the rail layout', async () => {
    const attrs = {
      state: freshProfileState({
        profile: { id: 'default', peerName: 'peerd', onboardingComplete: true },
        settings: { dwebChoiceMade: false },
      }),
      send: async () => ({ ok: true }),
    };
    const rail = mount(OnboardingGate, attrs);
    try {
      expect(!!rail.root.querySelector('.onboarding-view > .onboarding-card > .onboarding-network')).toBe(true);
      expect(rail.root.querySelector('.first-visit, .card')).toBe(null);
    } finally { rail.unmount(); }
    await inBrowserShell(async () => {
      const shell = mount(OnboardingGate, attrs);
      try {
        expect(!!shell.root.querySelector('.first-visit')).toBe(true);
        expect(shell.root.querySelector('.onboarding-view')).toBe(null);
      } finally { shell.unmount(); }
    });
  });

  if (DWEB_ENABLED) it('asks the provider first in the rail layout and the network choice first in the browser shell', async () => {
    const attrs = () => ({
      state: freshProfileState({ settings: { dwebChoiceMade: false } }),
      send: async (/** @type {Msg} */ message) => message.type === 'provider/status' ? { ok: true, providers: [] } : { ok: true },
    });
    const rail = mount(OnboardingView, attrs());
    try {
      await tick(); m.redraw.sync();
      expect(need(rail.root, '.onb-provider-heading').textContent).toBe('Choose a provider');
      expect(rail.root.querySelector('.first-visit, .onboarding-network')).toBe(null);
      await skipStep(rail.root);
      expect(!!rail.root.querySelector('.onboarding-card .onboarding-network')).toBe(true);
    } finally { rail.unmount(); }
    await inBrowserShell(async () => {
      const shell = mount(OnboardingView, attrs());
      try {
        await tick(); m.redraw.sync();
        expect(!!shell.root.querySelector('.first-visit')).toBe(true);
        expect(shell.root.querySelector('.onb-provider-heading')).toBe(null);
        expect(shell.root.querySelector('.first-visit-apps, .starter-review-dialog')).toBe(null);
        // The choice leads to the provider, and then to the name: no second network step.
        need(shell.root, '[data-network-choice="skip"]').click(); await tick(); m.redraw.sync();
        expect(shell.root.querySelector('.first-visit')).toBe(null);
        expect(need(shell.root, '.onb-provider-heading').textContent).toBe('Choose a provider');
        await skipStep(shell.root);
        expect(!!shell.root.querySelector('.peer-name-input')).toBe(true);
      } finally { shell.unmount(); }
    });
  });
});

describe('standalone BuiltInApps component', () => {
  /** @param {Array<Record<string, unknown>>} apps @param {Msg[]} sends */
  const sender = (apps, sends) => async (/** @type {Msg} */ message) => {
    sends.push(message);
    if (message.type === 'apps/list') return { ok: true, apps };
    if (message.type === 'starters/inspect') return { ok: true, summary: { kind: 'app' } };
    if (message.type === 'starters/add') return { ok: true, kind: 'app', id: `added-${message.key}` };
    return { ok: true };
  };
  /** @param {ParentNode} root */
  const rows = (root) => [...root.querySelectorAll('.first-visit-app')];

  it('lists each packaged app with "Open" or "Add to Library" by its starter key', async () => {
    /** @type {Msg[]} */ const sends = [];
    const [first, ...rest] = starterKeys;
    const { root, unmount } = mount(BuiltInApps, {
      send: sender([{ id: 'app-1', name: 'Mine', starterKey: first }, { id: 'app-2', name: 'Other' }], sends),
    });
    try {
      await tick(); m.redraw.sync();
      expect(need(root, '.first-visit-apps h2').textContent).toBe('Built-in apps');
      expect(rows(root).length).toBe(starterKeys.length);
      expect(rows(root).map((row) => row.querySelector('b')?.textContent))
        .toEqual(starterKeys.map((key) => packagedStarter(key)?.name));
      expect(rows(root).every((row) => !!row.querySelector('.app-mark'))).toBe(true);
      expect(rows(root)[0].querySelector('button')?.textContent).toBe('Open');
      for (const [index, key] of rest.entries()) {
        const button = rows(root)[index + 1].querySelector('button');
        expect(button?.textContent).toBe('Add to Library');
        expect(button?.getAttribute('aria-label')).toBe(`Add to Library: ${packagedStarter(key)?.name}`);
      }
      rows(root)[0].querySelector('button')?.click(); await tick(); m.redraw.sync();
      expect(sends.filter((message) => message.type === 'apps/open')).toEqual([{ type: 'apps/open', appId: 'app-1' }]);
    } finally { unmount(); }
  });

  it('adds through the review dialog with the key only, then shows "Open"', async () => {
    /** @type {Msg[]} */ const sends = [];
    const key = starterKeys[0];
    const { root, unmount } = mount(BuiltInApps, { send: sender([], sends) });
    try {
      await tick(); m.redraw.sync();
      expect(document.querySelector('dialog.starter-review-dialog')).toBe(null);
      rows(root)[0].querySelector('button')?.click(); m.redraw.sync();
      await tick(); m.redraw.sync();
      const dialog = need(document, 'dialog.starter-review-dialog');
      need(dialog, 'button.primary').click(); await tick(); m.redraw.sync();
      expect(sends.filter((message) => message.type.startsWith('starters/'))).toEqual([
        { type: 'starters/inspect', key }, { type: 'starters/add', key },
      ]);
      expect(sends.some((message) => message.type === 'import/apply' || message.type === 'import/inspect')).toBe(false);
      expect(document.querySelector('dialog.starter-review-dialog')).toBe(null);
      expect(rows(root)[0].querySelector('button')?.textContent).toBe('Open');
      expect(need(rows(root)[0], '.app-mark').textContent).toBe(Array.from(String(packagedStarter(key)?.name))[0]);
      rows(root)[0].querySelector('button')?.click(); await tick(); m.redraw.sync();
      expect(sends.filter((message) => message.type === 'apps/open')).toEqual([{ type: 'apps/open', appId: `added-${key}` }]);
      expect(sends.filter((message) => message.type === 'starters/add').length).toBe(1);
    } finally { unmount(); }
  });

  it('shows "Open" when the add returns a record that the list had without a starter key', async () => {
    const key = starterKeys[0];
    const { root, unmount } = mount(BuiltInApps, { send: sender([{ id: `added-${key}`, name: 'Mine' }], []) });
    try {
      await tick(); m.redraw.sync();
      expect(rows(root)[0].querySelector('button')?.textContent).toBe('Add to Library');
      rows(root)[0].querySelector('button')?.click(); m.redraw.sync();
      await tick(); m.redraw.sync();
      need(need(document, 'dialog.starter-review-dialog'), 'button.primary').click(); await tick(); m.redraw.sync();
      expect(rows(root)[0].querySelector('button')?.textContent).toBe('Open');
    } finally { unmount(); }
  });
});
