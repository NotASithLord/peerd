// @ts-check
// Translate mesh calls and replies. The host checks consent and sends messages.
import { MESH_CLIENT_METHODS } from './mesh-methods.js';

/** A failed mesh op REJECTS like a thrown call, so `await mesh.call(...)` throws. */
export class MeshApiError extends Error {
  /** @param {string} message */
  constructor(message) { super(message); this.name = 'MeshApiError'; }
}

/** A did:key is the peer address (replaces A2A's HTTP url). Light shape check only —
 * the authoritative decode lives in the dweb identity module. @param {unknown} v */
const isDid = (v) => typeof v === 'string' && v.startsWith('did:key:') && v.length > 12;

/** @param {unknown} v @param {string} what */
const nonEmptyString = (v, what) => {
  if (typeof v !== 'string' || v.length === 0) throw new MeshApiError(`${what} must be a non-empty string`);
  return v;
};

/**
 * @typedef {{ op: string, toArgs: (a: any) => object, shape: (c: any) => any, signs?: boolean }} MeshMethodSpec
 */

// The host requires consent for methods that sign messages.
/** @type {Record<string, MeshMethodSpec>} */
const MESH_METHODS = {
  // Who's on the mesh right now — the live roster. Read.
  peers: {
    op: 'peers',
    toArgs: () => ({}),
    shape: (c) => Array.isArray(c?.peers) ? c.peers : [],
  },
  // Fetch a peer's Agent Card (capabilities), or null if it advertises none. Read.
  card: {
    op: 'card',
    toArgs: (a) => ({ did: isDid(a?.did) ? a.did : (() => { throw new MeshApiError('mesh.card(did): did must be a did:key'); })() }),
    shape: (c) => c?.card ?? null,
  },
  // Advertise MY agent's card so peers can discover what I can do. Signs.
  publishCard: {
    op: 'publishCard',
    toArgs: (a) => {
      const card = a?.card;
      if (!card || typeof card !== 'object' || typeof card.name !== 'string' || card.name.length === 0) {
        throw new MeshApiError('mesh.publishCard(card): card must be an object with a name');
      }
      return { card };
    },
    shape: (c) => ({ ok: c?.ok === true, ...(c?.did ? { did: c.did } : {}) }),
    signs: true,
  },
  // GenServer-shaped CALL — send a request-tagged DM and await one reply.
  // Timeout rejects, matching local actors.call rather than creating a second
  // request/reply convention for the remote heap.
  call: {
    op: 'ask',
    toArgs: (a) => {
      const did = isDid(a?.did) ? a.did : (() => { throw new MeshApiError('mesh.call(did, message): did must be a did:key'); })();
      const message = nonEmptyString(a?.message, 'mesh.call(did, message): message');
      const timeoutMs = typeof a?.timeoutMs === 'number' && a.timeoutMs > 0 ? Math.min(a.timeoutMs, 120_000) : undefined;
      return { did, message, ...(timeoutMs ? { timeoutMs } : {}) };
    },
    shape: (c) => {
      if (c?.timedOut) throw new MeshApiError('mesh.call: timed out awaiting peer reply');
      return { from: c?.from ?? null, reply: c?.reply ?? null };
    },
    signs: true,
  },
  // Genuine CAST — fire-and-forget with no reply promise beyond transport
  // admission. This is the place where OTP's cast vocabulary is semantically
  // honest; local actors deliberately expose no cast yet.
  cast: {
    op: 'send',
    toArgs: (a) => {
      const did = isDid(a?.did) ? a.did : (() => { throw new MeshApiError('mesh.cast(did, message): did must be a did:key'); })();
      const message = nonEmptyString(a?.message, 'mesh.cast(did, message): message');
      return { did, message };
    },
    shape: (c) => ({ sent: c?.ok === true, ...(c?.id ? { id: c.id } : {}) }),
    signs: true,
  },
  // Drain inbound DMs received DURING this run (a code loop can poll it). Read —
  // the durable inbound path is still the fenced actor wake; this is for a script
  // that wants to converse within one a2a_run. Returns [{ from, message, ts }].
  inbox: {
    op: 'inbox',
    toArgs: () => ({}),
    shape: (c) => Array.isArray(c?.messages) ? c.messages : [],
  },
  // The host keeps the conversation ID so later replies can wake the actor.
  converse: {
    op: 'converse',
    toArgs: (a) => {
      const did = isDid(a?.did) ? a.did : (() => { throw new MeshApiError('mesh.converse(did, message): did must be a did:key'); })();
      const message = nonEmptyString(a?.message, 'mesh.converse(did, message): message');
      const timeoutMs = typeof a?.timeoutMs === 'number' && a.timeoutMs > 0 ? Math.min(a.timeoutMs, 120_000) : undefined;
      return { did, message, ...(timeoutMs ? { timeoutMs } : {}) };
    },
    shape: (c) => ({ convId: c?.convId ?? null, from: c?.from ?? null, reply: c?.reply ?? null, ...(c?.timedOut ? { timedOut: true } : {}) }),
    signs: true,
  },
  // Send the next message with the same conversation ID.
  say: {
    op: 'say',
    toArgs: (a) => {
      const convId = nonEmptyString(a?.convId, 'mesh.say(convId, message): convId');
      const message = nonEmptyString(a?.message, 'mesh.say(convId, message): message');
      const timeoutMs = typeof a?.timeoutMs === 'number' && a.timeoutMs > 0 ? Math.min(a.timeoutMs, 120_000) : undefined;
      return { convId, message, ...(timeoutMs ? { timeoutMs } : {}) };
    },
    shape: (c) => ({ convId: c?.convId ?? null, from: c?.from ?? null, reply: c?.reply ?? null, ...(c?.timedOut ? { timedOut: true } : {}) }),
    signs: true,
  },
};

/** The method names — drives the worker stub + the lore. */
export const MESH_API_METHODS = Object.freeze(Object.keys(MESH_CLIENT_METHODS));

/** Names of the SIGNING methods; the SW gates these. */
export const MESH_SIGNING_METHODS = Object.freeze(
  MESH_API_METHODS.filter((name) => MESH_METHODS[name]?.signs === true),
);

/** Does this method sign as the user (emit onto the mesh)? Pure. @param {string} method */
export const meshMethodSigns = (method) => MESH_METHODS[method]?.signs === true;

/**
 * Translate a `mesh.<method>(args)` call into a gated mesh OP + validated args.
 * Throws MeshApiError on an unknown method or bad args (rejects the worker call).
 * @param {{ method?: string, args?: any }} call
 * @returns {{ op: string, args: object, signs: boolean }}
 */
export const meshCallToOp = (call) => {
  const method = call?.method;
  const spec = typeof method === 'string' && Object.hasOwn(MESH_METHODS, method) ? MESH_METHODS[method] : undefined;
  const declared = MESH_CLIENT_METHODS[String(method)];
  if (!spec || !declared || declared.op !== spec.op) {
    throw new MeshApiError(`unknown mesh method: ${String(method)}`);
  }
  return { op: spec.op, args: spec.toArgs(call?.args ?? {}), signs: spec.signs === true };
};

/**
 * Shape a completed mesh op's result back into the client return value. Throws
 * MeshApiError when the op reported failure (so the awaited call rejects).
 * @param {string} method @param {{ ok?: boolean, error?: string } & Record<string, any>} opResult
 */
export const shapeMeshResult = (method, opResult) => {
  const spec = MESH_METHODS[method];
  if (!spec) throw new MeshApiError(`unknown mesh method: ${String(method)}`);
  if (!opResult || opResult.ok !== true) {
    throw new MeshApiError(opResult?.error ?? `mesh.${method} failed`);
  }
  return spec.shape(opResult);
};
