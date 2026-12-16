// @ts-check
/** @typedef {{ name?: string, sender?: { tab?: unknown, documentId?: string, url?: string }, windowId?: number, postMessage: (msg: unknown) => void }} UiPort */
/** @typedef {{ windowId: number | null, visible: boolean }} PortSurface */

/** @param {unknown} value @returns {value is number} */
const isValidWindowId = (value) => typeof value === 'number' && Number.isInteger(value) && value >= 0;

/** @param {UiPort | null | undefined} port */
const isTabPort = (port) => Boolean(port?.sender && typeof port.sender === 'object' && 'tab' in port.sender);

/** @param {UiPort | null | undefined} port */
const isNativeSidepanelPort = (port) => port?.name === 'sidepanel' && !isTabPort(port);

export const makeUiPorts = () => {
  /** @type {Map<UiPort, PortSurface>} */
  const ports = new Map();

  const hasAnySidePanelOpen = () => {
    for (const [port, meta] of ports) {
      if (!isNativeSidepanelPort(port) || meta.visible === false) continue;
      return true;
    }
    return false;
  };

  /** @param {number | null | undefined} [windowId] */
  const hasSidePanelOpen = (windowId = null) => {
    if (!isValidWindowId(windowId)) return false;
    for (const [port, meta] of ports) {
      if (!isNativeSidepanelPort(port) || meta.visible === false) continue;
      if (meta.windowId === windowId) return true;
    }
    return false;
  };

  const sidePanelWindowIds = () => {
    /** @type {Set<number>} */
    const ids = new Set();
    for (const [port, meta] of ports) {
      if (!isNativeSidepanelPort(port) || meta.visible === false) continue;
      if (isValidWindowId(meta.windowId)) ids.add(meta.windowId);
    }
    return [...ids];
  };

  /** @param {string | null | undefined} documentId */
  const windowIdForDocument = (documentId) => {
    if (typeof documentId !== 'string' || !documentId) return null;
    for (const [port, meta] of ports) {
      if (!isNativeSidepanelPort(port)) continue;
      if (port.sender?.documentId === documentId && isValidWindowId(meta.windowId)) {
        return meta.windowId;
      }
    }
    return null;
  };

  return {
    /** @param {UiPort} port */
    add: (port) => {
      if (!ports.has(port)) {
        const windowId = isValidWindowId(port?.windowId) ? port.windowId : null;
        ports.set(port, { windowId, visible: true });
      }
    },
    /** @param {UiPort} port */
    remove: (port) => ports.delete(port),
    get size() { return ports.size; },
    /** @param {UiPort} port @param {{ windowId?: number | null, visible?: boolean }} surface */
    setSurface: (port, surface = {}) => {
      const meta = ports.get(port);
      if (!meta || !isNativeSidepanelPort(port)) return false;
      let changed = false;
      if (isValidWindowId(surface.windowId) && meta.windowId !== surface.windowId) {
        meta.windowId = surface.windowId;
        changed = true;
      }
      if (typeof surface.visible === 'boolean' && meta.visible !== surface.visible) {
        meta.visible = surface.visible;
        changed = true;
      }
      return changed;
    },
    /** @param {string} name */
    hasNamed: (name) => {
      if (name === 'sidepanel') return hasAnySidePanelOpen();
      for (const port of ports.keys()) if (port.name === name) return true;
      return false;
    },
    hasSidePanelOpen,
    sidePanelWindowIds,
    windowIdForDocument,
    /** @param {unknown} msg */
    broadcast: (msg) => {
      for (const port of ports.keys()) {
        try { port.postMessage(msg); }
        catch { /* port closing — its onDisconnect handler removes it */ }
      }
    },
  };
};
