// @ts-check
import m from '/vendor/mithril/mithril.js';
import { installPanel } from './discover-pages.js';

/** @param {any} attempt */
export const transferLabel = (attempt) => {
  if (attempt?.phase === 'committing') return 'Finishing installation. It is too late to cancel.';
  if (attempt?.phase === 'cancelling') return 'Cancelling. Waiting for the install to stop…';
  if (!attempt || attempt.phase === 'unknown') return 'Waiting for install status…';
  const labels = /** @type {Record<string,string>} */ ({ locating: 'Looking for people who share this app…', connecting: 'Connecting to someone sharing this app…',
    manifest: 'Checking the signed app description…', verifying: 'Verifying the app files…', chunk: 'Downloading and checking files…' });
  return labels[attempt.progress?.phase] ?? 'Waiting for install status…';
};

/** @typedef {{address:string,kind:'address'|'install'|'update',appId?:string}} Target */
/** @typedef {{target:Target, send:(message:any)=>Promise<any>, panel:Parameters<typeof installPanel>[0],
 *   reconcile:(cancelled:boolean)=>Promise<unknown>}} Attrs */
const CANCEL_ISSUE = 'Cancellation was not confirmed. Wait for the install status before trying again.';

/** @param {Attrs['panel'] & {target:Target|null, send:Attrs['send'], reconcile:Attrs['reconcile']}} props */
export const transferPanel = ({ target, send, reconcile, ...panel }) => {
  if (!target || (panel.state !== 'installing' && panel.state !== 'unknown')) return installPanel(panel);
  // The same attempt can outlive the request deadline.
  const key = `${target.kind}:${target.address}:${target.appId ?? ''}`;
  return m.fragment({}, [m(InstallTransfer, { key, target, send, reconcile, panel })]);
};

/** @param {{attrs:Attrs}} vnode */
const InstallTransfer = (vnode) => {
  const { send, target } = vnode.attrs;
  let attrs = vnode.attrs;
  let dead = false;
  let busy = false;
  let misses = 0;
  /** @type {'checking'|'live'|'early'|'quiet'} */ let status = 'checking';
  /** @type {any} */ let attempt = null;
  let issue = '';
  let cancelledId = '';
  /** @type {ReturnType<typeof setTimeout>|undefined} */ let timer;
  const redraw = () => { if (!dead) m.redraw(); };
  const uncertain = () => attrs.panel.state === 'unknown';
  const read = async () => {
    try {
      timer = undefined;
      const previous = attempt;
      if (busy) return;
      const reply = await send({ type: 'dweb/base/install-status', ...target }).catch(() => null);
      // A reply that predates Cancel cannot restore the old controls.
      if (dead || busy || previous !== attempt) return;
      const known = reply?.ok === true && (reply.attempt === null || typeof reply.attempt?.id === 'string');
      if (!known && ++misses < 3) {
        if (!attempt) status = 'checking';
        return;
      }
      if (known) misses = 0;
      const next = known ? reply.attempt : null;
      if (next && next.id !== cancelledId) cancelledId = '';
      if (next?.id !== previous?.id) issue = '';
      const live = ['retrieving', 'committing', 'cancelling'].includes(next?.phase);
      const cancelled = !!cancelledId && known && next === null;
      // Keep the last live status until the Library confirms a late commit.
      if (uncertain() && !live && (status !== 'quiet' || cancelled)) {
        await attrs.reconcile(cancelled);
        if (dead || busy || previous !== attempt) return;
      }
      status = live ? 'live' : uncertain() ? 'quiet' : 'early';
      attempt = next;
    } finally {
      if (!dead) {
        redraw();
        timer = setTimeout(() => { void read(); }, uncertain() && status === 'quiet' ? 3000 : 750);
      }
    }
  };
  const cancel = async () => {
    if (busy || attempt?.cancellable !== true || typeof attempt.id !== 'string' || !attempt.id) return;
    const id = attempt.id; busy = true; issue = ''; redraw();
    try {
      const reply = await send({ type: 'dweb/base/cancel-install', ...target, attemptId: id });
      if (dead) return;
      if (reply?.ok === true && reply.id === id && reply.phase === 'cancelling') {
        cancelledId = id;
        attempt = { ...attempt, phase: 'cancelling', cancellable: false };
      } else if (reply?.phase === 'committing') attempt = { ...attempt, phase: 'committing', cancellable: false };
      else issue = CANCEL_ISSUE;
    } catch { issue = CANCEL_ISSUE; }
    finally { busy = false; redraw(); }
  };
  return {
    oninit() { void read(); },
    // A status read can finish before the host starts the install.
    onupdate() {
      if (uncertain() && status === 'early' && timer !== undefined) { clearTimeout(timer); void read(); }
    },
    onremove() { dead = true; clearTimeout(timer); },
    /** @param {{attrs:Attrs}} v */
    view(v) {
      attrs = v.attrs;
      if (uncertain() && (status === 'quiet' || status === 'checking')) return installPanel(attrs.panel);
      const { phase, done, total } = attempt?.progress ?? {};
      const chunks = phase === 'chunk' && Number.isSafeInteger(done) && Number.isSafeInteger(total) && done >= 0 && total > 0 && done <= total;
      // The last piece still needs verification before the host can commit.
      const percent = attempt?.phase === 'committing' ? 100 : attempt?.phase !== 'retrieving' ? null
        : phase === 'verifying' ? 99 : chunks ? Math.min(99, Math.floor(done / total * 100)) : null;
      const transfer = m('.disc-transfer', [
        m('p.type-body-sm', { role: 'status' }, transferLabel(attempt)),
        percent === null ? null : m('progress', { max: 100, value: percent, 'aria-label': target.kind === 'update' ? 'Update progress' : 'Install progress' }),
        chunks && percent !== null && percent < 100 ? m('p.type-small', `${percent}%`) : null,
        attempt?.cancellable === true ? m('button.secondary.disc-btn', { type: 'button', disabled: busy,
          onclick: () => { void cancel(); } }, busy ? 'Cancelling…' : 'Cancel') : null,
        issue ? m('p.type-small', { role: 'status' }, issue) : null,
      ]);
      return installPanel({ ...attrs.panel, state: 'installing', transfer, primary: null, secondary: null });
    },
  };
};
