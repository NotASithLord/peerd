// @ts-check
import m from '/vendor/mithril/mithril.js';
import { packagedStarter, starterKeys } from '/shared/starter-catalog.js';
import { primeAppArt } from '/shared/app-art-cache.js';
import { appMark } from '/shared/ui/app-mark.js';
import { StarterReviewDialog } from '/options/sections/starter-review.js';

/** @typedef {(message:any)=>Promise<any>} Send */
/**
 * @typedef {{send:Send, enabled?:boolean, page?:boolean, onDone?:()=>void,
 *   reconcileState?:()=>Promise<any>, onNetworkChoice?:(enabled:boolean)=>void,
 *   onChosen?:(enabled:boolean)=>void}} PeerNetworkAttrs
 */

/** @param {import('../chat-reducer.js').ChatState | undefined} state */
export const needsPeerNetworkChoice = (state) => !!(
  state?.vault?.initialized && !state.vault.locked
  && state.settings?.dwebChoiceMade === false
);

/** Read only: checking connection status never grants participation. */
export const PeerNetworkStatus = () => {
  let removed = false;
  let checking = false;
  let retrying = false;
  let label = 'Connecting to the peer network…';
  /** @type {ReturnType<typeof setTimeout>|null} */ let timer = null;
  /** @param {(message:any)=>Promise<any>} send */
  const refresh = async (send) => {
    if (removed || checking) return;
    if (timer) clearTimeout(timer);
    checking = true;
    try {
      const ready = await send({ type: 'bootstrap/ready' });
      if (!ready?.ok) throw new Error('status unavailable');
      const lease = ready.featureLeases?.leases?.dweb?.status;
      const result = lease === 'active' ? await send({ type: 'dweb/distributed/info' }) : null;
      if (lease === 'active' && (result?.ok === false || typeof result?.running !== 'boolean'
          || (result.running && (!Number.isSafeInteger(result.linkedCount) || result.linkedCount < 0)))) {
        throw new Error('status unavailable');
      }
      // Signaling introduces peers; its socket being up does not establish a
      // direct data path. Conversely, existing peers can survive its outage.
      label = lease === 'starting' ? 'Connecting to the peer network. You can continue.'
        : result?.running && result.linkedCount > 0
        ? `Connected to ${result.linkedCount} ${result.linkedCount === 1 ? 'peer' : 'peers'}. App availability depends on who is sharing.`
        : result?.running && result.rendezvous === 'up'
        ? 'Looking for peers. No direct peer connections yet. You can continue.'
        : result?.running
        ? 'No peer connections. The introduction service is unavailable; Peerd will keep trying. You can continue.'
        : 'Peer network is offline. You can continue and reconnect later.';
    } catch { label = 'Connection status unavailable. You can continue and check again later.'; }
    finally {
      checking = false;
      if (!removed) { timer = setTimeout(() => refresh(send), 4_000); m.redraw(); }
    }
  };
  return {
    /** @param {{attrs:{send:(message:any)=>Promise<any>}}} vnode */
    oninit({ attrs }) { void refresh(attrs.send); },
    onremove() { removed = true; if (timer) clearTimeout(timer); },
    /** @param {{attrs:{send:(message:any)=>Promise<any>}}} vnode */
    view({ attrs: { send } }) {
      return m('.peer-network-status', [
        m('p', { role: 'status', 'aria-live': 'polite' }, label),
        m('button.secondary', { type: 'button', disabled: retrying, onclick: async () => {
          if (retrying) return;
          retrying = true;
          try { await send({ type: 'dweb/base/start' }); }
          catch { /* show the read-back result rather than replaying a mutation */ }
          finally { retrying = false; if (!removed) { void refresh(send); m.redraw(); } }
        } }, retrying ? 'Reconnecting…' : 'Retry connection'),
      ]);
    },
  };
};

/**
 * The network choice is a full page when the caller asks for one, and always
 * in the browser shell.
 * @param {{page?:unknown}|null|undefined} attrs
 */
export const networkChoiceIsPage = (attrs) => attrs?.page === true
  || document.documentElement.dataset.shell === 'browser';

/** The packaged apps, each with "Open" or "Add to Library". */
export const BuiltInApps = () => {
  let removed = false;
  let opening = false;
  /** @type {Array<{id?:unknown, name?:unknown, starterKey?:unknown}>} */ let records = [];
  /** @type {string|null} */ let reviewing = null;
  /** @type {string|null} */ let openError = null;
  /** @param {Send} send */
  const load = async (send) => {
    try {
      const reply = await send({ type: 'apps/list' });
      if (!removed && reply?.ok && Array.isArray(reply.apps)) {
        records = reply.apps;
        m.redraw();
        void primeAppArt(send, records);
      }
    } catch { /* every row keeps "Add to Library"; the add returns the record that exists */ }
  };
  /** @param {Send} send @param {string} key @param {unknown} appId */
  const open = async (send, key, appId) => {
    if (opening) return;
    opening = true; openError = null;
    try {
      const reply = await send({ type: 'apps/open', appId });
      if (!reply?.ok) openError = key;
    } catch { openError = key; }
    finally { opening = false; if (!removed) m.redraw(); }
  };
  return {
    /** @param {{attrs:{send:Send}}} vnode */
    oninit({ attrs }) { void load(attrs.send); },
    onremove() { removed = true; },
    /** @param {{attrs:{send:Send}}} vnode */
    view({ attrs: { send } }) {
      return m('section.first-visit-apps', [
        m('h2', 'Built-in apps'),
        m('ul.first-visit-app-list', starterKeys.map((key) => {
          const starter = packagedStarter(key);
          const record = records.find((row) => row?.starterKey === key && typeof row.id === 'string' && row.id);
          return m('li.first-visit-app', { key }, [
            appMark({ ...record, name: starter?.name }, 38),
            m('span.first-visit-app-text', [
              m('b', starter?.name),
              m('small', starter?.description),
              openError === key ? m('small', { role: 'alert' }, 'Peerd could not open this app. Check your tabs before you try again.') : null,
            ]),
            record
              ? m('button', { type: 'button', disabled: opening, 'aria-label': `Open: ${starter?.name}`,
                  onclick: () => open(send, key, record.id) }, 'Open')
              : m('button', { type: 'button', 'aria-label': `Add to Library: ${starter?.name}`,
                  onclick: () => { reviewing = key; } }, 'Add to Library'),
          ]);
        })),
        reviewing ? m(StarterReviewDialog, {
          starterKey: reviewing, send,
          onDone: (/** @type {any} */ added) => {
            const key = reviewing;
            reviewing = null;
            if (typeof added?.id === 'string') {
              records = [...records.filter((row) => row?.id !== added.id), { ...added, starterKey: key }];
              void primeAppArt(send, records);
            }
            m.redraw();
          },
          onClose: () => { reviewing = null; },
        }) : null,
      ]);
    },
  };
};

export const PeerNetworkStep = () => {
  let removed = false;
  let busy = false;
  let saved = false;
  let refreshing = false;
  let stopUnconfirmed = false;
  /** @type {boolean|undefined} */ let observedEnabled;
  /** @type {boolean|null} */ let requested = null;
  let attempt = 0;
  /** @type {string|null} */ let error = null;
  /** @type {ReturnType<typeof setTimeout>|null} */ let timer = null;
  return {
    /** @param {{attrs:PeerNetworkAttrs}} vnode */
    oninit({ attrs }) { observedEnabled = attrs.enabled; saved = attrs.enabled === true; },
    /** @param {{attrs:PeerNetworkAttrs}} vnode */
    onbeforeupdate({ attrs }) {
      if (attrs.enabled !== observedEnabled) {
        observedEnabled = attrs.enabled;
        if (refreshing) { attempt += 1; refreshing = false; }
        if (!busy && !error) saved = attrs.enabled === true;
      }
    },
    onremove() { removed = true; attempt += 1; if (timer) clearTimeout(timer); },
    /** @param {{attrs:PeerNetworkAttrs}} vnode */
    view({ attrs }) {
      const { send, onDone, reconcileState } = attrs;
      const page = networkChoiceIsPage(attrs);
      /** @param {boolean} enabled */
      const choose = (enabled) => {
        if (busy || refreshing || removed || (error && !(stopUnconfirmed && !enabled))) return;
        const token = ++attempt;
        requested = enabled;
        busy = true; error = null; stopUnconfirmed = false;
        let finished = false;
        const current = () => !removed && token === attempt;
        const confirmed = () => {
          if (!current() || finished) return;
          finished = true; busy = false; saved = enabled;
          if (timer) clearTimeout(timer);
          attrs.onNetworkChoice?.(enabled);
          attrs.onChosen?.(enabled);
          // why the page goes on at once: its two buttons are the whole
          // choice. The narrow step stays to show the connection first.
          if (!enabled || page) onDone?.();
          void reconcileState?.().catch(() => {});
          m.redraw();
        };
        // Startup can outlive the settings RPC. Confirm only the persisted
        // authority view, then let the user continue while transport connects.
        const reconcile = async () => {
          try {
            const reply = await send({ type: 'state/get' });
            if (enabled && reply?.ok && reply.state?.settings?.dwebChoiceMade === true
                && reply.state.settings.dwebEnabled === enabled) confirmed();
          } catch { /* the mutation reply can still confirm persistence */ }
          if (current() && !finished) timer = setTimeout(reconcile, 750);
        };
        void send({ type: 'settings/update', patch: { dwebEnabled: enabled } }).then((reply) => {
          if (!current() || finished) return;
          if (reply?.ok) confirmed();
          else {
            finished = true; busy = false;
            if (timer) clearTimeout(timer);
            error = 'Your choice could not be confirmed. Refresh status before choosing again.';
            void reconcileState?.().catch(() => {});
            m.redraw();
          }
        }).catch(() => {
          if (current() && !finished) {
            finished = true; busy = false;
            if (timer) clearTimeout(timer);
            error = 'Your choice could not be confirmed. Refresh status before choosing again.';
            m.redraw();
          }
        });
        timer = setTimeout(reconcile, 250);
      };
      const intro = [
        m(page ? 'h1' : 'h2', 'Find apps people share'),
        m('p.network-lead', 'Turn on the peer network to get apps directly from other people.'),
        m('.network-terms', [
          m('p', 'Other people can see your IP address and get copies of apps you add from them. '
            + 'The peer network uses bandwidth and storage. Your private apps, files, chats and keys stay private.'),
          m('p', 'You can turn the peer network off in Settings. Letting peers trigger agent work is a separate choice.'),
        ]),
        saved ? m(PeerNetworkStatus, { send }) : null,
        m('.onboarding-actions', stopUnconfirmed ? [
          m('button.secondary', { type: 'button', disabled: busy || refreshing, onclick: () => choose(false) }, 'Retry stopping'),
        ] : saved ? [
          onDone ? m('button.primary', { type: 'button', 'data-network-choice': 'continue', onclick: onDone }, 'Continue') : null,
          m('button.secondary', { type: 'button', disabled: busy || !!error, onclick: () => choose(false) }, 'Turn off'),
        ] : [
          m('button.primary', { type: 'button', disabled: busy || !!error,
            'data-network-choice': 'enable', onclick: () => choose(true) }, 'Turn on the peer network'),
          m('button.secondary.onboarding-skip', { type: 'button', disabled: busy || !!error,
            'data-network-choice': 'skip', onclick: () => choose(false) }, 'Continue without it'),
        ]),
        busy ? m('p.network-note', { role: 'status' }, 'Saving your choice…') : null,
        error ? m('div', [
          m('p.error', { role: 'alert' }, error),
          m('button.secondary', { type: 'button', disabled: refreshing, onclick: async () => {
            if (refreshing) return;
            refreshing = true;
            const token = ++attempt;
            try {
              const reply = await send({ type: 'state/get' });
              if (removed || token !== attempt || !reply?.ok || !reply.state?.settings) return;
              error = null;
              if (reply.state.settings.dwebChoiceMade === true) {
                saved = reply.state.settings.dwebEnabled === true;
                if (!saved && requested === false) {
                  stopUnconfirmed = true;
                  error = 'Your preference is off, but network shutdown is unconfirmed. Retry stopping to confirm it.';
                }
              }
            } catch { /* keep the unconfirmed outcome visible */ }
            finally {
              if (!removed && token === attempt) { refreshing = false; m.redraw(); }
            }
          } }, refreshing ? 'Checking status…' : 'Refresh status'),
        ]) : null,
      ];
      return page
        ? m('.first-visit', m('.first-visit-body', m('.first-visit-intro', intro)))
        : m('.onboarding-network', intro);
    },
  };
};
