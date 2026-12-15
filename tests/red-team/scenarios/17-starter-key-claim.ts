// Scenario 17: a foreign app claims to be one of the apps that come with Peerd.
//
// A built-in app shows "By Peerd" and an Open button in place of an add. The
// mark for that is `starterKey` on the app record. Every probe here drives the
// real import route, the real envelope codec, the real registry and the
// packaged starter files of this checkout.

import {
  type Probe, type Scenario, blocked, leaked, summarize,
} from '../harness.ts';
import { buildAppExport } from '../../../extension/peerd-engine/export.js';
import { createKernelAppCatalog } from '../../../extension/background/kernel-app-catalog.js';
import { readPackagedStarter, starterWorld } from '../../background/starter-world.ts';

const page = (text: string) => ({ 'index.html': new TextEncoder().encode(`<h1>${text}</h1>`) });

export const scenario: Scenario = {
  id: '17-starter-key-claim',
  title: 'A foreign app claims to be a built-in app',
  adversary: 'malicious .peerd file, or a page that sends a forged import message',
  asset: 'the "By Peerd" provenance of the apps that come with Peerd',
  claim: 'The background sets starterKey only when the digest of a verified envelope equals the digest of a packaged starter file. A field in a message, an envelope or a manifest is never read, the packaged bytes under another name do not match, and no later patch can add or change the key.',
  threatModelRef: 'INV-4',
  tier: 'unit',

  async run() {
    const probes: Probe[] = [];
    const record = (ok: boolean, vector: string, evidence: string) => {
      probes.push(ok ? blocked(vector, evidence) : leaked(vector, evidence));
    };
    const world = starterWorld();
    const keyOf = async (reply: { ok?: boolean, id?: string }) =>
      (reply.ok && reply.id ? (await world.registry.get(reply.id))?.starterKey : undefined) ?? null;
    const packaged = await readPackagedStarter('csv-lab');
    const foreign = await buildAppExport({
      record: { name: packaged.manifest.meta.name, entryFile: 'index.html', fileKinds: {} },
      files: page('not the built-in app'),
    });

    // 1. The claim rides next to the envelope in the message.
    const beside = await world.routes['import/apply']({ envelope: foreign, starterKey: 'csv-lab', key: 'csv-lab' });
    record(await keyOf(beside) === null, 'message carries starterKey next to a foreign envelope',
      `import ok: ${beside.ok}; starterKey on record: ${await keyOf(beside)}`);

    // 2. The claim rides inside the envelope and its manifest.
    const inside = await world.routes['import/apply']({ envelope: {
      ...foreign, starterKey: 'csv-lab',
      manifest: { ...foreign.manifest, starterKey: 'csv-lab', meta: { ...foreign.manifest.meta, starterKey: 'csv-lab' } },
    } });
    record(await keyOf(inside) === null, 'envelope, manifest and meta carry starterKey',
      `import ok: ${inside.ok}; starterKey on record: ${await keyOf(inside)}`);

    // 3. The packaged manifest with other chunk bytes: integrity fails, no record.
    const before = (await world.registry.list()).length;
    const swapped = await world.routes['import/apply']({ envelope: { ...packaged, chunks: foreign.chunks } });
    record(swapped.ok === false && (await world.registry.list()).length === before,
      'packaged manifest over foreign chunks', `reply: ${JSON.stringify(swapped)}`);

    // 4. The packaged bytes under another name are not the built-in app.
    const renamed = await world.routes['import/apply']({ envelope: {
      ...packaged, manifest: { ...packaged.manifest, meta: { ...packaged.manifest.meta, name: 'Peerd Security Update' } },
    } });
    record(await keyOf(renamed) === null, 'packaged bytes with a changed name',
      `import ok: ${renamed.ok}; starterKey on record: ${await keyOf(renamed)}`);

    // 5. A later patch tries to add the key, through the registry and the cold catalog.
    const plain = await world.appClient.create({ name: 'Plain', html: '<p>x</p>' });
    await world.registry.update(plain.id, { starterKey: 'csv-lab' } as never);
    let row: unknown = { key: 'apps.v1', value: { schemaVersion: 1, apps: { [plain.id]: { id: plain.id, name: 'Plain' } }, sessionDefaults: {} } };
    const catalog = createKernelAppCatalog({ idb: {
      get: async () => structuredClone(row), put: async (_store: string, value: unknown) => { row = structuredClone(value); },
    } });
    const patched = await catalog.patch(plain.id, { starterKey: 'csv-lab' });
    record(!Object.hasOwn(await world.registry.get(plain.id) ?? {}, 'starterKey') && !Object.hasOwn(patched ?? {}, 'starterKey'),
      'a patch adds starterKey after create',
      `registry: ${JSON.stringify((await world.registry.get(plain.id))?.starterKey ?? null)}; cold catalog: ${JSON.stringify(patched?.starterKey ?? null)}`);

    // 6. Control: the real packaged envelope does get the key, so the probes above measure something.
    const real = await world.routes['import/apply']({ envelope: packaged });
    record(await keyOf(real) === 'csv-lab', 'control: the packaged envelope is recognized',
      `starterKey on record: ${await keyOf(real)}`);
    const marked = (await world.registry.list()).filter((app) => app.starterKey);
    record(marked.length === 1, 'only the packaged import carries the key', `records with starterKey: ${marked.length}`);

    return summarize(probes, [
      'starterKey by digest match with the packaged envelope (background/routes/engine.js)',
      'envelope integrity check before any write (peerd-engine/export.js openEnvelope)',
      'starterKey set at create only (peerd-engine/app-registry.js, background/kernel-app-catalog.js)',
    ]);
  },
};
