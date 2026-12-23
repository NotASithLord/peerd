import { describe, expect, test } from 'bun:test';
import { makeAppActorChatHandler } from '../../extension/background/app-actor-chat.js';

const makeHarness = (over: Record<string, unknown> = {}) => {
  const calls: any[] = [];
  const handler = makeAppActorChatHandler({
    isTrustedSender: () => true,
    appTabTracker: {
      parseIdFromUrl: () => 'app-1',
      parseOwnerFromUrl: () => 'owner-claim',
      getTabId: () => 7,
      getOwnedTabId: (_appId: string, root: string) => root === 'owner-root' ? 7 : null,
    },
    ensureAppActorBinding: async () => 'actor-1',
    sessions: { get: async () => ({ parentSessionId: 'owner-root' }) },
    messageActor: async (request: any) => { calls.push(request); return { ok: true, content: 'done' }; },
    timeoutMs: 1000,
    ...over,
  } as any);
  const sender = { tab: { id: 7, url: 'chrome-extension://peerd/engine-tabs/app-tab/index.html#app-1?owner=owner-claim' } };
  return { handler, calls, sender };
};

describe('App-native actor chat route', () => {
  test('pins the trusted parent tab and owner before a direct conversational delivery', async () => {
    const { handler, calls, sender } = makeHarness();
    const result = await handler({ type: 'app/actor-chat', appId: 'app-1', message: '  help me edit  ' }, sender);
    expect(result).toEqual({ ok: true, content: 'done' });
    expect(calls).toEqual([{
      to: 'app-1', message: 'help me edit', senderSessionId: 'owner-root', inbound: false,
      awaitReply: true, bareReply: true, trustedAppTab: true,
      via: 'app-native', awaitSignal: expect.any(AbortSignal),
    }]);
  });

  test('rejects extension-page, App-id, live-tab, and owner-root mismatches', async () => {
    const unauthorized = makeHarness({ isTrustedSender: () => false });
    expect(await unauthorized.handler({ type: 'app/actor-chat', appId: 'app-1', message: 'x' }, unauthorized.sender))
      .toMatchObject({ ok: false, error: 'app_actor_chat_unauthorized' });

    const idMismatch = makeHarness();
    expect(await idMismatch.handler({ type: 'app/actor-chat', appId: 'app-2', message: 'x' }, idMismatch.sender))
      .toMatchObject({ ok: false, error: 'app_actor_chat_tab_mismatch' });

    const ownerMismatch = makeHarness({
      appTabTracker: {
        parseIdFromUrl: () => 'app-1', parseOwnerFromUrl: () => 'owner-claim',
        getTabId: () => 7, getOwnedTabId: () => null,
      },
    });
    expect(await ownerMismatch.handler({ type: 'app/actor-chat', appId: 'app-1', message: 'x' }, ownerMismatch.sender))
      .toMatchObject({ ok: false, error: 'app_actor_chat_owner_mismatch' });
    expect(unauthorized.calls).toEqual([]);
    expect(idMismatch.calls).toEqual([]);
    expect(ownerMismatch.calls).toEqual([]);
  });

  test('bounds host input before actor work', async () => {
    const { handler, calls, sender } = makeHarness({ messageChars: 4 });
    expect(await handler({ type: 'app/actor-chat', appId: 'app-1', message: '12345' }, sender))
      .toMatchObject({ ok: false, error: 'app_actor_chat_message_too_large' });
    expect(calls).toEqual([]);
  });
  test('a locked vault refuses after tab and sender checks without actor work', async () => {
    let binds = 0;
    const { handler, calls, sender } = makeHarness({ isVaultLocked: () => true,
      ensureAppActorBinding: async () => { binds += 1; return 'actor-1'; } });
    expect(await handler({ type: 'app/actor-chat', appId: 'app-1', message: 'edit' }, sender))
      .toEqual({ ok: false, error: 'vault-locked', outcomeKnown: true });
    expect(await handler({ type: 'app/actor-chat', appId: 'app-2', message: 'edit' }, sender))
      .toMatchObject({ error: 'app_actor_chat_tab_mismatch' });
    expect(binds).toBe(0);
    expect(calls).toEqual([]);
  });

  test('bounds each actor phase and stops late reads before delivery', async () => {
    for (const phase of ['binding', 'session', 'delivery']) {
      let settle!: (value: any) => void;
      const pending = new Promise((resolve) => { settle = resolve; });
      let reads = 0;
      const deliveries: any[] = [];
      const { handler, sender } = makeHarness({
        ensureAppActorBinding: async () => phase === 'binding' ? pending : 'actor-1',
        sessions: { get: async () => { reads += 1; return phase === 'session' ? pending : { parentSessionId: 'owner-root' }; } },
        messageActor: async (request: any) => { deliveries.push(request); return pending; },
        timeoutMs: 5,
      });
      await expect(handler({
        type: 'app/actor-chat', appId: 'app-1', message: 'change it',
      }, sender)).resolves.toMatchObject({
        ok: false, code: 'app-actor-chat-timeout', outcomeKnown: false, retryable: false,
      });
      expect(deliveries).toHaveLength(phase === 'delivery' ? 1 : 0);
      if (phase === 'delivery') expect(deliveries[0].awaitSignal.aborted).toBe(true);
      settle(phase === 'binding' ? 'actor-1' : phase === 'session' ? { parentSessionId: 'owner-root' } : { ok: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(reads).toBe(phase === 'binding' ? 0 : 1);
      expect(deliveries).toHaveLength(phase === 'delivery' ? 1 : 0);
    }
  });

  test('B27: checkOnly keys delivery results strictly by operationId across restarts, never matching by text or returning definite failure on miss', async () => {
    const store = new Map<string, any>();
    const sessionCache = {
      sessionGet: async (key: string) => store.get(key),
      sessionSet: async (key: string, value: any) => { store.set(key, structuredClone(value)); },
    };

    let settleFirst!: (value: any) => void;
    const deliveries: any[] = [];
    const firstWorker = makeHarness({
      sessionCache,
      messageActor: async (request: any) => {
        deliveries.push(request);
        if (deliveries.length === 1) {
          return new Promise((resolve) => { settleFirst = resolve; });
        }
        return { ok: true, content: 'Second reply for same text' };
      },
      timeoutMs: 5,
    });

    const timedOut = await firstWorker.handler({
      type: 'app/actor-chat', appId: 'app-1', message: 'Same prompt text', operationId: 'op-b27-first',
    }, firstWorker.sender);
    expect(timedOut).toMatchObject({ ok: false, outcomeKnown: false, code: 'app-actor-chat-timeout' });
    expect(deliveries).toHaveLength(1);

    // While still running in-memory, checkOnly reports pending and never sends again.
    const pendingCheck = await firstWorker.handler({
      type: 'app/actor-chat', appId: 'app-1', checkOnly: true, operationId: 'op-b27-first', message: 'Same prompt text',
    }, firstWorker.sender);
    expect(pendingCheck).toMatchObject({ ok: false, outcomeKnown: false, status: 'pending', retryable: false });
    expect(deliveries).toHaveLength(1);

    // Once the first turn replies, checkOnly returns its reply and persists it by operationId.
    settleFirst({ ok: true, content: 'First reply for same text' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const settledCheck = await firstWorker.handler({
      type: 'app/actor-chat', appId: 'app-1', checkOnly: true, operationId: 'op-b27-first',
    }, firstWorker.sender);
    expect(settledCheck).toMatchObject({ ok: true, outcomeKnown: true, status: 'replied', content: 'First reply for same text' });
    expect(deliveries).toHaveLength(1);
    expect(await firstWorker.handler({
      type: 'app/actor-chat', appId: 'app-1', checkOnly: true, ackPending: true, operationId: 'op-b27-first',
    }, firstWorker.sender)).toMatchObject({ ok: true, status: 'acknowledged', operationId: 'op-b27-first' });

    // A second send with the SAME text and a DIFFERENT operationId stores its own distinct receipt.
    const secondResult = await firstWorker.handler({
      type: 'app/actor-chat', appId: 'app-1', message: 'Same prompt text', operationId: 'op-b27-second',
    }, firstWorker.sender);
    expect(secondResult).toMatchObject({ ok: true, content: 'Second reply for same text' });
    expect(deliveries).toHaveLength(2);

    // After a worker restart (new handler instance sharing sessionCache), both operationIds
    // resolve strictly to their own persisted results, even though both used the same text.
    const restarted = makeHarness({
      sessionCache,
      sessions: {
        get: async () => ({
          parentSessionId: 'owner-root',
          messages: [
            { role: 'user', content: 'Same prompt text' },
            { role: 'assistant', content: 'First reply for same text' },
            { role: 'user', content: 'Same prompt text' },
            { role: 'assistant', content: 'Second reply for same text' },
          ],
        }),
      },
    });
    const firstAfterRestart = await restarted.handler({
      type: 'app/actor-chat', appId: 'app-1', checkOnly: true, operationId: 'op-b27-first', message: 'Same prompt text',
    }, restarted.sender);
    expect(firstAfterRestart).toMatchObject({ ok: true, outcomeKnown: true, status: 'replied', content: 'First reply for same text' });

    const secondAfterRestart = await restarted.handler({
      type: 'app/actor-chat', appId: 'app-1', checkOnly: true, operationId: 'op-b27-second', message: 'Same prompt text',
    }, restarted.sender);
    expect(secondAfterRestart).toMatchObject({ ok: true, outcomeKnown: true, status: 'replied', content: 'Second reply for same text' });

    // A third, unseen operationId with the SAME message text MUST NOT match the old replies by text,
    // and MUST NOT return a definite failure (outcomeKnown: true); it must stay unknown.
    const unmatchedSameText = await restarted.handler({
      type: 'app/actor-chat', appId: 'app-1', checkOnly: true, operationId: 'op-b27-unseen-same-text', message: 'Same prompt text',
    }, restarted.sender);
    expect(unmatchedSameText).toMatchObject({ ok: false, outcomeKnown: false, status: 'unknown', retryable: false });

    // A missing message (not in receipts and not in session messages) MUST also stay unknown,
    // never a definite failure that would restore the draft and allow a duplicate send.
    const missingMessage = await restarted.handler({
      type: 'app/actor-chat', appId: 'app-1', checkOnly: true, operationId: 'op-b27-missing', message: 'Never persisted text',
    }, restarted.sender);
    expect(missingMessage).toMatchObject({ ok: false, outcomeKnown: false, status: 'unknown', retryable: false });
    expect(restarted.calls).toHaveLength(0);
  });

  test('B27: rejecting messageActor after dispatch returns outcomeKnown false and keeps checkOnly unknown, while pre-dispatch failure records a matching failed receipt', async () => {
    const store = new Map<string, any>();
    const sessionCache = {
      sessionGet: async (key: string) => store.get(key),
      sessionSet: async (key: string, value: any) => { store.set(key, structuredClone(value)); },
    };

    const postDispatchReject = makeHarness({
      sessionCache,
      messageActor: async () => { throw new Error('transport dropped after dispatch'); },
    });
    const immediate = await postDispatchReject.handler({
      type: 'app/actor-chat', appId: 'app-1', message: 'May have landed', operationId: 'op-b27-reject-after-dispatch',
    }, postDispatchReject.sender);
    expect(immediate).toMatchObject({ ok: false, outcomeKnown: false, outcomeKind: 'unknown', retryable: false });

    const checkAfterReject = await postDispatchReject.handler({
      type: 'app/actor-chat', appId: 'app-1', checkOnly: true, operationId: 'op-b27-reject-after-dispatch',
    }, postDispatchReject.sender);
    expect(checkAfterReject).toMatchObject({ ok: false, outcomeKnown: false, status: 'unknown', retryable: false });

    const preDispatchStore = new Map<string, any>();
    const preDispatchCache = {
      sessionGet: async (key: string) => preDispatchStore.get(key),
      sessionSet: async (key: string, value: any) => { preDispatchStore.set(key, structuredClone(value)); },
    };
    const preDispatchFail = makeHarness({
      sessionCache: preDispatchCache,
      ensureAppActorBinding: async () => null,
    });
    const failed = await preDispatchFail.handler({
      type: 'app/actor-chat', appId: 'app-1', message: 'Never dispatched', operationId: 'op-b27-pre-dispatch-fail',
    }, preDispatchFail.sender);
    expect(failed).toMatchObject({ ok: false, outcomeKnown: true });

    const preDispatchReader = makeHarness({ sessionCache: preDispatchCache });
    const matchedFailReceipt = await preDispatchReader.handler({
      type: 'app/actor-chat', appId: 'app-1', checkOnly: true, operationId: 'op-b27-pre-dispatch-fail',
    }, preDispatchReader.sender);
    expect(matchedFailReceipt).toMatchObject({
      ok: false,
      outcomeKnown: true,
      status: 'failed',
      operationId: 'op-b27-pre-dispatch-fail',
    });
  });

  test('B27 follow-up: unresolved operation ID persists privately per tab, app and owner, clears on closed-tab final receipt, and bounds storage by TTL and cap', async () => {
    const store = new Map<string, any>();
    const sessionCache = {
      sessionGet: async (key: string) => {
        const value = store.get(key);
        return value === undefined ? undefined : structuredClone(value);
      },
      sessionSet: async (key: string, value: any) => { store.set(key, structuredClone(value)); },
    };
    const parseIdFromUrl = (url?: string) => {
      if (typeof url !== 'string') return null;
      const hashIdx = url.indexOf('#');
      if (hashIdx < 0) return null;
      return url.slice(hashIdx + 1).split(/[?&]/)[0] || null;
    };
    const parseOwnerFromUrl = (url?: string) => {
      if (typeof url !== 'string') return null;
      const query = url.split('#', 2)[1]?.split('?', 2)[1] ?? '';
      return new URLSearchParams(query).get('owner') || null;
    };

    let clock = 1_000_000;
    const liveTabs = new Map<string, { tabId: number; ownerRoot: string }>([
      ['app-1', { tabId: 42, ownerRoot: 'owner-1' }],
      ['app-2', { tabId: 43, ownerRoot: 'owner-1' }],
    ]);
    const appTabTracker = {
      parseIdFromUrl,
      parseOwnerFromUrl,
      getTabId: (id: string) => liveTabs.get(id)?.tabId ?? null,
      getOwnedTabId: (id: string, root: string) => (
        liveTabs.get(id)?.ownerRoot === root ? liveTabs.get(id)!.tabId : null
      ),
    };
    const makeScopedHandler = (over: Record<string, unknown> = {}) => makeAppActorChatHandler({
      isTrustedSender: () => true,
      appTabTracker,
      ensureAppActorBinding: async (appId: string, ownerClaim: string) => `actor:${appId}:${ownerClaim}`,
      sessions: {
        get: async (actorSessionId: string) => ({ parentSessionId: actorSessionId.split(':')[2] }),
      },
      sessionCache,
      timeoutMs: 15,
      receiptTtlMs: 60_000,
      maxPending: 3,
      now: () => clock,
      ...over,
    } as any);

    const senderApp1 = { tab: { id: 42, url: 'chrome-extension://peerd/engine-tabs/app-tab/index.html#app-1?owner=owner-1' } };
    const senderApp2 = { tab: { id: 43, url: 'chrome-extension://peerd/engine-tabs/app-tab/index.html#app-2?owner=owner-1' } };
    let resolveTurn!: (value: any) => void;
    const worker1 = makeScopedHandler({
      messageActor: () => new Promise((resolve) => { resolveTurn = resolve; }),
    });

    const timedOut = await worker1({
      type: 'app/actor-chat', appId: 'app-1', message: 'Secret private prompt text', operationId: 'op-reload-1',
    }, senderApp1);
    expect(timedOut).toMatchObject({ ok: false, outcomeKnown: false, code: 'app-actor-chat-timeout' });

    // Stored pending record must be private: no message text, no transcript.
    const rawPending = store.get('appActorChatPending.v1');
    expect(rawPending).toBeDefined();
    expect(JSON.stringify(rawPending)).not.toContain('Secret private prompt text');
    expect(JSON.stringify(rawPending)).toContain('op-reload-1');

    // Same tab, app, owner recovers op-reload-1.
    const recoveredSame = await worker1({
      type: 'app/actor-chat', appId: 'app-1', checkOnly: true, recoverPending: true,
    }, senderApp1);
    expect(recoveredSame).toMatchObject({ ok: false, outcomeKnown: false, status: 'pending', operationId: 'op-reload-1' });

    // Different app does not see the record.
    const recoveredOtherApp = await worker1({
      type: 'app/actor-chat', appId: 'app-2', checkOnly: true, recoverPending: true,
    }, senderApp2);
    expect(recoveredOtherApp).toEqual({ ok: true, status: 'idle', operationId: null });

    // Different owner on the same app/tab does not see the record.
    liveTabs.set('app-1', { tabId: 42, ownerRoot: 'owner-2' });
    const senderOtherOwner = { tab: { id: 42, url: 'chrome-extension://peerd/engine-tabs/app-tab/index.html#app-1?owner=owner-2' } };
    const recoveredOtherOwner = await worker1({
      type: 'app/actor-chat', appId: 'app-1', checkOnly: true, recoverPending: true,
    }, senderOtherOwner);
    expect(recoveredOtherOwner).toEqual({ ok: true, status: 'idle', operationId: null });

    // Different tab ID for the same app and owner does not see the record.
    liveTabs.set('app-1', { tabId: 99, ownerRoot: 'owner-1' });
    const senderOtherTab = { tab: { id: 99, url: 'chrome-extension://peerd/engine-tabs/app-tab/index.html#app-1?owner=owner-1' } };
    const recoveredOtherTab = await worker1({
      type: 'app/actor-chat', appId: 'app-1', checkOnly: true, recoverPending: true,
    }, senderOtherTab);
    expect(recoveredOtherTab).toEqual({ ok: true, status: 'idle', operationId: null });

    // Simulate the tab closing BEFORE the final receipt arrives: the pending record must clear.
    liveTabs.delete('app-1');
    resolveTurn({ ok: true, content: 'Settled while tab was closed' });
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(Object.keys(store.get('appActorChatPending.v1') ?? {})).toEqual([]);

    // Bounded storage: cap refuses new sends rather than evicting unresolved records; TTL expires them.
    const worker2 = makeScopedHandler({
      messageActor: async () => { throw new Error('post-dispatch drop'); },
    });
    const capResults: any[] = [];
    for (let i = 1; i <= 5; i += 1) {
      const appId = `app-cap-${i}`;
      const tabId = 100 + i;
      liveTabs.set(appId, { tabId, ownerRoot: 'owner-1' });
      const sender = { tab: { id: tabId, url: `chrome-extension://peerd/engine-tabs/app-tab/index.html#${appId}?owner=owner-1` } };
      capResults.push(await worker2({
        type: 'app/actor-chat', appId, message: `msg-${i}`, operationId: `op-cap-${i}`,
      }, sender));
      clock += 1000;
    }
    expect(capResults[3]).toMatchObject({ ok: false, outcomeKnown: true, error: 'app_actor_chat_pending_limit' });
    expect(capResults[4]).toMatchObject({ ok: false, outcomeKnown: true, error: 'app_actor_chat_pending_limit' });
    const capped = store.get('appActorChatPending.v1') ?? {};
    expect(Object.keys(capped).length).toBe(3);

    // First unresolved record must NOT have been evicted.
    const firstCapSender = { tab: { id: 101, url: 'chrome-extension://peerd/engine-tabs/app-tab/index.html#app-cap-1?owner=owner-1' } };
    expect(await worker2({
      type: 'app/actor-chat', appId: 'app-cap-1', checkOnly: true, recoverPending: true,
    }, firstCapSender)).toMatchObject({ ok: false, outcomeKnown: false, status: 'unknown', operationId: 'op-cap-1' });

    // Advancing clock past receiptTtlMs expires remaining pending records and receipts.
    clock += 61_000;
    const latestSender = { tab: { id: 103, url: 'chrome-extension://peerd/engine-tabs/app-tab/index.html#app-cap-3?owner=owner-1' } };
    const afterTtl = await worker2({
      type: 'app/actor-chat', appId: 'app-cap-3', checkOnly: true, recoverPending: true,
    }, latestSender);
    expect(afterTtl).toEqual({ ok: true, status: 'idle', operationId: null });
    const checkExpiredReceipt = await worker2({
      type: 'app/actor-chat', appId: 'app-cap-3', checkOnly: true, operationId: 'op-cap-3',
    }, latestSender);
    expect(checkExpiredReceipt).toMatchObject({ ok: false, outcomeKnown: false, status: 'unknown', retryable: false });
  });

  test('B27 review: storage read/write failures block dispatch and never report idle', async () => {
    const store = new Map<string, any>();
    let failGetOnce = false;
    let failSet = false;
    const sessionCache = {
      sessionGet: async (key: string) => {
        if (failGetOnce && key === 'appActorChatPending.v1') {
          failGetOnce = false;
          throw new Error('storage read failed');
        }
        const value = store.get(key);
        return value === undefined ? undefined : structuredClone(value);
      },
      sessionSet: async (key: string, value: any) => {
        if (failSet) throw new Error('storage write failed');
        store.set(key, structuredClone(value));
      },
    };

    let actorCalls = 0;
    const makeWorker = (over: Record<string, unknown> = {}) => makeHarness({
      sessionCache,
      messageActor: async () => { actorCalls += 1; throw new Error('post-dispatch drop'); },
      ...over,
    });

    // Failed write before dispatch must NOT call messageActor and must return unknown storage failure.
    failSet = true;
    const w0 = makeWorker();
    const blockedWrite = await w0.handler({
      type: 'app/actor-chat', appId: 'app-1', message: 'Transfer once', operationId: 'op-write-fail',
    }, w0.sender);
    expect(actorCalls).toBe(0);
    expect(blockedWrite).toMatchObject({ ok: false, outcomeKnown: false, error: 'app_actor_chat_storage_unavailable' });
    expect(store.get('appActorChatPending.v1')).toBeUndefined();

    // Once storage works, send records pending ID; after restart a failed read must NOT return idle.
    failSet = false;
    const unknownSend = await w0.handler({
      type: 'app/actor-chat', appId: 'app-1', message: 'Transfer once', operationId: 'op-read-fail',
    }, w0.sender);
    expect(actorCalls).toBe(1);
    expect(unknownSend).toMatchObject({ ok: false, outcomeKnown: false });

    const restarted = makeWorker();
    failGetOnce = true;
    const failedRecover = await restarted.handler({
      type: 'app/actor-chat', appId: 'app-1', checkOnly: true, recoverPending: true,
    }, restarted.sender);
    expect(failedRecover).toMatchObject({ ok: false, outcomeKnown: false, status: 'unknown', error: 'app_actor_chat_storage_unavailable' });

    // Retrying recovery once reads succeed returns the saved op ID.
    const retriedRecover = await restarted.handler({
      type: 'app/actor-chat', appId: 'app-1', checkOnly: true, recoverPending: true,
    }, restarted.sender);
    expect(retriedRecover).toMatchObject({ ok: false, outcomeKnown: false, status: 'unknown', operationId: 'op-read-fail' });

    // Failed write AFTER dispatch (persisting the settled receipt) is retried on the next call and survives restart.
    store.clear();
    let resolveLate!: (v: any) => void;
    const wLate = makeWorker({
      timeoutMs: 15,
      messageActor: () => new Promise((resolve) => { resolveLate = resolve; }),
    });
    const lateTimeout = await wLate.handler({
      type: 'app/actor-chat', appId: 'app-1', message: 'Late retry persist', operationId: 'op-late-retry',
    }, wLate.sender);
    expect(lateTimeout).toMatchObject({ ok: false, outcomeKnown: false, code: 'app-actor-chat-timeout' });
    failSet = true;
    resolveLate({ ok: true, content: 'Persisted on retry' });
    await new Promise((r) => setTimeout(r, 15));
    // Storage write failed while settling; next call retries the write once storage recovers.
    failSet = false;
    const checked = await wLate.handler({
      type: 'app/actor-chat', appId: 'app-1', checkOnly: true, operationId: 'op-late-retry',
    }, wLate.sender);
    expect(checked).toMatchObject({ ok: true, status: 'replied', operationId: 'op-late-retry', content: 'Persisted on retry' });
    const afterRestart = makeWorker();
    expect(await afterRestart.handler({
      type: 'app/actor-chat', appId: 'app-1', checkOnly: true, operationId: 'op-late-retry',
    }, afterRestart.sender)).toMatchObject({ ok: true, status: 'replied', operationId: 'op-late-retry', content: 'Persisted on retry' });
  });

  test('B27 review: caps never evict unresolved IDs or unclaimed receipts and evict only claimed receipts by age', async () => {
    const parseIdFromUrl = (url?: string) => {
      if (typeof url !== 'string') return null;
      const hashIdx = url.indexOf('#');
      return hashIdx < 0 ? null : (url.slice(hashIdx + 1).split(/[?&]/)[0] || null);
    };
    const parseOwnerFromUrl = (url?: string) => {
      if (typeof url !== 'string') return null;
      const query = url.split('#', 2)[1]?.split('?', 2)[1] ?? '';
      return new URLSearchParams(query).get('owner') || null;
    };

    // 1) 65 unresolved sends in separate tabs: 65th is refused without calling messageActor, 1st stays unknown.
    {
      const store = new Map<string, any>();
      const sessionCache = {
        sessionGet: async (key: string) => {
          const v = store.get(key);
          return v === undefined ? undefined : structuredClone(v);
        },
        sessionSet: async (key: string, value: any) => { store.set(key, structuredClone(value)); },
      };
      let clock = 1_000_000;
      const liveTabs = new Map<string, { tabId: number; ownerRoot: string }>();
      let actorCalls = 0;
      const handler = makeAppActorChatHandler({
        isTrustedSender: () => true,
        appTabTracker: {
          parseIdFromUrl,
          parseOwnerFromUrl,
          getTabId: (id: string) => liveTabs.get(id)?.tabId ?? null,
          getOwnedTabId: (id: string, root: string) => (liveTabs.get(id)?.ownerRoot === root ? liveTabs.get(id)!.tabId : null),
        },
        ensureAppActorBinding: async (appId: string, owner: string) => `actor:${appId}:${owner}`,
        sessions: { get: async (actorId: string) => ({ parentSessionId: actorId.split(':')[2] }) },
        sessionCache,
        messageActor: async () => { actorCalls += 1; throw new Error('post-dispatch unknown'); },
        now: () => clock,
      } as any);

      for (let i = 1; i <= 65; i += 1) {
        const appId = `tab-app-${i}`;
        const tabId = 200 + i;
        liveTabs.set(appId, { tabId, ownerRoot: 'owner-1' });
        const sender = { tab: { id: tabId, url: `chrome-extension://peerd/engine-tabs/app-tab/index.html#${appId}?owner=owner-1` } };
        const res = await handler({
          type: 'app/actor-chat', appId, message: `msg-${i}`, operationId: `op-unresolved-${i}`,
        }, sender);
        if (i <= 64) {
          expect(res).toMatchObject({ ok: false, outcomeKnown: false });
        } else {
          expect(res).toMatchObject({ ok: false, outcomeKnown: true, error: 'app_actor_chat_pending_limit' });
        }
        clock += 1000;
      }
      expect(actorCalls).toBe(64);
      const firstSender = { tab: { id: 201, url: 'chrome-extension://peerd/engine-tabs/app-tab/index.html#tab-app-1?owner=owner-1' } };
      expect(await handler({
        type: 'app/actor-chat', appId: 'tab-app-1', checkOnly: true, recoverPending: true,
      }, firstSender)).toMatchObject({ ok: false, outcomeKnown: false, status: 'unknown', operationId: 'op-unresolved-1' });
    }

    // 2) 1 unclaimed success + 64 later claimed successes: claimed receipts evict by age, 1st unclaimed receipt stays available.
    {
      const store = new Map<string, any>();
      const sessionCache = {
        sessionGet: async (key: string) => {
          const v = store.get(key);
          return v === undefined ? undefined : structuredClone(v);
        },
        sessionSet: async (key: string, value: any) => { store.set(key, structuredClone(value)); },
      };
      let clock = 2_000_000;
      const liveTabs = new Map<string, { tabId: number; ownerRoot: string }>();
      const handler = makeAppActorChatHandler({
        isTrustedSender: () => true,
        appTabTracker: {
          parseIdFromUrl,
          parseOwnerFromUrl,
          getTabId: (id: string) => liveTabs.get(id)?.tabId ?? null,
          getOwnedTabId: (id: string, root: string) => (liveTabs.get(id)?.ownerRoot === root ? liveTabs.get(id)!.tabId : null),
        },
        ensureAppActorBinding: async (appId: string, owner: string) => `actor:${appId}:${owner}`,
        sessions: { get: async (actorId: string) => ({ parentSessionId: actorId.split(':')[2] }) },
        sessionCache,
        messageActor: async (req: any) => ({ ok: true, content: `reply:${req.message}` }),
        now: () => clock,
      } as any);

      liveTabs.set('app-first', { tabId: 301, ownerRoot: 'owner-1' });
      const firstSender = { tab: { id: 301, url: 'chrome-extension://peerd/engine-tabs/app-tab/index.html#app-first?owner=owner-1' } };
      expect(await handler({
        type: 'app/actor-chat', appId: 'app-first', message: 'first', operationId: 'op-unclaimed-first',
      }, firstSender)).toMatchObject({ ok: true, content: 'reply:first' });
      clock += 1000;

      for (let i = 1; i <= 64; i += 1) {
        const appId = `app-claimed-${i}`;
        const tabId = 400 + i;
        liveTabs.set(appId, { tabId, ownerRoot: 'owner-1' });
        const sender = { tab: { id: tabId, url: `chrome-extension://peerd/engine-tabs/app-tab/index.html#${appId}?owner=owner-1` } };
        const opId = `op-claimed-${i}`;
        expect(await handler({
          type: 'app/actor-chat', appId, message: `m-${i}`, operationId: opId,
        }, sender)).toMatchObject({ ok: true, content: `reply:m-${i}` });
        expect(await handler({
          type: 'app/actor-chat', appId, checkOnly: true, ackPending: true, operationId: opId,
        }, sender)).toMatchObject({ ok: true, status: 'acknowledged', operationId: opId });
        clock += 1000;
      }

      // First unclaimed receipt must STILL be found by Check status and by recoverPending!
      expect(await handler({
        type: 'app/actor-chat', appId: 'app-first', checkOnly: true, recoverPending: true,
      }, firstSender)).toMatchObject({ ok: false, outcomeKnown: false, status: 'pending', operationId: 'op-unclaimed-first' });
      expect(await handler({
        type: 'app/actor-chat', appId: 'app-first', checkOnly: true, operationId: 'op-unclaimed-first',
      }, firstSender)).toMatchObject({ ok: true, outcomeKnown: true, status: 'replied', operationId: 'op-unclaimed-first', content: 'reply:first' });
    }
  });

  test('B27 save-before-start: persists pending ID before sessions.get, recovery waits for in-flight saves, and refuses replacing an unresolved ID', async () => {
    const store = new Map<string, any>();
    let holdNextPendingWrite = false;
    let pendingWriteStarted!: () => void;
    let releasePendingWrite!: () => void;
    let pendingWriteStartedPromise = new Promise<void>((resolve) => { pendingWriteStarted = resolve; });
    let pendingWriteGate = new Promise<void>((resolve) => { releasePendingWrite = resolve; });

    const sessionCache = {
      sessionGet: async (key: string) => {
        const v = store.get(key);
        return v === undefined ? undefined : structuredClone(v);
      },
      sessionSet: async (key: string, value: any) => {
        if (holdNextPendingWrite && key === 'appActorChatPending.v1') {
          holdNextPendingWrite = false;
          pendingWriteStarted();
          await pendingWriteGate;
        }
        store.set(key, structuredClone(value));
      },
    };

    // 1) Hold first send at sessions.get: recovery must see the already-saved ID instead of idle,
    //    and a second send for the same tab, app and owner must not overwrite it or start a second turn.
    let sessionGets = 0;
    let firstSessionHeld!: () => void;
    let releaseFirstSession!: () => void;
    const firstSessionHeldPromise = new Promise<void>((resolve) => { firstSessionHeld = resolve; });
    const firstSessionGate = new Promise<void>((resolve) => { releaseFirstSession = resolve; });
    let actorCalls = 0;
    const { handler, sender } = makeHarness({
      sessionCache,
      sessions: {
        get: async () => {
          sessionGets += 1;
          if (sessionGets === 1) {
            firstSessionHeld();
            await firstSessionGate;
          }
          return { parentSessionId: 'owner-root' };
        },
      },
      messageActor: async () => {
        actorCalls += 1;
        return { ok: true, content: `turn-${actorCalls}` };
      },
      timeoutMs: 5_000,
    });

    const firstSend = handler({
      type: 'app/actor-chat', appId: 'app-1', message: 'Transfer once', operationId: 'op-held-session-1',
    }, sender);
    await firstSessionHeldPromise;

    const recoveredWhileHeld = await handler({
      type: 'app/actor-chat', appId: 'app-1', checkOnly: true, recoverPending: true,
    }, sender);
    expect(recoveredWhileHeld).toMatchObject({
      ok: false, outcomeKnown: false, status: 'pending', operationId: 'op-held-session-1',
    });

    // Attempting a second send for the same tab, app and owner while op-held-session-1 is unresolved
    // must be refused without overwriting the stored pending ID or calling messageActor.
    const dupWhileHeld = await handler({
      type: 'app/actor-chat', appId: 'app-1', message: 'Transfer once', operationId: 'op-held-session-dup',
    }, sender);
    expect(dupWhileHeld).toMatchObject({ ok: false, outcomeKnown: true });
    expect(actorCalls).toBe(0);

    releaseFirstSession();
    expect(await firstSend).toMatchObject({ ok: true, content: 'turn-1' });
    expect(actorCalls).toBe(1);

    // Even after the first turn succeeds, while unacknowledged it must not be replaced by a second send.
    const dupBeforeAck = await handler({
      type: 'app/actor-chat', appId: 'app-1', message: 'Transfer once', operationId: 'op-held-session-dup-2',
    }, sender);
    expect(dupBeforeAck).toMatchObject({ ok: false, outcomeKnown: true });
    expect(actorCalls).toBe(1);

    // Acknowledge op-held-session-1 so the scope clears cleanly.
    expect(await handler({
      type: 'app/actor-chat', appId: 'app-1', checkOnly: true, ackPending: true, operationId: 'op-held-session-1',
    }, sender)).toMatchObject({ ok: true, status: 'acknowledged', operationId: 'op-held-session-1' });

    // 2) Recovery waits for an in-flight pending-ID save for the same tab, app and owner before answering.
    holdNextPendingWrite = true;
    const inflightSend = handler({
      type: 'app/actor-chat', appId: 'app-1', message: 'Wait for save', operationId: 'op-inflight-save-1',
    }, sender);
    await pendingWriteStartedPromise;

    let recoveryResolved = false;
    const recoverPromise = handler({
      type: 'app/actor-chat', appId: 'app-1', checkOnly: true, recoverPending: true,
    }, sender).then((res) => { recoveryResolved = true; return res; });
    await new Promise((r) => setTimeout(r, 15));
    expect(recoveryResolved).toBe(false);

    releasePendingWrite();
    const recoveredAfterSave = await recoverPromise;
    expect(recoveredAfterSave).toMatchObject({
      ok: false, outcomeKnown: false, status: 'pending', operationId: 'op-inflight-save-1',
    });
    expect(await inflightSend).toMatchObject({ ok: true, content: 'turn-2' });
  });

  test('B27 save-before-start: a pending-ID write completing after handler timeout settles its receipt slot and never leaks capacity', async () => {
    const store = new Map<string, any>();
    let holdPendingWrite = false;
    let writeStarted!: () => void;
    let releaseWrite!: () => void;
    let writeStartedPromise!: Promise<void>;
    let writeGate!: Promise<void>;
    const armWriteHold = () => {
      holdPendingWrite = true;
      writeStartedPromise = new Promise<void>((resolve) => { writeStarted = resolve; });
      writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
    };
    const sessionCache = {
      sessionGet: async (key: string) => {
        const v = store.get(key);
        return v === undefined ? undefined : structuredClone(v);
      },
      sessionSet: async (key: string, value: any) => {
        if (holdPendingWrite && key === 'appActorChatPending.v1') {
          holdPendingWrite = false;
          writeStarted();
          await writeGate;
        }
        store.set(key, structuredClone(value));
      },
    };

    let actorCalls = 0;
    let clock = 5_000_000;
    const { handler, sender } = makeHarness({
      sessionCache,
      messageActor: async () => { actorCalls += 1; return { ok: true, content: 'delivered' }; },
      timeoutMs: 25,
      now: () => clock,
    });

    for (let i = 1; i <= 64; i += 1) {
      armWriteHold();
      const opId = `op-timeout-write-${i}`;
      const timedOut = await handler({
        type: 'app/actor-chat', appId: 'app-1', message: `Timed out ${i}`, operationId: opId,
      }, sender);
      expect(timedOut).toMatchObject({ ok: false, outcomeKnown: false, code: 'app-actor-chat-timeout' });
      await writeStartedPromise;
      releaseWrite();
      // Wait for post-timeout settlement via reload recovery.
      const recovered = await handler({
        type: 'app/actor-chat', appId: 'app-1', checkOnly: true, recoverPending: true,
      }, sender);
      expect(recovered).toEqual({ ok: true, status: 'idle', operationId: null });
      if (i === 1) {
        const status = await handler({
          type: 'app/actor-chat', appId: 'app-1', checkOnly: true, operationId: opId,
        }, sender);
        expect(status).toMatchObject({ ok: false, outcomeKnown: true, status: 'failed', operationId: opId });
      }
      clock += 100;
    }

    expect(actorCalls).toBe(0);
    expect(Object.keys(store.get('appActorChatPending.v1') ?? {})).toEqual([]);

    // Send 65 must succeed (no leaked claimed-but-unsettled receipt slots causing app_actor_chat_pending_limit).
    const send65 = await handler({
      type: 'app/actor-chat', appId: 'app-1', message: 'Send 65', operationId: 'op-timeout-write-65',
    }, sender);
    expect(send65).toEqual({ ok: true, content: 'delivered' });
    expect(actorCalls).toBe(1);
  });

  test('B27 storage-failure: Retry recovery checks both receipt and pending stores and stays blocked while either write fails', async () => {
    const store = new Map<string, any>();
    let failReceiptWrite = false;
    let failPendingWrite = false;
    const sessionCache = {
      sessionGet: async (key: string) => {
        const v = store.get(key);
        return v === undefined ? undefined : structuredClone(v);
      },
      sessionSet: async (key: string, value: any) => {
        if (failReceiptWrite && key === 'appActorChatReceipts.v1') throw new Error('receipt write failed');
        if (failPendingWrite && key === 'appActorChatPending.v1') throw new Error('pending write failed');
        store.set(key, structuredClone(value));
      },
    };

    let actorCalls = 0;
    const { handler, sender } = makeHarness({
      sessionCache,
      messageActor: async () => {
        actorCalls += 1;
        return { ok: true, content: `turn-${actorCalls}` };
      },
    });

    // 1) Reject only receipt writes while pending writes succeed.
    failReceiptWrite = true;
    const receiptBlocked = await handler({
      type: 'app/actor-chat', appId: 'app-1', message: 'Transfer once', operationId: 'op-receipt-fail-1',
    }, sender);
    expect(receiptBlocked).toMatchObject({ ok: false, outcomeKnown: false, error: 'app_actor_chat_storage_unavailable' });
    expect(actorCalls).toBe(0);

    // Retry recovery (with and without verifyStorageWrite) must stay blocked while receipt writes still fail.
    const retryWhileReceiptFails = await handler({
      type: 'app/actor-chat', appId: 'app-1', checkOnly: true, recoverPending: true, verifyStorageWrite: true,
    }, sender);
    expect(retryWhileReceiptFails).toMatchObject({
      ok: false, outcomeKnown: false, status: 'unknown', error: 'app_actor_chat_storage_unavailable', retryable: true,
    });
    const reloadWhileReceiptFails = await handler({
      type: 'app/actor-chat', appId: 'app-1', checkOnly: true, recoverPending: true,
    }, sender);
    expect(reloadWhileReceiptFails).toMatchObject({
      ok: false, outcomeKnown: false, status: 'unknown', error: 'app_actor_chat_storage_unavailable', retryable: true,
    });

    // Once receipt writes recover, Retry returns idle and the next send succeeds.
    failReceiptWrite = false;
    expect(await handler({
      type: 'app/actor-chat', appId: 'app-1', checkOnly: true, recoverPending: true, verifyStorageWrite: true,
    }, sender)).toEqual({ ok: true, status: 'idle', operationId: null });
    expect(await handler({
      type: 'app/actor-chat', appId: 'app-1', message: 'Transfer once', operationId: 'op-receipt-ok-1',
    }, sender)).toEqual({ ok: true, content: 'turn-1' });
    expect(await handler({
      type: 'app/actor-chat', appId: 'app-1', checkOnly: true, ackPending: true, operationId: 'op-receipt-ok-1',
    }, sender)).toEqual({ ok: true, status: 'acknowledged', operationId: 'op-receipt-ok-1' });
    expect(actorCalls).toBe(1);

    // 2) Reject only pending writes while receipt writes succeed.
    failPendingWrite = true;
    const pendingBlocked = await handler({
      type: 'app/actor-chat', appId: 'app-1', message: 'Transfer twice', operationId: 'op-pending-fail-1',
    }, sender);
    expect(pendingBlocked).toMatchObject({ ok: false, outcomeKnown: false, error: 'app_actor_chat_storage_unavailable' });
    expect(actorCalls).toBe(1);

    const retryWhilePendingFails = await handler({
      type: 'app/actor-chat', appId: 'app-1', checkOnly: true, recoverPending: true, verifyStorageWrite: true,
    }, sender);
    expect(retryWhilePendingFails).toMatchObject({
      ok: false, outcomeKnown: false, status: 'unknown', error: 'app_actor_chat_storage_unavailable', retryable: true,
    });

    failPendingWrite = false;
    expect(await handler({
      type: 'app/actor-chat', appId: 'app-1', checkOnly: true, recoverPending: true, verifyStorageWrite: true,
    }, sender)).toEqual({ ok: true, status: 'idle', operationId: null });
    expect(await handler({
      type: 'app/actor-chat', appId: 'app-1', message: 'Transfer twice', operationId: 'op-pending-ok-1',
    }, sender)).toEqual({ ok: true, content: 'turn-2' });
    expect(actorCalls).toBe(2);
  });

  test('B27 storage-failure: pending write held past timeout then rejected with successful rollback settles a final not-sent receipt', async () => {
    const store = new Map<string, any>();
    let holdPendingWrite = false;
    let pendingWriteStarted!: () => void;
    let rejectPendingWrite!: (err: Error) => void;
    let pendingWriteStartedPromise!: Promise<void>;
    let pendingWriteGate!: Promise<void>;
    const armHeldReject = () => {
      holdPendingWrite = true;
      pendingWriteStartedPromise = new Promise<void>((resolve) => { pendingWriteStarted = resolve; });
      pendingWriteGate = new Promise<void>((_resolve, reject) => { rejectPendingWrite = reject; });
    };
    const sessionCache = {
      sessionGet: async (key: string) => {
        const v = store.get(key);
        return v === undefined ? undefined : structuredClone(v);
      },
      sessionSet: async (key: string, value: any) => {
        if (holdPendingWrite && key === 'appActorChatPending.v1') {
          holdPendingWrite = false;
          pendingWriteStarted();
          await pendingWriteGate;
        }
        store.set(key, structuredClone(value));
      },
    };

    let actorCalls = 0;
    const makeWorker = (timeoutMs: number) => makeHarness({
      sessionCache,
      messageActor: async () => { actorCalls += 1; return { ok: true, content: 'should-not-run' }; },
      timeoutMs,
    });

    // Case A: UI timed out while handler timeout has not fired yet, then pending write rejects and rollback succeeds.
    {
      const { handler, sender } = makeWorker(5_000);
      armHeldReject();
      const sendPromise = handler({
        type: 'app/actor-chat', appId: 'app-1', message: 'Transfer once', operationId: 'op-held-reject-ui',
      }, sender);
      await pendingWriteStartedPromise;
      rejectPendingWrite(new Error('pending write failed'));
      const sendRes = await sendPromise;
      expect(sendRes).toMatchObject({ ok: false, outcomeKnown: false, error: 'app_actor_chat_storage_unavailable' });
      expect(actorCalls).toBe(0);

      // Status check on the same worker and on a restarted worker must both return a definite final failure.
      expect(await handler({
        type: 'app/actor-chat', appId: 'app-1', checkOnly: true, operationId: 'op-held-reject-ui',
      }, sender)).toMatchObject({ ok: false, outcomeKnown: true, status: 'failed', operationId: 'op-held-reject-ui' });

      const restarted = makeWorker(5_000);
      expect(await restarted.handler({
        type: 'app/actor-chat', appId: 'app-1', checkOnly: true, operationId: 'op-held-reject-ui',
      }, restarted.sender)).toMatchObject({ ok: false, outcomeKnown: true, status: 'failed', operationId: 'op-held-reject-ui' });
    }

    // Case B: Handler timeout fires while pending write is held, then pending write rejects and rollback succeeds.
    {
      const { handler, sender } = makeWorker(25);
      armHeldReject();
      const timedOut = await handler({
        type: 'app/actor-chat', appId: 'app-1', message: 'Transfer once', operationId: 'op-held-reject-handler',
      }, sender);
      expect(timedOut).toMatchObject({ ok: false, outcomeKnown: false, code: 'app-actor-chat-timeout' });
      await pendingWriteStartedPromise;
      rejectPendingWrite(new Error('pending write failed after timeout'));

      const status = await handler({
        type: 'app/actor-chat', appId: 'app-1', checkOnly: true, operationId: 'op-held-reject-handler',
      }, sender);
      expect(status).toMatchObject({ ok: false, outcomeKnown: true, status: 'failed', operationId: 'op-held-reject-handler' });
      expect(actorCalls).toBe(0);
    }
  });

  test('B27 storage-failure: failed pending write and failed rollback queue cleanup so 64 failures never leak toward the receipt cap', async () => {
    for (const mode of ['recover-each', 'next-write'] as const) {
      const store = new Map<string, any>();
      let failPendingWrite = false;
      let failNextReceiptRollback = false;
      const sessionCache = {
        sessionGet: async (key: string) => {
          const v = store.get(key);
          return v === undefined ? undefined : structuredClone(v);
        },
        sessionSet: async (key: string, value: any) => {
          if (failPendingWrite && key === 'appActorChatPending.v1') {
            failNextReceiptRollback = true;
            throw new Error('pending write failed');
          }
          if (failNextReceiptRollback && key === 'appActorChatReceipts.v1') {
            failNextReceiptRollback = false;
            throw new Error('receipt rollback failed');
          }
          store.set(key, structuredClone(value));
        },
      };

      let actorCalls = 0;
      let clock = 6_000_000;
      const { handler, sender } = makeHarness({
        sessionCache,
        messageActor: async () => {
          actorCalls += 1;
          return { ok: true, content: 'delivered-65' };
        },
        now: () => clock,
      });

      for (let i = 1; i <= 64; i += 1) {
        failPendingWrite = true;
        failNextReceiptRollback = false;
        const opId = `op-leak-${mode}-${i}`;
        const failed = await handler({
          type: 'app/actor-chat', appId: 'app-1', message: `Attempt ${i}`, operationId: opId,
        }, sender);
        expect(failed).toMatchObject({ ok: false, outcomeKnown: false, error: 'app_actor_chat_storage_unavailable' });
        failPendingWrite = false;
        failNextReceiptRollback = false;
        if (mode === 'recover-each') {
          const recovered = await handler({
            type: 'app/actor-chat', appId: 'app-1', checkOnly: true, recoverPending: true,
          }, sender);
          expect(recovered).toEqual({ ok: true, status: 'idle', operationId: null });
        }
        clock += 100;
      }

      expect(actorCalls).toBe(0);
      if (mode === 'recover-each') {
        const storedReceipts = store.get('appActorChatReceipts.v1') ?? {};
        const stillPending = Object.values(storedReceipts).filter((entry: any) => entry?.state === 'pending');
        expect(stillPending).toEqual([]);
      }

      // Send 65 must succeed without hitting app_actor_chat_pending_limit.
      const send65 = await handler({
        type: 'app/actor-chat', appId: 'app-1', message: 'Send 65', operationId: `op-leak-${mode}-65`,
      }, sender);
      expect(send65).toEqual({ ok: true, content: 'delivered-65' });
      expect(actorCalls).toBe(1);
    }
  });
});
