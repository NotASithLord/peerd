import { expect, test } from 'bun:test';
import { APP_FILE_UPLOAD_ENABLED } from '../../extension/shared/channel-config.js';
import {
  availableView, browserMode, contentFocusStep, hashForRoute, homeView, manageIdFromRoute, networkChoicePage,
  pageRegionLabel, pageTitle, restoreView, routeFromHash,
} from '../../extension/home/home-model.js';

test('browser pages keep the five page views and send chat and tools to Start', () => {
  expect(browserMode('browser')).toBe(true);
  expect(browserMode(null)).toBe(false);
  expect(browserMode('Browser')).toBe(false);
  for (const id of ['start', 'library', 'discover', 'contacts', 'network']) {
    expect(homeView(id, true, true)).toBe(id);
    expect(availableView(id, true, [{ id }])).toBe(id);
  }
  for (const id of ['chat', 'chats', 'actors', 'eval', 'other', null]) {
    expect(restoreView(id, true, true)).toBe('start');
  }
  expect(availableView('actors', true, [{ id: 'actors' }])).toBe('start');
  expect(availableView('network', true, [{ id: 'library' }])).toBe('start');
  expect(homeView('discover', true, false)).toBeNull();
});

test('Start requires an explicit link in the rail layout', () => {
  expect(homeView('start', false, false)).toBe('start');
  expect(availableView('start', false, [{ id: 'chat' }])).toBe('start');
  expect(restoreView('start', false, true)).toBe('chat');
  expect(restoreView('network', false, false)).toBe('chat');
  expect(restoreView('library', false, false)).toBe('library');
  expect(availableView('chat', false, [{ id: 'actors' }])).toBe('actors');
});

test('the fragment is a view, or a view and a tail', () => {
  expect(routeFromHash('')).toEqual({ view: '', tail: '' });
  expect(routeFromHash(null)).toEqual({ view: '', tail: '' });
  expect(routeFromHash('#library')).toEqual({ view: 'library', tail: '' });
  expect(routeFromHash('discover')).toEqual({ view: 'discover', tail: '' });
  expect(routeFromHash('#discover/app/x')).toEqual({ view: 'discover', tail: 'app/x' });
  expect(routeFromHash('#library/manage/app-1')).toEqual({ view: 'library', tail: 'manage/app-1' });
  expect(routeFromHash('#discover/')).toEqual({ view: 'discover', tail: '' });
  // The view of a route with a tail is a valid Home view.
  expect(homeView(routeFromHash('#library/manage/x').view, true, true)).toBe('library');
  expect(homeView(routeFromHash('#discover/app/x').view, true, false)).toBeNull();
});

test('the written fragment starts with the view name', () => {
  expect(hashForRoute('start')).toBe('#start');
  expect(hashForRoute('discover', '')).toBe('#discover');
  expect(hashForRoute('discover', 'app/x')).toBe('#discover/app/x');
  for (const hash of ['#library', '#discover/app/x', '#library/manage/a%20b']) {
    const { view, tail } = routeFromHash(hash);
    expect(hashForRoute(view, tail)).toBe(hash);
  }
});

test('only a Library manage route names an app to manage', () => {
  expect(manageIdFromRoute('library', 'manage/app-1')).toBe('app-1');
  expect(manageIdFromRoute('library', 'manage/a%20b')).toBe('a b');
  expect(manageIdFromRoute('library', '')).toBeNull();
  expect(manageIdFromRoute('library', 'manage/')).toBeNull();
  expect(manageIdFromRoute('library', 'manage/a/b')).toBeNull();
  expect(manageIdFromRoute('library', 'manage/%E0%A4%A')).toBeNull();
  expect(manageIdFromRoute('discover', 'manage/app-1')).toBeNull();
});

test('browser tabs take the page name, and the rail layout takes the product name', () => {
  expect(pageTitle('start', true)).toBe('New tab');
  expect(pageTitle('discover', true)).toBe('Discover');
  expect(pageTitle('library', true)).toBe('Library');
  expect(pageTitle('contacts', true)).toBe('Contacts');
  expect(pageTitle('network', true)).toBe('Network');
  expect(pageTitle('discover', true, 'Tables and charts')).toBe('Tables and charts');
  expect(pageTitle('discover', true, null)).toBe('Discover');
  expect(pageTitle('other', true)).toBe('Peerd');
  for (const view of ['chat', 'actors', 'library', 'discover', 'start']) {
    expect(pageTitle(view, false)).toBe('Peerd');
    expect(pageTitle(view, false, 'Tables and charts')).toBe('Peerd');
  }
});

test('Discover is a browser view wherever the peer network ships, also when it is off', () => {
  // The rail items list Discover for every build that ships the network.
  expect(homeView('discover', true, true)).toBe('discover');
  expect(availableView('discover', true, [{ id: 'library' }, { id: 'discover' }])).toBe('discover');
  expect(homeView('discover', true, false)).toBeNull();
});

test('with the peer network off, only the Discover root shows the network choice page', () => {
  const off = { browser: true, view: 'discover', tail: '', dwebBuild: true, dwebEnabled: false };
  expect(networkChoicePage(off)).toBe(true);
  for (const tail of ['app/x', 'maker/did:key:z6', 'link']) {
    expect(networkChoicePage({ ...off, tail })).toBe(false);
  }
  expect(networkChoicePage({ ...off, dwebEnabled: true })).toBe(false);
  expect(networkChoicePage({ ...off, dwebBuild: false })).toBe(false);
  expect(networkChoicePage({ ...off, view: 'library' })).toBe(false);
  // The rail layout keeps its own Discover start view.
  expect(networkChoicePage({ ...off, browser: false })).toBe(false);
});

test('the page region has the page name in the browser shell only', () => {
  expect(pageRegionLabel('start', true)).toBe('New tab');
  expect(pageRegionLabel('discover', true)).toBe('Discover');
  expect(pageRegionLabel('library', true)).toBe('Library');
  expect(pageRegionLabel('library', false)).toBeUndefined();
  expect(pageRegionLabel('chat', true)).toBeUndefined();
  expect(pageRegionLabel('toString', true)).toBeUndefined();
});

test('after a page change focus goes to the heading, and waits for a page that still loads', () => {
  // The heading is on screen.
  expect(contentFocusStep({ placedByPage: false, hasTarget: true, loading: false })).toBe('focus');
  // A section that loads on demand shows no heading in the first frame.
  expect(contentFocusStep({ placedByPage: false, hasTarget: false, loading: true })).toBe('wait');
  // The New tab has no heading: the move ends and takes no later focus.
  expect(contentFocusStep({ placedByPage: false, hasTarget: false, loading: false })).toBe('stop');
  // The page put focus on its own control (an app page on its Back link).
  expect(contentFocusStep({ placedByPage: true, hasTarget: true, loading: false })).toBe('keep');
  expect(contentFocusStep({ placedByPage: true, hasTarget: false, loading: true })).toBe('keep');
});

test('locked Home hides chat title on first vault/state signal before full snapshot and names remove dialog Unlock to remove', async () => {
  const { readFileSync } = await import('node:fs');
  const { runInNewContext } = await import('node:vm');
  const { clearPrivateStateOnLock, INITIAL_STATE, reduceChat } = await import('../../extension/sidepanel/chat-reducer.js');
  const { createPageVaultTracker } = await import('../../extension/shared/ui-effects.js');

  const homeSrc = readFileSync(new URL('../../extension/home/home.js', import.meta.url), 'utf8');
  const portSrc = homeSrc.slice(
    homeSrc.indexOf('const pageVault = createPageVaultTracker();'),
    homeSrc.indexOf('const resetAfterDisconnect ='),
  );
  const contentSrc = homeSrc.slice(
    homeSrc.indexOf('const content = ('),
    homeSrc.indexOf('const HomeApp = {'),
  );
  const dialogSrc = homeSrc.slice(
    homeSrc.indexOf('vaultLocked && homeUnlockPromptScope ?'),
    homeSrc.indexOf('m(\'.vault-prompt-card\'', homeSrc.indexOf('vaultLocked && homeUnlockPromptScope ?')),
  );

  // Minimal vnode collector to inspect the rendered header and dialog aria-label.
  const mStub: any = (tag: any, attrsOrKids?: any, maybeKids?: any) => {
    const hasAttrs = attrsOrKids && typeof attrsOrKids === 'object' && !Array.isArray(attrsOrKids) && !attrsOrKids.__vnode;
    return {
      __vnode: true,
      tag,
      attrs: hasAttrs ? attrsOrKids : {},
      kids: hasAttrs ? maybeKids : attrsOrKids,
    };
  };
  mStub.redraw = () => {};

  const collectText = (node: any): string => {
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(collectText).join('');
    if (node.__vnode) return collectText(node.kids);
    return '';
  };
  const findByTag = (node: any, tag: string): any => {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
      for (const item of node) {
        const found = findByTag(item, tag);
        if (found) return found;
      }
      return null;
    }
    if (node.tag === tag) return node;
    return findByTag(node.kids, tag);
  };

  const unlockedState = {
    ...INITIAL_STATE,
    hydrated: true,
    vault: { initialized: true, locked: false, unlockedAt: 100, prfEnrolled: false, hasRecovery: true },
    session: {
      sessionId: 'sess-secret',
      title: 'Private chat title',
      messages: [{ id: 'm1', role: 'user', content: 'Private first message' }],
      cost: { totalUsd: 0.05 },
    },
    pendingConfirm: { id: 'confirm-1', tool: 'click' },
    notices: [{ id: 1, text: 'Private notice' }],
    streaming: true,
  };

  let presenceRefreshes = 0;
  const api = runInNewContext(
    `let currentState = unlockedState;
     let booted = true;
     let sawSetup = false;
     let activeView = 'chat';
     let sidePanelOpen = false;
     let chatListCollapsed = false;
     let homeUnlockPromptScope = 'remove';
     ${portSrc}
     ${contentSrc}
     ({
       handlePortMessage,
       renderChat: () => content(false, false, true),
       getState: () => currentState,
       getVaultSnapshot,
       getRemoveDialog: () => {
         const vaultLocked = true;
         return (${dialogSrc} m('.vault-prompt-card', [])) : null);
       },
     });`,
    {
      unlockedState,
      createPageVaultTracker,
      clearPrivateStateOnLock,
      reduceChat,
      m: mStub,
      DWEB_ENABLED: true,
      setupPending: () => false,
      applySidePanelOpen: () => {},
      refreshPresence: () => { presenceRefreshes += 1; },
      redrawForRuntimeMessage: () => {},
      ChatListPanel: 'ChatListPanel',
      ChatView: 'ChatView',
      VaultGate: 'VaultGate',
      ModalDialog: 'ModalDialog',
      sidePanelApi: () => null,
      peerNotifications: { list: () => [] },
      notifBanner: () => null,
      send: async () => ({ ok: true }),
      uiActions: {},
      settleSessionEffect: () => {},
      toggleChatList: () => {},
      popToSide: () => {},
      openHomeUnlockPrompt: () => {},
      navigateHome: () => {},
      setView: () => {},
      focusActiveContent: () => {},
      showTitle: () => {},
      loadApps: () => {},
      loadDiscover: () => {},
      loadOnboarding: () => {},
      loadEvalSection: () => {},
      reconcileState: () => {},
      reportActorCount: () => {},
      openActorSession: () => {},
      wordmark: () => null,
      networkChoicePage: () => false,
      ActorsSection: 'ActorsSection',
      StartSection: null,
      LibrarySection: null,
      DiscoverSection: null,
      ContactsSection: 'ContactsSection',
      NetworkSection: 'NetworkSection',
      OnboardingGate: null,
      EvalSection: null,
      evalLoadState: 'idle',
      appsFailed: false,
      discoverFailed: false,
      onboardingFailed: false,
      manageId: null,
      routeTail: '',
      inBrowser: false,
      discoverOpenKey: null,
      discoverHandoff: null,
      titleDetail: null,
      onRoute: () => {},
    },
  );

  // Before lock, the rendered header shows the private chat title.
  const beforeHeader = findByTag(api.renderChat(), 'span.home-chat-title');
  expect(collectText(beforeHeader)).toBe('Private chat title');

  // Early vault/state lock signal arrives BEFORE the full locked state snapshot.
  api.handlePortMessage({ type: 'vault/state', locked: true, initialized: true, lockCleanup: 'pending' });
  expect(api.getVaultSnapshot().locked).toBe(true);
  expect(presenceRefreshes).toBe(1);
  expect(api.getState().session.sessionId).toBeNull();
  expect(api.getState().session.title).toBeUndefined();
  expect(api.getState().session.messages).toEqual([]);
  expect(api.getState().pendingConfirm).toBeNull();
  expect(api.getState().notices).toEqual([]);
  expect(api.getState().streaming).toBe(false);

  const afterHeader = findByTag(api.renderChat(), 'span.home-chat-title');
  expect(collectText(afterHeader)).toBe('New chat');
  expect(collectText(api.renderChat())).not.toContain('Private chat title');

  // Remove dialog accessible name says "Unlock to remove".
  const dialog = api.getRemoveDialog();
  expect(dialog?.attrs?.['aria-label']).toBe('Unlock to remove');
});

test('B03: home.js renders only PeerNetworkStep on Discover with declined network, shows visible Finish setup on Start, and keeps Manage tail', async () => {
  const { readFileSync } = await import('node:fs');
  const { runInNewContext } = await import('node:vm');
  const { INITIAL_STATE } = await import('../../extension/sidepanel/chat-reducer.js');
  const {
    availableView, hashForRoute, homeView, manageIdFromRoute, networkChoicePage,
    pageRegionLabel, postSetupRoute, restoreView, routeFromHash, setupGateVisible,
  } = await import('../../extension/home/home-model.js');
  const { firstTabHintVisible, firstTabOfferVisible, setupPending } = await import('../../extension/home/first-tab.js');

  const homeSrc = readFileSync(new URL('../../extension/home/home.js', import.meta.url), 'utf8');
  const contentStart = homeSrc.indexOf('const openSetup = async () => {');
  const homeAppEnd = homeSrc.indexOf('// A deep-link to an ALREADY-open home tab');
  expect(contentStart).toBeGreaterThan(-1);
  expect(homeAppEnd).toBeGreaterThan(contentStart);
  const renderSrc = homeSrc.slice(contentStart, homeAppEnd);

  const mStub: any = (tag: any, attrsOrKids?: any, maybeKids?: any) => {
    const hasAttrs = attrsOrKids && typeof attrsOrKids === 'object' && !Array.isArray(attrsOrKids) && !attrsOrKids.__vnode;
    return {
      __vnode: true,
      tag,
      attrs: hasAttrs ? attrsOrKids : {},
      kids: hasAttrs ? maybeKids : attrsOrKids,
    };
  };
  mStub.redraw = () => {};

  const walk = (node: any, pred: (v: any) => boolean): any => {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
      for (const item of node) { const hit = walk(item, pred); if (hit) return hit; }
      return null;
    }
    if (node.__vnode && pred(node)) return node;
    return walk(node.kids, pred);
  };

  const makeHarness = ({ view, tail = '', explicit = true, state }: any) => {
    const opened: string[] = [];
    const pushed: string[] = [];
    const ctx: any = runInNewContext(
      `let currentState = initialState;
       let booted = true;
       let sawSetup = false;
       let offerAnswered = false;
       let hintSeen = true;
       let activeView = initialView;
       let routeTail = initialTail;
       let explicitRoute = initialExplicit;
       let manageId = manageIdFromRoute(activeView, routeTail);
       let titleDetail = null;
       let discoverOpenKey = null;
       let discoverHandoff = null;
       let homeUnlockPromptScope = null;
       let landingView = null;
       let sidePanelOpen = false, chatMounted = false;
       let chatListCollapsed = false;
       let evalLoadState = 'idle';
       let appsFailed = false;
       let discoverFailed = false;
       let onboardingFailed = false;
       let networkStepFailed = false;
       let homeTab = null;
       const syncHash = ({ push = false } = {}) => { if (push) pushed.push(hashForRoute(activeView, routeTail)); };
       const setView = (v, t = '', opts = {}) => {
         activeView = v; routeTail = t; explicitRoute = opts.explicit ?? true;
         manageId = manageIdFromRoute(v, t); syncHash(opts);
       };
       ${renderSrc}
       ({
         render: () => HomeApp.view(),
         setState: (next) => { currentState = next; },
         getRoute: () => ({ activeView, routeTail, explicitRoute, manageId }),
       });`,
      {
        initialState: state,
        initialView: view,
        initialTail: tail,
        initialExplicit: explicit,
        m: mStub,
        DWEB_ENABLED: true,
        APP_FILE_UPLOAD_ENABLED,
        inBrowser: true,
        availableView,
        hashForRoute,
        homeView,
        manageIdFromRoute,
        networkChoicePage,
        pageRegionLabel,
        postSetupRoute,
        restoreView,
        routeFromHash,
        setupGateVisible,
        setupPending,
        firstTabHintVisible,
        firstTabOfferVisible,
        navItems: () => [
          { id: 'library', label: 'Library' },
          { id: 'discover', label: 'Discover' },
        ],
        groupedNavItems: (items: any[]) => [{ id: 'main', label: 'Main', items }],
        statePort: { failed: false, retry: () => {} },
        gate: () => mStub('.options-gate', 'Loading'),
        StateRuntimeFailure: 'StateRuntimeFailure',
        OnboardingGate: 'OnboardingGate',
        PeerNetworkStep: 'PeerNetworkStep',
        StartSection: 'StartSection',
        LibrarySection: 'LibrarySection',
        DiscoverSection: 'DiscoverSection',
        ContactsSection: 'ContactsSection',
        NetworkSection: 'NetworkSection',
        ActorsSection: 'ActorsSection',
        EvalSection: null,
        ChatListPanel: 'ChatListPanel',
        ChatView: 'ChatView',
        VaultGate: 'VaultGate',
        FirstTabHint: 'FirstTabHint',
        FirstTabOffer: 'FirstTabOffer',
        NoticeBar: 'NoticeBar',
        ActorIsolationBanner: 'ActorIsolationBanner',
        ConfirmModal: 'ConfirmModal',
        NotificationsBell: 'NotificationsBell',
        ActorsNavCount: 'ActorsNavCount',
        sidePanelApi: () => null,
        peerNotifications: { list: () => [] },
        notifBanner: () => null,
        send: async () => ({ ok: true }),
        uiActions: {},
        settleUiEffect: () => {},
        settleSessionEffect: () => {},
        toggleChatList: () => {},
        popToSide: () => {},
        bringChatHome: () => {},
        openHomeUnlockPrompt: () => {},
        browser: {
          tabs: {
            query: async () => [],
            create: async ({ url }: { url: string }) => { opened.push(url); },
            update: async () => ({}),
          },
          windows: { update: async () => ({}) },
        },
        openOptions: () => {},
        navigateHome: () => {},
        focusActiveContent: () => {},
        showTitle: () => {},
        loadApps: () => {},
        loadDiscover: () => {},
        loadOnboarding: () => {},
        loadNetworkStep: () => {},
        loadEvalSection: () => {},
        reconcileState: () => {},
        reportActorCount: () => {},
        openActorSession: () => {},
        wordmark: () => null,
        icon: () => null,
        onRoute: () => {},
        dismissHint: () => {},
        answerOffer: () => {},
        pinThisTab: () => {},
        settleContentFocus: () => {},
        location: { origin: 'chrome-extension://test', pathname: '/home/home.html', search: '?shell=browser', hash: `#${view}${tail ? `/${tail}` : ''}` },
        history: { pushState: (_s: any, _t: any, url: string) => { pushed.push(url); } },
        pushed,
      },
    );
    return { ...ctx, opened, pushed };
  };

  const pendingDeclinedState = {
    ...INITIAL_STATE,
    hydrated: true,
    vault: { initialized: true, locked: false, unlockedAt: 10, prfEnrolled: false, hasRecovery: true },
    profile: { onboardingComplete: false, peerName: 'Peerd' },
    settings: { ...INITIAL_STATE.settings, dwebChoiceMade: true, dwebEnabled: false },
  };

  // 1) Discover with declined network while setup is still pending: must render ONLY PeerNetworkStep, NOT OnboardingGate.
  const disc = makeHarness({ view: 'discover', tail: '', explicit: true, state: pendingDeclinedState });
  const discTree = disc.render();
  expect(walk(discTree, (v) => v.tag === '.options-gate')).toBeNull();
  expect(walk(discTree, (v) => v.tag === 'OnboardingGate')).toBeNull();
  expect(walk(discTree, (v) => v.tag === 'PeerNetworkStep')).not.toBeNull();

  // 2) Start after vault creation: stays on Start AND exposes a visible Finish setup control that enters setup.
  const start = makeHarness({ view: 'start', tail: '', explicit: true, state: pendingDeclinedState });
  const startTree = start.render();
  expect(walk(startTree, (v) => v.tag === '.options-gate')).toBeNull();
  expect(walk(startTree, (v) => v.tag === 'StartSection')).not.toBeNull();
  const finishBtn = walk(startTree, (v) => v.attrs?.['data-home-action'] === 'finish-setup');
  expect(finishBtn).not.toBeNull();
  finishBtn.attrs.onclick();
  const afterClickTree = start.render();
  expect(walk(afterClickTree, (v) => v.tag === '.options-gate')).not.toBeNull();
  expect(walk(afterClickTree, (v) => v.tag === 'OnboardingGate')).not.toBeNull();

  // 3) #library/manage/app-42 keeps its Manage route while setup is pending and after setup finishes.
  const manage = makeHarness({ view: 'library', tail: 'manage/app-42', explicit: true, state: pendingDeclinedState });
  const manageBefore = manage.render();
  expect(walk(manageBefore, (v) => v.tag === '.options-gate')).toBeNull();
  const libBefore = walk(manageBefore, (v) => v.tag === 'LibrarySection');
  expect(libBefore?.attrs?.manageId).toBe('app-42');
  expect(libBefore?.attrs?.upload).toBe(APP_FILE_UPLOAD_ENABLED);
  const manageFinishBtn = walk(manageBefore, (v) => v.attrs?.['data-home-action'] === 'finish-setup');
  expect(manageFinishBtn).not.toBeNull();
  await manageFinishBtn.attrs.onclick();
  expect(manage.opened).toEqual(['chrome-extension://test/home/home.html?shell=browser#setup']);
  expect(manage.getRoute().manageId).toBe('app-42');
  manage.setState({
    ...pendingDeclinedState,
    profile: { onboardingComplete: true, peerName: 'Peerd' },
    settings: { ...pendingDeclinedState.settings, dwebEnabled: true },
  });
  const manageAfter = manage.render();
  expect(walk(manageAfter, (v) => v.tag === 'LibrarySection')?.attrs?.manageId).toBe('app-42');
  expect(walk(manageAfter, (v) => v.attrs?.['data-home-action'] === 'finish-setup')).toBeNull();
});

test('B22: Home tracks side panel visibility per window and passes windowId on Bring it here', async () => {
  const model: any = await import('../../extension/home/home-model.js');
  expect(typeof model.sidePanelOpenForWindow).toBe('function');

  // Panel open in window 1 does NOT hide Chats for Home in window 2.
  expect(model.sidePanelOpenForWindow({ sidePanelOpen: true, sidePanelWindowIds: [1] }, 2, { hasWindowLookup: true })).toBe(false);
  // Panel open in window 1 DOES apply to Home in window 1.
  expect(model.sidePanelOpenForWindow({ sidePanelOpen: true, sidePanelWindowIds: [1] }, 1, { hasWindowLookup: true })).toBe(true);
  // Before Home's own windowId resolves, another window's panel must not prematurely hide Chats.
  expect(model.sidePanelOpenForWindow({ sidePanelOpen: true, sidePanelWindowIds: [1] }, null, { hasWindowLookup: true })).toBe(false);
  // Without a tabs lookup API, falls back to the surface flag.
  expect(model.sidePanelOpenForWindow({ sidePanelOpen: true, sidePanelWindowIds: [1] }, null, { hasWindowLookup: false })).toBe(true);

  const homeSrc = await Bun.file('./extension/home/home.js').text();
  expect(homeSrc).toContain('sidePanelOpenForWindow');
  expect(homeSrc).not.toContain('applySidePanelOpen(!!msg.sidePanelOpen)');
  expect(homeSrc).toMatch(/closeLocalPanelMessage[\s\S]{0,260}windowId:\s*homeTab\.windowId/);
  expect(homeSrc).toMatch(/bringChatHome[\s\S]{0,120}closeLocalPanelMessage\(\)/);
});
