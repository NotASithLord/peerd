// The browser-shell screens (home/home.html?shell=browser) of Co-op 06: the
// gates, the New tab, the Library, Discover and the app page, in both themes,
// and the focus rules of those screens.
// why a file of its own: states.mjs holds the rail layout and the side panel.
// why this viewport: it matches the page area in the browser-shell design
// renders, so a capture and a render can be compared side by side.

import { readFileSync } from 'node:fs';
import { startGitSmartHttpFixture } from '../acceptance/git-smart-http-fixture.mjs';
import { clickVaultAction, installVirtualPasskey, storePasskeyProbe, unlockWithPasskey } from './passkey-signup-lane.mjs';
import {
  attach, evalIn, rpc, waitFor, openExtPage, openWidePage, PASSPHRASE, launchPeerd, unlockAndReady,
} from './e2e-harness.mjs';

const SHELL_METRICS = Object.freeze({ width: 1120, height: 800, deviceScaleFactor: 1, mobile: false });
const BASE_RENDER = process.env.PEERD_VISUAL_BASE_RENDER === '1';

/** @param {string} [hash] */
const homePath = (hash = '') => `home/home.html?shell=browser${hash ? `#${hash}` : ''}`;
const openShell = (ctx, hash, ready = '.home-shell--browser') =>
  openWidePage(ctx, homePath(hash), { metrics: SHELL_METRICS, ready });
const until = (page, expression, budgetMs = 10_000) =>
  waitFor(() => evalIn(page, expression).catch(() => false), { budgetMs, pollMs: 60 });
// why a synchronous redraw: tab-heavy headless runs can defer the scheduled
// redraw after a scripted click; commit it before the next read.
const redraw = (page) => evalIn(page,
  `import('/vendor/mithril/mithril.js').then(({ default: m }) => { m.redraw.sync(); return true; })`, true);
// A click the way a person makes it: focus goes to the control first.
const press = async (page, selector, label = null) => {
  const done = await evalIn(page, `(() => {
    const target = [...document.querySelectorAll(${JSON.stringify(selector)})]
      .find(node => ${JSON.stringify(label)} === null ||
        (node.matches('.start-tile') ? node.lastElementChild : node).textContent.trim() === ${JSON.stringify(label)});
    if (!(target instanceof HTMLElement) || target.matches(':disabled')) return false;
    target.focus();
    target.click();
    return true;
  })()`);
  if (!done) throw new Error(`missing control: ${selector} ${label ?? ''}`);
  await redraw(page);
};
const type = (page, selector, value) => evalIn(page, `(async () => {
  const input = document.querySelector(${JSON.stringify(selector)});
  if (!(input instanceof HTMLInputElement)) throw new Error('missing input: ' + ${JSON.stringify(selector)});
  input.focus();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
  input.dispatchEvent(new Event('input', { bubbles: true }));
  (await import('/vendor/mithril/mithril.js')).default.redraw.sync();
  return true;
})()`, true);
const KEYS = { Escape: { code: 'Escape', vk: 27 }, Enter: { code: 'Enter', vk: 13, text: '\r' } };
// why rawKeyDown for a key with no text: see pressKey in states.mjs.
const key = async (page, name) => {
  const spec = KEYS[name];
  await page.send('Input.dispatchKeyEvent', {
    type: spec.text ? 'keyDown' : 'rawKeyDown', key: name, code: spec.code, windowsVirtualKeyCode: spec.vk,
    ...(spec.text ? { text: spec.text, unmodifiedText: spec.text } : {}),
  });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code: spec.code, windowsVirtualKeyCode: spec.vk });
};
// What has focus, in words a check can show.
const focusOf = (page) => evalIn(page, `(() => {
  const el = document.activeElement;
  if (!el || el === document.body) return 'body';
  const name = el.getAttribute('aria-label') || el.textContent.trim().slice(0, 40);
  return el.tagName.toLowerCase() + (el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\\s+/).join('.') : '')
    + (name ? ' "' + name + '"' : '');
})()`);
const focusIs = (page, selector) => until(page, `!!document.activeElement?.matches(${JSON.stringify(selector)})`, 3_000);
// why: a peer notification can land between the two theme captures.
const quiet = (page) => evalIn(page, `import('/shared/peer-notifications.js')
  .then(({ peerNotifications }) => { peerNotifications.clear(); return true; })`, true);
const closePage = (page) => { try { page?.close(); } catch { /* the tab is gone */ } };

const setNetwork = async (ctx, enabled) => {
  const available = await evalIn(ctx.page, `(async () => (await import('/shared/channel-config.js')).DWEB_ENABLED)()`, true);
  if (!available) return false;
  const reply = await rpc(ctx.page, { type: 'settings/update', patch: { dwebEnabled: enabled } });
  if (reply?.ok !== true || reply.settings?.dwebEnabled !== enabled) {
    throw new Error(`network choice failed: ${JSON.stringify(reply)}`);
  }
  if (enabled) {
    const host = await openExtPage(ctx, 'home/home.html');
    try {
      const started = await rpc(host, { type: 'dweb/base/start' });
      if (started?.ok !== true || started.running !== true) throw new Error(`peer host did not start: ${JSON.stringify(started)}`);
    } finally { await host.close(); }
  }
  return true;
};

// A test app that goes through the real import. With `art` it declares an icon
// and a picture, drawn here, that the product checks and stores as for any app.
// why the Settings page: the background takes an import from no other page.
const addApp = async (ctx, { name, art = false, tags = [] }) => {
  const options = await openExtPage(ctx, 'options/options.html');
  try {
    const reply = await evalIn(options, `(async () => {
      const { buildAppExport } = await import('/peerd-engine/index.js');
      const png = async (width, height, paint) => {
        const canvas = new OffscreenCanvas(width, height);
        paint(canvas.getContext('2d'), width, height);
        return new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer());
      };
      const files = { 'index.html': '<!doctype html><title>' + ${JSON.stringify(name)} + '</title><main>Hello</main>' };
      if (${JSON.stringify(art)}) {
        files['peerd.json'] = JSON.stringify({
          schema: 1, kind: 'app', entry: 'index.html', agent: { kind: 'bound-app', profile: 'developer', surface: 'code' },
          capabilities: [], icon: 'icon.png', preview: 'preview.png',
        });
        files['icon.png'] = await png(64, 64, (c, w, h) => {
          c.fillStyle = '#1f2a44'; c.fillRect(0, 0, w, h);
          c.fillStyle = '#9fb4ff'; c.fillRect(14, 30, 10, 20); c.fillRect(28, 20, 10, 30); c.fillRect(42, 12, 10, 38);
        });
        files['preview.png'] = await png(320, 180, (c, w, h) => {
          c.fillStyle = '#1f2a44'; c.fillRect(0, 0, w, h);
          c.fillStyle = '#9fb4ff';
          for (const [index, tall] of [60, 96, 78, 124, 104, 136].entries()) c.fillRect(46 + index * 40, h - 22 - tall, 26, tall);
        });
      }
      const envelope = await buildAppExport({
        record: { name: ${JSON.stringify(name)}, entryFile: 'index.html', tags: ${JSON.stringify(tags)} }, files,
      });
      return chrome.runtime.sendMessage({ type: 'import/apply', envelope });
    })()`, true);
    if (reply?.ok !== true || typeof reply.id !== 'string') throw new Error(`test app import failed: ${JSON.stringify(reply)}`);
    return reply.id;
  } finally {
    await options.send('Page.navigate', { url: 'about:blank' });
    await until(options, `location.href === 'about:blank'`, 5_000);
    closePage(options);
  }
};
const catalog = async (ctx) => {
  const result = await rpc(ctx.page, { type: 'apps/list' });
  if (!result?.ok || !Array.isArray(result.apps)) throw new Error('Library read failed');
  return result.apps;
};
const libraryIds = async ctx => (await catalog(ctx)).map(app => app.id);
const imagesReady = selector => `!!document.querySelector(${JSON.stringify(selector)})
  && [...document.images].every(img => img.complete && img.naturalWidth > 0)`;
const targets = async ctx => (await fetch(`http://127.0.0.1:${ctx.port}/json/list`)).json();
const checkApp = async (ctx, home, appId, expression, offline) => {
  const url = `chrome-extension://${ctx.sw.id}/engine-tabs/app-tab/index.html#${encodeURIComponent(appId)}?owner=`;
  const tab = await waitFor(async () => (await targets(ctx)).find(t => t.type === 'page' && t.url.startsWith(url)));
  if (!tab) throw new Error(`App tab missing for ${appId}`);
  const host = await attach(tab.webSocketDebuggerUrl);
  let frame;
  try {
    const src = await until(host, `document.querySelector('#boot.is-hidden:not(.is-failed)') && document.querySelector('#app-frame')?.src`, 20_000);
    if (!src) throw new Error(`App failed to boot: ${appId}`);
    const child = await waitFor(async () => (await targets(ctx)).find(t =>
      t.type === 'iframe' && t.parentId === tab.id && t.url === src));
    if (!child) throw new Error(`No sandbox for ${appId}`);
    frame = await attach(child.webSocketDebuggerUrl);
    // why: Blink's navigator.onLine override is process-global and cleared when
    // any RenderFrame or DevTools session in the extension process reloads or
    // closes, while CDP Network.emulateNetworkConditions stays active in the
    // browser process. The sandboxed iframe is its own OOPIF process.
    if (offline && (!offline.has(tab.id) || !offline.has(child.id)
      || !await evalIn(frame, '!navigator.onLine'))) {
      throw new Error('App and sandbox did not start offline');
    }
    return !!await until(frame, `globalThis.origin === 'null' && (${expression})`);
  } finally {
    frame?.close();
    host.close();
    await fetch(`http://127.0.0.1:${ctx.port}/json/close/${tab.id}`);
    await home.send('Page.bringToFront');
  }
};
const focusTimerResult = `(() => {
  const main = document.querySelector('main');
  const clock = document.querySelector('#clock');
  const more = document.querySelector('#more');
  if (!main || main.hidden || !clock || !more) return false;
  if (clock.textContent?.trim() === '25:00') more.click();
  return clock.textContent?.trim() === '26:00' && document.querySelector('#toggle')?.textContent?.trim() === 'Start';
})()`;
const expenseSplitterResult = `(() => {
  const trip = document.querySelector('#trip');
  const alertText = document.querySelector('#status')?.textContent?.trim() ?? '';
  const title = document.querySelector('#title')?.textContent?.trim() ?? '';
  return !!trip && !trip.hidden && !alertText && title.length > 0;
})()`;

// ---- the gates (pre-unlock) -------------------------------------------------
// The setup steps render the real components in the real Home page and style
// sheets, with replies that write nothing, as the rail states in states.mjs do.
const mountGate = (page, body) => evalIn(page, `(async () => {
  const m = (await import('/vendor/mithril/mithril.js')).default;
  window.__gateSends = [];
  const send = async (message) => {
    window.__gateSends.push(message.type);
    return message.type === 'provider/status' ? { ok: true, providers: [] } : { ok: false };
  };
  ${body}
})()`, true);
const gateBox = (page) => evalIn(page, `(() => {
  const card = document.querySelector('.gate-card, .options-gate .onboarding-card');
  const rect = card?.getBoundingClientRect();
  return rect ? { left: rect.left, top: rect.top, width: rect.width, vw: innerWidth, vh: innerHeight } : null;
})()`);
const centered = (box) => !!box && box.width <= 440 && Math.abs(box.left + box.width / 2 - box.vw / 2) <= 1 && box.top < box.vh / 2;
const shellIsSet = `document.documentElement.dataset.shell === 'browser' && document.documentElement.dataset.ui === 'coop'`;

const firstRun = securityKey => ({
  name: securityKey ? 'home-browser-first-run-security-key' : 'home-browser-first-run-passphrase',
  kind: 'functional', phase: 'pre-unlock',
  async run(ctx, rec) {
    const fresh = await launchPeerd({
      extensionDir: ctx.extensionDir, panelPath: homePath('start'), enforceWebSecurity: true,
      beforePanelNavigate: securityKey ? page => installVirtualPasskey(page, { securityKeyOnly: true }) : undefined,
    });
    const { page } = fresh;
    const need = async (selector, budgetMs) => {
      if (!await until(page, `!!document.querySelector(${JSON.stringify(selector)})`, budgetMs)) {
        throw new Error(`Setup did not show ${selector}`);
      }
    };
    try {
      await page.send('Emulation.setDeviceMetricsOverride', SHELL_METRICS);
      await need('.start-page');
      rec.check('New tab opens immediately in the browser shell without a passcode gate', await evalIn(page, `${shellIsSet} && location.hash === '#start' && !document.querySelector('.gate-card')`));
      // Open an agent-only Home view (non-browser-shell) to run first-run vault setup.
      await page.send('Page.navigate', { url: `chrome-extension://${fresh.sw.id}/home/home.html#actors` });
      await need('.gate-card button:enabled');
      if (securityKey) await clickVaultAction(page, 'security key');
      else {
        if (!await evalIn(page, `!!document.querySelector('#pass2')`)) await press(page, '.gate-card .linklike', 'Use a passphrase instead');
        await type(page, '#pass', PASSPHRASE);
        await type(page, '#pass2', PASSPHRASE);
        await press(page, '.gate-card button[type=submit]', 'Create vault');
      }
      await until(page, `!document.querySelector('.gate-card')`, 120_000);
      await page.send('Page.navigate', { url: `chrome-extension://${fresh.sw.id}/${homePath('setup')}` });
      await need('[data-network-choice="skip"]:enabled', 15_000);
      await press(page, '[data-network-choice="skip"]', 'Continue without it');
      await need('.onboarding-card .onboarding-skip:not([data-network-choice])');
      await press(page, '.onboarding-skip', 'I’ll do this later');
      await need('.peer-name-input');
      await type(page, '.peer-name-input', 'Willow');
      await press(page, '.onboarding-card button.primary', 'Continue');
      await need('#onb-call');
      await press(page, '.onboarding-skip', 'Skip');
      await need('#onb-notes');
      await press(page, '.onboarding-skip', 'Skip');
      await page.send('Page.navigate', { url: `chrome-extension://${fresh.sw.id}/${homePath('start')}` });
      await need('.start-page');
      await reload(page, `!!document.querySelector('.home-shell--browser .start-page') && location.hash === '#start'`);
      const state = (await rpc(page, { type: 'state/get' })).state;
      rec.check('the saved name and network choice survive a reload', state.profile.onboardingComplete === true
        && state.profile.peerName === 'Willow' && state.settings.dwebChoiceMade === true && state.settings.dwebEnabled === false);
      rec.check('the vault uses the selected factor', state.vault.initialized && !state.vault.locked
        && !!state.vault.prfEnrolled === securityKey);
      if (securityKey) await storePasskeyProbe(page);
      const lock = await rpc(page, { type: 'vault/lock' });
      const lockedState = (await rpc(page, { type: 'state/get' })).state;
      rec.check('lock keeps the New tab open without blanking', lock?.ok && lockedState.vault.locked
        && await evalIn(page, `!!document.querySelector('.start-page') && !document.querySelector('.gate-card')`));
      // Unlock via an agent-only Home view using the configured factor.
      await page.send('Page.navigate', { url: `chrome-extension://${fresh.sw.id}/home/home.html#actors` });
      await need('.gate-card button:enabled');
      if (securityKey) rec.check('the same security key decrypts the stored secret', await unlockWithPasskey(page));
      else {
        await type(page, '#pass', PASSPHRASE);
        await press(page, '.gate-card button[type=submit]', 'Unlock');
      }
      await until(page, `!document.querySelector('.gate-card')`, 120_000);
      await page.send('Page.navigate', { url: `chrome-extension://${fresh.sw.id}/${homePath('start')}` });
      await need('.start-page', 15_000);
      rec.check('unlock returns cleanly to the New tab', await evalIn(page, `location.hash === '#start' && !document.querySelector('.options-gate')`));
    } finally { await fresh.close(); }
  },
});

const GATE_STATES = [
  firstRun(false), firstRun(true),
  {
    name: 'public-pages-through-setup',
    kind: 'functional', phase: 'pre-unlock',
    async run(ctx, rec) {
      const fresh = await launchPeerd({
        extensionDir: ctx.extensionDir, panelPath: homePath('start'), enforceWebSecurity: true,
      });
      const { page } = fresh;
      const need = async (targetPage, selector, budgetMs = 15_000) => {
        if (!await until(targetPage, `!!document.querySelector(${JSON.stringify(selector)})`, budgetMs)) {
          throw new Error(`Expected ${selector}`);
        }
      };
      let managePage = null;
      try {
        await page.send('Emulation.setDeviceMetricsOverride', SHELL_METRICS);
        await need(page, '.start-page');
        // Import a real app before vault creation / network choice.
        const appId = await addApp(fresh, { name: 'Pre-vault note' });
        rec.check('app imported before vault creation', typeof appId === 'string' && appId.length > 0, String(appId));

        // Decline the peer network on Discover BEFORE vault creation.
        const preDisc = await openShell(fresh, 'discover', '.home-shell--browser');
        try {
          await need(preDisc, '[data-network-choice="skip"]:enabled', 10_000);
          await press(preDisc, '[data-network-choice="skip"]', 'Continue without it');
          await until(preDisc, `!!document.querySelector('.start-page')`, 10_000);
        } finally { closePage(preDisc); }

        // Create the vault on an agent-only Home entry tab (vault unlocks while profile setup is still pending).
        await page.send('Page.navigate', { url: `chrome-extension://${fresh.sw.id}/home/home.html#actors` });
        await need(page, '.gate-card button:enabled');
        if (!await evalIn(page, `!!document.querySelector('#pass2')`)) await press(page, '.gate-card .linklike', 'Use a passphrase instead');
        await type(page, '#pass', PASSPHRASE);
        await type(page, '#pass2', PASSPHRASE);
        await press(page, '.gate-card button[type=submit]', 'Create vault');
        await until(page, `!document.querySelector('.gate-card')`, 120_000);

        // Open explicit public pages while setup is still pending: none may be replaced by .options-gate.
        const libPage = await openShell(fresh, 'library', '.home-shell--browser, .options-gate');
        try {
          const libOk = await until(libPage, `!document.querySelector('.options-gate') && document.body.textContent.includes('Pre-vault note')`, 5_000);
          rec.check('Library stays visible while setup is pending', libOk);
        } finally { closePage(libPage); }

        // Discover with a declined network choice before vault creation must render ONLY the network choice,
        // never the full setup wizard or provider setup.
        const discPage = await openShell(fresh, 'discover', '.home-shell--browser, .options-gate');
        try {
          const discOk = await until(discPage,
            `!document.querySelector('.options-gate') && !document.querySelector('.onboarding-view, .onboarding-card') && !!document.querySelector('.first-visit [data-network-choice="enable"]') && !!document.querySelector('.first-visit [data-network-choice="skip"]')`,
            5_000);
          rec.check('Discover with declined network renders only the network choice while setup is pending', discOk);
        } finally { closePage(discPage); }

        // Keep Start open with its visible Finish setup control, and keep #library/manage/<appId> open in a second tab.
        const startPage = await openShell(fresh, 'start', '.home-shell--browser, .options-gate');
        try {
          const startOk = await until(startPage,
            `!!document.querySelector('.start-page') && !document.querySelector('.options-gate') && !!document.querySelector('[data-home-action="finish-setup"]')`,
            5_000);
          rec.check('Start stays visible with Finish setup control while setup is pending', startOk);

          const manageHash = `library/manage/${encodeURIComponent(appId)}`;
          managePage = await openShell(fresh, manageHash, '.home-shell--browser, .options-gate');
          const manageBefore = await until(managePage,
            `!document.querySelector('.options-gate') && !!document.querySelector('dialog.library-manage[open]') && document.querySelector('dialog.library-manage')?.textContent.includes('Pre-vault note')`,
            8_000);
          rec.check('Manage route stays open with its app before setup finishes', manageBefore);

          // Reach setup via the visible Finish setup button on Start (not a direct #setup URL).
          await startPage.send('Page.bringToFront');
          await press(startPage, '[data-home-action="finish-setup"]', 'Finish setup');
          await need(startPage, '.options-gate .onboarding-card .onboarding-skip:not([data-network-choice])', 15_000);
          await press(startPage, '.onboarding-skip', 'I’ll do this later');
          await need(startPage, '.peer-name-input');
          await press(startPage, '.onboarding-card button.primary', 'Continue');
          await need(startPage, '#onb-call');
          await press(startPage, '.onboarding-skip', 'Skip');
          await need(startPage, '#onb-notes');
          await press(startPage, '.onboarding-skip', 'Skip');
          await need(startPage, '.start-page', 15_000);
          const setupDone = await until(startPage, `!document.querySelector('.options-gate') && !document.querySelector('[data-home-action="finish-setup"]')`, 5_000);
          rec.check('Finish setup button completes setup and returns to Start', setupDone);

          // Verify the Manage tab kept its open Manage dialog and app after setup ended.
          await managePage.send('Page.bringToFront');
          const manageAfter = await until(managePage,
            `!document.querySelector('.options-gate') && !!document.querySelector('dialog.library-manage[open]') && document.querySelector('dialog.library-manage')?.textContent.includes('Pre-vault note')`,
            5_000);
          rec.check('Manage route keeps its app after setup finishes', manageAfter);
        } finally { closePage(startPage); }
      } finally {
        if (managePage) closePage(managePage);
        await fresh.close();
      }
    },
  },
  {
    name: 'home-browser-first-run-gate', kind: 'functional', visual: true, phase: 'pre-unlock', responder: null,
    async run(ctx, rec) {
      const page = await openShell(ctx, '', '.home-shell');
      try {
        await mountGate(page, `
          const { VaultGate } = await import('/sidepanel/components/vault-gate.js');
          const reply = await chrome.runtime.sendMessage({ type: 'state/get' });
          const state = reply?.state ?? { hydrated: true, vault: { initialized: false, locked: true, unlockedAt: 0, prfEnrolled: false, hasRecovery: false } };
          m.mount(document.getElementById('app'), { view: () => m('.options-gate', m(VaultGate, { state, send: (msg) => chrome.runtime.sendMessage(msg) })) });`);
        // why wait for the label: the passkey probe can change it after the first paint.
        const label = await until(page, `(() => {
          const button = document.querySelector('.gate-card button:not(.secondary):not(.linklike)');
          const text = button && !button.disabled ? button.textContent : '';
          return text && !/^Preparing|^Create vault with passkey$/.test(text) ? text : null;
        })()`, 15_000);
        rec.check('the browser shell first-run vault gate renders cleanly', !!label && await evalIn(page, shellIsSet), String(label));
        const box = await gateBox(page);
        rec.check('the gate is one centered column', centered(box), JSON.stringify(box));
        rec.check('the browser shell gate has no code stream', await evalIn(page,
          `!document.querySelector('.code-stream') || getComputedStyle(document.querySelector('.code-stream')).display === 'none'`));
        await rec.visualPage('home-browser-first-run-gate', page);
      } finally { closePage(page); }
    },
  },
  {
    name: 'home-browser-sharing-choice', kind: 'visual', phase: 'pre-unlock', responder: null,
    async run(ctx, rec) {
      const page = await openShell(ctx, '', '.home-shell');
      try {
        const dweb = await evalIn(page, `import('/shared/channel-config.js').then(config => config.DWEB_ENABLED)`, true);
        if (!dweb) { rec.observe('network choice page', { present: false, reason: 'this build has no peer network' }); return; }
        await mountGate(page, `
          const { OnboardingGate } = await import('/sidepanel/components/onboarding-view.js');
          const state = {
            vault: { initialized: true, locked: false },
            profile: { onboardingComplete: false, peerName: 'Peerd' },
            settings: { dwebChoiceMade: false, dwebEnabled: false },
          };
          m.mount(document.getElementById('app'), { view: () =>
            m('.options-gate', m(OnboardingGate, { state, send, reconcileState: async () => {} })) });`);
        const shown = await until(page, `(() => {
          const heading = document.querySelector('.options-gate h1, .options-gate h2');
          const buttons = [...document.querySelectorAll('.options-gate button')].map(button => button.textContent.trim());
          return heading && buttons.length >= 2 ? { heading: heading.textContent.trim(), buttons, text: document.querySelector('.options-gate').innerText } : null;
        })()`);
        rec.check('setup in the browser shell starts with the network choice page', !!shown
          && /peer network/i.test(shown.text), JSON.stringify(shown));
        rec.check('setup offers only the network choice', !!shown && shown.buttons.length === 2
          && !/Built-in apps|Tables and charts|Desaturator|Chat rooms/.test(shown.text), shown?.text);
        rec.check('the page writes nothing before a choice', await evalIn(page,
          `window.__gateSends.every(type => !/update|install|add|apply|enable|start/.test(type))`),
        JSON.stringify(await evalIn(page, 'window.__gateSends')));
        rec.check('the page fits the tab', await evalIn(page, `document.documentElement.scrollWidth <= innerWidth`));
        await rec.visualPage('home-browser-sharing-choice', page);
      } finally { closePage(page); }
    },
  },
  {
    name: 'home-browser-onboarding-step', kind: 'visual', phase: 'pre-unlock', responder: null,
    async run(ctx, rec) {
      const page = await openShell(ctx, '', '.home-shell');
      try {
        await mountGate(page, `
          const { OnboardingGate } = await import('/sidepanel/components/onboarding-view.js');
          const state = {
            vault: { initialized: true, locked: false },
            profile: { onboardingComplete: false, peerName: 'Peerd' },
            settings: { dwebChoiceMade: true },
          };
          m.mount(document.getElementById('app'), { view: () =>
            m('.options-gate', m(OnboardingGate, { state, send, reconcileState: async () => {} })) });`);
        await until(page, `!!document.querySelector('.onboarding-skip')`, 5_000);
        await press(page, '.onboarding-skip');
        await until(page, `!!document.querySelector('.peer-name-input')`, 5_000);
        await press(page, '.onboarding-actions button:not(.onboarding-skip)');
        const step = await until(page, `(() => {
          const card = document.querySelector('.options-gate .onboarding-card');
          return document.querySelector('#onb-call') && card ? {
            question: document.querySelector('.onb-ask')?.textContent, sends: window.__gateSends,
            focused: document.activeElement?.id,
          } : null;
        })()`, 5_000);
        rec.check('the first question step renders in the browser shell and writes nothing',
          step?.question === 'What should I call you?' && step.sends.every((type) => type === 'provider/status'), JSON.stringify(step));
        rec.check('the question field has focus', step?.focused === 'onb-call', JSON.stringify(step));
        rec.check('the step is one centered column', centered(await gateBox(page)), JSON.stringify(await gateBox(page)));
        await rec.visualPage('home-browser-onboarding-step', page);
      } finally { closePage(page); }
    },
  },
  {
    name: 'home-browser-locked-gate', kind: 'visual', phase: 'pre-unlock', responder: null,
    async run(ctx, rec) {
      const page = await openShell(ctx, '', '.home-shell');
      try {
        await mountGate(page, `
          const { VaultGate } = await import('/sidepanel/components/vault-gate.js');
          const state = { hydrated: true, vault: { initialized: true, locked: true, unlockedAt: 0,
            prfEnrolled: false, hasRecovery: false, lockReason: 'idle' } };
          m.mount(document.getElementById('app'), { view: () => m('.options-gate', m(VaultGate, { state, send })) });`);
        const box = await gateBox(page);
        rec.check('the locked gate is one centered column', centered(box), JSON.stringify(box));
        await rec.visualPage('home-browser-locked-gate', page);
      } finally { closePage(page); }
    },
  },
];


// ---- the New tab and the Library (real Home, real Library) ------------------
// why a private profile: "no apps" is true only in a profile no other state used.
const BASELINE_FIXTURES = ['focus-timer.peerd', 'expense-splitter.peerd'];
const importBaselineFixture = async (ctx, fileName) => {
  const envelope = JSON.parse(readFileSync(new URL(`../../tests/fixtures/baseline-apps/${fileName}`, import.meta.url), 'utf8'));
  const options = await openExtPage(ctx, 'options/options.html');
  try {
    const reply = await rpc(options, { type: 'import/apply', envelope });
    if (reply?.ok !== true || typeof reply.id !== 'string') throw new Error(`baseline fixture import failed (${fileName}): ${JSON.stringify(reply)}`);
    return reply.id;
  } finally {
    await options.send('Page.navigate', { url: 'about:blank' }).catch(() => {});
    await until(options, `location.href === 'about:blank'`, 5_000).catch(() => {});
    closePage(options);
  }
};
const reload = async (page, ready) => {
  const origin = await evalIn(page, 'performance.timeOrigin');
  await page.send('Page.reload');
  if (await until(page, `performance.timeOrigin !== ${origin} && (${ready})`, 15_000)) return;
  throw new Error(`the page did not show ${ready} after a reload: ${await evalIn(page, `document.querySelector('#app').innerText.slice(0, 400)`).catch(() => '')}`);
};
const tileNames = `[...document.querySelectorAll('.start-tile')].map(tile => tile.lastElementChild.textContent.trim())`;

const APP_STATES = [
  {
    name: 'app-tab-offline', kind: 'functional', phase: 'post-unlock', isolatedWebSecurity: true,
    async run(ctx, rec) {
      await setNetwork(ctx, false);
      const home = await openShell(ctx, 'library');
      const version = await (await fetch(`http://127.0.0.1:${ctx.port}/json/version`)).json();
      const browser = await attach(version.webSocketDebuggerUrl);
      const OFFLINE_PROBE = 'https://offline-probe.invalid/';
      const external = [], errors = [];
      const offline = new Set();
      const offlineSessions = new Map();
      const watch = (method, params) => {
        const url = method === 'Network.requestWillBeSent' ? params.request.url
          : method === 'Network.webSocketCreated' ? params.url : '';
        if (url !== OFFLINE_PROBE && /^(https?|wss?):/.test(url)) external.push(url);
      };
      const disconnect = async (connection, session) => {
        await connection.send('Network.enable', {}, session);
        await connection.send('Network.emulateNetworkConditions', {
          offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0,
        }, session);
      };
      const probeOffline = async (page) => {
        let probeId = null;
        let disconnected = false;
        const listener = (method, params) => {
          if (method === 'Network.requestWillBeSent' && params.request?.url === OFFLINE_PROBE) {
            probeId = params.requestId;
          } else if (method === 'Network.loadingFailed' && params.requestId === probeId) {
            disconnected = params.errorText === 'net::ERR_INTERNET_DISCONNECTED';
          }
        };
        page.on(listener);
        try {
          const rejected = await evalIn(page, `fetch(${JSON.stringify(OFFLINE_PROBE)}).then(() => false, () => true)`, true);
          return rejected && !!await waitFor(() => disconnected, { budgetMs: 2_000, pollMs: 20 });
        } finally {
          page.off(listener);
        }
      };
      const auto = type => ({ autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type }] });
      try {
        const focusId = await importBaselineFixture(ctx, 'focus-timer.peerd');
        const splitterId = await importBaselineFixture(ctx, 'expense-splitter.peerd');
        home.on(watch);
        await disconnect(home);
        await reload(home, `document.querySelectorAll('.library-card').length === 2`);
        const state = (await rpc(home, { type: 'state/get' })).state;
        // why: Page.reload swaps the RenderFrame under RenderDocument, clearing
        // Blink's process-global navigator.onLine override while CDP's browser-
        // side offline emulation remains active. Probe the live network stack.
        rec.check('the Library loads offline with the peer network off',
          state.settings.dwebEnabled === false && await probeOffline(home));
        // why: Both the tab and its separate sandbox must start offline before they run code.
        browser.on(watch);
        browser.on(async (method, params) => {
          if (method === 'Target.detachedFromTarget') {
            const targetId = offlineSessions.get(params.sessionId);
            if (targetId) { offlineSessions.delete(params.sessionId); offline.delete(targetId); }
            return;
          }
          if (method !== 'Target.attachedToTarget' || !params.waitingForDebugger) return;
          const { sessionId, targetInfo } = params;
          try {
            await disconnect(browser, sessionId);
            if (targetInfo.type === 'page') await browser.send('Target.setAutoAttach', auto('iframe'), sessionId);
            offlineSessions.set(sessionId, targetInfo.targetId);
            offline.add(targetInfo.targetId);
          } catch (error) { errors.push(String(error)); }
          finally {
            await browser.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(error => errors.push(String(error)));
          }
        });
        await browser.send('Target.setAutoAttach', auto('page'));
        for (const [id, result] of [[focusId, focusTimerResult], [splitterId, expenseSplitterResult]]) {
          await press(home, `.library-card[data-app-id="${id}"] .library-open:enabled`);
          rec.check(id === focusId ? 'Focus timer runs offline with its WebAssembly core' : 'Expense splitter runs offline with its WebAssembly core',
            await checkApp(ctx, home, id, result, offline));
        }
        rec.check('Home and both apps issued no external requests', !errors.length && !external.length,
          JSON.stringify({ errors, external }));
      } finally {
        browser.close();
        await home.close();
      }
    },
  },
  {
    name: 'home-library-git-import', kind: 'functional', phase: 'post-unlock',
    async run(ctx, rec) {
      const app = {
        message: 'Add the local calculator',
        html: '<!doctype html><title>Calculator</title><output></output><script>document.querySelector("output").value = 6 * 7;</script>',
        manifest: { schema: 1, kind: 'app', entry: 'index.html', capabilities: [],
          agent: { kind: 'bound-app', profile: 'developer', surface: 'code' } },
      };
      const fixture = await startGitSmartHttpFixture({ app });
      let child;
      try {
        const { oid } = await fixture.verifyBranch('main', {
          'index.html': app.html, 'peerd.json': JSON.stringify(app.manifest),
        });
        child = await launchPeerd({ extensionDir: ctx.extensionDir, proxyServer: fixture.proxyServer, enforceWebSecurity: true });
        await unlockAndReady(child.page);
        await setNetwork(child, false);
        const options = await openWidePage(child, 'options/options.html');
        const { host, token } = fixture.credential();
        const saved = await rpc(options, { type: 'git-cred/set', host, token });
        await options.close();
        if (!saved?.ok) throw new Error('Could not save the temporary Git credential');
        const home = await openShell(child, 'library', '.library-empty');
        await press(home, '.library-more');
        await press(home, '.library-menu-item', 'Import from Git');
        await type(home, '.library-git-import input[type=url]', fixture.remote);
        await type(home, 'input[aria-label="Name for the imported app"]', 'Calculator');
        await press(home, '.library-git-import button.primary', 'Import');
        const imported = await waitFor(async () => (await catalog(child)).find(row =>
          row.name === 'Calculator' && row.fileKinds?.['index.html'] && row.fileKinds?.['peerd.json']), { budgetMs: 45_000 });
        if (!imported) throw new Error('The Library did not import the Git files');
        const requests = fixture.snapshot().requests;
        rec.check('the imported app came from the authenticated Git remote', imported.source === 'imported'
          && requests.some(row => row.kind === 'upload-pack' && row.authenticated));
        rec.check('the import opens a working calculator', await checkApp(child, home, imported.id,
          `document.querySelector('output')?.value === '42'`));
        const card = `.library-card[data-app-id="${imported.id}"]`;
        rec.check('the Library lists the imported app', await until(home,
          `document.querySelector('${card} .library-name')?.textContent === 'Calculator'`));
        await press(home, card + ' .library-kebab');
        await press(home, '.library-manage .pd-menu-row', 'History & Git');
        rec.check('History & Git shows the fixture remote, revision and message', await until(home,
          `document.querySelector('.library-remote-actions .muted')?.textContent === '${fixture.remote}'
            && [...document.querySelectorAll('.library-commit')].some(row =>
              row.querySelector('code')?.textContent === '${oid.slice(0, 10)}' &&
              row.querySelector('.library-commit-message')?.textContent.trim() === '${app.message}')`));
      } finally {
        await child?.close();
        await fixture.close();
      }
    },
  },
  {
    name: 'home-browser-new-tab', kind: 'functional', visual: true, phase: 'post-unlock', responder: null, isolatedWebSecurity: true,
    async run(ctx, rec) {
      const dweb = await setNetwork(ctx, true);
      const page = await openShell(ctx, 'start');
      try {
        const empty = await until(page, `!!document.querySelector('.start-empty') && !document.querySelector('.home-rail')
          && JSON.stringify(${tileNames})`);
        rec.check('a New tab with no apps shows only the Discover tile and one line',
          empty === JSON.stringify(dweb ? ['Discover apps'] : []), String(empty));
        rec.check('the tab title is the page name', await evalIn(page, `document.title`) === 'New tab');
        await rec.visualPage('home-browser-new-tab-empty', page, { beforeShot: quiet });

        const picture = await addApp(ctx, { name: 'Picture app', art: true });
        const plain = await addApp(ctx, { name: 'Plain app' });
        await reload(page, `document.querySelectorAll('.start-tile').length === ${dweb ? 3 : 2}`);
        const decoded = await until(page, imagesReady('.start-tile .app-mark img'));
        const marks = await evalIn(page, `({
          names: ${tileNames},
          icons: document.querySelectorAll('.start-tile .app-mark img').length,
          letters: document.querySelectorAll('.start-tile .app-mark--letter').length,
        })`);
        rec.check('the tiles show the two imports, newest first, then Discover', JSON.stringify(marks.names)
          === JSON.stringify(['Plain app', 'Picture app', ...(dweb ? ['Discover apps'] : [])]), JSON.stringify(marks));
        rec.check('each app tile has an icon or a letter mark', marks.icons + marks.letters === 2, JSON.stringify(marks));
        rec.check('the New tab loads the app icon and all images decode', decoded && marks.icons >= 1, JSON.stringify(marks));
        rec.check('the Start search button has no resting shadow', await evalIn(page,
          `getComputedStyle(document.querySelector('.new-search')).boxShadow === 'none'`));
        await rec.visualPage('home-browser-new-tab', page, { beforeShot: quiet });

        await press(page, '.new-search');
        rec.check('the find dialog opens with focus in its field',
          !!await focusIs(page, 'dialog.find-dialog[open] input'), await focusOf(page));
        await type(page, 'dialog.find-dialog[open] input', 'pic');
        const rows = await until(page, `(() => {
          const found = [...document.querySelectorAll('.find-row')]
            .map(row => [...row.children].filter(node => !node.matches('.app-mark, svg')).map(node => node.textContent.trim()).join(' '));
          return found.length ? found : null;
        })()`);
        rec.check('a query lists the matching app and, with the peer network on, a Discover search',
          JSON.stringify(rows) === JSON.stringify(dweb ? ['Picture app Open', 'Search Discover for "pic"'] : ['Picture app Open']), JSON.stringify(rows));
        rec.check('the page behind the dialog is inert', await evalIn(page,
          `document.querySelector('dialog.find-dialog').matches(':modal')`));
        await rec.visualPage('home-browser-find', page, { beforeShot: quiet });
        await key(page, 'Escape');
        rec.check('Escape closes the find dialog and returns focus to the search button',
          !!await until(page, `!document.querySelector('dialog.find-dialog') && !!document.activeElement?.matches('.new-search')`, 3_000), await focusOf(page));

        await press(page, '.start-tile', 'Plain app');
        rec.check('the tile opens the selected app', await checkApp(ctx, page, plain,
          `document.title === 'Plain app' && document.querySelector('main')?.textContent === 'Hello'`));
        await press(page, '.new-search');
        await type(page, '.find-dialog input', 'pic');
        await key(page, 'Enter');
        rec.check('Enter opens the matching app', await checkApp(ctx, page, picture,
          `document.title === 'Picture app' && document.querySelector('main')?.textContent === 'Hello'`));
        if (dweb) {
          const { did } = await rpc(page, { type: 'dweb/distributed/info' });
          const address = await evalIn(page, `import('/shared/address/dwapp-uri.js').then(({ formatDwappUri }) =>
            formatDwappUri({ did: ${JSON.stringify(did)}, hash: 'a'.repeat(64) }))`, true);
          const paste = async () => {
            await press(page, '.new-search');
            await type(page, '.find-dialog input', address);
          };
          await setNetwork(ctx, false);
          await reload(page, `document.querySelector('.new-search')?.textContent === 'Search apps'`);
          await paste();
          rec.check('Find explains why a shared link is disabled', await evalIn(page,
            `!!document.querySelector('.find-row:disabled') && document.querySelector('.find-rows [role=status]')?.textContent === 'Turn on the peer network first.'`));
          await key(page, 'Escape');
          await setNetwork(ctx, true);
          await reload(page, `document.querySelector('.new-search')?.textContent.includes('shared link')`);
          await paste();
          await key(page, 'Enter');
          rec.check('Find hands the exact link to Discover', await until(page,
            `location.hash === '#discover' && document.querySelector('.disc-link-form input')?.value === ${JSON.stringify(address)}`));
        }
      } finally {
        closePage(page);
      }
    },
  },
  {
    name: 'home-browser-library', kind: 'functional', visual: true, phase: 'post-unlock', responder: null, isolatedWebSecurity: true,
    async run(ctx, rec) {
      await setNetwork(ctx, false);
      const page = await openShell(ctx, 'library');
      try {
        const empty = await until(page, `document.querySelector('.library-empty h2')?.textContent`);
        rec.check('an empty Library says so', empty === 'Your Library is empty', String(empty));
        await rec.visualPage('home-browser-library-empty', page, { beforeShot: quiet });

        const fixtureIds = [];
        for (const file of BASELINE_FIXTURES) fixtureIds.push(await importBaselineFixture(ctx, file));
        const pictureId = await addApp(ctx, { name: 'Picture app', art: true });
        await addApp(ctx, { name: 'Plain app' });
        await reload(page, `document.querySelectorAll('.library-card').length === 4`);
        for (const appId of [fixtureIds[0], pictureId]) {
          await press(page, `.library-card[data-app-id="${appId}"] .library-open:enabled`);
          rec.check('the Library opens ' + appId, await checkApp(ctx, page, appId,
            appId === pictureId ? `document.title === 'Picture app'` : focusTimerResult));
        }
        await reload(page, `document.querySelectorAll('.library-card').length === 4`);
        const decoded = await until(page, imagesReady('.library-preview .app-picture > img'));
        const list = await evalIn(page, `({
          heading: document.querySelector('.library-heading')?.innerText,
          recent: [...document.querySelectorAll('.library-preview')].map(card => card.getAttribute('aria-label')),
          pictures: document.querySelectorAll('.library-preview .app-picture > img').length,
          lines: [...document.querySelectorAll('.library-card')].map(card => card.querySelector('.library-name').textContent + ': ' + (card.querySelector('.library-meta')?.textContent ?? '')),
        })`);
        rec.check('the heading counts the apps', list.heading?.replace(/\s+/g, ' ') === 'Library 4 apps available offline', JSON.stringify(list.heading));
        rec.check('Recent lists the two opened apps in order',
          JSON.stringify(list.recent) === JSON.stringify(['Open Picture app', 'Open Focus timer']), JSON.stringify(list.recent));
        rec.check('Recent loads the preview and all images decode', decoded && list.pictures >= 1, JSON.stringify(list));
        rec.check('each row says who made the app', list.lines.includes('Focus timer: Imported')
          && list.lines.includes('Picture app: Imported'), JSON.stringify(list.lines));
        await rec.visualPage('home-browser-library-list', page, { beforeShot: quiet });

        const kebab = `.library-card[data-app-id="${pictureId}"] .library-kebab`;
        await press(page, kebab);
        const manage = await until(page, `(() => {
          const dialog = document.querySelector('dialog.library-manage[open]');
          return dialog ? { modal: dialog.matches(':modal'), rows: [...dialog.querySelectorAll('.pd-menu-row')].map(row => row.textContent.trim()),
            inside: dialog.contains(document.activeElement) } : null;
        })()`);
        rec.check('Manage opens as a modal dialog with focus inside', manage?.modal === true && manage.inside === true
          && manage.rows.includes('Remove from Library'), JSON.stringify(manage));
        await rec.visualPage('home-browser-library-manage', page, { beforeShot: quiet });
        await key(page, 'Escape');
        rec.check('Escape closes Manage and returns focus to the More actions button', !!await focusIs(page, kebab), await focusOf(page));

        await press(page, kebab);
        await until(page, `!!document.querySelector('dialog.library-manage[open]')`);
        await press(page, 'dialog.library-manage[open] .pd-menu-row', 'Remove from Library');
        const remove = await until(page, `(() => {
          const dialog = document.querySelector('dialog.library-remove[open]');
          return dialog ? { title: dialog.querySelector('h2')?.textContent, text: dialog.querySelector('p')?.textContent,
            inside: dialog.contains(document.activeElement), modal: dialog.matches(':modal') } : null;
        })()`);
        rec.check('Remove asks first, in a modal dialog with focus inside', remove?.title === 'Remove Picture app?'
          && remove.text === 'This removes the app from this computer.' && remove.inside && remove.modal, JSON.stringify(remove));
        await rec.visualPage('home-browser-library-remove', page, { beforeShot: quiet });
        await key(page, 'Escape');
        rec.check('Escape keeps the app and returns focus to the More actions button', !!await focusIs(page, kebab)
          && await evalIn(page, `document.querySelectorAll('.library-card').length === 4`), await focusOf(page));

        await type(page, '.library-search', 'no such app');
        const none = await until(page, `document.querySelector('.library-empty h2')?.textContent === 'No matching apps'
          && document.querySelector('.library-page [role="status"]')?.textContent`);
        rec.check('a search with no match says so, also to a screen reader', none === 'No matching apps', String(none));
        await rec.visualPage('home-browser-library-no-match', page, { beforeShot: quiet });
        await press(page, '.library-empty button', 'Clear search');
        rec.check('Clear search returns focus to the search field', !!await focusIs(page, '.library-search'), await focusOf(page));

        await press(page, kebab);
        await press(page, 'dialog.library-manage .pd-menu-row', 'Add to favorites');
        rec.check('the favorite is saved', await waitFor(async () =>
          (await catalog(ctx)).some(app => app.id === pictureId && app.favorite === true)));
        const toggleFilter = async () => {
          await press(page, '.library-more');
          await press(page, '.library-menu-item', 'Show favorites only');
        };
        await toggleFilter();
        rec.check('the filter shows only the favorite', await until(page,
          `document.querySelectorAll('.library-card').length === 1 && document.querySelector('.library-card').dataset.appId === '${pictureId}'`));
        await toggleFilter();
        await press(page, kebab);
        await press(page, 'dialog.library-manage .pd-menu-row', 'Remove from Library');
        await press(page, 'dialog.library-remove .primary', 'Remove');
        const removed = await until(page, `document.querySelectorAll('.library-card').length === 3
          && !document.querySelector('[data-app-id="${pictureId}"], .library-preview[aria-label="Open Picture app"]')`);
        const ids = await libraryIds(ctx);
        rec.check('Remove deletes the app from the Library and the catalog', removed && ids.length === 3 && !ids.includes(pictureId), JSON.stringify(ids));
      } finally {
        closePage(page);
      }
    },
  },
  {
    name: 'library-import-manage-sync', kind: 'functional', visual: true, phase: 'post-unlock', responder: null, isolatedWebSecurity: true,
    async run(ctx, rec) {
      await setNetwork(ctx, false);
      const startPage = await openShell(ctx, 'start');
      let libPage = null;
      let transferPage = null;
      try {
        await until(startPage, `!!document.querySelector('.start-page')`);
        // B19: file-import target focuses the artifact file chooser in unlocked Transfer settings.
        transferPage = await openWidePage(ctx, 'options/options.html#!/transfer?target=file-import', {
          metrics: SHELL_METRICS, ready: '.transfer-section',
        });
        const focusedFile = await until(transferPage, `document.activeElement?.id === 'peerd-artifact-file'`, 8_000);
        rec.check('Unlocked Transfer settings with file-import target focuses the artifact chooser', !!focusedFile,
          await evalIn(transferPage, `document.activeElement?.id ?? document.activeElement?.tagName`));

        // B14: import a real .peerd file via import/apply (from options) and confirm it shows "Imported", not "You made this".
        const importedId = await addApp(ctx, { name: 'Imported helper' });
        const exported = await rpc(startPage, { type: 'export/artifact', kind: 'app', id: importedId });
        if (!exported?.ok || !exported.envelope) throw new Error(`export failed: ${JSON.stringify(exported)}`);
        const applied = await rpc(transferPage, { type: 'import/apply', envelope: exported.envelope });
        if (!applied?.ok || !applied.id) throw new Error(`import/apply failed: ${JSON.stringify(applied)}`);
        await rpc(startPage, { type: 'apps/delete', appId: importedId });
        const fileAppId = applied.id;

        // B15: returning to an already-mounted Start tab refreshes both Start tiles and Find dialog.
        await startPage.send('Page.bringToFront');
        await evalIn(startPage, `window.dispatchEvent(new Event('focus'))`);
        const startSynced = await until(startPage,
          `[...document.querySelectorAll('.start-tile')].some(t => t.textContent.includes('Imported helper'))`, 8_000);
        rec.check('Start refreshes on return to the tab and shows the imported app', !!startSynced);
        await press(startPage, '.new-search');
        const findSynced = await until(startPage,
          `document.querySelector('dialog.find-dialog')?.textContent.includes('Imported helper')`, 8_000);
        rec.check('Find uses the refreshed app list', !!findSynced);
        await key(startPage, 'Escape');

        // B14: Library row and Manage dialog show "Imported" rather than "You made this".
        libPage = await openShell(ctx, 'library');
        const importedMeta = await until(libPage,
          `document.querySelector('[data-app-id="${fileAppId}"] .library-meta')?.textContent`);
        rec.check('Imported .peerd app shows Imported in Library, never You made this',
          importedMeta === 'Imported', String(importedMeta));
        await press(libPage, `[data-app-id="${fileAppId}"] .library-kebab`);
        const manageLine = await until(libPage,
          `document.querySelector('dialog.library-manage[open] .library-manage-id')?.textContent`);
        rec.check('Manage dialog shows Imported for the imported app',
          manageLine?.includes('Imported') && !manageLine?.includes('You made this'), String(manageLine));
        await rec.visualPage('library-import-manage-sync', libPage, { beforeShot: quiet });
        await key(libPage, 'Escape');

        // B16: remove the app, then open its stale #library/manage/<id> link and verify notice + route consumption.
        await rpc(libPage, { type: 'apps/delete', appId: fileAppId });
        closePage(libPage);
        libPage = await openShell(ctx, `library/manage/${encodeURIComponent(fileAppId)}`);
        const goneNotice = await until(libPage,
          `document.querySelector('.library-page [role="alert"]')?.textContent`, 8_000);
        const hashAfter = await evalIn(libPage, `location.hash`);
        rec.check('Stale Manage link reports that the app is gone and clears the route tail',
          goneNotice?.includes('no longer in your Library') && !hashAfter.includes('/manage/'),
          JSON.stringify({ goneNotice, hashAfter }));
      } finally {
        if (transferPage) closePage(transferPage);
        if (libPage) closePage(libPage);
        closePage(startPage);
      }
    },
  },
];


// ---- Discover and the app page (real component, controlled catalog) ---------
// The fixture page answers the reads; no peer and no install is involved.
const openDiscover = async (ctx, frame) => {
  const page = await openExtPage(ctx, `tests/fixtures/explore.html?shell=browser&state=${frame}`);
  await page.send('Emulation.setDeviceMetricsOverride', SHELL_METRICS);
  await page.send('Page.bringToFront').catch(() => {});
  return page;
};
const fits = `document.documentElement.scrollWidth <= innerWidth`;
/** One fixture frame, one capture. `ready` is an expression that returns what the check shows. */
const discoverState = (name, frame, title, ready, verdict) => ({
  name, kind: 'visual', phase: 'post-unlock', responder: null,
  async run(ctx, rec) {
    const page = await openDiscover(ctx, frame);
    try {
      const seen = await until(page, ready, 8_000);
      rec.check(title, !!seen && (verdict ? verdict(seen) : true), JSON.stringify(seen));
      rec.check('the page fits the tab', await evalIn(page, fits));
      await rec.visualPage(name, page);
    } finally { closePage(page); }
  },
});

const DISCOVER_STATES = [
  discoverState('home-browser-discover-grid', 'grid', 'with no picture on this computer, the grid has compact cards and no featured app', `(() => {
    const cards = document.querySelectorAll('.disc-card');
    return cards.length === 3 && document.querySelector('.disc-tile-action:not(:disabled)') ? {
      pictures: document.querySelectorAll('.disc-card .app-picture').length, feature: !!document.querySelector('.disc-feature'),
      pills: [...document.querySelectorAll('.disc-pill')].map(pill => pill.textContent),
    } : null;
  })()`, (seen) => seen.pictures === 0 && seen.feature === false
    && JSON.stringify(seen.pills) === JSON.stringify(['All', 'From people you know'])),
  discoverState('home-browser-discover-pictures', 'pictures', 'local pictures show the featured app and the picture area of each section that has one', `(() => {
    const feature = document.querySelector('.disc-feature');
    const art = feature?.querySelector('.disc-feature-art');
    const featureImg = feature?.querySelector('img');
    const artRect = art?.getBoundingClientRect();
    const imgRect = featureImg?.getBoundingClientRect();
    return featureImg && artRect && imgRect ? {
      name: feature.querySelector('h2')?.textContent, buttons: [...feature.querySelectorAll('button')].map(button => button.textContent.trim()).filter(Boolean),
      pictures: document.querySelectorAll('.disc-card .app-picture').length, images: document.querySelectorAll('.disc-card .app-picture img').length,
      featureFit: getComputedStyle(featureImg).objectFit,
      featureFitsBounds: imgRect.width <= artRect.width + 1 && imgRect.height <= artRect.height + 1,
    } : null;
  })()`, (seen) => JSON.stringify(seen.buttons) === JSON.stringify(['See app', 'Show me another']) && seen.images === 2 && seen.pictures === 3 && seen.featureFit === 'contain' && seen.featureFitsBounds === true),
  discoverState('home-browser-discover-list', 'versions', 'the list shows a version family open and never leaves a sharing cell blank', `(() => {
    const expand = document.querySelector('.disc-expand');
    if (expand?.getAttribute('aria-expanded') !== 'true') return null;
    const rows = [...document.querySelectorAll('.disc-table tbody tr')];
    const sharing = rows.map(row => row.querySelectorAll('td')[2]?.textContent?.trim() ?? '');
    return rows.length === 3 && sharing.every(Boolean) && !sharing.includes('Checking') ? {
      rows: rows.length, label: expand.textContent.trim(), sharing,
      list: document.querySelector('button[aria-label="List view"]')?.getAttribute('aria-pressed'),
    } : null;
  })()`, (seen) => seen.list === 'true' && seen.rows === 3 && seen.sharing.every(s => s && s !== '0' && !s.includes('Unavailable'))
    && seen.sharing.includes('Could not check')),
  discoverState('home-browser-discover-list-states', 'list-states', 'the list shows positive count, Checking with spinner, Nobody sharing now, and Could not check', `(() => {
    const rows = [...document.querySelectorAll('.disc-table tbody tr')];
    if (rows.length !== 4) return null;
    const cells = Object.fromEntries(rows.map(row => {
      const td = row.querySelectorAll('td')[2];
      return [row.dataset.key, { text: td?.textContent?.trim() ?? '', spinner: !!td?.querySelector('.peerd-spinner') }];
    }));
    return cells['fixture-2']?.text === 'Nobody sharing now' && cells['fixture-own']?.text === 'Could not check' ? {
      cells, list: document.querySelector('button[aria-label="List view"]')?.getAttribute('aria-pressed'),
    } : null;
  })()`, (seen) => seen.list === 'true'
    && seen.cells['fixture-0']?.text === '2' && seen.cells['fixture-0']?.spinner === false
    && seen.cells['fixture-1']?.text === 'Checking' && seen.cells['fixture-1']?.spinner === true
    && seen.cells['fixture-2']?.text === 'Nobody sharing now' && seen.cells['fixture-2']?.spinner === false
    && seen.cells['fixture-own']?.text === 'Could not check' && seen.cells['fixture-own']?.spinner === false),
  discoverState('home-browser-discover-no-match', 'no-match', 'a search with no match says so', `(() => {
    const empty = document.querySelector('.disc-view .empty-state, .disc-empty');
    return empty && !document.querySelector('.disc-card') ? { text: empty.innerText } : null;
  })()`),
  discoverState('home-browser-discover-link-dialog', 'link-dialog', 'Open a shared link opens a modal dialog with focus in its field', `(() => {
    const dialog = document.querySelector('dialog[open]');
    return dialog ? { modal: dialog.matches(':modal'), title: dialog.querySelector('h2')?.textContent,
      focus: document.activeElement?.tagName, inside: dialog.contains(document.activeElement) } : null;
  })()`, (seen) => seen.modal && seen.inside && seen.focus === 'INPUT'),
  discoverState('home-browser-app-not-added', 'page', 'an app that is not in the Library has a one-column page with positive sharing count and Add to Library', `(() => {
    const page = document.querySelector('.disc-page');
    const primary = page?.querySelector('.disc-primary:not(:disabled)');
    const stats = page?.querySelector('.disc-stats')?.textContent?.trim() ?? '';
    return primary && stats ? { primary: primary.textContent.trim(), stats, spinner: !!page.querySelector('.disc-stats .peerd-spinner'),
      picture: !!page.querySelector('.app-picture'), title: page.querySelector('h1')?.textContent,
      back: document.activeElement?.className } : null;
  })()`, (seen) => seen.primary === 'Add to Library' && seen.stats === '2 people sharing · 2 KB' && seen.spinner === false
    && seen.picture === false && seen.title === 'Field notes'),
  discoverState('home-browser-app-checking', 'page-checking', 'an app details page shows Checking with spinner while a fresh check runs and keeps Add to Library', `(() => {
    const page = document.querySelector('.disc-page');
    const primary = page?.querySelector('.disc-primary:not(:disabled)');
    const stats = page?.querySelector('.disc-stats')?.textContent?.trim() ?? '';
    return primary && stats === 'Checking · 2 KB' ? {
      primary: primary.textContent.trim(), stats, spinner: !!page.querySelector('.disc-stats .peerd-spinner'),
      title: page.querySelector('h1')?.textContent,
    } : null;
  })()`, (seen) => seen.primary === 'Add to Library' && seen.stats === 'Checking · 2 KB' && seen.spinner === true && seen.title === 'Field notes'),
  discoverState('home-browser-app-could-not-check', 'page-failed', 'an app details page shows Could not check without animation when the check cannot finish', `(() => {
    const page = document.querySelector('.disc-page');
    const primary = page?.querySelector('.disc-primary:not(:disabled)');
    const stats = page?.querySelector('.disc-stats')?.textContent?.trim() ?? '';
    return primary && stats === 'Could not check · 2 KB' ? {
      primary: primary.textContent.trim(), stats, spinner: !!page.querySelector('.disc-stats .peerd-spinner'),
      title: page.querySelector('h1')?.textContent,
    } : null;
  })()`, (seen) => seen.primary === 'Add to Library' && seen.stats === 'Could not check · 2 KB' && seen.spinner === false && seen.title === 'Field notes'),
  discoverState('home-browser-app-added', 'pictured', 'an app in the Library with a picture has two columns, positive count, Open and Manage', `(() => {
    const page = document.querySelector('.disc-page');
    const picture = page?.querySelector('.app-picture img');
    const stats = page?.querySelector('.disc-stats')?.textContent?.trim() ?? '';
    return picture ? { buttons: [...page.querySelectorAll('.disc-panel button')].map(button => button.textContent.trim()),
      stats, title: page.querySelector('h1')?.textContent,
      pictureLeft: picture.getBoundingClientRect().right <= page.querySelector('h1').getBoundingClientRect().left } : null;
  })()`, (seen) => seen.buttons.includes('Open') && seen.buttons.includes('Manage') && seen.stats === '3 people sharing · 1 KB' && seen.pictureLeft === true),
  discoverState('home-browser-app-nobody', 'nobody', 'an app that nobody shares says Nobody sharing now after a fresh check and has no Add to Library', `(() => {
    const page = document.querySelector('.disc-page');
    const panel = page?.querySelector('.disc-panel');
    const stats = page?.querySelector('.disc-stats')?.textContent?.trim() ?? '';
    return panel && stats === 'Nobody sharing now · 2 KB' ? {
      stats, spinner: !!page.querySelector('.disc-stats .peerd-spinner'),
      text: panel.innerText, buttons: [...panel.querySelectorAll('button')].map(button => button.textContent.trim()),
    } : null;
  })()`, (seen) => seen.stats === 'Nobody sharing now · 2 KB' && seen.spinner === false && !seen.buttons.includes('Add to Library')),
  discoverState('home-browser-app-share', 'share', 'Share link opens a modal dialog with focus on Copy link', `(() => {
    const dialog = document.querySelector('dialog.disc-share-dialog[open]');
    return dialog ? { modal: dialog.matches(':modal'), focus: document.activeElement?.textContent.trim(), inside: dialog.contains(document.activeElement) } : null;
  })()`, (seen) => seen.modal && seen.inside && seen.focus === 'Copy link'),
];


// ---- Discover in the real Home page -----------------------------------------
// why: The signed cards and the files come from the other WebRTC peer.
export const checkPeerVersions = async (ctx, versions, check) => {
  const [first, second] = versions;
  const lead = `[data-key="${first.dwapp_id}"]`;
  const child = `[data-key="${second.dwapp_id}"]`;
  const saved = await rpc(ctx.page, { type: 'contacts/set', did: first.publisher, name: 'Rowan' });
  check('Home saved the publisher name', saved?.ok && saved.contact?.name === 'Rowan');
  const page = await openShell(ctx, 'discover', `.disc-card${lead}`);
  try {
    check('Discover has no built-in apps or filter', await evalIn(page,
      `!document.querySelector('[data-section="included"], [data-key^="starter:"], [data-key="commons"]')
        && ![...document.querySelectorAll('.disc-pill')].some(pill => pill.textContent === 'Made by Peerd')`));
    await press(page, '.disc-pill', 'From people you know');
    check('the people filter shows the named publisher', await until(page,
      `document.querySelector('.disc-card${lead} .disc-credit')?.textContent.includes('Rowan')
        && !document.querySelector('[data-key="starter:csv-lab"]')`));
    await press(page, 'button[aria-label="List view"]');
    check('one collapsed row represents both versions', await until(page,
      `document.querySelector('tr${lead} .disc-expand')?.getAttribute('aria-expanded') === 'false'
        && !document.querySelector('tr${child}')`));
    await press(page, 'th button', 'Size');
    check('Size selects the sort column', await until(page, `document.querySelector('th[aria-sort]')?.textContent.trim() === 'Size'`));
    await press(page, `${lead} .disc-expand`);
    check('the signed second version expands under the original', await until(page,
      `!!document.querySelector('tr${lead} + tr.disc-child${child}')`));
    await press(page, 'button[aria-label="Grid view"]');
    for (const [index, version] of versions.entries()) {
      const color = index === 0 ? 'Amber' : 'Ocean';
      const name = color + ' calculator';
      await type(page, '.disc-search', color);
      const selector = `.disc-card[data-key="${version.dwapp_id}"] .disc-tile-open`;
      check('search finds ' + name, await until(page,
        `document.querySelector('${selector}')?.textContent.trim() === '${name}' && document.querySelectorAll('.disc-card').length === 1`));
      await press(page, selector);
      await until(page, `document.querySelector('.disc-panel .disc-primary:enabled')?.textContent.trim() === 'Add to Library'`);
      const beforeAdd = await evalIn(page, `({
        stats: document.querySelector('.disc-stats')?.textContent.trim() ?? '',
        primary: document.querySelector('.disc-panel .disc-primary:enabled')?.textContent.trim() ?? '',
      })`);
      check('live release shows 1 supplier and Add before install for ' + name,
        beforeAdd.stats.includes('1 person sharing') && !beforeAdd.stats.includes('Nobody sharing now') && beforeAdd.primary === 'Add to Library',
        beforeAdd);
      await press(page, '.disc-panel button:enabled', 'Add to Library');
      check('the app page offers Open for ' + name, await until(page,
        `document.querySelector('.disc-panel .disc-primary:enabled')?.textContent.trim() === 'Open'`, 30_000));
      check('provider count increments to 2 after install for ' + name, await waitFor(async () => {
        const heard = await rpc(ctx.page, { type: 'dweb/base/heard' });
        return heard?.apps?.find(row => row.dwapp_id === version.dwapp_id)?.peopleSharing === 2;
      }, { budgetMs: 10_000, pollMs: 200 }));
      const app = (await catalog(ctx)).find(row => row.dweb?.dwapp_id === version.dwapp_id);
      check('the Library stores the signed version and sanitized pictures for ' + name,
        app?.dweb?.hash === version.version_id && app.dweb.publisher === version.publisher && !!app.art?.icon && !!app.art.preview);
      await press(page, '.disc-panel button:enabled', 'Open');
      check('the installed version executes in its own sandbox', await checkApp(ctx, page, app.id,
        `document.querySelector('output')?.value === '${41 + index}'`));
      await press(page, '.disc-back');
      await until(page, `!!document.querySelector('.disc-search')`);
    }
    await type(page, '.disc-search', '');
    await press(page, '.disc-pill', 'All');
    await reload(page, `!!document.querySelector('.disc-feature [data-another]')`);
    check('a fresh Discover page decodes the stored preview', await until(page, imagesReady('.disc-feature .app-picture > img')));
    const featured = await evalIn(page, `document.querySelector('.disc-feature').dataset.key`);
    await press(page, '[data-another]');
    const next = await until(page, `document.querySelector('.disc-feature').dataset.key !== '${featured}' &&
      document.querySelector('.disc-feature').dataset.key`);
    check('Show me another switches between the two installed versions',
      versions.every(v => [featured, next].includes('feature:' + v.dwapp_id)));
  } finally { await page.close(); }
};

const REAL_STATES = [
  {
    name: 'home-browser-discover-real', kind: 'functional', phase: 'post-unlock', isolatedWebSecurity: true,
    async run(ctx, rec) {
      if (!await setNetwork(ctx, false)) throw new Error('Discover requires Preview');
      const tabs = [];
      try {
        const detail = await openShell(ctx, 'discover/starter/csv-lab', '.first-visit');
        tabs.push(detail);
        rec.check('an old app link returns to Discover without adding a copy', await evalIn(detail,
          `location.hash === '#discover' && !document.querySelector('.first-visit-app, .starter-review-dialog, .disc-panel')`)
          && (await libraryIds(ctx)).length === 0);
        const id = await importBaselineFixture(ctx, 'focus-timer.peerd');
        await detail.close();
        tabs.pop();

        const views = ['discover', 'library', 'start'];
        for (const [view, selector] of [
          ['discover', '.first-visit'],
          ['library', `.library-card[data-app-id="${id}"]`],
          ['start', '.start-tile'],
        ]) {
          const page = await openShell(ctx, view, selector);
          tabs.push(page);
          rec.check(`a full navigation opens ${view}`, await evalIn(page,
            `${shellIsSet} && location.href === chrome.runtime.getURL('${homePath(view)}') && !!document.querySelector('.home-shell--browser')`));
        }
        await press(tabs[1], `.library-card[data-app-id="${id}"] .library-open:enabled`);
        rec.check('the Library opens the imported Focus timer app', await checkApp(ctx, tabs[1], id, focusTimerResult));
        const before = await evalIn(ctx.page, `chrome.tabs.query({}).then(rows => rows.map(t => t.id).sort())`, true);
        for (const [index, view] of views.entries()) {
          const id = await evalIn(tabs[index], 'chrome.tabs.getCurrent().then(t => t.id)', true);
          const reused = await evalIn(ctx.page, `(async () => {
            const { openHome } = await import('/shared/open-home.js');
            await openHome('${view}', { browserShell: true });
            const rows = await chrome.tabs.query({});
            return rows.some(t => t.active && t.id === ${id} && t.url === chrome.runtime.getURL('${homePath(view)}'))
              && JSON.stringify(rows.map(t => t.id).sort()) === '${JSON.stringify(before)}';
          })()`, true);
          rec.check(`openHome focuses the existing ${view} tab and preserves all tab IDs`, reused);
        }
      } finally { for (const page of tabs) await page.close(); }
    },
  },
  {
    name: 'home-browser-discover-off', kind: 'functional', visual: true, phase: 'post-unlock', responder: null, isolatedWebSecurity: true,
    async run(ctx, rec) {
      if (!await setNetwork(ctx, false)) throw new Error('Discover requires Preview');
      const page = await openShell(ctx, 'discover');
      try {
        const choice = await until(page, `(() => {
          const heading = document.querySelector('.home-content h1');
          const buttons = [...document.querySelectorAll('.home-content button')].map(button => button.textContent.trim());
          return heading && buttons.includes('Continue without it') ? { heading: heading.textContent, buttons, hash: location.hash, title: document.title,
            text: document.querySelector('.home-content').innerText } : null;
        })()`);
        rec.check('with the peer network off, the Discover root is the network choice page', choice?.heading === 'Find apps people share'
          && choice.hash === '#discover' && choice.buttons.includes('Turn on the peer network'), JSON.stringify(choice));
        rec.check('the page offers no apps', !!choice && !/Built-in apps|Tables and charts|Desaturator|Chat rooms/.test(choice.text));
        rec.check('the tab title is the page name', choice?.title === 'Discover', choice?.title);
        await rec.visualPage('home-browser-discover-off', page, { beforeShot: quiet });

        const lock = await rpc(ctx.page, { type: 'vault/lock' });
        const kept = await until(page, `!document.querySelector('.gate-card') && document.querySelector('.first-visit h1')?.textContent === 'Find apps people share' && location.hash`);
        rec.check('a lock on a Discover page keeps Discover open without blanking', lock?.ok === true
          && kept === '#discover', JSON.stringify({ lock: lock?.ok, kept }));
        await rec.visualPage('home-browser-locked-discover', page);
        await rpc(ctx.page, { type: 'vault/unlock', passphrase: PASSPHRASE });
        rec.check('unlock keeps the same network choice', !!await until(page,
          `location.hash === '#discover' && document.querySelector('.first-visit h1')?.textContent === 'Find apps people share'`));
      } finally {
        await rpc(ctx.page, { type: 'vault/unlock', passphrase: PASSPHRASE }).catch(() => {});
        closePage(page);
      }
    },
  },
];


// ---- focus and screen reader rules (G-10) -----------------------------------
// Each rule is checked in the running page with the keyboard order a person
// has: the control gets focus, then the press.
const activeText = `(document.activeElement?.getAttribute('aria-label') || document.activeElement?.textContent.trim() || '')`;
const FOCUS_STATES = [
  {
    name: 'home-browser-focus', kind: 'functional', phase: 'post-unlock', responder: null,
    async run(ctx, rec) {
      const dweb = await setNetwork(ctx, true);
      let page = null;
      try {
        page = await openShell(ctx, 'start');
        await page.send('Page.bringToFront');
        const headingFocus = (name) => until(page, `document.querySelector('.home-content h1')?.textContent === ${JSON.stringify(name)}
          && document.activeElement === document.querySelector('.home-content h1')`, 5_000);
        const region = () => evalIn(page, `document.querySelector('main.home-content')?.getAttribute('aria-label')`);
        rec.check('the page region of the New tab has the page name', await region() === 'New tab', String(await region()));
        await press(page, '.new-search');
        await type(page, '.find-dialog input', 'Library');
        await key(page, 'Enter');
        rec.check('Find puts focus on the Library heading', !!await headingFocus('Library'), await focusOf(page));
        const ring = await evalIn(page, `getComputedStyle(document.activeElement).outlineStyle`);
        rec.check('the heading with focus has no focus ring', ring === 'none', String(ring));
        if (dweb) {
          await evalIn(page, 'history.back()');
          rec.check('Back returns to the New tab', await until(page, `!!document.querySelector('.start-tile')`));
          await evalIn(page, 'history.forward()');
          rec.check('Forward restores focus to the Library heading', !!await headingFocus('Library'), await focusOf(page));
          await evalIn(page, 'history.back()');
          await until(page, `!!document.querySelector('.start-tile')`);
          await press(page, '.start-tile', 'Discover apps');
          rec.check('a move to Discover puts focus on its heading', !!await headingFocus('Discover'), await focusOf(page));
          rec.check('the page region then has the name Discover', await region() === 'Discover', String(await region()));
        }
      } finally {
        closePage(page);
        await setNetwork(ctx, false);
      }

      const grid = await openDiscover(ctx, 'pictures');
      try {
        await until(grid, `!!document.querySelector('[data-another]')`, 8_000);
        const tile = '.disc-card[data-key="fixture-0"] .disc-tile-open';
        await press(grid, tile);
        rec.check('an app page opens with focus on its Back link', !!await focusIs(grid, '.disc-page .disc-back'), await focusOf(grid));
        await press(grid, '.disc-page .disc-back');
        rec.check('the Back link returns focus to the app that opened the page', !!await focusIs(grid, tile), await focusOf(grid));
        const stays = async (name, selector, label, held) => {
          await press(grid, selector, label);
          const kept = await until(grid, held, 3_000);
          rec.check(name, !!kept, await focusOf(grid));
        };
        await stays('focus stays on the pressed filter', '.disc-pill', 'From people you know',
          `document.activeElement?.matches('.disc-pill[aria-pressed="true"]') && ${activeText} === 'From people you know'`);
        await stays('focus stays on the filter after the list comes back', '.disc-pill', 'All',
          `document.activeElement?.matches('.disc-pill[aria-pressed="true"]') && ${activeText} === 'All'`);
        await stays('focus stays on Show me another, and the status line names the featured app', '[data-another]', null,
          `document.activeElement?.matches('[data-another]')
            && [...document.querySelectorAll('[role="status"]')].some(line => /^Featured app, (Orbit lab|Field notes)$/.test(line.textContent))`);
        await stays('focus stays on the pressed layout button', 'button[aria-label="List view"]', null,
          `document.activeElement?.matches('button[aria-label="List view"][aria-pressed="true"]') && !!document.querySelector('.disc-table')`);
        await stays('focus stays on the pressed sort heading', '.disc-table th button', 'Size',
          `document.activeElement?.closest('th')?.getAttribute('aria-sort') && ${activeText} === 'Size'`);
        await stays('focus stays on the layout button on the way back to the grid', 'button[aria-label="Grid view"]', null,
          `document.activeElement?.matches('button[aria-label="Grid view"][aria-pressed="true"]')`);
        await press(grid, 'button', 'Open a shared link');
        const link = await until(grid, `document.querySelector('dialog[open]')?.matches(':modal') && document.activeElement?.tagName === 'INPUT'`, 3_000);
        await key(grid, 'Escape');
        rec.check('the shared link dialog is modal and Escape returns focus to its button', !!link
          && !!await until(grid, `!document.querySelector('dialog[open]') && ${activeText} === 'Open a shared link'`, 3_000), await focusOf(grid));
      } finally {
        // why: the layout choice is saved for the whole extension. Later states expect the grid.
        await evalIn(grid, `localStorage.removeItem('peerd.discover.layout')`).catch(() => {});
        closePage(grid);
      }

      const app = await openDiscover(ctx, 'page');
      try {
        await until(app, `!!document.querySelector('[data-share-open]')`, 8_000);
        await press(app, '[data-share-open]');
        const share = await until(app, `document.querySelector('dialog.disc-share-dialog[open]')?.matches(':modal')`, 3_000);
        await key(app, 'Escape');
        rec.check('the share dialog is modal and Escape returns focus to Share link', !!share
          && !!await until(app, `!document.querySelector('dialog[open]') && document.activeElement?.matches('[data-share-open]')`, 3_000), await focusOf(app));
      } finally { closePage(app); }

      const maker = await openDiscover(ctx, 'block-confirm');
      try {
        const block = await until(maker, `document.querySelector('dialog[open]')?.matches(':modal') && document.querySelector('dialog[open]').contains(document.activeElement)`, 8_000);
        await key(maker, 'Escape');
        rec.check('the block dialog is modal and Escape returns focus to the maker menu button', !!block
          && !!await until(maker, `!document.querySelector('dialog[open]') && document.activeElement?.matches('[data-maker-menu]')`, 3_000), await focusOf(maker));
      } finally { closePage(maker); }
    },
  },
];


// ---- the side panel header, Settings and the app tab ------------------------
const CHROME_STATES = [
  {
    name: 'home-browser-sidepanel', kind: 'functional', visual: true, phase: 'post-unlock', responder: null,
    async run(ctx, rec) {
      const header = await until(ctx.page, `(() => {
        const bar = document.querySelector('.topbar');
        return bar?.querySelector('.topbar-brand svg') && document.querySelector('.input-bar textarea') ? {
          actions: [...bar.querySelectorAll('.topbar-actions button')].map(button => button.getAttribute('aria-label') || button.title || button.textContent.trim()),
        } : null;
      })()`);
      rec.check('the side panel header shows the wordmark and its actions', !!header && header.actions.length > 0
        && header.actions.every(Boolean), JSON.stringify(header));
      await rec.visual('home-browser-sidepanel');
    },
  },
  {
    name: 'home-browser-settings', kind: 'functional', visual: true, phase: 'post-unlock', responder: null,
    async run(ctx, rec) {
      const page = await openWidePage(ctx, 'options/options.html', { metrics: SHELL_METRICS });
      try {
        // why wait for the provider probe: it lands just after the mount and changes one badge.
        const settled = await until(page, `(() => {
          const card = [...document.querySelectorAll('.provider-card')]
            .find(node => node.querySelector('.provider-card-name')?.textContent === 'Ollama');
          return card?.querySelector('.key-badge')?.textContent?.trim() === '✓ Connected' && document.title;
        })()`, 15_000);
        rec.check('Settings opens on its first section with the Co-op 06 style sheet', !!settled
          && await evalIn(page, `document.documentElement.dataset.ui === 'coop'`), String(settled));
        rec.check('Settings fits the tab', await evalIn(page, fits));
        await rec.visualPage('home-browser-settings', page);
      } finally { closePage(page); }
    },
  },
  {
    name: 'home-browser-app-tab', kind: 'functional', visual: true, phase: 'post-unlock', responder: null, isolatedWebSecurity: true,
    async run(ctx, rec) {
      const appId = await addApp(ctx, { name: 'Picture app', art: true });
      const opened = await rpc(ctx.page, { type: 'apps/open', appId });
      const target = await waitFor(async () => (await (await fetch(`http://127.0.0.1:${ctx.port}/json/list`)).json())
        .find((entry) => entry.url?.includes(`/engine-tabs/app-tab/index.html#${encodeURIComponent(appId)}`)), { budgetMs: 15_000, pollMs: 100 });
      rec.check('the app opens in its own tab', opened?.ok === true && !!target, JSON.stringify(opened));
      if (!target) return;
      const app = await attach(target.webSocketDebuggerUrl);
      try {
        await app.send('Runtime.enable');
        await app.send('Page.enable');
        await app.send('Page.bringToFront');
        await app.send('Emulation.setDeviceMetricsOverride', SHELL_METRICS);
        const ready = await until(app, `document.getElementById('boot')?.classList.contains('is-hidden')`, 15_000);
        // why: the pull-in chip types a short hint in and out after the load. Capture after it leaves.
        await until(app, `!!document.getElementById('peerd-pull-hint')`, 3_000);
        await until(app, `!document.getElementById('peerd-pull-hint')`, 15_000);
        const chrome = await evalIn(app, `({
          title: document.title,
          controls: ['#fullscreen-btn', '#actor-chat-toggle', '#export-btn', '#mode-toggle']
            .map(selector => document.querySelector(selector)?.getAttribute('aria-label') ?? null),
        })`);
        rec.check('the app tab shows the app and its four controls', !!ready && chrome.title.includes('Picture app')
          && JSON.stringify(chrome.controls) === JSON.stringify(['Full screen', 'Chat with this app', 'Export', 'Edit']), JSON.stringify(chrome));
        await rec.visualPage('home-browser-app-tab', app);
      } finally {
        app.close();
        await fetch(`http://127.0.0.1:${ctx.port}/json/close/${target.id}`).catch(() => {});
      }
    },
  },
];

// why a state that only reports on the merge-base tree: that tree has no
// Co-op 06 browser shell, and the comparison needs every state to run there.
const headOnly = (state) => ({
  ...state,
  async run(ctx, rec) {
    if (BASE_RENDER) { rec.observe('merge-base surface', { present: false, reason: 'the Co-op 06 browser shell is new on this branch' }); return; }
    await state.run(ctx, rec);
  },
});

export const COOP_SHELL_STATES = [
  ...GATE_STATES,
  ...APP_STATES,
  ...DISCOVER_STATES,
  ...REAL_STATES,
  ...FOCUS_STATES,
  ...CHROME_STATES,
].map(headOnly);
