// @ts-check
// First-run onboarding.
//
// Shown ONCE per profile: after vault setup, before the first chat
// (route gating lives in home.js via needsOnboarding below). Three jobs:
//
//   1. Choose and verify the provider that will answer the first chat.
//   2. Name your AI peer. The greeting's name is inline-editable and
//      writes peerName on the default profile. The complete name renders
//      immediately without animation. The name only ever reflects in chat
//      transcripts (the assistant row label).
//   3. Seed the user doc: two optional basic-facts questions persisted
//      into memory's 'user' scope (editable later from the options
//      page). Skipping everything writes nothing.
//
// SHAPE: one question on screen at a time, each with its own Skip. The
// rail layout asks for the provider first and then the network choice.
// The browser shell asks the network choice first, as a full page. Reduced
// motion collapses the step slide to instant.
//
// EDITING MECHANICS (why an <input> + mirror): the real <input> owns the
// caret with TRANSPARENT text (caret-color stays visible) stretched
// absolutely over an IN-FLOW mirror that renders the full name. The
// mirror being in-flow means the wrap is sized by real laid-out glyphs
// (exact for any charset, no `ch` arithmetic).
//
// The SW owns all persistence ('onboarding/complete'); this component
// is a projection plus a single send.

import m from '/vendor/mithril/mithril.js';
import { PEER_NAME_MAX } from '/peerd-runtime/ui.js';
import { ProviderStep } from './onboarding-provider-step.js';
import { PeerNetworkStep, networkChoiceIsPage } from './onboarding-network-step.js';
import { DWEB_ENABLED } from '/shared/channel-config.js';

export { PeerNetworkStep };

/** @typedef {import('../chat-reducer.js').ChatState} ChatState */
/** @typedef {(msg: object) => Promise<any>} Send */

/**
 * Component-local state for OnboardingView.
 * @typedef {Object} OnbState
 * @property {string} peerName
 * @property {string} callMe
 * @property {string} notes
 * @property {boolean} busy
 * @property {boolean} networkChoice
 * @property {string|null} error
 * @property {number} step
 * @property {''|'out'|'in'} anim
 * @property {ReturnType<typeof setTimeout>|null} stepTimer
 */

/**
 * Should the panel intercept every route with the onboarding screen?
 * Pure over the panel state shape: only when the vault is usable AND
 * the SW has pushed a default profile whose onboarding latch is still
 * open. INITIAL_STATE assumes complete, so this can only flip true off
 * a real SW push - no first-paint flash for existing installs.
 *
 * @param {ChatState} [state]  side-panel state
 * @returns {boolean}
 */
export const needsOnboarding = (state) => !!(
  state?.vault?.initialized
  && !state.vault.locked
  && state.profile
  && state.profile.onboardingComplete === false
);

// The question of each step. Step 0 (provider), step 1 (the greeting) and
// step 4 (the network choice) have their own heading.
const STEP_QUESTIONS = [null, null, 'What should I call you?', 'Anything else about you I should know?'];

const reducedMotion = () =>
  !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

const inBrowserShell = () => document.documentElement.dataset.shell === 'browser';

// Step transition: brief slide-out → swap → slide-in (CSS drives the
// motion; reduced motion swaps instantly, and so does a step that leaves
// the network choice page, which has no column to slide).
/**
 * @param {OnbState} ui
 * @param {number} next
 * @param {boolean} [instant]
 */
const goToStep = (ui, next, instant = false) => {
  if (ui.busy) return;
  const swap = () => {
    ui.stepTimer = null;
    ui.step = next;
    ui.anim = 'in';
    m.redraw();
  };
  if (instant || reducedMotion()) { ui.anim = ''; swap(); return; }
  ui.anim = 'out';
  m.redraw();
  // Track the slide-transition timer so onremove can cancel it — otherwise an
  // unmount within the 170ms window (e.g. a vault auto-lock) fires swap()
  // against detached component state. Clear any prior one first.
  if (ui.stepTimer) clearTimeout(ui.stepTimer);
  ui.stepTimer = setTimeout(swap, 170);
};

/** @typedef {{ state: OnbState, attrs: { send: Send, state?: ChatState,
 * reconcileState?:()=>Promise<any>, page?: boolean,
 * onNetworkChoice?:(enabled:boolean)=>void, onChosen?:(enabled:boolean)=>void } }} OnbVnode */

export const OnboardingView = {
  /** @param {OnbVnode} vnode */
  oninit(vnode) {
    vnode.state.peerName = vnode.attrs.state?.profile?.peerName || 'Peerd';
    vnode.state.callMe = '';
    vnode.state.notes = '';
    vnode.state.busy = false;
    vnode.state.networkChoice = DWEB_ENABLED && vnode.attrs.state?.settings?.dwebChoiceMade !== true;
    vnode.state.error = null;
    // Stable step ids. why 4 first in the browser shell: the network choice
    // is the first page there; the rail layout asks for the provider first.
    vnode.state.step = vnode.state.networkChoice && inBrowserShell() ? 4 : 0;
    vnode.state.anim = '';      // ''|'out'|'in' - step transition class
    vnode.state.stepTimer = null;
  },

  /** @param {OnbVnode} vnode */
  onremove(vnode) {
    if (vnode.state.stepTimer) clearTimeout(vnode.state.stepTimer);
  },

  /** @param {OnbVnode} vnode */
  view({ attrs, state: ui }) {
    const { send, reconcileState } = attrs;
    // why one path for Start AND Skip: both must flip the SW-persisted
    // onboardingComplete latch (the screen never re-fires either way);
    // Skip just sends facts:null so no memory is seeded. An edited peer
    // name survives Skip - renaming is an explicit act even when the
    // facts are skipped.
    /** @param {{ callMe: string, notes: string }|null} facts */
    const finish = async (facts) => {
      if (ui.busy) return;
      ui.busy = true;
      ui.error = null;
      m.redraw();
      try {
        const reply = await send({ type: 'onboarding/complete', peerName: ui.peerName, facts });
        // On success the SW pushes fresh state and the route gate lifts
        // itself — no local navigation here.
        if (!reply?.ok) ui.error = reply?.outcomeKnown === false
          ? 'Peerd could not confirm the save. Checking your profile before allowing another attempt.'
          : 'Your onboarding details could not be saved.';
      } catch {
        ui.error = 'Peerd could not confirm the save. Checking your profile before allowing another attempt.';
      } finally {
        try { await reconcileState?.(); } catch {}
        ui.busy = false;
        m.redraw();
      }
    };

    // Long names scale the greeting down instead of overflowing the
    // card - the name block is a single unbreakable line (input +
    // mirror), so the type size is the only safe degree of freedom.
    const helloSize = ui.peerName.length > 22 ? 'is-long'
      : ui.peerName.length > 14 ? 'is-mid' : '';

    // why finish-vs-null: skipping every question must write nothing
    // (the original one-shot contract) — empty answers collapse to
    // facts:null so the SW's seedUserDocBody path never runs at all.
    const submit = () => {
      const callMe = ui.callMe.trim();
      const notes = ui.notes.trim();
      finish(callMe === '' && notes === '' ? null : { callMe, notes });
    };

    // Step bodies. ONE on screen at a time — the funnel.
    const stepName = [
      m('h2.onboarding-hello', { class: helloSize }, [
        'Hello, I’m ',
        m('span.peer-name-wrap', {
          title: 'Click to rename your AI peer',
          // The wrap is the visual affordance (dashed underline); a
          // click anywhere on it lands focus in the input.
          onclick: (/** @type {Event} */ e) => {
            /** @type {HTMLInputElement|null} */ (
              /** @type {HTMLElement} */ (e.currentTarget).querySelector('input'))?.focus();
          },
        }, [
          // why mirror-first: the MIRROR is the in-flow element, so the
          // wrap's width is the real laid-out glyph width (correct for
          // CJK/emoji where `ch` math lies); the input is stretched
          // absolutely over it and stays caret-aligned because both
          // render the same string in the same font.
          m('span.peer-name-mirror', { 'aria-hidden': 'true' }, ui.peerName),
          m('input.peer-name-input', {
            type: 'text',
            spellcheck: 'false',
            autocomplete: 'off',
            maxlength: PEER_NAME_MAX,
            'aria-label': 'Your AI peer’s name (editable)',
            value: ui.peerName,
            oninput: (/** @type {Event} */ e) => { ui.peerName = /** @type {HTMLInputElement} */ (e.target).value; },
            onkeydown: (/** @type {KeyboardEvent} */ e) => {
              // Enter = "I'm done naming" — advance the funnel.
              if (e.key === 'Enter') { e.preventDefault(); goToStep(ui, 2); }
            },
            onblur: (/** @type {Event} */ e) => {
              // An emptied name visibly falls back so the user is never
              // staring at a nameless greeting. (The SW normalizes again
              // at the store chokepoint.)
              if (!(/** @type {HTMLInputElement} */ (e.target).value ?? '').trim()) { ui.peerName = 'Peerd'; }
            },
          }),
        ]),
      ]),
      m('p.muted.onboarding-edit-hint',
        'Click the name to change it. It shows in your chats.'),
      m('.onboarding-actions', [
        m('button.primary', {
          type: 'button', disabled: ui.busy,
          onclick: () => goToStep(ui, 2),
        }, 'Continue'),
        m('button.secondary.onboarding-skip', {
          type: 'button', disabled: ui.busy,
          // Skip = don't rename: revert any half-edit, move on.
          onclick: () => { ui.peerName = ui.peerName.trim() || 'Peerd'; goToStep(ui, 2); },
        }, 'Skip'),
      ]),
    ];

    // Steps 2 and 3 share a shape: the question, one field and the actions.
    /**
     * @param {{ id: string, value: string, setValue: (v: string) => void, multiline: boolean, last: boolean }} args
     */
    const askStep = ({ id, value, setValue, multiline, last }) => [
      m('h2.onb-ask', m('label', { for: id }, STEP_QUESTIONS[ui.step])),
      m('.onb-ask-box',
        multiline
          ? m('textarea', {
              id, rows: 3, value, disabled: ui.busy,
              oncreate: (/** @type {{ dom: HTMLElement }} */ v) => v.dom.focus(),
              oninput: (/** @type {Event} */ e) => setValue(/** @type {HTMLTextAreaElement} */ (e.target).value),
              onkeydown: (/** @type {KeyboardEvent} */ e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); }
              },
            })
          : m('input', {
              id, type: 'text', autocomplete: 'nickname', value, disabled: ui.busy,
              oncreate: (/** @type {{ dom: HTMLElement }} */ v) => v.dom.focus(),
              oninput: (/** @type {Event} */ e) => setValue(/** @type {HTMLInputElement} */ (e.target).value),
              onkeydown: (/** @type {KeyboardEvent} */ e) => {
                if (e.key === 'Enter') { e.preventDefault(); goToStep(ui, 3); }
              },
            })),
      m('p.muted.onb-hint-line', 'Optional. You can change it later in Settings.'),
      m('.onboarding-actions', [
        m('button.primary', {
          type: 'button', disabled: ui.busy,
          onclick: () => (last ? submit() : goToStep(ui, 3)),
        }, ui.busy ? '…' : last ? 'Start' : 'Continue'),
        m('button.secondary.onboarding-skip', {
          type: 'button', disabled: ui.busy,
          onclick: () => { setValue(''); (last ? submit() : goToStep(ui, 3)); },
        }, 'Skip'),
      ]),
    ];

    // why two orders: the browser shell opens on the network choice page;
    // the rail layout keeps the provider first.
    const networkFirst = ui.networkChoice && inBrowserShell();
    const networkPage = networkChoiceIsPage(attrs);
    const networkStep = () => m(PeerNetworkStep, {
      send, reconcileState, page: attrs.page,
      onNetworkChoice: attrs.onNetworkChoice, onChosen: attrs.onChosen,
      onDone: () => goToStep(ui, networkFirst ? 0 : 1, networkPage),
    });
    // The page variant is not a step of the narrow column.
    if (ui.step === 4 && networkPage) return networkStep();
    const body = ui.step === 0
      ? m(ProviderStep, { send, onDone: () => goToStep(ui, ui.networkChoice && !networkFirst ? 4 : 1) })
      : ui.step === 4 ? networkStep()
      : ui.step === 1 ? stepName
      : ui.step === 2 ? askStep({
          id: 'onb-call', value: ui.callMe,
          setValue: (v) => { ui.callMe = v; }, multiline: false, last: false,
        })
      : askStep({
          id: 'onb-notes', value: ui.notes,
          setValue: (v) => { ui.notes = v; }, multiline: true, last: true,
        });

    return m('.onboarding-view', m('.onboarding-card', [
      m('.onb-step', { class: ui.anim ? `is-${ui.anim}` : '' }, body),
      ui.error ? m('p.error', ui.error) : null,
    ]));
  },
};


// why: upgrades need only the unrecorded network choice, not personal setup.
export const OnboardingGate = {
  /** @param {{attrs: any}} vnode */
  view({ attrs }) {
    return needsOnboarding(attrs.state) ? m(OnboardingView, attrs)
      : networkChoiceIsPage(attrs) ? m(PeerNetworkStep, attrs)
      : m('.onboarding-view', m('.onboarding-card', m(PeerNetworkStep, attrs)));
  },
};
