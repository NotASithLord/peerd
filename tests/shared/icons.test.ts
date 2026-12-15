import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { ICONS, icon, iconSprite } from '../../extension/shared/icons.js';

type Vnode = { tag?: unknown, attrs?: Record<string, unknown> | null, children?: unknown };

const DESIGN_NAMES = ['arrow', 'back', 'check', 'close', 'discover', 'down', 'download', 'file', 'grid', 'home',
  'library', 'link', 'list', 'lock', 'menu', 'more', 'next', 'person', 'plus', 'reload', 'search', 'settings',
  'shuffle', 'side', 'sort', 'sun', 'tick', 'up', 'moon'];

// why: the page sprites move to this module later, so the old ids are also listed here.
const LEGACY_NAMES = ['arrow-up', 'bell', 'book', 'check', 'clip', 'clock', 'copy', 'cube', 'dots', 'down', 'download',
  'edit', 'ext', 'file', 'globe', 'grid', 'history', 'home', 'info', 'key', 'laptop', 'lock', 'menu', 'mic', 'people',
  'plus', 'refresh', 'right', 'search', 'set', 'share', 'slash', 'split', 'star', 'target', 'trash', 'x'];

const legacyIds = () => {
  const pages = ['extension/home/home.html', 'extension/sidepanel/sidepanel.html', 'extension/options/options.html'];
  const text = pages.map(page => readFileSync(page, 'utf8')).join('\n');
  return [...new Set([
    ...LEGACY_NAMES.map(name => `ic-${name}`),
    ...[...text.matchAll(/id="(ic-[a-z0-9-]+)"/g)].map(match => match[1]),
    ...[...text.matchAll(/href="#(ic-[a-z0-9-]+)"/g)].map(match => match[1]),
  ])];
};

test('every icon is a non-empty path string', () => {
  expect(Object.isFrozen(ICONS)).toBe(true);
  for (const [name, d] of Object.entries(ICONS)) {
    expect(name).toMatch(/^[a-z][a-z0-9-]*$/);
    expect(typeof d).toBe('string');
    expect(d).toMatch(/^M[0-9. A-Za-z-]+$/);
  }
  for (const name of DESIGN_NAMES) expect(Object.keys(ICONS)).toContain(name);
});

test('icon() draws a hidden stroke icon at the given size', () => {
  const svg = icon('search') as Vnode;
  expect(svg.tag).toBe('svg');
  expect(svg.attrs?.className).toBe('ic');
  expect(svg.attrs).toMatchObject({
    width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  });
  const sized = icon('close', 24, { 'data-test': 'x' }) as Vnode;
  expect(sized.attrs).toMatchObject({ width: 24, height: 24, 'data-test': 'x' });
  const [path] = sized.children as Vnode[];
  expect(path.attrs?.d).toBe(ICONS.close);
});

test('iconSprite() has one symbol per icon, unique ids, and every legacy id', () => {
  const sprite = iconSprite() as Vnode;
  const symbols = sprite.children as Vnode[];
  const ids = symbols.map(symbol => String(symbol.attrs?.id));
  expect(ids).toHaveLength(Object.keys(ICONS).length);
  expect(new Set(ids).size).toBe(ids.length);
  for (const symbol of symbols) {
    expect(symbol.tag).toBe('symbol');
    expect(symbol.attrs).toMatchObject({ viewBox: '0 0 24 24', fill: 'none', 'stroke-width': '1.8' });
  }
  for (const id of legacyIds()) expect(ids).toContain(id);
});
