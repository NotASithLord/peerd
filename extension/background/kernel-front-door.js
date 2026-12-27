// @ts-check
// Minimal synchronous toolbar/shortcut authority for the thin kernel. The
// browser drops sidePanel.open()/sidebarAction.open() when a user gesture is
// separated from its listener by an await, so this module deliberately reads
// only warm, injected scalars and performs the open in the same stack frame.

/**
 * @param {{homeOpen:boolean,panelOpen?:boolean,hasSidePanel:boolean,hasSidebar:boolean,
 * fromShortcut?:boolean,frontDoorView?:'panel'|'home',nativePanelMirror?:boolean}} input
 */
export const decidePullIn = ({
  homeOpen,
  panelOpen = false,
  hasSidePanel,
  hasSidebar,
  fromShortcut = false,
  frontDoorView = 'panel',
  nativePanelMirror = false,
}) => {
  if (fromShortcut && panelOpen && (hasSidePanel || hasSidebar)) return 'close';
  const view = !fromShortcut && nativePanelMirror ? 'home' : frontDoorView;
  if (fromShortcut || homeOpen || view !== 'home') {
    if (hasSidePanel) return 'panel';
    if (hasSidebar) return 'sidebar';
  }
  return 'home';
};

/** @param {unknown} value @returns {value is number} */
const isValidWindowId = (value) => typeof value === 'number' && Number.isInteger(value) && value >= 0;

/** @param {unknown} value @param {(cause:unknown)=>void} onError */
const observe = (value, onError) => {
  if (value && typeof /** @type {any} */ (value).catch === 'function') {
    /** @type {Promise<any>} */ (value).catch(onError);
  }
};

/**
 * @param {Object} deps
 * @param {any} deps.browser
 * @param {(key:string,event:any)=>any} deps.coldEvent
 * @param {()=>boolean} deps.isHomeOpen
 * @param {(windowId?:number|null)=>boolean} deps.isPanelOpen
 * @param {()=>('panel'|'home')} deps.getFrontDoorView
 * @param {(windowId?:number|null)=>unknown} deps.closePanel
 * @param {()=>unknown} deps.openHome
 * @param {(cause:unknown)=>void} [deps.onError]
 */
export const createKernelFrontDoor = ({
  browser,
  coldEvent,
  isHomeOpen,
  isPanelOpen,
  getFrontDoorView,
  closePanel,
  openHome,
  onError = () => {},
}) => {
  if (!browser?.runtime || typeof coldEvent !== 'function'
      || typeof isHomeOpen !== 'function' || typeof isPanelOpen !== 'function'
      || typeof getFrontDoorView !== 'function' || typeof closePanel !== 'function'
      || typeof openHome !== 'function') {
    throw new TypeError('kernel-front-door-config-invalid');
  }
  /** @type {number|null} */
  let lastFocusedWindowId = null;
  let browserFocused = false;

  const refreshFocus = async () => {
    const window = await browser.windows?.getLastFocused?.();
    if (isValidWindowId(window?.id)) lastFocusedWindowId = window.id;
    browserFocused = window?.focused === true;
    return Object.freeze({ lastFocusedWindowId, browserFocused });
  };

  // This seed is diagnostic/backstop only. The gesture listeners use the tab's
  // window id synchronously whenever the browser supplies it.
  observe(refreshFocus(), onError);

  coldEvent('windows.onFocusChanged', browser.windows?.onFocusChanged)
    ?.addListener((/** @type {number} */ windowId) => {
      const none = !isValidWindowId(windowId) || windowId === browser.windows?.WINDOW_ID_NONE;
      browserFocused = !none;
      if (!none) lastFocusedWindowId = windowId;
    });

  const fallbackHome = () => observe(openHome(), onError);
  const pullIn = (/** @type {number|null|undefined} */ windowId,
    /** @type {boolean} */ fromShortcut) => {
    const scopedWindowId = isValidWindowId(windowId) ? windowId : null;
    const target = decidePullIn({
      homeOpen: isHomeOpen(),
      panelOpen: scopedWindowId !== null && isPanelOpen(scopedWindowId),
      hasSidePanel: typeof browser.sidePanel?.open === 'function',
      hasSidebar: typeof browser.sidebarAction?.open === 'function',
      fromShortcut,
      frontDoorView: getFrontDoorView(),
      nativePanelMirror: typeof browser.sidePanel?.setPanelBehavior === 'function',
    });
    if (target === 'close') {
      if (scopedWindowId !== null) observe(closePanel(scopedWindowId), onError);
      return 'close';
    }
    try {
      if (target === 'panel' && scopedWindowId !== null) {
        observe(browser.sidePanel.open({ windowId: scopedWindowId }), () => fallbackHome());
        return 'panel';
      }
      if (target === 'sidebar') {
        observe(browser.sidebarAction.open(), () => fallbackHome());
        return 'sidebar';
      }
    } catch (cause) {
      onError(cause);
    }
    fallbackHome();
    return 'home';
  };

  coldEvent('action.onClicked', browser.action?.onClicked)
    ?.addListener((/** @type {any} */ tab) => {
      pullIn(tab?.windowId ?? lastFocusedWindowId, false);
    });
  coldEvent('commands.onCommand', browser.commands?.onCommand)
    ?.addListener((/** @type {string} */ command, /** @type {any} */ tab) => {
      if (command !== 'pull-in-peerd') return;
      pullIn(tab?.windowId ?? lastFocusedWindowId, true);
    });

  const syncNativeBehavior = async () => {
    if (typeof browser.sidePanel?.setPanelBehavior !== 'function') return false;
    await browser.sidePanel.setPanelBehavior({
      openPanelOnActionClick: getFrontDoorView() === 'panel',
    });
    return true;
  };

  return Object.freeze({
    pullIn,
    refreshFocus,
    syncNativeBehavior,
    snapshot: () => Object.freeze({ lastFocusedWindowId, browserFocused }),
  });
};

/** @param {Record<string,any>} deps */
export const attachKernelFrontDoor = (deps) => {
  const closePanel = async (/** @type {number | null | undefined} */ windowId = null) => {
    try {
      const scopedWindowId = isValidWindowId(windowId) ? windowId : null;
      if (scopedWindowId === null) return { ok: true, closed: false };
      if (deps.browser.sidebarAction?.close) {
        await deps.browser.sidebarAction.close();
        return { ok: true };
      }
      const sidePanel = deps.browser.sidePanel;
      if (typeof sidePanel?.close === 'function') {
        try {
          await sidePanel.close({ windowId: scopedWindowId });
        } catch {
          // No active panel in the caller's window; leave other windows untouched.
        }
        return { ok: true };
      }
      return { ok: false, error: 'no-window-scoped-close' };
    } catch (error) {
      return {
        ok: false,
        error: /** @type {{message?:string}} */ (error)?.message ?? String(error),
      };
    }
  };
  const frontDoor = createKernelFrontDoor({
    browser: deps.browser,
    coldEvent: (key, event) => deps.events.event(key, event, 'kernel-front-door'),
    isHomeOpen: () => deps.uiPorts.hasNamed('home'),
    isPanelOpen: (windowId) => typeof deps.uiPorts.hasSidePanelOpen === 'function'
      ? deps.uiPorts.hasSidePanelOpen(windowId ?? null)
      : (isValidWindowId(windowId) ? deps.uiPorts.hasNamed('sidepanel') : false),
    getFrontDoorView: () => deps.settingsStore.get().frontDoorView === 'home' ? 'home' : 'panel',
    closePanel,
    openHome: deps.openHome,
  });
  deps.events.registerRecovery({
    event: 'windows.onFocusChanged',
    owner: 'kernel-front-door',
    reconcile: () => frontDoor.refreshFocus(),
  });
  void deps.ready.then(() => frontDoor.syncNativeBehavior()).catch(() => {});
  return Object.freeze({ closePanel, frontDoor });
};
