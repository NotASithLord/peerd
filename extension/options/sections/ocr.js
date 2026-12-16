// @ts-check
// Options → OCR (rendered inside the combined "Voice & OCR" tab).
//
// Where the runtime has a document host, peerd reads PDF text with pdf.js by
// default. Scanned or image-only PDFs have no text layer, so they need OCR: an
// on-device engine downloaded once.
// This section owns that opt-in download. It lives in its own file (one section
// = one file, the established options pattern) but is mounted alongside the
// Voice section under a single "Voice & OCR" nav entry — both are heavy on-device
// model downloads, so the owner groups them in one tab.
//
// The engine SRIs are pinned before shipping (scripts/compute-ocr-sri.sh); until
// they are, the download is fail-closed and the button reads "not available in
// this build yet" — exactly how voice's Moonshine upgrade behaved pre-pinning.

import m from '/vendor/mithril/mithril.js';
import { confirmationDialogAttrs } from '/shared/ui-effects.js';
import { createOcrStore, hasValidOcrSris, OCR_TOTAL_BYTES } from '/peerd-runtime/options.js';

export const OcrSection = {
  oninit(/** @type {any} */ vnode) {
    vnode.state.busy = false;
    vnode.state.progress = 0;
    vnode.state.error = null;
    vnode.state.installed = null;     // null = unknown until checked
    vnode.state.confirmOpen = false;
    // The download runs in THIS options context (synchronous progress, no
    // per-chunk message overhead — the voice rationale). The offscreen extractor
    // later reads the same cached bytes by URL.
    vnode.state.store = createOcrStore();
    vnode.state.store.isInstalled({ dev: false })
      .then((/** @type {any} */ ok) => { vnode.state.installed = ok; m.redraw(); })
      .catch(() => { vnode.state.installed = false; m.redraw(); });
  },

  view: (/** @type {{ attrs: { state: any, send: any }, state: any }} */ { attrs: { state, send }, state: ui }) => {
    const hostAvailable = state.capabilities?.pdfOcr?.status === 'available';
    const shippable = hasValidOcrSris();
    // Readiness reflects the ACTUAL cached engine (isInstalled), not the
    // ocrEnabled setting — a cleared IDB cache must not show "✓ installed" while
    // extraction would fail. ocrEnabled is persisted INTENT only.
    const ocrReady = ui.installed === true;
    const sizeMb = Math.round(OCR_TOTAL_BYTES / 1_000_000);
    const closeConfirmation = () => { ui.confirmOpen = false; m.redraw(); };

    const enableOcr = async () => {
      if (ui.busy) return;
      if (!hostAvailable) {
        ui.error = 'OCR is unavailable in this browser. Use page images or a searchable PDF instead.';
        m.redraw();
        return;
      }
      ui.busy = true;
      ui.error = null;
      ui.confirmOpen = false;
      ui.progress = 0;
      m.redraw();
      try {
        await ui.store.getEngine({ onProgress: (/** @type {number} */ p) => { ui.progress = Math.max(0, Math.min(1, p)); m.redraw(); }, dev: false });
        await send({ type: 'settings/update', patch: { ocrEnabled: true } });
        ui.installed = true;
      } catch (e) {
        ui.error = (/** @type {{ message?: string }} */ (e))?.message ?? 'download-failed';
        await send({ type: 'settings/update', patch: { ocrEnabled: false } });
      }
      ui.busy = false;
      m.redraw();
    };

    return m('.ocr-section', [
      m('h3', 'Scanned PDFs (OCR)'),
      m('p.muted', { style: 'margin:0 0 8px;' }, hostAvailable ? [
        'Peerd reads normal text PDFs automatically with no setup. ',
        m('strong', 'Scanned or photographed PDFs'),
        ' are stored as images, so they need an on-device text reader that ',
        `downloads once (~${sizeMb} MB) and recognizes text locally on this device.`,
      ] : 'PDF OCR is unavailable in this browser. Use page images or a searchable PDF instead.'),

      hostAvailable && ocrReady
        ? m('.voice-status.is-ok', '✓ Scanned PDF reader installed - scanned PDFs are readable')
        : null,

      ui.busy ? m('div', [
        m('.voice-status', `Downloading scanned PDF reader… ${Math.round(ui.progress * 100)}%`),
        m('.voice-progress', m('.voice-progress-fill', { style: `width: ${Math.round(ui.progress * 100)}%` })),
      ]) : null,

      ui.error ? m('.voice-status.is-err', `Error: ${ui.error}`) : null,

      hostAvailable ? m('div', { style: 'display:flex; gap:8px; align-items:center; margin-top:8px;' }, [
        ocrReady
          ? null
          : m('button.primary', {
              type: 'button',
              disabled: ui.busy || !shippable,
              onclick: () => { ui.confirmOpen = true; m.redraw(); },
            }, shippable ? `Download scanned PDF reader (~${sizeMb} MB)` : 'Not available yet'),
      ]) : null,

      hostAvailable && !shippable
        ? m('p.muted', { style: 'font-size:12px; margin:8px 0 0;' },
            'Scanned PDF recognition is not included in this version yet. Normal text PDFs still work automatically.')
        : null,

      m('details.dweb-details', [
        m('summary', 'Details'),
        m('p.hint', `Normal PDFs use the built-in pdf.js reader. Optional OCR (~${sizeMb} MB) stores verified files locally in browser storage (IndexedDB) with integrity checks (SHA-384).`),
      ]),

      // Download confirmation - facts shown BEFORE any download (the voice rule).
      hostAvailable && ui.confirmOpen ? m('.peerd-modal-backdrop', {
        onclick: (/** @type {any} */ e) => { if (e.target === e.currentTarget) closeConfirmation(); },
      }, m('.peerd-modal', confirmationDialogAttrs('ocr-confirm-title', closeConfirmation, ui), [
        m('h3#ocr-confirm-title', 'Download on-device scanned PDF reader?'),
        m('ul', [
          m('li', `Download size: ~${sizeMb} MB (one time, saved on this device)`),
          m('li', m('strong', 'After download: 100% on-device - page images never leave this device')),
          m('li', 'Verified before use so damaged downloads are rejected'),
        ]),
        m('.peerd-modal-actions', [
          m('button.secondary', { type: 'button', 'data-confirm-reject': '', disabled: ui.busy, onclick: closeConfirmation }, 'Cancel'),
          m('button.primary', { type: 'button', disabled: ui.busy || !shippable, onclick: enableOcr }, 'Download & enable'),
        ]),
      ])) : null,
    ]);
  },
};
