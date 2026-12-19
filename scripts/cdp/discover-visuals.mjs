import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { evalIn, waitFor, openExtPage } from './e2e-harness.mjs';
// Render-only proof for Discover and Contacts screens.

export const discoverSurface = () => {
  if (process.env.PEERD_VISUAL_BASE_RENDER !== '1') {
    return {
      base: false, versions: true, flow: true, phase2: true, says: true, blocks: true, mine: true, changed: true, plain: true, lines: true,
      polish: true, coop: true, tree: null,
    };
  }
  const tree = process.argv.find(arg => arg.startsWith('--extension='))?.slice('--extension='.length);
  if (!tree) throw new Error('base visual render requires an explicit extension tree');
  const pages = join(tree, 'home/discover-pages.js');
  const flow = existsSync(pages);
  const source = flow ? readFileSync(pages, 'utf8') : '';
  const fixtureSources = JSON.parse(readFileSync(join(tree, 'tests/visual-base-fixtures.json'), 'utf8'));
  /** @param {string} name @param {string} frame */
  const fixtureHas = (name, frame) => (fixtureSources[name] ?? '').includes(`'${frame}'`);
  return {
    base: true, versions: source.includes('export const versionTable'), flow, phase2: source.includes('export const shareDialog'), says: source.includes('export const saysItSection'),
    blocks: source.includes('export const blockDialog'), mine: source.includes('You made this app.'),
    changed: source.includes('It changed on this device after you installed it.'), plain: source.includes('This is you.'),
    lines: fixtureHas('explore.js', 'share-copied') && fixtureHas('contacts.js', 'unblock-failed'),
    polish: fixtureHas('explore.js', 'update-done'),
    coop: existsSync(join(tree, 'shared/coop.css')), tree,
  };
};

// Every read a Discover frame may send. Any other route is an effect.
const READS = ['apps/list', 'dweb/base/heard', 'dweb/base/check-sharing', 'bootstrap/ready', 'dweb/distributed/info', 'contacts/list', 'dweb/blocked-peers',
  'dweb/app-local-changes', 'dweb/base/install-status'];
const has = text => `document.body.textContent.includes(${JSON.stringify(text)})`;
const PHASE2 = discoverSurface().phase2;
const VERSIONS = discoverSurface().versions;
const ADD_LABEL = VERSIONS ? 'Add to Library' : 'Install and share';
const COOP = discoverSurface().coop;
const byTree = (now, before) => has(PHASE2 ? now : before);
const SHARE_DIALOG = COOP ? 'dialog.disc-share-dialog[open]' : '.disc-share[role="dialog"]';
export const PRODUCT = COOP ? 'Peerd' : 'peerd';
const SHARED_CARD = discoverSurface().base ? '.disc-card:not([data-key="commons"])' : '.disc-card';
const cards = n => `document.querySelectorAll('${SHARED_CARD}').length === ${n}`;
const focused = selector => `!!document.activeElement?.matches(${JSON.stringify(selector)})`;
const panelButtons = labels => `JSON.stringify([...document.querySelectorAll('.disc-panel button')]
  .map(button => button.textContent.trim())) === ${JSON.stringify(JSON.stringify(labels))}`;
const clickSync = (page, selector, label = null) => evalIn(page, `(async () => {
  const target = [...document.querySelectorAll(${JSON.stringify(selector)})]
    .find(node => ${JSON.stringify(label)} === null || node.textContent.trim() === ${JSON.stringify(label)});
  if (!(target instanceof HTMLElement)) throw new Error('missing ' + ${JSON.stringify(`${selector} ${label ?? ''}`)});
  target.click();
  (await import('/vendor/mithril/mithril.js')).default.redraw.sync();
})()`, true);
const COPY_AGAIN = `(async () => {
  const copy = document.querySelector('[data-share-copy]');
  copy.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  (await import('/vendor/mithril/mithril.js')).default.redraw.sync();
  copy.focus();
})()`;

const KEPT_READY = {
  home: [has('See apps other people share'), has('Add and open Commons')],
  empty: [byTree('Looking for people who share apps…', 'Apps show up as peers share them'), has('No peer Apps discovered yet')],
};

/** The app page of a saved contact's app, with Technical details open. */
const detailsOpen = async (page, rec) => {
  await clickSync(page, '.disc-tile-open', 'Field notes');
  if (!await waitFor(() => evalIn(page, focused('.disc-back')), { budgetMs: 4000, pollMs: 50 })) throw new Error('App page did not open');
  await clickSync(page, '.disc-tech-toggle');
  rec.check('Technical details offers the full maker key and the share link to copy', !!await waitFor(() => evalIn(page, `(() => {
    const facts = document.querySelector('.disc-facts');
    const copies = [...(facts?.querySelectorAll('button') ?? [])].filter(button => button.textContent === 'Copy');
    return document.querySelector('.disc-tech-toggle')?.getAttribute('aria-expanded') === 'true' && !!facts && !facts.hidden
      && copies.length === 2 && copies.every(button => !button.disabled) && facts.textContent.includes('dwapp://content/');
  })()`), { budgetMs: 4000, pollMs: 50 }));
};

const keptState = (mode, narrow) => ({
  name: `discovery-${mode}${narrow ? '-narrow' : ''}`, kind: 'visual', phase: 'post-unlock', responder: null,
  async run(ctx, rec) {
    const surface = discoverSurface();
    if (surface.base && !existsSync(join(surface.tree, 'tests/fixtures/explore.html'))) {
      rec.observe('merge-base surface', { present: false, reason: 'these discovery release scenarios were introduced on this branch' });
      return;
    }
    const fixture = mode === 'home'
      ? 'tests/fixtures/discover-home.html'
      : `tests/fixtures/explore.html${mode === 'empty' ? '?empty=1' : ''}`;
    const page = await openExtPage(ctx, fixture);
    try {
      await page.send('Emulation.setDeviceMetricsOverride', { width: narrow ? 320 : 960, height: narrow ? 1450 : mode === 'publisher' ? 1000 : 900, deviceScaleFactor: 1, mobile: false });
      const ready = await waitFor(() => evalIn(page, (KEPT_READY[mode] ?? [cards(3), cards(3)])[surface.flow ? 0 : 1]), { budgetMs: 8000, pollMs: 80 });
      if (!ready) throw new Error(`Discovery ${mode} did not render`);
      if (mode === 'no-results') await evalIn(page, `(()=>{const input=document.querySelector('input.disc-search');input.value='no-such-app';input.dispatchEvent(new Event('input',{bubbles:true}));})()`);
      if (mode === 'publisher' && surface.flow) await detailsOpen(page, rec);
      if (mode === 'publisher' && !surface.flow) {
        await evalIn(page, `document.querySelector('details.disc-publisher').open=true`);
        rec.check('coherent fixture cards expose copyable immutable addresses', await evalIn(page, `(()=>{const buttons=[...document.querySelectorAll('button')].filter(button=>button.textContent==='Copy immutable address');return buttons.length===3&&buttons.every(button=>!button.disabled);})()`));
      }
      if (mode === 'no-results') {
        const filtered = await waitFor(() => evalIn(page, `${has(surface.flow ? 'No matching apps' : 'No matching Apps')} && ${cards(0)}`), { budgetMs: 4000, pollMs: 50 });
        if (!filtered) throw new Error('No-results state did not settle');
      }
      rec.check('discovery surface fits narrow and wide viewport', await evalIn(page, `document.documentElement.scrollWidth <= innerWidth`));
      if (mode === 'home' && surface.flow) rec.check('network-off Discover sends no message', await evalIn(page, `window.__exploreFixtureCalls.length === 0`));
      if (mode === 'home' && !surface.base) rec.check('Discover offers the network and shared links only', await evalIn(page,
        `document.querySelectorAll('.disc-start-row').length === 2 && ${has('Open an app a friend sent you')}
          && !/Made by Peerd|Tables and charts|Desaturator|Chat rooms/i.test(document.body.textContent)`));
      await rec.visualPage(`discovery-${mode}${narrow ? '-narrow' : ''}`, page);
    } finally { try { page.close(); } catch {} }
  },
});

const FLOW_FRAMES = [
  ['versions', 'versions', `!!document.querySelector('.disc-list .disc-child') && ${has('5 in Ana’s version')}`, [], { versions: true }],
  ['nobody', 'nobody', `${has('No one is sharing this version now.')} && ${has('Try to add it')} && ${has('This one')}`, [], { versions: true }],
  ['share-link', 'share-off', `${byTree('Turn on the peer network first.', 'Join the peer network first.')}
    && document.querySelector('.disc-start-form input')?.value.startsWith('dwapp://')
    && document.querySelector('.disc-start-form button')?.disabled === true`, []],
  ['connected-empty', 'empty', byTree('No shared apps yet', 'No apps shared yet'), []],
  ['tiles', 'tiles', `${cards(3)} && ${byTree('new version ready', 'Update ready')}
    && ${byTree('This browser cannot run it', 'Can’t run in this browser')}`, []],
  ['offline', 'offline', `${has('Peer network is offline')} && ${cards(1)}`, []],
  ['offline-empty', 'offline-empty', `${has('Peer network is offline')}
    && ${byTree('You can still open the apps in your Library.', 'Apps you install from peers show up here.')}`, []],
  ['offline-reading', 'offline-reading', `${has('Peer network is offline')} && ${has('Checking your Library…')}
    && !${has('You can still open the apps')} && !${has('Apps you install from peers')}`, []],
  ['offline-failed', 'offline-failed', `${has('Peer network is offline')} && ${byTree(`${PRODUCT} could not read your Library.`, 'Could not read your Library.')}
    && !${has('You can still open the apps')} && !${has('Apps you install from peers')}`, []],
  ['installing', 'installing', has('You can leave this page.'), ['dweb/base/install']],
  ['installed', 'installed', `${focused('.disc-panel .disc-installed')} && ${byTree('is now in your Library.', 'In your Library.')}`,
    ['dweb/base/install'], { narrow: true, newCheck: COOP ? ['the line says the app was added, and the page has no step list',
      `!document.querySelector('.disc-steps') && document.querySelector('.disc-panel .disc-installed strong')?.textContent === 'Added.'`]
      : ['each done step says it is done in words, not only with its check', `(() => {
      const done = [...document.querySelectorAll('.disc-step.is-done')];
      return done.length === 2 && done.every(step => step.textContent.startsWith('Done: '))
        && document.querySelector('.disc-steps')?.getAttribute('aria-label') === '${VERSIONS ? 'Add steps' : 'Install steps'}';
    })()`] }],
  ['open-unknown', 'open-unknown', `[...document.querySelectorAll('.disc-panel [role="status"]')]
    .some(line => line.textContent === ${JSON.stringify(PHASE2 ? `${PRODUCT} is not sure the app opened. Check your tabs.`
    : 'peerd could not confirm whether the app opened. Check your tabs.')} && !line.classList.contains('error'))`,
  ['dweb/base/install', 'apps/open']],
  ['install-failed', 'failed', byTree(`${PRODUCT} could not install Field notes.`, 'peerd could not install this app. Try again.'), ['dweb/base/install']],
  ['install-unknown', 'unknown', byTree(`${PRODUCT} is not sure the install finished.`, 'peerd could not confirm whether the install finished.'),
    ['dweb/base/install']],
  ['update-conflict', 'conflict', byTree('Changed on this device', 'Locally modified'), ['dweb/base/update-app']],
  ['update-failed', 'update-failed', `${byTree(`${PRODUCT} could not update Field notes.`, 'peerd could not update this app. Try again.')}
    && ${panelButtons(['Try again', 'Open'])}`, ['dweb/base/update-app'], { narrow: true }],
  ['update-unknown', 'update-unknown', PHASE2 ? `${has(`${PRODUCT} is not sure the update finished.`)} && ${panelButtons(['Check again', 'Open'])}`
    : `${has('peerd could not confirm whether the update finished.')} && ${panelButtons(['Refresh', 'Open'])}`, ['dweb/base/update-app']],
  ['update-ready', 'update', `${focused('.disc-back')} && ${has('Update ready')}`, []],
  ['update-cant-run', 'update-cant-run', `${focused('.disc-back')}
    && ${byTree('This browser cannot run the new version.', 'This update can’t run in this browser.')}`, []],
  ['cant-run', 'cant-run', `${focused('.disc-back')} && ${byTree('This browser cannot run this app.', 'This app can’t run in this browser.')}`, []],
  ['maker', 'maker', `${focused('.disc-back')}
    && ${byTree('Someone you know. You saved this name on this device.', 'Saved as a contact on this device')}`, []],
  ['maker-empty', 'maker-empty', `${focused('.disc-back')} && ${byTree('This maker’s apps show up here when the people you are connected to share them.',
    'Apps from this maker appear here when your peers share them.')}`, ['dweb/base/inspect-address']],
  ['share', 'share', `!!document.querySelector('${SHARE_DIALOG}') && ${focused('[data-share-copy]')}
    && document.querySelector('${SHARE_DIALOG} input')?.value.startsWith('dwapp://')`, [], { phase2: true, narrow: true }],
  ['your-apps', 'yours', `document.querySelectorAll('.disc-yours-item').length === 6 && ${has('See all in Library')} && ${cards(3)}`, [],
    { phase2: true, narrow: true, narrowCheck: ['Your apps stays one line that scrolls sideways on a narrow column', `(() => {
      const list = document.querySelector('.disc-yours-list');
      const tops = new Set([...document.querySelectorAll('.disc-yours-item')].map(item => Math.round(item.getBoundingClientRect().top)));
      return !!list && tops.size === 1 && list.scrollWidth > list.clientWidth;
    })()`] }],
  ['says-unknown', 'says-unknown', `${focused('.disc-back')} && ${has(`Not known yet. ${PRODUCT} reads this from the app itself when it checks it.`)}`,
    [], { says: true }],
  ['says-checked', 'says-checked', `${focused('.disc-back')} && document.querySelectorAll('.disc-says li').length === 3
    && document.querySelector('.disc-says li:last-child')?.classList.contains('is-strong') && ${has(`checked when ${PRODUCT} looked at it.`)}`,
  ['dweb/base/inspect-address'], { says: true, narrow: true }],
  ['says-nothing', 'says-nothing', `${focused('.disc-back')} && ${has(`It does not use the peer network and has no instructions for ${PRODUCT}.`)}
    && ${has(`From the app’s own files, checked when ${PRODUCT} installed it.`)}`, [], { says: true }],
  ['says-changed', 'says-changed', `${focused('.disc-back')} && ${has('It changed on this device after you installed it.')}
    && ${has('Changed on this device')} && !document.querySelector('.disc-says')`, [], { changed: true,
    newCheck: ['the panel says peers get the version Peerd checked, not the changes', has('They do not get your changes.')] }],
  ['mine', 'mine', `${focused('.disc-back')} && ${has('You made this app.')} && !${has(`${PRODUCT} checked`)}`, [], { mine: true, narrow: true,
    newCheck: ['the panel of an app the user made has no install steps', `!document.querySelector('.disc-steps')
      && !!document.querySelector('.disc-panel .disc-installed')`] }],
  ['maker-menu', 'maker-menu', `${focused('.disc-menu [role="menuitem"]')}
    && document.querySelectorAll('.disc-menu [role="menuitem"]').length === 2`, [], { blocks: true }],
  ['block-confirm', 'block-confirm', `!!document.querySelector('${COOP ? 'dialog.disc-block-dialog[open]' : '.disc-block[role="dialog"]'}')
    && ${focused('[data-block-cancel]')}`,
    [], { blocks: true, narrow: true }],
  ['blocked', 'blocked', `${focused('.disc-blocked')} && ${has('Ana is blocked. You can undo this in Contacts.')}`,
    ['dweb/peer-block'], { blocks: true }],
  ['block-unknown', 'block-unknown', `${focused('[data-block-check]')}
    && ${has(`${PRODUCT} is not sure Ana is blocked. Check again before you try again.`)}`, ['dweb/peer-block'], { blocks: true }],
  ['maker-rename', 'maker-rename', `${focused('.disc-rename input')} && document.querySelector('.disc-rename input')?.value === 'Ana'`,
    [], { blocks: true, narrow: true }],
  ['offline-fresh', 'offline-fresh', `${has('Peer network is offline')} && ${cards(1)} && !document.querySelector('${SHARED_CARD} .disc-tile-desc')`,
    [], { plain: true, narrow: true }],
  ['update-cleanup', 'update-cleanup', `!!document.querySelector('.disc-panel .disc-installed')
    && ${has(`${PRODUCT} still shares the old version. Sharing stops the next time you update or remove this app.`)}`,
  ['dweb/base/update-app'], { plain: true, narrow: true }],
  ['updating', 'updating', `${has('You can leave this page. The update keeps going.')}
    && document.querySelector('.disc-step.is-working .disc-step-title')?.textContent === 'Update'
    && document.querySelector('.disc-steps')?.getAttribute('aria-label') === 'Update steps'`,
  ['dweb/base/update-app'], { plain: true, narrow: true }],
  ['refresh-failed', 'refresh-failed', COOP ? has(`${PRODUCT} could not refresh your Library. This list may be out of date. Try again in a moment.`)
    : `${has('peerd could not refresh your Library. Surprise me stays off until peerd can read it.')}
    && [...document.querySelectorAll('button')].some(button => button.textContent === 'Surprise me' && button.disabled)`,
  [], { plain: true, narrow: true }],
  ['offline-refresh-failed', 'offline-refresh-failed', `${has('Peer network is offline')}
    && ${has(`${PRODUCT} could not refresh your Library. This list may be out of date. ${PRODUCT} tries again by itself.`)}`, [], { plain: true, narrow: true }],
  ['library-failed', 'library-failed', `${focused('.disc-back')}
    && ${has(`${PRODUCT} could not read your Library. Install stays off until ${PRODUCT} can read it. Try again in a moment.`)}
    && [...document.querySelectorAll('.disc-panel button')].some(button => button.textContent === '${ADD_LABEL}' && button.disabled)`,
  [], { plain: true, narrow: true }],
  ['pill-updates', 'pill-updates', `${has('No updates right now')} && ${cards(0)}`, [], { plain: true, narrow: true }],
  ['pill-contacts', 'pill-contacts', `${has('No apps from people you know yet')} && ${cards(0)}
    && ${has('Then open the menu on their page and choose Add a name.')}`, [], { plain: true, narrow: true }],
  ['mine-maker', 'mine-maker', `${focused('.disc-back')} && ${has('This is you.')}
    && document.querySelector('.disc-person-head h2')?.textContent === 'You' && !document.querySelector('.disc-person-head h2 .type-code')
    && ${has('Apps you made')} && !${has('Apps from')}`, [], { plain: true, narrow: true }],
  ['mine-link', 'mine-link', `${focused('.disc-back')} && ${has(VERSIONS ? 'By you' : 'Made by you')} && ${has('You made this app.')}
    && !document.querySelector('.disc-steps')`,
    ['dweb/base/inspect-address'], { plain: true, narrow: true }],
  ['mine-tile', 'mine-tile', `${cards(4)} && [...document.querySelectorAll('.disc-tile-meta')]
    .some(meta => meta.textContent.startsWith('Made by you'))`, [], { plain: true, narrow: true }],
  ['rename-failed', 'rename-failed', `${focused('.disc-rename button[type="submit"]')} && ${has(`${PRODUCT} could not save the name. Try again.`)}`,
    ['contacts/set'], { lines: true, narrow: true }],
  ['rename-unknown', 'rename-unknown', `${focused('[data-maker-menu]')}
    && ${has(`${PRODUCT} is not sure the name was saved. Check Contacts before you try again.`)}`, ['contacts/set'], { lines: true, narrow: true }],
  ['block-failed', 'block-failed', `${focused('[data-block-confirm]')} && ${has(`${PRODUCT} could not block Ana. Try again.`)}`,
    ['dweb/peer-block'], { lines: true, narrow: true }],
  ['yours-open-failed', 'yours-open-failed', `[...document.querySelectorAll('.disc-yours-item [role="alert"]')]
    .some(line => line.textContent === '${PRODUCT} could not open this app. Try again.') && (() => {
      const item = document.querySelector('.disc-yours-item [role="alert"]')?.closest('.disc-yours-item');
      const open = item?.querySelector('.disc-yours-open');
      return !!item && !!open && item.getBoundingClientRect().right - open.getBoundingClientRect().right <= 16;
    })()`, ['apps/open'], { lines: true, narrow: true }],
  ['yours-open-unknown', 'yours-open-unknown', `[...document.querySelectorAll('.disc-yours-item [role="status"]')]
    .some(line => line.textContent === '${PRODUCT} is not sure the app opened. Check your tabs.' && !line.classList.contains('error'))`,
  ['apps/open'], { lines: true, narrow: true }],
  ['share-copied', 'share-copied', `${focused('[data-share-copy]')} && document.querySelector('.disc-share-status')?.textContent === 'Link copied.'`,
    [], { lines: true, again: COPY_AGAIN }],
  ['share-copy-failed', 'share-copy-failed', `${focused('[data-share-copy]')} && document.querySelector('.disc-share-status')?.textContent
    === '${PRODUCT} could not copy the link. Select it and copy it yourself.'`, [], { lines: true, narrow: true }],
  ['install-blocked', 'install-blocked', `${has(`${PRODUCT} could not install Field notes.`)}
    && ${has('You blocked the maker of this app. To install it, unblock them in Contacts.')}
    && !document.querySelector('.disc-panel button')`, ['dweb/base/install'], { lines: true, narrow: true }],
  ['link-blocked', 'link-blocked', has('You blocked the maker of this app. To look at it, unblock them in Contacts.'),
    ['dweb/base/inspect-address'], { lines: true, narrow: true }],
  ['no-description', 'no-description', `${cards(3)}
    && document.querySelector('.disc-tile-desc.is-missing')?.textContent === 'No description from the maker.'`, [], { lines: true }],
  ['mine-offline', 'mine-offline', `${focused('.disc-back')} && ${has(VERSIONS ? 'By you' : 'Made by you')} && ${has('You made this app.')}
    && !${has(`${PRODUCT} checked`)} && !document.querySelector('.disc-steps')`, [], { polish: true }],
  ['mine-not-installed', 'mine-not-installed', `${focused('.disc-back')} && ${has('You made this app. It is not in your Library now.')}
    && ${panelButtons([ADD_LABEL])}`, [], { polish: true, narrow: true }],
  ['mine-share', 'mine-share', `${focused('[data-share-copy]')}
    && ${has('If you update the app later, your friend still gets the version you shared.')}`, [], { polish: true }],
  ['update-done', 'update-done', `${focused('.disc-panel .disc-installed')} && ${has('Field notes in your Library is now the new version.')}
    && [...document.querySelectorAll('.disc-step-title')].map(title => title.textContent).join() === 'Look at it,Update,Open'
    && ${has(`When you updated it, ${PRODUCT} checked that it was exactly the app`)}`, ['dweb/base/update-app'], { polish: true, narrow: true }],
  ['link-changed', 'link-changed', `${focused('.disc-back')} && ${has('Changed on this device')}
    && ${has('It changed on this device after you installed it.')} && !document.querySelector('.disc-says')
    && ${has('They do not get your changes.')}`, ['dweb/base/inspect-address'], { polish: true, narrow: true }],
];

const frameState = ([mode, frame, ready, effects, {
  versions = false, phase2 = false, says = false, blocks = false, mine = false, changed = false, plain = false, lines = false, polish = false,
  narrowCheck = null, newCheck = null, again = null,
} = {}], narrow = false) => ({
  name: `discovery-${mode}${narrow ? '-narrow' : ''}`, kind: 'visual', phase: 'post-unlock', responder: null,
  async run(ctx, rec) {
    const surface = discoverSurface();
    const reason = (versions && !surface.versions) || (changed && !surface.changed) ? 'this Discover screen was introduced on this branch'
      : !surface.flow || (phase2 && !surface.phase2) || (says && !surface.says) || (blocks && !surface.blocks) || (mine && !surface.mine)
        ? 'the merge-base tree does not draw this screen'
        : (plain && !surface.plain) || (lines && !surface.lines) || (polish && !surface.polish)
          ? 'the merge-base fixture cannot reach this screen' : null;
    if (reason) {
      rec.observe('merge-base surface', { present: false, reason });
      return;
    }
    const page = await openExtPage(ctx, `tests/fixtures/explore.html?state=${frame}`);
    try {
      await page.send('Emulation.setDeviceMetricsOverride', { width: narrow ? 320 : 960, height: narrow ? 1450 : 900, deviceScaleFactor: 1, mobile: false });
      if (!await waitFor(() => evalIn(page, ready), { budgetMs: 8000, pollMs: 80 })) throw new Error(`Discovery ${mode} did not render`);
      rec.check('discovery surface fits narrow and wide viewport', await evalIn(page, `document.documentElement.scrollWidth <= innerWidth`));
      if (narrow && narrowCheck) rec.check(narrowCheck[0], await evalIn(page, narrowCheck[1]));
      if (newCheck && surface.polish) rec.check(newCheck[0], await evalIn(page, newCheck[1]));
      rec.check('frame sends only reads and the effect it draws', await evalIn(page, `JSON.stringify(window.__exploreFixtureCalls
        .filter(type => !${JSON.stringify(READS)}.includes(type))) === ${JSON.stringify(JSON.stringify(effects))}`));
      await rec.visualPage(`discovery-${mode}${narrow ? '-narrow' : ''}`, page, again ? { beforeShot: async () => {
        await evalIn(page, again, true);
        if (!await evalIn(page, ready)) throw new Error(`Discovery ${mode} did not render again`);
      } } : {});
    } finally { try { page.close(); } catch {} }
  },
});

const CONTACT_READS = ['contacts/list', 'dweb/distributed/info', 'dweb/blocked-peers'];
const CONTACT_FRAMES = [
  ['blocked', 'blocked', `document.querySelectorAll('.contacts-blocked-row').length === 2 && ${has('Blocked makers')}`, [], { narrow: true }],
  ['unblocked', 'unblocked', `${focused('.contacts-unblocked')} && document.querySelectorAll('.contacts-blocked-row').length === 1`,
    ['dweb/peer-unblock']],
  ['unnamed', 'unnamed', `document.querySelectorAll('.contact-row').length === 3 && ${has('No apps installed from them yet.')}
    && [...document.querySelectorAll('.contact-row-actions button')].some(button => button.textContent === 'Add a name')
    && [...document.querySelectorAll('.contact-row .peerd-disc-pub')].some(line => line.textContent === '1 app')
    && !!document.querySelector('.contact-detail details.contact-tech:not([open])')`, [], { narrow: true, plain: true,
    narrowCheck: ['the key of each person with no name shows in full', `[...document.querySelectorAll('.contact-row .peerd-disc-name')]
      .every(name => name.scrollWidth <= name.clientWidth)`] }],
  ['empty', 'empty', has('Nobody here yet.'), [], { narrow: true, plain: true }],
  ['unblock-failed', 'unblock-failed', `${focused('[data-unblock]')} && ${has(`${PRODUCT} could not unblock Ana. Try again.`)}`,
    ['dweb/peer-unblock'], { narrow: true, lines: true }],
  ['unblock-unknown', 'unblock-unknown', `${focused('[data-unblock]')}
    && ${has(`${PRODUCT} is not sure Ana is unblocked. Check again before you try again.`)}
    && document.querySelectorAll('.contacts-blocked-meta').length === 1`, ['dweb/peer-unblock'], { narrow: true, lines: true }],
  ['load-failed', 'load-failed', `${has(`${PRODUCT} could not load your blocked makers. Try again.`)}
    && !!document.querySelector('.contacts-blocked-retry')`, [], { narrow: true, lines: true }],
  ['unblocked-last', 'unblocked-last', `${focused('.contacts-unblocked')} && ${has('Nobody is blocked now.')}
    && !${has('Their apps are hidden')}`, ['dweb/peer-unblock'], { lines: true }],
];
const contactsState = ([mode, frame, ready, effects, { plain = false, lines = false, narrowCheck = null } = {}], narrow = false) => ({
  name: `contacts-${mode}${narrow ? '-narrow' : ''}`, kind: 'visual', phase: 'post-unlock', responder: null,
  async run(ctx, rec) {
    const surface = discoverSurface();
    if (surface.base && !existsSync(join(surface.tree, 'tests/fixtures/contacts.html'))) {
      rec.observe('merge-base surface', { present: false, reason: 'the merge-base tree has no contacts fixture' });
      return;
    }
    if ((plain && !surface.plain) || (lines && !surface.lines)) {
      rec.observe('merge-base surface', { present: false, reason: 'the merge-base fixture cannot reach this screen' });
      return;
    }
    const page = await openExtPage(ctx, `tests/fixtures/contacts.html?state=${frame}`);
    try {
      await page.send('Emulation.setDeviceMetricsOverride', { width: narrow ? 320 : 960, height: narrow ? 1100 : 760, deviceScaleFactor: 1, mobile: false });
      if (!await waitFor(() => evalIn(page, ready), { budgetMs: 8000, pollMs: 80 })) throw new Error(`Contacts ${mode} did not render`);
      rec.check('contacts fit narrow and wide viewport', await evalIn(page, `document.documentElement.scrollWidth <= innerWidth`));
      if (narrow && narrowCheck) rec.check(narrowCheck[0], await evalIn(page, narrowCheck[1]));
      rec.check('frame sends only reads and the effect it draws', await evalIn(page, `JSON.stringify(window.__contactsFixtureCalls
        .filter(type => !${JSON.stringify(CONTACT_READS)}.includes(type))) === ${JSON.stringify(JSON.stringify(effects))}`));
      await rec.visualPage(`contacts-${mode}${narrow ? '-narrow' : ''}`, page);
    } finally { try { page.close(); } catch {} }
  },
});

const installControlState = (mode, narrow) => ({
  name: `discovery-install-${mode}${narrow ? '-narrow' : ''}`, kind: 'visual', phase: 'post-unlock', responder: null,
  async run(ctx, rec) {
    const { base, tree } = discoverSurface();
    const file = base && join(tree, 'home/install-transfer.js');
    if (file && !existsSync(file)) return rec.observe('merge-base surface', { present: false, reason: 'Install controls introduced on this branch' });
    const progress = !base || readFileSync(file, 'utf8').includes('export const transferPanel');
    const page = await openExtPage(ctx, `tests/fixtures/explore.html?state=install-${mode}`);
    try {
      await page.send('Emulation.setDeviceMetricsOverride', { width: narrow ? 320 : 960, height: narrow ? 1450 : 900, deviceScaleFactor: 1, mobile: false });
      const text = mode === 'progress' ? (progress ? '25%' : 'Downloading and checking files: 2 of 8 pieces.')
        : mode === 'committing' ? 'Finishing installation. It is too late to cancel.' : 'Installation cancelled.';
      rec.check('install state renders', !!await waitFor(() => evalIn(page, has(text)), { budgetMs: 8000, pollMs: 50 }));
      if (progress && mode !== 'cancelled') rec.check('progress matches the install phase', await evalIn(page,
        `document.querySelector('.disc-transfer progress')?.value === ${mode === 'progress' ? 25 : 100}`));
      rec.check('install controls fit viewport', await evalIn(page, 'document.documentElement.scrollWidth <= innerWidth'));
      rec.check('only precommit retrieval offers Cancel', await evalIn(page,
        `[...document.querySelectorAll('.disc-transfer button')].some(b => b.textContent === 'Cancel' && !b.disabled) === ${mode === 'progress'}`));
      if (mode === 'cancelled') rec.check('known cancellation offers retry without another install', await evalIn(page,
        `[...document.querySelectorAll('button')].some(b => b.textContent === 'Try again' && !b.disabled) && window.__exploreFixtureCalls.filter(t => t === 'dweb/base/install').length === 1`));
      await rec.visualPage(`discovery-install-${mode}${narrow ? '-narrow' : ''}`, page);
    } finally { try { page.close(); } catch {} }
  },
});

export const DISCOVER_VISUAL_STATES = [
  ...['progress', 'committing', 'cancelled'].flatMap(mode => [installControlState(mode, false), installControlState(mode, true)]),
  ...[false, true].flatMap(narrow => ['home', 'empty', 'no-results', 'publisher'].map(mode => keptState(mode, narrow))),
  ...FLOW_FRAMES.flatMap(row => [frameState(row), ...row[4]?.narrow ? [frameState(row, true)] : []]),
  ...CONTACT_FRAMES.flatMap(row => [contactsState(row), ...row[4]?.narrow ? [contactsState(row, true)] : []]),
];
