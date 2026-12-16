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
});
