import { describe, expect, test } from 'bun:test';
import m from '../../extension/vendor/mithril/mithril.js';
import { encodeDidKey } from '../../extension/shared/address/did.js';
import { createEffects, shortKey } from '../../extension/home/discover-model.js';
import { DiscoverSection } from '../../extension/home/discover-section.js';
import type { HeardApp } from '../../extension/home/discover-versions.js';

const didOf = (n: number) => encodeDidKey(new Uint8Array(32).fill(n));
const ANA = didOf(1);
const BOB = didOf(2);
const SELF = didOf(9);

const card = (id: string, name: string, publisher: string, extra: Partial<HeardApp> = {}): HeardApp => {
  const version = extra.version_id ?? `${id}-v1`.padEnd(64, '0');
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
    peopleSharing: 1,
    ...extra,
  };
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

const withDomEnv = async <T>(
  run: (triggerFocus: () => void) => Promise<T>,
  shell: 'browser' | '' = 'browser',
): Promise<T> => {
  const prevDocument = (globalThis as any).document;
  const prevWindow = (globalThis as any).window;
  const prevLocalStorage = (globalThis as any).localStorage;
  const prevSessionStorage = (globalThis as any).sessionStorage;
  const prevCSS = (globalThis as any).CSS;
  const prevRedraw = m.redraw;

  const storage = new Map<string, string>([['peerd.discover.layout', 'list']]);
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
    dispatchEvent: () => true,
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
  const render = (nextAttrs?: Record<string, unknown>) => {
    if (nextAttrs) vnode.attrs = { ...vnode.attrs, ...nextAttrs };
    return component.view(vnode);
  };
  render();
  component.oncreate({ dom: null });
  return {
    render,
    close: () => component.onremove(),
  };
};

describe('B07-B11: Discover offline origin, removal sync, missing alert, locked rename, sustained outage', () => {
  test('B07: saved version keeps version credit and change note offline, and unknown origin uses neutral credit', async () => {
    await withDomEnv(async () => {
      const versionHash = 'a'.repeat(64);
      const unknownHash = 'b'.repeat(64);
      const localApps = [
        {
          id: 'app-fork',
          name: 'Timer Plus',
          source: 'dweb',
          dweb: {
            dwapp_id: 'dw-fork',
            publisher: BOB,
            version_id: versionHash,
            uri: `peerd://${BOB}/${versionHash}`,
            based_on: { publisher: ANA, dwapp_id: 'dw-orig', version_id: 'c'.repeat(64) },
            changes: 'Adds keyboard shortcuts',
          },
        },
        {
          id: 'app-unknown',
          name: 'Link Only',
          source: 'dweb',
          dweb: {
            dwapp_id: 'dw-unknown',
            publisher: BOB,
            version_id: unknownHash,
            uri: `peerd://${BOB}/${unknownHash}`,
          },
        },
      ];
      const send = async (msg: { type: string }) => {
        if (msg.type === 'apps/list') return { ok: true, apps: localApps };
        if (msg.type === 'contacts/list') return { ok: true, contacts: [{ did: BOB, name: 'Bob', saved: true }] };
        if (msg.type === 'dweb/blocked-peers') return { ok: true, blocked: [] };
        if (msg.type === 'dweb/app-local-changes') return { ok: true, changed: false };
        return { ok: true };
      };
      const mountedFork = mountDiscover({
        send, enabled: false, effects: createEffects(), initialSeed: 1,
        route: 'app/dw-fork', onRoute: () => {},
        notifications: { list: () => [], unseen: () => 0, subscribe: () => () => {}, markAllSeen: () => {} },
      });
      try {
        await flush();
        const tree = mountedFork.render();
        const text = vnodeText(tree);
        expect(text).toContain('Bob’s version');
        expect(text).not.toContain('Original by Bob');
        expect(text).toContain('What is different');
        expect(text).toContain('Adds keyboard shortcuts');
      } finally {
        mountedFork.close();
      }

      const mountedUnknown = mountDiscover({
        send, enabled: false, effects: createEffects(), initialSeed: 1,
        route: 'app/dw-unknown', onRoute: () => {},
        notifications: { list: () => [], unseen: () => 0, subscribe: () => () => {}, markAllSeen: () => {} },
      });
      try {
        await flush();
        const tree = mountedUnknown.render();
        const text = vnodeText(tree);
        expect(text).toContain('By Bob');
        expect(text).not.toContain('Original by Bob');
      } finally {
        mountedUnknown.close();
      }
    });
  });

  test('B08: Discover retires Open when a newer complete Library read excludes the removed app, while keeping pending installs', async () => {
    await withDomEnv(async (triggerFocus) => {
      const alpha = card('dw-alpha', 'Alpha', ANA);
      const beta = card('dw-beta', 'Beta', BOB);
      let libraryApps: any[] = [];
      let resolveBeta!: (v: unknown) => void;
      const betaInstall = new Promise((r) => { resolveBeta = r; });
      const send = async (msg: any) => {
        if (msg.type === 'bootstrap/ready') return { ok: true, featureLeases: { leases: { dweb: { status: 'active' } } } };
        if (msg.type === 'dweb/distributed/info') return { ok: true, running: true, linkedCount: 2, did: SELF };
        if (msg.type === 'dweb/base/heard') return { ok: true, apps: [alpha, beta] };
        if (msg.type === 'apps/list') return { ok: true, apps: libraryApps };
        if (msg.type === 'contacts/list') return { ok: true, contacts: [] };
        if (msg.type === 'dweb/blocked-peers') return { ok: true, blocked: [] };
        if (msg.type === 'dweb/base/install' && msg.dwappId === 'dw-alpha') {
          const rec = { id: 'app-alpha-1', name: 'Alpha', source: 'dweb', dweb: { dwapp_id: 'dw-alpha', uri: alpha.uri, version_id: alpha.version_id, seq: 1 } };
          libraryApps = [rec];
          return { ok: true, app: rec };
        }
        if (msg.type === 'dweb/base/install' && msg.dwappId === 'dw-beta') return betaInstall;
        return { ok: true };
      };
      const mounted = mountDiscover({
        send, enabled: true, effects: createEffects(), initialSeed: 1,
        route: '', onRoute: () => {},
        notifications: { list: () => [], unseen: () => 0, subscribe: () => () => {}, markAllSeen: () => {} },
      });
      try {
        await flush();
        // Open Alpha and install it.
        let tree = mounted.render();
        const alphaBtn = findVnodes(tree, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Alpha')[0];
        alphaBtn.attrs.onclick();
        tree = mounted.render();
        const addAlpha = findVnodes(tree, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Add to Library')[0];
        addAlpha.attrs.onclick();
        await flush();
        tree = mounted.render();
        expect(findVnodes(tree, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Open').length).toBeGreaterThan(0);

        // Back to list, open Beta and start a pending install.
        const backBtn = findVnodes(tree, (vn) => vn.tag === 'button' && vn.attrs?.className?.includes('disc-back'))[0];
        backBtn.attrs.onclick();
        tree = mounted.render();
        const betaBtn = findVnodes(tree, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Beta')[0];
        betaBtn.attrs.onclick();
        const addBeta = findVnodes(mounted.render(), (vn) => vn.tag === 'button' && vnodeText(vn) === 'Add to Library')[0];
        addBeta.attrs.onclick();
        await flush();
        findVnodes(mounted.render(), (vn) => vn.tag === 'button' && vn.attrs?.className?.includes('disc-back'))[0].attrs.onclick();

        // Remove Alpha in another tab, then return to Discover without reloading.
        libraryApps = [];
        triggerFocus();
        await flush();
        tree = mounted.render();

        const alphaRow = findVnodes(tree, (vn) => vn.tag === 'tr' && vn.attrs?.['data-key'] === 'dw-alpha')[0];
        expect(vnodeText(alphaRow.children[5])).not.toContain('Open');
        expect(vnodeText(alphaRow.children[5])).toContain('See app');

        // Pending Beta install must still show Adding.
        const betaRow = findVnodes(tree, (vn) => vn.tag === 'tr' && vn.attrs?.['data-key'] === 'dw-beta')[0];
        expect(vnodeText(betaRow.children[5])).toContain('Adding');

        // Opening Alpha details must now offer Add to Library, not Open.
        findVnodes(alphaRow, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Alpha')[0].attrs.onclick();
        tree = mounted.render();
        expect(findVnodes(tree, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Add to Library').length).toBe(1);
        expect(findVnodes(tree, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Open').length).toBe(0);

        resolveBeta({ ok: false });
        await flush();
      } finally {
        mounted.close();
      }
    });
  });

  test('B09: clicking a notification for a withdrawn app explains it is no longer listed and offers Refresh', async () => {
    await withDomEnv(async () => {
      const kept = card('dw-kept', 'Kept App', ANA);
      let heardCalls = 0;
      const send = async (msg: any) => {
        if (msg.type === 'bootstrap/ready') return { ok: true, featureLeases: { leases: { dweb: { status: 'active' } } } };
        if (msg.type === 'dweb/distributed/info') return { ok: true, running: true, linkedCount: 2, did: SELF };
        if (msg.type === 'dweb/base/heard') { heardCalls++; return { ok: true, apps: [kept] }; }
        if (msg.type === 'apps/list') return { ok: true, apps: [] };
        if (msg.type === 'contacts/list') return { ok: true, contacts: [] };
        if (msg.type === 'dweb/blocked-peers') return { ok: true, blocked: [] };
        return { ok: true };
      };
      let unseen = 1;
      const notifications = {
        list: () => [{ id: 'n1', title: 'New app', body: 'Gone App', link: 'discover', key: 'dw-gone' }],
        unseen: () => unseen,
        subscribe: () => () => {},
        markAllSeen: () => { unseen = 0; },
      };
      const mounted = mountDiscover({
        send, enabled: true, effects: createEffects(), initialSeed: 1,
        route: '', onRoute: () => {}, notifications,
      });
      try {
        await flush();
        let tree = mounted.render();
        // Open notifications bell and click the withdrawn app alert.
        const bell = findVnodes(tree, (vn) => vn.tag === 'button' && vn.attrs?.['data-notifs'] !== undefined)[0];
        bell.attrs.onclick();
        tree = mounted.render();
        const itemBtn = findVnodes(tree, (vn) => vn.tag === 'button' && vnodeText(vn).includes('Gone App'))[0];
        itemBtn.attrs.onclick();
        // Trigger view cycle so answerKey runs and refreshes.
        mounted.render();
        await flush();
        tree = mounted.render();

        expect(vnodeText(tree)).toContain('no longer listed');
        expect(vnodeText(tree)).toContain('Kept App');
        const refreshBtn = findVnodes(tree, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Refresh')[0];
        expect(refreshBtn).toBeTruthy();
        const callsBefore = heardCalls;
        refreshBtn.attrs.onclick();
        await flush();
        expect(heardCalls).toBeGreaterThan(callsBefore);
      } finally {
        mounted.close();
      }
    });
  });

  test('B10: locked maker rename keeps typed name, offers unlock in place, and requires explicit Save after unlock', async () => {
    await withDomEnv(async () => {
      let locked = true;
      const unlockScopes: string[] = [];
      let setCalls = 0;
      const send = async (msg: any) => {
        if (msg.type === 'bootstrap/ready') return { ok: true, featureLeases: { leases: { dweb: { status: 'active' } } } };
        if (msg.type === 'dweb/distributed/info') return { ok: true, running: true, linkedCount: 2, did: SELF };
        if (msg.type === 'dweb/base/heard') return { ok: true, apps: [card('dw-1', 'Timer', BOB)] };
        if (msg.type === 'apps/list') return { ok: true, apps: [] };
        if (msg.type === 'contacts/list') return { ok: true, contacts: [] };
        if (msg.type === 'dweb/blocked-peers') return { ok: true, blocked: [] };
        if (msg.type === 'contacts/set') {
          setCalls++;
          if (locked) return { ok: false, error: 'vault-locked' };
          return { ok: true, contact: { did: msg.did, name: msg.name, saved: true } };
        }
        return { ok: true };
      };
      const mounted = mountDiscover({
        send, enabled: true, effects: createEffects(), initialSeed: 1,
        route: `maker/${encodeURIComponent(BOB)}`, onRoute: () => {},
        vaultLocked: true,
        onRequireUnlock: (scope: string) => { unlockScopes.push(scope); },
        notifications: { list: () => [], unseen: () => 0, subscribe: () => () => {}, markAllSeen: () => {} },
      });
      try {
        await flush();
        let tree = mounted.render();
        // Open maker menu and start Add a name.
        findVnodes(tree, (vn) => vn.tag === 'button' && vn.attrs?.['data-maker-menu'] !== undefined)[0].attrs.onclick();
        tree = mounted.render();
        findVnodes(tree, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Add a name')[0].attrs.onclick();
        tree = mounted.render();
        const input = findVnodes(tree, (vn) => vn.tag === 'input' && vn.attrs?.id === 'disc-rename-name')[0];
        input.attrs.oninput({ target: { value: 'Bobby' } });
        tree = mounted.render();
        const form = findVnodes(tree, (vn) => vn.tag === 'form' && vn.attrs?.className?.includes('disc-rename'))[0];
        form.attrs.onsubmit({ preventDefault: () => {} });
        await flush();
        tree = mounted.render();

        // Name is preserved, unlock was requested, no generic "Try again" copy, and Unlock button is offered in place.
        const keptInput = findVnodes(tree, (vn) => vn.tag === 'input' && vn.attrs?.id === 'disc-rename-name')[0];
        expect(keptInput.attrs.value).toBe('Bobby');
        expect(unlockScopes.length).toBe(1);
        expect(vnodeText(tree)).not.toContain('Try again');
        expect(vnodeText(tree)).toContain('locked');
        const unlockBtn = findVnodes(tree, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Unlock')[0];
        expect(unlockBtn).toBeTruthy();

        // After unlock, form still holds "Bobby" and did NOT auto-save.
        locked = false;
        tree = mounted.render({ vaultLocked: false });
        await flush();
        expect(setCalls).toBe(1);
        const inputAfterUnlock = findVnodes(tree, (vn) => vn.tag === 'input' && vn.attrs?.id === 'disc-rename-name')[0];
        expect(inputAfterUnlock.attrs.value).toBe('Bobby');

        // Explicit second Save succeeds.
        const form2 = findVnodes(tree, (vn) => vn.tag === 'form' && vn.attrs?.className?.includes('disc-rename'))[0];
        form2.attrs.onsubmit({ preventDefault: () => {} });
        await flush();
        tree = mounted.render();
        expect(setCalls).toBe(2);
        const heading = findVnodes(tree, (vn) => vn.tag === 'h2')[0];
        expect(vnodeText(heading)).toBe('Bobby');
        expect(vnodeText(tree)).toContain('Apps from Bobby');
      } finally {
        mounted.close();
      }
    });
  });

  test('B11: sustained rendezvous outage with zero routes shows offline + Try again and keeps only local apps', async () => {
    await withDomEnv(async (triggerFocus) => {
      const remoteOnly = card('dw-remote', 'Remote Only', ANA);
      const localApp = card('dw-local', 'Saved Local', BOB);
      let rendezvous = 'up';
      let linkedCount = 2;
      let startCalls = 0;
      const send = async (msg: any) => {
        if (msg.type === 'bootstrap/ready') return { ok: true, featureLeases: { leases: { dweb: { status: 'active' } } } };
        if (msg.type === 'dweb/distributed/info') return { ok: true, running: true, linkedCount, rendezvous, did: SELF };
        if (msg.type === 'dweb/base/heard') return { ok: true, apps: [remoteOnly, localApp] };
        if (msg.type === 'apps/list') {
          return {
            ok: true,
            apps: [{
              id: 'lib-1', name: 'Saved Local', source: 'dweb',
              dweb: { dwapp_id: 'dw-local', publisher: BOB, version_id: localApp.version_id, uri: localApp.uri },
            }],
          };
        }
        if (msg.type === 'contacts/list') return { ok: true, contacts: [] };
        if (msg.type === 'dweb/blocked-peers') return { ok: true, blocked: [] };
        if (msg.type === 'dweb/base/start') { startCalls++; return { ok: true }; }
        return { ok: true };
      };
      const mounted = mountDiscover({
        send, enabled: true, effects: createEffects(), initialSeed: 1,
        route: '', onRoute: () => {},
        notifications: { list: () => [], unseen: () => 0, subscribe: () => () => {}, markAllSeen: () => {} },
      });
      try {
        await flush();
        let tree = mounted.render();
        expect(vnodeText(tree)).toContain('Remote Only');
        expect(vnodeText(tree)).toContain('Saved Local');

        // Enter sustained outage with host still running and zero links.
        rendezvous = 'down';
        linkedCount = 0;
        triggerFocus();
        await flush();
        tree = mounted.render();

        expect(vnodeText(tree)).toContain('Peer network is offline');
        const retryBtn = findVnodes(tree, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Try again')[0];
        expect(retryBtn).toBeTruthy();
        expect(vnodeText(tree)).toContain('Saved Local');
        expect(vnodeText(tree)).not.toContain('Remote Only');
        expect(findVnodes(tree, (vn) => vn.tag === 'button' && vnodeText(vn).includes('Open a shared link')).length).toBe(0);

        retryBtn.attrs.onclick();
        await flush();
        expect(startCalls).toBe(1);
      } finally {
        mounted.close();
      }
    });
  });

  test('B08: Discover clears settled update state after removal on a newer complete read, while keeping uncertain updates', async () => {
    await withDomEnv(async (triggerFocus) => {
      const v1Hash = '1'.repeat(64);
      const v2Hash = '2'.repeat(64);
      const v1BetaHash = '3'.repeat(64);
      const v2BetaHash = '4'.repeat(64);
      const alphaV2 = card('dw-alpha', 'Alpha', ANA, { version_id: v2Hash, seq: 2 });
      const betaV2 = card('dw-beta', 'Beta', BOB, { version_id: v2BetaHash, seq: 2 });
      let libraryApps: any[] = [
        { id: 'lib-alpha', name: 'Alpha', source: 'dweb', dweb: { dwapp_id: 'dw-alpha', publisher: ANA, version_id: v1Hash, seq: 1, uri: `peerd://${ANA}/${v1Hash}` } },
        { id: 'lib-beta', name: 'Beta', source: 'dweb', dweb: { dwapp_id: 'dw-beta', publisher: BOB, version_id: v1BetaHash, seq: 1, uri: `peerd://${BOB}/${v1BetaHash}` } },
      ];
      const send = async (msg: any) => {
        if (msg.type === 'bootstrap/ready') return { ok: true, featureLeases: { leases: { dweb: { status: 'active' } } } };
        if (msg.type === 'dweb/distributed/info') return { ok: true, running: true, linkedCount: 2, did: SELF };
        if (msg.type === 'dweb/base/heard') return { ok: true, apps: [alphaV2, betaV2] };
        if (msg.type === 'apps/list') return { ok: true, apps: libraryApps };
        if (msg.type === 'contacts/list') return { ok: true, contacts: [] };
        if (msg.type === 'dweb/blocked-peers') return { ok: true, blocked: [] };
        if (msg.type === 'dweb/app-local-changes') return { ok: true, changed: false };
        if (msg.type === 'dweb/base/update-app' && msg.dwappId === 'dw-alpha') {
          const updated = {
            id: 'lib-alpha', name: 'Alpha', source: 'dweb',
            dweb: { dwapp_id: 'dw-alpha', publisher: ANA, version_id: v2Hash, seq: 2, uri: alphaV2.uri },
          };
          libraryApps = [updated, libraryApps[1]];
          return { ok: true, app: updated };
        }
        if (msg.type === 'dweb/base/update-app' && msg.dwappId === 'dw-beta') {
          return { ok: false, outcomeKnown: false };
        }
        return { ok: true };
      };
      const mounted = mountDiscover({
        send, enabled: true, effects: createEffects(), initialSeed: 1,
        route: '', onRoute: () => {},
        notifications: { list: () => [], unseen: () => 0, subscribe: () => () => {}, markAllSeen: () => {} },
      });
      try {
        await flush();
        // Open Alpha (already in Library at v1) and update it to v2.
        let tree = mounted.render();
        findVnodes(tree, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Alpha')[0].attrs.onclick();
        tree = mounted.render();
        findVnodes(tree, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Update')[0].attrs.onclick();
        await flush();
        tree = mounted.render();
        expect(vnodeText(tree)).toContain('Updated.');
        const openAfterUpdate = findVnodes(tree, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Open')[0];
        expect(openAfterUpdate).toBeTruthy();
        expect(openAfterUpdate.attrs.disabled).toBeFalsy();

        // Back to list, open Beta, trigger an uncertain update.
        findVnodes(tree, (vn) => vn.tag === 'button' && vn.attrs?.className?.includes('disc-back'))[0].attrs.onclick();
        tree = mounted.render();
        findVnodes(tree, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Beta')[0].attrs.onclick();
        tree = mounted.render();
        findVnodes(tree, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Update')[0].attrs.onclick();
        await flush();
        findVnodes(mounted.render(), (vn) => vn.tag === 'button' && vn.attrs?.className?.includes('disc-back'))[0].attrs.onclick();

        // Remove Alpha in Library elsewhere and refresh Discover.
        libraryApps = libraryApps.filter((a) => a.id !== 'lib-alpha');
        triggerFocus();
        await flush();
        tree = mounted.render();

        const alphaRow = findVnodes(tree, (vn) => vn.tag === 'tr' && vn.attrs?.['data-key'] === 'dw-alpha')[0];
        expect(vnodeText(alphaRow.children[5])).toContain('See app');

        // Opening Alpha details must NOT say "Updated." or show a disabled "Open"; it must offer Add to Library.
        findVnodes(alphaRow, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Alpha')[0].attrs.onclick();
        tree = mounted.render();
        expect(vnodeText(tree)).not.toContain('Updated.');
        expect(findVnodes(tree, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Open').length).toBe(0);
        const addBtn = findVnodes(tree, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Add to Library')[0];
        expect(addBtn).toBeTruthy();
        expect(addBtn.attrs.disabled).toBeFalsy();

        // Uncertain Beta update stays fenced ("Check again").
        findVnodes(tree, (vn) => vn.tag === 'button' && vn.attrs?.className?.includes('disc-back'))[0].attrs.onclick();
        tree = mounted.render();
        findVnodes(tree, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Beta')[0].attrs.onclick();
        const [transfer] = findVnodes(mounted.render(), (vn) => vn.attrs?.target?.kind === 'update');
        const panel = transfer.tag(transfer).view(transfer);
        expect(findVnodes(panel, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Check again').length).toBe(1);
        expect(findVnodes(panel, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Try again')).toHaveLength(0);
      } finally {
        mounted.close();
      }
    });
  });

  test('B08: removal after an update with previous-version-cleanup-pending clears the old-version notice', async () => {
    await withDomEnv(async (triggerFocus) => {
      const v1Hash = '1'.repeat(64);
      const v2Hash = '2'.repeat(64);
      const alphaV2 = card('dw-alpha', 'Alpha', ANA, { seq: 2, version_id: v2Hash });
      let libraryApps: any[] = [
        { id: 'lib-alpha', name: 'Alpha', source: 'dweb', dweb: { dwapp_id: 'dw-alpha', publisher: ANA, version_id: v1Hash, seq: 1, uri: `peerd://${ANA}/${v1Hash}` } },
      ];
      const send = async (msg: any) => {
        if (msg.type === 'bootstrap/ready') return { ok: true, featureLeases: { leases: { dweb: { status: 'active' } } } };
        if (msg.type === 'dweb/distributed/info') return { ok: true, running: true, linkedCount: 2, did: SELF };
        if (msg.type === 'dweb/base/heard') return { ok: true, apps: [alphaV2] };
        if (msg.type === 'apps/list') return { ok: true, apps: libraryApps };
        if (msg.type === 'contacts/list') return { ok: true, contacts: [] };
        if (msg.type === 'dweb/blocked-peers') return { ok: true, blocked: [] };
        if (msg.type === 'dweb/app-local-changes') return { ok: true, changed: false };
        if (msg.type === 'dweb/base/update-app' && msg.dwappId === 'dw-alpha') {
          const updated = {
            id: 'lib-alpha', name: 'Alpha', source: 'dweb',
            dweb: { dwapp_id: 'dw-alpha', publisher: ANA, version_id: v2Hash, seq: 2, uri: alphaV2.uri },
          };
          libraryApps = [updated];
          return { ok: true, app: updated, warnings: ['previous-version-cleanup-pending'] };
        }
        return { ok: true };
      };
      const mounted = mountDiscover({
        send, enabled: true, effects: createEffects(), initialSeed: 1,
        route: '', onRoute: () => {},
        notifications: { list: () => [], unseen: () => 0, subscribe: () => () => {}, markAllSeen: () => {} },
      });
      try {
        await flush();
        let tree = mounted.render();
        findVnodes(tree, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Alpha')[0].attrs.onclick();
        tree = mounted.render();
        findVnodes(tree, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Update')[0].attrs.onclick();
        await flush();
        tree = mounted.render();
        expect(vnodeText(tree)).toContain('Peerd still shares the old version.');

        // Remove Alpha elsewhere and refresh Discover.
        findVnodes(tree, (vn) => vn.tag === 'button' && vn.attrs?.className?.includes('disc-back'))[0].attrs.onclick();
        libraryApps = [];
        triggerFocus();
        await flush();
        tree = mounted.render();

        const alphaRow = findVnodes(tree, (vn) => vn.tag === 'tr' && vn.attrs?.['data-key'] === 'dw-alpha')[0];
        findVnodes(alphaRow, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Alpha')[0].attrs.onclick();
        tree = mounted.render();
        expect(vnodeText(tree)).not.toContain('Peerd still shares the old version.');
        expect(vnodeText(tree)).not.toContain('Updated.');
        const addBtn = findVnodes(tree, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Add to Library')[0];
        expect(addBtn).toBeTruthy();
        expect(addBtn.attrs.disabled).toBeFalsy();
      } finally {
        mounted.close();
      }
    });
  });

  test('B09: clicking a notification bell item during a sustained outage gives a visible offline result and retry action', async () => {
    await withDomEnv(async () => {
      let startCalls = 0;
      const send = async (msg: any) => {
        if (msg.type === 'bootstrap/ready') return { ok: true, featureLeases: { leases: { dweb: { status: 'active' } } } };
        if (msg.type === 'dweb/distributed/info') return { ok: true, running: true, linkedCount: 0, rendezvous: 'down', did: SELF };
        if (msg.type === 'dweb/base/heard') return { ok: true, apps: [] };
        if (msg.type === 'apps/list') return { ok: true, apps: [] };
        if (msg.type === 'contacts/list') return { ok: true, contacts: [] };
        if (msg.type === 'dweb/blocked-peers') return { ok: true, blocked: [] };
        if (msg.type === 'dweb/base/start') { startCalls++; return { ok: true }; }
        return { ok: true };
      };
      let unseen = 1;
      const notifications = {
        list: () => [{ id: 'n-off', title: 'New app', body: 'Outage App', link: 'discover', key: 'dw-outage' }],
        unseen: () => unseen,
        subscribe: () => () => {},
        markAllSeen: () => { unseen = 0; },
      };
      const mounted = mountDiscover({
        send, enabled: true, effects: createEffects(), initialSeed: 1,
        route: '', onRoute: () => {}, notifications,
      });
      try {
        await flush();
        let tree = mounted.render();
        expect(vnodeText(tree)).toContain('Peer network is offline');

        const bell = findVnodes(tree, (vn) => vn.tag === 'button' && vn.attrs?.['data-notifs'] !== undefined)[0];
        bell.attrs.onclick();
        tree = mounted.render();
        const itemBtn = findVnodes(tree, (vn) => vn.tag === 'button' && vnodeText(vn).includes('Outage App'))[0];
        itemBtn.attrs.onclick();
        mounted.render();
        await flush();
        tree = mounted.render();

        const banner = findVnodes(tree, (vn) => vn.attrs?.className?.includes('disc-missing-notif'))[0];
        expect(banner).toBeTruthy();
        expect(vnodeText(banner)).toContain('offline');
        const actionBtn = findVnodes(banner, (vn) => vn.tag === 'button')[0];
        expect(actionBtn).toBeTruthy();
        actionBtn.attrs.onclick();
        await flush();
        expect(startCalls).toBe(1);
      } finally {
        mounted.close();
      }
    });
  });

  test('B11: shared-link page opened before a sustained outage disables Add to Library and refuses new install requests', async () => {
    await withDomEnv(async (triggerFocus) => {
      const linkHash = 'a'.repeat(64);
      const linkAddress = `dwapp://content/${BOB.slice('did:key:'.length)}/${linkHash}`;
      const linkUri = `peerd://${BOB}/${linkHash}`;
      let rendezvous = 'up';
      let linkedCount = 2;
      let installCalls = 0;
      const send = async (msg: any) => {
        if (msg.type === 'bootstrap/ready') return { ok: true, featureLeases: { leases: { dweb: { status: 'active' } } } };
        if (msg.type === 'dweb/distributed/info') return { ok: true, running: true, linkedCount, rendezvous, did: SELF };
        if (msg.type === 'dweb/base/heard') return { ok: true, apps: [] };
        if (msg.type === 'apps/list') return { ok: true, apps: [] };
        if (msg.type === 'contacts/list') return { ok: true, contacts: [] };
        if (msg.type === 'dweb/blocked-peers') return { ok: true, blocked: [] };
        if (msg.type === 'dweb/base/inspect-address') {
          return {
            ok: true,
            summary: { address: linkAddress, uri: linkUri, publisher: BOB, hash: linkHash, name: 'Shared Link App', decodedBytes: 2048 },
          };
        }
        if (msg.type === 'dweb/base/install-address') {
          installCalls++;
          return { ok: true, app: { id: 'app-link-1' } };
        }
        return { ok: true };
      };
      const mounted = mountDiscover({
        send, enabled: true, effects: createEffects(), initialSeed: 1,
        route: '', onRoute: () => {},
        notifications: { list: () => [], unseen: () => 0, subscribe: () => () => {}, markAllSeen: () => {} },
      });
      try {
        await flush();
        let tree = mounted.render();
        // Open shared link dialog and inspect while online.
        findVnodes(tree, (vn) => vn.tag === 'button' && vn.attrs?.['data-paste-link'] !== undefined)[0].attrs.onclick();
        tree = mounted.render();
        const input = findVnodes(tree, (vn) => vn.tag === 'input' && vn.attrs?.type === 'text')[0];
        input.attrs.oninput({ target: { value: linkAddress } });
        tree = mounted.render();
        const form = findVnodes(tree, (vn) => vn.tag === 'form')[0];
        form.attrs.onsubmit({ preventDefault: () => {} });
        await flush();
        tree = mounted.render();

        const addOnline = findVnodes(tree, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Add to Library')[0];
        expect(addOnline).toBeTruthy();
        expect(addOnline.attrs.disabled).toBeFalsy();

        // Outage begins while the user is still on the shared-link page.
        rendezvous = 'down';
        linkedCount = 0;
        triggerFocus();
        await flush();
        tree = mounted.render();

        const addOffline = findVnodes(tree, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Add to Library')[0];
        expect(addOffline).toBeTruthy();
        expect(addOffline.attrs.disabled).toBe(true);
        expect(vnodeText(tree)).toContain('New apps need the peer network.');
        // Even calling onclick must not send an install request while offline.
        addOffline.attrs.onclick();
        await flush();
        expect(installCalls).toBe(0);

        // Network recovers -> Add to Library is enabled again.
        rendezvous = 'up';
        linkedCount = 1;
        triggerFocus();
        await flush();
        tree = mounted.render();
        const addRecovered = findVnodes(tree, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Add to Library')[0];
        expect(addRecovered.attrs.disabled).toBeFalsy();
      } finally {
        mounted.close();
      }
    });
  });

  test('B11: open shared-link dialog blocks new link checks when offline, keeps the link, and keeps pending results accessible', async () => {
    await withDomEnv(async (triggerFocus) => {
      const linkHash = 'b'.repeat(64);
      const linkAddress = `dwapp://content/${BOB.slice('did:key:'.length)}/${linkHash}`;
      const linkUri = `peerd://${BOB}/${linkHash}`;
      let rendezvous = 'up';
      let linkedCount = 2;
      let inspectCalls = 0;
      const send = async (msg: any) => {
        if (msg.type === 'bootstrap/ready') return { ok: true, featureLeases: { leases: { dweb: { status: 'active' } } } };
        if (msg.type === 'dweb/distributed/info') return { ok: true, running: true, linkedCount, rendezvous, did: SELF };
        if (msg.type === 'dweb/base/heard') return { ok: true, apps: [] };
        if (msg.type === 'apps/list') return { ok: true, apps: [] };
        if (msg.type === 'contacts/list') return { ok: true, contacts: [] };
        if (msg.type === 'dweb/blocked-peers') return { ok: true, blocked: [] };
        if (msg.type === 'dweb/base/inspect-address') {
          inspectCalls++;
          return {
            ok: true,
            summary: { address: linkAddress, uri: linkUri, publisher: BOB, hash: linkHash, name: 'Offline Link App', decodedBytes: 1024 },
          };
        }
        return { ok: true };
      };
      const mounted = mountDiscover({
        send, enabled: true, effects: createEffects(), initialSeed: 1,
        route: '', onRoute: () => {},
        notifications: { list: () => [], unseen: () => 0, subscribe: () => () => {}, markAllSeen: () => {} },
      });
      try {
        await flush();
        let tree = mounted.render();
        // Open shared-link dialog and paste a valid link while online.
        findVnodes(tree, (vn) => vn.tag === 'button' && vn.attrs?.['data-paste-link'] !== undefined)[0].attrs.onclick();
        tree = mounted.render();
        const inputOnline = findVnodes(tree, (vn) => vn.tag === 'input' && vn.attrs?.type === 'text')[0];
        inputOnline.attrs.oninput({ target: { value: linkAddress } });
        tree = mounted.render();
        const findDialogButton = (t: unknown, label: string) => {
          const dlg = findVnodes(t, (vn) => vn.attrs?.class === 'disc-link-dialog')[0];
          return findVnodes(dlg?.attrs?.footer, (vn) => vn.tag === 'button' && vnodeText(vn) === label)[0];
        };
        const viewOnline = findDialogButton(tree, 'View app');
        expect(viewOnline).toBeTruthy();
        expect(viewOnline.attrs.disabled).toBeFalsy();

        // Outage begins with zero connections while the dialog stays open.
        rendezvous = 'down';
        linkedCount = 0;
        triggerFocus();
        await flush();
        tree = mounted.render();

        const inputOffline = findVnodes(tree, (vn) => vn.tag === 'input' && vn.attrs?.type === 'text')[0];
        expect(inputOffline.attrs.value).toBe(linkAddress);
        const viewOffline = findDialogButton(tree, 'View app');
        expect(viewOffline).toBeTruthy();
        expect(viewOffline.attrs.disabled).toBe(true);
        expect(vnodeText(tree)).toContain('New apps need the peer network.');

        // Submitting while offline must NOT send dweb/base/inspect-address.
        const formOffline = findVnodes(tree, (vn) => vn.tag === 'form')[0];
        formOffline.attrs.onsubmit({ preventDefault: () => {} });
        await flush();
        expect(inspectCalls).toBe(0);

        // Network recovers -> link is kept, View app re-enables, and one submit checks the link.
        rendezvous = 'up';
        linkedCount = 1;
        triggerFocus();
        await flush();
        tree = mounted.render();
        const inputRecovered = findVnodes(tree, (vn) => vn.tag === 'input' && vn.attrs?.type === 'text')[0];
        expect(inputRecovered.attrs.value).toBe(linkAddress);
        const viewRecovered = findDialogButton(tree, 'View app');
        expect(viewRecovered).toBeTruthy();
        expect(viewRecovered.attrs.disabled).toBeFalsy();
        const formRecovered = findVnodes(tree, (vn) => vn.tag === 'form')[0];
        formRecovered.attrs.onsubmit({ preventDefault: () => {} });
        await flush();
        expect(inspectCalls).toBe(1);
      } finally {
        mounted.close();
      }
    });

    // Pending receipt stays accessible from the dialog even when offline, with zero inspect calls.
    await withDomEnv(async (triggerFocus) => {
      const linkHash = 'c'.repeat(64);
      const linkAddress = `dwapp://content/${BOB.slice('did:key:'.length)}/${linkHash}`;
      (globalThis as any).sessionStorage.setItem('peerd.manual-app-install.pending', linkAddress);
      let inspectCalls = 0;
      let rendezvous = 'up';
      let linkedCount = 1;
      const send = async (msg: any) => {
        if (msg.type === 'bootstrap/ready') return { ok: true, featureLeases: { leases: { dweb: { status: 'active' } } } };
        if (msg.type === 'dweb/distributed/info') return { ok: true, running: true, linkedCount, rendezvous, did: SELF };
        if (msg.type === 'dweb/base/heard') return { ok: true, apps: [] };
        if (msg.type === 'apps/list') return { ok: true, apps: [] };
        if (msg.type === 'contacts/list') return { ok: true, contacts: [] };
        if (msg.type === 'dweb/blocked-peers') return { ok: true, blocked: [] };
        if (msg.type === 'dweb/base/inspect-address') { inspectCalls++; return { ok: false }; }
        return { ok: true };
      };
      const mounted = mountDiscover({
        send, enabled: true, effects: createEffects(), initialSeed: 1,
        route: '', onRoute: () => {},
        notifications: { list: () => [], unseen: () => 0, subscribe: () => () => {}, markAllSeen: () => {} },
      });
      try {
        await flush();
        let tree = mounted.render();
        // Return to root, open the link dialog, then go offline.
        findVnodes(tree, (vn) => vn.tag === 'button' && vn.attrs?.className?.includes('disc-back'))[0].attrs.onclick();
        tree = mounted.render();
        findVnodes(tree, (vn) => vn.tag === 'button' && vn.attrs?.['data-paste-link'] !== undefined)[0].attrs.onclick();
        tree = mounted.render();
        rendezvous = 'down';
        linkedCount = 0;
        triggerFocus();
        await flush();
        tree = mounted.render();

        const dlgPending = findVnodes(tree, (vn) => vn.attrs?.class === 'disc-link-dialog')[0];
        const viewPending = findVnodes(dlgPending?.attrs?.footer, (vn) => vn.tag === 'button' && vnodeText(vn) === 'View app')[0];
        expect(viewPending).toBeTruthy();
        expect(viewPending.attrs.disabled).toBeFalsy();
        const formPending = findVnodes(tree, (vn) => vn.tag === 'form')[0];
        formPending.attrs.onsubmit({ preventDefault: () => {} });
        await flush();
        tree = mounted.render();
        expect(inspectCalls).toBe(0);
        expect(findVnodes(tree, (vn) => vn.tag === 'button' && vn.attrs?.className?.includes('disc-back')).length).toBe(1);
      } finally {
        mounted.close();
      }
    });
  });

  test('B10: lock reply while Home still reports unlocked refreshes lock state and keeps warning until Peerd confirms unlock', async () => {
    await withDomEnv(async () => {
      const unlockScopes: string[] = [];
      let reconcileCalls = 0;
      let resolveReconcile!: (value: unknown) => void;
      const send = async (msg: any) => {
        if (msg.type === 'bootstrap/ready') return { ok: true, featureLeases: { leases: { dweb: { status: 'active' } } } };
        if (msg.type === 'dweb/distributed/info') return { ok: true, running: true, linkedCount: 2, did: SELF };
        if (msg.type === 'dweb/base/heard') return { ok: true, apps: [card('dw-1', 'Timer', BOB)] };
        if (msg.type === 'apps/list') return { ok: true, apps: [] };
        if (msg.type === 'contacts/list') return { ok: true, contacts: [] };
        if (msg.type === 'dweb/blocked-peers') return { ok: true, blocked: [] };
        if (msg.type === 'contacts/set') return { ok: false, error: 'vault-locked' };
        return { ok: true };
      };
      const mounted = mountDiscover({
        send, enabled: true, effects: createEffects(), initialSeed: 1,
        route: `maker/${encodeURIComponent(BOB)}`, onRoute: () => {},
        vaultLocked: false,
        reconcileState: () => {
          reconcileCalls++;
          return new Promise((r) => { resolveReconcile = r; });
        },
        onRequireUnlock: (scope: string) => { unlockScopes.push(scope); },
        notifications: { list: () => [], unseen: () => 0, subscribe: () => () => {}, markAllSeen: () => {} },
      });
      try {
        await flush();
        let tree = mounted.render();
        findVnodes(tree, (vn) => vn.tag === 'button' && vn.attrs?.['data-maker-menu'] !== undefined)[0].attrs.onclick();
        tree = mounted.render();
        findVnodes(tree, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Add a name')[0].attrs.onclick();
        tree = mounted.render();
        findVnodes(tree, (vn) => vn.tag === 'input' && vn.attrs?.id === 'disc-rename-name')[0].attrs.oninput({ target: { value: 'Bobby' } });
        tree = mounted.render();
        findVnodes(tree, (vn) => vn.tag === 'form' && vn.attrs?.className?.includes('disc-rename'))[0].attrs.onsubmit({ preventDefault: () => {} });
        await flush();

        // Even while Home still renders vaultLocked: false, the warning and Unlock button stay visible.
        tree = mounted.render({ vaultLocked: false });
        expect(reconcileCalls).toBe(1);
        expect(unlockScopes).toEqual(['contact']);
        expect(vnodeText(tree)).toContain('locked');
        expect(findVnodes(tree, (vn) => vn.tag === 'button' && vnodeText(vn) === 'Unlock').length).toBe(1);
        expect(findVnodes(tree, (vn) => vn.tag === 'input' && vn.attrs?.id === 'disc-rename-name')[0].attrs.value).toBe('Bobby');

        // Reconcile confirms Peerd is locked -> warning stays.
        resolveReconcile({ ok: true, state: { vault: { initialized: true, locked: true } } });
        await flush();
        tree = mounted.render({ vaultLocked: true });
        expect(vnodeText(tree)).toContain('locked');

        // Peerd confirms unlock -> warning clears while keeping typed name.
        tree = mounted.render({ vaultLocked: false });
        expect(vnodeText(tree)).not.toContain('Peerd is locked');
        expect(findVnodes(tree, (vn) => vn.tag === 'input' && vn.attrs?.id === 'disc-rename-name')[0].attrs.value).toBe('Bobby');
      } finally {
        mounted.close();
      }
    });
  });
});
