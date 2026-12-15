// A small real world for the starter routes: the real registry, the real App
// client over an in-memory disk, the real envelope codec and the packaged
// starter files from this checkout. Only the browser and the repository
// service are stand-ins.

import { readFile } from 'node:fs/promises';
import { makeEngineRoutes } from '../../extension/background/routes/engine.js';
import { createAppClient } from '../../extension/background/app-client.js';
import { createAppRegistry } from '../../extension/peerd-engine/app-registry.js';
import { parseAppManifest } from '../../extension/peerd-engine/app-manifest.js';
import { podGitRemoteOperation } from '../../extension/peerd-engine/pod-shell.js';
import * as artifactEngine from '../../extension/peerd-engine/export.js';
import { packagedStarter } from '../../extension/shared/starter-catalog.js';
import {
  ArtifactTooLargeError, EnvelopeFormatError, EnvelopeIntegrityError,
} from '../../extension/peerd-engine/index.js';

/** Read one packaged starter from the checkout, by key only. */
export const readPackagedStarter = async (key: unknown) => {
  const starter = packagedStarter(key);
  if (!starter) throw new Error('Unknown packaged starter.');
  return JSON.parse(await readFile(`extension${starter.path}`, 'utf8'));
};

export const starterWorld = (over: Record<string, unknown> = {}) => {
  const rows = new Map<string, unknown>();
  const registry = createAppRegistry({
    storage: {
      get: async (key: string) => rows.get(key),
      set: async (key: string, value: unknown) => { rows.set(key, structuredClone(value)); },
    },
  });
  const disks = new Map<string, Map<string, Uint8Array>>();
  const disk = (appId: string) => disks.get(appId) ?? disks.set(appId, new Map()).get(appId)!;
  const starterReads: unknown[] = [];
  const appClient = createAppClient({
    registry: registry as any,
    tracker: { reloadTab: async () => true, closeTab: async () => {}, invalidateDweb: async () => {} } as any,
    repositories: {
      coordinate: async (_ref: unknown, operation: () => Promise<unknown>) => operation(),
      initApp: async () => {}, destroyApp: async () => {},
    } as any,
    opfsForApp: ((appId: string) => ({
      list: async () => [...disk(appId)].map(([path, bytes]) => ({ path: `/${path}`, size: bytes.length })),
      readBytes: async (path: string) => disk(appId).get(path),
      read: async (path: string) => new TextDecoder().decode(disk(appId).get(path)),
      write: async (path: string, value: string | Uint8Array) => {
        disk(appId).set(path, typeof value === 'string' ? new TextEncoder().encode(value) : value);
      },
      delete: async (path: string) => { disk(appId).delete(path); },
      nuke: async () => { disks.delete(appId); },
    })) as any,
  });
  const deps = {
    vault: { isLocked: () => false },
    auditLog: { append: async () => {} },
    pushState: () => {},
    browser: {
      runtime: { getURL: (path: string) => `chrome-extension://runtime/${path}`, sendMessage: async () => ({ ok: true }) },
      storage: { local: { get: async () => ({}), set: async () => {} } },
    },
    appRegistry: registry,
    appClient,
    appTabTracker: { getTabId: () => null, parseIdFromUrl: () => null, reloadTab: async () => true },
    appQuiescence: { run: async (_id: string, operation: () => Promise<unknown>) => operation() },
    vmRegistry: { get: async () => null, create: async () => ({ id: 'vm-new' }) },
    jsRegistry: { get: async () => null, create: async () => ({ id: 'notebook-new' }) },
    podRegistry: { get: async () => null },
    podTabTracker: { getTabId: () => null },
    opfsHelpers: () => ({ list: async () => [], write: async () => {} }),
    NOTEBOOK_OPFS_ROOT: 'notebooks', IMAGE_PIN_STORAGE_KEY: 'pins',
    artifactEngine,
    ArtifactTooLargeError, EnvelopeFormatError, EnvelopeIntegrityError,
    settingsStore: { get: () => ({}) }, DWEB_ENABLED: false,
    awaitDenylistPolicy: async () => {}, assertOpfsWritable: async () => {},
    repositories: { coordinate: async (_ref: unknown, operation: () => Promise<unknown>) => operation() },
    parseAppManifest, podGitRemoteOperation,
    loadStarter: async (key: unknown) => { starterReads.push(key); return readPackagedStarter(key); },
    ...over,
  };
  return { deps, routes: makeEngineRoutes(deps), registry, appClient, starterReads, disk };
};
