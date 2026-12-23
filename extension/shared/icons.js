// @ts-check
// The one icon set. Every icon is one path on a 24 grid, drawn with a 1.8
// stroke and round caps and joins. Paths that the design has are copied from
// its icon files. The others are drawn on the same grid.

import m from '/vendor/mithril/mithril.js';

const CHECK = 'M4 12L9 17L20 6';
const CLOSE = 'M6 6L18 18M6 18L18 6';
const DOWN = 'M5 9L12 16L19 9';
const NEXT = 'M9 5L16 12L9 19';
// why: a stroked ring of radius 0.9 is a solid dot of radius 1.8, so the dots need no fill.
const MORE = 'M5.9 12A0.9 0.9 0 1 1 4.1 12A0.9 0.9 0 1 1 5.9 12ZM12.9 12A0.9 0.9 0 1 1 11.1 12A0.9 0.9 0 1 1 12.9 12ZM19.9 12A0.9 0.9 0 1 1 18.1 12A0.9 0.9 0 1 1 19.9 12Z';
const PERSON = 'M13 8A4 4 0 1 1 5 8A4 4 0 0 1 13 8ZM2 20Q2 15 9 15Q16 15 16 20M16 4Q22 8 16 12M18 15Q22 16 22 20';
const RELOAD = 'M20 9A8 8 0 1 0 19 16M20 3V9H14';
const SETTINGS = 'M3 7H11M17 7H21M3 17H7M13 17H21M17 7A3 3 0 1 1 11 7A3 3 0 1 1 17 7ZM13 17A3 3 0 1 1 7 17A3 3 0 1 1 13 17';

/** Icon name -> path data. */
export const ICONS = Object.freeze({
  arrow: 'M3 12H21M14 5L21 12L14 19',
  back: 'M15 5L8 12L15 19',
  check: CHECK,
  close: CLOSE,
  discover: 'M22 12A10 10 0 1 1 2 12A10 10 0 1 1 22 12ZM8 16L10.6 10.6L16 8L13.4 13.4Z',
  down: DOWN,
  download: 'M12 3V16M6.5 11L12 16.5L17.5 11M4 21H20',
  file: 'M5 3H14L20 9V21H5ZM14 3V9H20',
  grid: 'M4 3H9Q10 3 10 4V9Q10 10 9 10H4Q3 10 3 9V4Q3 3 4 3ZM15 3H20Q21 3 21 4V9Q21 10 20 10H15Q14 10 14 9V4Q14 3 15 3ZM4 14H9Q10 14 10 15V20Q10 21 9 21H4Q3 21 3 20V15Q3 14 4 14ZM15 14H20Q21 14 21 15V20Q21 21 20 21H15Q14 21 14 20V15Q14 14 15 14Z',
  home: 'M3 10L12 3L21 10V19Q21 21 19 21H15V14H9V21H5Q3 21 3 19Z',
  library: 'M5 4V20M10 4V20M14 5L20 20',
  link: 'M10 14L14 10M9 9L14 4Q18 0 21 4Q24 7 20 11L16 15M15 15L10 20Q6 24 3 20Q0 17 4 13L8 9',
  list: 'M4 6H4.2M4 12H4.2M4 18H4.2M8 6H21M8 12H21M8 18H21',
  lock: 'M6 10H18Q20 10 20 12V19Q20 21 18 21H6Q4 21 4 19V12Q4 10 6 10ZM7 10V8A5 5 0 0 1 17 8V10',
  menu: 'M3 7H21M3 17H21',
  more: MORE,
  next: NEXT,
  person: PERSON,
  plus: 'M4 12H20M12 4V20',
  reload: RELOAD,
  search: 'M18 10.5A7.5 7.5 0 1 1 3 10.5A7.5 7.5 0 1 1 18 10.5ZM16 16L21 21',
  settings: SETTINGS,
  shuffle: 'M3 6H6Q9 6 12 12Q15 18 18 18H21M18 15L21 18L18 21M3 18H6Q8 18 10 15M14 9Q16 6 18 6H21M18 3L21 6L18 9',
  side: 'M5 4H19Q21 4 21 6V18Q21 20 19 20H5Q3 20 3 18V6Q3 4 5 4ZM9 4V20',
  sort: 'M12 3V21M5 14L12 21L19 14',
  sun: 'M17 12A5 5 0 1 0 7 12A5 5 0 1 0 17 12M12 1V3M12 21V23M1 12H3M21 12H23M4 4L5 5M19 19L20 20M4 20L5 19M19 5L20 4',
  tick: 'M12 2A10 10 0 1 1 12 22A10 10 0 1 1 12 2ZM7.5 12L10.5 15L16.5 9',
  up: 'M5 15L12 8L19 15',
  moon: 'M21 13A9 9 0 0 1 11 3A9 9 0 1 0 21 13Z',

  // why: the pages name these ids in <use href="#ic-...">, so the old names stay.
  dots: MORE,
  people: PERSON,
  refresh: RELOAD,
  right: NEXT,
  set: SETTINGS,
  x: CLOSE,

  'arrow-up': 'M12 21V3M5 10L12 3L19 10',
  bell: 'M6 16V11A6 6 0 0 1 18 11V16L20 18H4ZM10 21H14',
  book: 'M4 5H10Q12 5 12 7V20Q12 18 10 18H4ZM20 5H14Q12 5 12 7V20Q12 18 14 18H20Z',
  clip: 'M18.5 8.5L10.5 16.5A3.2 3.2 0 0 1 6 12L14.4 3.6A2.1 2.1 0 0 1 17.4 6.6L9.3 14.7',
  clock: 'M21 12A9 9 0 1 1 3 12A9 9 0 1 1 21 12ZM12 7V12L15 14',
  copy: 'M10 9H19Q21 9 21 11V19Q21 21 19 21H10Q8 21 8 19V11Q8 9 10 9ZM5 15Q3 15 3 13V5Q3 3 5 3H13Q15 3 15 5V6',
  cube: 'M12 3L20 7.5V16.5L12 21L4 16.5V7.5ZM4 7.5L12 12L20 7.5M12 12V21',
  edit: 'M4 16L17 3L21 7L8 20L3 21ZM15 5L19 9',
  ext: 'M8 6H18V16M18 6L6 18',
  globe: 'M21 12A9 9 0 1 1 3 12A9 9 0 1 1 21 12ZM3 12H21M12 3Q16 7.5 16 12T12 21M12 3Q8 7.5 8 12T12 21',
  history: 'M3 11A9 9 0 1 1 5 18M3 5V11H9M12 7V13L15 15',
  info: 'M21 12A9 9 0 1 1 3 12A9 9 0 1 1 21 12ZM12 11V16M12 8V8.1',
  key: 'M12 8A4 4 0 1 1 4 8A4 4 0 1 1 12 8ZM11 11L20 20M16 16L18 14M19 19L21 17',
  laptop: 'M6 5H18Q20 5 20 7V16H4V7Q4 5 6 5ZM2 20H22',
  mic: 'M12 3A3 3 0 0 1 15 6V11A3 3 0 0 1 9 11V6A3 3 0 0 1 12 3ZM5 11A7 7 0 0 0 19 11M12 18V21',
  share: 'M12 15V3M7 8L12 3L17 8M5 13V19Q5 21 7 21H17Q19 21 19 19V13',
  slash: 'M15 5L9 19',
  split: 'M5 4H19Q21 4 21 6V18Q21 20 19 20H5Q3 20 3 18V6Q3 4 5 4ZM12 4V20',
  star: 'M12 3L14.8 8.7L21 9.6L16.5 14L17.6 20.2L12 17.3L6.4 20.2L7.5 14L3 9.6L9.2 8.7Z',
  target: 'M21 12A9 9 0 1 1 3 12A9 9 0 1 1 21 12ZM15.5 12A3.5 3.5 0 1 1 8.5 12A3.5 3.5 0 1 1 15.5 12Z',
  trash: 'M4 6H20M9 6V3H15V6M6 6L7 21H17L18 6',
});

/** @typedef {keyof typeof ICONS} IconName */

const STROKE = Object.freeze({
  fill: 'none',
  stroke: 'currentColor',
  'stroke-width': '1.8',
  'stroke-linecap': 'round',
  'stroke-linejoin': 'round',
});

/**
 * One icon as an inline svg.
 * @param {IconName} name
 * @param {number} [size]
 * @param {Record<string, unknown>} [attrs]
 */
export const icon = (name, size = 18, attrs = {}) => m('svg.ic', {
  xmlns: 'http://www.w3.org/2000/svg',
  viewBox: '0 0 24 24',
  width: size,
  height: size,
  'aria-hidden': 'true',
  ...STROKE,
  ...attrs,
}, m('path', { d: ICONS[name] }));

/** One hidden svg with a symbol per icon, for `<use href="#ic-NAME">`. */
export const iconSprite = () => m('svg', {
  xmlns: 'http://www.w3.org/2000/svg',
  width: 0,
  height: 0,
  'aria-hidden': 'true',
  style: 'position:absolute',
}, Object.entries(ICONS).map(([name, d]) => m('symbol', {
  id: `ic-${name}`,
  key: name,
  viewBox: '0 0 24 24',
  ...STROKE,
}, m('path', { d }))));
