import { describe, expect, test } from 'bun:test';
import m from '../../extension/vendor/mithril/mithril.js';
import { encodeDidKey } from '../../extension/shared/address/did.js';
import { createEffects } from '../../extension/home/discover-model.js';
import { DiscoverSection } from '../../extension/home/discover-section.js';
import { LibrarySection } from '../../extension/home/library-section.js';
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
  running: boolean;
  heardReply?: () => Promise<unknown>;
  installReply?: () => Promise<unknown>;
  checkSharing?: (msg: { uri?: string; publisher?: string }) => Promise<unknown> | unknown;
}

const makeHost = (initial: Partial<HostState> = {}) => {
  const state: HostState = { heard: [], heardFails: false, running: true, ...initial };
  const checkCalls: Array<{ uri?: string; publisher?: string }> = [];
  const send = async (message: { type: string; [key: string]: unknown }) => {
    if (message.type === 'bootstrap/ready') {
      return { ok: true, featureLeases: { leases: { dweb: { status: state.running ? 'active' : 'idle' } } } };
    }
    if (message.type === 'dweb/distributed/info') {
      return { ok: true, running: state.running, linkedCount: state.running ? 2 : 0, did: state.running ? SELF : null };
    }
    if (message.type === 'dweb/base/heard') {
      if (state.heardReply) return state.heardReply();
      return state.heardFails ? { ok: false, error: 'heard failed' } : { ok: true, apps: state.heard };
    }
    if (message.type === 'dweb/base/check-sharing') {
      const req = {
        uri: typeof message.uri === 'string' ? message.uri : undefined,
        publisher: typeof message.publisher === 'string' ? message.publisher : undefined,
      };
      checkCalls.push(req);
      if (state.checkSharing) return state.checkSharing(req);
      return { ok: true, count: null };
    }
    if (message.type === 'apps/list') return { ok: true, apps: [] };
    if (message.type === 'contacts/list') return { ok: true, contacts: [{ did: ANA, name: 'Ana', saved: true }] };
    if (message.type === 'dweb/blocked-peers') return { ok: true, blocked: [] };
    if (message.type === 'dweb/base/install' && state.installReply) return state.installReply();
    throw new Error(`unexpected ${message.type}`);
  };
  return { state, send, checkCalls };
};

const flush = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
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

const hasSpinner = (node: unknown): boolean =>
  findVnodes(node, (vn) => typeof vn.attrs?.className === 'string' && vn.attrs.className.includes('peerd-spinner')).length > 0;

const withDomEnv = async <T>(
  layout: 'list' | 'pictures',
  run: (triggerFocus: () => void, visibility: (hidden: boolean) => void) => Promise<T>,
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
    return await run(triggerFocus, hidden => {
      (document as any).hidden = hidden;
      for (const fn of docListeners.get('visibilitychange') ?? []) fn();
    });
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

for (const section of ['Discover', 'Library']) {
  test(`${section} reads counts on open, every 30 seconds while visible and on return`, async () => {
    await withDomEnv('list', async (_focus, visibility) => {
      const intervals: [number, () => void][] = [];
      const original = globalThis.setInterval;
      (globalThis as any).setInterval = (fn: () => void, ms: number) => -intervals.push([ms, fn]);
      const host = makeHost();
      let reads = 0;
      let lists = 0;

      const send = async (msg: any) => {
        if (msg.type === 'dweb/base/updates' || msg.type === 'dweb/base/heard') reads++;
        if (msg.type === 'apps/list') lists++;
        if (msg.type === 'dweb/base/updates') return { ok: true, updates: {} };
        return host.send(msg);
      };
      const vnode = { state: {}, attrs: { dweb: true, send } } as any;
      const discover = section === 'Discover' ? mountDiscover({ send, enabled: true, effects: createEffects() }) : null;
      try {
        if (!discover) { LibrarySection.oninit(vnode); LibrarySection.oncreate(vnode); }
        await flush();
        expect(reads).toBe(1);
        for (let second = 1; second <= 90; second++) {
          if (second === 75) visibility(true);
          for (const [ms, tick] of intervals) if (second * 1000 % ms === 0) tick();
          await flush();
          expect(reads).toBe(second < 30 ? 1 : second < 60 ? 2 : 3);
        }
        expect(lists).toBeGreaterThan(1);
        visibility(false);
        await flush();
        expect(reads).toBe(4);
      } finally {
        globalThis.setInterval = original;
        if (discover) discover.close();
        else LibrarySection.onremove(vnode);
      }
    }, '');
  });
}

describe('Round 32: Discover sharing states (never blank, zero only after fresh single-release check)', () => {
  test('batch zero or null marks Checking with spinner and runs single-release check before showing zero, count, or Could not check', async () => {
    await withDomEnv('list', async (triggerFocus) => {
      const gates = new Map<string, { resolve: (v: unknown) => void }>();
      const appZero = card('app-z', 'Zero candidate', ANA, { peopleSharing: 0 });
      const appNull = card('app-n', 'Uncertain app', BOB, { peopleSharing: null });
      const appPos = card('app-p', 'Positive app', ANA, { peopleSharing: 2 });
      const host = makeHost({
        heard: [appZero, appNull, appPos],
        checkSharing: ({ uri }) => new Promise((resolve) => {
          gates.set(uri ?? '', { resolve });
        }),
      });
      const mounted = mountDiscover({
        send: host.send,
        enabled: true,
        effects: createEffects(),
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

        // Batch 0 and batch null MUST NOT show "Nobody sharing now" or blank; both start as "Checking" with a spinner.
        const rowZ0 = rowFor(tree, 'app-z');
        expect(vnodeText(rowZ0.children[2])).toBe('Checking');
        expect(hasSpinner(rowZ0.children[2])).toBe(true);
        const rowN0 = rowFor(tree, 'app-n');
        expect(vnodeText(rowN0.children[2])).toBe('Checking');
        expect(hasSpinner(rowN0.children[2])).toBe(true);
        // Positive batch count renders immediately with no spinner and no single-release RPC.
        const rowP0 = rowFor(tree, 'app-p');
        expect(vnodeText(rowP0.children[2])).toBe('2');
        expect(hasSpinner(rowP0.children[2])).toBe(false);
        expect(host.checkCalls.map((c) => c.uri).sort()).toEqual([appNull.uri!, appZero.uri!].sort());

        // Details page while checking also shows "Checking · 4 KB" with spinner and keeps "Add to Library".
        const openZeroBtn = findVnodes(rowZ0, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Zero candidate')[0];
        openZeroBtn.attrs.onclick();
        let detailTree = mounted.render();
        const statsNode0 = findVnodes(detailTree, (vn) => vn.attrs?.className?.includes('disc-stats'))[0];
        expect(vnodeText(statsNode0)).toBe('Checking · 4 KB');
        expect(hasSpinner(statsNode0)).toBe(true);
        expect(vnodeText(detailTree)).toContain('Add to Library');
        expect(vnodeText(detailTree)).not.toContain('Nobody sharing now');

        // Fresh single-release check completes with 0 -> NOW shows "Nobody sharing now" with NO spinner.
        gates.get(appZero.uri!)!.resolve({ ok: true, count: 0 });
        await flush();
        detailTree = mounted.render();
        const statsNodeZero = findVnodes(detailTree, (vn) => vn.attrs?.className?.includes('disc-stats'))[0];
        expect(vnodeText(statsNodeZero)).toBe('Nobody sharing now · 4 KB');
        expect(hasSpinner(statsNodeZero)).toBe(false);
        expect(vnodeText(detailTree)).toContain('Try to add it');

        // Back to List: app-z shows "Nobody sharing now" (no spinner), app-n resolves to null -> "Could not check" (no spinner).
        const backBtn = findVnodes(detailTree, (vn) => vn.tag === 'button' && vn.attrs?.className?.includes('disc-back'))[0];
        backBtn.attrs.onclick();
        gates.get(appNull.uri!)!.resolve({ ok: true, count: null });
        await flush();
        tree = mounted.render();
        expect(vnodeText(rowFor(tree, 'app-z').children[2])).toBe('Nobody sharing now');
        expect(hasSpinner(rowFor(tree, 'app-z').children[2])).toBe(false);
        expect(vnodeText(rowFor(tree, 'app-n').children[2])).toBe('Could not check');
        expect(hasSpinner(rowFor(tree, 'app-n').children[2])).toBe(false);
        expect(vnodeText(tree)).not.toContain('Unavailable');

        // Normal refresh re-runs single-release checks for non-positive rows; app-n now resolves to 1.
        gates.clear();
        triggerFocus();
        await flush();
        tree = mounted.render();
        expect(vnodeText(rowFor(tree, 'app-n').children[2])).toBe('Checking');
        expect(hasSpinner(rowFor(tree, 'app-n').children[2])).toBe(true);
        gates.get(appNull.uri!)!.resolve({ ok: true, count: 1 });
        gates.get(appZero.uri!)!.resolve({ ok: true, count: 0 });
        await flush();
        tree = mounted.render();
        expect(vnodeText(rowFor(tree, 'app-n').children[2])).toBe('1');
        expect(hasSpinner(rowFor(tree, 'app-n').children[2])).toBe(false);
      } finally {
        mounted.close();
      }
    });
  });

  test('single-release checks are bounded in concurrency and de-duplicated across renders and overlapping refreshes', async () => {
    await withDomEnv('list', async (triggerFocus) => {
      const releases = Array.from({ length: 6 }, (_, i) =>
        card(`app-${i}`, `App ${i}`, ANA, { version_id: `v-${i}`, peopleSharing: null }));
      let inFlight = 0;
      let maxInFlight = 0;
      const pending: Array<{ uri: string; resolve: (v: unknown) => void }> = [];
      const host = makeHost({
        heard: releases,
        checkSharing: ({ uri }) => {
          inFlight += 1;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          return new Promise((resolve) => {
            pending.push({
              uri: uri ?? '',
              resolve: (v) => {
                inFlight -= 1;
                resolve(v);
              },
            });
          });
        },
      });
      const mounted = mountDiscover({
        send: host.send,
        enabled: true,
        effects: createEffects(),
        initialSeed: 1,
        route: '',
        onRoute: () => {},
        notifications: { list: () => [], unseen: () => 0, subscribe: () => () => {}, markAllSeen: () => {} },
      });
      try {
        await flush();
        // Extra renders must NOT duplicate checks.
        mounted.render();
        mounted.render();
        await flush();
        expect(maxInFlight).toBeGreaterThan(0);
        expect(maxInFlight).toBeLessThanOrEqual(3);
        expect(pending.length).toBe(maxInFlight);
        // Triggering an overlapping refresh while checks are in flight must not create duplicate concurrent calls for the same URI.
        const activeUris = pending.map((p) => p.uri);
        triggerFocus();
        await flush();
        expect(new Set(pending.map((p) => p.uri)).size).toBe(pending.length);
        expect(maxInFlight).toBeLessThanOrEqual(3);
        expect(activeUris.length).toBeLessThanOrEqual(3);

        // Drain all checks to completion (including any single re-check queued by triggerFocus).
        while (pending.length > 0) {
          const next = pending.shift()!;
          next.resolve({ ok: true, count: 0 });
          await flush();
        }
        expect(maxInFlight).toBeLessThanOrEqual(3);
        const tree = mounted.render();
        for (const rel of releases) {
          const row = findVnodes(tree, (vn) => vn.tag === 'tr' && vn.attrs?.['data-key'] === rel.dwapp_id)[0];
          expect(vnodeText(row.children[2])).toBe('Nobody sharing now');
        }
      } finally {
        mounted.close();
      }
    });
  });

  test('failed refresh clears stale 0 and family counts to Could not check while keeping descriptions, and good refresh restores 1', async () => {
    for (let run = 0; run < 3; run++) {
      await withDomEnv('list', async (triggerFocus) => {
        const zeroCard = card('app-a', 'Alpha', ANA, { peopleSharing: null });
        const leadCard = card('app-b', 'Beta', ANA, { peopleSharing: 2 });
        const childCard = card('app-b-v2', 'Beta fork', BOB, {
          peopleSharing: 5,
          basedOn: { publisher: ANA, dwappId: 'app-b', versionId: 'app-b-v1' },
          changes: 'Faster sync',
        });
        const host = makeHost({
          heard: [zeroCard, leadCard, childCard],
          checkSharing: ({ uri }) => ({ ok: true, count: uri === zeroCard.uri ? 0 : null }),
        });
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

          // After fresh single-release check returns 0, row shows "Nobody sharing now"; family lead shows "2" and "5 in another version".
          const rowA0 = rowFor(tree, 'app-a');
          expect(vnodeText(rowA0.children[2])).toBe('Nobody sharing now');
          const rowB0 = rowFor(tree, 'app-b');
          expect(vnodeText(rowB0.children[2])).toContain('2');
          expect(vnodeText(rowB0.children[2])).toContain('5 in another version');

          // Next heard read fails: clear stale counts to "Could not check" (never blank, never stale 0 or busiest), keep descriptions.
          host.state.heardFails = true;
          triggerFocus();
          await flush();
          tree = mounted.render();
          const rowAFail = rowFor(tree, 'app-a');
          expect(vnodeText(rowAFail.children[0])).toContain('Alpha description');
          expect(vnodeText(rowAFail.children[2])).toBe('Could not check');
          expect(hasSpinner(rowAFail.children[2])).toBe(false);
          expect(vnodeText(tree)).not.toContain('Nobody sharing now');
          const rowBFail = rowFor(tree, 'app-b');
          expect(vnodeText(rowBFail.children[0])).toContain('Beta description');
          expect(vnodeText(rowBFail.children[2])).toBe('Could not check');
          expect(vnodeText(rowBFail.children[2])).not.toContain('another version');

          // Open app-b details while failed: stats and Compare versions show "Could not check", never stale counts, blank, or "Unavailable".
          const openBtn = findVnodes(rowBFail, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Beta')[0];
          openBtn.attrs.onclick();
          const appTree = mounted.render();
          const statsNode = findVnodes(appTree, (vn) => vn.attrs?.className?.includes('disc-stats'))[0];
          expect(vnodeText(statsNode)).toBe('Could not check · 4 KB');
          const compareNodes = findVnodes(appTree, (vn) => vn.attrs?.className?.includes('disc-compare'));
          expect(compareNodes.length).toBe(1);
          const compareText = vnodeText(compareNodes[0]);
          expect(compareText).toContain('Could not check');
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

  test('pending install keeps Adding state and pending version, uses new count for same URI, and shows fresh state on missing version or failure', async () => {
    for (let run = 0; run < 3; run++) {
      await withDomEnv('list', async (triggerFocus) => {
        let resolveInstall!: (v: unknown) => void;
        const installPromise = new Promise((resolve) => { resolveInstall = resolve; });
        const v1 = card('app-a', 'Alpha', ANA, { version_id: 'v1', seq: 1, peopleSharing: null });
        let v1CheckCount: number | null = 0;
        const host = makeHost({
          heard: [v1],
          installReply: () => installPromise,
          checkSharing: ({ uri }) => ({ ok: true, count: uri === v1.uri ? v1CheckCount : null }),
        });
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

          // Start install while count is verified 0 (via app page "Try to add it", then back to List) -> enters pending "Adding…".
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

          // Refresh returns a DIFFERENT version/URI for the same dwapp_id -> keeps pending version & "Adding…", re-checks v1 -> Could not check when uncertain.
          v1CheckCount = null;
          host.state.heard = [card('app-a', 'Alpha v2', ANA, { version_id: 'v2', seq: 2, peopleSharing: 3 })];
          triggerFocus();
          await flush();
          tree = mounted.render();
          const rowPendingMissingVer = rowFor(tree, 'app-a');
          expect(vnodeText(rowPendingMissingVer.children[0])).toContain('Alpha');
          expect(vnodeText(rowPendingMissingVer.children[0])).not.toContain('Alpha v2');
          expect(vnodeText(rowPendingMissingVer.children[5])).toContain('Adding');
          expect(vnodeText(rowPendingMissingVer.children[2])).toBe('Could not check');

          // Restore same URI count 2, then fail refresh -> keeps "Adding…", shows "Could not check" (never blank).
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
          expect(vnodeText(rowPendingFailed.children[2])).toBe('Could not check');

          // Recover with empty heard list (pending card withdrawn/missing) -> keeps "Adding…", never blank.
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
          expect(vnodeText(rowPendingMissing.children[2])).toBe('Could not check');

          resolveInstall({ ok: false });
          await flush();
        } finally {
          mounted.close();
        }
      });
    }
  });

  test('pictures view (plain shell) shows Could not check on failed refresh and updates pending card count for the same URI', async () => {
    await withDomEnv('pictures', async (triggerFocus) => {
      let resolveInstall!: (v: unknown) => void;
      const installPromise = new Promise((resolve) => { resolveInstall = resolve; });
      const v1 = card('app-p', 'Picture app', ANA, { version_id: 'p-v1', seq: 1, peopleSharing: null });
      const host = makeHost({
        heard: [v1],
        installReply: () => installPromise,
        checkSharing: ({ uri }) => ({ ok: true, count: uri === v1.uri ? 0 : null }),
      });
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

        // Fail refresh -> tile keeps description, drops stale "Nobody sharing now", and shows "Could not check".
        host.state.heardFails = true;
        triggerFocus();
        await flush();
        tree = mounted.render();
        const tileFail = tileFor(tree, 'app-p');
        expect(vnodeText(tileFail)).toContain('Picture app description');
        expect(vnodeText(tileFail)).toContain('Could not check');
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

  test('Round 32b finding 2: refresh and new announcements immediately invalidate previous Nobody sharing now to Checking while batch runs', async () => {
    for (let run = 0; run < 3; run += 1) {
      await withDomEnv('list', async (triggerFocus) => {
        const app1 = card('app-1', 'First', ANA, { peopleSharing: null });
        const app2 = card('app-2', 'Second', BOB, { peopleSharing: 1 });
        let releaseHeard: (() => void) | null = null;
        const releaseCurrentHeard = () => {
          const fn = releaseHeard;
          releaseHeard = null;
          fn?.();
        };
        let holdHeard = false;
        let notifList: Array<{ id: string; ts: number; kind: string; title: string; body: string; link: string; seen: boolean }> = [];
        const notifSubs = new Set<() => void>();
        const host = makeHost({
          heard: [app1, app2],
          heardReply: async () => {
            if (holdHeard) {
              await new Promise<void>((resolve) => { releaseHeard = resolve; });
            }
            return { ok: true, apps: host.state.heard };
          },
          checkSharing: ({ uri }) => ({ ok: true, count: uri === app1.uri ? 0 : null }),
        });
        const mounted = mountDiscover({
          send: host.send,
          enabled: true,
          effects: createEffects(),
          initialSeed: 1,
          route: '',
          onRoute: () => {},
          notifications: {
            list: () => notifList,
            unseen: () => notifList.filter((i) => !i.seen).length,
            subscribe: (cb: () => void) => { notifSubs.add(cb); return () => notifSubs.delete(cb); },
            markAllSeen: () => {},
          },
        });
        try {
          await flush();
          const rowFor = (root: unknown, key: string) =>
            findVnodes(root, (vn) => vn.tag === 'tr' && vn.attrs?.['data-key'] === key)[0];

          // Start with a confirmed zero for app-1.
          expect(vnodeText(rowFor(mounted.render(), 'app-1').children[2])).toBe('Nobody sharing now');

          // Hold the next batch read and start a refresh while app-1 is reshared on the network.
          holdHeard = true;
          host.state.heard = [card('app-1', 'First', ANA, { peopleSharing: 1 }), app2];
          triggerFocus();
          await flush();

          // Immediately while batch read is still held, List MUST show Checking, never stale Nobody sharing now.
          const rowWhileHeld = rowFor(mounted.render(), 'app-1');
          expect(vnodeText(rowWhileHeld.children[2])).toBe('Checking');
          expect(vnodeText(mounted.render())).not.toContain('Nobody sharing now');

          // Release the held batch read -> resolves to 1.
          holdHeard = false;
          releaseCurrentHeard();
          await flush();
          expect(vnodeText(rowFor(mounted.render(), 'app-1').children[2])).toBe('1');

          // Confirm zero again, then emit a new announcement -> immediately invalidates zero to Checking.
          host.state.heard = [card('app-1', 'First', ANA, { peopleSharing: null }), app2];
          triggerFocus();
          await flush();
          expect(vnodeText(rowFor(mounted.render(), 'app-1').children[2])).toBe('Nobody sharing now');

          holdHeard = true;
          notifList = [{
            id: `notif-${run}`, ts: Date.now(), kind: 'app', title: 'New app', body: 'First', link: '', seen: false,
          }];
          for (const cb of notifSubs) cb();
          expect(vnodeText(rowFor(mounted.render(), 'app-1').children[2])).toBe('Checking');
          holdHeard = false;
          releaseCurrentHeard();
          await flush();
        } finally {
          mounted.close();
        }
      });
    }
  });

  test('Round 32b finding 3: a check slower than the poll is not discarded and next poll retries', async () => {
    await withDomEnv('list', async (triggerFocus) => {
      const appSlow = card('app-slow', 'Slow app', ANA, { peopleSharing: null });
      const gates: Array<{ resolve: (v: unknown) => void }> = [];
      const host = makeHost({
        heard: [appSlow],
        checkSharing: () => new Promise((resolve) => { gates.push({ resolve }); }),
      });
      const mounted = mountDiscover({
        send: host.send,
        enabled: true,
        effects: createEffects(),
        initialSeed: 1,
        route: '',
        onRoute: () => {},
        notifications: { list: () => [], unseen: () => 0, subscribe: () => () => {}, markAllSeen: () => {} },
      });
      try {
        await flush();
        const rowFor = (root: unknown, key: string) =>
          findVnodes(root, (vn) => vn.tag === 'tr' && vn.attrs?.['data-key'] === key)[0];

        expect(gates.length).toBe(1);
        expect(vnodeText(rowFor(mounted.render(), 'app-slow').children[2])).toBe('Checking');

        // A poll fires while check #1 is still in flight.
        triggerFocus();
        await flush();
        expect(gates.length).toBe(1);

        // Check #1 finishes after the poll with an error -> MUST show Could not check (not discarded, no immediate retry).
        gates[0]!.resolve({ ok: false, error: 'timeout' });
        await flush();
        const rowAfterFail = rowFor(mounted.render(), 'app-slow');
        expect(vnodeText(rowAfterFail.children[2])).toBe('Could not check');
        expect(hasSpinner(rowAfterFail.children[2])).toBe(false);
        expect(gates.length).toBe(1);

        // Next poll retries -> starts check #2 and shows its positive result when it lands even if another poll runs mid-flight.
        triggerFocus();
        await flush();
        expect(gates.length).toBe(2);
        expect(vnodeText(rowFor(mounted.render(), 'app-slow').children[2])).toBe('Checking');
        triggerFocus();
        await flush();
        expect(gates.length).toBe(2);
        gates[1]!.resolve({ ok: true, count: 2 });
        await flush();
        expect(vnodeText(rowFor(mounted.render(), 'app-slow').children[2])).toBe('2');
        expect(gates.length).toBe(2);
      } finally {
        mounted.close();
      }
    });
  });

  test('Round 32b finding 4: when a live card disappears while details are open, re-check that URI instead of keeping old count', async () => {
    await withDomEnv('list', async (triggerFocus) => {
      const appLive = card('app-live', 'Live app', ANA, { peopleSharing: 2 });
      const gates: Array<{ resolve: (v: unknown) => void }> = [];
      const host = makeHost({
        heard: [appLive],
        checkSharing: () => new Promise((resolve) => { gates.push({ resolve }); }),
      });
      const mounted = mountDiscover({
        send: host.send,
        enabled: true,
        effects: createEffects(),
        initialSeed: 1,
        route: '',
        onRoute: () => {},
        notifications: { list: () => [], unseen: () => 0, subscribe: () => () => {}, markAllSeen: () => {} },
      });
      try {
        await flush();
        const rowFor = (root: unknown, key: string) =>
          findVnodes(root, (vn) => vn.tag === 'tr' && vn.attrs?.['data-key'] === key)[0];

        // Open details while 2 people are sharing.
        const openBtn = findVnodes(rowFor(mounted.render(), 'app-live'), (vn) => vn.tag === 'button' && vnodeText(vn) === 'Live app')[0];
        openBtn.attrs.onclick();
        let detailTree = mounted.render();
        const statsOf = (root: unknown) => findVnodes(root, (vn) => vn.attrs?.className?.includes('disc-stats'))[0];
        expect(vnodeText(statsOf(detailTree))).toBe('2 people sharing · 4 KB');
        expect(host.checkCalls.length).toBe(0);

        // Remove the card from the next three successful batches.
        host.state.heard = [];
        triggerFocus();
        await flush();
        detailTree = mounted.render();
        // Details MUST NOT keep showing 2 people sharing; it must trigger a fresh single-release check.
        expect(vnodeText(statsOf(detailTree))).toBe('Checking · 4 KB');
        expect(hasSpinner(statsOf(detailTree))).toBe(true);
        expect(host.checkCalls.map((c) => c.uri)).toEqual([appLive.uri!]);

        gates[0]!.resolve({ ok: true, count: 0 });
        await flush();
        detailTree = mounted.render();
        expect(vnodeText(statsOf(detailTree))).toBe('Nobody sharing now · 4 KB');

        // Next two empty batches continue to re-check rather than resurrecting saved 2.
        triggerFocus();
        await flush();
        gates[1]!.resolve({ ok: true, count: 0 });
        await flush();
        triggerFocus();
        await flush();
        gates[2]!.resolve({ ok: true, count: 0 });
        await flush();
        expect(vnodeText(statsOf(mounted.render()))).toBe('Nobody sharing now · 4 KB');
        expect(host.checkCalls.length).toBe(3);
      } finally {
        mounted.close();
      }
    });
  });

  test('Round 32b finding 5: failed batch or positive count never drops a running check record or launches two concurrent checks for one URI', async () => {
    await withDomEnv('list', async (triggerFocus) => {
      const appOne = card('app-one', 'One app', ANA, { peopleSharing: null });
      let activeForUri = 0;
      let maxActiveForUri = 0;
      const pending: Array<{ resolve: (v: unknown) => void }> = [];
      const host = makeHost({
        heard: [appOne],
        checkSharing: () => {
          activeForUri += 1;
          if (activeForUri > maxActiveForUri) maxActiveForUri = activeForUri;
          return new Promise((resolve) => {
            pending.push({
              resolve: (v) => {
                activeForUri -= 1;
                resolve(v);
              },
            });
          });
        },
      });
      const mounted = mountDiscover({
        send: host.send,
        enabled: true,
        effects: createEffects(),
        initialSeed: 1,
        route: '',
        onRoute: () => {},
        notifications: { list: () => [], unseen: () => 0, subscribe: () => () => {}, markAllSeen: () => {} },
      });
      try {
        await flush();
        expect(activeForUri).toBe(1);

        // 1) Hold check #1, fail a refresh, then return an uncertain count -> MUST NOT launch a second concurrent check.
        host.state.heardFails = true;
        triggerFocus();
        await flush();
        host.state.heardFails = false;
        host.state.heard = [card('app-one', 'One app', ANA, { peopleSharing: null })];
        triggerFocus();
        await flush();
        expect(activeForUri).toBe(1);
        expect(maxActiveForUri).toBe(1);
        expect(pending.length).toBe(1);

        // 2) While check #1 is STILL held, return a positive batch (2) then an uncertain batch (null) -> STILL only 1 concurrent check.
        host.state.heard = [card('app-one', 'One app', ANA, { peopleSharing: 2 })];
        triggerFocus();
        await flush();
        const rowFor = (root: unknown, key: string) =>
          findVnodes(root, (vn) => vn.tag === 'tr' && vn.attrs?.['data-key'] === key)[0];
        expect(vnodeText(rowFor(mounted.render(), 'app-one').children[2])).toBe('2');

        host.state.heard = [card('app-one', 'One app', ANA, { peopleSharing: null })];
        triggerFocus();
        await flush();
        expect(activeForUri).toBe(1);
        expect(maxActiveForUri).toBe(1);
        expect(pending.length).toBe(1);

        pending.shift()!.resolve({ ok: true, count: 1 });
        await flush();
        expect(activeForUri).toBe(0);
      } finally {
        mounted.close();
      }
    });
  });

  test('Round 32b finding 7: queued rows show Checking without spinner and only active checks animate', async () => {
    await withDomEnv('list', async () => {
      const releases = Array.from({ length: 6 }, (_, i) =>
        card(`q-${i}`, `Queued ${i}`, ANA, { version_id: `qv-${i}`, peopleSharing: null }));
      const pending = new Map<string, (v: unknown) => void>();
      const host = makeHost({
        heard: releases,
        checkSharing: ({ uri }) => new Promise((resolve) => {
          pending.set(uri ?? '', resolve);
        }),
      });
      const mounted = mountDiscover({
        send: host.send,
        enabled: true,
        effects: createEffects(),
        initialSeed: 1,
        route: '',
        onRoute: () => {},
        notifications: { list: () => [], unseen: () => 0, subscribe: () => () => {}, markAllSeen: () => {} },
      });
      try {
        await flush();
        const rowFor = (root: unknown, key: string) =>
          findVnodes(root, (vn) => vn.tag === 'tr' && vn.attrs?.['data-key'] === key)[0];

        let tree = mounted.render();
        let activeSpinners = 0;
        let queuedWithoutSpinner = 0;
        for (const rel of releases) {
          const cell = rowFor(tree, rel.dwapp_id!).children[2];
          expect(vnodeText(cell)).toBe('Checking');
          const isRunning = pending.has(rel.uri!);
          expect(hasSpinner(cell)).toBe(isRunning);
          if (isRunning) activeSpinners += 1;
          else queuedWithoutSpinner += 1;
        }
        expect(activeSpinners).toBe(3);
        expect(queuedWithoutSpinner).toBe(3);

        // Complete one active check -> one queued row starts and gains the spinner.
        const firstUri = [...pending.keys()][0]!;
        const resolveFirst = pending.get(firstUri)!;
        pending.delete(firstUri);
        resolveFirst({ ok: true, count: 1 });
        await flush();

        tree = mounted.render();
        let spinnersAfter = 0;
        let checkingNoSpinnerAfter = 0;
        for (const rel of releases) {
          const cell = rowFor(tree, rel.dwapp_id!).children[2];
          if (rel.uri === firstUri) {
            expect(vnodeText(cell)).toBe('1');
            expect(hasSpinner(cell)).toBe(false);
          } else {
            expect(vnodeText(cell)).toBe('Checking');
            const isRunning = pending.has(rel.uri!);
            expect(hasSpinner(cell)).toBe(isRunning);
            if (isRunning) spinnersAfter += 1;
            else checkingNoSpinnerAfter += 1;
          }
        }
        expect(spinnersAfter).toBe(3);
        expect(checkingNoSpinnerAfter).toBe(2);

        // Clean up remaining promises.
        for (const resolve of [...pending.values()]) resolve({ ok: true, count: 0 });
        await flush();
      } finally {
        mounted.close();
      }
    });
  });
});
