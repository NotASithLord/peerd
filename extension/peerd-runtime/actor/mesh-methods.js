// @ts-check
// why: The service worker checks mesh operations at startup. It does not need the other clients.
/** @type {Readonly<Record<string, import('./capability-manifest.js').CodeMethod>>} */
export const MESH_CLIENT_METHODS = Object.freeze({
  peers: { op: 'peers', signature: 'peers()', effect: 'read', worker: "() => meshCall('peers', {})" },
  card: { op: 'card', signature: 'card(did)', effect: 'read', worker: "(did) => meshCall('card', { did })" },
  publishCard: { op: 'publishCard', signature: 'publishCard(card)', effect: 'write', worker: "(card) => meshCall('publishCard', { card })" },
  call: { op: 'ask', signature: 'call(did, message, options?)', effect: 'write', worker: "(did, message, options) => meshCall('call', { did, message, timeoutMs: options && options.timeoutMs })" },
  cast: { op: 'send', signature: 'cast(did, message)', effect: 'write', worker: "(did, message) => meshCall('cast', { did, message })" },
  inbox: { op: 'inbox', signature: 'inbox()', effect: 'read', worker: "() => meshCall('inbox', {})" },
  converse: { op: 'converse', signature: 'converse(did, message, options?)', effect: 'write', worker: "(did, message, options) => meshCall('converse', { did, message, timeoutMs: options && options.timeoutMs })" },
  say: { op: 'say', signature: 'say(conversationId, message, options?)', effect: 'write', worker: "(conversationId, message, options) => meshCall('say', { convId: conversationId, message, timeoutMs: options && options.timeoutMs })" },
});
