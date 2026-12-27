import { beforeEach, expect, test } from 'bun:test';
import { artDigest } from '../../extension/shared/app-art.js';
import { artFor, clearAppArtCache, primeAppArt } from '../../extension/shared/app-art-cache.js';
import { appMark, appPicture, hasPicture } from '../../extension/shared/ui/app-mark.js';
import { SAFE_PNG_URI, SAFE_WEBP_URI } from './app-art-fixtures.ts';

type Vnode = { tag?: unknown, attrs?: Record<string, any> | null, children?: unknown, text?: unknown };
const walk = (node: unknown): Vnode[] => {
  if (Array.isArray(node)) return node.flatMap(walk);
  if (!node || typeof node !== 'object') return [];
  const vnode = node as Vnode;
  return [vnode, ...walk(vnode.children)];
};
const images = (node: unknown) => walk(node).filter((vnode) => vnode.tag === 'img');
const classOf = (node: unknown) => String((node as Vnode).attrs?.className ?? (node as Vnode).attrs?.class ?? '');

beforeEach(() => clearAppArtCache());

const local = async () => ({
  id: 'app-1', name: 'tables', thumbnail: null,
  art: { icon: await artDigest(SAFE_PNG_URI), preview: await artDigest(SAFE_WEBP_URI) },
});

test('an app with no cached art draws the letter mark and has no picture', async () => {
  const app = await local();
  const mark = appMark(app, 30);
  expect(classOf(mark)).toContain('app-mark--letter');
  expect((mark as Vnode).attrs?.style).toEqual({ '--app-mark-size': '30px' });
  expect(JSON.stringify(mark)).toContain('"T"');
  expect(images(mark)).toEqual([]);
  expect(hasPicture(app)).toBe(false);
  expect(images(appPicture(app, { label: 'tables' }))).toEqual([]);
  expect(classOf(walk(appPicture(app))[1])).toContain('app-mark--letter');
  expect(JSON.stringify(appMark({ name: '  ' }))).toContain('"?"');
});

test('primeAppArt asks once for the missing apps, then the mark and the picture show the art', async () => {
  const app = await local();
  const sent: any[] = [];
  const send = async (message: any) => {
    sent.push(message);
    return { ok: true, art: { 'app-1': { icon: SAFE_PNG_URI, preview: SAFE_WEBP_URI, other: 'https://peer.example/x.png' } } };
  };
  let redraws = 0;
  const redraw = () => { redraws += 1; };
  await primeAppArt(send, [app, { id: 'app-2', name: 'no art' }, { name: 'heard', art: app.art }], redraw);
  await primeAppArt(send, [app], redraw);
  expect(redraws).toBe(1);
  expect(sent).toEqual([{ type: 'apps/art', appIds: ['app-1'] }]);
  expect(artFor(app)).toEqual({ icon: SAFE_PNG_URI, preview: SAFE_WEBP_URI });
  const [image] = images(appMark(app));
  expect(image.attrs).toMatchObject({ src: SAFE_PNG_URI, alt: '', decoding: 'async', draggable: false });
  expect(classOf(appMark(app))).not.toContain('app-mark--letter');
  expect(hasPicture(app)).toBe(true);
  expect(images(appPicture(app, { label: 'tables' }))[0].attrs?.src).toBe(SAFE_WEBP_URI);
});

test('a heard card with an art field gets the letter mark only', async () => {
  const app = await local();
  await primeAppArt(async () => ({ ok: true, art: { 'app-1': { icon: SAFE_PNG_URI, preview: SAFE_WEBP_URI } } }), [app], () => {});
  const heard = { dwapp_id: 'b'.repeat(64), name: 'heard', art: app.art, thumbnail: SAFE_WEBP_URI };
  expect(artFor(heard)).toEqual({});
  expect(images(appMark(heard))).toEqual([]);
  expect(classOf(appMark(heard))).toContain('app-mark--letter');
  expect(hasPicture(heard)).toBe(false);
  expect(images(appPicture(heard))).toEqual([]);
});

test('a reply that is not a checked data URI never reaches an img', async () => {
  const app = await local();
  await primeAppArt(async () => ({ ok: true, art: { 'app-1': { icon: 'https://peer.example/i.png', preview: 'data:image/svg+xml;base64,PHN2Zz4=' } } }), [app]);
  expect(images(appMark(app))).toEqual([]);
  expect(hasPicture(app)).toBe(false);
  await primeAppArt(async () => { throw new Error('restarting'); }, [{ ...app, id: 'app-3', art: { icon: 'c'.repeat(64) } }]);
  // The local thumbnail is the preview fallback for an app on this computer.
  expect(artFor({ id: 'app-4', name: 'thumb', thumbnail: SAFE_WEBP_URI })).toEqual({ preview: SAFE_WEBP_URI });
  expect(artFor({ id: 'app-4', name: 'thumb', thumbnail: 'https://peer.example/t.png' })).toEqual({});
});

test('a refused request is asked again on the next call', async () => {
  const app = await local();
  let redraws = 0;
  await primeAppArt(async () => ({ ok: false, error: 'vault-locked' }), [app], () => { redraws += 1; });
  await primeAppArt(async () => { throw new Error('restarting'); }, [app], () => { redraws += 1; });
  expect(redraws).toBe(0);
  expect(hasPicture(app)).toBe(false);
  await primeAppArt(async () => ({ ok: true, art: { 'app-1': { icon: SAFE_PNG_URI, preview: SAFE_WEBP_URI } } }), [app], () => { redraws += 1; });
  expect(redraws).toBe(1);
  expect(hasPicture(app)).toBe(true);
});
