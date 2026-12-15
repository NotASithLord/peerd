// @ts-check
// Non-extractable Ed25519 signing key stored in IndexedDB so already-shared
// apps can keep reseeding and announcing while the vault is locked.
//
// why Rung 2 of the Credential Ladder: the private key handle is imported with
// `extractable: false`, so no in-origin code or storage scrape can export raw
// private bytes. Permanent identities are created only in the unlocked vault
// and mirrored here so backup always finds the root seed in the vault. While
// locked, the node keeps running as the owner while new user-initiated
// publications require unlock in place.

import { encodeDidKey } from './address/did.js';
import { base64ToBytes } from './cold-util.js';

export const DWEB_SIGNING_KEY_STORE = 'vault';
export const DWEB_SIGNING_KEY_ID = 'dweb.signing-key.v1';
export const DWEB_SIGNING_KEY_SYNC_KEY = 'dweb.signing-key.sync.v1';
export const DWEB_VAULT_IDENTITY_SECRET = 'distributed/identity/v1';

// RFC 5958 PKCS#8 prefix for a raw 32-byte Ed25519 seed (48 bytes total).
const PKCS8_ED25519_PREFIX = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06,
  0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);
const TEXT_ENCODER = new TextEncoder();
const SELF_PROOF = TEXT_ENCODER.encode('peerd/dweb-signing-key-proof/v1');

/**
 * @typedef {{
 *   key: typeof DWEB_SIGNING_KEY_ID,
 *   v: 1,
 *   did: string,
 *   publicKey: Uint8Array,
 *   privateKey: CryptoKey,
 *   createdAt: number,
 *   source: 'vault-migrated' | 'vault-adopted',
 * }} DwebSigningKeyRecord
 */

/**
 * @typedef {{
 *   did: string,
 *   publicKey: Uint8Array,
 *   sign: (bytes: Uint8Array) => Promise<Uint8Array>,
 * }} SigningIdentity
 */

/** @param {unknown} value @returns {Uint8Array|null} */
const asPubKey32 = (value) => {
  if (value instanceof Uint8Array && value.byteLength === 32) return value;
  if (ArrayBuffer.isView(value) && value.byteLength === 32) {
    return new Uint8Array(value.buffer, value.byteOffset, 32);
  }
  return null;
};

/** @param {unknown} key @returns {key is CryptoKey} */
export const usableEd25519PrivateKey = (key) => {
  if (typeof CryptoKey === 'undefined' || !(key instanceof CryptoKey)) return false;
  return key.type === 'private'
    && key.extractable === false
    && /** @type {any} */ (key.algorithm)?.name === 'Ed25519';
};

/** @param {unknown} record @returns {record is DwebSigningKeyRecord} */
export const usableDwebSigningKey = (record) => {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  const r = /** @type {Record<string, unknown>} */ (record);
  if (r.key !== DWEB_SIGNING_KEY_ID || r.v !== 1 || typeof r.did !== 'string') return false;
  if (r.source !== 'vault-migrated' && r.source !== 'vault-adopted') return false;
  if (!usableEd25519PrivateKey(r.privateKey)) return false;
  const pub = asPubKey32(r.publicKey);
  if (!pub) return false;
  try { return encodeDidKey(pub) === r.did; }
  catch { return false; }
};

/**
 * Prove that a stored non-extractable private key actually signs for its
 * recorded public key (and expected DID when provided) before reuse.
 *
 * @param {unknown} record
 * @param {{ expectedDid?: string | null, subtle?: SubtleCrypto }} [options]
 * @returns {Promise<boolean>}
 */
export const verifyDwebSigningKey = async (
  record,
  { expectedDid = null, subtle = crypto.subtle } = {},
) => {
  if (!usableDwebSigningKey(record)) return false;
  if (typeof expectedDid === 'string' && expectedDid && record.did !== expectedDid) return false;
  const pub = asPubKey32(record.publicKey);
  if (!pub) return false;
  try {
    const verifyKey = await subtle.importKey(
      'raw', new Uint8Array(pub), { name: 'Ed25519' }, true, ['verify'],
    );
    const sig = await subtle.sign({ name: 'Ed25519' }, record.privateKey, SELF_PROOF);
    return await subtle.verify({ name: 'Ed25519' }, verifyKey, sig, SELF_PROOF);
  } catch {
    return false;
  }
};

/**
 * Import an existing base64 Ed25519 seed+pub pair into a non-extractable
 * CryptoKey record, proving seed/pub consistency before returning.
 *
 * @param {{
 *   seed: string,
 *   pub: string,
 *   source?: 'vault-migrated' | 'vault-adopted',
 *   subtle?: SubtleCrypto,
 *   now?: () => number,
 * }} input
 * @returns {Promise<DwebSigningKeyRecord>}
 */
export const importSigningKeyFromMaterial = async ({
  seed, pub, source = 'vault-migrated', subtle = crypto.subtle, now = Date.now,
}) => {
  if (typeof seed !== 'string' || typeof pub !== 'string') {
    throw new Error('dweb-signing-key-material-invalid');
  }
  const seedBytes = base64ToBytes(seed);
  const publicKey = base64ToBytes(pub);
  const pkcs8 = new Uint8Array(PKCS8_ED25519_PREFIX.length + 32);
  /** @type {CryptoKey} */
  let privateKey;
  try {
    if (seedBytes.byteLength !== 32) throw new Error('dweb-signing-key-seed-invalid');
    if (publicKey.byteLength !== 32) throw new Error('dweb-signing-key-pubkey-invalid');
    pkcs8.set(PKCS8_ED25519_PREFIX, 0);
    pkcs8.set(seedBytes, PKCS8_ED25519_PREFIX.length);
    privateKey = await subtle.importKey('pkcs8', pkcs8, { name: 'Ed25519' }, false, ['sign']);
  } finally {
    seedBytes.fill(0);
    pkcs8.fill(0);
  }
  if (!usableEd25519PrivateKey(privateKey)) {
    throw new Error('dweb-signing-key-not-non-extractable');
  }
  /** @type {DwebSigningKeyRecord} */
  const record = {
    key: DWEB_SIGNING_KEY_ID,
    v: 1,
    did: encodeDidKey(publicKey),
    publicKey,
    privateKey,
    createdAt: now(),
    source,
  };
  if (!await verifyDwebSigningKey(record, { subtle })) {
    throw new Error('dweb-signing-key-seed-pub-mismatch');
  }
  return record;
};

/**
 * Load an already-migrated/adopted signing key for locked operation only when
 * the profile proves both a vault seed and a matching ready sync marker.
 * Never mints a permanent identity while locked.
 *
 * @param {{
 *   idb: { get: (store: string, key: string) => Promise<any> },
 *   kv?: { get: (key: string) => Promise<any> } | null,
 *   hasVaultSeed?: boolean,
 *   subtle?: SubtleCrypto,
 * }} deps
 */
export const loadVerifiedMigratedSigningKey = async ({
  idb, kv = null, hasVaultSeed = false, subtle = crypto.subtle,
}) => {
  if (hasVaultSeed !== true) {
    return { record: null, reason: 'no-vault-seed' };
  }
  const syncState = kv ? await kv.get(DWEB_SIGNING_KEY_SYNC_KEY) : null;
  if (syncState?.status === 'pending') {
    return { record: null, reason: 'sync-pending' };
  }
  const expectedDid = syncState?.status === 'ready' && typeof syncState.did === 'string' && syncState.did
    ? syncState.did : null;
  if (!expectedDid) {
    return { record: null, reason: 'sync-not-ready' };
  }
  const existing = await idb.get(DWEB_SIGNING_KEY_STORE, DWEB_SIGNING_KEY_ID);
  if (!await verifyDwebSigningKey(existing, { expectedDid, subtle })) {
    return { record: null, reason: 'sync-mismatch' };
  }
  return { record: /** @type {DwebSigningKeyRecord} */ (existing), reason: 'ok' };
};

/**
 * One-time idempotent migration on vault unlock: import the vault root seed
 * into a non-extractable IDB handle while preserving the encrypted seed in the
 * vault for portable backup and self-device enrollment.
 *
 * @param {{
 *   vault: { isLocked: () => boolean, getSecret: (name: string) => Promise<string | null> },
 *   idb: { get: (store: string, key: string) => Promise<any>, put: (store: string, row: any) => Promise<any> },
 *   kv?: { get: (key: string) => Promise<any>, set: (key: string, value: any) => Promise<any> } | null,
 *   subtle?: SubtleCrypto,
 *   now?: () => number,
 * }} deps
 */
export const migrateVaultIdentityToIdb = async ({
  vault, idb, kv = null, subtle = crypto.subtle, now = Date.now,
}) => {
  if (vault.isLocked()) return { migrated: false, reason: 'vault-locked' };
  const stored = await vault.getSecret(DWEB_VAULT_IDENTITY_SECRET);
  if (!stored) return { migrated: false, reason: 'no-vault-identity' };
  const parsed = JSON.parse(stored);
  const pubBytes = base64ToBytes(parsed.pub);
  const expectedDid = encodeDidKey(pubBytes);
  const existing = await idb.get(DWEB_SIGNING_KEY_STORE, DWEB_SIGNING_KEY_ID);
  if (await verifyDwebSigningKey(existing, { expectedDid, subtle })) {
    await kv?.set(DWEB_SIGNING_KEY_SYNC_KEY, { status: 'ready', did: expectedDid });
    return { migrated: false, reason: 'already-migrated', did: expectedDid };
  }
  await kv?.set(DWEB_SIGNING_KEY_SYNC_KEY, { status: 'pending', did: expectedDid });
  const record = await importSigningKeyFromMaterial({
    seed: parsed.seed,
    pub: parsed.pub,
    source: 'vault-migrated',
    subtle,
    now,
  });
  await idb.put(DWEB_SIGNING_KEY_STORE, record);
  const storedAfter = await idb.get(DWEB_SIGNING_KEY_STORE, DWEB_SIGNING_KEY_ID);
  if (!await verifyDwebSigningKey(storedAfter, { expectedDid: record.did, subtle })) {
    throw new Error('dweb-signing-key-verify-after-write-failed');
  }
  await kv?.set(DWEB_SIGNING_KEY_SYNC_KEY, { status: 'ready', did: record.did });
  return { migrated: true, did: record.did };
};

/**
 * Keep the IDB signing key synchronized when a portable identity capsule is
 * created, adopted, or replaced while the vault is unlocked. Marks signing
 * unavailable until both stores agree and verifies the stored key before reuse.
 *
 * @param {{
 *   materialJson: string,
 *   idb: { get?: (store: string, key: string) => Promise<any>, put: (store: string, row: any) => Promise<any> },
 *   kv?: { set: (key: string, value: any) => Promise<any> } | null,
 *   source?: 'vault-migrated' | 'vault-adopted',
 *   subtle?: SubtleCrypto,
 *   now?: () => number,
 * }} deps
 */
export const syncAdoptedIdentityToIdb = async ({
  materialJson, idb, kv = null, source = 'vault-adopted', subtle = crypto.subtle, now = Date.now,
}) => {
  const parsed = JSON.parse(materialJson);
  const pubBytes = base64ToBytes(parsed.pub);
  const expectedDid = encodeDidKey(pubBytes);
  if (typeof idb.get === 'function') {
    const existing = await idb.get(DWEB_SIGNING_KEY_STORE, DWEB_SIGNING_KEY_ID);
    if (await verifyDwebSigningKey(existing, { expectedDid, subtle })) {
      await kv?.set(DWEB_SIGNING_KEY_SYNC_KEY, { status: 'ready', did: expectedDid });
      return /** @type {DwebSigningKeyRecord} */ (existing);
    }
  }
  await kv?.set(DWEB_SIGNING_KEY_SYNC_KEY, { status: 'pending', did: expectedDid });
  const record = await importSigningKeyFromMaterial({
    seed: parsed.seed,
    pub: parsed.pub,
    source,
    subtle,
    now,
  });
  await idb.put(DWEB_SIGNING_KEY_STORE, record);
  if (typeof idb.get === 'function') {
    const storedAfter = await idb.get(DWEB_SIGNING_KEY_STORE, DWEB_SIGNING_KEY_ID);
    if (!await verifyDwebSigningKey(storedAfter, { expectedDid: record.did, subtle })) {
      throw new Error('dweb-signing-key-verify-after-write-failed');
    }
  }
  await kv?.set(DWEB_SIGNING_KEY_SYNC_KEY, { status: 'ready', did: record.did });
  return record;
};
