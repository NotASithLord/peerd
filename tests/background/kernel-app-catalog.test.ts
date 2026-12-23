import { describe, expect, test } from 'bun:test';
import {
  createKernelAppCatalog,
  kernelAppCatalogRows,
  kernelSessionAppId,
  parseKernelAppCatalogRow,
  withAppSize,
} from '../../extension/background/kernel-app-catalog.js';
import { createAppRegistry } from '../../extension/peerd-engine/background.js';

const initialRow = () => ({
  key: 'apps.v1',
  value: {
    schemaVersion: 1 as const,
    apps: {
      a: { id: 'a', name: 'Alpha', favorite: false, updatedAt: 10 },
      b: { id: 'b', name: 'Beta', favorite: true, updatedAt: 20 },
    },
    sessionDefaults: { chat: 'a' },
  },
});

const makeIdb = () => {
  let row: any = initialRow();
  const calls: any[] = [];
  return {
    calls,
    get row() { return row; },
    get: async (store: string, key: string) => {
      calls.push(['get', store, key]);
      return structuredClone(row);
    },
    put: async (store: string, value: any) => {
      calls.push(['put', store, structuredClone(value)]);
      row = structuredClone(value);
    },
  };
};

describe('native kernel App catalog', () => {
  test('parses only the exact single-row schema and exact live session defaults', () => {
    const row = initialRow();
    expect(parseKernelAppCatalogRow(row)).toEqual(row.value);
    expect(kernelAppCatalogRows(row).map((app: any) => app.id)).toEqual(['a', 'b']);
    expect(kernelSessionAppId(row, 'chat')).toBe('a');
    expect(kernelSessionAppId({ ...row, key: 'vms.v1' }, 'chat')).toBeNull();
    expect(kernelSessionAppId({
      ...row, value: { ...row.value, sessionDefaults: { chat: 'missing' } },
    }, 'chat')).toBeNull();
    for (const invalid of [null, [], row.value, { key: 'apps.v1', value: {} }, {
      key: 'apps.v1', value: { schemaVersion: 2, apps: {}, sessionDefaults: {} },
    }]) expect(parseKernelAppCatalogRow(invalid)).toBeNull();
  });

  test('publishes a complete imported App, selects it, and removes it', async () => {
    const idb = makeIdb();
    await idb.put('apps', { key: 'apps.v1', value: {
      schemaVersion: 1, apps: {}, sessionDefaults: {},
    } });
    const catalog = createKernelAppCatalog({
      idb, now: () => 99, newId: () => 'app-import',
    });
    await expect(catalog.createImported({ id: 'app-import', name: '  Git App  ', ownerSessionId: 'chat',
      entryFile: 'main.html', fileKinds: { 'main.html': 'text' } }))
      .resolves.toMatchObject({
        id: 'app-import', name: 'Git App', ownerSessionId: 'chat', source: 'imported',
        entryFile: 'main.html', fileKinds: { 'main.html': 'text' },
      });
    expect(idb.calls.filter(([op]: any) => op === 'put')).toHaveLength(2);
    await expect(catalog.setDefaultForSession('chat', 'app-import')).resolves.toBe(true);
    expect(idb.row.value.sessionDefaults).toEqual({ chat: 'app-import' });
    await expect(catalog.remove('app-import')).resolves.toBe(true);
    expect(idb.row.value).toEqual({ schemaVersion: 1, apps: {}, sessionDefaults: {} });
  });

  test('bind drains cold mutations before loading the one live registry cache', async () => {
    const idb = makeIdb();
    const catalog = createKernelAppCatalog({ idb, now: () => 99 });
    const cold = catalog.setName('a', 'Cold rename');
    const live = await catalog.bindLiveRegistry(async () => createAppRegistry({
      storage: {
        get: async () => (await idb.get('apps', 'apps.v1'))?.value,
        set: async (_key: string, value: any) => idb.put('apps', { key: 'apps.v1', value }),
      },
    }));
    await cold;
    expect(await live.get('a')).toMatchObject({ name: 'Cold rename' });
  });

  test('cold and rich callers share one serialized cache after binding', async () => {
    const idb = makeIdb();
    const catalog = createKernelAppCatalog({ idb, now: () => 99 });
    const live = await catalog.bindLiveRegistry(async () => createAppRegistry({
      storage: {
        get: async () => (await idb.get('apps', 'apps.v1'))?.value,
        set: async (_key: string, value: any) => idb.put('apps', { key: 'apps.v1', value }),
      },
    }));
    const { put } = idb;
    idb.put = async () => { throw new Error('write failed'); };
    await expect(live.setDefaultForSession('chat', 'b')).rejects.toThrow('write failed');
    await expect(catalog.remove('b')).rejects.toThrow('write failed');
    idb.put = put;
    expect(await live.getDefaultForSession('chat')).toBe('a');
    expect(await live.get('b')).toEqual(idb.row.value.apps.b);
    await Promise.all([
      catalog.setFavorite('a', true),
      live.update('a', { name: 'Rich rename' }),
      catalog.setDefaultForSession('other-chat', 'b'),
    ]);
    expect(await catalog.get('a')).toMatchObject({ name: 'Rich rename', favorite: true });
    expect(await live.getDefaultForSession('other-chat')).toBe('b');
    expect(idb.row.value.apps.a).toMatchObject({ name: 'Rich rename', favorite: true });
    expect(idb.row.value.sessionDefaults).toEqual({ chat: 'a', 'other-chat': 'b' });
  });

  test('markOpened writes lastOpenedAt, leaves updatedAt, and works cold and live', async () => {
    const idb = makeIdb();
    const catalog = createKernelAppCatalog({ idb, now: () => 99 });
    await expect(catalog.markOpened('missing')).resolves.toBe(false);
    await expect(catalog.markOpened('a')).resolves.toBe(true);
    expect(idb.row.value.apps.a).toEqual({ id: 'a', name: 'Alpha', favorite: false, updatedAt: 10, lastOpenedAt: 99 });
    expect((await catalog.list()).find((app: any) => app.id === 'a')).toMatchObject({ lastOpenedAt: 99 });
    await catalog.bindLiveRegistry(async () => createAppRegistry({
      storage: {
        get: async () => (await idb.get('apps', 'apps.v1'))?.value,
        set: async (_key: string, value: any) => idb.put('apps', { key: 'apps.v1', value }),
      },
    }));
    await expect(catalog.markOpened('b')).resolves.toBe(true);
    await expect(catalog.markOpened('missing')).resolves.toBe(false);
    expect(idb.row.value.apps.b).toMatchObject({ lastOpenedAt: 99, updatedAt: 20 });
  });

  test('list returns sizes and preserves legacy installed starter records as ordinary apps', async () => {
    const idb = makeIdb();
    await idb.put('apps', { key: 'apps.v1', value: {
      schemaVersion: 1,
      apps: {
        a: { id: 'a', name: 'Alpha', updatedAt: 10 },
        b: { id: 'b', name: 'Tables and charts', source: 'imported', updatedAt: 20, starterKey: 'csv-lab', dweb: { hash: 'h', size: 2048 } },
        c: { id: 'c', name: 'Gamma', updatedAt: 30, dweb: { hash: 'h', size: -1 } },
      },
      sessionDefaults: {},
    } });
    const catalog = createKernelAppCatalog({ idb, now: () => 99 });
    await catalog.patch('a', { name: 'Renamed' });
    await catalog.setName('b', 'My charts');
    expect(idb.row.value.apps.a).toEqual({ id: 'a', name: 'Renamed', updatedAt: 99 });
    expect(await catalog.list()).toEqual([
      { id: 'a', name: 'Renamed', updatedAt: 99 },
      { id: 'b', name: 'My charts', source: 'imported', updatedAt: 99, starterKey: 'csv-lab', dweb: { hash: 'h', size: 2048 }, size: 2048 },
      { id: 'c', name: 'Gamma', updatedAt: 30, dweb: { hash: 'h', size: -1 } },
    ]);
    expect(await catalog.remove('b')).toBe(true);
    expect(await catalog.get('b')).toBeNull();
    expect(withAppSize({ id: 'x' })).toEqual({ id: 'x' });
  });

  test('bound catalog serializes a seq repair and Remove in both orders so a late repair cannot restore a removed app', async () => {
    const runOrder = async (first: 'repair' | 'remove') => {
      const idb = makeIdb();
      await idb.put('apps', {
        key: 'apps.v1',
        value: {
          schemaVersion: 1,
          apps: {
            a: {
              id: 'a', name: 'Alpha', favorite: false, updatedAt: 10,
              dweb: { local: true, hash: 'h1', seq: 2 },
            },
          },
          sessionDefaults: {},
        },
      });
      const events: string[] = [];
      let releaseFirstWrite!: () => void;
      let firstWriteEntered!: () => void;
      const firstStarted = new Promise<void>((resolve) => { firstWriteEntered = resolve; });
      let blockedOnce = false;
      const wrappedIdb = {
        get: (store: string, key: string) => idb.get(store, key),
        put: async (store: string, value: any) => {
          if (!blockedOnce) {
            blockedOnce = true;
            events.push('write-1-start');
            firstWriteEntered();
            await new Promise<void>((resolve) => { releaseFirstWrite = resolve; });
            await idb.put(store, value);
            events.push('write-1-end');
            return;
          }
          events.push('write-2');
          await idb.put(store, value);
        },
      };
      const catalog = createKernelAppCatalog({ idb: wrappedIdb, now: () => 99 });
      const live = await catalog.bindLiveRegistry(async () => createAppRegistry({
        storage: {
          get: async () => (await wrappedIdb.get('apps', 'apps.v1'))?.value,
          set: async (_key: string, value: any) => wrappedIdb.put('apps', { key: 'apps.v1', value }),
        },
      }));

      const firstOp = first === 'repair'
        ? live.update('a', { dweb: { local: true, hash: 'h1', seq: 9 } })
        : catalog.remove('a');
      await firstStarted;
      const secondOp = first === 'repair'
        ? catalog.remove('a')
        : live.update('a', { dweb: { local: true, hash: 'h1', seq: 9 } });

      releaseFirstWrite();
      const [firstRes, secondRes] = await Promise.all([firstOp, secondOp]);
      if (first === 'repair') {
        expect(firstRes?.dweb?.seq).toBe(9);
        expect(secondRes).toBe(true);
        expect(events).toEqual(['write-1-start', 'write-1-end', 'write-2']);
      } else {
        expect(firstRes).toBe(true);
        expect(secondRes).toBeNull();
        expect(events).toEqual(['write-1-start', 'write-1-end']);
      }
      expect(await catalog.get('a')).toBeNull();
      expect(await live.get('a')).toBeNull();
      expect(idb.row.value.apps.a).toBeUndefined();
    };

    await runOrder('repair');
    await runOrder('remove');
  });
});
