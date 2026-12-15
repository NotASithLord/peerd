import { describe, expect, test } from 'bun:test';
import { generateIdentity } from '../../extension/peerd-distributed/identity/keypair.js';
import { buildMeta, metaWellFormed, MetaRejectedError, verifyMeta } from '../../extension/peerd-distributed/apps/meta.js';
import { MAX_ITEM_BYTES } from '../../extension/peerd-distributed/dht/records.js';
import { canonicalize } from '../../extension/shared/bundle/canonical.js';
import { ART_LIMITS, cardArtEntry, cardArtForFiles } from '../../extension/shared/app-art.js';
import { declaredArt } from '../../extension/shared/app-declaration.js';
import { buildAppManifest } from '../../extension/peerd-engine/app-manifest.js';
import { discoveredAppFromRow, heardCardArt, identityForDiscoveredUri } from '../../extension/offscreen/install-card-identity.js';
import { png, svgWithScript } from '../shared/app-art-fixtures.ts';

const VERSION = 'a'.repeat(64);
const head = { version_id: VERSION, content_addr: `peerd://${VERSION}`, size: 1234 };
const fields = { slug: 'art', name: 'Art', seq: 1, head };
const art = async () => ({
  icon: (await cardArtEntry(png(64, 64), 'icon'))!,
  preview: (await cardArtEntry(png(640, 360), 'preview'))!,
});

describe('signed card art', () => {
  test('a card with art verifies and one changed hex character breaks the signature', async () => {
    const id = await generateIdentity();
    const card = await buildMeta({ ...fields, art: await art() }, id);
    expect(card.value.art).toEqual(await art());
    expect(await verifyMeta(card)).toBe(true);
    const sha256 = card.value.art!.icon!.sha256;
    const flipped = `${sha256[0] === 'a' ? 'b' : 'a'}${sha256.slice(1)}`;
    const forged = { ...card, value: { ...card.value, art: { ...card.value.art, icon: { ...card.value.art!.icon!, sha256: flipped } } } };
    expect(metaWellFormed(forged)).toBe(true);
    expect(await verifyMeta(forged)).toBe(false);
    const stripped = { ...card, value: { ...card.value } };
    delete stripped.value.art;
    expect(await verifyMeta(stripped)).toBe(false);
  });

  test('malformed art, an unknown key and an over-cap size are refused at build and at the relay check', async () => {
    const id = await generateIdentity();
    const good = await art();
    const card = await buildMeta({ ...fields, art: good }, id);
    for (const bad of [
      {}, [], 'peerd://x', { banner: good.icon }, { icon: { ...good.icon, bytes: 'AAAA' } },
      { icon: { ...good.icon, sha256: 'zz' } }, { icon: { ...good.icon, size: ART_LIMITS.icon.bytes + 1 } },
      { icon: { ...good.icon, type: 'image/svg+xml' } }, { icon: 'data:image/png;base64,AAAA' },
    ]) {
      await expect(buildMeta({ ...fields, art: bad as any }, id)).rejects.toBeInstanceOf(MetaRejectedError);
      expect(metaWellFormed({ ...card, value: { ...card.value, art: bad } })).toBe(false);
    }
    expect(metaWellFormed({ ...card, value: { ...card.value, art: null } })).toBe(false);
  });

  test('a card without art is byte-identical to the card before the field existed', async () => {
    const id = await generateIdentity();
    const plain = await buildMeta(fields, id);
    const explicit = await buildMeta({ ...fields, art: null }, id);
    expect(canonicalize(explicit)).toBe(canonicalize(plain));
    expect(Object.keys(plain.value).sort()).toEqual(['description', 'head', 'name']);
    expect(metaWellFormed(plain)).toBe(true);
    expect(await verifyMeta(plain)).toBe(true);
  });

  test('an oversize value drops the changelog, then the art, then fails as before', async () => {
    const id = await generateIdentity();
    const bytes = (value: unknown) => new TextEncoder().encode(canonicalize(value)).length;
    const base = bytes((await buildMeta(fields, id)).value);
    // why content_addr: it is the one field with no length cap of its own.
    const padded = (extra: number) => ({
      ...fields, head: { ...head, content_addr: `${head.content_addr}${'a'.repeat(MAX_ITEM_BYTES - base - extra)}`, changelog: 'notes' },
    });
    const card = await buildMeta({ ...padded(20), art: await art() }, id);
    expect(card.value.head.changelog).toBeUndefined();
    expect(card.value.art).toBeUndefined();
    expect(bytes(card.value)).toBeLessThanOrEqual(MAX_ITEM_BYTES);
    expect(await verifyMeta(card)).toBe(true);
    await expect(buildMeta({ ...padded(-1), art: await art() }, id)).rejects.toBeInstanceOf(MetaRejectedError);
    const description = 'd'.repeat(512);
    const kept = await buildMeta({ ...fields, description, art: await art() }, id);
    expect(kept.value.art).toEqual(await art());
  });
});

describe('art at share and in the heard view', () => {
  const manifest = (extra: Record<string, unknown>) => JSON.stringify({ ...buildAppManifest({ entry: 'index.html' }), ...extra });

  test('share adds hashes for declared files that pass the checks, and never fails', async () => {
    const files = {
      'index.html': new TextEncoder().encode('<h1>App</h1>'),
      'peerd.json': new TextEncoder().encode(manifest({ icon: 'icon.png', preview: 'logo.svg' })),
      'icon.png': png(64, 64),
      'logo.svg': svgWithScript,
    };
    expect(await cardArtForFiles(files, declaredArt(files))).toEqual({ icon: (await cardArtEntry(png(64, 64), 'icon'))! });
    const missing = { 'peerd.json': manifest({ icon: 'gone.png', preview: '../x.png' }) };
    expect(await cardArtForFiles(missing, declaredArt(missing))).toBe(null);
    expect(await cardArtForFiles({ 'index.html': '<h1>App</h1>' }, declaredArt({}))).toBe(null);
  });

  test('the heard view projects validated hashes or null, and no bytes', async () => {
    const good = await art();
    const row = {
      dwapp_id: 'b'.repeat(64), slug: 'art', name: 'Art', description: '', seq: 1, publisher: 'did:key:z6MkPublisher', head,
    };
    expect(discoveredAppFromRow({ ...row, art: good })?.art).toEqual(good);
    expect(discoveredAppFromRow(row)?.art).toBe(null);
    for (const bad of [{ icon: 'data:image/png;base64,AAAA' }, { icon: { ...good.icon, url: 'https://x/y.png' } }, 'x', []]) {
      expect(discoveredAppFromRow({ ...row, art: bad })?.art).toBe(null);
      expect(heardCardArt(bad)).toBe(null);
    }
    expect(JSON.stringify(discoveredAppFromRow({ ...row, art: good }))).not.toContain('data:');
    expect(identityForDiscoveredUri([{ ...row, art: good }], head.content_addr)?.art).toEqual(good);
    expect(identityForDiscoveredUri([row], head.content_addr)).not.toHaveProperty('art');
  });
});
