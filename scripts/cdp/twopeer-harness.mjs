// Shared real two-browser harness helpers for Peerd WebRTC acceptance tests.
// Only the rendezvous service is redirected to loopback. No product bytes,
// route replies, signatures, storage writes, or UI components are replaced.

import { createServer as httpServer } from 'node:http';
import { createServer as tlsServer } from 'node:tls';
import { connect } from 'node:net';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { packageArtifact } from '../../packaging/package.ts';
import { acceptanceRuntimeInput } from './acceptance-runtime-input.mjs';
import {
  launchPeerd, openWidePage, attach, evalIn, rpc, unlockAndReady, waitFor, PASSPHRASE,
} from './e2e-harness.mjs';
import { digestTree, PRODUCTION_PREVIEW_CHROME_BACKGROUND_ENTRY } from './passkey-signup-lane.mjs';
import {
  GIT_FIXTURE_TLS_KEY, GIT_FIXTURE_TLS_CERT, GIT_FIXTURE_SPKI_SHA256_BASE64,
} from '../acceptance/git-smart-http-fixture.mjs';

export const SHELL_METRICS = Object.freeze({ width: 1280, height: 1100, deviceScaleFactor: 1, mobile: false });

export const bounded = async (name, operation, ms = 25_000, onStage = null) => {
  onStage?.(name);
  let timer;
  try {
    return await Promise.race([
      operation(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${name} deadline (${ms}ms)`)), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

export const until = (name, probe, ms = 30_000, onStage = null) => bounded(name, async () => {
  const result = await waitFor(probe, { budgetMs: ms, pollMs: 100 });
  if (!result) throw new Error(`${name}: condition not reached`);
  return result;
}, ms + 1000, onStage);

// Peer-derived addresses and identities cross CDP as data, never source text.
export const invoke = async (page, functionDeclaration, values = [], ms = 25_000, { userGesture = false } = {}) => bounded('invoke', async () => {
  const global = await page.send('Runtime.evaluate', { expression: 'globalThis' });
  const objectId = global.result?.objectId;
  if (!objectId) throw new Error('page global unavailable');
  try {
    const result = await page.send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration,
      arguments: values.map((value) => ({ value })),
      returnByValue: true,
      awaitPromise: true,
      ...(userGesture ? { userGesture: true } : {}),
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    }
    return result.result?.value;
  } finally {
    await page.send('Runtime.releaseObject', { objectId }).catch(() => {});
  }
}, ms);

const bridgeSockets = (a, b) => {
  a.on('error', () => b.destroy());
  b.on('error', () => a.destroy());
  a.on('close', () => b.destroy());
  b.on('close', () => a.destroy());
  a.pipe(b);
  b.pipe(a);
};

/**
 * Stand up the local signaling server, loopback TLS terminator, and HTTP
 * CONNECT proxy for bootstrap.peerd.ai:443.
 */
export async function startLocalRendezvous(repo, onStage = null) {
  const sockets = new Set();
  const servers = [];
  let tunnels = 0;
  const track = (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    return socket;
  };
  const listen = async (server) => {
    servers.push(server);
    server.on('connection', track);
    await new Promise((yes, no) => {
      server.once('error', no);
      server.listen(0, '127.0.0.1', yes);
    });
    return server.address().port;
  };
  const signaling = spawn(process.execPath, [join(repo, 'signaling-node/bun-server.mjs')], {
    env: { ...process.env, PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const signalPort = await bounded('local signaling', () => new Promise((yes, no) => {
    let out = '';
    signaling.stdout.on('data', (chunk) => {
      out = (out + String(chunk)).slice(-4096);
      const match = out.match(/ws:\/\/localhost:(\d+)\/rendezvous/);
      if (match) yes(Number(match[1]));
    });
    signaling.once('exit', () => no(new Error('signaling exited')));
  }), 10_000, onStage);
  const tlsPort = await listen(tlsServer(
    { key: GIT_FIXTURE_TLS_KEY, cert: GIT_FIXTURE_TLS_CERT },
    (socket) => bridgeSockets(socket, track(connect(signalPort, '127.0.0.1'))),
  ));
  const proxy = httpServer((_req, res) => { res.writeHead(403); res.end(); });
  proxy.on('connect', (req, client, head) => {
    if (req.url !== 'bootstrap.peerd.ai:443' || req.headers['proxy-authorization']) {
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    tunnels += 1;
    const target = track(connect(tlsPort, '127.0.0.1'));
    target.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) target.write(head);
      bridgeSockets(client, target);
    });
    target.on('error', () => client.destroy());
  });
  const proxyPort = await listen(proxy);
  const close = () => {
    try { signaling.kill('SIGKILL'); } catch { /* */ }
    for (const socket of sockets) socket.destroy();
    for (const server of servers) {
      try { server.close(); } catch { /* */ }
    }
  };
  return {
    signalPort,
    tlsPort,
    proxyPort,
    proxyServer: {
      url: `http://127.0.0.1:${proxyPort}`,
      certificateSpkiSha256: GIT_FIXTURE_SPKI_SHA256_BASE64,
    },
    getTunnels: () => tunnels,
    listen,
    close,
  };
}

/**
 * Prepare a packaged Preview Chrome runtime tree (or accept a supplied tree).
 */
export async function prepareRuntimeTree(repo, argv, tempDir, onStage = null) {
  const pkgVersion = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).version;
  const supplied = acceptanceRuntimeInput(argv, pkgVersion);
  if (!supplied) {
    await bounded('package Preview', () => packageArtifact({
      channel: 'preview',
      browser: 'chrome',
      version: pkgVersion,
      sign: false,
      verify: true,
      sourceRoot: repo,
      artifactRoot: join(tempDir, 'package'),
    }), 60_000, onStage);
  }
  const tree = supplied ?? join(tempDir, 'package/staging/preview-chrome');
  const runtimeVersion = JSON.parse(readFileSync(join(tree, 'manifest.json'), 'utf8')).version;
  const originalDigest = await digestTree(tree);
  return {
    tree,
    supplied,
    runtimeInput: supplied ? 'supplied-runtime' : 'packaged-preview',
    runtimeVersion,
    originalDigest,
  };
}

export const clickButton = (page, text, within = null) => invoke(page, `function(text, within) {
  const scope = within ? document.querySelector(within) : document;
  const button = scope && [...scope.querySelectorAll('button')]
    .find((b) => b.textContent.trim() === text && !b.disabled);
  if (!button) throw new Error('missing enabled button: ' + text + (within ? ' in ' + within : ''));
  button.click();
  return true;
}`, [text, within], 25_000, { userGesture: true });

export const clickSelector = (page, selector) => invoke(page, `function(selector) {
  const el = document.querySelector(selector);
  if (!el) throw new Error('missing selector: ' + selector);
  if (el.disabled) throw new Error('disabled selector: ' + selector);
  el.click();
  return true;
}`, [selector], 25_000, { userGesture: true });

/**
 * Install a read-only CDP observer BEFORE a page navigates so visible Discover
 * DOM transitions and chrome.runtime.sendMessage completions are recorded from
 * first paint and preserved across reloads without modifying any product code
 * or stubbing any network/RPC replies.
 */
export async function installPageObserver(page, {
  observeDiscover = false,
  observeRuntimeMessages = false,
  initialDiscoverLayout = null,
} = {}) {
  const bindingName = '__peerdTestEmit';
  const discoverListEvents = [];
  const discoverDetailEvents = [];
  const rpcEvents = [];
  const inFlightRpcs = new Map();
  let rpcHookErrors = [];

  await page.send('Runtime.addBinding', { name: bindingName });
  const onEvent = (method, params) => {
    if (method !== 'Runtime.bindingCalled' || params?.name !== bindingName) return;
    let payload;
    try { payload = JSON.parse(params.payload); }
    catch { return; }
    if (!payload || typeof payload !== 'object') return;
    if (payload.kind === 'disc-list') {
      discoverListEvents.push(payload);
    } else if (payload.kind === 'disc-detail') {
      discoverDetailEvents.push(payload);
    } else if (payload.kind === 'rpc-start') {
      inFlightRpcs.set(payload.id, payload);
      rpcEvents.push(payload);
    } else if (payload.kind === 'rpc-done' || payload.kind === 'rpc-throw') {
      inFlightRpcs.delete(payload.id);
      rpcEvents.push(payload);
    } else if (payload.kind === 'rpc-hook-error') {
      rpcHookErrors.push(payload.error || 'unknown');
    }
  };
  page.on(onEvent);

  const source = `(() => {
    const emit = (obj) => {
      try {
        if (typeof globalThis.${bindingName} === 'function') {
          globalThis.${bindingName}(JSON.stringify(obj));
        }
      } catch { /* ignore */ }
    };
    const initialLayout = ${JSON.stringify(initialDiscoverLayout)};
    if (initialLayout) {
      try { localStorage.setItem('peerd.discover.layout', initialLayout); } catch { /* ignore */ }
    }
    if (${JSON.stringify(Boolean(observeRuntimeMessages))}) {
      let rpcSeq = 0;
      const docId = 'd' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
      globalThis.__peerdObsDocId = docId;
      globalThis.__peerdObsInFlightHeard = 0;
      globalThis.__peerdObsClickTag = null;
      globalThis.__peerdObsClickHeardIds = [];
      const wrapRuntime = (rt) => {
        if (!rt || typeof rt.sendMessage !== 'function' || rt.__peerdObsWrapped) return;
        const orig = rt.sendMessage.bind(rt);
        const wrapped = function(...args) {
          const msg = args[0];
          const type = msg && typeof msg === 'object' && typeof msg.type === 'string' ? msg.type : null;
          const id = type ? ('r' + (++rpcSeq) + '-' + Date.now()) : null;
          const tag = globalThis.__peerdObsClickTag ?? null;
          try {
            const ret = orig(...args);
            if (id && ret && typeof ret.then === 'function') {
              if (type === 'dweb/base/heard') {
                globalThis.__peerdObsInFlightHeard += 1;
                if (tag) globalThis.__peerdObsClickHeardIds.push(id);
              }
              emit({ kind: 'rpc-start', id, type, docId, tag, at: Date.now() });
              const doneHeard = () => {
                if (type === 'dweb/base/heard' && globalThis.__peerdObsInFlightHeard > 0) {
                  globalThis.__peerdObsInFlightHeard -= 1;
                }
              };
              ret.then(
                (reply) => {
                  doneHeard();
                  emit({
                    kind: 'rpc-done',
                    id,
                    type,
                    docId,
                    tag,
                    ok: reply?.ok === true,
                    error: typeof reply?.error === 'string' ? reply.error : null,
                    hasApps: Array.isArray(reply?.apps),
                    hasUpdates: Boolean(reply?.updates && typeof reply.updates === 'object'),
                    updateKeys: reply?.updates && typeof reply.updates === 'object' ? Object.keys(reply.updates) : [],
                    at: Date.now(),
                  });
                },
                (err) => {
                  doneHeard();
                  emit({
                    kind: 'rpc-throw',
                    id,
                    type,
                    docId,
                    tag,
                    error: String(err?.message ?? err),
                    at: Date.now(),
                  });
                },
              );
            }
            return ret;
          } catch (err) {
            if (id) {
              emit({ kind: 'rpc-start', id, type, docId, tag, at: Date.now() });
              emit({ kind: 'rpc-throw', id, type, docId, tag, error: String(err?.message ?? err), at: Date.now() });
            }
            throw err;
          }
        };
        try {
          rt.sendMessage = wrapped;
          rt.__peerdObsWrapped = true;
        } catch (err) {
          try {
            Object.defineProperty(rt, 'sendMessage', { value: wrapped, configurable: true, writable: true });
            rt.__peerdObsWrapped = true;
          } catch (err2) {
            emit({ kind: 'rpc-hook-error', error: String(err2?.message ?? err?.message ?? err2) });
          }
        }
      };
      wrapRuntime(globalThis.chrome?.runtime);
      if (globalThis.browser?.runtime && globalThis.browser.runtime !== globalThis.chrome?.runtime) {
        wrapRuntime(globalThis.browser.runtime);
      }
    }
    if (${JSON.stringify(Boolean(observeDiscover))}) {
      const lastListByKey = new Map();
      let lastDetailSig = null;
      const scan = () => {
        const rows = document.querySelectorAll('.disc-table tr[data-key]');
        for (const row of rows) {
          const key = row.getAttribute('data-key');
          if (!key) continue;
          const tds = row.querySelectorAll('td');
          if (tds.length < 3) continue;
          const cell = tds[2].textContent?.trim() ?? '';
          if (lastListByKey.get(key) !== cell) {
            lastListByKey.set(key, cell);
            emit({ kind: 'disc-list', key, cell, at: Date.now() });
          }
        }
        const detail = document.querySelector('.disc-page');
        if (detail) {
          const title = detail.querySelector('.disc-app-title')?.textContent?.trim() ?? '';
          const stats = detail.querySelector('.disc-stats')?.textContent?.trim() ?? '';
          const offer = detail.querySelector('.disc-offer')?.textContent?.trim() ?? '';
          const sig = title + '\\u0000' + stats + '\\u0000' + offer;
          if (sig !== lastDetailSig && (title || stats || offer)) {
            lastDetailSig = sig;
            emit({ kind: 'disc-detail', title, stats, offer, at: Date.now() });
          }
        } else {
          lastDetailSig = null;
        }
      };
      const mo = new MutationObserver(() => scan());
      mo.observe(document, { childList: true, subtree: true, characterData: true });
      scan();
    }
  })();`;
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source });

  const observer = {
    discoverListEvents,
    discoverDetailEvents,
    rpcEvents,
    inFlightRpcCount: (type) => {
      let count = 0;
      for (const item of inFlightRpcs.values()) {
        if (item.type === type) count += 1;
      }
      return count;
    },
    getRpcHookErrors: () => [...rpcHookErrors],
    dispose: () => page.off(onEvent),
  };
  page.observer = observer;
  return observer;
}

export const setInputValue = (page, selector, value) => invoke(page, `function(selector, value) {
  const input = document.querySelector(selector);
  if (!input) throw new Error('missing input: ' + selector);
  input.focus();
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  return input.value;
}`, [selector, value]);

/**
 * Type text into an input through real Chromium CDP keyboard input so HTML
 * constraints such as `maxlength` are genuinely enforced by the browser.
 */
export async function typeInputText(page, selector, text, { index = 0 } = {}) {
  await page.send('Page.bringToFront');
  const existingLen = await invoke(page, `function(selector, index) {
    const inputs = [...document.querySelectorAll(selector)];
    const input = inputs[index];
    if (!input) throw new Error('missing input: ' + selector + '[' + index + ']');
    if (input.disabled || input.readOnly) throw new Error('input not editable: ' + selector + '[' + index + ']');
    input.focus();
    input.select();
    if (document.activeElement !== input) throw new Error('failed to focus input: ' + selector + '[' + index + ']');
    return input.value.length;
  }`, [selector, index]);
  if (existingLen > 0) {
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
  }
  for (const ch of String(text)) {
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, text: ch, unmodifiedText: ch });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch });
  }
  return invoke(page, `function(selector, index) {
    const input = [...document.querySelectorAll(selector)][index];
    return input ? input.value : null;
  }`, [selector, index]);
}

const KEY_CODES = Object.freeze({ Enter: 13, Escape: 27, Tab: 9, Space: 32 });
export const pressKey = async (page, key, code = key) => {
  const windowsVirtualKeyCode = KEY_CODES[key] ?? 0;
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode });
};

/**
 * List extension App tab targets open in a Chrome instance.
 */
export async function listAppTabs(ctx) {
  const targets = await (await fetch(`http://127.0.0.1:${ctx.port}/json/list`)).json();
  return targets.filter((t) => t.type === 'page' && t.url.startsWith(`chrome-extension://${ctx.sw.id}/engine-tabs/app-tab/`));
}

/**
 * Find the extension's offscreen dweb host target in a Chrome instance.
 */
export async function findOffscreenTarget(ctx) {
  const targets = await (await fetch(`http://127.0.0.1:${ctx.port}/json/list`)).json();
  return targets.find((t) => t.url?.startsWith(`chrome-extension://${ctx.sw.id}/offscreen/offscreen.html`)) ?? null;
}

/**
 * Pause/resume the real offscreen dweb host target via CDP Debugger and
 * collect Runtime console logs for completion counting.
 * Used to hold a real transfer or mutation in a pending phase without
 * stubbing network replies.
 */
export async function attachOffscreen(ctx) {
  const target = await until('offscreen host target present', () => findOffscreenTarget(ctx), 15_000);
  const logs = [];
  const conn = await attach(target.webSocketDebuggerUrl, (method, params) => {
    if (method === 'Runtime.consoleAPICalled') {
      const text = (params?.args || [])
        .map((a) => (a.value !== undefined ? String(a.value) : (a.description || a.type || '')))
        .join(' ');
      logs.push({ type: params?.type || 'log', text, at: Date.now() });
    }
  });
  await conn.send('Runtime.enable');
  return Object.assign(conn, { logs });
}

/**
 * Launch a real browser profile with the packaged Preview extension, create
 * and unlock its real vault, and optionally enable the peer network.
 */
export async function launchPeerProfile({
  name,
  tree,
  proxyServer,
  enableNetwork = true,
  enableWebGl = false,
  onStage = null,
}) {
  const ctx = await bounded(`launch ${name}`, () => launchPeerd({
    extensionDir: tree,
    panelPath: 'home/home.html',
    expectedBackgroundEntry: PRODUCTION_PREVIEW_CHROME_BACKGROUND_ENTRY,
    interceptModel: false,
    enforceWebSecurity: true,
    webRtcLoopbackAcceptance: true,
    enableWebGl,
    proxyServer,
  }), 45_000, onStage);
  await bounded(`initialize vault (${name})`, () => unlockAndReady(ctx.page), 160_000, onStage);
  await bounded(`viewport (${name})`, () => ctx.page.send('Emulation.setDeviceMetricsOverride', SHELL_METRICS), 10_000, onStage);

  let did = null;
  const openShellPage = async (view, readySelector = null, { beforeNavigate = null, shell = 'browser' } = {}) => {
    const query = shell ? `?shell=${shell}` : '';
    const page = await openWidePage(ctx, `home/home.html${query}#${view}`, {
      metrics: SHELL_METRICS,
      ready: readySelector ?? (shell === 'browser' ? '.home-shell--browser' : '.home-shell'),
      deferNavigation: Boolean(beforeNavigate),
    });
    if (beforeNavigate) {
      await beforeNavigate(page);
      await page.navigate();
    }
    return page;
  };

  const waitNetworkActive = async (ms = 30_000) => {
    const info = await until(`network active (${name})`, async () => {
      const r = await rpc(ctx.page, { type: 'dweb/distributed/info' });
      return r?.running && r.did && r.rendezvous === 'up' ? r : null;
    }, ms, onStage);
    did = info.did;
    return info;
  };

  const prepareEnablePeerNetworkButton = async () => {
    await ctx.page.send('Page.bringToFront');
    // Check if still on the onboarding network choice or already in Home.
    const onOnboarding = await evalIn(ctx.page, `!!document.querySelector('[data-network-choice="enable"]')`);
    if (!onOnboarding) {
      await clickSelector(ctx.page, '[data-home-view="discover"]');
    }
    await until(`Turn on network button ready (${name})`, () => evalIn(ctx.page,
      `!!document.querySelector('[data-network-choice="enable"]:not(:disabled)')`), 15_000, onStage);
    return true;
  };

  const clickEnablePeerNetworkButton = () => clickSelector(ctx.page, '[data-network-choice="enable"]');

  const enablePeerNetwork = async () => {
    await prepareEnablePeerNetworkButton();
    await clickEnablePeerNetworkButton();
    return waitNetworkActive();
  };

  if (enableNetwork) {
    await until(`onboarding network choice (${name})`, () => evalIn(ctx.page, `!!document.querySelector('[data-network-choice="enable"]:not(:disabled)')`), 20_000, onStage);
    await clickSelector(ctx.page, '[data-network-choice="enable"]');
    await waitNetworkActive();
  } else {
    await until(`onboarding network skip (${name})`, () => evalIn(ctx.page, `!!document.querySelector('[data-network-choice="skip"]:not(:disabled)')`), 20_000, onStage);
    await clickSelector(ctx.page, '[data-network-choice="skip"]');
    await until(`network off persisted (${name})`, async () => {
      const r = await rpc(ctx.page, { type: 'state/get' });
      return r?.state?.settings?.dwebChoiceMade === true && r.state.settings.dwebEnabled === false ? r.state.settings : null;
    }, 15_000, onStage);
    await until(`Home navigation ready (${name})`, () => evalIn(ctx.page, `!!document.querySelector('[data-home-view="discover"]')`), 15_000, onStage);
  }

  /**
   * Import a real .peerd package through Settings > Backup & restore file chooser.
   */
  const importPeerdFile = async (peerdPath) => {
    const beforeApps = await rpc(ctx.page, { type: 'apps/list' });
    const beforeIds = new Set((beforeApps?.apps ?? []).map((a) => a.id));
    const transfer = await openWidePage(ctx, 'options/options.html#!/transfer?target=file-import', {
      metrics: SHELL_METRICS,
      ready: '#peerd-artifact-file',
    });
    try {
      await transfer.send('DOM.enable');
      const doc = await transfer.send('DOM.getDocument', { depth: -1 });
      const node = await transfer.send('DOM.querySelector', {
        nodeId: doc.root.nodeId,
        selector: '#peerd-artifact-file',
      });
      if (!node?.nodeId) throw new Error('missing #peerd-artifact-file input');
      await transfer.send('DOM.setFileInputFiles', { nodeId: node.nodeId, files: [peerdPath] });
      await until(`import summary ready (${peerdPath})`, () => evalIn(transfer, `(() => {
        const btn = [...document.querySelectorAll('.import-summary button')].find((b) => b.textContent.trim() === 'Apply import' && !b.disabled);
        return btn ? document.querySelector('.import-summary')?.textContent ?? '' : null;
      })()`), 30_000, onStage);
      await clickButton(transfer, 'Apply import', '.import-summary');
      const statusText = await until(`import applied (${peerdPath})`, () => evalIn(transfer,
        `document.querySelector('.transfer-status--success')?.textContent?.trim() || null`), 60_000, onStage);
      const afterApps = await rpc(ctx.page, { type: 'apps/list' });
      const created = (afterApps?.apps ?? []).find((a) => !beforeIds.has(a.id));
      if (!created) throw new Error(`import succeeded (${statusText}) but no new app appeared in apps/list`);
      return { app: created, statusText };
    } finally {
      await transfer.close();
    }
  };

  /**
   * Click the real Lock button in the Home rail (ctx.page) and wait for vault lock.
   */
  const lockViaHomeRail = async () => {
    await ctx.page.send('Page.bringToFront');
    await until(`Home rail Lock button (${name})`, () => evalIn(ctx.page, `!!document.querySelector('.home-rail-lock:not(:disabled)')`), 10_000, onStage);
    await clickSelector(ctx.page, '.home-rail-lock');
    await until(`vault locked (${name})`, async () => {
      const r = await rpc(ctx.page, { type: 'state/get' });
      return r?.state?.vault?.locked === true;
    }, 20_000, onStage);
  };

  /**
   * Unlock using a visible VaultGate modal prompt on `page`.
   */
  const unlockViaPrompt = async (page) => {
    await until(`unlock prompt input (${name})`, () => evalIn(page, `!!document.querySelector('.vault-prompt-card input[type="password"]')`), 15_000, onStage);
    await setInputValue(page, '.vault-prompt-card input[type="password"]', PASSPHRASE);
    await clickButton(page, 'Unlock', '.vault-prompt-card');
    await until(`unlock prompt closed and unlocked (${name})`, async () => {
      const closed = await evalIn(page, `!document.querySelector('.vault-prompt-card')`);
      if (!closed) return false;
      const r = await rpc(page, { type: 'state/get' });
      return r?.state?.vault?.locked === false;
    }, 30_000, onStage);
  };

  const stopPeerNetwork = async () => {
    const netPage = await openShellPage('network', '.peerd-net');
    const onDialog = (method) => {
      if (method === 'Page.javascriptDialogOpening') {
        netPage.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
      }
    };
    netPage.on(onDialog);
    try {
      await netPage.send('Page.enable');
      await netPage.send('Page.bringToFront');
      await until(`Stop the network button (${name})`, () => evalIn(netPage,
        `[...document.querySelectorAll('.peerd-net-btn')].some((b) => b.textContent.trim() === 'Stop the network' && !b.disabled)`), 15_000, onStage);
      await clickButton(netPage, 'Stop the network', '.peerd-net');
      await until(`network stopped (${name})`, async () => {
        const [st, info] = await Promise.all([
          rpc(ctx.page, { type: 'state/get' }),
          rpc(ctx.page, { type: 'dweb/distributed/info' }),
        ]);
        return st?.ok === true && st.state?.settings?.dwebEnabled === false
          && (info?.running === false || info?.error === 'dweb-disabled');
      }, 20_000, onStage);
    } finally {
      netPage.off(onDialog);
      await netPage.close();
    }
  };

  const startPeerNetwork = async () => {
    const discPage = await openShellPage('discover', '[data-network-choice="enable"]');
    try {
      await discPage.send('Page.bringToFront');
      await until(`Turn on the peer network button (${name})`, () => evalIn(discPage,
        `!!document.querySelector('[data-network-choice="enable"]:not(:disabled)')`), 15_000, onStage);
      await clickSelector(discPage, '[data-network-choice="enable"]');
      return await waitNetworkActive();
    } finally {
      await discPage.close();
    }
  };

  const close = async () => {
    let cleanupTimer;
    try {
      await Promise.race([
        ctx.close(),
        new Promise((_, reject) => { cleanupTimer = setTimeout(() => reject(new Error(`${name} cleanup deadline`)), 7000); }),
      ]);
    } finally {
      clearTimeout(cleanupTimer);
    }
  };

  return {
    name,
    ctx,
    getDid: () => did,
    openShellPage,
    prepareEnablePeerNetworkButton,
    clickEnablePeerNetworkButton,
    enablePeerNetwork,
    stopPeerNetwork,
    startPeerNetwork,
    waitNetworkActive,
    importPeerdFile,
    lockViaHomeRail,
    unlockViaPrompt,
    close,
  };
}

/**
 * Wait until two real browser profiles have an authenticated mutual WebRTC link.
 */
export async function waitForMutualLink(peerA, peerB, onStage = null, evidence = null, { timeoutMs = 30_000 } = {}) {
  const didA = peerA.getDid();
  const didB = peerB.getDid();
  return until(`mutual link (${peerA.name} <-> ${peerB.name})`, async () => {
    const [infoA, infoB] = await Promise.all([
      rpc(peerA.ctx.page, { type: 'dweb/distributed/info' }),
      rpc(peerB.ctx.page, { type: 'dweb/distributed/info' }),
    ]);
    const aSeesB = Array.isArray(infoA?.peers) && infoA.peers.some((p) => p.did === didB && p.linked);
    const bSeesA = Array.isArray(infoB?.peers) && infoB.peers.some((p) => p.did === didA && p.linked);
    if (evidence) {
      evidence.lastLinkProbe = {
        at: Date.now(),
        a: { running: infoA?.running, rendezvous: infoA?.rendezvous, peers: infoA?.peers?.length ?? null, seesB: aSeesB },
        b: { running: infoB?.running, rendezvous: infoB?.rendezvous, peers: infoB?.peers?.length ?? null, seesA: bSeesA },
      };
    }
    return aSeesB && bSeesA ? { infoA, infoB } : null;
  }, timeoutMs, onStage);
}

/**
 * Wait within ONE single deadline measured from `clickStartMs` for both peers
 * to become network-active and mutually linked. A link observed after
 * `clickStartMs + budgetMs` always rejects as a failure.
 */
export async function waitForSimultaneousLink(peerA, peerB, clickStartMs, budgetMs = 30_000, onStage = null, evidence = null) {
  const deadline = clickStartMs + budgetMs;
  const remaining = () => Math.max(1, deadline - Date.now());
  return bounded(`simultaneous link (${peerA.name} <-> ${peerB.name})`, async () => {
    while (Date.now() <= deadline) {
      const [infoA, infoB] = await Promise.all([
        rpc(peerA.ctx.page, { type: 'dweb/distributed/info' }).catch(() => null),
        rpc(peerB.ctx.page, { type: 'dweb/distributed/info' }).catch(() => null),
      ]);
      const didA = infoA?.did || null;
      const didB = infoB?.did || null;
      const aActive = Boolean(infoA?.running && didA && infoA?.rendezvous === 'up');
      const bActive = Boolean(infoB?.running && didB && infoB?.rendezvous === 'up');
      const aSeesB = Boolean(didB && Array.isArray(infoA?.peers) && infoA.peers.some((p) => p.did === didB && p.linked));
      const bSeesA = Boolean(didA && Array.isArray(infoB?.peers) && infoB.peers.some((p) => p.did === didA && p.linked));
      const elapsedMs = Date.now() - clickStartMs;
      if (evidence) {
        evidence.lastLinkProbe = {
          at: Date.now(),
          elapsedMs,
          didA,
          didB,
          a: { running: infoA?.running, rendezvous: infoA?.rendezvous, peers: infoA?.peers?.length ?? null, seesB: aSeesB },
          b: { running: infoB?.running, rendezvous: infoB?.rendezvous, peers: infoB?.peers?.length ?? null, seesA: bSeesA },
        };
      }
      if (aActive && bActive && aSeesB && bSeesA) {
        if (elapsedMs > budgetMs) {
          throw new Error(`simultaneous link exceeded ${budgetMs}ms budget (${elapsedMs}ms)`);
        }
        return { infoA, infoB, didA, didB, linkMs: elapsedMs };
      }
      if (Date.now() >= deadline) break;
      await new Promise((r) => setTimeout(r, Math.min(100, remaining())));
    }
    throw new Error(`simultaneous link not reached within ${budgetMs}ms (${Date.now() - clickStartMs}ms)`);
  }, remaining() + 500, onStage);
}

/**
 * Share an app from Library through the real Library UI on `peer`.
 */
export async function shareAppInLibrary(peer, libraryPage, appId, { name = null, changes = null } = {}, onStage = null) {
  await libraryPage.send('Page.bringToFront');
  await until(`Library card visible (${appId})`, () => evalIn(libraryPage,
    `!!document.querySelector('.library-card[data-app-id="${appId}"] .library-kebab:not(:disabled)')`), 20_000, onStage);
  await clickSelector(libraryPage, `.library-card[data-app-id="${appId}"] .library-kebab`);
  await until('Manage dialog open', () => evalIn(libraryPage, `!!document.querySelector('dialog.library-manage[open]')`), 10_000, onStage);
  await clickSelector(libraryPage, 'dialog.library-manage[open] button[data-library-action="share"]');
  await until('Share dialog open', () => evalIn(libraryPage, `!!document.querySelector('dialog.library-share[open]')`), 10_000, onStage);
  if (name !== null) {
    await invoke(libraryPage, `function(value) {
      const inputs = [...document.querySelectorAll('dialog.library-share[open] input[type="text"]')];
      const nameInput = inputs[0];
      if (!nameInput) throw new Error('missing share name input');
      nameInput.value = value;
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    }`, [name]);
  }
  if (changes !== null) {
    await invoke(libraryPage, `function(value) {
      const inputs = [...document.querySelectorAll('dialog.library-share[open] input[type="text"]')];
      const noteInput = inputs[1];
      if (!noteInput) throw new Error('missing What is different input');
      noteInput.value = value;
      noteInput.dispatchEvent(new Event('input', { bubbles: true }));
    }`, [changes]);
  }
  await until('Share submit button enabled', () => evalIn(libraryPage,
    `!!document.querySelector('dialog.library-share[open] button[type="submit"]:not(:disabled)')`), 10_000, onStage);
  await clickSelector(libraryPage, 'dialog.library-share[open] button[type="submit"]');
  const notice = await until('Share completed in Library', () => evalIn(libraryPage, `(() => {
    if (document.querySelector('dialog.library-share[open]')) return null;
    const n = document.querySelector('.library-notice')?.textContent?.trim() ?? '';
    return n.startsWith('Shared ') ? n : null;
  })()`), 45_000, onStage);
  const listed = await rpc(libraryPage, { type: 'apps/list' });
  const app = listed?.apps?.find((a) => a.id === appId);
  if (!app?.dweb?.dwapp_id) throw new Error(`App ${appId} missing dweb metadata after share`);
  return { app, notice };
}

/**
 * Open an App tab while auto-attaching to its OOPIF app frame BEFORE any app
 * script executes, so uncaught exceptions and console errors are collected from
 * the app frame throughout startup and subsequent interaction.
 */
export async function openAppTabWithFrameMonitor(ctx, appId, triggerOpen, onStage = null) {
  const version = await (await fetch(`http://127.0.0.1:${ctx.port}/json/version`)).json();
  if (!version?.webSocketDebuggerUrl) throw new Error('Browser CDP websocket unavailable');

  const frameSessions = new Map();
  const liveFrameSessions = new Map();
  const frameExceptions = [];
  const frameConsoleErrors = [];
  const appTabPrefix = `chrome-extension://${ctx.sw.id}/engine-tabs/app-tab/`;

  let browserConn = null;
  browserConn = await attach(version.webSocketDebuggerUrl, (method, params, raw) => {
    if (method === 'Target.attachedToTarget') {
      const { sessionId, targetInfo, waitingForDebugger } = params ?? {};
      if (!sessionId || !targetInfo) return;
      const resume = () => {
        if (waitingForDebugger) {
          browserConn.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
        }
      };
      if (targetInfo.type === 'iframe') {
        const entry = { sessionId, targetId: targetInfo.targetId, url: targetInfo.url || '' };
        frameSessions.set(sessionId, entry);
        liveFrameSessions.set(sessionId, entry);
        browserConn.send('Runtime.enable', {}, sessionId)
          .catch(() => {})
          .finally(resume);
      } else if (targetInfo.type === 'page' && String(targetInfo.url || '').startsWith(appTabPrefix)) {
        Promise.all([
          browserConn.send('Target.setAutoAttach', {
            autoAttach: true,
            waitForDebuggerOnStart: true,
            flatten: true,
            filter: [{ type: 'iframe' }],
          }, sessionId).catch(() => {}),
          browserConn.send('Runtime.enable', {}, sessionId).catch(() => {}),
        ]).finally(resume);
      } else {
        resume();
      }
      return;
    }
    if (method === 'Target.targetInfoChanged' && params?.targetInfo) {
      const info = params.targetInfo;
      for (const entry of frameSessions.values()) {
        if (entry.targetId === info.targetId) entry.url = info.url || entry.url;
      }
      return;
    }
    if (method === 'Target.detachedFromTarget' && params?.sessionId) {
      liveFrameSessions.delete(params.sessionId);
      return;
    }
    if (method === 'Runtime.exceptionThrown' && raw?.sessionId && frameSessions.has(raw.sessionId)) {
      const desc = params?.exceptionDetails?.exception?.description
        || params?.exceptionDetails?.exception?.value
        || params?.exceptionDetails?.text
        || 'uncaught exception';
      frameExceptions.push(String(desc));
      return;
    }
    if (method === 'Runtime.consoleAPICalled' && raw?.sessionId && frameSessions.has(raw.sessionId)
        && params?.type === 'error') {
      const text = (params.args || [])
        .map((a) => (a.value !== undefined ? String(a.value) : (a.description || a.type || '')))
        .join(' ');
      frameConsoleErrors.push(text);
    }
  });

  try {
    await browserConn.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
      filter: [{ type: 'page' }, { type: 'iframe' }],
    });
    await triggerOpen();

    const target = await until(`App tab target (${appId})`, async () => {
      const tabs = await listAppTabs(ctx);
      return tabs.find((t) => t.url.includes(`#${encodeURIComponent(appId)}`) || t.url.includes(`#${appId}`)) ?? null;
    }, 20_000, onStage);

    const page = await attach(target.webSocketDebuggerUrl);
    await page.send('Runtime.enable');
    await page.send('Page.enable');
    await page.send('Page.bringToFront');
    await page.send('Emulation.setDeviceMetricsOverride', SHELL_METRICS);
    await until(`App tab booted (${appId})`, () => evalIn(page,
      `document.querySelector('#boot.is-hidden:not(.is-failed)') !== null`), 25_000, onStage);

    // Ensure at least one app iframe session is attached through startup.
    const resolveFrameSession = async () => {
      const src = await evalIn(page, `document.querySelector('#app-frame')?.src || null`);
      if (!src) return null;
      const targets = await (await fetch(`http://127.0.0.1:${ctx.port}/json/list`)).json();
      const child = targets.find((t) => t.type === 'iframe' && t.parentId === target.id && t.url === src)
        ?? targets.find((t) => t.type === 'iframe' && t.parentId === target.id);
      if (child) {
        for (const entry of liveFrameSessions.values()) {
          if (entry.targetId === child.id) return entry.sessionId;
        }
        // Fallback: attach via browserConn if target already existed before auto-attach.
        const attached = await browserConn.send('Target.attachToTarget', {
          targetId: child.id,
          flatten: true,
        }).catch(() => null);
        if (attached?.sessionId) {
          const entry = { sessionId: attached.sessionId, targetId: child.id, url: child.url || src };
          frameSessions.set(attached.sessionId, entry);
          liveFrameSessions.set(attached.sessionId, entry);
          await browserConn.send('Runtime.enable', {}, attached.sessionId).catch(() => {});
          return attached.sessionId;
        }
      }
      return null;
    };

    await until(`App runner iframe attached (${appId})`, () => resolveFrameSession(), 15_000, onStage);

    const evalInRunner = async (expression) => {
      const sessionId = await resolveFrameSession();
      if (!sessionId) throw new Error('App runner OOPIF session unavailable');
      const r = await browserConn.send('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
      }, sessionId);
      if (r.exceptionDetails) {
        const ex = r.exceptionDetails.exception;
        throw new Error('runner-eval threw: ' + (ex?.description || ex?.value || r.exceptionDetails.text));
      }
      return r.result?.value;
    };

    const captureScreenshotBase64 = async () => {
      const shot = await page.send('Page.captureScreenshot', { format: 'png' });
      return shot?.data || '';
    };

    return {
      target,
      page,
      evalInRunner,
      captureScreenshotBase64,
      getFrameExceptions: () => [...frameExceptions],
      getFrameConsoleErrors: () => [...frameConsoleErrors],
      getFrameTargetCount: () => frameSessions.size,
      close: async () => {
        page.close();
        browserConn.close();
        await fetch(`http://127.0.0.1:${ctx.port}/json/close/${target.id}`).catch(() => {});
      },
    };
  } catch (error) {
    browserConn.close();
    throw error;
  }
}

/**
 * Attach to an already-open App tab and provide an OOPIF-aware runner evaluator.
 */
export async function attachAppTab(ctx, appId, onStage = null) {
  const target = await until(`App tab target (${appId})`, async () => {
    const tabs = await listAppTabs(ctx);
    return tabs.find((t) => t.url.includes(`#${encodeURIComponent(appId)}`) || t.url.includes(`#${appId}`)) ?? null;
  }, 20_000, onStage);
  const page = await attach(target.webSocketDebuggerUrl);
  await page.send('Runtime.enable');
  await page.send('Page.enable');
  await page.send('Page.bringToFront');
  await page.send('Emulation.setDeviceMetricsOverride', SHELL_METRICS);
  await until(`App tab booted (${appId})`, () => evalIn(page,
    `document.querySelector('#boot.is-hidden:not(.is-failed)') !== null`), 25_000, onStage);
  const evalInRunner = async (expression) => {
    const src = await evalIn(page, `document.querySelector('#app-frame')?.src || null`);
    if (!src) throw new Error('App runner iframe src unavailable');
    const targets = await (await fetch(`http://127.0.0.1:${ctx.port}/json/list`)).json();
    const child = targets.find((t) => t.type === 'iframe' && t.parentId === target.id && t.url === src)
      ?? targets.find((t) => t.type === 'iframe' && t.parentId === target.id);
    if (!child?.webSocketDebuggerUrl) throw new Error('App runner OOPIF target unavailable');
    const frame = await attach(child.webSocketDebuggerUrl);
    try {
      await frame.send('Runtime.enable');
      return await evalIn(frame, expression, true);
    } finally {
      frame.close();
    }
  };
  return {
    target,
    page,
    evalInRunner,
    close: async () => {
      page.close();
      await fetch(`http://127.0.0.1:${ctx.port}/json/close/${target.id}`).catch(() => {});
    },
  };
}

/**
 * Evaluate a script inside the opaque OOPIF runner iframe of an attached App tab.
 */
export const evalInAppRunner = (appTab, expression) => appTab.evalInRunner(expression);
