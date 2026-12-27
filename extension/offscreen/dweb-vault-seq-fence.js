// @ts-check
// Connection-scoped worker vault sequence fence and non-extractable Ed25519
// signing identity wrapper for the offscreen dweb host.

import { usableDwebSigningKey } from '/shared/dweb-signing-key.js';

/** @param {unknown} value @returns {Uint8Array|null} */
const asPubKey32 = (value) => {
  if (value instanceof Uint8Array && value.byteLength === 32) return value;
  if (ArrayBuffer.isView(value) && value.byteLength === 32) {
    return new Uint8Array(value.buffer, value.byteOffset, 32);
  }
  return null;
};

/**
 * Build a signing identity from a verified non-extractable IDB key record.
 *
 * @param {import('/shared/dweb-signing-key.js').DwebSigningKeyRecord} record
 * @param {{ subtle?: SubtleCrypto }} [options]
 * @returns {import('/shared/dweb-signing-key.js').SigningIdentity}
 */
export const identityFromSigningKeyRecord = (record, { subtle = crypto.subtle } = {}) => {
  if (!usableDwebSigningKey(record)) throw new Error('dweb-signing-key-invalid');
  const publicKey = new Uint8Array(asPubKey32(record.publicKey) ?? new Uint8Array(0));
  const privateKey = record.privateKey;
  const did = record.did;
  return {
    did,
    publicKey,
    sign: async (bytes) => new Uint8Array(
      await subtle.sign({ name: 'Ed25519' }, privateKey, /** @type {BufferSource} */ (bytes)),
    ),
  };
};

/**
 * Scope vault lock/unlock sequence numbers to one authenticated worker custody
 * port handshake. Only the current port handshake establishes authority; locks
 * may restrict work before that handshake without establishing a connection ID,
 * and unlocks are rejected until a handshake succeeds.
 */
export const createWorkerVaultSeqFence = () => {
  /** @type {string | null} */
  let connectionId = null;
  let lastSeq = 0;
  let lastWasLock = false;
  /** @type {Map<string, number>} */
  const pendingLocks = new Map();

  const onDisconnect = () => {
    connectionId = null;
    lastSeq = 0;
    lastWasLock = false;
    pendingLocks.clear();
  };

  /**
   * Apply a handshake reply received over the currently authenticated custody port.
   * @param {{ connectionId?: unknown, lockSeq?: unknown, locked?: unknown }} reply
   */
  const acceptHandshake = (reply) => {
    const conn = typeof reply?.connectionId === 'string' && reply.connectionId ? reply.connectionId : null;
    const seq = Number.isSafeInteger(reply?.lockSeq) && /** @type {number} */ (reply.lockSeq) >= 0
      ? /** @type {number} */ (reply.lockSeq) : null;
    if (!conn || seq === null) return { accepted: false, stale: true, conflict: false, connectionId, seq: lastSeq };
    const unlocked = reply?.locked === false;
    const pendingSeq = pendingLocks.get(conn);
    if (pendingSeq !== undefined && (seq < pendingSeq || (unlocked && seq === pendingSeq))) {
      return { accepted: false, stale: true, conflict: true, connectionId, seq: lastSeq };
    }
    if (connectionId !== conn) {
      connectionId = conn;
      lastSeq = pendingSeq !== undefined ? Math.max(seq, pendingSeq) : seq;
      lastWasLock = !unlocked;
      pendingLocks.clear();
      return { accepted: true, connectionId, seq: lastSeq };
    }
    if (seq < lastSeq || (lastWasLock && unlocked && seq === lastSeq)) {
      return { accepted: false, stale: true, conflict: true, connectionId, seq: lastSeq };
    }
    lastSeq = seq;
    lastWasLock = !unlocked;
    pendingLocks.delete(conn);
    return { accepted: true, connectionId, seq: lastSeq };
  };

  /**
   * Validate a `vault-unlocked` notification against the active connection.
   * Rejects every unlock until a port handshake establishes authority.
   * @param {{ connectionId?: unknown, lockSeq?: unknown }} msg
   */
  const acceptUnlock = (msg) => {
    const conn = typeof msg?.connectionId === 'string' && msg.connectionId ? msg.connectionId : null;
    const seq = Number.isSafeInteger(msg?.lockSeq) && /** @type {number} */ (msg.lockSeq) >= 0
      ? /** @type {number} */ (msg.lockSeq) : null;
    if (connectionId === null || !conn || connectionId !== conn) {
      return { accepted: false, stale: true };
    }
    if (seq === null || seq <= lastSeq) {
      return { accepted: false, stale: true };
    }
    lastSeq = seq;
    lastWasLock = false;
    return { accepted: true, connectionId, seq: lastSeq };
  };

  /**
   * Validate a `vault-locked` notification. Before a port handshake establishes
   * authority, keep the highest pending lock per connection without granting it
   * authority. Once established, only locks for the active connection are accepted.
   * @param {{ connectionId?: unknown, lockSeq?: unknown }} msg
   */
  const acceptLock = (msg) => {
    const conn = typeof msg?.connectionId === 'string' && msg.connectionId ? msg.connectionId : null;
    const seq = Number.isSafeInteger(msg?.lockSeq) && /** @type {number} */ (msg.lockSeq) >= 0
      ? /** @type {number} */ (msg.lockSeq) : null;
    if (connectionId === null) {
      if (conn && seq !== null) {
        const prev = pendingLocks.get(conn);
        if (prev !== undefined && seq < prev) {
          return { accepted: false, stale: true };
        }
        if (pendingLocks.size >= 8 && !pendingLocks.has(conn)) pendingLocks.clear();
        pendingLocks.set(conn, prev !== undefined ? Math.max(prev, seq) : seq);
        return { accepted: true, connectionId: conn, seq };
      }
      return { accepted: true, connectionId: null, seq: seq ?? 0 };
    }
    if (!conn || connectionId !== conn) {
      return { accepted: false, stale: true };
    }
    if (seq !== null && seq < lastSeq) {
      return { accepted: false, stale: true };
    }
    lastSeq = seq !== null ? seq : lastSeq + 1;
    lastWasLock = true;
    return { accepted: true, connectionId, seq: lastSeq };
  };

  /** @param {string | null} expectedConn @param {number} expectedSeq */
  const isCurrent = (expectedConn, expectedSeq) =>
    connectionId !== null && connectionId === expectedConn && lastSeq === expectedSeq;

  return Object.freeze({
    onDisconnect,
    acceptHandshake,
    acceptUnlock,
    acceptLock,
    isCurrent,
    snapshot: () => ({ connectionId, lastSeq }),
  });
};
