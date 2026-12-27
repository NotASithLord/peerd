// @ts-check
// home/first-tab.js - pure rules for "Keep peerd as the first tab": the
// one-time offer after the first setup (on Home or in the side panel), the
// one-time hint in the pinned tab, and the live state that Home's tab icon
// and title show.
//
// A pinned tab shows only its icon, so the icon carries the state: a ring
// while peerd works, and a dot when a reply came while you were elsewhere.
// No sends, no DOM: home.js applies the results. Bun tests pin each rule.

import { LOGO_TILE } from '/shared/peerd-logo.js';

/** @typedef {'idle'|'working'|'reply'} TabPresence */
/**
 * @typedef {{ presence: TabPresence, streaming: boolean, sessionId: string|null,
 *   looked: boolean }} PresenceState
 *   looked - Home is in view as a turn ends, so the user saw the reply.
 */

/**
 * Home's first-run gate: onboarding, or the one network choice that an
 * existing profile still has to make.
 * @param {{ profile?: { onboardingComplete?: unknown } | null,
 *   settings?: { dwebChoiceMade?: unknown } | null } | null | undefined} state
 * @param {boolean} dwebEnabled
 */
export const setupPending = (state, dwebEnabled) =>
  state?.profile?.onboardingComplete === false
  || dwebEnabled && state?.settings?.dwebChoiceMade === false;

/**
 * The offer shows once: on the surface that saw setup finish, until the user
 * answers it there or the settings say it was answered.
 * The browser shell has no pinned first tab, so the offer never shows there.
 * @param {{ sawSetup: boolean, answered: boolean, inBrowser?: boolean,
 *   settings?: { firstTabEnabled?: unknown, firstTabOffered?: unknown } | null }} input
 */
export const firstTabOfferVisible = ({ sawSetup, answered, settings, inBrowser = false }) => !inBrowser
  && sawSetup && !answered
  && settings?.firstTabOffered !== true && settings?.firstTabEnabled !== true;

/**
 * In the side panel, "Keep it" opens the new tabs out of sight, so one line
 * says what changed. It goes once the chat starts.
 * @param {{ kept: boolean, messages: number }} input
 */
export const firstTabKeptVisible = ({ kept, messages }) => kept && messages === 0;

/** @param {'keep'|'later'} answer @returns {Record<string, boolean>} */
export const firstTabOfferPatch = (answer) => answer === 'keep'
  ? { firstTabEnabled: true, firstTabOffered: true }
  : { firstTabOffered: true };

/**
 * The hint shows in a pinned Home tab until the user says "Got it". It never
 * shows in the browser shell.
 * @param {{ pinned?: boolean, seen: boolean, inBrowser?: boolean }} input
 */
export const firstTabHintVisible = ({ pinned, seen, inBrowser = false }) => !inBrowser && pinned === true && !seen;

/** @type {PresenceState} */
export const INITIAL_PRESENCE = Object.freeze({
  presence: 'idle', streaming: false, sessionId: null, looked: false,
});

/**
 * A reply is ready only when a turn of the same chat ends while Home is out
 * of view and the side panel is closed. Coming back to Home, or opening the
 * panel, clears it. A chat switch also ends the streaming flag: it is not a
 * reply.
 * @param {PresenceState} prev
 * @param {{ streaming: boolean, sessionId: string|null, hidden: boolean,
 *   panelOpen: boolean }} now
 * @returns {PresenceState}
 */
export const nextPresence = (prev, { streaming, sessionId, hidden, panelOpen }) => {
  const turnEnded = prev.streaming && !streaming && prev.sessionId === sessionId;
  const unseen = hidden && !panelOpen;
  /** @type {TabPresence} */
  const presence = streaming ? 'working'
    : unseen && (turnEnded || prev.presence === 'reply') ? 'reply' : 'idle';
  return { presence, streaming, sessionId, looked: turnEnded && !hidden };
};

/** Another Home showed the reply. @param {PresenceState} state @returns {PresenceState} */
export const clearReply = (state) => state.presence === 'reply'
  ? { ...state, presence: 'idle', looked: false } : state;

/**
 * A lost port (the worker restarted) is not a reply, and it does not clear a
 * reply the user has not seen yet. Only the working state goes.
 * @param {PresenceState} state @returns {PresenceState}
 */
export const presenceAfterPortLoss = (state) => ({
  ...INITIAL_PRESENCE, presence: state.presence === 'reply' ? 'reply' : 'idle',
});

/**
 * With chat in the side panel, a pinned Home tab shows the apps: the "open
 * your apps" half of its hint. Other Home tabs show Actors.
 * @param {{ pinned?: boolean, discover: boolean }} input
 */
export const viewBesidePanel = ({ pinned, discover }) => pinned !== true ? 'actors'
  : discover ? 'discover' : 'library';

// The extension icon: the five horizontal module-color stripes with the white
// lowercase p, on the logo's own 96-unit grid.
const MARK = `<defs><clipPath id="r"><rect width="${LOGO_TILE.size}" height="${LOGO_TILE.size}" rx="${LOGO_TILE.radius}" ry="${LOGO_TILE.radius}"/></clipPath></defs>`
  + `<g clip-path="url(#r)">${LOGO_TILE.stripes.map((stripe) =>
    `<rect y="${stripe.y}" width="${LOGO_TILE.size}" height="${stripe.height}" fill="${stripe.fill}"/>`).join('')}</g>`
  + `<path transform="${LOGO_TILE.glyph.transform}" d="${LOGO_TILE.glyph.d}" fill="${LOGO_TILE.glyph.fill}"/>`;
/** @param {number} x @param {number} y @param {number} size */
const mark = (x, y, size) =>
  `<g transform="translate(${x} ${y}) scale(${size / LOGO_TILE.size})">${MARK}</g>`;

// The working ring: one arc in the accent color of the pair, as on the
// spinner. Chrome does not animate a tab icon, so the arc is still.
const RING_RADIUS = 14.4;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;
const RING = `<circle cx="16" cy="16" r="${RING_RADIUS}" fill="none" stroke="#91A5FF" stroke-width="2.6"`
  + ` stroke-linecap="round" stroke-dasharray="${(RING_LENGTH * 0.7).toFixed(3)} ${(RING_LENGTH * 0.3).toFixed(3)}"`
  + ' transform="rotate(-90 16 16)"/>';

// The reply dot sits on the mark's top right corner. A clear ring cut from
// the mark lets the tab strip's own color show around it.
const DOT = '<style>.d{fill:#1a1a1a}@media (prefers-color-scheme:dark){.d{fill:#f3f3ef}}</style>'
  + '<mask id="m"><rect width="32" height="32" fill="#fff"/><circle cx="27" cy="5" r="7.4"/></mask>'
  + `<g mask="url(#m)">${mark(0, 4, 28)}</g><circle class="d" cx="27" cy="5" r="5"/>`;

/** @param {string} body */
const svgIcon = (body) => `data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">${body}</svg>`)}`;

/**
 * The tab icon for each state. Idle is the packaged extension icon, the one
 * the tab shows before Home sets any icon.
 * @param {TabPresence} presence
 */
export const presenceIcon = (presence) => presence === 'working'
  ? svgIcon(mark(7, 7, 18) + RING)
  : presence === 'reply' ? svgIcon(DOT) : '/icons/icon32.png';

/**
 * The tab title: the tooltip of a pinned tab and its name for screen readers.
 * Firefox marks a pinned tab whose title changes in the background, and the
 * mark stays until the user selects that tab. So in Firefox the title stays
 * put, and the icon alone shows the state.
 * @param {TabPresence} presence @param {string} idleTitle @param {boolean} firefox
 */
export const presenceTitle = (presence, idleTitle, firefox) => firefox ? idleTitle
  : presence === 'working' ? 'Peerd is working…'
    : presence === 'reply' ? 'Peerd has a reply' : idleTitle;
