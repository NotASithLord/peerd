// @ts-check
// Inject privileged collaborators and share pure App identity validation.

import { forkApp } from '../app-client.js';
import { APP_DATA_PATH_RE, appReleaseDescriptorMatches } from '/shared/app-dweb-identity.js';
import { withAppSize } from '../kernel-app-catalog.js';

/**
 * Await work through the same cancellation boundary as the operation it gates.
 * The underlying one-time hydration may still finish for other callers, but a
 * stopped or expired run no longer waits for it or proceeds to egress.
 * @template T
 * @param {() => Promise<T>} start
 * @param {AbortSignal | null} signal
 * @returns {Promise<T>}
 */
const awaitWithinSignal = (start, signal) => {
  if (!signal) return Promise.resolve().then(start);
  if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve().then(start).then((value) => {
      signal.removeEventListener('abort', onAbort);
      resolve(value);
    }, (error) => {
      signal.removeEventListener('abort', onAbort);
      reject(error);
    });
  });
};

const MAX_ART_APP_IDS = 60;

/**
 * @param {Record<string, any>} deps
 * @returns {Record<string, (msg?: any, sender?: any, context?: any) => Promise<any>>}
 */
export const makeEngineRoutes = (deps) => {
  const {
    vault, auditLog, pushState, browser, vmHttpFetch,
    appRegistry, vmRegistry, jsRegistry, podRegistry, podTabTracker, appClient, appTabTracker,
    appQuiescence,
    opfsHelpers, NOTEBOOK_OPFS_ROOT, APP_UPLOAD_OPFS_ROOT, APP_FILE_UPLOAD_ENABLED, IMAGE_PIN_STORAGE_KEY,
    artifactEngine,
    ArtifactTooLargeError, EnvelopeFormatError, EnvelopeIntegrityError,
    settingsStore, DWEB_ENABLED, applyWebExtract, withDwebPublication, withAppLifecycle,
    listOffscreenContexts, scriptRuns, isOffscreenSender, awaitDenylistPolicy, assertOpfsWritable,
    repositories, parseAppManifest, podGitRemoteOperation, getCurrentSessionId, onAppDeleted,
  } = deps;
  const {
    buildAppExport, buildNotebookExport, buildVmRecipeExport,
    openEnvelope, inspectEnvelope, exportFilename,
  } = artifactEngine;
  if (typeof awaitDenylistPolicy !== 'function') {
    throw new TypeError('makeEngineRoutes: awaitDenylistPolicy is required');
  }
  if (!repositories || typeof repositories.coordinate !== 'function') {
    throw new TypeError('makeEngineRoutes: repositories is required');
  }
  if (typeof parseAppManifest !== 'function') {
    throw new TypeError('makeEngineRoutes: parseAppManifest is required');
  }
  if (typeof podGitRemoteOperation !== 'function') {
    throw new TypeError('makeEngineRoutes: podGitRemoteOperation is required');
  }
  if (!artifactEngine || [
    buildAppExport, buildNotebookExport, buildVmRecipeExport,
    openEnvelope, inspectEnvelope, exportFilename,
  ].some((operation) => typeof operation !== 'function')) {
    throw new TypeError('makeEngineRoutes: artifactEngine is required');
  }
  /** @param {unknown} error @param {any} ErrorClass */
  const isArtifactError = (error, ErrorClass) => error instanceof ErrorClass
    || (typeof ErrorClass?.name === 'string'
      && /** @type {{name?:unknown}} */ (error)?.name === ErrorClass.name);

  /** @param {unknown} error */
  const envelopeRefusal = (error) => (isArtifactError(error, EnvelopeFormatError)
      || isArtifactError(error, EnvelopeIntegrityError)
      || isArtifactError(error, ArtifactTooLargeError)
    // why cast: the error classes arrive via the `any` deps bag, so
    // instanceof can't narrow `e` for tsc, so read .message off a view.
    ? { ok: false, error: /** @type {{ message?: string }} */ (error).message } : null);
  /** @param {unknown} envelope */
  const applyEnvelope = async (envelope) => {
    let opened;
    try {
      opened = await openEnvelope(envelope);
    } catch (e) {
      const refusal = envelopeRefusal(e);
      if (refusal) return refusal;
      throw e;
    }
    const { kind, name, entry, files, fileKinds, meta } = opened;
    // why: Apps keep raw bytes, but Notebooks use text files.
    const textFiles = () => {
      /** @type {Record<string, string>} */
      const out = {};
      const dec = new TextDecoder();
      for (const [path, bytes] of Object.entries(files)) out[path] = dec.decode(bytes);
      return out;
    };
    let result;
    if (kind === 'app') {
      let record;
      try {
        record = await appClient.create({
          name,
          files,
          fileKinds,
          tags: Array.isArray(meta.tags) ? meta.tags : [],
          entryFile: entry,
          source: 'imported',
          allowDweb: DWEB_ENABLED,
        });
      } catch (e) {
        return { ok: false, error: /** @type {{ message?: string }} */ (e)?.message ?? String(e) };
      }
      result = { ok: true, kind, id: record.id };
    } else if (kind === 'notebook') {
      // why: Refuse before a read-only workspace gets an empty record.
      try { await assertOpfsWritable(); }
      catch (error) {
        return {
          ok: false,
          error: /** @type {{ message?: string }} */ (error)?.message ?? String(error),
        };
      }
      const record = await jsRegistry.create({ name });
      const opfs = opfsHelpers([NOTEBOOK_OPFS_ROOT, record.id]);
      for (const [path, content] of Object.entries(textFiles())) {
        await opfs.write(path, content);
      }
      result = { ok: true, kind, id: record.id };
    } else {
      const record = await vmRegistry.create({ name });
      // why: Existing local TOFU evidence wins over imported evidence.
      const image = meta.image;
      if (typeof image?.url === 'string' && typeof image?.pin?.headSha256 === 'string') {
        const stored = await browser.storage.local.get(IMAGE_PIN_STORAGE_KEY);
        const pins = stored?.[IMAGE_PIN_STORAGE_KEY] ?? {};
        if (!pins[image.url]) {
          pins[image.url] = {
            totalBytes: Number.isInteger(image.pin.totalBytes) ? image.pin.totalBytes : null,
            headSha256: image.pin.headSha256,
            pinnedAt: Date.now(),
          };
          await browser.storage.local.set({ [IMAGE_PIN_STORAGE_KEY]: pins });
        }
      }
      result = { ok: true, kind, id: record.id };
    }
    auditLog.append({ type: 'artifact_imported', details: { kind, id: result.id, name } }).catch(() => {});
    pushState();
    return result;
  };

  /** @param {string} appId @param {() => Promise<any>} operation */
  const coordinateApp = (appId, operation) => repositories.coordinate(
    { kind: 'app', id: appId },
    async () => operation(),
  );
  /** @param {string} appId @param {() => Promise<any>} operation */
  const quiesceApp = (appId, operation, close = true) => appQuiescence.run(
    appId,
    () => coordinateApp(appId, operation),
    { close },
  );
  /** @param {string} appId @param {() => Promise<any>} operation */
  const mutateApp = (appId, operation) => appQuiescence.run(
    appId, () => coordinateApp(appId, operation), { close: true, invalidateDweb: true },
  );
  /** @param {unknown} cause @param {string} action */
  const repositoryFailure = (cause, action) => {
    const detail = /** @type {{code?:string,outcomeKnown?:boolean,message?:string}} */ (cause);
    const outcomeKnown = detail?.outcomeKnown !== false;
    return {
      ok: false,
      code: detail?.code ?? 'repository-operation-failed',
      outcomeKnown,
      retryable: outcomeKnown,
      error: outcomeKnown
        ? `Peerd could not ${action}. Try again.`
        : `Peerd could not confirm the result of trying to ${action}. Refresh Git history to reconcile before trying again.`,
    };
  };
  /** @param {unknown} appId @param {any} sender */
  const ownsAppTab = (appId, sender) => typeof appId === 'string'
    && sender?.tab?.id != null
    && appTabTracker.getTabId(appId) === sender.tab.id
    && appTabTracker.parseIdFromUrl?.(sender.tab.url) === appId;

  /** @param {unknown} value */
  const shellLine = (value) => `${String(value ?? '')}\n`;
  /** @param {any} error */
  const podGitFailure = (error) => ({ stdout: '', stderr: `git: ${error?.message ?? String(error)}\n`, exitCode: 1 });
  /** @param {string[]} argv @param {string} name */
  const optionValue = (argv, name) => {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  /** @type {Map<string, Set<AbortController>>} */
  const podJobControllers = new Map();
  /** @param {string} podId @param {string} jobId */
  const podJobKey = (podId, jobId) => `${podId}:${jobId}`;
  /** @param {string} podId @param {unknown} jobId */
  const registerPodController = (podId, jobId) => {
    if (typeof jobId !== 'string' || !/^job-[a-z0-9-]{1,100}$/i.test(jobId)) return null;
    const key = podJobKey(podId, jobId);
    const controller = new AbortController();
    const controllers = podJobControllers.get(key) ?? new Set();
    controllers.add(controller);
    podJobControllers.set(key, controllers);
    return {
      controller,
      release: () => {
        controllers.delete(controller);
        if (!controllers.size) podJobControllers.delete(key);
      },
    };
  };
  /** @param {unknown} podId @param {any} sender */
  const podSenderError = async (podId, sender) => {
    const record = typeof podId === 'string' ? await podRegistry.get(podId) : null;
    if (!record) return 'pod-not-found';
    const ownedTab = podTabTracker.getTabId(podId);
    return ownedTab == null || sender?.tab?.id !== ownedTab
      ? 'pod-sender-not-instance-pinned'
      : null;
  };
  // why: a Pod holding files from an App another person published must not
  // reach the web or a Git remote until the user says so in the Pod tab.
  /** @param {{outsideFiles?:{publisher?:unknown}|null}|null} record */
  const outsideFilesRefusal = (record) => record?.outsideFiles
    ? `This Pod has files from an App made by someone else (${String(record.outsideFiles.publisher ?? 'unknown')}). Web access and Git remotes are off until the user allows them again in the Pod tab.`
    : null;
  /** @param {unknown} value */
  const canonicalUrl = (value) => {
    try { return new URL(String(value)).href; }
    catch { return null; }
  };

  /** why: Remote Pod Git requires an exact tab and target grant.
   * @param {any} msg @param {any} sender */
  const runPodGit = async ({ podId, jobId, argv = [], remoteGrant = null }, sender) => {
    if (typeof podId !== 'string' || !Array.isArray(argv)) {
      return { ok: false, error: 'podId-and-argv-required' };
    }
    const senderError = await podSenderError(podId, sender);
    if (senderError) return { ok: false, error: senderError };
    const ref = { kind: 'pod', id: podId };
    // why: One transaction prevents a remote change after target approval.
    return repositories.coordinate(ref, async () => {
    const [command = '', ...args] = argv.map(String);
    const remoteOp = podGitRemoteOperation(argv);
    const outsideFiles = remoteOp ? outsideFilesRefusal(await podRegistry.get(podId)) : null;
    if (outsideFiles) {
      return { ok: true, result: { stdout: '', stderr: `git ${command}: ${outsideFiles}\n`, exitCode: 126 } };
    }
    /** @type {string|undefined} */ let expectedRemote;
    if (remoteOp && remoteGrant !== true) {
      let target = null;
      if (remoteOp === 'clone' || remoteOp === 'link') {
        target = args.find((arg) => /^https:\/\//i.test(arg)) ?? null;
      } else {
        target = (await repositories.getRemote(ref))?.url ?? null;
      }
      const granted = remoteGrant && typeof remoteGrant === 'object'
        && remoteGrant.op === remoteOp
        && canonicalUrl(remoteGrant.url) !== null
        && canonicalUrl(remoteGrant.url) === canonicalUrl(target);
      if (!granted) {
        return {
          ok: true,
          result: {
            stdout: '',
            stderr: `git ${command}: remote operation requires an exact explicit authorization\n`,
            exitCode: 126,
          },
        };
      }
      if (remoteOp === 'fetch' || remoteOp === 'push') expectedRemote = target ?? undefined;
    }
    if ((remoteOp === 'fetch' || remoteOp === 'push') && expectedRemote === undefined) {
      expectedRemote = (await repositories.getRemote(ref))?.url;
    }
    const abortable = remoteOp && typeof jobId === 'string'
      ? registerPodController(podId, jobId)
      : null;
    try {
      if (remoteOp) {
        await awaitWithinSignal(awaitDenylistPolicy, abortable?.controller.signal ?? null);
        if (abortable?.controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
      }
      let result;
      if (command === 'init') {
        const oid = await repositories.init(ref);
        result = { stdout: shellLine(oid ? 'Initialized Peerd Pod repository' : 'Initialized empty Peerd Pod repository'), stderr: '', exitCode: 0 };
      } else if (command === 'status') {
        const state = await repositories.status(ref);
        const changed = state.changed.map((/** @type {{status:string,path:string}} */ entry) => `${entry.status.padEnd(8)} ${entry.path}`);
        result = { stdout: `${state.branch ? `On branch ${state.branch}\n` : 'No commits yet\n'}${changed.length ? `${changed.join('\n')}\n` : 'working tree clean\n'}`, stderr: '', exitCode: 0 };
      } else if (command === 'add') {
        const staged = await repositories.stage(ref, { paths: args.length ? args : ['.'] });
        result = { stdout: staged.staged.length ? `${staged.staged.join('\n')}\n` : '', stderr: '', exitCode: 0 };
      } else if (command === 'commit') {
        const message = optionValue(args, '-m') ?? optionValue(args, '--message');
        if (!message) return { ok: true, result: { stdout: '', stderr: 'git commit: -m <message> is required\n', exitCode: 2 } };
        const committed = await repositories.commit(ref, { message });
        result = { stdout: committed.created ? shellLine(`[${committed.oid?.slice(0, 10)}] ${message}`) : 'nothing to commit\n', stderr: '', exitCode: 0 };
      } else if (command === 'log') {
        const depth = Math.min(200, Math.max(1, Number(optionValue(args, '-n') ?? optionValue(args, '--max-count')) || 20));
        const rows = await repositories.history(ref, { depth });
        result = { stdout: rows.map((/** @type {{oid:string,message:string}} */ row) => `${row.oid.slice(0, 10)} ${row.message}`).join('\n') + (rows.length ? '\n' : ''), stderr: '', exitCode: 0 };
      } else if (command === 'branch') {
        const name = args.find((arg) => !arg.startsWith('-'));
        if (name) {
          const created = await repositories.branch(ref, { name, checkout: false });
          result = { stdout: shellLine(created.branch), stderr: '', exitCode: 0 };
        } else {
          const [names, state] = await Promise.all([repositories.branches(ref), repositories.status(ref)]);
          result = { stdout: names.map((/** @type {string} */ entry) => `${entry === state.branch ? '* ' : '  '}${entry}`).join('\n') + (names.length ? '\n' : ''), stderr: '', exitCode: 0 };
        }
      } else if (command === 'checkout' || command === 'switch') {
        const name = args.find((arg) => !arg.startsWith('-'));
        if (!name) return { ok: true, result: { stdout: '', stderr: `git ${command}: branch required\n`, exitCode: 2 } };
        const checked = await repositories.checkout(ref, { name });
        result = { stdout: shellLine(`Switched to branch '${checked.branch}'`), stderr: '', exitCode: 0 };
      } else if (command === 'clone') {
        const positional = args.filter((arg, index) => !arg.startsWith('-')
          && args[index - 1] !== '-b' && args[index - 1] !== '--branch'
          && args[index - 1] !== '--depth');
        const url = positional[0];
        if (!url) return { ok: true, result: { stdout: '', stderr: 'git clone: HTTPS URL required\n', exitCode: 2 } };
        const cloned = await repositories.clone(ref, {
          url,
          ref: optionValue(args, '-b') ?? optionValue(args, '--branch'),
          depth: Math.min(500, Math.max(1, Number(optionValue(args, '--depth')) || 50)),
          signal: abortable?.controller.signal,
        });
        result = { stdout: shellLine(`Cloned ${cloned.remote.url}`), stderr: '', exitCode: 0 };
      } else if (command === 'fetch') {
        const fetched = await repositories.fetch(ref, {
          signal: abortable?.controller.signal, expectedRemote,
        });
        result = { stdout: shellLine(`Fetched ${fetched.remote.url}`), stderr: '', exitCode: 0 };
      } else if (command === 'push') {
        const branchName = args.find((arg) => !arg.startsWith('-') && arg !== 'origin');
        const pushed = await repositories.push(ref, {
          ...(branchName ? { ref: branchName } : {}),
          signal: abortable?.controller.signal, expectedRemote,
        });
        result = pushed.ok
          ? { stdout: shellLine(`Pushed ${pushed.branch} to ${pushed.remote.url}`), stderr: '', exitCode: 0 }
          : { stdout: '', stderr: shellLine(pushed.error || 'push rejected'), exitCode: 1 };
      } else if (command === 'remote') {
        const url = args.find((arg) => /^https:\/\//i.test(arg));
        if (url && (args.includes('add') || args.includes('set-url'))) {
          const remote = await repositories.setRemote(ref, { url });
          result = { stdout: '', stderr: '', exitCode: 0, remote };
        } else {
          const remote = await repositories.getRemote(ref);
          result = { stdout: remote ? `${args.includes('-v') ? `origin\t${remote.url} (fetch)\norigin\t${remote.url} (push)` : 'origin'}\n` : '', stderr: '', exitCode: 0 };
        }
      } else {
        result = { stdout: '', stderr: `git: unsupported Pod subcommand '${command || '(none)'}'\n`, exitCode: 2 };
      }
      auditLog.append({ type: 'pod_git_command', details: { podId, command, exitCode: result.exitCode } }).catch(() => {});
      return { ok: true, result };
    } catch (error) {
      if (/** @type {{outcomeKnown?:unknown}} */ (error)?.outcomeKnown === false) {
        return {
          ok: false,
          error: 'Git may have completed, but Peerd could not confirm the result. Refresh Git history before trying again.',
          code: /** @type {{code?:string}} */ (error)?.code ?? 'pod-git-outcome-unknown',
          outcomeKnown: false,
          outcomeKind: 'unknown',
          retryable: false,
        };
      }
      const result = podGitFailure(error);
      auditLog.append({
        type: 'pod_git_command',
        details: {
          podId, command, exitCode: 1,
          error: /** @type {{message?:string}} */ (error)?.message ?? String(error),
        },
      }).catch(() => {});
      return { ok: true, result };
    } finally {
      abortable?.release();
    }
    });
  };

  /** @type {Map<string, AbortController>} */
  const notebookFetchControllers = new Map();
  /** @param {unknown} abortToken @param {unknown} notebookId @param {any} sender */
  const notebookFetchKey = (abortToken, notebookId, sender) => {
    if (typeof abortToken !== 'string' || abortToken.length > 128
      || typeof notebookId !== 'string' || notebookId.length > 128) return null;
    const notebookRoot = browser.runtime.getURL('engine-tabs/notebook-tab/');
    const senderUrl = sender?.url ?? sender?.tab?.url;
    if (!senderUrl?.startsWith(notebookRoot)) return null;
    try {
      if (new URL(senderUrl).hash.slice(1).split(/[?&]/)[0] !== notebookId) return null;
    } catch { return null; }
    return `${notebookId}:${abortToken}`;
  };

  return {
    'pod/git': runPodGit,
    'pod/cancel-io': async ({ podId, jobId }, sender) => {
      const senderError = await podSenderError(podId, sender);
      if (senderError) return { ok: false, error: senderError };
      const controllers = podJobControllers.get(podJobKey(podId, jobId));
      for (const controller of controllers ?? []) controller.abort('Pod job cancelled');
      return { ok: true, cancelled: controllers?.size ?? 0 };
    },
    'pod/web-fetch': async ({ podId, jobId, url, method, headers, body }, sender) => {
      const senderError = await podSenderError(podId, sender);
      if (senderError) return { ok: false, error: senderError };
      if (typeof url !== 'string' || !url) return { ok: false, error: 'url-required' };
      const outsideFiles = outsideFilesRefusal(await podRegistry.get(podId));
      if (outsideFiles) return { ok: false, error: outsideFiles };
      const abortable = registerPodController(podId, jobId);
      try {
        await awaitWithinSignal(awaitDenylistPolicy, abortable?.controller.signal ?? null);
        if (abortable?.controller.signal.aborted) return { ok: false, error: 'aborted' };
        return await vmHttpFetch({
          url, method, headers, body,
          signal: abortable?.controller.signal,
          noCache: true,
          maxBodyBytes: 16 * 1024 * 1024,
        });
      } catch (error) {
        const value = /** @type {{name?:string,message?:string}} */ (error);
        return {
          ok: false,
          error: value?.name === 'AbortError'
            ? 'aborted'
            : value?.name === 'DenylistPolicyUnavailableError'
              ? 'The sensitive-origin policy is unavailable. Network access is blocked.'
              : value?.message ?? String(error),
        };
      } finally {
        abortable?.release();
      }
    },
    'pod/get-meta': async ({ podId }, sender) => {
      const senderError = await podSenderError(podId, sender);
      if (senderError) return { ok: false, error: senderError };
      const record = await podRegistry.get(podId);
      return {
        ok: true,
        record: {
          id: record.id, name: record.name, persistent: record.persistent !== false,
          outsideFiles: record.outsideFiles ?? null,
        },
      };
    },
    // why only the Pod's own tab: its button is a user gesture. Pod jobs run in
    // sealed Workers with no extension messaging, so they cannot send this.
    'pod/clear-outside-files': async ({ podId }, sender) => {
      const senderError = await podSenderError(podId, sender);
      if (senderError) return { ok: false, error: senderError };
      if (!await podRegistry.update(podId, { outsideFiles: null })) return { ok: false, error: 'pod-not-found' };
      auditLog.append({ type: 'pod_outside_files_cleared', details: { podId } }).catch(() => {});
      return { ok: true };
    },
    // why: The worker stays authoritative for OPFS write posture.
    'lifecycle/assert-opfs-writable': async (_msg, sender = undefined) => {
      const notebookHost = browser.runtime.getURL('engine-tabs/notebook-tab/index.html');
      const senderUrl = sender?.url ?? sender?.tab?.url;
      const trustedHost = isOffscreenSender?.(sender)
        || (typeof senderUrl === 'string'
          && senderUrl.split(/[?#]/)[0] === notebookHost);
      if (!trustedHost) return { ok: false, error: 'unauthorized OPFS posture request' };
      try {
        await assertOpfsWritable();
        return { ok: true };
      } catch (error) {
        return {
          ok: false,
          error: /** @type {{ message?: string }} */ (error)?.message ?? String(error),
        };
      }
    },

    // why: vmHttpFetch adds cache, credentials, size, and byte transport to the egress gate.
    'sw/web-fetch': async ({ url, method, headers, body, gitAuth, noCache, extract, runId, ownerSessionId, deadlineAt, abortToken, notebookId }, sender = undefined) => {
      if (typeof url !== 'string' || url.length === 0) {
        return { ok: false, error: 'url-required' };
      }
      /** @type {AbortController | null} */
      let runController = null;
      /** @type {AbortSignal | null} */
      let sourceSignal = null;
      /** @type {(() => void) | null} */
      let onAbort = null;
      /** @type {ReturnType<typeof setTimeout> | null} */
      let deadlineTimer = null;
      const notebookKey = notebookFetchKey(abortToken, notebookId, sender);
      const carriesRun = runId !== undefined || ownerSessionId !== undefined;
      if (carriesRun) {
        if (typeof runId !== 'string' || typeof ownerSessionId !== 'string'
          || !isOffscreenSender?.(sender)
          || scriptRuns?.ownerFor(runId) !== ownerSessionId
          || scriptRuns?.allows(runId, 'egress') !== true
          || scriptRuns?.admitCodeOp(runId, 'egress') !== true) {
          return { ok: false, error: 'web_fetch_unknown_finished_foreign_or_over_limit_run' };
        }
        sourceSignal = scriptRuns.signalFor(runId);
        if (sourceSignal?.aborted) return { ok: false, error: 'aborted' };
        runController = new AbortController();
        onAbort = () => runController?.abort();
        sourceSignal?.addEventListener('abort', onAbort, { once: true });
        if (typeof deadlineAt === 'number' && Number.isFinite(deadlineAt)) {
          const remaining = deadlineAt - Date.now();
          if (remaining <= 0) runController.abort();
          else deadlineTimer = setTimeout(() => runController?.abort(), remaining);
        }
      } else if (notebookKey) {
        if (notebookFetchControllers.has(notebookKey)) {
          return { ok: false, error: 'duplicate_notebook_fetch_token' };
        }
        runController = new AbortController();
        notebookFetchControllers.set(notebookKey, runController);
        if (typeof deadlineAt === 'number' && Number.isFinite(deadlineAt)) {
          const remaining = deadlineAt - Date.now();
          if (remaining <= 0) runController.abort();
          else deadlineTimer = setTimeout(() => runController?.abort(), remaining);
        }
      }
      try {
        // why: Stop and deadline also cancel policy hydration before egress.
        await awaitWithinSignal(
          awaitDenylistPolicy,
          runController?.signal ?? null,
        );
        if (runController?.signal.aborted) return { ok: false, error: 'aborted' };
        const resp = await vmHttpFetch({
          url, method, headers, body, gitAuth, noCache: noCache === true,
          ...(runController ? { signal: runController.signal } : {}),
        });
        return await applyWebExtract(resp, extract, url);
      } catch (e) {
        const ev = /** @type {{ name?: string, message?: string }} */ (e);
        return { ok: false, error: ev?.name === 'AbortError'
          ? 'aborted'
          : ev?.name === 'DenylistPolicyUnavailableError'
            ? 'The sensitive-origin policy is unavailable. Network access is blocked.'
          : ev?.name === 'EgressDeniedError'
            ? `denylisted: ${ev.message}` : (ev?.message ?? String(e)) };
      } finally {
        if (deadlineTimer) clearTimeout(deadlineTimer);
        if (sourceSignal && onAbort) sourceSignal.removeEventListener('abort', onAbort);
        if (notebookKey && notebookFetchControllers.get(notebookKey) === runController) {
          notebookFetchControllers.delete(notebookKey);
        }
      }
    },
    'sw/web-fetch-abort': async ({ abortToken, notebookId }, sender = undefined) => {
      const key = notebookFetchKey(abortToken, notebookId, sender);
      const controller = key ? notebookFetchControllers.get(key) : null;
      controller?.abort();
      return { ok: true, aborted: controller != null };
    },

    // --- App metadata fetch -----------------------------------------------
    // app-tab/index.html requests its name + entry filename here at load
    // time. The parent then reads files from OPFS directly + composes the
    // body before posting to the sandboxed runner.
    'app/get-meta': async ({ appId }, sender) => {
      if (typeof appId !== 'string') return { ok: false, error: 'appId-required' };
      if (!ownsAppTab(appId, sender)) return { ok: false, error: 'app-data-unauthorized' };
      try {
        return await appTabTracker.withDwebAuthority(appId, () => appClient.withWriteLock(appId, async () => {
        const meta = await appRegistry.get(appId);
        if (!meta) return { ok: false, error: 'app-not-found' };
        let runtimeEntryFile = meta.entryFile;
        let runtimeDweb = meta.dweb ?? null;
        let runtimeAgent = { kind: 'bound-app', profile: 'developer', surface: 'code' };
        try {
          const contract = parseAppManifest(await appClient.readFile({ appId, path: 'peerd.json' }));
          const paths = new Set((await appClient.listFiles({ appId })).map((/** @type {{path:string}} */ file) => file.path.replace(/^\/+/, '')));
          if (!paths.has(contract.entry)) return { ok: false, error: `peerd.json entry is missing: ${contract.entry}` };
          runtimeDweb = contract.capabilities.includes('dweb') && DWEB_ENABLED
            ? (meta.dweb ?? { uri: null, publisher: null, hash: null, local: true })
            : null;
          runtimeAgent = contract.agent;
          runtimeEntryFile = contract.entry;
        } catch (error) {
          if ((/** @type {{name?:string}} */ (error)).name !== 'NotFoundError') {
            return { ok: false, error: /** @type {{message?:string}} */ (error)?.message ?? String(error) };
          }
        }
        // dweb meta unlocks the app-tab bridge for dwapps (preview builds);
        // harmless null elsewhere.
        const installedBytesMatch = !runtimeDweb?.hash || (appReleaseDescriptorMatches(meta)
          && typeof runtimeDweb.git_oid === 'string'
          && await repositories.matches({ kind: 'app', id: appId },
            { at: runtimeDweb.git_oid, excludeAppData: true }).catch(() => false));
        if (!installedBytesMatch) runtimeDweb = { ...runtimeDweb, forked: true };
        if (runtimeDweb) runtimeDweb = { ...runtimeDweb, generation: appTabTracker.getDwebGeneration(appId) };
        return {
          ok: true,
          name: meta.name,
          entryFile: runtimeEntryFile,
          fileKinds: meta.fileKinds ?? {},
          dweb: runtimeDweb,
          agent: runtimeAgent,
        };
        }));
      } catch (e) {
        return { ok: false, error: /** @type {{ message?: string }} */ (e)?.message ?? String(e) };
      }
    },

    'app/editor-write': async ({ appId, path, content, runtimeData = false }, sender) => {
      if (typeof appId !== 'string') return { ok: false, error: 'appId-required' };
      if (typeof path !== 'string') return { ok: false, error: 'path-required' };
      if (typeof content !== 'string') return { ok: false, error: 'content-required' };
      if (!ownsAppTab(appId, sender) || (runtimeData && !APP_DATA_PATH_RE.test(path))) return { ok: false, error: 'app-data-unauthorized' };
      try {
        const result = await appClient.writeFile({ appId, path, content, reload: false, invalidateDweb: !runtimeData });
        return { ok: true, ...result };
      } catch (e) {
        return { ok: false, error: /** @type {{ message?: string }} */ (e)?.message ?? String(e) };
      }
    },

    'app/editor-delete': async ({ appId, path, runtimeData = false }, sender) => {
      if (typeof appId !== 'string') return { ok: false, error: 'appId-required' };
      if (typeof path !== 'string') return { ok: false, error: 'path-required' };
      if (!ownsAppTab(appId, sender) || (runtimeData && !APP_DATA_PATH_RE.test(path))) return { ok: false, error: 'app-data-unauthorized' };
      try {
        await appClient.deleteFile({ appId, path, reload: false, invalidateDweb: !runtimeData });
        return { ok: true };
      } catch (e) {
        if (runtimeData && (/** @type {{name?:string}} */ (e))?.name === 'NotFoundError') return { ok: true };
        return { ok: false, error: /** @type {{ message?: string }} */ (e)?.message ?? String(e) };
      }
    },

    // why: The worker owns the IndexedDB VM registry.
    'vm/get-meta': async ({ vmId }) => {
      if (typeof vmId !== 'string') return { ok: false, error: 'vmId-required' };
      try {
        const record = await vmRegistry.get(vmId);
        if (!record) return { ok: false, error: 'vm-not-found' };
        // why: The VM tab has no settings store.
        return { ok: true, record, devMode: !!settingsStore.get().devMode };
      } catch (e) {
        return { ok: false, error: /** @type {{ message?: string }} */ (e)?.message ?? String(e) };
      }
    },

    // why no vault gate: Library, New tab, and Discover list/open/manage apps
    // without a passcode. Secrets and agent state stay behind unlock.
    'apps/list': async () => {
      try {
        return { ok: true, apps: (await appRegistry.list()).map(withAppSize) };
      } catch (e) {
        return { ok: false, error: /** @type {{ message?: string }} */ (e)?.message ?? String(e) };
      }
    },
    // why a separate read: the catalog holds art digests only. The pictures
    // come from their own rows, already checked when they were stored.
    'apps/art': async ({ appIds } = {}) => {
      if (!Array.isArray(appIds) || appIds.length > MAX_ART_APP_IDS
          || appIds.some((appId) => typeof appId !== 'string' || !appId || appId.length > 128)) {
        return { ok: false, error: 'appIds-invalid' };
      }
      try {
        return { ok: true, art: await appClient.readArt([...new Set(appIds)]) };
      } catch (e) {
        return { ok: false, error: /** @type {{ message?: string }} */ (e)?.message ?? String(e) };
      }
    },
    'apps/import-git': async (options) => {
      if (vault.isLocked()) return { ok: false, error: 'vault-locked' };
      try {
        const result = await appClient.createFromGit({
          ...options,
          sessionId: await getCurrentSessionId?.(),
          allowDweb: DWEB_ENABLED,
        });
        return { ok: true, ...result };
      } catch (e) {
        if (/** @type {{outcomeKnown?:boolean}} */ (e)?.outcomeKnown === false) {
          return {
            ok: false,
            code: /** @type {{code?:string}} */ (e)?.code ?? 'repository-operation-failed',
            outcomeKnown: false,
            retryable: false,
            error: 'Peerd could not confirm whether the Git import finished. Refresh and inspect the Library before trying again.',
          };
        }
        return { ok: false, error: /** @type {{message?:string}} */ (e)?.message ?? String(e) };
      }
    },
    'apps/favorite': async ({ appId, favorite }) => {
      if (typeof appId !== 'string') return { ok: false, error: 'appId-required' };
      if (typeof favorite !== 'boolean') return { ok: false, error: 'favorite-boolean-required' };
      try {
        const app = await appRegistry.update(appId, { favorite });
        if (!app) return { ok: false, error: 'app-not-found' };
        return { ok: true, app };
      } catch (e) {
        return { ok: false, error: /** @type {{ message?: string }} */ (e)?.message ?? String(e) };
      }
    },
    'apps/make-version': async ({ appId, name } = {}) => {
      if (typeof appId !== 'string' || !appId) return { ok: false, error: 'appId-required' };
      if (name != null && (typeof name !== 'string' || !name.trim())) return { ok: false, error: 'name-required' };
      try {
        // why: Flush edits before the copy. Keep the original app open.
        return await quiesceApp(appId, async () => {
          const record = await appRegistry.get(appId);
          if (!record) return { ok: false, error: 'app-not-found' };
          const suffix = ' (my version)';
          const title = name?.trim().slice(0, 64) ?? `${record.name.slice(0, 64 - suffix.length)}${suffix}`;
          const app = await forkApp(appClient, repositories, record, title, 'based_on', () => {
            deps.canWrite?.();
            return true;
          });
          if (!app) return { ok: false, error: 'app-version-aborted' };
          auditLog.append({ type: 'app_version_created', details: { appId: app.id, sourceAppId: appId } }).catch(() => {});
          return { ok: true, app };
        }, false);
      } catch (cause) {
        return repositoryFailure(cause, 'make a version of this app');
      }
    },
    'apps/rename': async ({ appId, name }) => {
      if (typeof appId !== 'string') return { ok: false, error: 'appId-required' };
      if (typeof name !== 'string' || !name.trim()) return { ok: false, error: 'name-required' };
      try {
        const existing = typeof appRegistry.get === 'function' ? await appRegistry.get(appId) : null;
        const preserveReleaseName = existing?.dweb?.local === true
          && typeof existing.dweb.release_name !== 'string'
          && typeof existing.name === 'string' && existing.name;
        const app = await appRegistry.update(appId, {
          name: name.trim().slice(0, 80),
          ...(preserveReleaseName ? { dweb: { ...existing.dweb, release_name: existing.name } } : {}),
        });
        if (!app) return { ok: false, error: 'app-not-found' };
        // why: reload an open tab so its title reflects the rename.
        appTabTracker.reloadTab(appId).catch(() => {});
        return { ok: true, app };
      } catch (e) {
        return { ok: false, error: /** @type {{ message?: string }} */ (e)?.message ?? String(e) };
      }
    },
    'apps/open': async ({ appId }) => {
      if (typeof appId !== 'string') return { ok: false, error: 'appId-required' };
      try {
        const sessionId = typeof getCurrentSessionId === 'function'
          ? await getCurrentSessionId()
          : null;
        await appClient.open({ appId, ...(sessionId ? { sessionId } : {}) });
        // why: Recent and the New tab tiles order apps by real opens.
        await Promise.resolve(appRegistry.update(appId, { lastOpenedAt: Date.now() })).catch(() => {});
        return { ok: true };
      } catch (e) {
        return { ok: false, error: /** @type {{ message?: string }} */ (e)?.message ?? String(e) };
      }
    },
    // why: Editor and Git writes use one mutation coordinator.
    'app/editor/read': async ({ appId, path }) => {
      if (typeof appId !== 'string' || typeof path !== 'string') return { ok: false, error: 'appId-and-path-required' };
      try { return { ok: true, content: await appClient.readFile({ appId, path }) }; }
      catch (e) { return { ok: false, error: /** @type {{message?:string}} */ (e)?.message ?? String(e) }; }
    },
    'app/editor/list': async ({ appId }) => {
      if (typeof appId !== 'string') return { ok: false, error: 'appId-required' };
      try { return { ok: true, files: await appClient.listFiles({ appId }) }; }
      catch (e) { return { ok: false, error: /** @type {{message?:string}} */ (e)?.message ?? String(e) }; }
    },
    'app/editor/write': async ({ appId, path, content }) => {
      if (typeof appId !== 'string' || typeof path !== 'string' || typeof content !== 'string') return { ok: false, error: 'appId-path-content-required' };
      try { await appClient.writeFile({ appId, path, content }); return { ok: true }; }
      catch (e) { return { ok: false, error: /** @type {{message?:string}} */ (e)?.message ?? String(e) }; }
    },
    'app/editor/delete': async ({ appId, path }) => {
      if (typeof appId !== 'string' || typeof path !== 'string') return { ok: false, error: 'appId-and-path-required' };
      try { await appClient.deleteFile({ appId, path }); return { ok: true }; }
      catch (e) { return { ok: false, error: /** @type {{message?:string}} */ (e)?.message ?? String(e) }; }
    },
    'apps/repository/status': async ({ appId }) => {
      if (typeof appId !== 'string') return { ok: false, error: 'appId-required' };
      try {
        const [status, remote, branches] = await Promise.all([
          repositories.statusApp(appId), repositories.getAppRemote(appId),
          repositories.branches({ kind: 'app', id: appId }),
        ]);
        return { ok: true, status, remote, branches };
      }
      catch (e) { return repositoryFailure(e, 'load Git status'); }
    },
    'apps/repository/history': async ({ appId, depth }) => {
      if (typeof appId !== 'string') return { ok: false, error: 'appId-required' };
      try { return { ok: true, commits: await repositories.historyApp(appId, { depth, includeSafety: true }) }; }
      catch (e) { return repositoryFailure(e, 'load Git history'); }
    },
    'apps/repository/diff': async ({ appId, from, to }) => {
      if (typeof appId !== 'string') return { ok: false, error: 'appId-required' };
      try { return { ok: true, diff: await repositories.diffApp(appId, { from: from || 'HEAD', to: to || null }) }; }
      catch (e) { return repositoryFailure(e, 'load this Git diff'); }
    },
    'apps/repository/commit': async ({ appId, message }) => {
      if (typeof appId !== 'string') return { ok: false, error: 'appId-required' };
      try {
        const result = await quiesceApp(appId, () => repositories.commitApp(appId, { message: typeof message === 'string' ? message : 'manual edit' }), false);
        await auditLog.append({ type: 'git_commit_created', details: { kind: 'app', appId, oid: result.oid, changed: result.changed.length } });
        return { ok: true, result };
      } catch (e) { return repositoryFailure(e, 'save the Git checkpoint'); }
    },
    'apps/repository/restore': async ({ appId, to }) => {
      if (typeof appId !== 'string' || typeof to !== 'string') return { ok: false, error: 'appId-and-to-required' };
      try {
        const result = await mutateApp(appId, () => repositories.restoreApp(appId, { to }));
        appTabTracker.reloadTab(appId).catch(() => {});
        await auditLog.append({ type: 'git_version_restored', details: { kind: 'app', appId, to, oid: result.oid } });
        return { ok: true, result };
      } catch (e) { return repositoryFailure(e, 'restore this Git version'); }
    },
    'apps/repository/branch': async ({ appId, name, checkout = true }) => {
      if (typeof appId !== 'string' || typeof name !== 'string') return { ok: false, error: 'appId-and-name-required' };
      try { return { ok: true, result: await (checkout === false ? coordinateApp : mutateApp)(appId, () => repositories.branch({ kind: 'app', id: appId }, { name, checkout: checkout !== false })) }; }
      catch (e) { return repositoryFailure(e, 'create this Git branch'); }
    },
    'apps/repository/checkout': async ({ appId, name }) => {
      if (typeof appId !== 'string' || typeof name !== 'string') return { ok: false, error: 'appId-and-name-required' };
      try {
        const result = await mutateApp(appId, () => repositories.checkout({ kind: 'app', id: appId }, { name }));
        appTabTracker.reloadTab(appId).catch(() => {});
        return { ok: true, result };
      } catch (e) { return repositoryFailure(e, 'switch this Git branch'); }
    },
    'apps/repository/link': async ({ appId, url }) => {
      if (typeof appId !== 'string' || typeof url !== 'string') return { ok: false, error: 'appId-and-url-required' };
      try {
        const remote = await coordinateApp(appId, () => repositories.setRemote({ kind: 'app', id: appId }, { url }));
        await auditLog.append({ type: 'git_remote_linked', details: { kind: 'app', appId, host: remote.host, url: remote.url } });
        return { ok: true, remote };
      } catch (e) { return repositoryFailure(e, 'link this Git remote'); }
    },
    'apps/repository/fetch': async ({ appId }) => {
      if (vault.isLocked()) return { ok: false, error: 'vault-locked' };
      if (typeof appId !== 'string') return { ok: false, error: 'appId-required' };
      try {
        const result = await coordinateApp(appId, async () => {
          const ref = { kind: 'app', id: appId };
          const expectedRemote = (await repositories.getRemote(ref))?.url;
          return repositories.fetch(ref, { expectedRemote });
        });
        await auditLog.append({ type: 'git_remote_fetched', details: { kind: 'app', appId, host: result.remote.host } });
        return { ok: true, result };
      } catch (e) { return repositoryFailure(e, 'fetch this Git remote'); }
    },
    'apps/repository/push': async ({ appId, branch }) => {
      if (vault.isLocked()) return { ok: false, error: 'vault-locked' };
      if (typeof appId !== 'string') return { ok: false, error: 'appId-required' };
      try {
        const result = await quiesceApp(appId, async () => {
          const ref = { kind: 'app', id: appId };
          const expectedRemote = (await repositories.getRemote(ref))?.url;
          await repositories.commitApp(appId, { message: 'checkpoint before push' });
          return repositories.push(ref, {
            ref: typeof branch === 'string' ? branch : undefined, expectedRemote,
          });
        }, false);
        await auditLog.append({ type: 'git_remote_pushed', details: { kind: 'app', appId, host: result.remote.host, branch: result.branch } });
        return { ok: result.ok, result, ...(result.ok ? {} : { error: result.error || 'push rejected (the remote may contain unrelated or newer commits)' }) };
      } catch (e) { return repositoryFailure(e, 'push this Git branch'); }
    },
    'apps/delete': async ({ appId }, /** @type {any} */ _sender = undefined, /** @type {{ unlockedAtEntry?: boolean } | undefined} */ context = undefined) => {
      if (typeof appId !== 'string') return { ok: false, error: 'appId-required' };
      const unlockedAtEntry = typeof context?.unlockedAtEntry === 'boolean'
        ? context.unlockedAtEntry : !vault.isLocked();
      const hasStr = (/** @type {unknown} */ v) => typeof v === 'string' && v.length > 0;
      const hasList = (/** @type {unknown} */ v) => Array.isArray(v) && v.some(hasStr);
      try {
        const result = await withDwebPublication(() => withAppLifecycle(appId, async () => {
          const record = await appRegistry.get(appId);
          if (!record) return { ok: false, error: 'app-not-found' };
          const d = record.dweb;
          const ownerRelease = DWEB_ENABLED && Boolean(d && (hasList(d.pending_unserve_hashes)
            || (d.local === true && (hasStr(d.hash) || hasStr(d.uri) || hasStr(d.dwapp_id) || hasStr(d.slug) || hasList(d.published_hashes)))));
          const ownerShared = DWEB_ENABLED && Boolean(ownerRelease
            || (d && (hasStr(d.room_hash) || hasStr(d.room_uri) || hasList(d.pending_room_unserve_hashes))));
          if (ownerShared && !unlockedAtEntry) return { ok: false, error: 'vault-locked' };
          if (DWEB_ENABLED && (d || record.shared)) {
            try {
              const contexts = await listOffscreenContexts(browser);
              if (contexts.length) {
                const reply = await browser.runtime.sendMessage({
                  type: 'dweb/base-host/unshare-app', appId, name: record.name,
                  slug: d?.slug ?? null, publisher: d?.publisher ?? null,
                  unpublish: ownerRelease, hash: d?.hash ?? null,
                  hashes: [...new Set([
                    d?.hash, d?.room_hash,
                    ...(Array.isArray(d?.pending_unserve_hashes) ? d.pending_unserve_hashes : []),
                    ...(Array.isArray(d?.pending_seed_unserve_hashes) ? d.pending_seed_unserve_hashes : []),
                    ...(Array.isArray(d?.pending_room_unserve_hashes) ? d.pending_room_unserve_hashes : []),
                  ].filter((hash) => typeof hash === 'string' && hash))],
                });
                if (!reply?.ok) throw new Error(reply?.error ?? 'app-unshare-failed');
              }
            } catch {
              return {
                ok: false,
                code: 'dweb-unshare-failed',
                error: 'Could not stop sharing, so your local App was kept. Try again when the dweb is available.',
              };
            }
          }
          const deleted = await appClient.delete(appId);
          if (deleted && typeof onAppDeleted === 'function') await onAppDeleted(appId);
          return deleted ? { ok: true } : { ok: false, error: 'app-not-found' };
        }));
        return result;
      } catch (e) {
        return { ok: false, error: /** @type {{ message?: string }} */ (e)?.message ?? String(e) };
      }
    },

    // why: Imports mint fresh IDs and never replace existing artifacts.
    'export/artifact': async ({ kind, id }) => {
      if (typeof id !== 'string' || !id) return { ok: false, error: 'id-required' };
      /** @param {string[]} rootPath @param {'text' | 'bytes'} mode */
      const readTree = async (rootPath, mode) => {
        const opfs = opfsHelpers(rootPath);
        /** @type {Record<string, string | Uint8Array>} */
        const files = {};
        for (const f of await opfs.list()) {
          const path = f.path.replace(/^\/+/, '');
          files[path] = mode === 'bytes' ? await opfs.readBytes(path) : await opfs.read(path);
        }
        return files;
      };
      try {
        let record, envelope;
        if (kind === 'app') {
          const snapshot = await appClient.snapshotFiles({ appId: id });
          record = snapshot.record;
          // why: App artifact transfer must preserve every byte.
          envelope = await buildAppExport({ record, files: snapshot.files });
        } else if (kind === 'notebook') {
          record = await jsRegistry.get(id);
          if (!record) return { ok: false, error: 'notebook-not-found' };
          envelope = await buildNotebookExport({ record, files: await readTree([NOTEBOOK_OPFS_ROOT, id], 'text') });
        } else if (kind === 'vm') {
          record = await vmRegistry.get(id);
          if (!record) return { ok: false, error: 'vm-not-found' };
          // why: A VM recipe needs a trusted base-image pin.
          const stored = await browser.storage.local.get(IMAGE_PIN_STORAGE_KEY);
          const pins = stored?.[IMAGE_PIN_STORAGE_KEY] ?? {};
          const [imageUrl, pin] = Object.entries(pins)[0] ?? [];
          if (!pin) {
            return { ok: false, error: 'no-image-pin — boot this VM once so the base-image fingerprint exists to travel with the recipe' };
          }
          envelope = await buildVmRecipeExport({ record, pin, imageUrl });
        } else {
          return { ok: false, error: 'unknown-kind' };
        }
        return JSON.parse(JSON.stringify({
          ok: true, filename: exportFilename(record.name, kind), envelope,
        }));
      } catch (e) {
        // why cast: the error class arrives via the `any` deps bag, so
        // instanceof can't narrow `e` for tsc, so read .message off a view.
        if (isArtifactError(e, ArtifactTooLargeError)) return { ok: false, error: /** @type {{ message?: string }} */ (e).message };
        throw e;
      }
    },

    // why: Verify the envelope before any write.
    'import/inspect': async ({ envelope }) => inspectEnvelope(envelope),

    'import/apply': async ({ envelope }) => applyEnvelope(envelope),

    // why staged in OPFS: Home writes the prepared files to a private folder
    // and sends only its id, because one message cannot carry a game near the
    // App cap. The App client applies every App path, size and manifest rule.
    'apps/import-files': async ({ uploadId, name } = {}) => {
      if (!APP_FILE_UPLOAD_ENABLED) return { ok: false, error: 'app-file-upload-unavailable' };
      if (typeof uploadId !== 'string' || !/^[0-9a-f-]{36}$/.test(uploadId)) {
        return { ok: false, error: 'uploadId-required' };
      }
      const staged = opfsHelpers([APP_UPLOAD_OPFS_ROOT, uploadId]);
      const files = /** @type {Record<string, Uint8Array>} */ (Object.create(null));
      try {
        if (vault.isLocked()) return { ok: false, error: 'vault-locked' };
        if (typeof name !== 'string' || !name.trim()) return { ok: false, error: 'name-required' };
        for (const { path } of await staged.list()) {
          const relative = path.replace(/^\/+/, '');
          files[relative] = await staged.readBytes(relative);
        }
      } finally {
        await staged.nuke().catch(() => {});
      }
      if (!Object.keys(files).length) return { ok: false, error: 'upload-not-found' };
      let record;
      try {
        record = await appClient.create({ name, files, source: 'imported' });
      } catch (e) {
        if (/** @type {{outcomeKnown?:boolean}} */ (e)?.outcomeKnown === false) throw e;
        return { ok: false, error: /** @type {{ message?: string }} */ (e)?.message ?? String(e) };
      }
      auditLog.append({ type: 'artifact_imported', details: { kind: 'app', id: record.id, name: record.name } }).catch(() => {});
      pushState();
      return { ok: true, kind: 'app', id: record.id, name: record.name };
    },
  };
};
