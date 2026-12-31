// @ts-check
// Store multi-file Apps in OPFS and their metadata in the registry.

import {
  inferAppFileKind,
  isBinaryAppFile,
  isBinaryAssetPath,
  MAX_APP_FILES,
  MAX_APP_TOTAL_BYTES,
  opfsHelpers,
  buildAppManifest,
  parseAppManifest,
} from '/peerd-engine/background.js';
import { base64ByteLength, bytesEqual, fromBase64, fromUtf8, toBase64, utf8 } from '/shared/bundle/bytes.js';
import { APP_DATA_PATH_RE } from '/shared/app-dweb-identity.js';
import { KERNEL_APP_CATALOG_KEY, parseKernelAppCatalogRow } from './kernel-app-catalog.js';
export { appReleaseDescriptorMatches } from '/shared/app-dweb-identity.js';

export const APP_TAB_GROUP_TITLE = 'Peerd';

// why: Enforce storage limits at the OPFS boundary for every caller.
export { MAX_APP_FILES, MAX_APP_TOTAL_BYTES };
const MAX_APP_PATH_CHARS = 512;

export class AppFileContentError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'AppFileContentError';
  }
}

export class AppFileLimitError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'AppFileLimitError';
  }
}

export class AppBinaryFileError extends Error {
  /** @param {string} path */
  constructor(path) {
    super(`binary App asset cannot be read or edited as text: ${path}. Replace it with app_write_file contentBase64.`);
    this.name = 'AppBinaryFileError';
    this.code = 'binary_asset_not_text';
  }
}

export class AppDefaultMissingError extends Error {
  constructor() {
    // why: resolving a session default happens before OPFS is touched. The
    // type lets trusted callers report that proven refusal without matching
    // or forwarding storage-layer prose.
    super('no current app for this session; create one first');
    this.name = 'AppDefaultMissingError';
    this.code = 'app_default_missing';
  }
}

/**
 * A completed rollback proves the attempted mutation left no durable change.
 * Keep the original failure only as an internal cause; the host-facing message
 * and custody fields are fixed and cannot inherit storage/backend text.
 * @param {unknown} cause
 * @param {string} message
 */
const appRollbackCompleted = (cause, message) => Object.assign(
  new Error(message, { cause }),
  {
    performed: false,
    outcomeKnown: true,
    outcomeKind: 'pre-effect-failure',
    retryable: true,
  },
);

/** @param {unknown[]} failures @param {string} message */
const appRollbackIncomplete = (failures, message) => Object.assign(
  new AggregateError(failures, message),
  {
    performed: true,
    outcomeKnown: false,
    outcomeKind: 'host-lost',
    retryable: false,
  },
);

/** @param {AbortSignal|undefined} signal */
const requireLiveAppMutation = (signal) => {
  if (!signal?.aborted) return;
  // why: a caller can wait behind the per-App transaction lane after Stop.
  // Recheck beside the first durable edge, not merely before joining the lane.
  throw Object.assign(new Error('App operation stopped before mutation'), {
    outcomeKnown: true, outcomeKind: 'pre-effect-failure', retryable: false,
  });
};

/** @param {string} path */
const validateAppPath = (path) => {
  if (typeof path !== 'string' || !path || path.length > MAX_APP_PATH_CHARS) {
    throw new AppFileContentError('app file path is missing or too long');
  }
  const parts = path.split('/');
  if (path.startsWith('/') || parts.some((part) => !part || part === '.' || part === '..')) {
    throw new AppFileContentError(`unsafe app file path: ${path}`);
  }
  return path;
};

// why: listFiles adds one slash. File maps use relative paths.
const requestedAppPath = (/** @type {string} */ path) =>
  validateAppPath(typeof path === 'string' && path.startsWith('/') ? path.slice(1) : path);

/** @param {string} path @param {string|Uint8Array<ArrayBuffer>} stored @param {'text'|'binary'} kind */
const validateRuntimeData = (path, stored, kind) => {
  if (!APP_DATA_PATH_RE.test(path)) return;
  if (kind !== 'text') throw new AppFileContentError(`App runtime data must be text: ${path}`);
  try { JSON.parse(typeof stored === 'string' ? stored : fromUtf8(stored)); }
  catch { throw new AppFileContentError(`App runtime data must be valid JSON: ${path}`); }
};

/** why: Check encoded size before base64 decoding can allocate excess bytes.
 * @param {string} path @param {unknown} value @param {unknown} [declaredKind]
 * @returns {{stored:string|Uint8Array<ArrayBuffer>,size:number,kind:'text'|'binary'}} */
const normalizeFileContent = (path, value, declaredKind) => {
  if (typeof value === 'string') {
    if (isBinaryAssetPath(path) || declaredKind === 'binary') {
      throw new AppFileContentError(`binary App asset requires bytes or { base64 }: ${path}`);
    }
    validateRuntimeData(path, value, 'text');
    return { stored: value, size: utf8(value).byteLength, kind: 'text' };
  }
  /** @type {Uint8Array<ArrayBuffer> | null} */
  let stored = null;
  let binary = declaredKind === 'binary';
  if (value instanceof Uint8Array) {
    stored = new Uint8Array(value);
  } else {
    const envelope = value && typeof value === 'object'
      ? /** @type {{ base64?: unknown, kind?: unknown }} */ (value)
      : null;
    const base64 = envelope?.base64;
    if (typeof base64 !== 'string') {
      throw new AppFileContentError('App file content must be text, bytes, or { base64 }');
    }
    try {
      if (base64ByteLength(base64) > MAX_APP_TOTAL_BYTES) {
        throw new AppFileLimitError('encoded App file exceeds the storage limit');
      }
      stored = fromBase64(base64);
    } catch (error) {
      if (error instanceof AppFileLimitError) throw error;
      throw new AppFileContentError('App file is not valid base64');
    }
    if (declaredKind !== 'text' && envelope?.kind !== 'auto') binary = true;
  }
  const kind = binary ? 'binary' : inferAppFileKind(path, stored);
  if (declaredKind === 'text' && kind !== 'text') {
    throw new AppFileContentError(`App text file is not lossless UTF-8: ${path}`);
  }
  validateRuntimeData(path, stored, kind);
  return { stored, size: stored.byteLength, kind };
};

/** @param {number} count */
const checkCount = (count) => {
  if (count > MAX_APP_FILES) throw new AppFileLimitError(`App has too many files: ${count} > ${MAX_APP_FILES}`);
};

/** @param {number} bytes */
const checkBytes = (bytes) => {
  if (bytes > MAX_APP_TOTAL_BYTES) throw new AppFileLimitError(`App is too large: ${bytes} > ${MAX_APP_TOTAL_BYTES} bytes`);
};

/**
 * @param {Record<string, unknown>} fileMap
 * @param {string} entry
 * @param {Record<string, unknown>} [declaredKinds]
 */
const normalizeFileMap = (fileMap, entry, declaredKinds = {}) => {
  const entries = Object.entries(fileMap);
  if (!entries.length) throw new AppFileContentError('files (or html) required');
  checkCount(entries.length);
  validateAppPath(entry);
  if (!Object.hasOwn(fileMap, entry)) {
    throw new AppFileContentError(`entryFile not in files: ${entry}`);
  }

  /** @type {Array<{ path: string, stored: string | Uint8Array<ArrayBuffer>, size: number, kind: 'text' | 'binary' }>} */
  const files = [];
  /** @type {Record<string, 'text' | 'binary'>} */
  const fileKinds = Object.create(null);
  let totalBytes = 0;
  for (const [path, value] of entries) {
    validateAppPath(path);
    const normalized = normalizeFileContent(path, value, declaredKinds[path]);
    if (path === entry && normalized.kind !== 'text') {
      throw new AppFileContentError(`entryFile must be text: ${entry}`);
    }
    totalBytes += normalized.size;
    checkBytes(totalBytes);
    fileKinds[path] = normalized.kind;
    files.push({ path, ...normalized });
  }
  return { files, fileKinds, totalBytes };
};

/** @param {string} appId @param {() => void | Promise<void>} [beforeMutation] */
const opfsForApp = (appId, beforeMutation = () => {}) =>
  opfsHelpers(['peerd-apps', appId], { beforeMutation });

/** @param {ReturnType<typeof opfsForApp>} opfs */
const readAppFiles = async (opfs) => {
  const listed = await opfs.list();
  checkCount(listed.length);
  /** @type {Record<string, Uint8Array<ArrayBuffer>>} */
  const files = Object.create(null);
  let totalBytes = 0;
  for (const file of listed) {
    const path = validateAppPath(file.path.replace(/^\/+/, ''));
    totalBytes += file.size;
    checkBytes(totalBytes);
    files[path] = await opfs.readBytes(path);
  }
  return { files, totalBytes };
};

/**
 * @param {Object} deps
 * @param {ReturnType<typeof import('/peerd-engine/background.js').createAppRegistry>} deps.registry
 * @param {ReturnType<typeof import('./app-tab-tracker.js').createAppTabTracker>} deps.tracker
 * @param {() => void | Promise<void>} [deps.beforeOpfsMutation]
 * @param {typeof opfsForApp} [deps.opfsForApp]
 * @param {(appId:string,writerSessionId?:string)=>void|Promise<void>} [deps.onManifestMutation]
 * @param {(ownerSessionId:string,record:any)=>Promise<string>} [deps.resolveOwnerRoot]
 * @param {ReturnType<typeof import('/peerd-engine/repository.js').createRepositoryService>} deps.repositories
 * @param {Pick<typeof import('/peerd-egress/background.js').idb, 'del'|'get'|'getAllKeys'|'put'>} [deps.idb]
 * @param {import('./app-art-client.js').AppArtHost} [deps.art]
 *   the art checks, the art store and the relay to the keyless decode context
 *   (background/app-art-client.js makeAppArtHost); without it no app has art
 */
export const createAppClient = ({
  registry, tracker, beforeOpfsMutation = () => {}, onManifestMutation = () => {},
  resolveOwnerRoot = async (ownerSessionId) => ownerSessionId, repositories, idb,
  opfsForApp: openAppOpfs = opfsForApp, art: artHost,
}) => {
  if (typeof repositories?.coordinate !== 'function') {
    // why: every App byte mutation must share the repository transaction lane;
    // silently falling back to a private queue permits storage/Git races.
    throw new TypeError('repositories.coordinate is required');
  }
  // why injected: App files are a self-hosted durable surface. The lifecycle
  // schema guard must run at the physical OPFS boundary, including callers of
  // the exposed helper, without making the engine module import runtime policy.
  const guardedOpfsForApp = (/** @type {string} */ appId) =>
    openAppOpfs(appId, beforeOpfsMutation);
  /**
   * Serialize every App byte mutation with repository restore/checkout/commit.
   * @template T
   * @param {string} appId
   * @param {() => Promise<T>} operation
   * @returns {Promise<T>}
   */
  const withMutation = async (appId, operation, invalidateDweb = true) => {
    const mutate = () => withWriteLock(appId, operation);
    if (!invalidateDweb) return mutate();
    // why: rotate consent before the repository lock, matching room admission's
    // authority→repository order. A generic lock must never rotate reads.
    if (tracker.withDwebAuthority) return tracker.withDwebAuthority(appId, mutate, { invalidate: true });
    await tracker.invalidateDweb?.(appId);
    return mutate();
  };

  // The public write lock is the same repository lane used by every mutation.
  const withWriteLock = (/** @type {string} */ appId, /** @type {()=>Promise<any>} */ operation) =>
    repositories.coordinate({ kind: 'app', id: appId }, operation);

  /** @param {ReturnType<typeof opfsForApp>} opfs */
  const currentFileSizes = async (opfs) => {
    const sizes = new Map();
    for (const file of await opfs.list()) sizes.set(file.path.replace(/^\/+/, ''), file.size);
    return sizes;
  };

  /**
   * @param {Map<string, number>} current
   * @param {Array<{ path: string, size: number }>} replacements
   */
  const assertReplacementFits = (current, replacements) => {
    const next = new Map(current);
    for (const { path, size } of replacements) next.set(path, size);
    checkCount(next.size);
    let totalBytes = 0;
    for (const size of next.values()) totalBytes += size;
    checkBytes(totalBytes);
  };

  /** @param {ReturnType<typeof opfsForApp>} opfs @param {string} path */
  const deleteIfPresent = async (opfs, path) => {
    try { await opfs.delete(path); }
    catch (error) {
      if (/** @type {{ name?: string }} */ (error)?.name !== 'NotFoundError') throw error;
    }
  };

  /**
   * @param {ReturnType<typeof opfsForApp>} opfs
   * @param {Map<string, Uint8Array<ArrayBuffer> | null>} backups
   */
  const restoreBackups = async (opfs, backups) => {
    /** @type {unknown[]} */
    const errors = [];
    for (const [path, backup] of backups) {
      try {
        if (backup) await opfs.write(path, backup);
        else await deleteIfPresent(opfs, path);
      } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'App byte rollback failed');
  };

  /**
   * Write a group with per-file rollback. Normalization and limit checks happen
   * before the first byte changes; a failed later write restores earlier files.
   * @param {ReturnType<typeof opfsForApp>} opfs
   * @param {Array<{ path: string, stored: string | Uint8Array<ArrayBuffer>, size: number }>} replacements
   * @param {AbortSignal} [signal]
   * @returns {Promise<() => Promise<void>>}
   */
  const writeReplacements = async (opfs, replacements, signal) => {
    const current = await currentFileSizes(opfs);
    assertReplacementFits(current, replacements);
    /** @type {Map<string, Uint8Array<ArrayBuffer> | null>} */
    const backups = new Map();
    for (const { path } of replacements) {
      backups.set(path, current.has(path) ? await opfs.readBytes(path) : null);
    }
    requireLiveAppMutation(signal);
    try {
      for (const { path, stored } of replacements) await opfs.write(path, stored);
    } catch (writeError) {
      try {
        await restoreBackups(opfs, backups);
      } catch (rollbackError) {
        throw appRollbackIncomplete(
          [writeError, rollbackError], 'App write and rollback both failed',
        );
      }
      throw appRollbackCompleted(writeError, 'App write failed; rollback completed');
    }
    return () => restoreBackups(opfs, backups);
  };

  /**
   * Restore the mutable catalog fields changed by App file transactions.
   * @param {string} id
   * @param {import('/peerd-engine/app-registry.js').AppRecord} record
   */
  const restoreRecord = async (id, record) => {
    const restored = await registry.update(id, /** @type {any} */ ({
      name: record.name,
      tags: record.tags,
      entryFile: record.entryFile,
      fileKinds: record.fileKinds ?? {},
      dwebExact: record.dweb ?? null,
    }));
    if (!restored) throw new Error(`app not found during metadata rollback: ${id}`);
  };

  /**
   * @param {unknown} cause
   * @param {(() => Promise<void>) | null} rollbackBytes
   * @param {string} id
   * @param {import('/peerd-engine/app-registry.js').AppRecord} record
   */
  const rollbackMutation = async (cause, rollbackBytes, id, record) => {
    /** @type {unknown[]} */
    const failures = [];
    if (rollbackBytes) {
      try { await rollbackBytes(); } catch (error) { failures.push(error); }
    }
    try { await restoreRecord(id, record); } catch (error) { failures.push(error); }
    if (failures.length) {
      throw appRollbackIncomplete(
        [cause, ...failures], 'App mutation and rollback both failed',
      );
    }
    throw appRollbackCompleted(cause, 'App mutation failed; rollback completed');
  };

  // why injected: this file is in the kernel cold graph and may not import at
  // run time. The art checks and the art store come in with the host.
  /** @type {Map<string, Set<string>>} */
  const artPaths = new Map();

  /** @param {Record<string, unknown>} files @returns {{icon:string|null, preview:string|null}} */
  const declaredArtPaths = (files) => {
    try {
      const raw = Object.hasOwn(files, 'peerd.json') ? files['peerd.json'] : null;
      const contract = /** @type {{icon?:string, preview?:string}} */ (parseAppManifest(
        typeof raw === 'string' ? raw : new TextDecoder('utf-8', { fatal: true }).decode(/** @type {Uint8Array} */ (raw)),
      ));
      return { icon: contract.icon ?? null, preview: contract.preview ?? null };
    } catch { return { icon: null, preview: null }; }
  };

  /**
   * The one place that sets an app's art. It reads the declaration from the
   * app's own files, checks each declared file, sends it to the keyless
   * decode context and ALWAYS overwrites the art row and the record digests,
   * so a kind that is absent or fails is cleared. Nothing is fetched. A
   * failure never reaches the caller: the app keeps the letter mark.
   * @param {string} appId
   * @param {Record<string, unknown>} files peerd.json and the declared art files
   * @param {unknown} [heardArt] the art field of the signed card this version came with
   * @returns {Promise<import('/peerd-engine/app-registry.js').AppRecord|null>}
   */
  const deriveAppArt = async (appId, files, heardArt) => {
    if (!artHost) return null;
    try {
      const { checks: art, store, sanitize } = artHost;
      const declared = declaredArtPaths(files);
      artPaths.set(appId, new Set(Object.values(declared).filter((path) => typeof path === 'string')));
      const heard = art.cardArtWellFormed(heardArt) ? heardArt : null;
      /** @type {{icon?:string, preview?:string}} */
      const next = {};
      for (const kind of art.ART_KINDS) {
        const path = declared[kind];
        const bytes = path && Object.hasOwn(files, path) ? files[path] : null;
        if (!(bytes instanceof Uint8Array) || !art.checkArtFile(bytes, kind).ok) continue;
        const claim = heard?.[kind];
        // why: the signed card and the verified bundle must name the same file.
        if (claim && (claim.size !== bytes.length || claim.sha256 !== await art.artDigest(bytes))) continue;
        const uri = art.safeImageDataUri(await sanitize(bytes, kind), kind);
        if (uri) next[kind] = uri;
      }
      const stored = await store.set(appId, next);
      /** @type {{icon?:string, preview?:string}} */
      const digests = {};
      for (const kind of art.ART_KINDS) {
        const uri = stored[kind];
        if (uri) digests[kind] = await art.artDigest(uri);
      }
      const record = await registry.get(appId);
      if (!record) {
        await store.delete(appId);
        return null;
      }
      if (JSON.stringify(record.art ?? {}) === JSON.stringify(digests)) return record;
      return await registry.update(appId, { art: digests }) ?? record;
    } catch { return null; }
  };

  /** Read only peerd.json and the declared art files, each within its size limit.
   * @param {string} appId @param {unknown} [heardArt] */
  const refreshArtNow = async (appId, heardArt) => {
    if (!artHost) return null;
    try {
      const art = artHost.checks;
      const opfs = guardedOpfsForApp(appId);
      const sizes = await currentFileSizes(opfs);
      /** @type {Record<string, Uint8Array>} */
      const files = Object.create(null);
      if ((sizes.get('peerd.json') ?? Infinity) <= art.ART_LIMITS.preview.bytes) {
        files['peerd.json'] = await opfs.readBytes('peerd.json');
        const declared = declaredArtPaths(files);
        for (const kind of art.ART_KINDS) {
          const path = declared[kind];
          if (path && (sizes.get(path) ?? Infinity) <= art.ART_LIMITS[kind].bytes) {
            files[path] = await opfs.readBytes(path);
          }
        }
      }
      return await deriveAppArt(appId, files, heardArt);
    } catch { return null; }
  };

  /** @type {Map<string, Promise<unknown>>} */
  const artRuns = new Map();
  // why one at a time for each app: two runs that cross can leave the art row
  // of one and the record digests of the other, and then no picture shows.
  /** @param {string} appId @param {unknown} [heardArt]
   * @returns {ReturnType<typeof refreshArtNow>} */
  const refreshArt = (appId, heardArt) => {
    const run = (artRuns.get(appId) ?? Promise.resolve()).then(() => refreshArtNow(appId, heardArt));
    artRuns.set(appId, run);
    run.then(() => { if (artRuns.get(appId) === run) artRuns.delete(appId); });
    return run;
  };

  /** @param {string} appId @param {string} path @param {string} [sessionId] */
  const afterFileChange = async (appId, path, sessionId) => {
    if (path === 'peerd.json') await onManifestMutation(appId, sessionId);
    if (!artHost) return;
    if (path !== 'peerd.json') {
      if (APP_DATA_PATH_RE.test(path)) return;
      let paths = artPaths.get(appId);
      if (!paths) {
        try {
          paths = new Set(Object.values(declaredArtPaths({
            'peerd.json': await guardedOpfsForApp(appId).readBytes('peerd.json'),
          })).filter((declared) => typeof declared === 'string'));
          artPaths.set(appId, paths);
        } catch { return; }
      }
      if (!paths.has(path)) return;
    }
    await refreshArt(appId);
  };

  /** The stored pictures of the named apps. @param {readonly string[]} appIds */
  const readArt = async (appIds) => await artHost?.store.get(appIds) ?? {};

  /** @param {{local?:boolean, art?:unknown}|undefined} dweb the card art of a version from another maker */
  const heardArtOf = (dweb) => (dweb && dweb.local !== true ? dweb.art : undefined);

  /** @param {string} id */
  const requireApp = async (id) => {
    const record = await registry.get(id);
    if (!record) throw new Error(`app not found: ${id}`);
    return record;
  };

  /** @param {{ sessionId?: string, appId?: string }} [opts] @returns {Promise<string>} */
  const resolveId = async ({ sessionId, appId } = {}) => {
    if (appId) {
      await requireApp(appId);
      return appId;
    }
    if (!sessionId) throw new Error('sessionId or appId required');
    const defaultId = await registry.getDefaultForSession(sessionId);
    if (!defaultId) throw new AppDefaultMissingError();
    return defaultId;
  };

  /** @param {string} id @param {unknown} original @param {() => unknown[]} removeFiles
   * @returns {Promise<never>} */
  const rollbackCreation = async (id, original, removeFiles) => {
    const failures = [original];
    try {
      // why: if the catalog still lists the App after restart, it needs its files.
      await registry.delete(id);
      for (const result of await Promise.allSettled(removeFiles())) {
        if (result.status === 'rejected') failures.push(result.reason);
      }
    } catch (error) { failures.push(error); }
    if (failures.length === 1) throw original;
    throw appRollbackIncomplete(failures,
      `App creation failed and rollback was incomplete: ${String(/** @type {any} */ (original)?.message ?? original)}`);
  };

  /**
   * Use index.html for a single HTML string.
   * @param {{ appId?: string, name?: string, files?: Record<string, unknown>, html?: string,
   *   tags?: string[], entryFile?: string, sessionId?: string,
   *   dweb?: import('/peerd-engine/app-registry.js').AppDwebMeta, allowDweb?: boolean, source?: string,
   *   fileKinds?: Record<string, unknown>, syncContentHash?: string,
   *   persistInstall?: (key: string, state: unknown) => Promise<void> }} [opts]
   */
  const create = async ({
    appId, name, files, html, tags, entryFile, sessionId, dweb, source, fileKinds, syncContentHash,
    allowDweb = false, persistInstall,
  } = {}) => {
    if (typeof name !== 'string' || !name.trim()) throw new Error('name required');
    name = name.trim().slice(0, 80);
    const fileMap = Object.assign(Object.create(null), files && typeof files === 'object' ? files
      : typeof html === 'string' ? { 'index.html': html } : {});
    if (!Object.keys(fileMap).length) throw new AppFileContentError('files (or html) required');
    if (!Object.hasOwn(fileMap, 'peerd.json')) {
      const manifest = buildAppManifest({ entry: entryFile || 'index.html', dwapp: !!dweb });
      fileMap['peerd.json'] = `${JSON.stringify(manifest, null, 2)}\n`;
    }
    const { kind, stored: manifest } = normalizeFileContent(
      'peerd.json', fileMap['peerd.json'], fileKinds?.['peerd.json'],
    );
    if (kind !== 'text') throw new AppFileContentError('peerd.json must be text');
    const contract = parseAppManifest(typeof manifest === 'string' ? manifest : fromUtf8(manifest));
    const { entry } = contract;
    const { files: writes, fileKinds: kinds } = normalizeFileMap(fileMap, entry, fileKinds);
    const id = appId ?? `app-${crypto.randomUUID()}`;
    if (typeof id !== 'string' || !/^app-[a-z0-9-]{1,92}$/.test(id)) throw new Error('invalid app id');
    const imports = persistInstall || (source === 'imported' && appId == null) ? idb : undefined;
    const message = `create ${name}`;
    const details = {
      name, tags, source, entryFile: entry, ownerSessionId: sessionId ?? null, syncContentHash,
      fileKinds: imports ? Object.fromEntries(Object.entries(kinds).sort()) : kinds,
      dweb: dweb ?? (allowDweb && contract.capabilities.includes('dweb')
        ? { uri: null, publisher: null, hash: null, local: true } : undefined),
    };
    const save = async (/** @type {string} */ app) => {
      const record = await registry.create({ id: app, ...details, shared: !!persistInstall, persist: persistInstall });
      await imports?.del('apps', `app-import:${app}`).catch(() => {});
      if (sessionId) await registry.setDefaultForSession(sessionId, app);
      for (const { path, stored } of writes) fileMap[path] = stored;
      return await deriveAppArt(app, fileMap, heardArtOf(dweb)) ?? record;
    };
    for (const key of await imports?.getAllKeys('apps') ?? []) {
      const pending = typeof key === 'string' && /^app-import:(app-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/.exec(key)?.[1];
      if (!pending || !imports) continue;
      const recovered = await withWriteLock(pending, async () => {
        const marker = (await imports.get('apps', key))?.value;
        if (!marker) return;
        const row = await imports.get('apps', KERNEL_APP_CATALOG_KEY);
        const catalog = parseKernelAppCatalogRow(row);
        if (row !== undefined && !catalog) throw new Error('Invalid App catalog');
        if (catalog && Object.hasOwn(catalog.apps, pending)) return imports.del('apps', key);
        if (await registry.get(pending)) return;
        if (marker !== pending && marker !== JSON.stringify([pending, details])) return;
        const opfs = guardedOpfsForApp(pending);
        const hasGit = await opfsHelpers(['peerd-git', 'app']).exists(pending);
        if (marker === pending) {
          if (persistInstall || hasGit) return;
          try { await opfs.nuke(); } catch { return; }
          return imports.del('apps', key);
        }
        const { files: saved } = await readAppFiles(opfs);
        const expected = persistInstall && !hasGit ? writes.filter(({ path }) => saved[path]) : writes;
        if (Object.keys(saved).length !== expected.length) return;
        for (const { path, stored } of expected) {
          if (!saved[path] || !bytesEqual(saved[path], typeof stored === 'string' ? utf8(stored) : stored)) return;
        }
        if (persistInstall) {
          if (await imports.get('apps', `dweb-seed:${pending}`)) return;
          const ref = { kind: 'app', id: pending };
          try {
            if (hasGit && ((await repositories.history(ref, { depth: 2 })).length !== 1
              || !await repositories.matches(ref))) return;
          } catch { return; }
          await beforeOpfsMutation();
          await repositories.destroy(ref, { worktree: true });
          return imports.del('apps', key);
        }
        if (!hasGit) await beforeOpfsMutation();
        const head = hasGit ? (await repositories.statusApp(pending)).oid : await repositories.initApp(pending, { message });
        if (head) return save(pending);
      });
      if (recovered) return recovered;
    }
    return withWriteLock(id, async () => {
      const opfs = guardedOpfsForApp(id);
      if (await registry.get(id) || (await opfs.list()).length || (await repositories.statusApp?.(id))?.oid) {
        throw new Error('App id exists');
      }
      const key = `app-import:${id}`;
      const value = imports && JSON.stringify([id, details]);
      await imports?.put('apps', { key, value: persistInstall ? value : id });
      try {
        for (const { path, stored } of writes) await opfs.write(path, stored);
        if (!persistInstall) await imports?.put('apps', { key, value });
        const commit = await repositories.initApp?.(id, {
          message, includeIgnored: source === 'dweb' && typeof dweb?.hash === 'string' && !!dweb.hash,
        });
        if (persistInstall) {
          if (!commit || !dweb) throw new Error('Missing App install history');
          details.dweb = { ...dweb, git_oid: commit, release_entry_file: entry, release_file_kinds: kinds };
        }
        if (persistInstall || !imports || !commit) return await save(id);
      } catch (error) {
        return rollbackCreation(id, error, () => [opfs.nuke(), repositories.destroyApp?.(id), imports?.del('apps', key)]);
      }
      // why: A failed Library save must keep the import and its Git history for a retry.
      return save(id);
    });
  };

  /** Clone a repository and instantiate the validated peerd.json contract.
   * @param {{name?:string,url:string,ref?:string,depth?:number,sessionId?:string,signal?:AbortSignal,allowDweb?:boolean}} opts */
  const createFromGit = async ({ name, url, ref, depth = 50, sessionId, signal, allowDweb = false }) => {
    if (typeof url !== 'string') throw new Error('git URL required');
    if (!repositories) throw new Error('browser Git is unavailable');
    await beforeOpfsMutation();
    const id = `app-${crypto.randomUUID()}`;
    return withWriteLock(id, async () => {
      if (await registry.get(id)) throw new Error('App id exists');
      try {
        const repository = await repositories.clone({ kind: 'app', id }, {
          url,
          ...(typeof ref === 'string' && ref ? { ref } : {}),
          depth: Math.min(500, Math.max(1, Number(depth) || 50)),
          signal,
        });
        const { files } = await readAppFiles(guardedOpfsForApp(id));
        /** @type {Record<string, 'text' | 'binary'>} */
        const fileKinds = Object.create(null);
        for (const [path, bytes] of Object.entries(files)) fileKinds[path] = inferAppFileKind(path, bytes);
        let contract;
        if (fileKinds['peerd.json']) {
          if (fileKinds['peerd.json'] !== 'text') throw new AppFileContentError('peerd.json must be text');
          contract = parseAppManifest(fromUtf8(files['peerd.json']));
        }
        else if (fileKinds['index.html']) contract = parseAppManifest(JSON.stringify(buildAppManifest({ entry: 'index.html' })));
        else throw new Error('repository is not an App: add peerd.json or index.html');
        if (!fileKinds[contract.entry]) throw new Error(`peerd.json entry is missing: ${contract.entry}`);
        if (fileKinds[contract.entry] !== 'text') throw new AppFileContentError(`entryFile must be text: ${contract.entry}`);
        const dwapp = contract.capabilities.includes('dweb');
        if (dwapp && !allowDweb) throw new Error('this dwapp requires a preview build with the dweb enabled');
        const record = await registry.create({
          id, name: (typeof name === 'string' && name.trim() || 'Git App').slice(0, 80),
          source: 'imported', ownerSessionId: sessionId ?? null, entryFile: contract.entry, fileKinds,
          ...(dwapp
            ? { dweb: { uri: null, publisher: null, hash: null, local: true } } : {}),
        });
        if (sessionId) await registry.setDefaultForSession(sessionId, id);
        return { record: await refreshArt(id) ?? record, repository, contract };
      } catch (error) {
        return rollbackCreation(id, error, () => [
          repositories.destroy({ kind: 'app', id }, { worktree: true }),
        ]);
      }
    });
  };

  /** Update the entry or one other App file.
   * @param {{ appId?: string, name?: string, html?: string, path?: string,
   *   content?: unknown, tags?: string[], entryFile?: string, sessionId?: string,
   *   signal?: AbortSignal }} [opts]
   */
  const update = async ({
    appId, name, html, path, content, tags, entryFile, sessionId, signal,
  } = {}) => {
    const id = await resolveId({ sessionId, appId });
    const updated = await withMutation(id, async () => {
      const rec = await registry.get(id);
      if (!rec) return null;
      const opfs = guardedOpfsForApp(id);
      /** @type {Map<string, { path: string, stored: string | Uint8Array<ArrayBuffer>, size: number, kind: 'text' | 'binary' }>} */
      const replacementMap = new Map();
      if (typeof html === 'string') {
        replacementMap.set(rec.entryFile, { path: rec.entryFile, ...normalizeFileContent(rec.entryFile, html) });
      }
      if (typeof path === 'string' && content !== undefined) {
        validateAppPath(path);
        replacementMap.set(path, { path, ...normalizeFileContent(path, content) });
      }
      const replacements = Array.from(replacementMap.values());

      const nextEntry = typeof entryFile === 'string' ? validateAppPath(entryFile) : rec.entryFile;
      const entryReplacement = replacementMap.get(nextEntry);
      if (!entryReplacement && !(await currentFileSizes(opfs)).has(nextEntry)) {
        throw new AppFileContentError(`entryFile not in files: ${nextEntry}`);
      }
      if (entryReplacement ? entryReplacement.kind === 'binary'
        : isBinaryAppFile(nextEntry, await opfs.readBytes(nextEntry), rec.fileKinds?.[nextEntry])) {
        throw new AppFileContentError(`entryFile must be text: ${nextEntry}`);
      }

      const nextKinds = { ...(rec.fileKinds ?? {}) };
      for (const replacement of replacements) nextKinds[replacement.path] = replacement.kind;
      const rollbackBytes = replacements.length
        ? await writeReplacements(opfs, replacements, signal) : null;
      /** @type {Partial<import('/peerd-engine/app-registry.js').AppRecord>} */
      const patch = { fileKinds: nextKinds };
      if (typeof name === 'string') patch.name = name.trim().slice(0, 80);
      if (Array.isArray(tags)) patch.tags = tags;
      if (typeof entryFile === 'string') patch.entryFile = entryFile;
      try {
        requireLiveAppMutation(signal);
        const result = await registry.update(id, patch);
        if (!result) throw new Error(`app not found after update: ${id}`);
        return result;
      } catch (error) {
        return rollbackMutation(error, rollbackBytes, id, rec);
      }
    });

    if (!updated) return null;
    if (sessionId) await registry.setDefaultForSession(sessionId, id);
    if (typeof path === 'string' && content !== undefined) await afterFileChange(id, path, sessionId);
    await tracker.reloadTab(id).catch(() => {});
    return updated;
  };

  /** @param {string} id @param {string} path @param {unknown} content @param {AbortSignal} [signal] */
  const writeFileUnlocked = async (id, path, content, signal) => {
    const replacement = { path, ...normalizeFileContent(path, content) };
    const rec = await requireApp(id);
    if (path === rec.entryFile && replacement.kind === 'binary') {
      throw new AppFileContentError(`entryFile must be text: ${path}`);
    }
    const rollbackBytes = await writeReplacements(guardedOpfsForApp(id), [replacement], signal);
    try {
      const updated = await registry.update(id, {
        fileKinds: { ...(rec.fileKinds ?? {}), [path]: replacement.kind },
      });
      if (!updated) throw new Error(`app not found after write: ${id}`);
    } catch (error) {
      return rollbackMutation(error, rollbackBytes, id, rec);
    }
    return { bytesWritten: replacement.size, kind: replacement.kind };
  };

  /** Write a single file in the app's OPFS subdir.
   * @param {{ appId?: string, path: string, content: unknown, sessionId?: string,
   *   reload?: boolean, signal?: AbortSignal, invalidateDweb?: boolean }} args */
  const writeFile = async ({ appId, path: requested, content, sessionId, reload = true, signal, invalidateDweb = true }) => {
    const path = requestedAppPath(requested);
    normalizeFileContent(path, content);
    if (!invalidateDweb && !APP_DATA_PATH_RE.test(path)) throw new AppFileContentError('Only runtime data can retain App consent');
    const id = await resolveId({ sessionId, appId });
    const result = await withMutation(id, () => writeFileUnlocked(id, path, content, signal), invalidateDweb);
    await afterFileChange(id, path, sessionId);
    // why: release both locks before the tab attaches.
    if (reload) await tracker.reloadTab(id).catch(() => {});
    return result;
  };

  /** Check protected paths inside the transaction. The entry file can change.
   * @param {{ appId: string, files: Array<{ path: string, bytes: Uint8Array }>,
   *   signal?: AbortSignal, reload?: boolean }} args */
  const writeFiles = async ({ appId, files, signal, reload = true }) => {
    const id = await resolveId({ appId });
    const result = await withMutation(id, async () => {
      const rec = await registry.get(id);
      if (!rec) throw new Error(`app not found: ${id}`);
      const replacements = files.map(({ path, bytes }) => {
        validateAppPath(path);
        if (path === 'peerd.json' || path === rec.entryFile || APP_DATA_PATH_RE.test(path)) {
          throw new AppFileContentError(`this copy cannot replace ${path}`);
        }
        return { path, ...normalizeFileContent(path, bytes) };
      });
      const rollbackBytes = await writeReplacements(guardedOpfsForApp(id), replacements, signal);
      const fileKinds = { ...(rec.fileKinds ?? {}) };
      for (const { path, kind } of replacements) fileKinds[path] = kind;
      try {
        const updated = await registry.update(id, { fileKinds });
        if (!updated) throw new Error(`app not found after write: ${id}`);
      } catch (error) {
        return rollbackMutation(error, rollbackBytes, id, rec);
      }
      return replacements.map(({ path, size, kind }) => ({ path, bytes: size, kind }));
    });
    for (const { path } of result) await afterFileChange(id, path);
    if (reload) await tracker.reloadTab(id).catch(() => {});
    return result;
  };

  /** @param {{appId?:string,path:string,content:string,sessionId?:string,
   *   expectedExists:boolean,expectedContent:string,signal?:AbortSignal,reload?:boolean}} args */
  const compareAndWriteFile = async ({
    appId, path: requested, content, sessionId, expectedExists, expectedContent, signal, reload = true,
  }) => {
    const path = requestedAppPath(requested);
    const id = await resolveId({ sessionId, appId });
    const result = await withMutation(id, async () => {
      let exists = true;
      let source = '';
      try { source = await readFile({ appId: id, path }); }
      catch (cause) {
        if (/** @type {{name?:string}} */ (cause)?.name !== 'NotFoundError') throw cause;
        exists = false;
      }
      if (exists !== expectedExists || source !== expectedContent) return {
        ok: false, code: 'edit_conflict', retryable: false,
        error: 'The file changed after it was read; review the latest contents before writing.',
        outcomeKind: 'pre-effect-failure',
      };
      if (signal?.aborted) return {
        ok: false, code: 'edit_aborted', retryable: false,
        error: 'The edit was stopped before writing.', outcomeKind: 'pre-effect-failure',
      };
      return { ok: true, value: await writeFileUnlocked(id, path, content, signal) };
    });
    if (result.ok) {
      await afterFileChange(id, path, sessionId);
      if (reload) await tracker.reloadTab(id).catch(() => {});
    }
    return result;
  };

  /** @param {{ appId?: string, path: string, sessionId?: string }} args */
  const readFile = async ({ appId, path: requested, sessionId }) => {
    const path = requestedAppPath(requested);
    const id = appId || await resolveId({ sessionId });
    const rec = await requireApp(id);
    const bytes = await guardedOpfsForApp(id).readBytes(path);
    if (isBinaryAppFile(path, bytes, rec.fileKinds?.[path])) throw new AppBinaryFileError(path);
    return fromUtf8(bytes);
  };

  /** @param {{ appId?: string, path: string, sessionId?: string }} args */
  const readFileBytes = async ({ appId, path, sessionId }) => {
    validateAppPath(path);
    const id = await resolveId({ sessionId, appId });
    return guardedOpfsForApp(id).readBytes(path);
  };

  /**
   * Replace an entire App tree while retaining a bounded byte snapshot for rollback.
   * @param {{ appId: string, files: Record<string, unknown>, entryFile: string,
   *   fileKinds?: Record<string, unknown>,
   *   metadata?: { dweb?: import('/peerd-engine/app-registry.js').AppDwebMeta } }} args
   */
  const replaceFiles = async ({ appId, files, entryFile, fileKinds, metadata = {} }) => {
    const id = await resolveId({ appId });
    const normalized = normalizeFileMap(files, entryFile, fileKinds);
    const updated = await withMutation(id, async () => {
      const opfs = guardedOpfsForApp(id);
      const oldRecord = await requireApp(id);
      const { files: oldFiles } = await readAppFiles(opfs);
      let treeChanged = false;
      try {
        await opfs.nuke();
        treeChanged = true;
        for (const { path, stored } of normalized.files) await opfs.write(path, stored);
        const updatedRecord = await registry.update(id, {
          entryFile,
          fileKinds: normalized.fileKinds,
          ...(metadata.dweb && typeof metadata.dweb === 'object' ? { dweb: metadata.dweb } : {}),
        });
        if (!updatedRecord) throw new Error(`app not found after file replacement: ${id}`);
        return updatedRecord;
      } catch (writeError) {
        if (!treeChanged) throw writeError;
        try {
          await opfs.nuke();
          for (const [path, bytes] of Object.entries(oldFiles)) await opfs.write(path, bytes);
          await restoreRecord(id, oldRecord);
        } catch (rollbackError) {
          throw appRollbackIncomplete(
            [writeError, rollbackError], 'App replacement and rollback both failed',
          );
        }
        throw appRollbackCompleted(writeError, 'App replacement failed; rollback completed');
      }
    });
    await onManifestMutation(id);
    const withArt = await refreshArt(id);
    await tracker.reloadTab(id).catch(() => {});
    return withArt ?? updated;
  };

  /** Caller holds the App lane so version checks, bytes, Git, and metadata stay atomic.
   * @param {{ appId: string, files: Record<string, unknown>, entryFile: string,
   *   fileKinds?: Record<string, unknown>, message?: string,
   *   metadataForOid?: (oid: string | null, oldRecord: import('/peerd-engine/app-registry.js').AppRecord, fileKinds: Record<string, 'text'|'binary'>) => Partial<import('/peerd-engine/app-registry.js').AppRecord>,
   *   isCurrent?: () => boolean,
   *   afterCommit: (record: import('/peerd-engine/app-registry.js').AppRecord) => Promise<void>|void }} args
   */
  const replaceVersionedFilesUnlocked = async ({
    appId, files, entryFile, fileKinds, message = 'replace App release', metadataForOid = () => ({}),
    isCurrent = () => true, afterCommit,
  }) => {
    if (typeof afterCommit !== 'function') throw new TypeError('afterCommit is required');
    if (!repositories?.replaceWorkingTree || !repositories?.rollbackWorkingTree || !repositories?.statusApp) {
      throw new Error('browser Git is unavailable');
    }
    await beforeOpfsMutation();
    const id = await resolveId({ appId });
    const normalized = normalizeFileMap(files, entryFile, fileKinds);
    const opfs = guardedOpfsForApp(id);
    const oldRecord = await requireApp(id);
    const previousOid = (await repositories.statusApp(id)).oid;
    if (typeof previousOid !== 'string') throw new Error('versioned App has no repository head');

    const { files: oldFiles } = await readAppFiles(opfs);
    /** @type {Record<string, string | Uint8Array<ArrayBuffer>>} */
    const nextFiles = Object.create(null);
    for (const file of normalized.files) nextFiles[file.path] = file.stored;
    for (const [path, bytes] of Object.entries(oldFiles)) {
      if (APP_DATA_PATH_RE.test(path)) nextFiles[path] = bytes;
    }
    const nextEntries = Object.values(nextFiles);
    checkCount(nextEntries.length);
    checkBytes(nextEntries.reduce((sum, value) => sum + (typeof value === 'string' ? utf8(value) : value).length, 0));

    try {
      if (!isCurrent()) throw new Error('dweb-custody-changed');
      const committed = await repositories.replaceWorkingTree(
        { kind: 'app', id },
        { files: nextFiles, message, includeIgnored: true },
      );
      if (!isCurrent()) throw new Error('dweb-custody-changed');
      const patch = {
        entryFile,
        fileKinds: normalized.fileKinds,
        ...metadataForOid(committed.oid ?? null, oldRecord, normalized.fileKinds),
      };
      const updated = await registry.update(id, /** @type {any} */ (patch));
      if (!updated) throw new Error(`app not found after versioned replacement: ${id}`);
      if (!isCurrent()) throw new Error('dweb-custody-changed');
      await onManifestMutation(id);
      if (!isCurrent()) throw new Error('dweb-custody-changed');
      await afterCommit(updated);
      const withArt = await refreshArt(id, heardArtOf(updated.dweb));
      tracker.reloadTab(id).catch(() => {});
      return { record: withArt ?? updated, oid: committed.oid ?? null, created: committed.created === true };
    } catch (cause) {
      /** @type {unknown[]} */
      const rollbackFailures = [];
      // why: restore the old HEAD/index before ignored local bytes, so a
      // failed release cannot turn those bytes into a committed local fork.
      try {
        await repositories.rollbackWorkingTree(
          { kind: 'app', id },
          { to: previousOid, files: oldFiles },
        );
      } catch (error) { rollbackFailures.push(error); }
      try {
        await restoreRecord(id, oldRecord);
      }
      catch (error) { rollbackFailures.push(error); }
      if (rollbackFailures.length) {
        throw appRollbackIncomplete(
          [cause, ...rollbackFailures], 'App release update and rollback both failed',
        );
      }
      throw cause;
    }
  };

  /** @param {{ appId?: string, sessionId?: string }} args */
  const listFiles = async ({ appId, sessionId }) => {
    const id = await resolveId({ sessionId, appId });
    return guardedOpfsForApp(id).list();
  };

  /** Capture one complete App version. @param {{appId:string}} args */
  const snapshotFiles = async ({ appId }) => {
    const id = await resolveId({ appId });
    return withWriteLock(id, async () => {
      const record = await requireApp(id);
      const { files, totalBytes } = await readAppFiles(guardedOpfsForApp(id));
      if (!Object.hasOwn(files, record.entryFile)) {
        throw new AppFileContentError(`entryFile not in files: ${record.entryFile}`);
      }
      return { record: { ...record, fileKinds: { ...(record.fileKinds ?? {}) } }, files, totalBytes };
    });
  };

  /** @param {{ appId: string }} args */
  const snapshotFilesBase64 = async (args) => {
    const snapshot = await snapshotFiles(args);
    /** @type {Record<string, { base64: string }>} */
    const files = Object.create(null);
    for (const [path, bytes] of Object.entries(snapshot.files)) {
      files[path] = { base64: toBase64(bytes) };
    }
    return { ...snapshot, files };
  };

  /** @param {{ appId?: string, path: string, sessionId?: string, reload?: boolean,
   *   signal?: AbortSignal, invalidateDweb?: boolean }} args */
  const deleteFile = async ({ appId, path: requested, sessionId, reload = true, signal, invalidateDweb = true }) => {
    const path = requestedAppPath(requested);
    if (!invalidateDweb && !APP_DATA_PATH_RE.test(path)) throw new AppFileContentError('Only runtime data can retain App consent');
    const id = await resolveId({ sessionId, appId });
    await withMutation(id, async () => {
      const rec = await requireApp(id);
      if (path === rec.entryFile) throw new Error(`refusing to delete entry file: ${path}`);
      const opfs = guardedOpfsForApp(id);
      const backup = await opfs.readBytes(path);
      requireLiveAppMutation(signal);
      await opfs.delete(path);
      const nextKinds = { ...(rec.fileKinds ?? {}) };
      delete nextKinds[path];
      try {
        const updated = await registry.update(id, { fileKinds: nextKinds });
        if (!updated) throw new Error(`app not found after delete: ${id}`);
      } catch (error) {
        return rollbackMutation(error, () => opfs.write(path, backup), id, rec);
      }
    }, invalidateDweb);
    await afterFileChange(id, path, sessionId);
    if (reload) await tracker.reloadTab(id).catch(() => {});
  };

  /** @param {{ appId?: string, sessionId?: string, focus?: boolean }} [opts] */
  const open = async ({ appId, sessionId, focus = true } = {}) => {
    const id = await resolveId({ sessionId, appId });
    const record = await requireApp(id);
    // The App tab asks the SW to attach a manifest-defined actor during boot.
    // Carry a durable, explicit owner into that handshake; actor minting must
    // never consult whichever chat happens to be active at tab-ready time.
    const ownerClaim = sessionId ?? record.ownerSessionId ?? null;
    const ownerSessionId = ownerClaim ? await resolveOwnerRoot(ownerClaim, record) : null;
    const ownerSuffix = ownerSessionId
      ? `?owner=${encodeURIComponent(ownerSessionId)}`
      : '';
    // why focus: a USER opening an App (Library → Open) brings its tab to the
    // foreground so they see it (DECISIONS #20). The AGENT opening one
    // (focus:false) opens in the BACKGROUND — the tracker drops a "go there" card
    // in the chat instead of stealing focus (DESIGN-12). For a live tab,
    // ensureTab selects it on a user open and leaves it alone on an agent open.
    // Isolation failures and readiness timeouts both propagate. why: claiming
    // a background App opened when its host is not runnable leaves the model
    // and user with a dead card and hides a security-floor failure.
    await tracker.ensureTab(id, {
      active: focus,
      groupTitle: APP_TAB_GROUP_TITLE,
      ...(ownerSessionId ? { ownerSessionId } : {}),
      ...(ownerSuffix ? { hashSuffix: ownerSuffix } : {}),
    });
    if (sessionId) await registry.setDefaultForSession(sessionId, id);
    return id;
  };

  /** @param {string} appId */
  const deleteApp = async (appId) => {
    const rec = await registry.get(appId);
    if (!rec) return false;
    // Preflight before closing the live tab. The OPFS helper repeats this at
    // the physical mutation boundary, but an early refusal avoids visible UX
    // damage and prevents a caught nuke refusal from falling through to the
    // metadata delete.
    await beforeOpfsMutation();
    await withMutation(appId, async () => {
      await tracker.closeTab(appId);
      await new Promise((r) => setTimeout(r, 100));
      // Every App now owns a separate peerd-git/app/<id> DAG and remote
      // configuration. Deletion is one fail-closed transaction: preserve the
      // catalog/worktree recovery handle unless Git cleanup succeeds, and never
      // claim deletion while either durable byte root remains.
      await repositories?.destroyApp?.(appId);
      await guardedOpfsForApp(appId).nuke();
      // why: Signed seed bytes must leave with their App.
      await idb?.del('apps', `dweb-seed:${appId}`);
      // why: The art row is not in the catalog, so it must leave here.
      await idb?.del('apps', `app-art:${appId}`);
      artPaths.delete(appId);
      await registry.delete(appId);
    });
    return true;
  };

  /** @param {{ appId?: string, sessionId?: string, to: string }} args */
  const restoreVersion = async ({ appId, sessionId, to }) => {
    if (!repositories?.restoreApp) throw new Error('browser Git is unavailable');
    const id = await resolveId({ appId, sessionId });
    const result = await withMutation(id, () => repositories.restoreApp(id, { to }));
    await onManifestMutation(id);
    await refreshArt(id);
    await tracker.reloadTab(id).catch(() => {});
    return result;
  };

  /** @param {{ appId?: string, sessionId?: string, name: string }} args */
  const checkoutBranch = async ({ appId, sessionId, name }) => {
    if (!repositories?.checkout) throw new Error('browser Git is unavailable');
    const id = await resolveId({ appId, sessionId });
    const result = await withMutation(id, () => repositories.checkout({ kind: 'app', id }, { name }));
    await onManifestMutation(id);
    await refreshArt(id);
    await tracker.reloadTab(id).catch(() => {});
    return result;
  };

  /**
   * Substring search. Metadata first (name + tags), then a linear
   * scan of every file in every app for body matches. Slower than the
   * old single-body search; fine at v1 scale.
   * @param {string} [query]
   */
  const search = async (query) => {
    const q = (query ?? '').trim();
    if (!q) return [];
    const ql = q.toLowerCase();
    const metaHits = await registry.searchMetadata(q);
    /** @type {Map<string, { app: import('/peerd-engine/app-registry.js').AppRecord, snippet: string | null, rank: number }>} */
    const byId = new Map();
    for (const m of metaHits) byId.set(m.id, { app: m, snippet: null, rank: 2 });

    // Body scan
    const allApps = await registry.list();
    for (const app of allApps) {
      try {
        const opfs = guardedOpfsForApp(app.id);
        const files = await opfs.list();
        for (const f of files) {
          const path = f.path.replace(/^\/+/, '');
          let bytes;
          try { bytes = await opfs.readBytes(path); } catch { continue; }
          if (isBinaryAppFile(path, bytes, app.fileKinds?.[path])) continue;
          const content = fromUtf8(bytes);
          const idx = content.toLowerCase().indexOf(ql);
          if (idx < 0) continue;
          const start = Math.max(0, idx - 60);
          const end = Math.min(content.length, idx + q.length + 60);
          const snippet = (start > 0 ? '…' : '')
            + content.slice(start, end).replace(/\s+/g, ' ').trim()
            + (end < content.length ? '…' : '');
          const cur = byId.get(app.id);
          if (cur) { cur.snippet = `${path}: ${snippet}`; cur.rank += 1; }
          else { byId.set(app.id, { app, snippet: `${path}: ${snippet}`, rank: 1 }); }
          break;          // one snippet per app is enough
        }
      } catch { /* skip apps with broken OPFS */ }
    }

    return Array.from(byId.values()).sort((a, b) => b.rank - a.rank);
  };

  return {
    resolveId,
    create, createFromGit, update,
    writeFile, writeFiles, compareAndWriteFile, readFile, readFileBytes, replaceFiles, listFiles, deleteFile,
    replaceVersionedFilesUnlocked,
    snapshotFiles, snapshotFilesBase64,
    open,
    delete: deleteApp,
    deriveArt: refreshArt,
    readArt,
    restoreVersion,
    checkoutBranch,
    search,
    opfsForApp: guardedOpfsForApp,
    withWriteLock,
    repositories,
  };
};

/** @typedef {Pick<ReturnType<typeof createAppClient>, 'create'|'delete'|'opfsForApp'>} AppClient */


/** @param {AppClient} appClient @param {{id?:string}|null} fork @param {unknown} cause */
export const throwAfterForkRollback = async (appClient, fork, cause) => {
  if (!fork?.id) throw cause;
  try {
    if (await appClient.delete(fork.id) !== true) throw new Error('fork cleanup refused');
  } catch (cleanupCause) {
    throw Object.assign(new AggregateError(
      [cause, cleanupCause], 'Could not remove the local copy after a failure',
    ), {
      code: 'dweb-update-fork-rollback-incomplete',
      performed: true, outcomeKnown: false,
      outcomeKind: 'host-lost', retryable: false,
    });
  }
  throw cause;
};

/**
 * The caller holds the source app's write lock.
 * @param {AppClient} appClient
 * @param {Pick<ReturnType<typeof createAppClient>['repositories'], 'fork'>} repositories
 * @param {import('/peerd-engine/app-registry.js').AppRecord} record
 * @param {string} name
 * @param {'based_on'|'forked_from'} field
 * @param {()=>boolean} isCurrent
 */
export const forkApp = async (appClient, repositories, record, name, field, isCurrent) => {
  const { files } = await readAppFiles(appClient.opfsForApp(record.id));
  if (!isCurrent()) return null;
  let fork = null;
  try {
    fork = await appClient.create({
      name, files, fileKinds: record.fileKinds ?? {}, entryFile: record.entryFile,
      tags: [...new Set([...(record.tags ?? []), 'fork'])],
      // why: A local copy must leave the publisher's update stream.
      dweb: {
        uri: null, publisher: null, hash: null, local: true,
        // why: An app that was never shared has no origin that others can find.
        ...(record.dweb?.publisher && record.dweb?.dwapp_id ? { [field]: {
          publisher: record.dweb.publisher,
          dwapp_id: record.dweb.dwapp_id,
          version_id: record.dweb.version_id ?? null,
        } } : {}),
      },
      source: 'local',
    });
    await repositories.fork({ kind: 'app', id: record.id }, { kind: 'app', id: fork.id });
    return fork;
  } catch (cause) {
    return throwAfterForkRollback(appClient, fork, cause);
  }
};
