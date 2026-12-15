import { describe, expect, test } from 'bun:test';
import m from '../../extension/vendor/mithril/mithril.js';
import { encodeDidKey } from '../../extension/shared/address/did.js';
import { createEffects } from '../../extension/home/discover-model.js';
import { DiscoverSection } from '../../extension/home/discover-section.js';
import type { HeardApp } from '../../extension/home/discover-versions.js';

const didOf = (n: number) => encodeDidKey(new Uint8Array(32).fill(n));
const ANA = didOf(1);
const BOB = didOf(2);
const SELF = didOf(9);

const card = (id: string, name: string, publisher: string, extra: Partial<HeardApp> = {}): HeardApp => {
  const version = extra.version_id ?? `${id}-v1`;
  return {
    dwapp_id: id,
    name,
    publisher,
    slug: id,
    seq: 1,
    version_id: version,
    uri: `peerd://${publisher}/${version}`,
    description: `${name} description`,
    size: 4096,
    ...extra,
  };
};

interface HostState {
  heard: HeardApp[];
  heardFails: boolean;
  installReply?: () => Promise<unknown>;
}

const makeHost = (initial: Partial<HostState> = {}) => {
  const state: HostState = { heard: [], heardFails: false, ...initial };
  const send = async (message: { type: string; [key: string]: unknown }) => {
    if (message.type === 'bootstrap/ready') return { ok: true, featureLeases: { leases: { dweb: { status: 'active' } } } };
    if (message.type === 'dweb/distributed/info') return { ok: true, running: true, linkedCount: 2, did: SELF };
    if (message.type === 'dweb/base/heard') {
      return state.heardFails ? { ok: false, error: 'heard failed' } : { ok: true, apps: state.heard };
    }
    if (message.type === 'apps/list') return { ok: true, apps: [] };
    if (message.type === 'contacts/list') return { ok: true, contacts: [{ did: ANA, name: 'Ana', saved: true }] };
    if (message.type === 'dweb/blocked-peers') return { ok: true, blocked: [] };
    if (message.type === 'dweb/base/install' && state.installReply) return state.installReply();
    throw new Error(`unexpected ${message.type}`);
  };
  return { state, send };
};

const flush = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

const vnodeText = (node: unknown): string => {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(vnodeText).join('');
  if (typeof node === 'object') {
    const vn = node as { text?: unknown; children?: unknown };
    if (typeof vn.text === 'string' || typeof vn.text === 'number') return String(vn.text);
    if (vn.children !== undefined) return vnodeText(vn.children);
  }
  return '';
};

const findVnodes = (node: unknown, predicate: (vn: any) => boolean, out: any[] = []): any[] => {
  if (node == null || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findVnodes(child, predicate, out);
    return out;
  }
  const vn = node as { children?: unknown };
  if (predicate(vn)) out.push(vn);
  if (vn.children !== undefined) findVnodes(vn.children, predicate, out);
  return out;
};

const withDomEnv = async <T>(
  layout: 'list' | 'pictures',
  run: (triggerFocus: () => void) => Promise<T>,
  shell: 'browser' | '' = 'browser',
): Promise<T> => {
  const prevDocument = (globalThis as any).document;
  const prevWindow = (globalThis as any).window;
  const prevLocalStorage = (globalThis as any).localStorage;
  const prevSessionStorage = (globalThis as any).sessionStorage;
  const prevCSS = (globalThis as any).CSS;
  const prevRedraw = m.redraw;

  const storage = new Map<string, string>([['peerd.discover.layout', layout]]);
  const session = new Map<string, string>();
  const windowListeners = new Map<string, Set<() => void>>();
  const docListeners = new Map<string, Set<() => void>>();

  (globalThis as any).localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, String(value)); },
    removeItem: (key: string) => { storage.delete(key); },
  };
  (globalThis as any).sessionStorage = {
    getItem: (key: string) => session.get(key) ?? null,
    setItem: (key: string, value: string) => { session.set(key, String(value)); },
    removeItem: (key: string) => { session.delete(key); },
  };
  (globalThis as any).document = {
    hidden: false,
    documentElement: { dataset: shell ? { shell } : {} },
    activeElement: null,
    body: {},
    querySelector: () => null,
    addEventListener: (event: string, fn: () => void) => {
      if (!docListeners.has(event)) docListeners.set(event, new Set());
      docListeners.get(event)!.add(fn);
    },
    removeEventListener: (event: string, fn: () => void) => {
      docListeners.get(event)?.delete(fn);
    },
  };
  (globalThis as any).window = {
    addEventListener: (event: string, fn: () => void) => {
      if (!windowListeners.has(event)) windowListeners.set(event, new Set());
      windowListeners.get(event)!.add(fn);
    },
    removeEventListener: (event: string, fn: () => void) => {
      windowListeners.get(event)?.delete(fn);
    },
  };
  (globalThis as any).CSS = { escape: (s: string) => s };
  m.redraw = Object.assign(() => {}, { sync: () => {} }) as typeof m.redraw;

  const triggerFocus = () => {
    for (const fn of windowListeners.get('focus') ?? []) fn();
  };

  try {
    return await run(triggerFocus);
  } finally {
    (globalThis as any).document = prevDocument;
    (globalThis as any).window = prevWindow;
    (globalThis as any).localStorage = prevLocalStorage;
    (globalThis as any).sessionStorage = prevSessionStorage;
    (globalThis as any).CSS = prevCSS;
    m.redraw = prevRedraw;
  }
};

const mountDiscover = (attrs: Record<string, unknown>) => {
  const vnode = { attrs } as any;
  const component = DiscoverSection(vnode);
  component.oninit();
  const render = () => component.view(vnode);
  const initialTree = render();
  component.oncreate({ dom: null });
  return {
    render,
    initialTree,
    close: () => component.onremove(),
  };
};

describe('B01 & B05: Discover counts on failed refresh and pending installs (Bun renders)', () => {
  test('failed refresh clears stale 0 and family counts to unknown while keeping descriptions, and good refresh restores 1', async () => {
    for (let run = 0; run < 3; run++) {
      await withDomEnv('list', async (triggerFocus) => {
        const zeroCard = card('app-a', 'Alpha', ANA, { peopleSharing: 0 });
        const leadCard = card('app-b', 'Beta', ANA, { peopleSharing: 2 });
        const childCard = card('app-b-v2', 'Beta fork', BOB, {
          peopleSharing: 5,
          basedOn: { publisher: ANA, dwappId: 'app-b', versionId: 'app-b-v1' },
          changes: 'Faster sync',
        });
        const host = makeHost({ heard: [zeroCard, leadCard, childCard] });
        const effects = createEffects();
        const mounted = mountDiscover({
          send: host.send,
          enabled: true,
          effects,
          initialSeed: 1,
          route: '',
          onRoute: () => {},
          notifications: { list: () => [], unseen: () => 0, subscribe: () => () => {}, markAllSeen: () => {} },
        });
        try {
          await flush();
          let tree = mounted.render();
          const rowFor = (root: unknown, key: string) =>
            findVnodes(root, (vn) => vn.tag === 'tr' && vn.attrs?.['data-key'] === key)[0];

          // Initial verified 0 shows "Nobody sharing now"; family lead shows "2" and "5 in another version".
          const rowA0 = rowFor(tree, 'app-a');
          expect(vnodeText(rowA0.children[2])).toBe('Nobody sharing now');
          const rowB0 = rowFor(tree, 'app-b');
          expect(vnodeText(rowB0.children[2])).toContain('2');
          expect(vnodeText(rowB0.children[2])).toContain('5 in another version');

          // Next heard read fails: clear counts to unknown (empty cell, no stale 0 or busiest), keep descriptions.
          host.state.heardFails = true;
          triggerFocus();
          await flush();
          tree = mounted.render();
          const rowAFail = rowFor(tree, 'app-a');
          expect(vnodeText(rowAFail.children[0])).toContain('Alpha description');
          expect(vnodeText(rowAFail.children[2])).toBe('');
          expect(vnodeText(tree)).not.toContain('Nobody sharing now');
          const rowBFail = rowFor(tree, 'app-b');
          expect(vnodeText(rowBFail.children[0])).toContain('Beta description');
          expect(vnodeText(rowBFail.children[2])).toBe('');
          expect(vnodeText(rowBFail.children[2])).not.toContain('another version');

          // Open app-b details while failed: Compare versions must not show stale counts or "Unavailable".
          const openBtn = findVnodes(rowBFail, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Beta')[0];
          openBtn.attrs.onclick();
          const appTree = mounted.render();
          const compareNodes = findVnodes(appTree, (vn) => vn.attrs?.className?.includes('disc-compare'));
          expect(compareNodes.length).toBe(1);
          const compareText = vnodeText(compareNodes[0]);
          expect(compareText).not.toContain('2 people sharing');
          expect(compareText).not.toContain('5 people sharing');
          expect(compareText).not.toContain('Unavailable');

          // Back to root and succeed refresh with count 1 for the same URI -> restores 1.
          const backBtn = findVnodes(appTree, (vn) => vn.tag === 'button' && vn.attrs?.className?.includes('disc-back'))[0];
          backBtn.attrs.onclick();
          host.state.heardFails = false;
          host.state.heard = [card('app-a', 'Alpha', ANA, { peopleSharing: 1 })];
          triggerFocus();
          await flush();
          tree = mounted.render();
          const rowAOk = rowFor(tree, 'app-a');
          expect(vnodeText(rowAOk.children[2])).toBe('1');
        } finally {
          mounted.close();
        }
      });
    }
  });

  test('pending install keeps Adding state and pending version, uses new count for same URI, and clears on missing version or failure', async () => {
    for (let run = 0; run < 3; run++) {
      await withDomEnv('list', async (triggerFocus) => {
        let resolveInstall!: (v: unknown) => void;
        const installPromise = new Promise((resolve) => { resolveInstall = resolve; });
        const v1 = card('app-a', 'Alpha', ANA, { version_id: 'v1', seq: 1, peopleSharing: 0 });
        const host = makeHost({ heard: [v1], installReply: () => installPromise });
        const effects = createEffects();
        const mounted = mountDiscover({
          send: host.send,
          enabled: true,
          effects,
          initialSeed: 1,
          route: '',
          onRoute: () => {},
          notifications: { list: () => [], unseen: () => 0, subscribe: () => () => {}, markAllSeen: () => {} },
        });
        try {
          await flush();
          let tree = mounted.render();
          const rowFor = (root: unknown, key: string) =>
            findVnodes(root, (vn) => vn.tag === 'tr' && vn.attrs?.['data-key'] === key)[0];

          // Start install while count is 0 (via app page "Try to add it", then back to List) -> enters pending "Adding…".
          const row0 = rowFor(tree, 'app-a');
          expect(vnodeText(row0.children[2])).toBe('Nobody sharing now');
          const openBtn = findVnodes(row0, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Alpha')[0];
          openBtn.attrs.onclick();
          const detailTree = mounted.render();
          const tryAddBtn = findVnodes(detailTree, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Try to add it')[0];
          tryAddBtn.attrs.onclick();
          await flush();
          const backBtn = findVnodes(mounted.render(), (vn) => vn.tag === 'button' && vn.attrs?.className?.includes('disc-back'))[0];
          backBtn.attrs.onclick();
          tree = mounted.render();
          const rowPending0 = rowFor(tree, 'app-a');
          expect(vnodeText(rowPending0.children[5])).toContain('Adding');
          expect(vnodeText(rowPending0.children[2])).toBe('Nobody sharing now');

          // Successful refresh with SAME URI and new count 1 -> keeps "Adding…" AND shows 1 (not old 0).
          host.state.heard = [card('app-a', 'Alpha', ANA, { version_id: 'v1', seq: 1, peopleSharing: 1 })];
          triggerFocus();
          await flush();
          tree = mounted.render();
          const rowPending1 = rowFor(tree, 'app-a');
          expect(vnodeText(rowPending1.children[5])).toContain('Adding');
          expect(vnodeText(rowPending1.children[2])).toBe('1');
          expect(vnodeText(rowPending1.children[2])).not.toContain('Nobody sharing now');

          // Refresh returns a DIFFERENT version/URI for the same dwapp_id -> keeps pending version & "Adding…", clears count to unknown.
          host.state.heard = [card('app-a', 'Alpha v2', ANA, { version_id: 'v2', seq: 2, peopleSharing: 3 })];
          triggerFocus();
          await flush();
          tree = mounted.render();
          const rowPendingMissingVer = rowFor(tree, 'app-a');
          expect(vnodeText(rowPendingMissingVer.children[0])).toContain('Alpha');
          expect(vnodeText(rowPendingMissingVer.children[0])).not.toContain('Alpha v2');
          expect(vnodeText(rowPendingMissingVer.children[5])).toContain('Adding');
          expect(vnodeText(rowPendingMissingVer.children[2])).toBe('');

          // Restore same URI count 2, then fail refresh -> keeps "Adding…", clears count to unknown.
          host.state.heard = [card('app-a', 'Alpha', ANA, { version_id: 'v1', seq: 1, peopleSharing: 2 })];
          triggerFocus();
          await flush();
          tree = mounted.render();
          expect(vnodeText(rowFor(tree, 'app-a').children[2])).toBe('2');

          host.state.heardFails = true;
          triggerFocus();
          await flush();
          tree = mounted.render();
          const rowPendingFailed = rowFor(tree, 'app-a');
          expect(vnodeText(rowPendingFailed.children[5])).toContain('Adding');
          expect(vnodeText(rowPendingFailed.children[2])).toBe('');

          // Recover with empty heard list (pending card withdrawn/missing) -> keeps "Adding…" and clears count to unknown.
          host.state.heardFails = false;
          host.state.heard = [card('app-a', 'Alpha', ANA, { version_id: 'v1', seq: 1, peopleSharing: 2 })];
          triggerFocus();
          await flush();
          expect(vnodeText(rowFor(mounted.render(), 'app-a').children[2])).toBe('2');

          host.state.heard = [];
          triggerFocus();
          await flush();
          tree = mounted.render();
          const rowPendingMissing = rowFor(tree, 'app-a');
          expect(vnodeText(rowPendingMissing.children[5])).toContain('Adding');
          expect(vnodeText(rowPendingMissing.children[2])).toBe('');

          resolveInstall({ ok: false });
          await flush();
        } finally {
          mounted.close();
        }
      });
    }
  });

  test('pictures view clears stale 0 on failed refresh and updates pending card count for the same URI', async () => {
    await withDomEnv('pictures', async (triggerFocus) => {
      let resolveInstall!: (v: unknown) => void;
      const installPromise = new Promise((resolve) => { resolveInstall = resolve; });
      const v1 = card('app-p', 'Picture app', ANA, { version_id: 'p-v1', seq: 1, peopleSharing: 0 });
      const host = makeHost({ heard: [v1], installReply: () => installPromise });
      const effects = createEffects();
      const mounted = mountDiscover({
        send: host.send,
        enabled: true,
        effects,
        initialSeed: 1,
        route: '',
        onRoute: () => {},
        notifications: { list: () => [], unseen: () => 0, subscribe: () => () => {}, markAllSeen: () => {} },
      });
      try {
        await flush();
        let tree = mounted.render();
        const tileFor = (root: unknown, key: string) =>
          findVnodes(root, (vn) => vn.tag === 'article' && vn.attrs?.['data-key'] === key)[0];

        expect(vnodeText(tileFor(tree, 'app-p'))).toContain('Nobody sharing now');

        // Fail refresh -> tile keeps description but drops stale "Nobody sharing now".
        host.state.heardFails = true;
        triggerFocus();
        await flush();
        tree = mounted.render();
        const tileFail = tileFor(tree, 'app-p');
        expect(vnodeText(tileFail)).toContain('Picture app description');
        expect(vnodeText(tileFail)).not.toContain('Nobody sharing now');

        // Restore 0, start pending install, then refresh with same URI count 1.
        host.state.heardFails = false;
        triggerFocus();
        await flush();
        const openBtn = findVnodes(tileFor(mounted.render(), 'app-p'), (vn) => vn.tag === 'button' && vnodeText(vn) === 'Picture app')[0];
        openBtn.attrs.onclick();
        const tryAddBtn = findVnodes(mounted.render(), (vn) => vn.tag === 'button' && vnodeText(vn) === 'Try to add it')[0];
        tryAddBtn.attrs.onclick();
        await flush();
        const backBtn = findVnodes(mounted.render(), (vn) => vn.tag === 'button' && vn.attrs?.className?.includes('disc-back'))[0];
        backBtn.attrs.onclick();
        tree = mounted.render();
        expect(vnodeText(tileFor(tree, 'app-p'))).toContain('Adding');
        expect(vnodeText(tileFor(tree, 'app-p'))).toContain('Nobody sharing now');

        host.state.heard = [card('app-p', 'Picture app', ANA, { version_id: 'p-v1', seq: 1, peopleSharing: 1 })];
        triggerFocus();
        await flush();
        tree = mounted.render();
        const tileUpdated = tileFor(tree, 'app-p');
        expect(vnodeText(tileUpdated)).toContain('Adding');
        expect(vnodeText(tileUpdated)).toContain('1 person sharing');
        expect(vnodeText(tileUpdated)).not.toContain('Nobody sharing now');

        resolveInstall({ ok: false });
        await flush();
      } finally {
        mounted.close();
      }
    }, '');
  });
});
