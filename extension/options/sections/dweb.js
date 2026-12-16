// @ts-check
// Options → Decentralized web (preview packages only).
//
// Ported from the panel's dweb section. DWEB_ENABLED is a build-time
// literal: the store package's copy of channel-config.js has it false, the
// options shell never registers this route or nav entry, the dwebEnabled
// key doesn't exist in CHANNEL_DEFAULTS, and the module behind loadDweb()
// isn't even in that artifact — this file is structurally dead code
// there. loadDweb() from /shared/dweb-loader.js is the ONE sanctioned
// path to the module (packaging/check-dweb-boundary.ts enforces it).

import m from '/vendor/mithril/mithril.js';
import { loadDweb } from '/shared/dweb-loader.js';
import { DWEB_ENABLED } from '/shared/channel-config.js';
import { openHome } from '/shared/open-home.js';
import { resetRow } from './reset-row.js';
import { settingsRow, toggleSwitch, rowController } from '../components/settings-row.js';
import { VaultGate } from '/sidepanel/components/vault-gate-lazy.js';

/** @typedef {import('./reset-row.js').Send} Send */

/** @param {any} status */
const isNetworkConnected = (status) => {
  if (!status || typeof status !== 'object') return false;
  if (status.connected === true) return true;
  if (status.running === true) {
    if (status.rendezvous === 'up') return true;
    if (typeof status.linkedCount === 'number' && Number.isInteger(status.linkedCount) && status.linkedCount > 0) {
      return true;
    }
  }
  return false;
};

export const DwebSection = {
  /** @param {{ attrs?: { state?: any, send?: Send, loadStatus?: () => Promise<any> }, state: any }} vnode */
  oninit(vnode) {
    vnode.state.dwebStatus = null;             // { available, phase, did, running?, rendezvous?, linkedCount?, connected?, liveUnavailable? }
    vnode.state.dwebBusy = false;
    vnode.state.dwebError = null;
    vnode.state.dwebStopIncomplete = false;
    vnode.state.dwebOutcomeUnknown = false;
    vnode.state.latestAttrs = vnode.attrs;
    vnode.state.lastDwebEnabled = !!vnode.attrs?.state?.settings?.dwebEnabled;
    vnode.state.fetchSeq = 0;
    vnode.state.removed = false;
    /** @type {ReturnType<typeof setTimeout> | null} */
    vnode.state.pollTimer = null;
    const cancelPoll = () => {
      if (vnode.state.pollTimer !== null) {
        clearTimeout(vnode.state.pollTimer);
        vnode.state.pollTimer = null;
      }
    };
    const clearLiveStatus = () => {
      cancelPoll();
      vnode.state.fetchSeq += 1;
      if (vnode.state.dwebStatus) {
        vnode.state.dwebStatus = {
          ...vnode.state.dwebStatus,
          connected: false,
          running: false,
          rendezvous: 'none',
          linkedCount: 0,
          liveUnavailable: false,
        };
      }
    };
    /** @param {any} [attrs] @param {boolean} [enabledOverride] */
    const fetchStatus = (attrs = vnode.state.latestAttrs, enabledOverride = undefined) => {
      if (!DWEB_ENABLED || vnode.state.removed) return;
      cancelPoll();
      const enabled = typeof enabledOverride === 'boolean'
        ? enabledOverride
        : !!attrs?.state?.settings?.dwebEnabled;
      const seq = ++vnode.state.fetchSeq;
      const customLoad = typeof attrs?.loadStatus === 'function';
      const loadStatus = attrs?.loadStatus ?? (async () => {
        const [clientStatus, liveInfo] = await Promise.all([
          loadDweb().then((client) => client.getStatus()).catch(() => null),
          enabled
            ? attrs?.send?.({ type: 'dweb/distributed/info' }).catch(() => null)
            : Promise.resolve(null),
        ]);
        if (!clientStatus && !liveInfo) return null;
        const hasLive = !!(liveInfo && liveInfo.ok !== false && typeof liveInfo.running === 'boolean');
        return {
          ...(clientStatus ?? {}),
          ...(hasLive ? {
            running: liveInfo.running,
            rendezvous: liveInfo.rendezvous,
            linkedCount: liveInfo.linkedCount,
            did: liveInfo.did || clientStatus?.did || null,
          } : {}),
          ...(enabled && liveInfo?.ok === false ? { liveUnavailable: true } : {}),
        };
      });
      loadStatus()
        .then((/** @type {any} */ s) => {
          if (vnode.state.removed || seq !== vnode.state.fetchSeq) return;
          vnode.state.dwebStatus = s;
          if (enabled && !customLoad && s && !s.liveUnavailable && !isNetworkConnected(s)) {
            vnode.state.pollTimer = setTimeout(() => {
              vnode.state.pollTimer = null;
              if (!vnode.state.removed && vnode.state.lastDwebEnabled) {
                fetchStatus(vnode.state.latestAttrs, true);
              }
            }, 2_500);
          }
          m.redraw();
        })
        .catch(() => {});
    };
    vnode.state.fetchStatus = fetchStatus;
    vnode.state.clearLiveStatus = clearLiveStatus;
    vnode.state.cancelPoll = cancelPoll;
    fetchStatus(vnode.attrs);
  },

  /** @param {{ attrs?: { state?: any, send?: Send, loadStatus?: () => Promise<any> }, state: any }} vnode */
  onbeforeupdate(vnode) {
    vnode.state.latestAttrs = vnode.attrs;
    const enabled = !!vnode.attrs?.state?.settings?.dwebEnabled;
    if (enabled !== vnode.state.lastDwebEnabled) {
      vnode.state.lastDwebEnabled = enabled;
      if (enabled) {
        vnode.state.fetchStatus?.(vnode.attrs, true);
      } else {
        vnode.state.clearLiveStatus?.();
      }
    }
  },

  /** @param {{ state: any }} vnode */
  onremove(vnode) {
    vnode.state.removed = true;
    vnode.state.fetchSeq += 1;
    vnode.state.cancelPoll?.();
  },

  /** @param {{ attrs: { state: any, send: Send }, state: any }} vnode */
  view: ({ attrs: { state, send }, state: ui }) => {
    // Preview-only key; undefined (and unrenderable) on store packages.
    const dwebEnabled = !!state.settings?.dwebEnabled;
    const agentOn = !!state.settings?.dwebAgentEnabled;
    const vaultLocked = Boolean(state?.vault && (!state.vault.initialized || state.vault.locked === true));
    const { whyOpen, toggleWhy, toggleRow } = rowController(ui);

    // The network switch is NOT a plain toggleRow: it has a third state. When
    // the setting persisted Off but the live network refused to stop, the
    // stored value and the running network disagree, and the row has to say
    // so rather than showing a clean OFF. An explicit Retry stop button keeps
    // recovery discoverable and requests Off again rather than negating
    // `dwebEnabled`.
    const networkBusy = !!ui.dwebBusy;
    const stopFailed = !!ui.dwebStopIncomplete;
    const applyNetwork = async () => {
      if (ui.dwebBusy) return;
      if (ui.dwebOutcomeUnknown) {
        location.reload();
        return;
      }
      const targetEnabled = stopFailed ? false : !dwebEnabled;
      ui.dwebBusy = true;
      ui.dwebError = null;
      try {
        const reply = await send({ type: 'settings/update', patch: { dwebEnabled: targetEnabled } });
        if (reply?.outcomeKnown === false) {
          ui.dwebOutcomeUnknown = true;
          ui.dwebStopIncomplete = false;
          ui.dwebError = 'Peerd could not confirm whether the dweb change finished. Reload settings to reconcile before changing it again.';
        } else if (reply?.ok) {
          ui.dwebOutcomeUnknown = false;
          ui.dwebStopIncomplete = false;
          const nextEnabled = typeof reply?.settings?.dwebEnabled === 'boolean'
            ? reply.settings.dwebEnabled
            : targetEnabled;
          if (!nextEnabled) {
            ui.lastDwebEnabled = false;
            ui.clearLiveStatus?.();
          } else if (ui.lastDwebEnabled !== true) {
            ui.lastDwebEnabled = true;
            ui.fetchStatus?.(ui.latestAttrs, true);
          }
        } else if (!targetEnabled && reply?.settings?.dwebEnabled === false) {
          ui.dwebStopIncomplete = true;
          ui.dwebError = 'dweb is set to Off, but the live network could not be stopped. Restart Peerd or try again.';
        } else {
          ui.dwebError = 'Could not update dweb. Try again.';
        }
      } catch {
        ui.dwebOutcomeUnknown = true;
        ui.dwebStopIncomplete = false;
        ui.dwebError = 'Peerd could not confirm whether the dweb change finished. Reload settings to reconcile before changing it again.';
      } finally {
        ui.dwebBusy = false;
        m.redraw();
      }
    };
    // Status belongs INSIDE the network row, not between the two rows: it is
    // only meaningful while the network is on, and a loose paragraph between
    // rows breaks the scan the row pattern exists to give.
    const rawPhase = ui.dwebStatus?.phase;
    const phase = typeof rawPhase === 'number' && Number.isFinite(rawPhase)
      ? String(rawPhase)
      : (typeof rawPhase === 'string' && rawPhase.trim() && rawPhase.trim() !== 'unknown'
        ? rawPhase.trim()
        : null);
    const did = typeof ui.dwebStatus?.did === 'string' && ui.dwebStatus.did ? ui.dwebStatus.did : null;
    const connected = isNetworkConnected(ui.dwebStatus);
    const networkStatus = ui.dwebStatus ? m.fragment({}, [
      m('p.hint', did
        ? ['Your sharing identity is saved on this computer. ',
          m('a', { href: '#!/transfer' }, 'Back up or restore this identity.')]
        : 'Your sharing identity is created when you first join the network and stays on this computer.'),
      (phase || did) ? m('details.dweb-details', [
        m('summary', 'Technical details'),
        phase ? m('p.hint', `Protocol phase: ${phase}.`) : null,
        did ? m('p.hint', ['Peer identity: ', m('code', did)]) : null,
      ]) : null,
    ]) : null;
    const networkRow = settingsRow({
      id: 'dweb-network',
      label: 'Participate in the dweb',
      pill: networkBusy ? '\u2026' : dwebEnabled ? 'ON' : 'OFF',
      badge: ui.dwebOutcomeUnknown ? 'STATUS UNKNOWN' : stopFailed ? 'STILL RUNNING' : null,
      summary: networkBusy
        ? 'Saving\u2026'
        : ui.dwebOutcomeUnknown
          ? 'The last change could not be confirmed. Reload settings to reconcile.'
        : stopFailed
          ? 'Set to Off, but the live network is still running. Retry to stop it.'
          : dwebEnabled
            ? (connected
              ? 'Peerd is connected so you can discover, add, and share apps with other people.'
              : ui.dwebStatus?.liveUnavailable
                ? 'On. Discover, add, and share apps with other people.'
                : 'Peerd is connecting so you can discover, add, and share apps with other people.')
            : 'Off. Turn this on to discover, add, and share apps with other people.',
      why: dwebEnabled
        ? 'This connects Peerd to other people so you can discover, download, '
          + 'and share published apps. It uses bandwidth and storage, and other '
          + 'connected devices can see your network address. Network participation '
          + 'shares only apps you publish and apps you add from other people. '
          + 'Turn it off at any time to stop network activity.'
        : 'Joining is optional. Turning this on connects Peerd to other people '
          + 'for app discovery and sharing. You can change this choice at any time. '
          + 'Allowing other people to wake your assistant is a separate setting.',
      open: whyOpen('dweb-network'),
      onToggleWhy: toggleWhy('dweb-network'),
      control: ui.dwebOutcomeUnknown ? m('button.secondary', {
        type: 'button', disabled: networkBusy, onclick: applyNetwork,
      }, 'Reload dweb status') : stopFailed ? m('button.secondary', {
        type: 'button', disabled: networkBusy, onclick: applyNetwork,
      }, 'Retry stop') : toggleSwitch({
        on: dwebEnabled,
        busy: networkBusy,
        label: `Participate in the dweb - ${dwebEnabled ? 'on' : 'off'}`,
        onclick: applyNetwork,
      }),
      children: networkStatus,
    });

    return m('div', [
      m('.dweb-banner', [
        m('strong', 'Early preview. '),
        'App sharing is still evolving and may change in future updates. Participation stays off until you turn it on.',
      ]),
      m('p', 'Choose whether Peerd connects to other people to discover, download, and share apps. '
        + 'Turning this on shares only apps you publish and apps you add from other people.'),
      networkRow,
      ui.dwebError ? m('p.error', { role: 'alert' }, ui.dwebError) : null,
      // why here: direct links to the Contacts and Network Home views.
      DWEB_ENABLED && dwebEnabled ? m('.dweb-home-links', [
        m('button.linklike', { type: 'button', onclick: () => openHome('contacts') }, 'Contacts'),
        m('button.linklike', { type: 'button', onclick: () => openHome('network') }, 'Network status'),
      ]) : null,
      // The dweb AGENT - the mesh-operator actor. Nested under the network
      // toggle (no network, no agent) and OPT-IN: an agent peers can wake is a
      // posture the user chooses.
      dwebEnabled && !vaultLocked ? toggleRow({
        id: 'dweb-agent',
        label: 'dweb agent',
        on: agentOn,
        busyKey: 'dwebAgentBusy',
        disabled: ui.dwebOutcomeUnknown,
        summary: agentOn
          ? 'On. Your assistant can ask this agent to help with shared apps, and it can receive incoming messages while unlocked.'
          : 'Off. Turn this on to let your assistant manage shared apps and watch for incoming messages from other people.',
        why: 'A separate, isolated agent that handles network tasks for you: '
          + 'finding, adding, sharing, and blocking apps, and watching incoming '
          + 'messages from other people so only what matters reaches you. It '
          + 'cannot access your secrets, cannot be made to act by an incoming '
          + 'message, and only installs or shares after you confirm.',
        apply: () => send({
          type: 'settings/update',
          patch: { dwebAgentEnabled: !agentOn },
        }),
      }) : dwebEnabled ? m('.vault-inline-section', m(VaultGate, { state, send, promptScope: 'agent' })) : null,

      ui.dwebOutcomeUnknown ? null : resetRow(send, vaultLocked ? ['dwebEnabled'] : ['dwebEnabled', 'dwebAgentEnabled']),
    ]);
  },
};
