// @ts-check
// peerd-distributed/dht/transport.js — the DHT over the mesh (PROTOCOL §5.2).
//
// Binds a Kademlia node (dht/node.js) to the authenticated WebRTC mesh
// (transport/mesh.js). DHT RPCs ride ch=1 signed envelopes as request/response
// pairs correlated by a reqId. Because ch≠0 frames are link-local in the mesh
// (handle() requires env.from === link.did) and never forwarded, a DHT RPC is a
// point-to-point exchange between two directly-connected, mutually-authenticated
// peers — exactly the guarantee Kademlia-over-UDP lacks.
//
// THE reach problem (and why this is the right home for the DHT): a lookup must
// query routing-table contacts we may not currently hold a link to. Over UDP
// you just send a datagram; over WebRTC you must connect first. So rpc() ensures
// a link — reuse the mesh link if present, else `dial(contact)` (the base layer
// supplies the dialer: rendezvous / mesh-assisted signaling). This is exactly
// the per-hop connection cost the prior art warns about — which is why the DHT
// lives in the OFFSCREEN document (session-lifetime, shares the base connection
// pool) and not in a tab.

import { createDhtNode } from './node.js';

const CH_DHT = 1;
const REQ = 0;
const RESP = 1;

/**
 * @param {{
 *   mesh: any, identity: { did: string }, selfId: Uint8Array,
 *   store: any, providers?: any, dial?: (((contact: any, opts?: {signal?: AbortSignal}) => Promise<boolean>) & {retrieval?:ReturnType<typeof import('../transport/room-retrieval.js').createRoomRetrieval>,acquireLookup?:(contact:any,opts:{signal?:AbortSignal})=>Promise<{release:()=>void}>}) | null,
 *   timeoutMs?: number, now?: () => number, k?: number, alpha?: number,
 *   beforeGetProviders?: ((key: string) => Promise<void> | void) | null,
 * }} opts
 * @returns {{ node: any, detach: () => void }}
 */
export const attachDht = ({ mesh, identity, selfId, store, providers = null, dial = null, timeoutMs = 8000, now = Date.now, k, alpha, beforeGetProviders = null }) => {
  /** @type {Map<string, { did: string, resolve: (v: any) => void, timer: ReturnType<typeof setTimeout> }>} */
  const pending = new Map(); // reqId -> { resolve, timer }
  let reqSeq = 0;
  let closed = false;
  /** @type {Set<AbortController>} */
  const active = new Set();

  // The transport the node calls to query a contact. Ensures a link first.
  /**
   * @param {{ did: string }} contact
   * @param {any} msg
   */
  const rpc = async (contact, msg, { signal, traversal } = /** @type {{signal?: AbortSignal,traversal?:{acquireLookup:(contact:any,options:{signal?:AbortSignal})=>Promise<{release:()=>void}>}}} */ ({})) => {
    const did = contact.did;
    if (closed || signal?.aborted) throw new Error('dht: closed or cancelled');
    if (did === identity.did) throw new Error('dht: refusing to rpc self');
    const ac = new AbortController();
    active.add(ac);
    const cancel = () => ac.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    const reqId = `${identity.did.slice(-6)}:${++reqSeq}`;
    const timer = setTimeout(cancel, timeoutMs);
    const aborted = new Promise((_, reject) => {
      ac.signal.addEventListener('abort', () => reject(new Error('dht: rpc cancelled or timed out')), { once: true });
    });
    /** @type {{lease:{release:()=>void}|null}} */
    const owned = {lease:null};
    const run = async () => {
      if (!mesh.hasLink(did)&&msg?.t==='GET_PROVIDERS'&&dial?.retrieval) {
        try {
          const bytes=await dial.retrieval.read(did,{kind:'providers',hash:msg.key},ac.signal);
          ac.signal.throwIfAborted();
          return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
        } catch { ac.signal.throwIfAborted(); /* A legacy route may still permit a direct lookup. */ }
      }
      if (!mesh.hasLink(did)) {
        const acquireLookup = traversal?.acquireLookup ?? dial?.acquireLookup;
        if (acquireLookup) {
          owned.lease = await acquireLookup(contact, {signal:ac.signal});
          if (ac.signal.aborted) { owned.lease.release(); ac.signal.throwIfAborted(); }
        }
        else if (!dial || !(await dial(contact, { signal: ac.signal }))) throw new Error(`dht: no path to ${did.slice(-8)}`);
      }
      ac.signal.throwIfAborted();
      const env = await mesh.sign(CH_DHT, REQ, { reqId, msg });
      ac.signal.throwIfAborted();
      return new Promise((resolve, reject) => {
        pending.set(reqId, { did, resolve, timer });
        Promise.resolve(owned.lease ? mesh.sendLookup(did, env, {signal:ac.signal}) : mesh.send(did, env, { signal: ac.signal })).then((sent) => {
          if (!sent) reject(new Error('dht: link lost mid-send'));
        }, reject);
      });
    };
    try { return await Promise.race([aborted, run()]); }
    finally {
      clearTimeout(timer);
      pending.delete(reqId);
      signal?.removeEventListener('abort', cancel);
      active.delete(ac);
      ac.abort();
      owned.lease?.release();
    }
  };

  const node = createDhtNode({ identity, selfId, store, providers, rpc, beforeGetProviders, now, k, alpha, retainContact: (did) => mesh.hasLink(did) });

  const off = mesh.onEnvelope(async (/** @type {{ env: any, purpose?:string }} */ { env, purpose }) => {
    if (closed || env.ch !== CH_DHT || !env.body) return;
    if (env.typ === REQ) {
      // Serve it. env.from is the authenticated neighbour (mesh guaranteed it).
      // Backstop: a malformed frame must never throw out of this fire-and-forget
      // callback (unhandled rejection) nor black-hole the RESP — always answer.
      let resp;
      try { resp = await node.handle(env.from, env.body.msg); }
      catch { resp = { t: 'ERR', reason: 'handler-error' }; }
      const response = await mesh.sign(CH_DHT, RESP, { reqId: env.body.reqId, resp });
      if (purpose === 'lookup' || purpose === 'directory') await mesh.sendLookup(env.from, response);
      else await mesh.send(env.from, response);
    } else if (env.typ === RESP) {
      const p = pending.get(env.body.reqId);
      if (p && p.did === env.from) { clearTimeout(p.timer); pending.delete(env.body.reqId); p.resolve(env.body.resp); }
    }
  });

  return {
    node,
    detach() {
      closed = true;
      off();
      for (const ac of active) ac.abort();
      for (const p of pending.values()) clearTimeout(p.timer);
      pending.clear();
    },
  };
};
