// @ts-check

import { describe, it, expect } from '../../framework.js';
import m from '/vendor/mithril/mithril.js';
import { App, NoticeBar } from '/sidepanel/components/app.js';
import { ChatView } from '/sidepanel/components/chat-view.js';
import { InputBar } from '/sidepanel/components/input-bar.js';
import { SkillsView } from '/sidepanel/components/skills-view.js';
import {
  makeReconciledUiSender, putUiEffectFailureNotice, settleUiEffect,
} from '/shared/ui-effects.js';

/** @param {(message:any)=>Promise<any>} runtimeSend @param {(send:any)=>any} [render] */
const mount = (runtimeSend, render = () => null) => {
  const root = document.createElement('div');
  document.body.append(root);
  /** @type {any[]} */
  let notices = [];
  /** @type {string[]} */
  const events = [];
  let calls = 0;
  const send = makeReconciledUiSender({
    send: async (message) => {
      calls += 1;
      events.push('send');
      return runtimeSend(message);
    },
    fold: () => { events.push('fold'); },
    reconcile: async () => { events.push('reconcile'); },
    afterReply: () => false,
    onEffectFailure: (_message, cause) => {
      events.push('notice');
      notices = putUiEffectFailureNotice(notices, cause);
      m.redraw.sync();
    },
  });
  m.mount(root, { view: () => [render(send), m(NoticeBar, { notices })] });
  m.redraw.sync();
  return {
    root, send, events, calls: () => calls,
    unmount: () => { m.mount(root, null); root.remove(); },
  };
};

const flush = async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  m.redraw.sync();
};

/** @param {string} selector @param {any} message @param {(send:any)=>any} render */
const expectSettledFailure = async (selector, message, render) => {
  /** @type {any[]} */
  const sent = [];
  const failure = Object.assign(new Error('lost effect receipt'), { outcomeKnown: false });
  const harness = mount(async (value) => {
    if (value?.type === 'models/options') return { ok: true, options: [] };
    sent.push(value);
    throw failure;
  }, render);
  try {
    await flush();
    harness.events.length = 0;
    /** @type {HTMLButtonElement} */ (harness.root.querySelector(selector)).click();
    await flush();
    expect(sent).toEqual([message]);
    expect(harness.events).toEqual(['send', 'reconcile', 'notice']);
    expect(harness.root.querySelectorAll('.notice').length).toBe(1);
    const dismiss = harness.root.querySelector('.notice button.icon.notice-dismiss');
    expect(dismiss?.getAttribute('aria-label')).toBe('Dismiss notice');
    expect(dismiss?.querySelector('svg use')?.getAttribute('href')).toBe('#ic-x');
  } finally { harness.unmount(); }
};

describe('sidepanel fire-and-forget effect failures', () => {
  it('shows a known settings refusal once', async () => {
    const harness = mount(async () => ({ ok: false, error: 'settings-refused' }));
    try {
      const effect = harness.send({
        type: 'settings/update', patch: { reasoningEffort: 'high' },
      });
      settleUiEffect(effect);
      await effect;
      expect(harness.calls()).toBe(1);
      expect(harness.root.querySelectorAll('.notice').length).toBe(1);
      expect(harness.root.textContent).toContain('could not apply that change');
      expect(harness.events).toEqual(['send', 'fold', 'notice']);
    } finally { harness.unmount(); }
  });

  it('reconciles a rejected lock before showing its unknown outcome', async () => {
    const failure = Object.assign(new Error('transport detail'), { outcomeKnown: false });
    const harness = mount(async () => { throw failure; });
    try {
      const effect = harness.send({ type: 'vault/lock' });
      settleUiEffect(effect);
      await effect.catch(() => {});
      expect(harness.calls()).toBe(1);
      expect(harness.root.querySelectorAll('.notice').length).toBe(1);
      expect(harness.root.textContent).toContain('could not confirm whether that change finished');
      expect(harness.root.textContent?.includes('transport detail')).toBe(false);
      expect(harness.events).toEqual(['send', 'reconcile', 'notice']);
    } finally { harness.unmount(); }
  });

  it('reconciles each failed skill mutation with one list read and one notice', async () => {
    for (const rejected of [true, false]) {
      const failure = Object.assign(new Error('transport detail'), { outcomeKnown: false });
      /** @type {string[]} */
      const messages = [];
      /** @type {any[]} */
      let notices = [];
      let reconciles = 0;
      const send = makeReconciledUiSender({
        send: async (message) => {
          messages.push(message.type);
          if (message.type === 'skills/list') return { ok: true, skills: [] };
          if (rejected) throw failure;
          return { ok: false, error: 'refused' };
        },
        fold: () => {},
        reconcile: async () => { reconciles += 1; },
        afterReply: () => false,
        onEffectFailure: (_message, cause) => {
          notices = putUiEffectFailureNotice(notices, cause);
        },
      });
      const vnode = /** @type {any} */ ({ attrs: { send }, state: {} });

      if (rejected) SkillsView.toggle(vnode, 'reader', false);
      else SkillsView.remove(vnode, 'reader');
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(messages).toEqual([
        rejected ? 'skills/setEnabled' : 'skills/remove', 'skills/list',
      ]);
      expect(reconciles).toBe(rejected ? 1 : 0);
      expect(notices.length).toBe(1);
    }
  });

  it('settles both rendered goal Stop surfaces once without replay', async () => {
    const state = /** @type {any} */ ({
      hydrated: true,
      vault: { initialized: true, locked: false },
      session: { sessionId: 'goal-stop', messages: [], permission: { mode: 'act' } },
      providers: { hasKey: false },
      settings: { voiceOnboardingDismissed: true, voiceEnabled: false },
      capabilities: {},
      goalRuns: {
        'goal-stop': { active: true, iteration: 2, maxIterations: 10, goal: 'finish' },
      },
    });
    /** @type {(send:any)=>any} */
    const render = (send) => m(ChatView, {
      state, send, voiceManager: null, uiActions: {},
    });
    for (const selector of ['.goal-toggle', '.goal-bar-stop']) {
      await expectSettledFailure(selector, { type: 'agent/stop' }, render);
    }
  });

  it('settles the composer Stop once without replay', async () => {
    const state = /** @type {any} */ ({
      streaming: true,
      session: { sessionId: 'composer-stop', provider: 'anthropic' },
      providers: { hasKey: false, current: 'anthropic' },
      composer: { provider: 'anthropic', model: '', canSend: false, reason: 'missing-key' },
      capabilities: {},
    });
    await expectSettledFailure('button.stop', { type: 'agent/stop' },
      (send) => m(InputBar, { state, send, voiceManager: null }));
  });

  it('settles the voice-onboarding dismissal once without replay', async () => {
    const state = /** @type {any} */ ({
      hydrated: true,
      vault: { initialized: true, locked: false },
      session: { sessionId: 'voice-dismiss', messages: [], permission: { mode: 'act' } },
      providers: { hasKey: true, current: 'anthropic' },
      composer: { provider: 'anthropic', model: 'claude', canSend: true, reason: null },
      settings: { voiceOnboardingDismissed: false, voiceEnabled: false },
      capabilities: { moonshineVoiceHost: { status: 'available' } },
      goalRuns: {},
    });
    await expectSettledFailure('.onboarding-card button.secondary', {
      type: 'settings/update', patch: { voiceOnboardingDismissed: true },
    }, (send) => m(ChatView, { state, send, voiceManager: null, uiActions: {} }));
  });

  it('B22: Close panel button passes the panel own windowId to sidepanel/close', async () => {
    /** @type {any[]} */ const sent = [];
    const state = /** @type {any} */ ({
      hydrated: true,
      vault: { initialized: true, locked: false },
      session: { sessionId: 'b22-close', messages: [], permission: { mode: 'act' } },
      providers: { hasKey: true, current: 'anthropic' },
      composer: { provider: 'anthropic', model: 'claude', canSend: true, reason: null },
      settings: {},
      capabilities: {},
      goalRuns: {},
      notices: [],
    });
    const harness = mount(async (msg) => {
      sent.push(msg);
      return { ok: true };
    }, (send) => m(App, {
      state, send, voiceManager: null, uiActions: {}, view: 'chat', optionsActive: false,
      panelWindowId: 17,
    }));
    try {
      await flush();
      const closeBtn = /** @type {HTMLButtonElement | null} */ (harness.root.querySelector('button[aria-label="Close panel"]'));
      expect(!!closeBtn).toBe(true);
      closeBtn?.click();
      await flush();
      expect(sent.some((msg) => msg?.type === 'sidepanel/close' && msg?.windowId === 17)).toBe(true);
    } finally {
      harness.unmount();
    }
  });

  it('B22: Close panel button does nothing and sends no unscoped close when windowId is unknown', async () => {
    /** @type {any[]} */ const sent = [];
    const state = /** @type {any} */ ({
      hydrated: true,
      vault: { initialized: true, locked: false },
      session: { sessionId: 'b22-unknown', messages: [], permission: { mode: 'act' } },
      providers: { hasKey: true, current: 'anthropic' },
      composer: { provider: 'anthropic', model: 'claude', canSend: true, reason: null },
      settings: {},
      capabilities: {},
      goalRuns: {},
      notices: [],
    });
    const harness = mount(async (msg) => {
      sent.push(msg);
      return { ok: true };
    }, (send) => m(App, {
      state, send, voiceManager: null, uiActions: {}, view: 'chat', optionsActive: false,
      panelWindowId: null,
    }));
    try {
      await flush();
      const closeBtn = /** @type {HTMLButtonElement | null} */ (harness.root.querySelector('button[aria-label="Close panel"]'));
      expect(!!closeBtn).toBe(true);
      closeBtn?.click();
      await flush();
      expect(sent.filter((msg) => msg?.type === 'sidepanel/close')).toEqual([]);
      expect(harness.root.querySelectorAll('.notice').length).toBe(0);
    } finally {
      harness.unmount();
    }
  });
});
