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

    const preDispatchFail = makeHarness({
      sessionCache,
      ensureAppActorBinding: async () => null,
    });
    const failed = await preDispatchFail.handler({
      type: 'app/actor-chat', appId: 'app-1', message: 'Never dispatched', operationId: 'op-b27-pre-dispatch-fail',
    }, preDispatchFail.sender);
    expect(failed).toMatchObject({ ok: false, outcomeKnown: true });

    const matchedFailReceipt = await postDispatchReject.handler({
      type: 'app/actor-chat', appId: 'app-1', checkOnly: true, operationId: 'op-b27-pre-dispatch-fail',
    }, postDispatchReject.sender);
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

    // Bounded storage: TTL expiration and maxPending cap prevent unbounded growth.
    const worker2 = makeScopedHandler({
      messageActor: async () => { throw new Error('post-dispatch drop'); },
    });
    for (let i = 1; i <= 5; i += 1) {
      const appId = `app-cap-${i}`;
      const tabId = 100 + i;
      liveTabs.set(appId, { tabId, ownerRoot: 'owner-1' });
      const sender = { tab: { id: tabId, url: `chrome-extension://peerd/engine-tabs/app-tab/index.html#${appId}?owner=owner-1` } };
      await worker2({
        type: 'app/actor-chat', appId, message: `msg-${i}`, operationId: `op-cap-${i}`,
      }, sender);
      clock += 1000;
    }
    const capped = store.get('appActorChatPending.v1') ?? {};
    expect(Object.keys(capped).length).toBeLessThanOrEqual(3);

    // Advancing clock past receiptTtlMs expires remaining pending records and receipts.
    clock += 61_000;
    const latestSender = { tab: { id: 105, url: 'chrome-extension://peerd/engine-tabs/app-tab/index.html#app-cap-5?owner=owner-1' } };
    const afterTtl = await worker2({
      type: 'app/actor-chat', appId: 'app-cap-5', checkOnly: true, recoverPending: true,
    }, latestSender);
    expect(afterTtl).toEqual({ ok: true, status: 'idle', operationId: null });
    const checkExpiredReceipt = await worker2({
      type: 'app/actor-chat', appId: 'app-cap-5', checkOnly: true, operationId: 'op-cap-5',
    }, latestSender);
    expect(checkExpiredReceipt).toMatchObject({ ok: false, outcomeKnown: false, status: 'unknown', retryable: false });
  });
});
