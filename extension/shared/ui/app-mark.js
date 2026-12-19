// @ts-check
// The one way a page draws an app: its icon or a neutral letter mark, and its
// preview picture or a neutral pane. Classes are in /shared/coop.css.

import m from '/vendor/mithril/mithril.js';
import { safeImageDataUri } from '/shared/app-art.js';
import { artFor } from '/shared/app-art-cache.js';

/** @typedef {import('/shared/app-art-cache.js').ArtApp} MarkApp */

/** @param {unknown} name */
const letterOf = (name) => (Array.from(String(name ?? '').trim())[0] ?? '?').toUpperCase();

/**
 * @param {MarkApp|null|undefined} app
 * @param {number} [size] the square side in px; the style sheet gives the default
 */
export const appMark = (app, size) => {
  const style = typeof size === 'number' && size > 0 ? { '--app-mark-size': `${size}px` } : undefined;
  const icon = safeImageDataUri(artFor(app).icon, 'icon');
  return icon
    ? m('span.app-mark', { 'aria-hidden': 'true', style },
      m('img', { src: icon, alt: '', decoding: 'async', draggable: false }))
    : m('span.app-mark.app-mark--letter', { 'aria-hidden': 'true', style }, letterOf(app?.name));
};

/** @param {MarkApp|null|undefined} app */
export const hasPicture = (app) => safeImageDataUri(artFor(app).preview, 'preview') !== null;

/**
 * @param {MarkApp|null|undefined} app
 * @param {{label?:string}} [options] label: the text for a screen reader
 */
export const appPicture = (app, { label } = {}) => {
  const preview = safeImageDataUri(artFor(app).preview, 'preview');
  return m('div.app-picture', label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': 'true' },
    preview
      ? m('img', { src: preview, alt: '', decoding: 'async', draggable: false })
      : appMark(app, 40));
};
