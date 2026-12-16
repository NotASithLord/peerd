import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const source = readFileSync('extension/shared/pull-in-peerd.js', 'utf8');
// why: use the exact module functions without changing the live browser API.
const load = (browser: any) => new Function('browser', `'use strict';
  ${source.replace("import browser from '/shared/browser-api.js';", '').replace(/^export const /gm, 'const ')}
  return { resolveTarget: typeof resolveTabId === 'function' ? resolveTabId : resolveWindowId, openPanel, panelKind, onPanelOpenChange, listenForSurfaceChanges };
`)(browser);

test('pull-in opens by stable tab ID after a window move, inside the gesture', async () => {
  const current = { id: 71, windowId: 10 };
  const opened: unknown[] = [];
  let inGesture = false;
  const api = load({
    tabs: { getCurrent: async () => ({ ...current }) },
    sidePanel: { open: (target: unknown) => { expect(inGesture).toBe(true); opened.push(target); } },
  });
  api.resolveTarget();
  await Promise.resolve();
  current.windowId = 20;
  inGesture = true;
  api.openPanel();
  inGesture = false;
  expect(opened).toEqual([{ tabId: 71 }]);
});

test('pull-in waits for the tab ID and resyncs a rejected open', async () => {
  let reads = 0;
  const opened: unknown[] = [];
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const api = load({
      tabs: { getCurrent: async () => ({ id: 72, windowId: 11 }) },
      sidePanel: { open: (target: unknown) => { opened.push(target); return Promise.reject(new Error('closed')); } },
      runtime: { sendMessage: async (message: unknown) => { expect(message).toEqual({ type: 'surfaces/get' }); reads++; return { sidePanelOpen: false }; } },
    });
    api.openPanel();
    expect(opened).toEqual([]);
    api.resolveTarget();
    await Promise.resolve();
    api.openPanel();
    await Promise.resolve();
    expect(opened).toEqual([{ tabId: 72 }]);
    expect(reads).toBe(1);
  } finally { console.warn = originalWarn; }
});

test('Firefox keeps its synchronous untargeted sidebar open', () => {
  let opened = 0;
  load({ sidebarAction: { open: () => { opened++; } } }).openPanel();
  expect(opened).toBe(1);
});

test('the panel probe names the surface each browser can open', () => {
  expect(load({ sidePanel: { open: () => {} }, sidebarAction: { open: () => {} } }).panelKind()).toBe('side-panel');
  expect(load({ sidebarAction: { open: () => {} } }).panelKind()).toBe('sidebar');
  expect(load({}).panelKind()).toBe(null);
});

test('a panel listener hears the state at once, then each change the kernel pushes', () => {
  const scope = globalThis as { document?: unknown };
  const saved = scope.document;
  // why: an open panel removes the chip's hint, which the module looks up in the page.
  scope.document = { getElementById: () => null };
  try {
    let push: (message: unknown) => void = () => {};
    const api = load({ runtime: { onMessage: { addListener: (listener: (message: unknown) => void) => { push = listener; } } } });
    const seen: boolean[] = [];
    api.listenForSurfaceChanges();
    api.onPanelOpenChange((open: boolean) => { seen.push(open); });
    push({ type: 'surfaces/changed', sidePanelOpen: true });
    push({ type: 'surfaces/changed', sidePanelOpen: true });
    push({ type: 'surfaces/changed', sidePanelOpen: false });
    expect(seen).toEqual([false, true, false]);
  } finally { scope.document = saved; }
});

test('B22: surfaces/changed ignores another window and close scopes to the caller window', async () => {
  const scope = globalThis as { document?: unknown };
  const saved = scope.document;
  scope.document = { getElementById: () => null };
  try {
    let push: (message: unknown) => void = () => {};
    const sent: unknown[] = [];
    const api = new Function('browser', `'use strict';
      ${source.replace("import browser from '/shared/browser-api.js';", '').replace(/^export const /gm, 'const ')}
      return { resolveTabId, closePanel, onPanelOpenChange, listenForSurfaceChanges };
    `)({
      tabs: { getCurrent: async () => ({ id: 88, windowId: 2 }) },
      sidePanel: { open: () => Promise.resolve() },
      runtime: {
        onMessage: { addListener: (listener: (message: unknown) => void) => { push = listener; } },
        sendMessage: async (message: unknown) => { sent.push(message); return { ok: true }; },
      },
    });
    api.resolveTabId();
    await Promise.resolve();
    const seen: boolean[] = [];
    api.listenForSurfaceChanges();
    api.onPanelOpenChange((open: boolean) => { seen.push(open); });
    // Window 1 has the panel open, window 2 does not: stay closed.
    push({ type: 'surfaces/changed', sidePanelOpen: true, sidePanelWindowIds: [1] });
    // Window 2 opens its own panel: flip to open.
    push({ type: 'surfaces/changed', sidePanelOpen: true, sidePanelWindowIds: [1, 2] });
    // Closing in window 2 sends windowId: 2.
    api.closePanel();
    expect(seen).toEqual([false, true]);
    expect(sent).toEqual([{ type: 'sidepanel/close', windowId: 2 }]);
  } finally { scope.document = saved; }
});

test('the chip draws the wordmark from the same paths and tile colours as the shared logo', () => {
  const logo = readFileSync('extension/shared/peerd-logo.js', 'utf8');
  const paths = [...source.matchAll(/^const WORDMARK_[PERD] = '([^']+)';$/gm)].map(match => match[1]);
  expect(paths.length).toBe(4);
  for (const path of paths) expect(logo).toContain(`'${path}'`);
  for (const fill of ['#00B7EB', '#EF4444', '#F59E0B', '#22C55E', '#D946EF', '#FAFAFA']) {
    expect(source).toContain(fill);
  }
  expect(source).not.toMatch(/b-e2|peerd-brand/);
});

test('the page hint and the activity pill carry no five-color brand', () => {
  for (const file of ['extension/peerd-runtime/dom/pull-in-hint-injected.js', 'extension/peerd-runtime/dom/activity-overlay-injected.js', 'extension/background/tab-affordances.js']) {
    const text = readFileSync(file, 'utf8');
    expect(text).not.toMatch(/conic-gradient|#(?:00B7EB|22C6F5|EF4444|F2555A|F59E0B|F7A823|22C55E|2BD46E|D946EF|D957EF)/i);
  }
});
