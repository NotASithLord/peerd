import { describe, expect, test } from 'bun:test';
import {
  browseSections, CONTACTS_SHOWN, discoverTail, featuredPick, pageTitle, parseDiscoverRoute, PILL_TITLES, sectionHasPictures,
  appCountLabel, resultCountLabel, statusLine, BLOCKED, bytesLabel, createEffects, descriptionLine, emptyBrowse, FAILED, failureHint, installSteps, isFailure, kbLabel,
  keptCards, letterOf, libraryName, libraryPeerApps, libraryPreviews, libraryStatus, makerMenu, networkState, pageState, peerCountLabel,
  pillFilter, rootView, savedContactNames, savedNameForm, saysIt, shareLinkError, shortKey, tileAction, UNKNOWN,
  unknownLines, updateOffer, verifiedDeclared, wasmLabel, yourApps, nobodyNote, SHARING_NOTE, statsLine, stepsShown, knownSharingCount,
  positiveSharingCount, resolveSharingState, sharingStateText,
} from '../../extension/home/discover-model.js';
import type { DwebApp } from '../../extension/home/discover-model.js';
import { encodeDidKey } from '../../extension/shared/address/did.js';
import { formatDwappUri } from '../../extension/shared/address/dwapp-uri.js';
import { immutableAppRoot } from '../../extension/shared/address/immutable-app-root.js';

const ready = (status: string) => ({ ok: true, featureLeases: { leases: { dweb: { status } } } });

test('Discover uses only local images for the same publisher and version', async () => {
  const thumbnail = `data:image/png;base64,${(await Bun.file(new URL('../../extension/icons/icon16.png', import.meta.url)).bytes()).toBase64()}`;
  const app = { publisher: 'maker', version_id: 'v1', uri: 'peerd://maker/v1' };
  const preview = libraryPreviews([{ dweb: app, thumbnail }]);
  expect(preview(app)).toBe(thumbnail);
  expect(preview({ ...app, publisher: 'other' })).toBeUndefined();
  expect(preview({ ...app, version_id: 'v2' })).toBeUndefined();
  expect(preview({ ...app, version_id: 'v2', uri: 'peerd://maker/v2' })).toBeUndefined();
  for (const image of [null, 'https://example.org/image.png', 'data:image/svg+xml;base64,PHN2Zy8+', 'data:image/png;base64,']) {
    expect(libraryPreviews([{ dweb: app, thumbnail: image }])(app)).toBeUndefined();
  }
});

describe('discover labels', () => {
  test('KB uses 1000-byte units, floors a non-empty bundle at 1 KB and rejects invalid sizes', () => {
    expect(kbLabel(48213)).toBe('48 KB');
    expect(kbLabel(1)).toBe('1 KB');
    expect(kbLabel(999)).toBe('1 KB');
    expect(kbLabel(131_499)).toBe('131 KB');
    expect(kbLabel(4_300_000)).toBe('4.3 MB');
    expect(kbLabel(0)).toBe('0 KB');
    for (const invalid of [undefined, null, -1, 1.5, Number.NaN, '48213']) expect(kbLabel(invalid)).toBe(null);
  });

  test('exact bytes use the locale number format with a singular for one byte', () => {
    expect(bytesLabel(48213)).toBe(`${new Intl.NumberFormat().format(48213)} bytes`);
    expect(bytesLabel(1)).toBe('1 byte');
    expect(bytesLabel(undefined)).toBe(null);
  });

  test('letters take the first character of the trimmed name, upper case, with a fallback', () => {
    expect(letterOf('Expense splitter')).toBe('E');
    expect(letterOf('  reading list')).toBe('R');
    expect(letterOf('')).toBe('?');
    expect(letterOf(undefined)).toBe('?');
    expect(letterOf('😀 party')).toBe('😀');
  });

  test('the short key is the last 8 characters of the full did', () => {
    expect(shortKey('did:key:z6MkxLJVYqKJSdKUXPeMkE9sHd269nZz4t2sBNrDk8Wq3TzA')).toBe('k8Wq3TzA');
    expect(shortKey(undefined)).toBe('????????');
  });

  test('counts and WebAssembly hints read as drawn', () => {
    expect(peerCountLabel(1)).toBe('Connected to 1 person');
    expect(peerCountLabel(3)).toBe('Connected to 3 people');
    expect(appCountLabel(1)).toBe('1 app shared');
    expect(appCountLabel(6)).toBe('6 apps shared');
    expect([resultCountLabel(0), resultCountLabel(1), resultCountLabel(7)]).toEqual(['0 results', '1 result', '7 results']);
    expect(wasmLabel(true)).toBe('Includes WebAssembly');
    expect(wasmLabel(false)).toBe('No detected WebAssembly files');
    expect(wasmLabel(null)).toBe('WebAssembly not specified');
  });

  test('the browser shell shows a status line only for a problem or a wait', () => {
    const line = (browser: boolean, offline: boolean, connected: boolean) => statusLine({ browser, offline, connected });
    expect([line(true, false, true), line(true, false, false), line(true, true, false)]).toEqual([null, 'looking', 'offline']);
    expect([line(false, false, true), line(false, false, false), line(false, true, false)]).toEqual(['counts', 'counts', 'offline']);
  });

  test('a rejected share link says what to paste, never the parser text', () => {
    const address = formatDwappUri({ did: encodeDidKey(new Uint8Array(32).fill(1)), hash: 'a'.repeat(64) });
    const errorOf = (input: string) => {
      try { immutableAppRoot(input); return null; } catch (cause) { return shareLinkError((cause as Error).message); }
    };
    expect(errorOf(`${address}/index.html`)).toBe('This link points to one file inside an app. Paste the link to the whole app.');
    // Not a link, a leading space, no hash, no maker key, empty.
    for (const input of ['hello', ` ${address}`, address.slice(0, address.lastIndexOf('/')), `dwapp://content/${'a'.repeat(64)}`, '']) {
      expect(errorOf(input)).toBe('This is not a share link. Paste the whole link you were sent.');
    }
    expect(shareLinkError(undefined)).toBe('This is not a share link. Paste the whole link you were sent.');
  });
});

describe('network and root state', () => {
  test('the lease decides first; info maps running and linked peers', () => {
    expect(networkState(ready('starting'), null)).toEqual({ kind: 'looking', linked: 0 });
    expect(networkState(ready('idle'), null)).toEqual({ kind: 'offline', linked: 0 });
    expect(networkState(ready('active'), { ok: true, running: false })).toEqual({ kind: 'offline', linked: 0 });
    expect(networkState(ready('active'), { ok: true, running: true, linkedCount: 0 })).toEqual({ kind: 'looking', linked: 0 });
    expect(networkState(ready('active'), { ok: true, running: true, linkedCount: 3 })).toEqual({ kind: 'connected', linked: 3 });
  });

  test('unreadable status returns null so the caller keeps the last known state', () => {
    expect(networkState({ ok: false }, null)).toBe(null);
    expect(networkState(null, null)).toBe(null);
    expect(networkState(ready('active'), { ok: false })).toBe(null);
    expect(networkState(ready('active'), null)).toBe(null);
    expect(networkState(ready('active'), { ok: true, running: true, linkedCount: -1 })).toBe(null);
    expect(networkState(ready('active'), { ok: true, running: true, linkedCount: 1.5 })).toBe(null);
  });

  test('root view follows the peer network, never claiming an empty network before a good read', () => {
    const connected = { kind: 'connected' as const, linked: 2 };
    const base = { enabled: true, net: connected, heardCount: 0, loading: false, failed: false };
    expect(rootView({ ...base, enabled: false })).toBe('start');
    expect(rootView({ ...base, net: { kind: 'offline', linked: 0 }, heardCount: 4 })).toBe('offline');
    expect(rootView({ ...base, heardCount: 4 })).toBe('grid');
    expect(rootView({ ...base, net: { kind: 'looking', linked: 0 }, heardCount: 4 })).toBe('grid');
    expect(rootView(base)).toBe('empty');
    expect(rootView({ ...base, loading: true })).toBe('looking');
    expect(rootView({ ...base, failed: true })).toBe('looking');
    expect(rootView({ ...base, net: null })).toBe('looking');
    expect(rootView({ ...base, net: { kind: 'looking', linked: 0 } })).toBe('looking');
  });

  test('the Library line: checking, never read, or refresh failed; silent after a good read', () => {
    // An error says what failed, then what to do: the poll reads the Library again.
    expect(libraryStatus({ ready: false, failed: false })).toBe('Checking your Library…');
    expect(libraryStatus({ ready: false, failed: true }))
      .toBe('Peerd could not read your Library. Install stays off until Peerd can read it. Try again in a moment.');
    expect(libraryStatus({ ready: true, failed: true }))
      .toBe('Peerd could not refresh your Library. This list may be out of date. Try again in a moment.');
    expect(libraryStatus({ ready: true, failed: false })).toBe(null);
    // The offline root offers no Install, so its lines name what it shows. Its one
    // button starts the peer network, so the line says that peerd reads the Library again by itself.
    expect(libraryStatus({ ready: false, failed: true, offline: true })).toBe('Peerd could not read your Library. Peerd tries again by itself.');
    expect(libraryStatus({ ready: true, failed: true, offline: true }))
      .toBe('Peerd could not refresh your Library. This list may be out of date. Peerd tries again by itself.');
    expect(libraryStatus({ ready: false, failed: false, offline: true })).toBe('Checking your Library…');
    expect(libraryStatus({ ready: true, failed: false, offline: true })).toBe(null);
  });

  test('an empty browse list says why: an empty pill says how its apps get there, a search says nothing matches', () => {
    const search = { title: 'No matching apps', text: 'Try another name, person or activity.' };
    expect(emptyBrowse({ pill: 'updates', searching: false })).toEqual({
      title: 'No updates right now', text: 'When someone shares a new version of an app in your Library, it shows up here.',
    });
    expect(emptyBrowse({ pill: 'contacts', searching: false })).toEqual({
      title: 'No apps from people you know yet',
      // The steps go as far as the name: Add a name is in the menu of the maker's page.
      text: 'People you know are makers you added a name for. To add one, open an app and select who made it. '
        + 'Then open the menu on their page and choose Add a name.',
    });
    // A search names the search on every pill.
    for (const pill of ['all', 'updates', 'contacts'] as const) expect(emptyBrowse({ pill, searching: true })).toEqual(search);
    expect(emptyBrowse({ pill: 'all', searching: false })).toEqual(search);
  });
});

describe('tile and page states', () => {
  const card = { incompatible: false, busy: undefined, uncertain: false, installed: false, sameVersion: false, updatable: false, mine: false };

  test('tile action ladder: cannot run, in flight, failed or unknown, update, open, look at it', () => {
    expect(tileAction({ ...card, incompatible: true })).toEqual({ kind: 'status', text: 'This browser cannot run it' });
    // The runtime flag rides the version on offer: an installed app of another version still opens.
    expect(tileAction({ ...card, incompatible: true, installed: true, updatable: true })).toEqual({ kind: 'open' });
    expect(tileAction({ ...card, incompatible: true, installed: true })).toEqual({ kind: 'open' });
    // The Library holds the very version the card flags: it can't run here either.
    expect(tileAction({ ...card, incompatible: true, installed: true, sameVersion: true }))
      .toEqual({ kind: 'status', text: 'This browser cannot run it' });
    expect(tileAction({ ...card, busy: 'installing' })).toEqual({ kind: 'status', text: 'Adding…' });
    expect(tileAction({ ...card, busy: 'updating', installed: true })).toEqual({ kind: 'status', text: 'Updating…' });
    expect(tileAction({ ...card, busy: 'Peerd could not install this app. Try again.' })).toEqual({ kind: 'review' });
    // A failure is stale once the Library holds this exact version (a share link, another tab); another version keeps it.
    expect(tileAction({ ...card, busy: 'Peerd could not install this app. Try again.', installed: true, sameVersion: true })).toEqual({ kind: 'open' });
    expect(tileAction({ ...card, busy: 'Peerd could not update this app. Try again.', installed: true })).toEqual({ kind: 'review' });
    expect(tileAction({ ...card, uncertain: true, installed: true, updatable: true })).toEqual({ kind: 'review' });
    expect(tileAction({ ...card, installed: true, updatable: true })).toEqual({ kind: 'update' });
    expect(tileAction({ ...card, installed: true, updatable: true, mine: true })).toEqual({ kind: 'open' });
    expect(tileAction({ ...card, installed: true })).toEqual({ kind: 'open' });
    expect(tileAction({ ...card, busy: 'installed', installed: true })).toEqual({ kind: 'open' });
    expect(tileAction(card)).toEqual({ kind: 'review' });
  });

  test('page state puts an unknown outcome ahead of a stale conflict or failure', () => {
    const page = { incompatible: false, conflict: false, busy: undefined, uncertain: false, installed: false, sameVersion: false };
    expect(pageState({ ...page, incompatible: true })).toBe('cant-run');
    expect(pageState({ ...page, incompatible: true, installed: true })).toBe('installed');
    expect(pageState({ ...page, incompatible: true, busy: 'installed' })).toBe('installed');
    expect(pageState({ ...page, incompatible: true, installed: true, sameVersion: true })).toBe('cant-run');
    expect(pageState({ ...page, busy: 'updating' })).toBe('installing');
    expect(pageState({ ...page, uncertain: true, conflict: true, busy: 'text' })).toBe('unknown');
    expect(pageState({ ...page, conflict: true, installed: true })).toBe('conflict');
    expect(pageState({ ...page, busy: 'Peerd could not update this app. Try again.', installed: true })).toBe('failed');
    expect(pageState({ ...page, busy: 'Peerd could not install this app. Try again.', installed: true, sameVersion: true })).toBe('installed');
    expect(pageState({ ...page, installed: true })).toBe('installed');
    expect(pageState({ ...page, busy: 'installed' })).toBe('installed');
    expect(pageState(page)).toBe('review');
  });

  test('an update is on offer only for an installed app of another maker; a new version that can’t run says so', () => {
    const app = { installed: true, updatable: true, mine: false, incompatible: false };
    expect(updateOffer(app)).toBe('update');
    expect(updateOffer({ ...app, incompatible: true })).toBe('update-cant-run');
    expect(updateOffer({ ...app, installed: false })).toBe(null);
    expect(updateOffer({ ...app, updatable: false })).toBe(null);
    expect(updateOffer({ ...app, mine: true })).toBe(null);
  });

  test('failure text is any busy value that is not a state word', () => {
    expect(isFailure(undefined)).toBe(false);
    for (const word of ['installing', 'updating', 'installed']) expect(isFailure(word)).toBe(false);
    expect(isFailure('Peerd could not install this app. Try again.')).toBe(true);
    expect(isFailure(FAILED)).toBe(true);
    expect(isFailure(UNKNOWN)).toBe(true);
  });

  test('a failure hint: someone may be offline, or the browser cannot run it, with the host reason kept for Technical details', () => {
    expect(failureHint(FAILED)).toEqual({ hint: 'The person who shares it may have gone offline. Try again in a moment.', runtime: null });
    expect(failureHint(UNKNOWN)).toEqual({ hint: 'The person who shares it may have gone offline. Try again in a moment.', runtime: null });
    expect(failureHint('Unsupported App runtime target: wasi.'))
      .toEqual({ hint: 'This browser cannot run it. Technical details says why.', runtime: 'Unsupported App runtime target: wasi.' });
  });

  test('a blocked maker is a failure whose hint says who chose it and how to undo it, in the words of the action', () => {
    expect(isFailure(BLOCKED)).toBe(true);
    expect(failureHint(BLOCKED)).toEqual({ hint: 'You blocked the maker of this app. To install it, unblock them in Contacts.', runtime: null });
    expect(failureHint(BLOCKED, 'update')).toEqual({ hint: 'You blocked the maker of this app. To update it, unblock them in Contacts.', runtime: null });
    expect(failureHint(FAILED, 'update').hint).toBe('The person who shares it may have gone offline. Try again in a moment.');
  });

  test('an unknown outcome stays neutral and says what to do next', () => {
    expect(unknownLines('install')).toEqual({
      status: 'Peerd is not sure the install finished. It may still finish by itself.',
      hint: 'Check again before you try to install it again.',
    });
    expect(unknownLines('update')).toEqual({
      status: 'Peerd is not sure the update finished. It may still finish by itself.',
      hint: 'Check again before you try to update it again.',
    });
  });

  test('install steps for every state; a done step is a check and a title only', () => {
    const table = (state: Parameters<typeof installSteps>[0]) => installSteps(state).map(step => [step.state, step.sub]);
    const install = 'Peerd checks every file, then adds the app to your Library';
    const open = 'It opens in its own tab';
    expect(installSteps('review').map(step => step.title)).toEqual(['Look at it', 'Add', 'Open']);
    expect(table('review')).toEqual([['current', 'You are here'], ['pending', install], ['pending', open]]);
    expect(table('installing')).toEqual([['done', null], ['working', install], ['pending', open]]);
    expect(table('installed')).toEqual([['done', null], ['done', null], ['current', open]]);
    expect(table('failed')).toEqual([['done', null], ['failed', install], ['pending', open]]);
    expect(table('unknown')).toEqual([['done', null], ['unknown', install], ['pending', open]]);
  });

  test('an update names its own step: the page says update throughout', () => {
    const update = 'Peerd checks every file, then updates the app in your Library';
    for (const state of ['installing', 'failed', 'unknown'] as const) {
      expect(installSteps(state, 'update').map(step => [step.title, step.sub])).toEqual([
        ['Look at it', null], ['Update', update], ['Open', 'It opens in its own tab'],
      ]);
    }
    expect(installSteps('failed', 'install')[1]?.title).toBe('Add');
  });

  test('effects start empty and are independent per call', () => {
    const one = createEffects();
    const two = createEffects();
    one.busy.a = 'installing';
    one.running.set('a', { action: 'install', app: { uri: 'peerd://a' } });
    one.conflicts.set('a', { token: 1, versionId: 'a-v2' });
    one.link = { address: 'dwapp://content/a', outcome: Promise.resolve({}) };
    one.committed.set('a', { appId: 'local-a', version_id: 'a-v2', seq: 2, read: 1 });
    one.reads = 3;
    expect(two.busy).toEqual({});
    expect(two.running.size).toBe(0);
    expect(two.conflicts.size).toBe(0);
    expect(two.unconfirmed.size).toBe(0);
    expect(two.link).toBe(null);
    expect(two.committed.size).toBe(0);
    expect(two.reads).toBe(0);
  });
});

describe('the app says it', () => {
  const version = 'a'.repeat(64);
  const flags = { hash: version, dweb: true, instructions: false, observeAct: true };
  const NOT_KNOWN = 'Not known yet. Peerd reads this from the app itself when it checks it.';

  test('only facts a host bound to the version on the page count, in their exact shape', () => {
    expect(verifiedDeclared(flags, version)).toEqual({ dweb: true, instructions: false, observeAct: true });
    // No hash field rides along: the facts are three booleans.
    expect(Object.keys(verifiedDeclared({ ...flags, extra: 'text' }, version) ?? {})).toEqual(['dweb', 'instructions', 'observeAct']);
    const unknown: [unknown, unknown][] = [
      [flags, 'b'.repeat(64)], [flags, undefined], [flags, ''], [{ ...flags, hash: undefined }, undefined],
      [{ hash: version, dweb: true, instructions: false }, version], [{ ...flags, observeAct: 'yes' }, version],
      [null, version], ['flags', version], [[true, true, true], version],
    ];
    for (const [value, page] of unknown) expect(verifiedDeclared(value, page)).toBe(null);
  });

  test('unchecked: how peerd finds out, never a claim, in the words of the page action', () => {
    for (const declared of [null, { dweb: true, instructions: true, observeAct: true }]) {
      expect(saysIt({ declared, checked: null })).toEqual({
        kind: 'unknown', chips: [], note: null,
        line: `${NOT_KNOWN} Paste its link or install it, and Peerd checks every file first.`,
      });
    }
    expect(saysIt({ declared: null, checked: null, action: 'update' })?.line)
      .toBe(`${NOT_KNOWN} Paste its link or update it, and Peerd checks every file first.`);
  });

  test('checked: a chip per fact, the agent one strong; none says so; nothing recorded is no section', () => {
    expect(saysIt({ declared: { dweb: true, instructions: true, observeAct: true }, checked: 'link' })).toEqual({
      kind: 'checked', line: null,
      chips: [
        { text: 'Uses the peer network', strong: false },
        { text: 'Comes with instructions for Peerd', strong: false },
        { text: 'Lets Peerd see and use it', strong: true },
      ],
      note: 'From the app’s own files, checked when Peerd looked at it.',
    });
    expect(saysIt({ declared: { dweb: false, instructions: true, observeAct: false }, checked: 'installed', changed: false })).toMatchObject({
      chips: [{ text: 'Comes with instructions for Peerd', strong: false }],
      note: 'From the app’s own files, checked when Peerd installed it.',
    });
    // Nothing to show still says when peerd read it: an edit on this device can change the files later.
    expect(saysIt({ declared: { dweb: false, instructions: false, observeAct: false }, checked: 'installed', changed: false })).toEqual({
      kind: 'nothing', chips: [], note: 'From the app’s own files, checked when Peerd installed it.',
      line: 'It does not use the peer network and has no instructions for Peerd.',
    });
    expect(saysIt({ declared: { dweb: false, instructions: false, observeAct: false }, checked: 'link' })?.note)
      .toBe('From the app’s own files, checked when Peerd looked at it.');
    for (const checked of ['link', 'installed'] as const) expect(saysIt({ declared: null, checked })).toBe(null);
  });

  test('the Library copy shows its facts only while the service worker says it is unchanged', () => {
    const declared = { dweb: true, instructions: true, observeAct: true };
    // Changed on this device, or not known yet: the facts peerd checked no longer stand for it.
    for (const changed of [true, null, undefined]) expect(saysIt({ declared, checked: 'installed', changed })).toBe(null);
    expect(saysIt({ declared, checked: 'installed', changed: false })?.chips).toHaveLength(3);
    // A share link's facts are its own files: no copy here to change.
    for (const changed of [true, null]) expect(saysIt({ declared, checked: 'link', changed })?.chips).toHaveLength(3);
    // A copy this visit updated keeps the same rule, and its note says when peerd read the files.
    for (const changed of [true, null]) expect(saysIt({ declared, checked: 'updated', changed })).toBe(null);
    expect(saysIt({ declared, checked: 'updated', changed: false })?.note).toBe('From the app’s own files, checked when Peerd updated it.');
  });
});

describe('filters and contacts', () => {
  const ana = 'did:key:z6MkAna00000000000000000000000000000000000000000';
  const bob = 'did:key:z6MkBob00000000000000000000000000000000000000000';
  const apps: DwebApp[] = [
    { dwapp_id: 'a', publisher: ana, name: 'Expense splitter' },
    { dwapp_id: 'b', publisher: bob, name: 'Trip planner' },
    { dwapp_id: 'c', publisher: bob, name: 'Chess clock' },
  ];
  const facts = {
    updatable: (app: DwebApp) => app.dwapp_id === 'b',
    pending: (app: DwebApp) => app.dwapp_id === 'c',
    contacts: new Map([[ana, 'Ana']]),
  };

  test('pills: All keeps every app, Updates and From people you know keep pending apps', () => {
    expect(pillFilter(apps, 'all', facts)).toEqual(apps);
    expect(pillFilter(apps, 'updates', facts).map(app => app.dwapp_id)).toEqual(['b', 'c']);
    expect(pillFilter(apps, 'contacts', facts).map(app => app.dwapp_id)).toEqual(['a', 'c']);
  });

  test('From people you know keys on the full did, never a matching short key', () => {
    const lookalike = `did:key:z6MkEvil${ana.slice(-8)}`;
    const rows = pillFilter([{ dwapp_id: 'x', publisher: lookalike }], 'contacts', { ...facts, pending: () => false });
    expect(rows).toEqual([]);
  });

  test('maker menu: Rename a saved maker, name an unsaved one, and Block only someone else known not to be you', () => {
    expect(makerMenu({ did: ana, myDid: bob, saved: true, blocked: false })).toEqual({ rename: 'Rename', block: true });
    expect(makerMenu({ did: ana, myDid: bob, saved: false, blocked: false })).toEqual({ rename: 'Add a name', block: true });
    // Your own page, and a page while peerd has not read your key.
    expect(makerMenu({ did: ana, myDid: ana, saved: false, blocked: false })).toEqual({ rename: 'Add a name', block: false });
    for (const myDid of [null, '']) expect(makerMenu({ did: ana, myDid, saved: true, blocked: false }).block).toBe(false);
    // Already blocked: Contacts undoes it, so no second block.
    expect(makerMenu({ did: ana, myDid: bob, saved: true, blocked: true })).toEqual({ rename: 'Rename', block: false });
  });

  test('a name in the form Contacts saves it: trimmed, inner spaces collapsed, at most 64 characters', () => {
    expect(savedNameForm('  Bob \t  Smith ')).toBe('Bob Smith');
    expect(savedNameForm('Ana')).toBe('Ana');
    expect(savedNameForm(`${'a'.repeat(70)}`)).toBe('a'.repeat(64));
  });

  test('saved contact names: saved rows with a non-empty name only, keyed by the full did', () => {
    const names = savedContactNames([
      { did: ana, name: ' Ana ', saved: true },
      { did: bob, name: 'Presence Bob', saved: false },
      { did: 'did:key:zEmpty', name: '   ', saved: true },
      { did: 'did:key:zNull', name: null, saved: true },
      { name: 'No did', saved: true },
      null,
    ]);
    expect([...names]).toEqual([[ana, 'Ana']]);
    expect(savedContactNames(undefined).size).toBe(0);
  });

  test('offline grid: Library peer apps, filled from cards heard earlier', () => {
    const records = [
      { id: 'local-a', name: 'Expense splitter', dweb: { uri: 'peerd://a/1', dwapp_id: 'a', publisher: ana, version_id: '1' } },
      { id: 'local-link', name: 'Linked app', dweb: { uri: 'peerd://l/2', publisher: bob } },
      { id: 'local-only', name: 'Made here' },
      { name: 'No id', dweb: { uri: 'peerd://x/3' } },
    ];
    const heard = new Map([['a', { dwapp_id: 'a', publisher: ana, version_id: '1', description: 'Split costs.', size: 48213, name: 'Card name' }]]);
    expect(libraryPeerApps(records, heard)).toEqual([
      { dwapp_id: 'a', uri: 'peerd://a/1', name: 'Expense splitter', publisher: ana, version_id: '1', description: 'Split costs.', size: 48213, basedOn: null },
      { dwapp_id: 'peerd://l/2', uri: 'peerd://l/2', name: 'Linked app', publisher: bob, version_id: undefined, description: undefined, size: undefined, originUnknown: true },
    ]);
    // A newer card describes a version the Library does not hold: nothing is borrowed from it.
    const newer = new Map([['a', { dwapp_id: 'a', publisher: ana, version_id: '2', description: 'Adds cloud sync.', size: 900000 }]]);
    expect(libraryPeerApps(records.slice(0, 1), newer)).toEqual([
      { dwapp_id: 'a', uri: 'peerd://a/1', name: 'Expense splitter', publisher: ana, version_id: '1', description: undefined, size: undefined, originUnknown: true },
    ]);
  });

  test('the description line: the maker’s text, "none" only from a card that says so, nothing without a card', () => {
    expect(descriptionLine('Split costs.')).toEqual({ text: 'Split costs.', missing: false });
    // A heard card always carries the maker's text, so an empty one is the maker's own "none".
    expect(descriptionLine('')).toEqual({ text: 'No description from the maker.', missing: true });
    // No card: peerd does not know what the maker said, so it claims nothing.
    for (const unknown of [undefined, null, 42]) expect(descriptionLine(unknown)).toBe(null);
  });

  test('the heard cache keeps the latest read and only the earlier cards it is told to keep', () => {
    const old: DwebApp = { dwapp_id: 'kept', name: 'Old kept card' };
    const cache = new Map<string, DwebApp>([['kept', old], ['gone', { dwapp_id: 'gone' }], ['still', { dwapp_id: 'still', name: 'Old card' }]]);
    const latest: DwebApp[] = [{ dwapp_id: 'still', name: 'New card' }, { dwapp_id: 'new' }, { name: 'No id' }];
    const next = keptCards(cache, latest, id => id === 'kept');
    expect([...next.keys()].sort()).toEqual(['kept', 'new', 'still']);
    expect(next.get('kept')).toBe(old);
    expect(next.get('still')?.name).toBe('New card');
    expect(cache.size).toBe(3);
    // Bounded by the latest read plus the kept ids, not by every card ever heard.
    let grown: Map<string, DwebApp> = new Map();
    for (let round = 0; round < 50; round++) grown = keptCards(grown, [{ dwapp_id: `card-${round}` }], id => id === 'card-0');
    expect([...grown.keys()]).toEqual(['card-0', 'card-49']);
  });

  test('Your apps: the Library apps, the most recently added first, at most `max`, with a total', () => {
    const records = [
      // Added at the same time as 'old': the Library order decides.
      { id: 'tie', name: 'Tie app', createdAt: 100 },
      { id: 'old', name: 'Old app', createdAt: 100 },
      { id: 'undated', name: 'Undated app' },
      { id: 'new', name: 'New app', createdAt: 300 },
      { id: 'peer', name: 'Peer app', createdAt: 200, dweb: { uri: 'peerd://p/1', dwapp_id: 'peer-app' } },
      { id: 'commons', name: 'Chat rooms', createdAt: 50, dweb: { seed: 'commons' } },
      { id: 'legacy-starter', name: 'Renamed', source: 'imported', starterKey: 'csv-lab', createdAt: 500 },
      { id: 'shared', name: 'Chat rooms', createdAt: 50, dweb: { uri: 'peerd://p/2' } },
      { id: 'linked', name: '  ', dweb: { uri: 'peerd://l/2' } },
      { name: 'No id', createdAt: 999 },
      { id: 'bad-time', name: 'Bad time', createdAt: Number.NaN },
    ];
    const all = yourApps(records, 10);
    expect(all.total).toBe(9);
    expect(all.apps.map(app => app.id)).toEqual(['legacy-starter', 'new', 'peer', 'tie', 'old', 'shared', 'undated', 'linked', 'bad-time']);
    expect(all.apps.find(app => app.id === 'linked')?.name).toBe('Unnamed app');
    const few = yourApps(records, 2);
    expect([few.apps.map(app => app.id), few.total]).toEqual([['legacy-starter', 'new'], 9]);
    expect(yourApps([], 6)).toEqual({ apps: [], total: 0 });
  });

  test('Chat rooms under a name that Peerd gave it before shows its name now; a name the user gave it stays', () => {
    const seed = { seed: 'commons' };
    expect(['commons', 'Peerd-to-Peerd Commons', ' ', 'Team chat'].map(name => libraryName({ id: 'c', name, dweb: seed })))
      .toEqual(['Chat rooms', 'Chat rooms', 'Chat rooms', 'Team chat']);
    // Another app keeps its own name, whatever it is.
    expect(libraryName({ id: 'p', name: 'Peerd-to-Peerd Commons' })).toBe('Peerd-to-Peerd Commons');
    expect(libraryName(undefined)).toBe('');
    expect(yourApps([{ id: 'c', name: 'Peerd-to-Peerd Commons', dweb: seed }], 6)).toEqual({ apps: [], total: 0 });
  });
});

describe('Discover grid rules', () => {
  test('a section draws pictures only when one of its apps has a picture on this computer', () => {
    const hasPicture = (art: { picture?: boolean } | null | undefined) => art?.picture === true;
    expect(sectionHasPictures([{ art: { picture: false } }, { art: { picture: true } }], hasPicture)).toBe(true);
    expect(sectionHasPictures([{ art: { picture: false } }, { art: null }, {}], hasPicture)).toBe(false);
    expect(sectionHasPictures([], hasPicture)).toBe(false);
  });

  const sections = (input: Partial<Parameters<typeof browseSections<string>>[0]>) => browseSections<string>({
    pill: 'all', searching: false, offline: false, apps: [],
    known: app => app.startsWith('k'), inLibrary: app => app.endsWith('!'), ...input,
  }).map(section => [section.id, section.title, section.apps, section.seeAll]);

  test('All: people you know, every shared app', () => {
    expect(sections({ apps: ['k1', 'a', 'k2'] })).toEqual([
      ['contacts', 'From people you know', ['k1', 'k2'], false],
      ['all', 'More shared apps', ['k1', 'a', 'k2'], false],
    ]);
    // "See all" shows only when more apps exist than the section shows.
    const many = ['k1', 'k2', 'k3', 'k4', 'k5'];
    expect(CONTACTS_SHOWN).toBe(4);
    expect(sections({ apps: many })[0]).toEqual(['contacts', 'From people you know', many.slice(0, 4), true]);
    expect(sections({ apps: many.slice(0, 4) })[0][3]).toBe(false);
  });

  test('a section with no app does not show', () => {
    expect(sections({ apps: ['a'] })).toEqual([['all', 'More shared apps', ['a'], false]]);
    expect(sections({})).toEqual([]);
  });

  test('one pill shows one section with the name of the pill', () => {
    expect(sections({ pill: 'contacts', apps: ['k1'] })).toEqual([['pill', 'From people you know', ['k1'], false]]);
    expect(sections({ pill: 'updates', apps: ['a'] })).toEqual([['pill', 'Updates', ['a'], false]]);
    expect(PILL_TITLES).toEqual({ contacts: 'From people you know', updates: 'Updates' });
  });

  test('a search splits its hits: in the Library, shared by people', () => {
    expect(sections({ searching: true, apps: ['a!', 'k1', 'b!'] })).toEqual([
      ['library', 'In your Library', ['a!', 'b!'], false],
      ['shared', 'Shared by people', ['k1'], false],
    ]);
    expect(sections({ searching: true, pill: 'contacts', apps: ['k1'] })).toEqual([['shared', 'Shared by people', ['k1'], false]]);
  });

  test('offline, the Library apps get no title', () => {
    expect(sections({ offline: true, apps: ['k1!'] })).toEqual([
      ['all', null, ['k1!'], false],
    ]);
  });

  test('Show me another goes to the next app with a picture and returns to the first', () => {
    expect(featuredPick([], 0)).toBe(null);
    expect(featuredPick(['a'], 0)).toEqual({ app: 'a', another: false });
    expect(featuredPick(['a'], 3)).toEqual({ app: 'a', another: false });
    expect([0, 1, 2, 3].map(turn => featuredPick(['a', 'b', 'c'], turn)?.app)).toEqual(['a', 'b', 'c', 'a']);
    expect(featuredPick(['a', 'b'], 0)?.another).toBe(true);
  });
});

describe('Discover routes', () => {
  test('each tail names its page, and a tail that names nothing is the root', () => {
    expect(parseDiscoverRoute('')).toEqual({ page: 'root', id: '' });
    expect(parseDiscoverRoute('app/abc')).toEqual({ page: 'app', id: 'abc' });
    expect(parseDiscoverRoute('maker/did%3Akey%3Az6Mk')).toEqual({ page: 'maker', id: 'did:key:z6Mk' });
    expect(parseDiscoverRoute('starter/csv-lab')).toEqual({ page: 'root', id: '' });
    expect(parseDiscoverRoute('link')).toEqual({ page: 'link', id: '' });
    for (const tail of ['app', 'app/', 'app/a/b', 'maker/%E0%A4%A', 'link/peerd%3A%2F%2Fx', 'list', 'manage/a', undefined, null, 7]) {
      expect(parseDiscoverRoute(tail)).toEqual({ page: 'root', id: '' });
    }
  });

  test('a page gives the tail that names it, and no page gives a link in it', () => {
    const did = encodeDidKey(new Uint8Array(32).fill(4));
    for (const route of [{ page: 'app', id: 'a b/c' }, { page: 'maker', id: did }] as const) {
      expect(parseDiscoverRoute(discoverTail(route))).toEqual(route);
    }
    expect(discoverTail({ page: 'root' })).toBe('');
    expect(discoverTail({ page: 'app' })).toBe('');
    expect(discoverTail({ page: 'link', id: 'peerd://maker/version' })).toBe('link');
  });
});

describe('the app page summary', () => {
  test('the stats line always shows a sharing state and never blank, 0, or Unavailable', () => {
    expect(statsLine({ state: { kind: 'count', count: 12 }, size: '608 KB' })).toBe('12 people sharing · 608 KB');
    expect(statsLine({ state: { kind: 'count', count: 1 }, size: '608 KB' })).toBe('1 person sharing · 608 KB');
    expect(statsLine({ state: { kind: 'checking' }, size: '590 KB' })).toBe('Checking · 590 KB');
    expect(statsLine({ state: { kind: 'checking' }, size: null })).toBe('Checking');
    expect(statsLine({ state: { kind: 'zero' }, size: '590 KB' })).toBe('Nobody sharing now · 590 KB');
    expect(statsLine({ state: { kind: 'zero' }, size: null })).toBe('Nobody sharing now');
    expect(statsLine({ state: { kind: 'failed' }, size: '590 KB' })).toBe('Could not check · 590 KB');
    expect(statsLine({ state: { kind: 'failed' }, size: null })).toBe('Could not check');
    expect(statsLine({ count: 3, size: null })).toBe('3 people sharing');
    expect(statsLine({ count: null, size: '590 KB' })).toBe('Could not check · 590 KB');
    expect(statsLine({ count: null, size: null })).toBe('Could not check');
    expect(statsLine({ size: '590 KB' })).toBe('Could not check · 590 KB');
    expect(statsLine({ count: Number.NaN, size: '590 KB' })).toBe('Could not check · 590 KB');
    expect(statsLine({ count: -1, size: '590 KB' })).toBe('Could not check · 590 KB');
    expect(knownSharingCount(null)).toBe(null);
    expect(knownSharingCount(undefined)).toBe(null);
    expect(knownSharingCount(0)).toBe(0);
    expect(knownSharingCount(1)).toBe(1);
    expect(knownSharingCount(-1)).toBe(null);
    expect(positiveSharingCount(0)).toBe(null);
    expect(positiveSharingCount(1)).toBe(1);
    expect(positiveSharingCount(null)).toBe(null);
    expect(positiveSharingCount(-2)).toBe(null);
    // Batch reads never produce zero: 0 or null triggers checking when online and checkable, failed otherwise.
    expect(resolveSharingState({ batchCount: 3, singleCheck: null, offline: false, heardFailed: false, checkable: true }))
      .toEqual({ kind: 'count', count: 3 });
    expect(resolveSharingState({ batchCount: 0, singleCheck: null, offline: false, heardFailed: false, checkable: true }))
      .toEqual({ kind: 'checking', active: false });
    expect(resolveSharingState({ batchCount: null, singleCheck: null, offline: false, heardFailed: false, checkable: true }))
      .toEqual({ kind: 'checking', active: false });
    expect(resolveSharingState({ batchCount: null, singleCheck: { status: 'checking', active: false }, offline: false, heardFailed: false, checkable: true }))
      .toEqual({ kind: 'checking', active: false });
    expect(resolveSharingState({ batchCount: null, singleCheck: { status: 'checking', active: true }, offline: false, heardFailed: false, checkable: true }))
      .toEqual({ kind: 'checking', active: true });
    expect(resolveSharingState({ batchCount: 0, singleCheck: { status: 'zero' }, offline: false, heardFailed: false, checkable: true }))
      .toEqual({ kind: 'zero' });
    expect(resolveSharingState({ batchCount: null, singleCheck: { status: 'count', count: 2 }, offline: false, heardFailed: false, checkable: true }))
      .toEqual({ kind: 'count', count: 2 });
    expect(resolveSharingState({ batchCount: null, singleCheck: { status: 'failed' }, offline: false, heardFailed: false, checkable: true }))
      .toEqual({ kind: 'failed' });
    expect(resolveSharingState({ batchCount: 3, singleCheck: { status: 'zero' }, offline: true, heardFailed: false, checkable: true }))
      .toEqual({ kind: 'failed' });
    expect(resolveSharingState({ batchCount: 3, singleCheck: { status: 'zero' }, offline: false, heardFailed: true, checkable: true }))
      .toEqual({ kind: 'failed' });
    expect(resolveSharingState({ batchCount: null, singleCheck: null, offline: false, heardFailed: false, checkable: false }))
      .toEqual({ kind: 'failed' });
    expect(sharingStateText({ kind: 'checking' })).toBe('Checking');
    expect(sharingStateText({ kind: 'zero' })).toBe('Nobody sharing now');
    expect(sharingStateText({ kind: 'failed' })).toBe('Could not check');
    expect(sharingStateText({ kind: 'count', count: 1 })).toBe('1 person sharing');
    expect(sharingStateText({ kind: 'count', count: 4 })).toBe('4 people sharing');
  });

  test('the browser shell shows the steps only while an install or update runs, fails or is not confirmed', () => {
    const shown = (browser: boolean, mine = false) => (['review', 'installing', 'installed', 'failed', 'unknown', 'cant-run', 'conflict'] as const)
      .filter(state => stepsShown({ browser, state, mine }));
    expect(shown(true)).toEqual(['installing', 'failed', 'unknown']);
    expect(shown(false)).toEqual(['review', 'installing', 'installed', 'failed', 'unknown', 'cant-run', 'conflict']);
    // The user's own installed app never went through the steps.
    expect(shown(false, true).includes('installed')).toBe(false);
    expect(shown(true, true)).toEqual(['installing', 'failed', 'unknown']);
  });

  test('the helper lines: the sharing note, and a pointer to the list only when it has a shared version', () => {
    expect(SHARING_NOTE).toBe('People can get a copy from you after you add this app.');
    expect(nobodyNote(true)).toBe('No one is sharing this version now. Try another below.');
    expect(nobodyNote(false)).toBe('You can add it when someone who has it is online.');
  });
});

describe('the tab title of an app page', () => {
  test('the app, then its maker; only the app when no maker name is known', () => {
    expect(pageTitle('Expense splitter', 'Ana')).toBe('Expense splitter \u00b7 Ana');
    expect(pageTitle('Expense splitter', null)).toBe('Expense splitter');
    expect(pageTitle('Expense splitter')).toBe('Expense splitter');
    expect(pageTitle('Expense splitter', '')).toBe('Expense splitter');
  });
});

describe('B07 & B11: offline version origin and sustained outage state', () => {
  test('B07: libraryPeerApps keeps stored origin and change note, requires exact maker/app/hash match, and marks unknown origin', () => {
    const hash = 'a'.repeat(64);
    const base = { publisher: 'did:key:zOrig', dwapp_id: 'b'.repeat(64), version_id: 'c'.repeat(64) };
    const storedVersion = {
      id: 'app-v', name: 'Forked notes',
      dweb: {
        uri: `peerd://did:key:zFork/${hash}`, dwapp_id: 'dw-fork', publisher: 'did:key:zFork',
        version_id: hash, based_on: base, changes: 'Dark palette',
      },
    };
    const [projected] = libraryPeerApps([storedVersion], new Map());
    expect(projected?.basedOn).toEqual({ publisher: base.publisher, dwappId: base.dwapp_id, versionId: base.version_id });
    expect(projected?.changes).toBe('Dark palette');
    expect(projected?.originUnknown).toBeFalsy();

    // Legacy or share-link record with no stored based_on and a mismatched publisher in heard cache must NOT reuse the card.
    const unknownOrigin = {
      id: 'app-u', name: 'Link app',
      dweb: {
        uri: `peerd://did:key:zReal/${hash}`, dwapp_id: 'dw-u', publisher: 'did:key:zReal', version_id: hash,
      },
    };
    const mismatchedHeard = new Map<string, DwebApp>([['dw-u', {
      dwapp_id: 'dw-u', publisher: 'did:key:zOther', version_id: hash,
      basedOn: null, changes: 'Spoofed', description: 'Wrong maker',
    }]]);
    const [uProj] = libraryPeerApps([unknownOrigin], mismatchedHeard);
    expect(uProj?.originUnknown).toBe(true);
    expect(uProj?.changes).toBeUndefined();
    expect(uProj?.description).toBeUndefined();

    // Exact (dwapp_id, publisher, version_id) match reuses heard origin and change note.
    const exactHeard = new Map<string, DwebApp>([['dw-u', {
      dwapp_id: 'dw-u', publisher: 'did:key:zReal', version_id: hash,
      basedOn: { publisher: base.publisher, dwappId: base.dwapp_id, versionId: null },
      changes: 'Exact match note', description: 'Exact desc',
    }]]);
    const [exactProj] = libraryPeerApps([unknownOrigin], exactHeard);
    expect(exactProj?.originUnknown).toBeFalsy();
    expect(exactProj?.basedOn).toEqual({ publisher: base.publisher, dwappId: base.dwapp_id, versionId: null });
    expect(exactProj?.changes).toBe('Exact match note');
  });

  test('B11: networkState distinguishes sustained rendezvous outage with zero links from initial connect and direct links', () => {
    expect(networkState(ready('active'), { ok: true, running: true, linkedCount: 0, rendezvous: 'down' }))
      .toEqual({ kind: 'offline', linked: 0 });
    expect(networkState(ready('active'), { ok: true, running: true, linkedCount: 1, rendezvous: 'down' }))
      .toEqual({ kind: 'connected', linked: 1 });
    expect(networkState(ready('active'), { ok: true, running: true, linkedCount: 0, rendezvous: 'connecting' }))
      .toEqual({ kind: 'looking', linked: 0 });
    expect(networkState(ready('active'), { ok: true, running: true, linkedCount: 0, rendezvous: 'up' }))
      .toEqual({ kind: 'looking', linked: 0 });
  });
});
