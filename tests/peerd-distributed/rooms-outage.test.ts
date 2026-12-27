import { describe, expect, test } from 'bun:test';
import { generateIdentity } from '../../extension/peerd-distributed/identity/keypair.js';
import { joinRoom } from '../../extension/peerd-distributed/transport/rooms.js';

describe('B11: room rendezvous sustained outage transitions to down and recovers', () => {
  test('stays connecting during short failure, reports down past outage window, and recovers via reconnectNow', async () => {
    const identity = await generateIdentity();
    let clock = 10_000;
    const scheduled: Array<{ id: number; at: number; fn: () => void }> = [];
    let nextTimerId = 1;
    const timers = {
      setTimeout: (fn: () => void, ms: number) => {
        const id = nextTimerId++;
        scheduled.push({ id, at: clock + ms, fn });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: (id: ReturnType<typeof setTimeout> | undefined) => {
        const idx = scheduled.findIndex((item) => item.id === (id as unknown as number));
        if (idx >= 0) scheduled.splice(idx, 1);
      },
      setInterval: (() => 0) as unknown as typeof setInterval,
      clearInterval: (() => {}) as unknown as typeof clearInterval,
    };

    let shouldFail = true;
    let attempts = 0;

    class FakeWS {
      readyState = 0;
      bufferedAmount = 0;
      onerror: ((ev?: any) => void) | null = null;
      onclose: ((ev?: any) => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      constructor(_url: string) {
        attempts += 1;
        queueMicrotask(() => {
          if (shouldFail) {
            this.readyState = 3;
            this.onerror?.(new Error('connection refused'));
            this.onclose?.({ code: 1006 });
          } else {
            this.readyState = 1;
            this.onmessage?.({ data: JSON.stringify({ t: 'room', self: 'self-id', members: [] }) });
          }
        });
      }
      send(_raw: string) {}
      close() {
        this.readyState = 3;
      }
    }

    const statuses: string[] = [];
    const room = await joinRoom({
      roomId: 'outage-room',
      identity,
      url: 'wss://bootstrap.example/rendezvous',
      WebSocket: FakeWS as unknown as typeof WebSocket,
      awaitInitialRendezvous: false,
      now: () => clock,
      timers,
      transport: {
        name: 'noop',
        canReach: () => 0,
        connect: async () => { throw new Error('unused'); },
        accept: async () => { throw new Error('unused'); },
      },
    });
    const off = room.onStatus(({ rendezvous }) => statuses.push(rendezvous));

    const flush = async () => {
      for (let i = 0; i < 8; i++) await Promise.resolve();
    };

    try {
      await flush();
      // First failure at t=10_000 (downMs=0 < 60_000) stays 'connecting'.
      expect(attempts).toBe(1);
      expect(room.rendezvous()).toBe('connecting');

      // Advance 65s and fire the scheduled reconnect -> downMs >= 60_000 -> sustained outage ('down').
      clock += 65_000;
      const pending = scheduled.splice(0);
      for (const item of pending) item.fn();
      await flush();
      expect(attempts).toBe(2);
      expect(room.rendezvous()).toBe('down');
      expect(statuses).toContain('down');

      // Service returns; reconnectNow triggers immediate reconnect without waiting for backoff.
      shouldFail = false;
      (room as any).reconnectNow?.();
      await flush();
      expect(attempts).toBe(3);
      expect(room.rendezvous()).toBe('up');
    } finally {
      off();
      room.leave();
    }
  });
});
