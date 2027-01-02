import { describe, expect, test } from 'bun:test';
import { STATES } from '../../scripts/cdp/states.mjs';

const CARD_CHECK_NAME = 'assistant voice offer and starter cards use plain copy and fit without clipping at 420x840';

const runAssistantCardQualityCheck = async (cardTexts: string[]) => {
  const state = STATES.find((entry: any) => entry.name === 'assistant-composer-visible-420x840');
  if (!state) throw new Error('assistant-composer-visible-420x840 state missing');

  const checks: Array<{ name: string; pass: boolean; detail?: string }> = [];
  let draftValue = '';
  let sentFailed = false;
  const fakeDocument = {
    querySelector(selector: string) {
      if (selector === '.onboarding-card') {
        return { textContent: 'Try voice input. Audio stays on this device when on-device speech is enabled.' };
      }
      if (selector === 'form.input-bar textarea') {
        return {
          get value() { return draftValue; },
          set value(next: string) { draftValue = next; },
          dispatchEvent() {},
          getBoundingClientRect() { return { top: 700, bottom: 780, left: 10, right: 410, width: 400, height: 80 }; },
        };
      }
      if (selector === 'form.input-bar button.send-btn') {
        return {
          disabled: false,
          click() { sentFailed = true; },
          getBoundingClientRect() { return { top: 740, bottom: 772, left: 370, right: 402, width: 32, height: 32 }; },
        };
      }
      if (selector.includes('.composer-readiness-note')) {
        return sentFailed ? { textContent: 'The message was not sent.' } : null;
      }
      return null;
    },
    querySelectorAll(selector: string) {
      if (selector === '.onboarding-card h3') return [{ textContent: 'Try voice input' }];
      if (selector === '.path-card') return cardTexts.map(() => ({}));
      if (selector === '.path-card-text') {
        return cardTexts.map((text) => ({ textContent: text, scrollHeight: 36, clientHeight: 36 }));
      }
      return [];
    },
  };

  const ctx = {
    page: {
      async send(method: string, params: any = {}) {
        if (method === 'Emulation.setDeviceMetricsOverride' || method === 'Page.reload') return {};
        if (method !== 'Runtime.evaluate') return {};
        const expr: string = params.expression ?? '';
        if (expr.includes('chrome.runtime.sendMessage')) {
          return { result: { value: { ok: true, state: { settings: { voiceOnboardingDismissed: true, voiceEnabled: false } } } } };
        }
        const value = new Function('document', 'innerWidth', 'innerHeight', 'localStorage', 'Event', `return (${expr});`)(
          fakeDocument,
          420,
          840,
          {},
          class FakeEvent {},
        );
        return { result: { value } };
      },
    },
  };

  const rec = {
    check(name: string, pass: boolean, detail?: string) {
      checks.push({ name, pass: !!pass, detail });
    },
    observe() {},
    shot: async () => {},
    visual: async () => {},
  };

  await state.run(ctx, rec);
  const cardCheck = checks.find((c) => c.name === CARD_CHECK_NAME);
  if (!cardCheck) throw new Error(`missing check: ${CARD_CHECK_NAME}`);
  return cardCheck;
};

describe('B50 assistant-composer-visible-420x840 starter card quality check', () => {
  test('rejects the old Pod prompt containing the word pipeline', async () => {
    const oldPodCheck = await runAssistantCardQualityCheck([
      'Summarize this page cleanly.',
      'Draft a clear reply to this thread.',
      'Compare the options in this table.',
      'Build a quick budget tracker app.',
      'Create a Pod and run files, scripts, and a pipeline.',
      'Turn these notes into a checklist.',
    ]);
    expect(oldPodCheck.pass).toBe(false);
    const parsed = JSON.parse(oldPodCheck.detail ?? '{}');
    expect(parsed.noBackticks).toBe(false);
  });

  test('accepts six plain unclipped starter prompts', async () => {
    const plainCheck = await runAssistantCardQualityCheck([
      'Summarize this page cleanly.',
      'Draft a clear reply to this thread.',
      'Compare the options in this table.',
      'Build a quick budget tracker app.',
      'Run scripts and files in a Linux workspace.',
      'Turn these notes into a checklist.',
    ]);
    expect(plainCheck.pass).toBe(true);
    const parsed = JSON.parse(plainCheck.detail ?? '{}');
    expect(parsed.noBackticks).toBe(true);
  });
});
