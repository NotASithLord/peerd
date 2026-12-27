// @ts-check
// Options shell: grouped sidebar nav + the active section page.
//
// A pure projection of attrs { state, send, section }: the router in
// options.js resolves the hash to a section id and passes it in. Nav
// entries are plain `#!/…` anchors, NOT m.route.set calls: Mithril's
// hash router picks the change up via hashchange, and the component
// never needs an active router. That is also what lets component tests
// mount this shell directly (the same constraint that forced logs-view
// into a try/catch around m.route.param, solved structurally here).
//
// Brand rule: the wordmark drawing takes the text color. No part of the
// shell carries a brand color.

import m from '/vendor/mithril/mithril.js';
import { CHANNEL, DWEB_ENABLED } from '/shared/channel-config.js';
import { openHome } from '/shared/open-home.js';
import { wordmark } from '/shared/peerd-logo.js';
import { icon } from '/shared/icons.js';
// Reused-in-place management surfaces (sidepanel/ is chassis, not a
// peerd-* module, so no import boundary applies).
import { SkillsView } from '/sidepanel/components/skills-view.js';
import { HooksView } from '/sidepanel/components/hooks-view.js';
import { DenylistView } from '/sidepanel/components/denylist-view.js';
import { LearnedOriginsView } from '/sidepanel/components/learned-origins-view.js';
import { PacedOriginsView } from '/sidepanel/components/paced-origins-view.js';
import { ActorIsolationBanner } from '/sidepanel/components/actor-isolation-banner.js';
import { VaultGate } from '/sidepanel/components/vault-gate-lazy.js';
import { ProvidersSection } from '../sections/providers.js';
import { BehaviorSection } from '../sections/behavior.js';
import { VoiceSection } from '../sections/voice.js';
import { VaultSection } from '../sections/vault.js';
import { ApiIntegrationsSection } from '../sections/api-integrations.js';
import { CostsSection } from '../sections/costs.js';
import { TransferSection } from '../sections/transfer.js';
import { MemoryView } from '../sections/memory.js';
import { ActivityView } from '../sections/activity.js';
import { DwebSection } from '../sections/dweb.js';
/** Build the Options shell with the exact target-owned optional section. */
export const makeOptionsApp = (
  /** @type {any|null} */ ContributorMetricsSection = null,
) => {
const CONTRIBUTOR_METRICS_ENABLED = ContributorMetricsSection !== null;

// The IA: three permanent groups + preview-scoped additions. Both gates are
// build-time literals, so store artifacts structurally omit unavailable nav.
/** @type {{ label: string, items: [string, string][] }[]} */
const NAV = [
  {
    label: 'Agent',
    items: [
      ['providers', 'Providers & models'],
      ['behavior', 'Behavior'],
      ['voice', 'Voice & OCR'],
      ['skills', 'Skills'],
      ['hooks', 'Hooks'],
    ],
  },
  {
    label: 'Data & memory',
    items: [
      ['memory', 'Memory'],
      ['costs', 'Costs'],
      ['transfer', 'Backup & restore'],
      ...(CONTRIBUTOR_METRICS_ENABLED
        ? /** @type {[string, string][]} */ ([['contributor-metrics', 'Contributor metrics']])
        : []),
    ],
  },
  {
    label: 'Security',
    items: [
      ['vault', 'Vault & unlock'],
      ['api-integrations', 'API integrations'],
      ['denylist', 'Denylist'],
      // Its own entry rather than a block under Denylist: that page is ~164
      // seed patterns tall, so anything appended to it sits below the fold -
      // and an un-learn control nobody can find is the problem this fixes.
      ['learned-sites', 'Learned sites'],
      ['paced-sites', 'Paced sites'],
      ['activity', 'Activity'],
    ],
  },
  ...(DWEB_ENABLED
    ? [{ label: 'Preview', items: /** @type {[string, string][]} */ ([['dweb', 'Decentralized web']]) }]
    : []),
];

const SECTION_TITLES = Object.fromEntries(NAV.flatMap((g) => g.items));
// Settings sections that read or write secrets, credentials, memory, chat
// history, or agent-only config prompt for the passcode in place.
const LOCKED_SECTIONS = new Set([
  'providers', 'behavior', 'voice', 'skills', 'hooks',
  'memory', 'costs', 'contributor-metrics', 'vault',
  'api-integrations', 'denylist', 'learned-sites', 'paced-sites', 'activity',
]);

// why a link role on the nav mark: it opens Home, and the drawing inside is
// hidden from assistive tech so the link has one name.
const openHomeOnKey = (/** @type {KeyboardEvent} */ event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  event.preventDefault();
  openHome();
};
const navWordmark = () => m('.options-wordmark', {
  'aria-label': 'Peerd: back to home', role: 'link', tabindex: '0',
  onclick: () => openHome(),
  onkeydown: openHomeOnKey,
}, wordmark({ clipId: 'peerd-wm-options-nav', role: null, 'aria-label': null, 'aria-hidden': 'true' }));
// why attributes: the gate card rules belong to the first-run work, and an
// svg with no size fills its row.
const gateWordmark = () => wordmark({ clipId: 'peerd-wm-options-gate', width: 180, height: 36 });

/**
 * @param {string | null} heading
 * @param {string} copy
 */
const gate = (heading, copy) => m('.options-gate', m('.options-gate-card', [
  gateWordmark(),
  heading ? m('h2', heading) : null,
  m('p', copy),
]));

/** @typedef {import('../sections/reset-row.js').Send} Send */

/** @param {HTMLElement | null} nav @param {string} activeSection @param {any} ui */
const revealActiveNav = (nav, activeSection, ui) => {
  if (!nav || !activeSection || ui.lastRevealedSection === activeSection) return;
  const active = nav.querySelector('.options-nav-item.is-active');
  if (!(active instanceof HTMLElement)) return;
  const navRect = nav.getBoundingClientRect();
  if (navRect.height <= 0) return;
  ui.lastRevealedSection = activeSection;
  const itemRect = active.getBoundingClientRect();
  if (itemRect.top < navRect.top) {
    nav.scrollTop -= (navRect.top - itemRect.top);
  } else if (itemRect.bottom > navRect.bottom) {
    nav.scrollTop += (itemRect.bottom - navRect.bottom);
  }
};

const OptionsApp = {
  /** @param {{ state: any, attrs: { state: any, send: Send } }} vnode */
  oninit(vnode) {
    // Pending auto-memory suggestions count: feeds the badge on the
    // Memory nav entry (the discoverability affordance that used to be
    // the Context view's Memory-tab badge). Fed by the same
    // memory/suggestions route the Memory page itself uses.
    vnode.state.suggestionsCount = null;
    OptionsApp.refreshSuggestions(vnode);
  },

  /** @param {{ state: any, attrs: { state: any, send: Send } }} vnode */
  oncreate(vnode) {
    // why: approvals can also happen in-panel (or in another options
    // tab); re-pull the badge when the user comes back to this tab so
    // it doesn't advertise stale suggestions.
    vnode.state.onFocus = () => OptionsApp.refreshSuggestions(vnode);
    window.addEventListener('focus', vnode.state.onFocus);
  },

  /** @param {{state:any,attrs:{state:any,send:Send}}} vnode @param {{attrs:{state:any}}} old */
  onbeforeupdate(vnode, old) {
    const wasUnlocked = old.attrs.state?.vault?.initialized && !old.attrs.state?.vault?.locked;
    const isUnlocked = vnode.attrs.state?.vault?.initialized && !vnode.attrs.state?.vault?.locked;
    if (!wasUnlocked && isUnlocked) OptionsApp.refreshSuggestions(vnode);
    if (wasUnlocked && !isUnlocked) vnode.state.suggestionsCount = null;
    return true;
  },

  /** @param {{ state: any }} vnode */
  onremove(vnode) {
    window.removeEventListener('focus', vnode.state.onFocus);
  },

  /** @param {{ state: any, attrs: { state: any, send: Send } }} vnode */
  refreshSuggestions(vnode) {
    const s = vnode.attrs.state;
    if (!s || !s.vault?.initialized || s.vault.locked) return;
    vnode.attrs.send({ type: 'memory/suggestions' }).then((/** @type {any} */ r) => {
      vnode.state.suggestionsCount = r?.ok ? (r.suggestions?.length ?? 0) : 0;
      m.redraw();
    }).catch(() => {
      vnode.state.suggestionsCount = 0;
      m.redraw();
    });
  },

  // why no fold here: the page entry reads the state again after a lock, and
  // the locked state replaces this page with the gate.
  /** @param {{ state: { lockBusy?: boolean, lockFailed?: boolean }, attrs: { send: Send } }} vnode */
  async lock(vnode) {
    const ui = vnode.state;
    if (ui.lockBusy) return;
    ui.lockBusy = true;
    ui.lockFailed = false;
    try {
      const reply = await vnode.attrs.send({ type: 'vault/lock' });
      ui.lockFailed = reply?.ok !== true;
    } catch { ui.lockFailed = true; }
    finally { ui.lockBusy = false; m.redraw(); }
  },

  /** @param {{ state: any, attrs: { state: any, send: Send, section: string,
   * stateLoadFailed?: boolean, retryState?:()=>unknown } }} vnode */
  view(vnode) {
    const { state, send, section } = vnode.attrs;
    const ui = vnode.state;

    // Gate ladder. The page is reachable from chrome://extensions before
    // any vault exists, and unlock is a panel-only ceremony: this page
    // never renders unlock UI, it points at the panel and re-reads state
    // on focus. ("the peerd panel", not "side panel": Firefox renders a
    // sidebar, and the phrase covers both.)
    if (!state) {
      if (vnode.attrs.stateLoadFailed) {
        return m('.options-gate', m('.options-gate-card', [
          gateWordmark(),
          m('h2', 'Peerd is restarting'),
          m('p', 'Peerd did not finish starting this page.'),
          m('button.primary', {
            type: 'button',
            onclick: () => vnode.attrs.retryState?.(),
          }, 'Retry'),
        ]));
      }
      return gate(null, 'Loading…');
    }
    const vaultLocked = !state.vault?.initialized || state.vault.locked === true;
    if (vaultLocked) ui.suggestionsCount = null;
    const activeSection = section || (vaultLocked ? '' : 'providers');
    const gateSection = vaultLocked && activeSection !== '' && LOCKED_SECTIONS.has(activeSection);

    const count = ui.suggestionsCount ?? 0;
    /** @param {[string, string]} entry */
    const navItem = ([id, label]) => m('a.options-nav-item', {
      href: `#!/${id}`,
      class: activeSection === id ? 'is-active' : '',
      // why aria-current: the class alone marks the active entry visually;
      // a screen reader needs the programmatic current-page state.
      'aria-current': activeSection === id ? 'page' : undefined,
    }, [
      label,
      // Memory carries the pending-suggestions badge so proposals are
      // discoverable from anywhere on this page.
      (id === 'memory' && count > 0)
        ? m('span.mem-badge', {
            title: `${count} suggested note${count === 1 ? '' : 's'} awaiting review`,
          }, count)
        : null,
    ]);

    const publicLanding = () => m('.options-public-landing', [
      m('p', 'Public settings are ready right now without unlocking. Choose a private section from the list on the left whenever you want to unlock or set up Peerd.'),
      m('ul.options-public-list', [
        m('li', m('a.options-public-link', { href: '#!/transfer?target=file-import' }, [
          m('strong', 'Import an app from a file'),
          m('span', 'Add a local app file to your library.'),
        ])),
        m('li', m('a.options-public-link', { href: '#!/transfer' }, [
          m('strong', 'Backup & restore'),
          m('span', 'Import an app file, or unlock to export and restore your settings.'),
        ])),
        DWEB_ENABLED ? m('li', m('a.options-public-link', { href: '#!/dweb' }, [
          m('strong', 'Decentralized web'),
          m('span', 'Choose whether to turn on the decentralized web and view shared apps.'),
        ])) : null,
      ]),
    ]);

    return m('.options-shell', [
      m('nav.options-nav', {
        'aria-label': 'Settings sections',
        oncreate: (/** @type {{ dom: HTMLElement }} */ navVnode) => revealActiveNav(navVnode.dom, activeSection, ui),
        onupdate: (/** @type {{ dom: HTMLElement }} */ navVnode) => revealActiveNav(navVnode.dom, activeSection, ui),
      }, [
        navWordmark(),
        NAV.flatMap((group) => [
          m('.options-nav-group', group.label),
          ...group.items.map(navItem),
        ]),
        // why plain text: the store build is the normal state and shows no line.
        CHANNEL === 'preview' || CHANNEL === 'dev' ? m('p.options-nav-channel', `Channel: ${CHANNEL}`) : null,
      ]),
      m('main.options-content', m('.options-page', [
        // why before the title: the button floats to the end of the title line.
        !vaultLocked ? m('button.secondary.options-lock', {
          type: 'button',
          disabled: ui.lockBusy === true,
          onclick: () => OptionsApp.lock(vnode),
        }, [icon('lock', 16), 'Lock']) : null,
        m('h2', SECTION_TITLES[activeSection] ?? 'Settings'),
        ui.lockFailed ? m('p.error', { role: 'alert' }, 'Peerd could not lock the vault. Try again.') : null,
        !vaultLocked ? m(ActorIsolationBanner, { capability: state.capabilities?.actorExecution, send }) : null,
        activeSection === ''
          ? publicLanding()
          : gateSection
            ? m('.vault-inline-section', m(VaultGate, { state, send, promptScope: 'agent' }))
            : OptionsApp.section(vnode, activeSection),
      ])),
    ]);
  },

  /** @param {{ attrs: { state: any, send: Send, section: string, target?: string | null, getVaultSnapshot?: () => { locked: boolean, unlockedAt: number, unlockEpoch: number } }, state: any }} vnode @param {string} [resolvedSection] */
  section(vnode, resolvedSection) {
    const { state, send, target, getVaultSnapshot } = vnode.attrs;
    const section = resolvedSection || vnode.attrs.section || 'providers';
    switch (section) {
      case 'providers': return m(ProvidersSection, { state, send });
      case 'behavior':  return m(BehaviorSection, { state, send });
      case 'voice':     return m(VoiceSection, { state, send });
      // Self-fetching management surfaces, reused verbatim from the
      // panel's component set: they consume only {send} (+ state).
      case 'skills':    return m(SkillsView, { state, send });
      case 'hooks':     return m(HooksView, { send });
      case 'memory':    return m(MemoryView, {
        state,
        send,
        // Keep the nav badge honest after approve/dismiss.
        onSuggestionsChanged: () => OptionsApp.refreshSuggestions(vnode),
      });
      case 'costs':     return m(CostsSection, { state, send });
      case 'transfer':  return m(TransferSection, { state, send, target, getVaultSnapshot });
      case 'contributor-metrics': return CONTRIBUTOR_METRICS_ENABLED
        ? m(ContributorMetricsSection, { send }) : null;
      case 'vault':     return m(VaultSection, { state, send });
      // Git credentials are folded UNDER API integrations (both are host/origin-bound
      // vault secrets): ApiIntegrationsSection renders the GitCredentialsSection as a
      // subsection, so there is no standalone git-credentials route/nav entry.
      case 'api-integrations': return m(ApiIntegrationsSection, { send });
      case 'denylist':  return m(DenylistView, { send });
      // The inverse of the denylist: sites peerd itself decided are the user's.
      case 'learned-sites': return m(LearnedOriginsView, { send });
      case 'paced-sites': return m(PacedOriginsView, { send });
      case 'activity':  return m(ActivityView, { send });
      case 'dweb':      return DWEB_ENABLED ? m(DwebSection, { state, send }) : null;
      default:          return m('p.muted', 'Unknown section.');
    }
  },
};

return OptionsApp;
};
