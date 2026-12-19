import { expect, test } from 'bun:test';
import { encodeDidKey } from '../../extension/shared/address/did.js';
import { findPlaceholder, findRows, searchLabel } from '../../extension/home/find-model.js';

const apps = [
  { id: 'a', name: 'Notes', tags: ['text'], updatedAt: 1 },
  { id: 'b', name: 'Library cards', updatedAt: 2 },
];
const on = { dwebBuild: true, networkOn: true };
const off = { dwebBuild: true, networkOn: false };
const noDweb = { dwebBuild: false, networkOn: false };
const link = `dwapp://content/${encodeDidKey(new Uint8Array(32)).slice('did:key:'.length)}/${'a'.repeat(64)}`;

const ids = (query: string, scope: typeof on) => findRows({ query, apps, ...scope }).rows.map(row => row.id);

test('empty text lists the pages, then every Library app', () => {
  expect(findRows({ query: '  ', apps, ...on })).toEqual({
    rows: [
      { id: 'page:discover', kind: 'page', label: 'Discover', view: 'discover' },
      { id: 'page:library', kind: 'page', label: 'Library', view: 'library' },
      { id: 'app:b', kind: 'app', label: 'Library cards', app: apps[1]! },
      { id: 'app:a', kind: 'app', label: 'Notes', app: apps[0]! },
    ],
    note: '',
  });
});

test('an app match by name or tag comes before the Discover search row', () => {
  expect(ids(' NOTE ', on)).toEqual(['app:a', 'search']);
  expect(ids('text', on)).toEqual(['app:a', 'search']);
  expect(findRows({ query: ' note ', apps, ...on }).rows.at(-1)).toEqual({
    id: 'search', kind: 'search', label: 'Search Discover for "note"', query: 'note',
  });
});

test('a page match comes first and no App sharing page exists', () => {
  expect(ids('lib', on)).toEqual(['page:library', 'app:b', 'search']);
  expect(ids('disc', on)).toEqual(['page:discover', 'search']);
  expect(ids('sharing', on)).toEqual(['search']);
});

test('a share link gives only the View app row, with the text trimmed', () => {
  expect(findRows({ query: ` ${link}\n`, apps, ...on })).toEqual({
    rows: [{ id: 'link', kind: 'link', label: 'View app', link, disabled: false }], note: '',
  });
});

test('a damaged share link still goes to the Discover check', () => {
  for (const text of [`${link}/index.html`, 'dwapp://content/abc', 'web+dwapp://content/abc']) {
    expect(findRows({ query: text, apps, ...on }).rows).toEqual([
      { id: 'link', kind: 'link', label: 'View app', link: text, disabled: false },
    ]);
  }
  expect(ids('https://example.com/dwapp://content', on)).toEqual(['search']);
});

test('with the peer network off the link row is disabled and no Discover search shows', () => {
  expect(findRows({ query: link, apps, ...off })).toEqual({
    rows: [{ id: 'link', kind: 'link', label: 'View app', link, disabled: true }],
    note: 'Turn on the peer network first.',
  });
  expect(ids('note', off)).toEqual(['app:a']);
  expect(ids('', off)).toEqual(['page:discover', 'page:library', 'app:b', 'app:a']);
});

test('a build with no dweb has no Discover page, no link row and no Discover search', () => {
  expect(ids('', noDweb)).toEqual(['page:library', 'app:b', 'app:a']);
  expect(findRows({ query: link, apps, ...noDweb })).toEqual({ rows: [], note: 'No matching page or app.' });
  expect(ids('disc', { dwebBuild: false, networkOn: true })).toEqual([]);
});

test('no match shows the one status line', () => {
  expect(findRows({ query: 'zzz', apps, ...off })).toEqual({ rows: [], note: 'No matching page or app.' });
  expect(findRows({ query: 'zzz', apps: [], ...on }).note).toBe('');
});

test('the field text promises a link only when a link can be checked', () => {
  expect([on, off, noDweb].map(searchLabel)).toEqual(['Search apps or open a shared link', 'Search apps', 'Search apps']);
  expect([on, off, noDweb].map(findPlaceholder)).toEqual(['App name or shared link', 'App name', 'App name']);
});
