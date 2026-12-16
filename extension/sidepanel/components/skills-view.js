// @ts-check
// Skills view — list / install / remove progressive-disclosure skills.
//
// Minimal management surface for feature 07. Install pastes a SKILL.md
// directly; remote instruction fetch is intentionally not a product surface.
// The list shows each installed skill's name,
// one-line description, source badge, size, and an enable toggle + remove
// button — including skills installed earlier from a remote source, which
// keep working.
//
// The view is a pure projection of its own fetched state (the installed
// list) + ephemeral form state. It pulls the list via the explicit
// `skills/list` message on mount and after every mutation — skills aren't
// on the global pushState payload (no reason to ship metas on every state
// tick). a11y: real <button>/<label> elements, aria-live on the status
// line; no animation, so prefers-reduced-motion is moot here.

import m from '/vendor/mithril/mithril.js';
import { settleUiEffect } from '/shared/ui-effects.js';

/**
 * One installed skill's metadata from `skills/list`.
 * @typedef {Object} SkillMeta
 * @property {string} id
 * @property {string} name
 * @property {string} [description]
 * @property {string} source
 * @property {string} [version]
 * @property {boolean} enabled
 * @property {number} sizeBytes
 * @property {string} [origin]
 */

/**
 * Component-local state for SkillsView.
 * @typedef {Object} SkillsState
 * @property {SkillMeta[]|null} skills
 * @property {boolean} loadError
 * @property {number} loadSeq
 * @property {string} localText
 * @property {boolean} busy
 * @property {{ ok: boolean, text: string }|null} status
 */

/** @typedef {(msg: object) => Promise<any>} Send */
/** @typedef {{ state: SkillsState, attrs: { send: Send } }} SkillsVnode */

/** @param {SkillsVnode} vnode @param {object} message */
const settleMutationAndRefresh = (vnode, message) => {
  const effect = vnode.attrs.send(message);
  settleUiEffect(effect);
  void effect.then(
    () => SkillsView.refresh(vnode),
    () => SkillsView.refresh(vnode),
  ).catch(() => {});
};

export const SkillsView = {
  /** @param {SkillsVnode} vnode */
  oninit(vnode) {
    vnode.state.skills = null;          // null = loading; [] = none
    vnode.state.loadError = false;
    vnode.state.loadSeq = 0;
    vnode.state.localText = '';
    vnode.state.busy = false;
    vnode.state.status = null;          // { ok, text }
    SkillsView.refresh(vnode);
  },

  /** @param {SkillsVnode} vnode */
  refresh(vnode) {
    const seq = (vnode.state.loadSeq = (vnode.state.loadSeq ?? 0) + 1);
    vnode.state.loadError = false;
    vnode.attrs.send({ type: 'skills/list' }).then((r) => {
      if (vnode.state.loadSeq !== seq) return;
      if (r?.ok && Array.isArray(r.skills)) {
        vnode.state.skills = r.skills;
        vnode.state.loadError = false;
      } else {
        vnode.state.skills = null;
        vnode.state.loadError = true;
      }
      m.redraw();
    }).catch(() => {
      if (vnode.state.loadSeq !== seq) return;
      vnode.state.skills = null;
      vnode.state.loadError = true;
      m.redraw();
    });
  },

  /**
   * @param {SkillsVnode} vnode
   */
  install(vnode) {
    const ui = vnode.state;
    ui.busy = true; ui.status = null;
    vnode.attrs.send({ type: 'skills/installLocal', text: ui.localText }).then((r) => {
      ui.busy = false;
      if (r?.ok) {
        ui.status = { ok: true, text: `Installed “${r.skill?.name}”.` };
        ui.localText = '';
        SkillsView.refresh(vnode);
      } else {
        ui.status = { ok: false, text: r?.detail || r?.error || 'Install failed.' };
      }
      m.redraw();
    }).catch((e) => {
      ui.busy = false;
      ui.status = { ok: false, text: /** @type {{ message?: string }} */ (e)?.message ?? 'Install failed.' };
      m.redraw();
    });
  },

  /**
   * @param {SkillsVnode} vnode
   * @param {string} name
   * @param {boolean} enabled
   */
  toggle(vnode, name, enabled) {
    settleMutationAndRefresh(vnode, { type: 'skills/setEnabled', name, enabled });
  },

  /**
   * @param {SkillsVnode} vnode
   * @param {string} name
   */
  remove(vnode, name) {
    settleMutationAndRefresh(vnode, { type: 'skills/remove', name });
  },

  /** @param {SkillsVnode} vnode */
  view: ({ state: ui, attrs }) => {
    const vnode = { state: ui, attrs };
    const skills = ui.skills;

    return m('.skills-view', [
      m('p.muted',
        'Installed skills add task playbooks. Only their descriptions load '
        + 'at startup; the agent reads a full skill on demand.'),

      // --- install panel ---
      m('.skills-install', [
        m('label', { style: 'display:block;' }, [
          m('span.sr-only', 'SKILL.md text'),
          m('textarea', {
            'aria-label': 'SKILL.md text',
            placeholder: '---\nname: my-skill\ndescription: ...\n---\n# instructions',
            rows: 6,
            value: ui.localText,
            oninput: (/** @type {Event} */ e) => { ui.localText = /** @type {HTMLTextAreaElement} */ (e.target).value; },
          }),
        ]),

        m('button.primary', {
          type: 'button',
          style: 'margin-top:8px;',
          disabled: ui.busy,
          onclick: () => SkillsView.install(vnode),
        }, ui.busy ? 'Installing…' : 'Install'),

        ui.status ? m('.skills-status', {
          role: 'status',
          'aria-live': 'polite',
          class: ui.status.ok ? 'key-msg ok' : 'key-msg err',
        }, ui.status.text) : null,
      ]),

      // --- installed list ---
      ui.loadError
        ? m('.skills-load-error', { role: 'alert' }, [
            m('p.muted', 'Could not load installed skills.'),
            m('button.secondary', {
              type: 'button',
              onclick: () => SkillsView.refresh(vnode),
            }, 'Retry'),
          ])
        : skills === null
          ? m('p.muted', 'Loading…')
          : skills.length === 0
            ? m('p.muted', 'No skills installed yet.')
            : m('ul.skills-list',
              skills.map((s) => m('li.set-row', { key: s.id }, [
                m('.set-row-main', [
                  m('.set-row-text', [
                    m('.set-row-head', [
                      m('span.set-row-label', { style: s.enabled ? '' : 'opacity:.6;' }, s.name),
                      m('span.set-badge', s.source),
                      s.version ? m('span.skills-version', `v${s.version}`) : null,
                    ]),
                    s.description ? m('p.set-row-summary', s.description) : null,
                    m('p.skills-meta',
                      `${(s.sizeBytes / 1024).toFixed(1)} KB${s.origin ? ` · ${s.origin}` : ''}`),
                  ]),
                  m('.set-row-control.skills-row-controls', [
                    m('button.pd-switch.set-toggle', {
                      type: 'button',
                      role: 'switch',
                      'aria-checked': s.enabled ? 'true' : 'false',
                      'aria-label': `Enable ${s.name}`,
                      class: s.enabled ? 'is-on' : '',
                      onclick: () => SkillsView.toggle(vnode, s.name, !s.enabled),
                    }),
                    m('button.icon.skills-remove', {
                      type: 'button',
                      'aria-label': `Remove ${s.name}`,
                      title: 'Remove',
                      onclick: () => SkillsView.remove(vnode, s.name),
                    }, '✕'),
                  ]),
                ]),
              ]))),
    ]);
  },
};
