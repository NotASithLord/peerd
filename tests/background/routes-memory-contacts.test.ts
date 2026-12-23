import { describe, test, expect } from 'bun:test';
import { makeContactsRoutes } from '../../extension/background/routes/contacts.js';
import { dispatchContactSemanticRoute } from '../../extension/offscreen/semantic-routes/contacts.js';

describe('contacts routes', () => {
  const deps = (over: any = {}) => ({
    vault: { isLocked: () => false },
    auditLog: { list: async () => [] },
    contacts: {
      list: async () => [{ did: 'd1', name: 'A' }],
      upsert: async (did: string, patch: any) => ({ did, ...patch }),
      remove: async (did: string) => did === 'd1',
    },
    appRegistry: { list: async () => [] },
    mergeContacts: ({ saved }: any) => saved,
    ...over,
  });
  test('locked list returns only public fields Home needs and omits notes, tags, and audit history', async () => {
    let auditCalled = false;
    const r = makeContactsRoutes(deps({
      vault: { isLocked: () => true },
      auditLog: { list: async () => { auditCalled = true; return [{ type: 'dweb_app_installed', details: { publisher: 'd1' }, when: 123 }]; } },
      contacts: {
        list: async () => [{
          did: 'd1', name: 'Alice', notes: 'private note', tags: ['family'],
          favorite: true, createdAt: 100, updatedAt: 200,
        }],
      },
      appRegistry: { list: async () => [{ id: 'app1', name: 'Board', dweb: { publisher: 'd1' } }] },
      mergeContacts: ({ saved, installedApps, auditEntries }: any) => {
        expect(auditEntries).toEqual([]);
        expect(saved).toEqual([{ did: 'd1', name: 'Alice' }]);
        return [{
          did: 'd1', name: 'Alice', notes: 'should-be-stripped', tags: ['secret'],
          favorite: true, saved: true, createdAt: 100, updatedAt: 200,
          activity: {
            appsInstalled: installedApps.map((a: any) => ({ appId: a.id, name: a.name })),
            appCount: installedApps.length,
            installCount: 5, updateCount: 2, eventCount: 7, firstEventAt: 10, lastEventAt: 20,
          },
        }];
      },
    }));
    const res = await r['contacts/list']();
    expect(auditCalled).toBe(false);
    expect(res).toEqual({
      ok: true,
      contacts: [{
        did: 'd1',
        name: 'Alice',
        notes: '',
        tags: [],
        favorite: false,
        saved: false,
        createdAt: null,
        updatedAt: null,
        activity: {
          appsInstalled: [{ appId: 'app1', name: 'Board' }],
          appCount: 1,
          installCount: 0,
          updateCount: 0,
          eventCount: 0,
          firstEventAt: null,
          lastEventAt: null,
        },
      }],
    });
  });

  test('lock during an unlocked contacts/list read filters again before returning', async () => {
    let locked = false;
    let releaseAudit!: () => void;
    const auditPaused = new Promise<void>((resolve) => { releaseAudit = resolve; });
    const r = makeContactsRoutes(deps({
      vault: { isLocked: () => locked },
      auditLog: {
        list: async () => {
          await auditPaused;
          return [{ type: 'dweb_app_installed', details: { publisher: 'd1' }, when: 123 }];
        },
      },
      contacts: {
        list: async () => [{
          did: 'd1', name: 'Alice', notes: 'top secret note', tags: ['private'],
          favorite: true, createdAt: 100, updatedAt: 200,
        }],
      },
      appRegistry: { list: async () => [{ id: 'app1', name: 'Board', dweb: { publisher: 'd1' } }] },
      mergeContacts: ({ saved, installedApps, auditEntries }: any) => [{
        did: 'd1', name: saved[0]?.name ?? null,
        notes: auditEntries.length ? 'top secret note' : '',
        tags: auditEntries.length ? ['private'] : [],
        favorite: auditEntries.length > 0,
        saved: auditEntries.length > 0,
        createdAt: auditEntries.length ? 100 : null,
        updatedAt: auditEntries.length ? 200 : null,
        activity: {
          appsInstalled: installedApps.map((a: any) => ({ appId: a.id, name: a.name })),
          appCount: installedApps.length,
          installCount: auditEntries.length, updateCount: 0, eventCount: auditEntries.length,
          firstEventAt: auditEntries.length ? 123 : null, lastEventAt: auditEntries.length ? 123 : null,
        },
      }],
    }));
    const pending = r['contacts/list']();
    locked = true;
    releaseAudit();
    const res = await pending;
    expect(res).toEqual({
      ok: true,
      contacts: [{
        did: 'd1',
        name: 'Alice',
        notes: '',
        tags: [],
        favorite: false,
        saved: false,
        createdAt: null,
        updatedAt: null,
        activity: {
          appsInstalled: [{ appId: 'app1', name: 'Board' }],
          appCount: 1,
          installCount: 0,
          updateCount: 0,
          eventCount: 0,
          firstEventAt: null,
          lastEventAt: null,
        },
      }],
    });
  });
  test('list feeds ALL THREE sources (saved + installed apps + audit) into mergeContacts', async () => {
    // Non-tautological: distinct inputs + a merge fake that reports what it received,
    // so dropping any source (or not calling a collaborator) would fail.
    let received: any = null;
    const r = makeContactsRoutes(deps({
      contacts: { list: async () => [{ did: 'd1' }] },
      appRegistry: { list: async () => [{ id: 'app1', dweb: { publisher: 'd2' } }] },
      auditLog: { list: async () => [{ type: 'dweb_app_installed', details: { publisher: 'd3' } }] },
      mergeContacts: (sources: any) => { received = sources; return [{ did: 'merged' }]; },
    }));
    const res = await r['contacts/list']();
    expect(res).toEqual({ ok: true, contacts: [{ did: 'merged' }] });
    expect(received.saved).toEqual([{ did: 'd1' }]);
    expect(received.installedApps).toEqual([{ id: 'app1', dweb: { publisher: 'd2' } }]);
    expect(received.auditEntries).toEqual([{ type: 'dweb_app_installed', details: { publisher: 'd3' } }]);
  });
  test('sealed contact writes require a did', async () => {
    expect(await dispatchContactSemanticRoute('contacts/set', {}, {
      kernelCall: async () => ({ ok: true }),
    })).toEqual({ ok: false, error: 'did-required' });
  });
  test('sealed contact writes pass only present fields (omitted left untouched)', async () => {
    let received: any;
    await dispatchContactSemanticRoute('contacts/set', { did: 'd1', name: 'New' }, {
      kernelCall: async (_operation: string, payload: any) => {
        received = payload.patch;
        return { ok: true, value: { did: payload.did, ...payload.patch } };
      },
    });
    expect(received).toEqual({ name: 'New' });
  });
  test('sealed forget maps an unknown contact to contact-not-found', async () => {
    expect(await dispatchContactSemanticRoute('contacts/forget', { did: 'nope' }, {
      kernelCall: async () => ({ ok: true, value: false }),
    })).toEqual({ ok: false, error: 'contact-not-found' });
  });
  test('lost sealed contact effects are unknown and never expose storage details', async () => {
    const raw = 'private-idb-transaction-42';
    const kernelCall = async () => { throw new Error(raw); };
    const setReply = await dispatchContactSemanticRoute(
      'contacts/set', { did: 'd1', name: 'A' }, { kernelCall },
    );
    expect(setReply).toMatchObject({
      ok: false, code: 'contact-set-outcome-unknown', outcomeKnown: false,
      outcomeKind: 'unknown', retryable: false,
    });
    expect(setReply.error).not.toContain(raw);

    const forgetReply = await dispatchContactSemanticRoute(
      'contacts/forget', { did: 'd1' }, { kernelCall },
    );
    expect(forgetReply).toMatchObject({
      ok: false, code: 'contact-forget-outcome-unknown', outcomeKnown: false,
      retryable: false,
    });
    expect(forgetReply.error).not.toContain(raw);
  });
});
