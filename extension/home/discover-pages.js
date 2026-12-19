// @ts-check
// home/discover-pages.js - view pieces for the Discover flow (2a design).
//
// Each function takes one props object and returns vnodes. No state and no
// sends: discover-section.js computes every value and passes every handler.
// Publisher text (app names, descriptions) renders with dir="auto", so its
// direction stays inside its own element and cannot flow into "Made by".
// A maker name or short key next to other text sits in a <bdi> for the same
// reason: a right-to-left contact name cannot reorder " · 48 KB".

import m from '/vendor/mithril/mithril.js';
import { icon as lineIcon } from '/shared/icons.js';
import { appMark, appPicture } from '/shared/ui/app-mark.js';
import { Dialog } from '/shared/ui/dialog.js';
import { descriptionLine, installSteps, kbLabel, PILL_TITLES, sharingStateFromCount } from './discover-model.js';
import { sharedWhen } from './discover-versions.js';

/** @typedef {import('./discover-model.js').InstallState} InstallState */
/** @typedef {import('./discover-model.js').StepState} StepState */
/** @typedef {import('./discover-model.js').Pill} Pill */
/** @typedef {import('./discover-model.js').SharingState} SharingState */
/** @typedef {NonNullable<ReturnType<typeof import('./discover-model.js').saysIt>>} SaysIt */
/** `you`: the maker is the user. @typedef {{name:string|null, key:string, you?:boolean}} Maker */
/** @typedef {{kind:'status', text:string}|{kind:'update'|'open'|'review'}} TileAction */
/** `open`: the button opens the app in its own tab. @typedef {{label:string, onclick:()=>void, disabled?:boolean, open?:boolean}} ButtonProps */
/** @typedef {{label:string, value:string, code?:boolean, copy?:ButtonProps}} Fact */
/** @typedef {import('./discover-versions.js').HeardApp} HeardApp */
/** @typedef {import('./discover-versions.js').SortColumn} SortColumn */
/** @typedef {'pictures'|'list'} Layout */
/** What the neutral mark and the picture read: a Library record's pictures, or only a name. @typedef {import('/shared/ui/app-mark.js').MarkApp} Art */

/** @param {string} name sprite id without the ic- prefix @param {number} size */
export const icon = (name, size) => m('svg.ic', { width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': 'true' },
  m('use', { href: `#ic-${name}` }));

/** An icon of the browser shell, drawn inline. @param {'link'|'search'|'grid'|'list'|'down'|'check'|'next'|'back'} name @param {number} [size] */
export const browserIcon = (name, size = 16) => lineIcon(name, size);

const CARD_MARK = 34;
const SHARE_MARK = 39;
const LIST_MARK = 37;
const PAGE_MARK = 56;

/** @param {Maker} maker */
const makerName = (maker) => maker.name ? m('bdi', maker.name) : m('bdi.type-code.disc-maker-key', maker.key);
// why the words outside the <bdi>: a saved name is one the user chose, so it
// says so, and its direction stays inside its own element. why "you" first:
// the user's own key is not a stranger's.
/** @param {Maker} maker */
export const makerText = (maker) => maker.you ? ['Made by you']
  : ['Made by ', makerName(maker), maker.name ? ', someone you know' : null];

/** "Made by Ana · 48 KB", either part optional.
 * @param {Maker|null} maker @param {string|null} kb */
export const makerMeta = (maker, kb) => [maker ? makerText(maker) : null, kb ? `${maker ? ' · ' : ''}${kb}` : null];

/**
 * Parts keyed by name, nulls left out. A keyed part keeps its DOM node while
 * the parts around it change, so focus and typed text stay put.
 * @param {Record<string, unknown>} parts
 */
export const keyedParts = (parts) => Object.entries(parts).flatMap(([key, part]) => part ? [m.fragment({ key }, part)] : []);

/** @param {ButtonProps} props */
export const primaryButton = ({ label, onclick, disabled, open }) => m('button.primary.disc-primary', {
  type: 'button', disabled, onclick, class: open ? 'disc-primary--open' : undefined,
}, open ? [label, icon('ext', 15)] : label);
/** @param {ButtonProps & {attrs?:Record<string, string>}} props */
export const secondaryButton = ({ label, onclick, disabled, attrs }) => m('button.secondary.disc-btn', {
  type: 'button', disabled, onclick, ...attrs,
}, label);

/**
 * Update comes with Open: the installed version still runs.
 * @param {TileAction} action
 * @param {{onOpen:()=>void, onUpdate:()=>void, onReview:()=>void}} on
 */
export const actionView = (action, on) => {
  if (action.kind === 'status') return m('span.type-small.disc-tile-status', action.text);
  if (action.kind === 'open') return m('button.library-open.disc-tile-action', { type: 'button', onclick: on.onOpen }, [icon('check', 15), 'Open']);
  if (action.kind === 'update') {
    return [
      m('button.library-open.disc-tile-action', { type: 'button', onclick: on.onUpdate }, 'Update'),
      m('button.secondary.disc-tile-action.disc-open', { type: 'button', onclick: on.onOpen }, [icon('check', 15), 'Open']),
    ];
  }
  return m('button.secondary.disc-tile-action', { type: 'button', onclick: on.onReview }, 'See app');
};

/** @param {{label:string, onclick:()=>void, disabled?:boolean, open?:boolean, ariaLabel?:string}} props */
export const tileButton = ({ label, onclick, disabled, open, ariaLabel }) => m('button.library-open.disc-tile-action', {
  type: 'button', disabled, onclick, 'aria-label': ariaLabel,
}, open ? [label, icon('ext', 13)] : label);

// why a stretched name button: a tile without an action ("This browser cannot
// run it") must still open its page from the keyboard, and the whole tile
// stays clickable.
/** @param {{name:string, label?:unknown, cls:string, onOpen?:()=>void}} props */
const nameView = ({ name, label = name, cls, onOpen }) => onOpen
  ? m(`button.disc-tile-open${cls}`, { type: 'button', dir: 'auto', title: name, onclick: onOpen }, label)
  : m(`div${cls}`, { dir: 'auto', title: name }, label);
// why a heading around the button: a card's name is its title, and the button
// keeps the one click target.
/** @param {{name:string, cls:string, onOpen?:()=>void}} props */
const cardName = ({ name, cls, onOpen }) => m(`h3${cls}`, onOpen
  ? m('button.disc-tile-open.type-heading', { type: 'button', dir: 'auto', title: name, onclick: onOpen }, name)
  : m('span.type-heading', { dir: 'auto', title: name }, name));

// why no line without a card: peerd then does not know what the maker said
// (see descriptionLine).
/** @param {unknown} description @param {string} selector */
export const descriptionView = (description, selector) => {
  const line = descriptionLine(description);
  return line ? m(selector, line.missing ? { class: 'is-missing' } : { dir: 'auto' }, line.text) : null;
};

// why the error inside the tile or row: a line above a long grid or list sits
// off screen for the tile the user clicked.
/**
 * `art`: what the mark and the picture read. `meta` is a line for a screen
 * reader when the card opens a page, and a visible line when it does not.
 * @typedef {{key:string, name:string, art?:Art|null, meta?:unknown, description?:string,
 *   action:unknown, error?:unknown, onOpen?:()=>void, browser?:boolean, maker?:Maker|null}} TileProps
 */
/**
 * One card. `pictures`: its section has a picture, so every card of the
 * section draws the picture area (see sectionHasPictures). Without it the
 * card is compact: mark, name, maker and action.
 * @param {TileProps & {sharing?:SharingState, count?:number|null, versions?:number, contact?:boolean, pictures?:boolean}} props
 */
export const tile = ({ key, name, art, meta, description, action, error, onOpen, sharing, count, versions, contact, browser, maker, pictures }) =>
  m(contact ? 'article.disc-contact' : 'article.disc-card.disc-tile', { key, 'data-key': key, class: pictures ? '' : 'disc-compact' }, [
    pictures ? m('.disc-picture', appPicture(art)) : null,
    m('.disc-tile-id', [
      appMark(art, CARD_MARK),
      m('.disc-tile-text', [
        cardName({ name, cls: contact ? '.disc-contact-name' : '.disc-tile-name', onOpen }),
        descriptionView(description, 'p.type-body-sm.disc-tile-desc'),
        meta ? m('.type-small.disc-tile-meta', { class: onOpen ? 'sr-only' : '' }, meta) : null,
      ]),
    ]),
    m('.disc-footer', [
      browser ? maker && m('span.disc-credit', ['By ', maker.you ? 'you' : makerName(maker)])
        : m('span', [sharingCount(sharing ?? count), versions ? m('span.disc-version-count', [
          ' · ', versionCount(versions),
        ]) : null]),
      m('.disc-actions', action),
    ]),
    error,
  ]);

/**
 * A titled group of cards. `more` sits at the end of the title row.
 * @param {{id:string, title:string|null, more?:unknown, pictures:boolean, cards:unknown[]}} props
 */
export const cardSection = ({ id, title, more, pictures, cards }) => m('section.disc-section', { 'data-section': id }, [
  title ? m('.disc-section-head', [m('h2', title), more ?? null]) : null,
  m('.disc-grid', { class: pictures ? '' : 'disc-grid--compact' }, cards),
]);

/**
 * @param {TileProps} props
 */
export const appRow = ({ key, name, art, meta, description, action, error, onOpen }) =>
  m('li.disc-app-row', { key, 'data-key': key }, [
    appMark(art, LIST_MARK),
    m('.disc-app-row-id', [
      nameView({ name, cls: '.type-subheading', onOpen }),
      m('.type-small', meta),
      description ? m('.type-body-sm', { dir: 'auto' }, description) : null,
      error,
    ]),
    m('.disc-app-row-action', action),
  ]);

/** `note` is a smaller line under the text. @param {{icon:string, title:string, text:unknown, note?:string, action:unknown, extra?:unknown}} props */
export const startRow = ({ icon: name, title, text, note, action, extra }) => m('li.disc-start-row', [
  m('.disc-start-main', [
    m('span.disc-start-icon', icon(name, 20)),
    m('.disc-start-text', [m('.type-heading', title), m('.type-body-sm', text), note ? m('.type-small.disc-start-small', note) : null]),
  ]),
  m('.disc-start-action', action),
  extra ? m('.disc-start-note', extra) : null,
]);

/** A boxed line with an icon, as under the start list. @param {{icon:string, text:string}} props */
export const noteBox = ({ icon: name, text }) => m('.disc-note-box', [
  m('span.disc-note-icon', icon(name, 18)),
  m('p.type-body-sm', text),
]);

/**
 * why a stable status node: a live region must exist before its text changes.
 * Only its empty state leaves the flex flow, so it adds no gap.
 * `onCancel` closes the row (Cancel, or Escape in the input); null while
 * a receipt is held, because only its outcome releases the row.
 * @param {{value:string, inputDisabled:boolean, checkDisabled:boolean, status:string|null, note:string|null, error:string,
 *   oninput:(value:string)=>void, onCheck:()=>void, onCancel:(()=>void)|null}} props
 */
export const shareRow = ({ value, inputDisabled, checkDisabled, status, note, error, oninput, onCheck, onCancel }) =>
  m('li.disc-start-row.is-open', [
    m('.disc-start-main', [
      m('span.disc-start-icon', icon('ext', 20)),
      m('.disc-start-text', [
        m('.type-heading', 'Open an app a friend sent you'),
        m('.type-body-sm', 'Paste the link they shared. You can look at the app before you install it.'),
      ]),
    ]),
    m('form.disc-start-form', {
      onsubmit: (/** @type {Event} */ event) => { event.preventDefault(); if (!checkDisabled) onCheck(); },
    }, [
      m('input', {
        type: 'text', value, maxlength: 4096, 'aria-label': 'Share link', placeholder: 'dwapp://…',
        disabled: inputDisabled,
        oninput: (/** @type {{target:HTMLInputElement}} */ event) => oninput(event.target.value),
        onkeydown: (/** @type {KeyboardEvent} */ event) => { if (event.key === 'Escape' && onCancel) onCancel(); },
      }),
      m('button.secondary.disc-btn', { type: 'submit', disabled: checkDisabled }, 'Check link'),
      onCancel ? m('button.secondary.disc-btn', { type: 'button', onclick: onCancel }, 'Cancel') : null,
    ]),
    m('p.type-small.disc-footnote', { role: 'status', style: status ? null : 'position:absolute' }, status),
    note ? m('p.type-small.disc-footnote', note) : null,
    error ? m('p.error', { role: 'alert' }, error) : null,
  ]);

const LINK_FORM = 'disc-link-form';
const LINK_ERROR = 'disc-link-error';
/**
 * The share row as a dialog, for the browser shell: one input, the status and
 * error lines, then Cancel and View app. `locked`: a receipt is held, so only
 * View app leaves the dialog, and it opens the page of that install.
 * why the button names its form: the footer is outside the form element.
 * @param {{value:string, inputDisabled:boolean, checkDisabled:boolean, locked:boolean, status:string|null, note:string|null, error:string,
 *   oninput:(value:string)=>void, onCheck:()=>void, onClose:()=>void}} props
 */
export const linkDialog = ({ value, inputDisabled, checkDisabled, locked, status, note, error, oninput, onCheck, onClose }) => m(Dialog, {
  title: 'Open a shared link', class: 'disc-link-dialog', locked, onclose: onClose,
  footer: keyedParts({
    cancel: locked ? null : m('button.secondary', { type: 'button', onclick: onClose }, 'Cancel'),
    view: m('button.primary', { type: 'submit', form: LINK_FORM, disabled: checkDisabled }, 'View app'),
  }),
}, m('form.disc-link-form', {
  id: LINK_FORM,
  onsubmit: (/** @type {Event} */ event) => { event.preventDefault(); if (!checkDisabled) onCheck(); },
}, [
  m('input', {
    type: 'text', value, maxlength: 4096, 'aria-label': 'Share link', placeholder: 'dwapp://…', autocomplete: 'off', spellcheck: false,
    disabled: inputDisabled, 'aria-invalid': error ? 'true' : undefined, 'aria-describedby': LINK_ERROR,
    oninput: (/** @type {{target:HTMLInputElement}} */ event) => oninput(event.target.value),
  }),
  // why stable nodes: a live region must exist before its text changes.
  m('p.disc-link-error', { id: LINK_ERROR, role: 'alert' }, error),
  m('p.disc-link-status', { role: 'status' }, status),
  note ? m('p.disc-link-note', note) : null,
]));

/**
 * Unread peer notifications as a quiet count button with a list under it,
 * for the browser shell, which has no rail bell. `onOpen` is null for an
 * item that names no app to open. Escape and focus that leaves close the list.
 * @param {{count:number, open:boolean, items:{id:string, title:string, body:string, onOpen:(()=>void)|null}[],
 *   onToggle:()=>void, onClose:(refocus:boolean)=>void}} props
 */
export const notificationsButton = ({ count, open, items, onToggle, onClose }) => m('.disc-notifs', {
  onkeydown: (/** @type {KeyboardEvent & {redraw?:boolean}} */ event) => {
    if (event.key !== 'Escape' || !open) { event.redraw = false; return; }
    event.preventDefault();
    onClose(true);
  },
  onfocusout: (/** @type {FocusEvent & {redraw?:boolean}} */ event) => {
    const next = event.relatedTarget;
    if (!open || (next instanceof Node && /** @type {Element} */ (event.currentTarget).contains(next))) { event.redraw = false; return; }
    onClose(false);
  },
}, [
  m('button.disc-notifs-button', {
    type: 'button', 'data-notifs': '', 'aria-expanded': String(open),
    'aria-label': `Notifications, ${count} new`, title: 'Notifications', onclick: onToggle,
  }, [lineIcon('bell', 16), m('span', count > 9 ? '9+' : String(count))]),
  open ? m('ul.disc-notifs-list', { 'aria-label': 'Notifications' }, items.map(item => m('li', { key: item.id },
    m(item.onOpen ? 'button.pd-menu-row' : '.pd-menu-row', item.onOpen ? { type: 'button', onclick: item.onOpen } : {}, [
      m('span.disc-notifs-text', [m('strong', item.title), m('span', { dir: 'auto' }, item.body)]),
      item.onOpen ? lineIcon('next', 16) : null,
    ])))) : null,
]);

/** @param {{text:string, count:string|null, buttons:Record<string, unknown>}} props */
export const statusRow = ({ text, count, buttons }) => m('.disc-status', [
  m('span.type-body-sm.disc-status-live', { role: 'status', 'aria-live': 'polite' }, [icon('globe', 16), text]),
  count ? m('span.type-body-sm.disc-status-count', count) : null,
  m('span.spacer'),
  keyedParts(buttons),
]);

/** @param {{spinning:boolean, onclick:()=>void}} props */
export const refreshButton = ({ spinning, onclick }) => m('button.icon.disc-refresh', {
  type: 'button', title: 'Refresh', 'aria-label': 'Refresh', class: spinning ? 'is-spinning' : '', disabled: spinning, onclick,
}, icon('refresh', 16));

/** @type {ReadonlyArray<[Pill, string]>} */
const PILLS = Object.freeze([['all', 'All'], ['contacts', PILL_TITLES.contacts], ['updates', PILL_TITLES.updates]]);
// why keyed: Updates comes and goes with the updates, and the pill that has
// focus must keep its node.
/** `updates`: an update exists, or the Updates pill is the pressed one. @param {{value:Pill, updates:boolean, onSelect:(pill:Pill)=>void}} props */
export const pills = ({ value, updates, onSelect }) => m('.disc-pills', { role: 'group', 'aria-label': 'Filter apps' },
  PILLS.filter(([id]) => id !== 'updates' || updates).map(([id, label]) => m('button.disc-pill', {
    key: id, type: 'button', 'aria-pressed': String(value === id), onclick: () => onSelect(id),
  }, label)));

/** @param {{value:Layout, browser?:boolean, onSelect:(layout:Layout)=>void}} props */
export const layoutSwitch = ({ value, browser, onSelect }) => m('.disc-layout', { role: 'group', 'aria-label': browser ? 'Layout' : 'View' },
  /** @type {const} */ (['pictures', 'list']).map(layout => {
    const label = layout === 'pictures' ? (browser ? 'Grid view' : 'Pictures') : browser ? 'List view' : 'List';
    return m('button', {
      type: 'button', 'aria-label': label, title: label, 'aria-pressed': String(value === layout), onclick: () => onSelect(layout),
    }, browser ? browserIcon(layout === 'pictures' ? 'grid' : 'list', 18) : m('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', 'aria-hidden': 'true' },
      m('path', { d: layout === 'pictures' ? 'M2 2h5v5H2zM9 2h5v5H9zM2 9h5v5H2zM9 9h5v5H9z' : 'M2 4h12M2 8h12M2 12h12' })));
  }));

/** @param {number} n @param {boolean} [other] */
const versionCount = (n, other = false) => `${n} ${other ? 'other ' : ''}${n === 1 ? 'version' : 'versions'}`;

/** @param {Maker|null} maker @param {boolean} variant */
const credit = (maker, variant) => !maker ? null : variant
  ? maker.you ? 'Your version' : [makerName(maker), '’s version']
  : ['Original by ', maker.you ? 'you' : makerName(maker)];
// why "By" without `variant`: a share link with no heard card does not say
// if the app is an original or a version.
/** @param {Maker} maker @param {boolean} [variant] */
const byline = (maker, variant) => variant === undefined ? ['By ', maker.you ? 'you' : makerName(maker)] : credit(maker, variant);

/**
 * The featured app. `onVersions` opens the list with this app's versions
 * shown; `onAnother` is null when no other app has a picture.
 * @param {{app:HeardApp, name:string, art:Art, maker:Maker|null, versions:number, onView:()=>void,
 *   onVersions:()=>void, onAnother:(()=>void)|null}} props
 */
export const featuredApp = ({ app, name, art, maker, versions, onView, onVersions, onAnother }) =>
  m('article.disc-feature', { 'data-key': `feature:${app.dwapp_id}` }, [
    m('button.disc-feature-art', { type: 'button', 'aria-label': `View ${name}`, onclick: onView }, appPicture(art)),
    m('.disc-feature-info', [
      m('h2', { dir: 'auto' }, name),
      descriptionView(app.description, 'p'),
      m('.disc-feature-meta', [
        maker ? m('span', byline(maker, app.originUnknown ? undefined : !!app.basedOn)) : null,
        versions ? m('button.disc-feature-versions', { type: 'button', onclick: onVersions }, versionCount(versions, true)) : null,
      ]),
      m('.disc-feature-actions', keyedParts({
        view: m('button.disc-tile-open', { type: 'button', onclick: onView }, 'See app'),
        another: onAnother ? m('button.secondary', { type: 'button', 'data-another': '', onclick: onAnother }, 'Show me another') : null,
      })),
    ]),
  ]);
/**
 * Render one of the four sharing states (never blank, never "0", never "Unavailable").
 * The subtle spinner animates only while a fresh check is running.
 * @param {SharingState|number|null|undefined} value
 * @param {'card'|'table'|'page'|'stats'} [place]
 */
export const sharingCount = (value, place = 'card') => {
  const state = value && typeof value === 'object' ? value : sharingStateFromCount(value);
  if (state.kind === 'checking') {
    return m('span.disc-muted.disc-sharing-checking', [
      state.active === true ? m('span.peerd-spinner.peerd-spinner--sm', { 'aria-hidden': 'true' }) : null,
      'Checking',
    ]);
  }
  if (state.kind === 'failed') {
    return m('span.disc-muted', 'Could not check');
  }
  if (state.kind === 'zero') {
    return place === 'page' ? m('strong', 'Nobody sharing now') : m('span.disc-muted', 'Nobody sharing now');
  }
  const known = state.count;
  if (place === 'stats') return `${known} ${known === 1 ? 'person' : 'people'} sharing`;
  return m('span.disc-sharing', [
    m('strong', known), place === 'table' ? null : ` ${known === 1 ? 'person' : 'people'} sharing`,
    place === 'page' ? ' now' : null,
  ]);
};

/**
 * The details stats row in the browser shell: always shows a sharing state,
 * followed by the size when known.
 * @param {{sharing:SharingState, size?:string|null}} props
 */
export const statsView = ({ sharing, size = null }) => m('.disc-stats', [
  sharingCount(sharing, 'stats'),
  size ? ` · ${size}` : null,
]);

/** @param {Maker|null} maker @param {boolean} [browser] */
const makerCell = (maker, browser = false) => !maker ? null : maker.you ? 'You' : [
  makerName(maker), maker.name && !browser ? m('small.disc-muted', 'You know them') : null,
];

/** @param {{column:SortColumn, descending:boolean, browser?:boolean, sort:(column:SortColumn)=>void, rows:unknown[]}} props */
export const appTable = ({ column, descending, browser, sort, rows }) => {
  /** @param {SortColumn} id @param {string} label */
  const heading = (id, label) => m('th', {
    scope: 'col', 'aria-sort': column === id ? (descending ? 'descending' : 'ascending') : undefined,
  }, m('button', { type: 'button', onclick: () => sort(id) }, [label, column === id ? browser ? browserIcon('down', 14) : icon('down', 14) : null]));
  return m('.disc-table-wrap', m('table.disc-table.disc-list', { 'aria-label': 'Apps and versions' }, [
    m('thead', m('tr', [
      heading('name', 'App'), heading('maker', 'Made by'), heading('sharing', 'People sharing'),
      heading('size', 'Size'), heading('updated', 'Updated'), m('th', { scope: 'col' }, m('span.sr-only', 'Action')),
    ])),
    m('tbody', rows),
  ]));
};

/**
 * Always show a sharing state (never blank). Offline rows show "Could not check"
 * and omit stale family comparison counts.
 * @param {{item:TileProps, app:HeardApp, sharing?:SharingState, now:number, child?:boolean, offline?:boolean,
 *   versions?:number, expanded?:boolean, toggle?:()=>void, busiest?:{count:number, name:string|null}|null}} props */
export const listRow = ({ item, app, sharing, now, child, offline, versions, expanded, toggle, busiest }) => {
  const { key, art, name, onOpen, description, action, error, browser, maker } = item;
  const title = browser && child && maker ? credit(maker, true) : name;
  return m('tr', { key, 'data-key': key, class: child ? 'disc-child' : '' }, [
    m('td', m('.disc-list-app', [
      child ? null : appMark(art, LIST_MARK),
      m('div', [
        m('.disc-list-name', [
          nameView({ name, label: title, cls: '.type-subheading', onOpen }),
          versions ? m('button.disc-expand', { type: 'button', 'aria-expanded': String(expanded), onclick: toggle },
            [versionCount(versions, browser), browser ? browserIcon('down', 13) : icon('down', 13)]) : null,
        ]),
        descriptionView(child && app.changes ? app.changes : description, 'p.disc-muted'), error,
      ]),
    ])),
    m('td', makerCell(maker ?? null, browser)),
    m('td', [
      sharingCount(sharing ?? app.peopleSharing, 'table'),
      !offline && busiest ? m('small.disc-muted', [`${busiest.count} in `, busiest.name
        ? [m('bdi', busiest.name), '’s version'] : 'another version']) : null,
    ]),
    m('td', kbLabel(app.size)),
    m('td', sharedWhen(app.sharedAt, now)),
    m('td', m('.disc-actions', action)),
  ]);
};

/** @param {{apps:HeardApp[], current:HeardApp, browser?:boolean, makerOf:(did?:string)=>Maker|null, sharingOf?:(app:HeardApp)=>SharingState, onView:(app:HeardApp)=>void}} props */
export const versionTable = ({ apps, current, browser, makerOf, sharingOf, onView }) => m('section.disc-section.disc-versions', [
  m('h3', { id: 'disc-versions-title' }, browser ? 'Compare versions' : 'Versions of this app'),
  browser ? m('.disc-compare', apps.map(app => {
    const selected = app === current;
    return m(selected ? 'div.disc-version' : 'button.disc-version', {
      key: app.dwapp_id, ...(selected ? { 'aria-current': 'true' } : { type: 'button', onclick: () => onView(app) }),
    }, [
      m('span', [
        m('strong', (() => {
          const maker = makerOf(app.publisher);
          return (maker ? byline(maker, app.originUnknown ? undefined : !!app.basedOn) : null) ?? m('bdi', app.name);
        })()),
        descriptionView(app.changes || app.description, 'span.disc-version-desc'),
      ]),
      m('span.disc-muted', sharingCount(sharingOf ? sharingOf(app) : app.peopleSharing)),
      m('span', kbLabel(app.size)),
      selected ? [m('span.sr-only', 'This one'), browserIcon('check', 19)] : browserIcon('next', 19),
    ]);
  })) : m('.disc-table-wrap', m('table.disc-table', { 'aria-labelledby': 'disc-versions-title' }, [
    m('thead', m('tr', ['Made by', 'What is different', 'People sharing', 'Size', 'Action'].map(label => m('th', { scope: 'col' }, label)))),
    m('tbody', apps.map(app => m('tr', { key: app.dwapp_id, 'aria-current': app === current ? 'true' : undefined }, [
      m('td', makerCell(makerOf(app.publisher))),
      m('td', { dir: 'auto' }, app.changes),
      m('td', sharingCount(sharingOf ? sharingOf(app) : app.peopleSharing, 'table')),
      m('td', kbLabel(app.size)),
      m('td', app === current ? 'This one' : m('button.linklike', { type: 'button', onclick: () => onView(app) }, 'View')),
    ]))),
  ])),
]);

const SEARCH_ID = 'disc-search';
/** @param {{value:string, browser?:boolean, oninput:(value:string)=>void}} props */
export const searchInput = ({ value, browser, oninput }) => m('.disc-search-field', [
  browser ? browserIcon('search') : null,
  m('label.sr-only', { for: SEARCH_ID }, browser ? 'Search apps and games' : 'What do you want to do?'),
  m('input.disc-search', {
    id: SEARCH_ID, type: 'search', placeholder: browser ? 'Search apps and games' : 'What do you want to do?', value,
    oninput: (/** @type {{target:HTMLInputElement}} */ event) => oninput(event.target.value),
  }),
  // why focus the field: the button goes away with the text, and the user types the next search there.
  browser && value ? m('button.disc-search-clear', {
    type: 'button', 'aria-label': 'Clear search', title: 'Clear search',
    onclick: (/** @type {{currentTarget:HTMLElement}} */ event) => {
      oninput('');
      const field = event.currentTarget.parentElement?.querySelector('input');
      if (field) field.focus();
    },
  }, lineIcon('close', 13)) : null,
]);

/**
 * `waiting`: the title is a status with a spinner, as the waiting card draws it.
 * @param {{title?:string, text:string, actions:unknown[], waiting?:boolean}} props
 */
export const emptyState = ({ title, text, actions, waiting }) => m('.disc-empty.empty-state', [
  title && waiting ? m('.disc-empty-waiting', [
    m('span.peerd-spinner.peerd-spinner--sm', { 'aria-hidden': 'true' }), m('h2.type-heading', { role: 'status' }, title),
  ]) : title ? m('h2.type-heading', title) : null,
  m('p.type-body-sm', text),
  actions.some(Boolean) ? m('.disc-empty-actions', actions) : null,
]);

/** `label` names the page Back returns to: an app name is peer text. @param {{onclick:()=>void, label?:string, browser?:boolean}} props */
export const backLink = ({ onclick, browser, label = 'Discover' }) => m('button.linklike.disc-back', { type: 'button', onclick }, [
  browser ? browserIcon('back') : m('span.disc-flip', icon('right', 14)), m('bdi', label),
]);

/**
 * `meta` is the size, or where the app is ("In your Library"). `onShare`
 * opens the share dialog; null when the app has no share link.
 * In the browser shell the name is the title of the page. `variant` is not
 * known for a share link with no heard card.
 * @param {{name:string, art?:Art|null, maker:Maker|null, onMaker:()=>void, meta:string|null,
 *   browser?:boolean, variant?:boolean, original?:Maker|null, onOriginal?:(()=>void)|null, modified?:boolean, description?:string, onShare?:(()=>void)|null}} props
 */
export const appHead = ({ name, art, maker, browser, variant, onMaker, meta, original, onOriginal, modified, description, onShare }) => [
  m('.disc-app-head', [
    appMark(art ?? { name }, PAGE_MARK),
    m('.disc-app-id', [
      m(`${browser ? 'h1' : 'h2'}.type-page-title.disc-app-title`, { dir: 'auto' }, name),
      m('.disc-byline', [
        maker ? m('button.linklike.disc-app-maker', { type: 'button', onclick: onMaker },
          browser ? byline(maker, variant) : original ? credit(maker, true) : byline(maker))
          : null,
        original ? [maker ? ', based on ' : 'Based on ', m(onOriginal ? 'button.linklike' : 'span',
          onOriginal ? { type: 'button', onclick: onOriginal } : {}, ['the app by ', original.you ? 'you' : makerName(original)])]
          : maker && !browser ? '.' : null,
        description !== undefined ? [' ', descriptionView(description, 'span.disc-app-desc')] : null,
      ]),
      meta ? m('span.type-small.disc-app-size', meta) : null,
      modified ? m('span.type-small.disc-chip--strong', 'Changed on this device') : null,
    ]),
    onShare ? m('button.secondary.disc-share-open', { type: 'button', 'data-share-open': '', onclick: onShare }, [
      icon('share', 16), 'Share',
    ]) : null,
  ]),
];

const ARIA_CURRENT = new Set(['current', 'working', 'failed', 'unknown']);
// why words with the check: the icon is hidden from screen readers, and a
// done step shows no line of its own, so only these words say it is done.
/** @param {StepState} state @param {number} n */
const stepMark = (state, n) => state === 'done' ? [icon('check', 14), m('span.sr-only', 'Done: ')]
  : state === 'working' ? m('span.peerd-spinner', { 'aria-hidden': 'true' })
    : state === 'failed' ? icon('x', 13) : String(n);

/** @param {string} label @param {()=>void} onclick */
const linkButton = (label, onclick) => m('button.linklike.disc-link-btn', { type: 'button', onclick }, label);

// why the installed line takes focus (tabindex -1), never Open: Open runs
// peer code, so one stray key press after the install must not reach it.
// The action is keyed by its label for the same reason: a fast reply turns
// "Add to Library" into "Open" in one redraw, and a reused node would
// keep the focus.
/**
 * The action panel with the three install steps. `message` is the in-flight
 * note; `failure` and `unknown` say what went wrong and what to do; `notice`
 * is a committed warning after success; `error` is an Open failure.
 * `otherVersion`: the Library holds another version, so the installed line
 * claims no version. `fresh`: this visit installed it, so the line says so
 * and names it; `updated`: this visit updated it. `changed`: the copy changed
 * on this device, and peers still get the version peerd checked, never the
 * edits. `steps`: false for an app the user made, which they never installed.
 * `secondary` sits next to `primary`; `sharing` explains what
 * Add to Library does. `onManage` adds Manage next to Open, which opens the
 * Library controls of the app; without it `onLibrary` adds Show in Library.
 * `action` names the effect that runs, failed, may still finish or finished
 * on this visit; the steps list takes its name from it.
 * @param {{state:InstallState, name:string, message:string|null, action?:'install'|'update',
 *   failure?:{action:'install'|'update', hint:string, cancelled?:boolean}|null, unknown?:{status:string, hint:string}|null,
 *   transfer?:unknown, notice:string|null, error:unknown, primary:ButtonProps|null, secondary?:ButtonProps|null,
 *   otherVersion?:boolean, fresh?:boolean, updated?:boolean, changed?:boolean, steps?:boolean,
 *   sharing?:string|null, onLibrary?:(()=>void)|null, onManage?:(()=>void)|null}} props
 */
export const installPanel = ({
  state, name, message, action = 'install', failure, unknown, notice, error, transfer, primary, secondary, otherVersion, fresh, updated, changed,
  steps = true, sharing, onLibrary, onManage,
}) => {
  const actions = primary ? m('.disc-panel-actions', keyedParts({
    [primary.label]: primaryButton(primary), ...(secondary ? { [secondary.label]: secondaryButton(secondary) } : {}),
    manage: state === 'installed' && onManage ? secondaryButton({ label: 'Manage', onclick: onManage }) : null,
    library: state === 'installed' && onLibrary && !onManage ? secondaryButton({ label: 'Show in Library', onclick: onLibrary }) : null,
  })) : null;
  return m('.disc-panel', [
    steps ? m('ol.disc-steps', { 'aria-label': action === 'update' ? 'Update steps' : 'Add steps' }, installSteps(state, action).map((step, i) =>
      m(`li.disc-step.is-${step.state}`, { 'aria-current': ARIA_CURRENT.has(step.state) ? 'step' : undefined }, [
        m('span.disc-step-mark', stepMark(step.state, i + 1)),
        m('span.disc-step-text', [
          m('span.disc-step-title', step.title),
          step.sub ? m('span.type-small.disc-step-sub', step.sub) : null,
        ]),
      ]))) : null,
    state === 'installing' && action === 'install' ? m('strong', 'Adding to your Library…') : null,
    state === 'installing' && transfer ? m.fragment({}, [transfer]) : null,
    state === 'installing' && message ? m('p.type-small.disc-footnote', { role: 'status' }, message) : null,
    state === 'installed' || (secondary && otherVersion) ? m('p.type-body-sm.disc-installed', { tabindex: -1, role: 'status' }, otherVersion
      ? 'Another version of this app is in your Library. Open runs the version you have.'
      : changed ? 'In your Library. Other people can get the version its maker shared from you while your peer network is on. '
        + 'They do not get your changes.'
        : updated ? [m('strong', 'Updated.'), ' ', m('bdi', name), ' in your Library is now the new version. '
          + 'Other people can get it from you while your peer network is on.']
          : [icon('check', 16), fresh ? [m('strong', 'Added.'), ' ', m('bdi', name), ' is now in your Library.'] : 'In your Library']) : null,
    state === 'failed' && failure ? [
      failure.cancelled ? m('p.type-body-sm', { role: 'status' }, failure.action === 'update' ? 'Update cancelled. Your installed version is unchanged.' : 'Installation cancelled.')
        : m('p.error.disc-panel-error', { role: 'alert' }, ['Peerd could not ', failure.action, ' ', m('bdi', name), '.']),
      failure.cancelled && failure.action === 'update' ? null : m('p.type-body-sm.disc-hint', failure.hint),
    ] : null,
    state === 'unknown' && unknown ? [
      m('p.type-body-sm', { role: 'status' }, unknown.status),
      m('p.type-body-sm.disc-hint', unknown.hint),
    ] : null,
    notice ? m('p.type-small.disc-footnote', { role: 'status' }, notice) : null,
    error,
    sharing && actions ? m('.disc-panel-cta', [actions, m('p.type-small.disc-footnote', sharing)]) : actions,
  ]);
};

/**
 * An installed app with a newer version on offer. Open runs the installed
 * version, so nothing here says the user has or shares the new one. `update`
 * is null when the new version cannot run in this browser.
 * @param {{update:ButtonProps|null, open:ButtonProps, notice:string|null, error:unknown}} props
 */
export const updatePanel = ({ update, open, notice, error }) => m('.disc-panel', [
  update ? m('.type-label-strong', 'Update ready') : m('p.type-body-sm', [
    m('strong', 'This browser cannot run the new version.'),
    ' You can keep using the version you have. Technical details says what it needs.',
  ]),
  notice ? m('p.type-small.disc-footnote', { role: 'status' }, notice) : null,
  error,
  update ? m('.disc-panel-cta', [
    m('.disc-panel-actions', keyedParts({ update: primaryButton(update), open: secondaryButton(open) })),
    m('p.type-small.disc-footnote', 'After you update, other people can get the new version from you while your peer network is on.'),
  ]) : m('.disc-panel-actions', keyedParts({ open: primaryButton(open) })),
]);

/** @param {{disabled:boolean, onFork:()=>void, onReplace:()=>void, onCancel:()=>void}} props */
export const conflictPanel = ({ disabled, onFork, onReplace, onCancel }) => m('.disc-panel', [
  m('.type-label-strong', 'Update ready'),
  m('p.type-body-sm', [
    m('strong', 'You changed this app on this device.'),
    ' The update does not replace your changes unless you choose that.',
  ]),
  m('.disc-panel-actions', [
    primaryButton({ label: 'Keep my copy and update', onclick: onFork, disabled }),
    secondaryButton({ label: 'Replace my changes', onclick: onReplace, disabled }),
    secondaryButton({ label: 'Cancel', onclick: onCancel }),
  ]),
  m('p.type-small.disc-footnote', 'Keep my copy puts your changed copy in your Library, next to the new version.'),
]);

export const cantRunPanel = () => m('.disc-panel', m('p.type-body-sm', [
  m('strong', 'This browser cannot run this app.'),
  ' It needs a feature that Peerd cannot use here. Technical details says which one.',
]));

/** @param {string} name @param {unknown} text */
const safetyRow = (name, text) => m('.disc-safety-row', [
  m('span.disc-safety-icon', icon(name, 16)),
  m('span.type-body-sm.disc-safety-text', text),
]);
// why `checked`: a share link was inspected ('link'), or the Library holds
// this version ('installed', or 'updated' on the visit that updated it), so
// peerd has checked every file. A heard card is
// only a claim. why the past for 'installed': an edit on this device can
// change the files after the install, so the check belongs to the install.
// `action` names what the page offers: an update page updates.
// why `mine` outranks `checked`: the user made the app, so peerd may never have
// checked it at an install. Its one line is true in every case. `installed`:
// the Library holds the user's app. `changed`:
// the copy in the Library is no longer the files peerd checked, so it says so.
const SAFETY_TITLE = 'disc-safety-title';
/**
 * @param {{maker:Maker|null, checked:'link'|'installed'|'updated'|null, action?:'install'|'update', mine?:boolean,
 *   installed?:boolean, changed?:boolean}} props
 */
export const safetyLines = ({ maker, checked, action = 'install', mine = false, installed = true, changed = false }) => {
  const made = maker ? ['Made by ', makerName(maker), '. '] : [];
  const who = maker?.name ? m('bdi', maker.name) : 'its maker';
  const check = changed ? [checked === 'updated' ? 'It changed on this device after you updated it.'
    : 'It changed on this device after you installed it.', ' It is no longer exactly the app ', who, ' shared.']
    : checked === 'installed' ? ['When you installed it, Peerd checked that it was exactly the app ', who, ' shared.']
      : checked === 'updated' ? ['When you updated it, Peerd checked that it was exactly the app ', who, ' shared.']
        : checked === 'link' ? ['Peerd checked that this is exactly the app ', who, ' shared.']
          : [`When you ${action} it, Peerd checks that every file is exactly what `, who, ' shared.'];
  const own = installed ? 'You made this app. Other people get the files you share from your Library.'
    : 'You made this app. It is not in your Library now. When you install it, Peerd checks that every file is exactly what you shared.';
  return m('section.disc-section.disc-safety', { 'aria-labelledby': SAFETY_TITLE }, [
    m('h3.type-label-strong', { id: SAFETY_TITLE }, 'What to know'),
    safetyRow('key', mine ? own : [...made, ...check, ' Nobody reviewed it for safety.']),
    safetyRow('globe', 'Works without internet after you add it'),
    safetyRow('lock', 'Runs in its own tab, apart from your files and other tabs'),
  ]);
};

const SAYS_TITLE = 'disc-says-title';
/**
 * "The app says it", under What to know: chips for what the app's own files
 * ask of peerd, or one line. saysIt in discover-model.js picks every word.
 * @param {SaysIt} props
 */
export const saysItSection = ({ kind, chips, line, note }) => m('section.disc-section.disc-says', { 'aria-labelledby': SAYS_TITLE }, [
  m('h3.type-label-strong', { id: SAYS_TITLE }, 'The app says it'),
  chips.length ? m('ul.disc-says-chips', chips.map(chip => m('li.type-small', { class: chip.strong ? 'is-strong' : '' }, chip.text))) : null,
  line ? m(kind === 'unknown' ? 'p.type-body-sm.disc-footnote' : 'p.type-body-sm', line) : null,
  note ? m('p.type-small.disc-footnote', note) : null,
]);

/**
 * `footnote` qualifies the facts; `note` reports a Copy failure.
 * @param {{id:string, open:boolean, onToggle:()=>void, facts:Fact[], footnote?:string|null, note:string|null}} props
 */
export const techDetails = ({ id, open, onToggle, facts, footnote, note }) => m('.disc-section', [
  m('button.linklike.disc-tech-toggle', {
    type: 'button', 'aria-expanded': String(open), 'aria-controls': id, onclick: onToggle,
  }, ['Technical details', m('span.disc-chevron', icon('down', 14))]),
  m('dl.disc-facts', { id, hidden: !open }, facts.map(fact => [
    m('dt', fact.label),
    m('dd', [
      fact.code ? m('span.type-code', fact.value) : fact.value,
      fact.copy ? m('button.library-btn', { type: 'button', disabled: fact.copy.disabled, onclick: fact.copy.onclick }, fact.copy.label) : null,
    ]),
  ])),
  open && footnote ? m('p.type-small.disc-footnote', footnote) : null,
  open && note ? m('p.type-small.disc-footnote', { role: 'status' }, note) : null,
]);

// why the code style without a saved name: the title is then the short key,
// drawn as "Made by" draws it everywhere else. `menu` ends the head. `you`:
// the page is the user's own, so it speaks to them, and its title is a word.
/** @param {{title:string, saved:boolean, you?:boolean, menu?:unknown}} props */
export const makerHead = ({ title, saved, you = false, menu }) => m('.disc-person-head', [
  appMark({ name: title }, PAGE_MARK),
  m('.disc-person-id', [
    m('h2.type-page-title', { dir: 'auto' }, saved || you ? title : m('bdi.type-code', title)),
    m('.type-small', you ? 'This is you.'
      : saved ? 'Someone you know. You saved this name on this device.' : 'You have not saved a name for this maker.'),
  ]),
  menu ?? null,
]);

/** Arrows, Home and End move through the items; Escape closes. @param {()=>void} onEscape */
const menuKeys = (onEscape) => (/** @type {KeyboardEvent & {redraw?:boolean}} */ event) => {
  if (event.key === 'Escape') { event.preventDefault(); onEscape(); return; }
  event.redraw = false;
  const items = /** @type {HTMLElement[]} */ ([.../** @type {HTMLElement} */ (event.currentTarget).querySelectorAll('[role="menuitem"]')]);
  const index = items.indexOf(/** @type {HTMLElement} */ (document.activeElement));
  const target = event.key === 'ArrowDown' ? items[(index + 1) % items.length]
    : event.key === 'ArrowUp' ? items[(index - 1 + items.length) % items.length]
      : event.key === 'Home' ? items[0] : event.key === 'End' ? items.at(-1) : null;
  if (!target) return;
  event.preventDefault();
  target.focus({ preventScroll: true });
};

/**
 * The maker page menu, drawn as the Library's kebab menu. Focus moves to the
 * first item when it opens. `onClose(refocus)`: Escape closes it with focus
 * back on its button; Tab or a click elsewhere just closes it. why the items
 * are out of the Tab order: the arrow keys move between them, so Tab leaves.
 * @param {{maker:Maker, open:boolean, rename:string, block:boolean, onToggle:()=>void,
 *   onClose:(refocus:boolean)=>void, onRename:()=>void, onBlock:()=>void}} props
 */
export const makerMenuView = ({ maker, open, rename, block, onToggle, onClose, onRename, onBlock }) => {
  // why no key on the user's own page: it names them only in Technical details.
  const label = maker.you ? 'More options' : `More for ${maker.name ?? maker.key}`;
  return m('.disc-maker-menu', {
    onfocusout: (/** @type {FocusEvent & {redraw?:boolean}} */ event) => {
      const next = event.relatedTarget;
      if (!open || (next instanceof Node && /** @type {Element} */ (event.currentTarget).contains(next))) { event.redraw = false; return; }
      onClose(false);
    },
  }, [
    m('button.icon.library-kebab.disc-kebab', {
      type: 'button', 'data-maker-menu': '', 'aria-haspopup': 'menu', 'aria-expanded': String(open), 'aria-label': label, onclick: onToggle,
    }, icon('dots', 18)),
    open ? m('.library-menu.disc-menu', {
      role: 'menu', 'aria-label': label, onkeydown: menuKeys(() => onClose(true)),
      oncreate: (/** @type {{dom:Element}} */ { dom }) => {
        const first = dom.querySelector('[role="menuitem"]');
        if (first instanceof HTMLElement) first.focus({ preventScroll: true });
      },
    }, [
      m('button.library-menu-item', { type: 'button', role: 'menuitem', tabindex: -1, onclick: onRename }, rename),
      block ? m('.library-menu-sep', { role: 'separator' }) : null,
      block ? m('button.library-menu-item.is-danger', {
        type: 'button', role: 'menuitem', tabindex: -1, onclick: onBlock,
      }, m('span', ['Block ', makerName(maker)])) : null,
    ]) : null,
  ]);
};

const RENAME_ID = 'disc-rename-name';
/**
 * Name a maker on this device, as Contacts does. `failed`: the last save
 * failed, so the form says so and stays. `locked`: the vault is locked, so
 * the form keeps the typed name and offers unlock in place.
 * @param {{value:string, busy:boolean, failed:boolean, locked?:boolean, canSave:boolean,
 *   oninput:(value:string)=>void, onSave:()=>void, onCancel:()=>void, onUnlock?:(()=>void)|null}} props
 */
export const renameForm = ({ value, busy, failed, locked = false, canSave, oninput, onSave, onCancel, onUnlock = null }) => m('form.disc-rename', {
  onsubmit: (/** @type {Event} */ event) => { event.preventDefault(); if (canSave && !busy) onSave(); },
}, [
  m('label.type-label-strong', { for: RENAME_ID }, 'Name'),
  m('.disc-rename-row', [
    m('input', {
      id: RENAME_ID, type: 'text', value, maxlength: 64, placeholder: 'Add a name…', autocomplete: 'off', disabled: busy,
      oninput: (/** @type {{target:HTMLInputElement}} */ event) => oninput(event.target.value),
      onkeydown: (/** @type {KeyboardEvent} */ event) => { if (event.key === 'Escape' && !busy) { event.preventDefault(); onCancel(); } },
    }),
    m('button.primary.disc-primary', { type: 'submit', disabled: busy || !canSave }, busy ? 'Saving…' : 'Save'),
    m('button.secondary.disc-btn', { type: 'button', disabled: busy, onclick: onCancel }, 'Cancel'),
  ]),
  locked ? m('.disc-rename-locked', { role: 'alert' }, [
    m('p.error', 'Peerd is locked. Unlock to save this name.'),
    onUnlock ? m('button.secondary.disc-btn', { type: 'button', onclick: onUnlock }, 'Unlock') : null,
  ]) : failed ? m('p.error', { role: 'alert' }, 'Peerd could not save the name. Try again.') : null,
]);

/** A blocked maker's page says so in place of their apps. Focus lands here after a block. @param {{maker:Maker}} props */
export const blockedLine = ({ maker }) => m('p.type-body-sm.disc-blocked', { role: 'status', tabindex: -1 }, [
  makerName(maker), ' is blocked. You can undo this in Contacts.',
]);

/**
 * The "Your apps" row at the top of the network-on roots: Library apps,
 * each with Open, and a link to the rest. why its own classes: the tile
 * lookups (.disc-card, .disc-tile, [data-key]) must never count this row.
 * @param {{apps:{id:string, name:string, art?:Art|null, onOpen:()=>void, error?:unknown}[],
 *   onMore:(()=>void)|null}} props
 */
export const yourAppsRow = ({ apps, onMore }) => m('section.disc-yours', { 'aria-labelledby': 'disc-yours-title' }, [
  m('h2.type-label-strong', { id: 'disc-yours-title' }, 'Your apps'),
  m('ul.disc-yours-list', apps.map(app => m('li.disc-yours-item', { key: app.id, 'data-app-id': app.id }, [
    appMark(app.art ?? { name: app.name }, CARD_MARK),
    m('span.type-heading.disc-yours-name', { dir: 'auto', title: app.name }, app.name),
    m('button.library-open.disc-yours-open', { type: 'button', onclick: app.onOpen }, 'Open'),
    app.error,
  ]))),
  onMore ? linkButton('See all in Library', onMore) : null,
]);

/**
 * The share link dialog: the app, its share link, and Copy link. `status` is
 * the copy outcome ('copied', 'failed' or null). `variant` as in appHead.
 * why the button takes focus: the link is read-only, and Copy link is the
 * one action. A focus on the link selects all of it, to copy it by hand.
 * @param {{name:string, art?:Art|null, address:string, maker:Maker|null, variant?:boolean, status:'copied'|'failed'|null,
 *   copyDisabled:boolean, onCopy:()=>void, onClose:()=>void}} props
 */
export const shareDialog = ({ name, art, address, maker, variant, status, copyDisabled, onCopy, onClose }) => m(Dialog, {
  title: 'Share link', class: 'disc-share-dialog', onclose: onClose,
  footer: m('button.primary', { type: 'button', 'data-share-copy': '', autofocus: true, disabled: copyDisabled, onclick: onCopy }, 'Copy link'),
}, [
  m('.disc-share-app', [
    appMark(art ?? { name }, SHARE_MARK),
    m('div', [m('strong', { dir: 'auto' }, name), maker ? m('p', byline(maker, variant)) : null]),
  ]),
  m('p', 'Send this link to a friend. They open it in Peerd with the peer network on, and can look at the app before they install it.'),
  m('input', {
    type: 'text', readonly: true, value: address, 'aria-label': 'Share link',
    onfocus: (/** @type {{target:HTMLInputElement, redraw?:boolean}} */ event) => { event.redraw = false; event.target.select(); },
  }),
  // why a stable status node: a live region must exist before its text changes.
  m('p.disc-share-status', { role: 'status' }, status === 'copied' ? 'Link copied.'
    : status === 'failed' ? 'Peerd could not copy the link. Select it and copy it yourself.' : null),
  // why `you` first: the user made the app, so the update is theirs to make.
  m('p.disc-share-note', maker?.you
    ? 'The link points to this exact version. If you update the app later, your friend still gets the version you shared.'
    : ['The link points to this exact version. If ', maker?.name ? m('bdi', maker.name) : 'its maker',
      ' updates the app later, your friend gets the version you shared.']),
]);

/**
 * The block confirm. It opens on Cancel. `issue` is the last try: 'failed'
 * says so and keeps Block; 'unknown' stays neutral and offers Check again,
 * which reads the blocked list. While `busy` every control is off and nothing
 * closes the dialog.
 * @param {{maker:Maker, busy:boolean, issue:'failed'|'unknown'|null, onConfirm:()=>void, onCancel:()=>void, onCheck:()=>void}} props
 */
export const blockDialog = ({ maker, busy, issue, onConfirm, onCancel, onCheck }) => m(Dialog, {
  title: `Block ${maker.name ?? maker.key}?`, class: 'disc-block-dialog', locked: busy, onclose: onCancel,
  // why keyed: Check again replaces Block, and a reused node would keep its focus.
  // why one span in Block: the button sets a gap between its children, and the words have a space.
  footer: keyedParts({
    cancel: m('button.secondary', { type: 'button', 'data-block-cancel': '', autofocus: true, disabled: busy, onclick: onCancel }, 'Cancel'),
    check: issue === 'unknown' ? m('button.secondary', {
      type: 'button', 'data-block-check': '', disabled: busy, onclick: onCheck,
    }, busy ? 'Checking…' : 'Check again') : null,
    block: issue === 'unknown' ? null : m('button.disc-danger', {
      type: 'button', 'data-block-confirm': '', disabled: busy, onclick: onConfirm,
    }, busy ? 'Blocking…' : m('span', ['Block ', makerName(maker)])),
  }),
}, [
  m('p', 'Their apps leave Discover. Peerd stops downloading their files and disconnects from them. Apps you already installed stay in your Library.'),
  m('p', 'You can undo this in Contacts.'),
  issue === 'failed' ? m('p', { role: 'alert' }, ['Peerd could not block ', makerName(maker), '. Try again.']) : null,
  issue === 'unknown'
    ? m('p', { role: 'status' }, ['Peerd is not sure ', makerName(maker), ' is blocked. Check again before you try again.'])
    : null,
]);
