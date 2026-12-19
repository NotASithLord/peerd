#!/usr/bin/env bun
// Real two-browser profile end-to-end journey tests for:
//   - t07 (J16, J17): version making, editing, saving, renaming, locked cancel,
//     draft name + 280-char note retention, late-publication polling, explicit
//     publishing, exact grouping/details/record-count checks, and origin checks.
//   - t08 (J18, J19): sharing count lifecycle from first display on List and
//     details (unknown while unverified, never false zero, 1 -> 2 -> 1 -> 2 on
//     the same release via B stopping and resuming sharing with B still
//     installed, plus separate removal), saved data isolation, withdrawal,
//     lock while Share and Remove are held pending with completion counting,
//     and what stays allowed while locked.
//   - t09 (J12, J14): installing .peerd packages from another person:
//       --mode=baseline-ci (CI baseline mode with the two test-only baseline
//         fixtures in tests/fixtures/baseline-apps)
//       --mode=baseline --apps-dir=<dir> (local all-8 baseline packages, fails
//         if any package is missing)
//     with app-specific startup checks, app-frame exception monitoring through
//     startup, strict Focus timer countdown/pause/resume verification, and
//     interrupted install + clean retry.
//   - simultaneous-join: diagnostic scenario that enables the peer network on
//     two fresh profiles at the exact same instant (5 trials by default) and
//     reports how often they link within 30s.
//
// Two real Chrome profiles, two real signing identities, real WebRTC transfers
// over direct local connections. Only rendezvous is redirected to loopback.
// No stubbed network replies or mocked product data.
//
// Usage:
//   bun scripts/cdp/twopeer-journeys.mjs --scenario=t07
//   bun scripts/cdp/twopeer-journeys.mjs --scenario=t08
//   bun scripts/cdp/twopeer-journeys.mjs --scenario=t09 --mode=baseline-ci
//   bun scripts/cdp/twopeer-journeys.mjs --scenario=t09 --mode=baseline --apps-dir=/path/to/share
//   bun scripts/cdp/twopeer-journeys.mjs --scenario=simultaneous-join [--trials=5]

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evalIn, openWidePage, rpc, sleep } from './e2e-harness.mjs';
import { formatDwappUri } from '../../extension/shared/address/dwapp-uri.js';
import { digestTree } from './passkey-signup-lane.mjs';
import {
  startLocalRendezvous,
  prepareRuntimeTree,
  launchPeerProfile,
  waitForMutualLink,
  waitForSimultaneousLink,
  installPageObserver,
  shareAppInLibrary,
  attachAppTab,
  openAppTabWithFrameMonitor,
  evalInAppRunner,
  attachOffscreen,
  bounded as boundedOp,
  until as untilOp,
  invoke,
  clickButton,
  clickSelector,
  setInputValue,
  typeInputText,
  pressKey,
  listAppTabs,
} from './twopeer-harness.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const BASELINE_CI_DIR = join(REPO, 'tests/fixtures/baseline-apps');

const BASELINE_EIGHT = Object.freeze([
  'focus-timer.peerd',
  'expense-splitter.peerd',
  'chess.peerd',
  'event-horizon.peerd',
  'shared-whiteboard.peerd',
  'trip-planner.peerd',
  'koala-seasons.peerd',
  'skully-escape.peerd',
]);
const BASELINE_CI_TWO = Object.freeze([
  'focus-timer.peerd',
  'expense-splitter.peerd',
]);

function parseArgs(argv) {
  let scenario = process.env.PEERD_TWOPEER_SCENARIO || '';
  let mode = process.env.PEERD_T09_MODE || 'baseline-ci';
  let appsDir = process.env.PEERD_BASELINE_APPS_DIR || '';
  let trials = Number(process.env.PEERD_SIMULTANEOUS_TRIALS || '5');
  const runtimeArgs = [];
  for (const arg of argv) {
    if (arg.startsWith('--scenario=')) scenario = arg.slice('--scenario='.length);
    else if (arg.startsWith('--mode=')) mode = arg.slice('--mode='.length);
    else if (arg.startsWith('--apps-dir=')) appsDir = arg.slice('--apps-dir='.length);
    else if (arg.startsWith('--trials=')) trials = Number(arg.slice('--trials='.length));
    else runtimeArgs.push(arg);
  }
  if (!['t07', 't08', 't09', 'simultaneous-join'].includes(scenario)) {
    throw new Error(`Invalid or missing --scenario (${scenario}). Expected t07, t08, t09, or simultaneous-join.`);
  }
  if (scenario === 't09' && !['baseline-ci', 'baseline'].includes(mode)) {
    throw new Error(`Invalid --mode (${mode}) for t09. Expected baseline-ci or baseline.`);
  }
  if (!Number.isInteger(trials) || trials < 1 || trials > 20) {
    throw new Error(`Invalid --trials (${trials}). Expected an integer between 1 and 20.`);
  }
  return { scenario, mode, appsDir, trials, runtimeArgs };
}

const { scenario, mode, appsDir, trials, runtimeArgs } = parseArgs(process.argv.slice(2));
const artifactName = scenario === 't09'
  ? `twopeer-journeys-${scenario}-${mode}`
  : `twopeer-journeys-${scenario}`;
const outputDir = join(REPO, 'artifacts', artifactName);
mkdirSync(outputDir, { recursive: true });
const tempDir = mkdtempSync(join(tmpdir(), `peerd-${artifactName}-`));

const checks = [];
const timings = {};
const startedAt = Date.now();
let stage = 'starting';
let failed = false;
const evidence = { scenario, ...(scenario === 't09' ? { mode } : {}) };

const report = () => {
  writeFileSync(join(outputDir, 'result.json'), JSON.stringify({
    ok: !failed && stage === 'complete',
    scenario,
    ...(scenario === 't09' ? { mode } : {}),
    durationMs: Date.now() - startedAt,
    stage,
    timings,
    checks,
    evidence,
  }, null, 2));
};

const onStage = (name) => { stage = name; report(); };
const bounded = (name, op, ms = 30_000) => boundedOp(name, op, ms, onStage);
const until = (name, probe, ms = 30_000) => untilOp(name, probe, ms, onStage);

const check = (name, ok, detail) => {
  checks.push({ name, ok: !!ok, ...(detail !== undefined ? { detail } : {}) });
  report();
  if (!ok) throw new Error(`Check failed: ${name}${detail !== undefined ? ` (${JSON.stringify(detail)})` : ''}`);
};

const timeStep = async (label, fn) => {
  const t0 = Date.now();
  const value = await fn();
  timings[label] = Date.now() - t0;
  report();
  return value;
};

const watchdogMs = scenario === 't09' && mode === 'baseline'
  ? 600_000
  : scenario === 'simultaneous-join'
    ? 600_000
    : 360_000;
const watchdog = setTimeout(() => {
  failed = true;
  evidence.error = `whole-run deadline (${watchdogMs}ms) at ${stage}`;
  report();
  process.exit(1);
}, watchdogMs);

let rendezvous = null;
const peers = [];
const cleanup = () => {
  rendezvous?.close();
  rmSync(tempDir, { recursive: true, force: true });
};
process.on('exit', cleanup);

// ---------------------------------------------------------------------------
// Strict RPC read helpers (never confuse a failed read with an empty list).
// ---------------------------------------------------------------------------
async function requireAppsList(page, label = 'apps/list') {
  const r = await rpc(page, { type: 'apps/list' });
  if (r?.ok !== true || !Array.isArray(r.apps)) {
    throw new Error(`${label}: failed apps/list read (${JSON.stringify(r)})`);
  }
  return r.apps;
}

async function requireHeardApps(page, label = 'dweb/base/heard') {
  const r = await rpc(page, { type: 'dweb/base/heard' });
  if (r?.ok !== true || !Array.isArray(r.apps)) {
    throw new Error(`${label}: failed dweb/base/heard read (${JSON.stringify(r)})`);
  }
  return r.apps;
}

async function requireState(page, label = 'state/get') {
  const r = await rpc(page, { type: 'state/get' });
  if (r?.ok !== true || !r.state) {
    throw new Error(`${label}: failed state/get read (${JSON.stringify(r)})`);
  }
  return r.state;
}

async function requireDistributedInfo(page, label = 'dweb/distributed/info') {
  const r = await rpc(page, { type: 'dweb/distributed/info' });
  if (r?.ok !== true) {
    throw new Error(`${label}: failed dweb/distributed/info read (${JSON.stringify(r)})`);
  }
  return r;
}

/**
 * Create one or more genuine local apps via Peerd's own buildAppExport +
 * import/apply path from options/options.html (the authorized transfer surface).
 */
async function importAppFilesBatch(peer, specs) {
  onStage(`import apps (${specs.map((s) => s.name).join(', ')})`);
  const options = await bounded('open options for import', () => openWidePage(peer.ctx, 'options/options.html', {
    metrics: { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false },
  }), 30_000);
  try {
    const ids = [];
    for (const { name, files, tags = [] } of specs) {
      const reply = await invoke(options, `async function(name, files, tags) {
        const { buildAppExport } = await import('/peerd-engine/index.js');
        const envelope = await buildAppExport({
          record: { name, entryFile: 'index.html', tags },
          files,
        });
        return chrome.runtime.sendMessage({ type: 'import/apply', envelope });
      }`, [name, files, tags], 30_000);
      if (!reply?.ok || !reply.id) throw new Error(`importAppFiles(${name}) failed: ${JSON.stringify(reply)}`);
      ids.push(reply.id);
    }
    return ids;
  } finally {
    await options.close();
  }
}

async function importAppFiles(peer, spec) {
  const [id] = await importAppFilesBatch(peer, [spec]);
  return id;
}

async function flushPaint(page) {
  const painted = await evalIn(
    page,
    `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`,
    true,
  );
  if (painted !== true) {
    throw new Error(`flushPaint did not complete (${JSON.stringify(painted)})`);
  }
}

const ELEMENT_VISIBLE_FN = `const isVisible = (el) => {
  if (!el || !el.isConnected) return false;
  if (el.closest('[hidden], [aria-hidden="true"]')) return false;
  if (typeof el.checkVisibility === 'function'
      && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) {
    return false;
  }
  for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
    const cs = getComputedStyle(cur);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
    if (parseFloat(cs.opacity) === 0) return false;
  }
  const rect = el.getBoundingClientRect();
  return rect.width >= 2 && rect.height >= 2;
};`;

/**
 * Read the Discover app detail header and verify that the title, maker button,
 * and byline actually render visibly on screen (never accept hidden text).
 */
async function readDiscoverHeader(page) {
  return evalIn(page, `(() => {
    ${ELEMENT_VISIBLE_FN}
    const pageEl = document.querySelector('.disc-page');
    if (!pageEl || !isVisible(pageEl)) {
      return { visible: false, title: '', titleVisible: false, maker: '', makerVisible: false, byline: '', bylineVisible: false, stats: '' };
    }
    const titleEl = pageEl.querySelector('.disc-app-title');
    const makerEl = pageEl.querySelector('.disc-app-maker');
    const bylineEl = pageEl.querySelector('.disc-byline');
    const statsEl = pageEl.querySelector('.disc-stats');
    const titleVisible = isVisible(titleEl);
    const makerVisible = isVisible(makerEl);
    const bylineVisible = isVisible(bylineEl);
    return {
      visible: true,
      title: titleVisible ? (titleEl?.textContent?.trim() ?? '') : '',
      titleVisible,
      maker: makerVisible ? (makerEl?.textContent?.trim() ?? '') : '',
      makerVisible,
      byline: bylineVisible ? (bylineEl?.textContent?.trim() ?? '') : '',
      bylineVisible,
      stats: isVisible(statsEl) ? (statsEl?.textContent?.trim() ?? '') : '',
    };
  })()`);
}

/**
 * Parse visible `<dt>` / `<dd>` label-value pairs from `#disc-tech-facts` so
 * `Made by` and `Version` are asserted independently of `Share link` AND
 * confirmed rendered on screen (not hidden in the DOM).
 */
async function readTechFacts(page) {
  return evalIn(page, `(() => {
    ${ELEMENT_VISIBLE_FN}
    const dl = document.getElementById('disc-tech-facts');
    if (!dl || !isVisible(dl)) return { visible: false, facts: {}, rowVisibility: {} };
    dl.scrollIntoView({ block: 'nearest' });
    const facts = {};
    const rowVisibility = {};
    const children = [...dl.children];
    for (let i = 0; i < children.length; i += 1) {
      if (children[i].tagName !== 'DT') continue;
      const dt = children[i];
      const dd = children[i + 1];
      if (!dd || dd.tagName !== 'DD') continue;
      const label = dt.textContent?.trim() ?? '';
      if (!label) continue;
      const code = dd.querySelector('.type-code');
      const valueEl = code || dd;
      const rowVisible = isVisible(dt) && isVisible(dd) && isVisible(valueEl);
      rowVisibility[label] = rowVisible;
      if (rowVisible) {
        facts[label] = valueEl.textContent?.trim() ?? '';
      }
    }
    return { visible: true, facts, rowVisibility };
  })()`);
}

/**
 * Verify a Discover detail page's visible title, visible maker byline, and
 * visible Technical details `Made by` (DID) and `Version` (hash).
 */
async function verifyDiscoverDetailIdentity(discPage, {
  expectedTitle,
  expectedMakerText,
  expectedDid,
  expectedHash,
  label,
}) {
  const expanded = await evalIn(discPage,
    `document.querySelector('.disc-page .disc-tech-toggle')?.getAttribute('aria-expanded') === 'true'`);
  if (!expanded) {
    await clickButton(discPage, 'Technical details', '.disc-page');
    await until(`${label}: Technical details expanded`, () => evalIn(discPage,
      `document.querySelector('.disc-page .disc-tech-toggle')?.getAttribute('aria-expanded') === 'true'`), 10_000);
  }
  await flushPaint(discPage);
  const header = await readDiscoverHeader(discPage);
  const tech = await readTechFacts(discPage);
  const ok = header.visible === true
    && header.titleVisible === true
    && header.title === expectedTitle
    && header.makerVisible === true
    && header.maker === expectedMakerText
    && tech.visible === true
    && tech.rowVisibility['Made by'] === true
    && tech.rowVisibility['Version'] === true
    && tech.facts['Made by'] === expectedDid
    && tech.facts['Version'] === expectedHash;
  if (!ok) {
    throw new Error(`${label}: detail identity mismatch (${JSON.stringify({
      expectedTitle,
      expectedMakerText,
      expectedDid,
      expectedHash,
      header,
      tech,
    })})`);
  }
  return { header, tech };
}

/**
 * Wait until a new `sendMessage({ type })` started after `afterIndex` finishes.
 * When `docId` is provided, only RPCs started by that exact document match.
 * When `rpcIds` is provided, only RPCs whose ID is in `rpcIds` match.
 * Fails immediately if the matching RPC throws or returns `ok !== true` (or
 * fails `validate(doneEvent)`).
 */
async function waitForObservedRpc(page, type, afterIndex, label, {
  timeoutMs = 20_000,
  validate = null,
  docId = null,
  rpcIds = null,
} = {}) {
  const obs = page.observer;
  if (!obs) throw new Error(`${label}: page observer missing`);
  const hookErrors = obs.getRpcHookErrors();
  if (hookErrors.length > 0) {
    throw new Error(`${label}: runtime sendMessage observer failed to attach (${hookErrors.join('; ')})`);
  }
  return until(label, () => {
    const startedIds = new Set();
    for (let i = afterIndex; i < obs.rpcEvents.length; i += 1) {
      const ev = obs.rpcEvents[i];
      if (ev.type !== type) continue;
      if (docId && ev.docId !== docId) continue;
      if (rpcIds && !rpcIds.has(ev.id)) continue;
      if (ev.kind === 'rpc-start') startedIds.add(ev.id);
      if ((ev.kind === 'rpc-done' || ev.kind === 'rpc-throw') && startedIds.has(ev.id)) {
        if (ev.kind === 'rpc-throw' || ev.ok !== true) {
          throw new Error(`${label}: ${type} failed (${JSON.stringify(ev)})`);
        }
        if (validate && !validate(ev)) {
          throw new Error(`${label}: ${type} failed validation (${JSON.stringify(ev)})`);
        }
        return ev;
      }
    }
    return null;
  }, timeoutMs);
}

/**
 * Open Discover with DOM and runtime message observers installed BEFORE
 * navigation so List and detail values are captured from first paint and
 * preserved across refreshes. Pass `shell: null` for plain Home mode where
 * `.disc-refresh` renders.
 */
async function openDiscover(peer, { layout = 'pictures', shell = 'browser' } = {}) {
  const page = await peer.openShellPage('discover', '.disc-home', {
    shell,
    beforeNavigate: (p) => installPageObserver(p, {
      observeDiscover: true,
      observeRuntimeMessages: true,
      initialDiscoverLayout: layout === 'list' ? 'list' : null,
    }),
  });
  if (layout === 'list') {
    const listLabel = shell === 'browser' ? 'List view' : 'List';
    await until('List view button ready', () => evalIn(page, `!!document.querySelector('button[aria-label="${listLabel}"]')`), 15_000);
    const pressed = await evalIn(page, `document.querySelector('button[aria-label="${listLabel}"]')?.getAttribute('aria-pressed') === 'true'`);
    if (!pressed) {
      await clickSelector(page, `button[aria-label="${listLabel}"]`);
      await until('List view active', () => evalIn(page, `document.querySelector('button[aria-label="${listLabel}"]')?.getAttribute('aria-pressed') === 'true'`), 10_000);
    }
  }
  return page;
}

/**
 * Trigger a real Discover refresh and verify that a NEW `dweb/base/heard` read
 * actually executes and succeeds (`ok: true`, array `apps`) before returning.
 * - When `.disc-refresh` is present, requires the click itself (not focus or
 *   the poll) to start a `dweb/base/heard` read and fails immediately on a
 *   dead handler even while polling is active.
 * - When reloading (browser shell), requires the read to belong to the NEW
 *   document ID, never the pre-reload document.
 */
async function refreshDiscover(page) {
  await page.send('Page.bringToFront');
  await flushPaint(page);
  const hasRefreshBtn = await evalIn(page, `!!document.querySelector('.disc-refresh')`);
  if (hasRefreshBtn) {
    let beforeClickIdx = 0;
    const clickResult = await until('Discover refresh button click started dweb/base/heard', async () => {
      const ready = await evalIn(page, `(() => {
        const btn = document.querySelector('.disc-refresh');
        if (!btn || btn.disabled || btn.classList.contains('is-spinning')) return false;
        return (globalThis.__peerdObsInFlightHeard ?? 0) === 0;
      })()`);
      if (!ready) return null;
      beforeClickIdx = page.observer.rpcEvents.length;
      const tag = `disc-refresh-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const res = await invoke(page, `async function(tag) {
        const btn = document.querySelector('.disc-refresh');
        if (!btn || btn.disabled || btn.classList.contains('is-spinning')) return { busy: true };
        if ((globalThis.__peerdObsInFlightHeard ?? 0) > 0) return { busy: true };
        globalThis.__peerdObsClickTag = tag;
        globalThis.__peerdObsClickHeardIds = [];
        try {
          btn.click();
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        } finally {
          globalThis.__peerdObsClickTag = null;
        }
        return {
          busy: false,
          docId: globalThis.__peerdObsDocId ?? null,
          startedIds: [...(globalThis.__peerdObsClickHeardIds ?? [])],
        };
      }`, [tag], 15_000, { userGesture: true });
      if (res.busy) return null;
      if (!res.startedIds || res.startedIds.length === 0) {
        throw new Error('Discover refresh button click did not start a dweb/base/heard read');
      }
      return res;
    }, 15_000);
    await waitForObservedRpc(page, 'dweb/base/heard', beforeClickIdx, 'Discover refresh click heard read succeeded', {
      docId: clickResult.docId,
      rpcIds: new Set(clickResult.startedIds),
      timeoutMs: 20_000,
      validate: (ev) => ev.hasApps === true,
    });
    await until('Discover refresh button settled', () => evalIn(page,
      `!!document.querySelector('.disc-refresh:not(:disabled):not(.is-spinning)')`), 15_000);
    await flushPaint(page);
    return;
  }
  const prevDocId = await evalIn(page, `globalThis.__peerdObsDocId ?? null`);
  if (!prevDocId) throw new Error('refreshDiscover: missing observer document id before reload');
  const beforeIdx = page.observer.rpcEvents.length;
  await page.send('Page.reload');
  const newDocId = await until('Discover reload started new document', () => evalIn(page, `(() => {
    const id = globalThis.__peerdObsDocId ?? null;
    return id && id !== ${JSON.stringify(prevDocId)} ? id : null;
  })()`).catch(() => null), 20_000);
  await waitForObservedRpc(page, 'dweb/base/heard', beforeIdx, 'Discover reload heard read succeeded', {
    docId: newDocId,
    timeoutMs: 25_000,
    validate: (ev) => ev.hasApps === true,
  });
  await until('Discover reload rendered after successful heard read', () => evalIn(page, `(() => {
    if (globalThis.__peerdObsDocId !== ${JSON.stringify(newDocId)}) return false;
    if (document.readyState !== 'complete') return false;
    if (!document.querySelector('.disc-home')) return false;
    if (document.querySelector('.disc-home .home-status')) return false;
    if (document.querySelector('.disc-empty-waiting')) return false;
    const btn = document.querySelector('.disc-refresh');
    if (btn && (btn.disabled || btn.classList.contains('is-spinning'))) return false;
    return Boolean(
      document.querySelector('.disc-table')
      || document.querySelector('.disc-card')
      || document.querySelector('.disc-empty')
      || document.querySelector('.disc-page')
    );
  })()`).catch(() => false), 25_000);
  await flushPaint(page);
}

/**
 * Wait for Discover's own live poll to complete a fresh successful
 * `dweb/base/heard` read without navigating away from the current view.
 */
async function waitForFreshHeardOnPage(page, label, { timeoutMs = 45_000 } = {}) {
  const docId = await evalIn(page, `globalThis.__peerdObsDocId ?? null`);
  const beforeIdx = page.observer.rpcEvents.length;
  await waitForObservedRpc(page, 'dweb/base/heard', beforeIdx, label, {
    docId,
    timeoutMs,
    validate: (ev) => ev.hasApps === true,
  });
  await flushPaint(page);
}

/**
 * Open Library in browser shell with runtime message observer installed BEFORE
 * navigation so update checks (`dweb/base/updates`) and in-flight mutations can
 * be confirmed directly.
 */
async function openLibrary(peer) {
  return peer.openShellPage('library', '.library-page', {
    beforeNavigate: (p) => installPageObserver(p, { observeRuntimeMessages: true }),
  });
}

async function refreshLibraryPage(page, { waitForUpdates = false } = {}) {
  await page.send('Page.bringToFront');
  const prevDocId = await evalIn(page, `globalThis.__peerdObsDocId ?? null`);
  if (!prevDocId) throw new Error('refreshLibraryPage: missing observer document id before reload');
  const beforeIdx = page.observer.rpcEvents.length;
  await page.send('Page.reload');
  const newDocId = await until('Library reloaded new document', () => evalIn(page, `(() => {
    const id = globalThis.__peerdObsDocId ?? null;
    return id && id !== ${JSON.stringify(prevDocId)} && document.readyState === 'complete' && !!document.querySelector('.library-page')
      ? id : null;
  })()`).catch(() => null), 20_000);
  await waitForObservedRpc(page, 'apps/list', beforeIdx, 'Library reload apps/list succeeded', {
    docId: newDocId,
    timeoutMs: 20_000,
    validate: (ev) => ev.hasApps === true,
  });
  let updatesEvent = null;
  if (waitForUpdates) {
    updatesEvent = await waitForObservedRpc(page, 'dweb/base/updates', beforeIdx, 'Library reload update check succeeded', {
      docId: newDocId,
      timeoutMs: 20_000,
      validate: (ev) => ev.hasUpdates === true,
    });
  }
  await flushPaint(page);
  if (waitForUpdates && Array.isArray(updatesEvent?.updateKeys) && updatesEvent.updateKeys.length > 0) {
    await until('Library rendered Update ready for reported update keys', () => invoke(page, `function(keys) {
      for (const appId of keys) {
        const card = document.querySelector('.library-card[data-app-id="' + appId + '"]');
        if (!card) continue;
        const btn = card.querySelector('.library-update');
        if (!btn || btn.textContent?.trim() !== 'Update ready') return false;
      }
      return true;
    }`, [updatesEvent.updateKeys]), 10_000);
    await flushPaint(page);
  }
  return { updatesEvent };
}

async function openManageDialog(libPage, appId) {
  await libPage.send('Page.bringToFront');
  await until(`Library card kebab (${appId})`, () => evalIn(libPage,
    `!!document.querySelector('.library-card[data-app-id="${appId}"] .library-kebab:not(:disabled)')`), 15_000);
  await clickSelector(libPage, `.library-card[data-app-id="${appId}"] .library-kebab`);
  await until(`Manage dialog open (${appId})`, () => evalIn(libPage,
    `!!document.querySelector('dialog.library-manage[open]')`), 10_000);
}

async function openShareDialogFromLibrary(libPage, appId) {
  await openManageDialog(libPage, appId);
  await clickSelector(libPage, 'dialog.library-manage[open] button[data-library-action="share"]');
  await until(`Share dialog open (${appId})`, () => evalIn(libPage,
    `!!document.querySelector('dialog.library-share[open]')`), 10_000);
}

async function openRemoveDialogFromLibrary(libPage, appId) {
  await openManageDialog(libPage, appId);
  await clickButton(libPage, 'Remove from Library', 'dialog.library-manage[open]');
  await until(`Remove dialog open (${appId})`, () => evalIn(libPage,
    `!!document.querySelector('dialog.library-remove[open]')`), 10_000);
}

/**
 * Wait for Count probe's #saved output to finish loading (never accept "loading").
 */
async function waitForCountProbeValue(appTab, label) {
  return until(label, () => evalInAppRunner(appTab, `(() => {
    const t = document.getElementById('saved')?.textContent?.trim() ?? '';
    return t && t !== 'loading' ? t : null;
  })()`).catch(() => null), 15_000);
}

/**
 * True if visible Discover text reports a zero count ("0", "Nobody sharing now", "0 people sharing").
 */
function isZeroSharingText(text) {
  const s = String(text ?? '').trim();
  if (!s) return false;
  return s === '0'
    || /nobody sharing/i.test(s)
    || /\b0\s+people\s+sharing\b/i.test(s)
    || /\bno one is sharing\b/i.test(s);
}

/**
 * True if visible Discover text is a non-count active/fallback sharing state
 * ("Checking" or "Could not check").
 */
function isCheckingOrCouldNotCheck(text) {
  const s = String(text ?? '').trim();
  return s === 'Checking' || s === 'Could not check';
}

/**
 * True if visible Discover detail text displays ANY sharing count (0 or positive),
 * which must never appear while a release's sharing count is unverified.
 */
function hasAnySharingCountText(text) {
  const s = String(text ?? '').trim();
  if (!s) return false;
  return isZeroSharingText(s) || /\b\d+\s+pe(rson|ople)\s+sharing\b/i.test(s);
}

/**
 * Observe a release's List-view sharing cell from `sinceIndex` (captured BEFORE
 * List display or transition) until it equals `expectedCell`, keeping every
 * distinct observed value across refreshes and failing immediately on any false
 * zero, blank cell, or "Unavailable". Never reloads before sampling the initial display.
 */
async function observeListCountUntil(discPage, dwappId, expectedCell, label, {
  sinceIndex = 0,
  timeoutMs = 30_000,
  refreshIntervalMs = 4500,
  allowRefresh = true,
} = {}) {
  const samples = [];
  let cursor = sinceIndex;
  let lastRefreshAt = Date.now();
  const recordSample = (val) => {
    if (samples.length === 0 || samples[samples.length - 1] !== val) samples.push(val);
    if (isZeroSharingText(val)) {
      throw new Error(`${label}: false zero observed in List view (${JSON.stringify(samples)})`);
    }
    if (val === '' || /unavailable/i.test(val)) {
      throw new Error(`${label}: forbidden blank or Unavailable state in List view (${JSON.stringify(samples)})`);
    }
  };
  const drainObserved = () => {
    const events = discPage.observer?.discoverListEvents ?? [];
    while (cursor < events.length) {
      const ev = events[cursor];
      cursor += 1;
      if (ev.key === dwappId) recordSample(ev.cell);
    }
  };
  const result = await until(label, async () => {
    drainObserved();
    const cell = await evalIn(discPage, `(() => {
      const row = document.querySelector('tr[data-key="${dwappId}"]');
      if (!row) return null;
      return row.querySelectorAll('td')[2]?.textContent?.trim() ?? '';
    })()`);
    if (cell !== null) {
      recordSample(cell);
      if (cell === expectedCell) return { cell, samples: [...samples] };
    }
    if (allowRefresh && Date.now() - lastRefreshAt >= refreshIntervalMs) {
      await refreshDiscover(discPage);
      lastRefreshAt = Date.now();
      drainObserved();
    }
    return null;
  }, timeoutMs);
  return result;
}

/**
 * Observe a release's detail page `.disc-stats` and `.disc-offer` from
 * `sinceIndex` (captured BEFORE opening details) until `predicate(stats)` holds,
 * keeping every distinct value seen and failing immediately on any false zero,
 * blank stats, or "Unavailable".
 */
async function observeDetailStatsUntil(discPage, predicate, label, {
  sinceIndex = 0,
  timeoutMs = 20_000,
} = {}) {
  const samples = [];
  let cursor = sinceIndex;
  const recordSample = (stats, offer = '') => {
    if (samples.length === 0 || samples[samples.length - 1] !== stats) samples.push(stats);
    if (isZeroSharingText(stats) || isZeroSharingText(offer)) {
      throw new Error(`${label}: false zero observed in details (${JSON.stringify({ samples, offer })})`);
    }
    if (stats === '' || /unavailable/i.test(stats) || /unavailable/i.test(offer)) {
      throw new Error(`${label}: forbidden blank or Unavailable state in details (${JSON.stringify({ samples, offer })})`);
    }
  };
  const drainObserved = () => {
    const events = discPage.observer?.discoverDetailEvents ?? [];
    while (cursor < events.length) {
      const ev = events[cursor];
      cursor += 1;
      recordSample(ev.stats, ev.offer);
    }
  };
  const result = await until(label, async () => {
    drainObserved();
    const snap = await evalIn(discPage, `(() => {
      const page = document.querySelector('.disc-page');
      if (!page) return null;
      return {
        stats: page.querySelector('.disc-stats')?.textContent?.trim() ?? null,
        offer: page.querySelector('.disc-offer')?.textContent?.trim() ?? '',
      };
    })()`);
    if (snap === null || snap.stats === null) return null;
    recordSample(snap.stats, snap.offer);
    return predicate(snap.stats) ? { stats: snap.stats, samples: [...samples] } : null;
  }, timeoutMs);
  return result;
}

/**
 * Deterministically hold peerA's `dwebPublicationFence` by initiating a real
 * `dweb/base/install-address` for a tiny app served only by peerB while peerB's
 * offscreen host is paused via CDP Debugger. Confirms `phase === 'retrieving'`
 * via `dweb/base/install-status` before running `fn`, then cancels the hold,
 * resumes peerB, and verifies the cancellation result.
 */
async function withHeldPublicationLane(peerA, peerB, beaconAddress, label, fn) {
  const offB = await attachOffscreen(peerB.ctx);
  let paused = false;
  let holdPromise = null;
  let attemptId = null;
  let cancelReply = null;
  try {
    await offB.send('Debugger.enable');
    await offB.send('Debugger.pause');
    paused = true;
    holdPromise = rpc(peerA.ctx.page, { type: 'dweb/base/install-address', address: beaconAddress });
    const attempt = await until(`${label}: hold lane entered retrieving phase`, async () => {
      const status = await rpc(peerA.ctx.page, {
        type: 'dweb/base/install-status',
        address: beaconAddress,
        kind: 'address',
      });
      return status?.attempt?.cancellable === true && status.attempt.phase === 'retrieving' && status.attempt.id
        ? status.attempt : null;
    }, 20_000);
    attemptId = attempt.id;
    const bodyResult = await fn({ attemptId, attempt });
    cancelReply = await rpc(peerA.ctx.page, {
      type: 'dweb/base/cancel-install',
      address: beaconAddress,
      attemptId,
      kind: 'address',
    });
    await offB.send('Debugger.resume');
    await offB.send('Debugger.disable');
    paused = false;
    const holdResult = await holdPromise;
    holdPromise = null;
    return { bodyResult, cancelReply, holdResult };
  } finally {
    if (attemptId && !cancelReply) {
      await rpc(peerA.ctx.page, {
        type: 'dweb/base/cancel-install',
        address: beaconAddress,
        attemptId,
        kind: 'address',
      }).catch(() => {});
    }
    if (paused) {
      await offB.send('Debugger.resume').catch(() => {});
      await offB.send('Debugger.disable').catch(() => {});
    }
    offB.close();
    if (holdPromise) {
      await holdPromise.catch(() => {});
    }
  }
}

/**
 * Parse a Discover `.disc-stats` string into trimmed dot-separated tokens.
 */
function statParts(stats) {
  return String(stats ?? '').split('·').map((s) => s.trim()).filter(Boolean);
}

// ---------------------------------------------------------------------------
// T07 / J16 + J17: Make, edit, save, rename, lock/cancel, share a version,
// verify draft name + 280-char note retention, late publication bounds,
// exact grouping/details/record counts, and origin checks.
// ---------------------------------------------------------------------------
async function runT07(tree) {
  const enableWebGl = mode === 'baseline';
  const [peerA, peerB] = await timeStep('launch-peers', () => Promise.all([
    launchPeerProfile({ name: 'peer-A', tree, proxyServer: rendezvous.proxyServer, enableNetwork: false, enableWebGl, onStage }),
    launchPeerProfile({ name: 'peer-B', tree, proxyServer: rendezvous.proxyServer, enableNetwork: false, enableWebGl, onStage }),
  ]));
  peers.push(peerA, peerB);
  await timeStep('enable-networks', async () => {
    await peerA.enablePeerNetwork();
    await peerB.enablePeerNetwork();
  });
  const didA = peerA.getDid();
  const didB = peerB.getDid();
  check('A and B have distinct real signing identities', Boolean(didA && didB && didA !== didB), { didA, didB });

  await timeStep('mutual-link', () => waitForMutualLink(peerA, peerB, onStage, evidence));

  // Save recognizable contact names so UI labels are clear while also checking raw DIDs in Technical details.
  const saveAOnB = await rpc(peerB.ctx.page, { type: 'contacts/set', did: didA, name: 'Maker Alice' });
  const saveBOnA = await rpc(peerA.ctx.page, { type: 'contacts/set', did: didB, name: 'Maker Bob' });
  check('Contacts saved on both profiles', saveAOnB?.ok === true && saveBOnA?.ok === true);

  // 1. A imports and shares the original app "Trail notes".
  const origAppId = await importAppFiles(peerA, {
    name: 'Trail notes',
    files: {
      'index.html': '<!doctype html><title>Trail notes</title><main><h1>Trail notes v1</h1><p id="note">Original coastal route</p></main>',
    },
  });
  const libA = await openLibrary(peerA);
  const { app: origShared } = await timeStep('a-shares-original', () =>
    shareAppInLibrary(peerA, libA, origAppId, {}, onStage));
  const origDwappId = origShared.dweb.dwapp_id;
  const origHash = origShared.dweb.hash;
  evidence.original = { appId: origAppId, dwappId: origDwappId, hash: origHash };

  // 2. B opens Discover, finds A's app, checks maker + Add to Library, and adds it.
  const discB = await openDiscover(peerB);
  await until('B hears A original in Discover', async () => {
    await refreshDiscover(discB);
    return evalIn(discB, `!!document.querySelector('.disc-card[data-key="${origDwappId}"] .disc-tile-open')`);
  }, 30_000);
  await clickSelector(discB, `.disc-card[data-key="${origDwappId}"] .disc-tile-open`);
  await until('B sees Add to Library enabled on A original', () => evalIn(discB,
    `document.querySelector('.disc-page .disc-panel .disc-primary:enabled')?.textContent?.trim() === 'Add to Library'`), 20_000);
  await clickButton(discB, 'Technical details', '.disc-page');
  await until('Technical details expanded on A original page', () => evalIn(discB,
    `document.querySelector('.disc-page .disc-tech-toggle')?.getAttribute('aria-expanded') === 'true'`), 10_000);
  const origDetailOnB = await readDiscoverHeader(discB);
  const origTechOnB = await readTechFacts(discB);
  check('B sees visible A maker, 1 person sharing, and visible separate Made by / Version facts on original app page before installing',
    origDetailOnB.visible === true
    && origDetailOnB.titleVisible === true
    && origDetailOnB.title === 'Trail notes'
    && origDetailOnB.makerVisible === true
    && origDetailOnB.bylineVisible === true
    && origDetailOnB.maker === 'Original by Maker Alice'
    && statParts(origDetailOnB.stats).includes('1 person sharing')
    && origTechOnB.visible === true
    && origTechOnB.rowVisibility['Made by'] === true
    && origTechOnB.rowVisibility['Version'] === true
    && origTechOnB.facts['Made by'] === didA
    && origTechOnB.facts['Version'] === origHash,
    { origDetailOnB, origTechOnB });
  await clickButton(discB, 'Add to Library', '.disc-page .disc-panel');
  await until('B installs A original and sees Open', () => evalIn(discB,
    `document.querySelector('.disc-page .disc-panel .disc-primary:enabled')?.textContent?.trim() === 'Open'`), 30_000);

  const bAppsAfterInstall = await requireAppsList(peerB.ctx.page, 'B apps after install');
  const bMatchingOrig = bAppsAfterInstall.filter((a) => a.dweb?.dwapp_id === origDwappId);
  check('B has exactly one installed copy of A original',
    bMatchingOrig.length === 1 && Boolean(bMatchingOrig[0]?.id),
    { count: bMatchingOrig.length });
  const bOrigRecord = bMatchingOrig[0];

  // 3. B opens Library -> Manage -> Make your own version.
  const libB = await openLibrary(peerB);
  await until('B Library shows installed copy of A original', () => evalIn(libB,
    `!!document.querySelector('.library-card[data-app-id="${bOrigRecord.id}"] .library-kebab')`), 15_000);
  await clickSelector(libB, `.library-card[data-app-id="${bOrigRecord.id}"] .library-kebab`);
  await until('B Manage dialog shows Make your own version', () => evalIn(libB,
    `[...document.querySelectorAll('dialog.library-manage[open] button')].some((b) => b.textContent.trim() === 'Make your own version' && !b.disabled)`), 10_000);
  await clickButton(libB, 'Make your own version', 'dialog.library-manage[open]');

  // Confirm exactly one copy appears with "(my version)" and opens automatically in a new App tab.
  const bCopyRecord = await until('B version copy created in Library', async () => {
    const apps = await requireAppsList(peerB.ctx.page, 'B apps after make-version');
    const copies = apps.filter((a) => a.id !== bOrigRecord.id && a.dweb?.based_on?.dwapp_id === origDwappId);
    if (copies.length > 1) throw new Error(`Expected 1 version copy, found ${copies.length}`);
    return copies.length === 1 ? copies[0] : null;
  }, 20_000);
  check('Make your own version creates exactly one second app with "(my version)" and retains source origin',
    bCopyRecord.name.includes('(my version)')
    && bCopyRecord.dweb?.based_on?.dwapp_id === origDwappId
    && bCopyRecord.dweb?.based_on?.publisher === didA,
    { name: bCopyRecord.name, based_on: bCopyRecord.dweb?.based_on });

  // 4. In the new App tab on B: verify original title, switch to Edit, change visible title, save & return with View.
  const bCopyTab = await attachAppTab(peerB.ctx, bCopyRecord.id, onStage);
  try {
    const initialHeading = await until('B copy initially renders original title',
      () => evalInAppRunner(bCopyTab, `document.querySelector('h1')?.textContent?.trim() || null`).catch(() => null), 15_000);
    check('B version copy initially renders original heading', initialHeading === 'Trail notes v1', initialHeading);

    await clickSelector(bCopyTab.page, '#mode-toggle');
    await until('CodeMirror editor mounted in Edit mode', () => evalIn(bCopyTab.page,
      `!!document.querySelector('#editor-panel:not([hidden]) .cm-content')`), 15_000);
    const editedDoc = await invoke(bCopyTab.page, `async function() {
      const { EditorView } = await import('/vendor/codemirror/cm.js');
      const view = EditorView.findFromDOM(document.querySelector('.cm-editor'));
      if (!view) throw new Error('EditorView unavailable');
      const prev = view.state.doc.toString();
      const next = prev.replace('Trail notes v1', 'Trail notes - Bob edit').replace('Original coastal route', 'Added ridge overlook');
      if (next === prev) throw new Error('expected original heading text in editor');
      view.dispatch({ changes: { from: 0, to: prev.length, insert: next } });
      return view.state.doc.toString();
    }`, [], 15_000);
    check('B edited index.html in real CodeMirror editor', editedDoc.includes('Trail notes - Bob edit'));

    await clickSelector(bCopyTab.page, '#mode-toggle');
    await until('B copy returned to View mode', () => evalIn(bCopyTab.page,
      `document.body.classList.contains('mode-render') && document.getElementById('boot')?.classList.contains('is-hidden')`), 20_000);
    const updatedHeading = await until('B copy renders edited heading after View',
      () => evalInAppRunner(bCopyTab, `document.querySelector('h1')?.textContent?.trim() || null`).catch(() => null), 15_000);
    check('B edited copy renders updated heading after saving and returning to View',
      updatedHeading === 'Trail notes - Bob edit', updatedHeading);
  } finally {
    await bCopyTab.close();
  }

  // 5. In B's Library: rename the copy with Enter; verify original stays unchanged and nothing published yet.
  await openManageDialog(libB, bCopyRecord.id);
  await clickButton(libB, 'Rename', 'dialog.library-manage[open]');
  const renameSelector = `.library-card[data-app-id="${bCopyRecord.id}"] input`;
  await until('Rename input focused', () => evalIn(libB, `!!document.querySelector('${renameSelector}')`), 10_000);
  await setInputValue(libB, renameSelector, 'Trail notes plus');
  await pressKey(libB, 'Enter', 'Enter');
  const renamedUi = await until('Renamed copy visible in Library', () => evalIn(libB, `(() => {
    const card = document.querySelector('.library-card[data-app-id="${bCopyRecord.id}"]');
    const name = card?.querySelector('.library-name')?.textContent?.trim();
    const meta = card?.querySelector('.library-meta')?.textContent?.trim();
    return name === 'Trail notes plus' ? { name, meta } : null;
  })()`), 15_000);
  check('Renamed copy shows new name and "Your version of Trail notes" in Library',
    renamedUi.name === 'Trail notes plus' && renamedUi.meta.includes('Your version of Trail notes'), renamedUi);

  // Verify A's original on B still runs unchanged.
  const bOrigTab = await openAppTabWithFrameMonitor(
    peerB.ctx,
    bOrigRecord.id,
    () => clickSelector(libB, `.library-card[data-app-id="${bOrigRecord.id}"] .library-open`),
    onStage,
  );
  try {
    const origHeadingOnB = await until('B original app still renders v1',
      () => evalInAppRunner(bOrigTab, `document.querySelector('h1')?.textContent?.trim() || null`).catch(() => null), 15_000);
    check('Original app on B remains unchanged after editing and renaming copy', origHeadingOnB === 'Trail notes v1', origHeadingOnB);
  } finally {
    await bOrigTab.close();
  }

  // Confirm A sees NO version from B before sharing (requiring a successful heard read).
  const aHeardBeforeShare = await requireHeardApps(peerA.ctx.page, 'A heard before share');
  check('Editing and renaming on B did not publish to A',
    aHeardBeforeShare.filter((row) => row.publisher === didB).length === 0);

  // 6. Lock B's vault. Test Share your version: Based on line, blank note blocked,
  //    DIFFERENT draft name + 280-char note retained across locked cancel and unlock,
  //    bounded polling confirms no late publication, and explicit Share publishes once.
  const draftShareName = 'Trail notes ridge edition';
  const changeNote = (
    'Added ridge overlook and updated title for coastal hikers with detailed elevation checkpoints, '
    + 'trailhead water notes, sunset turnaround reminders, wind exposure warnings, shelter bearings, '
    + 'emergency trail markers, and tide crossing notes for local peer verification.'
  ).padEnd(280, 'x').slice(0, 280);
  check('Test change note is exactly 280 characters', changeNote.length === 280, { length: changeNote.length });

  const offB = await attachOffscreen(peerB.ctx);
  try {
    const bSharedLogCount = () => offB.logs.filter((l) => l.text.includes('shared app ')).length;
    const assertNoLatePublication = async (phaseLabel, durationMs = 2500) => {
      const deadline = Date.now() + durationMs;
      let polls = 0;
      while (Date.now() < deadline) {
        const [bApps, aHeard] = await Promise.all([
          requireAppsList(peerB.ctx.page, `${phaseLabel} B apps`),
          requireHeardApps(peerA.ctx.page, `${phaseLabel} A heard`),
        ]);
        const bMatches = bApps.filter((a) => a.id === bCopyRecord.id);
        if (bMatches.length !== 1) throw new Error(`${phaseLabel}: expected 1 B copy record, got ${bMatches.length}`);
        if (bMatches[0].shared || bMatches[0].dweb?.dwapp_id) {
          throw new Error(`${phaseLabel}: B copy published unexpectedly (${JSON.stringify(bMatches[0].dweb)})`);
        }
        const fromB = aHeard.filter((row) => row.publisher === didB);
        if (fromB.length > 0) {
          throw new Error(`${phaseLabel}: A heard unexpected publication from B (${JSON.stringify(fromB)})`);
        }
        if (bSharedLogCount() > 0) {
          throw new Error(`${phaseLabel}: B offscreen logged unexpected share (${JSON.stringify(offB.logs.slice(-5))})`);
        }
        polls += 1;
        await sleep(250);
      }
      return polls;
    };

    await peerB.lockViaHomeRail();
    await openShareDialogFromLibrary(libB, bCopyRecord.id);
    await until('Share your version dialog open', () => evalIn(libB,
      `document.querySelector('dialog.library-share[open] h2')?.textContent?.trim() === 'Share your version'`), 10_000);

    const shareDialogCheck = await evalIn(libB, `(() => {
      const dlg = document.querySelector('dialog.library-share[open]');
      const note = dlg.querySelector('.library-share-note')?.textContent?.trim() ?? '';
      const submit = dlg.querySelector('.library-publish');
      return { note, submitText: submit?.textContent?.trim(), disabledWhenBlank: submit?.disabled === true };
    })()`);
    check('Share your version shows Based on and disables submit when change note is blank',
      shareDialogCheck.note.includes('Based on Trail notes by Maker Alice')
      && shareDialogCheck.submitText === 'Share my version'
      && shareDialogCheck.disabledWhenBlank === true,
      shareDialogCheck);

    // Type a DIFFERENT draft name and the 280-char note through real browser input so maxlength applies.
    const typedName = await typeInputText(libB, 'dialog.library-share[open] input[type="text"]', draftShareName, { index: 0 });
    const typedNote = await typeInputText(libB, 'dialog.library-share[open] input[type="text"]', changeNote, { index: 1 });
    check('Real browser input accepts draft name and all 280 characters of change note under maxlength',
      typedName === draftShareName && typedNote === changeNote && typedNote.length === 280,
      { typedName, typedNoteLen: typedNote?.length });
    await until('Share my version enabled with different draft name and 280-char note', () => evalIn(libB,
      `!!document.querySelector('dialog.library-share[open] .library-publish:not(:disabled)')`), 10_000);

    // Submit while locked -> unlock prompt appears -> Cancel -> poll up to bound for late publication.
    await clickSelector(libB, 'dialog.library-share[open] .library-publish');
    const lockPromptLabel = await until('Unlock to share prompt visible', () => evalIn(libB,
      `document.querySelector('.vault-prompt-backdrop')?.getAttribute('aria-label') || (document.querySelector('.vault-prompt-card') ? 'prompt' : null)`), 10_000);
    check('Submitting Share my version while locked opens the unlock prompt', Boolean(lockPromptLabel), lockPromptLabel);
    await clickButton(libB, 'Cancel', '.vault-prompt-actions');
    await until('Unlock prompt closed after Cancel', () => evalIn(libB, `!document.querySelector('.vault-prompt-card')`), 10_000);

    const cancelPolls = await assertNoLatePublication('after locked cancel', 2500);
    check('Cancelling unlock publishes nothing across bounded poll window', cancelPolls >= 5, { cancelPolls });

    // Reopen Share your version: verify BOTH different draft name AND 280-char note are retained.
    await openShareDialogFromLibrary(libB, bCopyRecord.id);
    const retainedDraft = await until('Share dialog retains different draft name and 280-char note', () => evalIn(libB, `(() => {
      const inputs = [...document.querySelectorAll('dialog.library-share[open] input[type="text"]')];
      return inputs.length >= 2 ? { name: inputs[0].value, changes: inputs[1].value } : null;
    })()`), 10_000);
    check('Share draft retains different draft name and 280-char note after locked cancel',
      retainedDraft.name === draftShareName && retainedDraft.changes === changeNote,
      { name: retainedDraft.name, changesLen: retainedDraft.changes.length });

    // Trigger unlock prompt and unlock B -> poll up to bound to verify NO automatic or late publication.
    await clickSelector(libB, 'dialog.library-share[open] .library-publish');
    await peerB.unlockViaPrompt(libB);
    const unlockPolls = await assertNoLatePublication('after unlock before explicit share', 2500);
    check('Unlocking alone does not auto-publish or emit late publication', unlockPolls >= 5, { unlockPolls });

    // Reopen Share your version and verify BOTH different draft name AND 280-char note survived unlock.
    await openShareDialogFromLibrary(libB, bCopyRecord.id);
    const retainedAfterUnlock = await until('Share dialog retains draft name and note after unlock', () => evalIn(libB, `(() => {
      const inputs = [...document.querySelectorAll('dialog.library-share[open] input[type="text"]')];
      return inputs.length >= 2 ? { name: inputs[0].value, changes: inputs[1].value } : null;
    })()`), 10_000);
    check('Different draft name and 280-char note survive unlock before explicit share',
      retainedAfterUnlock.name === draftShareName && retainedAfterUnlock.changes === changeNote,
      { name: retainedAfterUnlock.name, changesLen: retainedAfterUnlock.changes.length });

    // Explicitly submit Share my version and verify exactly one publication with the draft name and 280-char note.
    await clickSelector(libB, 'dialog.library-share[open] .library-publish');
    const shareNoticeB = await until('B version share completes', () => evalIn(libB, `(() => {
      if (document.querySelector('dialog.library-share[open]')) return null;
      const n = document.querySelector('.library-notice')?.textContent?.trim() ?? '';
      return n.startsWith('Shared ') ? n : null;
    })()`), 45_000);
    const bAppsAfterShare = await requireAppsList(peerB.ctx.page, 'B apps after explicit share');
    const bSharedMatches = bAppsAfterShare.filter((a) => a.id === bCopyRecord.id);
    const bSharedCopy = bSharedMatches[0];
    const versionDwappId = bSharedCopy?.dweb?.dwapp_id;
    const versionHash = bSharedCopy?.dweb?.hash;
    const shareEvents = offB.logs.filter((l) => l.text.includes(`shared app "${draftShareName}"`)).length;
    check('B version published once with draft name, 280-char note, signed dwapp_id, and based_on origin',
      bSharedMatches.length === 1
      && shareEvents === 1
      && shareNoticeB === `Shared ${draftShareName}.`
      && bSharedCopy.name === draftShareName
      && bSharedCopy.dweb?.changes === changeNote
      && Boolean(versionDwappId && versionHash && versionDwappId !== origDwappId)
      && bSharedCopy.dweb?.based_on?.dwapp_id === origDwappId
      && bSharedCopy.dweb?.based_on?.publisher === didA,
      { shareNoticeB, shareEvents, name: bSharedCopy?.name, changesLen: bSharedCopy?.dweb?.changes?.length, versionDwappId });

    // 7. Origin check negative control: B creates and shares an unrelated app with the SAME NAME "Trail notes".
    const unrelatedId = await importAppFiles(peerB, {
      name: 'Trail notes',
      files: {
        'index.html': '<!doctype html><title>Trail notes</title><main><h1>Unrelated same-name app</h1></main>',
      },
    });
    await refreshLibraryPage(libB);
    const { app: unrelatedShared } = await shareAppInLibrary(peerB, libB, unrelatedId, {}, onStage);
    const unrelatedDwappId = unrelatedShared.dweb.dwapp_id;

    // 8. On A: open Discover List view, check exact counts, grouping, maker, draft name, 280-char note, and origin separation.
    const discA = await openDiscover(peerA, { layout: 'list' });
    const aHeardAll = await until('A hears B version and B unrelated same-name app', async () => {
      await refreshDiscover(discA);
      const rows = await requireHeardApps(peerA.ctx.page, 'A heard polling B version');
      const vMatches = rows.filter((r) => r.dwapp_id === versionDwappId && r.publisher === didB);
      const uMatches = rows.filter((r) => r.dwapp_id === unrelatedDwappId && r.publisher === didB);
      if (vMatches.length > 1 || uMatches.length > 1) {
        throw new Error(`Duplicate heard records on A: versions=${vMatches.length}, unrelated=${uMatches.length}`);
      }
      return vMatches.length === 1 && uMatches.length === 1 ? rows : null;
    }, 35_000);
    evidence.aHeardCount = aHeardAll.length;
    const aHeardVersion = aHeardAll.find((r) => r.dwapp_id === versionDwappId);
    check('A heard catalog has exactly one record for B version (with draft name and 280-char note) and one for B unrelated app',
      aHeardAll.filter((r) => r.dwapp_id === versionDwappId).length === 1
      && aHeardVersion?.name === draftShareName
      && aHeardVersion?.changes === changeNote
      && aHeardAll.filter((r) => r.dwapp_id === unrelatedDwappId).length === 1,
      { name: aHeardVersion?.name, changesLen: aHeardVersion?.changes?.length });

    await until('A List view shows collapsed family for original with 1 other version', () => evalIn(discA, `(() => {
      const lead = document.querySelector('tr[data-key="${origDwappId}"]');
      const expand = lead?.querySelector('.disc-expand');
      const unrelatedRows = document.querySelectorAll('tr[data-key="${unrelatedDwappId}"]:not(.disc-child)');
      return expand && expand.getAttribute('aria-expanded') === 'false'
        && expand.textContent.trim() === '1 other version'
        && unrelatedRows.length === 1;
    })()`), 20_000);
    check('Unrelated same-name app stays a single separate top-level row (name alone never groups)', true);

    await clickSelector(discA, `tr[data-key="${origDwappId}"] .disc-expand`);
    const expandedInfo = await until('Expanded child row shows B version under A original', () => evalIn(discA, `(() => {
      const allChildren = [...document.querySelectorAll('tr.disc-child')];
      const child = document.querySelector('tr[data-key="${origDwappId}"] + tr.disc-child[data-key="${versionDwappId}"]');
      if (!child) return null;
      const cells = [...child.querySelectorAll('td')];
      return {
        childCount: allChildren.length,
        nameCell: cells[0]?.textContent?.trim() ?? '',
        makerCell: cells[1]?.textContent?.trim() ?? '',
        sharingCell: cells[2]?.textContent?.trim() ?? '',
      };
    })()`), 15_000);
    check('A sees exactly one child row with Maker Bob, exact 280-char note, and exact sharing count 1',
      expandedInfo.childCount === 1
      && expandedInfo.nameCell.includes('Maker Bob')
      && expandedInfo.nameCell.includes(changeNote)
      && expandedInfo.makerCell === 'Maker Bob'
      && expandedInfo.sharingCell === '1',
      expandedInfo);

    // 9. Open A's original app page, inspect Compare versions, switch to B's version, check scoped details + DID + origin.
    await clickSelector(discA, `tr[data-key="${origDwappId}"] .disc-tile-open`);
    const compareInfo = await until('Compare versions lists both original and B version', () => evalIn(discA, `(() => {
      const sec = document.querySelector('.disc-versions');
      if (!sec) return null;
      const rows = [...sec.querySelectorAll('.disc-version')].map((r) => ({
        current: r.getAttribute('aria-current') === 'true',
        strong: r.querySelector('strong')?.textContent?.trim() ?? '',
        desc: r.querySelector('.disc-version-desc')?.textContent?.trim() ?? '',
        sharing: r.querySelector('.disc-muted')?.textContent?.trim() ?? '',
      }));
      return rows.length === 2 ? { title: sec.querySelector('h3')?.textContent?.trim(), rows } : null;
    })()`), 15_000);
    check('Compare versions shows original by you and Maker Bob version with exact 280-char note and count',
      compareInfo.title === 'Compare versions'
      && compareInfo.rows[0].current === true
      && compareInfo.rows[0].strong === 'Original by you'
      && compareInfo.rows[1].current === false
      && compareInfo.rows[1].strong === 'Maker Bob’s version'
      && compareInfo.rows[1].desc === changeNote
      && compareInfo.rows[1].sharing === '1 person sharing',
      compareInfo);

    // Select B's version in Compare versions.
    await clickSelector(discA, '.disc-versions button.disc-version');
    await until('Selected B version page shows Add to Library', () => evalIn(discA,
      `document.querySelector('.disc-page .disc-panel .disc-primary:enabled')?.textContent?.trim() === 'Add to Library'`), 15_000);
    await clickButton(discA, 'Technical details', '.disc-page');
    await until('Technical details expanded on B version page', () => evalIn(discA,
      `document.querySelector('.disc-page .disc-tech-toggle')?.getAttribute('aria-expanded') === 'true'`), 10_000);

    // Assert exact visible values in the selected Compare row AND the scoped details header/stats/tech-facts (not whole page).
    const selectedCompare = await evalIn(discA, `(() => {
      const selectedRows = [...document.querySelectorAll('.disc-versions .disc-version[aria-current="true"]')];
      const sel = selectedRows[0];
      return {
        selectedRowCount: selectedRows.length,
        selectedStrong: sel?.querySelector('strong')?.textContent?.trim() ?? '',
        selectedDesc: sel?.querySelector('.disc-version-desc')?.textContent?.trim() ?? '',
        selectedSharing: sel?.querySelector('.disc-muted')?.textContent?.trim() ?? '',
      };
    })()`);
    const selectedHeader = await readDiscoverHeader(discA);
    const selectedTech = await readTechFacts(discA);
    check('Selected row and visible scoped details match B version draft name, Maker Bob, 280-char note, 1 person sharing, and visible separate Made by / Version facts',
      selectedCompare.selectedRowCount === 1
      && selectedCompare.selectedStrong === 'Maker Bob’s version'
      && selectedCompare.selectedDesc === changeNote
      && selectedCompare.selectedSharing === '1 person sharing'
      && selectedHeader.visible === true
      && selectedHeader.titleVisible === true
      && selectedHeader.title === draftShareName
      && selectedHeader.makerVisible === true
      && selectedHeader.bylineVisible === true
      && selectedHeader.maker === 'Maker Bob’s version'
      && selectedHeader.byline.includes('based on the app by you')
      && statParts(selectedHeader.stats).includes('1 person sharing')
      && selectedTech.visible === true
      && selectedTech.rowVisibility['Made by'] === true
      && selectedTech.rowVisibility['Version'] === true
      && selectedTech.facts['Made by'] === didB
      && selectedTech.facts['Version'] === versionHash
      && selectedTech.facts['Version'] !== origHash,
      { selectedCompare, selectedHeader, selectedTech });

    // A adds B's version alongside A's original.
    await clickButton(discA, 'Add to Library', '.disc-page .disc-panel');
    await until('A installed B version and sees Open', () => evalIn(discA,
      `document.querySelector('.disc-page .disc-panel .disc-primary:enabled')?.textContent?.trim() === 'Open'`), 30_000);

    // Wait for a successful `dweb/base/updates` check and its resulting Library paint BEFORE counting cards.
    const { updatesEvent } = await refreshLibraryPage(libA, { waitForUpdates: true });
    check('Library update check completed cleanly and excludes original app from updateKeys',
      updatesEvent?.ok === true
      && updatesEvent?.hasUpdates === true
      && Array.isArray(updatesEvent?.updateKeys)
      && !updatesEvent.updateKeys.includes(origAppId),
      updatesEvent);
    const aLibraryState = await until('A Library shows both original and B version with no false update', () => evalIn(libA, `(() => {
      const cards = [...document.querySelectorAll('.library-card')];
      const origCard = document.querySelector('.library-card[data-app-id="${origAppId}"]');
      return cards.length === 2 && origCard ? {
        count: cards.length,
        origHasUpdate: !!origCard.querySelector('.library-update')
          || [...origCard.querySelectorAll('button')].some((b) => b.textContent?.trim() === 'Update ready'),
        names: cards.map((c) => c.querySelector('.library-name')?.textContent?.trim()),
      } : null;
    })()`), 15_000);
    check('B version does not appear as an update to A original and both copies coexist',
      aLibraryState.count === 2
      && aLibraryState.origHasUpdate === false
      && aLibraryState.names.includes('Trail notes')
      && aLibraryState.names.includes(draftShareName),
      aLibraryState);

    const aCatalog = await requireAppsList(peerA.ctx.page, 'A apps after installing B version');
    const aMatchingBVersion = aCatalog.filter((a) => a.dweb?.dwapp_id === versionDwappId);
    check('A catalog holds exactly one record for B version with distinct app id from A original',
      aMatchingBVersion.length === 1 && aMatchingBVersion[0].id !== origAppId,
      { count: aMatchingBVersion.length });
    const aInstalledBVersion = aMatchingBVersion[0];

    // Open B's version on A and verify B's edited title runs; open A's original and verify v1 runs.
    const aBVerTab = await openAppTabWithFrameMonitor(
      peerA.ctx,
      aInstalledBVersion.id,
      () => clickSelector(libA, `.library-card[data-app-id="${aInstalledBVersion.id}"] .library-open`),
      onStage,
    );
    try {
      const h = await until('A runs B version edited content',
        () => evalInAppRunner(aBVerTab, `document.querySelector('h1')?.textContent?.trim() || null`).catch(() => null), 15_000);
      check('B version installed on A runs B edited heading', h === 'Trail notes - Bob edit', h);
    } finally {
      await aBVerTab.close();
    }

    await libA.send('Page.bringToFront');
    const originalOpen = `.library-card[data-app-id="${origAppId}"] .library-open`;
    await until('Open is enabled for the original App', () => evalIn(libA,
      `!!document.querySelector('${originalOpen}:enabled')`), 10_000);
    const aOrigTab = await openAppTabWithFrameMonitor(peerA.ctx, origAppId, () => clickSelector(libA, originalOpen), onStage);
    try {
      const h = await until('A original still runs v1 content',
        () => evalInAppRunner(aOrigTab, `document.querySelector('h1')?.textContent?.trim() || null`).catch(() => null), 15_000);
      check('A original still runs original heading unchanged', h === 'Trail notes v1', h);
    } finally {
      await aOrigTab.close();
    }

    await discA.close();
  } finally {
    offB.close();
  }

  await discB.close();
  await libA.close();
  await libB.close();
}

// ---------------------------------------------------------------------------
// T08 / J18 + J19: Sharing count from first display on List and details,
// 1 -> 2 -> 1 -> 2 on the same release via B stopping and resuming sharing
// with B still installed (plus separate removal), unverified unknown on List
// and details, saved data isolation, withdrawal, lock while Share and Remove
// are held pending with completion counting, and locked-vault allowed checks.
// ---------------------------------------------------------------------------
async function runT08(tree) {
  // Launch A with network ON and B with network OFF so A publishes BEFORE B joins.
  const [peerA, peerB] = await timeStep('launch-peers', () => Promise.all([
    launchPeerProfile({ name: 'peer-A', tree, proxyServer: rendezvous.proxyServer, enableNetwork: true, onStage }),
    launchPeerProfile({ name: 'peer-B', tree, proxyServer: rendezvous.proxyServer, enableNetwork: false, onStage }),
  ]));
  peers.push(peerA, peerB);

  // 1. A imports an app that uses peerd.data for local saved settings, plus three extra local apps.
  //    No large filler files: mid-flight pending state is held deterministically via the publication lane.
  const countProbeHtml = `<!doctype html>
<title>Count probe</title>
<main>
  <h1>Count probe</h1>
  <output id="saved">loading</output>
  <button id="save-btn" type="button">Save private setting</button>
</main>
<script>
(async () => {
  const out = document.getElementById('saved');
  const existing = await peerd.data.get('prefs');
  out.textContent = existing?.note || 'default';
  document.getElementById('save-btn').addEventListener('click', async () => {
    await peerd.data.set('prefs', { note: 'A-private-setting' });
    out.textContent = 'A-private-setting';
  });
})();
</script>`;
  const [probeAppId, localScratchId, midflightShareId, postLockAppId] = await importAppFilesBatch(peerA, [
    { name: 'Count probe', files: { 'index.html': countProbeHtml } },
    { name: 'Local scratch', files: { 'index.html': '<!doctype html><title>Local scratch</title><h1>Unshared scratch</h1>' } },
    { name: 'Midflight share', files: { 'index.html': '<!doctype html><title>Midflight share</title><h1>Midflight app</h1>' } },
    { name: 'Post lock app', files: { 'index.html': '<!doctype html><title>Post lock app</title><h1>Locked app</h1>' } },
  ]);

  // Save a private setting on A and confirm it persists across reopen (waiting past "loading").
  const libA = await openLibrary(peerA);
  const aTab1 = await openAppTabWithFrameMonitor(
    peerA.ctx,
    probeAppId,
    () => clickSelector(libA, `.library-card[data-app-id="${probeAppId}"] .library-open`),
    onStage,
  );
  try {
    const initialVal = await waitForCountProbeValue(aTab1, 'Count probe loaded initial value on A');
    check('Count probe initially renders default (not loading)', initialVal === 'default', initialVal);
    await evalInAppRunner(aTab1, `document.getElementById('save-btn').click(); true`);
    await until('Count probe saved private setting on A',
      () => evalInAppRunner(aTab1, `document.getElementById('saved')?.textContent?.trim() === 'A-private-setting'`).catch(() => false), 15_000);
  } finally {
    await aTab1.close();
  }
  await libA.send('Page.bringToFront');
  await until('Count probe Open button enabled for reopen', () => evalIn(libA,
    `!!document.querySelector('.library-card[data-app-id="${probeAppId}"] .library-open:not(:disabled)')`), 10_000);
  const aTab2 = await openAppTabWithFrameMonitor(
    peerA.ctx,
    probeAppId,
    () => clickSelector(libA, `.library-card[data-app-id="${probeAppId}"] .library-open`),
    onStage,
  );
  try {
    const persisted = await waitForCountProbeValue(aTab2, 'Count probe persisted saved value on reopen on A');
    check('A saved setting persists across reopen before sharing (past loading)', persisted === 'A-private-setting', persisted);
  } finally {
    await aTab2.close();
  }

  // Share Count probe on A BEFORE B enables the peer network (0 peers at publish).
  const didA = peerA.getDid();
  const aInfoAtPublish = await requireDistributedInfo(peerA.ctx.page, 'A info at publish');
  const aPeersAtPublish = aInfoAtPublish.peers?.length ?? -1;
  const { app: sharedProbe } = await timeStep('a-publishes-before-b-joins', () =>
    shareAppInLibrary(peerA, libA, probeAppId, {}, onStage));
  const probeDwappId = sharedProbe.dweb.dwapp_id;
  const probeHash = sharedProbe.dweb.hash;
  check('A published Count probe while 0 peers were connected',
    aPeersAtPublish === 0 && Boolean(didA && probeDwappId && probeHash), { didA, aPeersAtPublish, probeDwappId, probeHash });

  // 2. B enables the peer network and BOTH A and B check the initial count 1
  //    (with matching maker and version hash) BEFORE B installs Count probe.
  await timeStep('b-joins-network', () => peerB.enablePeerNetwork());
  const discA = await openDiscover(peerA, { layout: 'list' });
  const discB = await openDiscover(peerB, { layout: 'list' });
  await waitForMutualLink(peerA, peerB, onStage, evidence);

  // Also verify the manual `.disc-refresh` button (plain Home Discover) starts
  // a `dweb/base/heard` read from the click itself, not focus or the poll.
  const discRefreshBtnPage = await openDiscover(peerB, { layout: 'list', shell: null });
  try {
    const refreshBtnVisible = await until('Plain Home Discover renders .disc-refresh button', () => evalIn(discRefreshBtnPage,
      `!!document.querySelector('.disc-refresh:not(:disabled)')`), 15_000);
    check('Plain Home Discover renders manual Refresh button', Boolean(refreshBtnVisible));
    await refreshDiscover(discRefreshBtnPage);
    check('Manual Refresh button click initiates a fresh dweb/base/heard read', true);
  } finally {
    await discRefreshBtnPage.close();
  }

  const expectedAMakerOnA = 'Original by you';
  const expectedAMakerOnB = `Original by ${didA.slice(-8)}`;
  const measuredCycle = [];

  // Check initial count 1 on A BEFORE B installs (List + details + maker & version hash).
  await discA.send('Page.bringToFront');
  const aInitialList = await observeListCountUntil(
    discA, probeDwappId, '1', 'A List view initial count 1 before B installs',
    { sinceIndex: 0, timeoutMs: 30_000, refreshIntervalMs: 3000 },
  );
  const aInitialDetailSince = discA.observer.discoverDetailEvents.length;
  await clickSelector(discA, `tr[data-key="${probeDwappId}"] .disc-tile-open`);
  const aInitialDetail = await observeDetailStatsUntil(
    discA,
    (stats) => statParts(stats).includes('1 person sharing'),
    'A detail page initial count 1 before B installs',
    { sinceIndex: aInitialDetailSince },
  );
  const aInitialIdentity = await verifyDiscoverDetailIdentity(discA, {
    expectedTitle: 'Count probe',
    expectedMakerText: expectedAMakerOnA,
    expectedDid: didA,
    expectedHash: probeHash,
    label: 'A initial detail identity before B installs',
  });
  check('A shows initial count 1 on List and details with matching maker and version hash before B installs',
    aInitialList.cell === '1'
    && !aInitialList.samples.some(isZeroSharingText)
    && statParts(aInitialDetail.stats).includes('1 person sharing')
    && !aInitialDetail.samples.some(isZeroSharingText)
    && aInitialIdentity.tech.facts['Made by'] === didA
    && aInitialIdentity.tech.facts['Version'] === probeHash,
    { list: aInitialList, detail: aInitialDetail, identity: aInitialIdentity });
  measuredCycle.push({
    step: 'initial-before-b-install',
    listCount: Number(aInitialList.cell),
    detailCount: 1,
    did: aInitialIdentity.tech.facts['Made by'],
    hash: aInitialIdentity.tech.facts['Version'],
  });
  await clickSelector(discA, '.disc-back');
  await until('A returned to Discover List view after initial 1 check', () => evalIn(discA, `!!document.querySelector('.disc-table')`), 10_000);

  // Check initial count 1 on B from first display BEFORE B installs (List + details + maker & version hash).
  await discB.send('Page.bringToFront');
  const listBeforeAdd = await observeListCountUntil(
    discB, probeDwappId, '1', 'B List view first-display count for Count probe',
    { sinceIndex: 0, timeoutMs: 30_000, refreshIntervalMs: 4500 },
  );
  evidence.preJoinListSamples = listBeforeAdd.samples;
  check('B List view from first display never shows 0/Nobody sharing and reaches 1',
    listBeforeAdd.cell === '1' && !listBeforeAdd.samples.some(isZeroSharingText), listBeforeAdd);

  const detailBeforeAddSince = discB.observer.discoverDetailEvents.length;
  await clickSelector(discB, `tr[data-key="${probeDwappId}"] .disc-tile-open`);
  const detailBeforeAdd = await observeDetailStatsUntil(
    discB,
    (stats) => statParts(stats).includes('1 person sharing'),
    'B detail page first-display count for Count probe',
    { sinceIndex: detailBeforeAddSince },
  );
  const bInitialIdentity = await verifyDiscoverDetailIdentity(discB, {
    expectedTitle: 'Count probe',
    expectedMakerText: expectedAMakerOnB,
    expectedDid: didA,
    expectedHash: probeHash,
    label: 'B initial detail identity before installing',
  });
  const addEnabledBefore = await until('Add to Library enabled on Count probe details', () => evalIn(discB,
    `document.querySelector('.disc-page .disc-panel .disc-primary:enabled')?.textContent?.trim() === 'Add to Library'`), 15_000);
  evidence.preJoinDetailSamples = detailBeforeAdd.samples;
  check('B detail page from first display never shows 0/Nobody sharing and shows 1 person sharing, matching maker/hash, and Add to Library',
    statParts(detailBeforeAdd.stats).includes('1 person sharing')
    && !detailBeforeAdd.samples.some(isZeroSharingText)
    && bInitialIdentity.tech.facts['Made by'] === didA
    && bInitialIdentity.tech.facts['Version'] === probeHash
    && addEnabledBefore === true,
    { detailBeforeAdd, bInitialIdentity });

  // Copy link twice while connected -> verify "Link copied." before closing each time,
  // then wait for a fresh heard read and re-check BOTH visible and background counts stay 1.
  const copyStatuses = [];
  const detailAfterCopySince = discB.observer.discoverDetailEvents.length;
  for (let i = 0; i < 2; i += 1) {
    await discB.send('Page.bringToFront');
    await clickSelector(discB, '[data-share-open]');
    await until('Share link dialog open', () => evalIn(discB, `!!document.querySelector('dialog.disc-share-dialog[open]')`), 10_000);
    await clickButton(discB, 'Copy link', 'dialog.disc-share-dialog[open]');
    const copyStatus = await until(`Copy link confirmation (${i + 1}/2)`, () => evalIn(discB, `(() => {
      const s = document.querySelector('dialog.disc-share-dialog[open] .disc-share-status')?.textContent?.trim() ?? '';
      return s || null;
    })()`), 10_000);
    if (copyStatus !== 'Link copied.') {
      throw new Error(`Copy link ${i + 1}/2 did not report "Link copied.": ${JSON.stringify(copyStatus)}`);
    }
    copyStatuses.push(copyStatus);
    await clickSelector(discB, 'dialog.disc-share-dialog[open] button[aria-label="Close"]');
    await until('Share link dialog closed', () => evalIn(discB, `!document.querySelector('dialog.disc-share-dialog[open]')`), 10_000);
  }
  await waitForFreshHeardOnPage(discB, 'B detail page fresh heard read after Copy link');
  const visibleAfterLinks = await observeDetailStatsUntil(
    discB,
    (stats) => statParts(stats).includes('1 person sharing'),
    'B detail page visible count stays 1 person sharing after Copy link',
    { sinceIndex: detailAfterCopySince, timeoutMs: 15_000 },
  );
  const heardAfterLinks = await requireHeardApps(peerB.ctx.page, 'B heard after link copies');
  const heardRowAfterLinks = heardAfterLinks.find((r) =>
    r.dwapp_id === probeDwappId && r.publisher === didA && r.version_id === probeHash);
  const countAfterLinks = heardRowAfterLinks?.peopleSharing;
  check('Opening/copying link twice confirms "Link copied." each time and keeps visible and background sharing count at 1 for the same release',
    copyStatuses.length === 2
    && copyStatuses.every((s) => s === 'Link copied.')
    && statParts(visibleAfterLinks.stats).includes('1 person sharing')
    && !visibleAfterLinks.samples.some(isZeroSharingText)
    && countAfterLinks === 1,
    { copyStatuses, visibleAfterLinks, countAfterLinks });

  // 3. B adds Count probe, verifies installed hash + default saved data, and verifies 1 -> 2 on BOTH A and B.
  await clickButton(discB, 'Add to Library', '.disc-page .disc-panel');
  await until('B installed Count probe and sees Open', () => evalIn(discB,
    `document.querySelector('.disc-page .disc-panel .disc-primary:enabled')?.textContent?.trim() === 'Open'`), 30_000);
  const bAppsAfterProbe = await requireAppsList(peerB.ctx.page, 'B apps after installing Count probe');
  const bProbeMatches = bAppsAfterProbe.filter((a) => a.dweb?.dwapp_id === probeDwappId);
  const bProbeRecord = bProbeMatches[0];
  check('B has exactly one installed copy of Count probe matching A maker and exact version hash',
    bProbeMatches.length === 1
    && bProbeRecord?.dweb?.hash === probeHash
    && bProbeRecord?.dweb?.publisher === didA,
    { count: bProbeMatches.length, installedHash: bProbeRecord?.dweb?.hash, expectedHash: probeHash, publisher: bProbeRecord?.dweb?.publisher });

  const bProbeTab = await openAppTabWithFrameMonitor(
    peerB.ctx,
    bProbeRecord.id,
    () => clickButton(discB, 'Open', '.disc-page .disc-panel'),
    onStage,
  );
  try {
    const bSavedVal = await waitForCountProbeValue(bProbeTab, 'B Count probe settled initial value');
    check('B starts with default saved data and never receives A private saved data', bSavedVal === 'default', bSavedVal);
  } finally {
    await bProbeTab.close();
  }

  await discA.send('Page.bringToFront');
  const aCount2Since = discA.observer.discoverListEvents.length;
  const aCount2 = await observeListCountUntil(discA, probeDwappId, '2', 'A List view reaches 2 after B installs',
    { sinceIndex: aCount2Since, refreshIntervalMs: 3000 });
  check('A List view shows 2 people sharing after B installs', aCount2.cell === '2', aCount2);
  const aDetail2Since = discA.observer.discoverDetailEvents.length;
  await clickSelector(discA, `tr[data-key="${probeDwappId}"] .disc-tile-open`);
  const aDetail2 = await observeDetailStatsUntil(discA, (s) => statParts(s).includes('2 people sharing'),
    'A details shows 2 people sharing', { sinceIndex: aDetail2Since });
  const aDetail2Identity = await verifyDiscoverDetailIdentity(discA, {
    expectedTitle: 'Count probe',
    expectedMakerText: expectedAMakerOnA,
    expectedDid: didA,
    expectedHash: probeHash,
    label: 'A detail identity at count 2 after B installs',
  });
  check('A detail page shows "2 people sharing" with matching maker and version hash',
    statParts(aDetail2.stats).includes('2 people sharing')
    && aDetail2Identity.tech.facts['Made by'] === didA
    && aDetail2Identity.tech.facts['Version'] === probeHash,
    { aDetail2, aDetail2Identity });
  measuredCycle.push({
    step: 'after-b-install',
    listCount: Number(aCount2.cell),
    detailCount: 2,
    did: aDetail2Identity.tech.facts['Made by'],
    hash: aDetail2Identity.tech.facts['Version'],
  });
  await clickSelector(discA, '.disc-back');
  await until('A returned to Discover List view', () => evalIn(discA, `!!document.querySelector('.disc-table')`), 10_000);

  await discB.send('Page.bringToFront');
  const bList2Since = discB.observer.discoverListEvents.length;
  await clickSelector(discB, '.disc-back');
  await until('B returned to Discover List view', () => evalIn(discB, `!!document.querySelector('.disc-table')`), 10_000);
  const bCount2 = await observeListCountUntil(discB, probeDwappId, '2', 'B List view reaches 2 after B installs',
    { sinceIndex: bList2Since, refreshIntervalMs: 3000 });
  check('B List view shows 2 people sharing after B installs', bCount2.cell === '2', bCount2);
  const bDetail2Since = discB.observer.discoverDetailEvents.length;
  await clickSelector(discB, `tr[data-key="${probeDwappId}"] .disc-tile-open`);
  const bDetail2 = await observeDetailStatsUntil(discB, (s) => statParts(s).includes('2 people sharing'),
    'B details shows 2 people sharing', { sinceIndex: bDetail2Since });
  const bDetail2Identity = await verifyDiscoverDetailIdentity(discB, {
    expectedTitle: 'Count probe',
    expectedMakerText: expectedAMakerOnB,
    expectedDid: didA,
    expectedHash: probeHash,
    label: 'B detail identity at count 2 after B installs',
  });
  check('B detail page shows "2 people sharing" with matching maker and version hash',
    statParts(bDetail2.stats).includes('2 people sharing')
    && bDetail2Identity.tech.facts['Made by'] === didA
    && bDetail2Identity.tech.facts['Version'] === probeHash,
    { bDetail2, bDetail2Identity });

  // 3b. J18: Check 1 -> 2 -> 1 -> 2 on the SAME release (Count probe) with B STILL INSTALLED,
  //     using B stopping and resuming sharing via Network controls (NOT removal).
  const aDropSince = discA.observer.discoverListEvents.length;
  await timeStep('j18-b-stop-sharing', () => peerB.stopPeerNetwork());
  const bAppsWhileStopped = await requireAppsList(peerB.ctx.page, 'B apps while sharing stopped');
  check('B still has Count probe installed with same version hash after stopping peer network',
    bAppsWhileStopped.filter((a) =>
      a.id === bProbeRecord.id && a.dweb?.dwapp_id === probeDwappId && a.dweb?.hash === probeHash).length === 1);

  await discA.send('Page.bringToFront');
  const aDropTo1 = await observeListCountUntil(discA, probeDwappId, '1', 'A List view drops 2 -> 1 after B stops sharing',
    { sinceIndex: aDropSince, timeoutMs: 35_000, refreshIntervalMs: 3000 });
  const aDetailDropSince = discA.observer.discoverDetailEvents.length;
  await clickSelector(discA, `tr[data-key="${probeDwappId}"] .disc-tile-open`);
  const aDetailDropTo1 = await observeDetailStatsUntil(discA, (s) => statParts(s).includes('1 person sharing'),
    'A details drops to 1 person sharing after B stops sharing', { sinceIndex: aDetailDropSince });
  const aDetailDropIdentity = await verifyDiscoverDetailIdentity(discA, {
    expectedTitle: 'Count probe',
    expectedMakerText: expectedAMakerOnA,
    expectedDid: didA,
    expectedHash: probeHash,
    label: 'A detail identity at count 1 after B stops sharing',
  });
  check('On same release with B still installed, stopping sharing drops A count 2 -> 1 on List and details with matching maker/hash',
    aDropTo1.cell === '1'
    && statParts(aDetailDropTo1.stats).includes('1 person sharing')
    && aDetailDropIdentity.tech.facts['Made by'] === didA
    && aDetailDropIdentity.tech.facts['Version'] === probeHash,
    { list: aDropTo1, detail: aDetailDropTo1, identity: aDetailDropIdentity });
  measuredCycle.push({
    step: 'after-b-stop-sharing',
    listCount: Number(aDropTo1.cell),
    detailCount: 1,
    did: aDetailDropIdentity.tech.facts['Made by'],
    hash: aDetailDropIdentity.tech.facts['Version'],
  });
  await clickSelector(discA, '.disc-back');
  await until('A returned to List view before B resumes', () => evalIn(discA, `!!document.querySelector('.disc-table')`), 10_000);

  const aBackTo2Since = discA.observer.discoverListEvents.length;
  await timeStep('j18-b-resume-sharing', async () => {
    await peerB.startPeerNetwork();
    await waitForMutualLink(peerA, peerB, onStage, evidence);
  });
  const bAppsAfterResume = await requireAppsList(peerB.ctx.page, 'B apps after resuming sharing');
  check('B still holds the same single installed copy and hash of Count probe after resuming sharing',
    bAppsAfterResume.filter((a) =>
      a.id === bProbeRecord.id && a.dweb?.dwapp_id === probeDwappId && a.dweb?.hash === probeHash).length === 1);

  await discA.send('Page.bringToFront');
  const aBackTo2 = await observeListCountUntil(discA, probeDwappId, '2', 'A List view returns 1 -> 2 after B resumes sharing',
    { sinceIndex: aBackTo2Since, timeoutMs: 35_000, refreshIntervalMs: 3000 });
  const aDetailBackSince = discA.observer.discoverDetailEvents.length;
  await clickSelector(discA, `tr[data-key="${probeDwappId}"] .disc-tile-open`);
  const aDetailBackTo2 = await observeDetailStatsUntil(discA, (s) => statParts(s).includes('2 people sharing'),
    'A details returns to 2 people sharing after B resumes sharing', { sinceIndex: aDetailBackSince });
  const aDetailBackIdentity = await verifyDiscoverDetailIdentity(discA, {
    expectedTitle: 'Count probe',
    expectedMakerText: expectedAMakerOnA,
    expectedDid: didA,
    expectedHash: probeHash,
    label: 'A detail identity at count 2 after B resumes sharing',
  });
  check('On same release with B still installed, resuming sharing returns A count 1 -> 2 on List and details with matching maker/hash',
    aBackTo2.cell === '2'
    && statParts(aDetailBackTo2.stats).includes('2 people sharing')
    && aDetailBackIdentity.tech.facts['Made by'] === didA
    && aDetailBackIdentity.tech.facts['Version'] === probeHash,
    { list: aBackTo2, detail: aDetailBackTo2, identity: aDetailBackIdentity });
  measuredCycle.push({
    step: 'after-b-resume-sharing',
    listCount: Number(aBackTo2.cell),
    detailCount: 2,
    did: aDetailBackIdentity.tech.facts['Made by'],
    hash: aDetailBackIdentity.tech.facts['Version'],
  });
  await clickSelector(discA, '.disc-back');
  await until('A returned to List view after 1-2-1-2 check', () => evalIn(discA, `!!document.querySelector('.disc-table')`), 10_000);
  const measuredListSeq = measuredCycle.map((s) => s.listCount);
  const measuredDetailSeq = measuredCycle.map((s) => s.detailCount);
  evidence.sameReleaseCycle = {
    dwappId: probeDwappId,
    did: didA,
    hash: probeHash,
    bInstalledHash: bProbeRecord.dweb.hash,
    measuredListSeq,
    measuredDetailSeq,
    steps: measuredCycle,
    bStillInstalled: true,
  };
  check('Measured same-release cycle sequence is 1 -> 2 -> 1 -> 2 with matching maker and version hash at every step',
    JSON.stringify(measuredListSeq) === JSON.stringify([1, 2, 1, 2])
    && JSON.stringify(measuredDetailSeq) === JSON.stringify([1, 2, 1, 2])
    && measuredCycle.every((s) => s.did === didA && s.hash === probeHash),
    evidence.sameReleaseCycle);

  // 3c. Verify "unknown while unverified" on BOTH List view AND details from FIRST DISPLAY
  //     (no reload before sampling; recording armed on `document` immediately before navigation;
  //     EVERY recorded unverified count must be unknown; reject 0 and any wrong positive count like 1).
  const coldCheckId = await importAppFiles(peerA, {
    name: 'Cold unverified check',
    files: { 'index.html': '<!doctype html><title>Cold unverified check</title><h1>Cold</h1>' },
  });
  await refreshLibraryPage(libA);
  const { app: coldShared } = await shareAppInLibrary(peerA, libA, coldCheckId, {}, onStage);
  const coldDwappId = coldShared.dweb.dwapp_id;

  // Wait until B's peer mesh has heard the signed card before pausing A (do NOT reload List first).
  await until('B mesh hears cold release signed card', async () => {
    const heard = await requireHeardApps(peerB.ctx.page, 'B heard cold card');
    return heard.some((r) => r.dwapp_id === coldDwappId);
  }, 25_000);

  const offACold = await attachOffscreen(peerA.ctx);
  let discBCold = null;
  try {
    await offACold.send('Debugger.enable');
    await offACold.send('Debugger.pause');
    const unverifiedListSamples = [];
    const unverifiedDetailSamples = [];
    try {
      // Open a fresh Discover List page while A is ALREADY paused, with DOM observer
      // observing `document` immediately BEFORE navigation so the very first rendered cell is recorded.
      discBCold = await openDiscover(peerB, { layout: 'list' });
      let coldListCursor = 0;
      const drainColdList = () => {
        const events = discBCold.observer.discoverListEvents;
        while (coldListCursor < events.length) {
          const ev = events[coldListCursor];
          coldListCursor += 1;
          if (ev.key !== coldDwappId) continue;
          if (unverifiedListSamples.length === 0 || unverifiedListSamples[unverifiedListSamples.length - 1] !== ev.cell) {
            unverifiedListSamples.push(ev.cell);
          }
          if (!isCheckingOrCouldNotCheck(ev.cell)) {
            throw new Error(`Unexpected count in List view while unverified (expected Checking or Could not check): ${JSON.stringify(unverifiedListSamples)}`);
          }
        }
      };
      const unverifiedList = await until('Unverified release renders Checking or Could not check from first display in List view', async () => {
        drainColdList();
        const cell = await evalIn(discBCold, `document.querySelector('tr[data-key="${coldDwappId}"] td:nth-child(3)')?.textContent?.trim() ?? null`);
        if (cell !== null) {
          if (unverifiedListSamples.length === 0 || unverifiedListSamples[unverifiedListSamples.length - 1] !== cell) {
            unverifiedListSamples.push(cell);
          }
          if (!isCheckingOrCouldNotCheck(cell)) {
            throw new Error(`Unexpected count in List view while unverified (expected Checking or Could not check): ${JSON.stringify(unverifiedListSamples)}`);
          }
        }
        if (!isCheckingOrCouldNotCheck(cell)) return null;
        const heard = await requireHeardApps(peerB.ctx.page, 'B heard while A paused');
        const row = heard.find((r) => r.dwapp_id === coldDwappId);
        return row?.peopleSharing === null ? { cell, count: row.peopleSharing } : null;
      }, 20_000);
      drainColdList();
      check('Every recorded unverified List cell from first display is Checking or Could not check (never blank, 0, Nobody sharing now, Unavailable, or wrong positive)',
        unverifiedList.count === null
        && isCheckingOrCouldNotCheck(unverifiedList.cell)
        && unverifiedListSamples.length >= 1
        && unverifiedListSamples.every((s) => isCheckingOrCouldNotCheck(s)),
        { unverifiedList, unverifiedListSamples });

      // ALSO open details while A's offscreen host is STILL paused (observer already active BEFORE click!).
      const coldDetailStartIdx = discBCold.observer.discoverDetailEvents.length;
      await clickSelector(discBCold, `tr[data-key="${coldDwappId}"] .disc-tile-open`);
      await until('Cold release detail page mounted while unverified', () => evalIn(discBCold,
        `document.querySelector('.disc-page .disc-app-title')?.textContent?.trim() === 'Cold unverified check'`), 10_000);
      const isValidUnverifiedDetail = (stats, offer) =>
        isCheckingOrCouldNotCheck(statParts(stats)[0] ?? '')
        && !hasAnySharingCountText(stats)
        && !hasAnySharingCountText(offer)
        && !/unavailable/i.test(stats)
        && !/unavailable/i.test(offer);
      for (let i = 0; i < 5; i += 1) {
        const detailSnap = await evalIn(discBCold, `({
          stats: document.querySelector('.disc-page .disc-stats')?.textContent?.trim() ?? '',
          offer: document.querySelector('.disc-page .disc-offer')?.textContent?.trim() ?? '',
        })`);
        if (unverifiedDetailSamples.length === 0
            || unverifiedDetailSamples[unverifiedDetailSamples.length - 1].stats !== detailSnap.stats
            || unverifiedDetailSamples[unverifiedDetailSamples.length - 1].offer !== detailSnap.offer) {
          unverifiedDetailSamples.push(detailSnap);
        }
        if (!isValidUnverifiedDetail(detailSnap.stats, detailSnap.offer)) {
          throw new Error(`Unexpected count in details while unverified (expected Checking or Could not check): ${JSON.stringify(detailSnap)}`);
        }
        await sleep(120);
      }
      const observedColdDetails = discBCold.observer.discoverDetailEvents.slice(coldDetailStartIdx);
      for (const ev of observedColdDetails) {
        if (!isValidUnverifiedDetail(ev.stats, ev.offer)) {
          throw new Error(`Unexpected count observed by DOM observer in details while unverified: ${JSON.stringify(ev)}`);
        }
      }
      check('Every recorded unverified detail sample (observer + timed polls) shows Checking or Could not check only, rejecting blank, 0, Nobody sharing now, Unavailable, and wrong positive counts',
        unverifiedDetailSamples.length >= 1
        && observedColdDetails.length >= 1
        && unverifiedDetailSamples.every((s) => isValidUnverifiedDetail(s.stats, s.offer))
        && observedColdDetails.every((s) => isValidUnverifiedDetail(s.stats, s.offer)),
        { unverifiedDetailSamples, observedColdDetails });
      await clickSelector(discBCold, '.disc-back');
      await until('B returned to List view after unverified details check', () => evalIn(discBCold, `!!document.querySelector('.disc-table')`), 10_000);
    } finally {
      await offACold.send('Debugger.resume').catch(() => {});
      await offACold.send('Debugger.disable').catch(() => {});
    }

    // Resume A and keep ALL observations across refreshes from index 0 until List reaches 1 and details reaches 1 person sharing.
    const coldListResolved = await observeListCountUntil(discBCold, coldDwappId, '1',
      'Cold release List view resolves unknown -> 1', { sinceIndex: 0, timeoutMs: 25_000, refreshIntervalMs: 3000 });
    const coldResolveDetailSince = discBCold.observer.discoverDetailEvents.length;
    await clickSelector(discBCold, `tr[data-key="${coldDwappId}"] .disc-tile-open`);
    const coldDetailResolved = await observeDetailStatsUntil(discBCold, (s) => statParts(s).includes('1 person sharing'),
      'Cold release details resolves unknown -> 1 person sharing', { sinceIndex: coldResolveDetailSince });
    check('After verification resumes, unknown count resolves cleanly to 1 on List and details with no false zero across entire history',
      coldListResolved.cell === '1'
      && statParts(coldDetailResolved.stats).includes('1 person sharing')
      && !coldListResolved.samples.some(isZeroSharingText)
      && !coldDetailResolved.samples.some(isZeroSharingText),
      { coldListResolved, coldDetailResolved });
  } finally {
    if (discBCold) await discBCold.close().catch(() => {});
    offACold.close();
  }

  // Return primary discB to List view for J19 checks.
  await discB.send('Page.bringToFront');
  await clickSelector(discB, '.disc-back');
  await until('B returned to Discover List view for J19', () => evalIn(discB, `!!document.querySelector('.disc-table')`), 10_000);

  // Prepare a tiny app on B ("Hold lane beacon") used to deterministically hold A's
  // publication lane via real install-address retrieval while B's offscreen is paused
  // (zero reliance on file size or arbitrary sleep timing).
  const beaconId = await importAppFiles(peerB, {
    name: 'Hold lane beacon',
    files: { 'index.html': '<!doctype html><title>Hold lane beacon</title><h1>Beacon</h1>' },
  });
  const libB = await openLibrary(peerB);
  const { app: beaconShared } = await shareAppInLibrary(peerB, libB, beaconId, {}, onStage);
  const beaconAddress = formatDwappUri({ did: peerB.getDid(), hash: beaconShared.dweb.hash });

  // 4. J19: Attach ONE persistent offscreen log monitor on A through ALL J19 work
  //    and through the final peer checks (never stop counting after a fixed 1200ms).
  const offA = await attachOffscreen(peerA.ctx);
  try {
    const countAOffscreen = (needle) => offA.logs.filter((l) => l.text.includes(needle)).length;

    await peerA.lockViaHomeRail();
    await discA.send('Page.bringToFront');
    await until('A Discover remains visible while locked', () => evalIn(discA,
      `!document.querySelector('.gate-card') && !!document.querySelector('tr[data-key="${probeDwappId}"]')`), 10_000);
    check('Discover stays usable while vault is locked', true);

    await libA.send('Page.bringToFront');
    await until('A Library remains visible while locked', () => evalIn(libA,
      `!document.querySelector('.gate-card') && !!document.querySelector('.library-card[data-app-id="${probeAppId}"]')`), 10_000);
    const aLockedAppTab = await openAppTabWithFrameMonitor(
      peerA.ctx,
      probeAppId,
      () => clickSelector(libA, `.library-card[data-app-id="${probeAppId}"] .library-open`),
      onStage,
    );
    try {
      const lockedAppText = await waitForCountProbeValue(aLockedAppTab, 'Count probe runs and loads saved value while locked');
      check('Opening an app stays allowed while vault is locked (and loads saved value, not loading)',
        lockedAppText === 'A-private-setting', lockedAppText);
    } finally {
      await aLockedAppTab.close();
    }

    // 4b. Removing an UNSHARED local app stays allowed while locked (no passphrase prompt).
    await openRemoveDialogFromLibrary(libA, localScratchId);
    await clickButton(libA, 'Remove', 'dialog.library-remove[open]');
    const unsharedRemoved = await until('Unshared local app removed while locked', () => evalIn(libA,
      `!document.querySelector('.library-card[data-app-id="${localScratchId}"]') && !document.querySelector('.vault-prompt-card')`), 15_000);
    check('Removing an unshared local app stays allowed while vault is locked', Boolean(unsharedRemoved));

    // 4c. Removing a SHARED release while locked requires unlock; Cancel checks BOTH peers:
    //     A still holds and serves the release, and B keeps its copy and still sees count 2.
    const unshareLogsBeforeCancel = countAOffscreen('unshared app "Count probe"');
    await openRemoveDialogFromLibrary(libA, probeAppId);
    await clickButton(libA, 'Remove', 'dialog.library-remove[open]');
    const removePrompt = await until('Unlock to remove prompt shown for shared app', () => evalIn(libA,
      `document.querySelector('.vault-prompt-backdrop')?.getAttribute('aria-label') || (document.querySelector('.vault-prompt-card') ? 'prompt' : null)`), 10_000);
    check('Removing a shared release while locked asks to unlock',
      String(removePrompt).includes('Unlock to remove'), removePrompt);
    await clickButton(libA, 'Cancel', '.vault-prompt-actions');
    await until('Unlock to remove prompt dismissed', () => evalIn(libA, `!document.querySelector('.vault-prompt-card')`), 10_000);

    const [aAppsAfterCancelRemove, aInfoAfterCancelRemove, bAppsAfterCancelRemove] = await Promise.all([
      requireAppsList(peerA.ctx.page, 'A apps after cancelling locked remove'),
      requireDistributedInfo(peerA.ctx.page, 'A info after cancelling locked remove'),
      requireAppsList(peerB.ctx.page, 'B apps after A cancels locked remove'),
    ]);
    const aProbeAfterCancel = aAppsAfterCancelRemove.filter((a) => a.id === probeAppId);
    const aStillServing = aInfoAfterCancelRemove.running === true
      && Array.isArray(aInfoAfterCancelRemove.announcedHashes)
      && aInfoAfterCancelRemove.announcedHashes.includes(probeHash);
    const bStillHasCopy = bAppsAfterCancelRemove.filter((a) => a.id === bProbeRecord.id && a.dweb?.dwapp_id === probeDwappId).length === 1;
    await discB.send('Page.bringToFront');
    await refreshDiscover(discB);
    const bListCountAfterCancel = await evalIn(discB, `document.querySelector('tr[data-key="${probeDwappId}"] td:nth-child(3)')?.textContent?.trim() ?? null`);
    const unshareLogsAfterCancel = countAOffscreen('unshared app "Count probe"') - unshareLogsBeforeCancel;
    check('Cancelling locked Remove keeps A serving the release and keeps B copy with count 2',
      aProbeAfterCancel.length === 1
      && aProbeAfterCancel[0].shared === true
      && aProbeAfterCancel[0].dweb?.dwapp_id === probeDwappId
      && aStillServing === true
      && unshareLogsAfterCancel === 0
      && bStillHasCopy === true
      && bListCountAfterCancel === '2',
      { aStillServing, unshareLogsAfterCancel, bStillHasCopy, bListCountAfterCancel });

    // 5. J19: Unlock A, deterministically hold Share of "Midflight share" pending via
    //    the publication lane (no reliance on file size), confirm pending before AND after
    //    locking from Tab 2, verify hold cancellation result, and keep counting completions
    //    through B's peer verification and the end of the scenario.
    await openShareDialogFromLibrary(libA, midflightShareId);
    await clickSelector(libA, 'dialog.library-share[open] .library-publish');
    await peerA.unlockViaPrompt(libA);
    // Confirm unlocking did not auto-publish Midflight share.
    const aAppsBeforeMidflight = await requireAppsList(peerA.ctx.page, 'A apps before midflight share');
    const preMidflightRec = aAppsBeforeMidflight.find((a) => a.id === midflightShareId);
    check('Unlocking prompt did not auto-publish Midflight share',
      Boolean(preMidflightRec) && !preMidflightRec.shared && !preMidflightRec.dweb?.dwapp_id);

    await openShareDialogFromLibrary(libA, midflightShareId);
    await until('Midflight share submit enabled', () => evalIn(libA,
      `!!document.querySelector('dialog.library-share[open] .library-publish:not(:disabled)')`), 10_000);

    const shareLogPrefix = 'shared app "Midflight share"';
    const midflightShareLogsBefore = countAOffscreen(shareLogPrefix);
    const midflightShareRpcBefore = libA.observer.rpcEvents.length;

    const shareHold = await withHeldPublicationLane(peerA, peerB, beaconAddress, 'midflight-share', async () => {
      await clickSelector(libA, 'dialog.library-share[open] .library-publish');
      const pendingUi = await until('Midflight share accepted and pending', async () => {
        const dlg = await evalIn(libA, `(() => {
          const d = document.querySelector('dialog.library-share[open]');
          if (!d) return { closed: true };
          const submit = d.querySelector('.library-publish');
          const cancel = [...d.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Cancel');
          return { closed: false, submitDisabled: submit?.disabled === true, cancelDisabled: cancel?.disabled === true };
        })()`);
        if (dlg.closed) return { tooFast: true };
        const inFlight = libA.observer.inFlightRpcCount('dweb/base/share-app');
        return dlg.submitDisabled && dlg.cancelDisabled && inFlight >= 1 ? { tooFast: false, dlg, inFlight } : null;
      }, 10_000);

      const appsBeforeLock = await requireAppsList(peerA.ctx.page, 'A apps while Share pending');
      const recBeforeLock = appsBeforeLock.find((a) => a.id === midflightShareId);
      let lockedWhilePending = false;
      if (!pendingUi.tooFast && !recBeforeLock?.shared && !recBeforeLock?.dweb?.dwapp_id) {
        await clickSelector(peerA.ctx.page, '.home-rail-lock');
        await until('Vault locked while Share is still pending', async () => {
          const r = await rpc(peerA.ctx.page, { type: 'state/get' });
          if (r?.code === 'vault-authority-channel-lost') return false;
          if (r?.ok !== true || !r.state) {
            throw new Error(`A state during pending Share lock: failed state/get (${JSON.stringify(r)})`);
          }
          return r.state.vault?.locked === true;
        }, 15_000);
        const [appsAtLock, dlgOpenAtLock] = await Promise.all([
          requireAppsList(peerA.ctx.page, 'A apps right after lock during Share'),
          evalIn(libA, `!!document.querySelector('dialog.library-share[open]')`),
        ]);
        const recAtLock = appsAtLock.find((a) => a.id === midflightShareId);
        const inFlightAtLock = libA.observer.inFlightRpcCount('dweb/base/share-app');
        lockedWhilePending = dlgOpenAtLock === true && inFlightAtLock >= 1 && !recAtLock?.shared && !recAtLock?.dweb?.dwapp_id;
      }
      return { lockedWhilePending };
    });

    check('Midflight share lane hold cancelled cleanly without installing beacon on A',
      shareHold.cancelReply?.ok === true
      && shareHold.holdResult?.ok === false
      && shareHold.holdResult?.code === 'install-cancelled',
      { cancelReply: shareHold.cancelReply, holdResult: shareHold.holdResult });
    if (!shareHold.bodyResult.lockedWhilePending) {
      evidence.midflightShareUntested = 'Share completed before lock could be confirmed while pending (journeys.md:154)';
      throw new Error(evidence.midflightShareUntested);
    }
    check('Vault locked while accepted Share was still pending', shareHold.bodyResult.lockedWhilePending === true);

    await waitForObservedRpc(libA, 'dweb/base/share-app', midflightShareRpcBefore, 'Midflight share RPC settled cleanly', {
      timeoutMs: 45_000,
    });
    const visibleShareNotice = await until('Midflight share visible completion notice in Library', () => evalIn(libA, `(() => {
      if (document.querySelector('dialog.library-share[open]')) return null;
      const n = document.querySelector('.library-notice')?.textContent?.trim() ?? '';
      return n === 'Shared Midflight share.' ? n : null;
    })()`), 45_000);
    const [stAfterShare, appsAfterShare] = await Promise.all([
      requireState(peerA.ctx.page, 'A state after midflight share'),
      requireAppsList(peerA.ctx.page, 'A apps after midflight share'),
    ]);
    const sharedRecMatches = appsAfterShare.filter((a) => a.id === midflightShareId);
    const sharedRec = sharedRecMatches[0];
    const midflightDwappId = sharedRec?.dweb?.dwapp_id ?? null;
    const midflightHash = sharedRec?.dweb?.hash ?? null;
    const midflightSeqAtCompletion = sharedRec?.dweb?.seq;

    // Confirm B hears the mid-flight shared app (exact count 1), THEN check completion count === 1.
    await discB.send('Page.bringToFront');
    const bHeardMidflight = await until('B hears app shared during mid-flight lock', async () => {
      await refreshDiscover(discB);
      const heard = await requireHeardApps(peerB.ctx.page, 'B heard midflight share');
      const matches = heard.filter((r) => r.dwapp_id === midflightDwappId);
      if (matches.length > 1) throw new Error(`Duplicate midflight share heard on B: ${matches.length}`);
      const rowVisible = await evalIn(discB, `!!document.querySelector('tr[data-key="${midflightDwappId}"]')`);
      return matches.length === 1 && rowVisible ? matches[0] : null;
    }, 30_000);
    const midflightCompletionsAfterB = countAOffscreen(shareLogPrefix) - midflightShareLogsBefore;
    evidence.midflightShareCompletions = midflightCompletionsAfterB;
    check('Accepted Share completes exactly once with visible notice and reaches B despite lock while pending',
      stAfterShare.vault?.locked === true
      && visibleShareNotice === 'Shared Midflight share.'
      && sharedRecMatches.length === 1
      && sharedRec.shared === true
      && Boolean(midflightDwappId)
      && Boolean(bHeardMidflight)
      && midflightCompletionsAfterB === 1,
      { visibleShareNotice, midflightCompletionsAfterB, midflightDwappId, midflightSeqAtCompletion });

    // 5b. While A is still locked, attempting a new publication ("Post lock app") with a
    //     distinct draft name must be blocked with unlock prompt; unlocking must NOT publish
    //     it on A or B, must preserve the draft name, and must require a second explicit Share.
    const postLockDraftName = 'Post lock app draft';
    const postLockLogsBefore = countAOffscreen('shared app "Post lock app');
    const knownADwappIds = new Set([probeDwappId, coldDwappId, midflightDwappId]);

    await openShareDialogFromLibrary(libA, postLockAppId);
    await invoke(libA, `function(value) {
      const input = document.querySelector('dialog.library-share[open] input[type="text"]');
      if (!input) throw new Error('missing share name input for Post lock app');
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }`, [postLockDraftName]);
    await clickSelector(libA, 'dialog.library-share[open] .library-publish');
    const postLockPrompt = await until('New share while locked requires unlock', () => evalIn(libA,
      `document.querySelector('.vault-prompt-backdrop')?.getAttribute('aria-label') || null`), 10_000);
    check('New publication while locked is blocked and asks to unlock',
      String(postLockPrompt).includes('Unlock to share'), postLockPrompt);

    await peerA.unlockViaPrompt(libA);
    // Watch BOTH A and B through unlock to ensure Post lock app is NOT auto-published.
    const postLockPollDeadline = Date.now() + 2500;
    let postLockPolls = 0;
    while (Date.now() < postLockPollDeadline) {
      const [aAppsWatch, bHeardWatch] = await Promise.all([
        requireAppsList(peerA.ctx.page, 'A apps watching Post lock app after unlock'),
        requireHeardApps(peerB.ctx.page, 'B heard watching Post lock app after unlock'),
      ]);
      const postRec = aAppsWatch.find((a) => a.id === postLockAppId);
      if (!postRec) throw new Error('Post lock app missing on A after unlock');
      if (postRec.shared || postRec.dweb?.dwapp_id) {
        throw new Error(`Post lock app auto-published on A after unlock: ${JSON.stringify(postRec.dweb)}`);
      }
      if (countAOffscreen('shared app "Post lock app') > postLockLogsBefore) {
        throw new Error('A offscreen logged unexpected Post lock app publication after unlock');
      }
      const unexpectedFromA = bHeardWatch.filter((r) =>
        r.publisher === peerA.getDid() && !knownADwappIds.has(r.dwapp_id));
      if (unexpectedFromA.length > 0) {
        throw new Error(`B heard unexpected Post lock app publication after A unlocked: ${JSON.stringify(unexpectedFromA)}`);
      }
      postLockPolls += 1;
      await sleep(250);
    }
    check('Unlocking A does not publish Post lock app on A or B across bounded watch window',
      postLockPolls >= 5, { postLockPolls });

    // Reopen Share dialog for Post lock app -> verify saved draft name survived unlock, then explicitly Share.
    await openShareDialogFromLibrary(libA, postLockAppId);
    const retainedPostLockDraft = await until('Post lock app Share dialog retains draft name after unlock', () => evalIn(libA,
      `document.querySelector('dialog.library-share[open] input[type="text"]')?.value ?? null`), 10_000);
    check('Post lock app Share draft survives unlock before second explicit Share',
      retainedPostLockDraft === postLockDraftName, { retainedPostLockDraft, postLockDraftName });

    await clickSelector(libA, 'dialog.library-share[open] .library-publish');
    const postLockNotice = await until('Post lock app explicit second Share completes', () => evalIn(libA, `(() => {
      if (document.querySelector('dialog.library-share[open]')) return null;
      const n = document.querySelector('.library-notice')?.textContent?.trim() ?? '';
      return n === 'Shared ${postLockDraftName}.' ? n : null;
    })()`), 45_000);
    const aAppsAfterPostLock = await requireAppsList(peerA.ctx.page, 'A apps after explicit Post lock app share');
    const postLockSharedRec = aAppsAfterPostLock.find((a) => a.id === postLockAppId);
    const postLockDwappId = postLockSharedRec?.dweb?.dwapp_id ?? null;
    const bHeardPostLock = await until('B hears explicitly shared Post lock app draft', async () => {
      const heard = await requireHeardApps(peerB.ctx.page, 'B heard Post lock app');
      return heard.find((r) => r.dwapp_id === postLockDwappId && r.name === postLockDraftName) ?? null;
    }, 30_000);
    check('Second explicit Share publishes Post lock app draft once and reaches B',
      postLockNotice === `Shared ${postLockDraftName}.`
      && postLockSharedRec?.shared === true
      && Boolean(postLockDwappId)
      && Boolean(bHeardPostLock)
      && countAOffscreen(`shared app "${postLockDraftName}"`) - postLockLogsBefore === 1,
      { postLockNotice, postLockDwappId });

    // 6. J19: Deterministically hold Remove/withdrawal of "Count probe" pending via the
    //    publication lane (no sleep(30) guess), confirm pending before AND after locking
    //    from Tab 2, verify hold cancellation result, and keep counting completions through
    //    all final peer checks.
    await openRemoveDialogFromLibrary(libA, probeAppId);
    await until('Remove confirm button visible', () => evalIn(libA,
      `[...document.querySelectorAll('dialog.library-remove[open] button')].some((b) => b.textContent.trim() === 'Remove' && !b.disabled)`), 10_000);

    const unshareLogPrefix = 'unshared app "Count probe"; unserved:true';
    const unshareLogsBefore = countAOffscreen(unshareLogPrefix);
    const removeRpcBefore = libA.observer.rpcEvents.length;

    const removeHold = await withHeldPublicationLane(peerA, peerB, beaconAddress, 'midflight-remove', async () => {
      await clickButton(libA, 'Remove', 'dialog.library-remove[open]');
      const pendingUi = await until('Midflight remove accepted and pending', async () => {
        const snap = await evalIn(libA, `(() => {
          const dlgOpen = !!document.querySelector('dialog.library-remove[open]');
          const card = document.querySelector('.library-card[data-app-id="${probeAppId}"]');
          const openDisabled = card?.querySelector('.library-open')?.disabled === true;
          return { dlgOpen, cardPresent: !!card, openDisabled };
        })()`);
        if (!snap.cardPresent) return { tooFast: true };
        const inFlight = libA.observer.inFlightRpcCount('apps/delete');
        return !snap.dlgOpen && snap.cardPresent && snap.openDisabled && inFlight >= 1
          ? { tooFast: false, snap, inFlight } : null;
      }, 10_000);

      const appsBeforeLock = await requireAppsList(peerA.ctx.page, 'A apps while Remove pending');
      let lockedWhilePending = false;
      if (!pendingUi.tooFast && appsBeforeLock.some((a) => a.id === probeAppId)) {
        await clickSelector(peerA.ctx.page, '.home-rail-lock');
        await until('Vault locked while Remove is still pending', async () => {
          const r = await rpc(peerA.ctx.page, { type: 'state/get' });
          if (r?.code === 'vault-authority-channel-lost') return false;
          if (r?.ok !== true || !r.state) {
            throw new Error(`A state during pending Remove lock: failed state/get (${JSON.stringify(r)})`);
          }
          return r.state.vault?.locked === true;
        }, 15_000);
        const [appsAtLock, cardAtLock] = await Promise.all([
          requireAppsList(peerA.ctx.page, 'A apps right after lock during Remove'),
          evalIn(libA, `!!document.querySelector('.library-card[data-app-id="${probeAppId}"]')`),
        ]);
        const inFlightAtLock = libA.observer.inFlightRpcCount('apps/delete');
        lockedWhilePending = appsAtLock.some((a) => a.id === probeAppId) && cardAtLock === true && inFlightAtLock >= 1;
      }
      return { lockedWhilePending };
    });

    check('Midflight remove lane hold cancelled cleanly without installing beacon on A',
      removeHold.cancelReply?.ok === true
      && removeHold.holdResult?.ok === false
      && removeHold.holdResult?.code === 'install-cancelled',
      { cancelReply: removeHold.cancelReply, holdResult: removeHold.holdResult });
    if (!removeHold.bodyResult.lockedWhilePending) {
      evidence.midflightRemoveUntested = 'Removal completed before lock could be confirmed while pending (journeys.md:154)';
      throw new Error(evidence.midflightRemoveUntested);
    }
    check('Vault locked while accepted Remove was still pending', removeHold.bodyResult.lockedWhilePending === true);

    await waitForObservedRpc(libA, 'apps/delete', removeRpcBefore, 'Midflight remove RPC settled cleanly', {
      timeoutMs: 45_000,
    });
    const cardRemovedUi = await until('Count probe card removed from A Library UI', () => evalIn(libA,
      `!document.querySelector('.library-card[data-app-id="${probeAppId}"]')`), 45_000);
    const [stAfterRemove, appsAfterRemove, aInfoAfterRemove, bInfoAfterRemove] = await Promise.all([
      requireState(peerA.ctx.page, 'A state after midflight remove'),
      requireAppsList(peerA.ctx.page, 'A apps after midflight remove'),
      requireDistributedInfo(peerA.ctx.page, 'A info after midflight remove'),
      requireDistributedInfo(peerB.ctx.page, 'B info after A midflight remove'),
    ]);
    const aRunningWithoutProbe = aInfoAfterRemove.running === true
      && Array.isArray(aInfoAfterRemove.announcedHashes)
      && !aInfoAfterRemove.announcedHashes.includes(probeHash);
    const bStillAnnouncingProbe = bInfoAfterRemove.running === true
      && Array.isArray(bInfoAfterRemove.announcedHashes)
      && bInfoAfterRemove.announcedHashes.includes(probeHash);
    check('Accepted withdrawal/removal finishes with visible card removal while vault stays locked, stops A announcing probeHash, and leaves B announcing probeHash',
      stAfterRemove.vault?.locked === true
      && cardRemovedUi === true
      && !appsAfterRemove.some((a) => a.id === probeAppId)
      && !appsAfterRemove.some((a) => a.dweb?.dwapp_id === beaconShared.dweb.dwapp_id)
      && aRunningWithoutProbe === true
      && bStillAnnouncingProbe === true,
      {
        cardRemovedUi,
        aRunning: aInfoAfterRemove.running,
        aAnnouncedHashes: aInfoAfterRemove.announcedHashes,
        bRunning: bInfoAfterRemove.running,
        bAnnouncedHashes: bInfoAfterRemove.announcedHashes,
        probeHash,
      });

    // Reopen A's Library to confirm Count probe stays gone.
    await refreshLibraryPage(libA);
    const aCardGone = await evalIn(libA, `!document.querySelector('.library-card[data-app-id="${probeAppId}"]')`);
    check('Removed release stays gone after reopening A Library', aCardGone === true);

    // Confirm B keeps its local copy and can still open it, AND B's visible count drops from 2 to 1.
    await discB.send('Page.bringToFront');
    const bDropAfterWithdrawSince = discB.observer.discoverListEvents.length;
    const bCountAfterAWithdraw = await observeListCountUntil(discB, probeDwappId, '1',
      'B List view count drops from 2 back to 1 after A withdraws',
      { sinceIndex: bDropAfterWithdrawSince, timeoutMs: 35_000, refreshIntervalMs: 3000 });
    check('Sharing count drops back from 2 to 1 on B after A withdraws',
      bCountAfterAWithdraw.cell === '1', bCountAfterAWithdraw);

    const bDetailWithdrawSince = discB.observer.discoverDetailEvents.length;
    await clickSelector(discB, `tr[data-key="${probeDwappId}"] .disc-tile-open`);
    const bDetailAfterWithdraw = await observeDetailStatsUntil(discB, (s) => statParts(s).includes('1 person sharing'),
      'B detail page shows 1 person sharing after A withdraws', { sinceIndex: bDetailWithdrawSince });
    const bWithdrawIdentity = await verifyDiscoverDetailIdentity(discB, {
      expectedTitle: 'Count probe',
      expectedMakerText: expectedAMakerOnB,
      expectedDid: didA,
      expectedHash: probeHash,
      label: 'B detail identity after A withdraws Count probe',
    });
    const bOpenAfterWithdraw = await until('B detail page shows enabled Open after A withdraws', () => evalIn(discB,
      `document.querySelector('.disc-page .disc-panel .disc-primary:enabled')?.textContent?.trim() === 'Open'`), 15_000);
    const [aInfoPostWithdraw, bInfoPostWithdraw] = await Promise.all([
      requireDistributedInfo(peerA.ctx.page, 'A info post-withdraw verification'),
      requireDistributedInfo(peerB.ctx.page, 'B info post-withdraw verification'),
    ]);
    check('B keeps its copy, remains the sole announced supplier of probeHash, and sees "1 person sharing" with Open after A withdraws',
      statParts(bDetailAfterWithdraw.stats).includes('1 person sharing')
      && bOpenAfterWithdraw === true
      && bWithdrawIdentity.tech.facts['Made by'] === didA
      && bWithdrawIdentity.tech.facts['Version'] === probeHash
      && aInfoPostWithdraw.running === true
      && Array.isArray(aInfoPostWithdraw.announcedHashes)
      && !aInfoPostWithdraw.announcedHashes.includes(probeHash)
      && bInfoPostWithdraw.running === true
      && Array.isArray(bInfoPostWithdraw.announcedHashes)
      && bInfoPostWithdraw.announcedHashes.includes(probeHash),
      {
        bDetailAfterWithdraw,
        aAnnouncedHashes: aInfoPostWithdraw.announcedHashes,
        bAnnouncedHashes: bInfoPostWithdraw.announcedHashes,
        probeHash,
      });

    // Confirm B can still run its copy after A's withdrawal (waiting past "loading").
    const bSurvivingTab = await openAppTabWithFrameMonitor(
      peerB.ctx,
      bProbeRecord.id,
      () => clickButton(discB, 'Open', '.disc-page .disc-panel'),
      onStage,
    );
    try {
      const text = await waitForCountProbeValue(bSurvivingTab, 'B surviving copy loads default after A withdrawal');
      check('B local copy still runs cleanly after A withdraws (settled value, not loading)', text === 'default', text);
    } finally {
      await bSurvivingTab.close();
    }

    // 7. Separate removal case (kept separate from the stop/resume sharing cycle above):
    //    B installs "Midflight share" (A sees 1 -> 2), then B removes its copy from Library (A sees 2 -> 1).
    await discB.send('Page.bringToFront');
    await clickSelector(discB, '.disc-back');
    await until('B returned to List view for Midflight share removal case', () => evalIn(discB, `!!document.querySelector('.disc-table')`), 10_000);
    await clickSelector(discB, `tr[data-key="${midflightDwappId}"] .disc-tile-open`);
    await until('B sees Add to Library for Midflight share', () => evalIn(discB,
      `document.querySelector('.disc-page .disc-panel .disc-primary:enabled')?.textContent?.trim() === 'Add to Library'`), 20_000);
    await clickButton(discB, 'Add to Library', '.disc-page .disc-panel');
    await until('B installed Midflight share', () => evalIn(discB,
      `document.querySelector('.disc-page .disc-panel .disc-primary:enabled')?.textContent?.trim() === 'Open'`), 30_000);

    await discA.send('Page.bringToFront');
    const aMid2Since = discA.observer.discoverListEvents.length;
    const aMidflight2 = await observeListCountUntil(discA, midflightDwappId, '2', 'A sees 1 -> 2 when B installs Midflight share',
      { sinceIndex: aMid2Since, refreshIntervalMs: 3000 });
    check('Separate removal case: A sees count rise 1 -> 2 when B installs Midflight share', aMidflight2.cell === '2', aMidflight2);

    const bAppsBeforeRemove = await requireAppsList(peerB.ctx.page, 'B apps before removing Midflight share');
    const bMidflightRec = bAppsBeforeRemove.find((a) => a.dweb?.dwapp_id === midflightDwappId);
    if (!bMidflightRec) throw new Error('B missing Midflight share record before removal');
    await refreshLibraryPage(libB);
    await openRemoveDialogFromLibrary(libB, bMidflightRec.id);
    await clickButton(libB, 'Remove', 'dialog.library-remove[open]');
    await until('B removed Midflight share', () => evalIn(libB,
      `!document.querySelector('.library-card[data-app-id="${bMidflightRec.id}"]')`), 15_000);

    await discA.send('Page.bringToFront');
    const aMid1Since = discA.observer.discoverListEvents.length;
    const aMidflightBackTo1 = await observeListCountUntil(discA, midflightDwappId, '1',
      'Separate removal case: A sees count drop 2 -> 1 after B removes copy',
      { sinceIndex: aMid1Since, timeoutMs: 35_000, refreshIntervalMs: 3000 });
    const aMidDetail1Since = discA.observer.discoverDetailEvents.length;
    await clickSelector(discA, `tr[data-key="${midflightDwappId}"] .disc-tile-open`);
    const aMidflightDetail1 = await observeDetailStatsUntil(discA, (s) => statParts(s).includes('1 person sharing'),
      'Separate removal case: A detail page drops to 1 person sharing', { sinceIndex: aMidDetail1Since });
    const [aInfoAfterMidRemove, bInfoAfterMidRemove] = await Promise.all([
      requireDistributedInfo(peerA.ctx.page, 'A info after B removes Midflight share'),
      requireDistributedInfo(peerB.ctx.page, 'B info after B removes Midflight share'),
    ]);
    check('Separate removal case: A sees count drop 2 -> 1 on List and details, B stops announcing Midflight share, and A still announces it',
      aMidflightBackTo1.cell === '1'
      && statParts(aMidflightDetail1.stats).includes('1 person sharing')
      && aInfoAfterMidRemove.running === true
      && Array.isArray(aInfoAfterMidRemove.announcedHashes)
      && aInfoAfterMidRemove.announcedHashes.includes(midflightHash)
      && bInfoAfterMidRemove.running === true
      && Array.isArray(bInfoAfterMidRemove.announcedHashes)
      && !bInfoAfterMidRemove.announcedHashes.includes(midflightHash),
      {
        list: aMidflightBackTo1,
        detail: aMidflightDetail1,
        aAnnouncedHashes: aInfoAfterMidRemove.announcedHashes,
        bAnnouncedHashes: bInfoAfterMidRemove.announcedHashes,
        midflightHash,
      });

    // Final completion counts verified AFTER all peer checks have fully settled.
    const [finalAppsA, finalInfoA, finalInfoB] = await Promise.all([
      requireAppsList(peerA.ctx.page, 'A apps final settle check'),
      requireDistributedInfo(peerA.ctx.page, 'A info final settle check'),
      requireDistributedInfo(peerB.ctx.page, 'B info final settle check'),
    ]);
    const finalMidflightRec = finalAppsA.find((a) => a.id === midflightShareId);
    const finalMidflightCompletions = countAOffscreen(shareLogPrefix) - midflightShareLogsBefore;
    const finalPostLockCompletions = countAOffscreen(`shared app "${postLockDraftName}"`) - postLockLogsBefore;
    const finalUnshareCompletions = countAOffscreen(unshareLogPrefix) - unshareLogsBefore;
    evidence.midflightShareCompletions = finalMidflightCompletions;
    evidence.midflightRemoveCompletions = finalUnshareCompletions;
    check('Midflight Share, Post-lock Share, and Midflight Remove (with unserved:true) each completed exactly once and final supplier hashes match',
      finalMidflightCompletions === 1
      && finalMidflightRec?.dweb?.seq === midflightSeqAtCompletion
      && finalPostLockCompletions === 1
      && finalUnshareCompletions === 1
      && finalInfoA.running === true
      && Array.isArray(finalInfoA.announcedHashes)
      && !finalInfoA.announcedHashes.includes(probeHash)
      && finalInfoB.running === true
      && Array.isArray(finalInfoB.announcedHashes)
      && finalInfoB.announcedHashes.includes(probeHash),
      {
        finalMidflightCompletions,
        midflightSeqAtCompletion,
        finalMidflightSeq: finalMidflightRec?.dweb?.seq,
        finalPostLockCompletions,
        finalUnshareCompletions,
        finalAAnnounced: finalInfoA.announcedHashes,
        finalBAnnounced: finalInfoB.announcedHashes,
        probeHash,
      });
  } finally {
    offA.close();
  }

  await libB.close();
  await discA.close();
  await discB.close();
  await libA.close();
}

// ---------------------------------------------------------------------------
// T09 / J12 + J14: Install .peerd packages from another person
//   --mode=baseline-ci: CI check with the two test-only baseline packages in
//     tests/fixtures/baseline-apps (focus-timer.peerd, expense-splitter.peerd).
//   --mode=baseline --apps-dir=<dir>: local all-8 baseline packages; FAILS if
//     --apps-dir / PEERD_BASELINE_APPS_DIR is omitted or any package is missing.
// ---------------------------------------------------------------------------
function resolvePackages() {
  if (mode === 'baseline-ci') {
    const missing = BASELINE_CI_TWO.filter((file) => !existsSync(join(BASELINE_CI_DIR, file)));
    if (missing.length > 0) {
      throw new Error(`Missing baseline fixture .peerd packages in ${BASELINE_CI_DIR}: ${missing.join(', ')}`);
    }
    return {
      packageKind: 'baseline-ci-two',
      baselineCoverage: true,
      source: BASELINE_CI_DIR,
      files: BASELINE_CI_TWO.map((file) => join(BASELINE_CI_DIR, file)),
      interruptFile: join(BASELINE_CI_DIR, 'expense-splitter.peerd'),
    };
  }
  if (!appsDir) {
    throw new Error('Baseline mode requires an explicit --apps-dir=<dir> flag or PEERD_BASELINE_APPS_DIR env var.');
  }
  const explicitDir = resolve(appsDir);
  const missing = BASELINE_EIGHT.filter((file) => !existsSync(join(explicitDir, file)));
  if (missing.length > 0) {
    throw new Error(`Missing baseline .peerd packages in ${explicitDir}: ${missing.join(', ')}`);
  }
  return {
    packageKind: 'baseline-eight',
    baselineCoverage: true,
    source: explicitDir,
    files: BASELINE_EIGHT.map((file) => join(explicitDir, file)),
    interruptFile: join(explicitDir, 'expense-splitter.peerd'),
  };
}

function parseClockSeconds(clockStr) {
  const m = String(clockStr ?? '').trim().match(/^(\d{2}):(\d{2})$/);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

async function verifyFocusTimerControls(appTab) {
  await until('Focus timer main UI visible',
    () => evalInAppRunner(appTab, `const m = document.querySelector('main'); !!m && !m.hidden && !!document.getElementById('clock')?.textContent?.trim()`).catch(() => false), 20_000);
  const initialClock = await evalInAppRunner(appTab, `document.getElementById('clock')?.textContent?.trim()`);
  check('Focus timer starts at 25:00', initialClock === '25:00', initialClock);

  await evalInAppRunner(appTab, `document.getElementById('more').click(); true`);
  const incrementedClock = await until('Focus timer increments to 26:00',
    () => evalInAppRunner(appTab, `const t = document.getElementById('clock')?.textContent?.trim(); t === '26:00' ? t : null`).catch(() => null), 10_000);
  check('Focus timer increases to 26:00 on +1 minute', incrementedClock === '26:00', incrementedClock);

  // Start -> time must STRICTLY decrease below 1560s (26:00) and show Pause.
  await evalInAppRunner(appTab, `document.getElementById('toggle').click(); true`);
  const runningState = await until('Focus timer strictly decreases below 26:00 and shows Pause',
    () => evalInAppRunner(appTab, `(() => {
      const clock = document.getElementById('clock')?.textContent?.trim() ?? '';
      const toggle = document.getElementById('toggle')?.textContent?.trim() ?? '';
      const m = clock.match(/^(\\d{2}):(\\d{2})$/);
      const secs = m ? Number(m[1]) * 60 + Number(m[2]) : null;
      return toggle === 'Pause' && secs !== null && secs < 1560 ? { clock, secs, toggle } : null;
    })()`).catch(() => null), 15_000);
  check('Focus timer time strictly decreases after Start and shows Pause',
    Boolean(runningState) && runningState.secs < 1560, runningState);

  // Pause -> two reads over at least 2s must be strictly equal.
  await evalInAppRunner(appTab, `document.getElementById('toggle').click(); true`);
  const pausedRead1 = await until('Focus timer pauses with Resume and visible Reset',
    () => evalInAppRunner(appTab, `(() => {
      const clock = document.getElementById('clock')?.textContent?.trim() ?? '';
      const toggle = document.getElementById('toggle')?.textContent?.trim() ?? '';
      const resetVisible = !document.getElementById('reset')?.hidden;
      return toggle === 'Resume' && resetVisible && /^\\d{2}:\\d{2}$/.test(clock)
        ? { clock, toggle, resetVisible } : null;
    })()`).catch(() => null), 10_000);
  const pauseWaitStart = Date.now();
  await sleep(2200);
  const pauseElapsedMs = Date.now() - pauseWaitStart;
  const pausedRead2 = await evalInAppRunner(appTab, `({
    clock: document.getElementById('clock')?.textContent?.trim() ?? '',
    toggle: document.getElementById('toggle')?.textContent?.trim() ?? '',
  })`);
  const pausedSeconds = parseClockSeconds(pausedRead1.clock);
  check('Focus timer stops while paused (two reads over >= 2s are equal)',
    pauseElapsedMs >= 2000
    && pausedRead1.clock === pausedRead2.clock
    && pausedSeconds !== null
    && pausedSeconds < 1560
    && pausedRead2.toggle === 'Resume',
    { pausedRead1, pausedRead2, pauseElapsedMs });

  // Resume -> time must STRICTLY decrease again below pausedSeconds.
  await evalInAppRunner(appTab, `document.getElementById('toggle').click(); true`);
  const resumedState = await until('Focus timer strictly decreases again after Resume',
    () => evalInAppRunner(appTab, `(() => {
      const clock = document.getElementById('clock')?.textContent?.trim() ?? '';
      const toggle = document.getElementById('toggle')?.textContent?.trim() ?? '';
      const m = clock.match(/^(\\d{2}):(\\d{2})$/);
      const secs = m ? Number(m[1]) * 60 + Number(m[2]) : null;
      return toggle === 'Pause' && secs !== null && secs < ${pausedSeconds} ? { clock, secs, toggle } : null;
    })()`).catch(() => null), 15_000);
  check('Focus timer time strictly decreases again after Resume',
    Boolean(resumedState) && resumedState.secs < pausedSeconds,
    { pausedSeconds, resumedState });

  // Reset -> returns to 26:00 with Start and hidden Reset.
  await evalInAppRunner(appTab, `document.getElementById('reset').click(); true`);
  const resetState = await until('Focus timer resets to 26:00 and hides Reset',
    () => evalInAppRunner(appTab, `(() => {
      const clock = document.getElementById('clock')?.textContent?.trim() ?? '';
      const toggle = document.getElementById('toggle')?.textContent?.trim() ?? '';
      const resetHidden = document.getElementById('reset')?.hidden === true;
      return clock === '26:00' && toggle === 'Start' && resetHidden ? { clock, toggle, resetHidden } : null;
    })()`).catch(() => null), 10_000);
  check('Focus timer resets back to 26:00 with Start', Boolean(resetState), resetState);
}

/**
 * Measure non-black pixels rendered inside the app-frame bounding box of a
 * real CDP PNG screenshot (catches blank WebGL canvases when app scripts fail
 * or are removed).
 */
async function countNonBlackAppFramePixels(appTab) {
  const frameRect = await evalIn(appTab.page, `(() => {
    const r = document.getElementById('app-frame')?.getBoundingClientRect();
    return r ? { x: Math.max(0, Math.floor(r.left)), y: Math.max(0, Math.floor(r.top)), w: Math.floor(r.width), h: Math.floor(r.height) } : null;
  })()`);
  const canvasRect = await evalInAppRunner(appTab, `(() => {
    const r = document.getElementById('canvas')?.getBoundingClientRect();
    return r ? { x: Math.max(0, Math.floor(r.left)), y: Math.max(0, Math.floor(r.top)), w: Math.floor(r.width), h: Math.floor(r.height) } : null;
  })()`).catch(() => null);
  if (!frameRect || frameRect.w < 50 || frameRect.h < 50) return { nonBlack: 0, sampled: 0, distinctColors: 0 };
  const rect = canvasRect && canvasRect.w >= 100 && canvasRect.h >= 100
    ? {
        x: frameRect.x + canvasRect.x,
        y: frameRect.y + canvasRect.y,
        w: Math.min(canvasRect.w, Math.max(0, frameRect.w - canvasRect.x)),
        h: Math.min(canvasRect.h, Math.max(0, frameRect.h - canvasRect.y)),
      }
    : frameRect;
  const b64 = await appTab.captureScreenshotBase64();
  if (!b64) return { nonBlack: 0, sampled: 0, distinctColors: 0 };
  return invoke(appTab.page, `async function(b64, rect) {
    const img = new Image();
    img.src = 'data:image/png;base64,' + b64;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.width;
    c.height = img.height;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const sx = Math.min(rect.x, Math.max(0, img.width - 1));
    const sy = Math.min(rect.y, Math.max(0, img.height - 1));
    const sw = Math.min(rect.w, img.width - sx);
    const sh = Math.min(rect.h, img.height - sy);
    const data = ctx.getImageData(sx, sy, sw, sh).data;
    let nonBlack = 0;
    let sampled = 0;
    const colors = new Set();
    const step = 12;
    for (let y = 10; y < sh - 10; y += step) {
      for (let x = 10; x < sw - 10; x += step) {
        const i = (y * sw + x) * 4;
        sampled += 1;
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        colors.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));
        if (r > 18 || g > 18 || b > 18) nonBlack += 1;
      }
    }
    return { nonBlack, sampled, distinctColors: colors.size, ratio: sampled ? nonBlack / sampled : 0 };
  }`, [b64, rect], 15_000);
}

/**
 * Assert a visible, script-driven result specific to each app after startup.
 * Every single check fails if app scripts do not execute (no blank canvas pass).
 */
async function verifyAppSpecificStartup(fileName, appTab) {
  if (fileName === 'focus-timer.peerd') {
    return until('Focus timer renders initial 25:00 clock and Start button', () => evalInAppRunner(appTab, `(() => {
      const main = document.querySelector('main');
      const clock = document.getElementById('clock')?.textContent?.trim() ?? '';
      const toggle = document.getElementById('toggle')?.textContent?.trim() ?? '';
      return main && !main.hidden && clock === '25:00' && toggle === 'Start'
        ? { clock, toggle } : null;
    })()`).catch(() => null), 20_000);
  }

  if (fileName === 'expense-splitter.peerd') {
    return until('Expense splitter reveals trip view and renders title and costs list without alert', () => evalInAppRunner(appTab, `(() => {
      const trip = document.getElementById('trip');
      const alertText = document.getElementById('status')?.textContent?.trim() ?? '';
      const title = document.getElementById('title')?.textContent?.trim() ?? '';
      const subtitle = document.getElementById('subtitle')?.textContent?.trim() ?? '';
      const costs = document.getElementById('costs')?.textContent?.trim() ?? '';
      const summary = document.getElementById('summary')?.textContent?.trim() ?? '';
      return trip && !trip.hidden && !alertText && title.length > 0 && subtitle.length > 0 && costs.length > 0 && summary.length > 0
        ? { title, subtitle, costs: costs.slice(0, 80), summary } : null;
    })()`).catch(() => null), 20_000);
  }

  if (fileName === 'chess.peerd') {
    return until('Chess mounts 64 board squares and starting pieces without error', () => evalInAppRunner(appTab, `(() => {
      const board = document.getElementById('board');
      const errorText = document.getElementById('error')?.textContent?.trim() ?? '';
      const squares = board?.querySelectorAll('button').length ?? 0;
      const e2 = document.getElementById('e2')?.getAttribute('aria-label') ?? '';
      const e7 = document.getElementById('e7')?.getAttribute('aria-label') ?? '';
      const label = board?.getAttribute('aria-label') ?? '';
      return !errorText && squares === 64 && e2.includes('e2') && e7.includes('e7') && label.startsWith('Chessboard. ')
        ? { squares, e2, e7, label } : null;
    })()`).catch(() => null), 20_000);
  }

  if (fileName === 'event-horizon.peerd') {
    const started = await until('Event Horizon physics core finishes loading and hides loading overlay', () => evalInAppRunner(appTab, `(() => {
      const loading = document.getElementById('loading');
      const status = document.getElementById('status')?.textContent?.trim() ?? '';
      if (!loading) return null;
      if (loading.classList.contains('error')) {
        return { loadingHidden: loading.hidden === true, error: true, status };
      }
      if (loading.hidden !== true) return null;
      return { loadingHidden: true, error: false, status };
    })()`).catch(() => null), 45_000);
    if (started.error) {
      throw new Error(`Event Horizon entered error state on startup: ${started.status}`);
    }
    const pixels = await until('Event Horizon renders visible non-black WebGPU frame', async () => {
      const sample = await countNonBlackAppFramePixels(appTab);
      return sample.nonBlack >= 50 && sample.distinctColors >= 4 ? sample : null;
    }, 20_000);
    // Also verify Controls button interactivity after startup finishes.
    await evalInAppRunner(appTab, `document.getElementById('details')?.click(); true`);
    const controlsOpen = await until('Event Horizon Controls panel opens on click', () => evalInAppRunner(appTab, `(() => {
      const panel = document.getElementById('panel');
      const expanded = document.getElementById('details')?.getAttribute('aria-expanded') === 'true';
      return panel && !panel.hidden && expanded ? { expanded, panelVisible: true } : null;
    })()`).catch(() => null), 10_000);
    return { ...started, pixels, ...controlsOpen };
  }

  if (fileName === 'shared-whiteboard.peerd') {
    await until('Shared whiteboard WASM initializes toolbar icons without status error', () => evalInAppRunner(appTab, `(() => {
      const out = document.querySelector('output[role="status"]');
      const errVisible = out && !out.hidden && (out.textContent?.trim() ?? '').length > 0;
      return !errVisible && document.querySelectorAll('nav button svg[viewBox="0 0 24 24"]').length >= 4;
    })()`).catch(() => false), 20_000);
    await evalInAppRunner(appTab, `document.getElementById('pen')?.click(); true`);
    return until('Shared whiteboard pen tool opens ink swatch options', () => evalInAppRunner(appTab, `(() => {
      const pressed = document.getElementById('pen')?.getAttribute('aria-pressed') === 'true';
      const opts = document.getElementById('options');
      const swatches = opts?.querySelectorAll('button.swatch').length ?? 0;
      const cursor = document.getElementById('board')?.style?.cursor ?? '';
      return pressed && opts && !opts.hidden && swatches === 4 && cursor === 'crosshair'
        ? { pressed, swatches, cursor } : null;
    })()`).catch(() => null), 10_000);
  }

  if (fileName === 'trip-planner.peerd') {
    return until('Trip planner enables New trip and paints map canvas without error', () => evalInAppRunner(appTab, `(() => {
      const btn = document.getElementById('newTrip');
      const err = document.getElementById('error');
      const errVisible = err && !err.hidden && (err.textContent?.trim() ?? '').length > 0;
      const c = document.querySelector('main canvas');
      if (errVisible || !btn || btn.disabled || !c || c.width < 100 || c.height < 100) return null;
      const d = c.getContext('2d')?.getImageData(0, 0, c.width, c.height).data ?? [];
      let painted = 0;
      for (let i = 3; i < d.length; i += 256) if (d[i] > 0) painted += 1;
      return painted > 50 ? { newTripEnabled: true, canvasSize: [c.width, c.height], painted } : null;
    })()`).catch(() => null), 20_000);
  }

  if (fileName === 'koala-seasons.peerd' || fileName === 'skully-escape.peerd') {
    await until(`${fileName} Module initialized`, () => evalInAppRunner(appTab,
      `Boolean(window.Module && typeof window.Module.locateFile === 'function' && document.getElementById('canvas'))`).catch(() => false), 20_000);
    // Confirm the WebGL canvas actually rendered visible multi-color game graphics (not a blank #000 canvas).
    const pixels = await until(`${fileName} renders visible non-black game pixels`, async () => {
      const sample = await countNonBlackAppFramePixels(appTab);
      return sample.nonBlack >= 100 && sample.distinctColors >= 8 ? sample : null;
    }, 35_000);
    return { moduleReady: true, ...pixels };
  }

  throw new Error(`No app-specific startup assertion defined for ${fileName}`);
}

async function runT09(tree) {
  const pkgSpec = resolvePackages();
  evidence.packageKind = pkgSpec.packageKind;
  evidence.baselineCoverage = pkgSpec.baselineCoverage;
  evidence.packageSource = pkgSpec.source;
  evidence.packages = pkgSpec.files.map((f) => f.split('/').pop());

  const enableWebGl = mode === 'baseline';
  const [peerA, peerB] = await timeStep('launch-peers', () => Promise.all([
    launchPeerProfile({ name: 'peer-A', tree, proxyServer: rendezvous.proxyServer, enableNetwork: false, enableWebGl, onStage }),
    launchPeerProfile({ name: 'peer-B', tree, proxyServer: rendezvous.proxyServer, enableNetwork: false, enableWebGl, onStage }),
  ]));
  peers.push(peerA, peerB);
  await timeStep('enable-networks', async () => {
    await peerA.enablePeerNetwork();
    await peerB.enablePeerNetwork();
  });
  const didA = peerA.getDid();
  await timeStep('mutual-link', () => waitForMutualLink(peerA, peerB, onStage, evidence));

  // Confirm B starts with NO local copy of any user app.
  const bInitialApps = (await requireAppsList(peerB.ctx.page, 'B initial apps')).filter((a) => !a.dweb?.seed);
  check('B starts with zero user apps before installs', bInitialApps.length === 0, bInitialApps);

  const libA = await openLibrary(peerA);
  const discB = await openDiscover(peerB, { layout: 'pictures' });
  const libB = await openLibrary(peerB);

  const publishedApps = [];
  const seenDwappIds = new Set();
  const seenHashes = new Set();

  // 1. A imports each real .peerd package via Backup & restore file chooser and shares it from Library.
  for (const filePath of pkgSpec.files) {
    const fileName = filePath.split('/').pop();
    const t0 = Date.now();
    const { app: imported } = await peerA.importPeerdFile(filePath);
    await refreshLibraryPage(libA);
    const { app: shared } = await shareAppInLibrary(peerA, libA, imported.id, {}, onStage);
    const dwappId = shared.dweb.dwapp_id;
    const hash = shared.dweb.hash;
    check(`A imported and shared ${fileName} with unique id and hash`,
      Boolean(dwappId && hash && !seenDwappIds.has(dwappId) && !seenHashes.has(hash)),
      { fileName, name: shared.name, dwappId, hash });
    seenDwappIds.add(dwappId);
    seenHashes.add(hash);
    publishedApps.push({
      filePath,
      fileName,
      name: shared.name,
      dwappId,
      hash,
      uri: shared.dweb.uri,
      isInterruptTarget: filePath === pkgSpec.interruptFile,
    });
    timings[`a-import-share:${fileName}`] = Date.now() - t0;
    report();
  }

  // 2. B discovers, inspects, installs, and launches each app from A with app-frame startup monitoring.
  let interruptedOnce = false;
  for (const item of publishedApps) {
    const t0 = Date.now();
    await discB.send('Page.bringToFront');
    await until(`B sees ${item.name} in Discover`, async () => {
      await refreshDiscover(discB);
      return evalIn(discB, `!!document.querySelector('.disc-card[data-key="${item.dwappId}"] .disc-tile-open')`);
    }, 35_000);

    const beforeList = (await requireAppsList(peerB.ctx.page, `B apps before ${item.name}`)).filter((a) => !a.dweb?.seed);
    const beforeTabCount = (await listAppTabs(peerB.ctx)).length;
    check(`B has no local copy of ${item.name} before Add`,
      !beforeList.some((a) => a.dweb?.dwapp_id === item.dwappId));

    await clickSelector(discB, `.disc-card[data-key="${item.dwappId}"] .disc-tile-open`);
    await until(`B sees Add to Library for ${item.name}`, () => evalIn(discB,
      `document.querySelector('.disc-page .disc-panel .disc-primary:enabled')?.textContent?.trim() === 'Add to Library'`), 25_000);

    const expectedMaker = `Original by ${didA.slice(-8)}`;
    await clickButton(discB, 'Technical details', '.disc-page');
    await until(`Technical details open for ${item.name}`, () => evalIn(discB,
      `document.querySelector('.disc-page .disc-tech-toggle')?.getAttribute('aria-expanded') === 'true'`), 10_000);
    await flushPaint(discB);
    const detailHeader = await readDiscoverHeader(discB);
    const tech = await readTechFacts(discB);
    check(`Discover details for ${item.name} render visible maker and visible separate Made by / Version facts`,
      detailHeader.visible === true
      && detailHeader.makerVisible === true
      && detailHeader.bylineVisible === true
      && detailHeader.maker === expectedMaker
      && tech.visible === true
      && tech.rowVisibility['Made by'] === true
      && tech.rowVisibility['Version'] === true
      && tech.facts['Made by'] === didA
      && tech.facts['Version'] === item.hash,
      { name: item.name, detailHeader, expectedMaker, tech, didA, hash: item.hash });

    if (item.isInterruptTarget) {
      interruptedOnce = true;
      const offA = await attachOffscreen(peerA.ctx);
      await offA.send('Debugger.enable');
      await offA.send('Debugger.pause');
      try {
        await clickButton(discB, 'Add to Library', '.disc-page .disc-panel');
        const address = formatDwappUri({ did: didA, hash: item.hash });
        const attempt = await until(`Cancellable pre-commit retrieval for ${item.name}`, async () => {
          const status = await rpc(discB, { type: 'dweb/base/install-status', address, kind: 'install' });
          return status?.attempt?.cancellable === true && status.attempt.phase === 'retrieving'
            ? status.attempt : null;
        }, 25_000);
        check(`Interrupted install of ${item.name} enters cancellable retrieving phase`,
          attempt.cancellable === true && attempt.phase === 'retrieving', attempt);

        await until(`Cancel control visible for ${item.name}`, () => evalIn(discB,
          `[...document.querySelectorAll('.disc-transfer button')].some((b) => b.textContent.trim() === 'Cancel' && !b.disabled)`), 15_000);
        await clickButton(discB, 'Cancel', '.disc-transfer');
        await until(`Cancellation receipt shown for ${item.name}`, () => evalIn(discB,
          `document.querySelector('.disc-panel')?.textContent?.includes('Installation cancelled.')`), 20_000);

        const afterCancelList = (await requireAppsList(peerB.ctx.page, `B apps after cancel ${item.name}`)).filter((a) => !a.dweb?.seed);
        check(`Cancelled install of ${item.name} leaves zero partial copy in B Library`,
          afterCancelList.length === beforeList.length
          && !afterCancelList.some((a) => a.dweb?.dwapp_id === item.dwappId),
          { before: beforeList.length, after: afterCancelList.length });
        check(`Cancelled install of ${item.name} opens no app tab`,
          (await listAppTabs(peerB.ctx)).length === beforeTabCount);
      } finally {
        await offA.send('Debugger.resume').catch(() => {});
        await offA.send('Debugger.disable').catch(() => {});
        offA.close();
      }
      await until(`Try again enabled for ${item.name}`, () => evalIn(discB,
        `[...document.querySelectorAll('.disc-page .disc-panel button')].some((b) => b.textContent.trim() === 'Try again' && !b.disabled)`), 15_000);
      await clickButton(discB, 'Try again', '.disc-page .disc-panel');
    } else {
      await clickButton(discB, 'Add to Library', '.disc-page .disc-panel');
    }

    await until(`B installed ${item.name} and sees Open`, () => evalIn(discB,
      `document.querySelector('.disc-page .disc-panel .disc-primary:enabled')?.textContent?.trim() === 'Open'`), 90_000);

    const afterList = (await requireAppsList(peerB.ctx.page, `B apps after install ${item.name}`)).filter((a) => !a.dweb?.seed);
    const matching = afterList.filter((a) => a.dweb?.dwapp_id === item.dwappId && a.dweb?.hash === item.hash);
    check(`Installing ${item.name} creates exactly one copy and waits for explicit Open`,
      matching.length === 1
      && afterList.length === beforeList.length + 1
      && (await listAppTabs(peerB.ctx)).length === beforeTabCount,
      { name: item.name, matching: matching.length });

    const installedApp = matching[0];
    await refreshLibraryPage(libB);
    const inLibB = await until(`${item.name} visible in B Library`, () => evalIn(libB,
      `!!document.querySelector('.library-card[data-app-id="${installedApp.id}"] .library-open:not(:disabled)')`), 15_000);
    check(`${item.name} appears in B Library with enabled Open`, Boolean(inLibB));

    // Open the app while auto-attaching to the APP FRAME (OOPIF) through startup!
    const appTab = await openAppTabWithFrameMonitor(
      peerB.ctx,
      installedApp.id,
      () => clickSelector(libB, `.library-card[data-app-id="${installedApp.id}"] .library-open`),
      onStage,
    );
    try {
      const startupDetail = await verifyAppSpecificStartup(item.fileName, appTab);
      const frameTargetCount = appTab.getFrameTargetCount();
      const frameExceptions = appTab.getFrameExceptions();
      const frameConsoleErrors = appTab.getFrameConsoleErrors();
      check(`${item.name} renders app-specific startup state with zero app-frame exceptions`,
        Boolean(startupDetail)
        && frameTargetCount >= 1
        && frameExceptions.length === 0
        && frameConsoleErrors.length === 0,
        { startupDetail, frameTargetCount, frameExceptions, frameConsoleErrors });

      if (item.fileName === 'focus-timer.peerd') {
        await verifyFocusTimerControls(appTab);
        const postTimerExceptions = appTab.getFrameExceptions();
        const postTimerErrors = appTab.getFrameConsoleErrors();
        check('Focus timer interaction produces zero app-frame exceptions',
          postTimerExceptions.length === 0 && postTimerErrors.length === 0,
          { postTimerExceptions, postTimerErrors });
      }
    } finally {
      await appTab.close();
    }

    await discB.send('Page.bringToFront');
    await clickSelector(discB, '.disc-back');
    await until(`Discover returned to root after ${item.name}`, () => evalIn(discB, `!document.querySelector('.disc-page')`), 10_000);

    timings[`b-install-run:${item.fileName}`] = Date.now() - t0;
    report();
  }

  check('Interrupted install and clean retry executed', interruptedOnce === true);
  check(`All ${pkgSpec.files.length} ${pkgSpec.packageKind} packages installed and verified on B`,
    publishedApps.length === pkgSpec.files.length);

  await discB.close();
  await libA.close();
  await libB.close();
}

// ---------------------------------------------------------------------------
// Simultaneous-join diagnostic scenario: prepare both Turn on buttons first,
// click within the same tick, enforce ONE 30s deadline from the click (any
// link after 30s counts as a failure), and continue all N trials even after
// a failure.
// ---------------------------------------------------------------------------
async function runSimultaneousJoin(tree) {
  const SIMULTANEOUS_BUDGET_MS = 30_000;
  const trialResults = [];
  evidence.trialsRequested = trials;
  evidence.budgetMs = SIMULTANEOUS_BUDGET_MS;
  evidence.trials = trialResults;

  for (let trial = 1; trial <= trials; trial += 1) {
    const t0 = Date.now();
    const trialPeers = [];
    const trialRecord = { trial, linked: false, linkMs: null, didA: null, didB: null };
    const linkDiag = {};
    try {
      const [peerA, peerB] = await Promise.all([
        launchPeerProfile({ name: `sim-${trial}-A`, tree, proxyServer: rendezvous.proxyServer, enableNetwork: false, onStage }),
        launchPeerProfile({ name: `sim-${trial}-B`, tree, proxyServer: rendezvous.proxyServer, enableNetwork: false, onStage }),
      ]);
      trialPeers.push(peerA, peerB);
      peers.push(peerA, peerB);

      // Prepare both Turn on buttons BEFORE starting the clock or clicking.
      await Promise.all([
        peerA.prepareEnablePeerNetworkButton(),
        peerB.prepareEnablePeerNetworkButton(),
      ]);

      // Click both buttons in the SAME tick and measure ONE 30s deadline from here.
      const clickStart = Date.now();
      await Promise.all([
        peerA.clickEnablePeerNetworkButton(),
        peerB.clickEnablePeerNetworkButton(),
      ]);

      const linked = await waitForSimultaneousLink(
        peerA, peerB, clickStart, SIMULTANEOUS_BUDGET_MS, onStage, linkDiag,
      );
      trialRecord.didA = linked.didA;
      trialRecord.didB = linked.didB;
      trialRecord.linkMs = linked.linkMs;
      trialRecord.lastLinkProbe = linkDiag.lastLinkProbe ?? null;
      if (linked.linkMs <= SIMULTANEOUS_BUDGET_MS) {
        trialRecord.linked = true;
      } else {
        trialRecord.linked = false;
        trialRecord.error = `linked after ${SIMULTANEOUS_BUDGET_MS}ms budget (${linked.linkMs}ms)`;
      }
    } catch (trialErr) {
      trialRecord.linked = false;
      trialRecord.error = String(trialErr?.message ?? trialErr);
      trialRecord.lastLinkProbe = linkDiag.lastLinkProbe ?? null;
      trialRecord.didA = linkDiag.lastLinkProbe?.didA ?? trialPeers[0]?.getDid?.() ?? null;
      trialRecord.didB = linkDiag.lastLinkProbe?.didB ?? trialPeers[1]?.getDid?.() ?? null;
      if (trialPeers[0]) {
        trialRecord.infoA = await rpc(trialPeers[0].ctx.page, { type: 'dweb/distributed/info' }).catch(() => null);
      }
      if (trialPeers[1]) {
        trialRecord.infoB = await rpc(trialPeers[1].ctx.page, { type: 'dweb/distributed/info' }).catch(() => null);
      }
    } finally {
      for (const p of trialPeers) {
        const idx = peers.indexOf(p);
        if (idx >= 0) peers.splice(idx, 1);
        await p.close().catch(() => {});
      }
    }
    trialRecord.durationMs = Date.now() - t0;
    trialResults.push(trialRecord);
    timings[`trial-${trial}`] = trialRecord.durationMs;
    report();
    console.log(`[simultaneous-join] trial ${trial}/${trials}: ${trialRecord.linked ? `LINKED in ${trialRecord.linkMs}ms` : `FAILED (${trialRecord.error})`}`);
  }

  const linkedCount = trialResults.filter((t) => t.linked).length;
  evidence.linkedCount = linkedCount;
  evidence.summary = `${linkedCount}/${trials} trials linked within ${SIMULTANEOUS_BUDGET_MS}ms from simultaneous click`;
  check(`All ${trials} simultaneous-enable trials linked within 30s`, linkedCount === trials && trialResults.length === trials, {
    linkedCount,
    trials,
    trialResults: trialResults.map((t) => ({
      trial: t.trial,
      linked: t.linked,
      linkMs: t.linkMs,
      error: t.error ?? null,
      lastLinkProbe: t.lastLinkProbe,
    })),
  });
}

// ---------------------------------------------------------------------------
// Main runner
// ---------------------------------------------------------------------------
try {
  rendezvous = await timeStep('rendezvous', () => startLocalRendezvous(REPO, onStage));
  const runtime = await timeStep('runtime', () => prepareRuntimeTree(REPO, runtimeArgs, tempDir, onStage));
  evidence.runtimeInput = runtime.runtimeInput;
  evidence.runtimeVersion = runtime.runtimeVersion;

  if (scenario === 't07') await runT07(runtime.tree);
  else if (scenario === 't08') await runT08(runtime.tree);
  else if (scenario === 't09') await runT09(runtime.tree);
  else if (scenario === 'simultaneous-join') await runSimultaneousJoin(runtime.tree);

  const afterDigest = await digestTree(runtime.tree);
  check('packaged product bytes unchanged', afterDigest.sha256 === runtime.originalDigest.sha256);
  evidence.packageDigest = runtime.originalDigest;
  stage = 'complete';
  report();
  console.log(`[${artifactName}] PASS (${checks.length} checks, ${((Date.now() - startedAt) / 1000).toFixed(1)}s)`);
} catch (error) {
  failed = true;
  evidence.error = String(error?.stack ?? error);
  evidence.peerEvents = await Promise.all(peers.map(async (p) => {
    const info = await rpc(p.ctx?.page, { type: 'dweb/distributed/info' }).catch(() => null);
    return {
      name: p.name,
      did: p.getDid(),
      info,
      pageEvents: p.ctx?.page?.events?.slice(-25) ?? [],
      swEvents: p.ctx?.swConn?.events?.slice(-25) ?? [],
    };
  }));
  report();
  console.error(`[${artifactName}] FAIL at ${stage}:`, evidence.error);
} finally {
  for (const p of peers) {
    try { await p.close(); } catch (error) {
      failed = true;
      evidence.cleanupError = String(error?.message ?? error);
    }
  }
  report();
  clearTimeout(watchdog);
  process.exit(failed ? 1 : 0);
}
