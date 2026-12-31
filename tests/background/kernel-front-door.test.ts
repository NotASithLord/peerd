import { describe, expect, test } from 'bun:test';
import {
  attachKernelFrontDoor,
  createKernelFrontDoor,
} from '../../extension/background/kernel-front-door.js';
import { makeUiPorts } from '../../extension/background/ui-ports.js';

const event = () => {
  const listeners: Array<(...args: any[]) => any> = [];
  return {
    addListener(listener: (...args: any[]) => any) { listeners.push(listener); },
    emit(...args: any[]) { return listeners.map((listener) => listener(...args)); },
    count: () => listeners.length,
  };
};

const makeHarness = ({
  homeOpen = false,
  panelOpen = false,
  frontDoorView = 'panel' as 'panel'|'home',
  nativeMirror = false,
  firefox = false,
} = {}) => {
  const action = event();
  const command = event();
  const focus = event();
  const calls: string[] = [];
  const browser: any = {
    runtime: { id: 'extension-id' },
    action: { onClicked: action },
    commands: { onCommand: command },
    windows: {
      WINDOW_ID_NONE: -1,
      onFocusChanged: focus,
      getLastFocused: async () => ({ id: 8, focused: true }),
    },
    ...(firefox ? {
      sidebarAction: { open: () => { calls.push('sidebar'); return Promise.resolve(); } },
    } : {
      sidePanel: {
        open: ({ windowId }: any) => { calls.push(`panel:${windowId}`); return Promise.resolve(); },
        ...(nativeMirror ? {
          setPanelBehavior: ({ openPanelOnActionClick }: any) => {
            calls.push(`native:${openPanelOnActionClick}`);
            return Promise.resolve();
          },
        } : {}),
      },
    }),
  };
  const coldKeys: string[] = [];
  const api = createKernelFrontDoor({
    browser,
    coldEvent: (key, raw) => { coldKeys.push(key); return raw; },
    isHomeOpen: () => homeOpen,
    isPanelOpen: () => panelOpen,
    getFrontDoorView: () => frontDoorView,
    closePanel: () => { calls.push('close'); },
    openHome: (_, options) => { calls.push(`home:${options?.windowId}`); },
  });
  return { action, command, focus, calls, coldKeys, api };
};

describe('thin-kernel synchronous front door', () => {
  test('registers the three exact cold events once and opens in the gesture stack', () => {
    const harness = makeHarness();
    expect(harness.coldKeys).toEqual([
      'windows.onFocusChanged', 'action.onClicked', 'commands.onCommand',
    ]);
    expect([harness.focus.count(), harness.action.count(), harness.command.count()])
      .toEqual([1, 1, 1]);
    const result = harness.action.emit({ windowId: 17 });
    expect(result).toEqual([undefined]);
    expect(harness.calls).toEqual(['panel:17']);
  });

  test('keeps home preference, shortcut toggle, Firefox sidebar, and command filter exact', async () => {
    const home = makeHarness({ frontDoorView: 'home' });
    home.action.emit({ windowId: 4 });
    expect(home.calls).toEqual(['home:4']);

    const toggle = makeHarness({ panelOpen: true });
    toggle.command.emit('unrelated', { windowId: 5 });
    toggle.command.emit('pull-in-peerd', { windowId: 5 });
    expect(toggle.calls).toEqual(['close']);

    const firefox = makeHarness({ firefox: true });
    firefox.command.emit('pull-in-peerd', { windowId: 6 });
    expect(firefox.calls).toEqual(['sidebar']);
    expect(await firefox.api.syncNativeBehavior()).toBe(false);
    expect(firefox.calls).toEqual(['sidebar']);
  });

  test('uses the focused-window backstop and mirrors the native Chrome preference', async () => {
    const harness = makeHarness({ nativeMirror: true });
    await Promise.resolve();
    harness.command.emit('pull-in-peerd', {});
    expect(harness.calls).toEqual(['panel:8']);
    expect(await harness.api.syncNativeBehavior()).toBe(true);
    expect(harness.calls).toEqual(['panel:8', 'native:true']);
    harness.focus.emit(-1);
    expect(harness.api.snapshot()).toEqual({ lastFocusedWindowId: 8, browserFocused: false });
  });

  test('attaches recovery and returns one shared panel closer', async () => {
    const action = event();
    const command = event();
    const focus = event();
    let closed = 0;
    let recovery: any = null;
    const browser: any = {
      runtime: {}, action: { onClicked: action }, commands: { onCommand: command },
      windows: {
        WINDOW_ID_NONE: -1, onFocusChanged: focus,
        getLastFocused: async () => ({ id: 4, focused: true }),
      },
      sidebarAction: { close: async () => { closed += 1; } },
    };
    const attached = attachKernelFrontDoor({
      browser,
      events: {
        event: (_key: string, raw: any) => raw,
        registerRecovery: (entry: any) => { recovery = entry; },
      },
      uiPorts: { hasNamed: () => false },
      settingsStore: { get: () => ({ frontDoorView: 'panel' }) },
      openHome: () => {},
      ready: Promise.resolve(),
    });
    expect(await attached.closePanel()).toEqual({ ok: true, closed: false });
    expect(closed).toBe(0);
    expect(await attached.closePanel(4)).toEqual({ ok: true });
    expect(closed).toBe(1);
    expect(recovery).toMatchObject({
      event: 'windows.onFocusChanged', owner: 'kernel-front-door',
    });
    expect(await recovery.reconcile()).toEqual({ lastFocusedWindowId: 4, browserFocused: true });
  });
});

describe('closing the side panel', () => {
  type Closer = { close?: (options: { windowId: number }) => Promise<void> };
  const attachCloser = (sidePanel: Closer) => {
    const calls: string[] = [];
    const browser = {
      runtime: {},
      windows: {
        WINDOW_ID_NONE: -1,
        onFocusChanged: event(),
        getLastFocused: async () => ({ id: 4, focused: true }),
        getAll: async ({ windowTypes }: { windowTypes: string[] }) => {
          calls.push(`getAll:${windowTypes.join(',')}`);
          return [{ id: 4 }, { id: 9 }];
        },
      },
      sidePanel: {
        ...sidePanel,
        setOptions: async (options: { enabled: boolean }) => { calls.push(`setOptions:${options.enabled}`); },
      },
    };
    const { closePanel } = attachKernelFrontDoor({
      browser,
      events: { event: (_key: string, raw: unknown) => raw, registerRecovery: () => {} },
      uiPorts: { hasNamed: () => false },
      settingsStore: { get: () => ({ frontDoorView: 'panel' }) },
      openHome: () => {},
      ready: Promise.resolve(),
    });
    return { closePanel, calls };
  };

  test('Chrome 141+ closes only the requested window, with no disable and re-enable', async () => {
    const closedIn: number[] = [];
    const { closePanel, calls } = attachCloser({
      close: async ({ windowId }) => { closedIn.push(windowId); },
    });
    expect(await closePanel(4)).toEqual({ ok: true });
    expect(closedIn).toEqual([4]);
    expect(calls).toEqual([]);
  });

  test('a window without the panel does not fail the close', async () => {
    const { closePanel, calls } = attachCloser({
      close: async ({ windowId }) => { if (windowId === 4) throw new Error('No active side panel'); },
    });
    expect(await closePanel(4)).toEqual({ ok: true, closed: false });
    expect(calls).toEqual([]);
  });

  test('refuses global disable fallback when sidePanel.close is absent', async () => {
    const old = attachCloser({});
    expect(await old.closePanel(4)).toEqual({ ok: false, error: 'no-window-scoped-close' });
    expect(old.calls).toEqual([]);

    const failing = attachCloser({ close: async () => { throw new Error('close failed'); } });
    expect(await failing.closePanel(4)).toEqual({ ok: true, closed: false });
    expect(failing.calls).toEqual([]);
  });

  test('B22: window-scoped close closes only that window and never disables globally', async () => {
    const closedIn: number[] = [];
    const { closePanel, calls } = attachCloser({
      close: async ({ windowId }) => {
        closedIn.push(windowId);
        if (windowId === 9) throw new Error('No active side panel');
      },
    });
    expect(await (closePanel as any)(4)).toEqual({ ok: true });
    expect(closedIn).toEqual([4]);
    expect(calls).toEqual([]);

    // Window 9 has no open panel: close must not fall back to global setOptions(false).
    expect(await (closePanel as any)(9)).toEqual({ ok: true, closed: false });
    expect(closedIn).toEqual([4, 9]);
    expect(calls).toEqual([]);
  });

  test('B22: unknown window refuses unscoped native close and never closes other windows or disables globally', async () => {
    const closedIn: number[] = [];
    const { closePanel, calls } = attachCloser({
      close: async ({ windowId }) => { closedIn.push(windowId); },
    });
    expect(await closePanel()).toEqual({ ok: true, closed: false });
    expect(await closePanel(null)).toEqual({ ok: true, closed: false });
    expect(await closePanel(-1)).toEqual({ ok: true, closed: false });
    expect(closedIn).toEqual([]);
    expect(calls).toEqual([]);

    const old = attachCloser({});
    expect(await old.closePanel()).toEqual({ ok: true, closed: false });
    expect(old.calls).toEqual([]);

    // Verify sidepanel.js onClosePanel does not send an unscoped sidepanel/close when both window lookups fail,
    // and vault-kernel.js sidepanel/close refuses unscoped close when sender/msg/uiPorts have no windowId.
    const sidepanelSrc = await Bun.file('./extension/sidepanel/sidepanel.js').text();
    const resolveStart = sidepanelSrc.indexOf('let sidepanelWindowId = null;');
    const resolveEnd = sidepanelSrc.indexOf('const reportSidepanelSurface');
    const closeStart = sidepanelSrc.indexOf('const onClosePanel = async () => {');
    const closeEnd = sidepanelSrc.indexOf('/** @param {string} view */');
    expect(resolveStart).toBeGreaterThan(-1);
    expect(closeStart).toBeGreaterThan(-1);
    const { runInNewContext } = await import('node:vm');
    const sentWhenUnknown: any[] = [];
    const unknownApi = runInNewContext(
      `${sidepanelSrc.slice(resolveStart, resolveEnd)}\n${sidepanelSrc.slice(closeStart, closeEnd)}\n({ onClosePanel })`,
      {
        browser: {
          windows: { getCurrent: async () => { throw new Error('no window'); } },
          tabs: { query: async () => { throw new Error('no tab'); } },
        },
        send: async (msg: any) => { sentWhenUnknown.push(msg); return { ok: true }; },
      },
    );
    expect(await unknownApi.onClosePanel()).toEqual({ ok: true, closed: false });
    expect(sentWhenUnknown).toEqual([]);

    const sentWhenKnown: any[] = [];
    const knownApi = runInNewContext(
      `${sidepanelSrc.slice(resolveStart, resolveEnd)}\n${sidepanelSrc.slice(closeStart, closeEnd)}\n({ onClosePanel })`,
      {
        browser: {
          windows: { getCurrent: async () => ({ id: 4 }) },
          tabs: { query: async () => [] },
        },
        send: async (msg: any) => { sentWhenKnown.push(msg); return { ok: true }; },
      },
    );
    expect(await knownApi.onClosePanel()).toEqual({ ok: true });
    expect(sentWhenKnown).toEqual([{ type: 'sidepanel/close', windowId: 4 }]);

    const kernelSrc = await Bun.file('./extension/background/vault-kernel.js').text();
    const routeMatch = kernelSrc.match(/'sidepanel\/close':\s*\(msg,\s*sender\)\s*=>\s*\{[\s\S]*?\},/);
    expect(routeMatch).toBeTruthy();
    const closedByKernel: any[] = [];
    const routeObj = runInNewContext(`({ ${routeMatch![0]} })`, {
      uiPorts: { windowIdForDocument: () => null },
      closeKernelPanel: (windowId: any) => { closedByKernel.push(windowId); return { ok: true }; },
    });
    expect(await routeObj['sidepanel/close']({ type: 'sidepanel/close' }, {})).toEqual({ ok: true, closed: false });
    expect(closedByKernel).toEqual([]);
  });

  test('B22: shortcut checks panel openness in the caller window only', () => {
    const action = event();
    const command = event();
    const focus = event();
    const calls: string[] = [];
    const api = createKernelFrontDoor({
      browser: {
        runtime: { id: 'extension-id' },
        action: { onClicked: action },
        commands: { onCommand: command },
        windows: { WINDOW_ID_NONE: -1, onFocusChanged: focus, getLastFocused: async () => ({ id: 1, focused: true }) },
        sidePanel: { open: ({ windowId }: any) => { calls.push(`panel:${windowId}`); return Promise.resolve(); } },
      },
      coldEvent: (_key: string, raw: any) => raw,
      isHomeOpen: () => false,
      isPanelOpen: (windowId?: number | null) => windowId === 1,
      getFrontDoorView: () => 'panel',
      closePanel: (windowId?: number | null) => { calls.push(`close:${windowId}`); },
      openHome: () => { calls.push('home'); },
    } as any);
    focus.emit(1);
    for (const tab of [{}, { windowId: 2 }, { windowId: 1 }]) command.emit('pull-in-peerd', tab);
    expect(calls).toEqual(['panel:1', 'panel:2', 'close:1']);
    expect(api).toBeTruthy();
  });

  test('B22: Firefox shortcut and closer validate windowId before sidebarAction.close for -1 and missing ID', async () => {
    const action = event();
    const command = event();
    const focus = event();
    const calls: string[] = [];
    const uiPorts = makeUiPorts();
    const panelPort: any = {
      name: 'sidepanel',
      sender: { documentId: 'doc-panel-4', url: 'moz-extension://id/sidepanel/sidepanel.html' },
      postMessage: () => {},
    };
    uiPorts.add(panelPort);
    uiPorts.setSurface(panelPort, { windowId: 4, visible: true });

    const browser: any = {
      runtime: { id: 'extension-id' },
      action: { onClicked: action },
      commands: { onCommand: command },
      windows: {
        WINDOW_ID_NONE: -1,
        onFocusChanged: focus,
        getLastFocused: async () => null,
      },
      sidebarAction: {
        open: async () => { calls.push('sidebar:open'); },
        close: async () => { calls.push('sidebar:close'); },
      },
    };
    const attached = attachKernelFrontDoor({
      browser,
      events: { event: (_key: string, raw: any) => raw, registerRecovery: () => {} },
      uiPorts,
      settingsStore: { get: () => ({ frontDoorView: 'panel' }) },
      openHome: () => { calls.push('home'); },
      ready: Promise.resolve(),
    });
    await Promise.resolve();

    // Direct closePanel refuses -1 and missing windowId before calling sidebarAction.close.
    expect(await attached.closePanel(-1)).toEqual({ ok: true, closed: false });
    expect(await attached.closePanel()).toEqual({ ok: true, closed: false });
    expect(await attached.closePanel(null)).toEqual({ ok: true, closed: false });
    expect(calls.filter((c) => c === 'sidebar:close')).toEqual([]);

    command.emit('pull-in-peerd', { windowId: -1 });
    command.emit('pull-in-peerd', {});
    focus.emit(4);
    command.emit('pull-in-peerd', {});
    await Promise.resolve();
    expect(calls.filter((c) => c === 'sidebar:close')).toEqual([]);

    command.emit('pull-in-peerd', { windowId: 4 });
    await Promise.resolve();
    expect(calls.filter((c) => c === 'sidebar:close')).toEqual(['sidebar:close']);
  });

  test('B22: syncNativePanelWindow ignores a context with a different documentId and background close refuses unknown windows', async () => {
    const kernelSrc = await Bun.file('./extension/background/vault-kernel.js').text();
    const syncStart = kernelSrc.indexOf('const syncNativePanelWindow = async');
    const syncEnd = kernelSrc.indexOf('const uiPortOwner =', syncStart);
    const routeMatch = kernelSrc.match(/'sidepanel\/close':\s*\(msg,\s*sender\)\s*=>\s*\{[\s\S]*?\},/);
    expect(syncStart).toBeGreaterThan(-1);
    expect(routeMatch).toBeTruthy();

    const uiPorts = makeUiPorts();
    const panel4: any = {
      name: 'sidepanel',
      sender: { documentId: 'doc-panel-4', url: 'chrome-extension://id/sidepanel/sidepanel.html' },
      postMessage: () => {},
    };
    const panelUnknown: any = {
      name: 'sidepanel',
      sender: { documentId: 'doc-panel-unknown', url: 'chrome-extension://id/sidepanel/sidepanel.html' },
      postMessage: () => {},
    };
    uiPorts.add(panel4);
    uiPorts.setSurface(panel4, { windowId: 4, visible: true });
    uiPorts.add(panelUnknown);

    const closedByKernel: any[] = [];
    const { runInNewContext } = await import('node:vm');
    const api = runInNewContext(
      `${kernelSrc.slice(syncStart, syncEnd)}\n({ syncNativePanelWindow, routes: { ${routeMatch![0]} } })`,
      {
        browser: {
          runtime: {
            getContexts: async () => [{ documentId: 'doc-panel-9', windowId: 9 }],
          },
        },
        uiPorts,
        broadcastSurfaces: () => {},
        closeKernelPanel: (windowId: any) => { closedByKernel.push(windowId); return { ok: true }; },
      },
    );

    // Mismatched single context for doc-panel-9 must NOT overwrite doc-panel-4's window 4.
    await api.syncNativePanelWindow(panel4);
    expect(uiPorts.windowIdForDocument('doc-panel-4')).toBe(4);
    expect(await api.routes['sidepanel/close']({ type: 'sidepanel/close' }, { documentId: 'doc-panel-4' }))
      .toEqual({ ok: true });
    expect(closedByKernel).toEqual([4]);

    // Mismatched context must NOT assign window 9 to doc-panel-unknown; close route refuses unknown window.
    await api.syncNativePanelWindow(panelUnknown);
    expect(uiPorts.windowIdForDocument('doc-panel-unknown')).toBeNull();
    expect(await api.routes['sidepanel/close']({ type: 'sidepanel/close' }, { documentId: 'doc-panel-unknown' }))
      .toEqual({ ok: true, closed: false });
    expect(await api.routes['sidepanel/close']({ type: 'sidepanel/close', windowId: -1 }, { documentId: 'doc-panel-4' }))
      .toEqual({ ok: true, closed: false });
    expect(closedByKernel).toEqual([4]);
  });
});
