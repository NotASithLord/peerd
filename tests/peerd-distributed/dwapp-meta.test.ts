import { describe, test, expect } from 'bun:test';
import { createLibrary } from '../../extension/peerd-distributed/apps/library.js';
import { generateIdentity } from '../../extension/peerd-distributed/identity/keypair.js';
import {
  buildMeta, verifyMeta, metaWellFormed, dwappId, metaDwappId, MetaRejectedError, MAX_DESC,
} from '../../extension/peerd-distributed/apps/meta.js';

const head = (n = 1) => ({ version_id: `${'a'.repeat(63)}${n}`, content_addr: 'peerd://pub/hash', size: 1234 });

describe('dwapp meta — the signed app card', () => {
  test('builds, verifies, and derives a stable id from (publisher, slug)', async () => {
    const id = await generateIdentity();
    const card = await buildMeta({ slug: 'tictactoe', name: 'Tic Tac Toe', seq: 1, head: head() }, id);
    expect(await verifyMeta(card)).toBe(true);
    // the claimed id is verifiable from the card's own publisher + salt
    expect(await metaDwappId(card)).toBe(await dwappId(id.did, 'tictactoe'));
  });

  test('the id is stable across versions but distinct per publisher', async () => {
    const a = await generateIdentity();
    const b = await generateIdentity();
    const v1 = await buildMeta({ slug: 'chess', name: 'Chess', seq: 1, head: head(1) }, a);
    const v2 = await buildMeta({ slug: 'chess', name: 'Chess', seq: 2, head: head(2) }, a);
    expect(await metaDwappId(v1)).toBe(await metaDwappId(v2));         // same app across versions
    const bChess = await buildMeta({ slug: 'chess', name: 'Chess', seq: 1, head: head() }, b);
    expect(await metaDwappId(bChess)).not.toBe(await metaDwappId(v1)); // different author, different app
  });

  test('a forged card (tampered value) fails verification', async () => {
    const id = await generateIdentity();
    const card = await buildMeta({ slug: 'x', name: 'X', seq: 1, head: head() }, id);
    const forged = { ...card, value: { ...card.value, name: 'Evil' } };
    expect(await verifyMeta(forged)).toBe(false);
  });

  test('caps are enforced at build', async () => {
    const id = await generateIdentity();
    await expect(buildMeta({ slug: 'x', name: 'a'.repeat(65), seq: 1, head: head() }, id)).rejects.toBeInstanceOf(MetaRejectedError);
    await expect(buildMeta({ slug: 'a'.repeat(65), name: 'x', seq: 1, head: head() }, id)).rejects.toBeInstanceOf(MetaRejectedError);
    await expect(buildMeta({ slug: 'x', name: 'x', seq: 1, head: { version_id: 'h', content_addr: 'http://nope', size: 1 } }, id)).rejects.toBeInstanceOf(MetaRejectedError);
    await expect(buildMeta({ slug: 'x', name: 'x', seq: 1, head: head(), icon: 'data:inline' }, id)).rejects.toBeInstanceOf(MetaRejectedError);
  });

  test('an oversized description is rejected by metaWellFormed', async () => {
    const id = await generateIdentity();
    await expect(buildMeta({ slug: 'x', name: 'x', description: 'd'.repeat(MAX_DESC + 1), seq: 1, head: head() }, id)).rejects.toBeInstanceOf(MetaRejectedError);
  });

  test('metaWellFormed is a cheap pre-filter that catches shape breakage', async () => {
    const id = await generateIdentity();
    const card = await buildMeta({ slug: 'x', name: 'X', seq: 1, head: head() }, id);
    expect(metaWellFormed(card)).toBe(true);
    expect(metaWellFormed({ ...card, seq: -1 })).toBe(false);
    expect(metaWellFormed({ ...card, value: { ...card.value, head: { version_id: 'h' } } })).toBe(false);
  });
});

test('WASM discovery claims are optional, bounded and signed with their version head', async () => {
  const identity = await generateIdentity();
  const legacy = await buildMeta({slug:'legacy',name:'Legacy',seq:1,head:head()}, identity);
  expect(legacy.value.head.includes_wasm).toBeUndefined();
  expect(await verifyMeta(legacy)).toBe(true);
  for (const includes_wasm of [true, false]) {
    const card = await buildMeta({slug:'app',name:'App',seq:1,head:{...head(),includes_wasm}}, identity);
    expect(card.value.head.includes_wasm).toBe(includes_wasm);
    expect(await verifyMeta(card)).toBe(true);
    expect(await verifyMeta({...card,value:{...card.value,head:{...card.value.head,includes_wasm:!includes_wasm}}})).toBe(false);
    expect(metaWellFormed({...card,value:{...card.value,head:{...card.value.head,includes_wasm:'true'}}})).toBe(false);
  }
});

describe('signed app versions', () => {
  const fields = { slug: 'notes', name: 'Notes', head: head(), seq: 1 };
  const based_on = { publisher: 'did:key:source', dwapp_id: 'b'.repeat(64), version_id: 'v1' };

  test('cards without version details still verify', async () => {
    const card = await buildMeta(fields, await generateIdentity());
    expect(Object.hasOwn(card.value, 'based_on')).toBe(false);
    expect(Object.hasOwn(card.value, 'changes')).toBe(false);
    expect(await verifyMeta(card)).toBe(true);
  });

  test('the verifier and Library accept signed version details at the field limits', async () => {
    const source = { ...based_on, publisher: 'did:key:' + 'a'.repeat(248), version_id: 'v'.repeat(128) };
    const changes = 'x'.repeat(280);
    const card = await buildMeta({ ...fields, based_on: source, changes }, await generateIdentity());
    expect(await verifyMeta(card)).toBe(true);
    const library = createLibrary();
    expect(library.put(await metaDwappId(card), card)).toBe(true);
    expect(library.rows()[0]).toMatchObject({ based_on: source, changes });
  });

  test('a different source or note breaks the signature', async () => {
    const card = await buildMeta({ ...fields, based_on, changes: 'Faster search' }, await generateIdentity());
    for (const patch of [{ based_on: { ...based_on, dwapp_id: 'c'.repeat(64) } }, { changes: 'New search' }]) {
      const altered = { ...card, value: { ...card.value, ...patch } };
      expect(metaWellFormed(altered)).toBe(true);
      expect(await verifyMeta(altered)).toBe(false);
    }
  });

  test('the builder and relay reject malformed or oversized version details', async () => {
    const identity = await generateIdentity();
    const card = await buildMeta(fields, identity);
    for (const patch of [
      { changes: 'x'.repeat(281) }, { changes: 1 }, { changes: null }, { based_on: null },
      { based_on: 'source' }, { based_on: [] }, { based_on: {} },
      ...[{ publisher: 'did:key:' + 'x'.repeat(249) }, { publisher: 'invalid' }, { publisher: 1 },
        { dwapp_id: 'A'.repeat(64) }, { dwapp_id: 'a'.repeat(63) }, { dwapp_id: '1'.repeat(65) },
        { dwapp_id: 42 }, { version_id: 'v'.repeat(129) }, { version_id: 3 }, { version_id: null },
      ].map((change) => ({ based_on: { ...based_on, ...change } })),
    ]) {
      expect(metaWellFormed({ ...card, value: { ...card.value, ...patch } })).toBe(false);
      await expect(buildMeta({ ...fields, ...patch } as Parameters<typeof buildMeta>[0], identity))
        .rejects.toBeInstanceOf(MetaRejectedError);
    }
    expect(metaWellFormed({ ...card, value: { ...card.value, extra: 'a'.repeat(4096) } })).toBe(false);
  });

  test('a release with long Git history keeps the note within the old verifier limit', async () => {
    const changes = '字'.repeat(280);
    const card = await buildMeta({ ...fields, based_on, changes,
      head: { ...head(), changelog: 'g'.repeat(1200) } }, await generateIdentity());
    expect(card.value.changes).toBe(changes);
    expect(await verifyMeta(card)).toBe(true);
  });

  test('the same maker can name a different app as the source but cannot name this app', async () => {
    const identity = await generateIdentity();
    for (const slug of ['notes', 'other']) {
      const source = { publisher: identity.did, dwapp_id: await dwappId(identity.did, slug) };
      const card = await buildMeta({ ...fields, based_on: source }, identity);
      expect(card.value.based_on).toEqual(slug === fields.slug ? undefined : source);
      expect(await verifyMeta(card)).toBe(true);
    }
  });
});
