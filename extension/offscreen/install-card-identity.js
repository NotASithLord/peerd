// @ts-check
import { normalizeAppRuntime, appRuntimeVerdict } from '/shared/app-runtime.js';
import { cardArtWellFormed } from '/shared/app-art.js';
// Bind an install to the discovery card the local host actually heard.

/**
 * A discovery head carries the same manifest hash twice: as `version_id` and
 * inside its `peerd://` content address. Keep the check local to this boundary
 * module so the Store package still has no static distributed-module edge.
 * @param {any} row
 */
const hasConsistentVersionAddress = (row) => {
  const uri = row?.head?.content_addr;
  const versionId = row?.head?.version_id;
  if (typeof uri !== 'string' || !uri.startsWith('peerd://')
      || typeof versionId !== 'string' || !/^[a-f0-9]{64}$/.test(versionId)) return false;
  let rest = uri.slice('peerd://'.length);
  if (rest.startsWith('did:')) {
    const slash = rest.indexOf('/');
    if (slash < 0) return false;
    rest = rest.slice(slash + 1);
  }
  const [addressedHash] = rest.split('/');
  return addressedHash === versionId;
};

/**
 * The art hashes a signed card claims, or null. No picture bytes: a card of
 * an app that is not on this computer never gives a picture to show.
 * @param {unknown} art
 * @returns {import('/shared/app-art.js').CardArt | null}
 */
export const heardCardArt = (art) => {
  if (!cardArtWellFormed(art)) return null;
  /** @type {import('/shared/app-art.js').CardArt} */
  const clean = {};
  for (const kind of /** @type {const} */ (['icon', 'preview'])) {
    const entry = art[kind];
    if (entry) clean[kind] = { sha256: entry.sha256, size: entry.size, type: entry.type };
  }
  return clean;
};

/**
 * Convert one verified discovery row into the Library/update view. A signed
 * but internally inconsistent card is omitted rather than becoming a
 * perpetual false update prompt.
 * @param {any} row
 * @returns {any | null}
 */
export const discoveredAppFromRow = (row) => hasConsistentVersionAddress(row) ? ({
  dwapp_id: row.dwapp_id,
  slug: row.slug ?? null,
  name: row.name,
  description: row.description ?? '',
  basedOn: row.based_on ? {
    publisher: row.based_on.publisher, dwappId: row.based_on.dwapp_id,
    versionId: row.based_on.version_id ?? null,
  } : null,
  changes: row.changes ?? '',
  sharedAt: Number.isSafeInteger(row.head.created) && row.head.created >= 0 ? row.head.created : null,
  size: row.head.size,
  ...(row.head.runtime !== undefined ? { runtime: normalizeAppRuntime(row.head.runtime) } : {}),
  runtimeCompatibility: appRuntimeVerdict(row.head.runtime),
  includes_wasm: typeof row.head.includes_wasm === 'boolean' ? row.head.includes_wasm : null,
  // Only the host-owned row field is projected; signed head metadata cannot
  // assert local retrieval history.
  retrieval: row.retrieval?.outcome === 'no-provider-found'
    && Number.isFinite(row.retrieval.observedAt) && Number.isFinite(row.retrieval.expiresAt)
    && row.retrieval.expiresAt > row.retrieval.observedAt
    ? { outcome: row.retrieval.outcome, observedAt: row.retrieval.observedAt, expiresAt: row.retrieval.expiresAt } : null,
  uri: row.head.content_addr,
  version_id: row.head.version_id,
  seq: row.seq ?? 0,
  publisher: row.publisher ?? null,
  previous_version_id: row.head.previous_version_id ?? null,
  git_commit_oid: row.head.git_commit_oid ?? null,
  changelog: row.head.changelog ?? '',
  art: heardCardArt(row.art),
}) : null;

/**
 * @param {any[]} rows
 * @param {unknown} uri
 * @returns {{ dwappId: string, slug: string, seq: number, publisher: string | null, runtime?: import('/shared/app-runtime-contract.js').AppRuntime, art?: import('/shared/app-art.js').CardArt, basedOn?: { publisher: string, dwapp_id: string, version_id?: string }, changes?: string } | null}
 */
export const identityForDiscoveredUri = (rows, uri) => {
  if (typeof uri !== 'string') return null;
  const matches = (Array.isArray(rows) ? rows : []).filter((row) => (
    hasConsistentVersionAddress(row)
    &&
    row?.head?.content_addr === uri
    && typeof row.dwapp_id === 'string'
    && typeof row.slug === 'string'
    && Number.isInteger(row.seq)
  )).map((row) => {
    const basedOn = row.based_on && typeof row.based_on.publisher === 'string' && typeof row.based_on.dwapp_id === 'string'
      ? {
          publisher: row.based_on.publisher,
          dwapp_id: row.based_on.dwapp_id,
          ...(typeof row.based_on.version_id === 'string' ? { version_id: row.based_on.version_id } : {}),
        }
      : null;
    const changes = typeof row.changes === 'string' && row.changes ? row.changes : null;
    return {
      dwappId: row.dwapp_id,
      slug: row.slug,
      seq: row.seq,
      publisher: typeof row.publisher === 'string' ? row.publisher : null,
      ...(row.head.runtime !== undefined ? { runtime: normalizeAppRuntime(row.head.runtime) } : {}),
      ...(heardCardArt(row.art) ? { art: /** @type {import('/shared/app-art.js').CardArt} */ (heardCardArt(row.art)) } : {}),
      ...(basedOn ? { basedOn } : {}),
      ...(changes ? { changes } : {}),
    };
  });
  if (!matches.length) return null;
  const first = matches[0];
  return matches.every((candidate) => (
    candidate.dwappId === first.dwappId
    && candidate.slug === first.slug
    && candidate.seq === first.seq
    && candidate.publisher === first.publisher
    && JSON.stringify(candidate.runtime) === JSON.stringify(first.runtime)
    && JSON.stringify(candidate.art) === JSON.stringify(first.art)
    && JSON.stringify(candidate.basedOn) === JSON.stringify(first.basedOn)
    && candidate.changes === first.changes
  )) ? first : null;
};

/**
 * Compare a heard card with the durable App stream and fetched manifest.
 * Omitted expectations are not checked, which lets first install bind only the
 * manifest while update binds all three identities.
 *
 * @param {{ dwappId: string, publisher: string | null, runtime?: import('/shared/app-runtime-contract.js').AppRuntime } | null} identity
 * @param {{ expectedDwappId?: unknown, expectedPublisher?: unknown,
 *   manifestPublisher?: unknown }} [expected]
 * @returns {string | null}
 */
export const discoveredIdentityError = (identity, expected = {}) => {
  if (!identity) return 'discovery-card-not-found';
  if (typeof expected.expectedDwappId === 'string'
      && identity.dwappId !== expected.expectedDwappId) {
    return 'discovery-stream-mismatch';
  }
  if (typeof expected.expectedPublisher === 'string'
      && identity.publisher !== expected.expectedPublisher) {
    return 'discovery-stream-publisher-mismatch';
  }
  if (Object.hasOwn(expected, 'manifestPublisher') && identity.publisher
      && expected.manifestPublisher !== identity.publisher) {
    return 'discovery-publisher-mismatch';
  }
  return null;
};
