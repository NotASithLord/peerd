// @ts-check
// The service worker needs only the operation names.
/** @type {Readonly<Record<string, string>>} */
export const MESH_OPERATIONS = Object.freeze({
  peers: 'peers', card: 'card', publishCard: 'publishCard',
  call: 'ask', cast: 'send', inbox: 'inbox',
  converse: 'converse', say: 'say',
});
