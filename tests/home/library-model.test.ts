import { expect, test } from 'bun:test';
import {
  attribution, detailsId, isSeeded, manageSummary, matchingApps, openedApps, recentApps, removeMessage, resultStatus,
  shareLabel, shareMode, shareRequest,
} from '../../extension/home/library-model.js';

const app = { id: 'a', name: 'Notes!', source: 'local' };
const based_on = { dwapp_id: '1'.repeat(64), publisher: 'did:key:12345678' };
const original = { ...app, source: 'dweb', shared: true, dweb: based_on };
const version = { ...app, id: 'b', name: 'My notes', dweb: { local: true, based_on } };

test('Start and Recent use activity independently of favorite and tag filters', () => {
  const apps = Array.from({ length: 10 }, (_, i) => ({
    ...app, id: String(i), updatedAt: i, tags: ['Text'], favorite: i === 3, lastOpenedAt: i === 1 ? 15 : undefined,
  }));
  expect(recentApps(apps, 8)).toHaveLength(8);
  expect(recentApps(apps, 3).map(row => row.id)).toEqual(['1', '9', '8']);
  expect(matchingApps(apps, ' TEXT ', true).map(row => row.id)).toEqual(['3']);
  expect(apps[0]?.id).toBe('0');
});

test('Recent holds only opened apps, newest first, up to the limit', () => {
  const apps = [
    { ...app, id: 'old', lastOpenedAt: 5, updatedAt: 99 },
    { ...app, id: 'never', updatedAt: 100 },
    { ...app, id: 'new', lastOpenedAt: 30 },
    { ...app, id: 'mid', lastOpenedAt: 20 },
    { ...app, id: 'older', lastOpenedAt: 10 },
  ];
  expect(openedApps(apps, 3).map(row => row.id)).toEqual(['new', 'mid', 'older']);
  expect(openedApps([{ ...app, updatedAt: 3 }], 3)).toEqual([]);
  expect(apps[0]?.id).toBe('old');
});

test('one maker wording for built-in, added, made and changed apps', () => {
  const contacts = new Map([[based_on.publisher, 'Sam']]);
  expect(attribution(app, [], contacts, []).line).toBe('You made this');
  expect(attribution(original, [], contacts, []).line).toBe('By Sam');
  expect(attribution(original, [], new Map(), []).line).toBe('By 12345678');
  // Legacy installed starter records stay ordinary apps with no special publisher trust.
  expect(attribution({ ...app, source: 'imported', starterKey: 'csv-lab' } as any, [], contacts, []).line).toBe('Imported');
  expect(attribution({ ...app, dweb: { seed: 'commons' } }, [], contacts, []).line).toBe('By Peerd');
  expect(attribution({ ...app, source: 'imported' }, [], contacts, []).line).toBe('Imported');
  expect(attribution({ ...app, source: 'git' }, [], contacts, []).line).toBe('');
  expect(attribution(version, [original], contacts, [])).toEqual({
    line: 'Your version of Notes!', basedOn: 'Based on Notes! by Sam',
  });
  expect(attribution(version, [], new Map(), [{ ...based_on, name: 'Notes' }]).basedOn).toBe('Based on Notes by 12345678');
  expect(attribution(version, [], contacts, [{ ...based_on, publisher: 'other', name: 'Wrong' }]).line).toBe('Your version');
});

test('the sharing state shows only for a shared app while the peer network is on', () => {
  const contacts = new Map([[based_on.publisher, 'Sam']]);
  expect(isSeeded(original)).toBe(true);
  expect(isSeeded(app)).toBe(false);
  expect(attribution(original, [], contacts, [], true).line).toBe('By Sam \u00b7 Sharing');
  expect(attribution(original, [], contacts, [], false).line).toBe('By Sam');
  expect(attribution(app, [], contacts, [], true).line).toBe('You made this');
  expect(attribution({ ...app, dweb: { seed: 'commons' } }, [], contacts, [], true).line).toBe('By Peerd \u00b7 Sharing');
  // O05: unknown contact maker shows the short maker key (as Discover does).
  expect(attribution(original, [], new Map(), [], true).line).toBe('By 12345678 \u00b7 Sharing');
  // B12: live serving object suppresses Sharing when host is stopped or release is not locally announced.
  const hash = 'f'.repeat(64);
  const released = { ...app, shared: true, dweb: { local: true, hash, version_id: hash } };
  expect(attribution(released, [], contacts, [], { running: false, announcedHashes: new Set([hash]) }).line).toBe('You made this');
  expect(attribution(released, [], contacts, [], { running: true, announcedHashes: new Set() }).line).toBe('You made this');
  expect(attribution(released, [], contacts, [], { running: true, announcedHashes: new Set([hash]) }).line).toBe('You made this \u00b7 Sharing');
  // B12: built-in Chat rooms seed app without a release hash or announcement must NOT show Sharing.
  const chatRooms = { ...app, name: 'Chat rooms', source: 'dweb', dweb: { uri: null, publisher: null, hash: null, seed: 'commons' } };
  expect(attribution(chatRooms, [], contacts, [], { running: true, announcedHashes: new Set() }).line).toBe('By Peerd');
  expect(attribution(chatRooms, [], contacts, [], { running: true, announcedHashes: new Set([hash]) }).line).toBe('By Peerd');
  const announcedChatRooms = { ...chatRooms, dweb: { ...chatRooms.dweb, hash, version_id: hash } };
  expect(attribution(announcedChatRooms, [], contacts, [], { running: true, announcedHashes: new Set() }).line).toBe('By Peerd');
  expect(attribution(announcedChatRooms, [], contacts, [], { running: true, announcedHashes: new Set([hash]) }).line).toBe('By Peerd \u00b7 Sharing');
});

test('the Manage summary adds the size only when the record has one', () => {
  expect(manageSummary('By Sam', 4096)).toBe('By Sam \u00b7 4 KB');
  expect(manageSummary('By Sam', 100)).toBe('By Sam \u00b7 1 KB');
  expect(manageSummary('By Sam', undefined)).toBe('By Sam');
  expect(manageSummary('', 2048)).toBe('2 KB');
  expect(manageSummary('', 0)).toBe('');
});

test('details, remove text, share label and search status follow the record', () => {
  expect(detailsId(original)).toBe(based_on.dwapp_id);
  expect(detailsId(app)).toBeNull();
  expect(removeMessage(app)).toBe('This removes the app from this computer.');
  expect(removeMessage(original)).toBe('This removes the app from this computer and stops sharing it. Other people keep their copies.');
  expect(shareLabel(original)).toBe('Share link');
  expect(shareLabel(version)).toBe('Share your version');
  expect(shareLabel(app)).toBe('Share');
  expect(resultStatus(2, '', false)).toBe('');
  expect(resultStatus(1, 'no', false)).toBe('1 app found');
  expect(resultStatus(3, '', true)).toBe('3 apps found');
  expect(resultStatus(0, 'zzz', false)).toBe('No matching apps');
});

test('only changed local releases can publish updates under their original name', () => {
  const shared = { ...version, shared: true, dweb: { ...version.dweb, slug: 'original' } };
  expect(shareMode(original)).toBe('link');
  expect(shareRequest(original, 'New', 'Edited', true)).toBeNull();
  expect(shareRequest(app, 'My notes!', '', false)).toMatchObject({ slug: 'my-notes' });
  expect(shareRequest(shared, 'Changed', '', false)).toBeNull();
  expect(shareRequest(shared, 'Changed', '', true)).toMatchObject({ slug: 'original' });
});

test('versions require a short note and use the automatic address', () => {
  for (const note of ['', '  ', 'a\nb', 'x'.repeat(281)]) expect(shareRequest(version, 'New', note, false)).toBeNull();
  expect(shareRequest(version, 'New', 'x'.repeat(280), false)).toEqual({
    type: 'dweb/base/share-app', appId: 'b', changes: 'x'.repeat(280),
  });
});
