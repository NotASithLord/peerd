import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { LOGO_TILE, wordmark } from '../../extension/shared/peerd-logo.js';

type Vnode = { tag?: unknown, attrs?: Record<string, unknown> | null, children?: unknown };

const walk = (node: unknown): Vnode[] => {
  if (Array.isArray(node)) return node.flatMap(walk);
  if (!node || typeof node !== 'object') return [];
  const vnode = node as Vnode;
  return [vnode, ...walk(vnode.children)];
};

const pathData = (svg: string) => [...svg.matchAll(/ d="([^"]+)"/g)].map(match => match[1]);
const rectFills = (svg: string) => [...svg.matchAll(/<rect[^>]* fill="([^"]+)"/g)].map(match => match[1]);

test('wordmark is one labelled five-colour drawing', () => {
  const svg = wordmark({ class: 'mark' }) as Vnode;
  expect(svg.tag).toBe('svg');
  expect(svg.attrs?.viewBox).toBe('0 0 500 100');
  expect(svg.attrs?.role).toBe('img');
  expect(svg.attrs?.['aria-label']).toBe('Peerd');
  expect(svg.attrs?.className ?? svg.attrs?.class).toBe('mark');
  const rects = walk(svg).filter(node => node.tag === 'rect' && node.attrs?.fill);
  expect(rects.map(node => node.attrs?.fill)).toEqual(['#00B7EB', '#EF4444', '#F59E0B', '#22C55E', '#D946EF']);
  const paths = walk(svg).filter(node => node.tag === 'path');
  expect(paths).toHaveLength(5);
});

test('wordmark paths and tile fills equal the static wordmark file', () => {
  const file = readFileSync('extension/shared/brand/wordmark.svg', 'utf8');
  const drawn = walk(wordmark()).filter(node => node.tag === 'path').map(node => node.attrs?.d);
  expect(drawn).toEqual(pathData(file));
  expect(rectFills(file)).toEqual(['#00B7EB', '#EF4444', '#F59E0B', '#22C55E', '#D946EF']);
  expect(file).toContain('fill="#FAFAFA"');
});

test('wordmark placements in one document carry unique clipPath ids', () => {
  const doc = [
    wordmark({ clipId: 'peerd-wm-options-nav', class: 'nav' }),
    wordmark({ clipId: 'peerd-wm-vault-gate', class: 'gate' }),
  ] as Vnode[];
  for (const svg of doc) {
    expect(svg.attrs?.clipId).toBeUndefined();
  }
  const nodes = walk(doc);
  const clipIds = nodes
    .filter(node => node.tag === 'clipPath')
    .map(node => node.attrs?.id);
  const clipRefs = nodes
    .filter(node => node.tag === 'g' && typeof node.attrs?.['clip-path'] === 'string')
    .map(node => node.attrs?.['clip-path']);
  expect(clipIds).toEqual(['peerd-wm-options-nav', 'peerd-wm-vault-gate']);
  expect(new Set(clipIds).size).toBe(2);
  expect(clipRefs).toEqual(['url(#peerd-wm-options-nav)', 'url(#peerd-wm-vault-gate)']);

  // Every call site in the extension passes a distinct clipId so co-mounted
  // wordmarks (such as Settings nav + VaultGate) never share SVG definitions.
  const callers = [
    'extension/options/components/options-app-core.js',
    'extension/sidepanel/components/vault-gate.js',
    'extension/sidepanel/components/app.js',
    'extension/sidepanel/vault-shell.js',
    'extension/home/home.js',
    'extension/home/start-section.js',
  ];
  const ids: string[] = [];
  for (const file of callers) {
    const src = readFileSync(file, 'utf8');
    const calls = [...src.matchAll(/\bwordmark\(\{([^}]*)\}/g)];
    expect(calls.length).toBeGreaterThan(0);
    for (const match of calls) {
      const idMatch = match[1].match(/\bclipId:\s*'([^']+)'/);
      expect(idMatch).not.toBeNull();
      ids.push(idMatch![1]);
    }
  }
  expect(new Set(ids).size).toBe(ids.length);
});

test('LOGO_TILE carries the five stripes and white p glyph of the logo file', () => {
  const file = readFileSync('extension/shared/brand/logo.svg', 'utf8');
  expect(LOGO_TILE.viewBox).toBe('0 0 96 96');
  expect(LOGO_TILE.size).toBe(96);
  expect(LOGO_TILE.radius).toBe(8);
  expect(LOGO_TILE.stripes.map(stripe => stripe.fill)).toEqual(['#00BCE5', '#EF4444', '#F59E0B', '#22C55E', '#DB2777']);
  expect<string[]>(LOGO_TILE.stripes.map(stripe => stripe.fill)).toEqual(rectFills(file));
  expect(LOGO_TILE.glyph.fill).toBe('#FFFFFF');
  expect<string[]>([LOGO_TILE.glyph.d]).toEqual(pathData(file));
  expect(Object.isFrozen(LOGO_TILE)).toBe(true);
  expect(Object.isFrozen(LOGO_TILE.stripes)).toBe(true);
  expect(Object.isFrozen(LOGO_TILE.glyph)).toBe(true);
});
