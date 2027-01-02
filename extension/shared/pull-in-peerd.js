// @ts-check
// shared/pull-in-peerd.js — a floating "pull in peerd" affordance for the
// engine tab pages (WebVM · Notebook · App). It mirrors home's "Pop to side"
// button: one click opens the window-global side panel so the chat follows you
// onto the tab you're already standing on.
//
// why this exists: peerd spawns its OWN tabs in the background (a Linux VM, a
// Notebook, an App). If you walk onto one of those tabs directly — no side
// panel open — there was no way to summon the chat without first going back to
// home, popping it out, then navigating back. This button removes that
// round-trip: every peerd-owned tab now carries the trigger to pull the panel
// in on the spot.
//
// SCOPE — extension-owned tab pages ONLY. Regular web pages peerd opens are
// deliberately NOT covered here: an in-page button there can't reach
// chrome.sidePanel (it lives in a page/content-script world) and would have to
// message the SW to open the panel — which crosses peerd's fail-closed "no
// content-script-reachable SW routes" boundary (shared/messaging.js). That
// wider scope is a separate, deliberate decision (see the security/UX writeup).
//
// why: the stable tab ID opens the panel in the tab's current window.
// Cache it before the click to keep Chrome and Firefox user activation.
// Firefox uses sidebarAction.open() without a target.

import browser from '/shared/browser-api.js';

// why a typed accessor: the Chrome-only sidePanel namespace isn't on the
// webextension-polyfill `Browser` type (the polyfill proxies it to chrome.*
// at runtime, but the type omits it). @types/chrome supplies the real shape,
// so we read it through this cast rather than scatter casts at every call.
const sidePanelApi = () =>
  /** @type {{ sidePanel?: typeof chrome.sidePanel }} */ (
    /** @type {unknown} */ (browser)
  ).sidePanel;

// why: cache the stable tab ID before the click to preserve user activation.
/** @type {number | null} */
let cachedTabId = null;
/** @type {number | null} */
let cachedWindowId = null;
const resolveTabId = () => {
  try {
    const p = browser.tabs?.getCurrent?.();
    if (p?.then) {
      p.then((t) => {
        cachedTabId = t?.id ?? null;
        cachedWindowId = typeof t?.windowId === 'number' && Number.isInteger(t.windowId) && t.windowId >= 0
          ? t.windowId : null;
      }).catch(() => {});
    }
  } catch { /* no tabs API in this context */ }
};

// Which panel surface can open here? Chrome ships sidePanel; Firefox ships
// sidebarAction. On neither (or an old build) the button is pointless.
/** @returns {'side-panel' | 'sidebar' | null} */
export const panelKind = () => (typeof sidePanelApi()?.open === 'function' ? 'side-panel'
  : typeof browser.sidebarAction?.open === 'function' ? 'sidebar' : null);

// Open — synchronous inside the click gesture (see header note): Chrome's
// window side panel, else Firefox's sidebar.
// why exported: the App tab's full-screen handle opens the same panel. Call
// mountPullInPeerd() first, because it caches the tab ID.
export const openPanel = () => {
  try {
    const sidePanel = sidePanelApi();
    if (sidePanel?.open) {
      // id not resolved yet → no-op beats a reject (mirrors home.popToSide).
      if (cachedTabId == null) return;
      const p = sidePanel.open({ tabId: cachedTabId });
      if (p?.catch) p.catch((e) => { console.warn('[pull-in-peerd] sidePanel.open failed', e); syncPanelState(); });
      return;
    }
    if (browser.sidebarAction?.open) {
      const p = browser.sidebarAction.open();
      if (p?.catch) p.catch((e) => console.warn('[pull-in-peerd] sidebarAction.open failed', e));
    }
  } catch (e) { console.warn('[pull-in-peerd] open threw', e); }
};

// Restore the toggle if Chrome refuses to close this window's panel.
const closePanel = () => {
  try {
    if (sidePanelApi()?.open) {
      browser.runtime.sendMessage({
        type: 'sidepanel/close',
        ...(typeof cachedWindowId === 'number' ? { windowId: cachedWindowId } : {}),
      }).then((raw) => {
        const reply = /** @type {{ ok?: boolean, closed?: boolean } | null} */ (raw);
        if (!reply?.ok || reply.closed === false) syncPanelState();
      }).catch((e) => { console.warn('[pull-in-peerd] sidepanel/close failed', e); syncPanelState(); });
      return;
    }
    if (browser.sidebarAction?.close) {
      const p = browser.sidebarAction.close();
      if (p?.catch) p.catch((e) => console.warn('[pull-in-peerd] sidebarAction.close failed', e));
    }
  } catch (e) { console.warn('[pull-in-peerd] close threw', e); }
};

// The five-colour lowercase wordmark as an inline SVG. Built as nodes
// (no innerHTML) so there's nothing to sanitize.
// why a copy of the paths in /shared/peerd-logo.js: that module draws with
// Mithril, and the VM, Notebook and Pod tabs do not load Mithril. A test keeps
// the two copies equal.
const SVG_NS = 'http://www.w3.org/2000/svg';
const WORDMARK_P = 'M56.0009765625 -150V535.999755859375H186.798828125L190.5987548828125 412.39990234375L177.998779296875 418.39990234375Q198.5987548828125 480.9998779296875 241.79888916015625 514.4998168945312Q284.9990234375 547.999755859375 349.598876953125 547.999755859375Q420.7991943359375 547.999755859375 467.99932861328125 510.7996826171875Q515.199462890625 473.599609375 538.5994873046875 410.29962158203125Q561.99951171875 346.9996337890625 561.99951171875 267.9998779296875Q561.99951171875 189.60009765625 538.5994873046875 126.0001220703125Q515.199462890625 62.400146484375 467.99932861328125 25.2000732421875Q420.7991943359375 -12 349.598876953125 -12Q307.39892578125 -12 273.39886474609375 1.10003662109375Q239.3988037109375 14.2000732421875 215.498779296875 40.4000244140625Q191.5987548828125 66.5999755859375 177.198974609375 105.999755859375L191.598876953125 119.3997802734375V-150ZM308.000244140625 107.598388671875Q362.0008544921875 107.598388671875 391.60125732421875 146.69891357421875Q421.20166015625 185.7994384765625 421.20166015625 267.9998779296875Q421.20166015625 350.2003173828125 391.60125732421875 389.30084228515625Q362.0008544921875 428.4013671875 308.000244140625 428.4013671875Q273.999755859375 428.4013671875 247.699462890625 411.201171875Q221.399169921875 394.0009765625 206.4990234375 358.400634765625Q191.598876953125 322.80029296875 191.598876953125 267.9998779296875Q191.598876953125 213.199462890625 206.29901123046875 177.59912109375Q220.9991455078125 141.998779296875 247.49945068359375 124.798583984375Q273.999755859375 107.598388671875 308.000244140625 107.598388671875Z';
const WORDMARK_E = 'M302.400146484375 -12Q227.400146484375 -12 169.9002685546875 22.29998779296875Q112.400390625 56.5999755859375 80.20050048828125 119.699951171875Q48.0006103515625 182.7999267578125 48.0006103515625 267.9998779296875Q48.0006103515625 351.39990234375 79.9005126953125 414.29986572265625Q111.8004150390625 477.1998291015625 168.60028076171875 512.5997924804688Q225.400146484375 547.999755859375 300.800048828125 547.999755859375Q374.599853515625 547.999755859375 431.19970703125 513.099853515625Q487.799560546875 478.199951171875 519.8994750976562 414.70001220703125Q551.9993896484375 351.2000732421875 551.9993896484375 265.199951171875V231.2003173828125H187.5985107421875Q192.5985107421875 171.3992919921875 224.098876953125 139.49884033203125Q255.5992431640625 107.598388671875 305.4000244140625 107.598388671875Q343.0006103515625 107.598388671875 369.00091552734375 125.4986572265625Q395.001220703125 143.39892578125 405.0013427734375 173.1993408203125L541.199462890625 163.7994384765625Q514.19970703125 79.5999755859375 453.59979248046875 33.79998779296875Q392.9998779296875 -12 302.400146484375 -12ZM189.3984375 323.799560546875H406.6015625Q401.801513671875 376.2005615234375 373.0010986328125 402.30096435546875Q344.20068359375 428.4013671875 299.60009765625 428.4013671875Q254.199462890625 428.4013671875 225.4990234375 401.700927734375Q196.798583984375 375.00048828125 189.3984375 323.799560546875Z';
const WORDMARK_R = 'M72.000732421875 0V107.5986328125H258.200439453125L200.401123046875 50.1993408203125V486.200439453125L258.200439453125 428.401123046875H72.000732421875V535.999755859375H300.39990234375L312.5997314453125 374.800537109375L300.9998779296875 384.400390625Q307.199951171875 458.8001708984375 339.70001220703125 497.39996337890625Q372.2000732421875 535.999755859375 437.5997314453125 535.999755859375H557.999267578125V425.201171875H447.599365234375Q409.79931640625 425.201171875 385.0992431640625 412.10107421875Q360.399169921875 399.0009765625 348.1990966796875 373.100830078125Q335.9990234375 347.20068359375 335.9990234375 308.00048828125V50.1993408203125L278.5997314453125 107.5986328125H499.19921875V0Z';
const WORDMARK_D = 'M241.2010498046875 -12Q176.600830078125 -12 128.6007080078125 21.10003662109375Q80.6005859375 54.2000732421875 54.300537109375 116.800048828125Q28.00048828125 179.4000244140625 28.00048828125 267.9998779296875Q28.00048828125 356.5997314453125 54.300537109375 419.19970703125Q80.6005859375 481.7996826171875 128.6007080078125 514.8997192382812Q176.600830078125 547.999755859375 241.2010498046875 547.999755859375Q286.6009521484375 547.999755859375 321.700927734375 531.999755859375Q356.8009033203125 515.999755859375 379.700927734375 488.39990234375Q402.6009521484375 460.800048828125 410.4010009765625 425.6004638671875L398.401123046875 402.800537109375V710H533.9990234375V0H404.001220703125L397.80126953125 142.1990966796875L413.201171875 119.3994140625Q403.0010986328125 82.7994384765625 379.9010009765625 52.99957275390625Q356.8009033203125 23.19970703125 322.10089111328125 5.599853515625Q287.40087890625 -12 241.2010498046875 -12ZM280.399658203125 107.598388671875Q315.8001708984375 107.598388671875 342.50048828125 126.49859619140625Q369.2008056640625 145.3988037109375 383.80096435546875 181.19915771484375Q398.401123046875 216.99951171875 398.401123046875 267.9998779296875Q398.401123046875 319.80029296875 383.80096435546875 355.70062255859375Q369.2008056640625 391.6009521484375 342.6004638671875 410.00115966796875Q316.0001220703125 428.4013671875 279.599609375 428.4013671875Q225.399169921875 428.4013671875 197.0987548828125 387.00091552734375Q168.79833984375 345.6004638671875 168.79833984375 267.9998779296875Q168.79833984375 190.79931640625 197.0987548828125 149.1988525390625Q225.399169921875 107.598388671875 280.399658203125 107.598388671875Z';
const WORDMARK_TILES = [
  [0, '#00B7EB'],
  [100, '#EF4444'],
  [200, '#F59E0B'],
  [300, '#22C55E'],
  [400, '#D946EF'],
];
const WORDMARK_GLYPHS = [
  [WORDMARK_P, 'translate(19.550 87.275) scale(0.10500 -0.10500)'],
  [WORDMARK_E, 'translate(119.550 87.275) scale(0.10500 -0.10500)'],
  [WORDMARK_E, 'translate(219.550 87.275) scale(0.10500 -0.10500)'],
  [WORDMARK_R, 'translate(319.550 87.275) scale(0.10500 -0.10500)'],
  [WORDMARK_D, 'translate(419.550 87.275) scale(0.10500 -0.10500)'],
];
const brandWordmark = () => {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'peerd-pull-mark');
  svg.setAttribute('viewBox', '0 0 500 100');
  svg.setAttribute('aria-hidden', 'true');
  const defs = document.createElementNS(SVG_NS, 'defs');
  const clip = document.createElementNS(SVG_NS, 'clipPath');
  clip.setAttribute('id', 'peerd-wm-pull');
  const clipRect = document.createElementNS(SVG_NS, 'rect');
  clipRect.setAttribute('width', '500');
  clipRect.setAttribute('height', '100');
  clipRect.setAttribute('rx', '13.636');
  clipRect.setAttribute('ry', '13.636');
  clip.appendChild(clipRect);
  defs.appendChild(clip);
  svg.appendChild(defs);
  const group = document.createElementNS(SVG_NS, 'g');
  group.setAttribute('clip-path', 'url(#peerd-wm-pull)');
  for (const [x, fill] of WORDMARK_TILES) {
    const rect = document.createElementNS(SVG_NS, 'rect');
    rect.setAttribute('x', String(x));
    rect.setAttribute('y', '0');
    rect.setAttribute('width', '100');
    rect.setAttribute('height', '100');
    rect.setAttribute('fill', String(fill));
    group.appendChild(rect);
  }
  const letters = document.createElementNS(SVG_NS, 'g');
  letters.setAttribute('fill', '#FAFAFA');
  for (const [d, transform] of WORDMARK_GLYPHS) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('transform', transform);
    path.setAttribute('d', d);
    letters.appendChild(path);
  }
  group.appendChild(letters);
  svg.appendChild(group);
  return svg;
};

const STYLE_ID = 'peerd-pull-styles';
// A chip pinned top-right, just below each page's own action buttons
// (Run/Edit/Export on the notebook, the floating export/toggle on vm/app, all
// of which top out around 32px). It reads as a clear, present affordance, NOT
// a faint ghost; the owner wants it obvious. Styles are injected here so the
// one module is self-contained across three pages with three different
// stylesheets; each token has a literal fallback for a page that sets none.
// The very high z-index keeps the chip above app iframes and the editor overlay.
const CSS = `
.peerd-pull {
  position: fixed;
  top: 40px;
  right: 10px;
  z-index: 2147483000;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin: 0;
  padding: 6px 11px;
  font-family: var(--font-ui, system-ui, sans-serif);
  font-size: 12px;
  font-weight: 600;
  line-height: 1.3;
  color: var(--text, #F7F8FC);
  background: var(--elev, #292B39);
  border: 1px solid var(--border-strong, #9FA2B1);
  border-radius: 9px;
  cursor: pointer;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.35);
  transition: border-color 0.15s ease, transform 0.15s ease;
}
.peerd-pull:hover,
.peerd-pull:focus-visible {
  border-color: var(--text, #F7F8FC);
  transform: translateY(-1px);
}
.peerd-pull:focus-visible { outline: 2px solid var(--focus, #91A5FF); outline-offset: 2px; }
.peerd-pull-mark { display: block; width: auto; height: 12px; }
.peerd-pull-glyph { color: var(--secondary, #B6B9C9); }
/* Brief, auto-dismissing reminder under the button. The text TYPES IN, holds,
   then TYPES OUT behind a blinking block cursor that tracks the caret: a terminal
   feel. The hint font is monospace, so width is exactly N ch and the
   stepped reveal lands one glyph per step. --peerd-hint-w (set per-hint in JS to
   the char count) sizes both the stable box and the type animation's end width.
   pointer-events:none so it can never intercept a page click. */
.peerd-pull-hint {
  position: fixed;
  top: 74px;
  right: 10px;
  z-index: 2147482999;
  box-sizing: border-box;
  width: calc(var(--peerd-hint-w, 0px) + 26px);
  margin: 0;
  padding: 5px 9px;
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11px;
  line-height: 1.5;
  white-space: nowrap;
  color: var(--secondary, #B6B9C9);
  background: var(--elev, #292B39);
  border: 1px solid var(--border, #373947);
  border-radius: 8px;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.32);
  pointer-events: none;
  opacity: 0;
  animation: peerdHintBox 0.18s ease forwards;
}
/* The clipped text — width animates 0 → full (type in) and back (type out). */
.peerd-pull-hint-type {
  display: inline-block;
  overflow: hidden;
  white-space: nowrap;
  vertical-align: bottom;
  width: 0;
}
/* The tracking caret: a hard-blinking block. It
   rides inline right after the typed text, so it follows the caret as glyphs
   reveal and retract. */
.peerd-pull-hint-cursor {
  display: inline-block;
  width: 2px;
  height: 1em;
  margin-left: 1px;
  vertical-align: -0.1em;
  background: var(--text, #F7F8FC);
  animation: peerdHintBlink 1s steps(1, end) infinite;
}
@keyframes peerdHintBox    { to { opacity: 0.97; } }
@keyframes peerdHintType   { from { width: 0; } to { width: var(--peerd-hint-w, 0px); } }
@keyframes peerdHintUntype { from { width: var(--peerd-hint-w, 0px); } to { width: 0; } }
@keyframes peerdHintBlink  { 0%, 50% { opacity: 1; } 50.01%, 100% { opacity: 0; } }
@media (prefers-reduced-motion: reduce) {
  .peerd-pull { transition: none; }
  .peerd-pull:hover, .peerd-pull:focus-visible { transform: none; }
  .peerd-pull-hint { animation: none; opacity: 0.97; }
  .peerd-pull-hint-type { width: var(--peerd-hint-w, auto) !important; animation: none !important; }
  .peerd-pull-hint-cursor { animation: none; opacity: 0; }
}
`;

const injectStyles = () => {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  (document.head || document.documentElement).appendChild(style);
};

// ---- the toggle: state + the live nodes it drives ------------------------
// The button is a TOGGLE — "pull in peerd" when the panel is closed, "close"
// when it's open. State is module-scoped so the SW's surface broadcasts can
// re-render the label even when the panel is opened/closed from elsewhere.
let panelOpen = false;
/** @type {HTMLButtonElement | null} */ let btnEl = null;
/** @type {HTMLSpanElement | null} */ let labelEl = null;
/** @type {HTMLSpanElement | null} */ let glyphEl = null;

const renderToggle = () => {
  if (!btnEl || !labelEl || !glyphEl) return;
  // The wordmark is decorative (aria-hidden), so spell out the action for AT.
  if (panelOpen) {
    labelEl.textContent = 'close';
    glyphEl.textContent = '✕';
    btnEl.setAttribute('aria-label', 'Close the Peerd side panel');
    btnEl.title = '';
  } else {
    labelEl.textContent = 'pull in';
    glyphEl.textContent = '⇥';
    btnEl.setAttribute('aria-label', 'Open Peerd in the side panel');
    btnEl.title = 'The chat follows you to this tab';
  }
};

/** @type {((open: boolean) => void)[]} */
const panelListeners = [];

/** @param {boolean} open */
const setPanelOpen = (open) => {
  const next = !!open;
  if (next === panelOpen) return;
  panelOpen = next;
  if (next) removeHint();   // panel opened — the "pull in" reminder is moot
  renderToggle();
  for (const listener of panelListeners) listener(next);
};

// Tell `listener` whether the panel is open: once now, then on each change.
// mountPullInPeerd() keeps the state live.
// why exported: the App tab's full-screen handle hides while the panel is open.
/** @param {(open: boolean) => void} listener */
export const onPanelOpenChange = (listener) => {
  panelListeners.push(listener);
  listener(panelOpen);
};

// ---- the shortcut hint: a brief, auto-dismissing reminder ----------------
// A caption under the button, shown for ~7s on mount, teaching the global
// Alt+Shift+P shortcut where it's RELEVANT: you're standing on a peerd tab, away
// from the chat. Only shows when the panel is CLOSED (no point hinting "pull in"
// when it's already here). The bound chord comes from commands.getAll() so a
// rebind shows the real keys; unbound (a conflict cleared it) → we point at the
// toolbar icon instead. Built from nodes (no innerHTML) and pointer-events:none,
// so it can never intercept a page click or need sanitizing.
const HINT_ID = 'peerd-pull-hint';
const HINT_HOLD_MS = 2600;        // how long the fully-typed line lingers
const HINT_IN_PER_CHAR = 36;      // type-in pace (ms/char)
const HINT_OUT_PER_CHAR = 18;     // type-out is a touch faster

const removeHint = () => { const h = document.getElementById(HINT_ID); if (h) h.remove(); };

// Build the hint as [clipped text][tracking cursor]. Text is plain (monospace),
// so the stepped width reveal lands one glyph per step. Nodes only (no innerHTML).
/** @param {string} shortcut */
const buildHint = (shortcut) => {
  const text = shortcut
    ? `Press ${shortcut} to pull Peerd in`
    : 'Click the Peerd toolbar icon to pull it in';
  const hint = document.createElement('div');
  hint.id = HINT_ID;
  hint.className = 'peerd-pull-hint';
  hint.setAttribute('role', 'status');
  const typeEl = document.createElement('span');
  typeEl.className = 'peerd-pull-hint-type';
  typeEl.textContent = text;
  const cursor = document.createElement('span');
  cursor.className = 'peerd-pull-hint-cursor';
  cursor.setAttribute('aria-hidden', 'true');
  hint.append(typeEl, cursor);
  return { hint, typeEl, len: text.length };
};

const showHint = () => {
  if (panelOpen || document.getElementById(HINT_ID)) return;
  /** @param {string} shortcut */
  const mount = (shortcut) => {
    // Re-check: the panel may have opened (or a hint mounted) during the async
    // commands.getAll() round-trip.
    if (panelOpen || document.getElementById(HINT_ID)) return;
    const { hint, typeEl, len } = buildHint(shortcut);
    // Monospace → 1ch per char: the width sizes the stable box AND is the type
    // animation's end width, so each step reveals exactly one glyph.
    hint.style.setProperty('--peerd-hint-w', `${len}ch`);
    const tIn = len * HINT_IN_PER_CHAR;
    const tOut = len * HINT_OUT_PER_CHAR;
    // steps(len) is injected as a literal (CSS steps() won't take a var) — fine,
    // we built the element so we know the count.
    typeEl.style.animation =
      `peerdHintType ${tIn}ms steps(${len}, end) forwards, `
      + `peerdHintUntype ${tOut}ms steps(${len}, end) ${tIn + HINT_HOLD_MS}ms forwards`;
    (document.body || document.documentElement).appendChild(hint);
    setTimeout(() => hint.remove(), tIn + HINT_HOLD_MS + tOut + 250);
  };
  try {
    const p = browser.commands?.getAll?.();
    if (p?.then) p.then((cmds) => mount((cmds ?? []).find((x) => x.name === 'pull-in-peerd')?.shortcut || '')).catch(() => mount(''));
    else mount('');
  } catch { mount(''); }
};

// Ask the SW whether the panel is open right now — seeds the label at mount and
// re-syncs when the tab regains visibility (the panel may have been closed via
// its own X while we were looking elsewhere). Best-effort: if the SW is asleep
// we keep the last known (optimistic) state.
const syncPanelState = () => {
  resolveTabId();
  try {
    browser.runtime.sendMessage({ type: 'surfaces/get' })
      .then((raw) => {
        const r = /** @type {{ sidePanelOpen?: unknown } | null} */ (raw);
        if (r && typeof r.sidePanelOpen === 'boolean') setPanelOpen(r.sidePanelOpen);
      })
      .catch(() => {});
  } catch { /* no runtime */ }
};

// Optimistic toggle: flip the label immediately for snappy feedback, then the
// SW's surfaces/changed push reconciles it once the panel actually opens/closes
// (and corrects us if an open() was dropped).
const onToggleClick = () => {
  if (panelOpen) { closePanel(); setPanelOpen(false); }
  else { openPanel(); setPanelOpen(true); }
};

// Live sync: the SW pushes surfaces/changed on every panel open/close (incl. a
// close triggered from the panel itself), so a docked panel's state stays
// mirrored here with no click. Attached once.
let surfaceListenerAttached = false;
const listenForSurfaceChanges = () => {
  if (surfaceListenerAttached) return;
  try {
    browser.runtime.onMessage.addListener((/** @type {unknown} */ raw) => {
      const msg = /** @type {{ type?: unknown, sidePanelOpen?: unknown, sidePanelWindowIds?: unknown } | null} */ (raw);
      if (msg?.type === 'surfaces/changed') {
        if (Array.isArray(msg.sidePanelWindowIds)) {
          if (typeof cachedWindowId === 'number') {
            setPanelOpen(msg.sidePanelWindowIds.includes(cachedWindowId));
          } else if (typeof browser.tabs?.getCurrent === 'function') {
            syncPanelState();
          } else if (typeof msg.sidePanelOpen === 'boolean') {
            setPanelOpen(msg.sidePanelOpen);
          }
        } else if (typeof msg.sidePanelOpen === 'boolean') {
          setPanelOpen(msg.sidePanelOpen);
        }
      }
      return false;   // not ours to answer — let other listeners run
    });
    browser.tabs?.onAttached?.addListener((tabId, attachInfo) => {
      if (cachedTabId !== null && tabId === cachedTabId
          && typeof attachInfo?.newWindowId === 'number') {
        cachedWindowId = attachInfo.newWindowId;
        syncPanelState();
      }
    });
    surfaceListenerAttached = true;
  } catch { /* no runtime.onMessage in this context */ }
};

/**
 * Mount the "pull in peerd" toggle onto an engine tab page. Idempotent (a
 * second call returns the existing button) and a no-op where no panel/sidebar
 * API exists. Safe to call early - tabId resolves asynchronously and is
 * ready well before the user can click.
 *
 * @returns {HTMLButtonElement | null} the button, or null if not mounted
 */
export const mountPullInPeerd = () => {
  if (typeof document === 'undefined') return null;
  if (!panelKind()) return null;
  const existing = document.querySelector('.peerd-pull');
  if (existing) return /** @type {HTMLButtonElement} */ (existing);

  resolveTabId();
  injectStyles();

  const btn = document.createElement('button');
  btn.className = 'peerd-pull';
  btn.type = 'button';

  const label = document.createElement('span');
  label.className = 'peerd-pull-text';
  const glyph = document.createElement('span');
  glyph.className = 'peerd-pull-glyph';
  glyph.setAttribute('aria-hidden', 'true');

  btn.append(label, brandWordmark(), glyph);
  btn.addEventListener('click', onToggleClick);

  btnEl = btn; labelEl = label; glyphEl = glyph;
  renderToggle();                 // seed the closed-state label
  (document.body || document.documentElement).appendChild(btn);

  listenForSurfaceChanges();      // live updates pushed by the SW
  syncPanelState();               // seed real state (the panel may already be open)
  try {
    document.addEventListener('visibilitychange', () => { if (!document.hidden) syncPanelState(); });
  } catch { /* no document events */ }

  // Brief, auto-dismissing reminder of the global shortcut — delayed a beat so
  // the button lands first and syncPanelState can settle the real open-state
  // before we decide whether the "pull in" hint is even relevant.
  try { setTimeout(showHint, 600); } catch { /* no timers */ }

  return btn;
};
