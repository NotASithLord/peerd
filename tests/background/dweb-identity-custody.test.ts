import { describe, expect, test } from 'bun:test';
import { createKernelDwebVaultEffects } from '../../extension/background/kernel-preview-addon.js';
import { encodeDidKey } from '../../extension/peerd-distributed/identity/did.js';
import { generateIdentity } from '../../extension/peerd-distributed/identity/keypair.js';
import { packTransportBundle } from '../../extension/peerd-distributed/content/bundle.js';
import { buildManifest } from '../../extension/peerd-distributed/content/manifest.js';
import { prepareAppBundle } from '../../extension/peerd-distributed/apps/loader.js';
import { appSeedHandoff, decodeAppSeedHandoff } from '../../extension/shared/app-seed-handoff.js';
import { createAppRegistry } from '../../extension/peerd-engine/app-registry.js';

const makeFixture = (overrides: any = {}) => {
  let stored: string | null = overrides.stored ?? null;
  let writes = 0;
  const audits: any[] = [];
  const effects = createKernelDwebVaultEffects({
    enabled: overrides.enabled ?? true,
    active: overrides.active ?? (() => true),
    vault: {
      isLocked: () => false,
      getSecret: async () => stored,
      setSecret: async (_name: string, value: string) => { stored = value; writes++; },
      ...overrides.vault,
    },
    auditLog: {
      append: async (entry: any) => { audits.push(entry); },
      ...overrides.auditLog,
    },
    listApps: async () => overrides.apps ?? [],
  });
  const custody = {
    handle: (operation: string, args: any = {}) => effects.handle(
      operation === 'get' ? 'identity/read'
        : operation === 'set' ? 'identity/create' : operation,
      args,
    ),
  };
  return { custody, audits, get stored() { return stored; }, get writes() { return writes; } };
};

describe('dweb identity custody', () => {
  test('reads and first-mints the root inside the custody handler', async () => {
    const fixture = makeFixture();
    expect(await fixture.custody.handle('get')).toEqual({ ok: true, value: null });
    expect(await fixture.custody.handle('set', { value: 'root' })).toEqual({ ok: true });
    expect(fixture.stored).toBe('root');
    expect(fixture.audits).toEqual([{ type: 'dweb_identity_issued', details: {} }]);
  });

  test('fails closed when disabled, locked, or given a non-string root', async () => {
    const disabled = makeFixture({ enabled: false });
    expect(await disabled.custody.handle('get')).toEqual({ ok: false, error: 'dweb-disabled' });
    const locked = makeFixture({ vault: { isLocked: () => true } });
    expect(await locked.custody.handle('get')).toEqual({ ok: false, error: 'vault-locked' });
    const fixture = makeFixture();
    expect(await fixture.custody.handle('set', { value: 3 })).toEqual({ ok: false, error: 'value-required' });
  });

  test('refuses oversized identity material before vault access', async () => {
    let reads = 0;
    const fixture = makeFixture({
      vault: { getSecret: async () => { reads += 1; return null; } },
    });
    expect(await fixture.custody.handle('set', { value: 'x'.repeat(64 * 1024 + 1) }))
      .toEqual({ ok: false, error: 'value-too-large' });
    expect(await fixture.custody.handle('identity/commit', {
      value: 'x'.repeat(64 * 1024 + 1), incomingDid: 'did:key:zIncoming',
      expectedExistingDid: null,
    })).toEqual({ ok: false, error: 'value-too-large' });
    expect(reads).toBe(0);
  });

  test('rechecks inside the mutation lane and never overwrites a recovered root', async () => {
    const fixture = makeFixture({ stored: 'recovered-root' });
    expect(await fixture.custody.handle('set', { value: 'stale-mint' }))
      .toEqual({ ok: false, error: 'identity-already-exists' });
    expect(fixture.writes).toBe(0);
  });

  test('blocks first mint while a local shared app still depends on the missing root', async () => {
    const fixture = makeFixture({ apps: [{ shared: true }] });
    expect(await fixture.custody.handle('set', { value: 'replacement-root' }))
      .toEqual({ ok: false, error: 'identity-in-use' });
    expect(fixture.writes).toBe(0);
  });

  test('real signed peer install pipeline records peer origin and does not block first identity setup while uncertain ownership still does', async () => {
    // End-to-end production peer install: signed bundle -> prepareAppBundle ->
    // appSeedHandoff -> decodeAppSeedHandoff -> appRegistry create + install lineage update.
    const peerIdentity = await generateIdentity();
    const { payload, descriptor } = await packTransportBundle({
      entry: 'index.html',
      files: { 'index.html': new TextEncoder().encode('<!doctype html><h1>Peer App</h1>') },
    });
    const { manifest, hash } = await buildManifest({
      payload, type: 'app', entry: 'index.html', identity: peerIdentity, bundle: descriptor,
    });
    const uri = `peerd://${peerIdentity.did}/${hash}`;
    const prepared = await prepareAppBundle({ uri, manifest, payload, name: 'Peer App' });
    expect(prepared.dweb.local).toBe(false);

    const handoff = appSeedHandoff(prepared, manifest, payload);
    const decoded = await decodeAppSeedHandoff(handoff.seedBundle, handoff.dweb);
    const storage = new Map<string, any>();
    const registry = createAppRegistry({
      storage: {
        get: async (k: string) => storage.get(k),
        set: async (k: string, v: any) => { storage.set(k, v); },
      },
    });
    const created = await registry.create({
      id: 'app-peer-installed-1',
      name: handoff.name,
      entryFile: decoded.entryFile,
      fileKinds: decoded.fileKinds,
      source: 'dweb',
      dweb: handoff.dweb,
    });
    const storedInstall = await registry.update(created.id, {
      shared: true,
      dweb: {
        ...handoff.dweb,
        seed_hash: handoff.dweb.hash,
        git_oid: 'a'.repeat(40),
        release_entry_file: created.entryFile,
        release_file_kinds: { ...(created.fileKinds ?? {}) },
      },
    });
    expect(storedInstall?.dweb?.local).toBe(false);

    const peerFixture = makeFixture({ apps: [storedInstall] });
    expect(await peerFixture.custody.handle('set', { value: 'first-owner-root' }))
      .toEqual({ ok: true });
    expect(peerFixture.stored).toBe('first-owner-root');
    expect(peerFixture.writes).toBe(1);

    // Existing pre-fix peer copy (omits `local`, carries verified `seed_hash === hash` + matching URI):
    const legacyPeerCopy = {
      ...storedInstall,
      dweb: { ...storedInstall!.dweb },
    };
    delete legacyPeerCopy.dweb.local;
    const legacyPeerFixture = makeFixture({ apps: [legacyPeerCopy] });
    expect(await legacyPeerFixture.custody.handle('set', { value: 'first-owner-root' }))
      .toEqual({ ok: true });

    // Uncertain ownership (missing seed_hash AND missing local, or mismatched URI, or local:true) MUST remain blocked.
    const pub = new Uint8Array(32).fill(9);
    const peerDid = encodeDidKey(pub);
    for (const blockedApp of [
      { id: 'app-uncertain-1', source: 'dweb', shared: true, dweb: { publisher: peerDid, hash, uri: `peerd://${peerDid}/${hash}` } },
      { id: 'app-uncertain-2', source: 'dweb', shared: true, dweb: { local: false } },
      { id: 'app-uncertain-3', source: 'dweb', shared: true, dweb: { local: false, publisher: peerDid, hash, uri: `peerd://${peerIdentity.did}/${hash}` } },
      { id: 'app-uncertain-4', source: 'local', shared: true, dweb: { local: false, publisher: peerDid, hash, uri: `peerd://${peerDid}/${hash}`, seed_hash: hash } },
      { id: 'app-local', source: 'dweb', shared: true, dweb: { local: true, publisher: peerDid, hash, uri: `peerd://${peerDid}/${hash}`, manifest_created: 1 } },
    ]) {
      const blockedFixture = makeFixture({ apps: [blockedApp] });
      expect(await blockedFixture.custody.handle('set', { value: 'first-owner-root' }))
        .toEqual({ ok: false, error: 'identity-in-use' });
      expect(blockedFixture.writes).toBe(0);
    }
  });

  test('blocks legacy root minting on an enrolled certificate-only device', async () => {
    const fixture = makeFixture({
      vault: {
        getSecret: async (name: string) => name === 'distributed/self-records/v1'
          ? '{"v":1}' : null,
      },
    });
    expect(await fixture.custody.handle('set', { value: 'unrelated-root' }))
      .toEqual({ ok: false, error: 'certificate-only-device' });
    expect(fixture.writes).toBe(0);
  });

  test('does not report a durable mint as failed when audit append fails', async () => {
    const fixture = makeFixture({
      auditLog: { append: async () => { throw new Error('audit unavailable'); } },
    });
    expect(await fixture.custody.handle('set', { value: 'root' })).toEqual({ ok: true });
    expect(fixture.stored).toBe('root');
  });

  test('commits only the approved old identity and reconciles a landed write', async () => {
    const identity = (lastByte: number) => {
      const pub = new Uint8Array(32);
      pub[31] = lastByte;
      return {
        did: encodeDidKey(pub),
        material: JSON.stringify({
          v: 1,
          seed: btoa(String.fromCharCode(...new Uint8Array(32))),
          pub: btoa(String.fromCharCode(...pub)),
        }),
      };
    };
    const oldIdentity = identity(1);
    const unexpected = identity(2);
    const incoming = identity(3);
    let stored = unexpected.material;
    let writes = 0;
    let reportWriteFailure = false;
    const effects = createKernelDwebVaultEffects({
      enabled: true, active: () => true,
      vault: {
        isLocked: () => false,
        getSecret: async (name: string) => name === 'distributed/identity/v1' ? stored : null,
        setSecret: async (_name: string, value: string) => {
          stored = value;
          writes += 1;
          if (reportWriteFailure) throw new Error('lost acknowledgement');
        },
      },
      auditLog: { append: async () => {} }, listApps: async () => [],
    });
    expect(await effects.handle('identity/commit', {
      value: incoming.material, incomingDid: incoming.did,
    })).toEqual({ ok: false, error: 'identity-cas-required' });
    expect(await effects.handle('identity/commit', {
      value: incoming.material,
      incomingDid: incoming.did,
      expectedExistingDid: oldIdentity.did,
    })).toMatchObject({ ok: false, error: 'identity-changed' });
    expect(writes).toBe(0);

    reportWriteFailure = true;
    expect(await effects.handle('identity/commit', {
      value: incoming.material,
      incomingDid: incoming.did,
      expectedExistingDid: unexpected.did,
    })).toEqual({ ok: true, committed: true, alreadyApplied: true });
    expect(stored).toBe(incoming.material);
    expect(writes).toBe(1);
  });

  test('rechecks the approved identity immediately before the durable write', async () => {
    const identity = (lastByte: number) => {
      const pub = new Uint8Array(32); pub[31] = lastByte;
      return {
        did: encodeDidKey(pub),
        material: JSON.stringify({
          v: 1, seed: btoa(String.fromCharCode(...new Uint8Array(32))),
          pub: btoa(String.fromCharCode(...pub)),
        }),
      };
    };
    const approved = identity(4);
    const changed = identity(5);
    const incoming = identity(6);
    let stored = approved.material;
    let writes = 0;
    const effects = createKernelDwebVaultEffects({
      enabled: true, active: () => true,
      vault: {
        isLocked: () => false,
        getSecret: async (name: string) => name === 'distributed/identity/v1' ? stored : null,
        setSecret: async (_name: string, value: string) => { stored = value; writes++; },
      },
      auditLog: { append: async () => {} },
      listApps: async () => { stored = changed.material; return []; },
    });
    expect(await effects.handle('identity/commit', {
      value: incoming.material, incomingDid: incoming.did,
      expectedExistingDid: approved.did,
    })).toEqual({ ok: false, error: 'identity-changed' });
    expect(writes).toBe(0);
    expect(stored).toBe(changed.material);
  });
});
