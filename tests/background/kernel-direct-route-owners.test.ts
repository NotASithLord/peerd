import { describe, expect, test } from 'bun:test';
import {
  makeKernelAppActorChatRoutes,
} from '../../extension/background/kernel-direct-route-owners.js';

describe('kernel direct route owners', () => {
  test('accepts the controller-owned App chat relay without rebuilding actor custody', async () => {
    const seen: any[] = [];
    const routes = makeKernelAppActorChatRoutes({
      isAllowed: () => true,
      load: async () => ({
        appActorChat: async (message: any, sender: any) => {
          seen.push({ message, sender });
          return { ok: true };
        },
      }),
    });
    const sender = { tab: { id: 3 } };
    expect(await routes['app/actor-chat']({ appId: 'app-1' }, sender))
      .toEqual({ ok: true });
    expect(seen).toHaveLength(1);
  });
  test('App-native chat refuses provenance before loading', async () => {
    let loads = 0;
    const blocked = makeKernelAppActorChatRoutes({
      isAllowed: () => false,
      load: async () => { loads += 1; return {}; },
    });
    expect(await blocked['app/actor-chat']({ type: 'app/actor-chat' }, {}))
      .toEqual({ ok: false, error: 'app_actor_chat_unauthorized', outcomeKnown: true });
    expect(loads).toBe(0);
  });
  test('App-native chat fails closed when the loaded runtime omits its owner', async () => {
    const routes = makeKernelAppActorChatRoutes({
      isAllowed: () => true,
      load: async () => ({}),
    });
    await expect(routes['app/actor-chat']({}, {})).rejects.toMatchObject({
      code: 'kernel-route-owner-load-failed', outcomeKnown: true, phase: 'startup',
    });
  });
  test('App-native chat captures lock at entry so a locked request never runs after a later unlock', async () => {
    let locked = true;
    let calls = 0;
    let releaseLoad!: () => void;
    const routes = makeKernelAppActorChatRoutes({
      isAllowed: () => true,
      captureUnlockAuthority: () => {
        const wasLocked = locked;
        return () => !wasLocked;
      },
      load: async () => {
        await new Promise<void>((resolve) => { releaseLoad = resolve; });
        return {
          appActorChat: async () => { calls += 1; return { ok: true }; },
        };
      },
    });
    const refused = await routes['app/actor-chat']({ appId: 'app-1' }, { tab: { id: 3 } });
    expect(refused).toEqual({ ok: false, error: 'vault-locked', outcomeKnown: true });
    expect(calls).toBe(0);
    // Explicit unlockedAtEntry: false from demand-route capture also refuses even if vault later unlocked.
    locked = false;
    const capturedRefused = await routes['app/actor-chat'](
      { appId: 'app-1' }, { tab: { id: 3 } }, { unlockedAtEntry: false },
    );
    expect(capturedRefused).toEqual({ ok: false, error: 'vault-locked', outcomeKnown: true });
    expect(calls).toBe(0);
    // Unlocked request proceeds normally once loader finishes.
    const allowedPromise = routes['app/actor-chat'](
      { appId: 'app-1' }, { tab: { id: 3 } }, { unlockedAtEntry: true },
    );
    await Promise.resolve();
    releaseLoad();
    expect(await allowedPromise).toEqual({ ok: true });
    expect(calls).toBe(1);
  });
});
