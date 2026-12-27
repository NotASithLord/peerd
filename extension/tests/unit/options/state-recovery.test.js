// @ts-check
import m from '/vendor/mithril/mithril.js';
import { describe, it, expect } from '../../framework.js';
import { OptionsApp } from '/options/components/options-app.js';
import { SkillsView } from '/sidepanel/components/skills-view.js';
import { CostsSection } from '/options/sections/costs.js';

const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 15));
  m.redraw.sync?.();
};

describe('Options startup recovery', () => {
  it('turns a lost initial worker request into an explicit Retry', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    let retries = 0;
    m.mount(root, {
      view: () => m(OptionsApp, {
        state: null,
        send: async () => ({ ok: false }),
        section: 'providers',
        stateLoadFailed: true,
        retryState: () => { retries += 1; },
      }),
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 0));
      m.redraw.sync?.();
      expect(root.textContent).toContain('Peerd is restarting');
      expect(root.textContent).toContain('Retry');
      const retry = /** @type {HTMLButtonElement|null} */ (root.querySelector('button'));
      if (!retry) throw new Error('retry button missing');
      retry.click();
      expect(retries).toBe(1);
      expect(root.textContent.includes('Loading…')).toBe(false);
    } finally {
      m.mount(root, null);
      root.remove();
    }
  });

  it('B23: bare Settings entry shows public navigation without a vault gate while locked or uninitialized, keeping the gate for explicit private routes', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      for (const initialized of [false, true]) {
        const state = /** @type {any} */ ({
          hydrated: true,
          vault: { initialized, locked: true, prfEnrolled: false, webauthnAvailable: false },
          settings: { dwebEnabled: false },
          capabilities: {},
        });
        m.mount(root, {
          view: () => m(OptionsApp, { state, send: async () => ({ ok: true }), section: '' }),
        });
        await settle();
        expect(root.querySelector('.options-nav') !== null).toBe(true);
        expect(root.querySelector('.vault-inline-section')).toBe(null);
        expect(root.querySelector('.options-public-landing') !== null).toBe(true);
        expect(root.querySelector('a[href="#!/transfer?target=file-import"]') !== null).toBe(true);
        // Copy check: public landing must not mix "Decentralized web" and "peer network" for the same link.
        const dwebLinkText = root.querySelector('.options-public-landing a[href="#!/dweb"]')?.textContent ?? '';
        if (dwebLinkText) {
          expect(dwebLinkText.toLowerCase().includes('peer network')).toBe(false);
          expect(dwebLinkText.toLowerCase().includes('decentralized web')).toBe(true);
        }

        // Explicit private destination still mounts the vault gate in place.
        m.mount(root, {
          view: () => m(OptionsApp, { state, send: async () => ({ ok: true }), section: 'providers' }),
        });
        await settle();
        expect(root.querySelector('.vault-inline-section') !== null).toBe(true);
        m.mount(root, null);
      }

      // Unlocked bare entry continues to land on Providers & models.
      const unlockedState = /** @type {any} */ ({
        hydrated: true,
        vault: { initialized: true, locked: false, prfEnrolled: false, webauthnAvailable: false },
        providers: { current: 'anthropic', hasKey: false, model: '' },
        settings: {},
        capabilities: {},
      });
      m.mount(root, {
        view: () => m(OptionsApp, {
          state: unlockedState,
          send: async (/** @type {any} */ msg) => (msg?.type === 'provider/status' ? { ok: true, providers: [] } : { ok: true, suggestions: [] }),
          section: '',
        }),
      });
      await settle();
      expect(root.querySelector('.options-page > h2')?.textContent).toBe('Providers & models');
      expect(root.querySelector('.options-public-landing')).toBe(null);
    } finally {
      m.mount(root, null);
      root.remove();
    }
  });

  it('B28: SkillsView shows a failed state with Retry on failed reply or rejection, and empty only on success', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      let attempt = 0;
      const send = async () => {
        attempt += 1;
        if (attempt === 1) return { ok: false, error: 'skills-unavailable' };
        if (attempt === 2) throw new Error('channel lost');
        if (attempt === 3) return { ok: true, skills: [{ id: 's1', name: 'helper', description: 'Helps', source: 'local', enabled: true, sizeBytes: 512 }] };
        return { ok: true, skills: [] };
      };
      m.mount(root, { view: () => m(SkillsView, { state: /** @type {any} */ ({}), send }) });
      await settle();
      // Failed reply must NOT masquerade as "No skills installed yet."
      expect(root.textContent?.includes('No skills installed yet.')).toBe(false);
      expect(root.querySelector('.skills-load-error') !== null).toBe(true);
      const retry1 = /** @type {HTMLButtonElement | null} */ (root.querySelector('.skills-load-error button'));
      expect(retry1?.textContent).toBe('Retry');

      // Retry hits rejection: still failed state with Retry, not empty.
      retry1?.click();
      await settle();
      expect(root.textContent?.includes('No skills installed yet.')).toBe(false);
      expect(root.querySelector('.skills-load-error') !== null).toBe(true);

      // Next retry succeeds with installed skill.
      /** @type {HTMLButtonElement | null} */ (root.querySelector('.skills-load-error button'))?.click();
      await settle();
      expect(root.querySelector('.skills-load-error')).toBe(null);
      expect(root.textContent).toContain('helper');

      // Fresh mount with genuine empty list shows empty state.
      m.mount(root, null);
      m.mount(root, { view: () => m(SkillsView, { state: /** @type {any} */ ({}), send }) });
      await settle();
      expect(root.querySelector('.skills-load-error')).toBe(null);
      expect(root.textContent).toContain('No skills installed yet.');
    } finally {
      m.mount(root, null);
      root.remove();
    }
  });

  it('B29: CostsSection leaves loading on failed reply, rejection, or missing totals, offers Retry, uses plain copy, and accepts real zero', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      let attempt = 0;
      const send = async (/** @type {any} */ msg) => {
        if (msg?.type !== 'cost/total') return { ok: true };
        attempt += 1;
        if (attempt === 1) return { ok: false, error: 'cost-total-failed' };
        if (attempt === 2) throw new Error('transport lost');
        if (attempt === 3) return { ok: true };
        return { ok: true, usd: 0, tokens: 0, chats: 0 };
      };
      const state = { settings: { spendLimitUsd: 0, pricingOverrides: {} } };
      m.mount(root, { view: () => m(CostsSection, { state, send }) });
      await settle();
      expect(root.textContent?.includes('Loading…')).toBe(false);
      expect(root.querySelector('.costs-usage-error') !== null).toBe(true);
      expect(root.textContent?.includes('BYOK')).toBe(false);
      const retry1 = /** @type {HTMLButtonElement | null} */ (root.querySelector('.costs-usage-error button'));
      expect(retry1?.textContent).toBe('Retry');

      // Retry hits rejection: still leaves loading and offers Retry.
      retry1?.click();
      await settle();
      expect(root.textContent?.includes('Loading…')).toBe(false);
      expect(root.querySelector('.costs-usage-error') !== null).toBe(true);

      // Missing totals on an ok reply MUST NOT turn into zero; show error + Retry.
      /** @type {HTMLButtonElement | null} */ (root.querySelector('.costs-usage-error button'))?.click();
      await settle();
      expect(root.querySelector('.costs-usage-error') !== null).toBe(true);
      expect(root.querySelector('.logs-usage-value')).toBe(null);

      // Retry succeeds with genuine zero usage using plain words (no "BYOK" or "tok").
      /** @type {HTMLButtonElement | null} */ (root.querySelector('.costs-usage-error button'))?.click();
      await settle();
      expect(root.querySelector('.costs-usage-error')).toBe(null);
      const usageText = root.querySelector('.logs-usage-value')?.textContent ?? '';
      expect(usageText).toContain('$0.00');
      expect(usageText).toContain('0 tokens');
      expect(/\btok\b/.test(usageText)).toBe(false);
    } finally {
      m.mount(root, null);
      root.remove();
    }
  });
});
