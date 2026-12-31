import { describe, expect, test } from 'bun:test';
import { createDwebBridgeLifecycle } from '../../extension/engine-tabs/app-tab/dweb-bridge-lifecycle.js';
import { makeAppActorChatHandler } from '../../extension/background/app-actor-chat.js';
import { makeUiRuntimeClient } from '../../extension/shared/ui-runtime-client.js';
import { runInNewContext } from 'node:vm';
import { mapError } from '../../extension/sidepanel/error-display.js';

describe('App tab required-actor and runtime lifecycle contracts', () => {
  const makeAppTabHarness = async (opts: {
    appId?: string;
    statusResponder?: () => Promise<any>;
    chatResponder?: (msg: any) => Promise<any>;
    recoverResponder?: (msg: any) => Promise<any>;
    forwardRecoverToChat?: boolean;
    metaResponder?: () => Promise<any>;
    flushSave?: () => Promise<any>;
    extraSend?: (msg: any) => Promise<any>;
  } = {}) => {
    const source = await Bun.file('./extension/engine-tabs/app-tab/app-tab.js').text();
    const openSrc = source.slice(
      source.indexOf('const setActorChatOpen ='),
      source.indexOf('const appendActorChatMessage ='),
    );
    const chatSrc = source.slice(
      source.indexOf('let vaultPromptMithril = null;'),
      source.indexOf('if (!appId) {'),
    ).replace(
      "import('/vendor/mithril/mithril.js'),", 'Promise.resolve({ default: fakeM }),',
    ).replace(
      "import('/sidepanel/components/vault-gate.js'),", 'Promise.resolve({ VaultGate: {} }),',
    );
    const listenerStart = source.indexOf('browser.runtime.onMessage.addListener(');
    const listenerEnd = source.indexOf('if (!isServiceWorkerSender(sender)', listenerStart);
    const listenerBody = source.slice(
      source.indexOf("if (isServiceWorkerSender(sender) && message?.type === 'vault/state')", listenerStart),
      listenerEnd,
    );
    const swCallBlock = source.slice(
      source.indexOf('swCall: async'),
      source.indexOf('storage: browser.storage.local'),
    );
    const renderModeStart = source.indexOf('const renderMode = async () => {');
    const renderModeCheck = source.slice(
      renderModeStart,
      source.indexOf('dwebBridgeLifecycle.allow();', renderModeStart),
    );
    const editModeStart = source.indexOf('const editMode = async () => {');
    const editModeHead = source.slice(
      editModeStart,
      source.indexOf('if (!appMeta) {', editModeStart),
    );
    const visibilityStart = source.indexOf("document.addEventListener('visibilitychange',");
    const visibilityEnd = source.indexOf('// ---------------------------------------------------------------------------\n// Boot + toggle', visibilityStart);
    const visibilityBlock = source.slice(visibilityStart, visibilityEnd);
    const toggleStart = source.indexOf("toggleBtn.addEventListener('click',");
    const toggleEnd = source.indexOf('// Arm the network floor,', toggleStart);
    const toggleBlock = source.slice(toggleStart, toggleEnd);

    const makeEmitter = () => {
      const listeners = new Map<string, Array<(e?: any) => any>>();
      return {
        addEventListener(type: string, fn: (e?: any) => any) {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
        dispatch(type: string, event: any = {}) {
          return (listeners.get(type) ?? []).map((fn) => fn(event));
        },
        click() {
          return (listeners.get('click') ?? []).map((fn) => fn({}));
        },
      };
    };

    class FakeHTMLElement {
      isConnected = true;
    }
    const body: any = Object.assign(new FakeHTMLElement(), {
      classList: { remove() {}, add() {} },
      focus() { doc.activeElement = body; },
    });
    const doc = Object.assign(makeEmitter(), {
      visibilityState: 'visible',
      activeElement: body as any,
      body,
      documentElement: new FakeHTMLElement(),
    });
    const dropFocusIfNeeded = (el: any) => {
      if (doc.activeElement === el) doc.activeElement = doc.body;
    };
    const makeFocusable = <T extends Record<string, any>>(
      extra: T,
      optsEl: { isHidden?: () => boolean; hasDisabled?: boolean; initialDisabled?: boolean } = {},
    ) => {
      let disabledVal = optsEl.initialDisabled ?? false;
      const el: any = Object.assign(new FakeHTMLElement(), makeEmitter(), extra);
      el.focus = () => {
        if ((optsEl.hasDisabled && disabledVal) || optsEl.isHidden?.()) return;
        doc.activeElement = el;
        doc.dispatch('focusin', { target: el });
      };
      el.blur = () => { dropFocusIfNeeded(el); };
      if (optsEl.hasDisabled) {
        Object.defineProperty(el, 'disabled', {
          get: () => disabledVal,
          set: (v: boolean) => {
            disabledVal = Boolean(v);
            if (disabledVal) dropFocusIfNeeded(el);
          },
          enumerable: true,
        });
      }
      return el;
    };
    const makeBox = (initialHidden: boolean, onHide: () => void = () => {}) => {
      let hiddenVal = initialHidden;
      const box: any = {};
      Object.defineProperty(box, 'hidden', {
        get: () => hiddenVal,
        set: (v: boolean) => {
          hiddenVal = Boolean(v);
          if (hiddenVal) onHide();
        },
        enumerable: true,
      });
      return box;
    };

    const lines: Array<{ role: string, textContent: string }> = [];
    const messagesBox = {
      hidden: false,
      replaceChildren() { lines.length = 0; },
    };
    const drawerChildren = new Set<any>();
    const drawer = Object.assign(makeBox(false, () => {
      for (const child of drawerChildren) dropFocusIfNeeded(child);
    }), {
      contains: (node: any) => node === drawer || drawerChildren.has(node),
    });
    const compose = makeBox(false, () => {
      dropFocusIfNeeded(input);
      dropFocusIfNeeded(sendBtn);
    });
    const lockedBox = makeBox(true, () => { dropFocusIfNeeded(unlockBtn); });
    const checkBox = makeBox(true, () => { dropFocusIfNeeded(retryBtn); });
    const checkMsg = { textContent: 'Could not check whether your agent is unlocked.' };
    const input = makeFocusable({ value: '' }, {
      hasDisabled: true, initialDisabled: false, isHidden: () => drawer.hidden || compose.hidden,
    });
    const unlockBtn = makeFocusable({}, { isHidden: () => drawer.hidden || lockedBox.hidden });
    const retryBtn = makeFocusable({}, {
      hasDisabled: true, initialDisabled: true, isHidden: () => drawer.hidden || checkBox.hidden,
    });
    const sendBtn = makeFocusable({}, {
      hasDisabled: true, initialDisabled: false, isHidden: () => drawer.hidden || compose.hidden,
    });
    const closeBtn = makeFocusable({}, { isHidden: () => drawer.hidden });
    for (const c of [input, unlockBtn, retryBtn, sendBtn, closeBtn]) drawerChildren.add(c);
    const status = { textContent: '' };
    const toggle = makeFocusable({ setAttribute() {} });
    const toggleBtn = makeFocusable({});
    const promptRoot = { hidden: true };
    const frame: any = makeFocusable({ inert: false, hidden: false }, { isHidden: (): boolean => Boolean(frame.hidden || frame.inert) });
    const editorInput = makeFocusable({});
    const win = makeEmitter();
    const notices: string[] = [];
    const fails: string[] = [];
    let capturedOnUnlocked: (() => void) | null = null;
    let capturedOnRetryCleanup: (() => Promise<void>) | null = null;
    let capturedCancel: (() => void) | null = null;
    let capturedPromptScope: string | null = null;
    let capturedPromptVault: any = null;
    let statusCalls = 0;
    let chatSendCalls = 0;
    let statusResponder = opts.statusResponder ?? (async () => ({
      ok: true, vault: { initialized: true, locked: false, lockEpoch: 1 },
    }));
    let chatResponder = opts.chatResponder ?? (async () => ({ ok: true, content: 'ok' }));
    let metaResponder = opts.metaResponder ?? (async () => ({
      ok: true, name: 'Demo', entryFile: 'index.html', fileKinds: {},
    }));
    let flushSaveFn = opts.flushSave ?? (async () => {});
    const fakeM = Object.assign(
      (sel: any, props?: any, children?: any) => {
        if (props && typeof props === 'object') {
          if (typeof props.onUnlocked === 'function') {
            capturedOnUnlocked = props.onUnlocked;
            capturedPromptScope = props.promptScope ?? null;
            capturedPromptVault = props.state?.vault ?? null;
          }
          if (typeof props.onRetryCleanup === 'function') {
            capturedOnRetryCleanup = props.onRetryCleanup;
          }
          if (sel === 'button.secondary' && typeof props.onclick === 'function' && children === 'Cancel') {
            capturedCancel = props.onclick;
          }
        }
        return { sel, props, children };
      },
      {
        mount: (_el: any, comp: any) => { if (comp) comp.view(); },
        redraw: () => {},
      },
    );
    const context: Record<string, any> = {
      Promise, Error, mapError, appId: opts.appId ?? 'app-1',
      document: doc,
      window: win,
      console: { warn() {} },
      location: { reload() {} },
      HTMLElement: FakeHTMLElement,
      fakeM,
      mode: 'render',
      appMeta: null,
      runnerPhase: 'idle',
      runnerPort: null,
      editorApi: {
        flushSave: () => flushSaveFn(),
        hasUnsavedChanges: () => false,
      },
      dwebBridgeLifecycle: {
        isInvalidated: () => false,
        invalidate: async () => {},
      },
      actorAttachment: {
        retry: async () => ({ ok: true }),
      },
      showActorAttachFailure: () => {},
      flushEditorBeforeSuspension: () => {},
      rejectAgentCalls: () => {},
      editorPanel: { hidden: true },
      actorChatName: { textContent: '' },
      nameToggle: () => {},
      copyFileKinds: (v: any) => v ?? {},
      suspendRunnerForEdit: async () => {},
      fail: (msg: string) => { fails.push(msg); },
      showNotice: (text: string) => { notices.push(text); },
      actorChatCompose: compose,
      actorChatInput: input,
      actorChatLocked: lockedBox,
      actorChatUnlock: unlockBtn,
      actorChatCheck: checkBox,
      actorChatCheckMsg: checkMsg,
      actorChatRetry: retryBtn,
      actorChatDrawer: drawer,
      actorChatToggle: toggle,
      actorChatClose: closeBtn,
      actorChatSend: sendBtn,
      actorChatCheckDelivery: Object.assign(new FakeHTMLElement(), { hidden: true, disabled: true, textContent: 'Check status', addEventListener() {} }),
      actorChatStatus: status,
      actorChatMessages: messagesBox,
      toggleBtn,
      appendActorChatMessage: (role: string, text: string) => {
        const node = { role, textContent: text };
        lines.push(node);
        return node;
      },
      vaultPromptRoot: promptRoot,
      frame,
      isServiceWorkerSender: () => true,
      uiRuntime: {
        send: (msg: any) => {
          if (msg?.type === 'vault/prfStatus') { statusCalls += 1; return statusResponder(); }
          if (msg?.type === 'app/actor-chat') {
            if (msg.recoverPending === true) {
              if (opts.recoverResponder) return opts.recoverResponder(msg);
              if (opts.forwardRecoverToChat) return chatResponder(msg);
              return Promise.resolve({ ok: true, status: 'idle', operationId: null });
            }
            if (msg.ackPending === true) {
              if (opts.forwardRecoverToChat) return chatResponder(msg);
              return Promise.resolve({ ok: true, status: 'acknowledged', operationId: msg.operationId });
            }
            chatSendCalls += 1;
            return chatResponder(msg);
          }
          if (msg?.type === 'app/get-meta') { return metaResponder(); }
          if (opts.extraSend) return opts.extraSend(msg);
          return Promise.resolve({ ok: true });
        },
      },
    };
    const api = runInNewContext(
      `${openSrc}\n${chatSrc}\nconst onMessage = (message, sender) => {\n${listenerBody}\n};\nconst { swCall } = { ${swCallBlock} };\n${renderModeCheck}\n};\n${editModeHead}\n};\n${visibilityBlock}\n${toggleBlock}\n({ setActorChatOpen, checkChatVaultStatus, openVaultPrompt, sendActorChatMessage, checkActorChatDelivery, onMessage, swCall, renderMode, editMode })`,
      context,
    );
    const flush = async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); };
    return {
      api, lines, messagesBox, input, compose, lockedBox, unlockBtn, checkBox, checkMsg, retryBtn, sendBtn, checkDeliveryBtn: context.actorChatCheckDelivery, status, drawer, toggle, closeBtn, toggleBtn, promptRoot, frame, editorInput, doc, win, notices, fails, flush,
      getStatusCalls: () => statusCalls,
      getChatSendCalls: () => chatSendCalls,
      setStatusResponder: (fn: () => Promise<any>) => { statusResponder = fn; },
      setChatResponder: (fn: (msg: any) => Promise<any>) => { chatResponder = fn; },
      setMetaResponder: (fn: () => Promise<any>) => { metaResponder = fn; },
      setFlushSave: (fn: () => Promise<any>) => { flushSaveFn = fn; },
      getPromptState: () => ({
        onUnlocked: capturedOnUnlocked,
        onRetryCleanup: capturedOnRetryCleanup,
        cancel: capturedCancel,
        promptScope: capturedPromptScope,
        vault: capturedPromptVault,
      }),
    };
  };

  test('the actual drawer keeps fixed guidance, drafts and unknown custody', async () => {
    for (const [reply, expected, unknown] of [
      [{ ok: false, error: "Provider 'ollama' HTTP 401: SECRET-PROVIDER-TEXT" }, mapError('provider-http-401'), false],
      [{ ok: false, error: "Provider 'ollama' HTTP 429: SECRET-PROVIDER-TEXT" }, mapError('provider-http-429').replace(/\p{Dash_Punctuation}/gu, '-'), false],
      [{ ok: false, error: 'credit balance SECRET-PROVIDER-TEXT' }, mapError('insufficient_quota').replace(/\p{Dash_Punctuation}/gu, '-'), false],
      [{ ok: false, error: 'provider-usage-limit:SECRET-PROVIDER-TEXT' }, 'No reply came back. Try again.', false],
      [{ ok: false, error: 'provider-http-500:SECRET-PROVIDER-TEXT' }, 'No reply came back. Try again.', false],
      [{ ok: false, error: 'vault-locked', outcomeKnown: false }, 'Peerd could not confirm whether this app received that message. Check status before sending another.', true],
    ] as const) {
      const h = await makeAppTabHarness({
        chatResponder: async () => reply,
      });
      await h.api.checkChatVaultStatus();
      h.input.value = 'keep this prompt';
      await h.api.sendActorChatMessage();
      expect(h.lines.at(-1)?.textContent).toContain(expected);
      expect(h.lines.at(-1)?.textContent).not.toContain('SECRET-PROVIDER-TEXT');
      expect(h.lines.at(-1)?.textContent.match(/\p{Dash_Punctuation}/gu)?.every((v) => v === '-') ?? true).toBe(true);
      expect(h.input.disabled).toBe(unknown);
      expect(h.sendBtn.disabled).toBe(unknown);
      expect(h.promptRoot.hidden).toBe(true);
      if (unknown) {
        h.input.value = 'do not replay';
        await h.api.sendActorChatMessage();
        expect(h.getChatSendCalls()).toBe(1);
      } else {
        expect(h.input.value).toBe('keep this prompt');
      }
    }

    // Known vault-locked refusal removes the pending echo, checks status (locked), hides draft,
    // opens the unlock prompt, and restores the draft on unlock without auto-sending.
    let statusPayload: any = { ok: true, vault: { initialized: true, locked: false, lockEpoch: 1 } };
    const h = await makeAppTabHarness({
      statusResponder: async () => statusPayload,
      chatResponder: async () => {
        statusPayload = { ok: true, vault: { initialized: true, locked: true, lockEpoch: 2 } };
        return { ok: false, error: 'vault-locked', outcomeKnown: true };
      },
    });
    await h.api.checkChatVaultStatus();
    h.input.value = 'keep this prompt';
    await h.api.sendActorChatMessage();
    await h.flush();
    expect(h.lines).toEqual([]);
    expect(h.promptRoot.hidden).toBe(false);
    expect(h.getPromptState().promptScope).toBe('agent');
    expect(h.input.disabled).toBe(true);
    expect(h.input.value).toBe('');
    expect(h.compose.hidden).toBe(true);
    expect(h.lockedBox.hidden).toBe(false);

    statusPayload = { ok: true, vault: { initialized: true, locked: false, lockEpoch: 2 } };
    h.api.onMessage({ type: 'vault/state' }, {});
    await h.flush();
    expect(h.input.value).toBe('keep this prompt');
    expect(h.input.disabled).toBe(false);
    expect(h.compose.hidden).toBe(false);
    expect(h.lockedBox.hidden).toBe(true);
    expect(h.getChatSendCalls()).toBe(1);
  });

  test('app chat lock epoch: all orders of lock, unlock, event and reply, missed lock event, worker restart without lock, and expired session at start', async () => {
    // 1. Starts disabled until confirmed unlocked.
    let statusResponder: () => Promise<any> = async () => ({
      ok: true, vault: { initialized: true, locked: false, lockEpoch: 5 },
    });
    let resolveChat!: (v: any) => void;
    const h = await makeAppTabHarness({
      statusResponder: () => statusResponder(),
      chatResponder: () => new Promise((r) => { resolveChat = r; }),
    });
    expect(h.input.disabled).toBe(true);
    expect(h.sendBtn.disabled).toBe(true);
    h.input.value = 'early attempt';
    await h.api.sendActorChatMessage();
    expect(h.getChatSendCalls()).toBe(0);

    // Unlock at epoch 5 and create a transcript + unsent draft.
    await h.api.checkChatVaultStatus();
    h.input.value = 'first turn';
    const p1 = h.api.sendActorChatMessage();
    resolveChat({ ok: true, content: 'first answer' });
    await p1;
    h.input.value = 'my unsent draft';
    expect(h.lines.map((n) => n.textContent)).toEqual(['first turn', 'first answer']);

    // 2. Routine worker restart WITHOUT a lock (same epoch 5): hides during check, preserves transcript & draft.
    let resolveRestartCheck!: (v: any) => void;
    statusResponder = () => new Promise((r) => { resolveRestartCheck = r; });
    h.api.onMessage({ type: 'vault/state' }, {});
    expect(h.lines).toEqual([]);
    expect(h.messagesBox.hidden).toBe(true);
    expect(h.input.value).toBe('');
    expect(h.input.disabled).toBe(true);
    expect(h.sendBtn.disabled).toBe(true);
    resolveRestartCheck({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 5 } });
    await h.flush();
    expect(h.messagesBox.hidden).toBe(false);
    expect(h.lines.map((n) => n.textContent)).toEqual(['first turn', 'first answer']);
    expect(h.input.value).toBe('my unsent draft');
    expect(h.input.disabled).toBe(false);

    // 3. Missed lock event (epoch 5 -> 6 locked -> 6 unlocked, no lock event ever reached tab):
    // Race: check #1 reads locked(6), unlock event triggers check #2 before reply #1 settles,
    // reply #2 returns unlocked(6), then late reply #1 returns locked(6).
    h.input.value = 'pre-lock send';
    const preLockSend = h.api.sendActorChatMessage();
    let resolveCheck1!: (v: any) => void;
    let resolveCheck2!: (v: any) => void;
    let callIdx = 0;
    statusResponder = () => new Promise((r) => {
      callIdx += 1;
      if (callIdx === 1) resolveCheck1 = r;
      else resolveCheck2 = r;
    });
    h.api.onMessage({ type: 'vault/state' }, {}); // starts check #1
    expect(h.lines).toEqual([]);
    expect(h.input.disabled).toBe(true);
    h.api.onMessage({ type: 'vault/state' }, {}); // unlock event starts check #2 before check #1 replies
    // Reply #2 arrives FIRST with unlocked at epoch 6 (different from 5!).
    resolveCheck2({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 6 } });
    await h.flush();
    // Late reply #1 (locked at epoch 6) arrives AFTER check #2 and is ignored!
    resolveCheck1({ ok: true, vault: { initialized: true, locked: true, lockEpoch: 6 } });
    await h.flush();
    expect(h.messagesBox.hidden).toBe(false);
    expect(h.lines).toEqual([]); // old epoch 5 transcript discarded!
    expect(h.input.disabled).toBe(true); // pre-lock send is still in flight until delivery is known

    // Pre-lock send from epoch 5 resolves late -> stale text MUST be discarded, then Send unblocks!
    resolveChat({ ok: true, content: 'STALE PRE-LOCK ANSWER' });
    await preLockSend;
    expect(h.lines).toEqual([]);
    expect(h.input.disabled).toBe(false);
    expect(h.getChatSendCalls()).toBe(2);

    // 4. Reverse order: check #1 (stale unlocked 6) arrives AFTER check #2 (locked 7) started -> ignored!
    h.input.value = 'epoch 6 turn';
    const p6 = h.api.sendActorChatMessage();
    resolveChat({ ok: true, content: 'epoch 6 reply' });
    await p6;
    h.input.value = 'draft across expired start';
    callIdx = 0;
    statusResponder = () => new Promise((r) => {
      callIdx += 1;
      if (callIdx === 1) resolveCheck1 = r;
      else resolveCheck2 = r;
    });
    h.api.setActorChatOpen(false);
    h.api.setActorChatOpen(true); // check #1
    h.api.onMessage({ type: 'vault/state' }, {}); // check #2
    // Stale unlocked reply for check #1 arrives first -> IGNORED, tab stays checking (never unlocked)!
    resolveCheck1({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 6 } });
    await h.flush();
    expect(h.messagesBox.hidden).toBe(true);
    expect(h.lines).toEqual([]);
    expect(h.input.disabled).toBe(true);
    expect(h.sendBtn.disabled).toBe(true);
    // Check #2 settles with expired session at start (locked, epoch 7).
    resolveCheck2({ ok: true, vault: { initialized: true, locked: true, lockEpoch: 7 } });
    await h.flush();
    expect(h.compose.hidden).toBe(true);
    expect(h.lockedBox.hidden).toBe(false);
    expect(h.input.value).toBe('');
    expect(h.lines).toEqual([]);

    // Delayed event from old worker while locked at epoch 7 triggers a check -> stays locked!
    statusResponder = async () => ({ ok: true, vault: { initialized: true, locked: true, lockEpoch: 7 } });
    h.api.onMessage({ type: 'vault/state', locked: false, initialized: true }, {});
    await h.flush();
    expect(h.lockedBox.hidden).toBe(false);
    expect(h.input.disabled).toBe(true);
    expect(h.input.value).toBe('');

    // Clicking Unlock during a pending check and then Cancel NEVER stalls in checking!
    let resolveUnlockCheck!: (v: any) => void;
    statusResponder = () => new Promise((r) => { resolveUnlockCheck = r; });
    h.api.onMessage({ type: 'vault/state' }, {}); // pending check
    const promptPromise = h.api.openVaultPrompt({ promptScope: 'agent' });
    resolveUnlockCheck({ ok: true, vault: { initialized: true, locked: true, lockEpoch: 7 } });
    await promptPromise;
    expect(h.promptRoot.hidden).toBe(false);
    h.getPromptState().cancel!();
    expect(h.promptRoot.hidden).toBe(true);
    expect(h.lockedBox.hidden).toBe(false); // cleanly locked, NOT stalled in checking!

    // Unlock at epoch 7 restores the unsent draft without auto-sending, transcript stays empty.
    statusResponder = async () => ({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 7 } });
    h.api.onMessage({ type: 'vault/state' }, {});
    await h.flush();
    expect(h.lines).toEqual([]);
    expect(h.input.value).toBe('draft across expired start');
    expect(h.input.disabled).toBe(false);
    expect(h.getChatSendCalls()).toBe(3);
  });

  test('incomplete or missing fields in status reply never unlock chat and offer Retry', async () => {
    const html = await Bun.file('./extension/engine-tabs/app-tab/index.html').text();
    expect(html).toContain('Could not check whether your agent is unlocked.');

    const malformedReplies: Array<{ label: string, reply: any, expectMode: 'failed' | 'locked' }> = [
      { label: 'null reply', reply: null, expectMode: 'failed' },
      { label: 'missing ok', reply: { vault: { initialized: true, locked: false, lockEpoch: 1 } }, expectMode: 'failed' },
      { label: 'ok: false', reply: { ok: false, vault: { initialized: true, locked: false, lockEpoch: 1 } }, expectMode: 'failed' },
      { label: 'ok: string', reply: { ok: 'true', vault: { initialized: true, locked: false, lockEpoch: 1 } }, expectMode: 'failed' },
      { label: 'missing vault', reply: { ok: true }, expectMode: 'failed' },
      { label: 'missing initialized', reply: { ok: true, vault: { locked: false, lockEpoch: 1 } }, expectMode: 'failed' },
      { label: 'missing locked', reply: { ok: true, vault: { initialized: true, lockEpoch: 1 } }, expectMode: 'failed' },
      { label: 'initialized: false', reply: { ok: true, vault: { initialized: false, locked: false, lockEpoch: 1 } }, expectMode: 'locked' },
      { label: 'locked: true', reply: { ok: true, vault: { initialized: true, locked: true, lockEpoch: 1 } }, expectMode: 'locked' },
      { label: 'missing lockEpoch', reply: { ok: true, vault: { initialized: true, locked: false } }, expectMode: 'failed' },
      { label: 'null lockEpoch (unknown)', reply: { ok: true, vault: { initialized: true, locked: false, lockEpoch: null } }, expectMode: 'failed' },
      { label: 'negative lockEpoch', reply: { ok: true, vault: { initialized: true, locked: false, lockEpoch: -1 } }, expectMode: 'failed' },
      { label: 'float lockEpoch', reply: { ok: true, vault: { initialized: true, locked: false, lockEpoch: 1.5 } }, expectMode: 'failed' },
      { label: 'string lockEpoch', reply: { ok: true, vault: { initialized: true, locked: false, lockEpoch: '1' } }, expectMode: 'failed' },
    ];

    for (const tc of malformedReplies) {
      let currentReply: any = { ok: true, vault: { initialized: true, locked: false, lockEpoch: 1 } };
      const h = await makeAppTabHarness({ statusResponder: async () => currentReply });
      await h.api.checkChatVaultStatus();
      h.input.value = 'private draft';
      currentReply = tc.reply;
      await h.api.checkChatVaultStatus();
      expect(h.messagesBox.hidden).toBe(true);
      expect(h.input.disabled).toBe(true);
      expect(h.sendBtn.disabled).toBe(true);
      expect(h.input.value).toBe('');
      expect(h.compose.hidden).toBe(true);
      if (tc.expectMode === 'failed') {
        expect(h.checkBox.hidden).toBe(false);
        expect(h.retryBtn.disabled).toBe(false);
        expect(h.lockedBox.hidden).toBe(true);
      } else {
        expect(h.lockedBox.hidden).toBe(false);
        expect(h.checkBox.hidden).toBe(true);
      }
    }
  });

  test('Edit/View switch with drawer open and Share/Join refusal hide chat before asking and fail closed on error', async () => {
    let statusResponder: () => Promise<any> = async () => ({
      ok: true, vault: { initialized: true, locked: false, lockEpoch: 3 },
    });
    const h = await makeAppTabHarness({
      statusResponder: () => statusResponder(),
      chatResponder: async () => ({ ok: true, content: 'secret reply' }),
      extraSend: async (msg: any) => {
        if (msg?.type === 'dweb/base/room') return { ok: false, error: 'vault-locked' };
        return { ok: true };
      },
    });
    await h.api.checkChatVaultStatus();
    h.input.value = 'secret prompt';
    await h.api.sendActorChatMessage();
    h.input.value = 'secret draft';
    expect(h.lines.map((n) => n.textContent)).toEqual(['secret prompt', 'secret reply']);

    // 1. Edit switch with drawer open hides text and disables controls BEFORE status reply arrives.
    let resolveEditCheck!: (v: any) => void;
    statusResponder = () => new Promise((r) => { resolveEditCheck = r; });
    const editTask = h.api.editMode();
    expect(h.messagesBox.hidden).toBe(true);
    expect(h.lines).toEqual([]);
    expect(h.input.value).toBe('');
    expect(h.input.disabled).toBe(true);
    expect(h.sendBtn.disabled).toBe(true);
    resolveEditCheck({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 3 } });
    await editTask;
    await h.flush();
    expect(h.lines.map((n) => n.textContent)).toEqual(['secret prompt', 'secret reply']);
    expect(h.input.value).toBe('secret draft');

    // 2. View switch (toggleBtn click AND renderMode) hides text and disables controls BEFORE slow flushSave and slow/failing app/get-meta!
    let resolveFlush!: () => void;
    h.setFlushSave(() => new Promise<void>((r) => { resolveFlush = r; }));
    let resolveMeta!: (v: any) => void;
    h.setMetaResponder(() => new Promise((r) => { resolveMeta = r; }));
    let resolveViewCheck!: (v: any) => void;
    statusResponder = () => new Promise((r) => { resolveViewCheck = r; });
    const viewClickTasks = h.toggleBtn.click(); // currently in edit mode -> switches to View!
    // MUST hide synchronously BEFORE flushSave or app/get-meta resolve!
    expect(h.messagesBox.hidden).toBe(true);
    expect(h.lines).toEqual([]);
    expect(h.input.value).toBe('');
    expect(h.input.disabled).toBe(true);
    expect(h.sendBtn.disabled).toBe(true);
    resolveFlush();
    await h.flush();
    resolveMeta({ ok: false, error: 'meta-unavailable' });
    resolveViewCheck({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 3 } });
    await Promise.all(viewClickTasks);
    await h.flush();
    // Even though app/get-meta failed, the check STILL ran and updated cleanly!
    expect(h.lines.map((n) => n.textContent)).toEqual(['secret prompt', 'secret reply']);
    expect(h.input.value).toBe('secret draft');

    // Direct renderMode() with a slow/failing app/get-meta ALSO hides text synchronously BEFORE app/get-meta resolves!
    h.setMetaResponder(() => new Promise((r) => { resolveMeta = r; }));
    statusResponder = () => new Promise((r) => { resolveViewCheck = r; });
    const directViewTask = h.api.renderMode();
    expect(h.messagesBox.hidden).toBe(true);
    expect(h.lines).toEqual([]);
    expect(h.input.value).toBe('');
    expect(h.input.disabled).toBe(true);
    expect(h.sendBtn.disabled).toBe(true);
    resolveMeta({ ok: true, name: 'Demo', entryFile: 'index.html', fileKinds: {} });
    resolveViewCheck({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 3 } });
    await directViewTask;
    await h.flush();
    expect(h.lines.map((n) => n.textContent)).toEqual(['secret prompt', 'secret reply']);
    expect(h.input.value).toBe('secret draft');

    // 3. Share or Join refusal starts a check that IMMEDIATELY hides chat before reply, and a failed
    // prompt status check leaves chat in failed mode (with Retry) rather than previous unlocked state!
    for (const op of ['publish-app', 'join'] as const) {
      statusResponder = async () => ({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 3 } });
      await h.api.checkChatVaultStatus();
      expect(h.messagesBox.hidden).toBe(false);
      expect(h.input.disabled).toBe(false);

      let rejectPromptStatus!: (e: any) => void;
      statusResponder = () => new Promise((_res, rej) => { rejectPromptStatus = rej; });
      await h.api.swCall('dweb/base/room', { op });
      // Hidden immediately while prompt status check is in flight!
      expect(h.messagesBox.hidden).toBe(true);
      expect(h.lines).toEqual([]);
      expect(h.input.value).toBe('');
      expect(h.input.disabled).toBe(true);
      expect(h.sendBtn.disabled).toBe(true);

      // Failed status check leaves chat in failed state with Retry (NOT unlocked!).
      rejectPromptStatus(new Error('transport-lost'));
      await h.flush();
      expect(h.messagesBox.hidden).toBe(true);
      expect(h.input.disabled).toBe(true);
      expect(h.sendBtn.disabled).toBe(true);
      expect(h.checkBox.hidden).toBe(false);
      expect(h.retryBtn.disabled).toBe(false);
      expect(h.promptRoot.hidden).toBe(true);
    }
  });

  test('send settling during a check or failed check applies on same epoch and discards on different epoch', async () => {
    // Case A: normal reply + HTTP 401 settle during check -> same epoch applies both!
    let statusResponder: () => Promise<any> = async () => ({
      ok: true, vault: { initialized: true, locked: false, lockEpoch: 4 },
    });
    let resolveChat!: (v: any) => void;
    const h = await makeAppTabHarness({
      statusResponder: () => statusResponder(),
      chatResponder: () => new Promise((r) => { resolveChat = r; }),
    });
    await h.api.checkChatVaultStatus();
    h.input.value = 'first message';
    const send1 = h.api.sendActorChatMessage();

    let resolveCheck!: (v: any) => void;
    statusResponder = () => new Promise((r) => { resolveCheck = r; });
    h.api.onMessage({ type: 'vault/state' }, {});
    expect(h.lines).toEqual([]);
    expect(h.messagesBox.hidden).toBe(true);

    // Reply settles WHILE check is still pending!
    resolveChat({ ok: true, content: 'answer during check' });
    await send1;
    // Still hidden until check resolves!
    expect(h.messagesBox.hidden).toBe(true);
    expect(h.lines).toEqual([]);
    expect(h.input.disabled).toBe(true);

    // Check confirms same epoch 4 -> transcript AND reply appear!
    resolveCheck({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 4 } });
    await h.flush();
    expect(h.messagesBox.hidden).toBe(false);
    expect(h.lines.map((n) => n.textContent)).toEqual(['first message', 'answer during check']);
    expect(h.input.disabled).toBe(false);

    // Case B: HTTP 401 settles while check is FAILED -> Retry confirms same epoch 4 -> 401 and prompt appear!
    h.input.value = 'second message';
    const send2 = h.api.sendActorChatMessage();
    statusResponder = () => Promise.reject(new Error('timeout'));
    await h.api.checkChatVaultStatus();
    expect(h.checkBox.hidden).toBe(false);
    resolveChat({ ok: false, error: "Provider 'ollama' HTTP 401: bad key" });
    await send2;
    expect(h.messagesBox.hidden).toBe(true);
    expect(h.lines).toEqual([]);
    expect(h.input.value).toBe('');

    statusResponder = async () => ({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 4 } });
    await h.api.checkChatVaultStatus();
    expect(h.messagesBox.hidden).toBe(false);
    expect(h.input.disabled).toBe(false);
    expect(h.input.value).toBe('second message');
    expect(h.lines.at(-1)?.textContent).toBe('API key rejected (401). Check or update it in Settings.');

    // Case C: Reply settles during check, check confirms DIFFERENT epoch (5) -> transcript & reply discarded!
    h.input.value = 'third message';
    const send3 = h.api.sendActorChatMessage();
    statusResponder = () => new Promise((r) => { resolveCheck = r; });
    h.api.onMessage({ type: 'vault/state' }, {});
    resolveChat({ ok: true, content: 'MUST BE DISCARDED' });
    await send3;
    resolveCheck({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 5 } });
    await h.flush();
    expect(h.messagesBox.hidden).toBe(false);
    expect(h.lines).toEqual([]);
    expect(h.input.disabled).toBe(false);

    // Case D: Late confirmed vault-locked refusal after unlock preserves unsent prompt without overwriting newer text or replaying.
    h.input.value = 'unsent before lock';
    const send4 = h.api.sendActorChatMessage();
    statusResponder = async () => ({ ok: true, vault: { initialized: true, locked: true, lockEpoch: 6 } });
    await h.api.checkChatVaultStatus();
    statusResponder = async () => ({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 6 } });
    await h.api.checkChatVaultStatus();
    resolveChat({ ok: false, error: 'vault-locked', outcomeKnown: true });
    await send4;
    expect(h.input.value).toBe('unsent before lock');
    expect(h.input.disabled).toBe(false);
    expect(h.getChatSendCalls()).toBe(4);

    // Never overwrites newer draft!
    h.input.value = 'older unsent';
    const send5 = h.api.sendActorChatMessage();
    statusResponder = async () => ({ ok: true, vault: { initialized: true, locked: true, lockEpoch: 7 } });
    await h.api.checkChatVaultStatus();
    statusResponder = async () => ({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 7 } });
    await h.api.checkChatVaultStatus();
    h.input.value = 'newer user draft';
    resolveChat({ ok: false, error: 'vault-locked', outcomeKnown: true });
    await send5;
    expect(h.input.value).toBe('newer user draft');
    expect(h.getChatSendCalls()).toBe(5);
  });

  test('visibility hide clears chat text, returning checks again, and same-epoch draft & transcript survive', async () => {
    let statusResponder: () => Promise<any> = async () => ({
      ok: true, vault: { initialized: true, locked: false, lockEpoch: 8 },
    });
    const h = await makeAppTabHarness({
      statusResponder: () => statusResponder(),
      chatResponder: async () => ({ ok: true, content: 'visible reply' }),
    });
    await h.api.checkChatVaultStatus();
    h.input.value = 'visible prompt';
    await h.api.sendActorChatMessage();
    h.input.value = 'draft surviving hide';
    expect(h.lines.map((n) => n.textContent)).toEqual(['visible prompt', 'visible reply']);

    // Hiding the page immediately hides chat text and disables controls so no stale frame can show on return.
    h.doc.visibilityState = 'hidden';
    h.doc.dispatch('visibilitychange');
    expect(h.messagesBox.hidden).toBe(true);
    expect(h.lines).toEqual([]);
    expect(h.input.value).toBe('');
    expect(h.input.disabled).toBe(true);
    expect(h.sendBtn.disabled).toBe(true);

    // A vault/state arriving while hidden must NOT paint unlocked text into the hidden page.
    h.api.onMessage({ type: 'vault/state' }, {});
    await h.flush();
    expect(h.messagesBox.hidden).toBe(true);
    expect(h.lines).toEqual([]);
    expect(h.input.disabled).toBe(true);

    // Becoming visible again runs checkChatVaultStatus; same epoch restores transcript & draft!
    let resolveReturnCheck!: (v: any) => void;
    statusResponder = () => new Promise((r) => { resolveReturnCheck = r; });
    const callsBeforeShow = h.getStatusCalls();
    h.doc.visibilityState = 'visible';
    h.doc.dispatch('visibilitychange');
    expect(h.getStatusCalls()).toBe(callsBeforeShow + 1);
    expect(h.messagesBox.hidden).toBe(true);
    expect(h.input.disabled).toBe(true);
    resolveReturnCheck({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 8 } });
    await h.flush();
    expect(h.messagesBox.hidden).toBe(false);
    expect(h.lines.map((n) => n.textContent)).toEqual(['visible prompt', 'visible reply']);
    expect(h.input.value).toBe('draft surviving hide');
    expect(h.input.disabled).toBe(false);

    // Hide again, then return with a DIFFERENT epoch (locked while hidden) -> transcript discarded, draft kept!
    h.doc.visibilityState = 'hidden';
    h.doc.dispatch('visibilitychange');
    expect(h.messagesBox.hidden).toBe(true);
    expect(h.lines).toEqual([]);
    statusResponder = async () => ({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 9 } });
    h.doc.visibilityState = 'visible';
    h.doc.dispatch('visibilitychange');
    await h.flush();
    expect(h.messagesBox.hidden).toBe(false);
    expect(h.lines).toEqual([]);
    expect(h.input.value).toBe('draft surviving hide');
    expect(h.input.disabled).toBe(false);
  });

  test('ok status reply with unknown epoch discards transcript and pending results (keeps draft) so a resumed old epoch cannot restore them', async () => {
    let statusResponder: () => Promise<any> = async () => ({
      ok: true, vault: { initialized: true, locked: false, lockEpoch: 5 },
    });
    let resolveChat!: (v: any) => void;
    const h = await makeAppTabHarness({
      statusResponder: () => statusResponder(),
      chatResponder: () => new Promise((r) => { resolveChat = r; }),
    });
    await h.api.checkChatVaultStatus();
    h.input.value = 'old epoch 5 turn';
    const p1 = h.api.sendActorChatMessage();
    resolveChat({ ok: true, content: 'old epoch 5 answer' });
    await p1;

    // Start a pending send in epoch 5, then receive ok status reply with unknown lockEpoch: null (failed epoch write).
    h.input.value = 'in-flight epoch 5 prompt';
    const p2 = h.api.sendActorChatMessage();
    h.input.value = '';
    statusResponder = async () => ({ ok: true, vault: { initialized: true, locked: false, lockEpoch: null } });
    await h.api.checkChatVaultStatus();
    expect(h.checkBox.hidden).toBe(false);
    expect(h.retryBtn.disabled).toBe(false);
    expect(h.lines).toEqual([]);

    // Resolve the pending send while in failed/unknown state.
    resolveChat({ ok: true, content: 'stale answer after unknown epoch' });
    await p2;

    // Now simulate a worker restart that resumes and reads the STALE epoch 5 from storage, triggered by a real Retry click!
    statusResponder = async () => ({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 5 } });
    h.retryBtn.click();
    await h.flush();
    expect(h.messagesBox.hidden).toBe(false);
    expect(h.input.disabled).toBe(false);
    // MUST NOT restore the old epoch 5 transcript or late reply!
    expect(h.lines).toEqual([]);

    // Also verify draft is preserved across an unknown epoch status reply!
    h.input.value = 'unsent draft across unknown epoch';
    statusResponder = async () => ({ ok: true, vault: { initialized: true, locked: false, lockEpoch: null } });
    await h.api.checkChatVaultStatus();
    expect(h.input.value).toBe('');
    statusResponder = async () => ({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 6 } });
    h.retryBtn.click();
    await h.flush();
    expect(h.input.value).toBe('unsent draft across unknown epoch');
    expect(h.input.disabled).toBe(false);
  });

  test('unknown outcome across a lock or vault check stays blocked with Check status until a matching receipt arrives, while transcript stays cleared', async () => {
    let statusResponder: () => Promise<any> = async () => ({
      ok: true, vault: { initialized: true, locked: false, lockEpoch: 10 },
    });
    let resolveChat!: (v: any) => void;
    let rejectChat!: (e: any) => void;
    let lastSendOpId = '';
    const seenCheckOpIds: string[] = [];
    const h = await makeAppTabHarness({
      statusResponder: () => statusResponder(),
      chatResponder: (msg: any) => {
        if (msg?.checkOnly) {
          seenCheckOpIds.push(msg.operationId);
        } else if (typeof msg?.operationId === 'string') {
          lastSendOpId = msg.operationId;
        }
        return new Promise((res, rej) => { resolveChat = res; rejectChat = rej; });
      },
    });
    await h.api.checkChatVaultStatus();

    // 1. Send in epoch 10 -> lock -> unlock (epoch 11) -> old send times out with outcomeKnown: false AFTER unlock.
    h.input.value = 'slow message before lock';
    const oldSend = h.api.sendActorChatMessage();
    const firstOpId = lastSendOpId;
    statusResponder = async () => ({ ok: true, vault: { initialized: true, locked: true, lockEpoch: 11 } });
    await h.api.checkChatVaultStatus();
    statusResponder = async () => ({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 11 } });
    await h.api.checkChatVaultStatus();
    // Still in flight after unlock -> Send MUST stay blocked and transcript cleared.
    expect(h.input.disabled).toBe(true);
    expect(h.sendBtn.disabled).toBe(true);
    expect(h.lines).toEqual([]);

    // Old epoch-10 request now times out (outcomeKnown: false) in epoch 11!
    rejectChat(Object.assign(new Error('Peerd could not confirm whether the requested change finished.'), {
      code: 'ui-runtime-timeout', outcomeKnown: false, outcomeKind: 'unknown', retryable: false,
    }));
    await oldSend;
    // MUST keep Send blocked, show Check status for the original opId, and keep transcript/draft empty!
    expect(h.input.disabled).toBe(true);
    expect(h.sendBtn.disabled).toBe(true);
    expect(h.checkDeliveryBtn.hidden).toBe(false);
    expect(h.status.textContent).toBe('Delivery unconfirmed. Check status before sending again.');
    expect(h.input.value).toBe('');
    expect(h.lines).toEqual([]);
    const callsWhileBlocked1 = h.getChatSendCalls();
    h.input.value = 'slow message before lock';
    await h.api.sendActorChatMessage();
    expect(h.getChatSendCalls()).toBe(callsWhileBlocked1);

    // Resolve with matching receipt to allow epoch 11 to send again.
    const check1 = h.api.checkActorChatDelivery();
    expect(seenCheckOpIds.at(-1)).toBe(firstOpId);
    resolveChat({ ok: true, outcomeKnown: true, status: 'replied', operationId: firstOpId, content: 'delivered after unlock' });
    await check1;
    expect(h.input.disabled).toBe(false);
    expect(h.sendBtn.disabled).toBe(false);
    expect(h.checkDeliveryBtn.hidden).toBe(true);

    // New send in epoch 11 works normally once receipt matched!
    h.input.value = 'new conversation message';
    const newSend = h.api.sendActorChatMessage();
    resolveChat({ ok: true, content: 'new conversation reply' });
    await newSend;
    expect(h.lines.map((n) => n.textContent)).toEqual(['delivered after unlock', 'new conversation message', 'new conversation reply']);

    // 2. Send in epoch 11 -> unknown outcome arrives WHILE check is pending -> check confirms NEW epoch 12 -> MUST keep Check status and block epoch 12!
    h.input.value = 'message during lock race';
    const raceSend = h.api.sendActorChatMessage();
    const secondOpId = lastSendOpId;
    let resolveRaceCheck!: (v: any) => void;
    statusResponder = () => new Promise((r) => { resolveRaceCheck = r; });
    h.api.onMessage({ type: 'vault/state' }, {});
    resolveChat({ ok: false, error: 'vault-locked', outcomeKnown: false });
    await raceSend;
    resolveRaceCheck({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 12 } });
    await h.flush();
    expect(h.input.disabled).toBe(true);
    expect(h.sendBtn.disabled).toBe(true);
    expect(h.checkDeliveryBtn.hidden).toBe(false);
    expect(h.status.textContent).toBe('Delivery unconfirmed. Check status before sending again.');
    expect(h.lines).toEqual([]);
    expect(h.input.value).toBe('');

    const check2 = h.api.checkActorChatDelivery();
    expect(seenCheckOpIds.at(-1)).toBe(secondOpId);
    resolveChat({ ok: false, outcomeKnown: true, status: 'failed', operationId: secondOpId });
    await check2;
    expect(h.input.disabled).toBe(false);
    expect(h.sendBtn.disabled).toBe(false);
    expect(h.checkDeliveryBtn.hidden).toBe(true);
    expect(h.input.value).toBe('message during lock race');

    // 3. Unknown outcome in the CURRENT epoch 12 STILL sets deliveryUnconfirmed and blocks resending!
    h.input.value = 'current epoch uncertain send';
    const currentSend = h.api.sendActorChatMessage();
    rejectChat(Object.assign(new Error('Peerd could not confirm whether the requested change finished.'), {
      code: 'ui-runtime-timeout', outcomeKnown: false, outcomeKind: 'unknown', retryable: false,
    }));
    await currentSend;
    expect(h.input.disabled).toBe(true);
    expect(h.sendBtn.disabled).toBe(true);
    expect(h.status.textContent).toBe('Delivery unconfirmed. Check status before sending again.');
    const sendsBefore = h.getChatSendCalls();
    h.input.value = 'blocked resend';
    await h.api.sendActorChatMessage();
    expect(h.getChatSendCalls()).toBe(sendsBefore);
  });

  test('deliveryUnconfirmed stays blocked across hide/show and lock/unlock until a matching receipt arrives, while private transcript clears on lock', async () => {
    let statusResponder: () => Promise<any> = async () => ({
      ok: true, vault: { initialized: true, locked: false, lockEpoch: 12 },
    });
    let resolveChat!: (v: any) => void;
    let rejectChat!: (e: any) => void;
    let lastSendOpId = '';
    const h = await makeAppTabHarness({
      statusResponder: () => statusResponder(),
      chatResponder: (msg: any) => {
        if (!msg?.checkOnly && typeof msg?.operationId === 'string') lastSendOpId = msg.operationId;
        return new Promise((res, rej) => { resolveChat = res; rejectChat = rej; });
      },
    });
    await h.api.checkChatVaultStatus();

    // 1. Timeout arrives while unlocked in epoch 12 -> sets deliveryUnconfirmed and blocks resends.
    h.input.value = 'slow message before lock';
    const timedOutSend = h.api.sendActorChatMessage();
    rejectChat(Object.assign(new Error('Peerd could not confirm whether the requested change finished.'), {
      code: 'ui-runtime-timeout', outcomeKnown: false, outcomeKind: 'unknown', retryable: false,
    }));
    await timedOutSend;
    expect(h.input.disabled).toBe(true);
    expect(h.sendBtn.disabled).toBe(true);
    expect(h.checkDeliveryBtn.hidden).toBe(false);
    expect(h.status.textContent).toBe('Delivery unconfirmed. Check status before sending again.');

    // 2. Hide and show within the SAME epoch 12 -> block MUST stay active!
    h.doc.visibilityState = 'hidden';
    h.doc.dispatch('visibilitychange');
    h.doc.visibilityState = 'visible';
    h.doc.dispatch('visibilitychange');
    await h.flush();
    expect(h.input.disabled).toBe(true);
    expect(h.sendBtn.disabled).toBe(true);
    expect(h.checkDeliveryBtn.hidden).toBe(false);
    expect(h.status.textContent).toBe('Delivery unconfirmed. Check status before sending again.');
    const callsWhileBlocked = h.getChatSendCalls();
    h.input.value = 'still blocked in same epoch';
    await h.api.sendActorChatMessage();
    expect(h.getChatSendCalls()).toBe(callsWhileBlocked);

    // 3. Lock and unlock (new epoch 13) -> discards private transcript but keeps deliveryUnconfirmed and Check status until receipt!
    statusResponder = async () => ({ ok: true, vault: { initialized: true, locked: true, lockEpoch: 13 } });
    h.api.onMessage({ type: 'vault/state' }, {});
    await h.flush();
    expect(h.lockedBox.hidden).toBe(false);
    expect(h.lines).toEqual([]);

    statusResponder = async () => ({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 13 } });
    h.api.onMessage({ type: 'vault/state' }, {});
    await h.flush();
    expect(h.lines).toEqual([]);
    expect(h.input.disabled).toBe(true);
    expect(h.sendBtn.disabled).toBe(true);
    expect(h.checkDeliveryBtn.hidden).toBe(false);
    expect(h.status.textContent).toBe('Delivery unconfirmed. Check status before sending again.');

    // A matching delivered receipt resolves the block so epoch 13 can send again.
    const check1 = h.api.checkActorChatDelivery();
    resolveChat({ ok: true, outcomeKnown: true, status: 'replied', operationId: lastSendOpId, content: 'delivered after unlock' });
    await check1;
    expect(h.input.disabled).toBe(false);
    expect(h.sendBtn.disabled).toBe(false);
    expect(h.checkDeliveryBtn.hidden).toBe(true);
    expect(h.status.textContent).toBe('Enter to send · Shift+Enter for a new line');

    h.input.value = 'next conversation after lock';
    const nextSend = h.api.sendActorChatMessage();
    resolveChat({ ok: true, content: 'next conversation reply' });
    await nextSend;
    expect(h.lines.map((n) => n.textContent)).toEqual(['delivered after unlock', 'next conversation after lock', 'next conversation reply']);

    // 4. Missed lock event (timeout in epoch 13 -> hide -> show directly in epoch 14 unlocked) -> keeps deliveryUnconfirmed until receipt!
    h.input.value = 'second slow message';
    const secondTimeout = h.api.sendActorChatMessage();
    rejectChat(Object.assign(new Error('timeout'), { code: 'ui-runtime-timeout', outcomeKnown: false }));
    await secondTimeout;
    expect(h.input.disabled).toBe(true);

    h.doc.visibilityState = 'hidden';
    h.doc.dispatch('visibilitychange');
    statusResponder = async () => ({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 14 } });
    h.doc.visibilityState = 'visible';
    h.doc.dispatch('visibilitychange');
    await h.flush();
    expect(h.lines).toEqual([]);
    expect(h.input.disabled).toBe(true);
    expect(h.sendBtn.disabled).toBe(true);
    expect(h.checkDeliveryBtn.hidden).toBe(false);
    expect(h.status.textContent).toBe('Delivery unconfirmed. Check status before sending again.');

    const check2 = h.api.checkActorChatDelivery();
    resolveChat({ ok: false, outcomeKnown: true, status: 'failed', operationId: lastSendOpId });
    await check2;
    expect(h.input.disabled).toBe(false);
    expect(h.sendBtn.disabled).toBe(false);
    expect(h.input.value).toBe('second slow message');
  });

  test('focus: passive checks never steal focus from editor or app frame, typing in chat restores focus unless focus moved, and user chat actions focus unless focus moved', async () => {
    let statusResponder: () => Promise<any> = async () => ({
      ok: true, vault: { initialized: true, locked: false, lockEpoch: 20 },
    });
    const h = await makeAppTabHarness({
      statusResponder: () => statusResponder(),
    });
    await h.api.checkChatVaultStatus();

    // 1. User is in the editor with drawer open -> hide and return -> passive check MUST NOT steal focus!
    h.editorInput.focus();
    expect(h.doc.activeElement).toBe(h.editorInput);
    h.doc.visibilityState = 'hidden';
    h.doc.dispatch('visibilitychange');
    let resolveReturn!: (v: any) => void;
    statusResponder = () => new Promise((r) => { resolveReturn = r; });
    h.doc.visibilityState = 'visible';
    h.doc.dispatch('visibilitychange');
    resolveReturn({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 20 } });
    await h.flush();
    expect(h.doc.activeElement).toBe(h.editorInput);

    // Passive vault/state (unlocked, locked, failed) while in editor -> MUST NOT steal focus!
    for (const nextStatus of [
      async () => ({ ok: true, vault: { initialized: true, locked: true, lockEpoch: 21 } }),
      async () => ({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 21 } }),
      async () => { throw new Error('offline'); },
      async () => ({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 21 } }),
    ]) {
      statusResponder = nextStatus;
      h.api.onMessage({ type: 'vault/state' }, {});
      await h.flush();
      expect(h.doc.activeElement).toBe(h.editorInput);
    }

    // Drawer already open -> setActorChatOpen(true) is passive -> MUST NOT steal focus from editor!
    h.api.setActorChatOpen(true);
    await h.flush();
    expect(h.doc.activeElement).toBe(h.editorInput);

    // 2. User is in the app frame -> hide and return (and clicking frame during a check) -> MUST NOT steal focus!
    h.frame.focus();
    expect(h.doc.activeElement).toBe(h.frame);
    h.doc.visibilityState = 'hidden';
    h.doc.dispatch('visibilitychange');
    statusResponder = () => new Promise((r) => { resolveReturn = r; });
    h.doc.visibilityState = 'visible';
    h.doc.dispatch('visibilitychange');
    resolveReturn({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 21 } });
    await h.flush();
    expect(h.doc.activeElement).toBe(h.frame);

    // 3. User is typing in chat during a passive check -> input disabled blurs it -> nothing else took focus -> give focus back!
    h.input.focus();
    expect(h.doc.activeElement).toBe(h.input);
    let resolveTypingCheck!: (v: any) => void;
    statusResponder = () => new Promise((r) => { resolveTypingCheck = r; });
    h.api.onMessage({ type: 'vault/state' }, {});
    expect(h.input.disabled).toBe(true);
    expect(h.doc.activeElement).toBe(h.doc.body);
    resolveTypingCheck({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 21 } });
    await h.flush();
    expect(h.doc.activeElement).toBe(h.input);

    // Same across hide & show when chat input had focus and nothing else took focus!
    h.doc.visibilityState = 'hidden';
    h.doc.dispatch('visibilitychange');
    expect(h.doc.activeElement).toBe(h.doc.body);
    statusResponder = async () => ({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 21 } });
    h.doc.visibilityState = 'visible';
    h.doc.dispatch('visibilitychange');
    await h.flush();
    expect(h.doc.activeElement).toBe(h.input);

    // If user moves focus into app frame (or editor) DURING the check after chat input had focus -> keep focus in frame/editor!
    statusResponder = () => new Promise((r) => { resolveTypingCheck = r; });
    h.api.onMessage({ type: 'vault/state' }, {});
    expect(h.doc.activeElement).toBe(h.doc.body);
    h.frame.focus();
    resolveTypingCheck({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 21 } });
    await h.flush();
    expect(h.doc.activeElement).toBe(h.frame);

    // 4. User acted on chat: opening a closed drawer focuses chat input (unless focus moved elsewhere during the check).
    h.api.setActorChatOpen(false);
    h.toggle.focus();
    let resolveOpen!: (v: any) => void;
    statusResponder = () => new Promise((r) => { resolveOpen = r; });
    h.toggle.click();
    resolveOpen({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 21 } });
    await h.flush();
    expect(h.doc.activeElement).toBe(h.input);

    // Opening drawer, then clicking editor during the check -> MUST stay in editor!
    h.api.setActorChatOpen(false);
    h.toggle.focus();
    statusResponder = () => new Promise((r) => { resolveOpen = r; });
    h.toggle.click();
    h.editorInput.focus();
    resolveOpen({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 21 } });
    await h.flush();
    expect(h.doc.activeElement).toBe(h.editorInput);

    // 5. User pressed Retry -> focuses chat input when unlocked, unless focus moved elsewhere during check.
    statusResponder = () => Promise.reject(new Error('offline'));
    await h.api.checkChatVaultStatus();
    h.retryBtn.focus();
    let resolveRetry!: (v: any) => void;
    statusResponder = () => new Promise((r) => { resolveRetry = r; });
    h.retryBtn.click();
    resolveRetry({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 21 } });
    await h.flush();
    expect(h.doc.activeElement).toBe(h.input);

    statusResponder = () => Promise.reject(new Error('offline'));
    await h.api.checkChatVaultStatus();
    h.retryBtn.focus();
    statusResponder = () => new Promise((r) => { resolveRetry = r; });
    h.retryBtn.click();
    h.editorInput.focus();
    resolveRetry({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 21 } });
    await h.flush();
    expect(h.doc.activeElement).toBe(h.editorInput);

    // 6. User finished unlock prompt for agent -> focuses chat input, unless focus moved elsewhere during check.
    statusResponder = async () => ({ ok: true, vault: { initialized: true, locked: true, lockEpoch: 22 } });
    await h.api.checkChatVaultStatus();
    h.unlockBtn.focus();
    h.unlockBtn.click();
    await h.flush();
    expect(h.promptRoot.hidden).toBe(false);
    let resolveAfterUnlock!: (v: any) => void;
    statusResponder = () => new Promise((r) => { resolveAfterUnlock = r; });
    h.getPromptState().onUnlocked!();
    resolveAfterUnlock({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 22 } });
    await h.flush();
    expect(h.doc.activeElement).toBe(h.input);

    // Moving focus to editor during the post-unlock check keeps focus in editor.
    statusResponder = async () => ({ ok: true, vault: { initialized: true, locked: true, lockEpoch: 23 } });
    await h.api.checkChatVaultStatus();
    h.unlockBtn.focus();
    h.unlockBtn.click();
    await h.flush();
    statusResponder = () => new Promise((r) => { resolveAfterUnlock = r; });
    h.getPromptState().onUnlocked!();
    h.editorInput.focus();
    resolveAfterUnlock({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 23 } });
    await h.flush();
    expect(h.doc.activeElement).toBe(h.editorInput);

    // Unlocking via vault/state while an agent unlock prompt is open focuses chat input; share prompt restores editor focus.
    statusResponder = async () => ({ ok: true, vault: { initialized: true, locked: true, lockEpoch: 24 } });
    await h.api.checkChatVaultStatus();
    h.unlockBtn.focus();
    h.unlockBtn.click();
    await h.flush();
    statusResponder = async () => ({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 24 } });
    h.api.onMessage({ type: 'vault/state' }, {});
    await h.flush();
    expect(h.doc.activeElement).toBe(h.input);

    statusResponder = async () => ({ ok: true, vault: { initialized: true, locked: true, lockEpoch: 25 } });
    await h.api.checkChatVaultStatus();
    h.editorInput.focus();
    await h.api.openVaultPrompt({ promptScope: 'share' });
    expect(h.promptRoot.hidden).toBe(false);
    statusResponder = async () => ({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 25 } });
    h.getPromptState().onUnlocked!();
    await h.flush();
    expect(h.doc.activeElement).toBe(h.editorInput);
  });

  test('restored listener behavior: real Retry click, delayed unlock callback after second lock, and uncertain reply across lock', async () => {
    // 1. Real Retry button click drives checkChatVaultStatus through the real listener.
    let statusResponder: () => Promise<any> = async () => ({
      ok: true, vault: { initialized: true, locked: false, lockEpoch: 1 },
    });
    let resolveChat!: (v: any) => void;
    const h = await makeAppTabHarness({
      statusResponder: () => statusResponder(),
      chatResponder: () => new Promise((r) => { resolveChat = r; }),
    });
    await h.api.checkChatVaultStatus();
    h.input.value = 'Private draft';
    h.input.dispatch('input');

    // Fail a status check so Retry button becomes active.
    statusResponder = () => Promise.reject(new Error('worker-down'));
    await h.api.checkChatVaultStatus();
    expect(h.checkBox.hidden).toBe(false);
    expect(h.retryBtn.disabled).toBe(false);

    // Click Retry via the REAL button listener!
    let resolveRetry!: (v: any) => void;
    statusResponder = () => new Promise((r) => { resolveRetry = r; });
    const callsBeforeRetry = h.getStatusCalls();
    h.retryBtn.click();
    expect(h.getStatusCalls()).toBe(callsBeforeRetry + 1);
    expect(h.checkBox.hidden).toBe(true);
    expect(h.retryBtn.disabled).toBe(true);
    expect(h.messagesBox.hidden).toBe(true);
    expect(h.input.disabled).toBe(true);
    expect(h.sendBtn.disabled).toBe(true);
    resolveRetry({ ok: true, vault: { initialized: true, locked: true, lockEpoch: 2 } });
    await h.flush();
    expect(h.lockedBox.hidden).toBe(false);
    expect(h.compose.hidden).toBe(true);
    expect(h.input.value).toBe('');

    // 2. Delayed unlock callback after a second lock (driven via real Unlock button click + VaultGate onUnlocked):
    // Lock 1 -> click Unlock button -> prompt opens -> unlock 1 -> lock 2 -> delayed onUnlocked() runs -> MUST stay locked!
    statusResponder = async () => ({ ok: true, vault: { initialized: true, locked: true, lockEpoch: 2 } });
    h.unlockBtn.click();
    await h.flush();
    expect(h.promptRoot.hidden).toBe(false);
    const firstOnUnlocked = h.getPromptState().onUnlocked;
    expect(typeof firstOnUnlocked).toBe('function');

    // Unlock 1 closes prompt & restores draft.
    statusResponder = async () => ({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 2 } });
    h.api.onMessage({ type: 'vault/state' }, {});
    await h.flush();
    expect(h.promptRoot.hidden).toBe(true);
    expect(h.input.value).toBe('Private draft');

    // Second lock arrives BEFORE first prompt's delayed onUnlocked callback runs.
    statusResponder = async () => ({ ok: true, vault: { initialized: true, locked: true, lockEpoch: 3 } });
    h.api.onMessage({ type: 'vault/state' }, {});
    await h.flush();
    expect(h.lockedBox.hidden).toBe(false);
    expect(h.input.value).toBe('');
    expect(h.input.disabled).toBe(true);

    // Delayed onUnlocked from prompt 1 fires now -> MUST keep chat locked and empty!
    firstOnUnlocked!();
    await h.flush();
    expect(h.lockedBox.hidden).toBe(false);
    expect(h.compose.hidden).toBe(true);
    expect(h.input.value).toBe('');
    expect(h.input.disabled).toBe(true);

    // Also test delayed onUnlocked firing while the prompt is STILL open after a second lock (worker is locked):
    h.unlockBtn.click();
    await h.flush();
    expect(h.promptRoot.hidden).toBe(false);
    const secondOnUnlocked = h.getPromptState().onUnlocked;
    expect(typeof secondOnUnlocked).toBe('function');
    // Worker is locked at epoch 4; delayed onUnlocked invokes checkChatVaultStatus -> stays locked!
    statusResponder = async () => ({ ok: true, vault: { initialized: true, locked: true, lockEpoch: 4 } });
    secondOnUnlocked!();
    await h.flush();
    expect(h.lockedBox.hidden).toBe(false);
    expect(h.compose.hidden).toBe(true);
    expect(h.input.value).toBe('');
    expect(h.input.disabled).toBe(true);

    // Fresh unlock at epoch 4 restores draft cleanly!
    statusResponder = async () => ({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 4 } });
    h.api.onMessage({ type: 'vault/state' }, {});
    await h.flush();
    expect(h.input.value).toBe('Private draft');
    expect(h.input.disabled).toBe(false);

    // 3. Uncertain reply AND late success across a lock (driven via real Send button click & message listener):
    let epoch = 4;
    for (const [lateReply, expectBlocked] of [
      [{ ok: true, content: 'late success reply' }, false],
      [{ ok: false, error: 'vault-locked', outcomeKnown: false }, true],
    ] as const) {
      const callsBefore = h.getChatSendCalls();
      h.input.value = 'uncertain prompt';
      h.input.dispatch('input');
      const sendTasks = h.sendBtn.click();
      expect(h.getChatSendCalls()).toBe(callsBefore + 1);

      epoch += 1;
      statusResponder = async () => ({ ok: true, vault: { initialized: true, locked: true, lockEpoch: epoch } });
      h.api.onMessage({ type: 'vault/state' }, {});
      await h.flush();

      resolveChat(lateReply);
      await Promise.all(sendTasks);
      expect(h.lines).toEqual([]);
      expect(h.promptRoot.hidden).toBe(true);
      expect(h.input.value).toBe('');
      expect(h.compose.hidden).toBe(true);
      expect(h.lockedBox.hidden).toBe(false);
      expect(h.getChatSendCalls()).toBe(callsBefore + 1);

      // Unlocking in the new epoch leaves transcript and draft empty, never replays;
      // late success unblocks Send while an unknown outcome keeps Check status and Send blocked!
      statusResponder = async () => ({ ok: true, vault: { initialized: true, locked: false, lockEpoch: epoch } });
      h.api.onMessage({ type: 'vault/state' }, {});
      await h.flush();
      expect(h.input.value).toBe('');
      expect(h.input.disabled).toBe(expectBlocked);
      expect(h.sendBtn.disabled).toBe(expectBlocked);
      expect(h.checkDeliveryBtn.hidden).toBe(!expectBlocked);
      expect(h.lines).toEqual([]);
      expect(h.getChatSendCalls()).toBe(callsBefore + 1);
    }
  });

  test('app-tab opens join promptScope for room join and share promptScope for room publish-app', async () => {
    const source = await Bun.file('./extension/engine-tabs/app-tab/app-tab.js').text();
    const swCallBlock = source.slice(
      source.indexOf('swCall: async'),
      source.indexOf('storage: browser.storage.local'),
    );
    const scopes: string[] = [];
    const fn = runInNewContext(
      `({ ${swCallBlock} }).swCall`,
      {
        uiRuntime: { send: async () => ({ ok: false, error: 'vault-locked' }) },
        openVaultPrompt: (opts: { promptScope?: string }) => { scopes.push(opts.promptScope ?? ''); },
      },
    );
    await fn('dweb/base/room', { op: 'join', roomId: 'room-new' });
    await fn('dweb/base/room', { op: 'publish-app', appId: 'app-1' });
    expect(scopes).toEqual(['join', 'share']);
  });

  test('the actual Save banner keeps unknown first, then names JSON and lock refusals', async () => {
    const source = await Bun.file('./extension/engine-tabs/app-tab/app-tab.js').text();
    const show = source.slice(source.indexOf('const showSaveFailure ='), source.indexOf('const clearSaveFailure ='));
    const context = { saveStatus: { hidden: false }, saveReturnFocus: null, saveOutcomeUnknown: false,
      saveMessage: { textContent: '' }, saveRetry: { disabled: true, textContent: '' } };
    const run = runInNewContext(`${show}; showSaveFailure`, context);
    run('data/state.json', { code: 'app-file-invalid-json' });
    expect(context.saveMessage.textContent).toBe('data/state.json is not valid JSON, so it is not saved yet. Fix the JSON to save it.');
    run('index.html', { error: 'vault-locked' });
    expect(context.saveMessage.textContent).toContain('Unlock it in the Peerd panel, then retry.');
    expect(context.saveMessage.textContent).not.toContain('free browser storage');
    run('index.html', { error: 'vault-locked', outcomeKnown: false });
    expect(context.saveMessage.textContent).toContain('could not confirm');
    expect(context.saveRetry.textContent).toBe('Download edits');
    run('data/state.json', { code: 'app-file-invalid-json' });
    expect(context.saveMessage.textContent).toContain('could not confirm');
    expect(context.saveRetry.textContent).toBe('Download edits');
  });
  test('the consent sentence adds only missing final punctuation', async () => {
    const source = await Bun.file('./extension/engine-tabs/app-tab/consent-bar.js').text();
    const expression = /text\.textContent = (`[^\n]+`);/.exec(source)?.[1];
    expect(expression).toBeDefined();
    for (const detail of ['share this version.', 'install this App?', 'open this link!', 'join this room']) {
      expect(runInNewContext(expression!, { appName: 'Notes', detail }))
        .toBe(`“Notes” wants to ${detail}${/[.?!]$/.test(detail) ? '' : '.'}`);
    }
  });
  test('a saved code edit reopens the trusted host instead of rearming its retired bridge', async () => {
    const lifecycle = createDwebBridgeLifecycle();
    expect(lifecycle.isInvalidated()).toBe(false);
    lifecycle.allow();
    await lifecycle.dispose();
    expect(lifecycle.isInvalidated()).toBe(false);
    await lifecycle.invalidate();
    lifecycle.allow();
    expect(lifecycle.isInvalidated()).toBe(true);
    let recreated = false;
    await lifecycle.attach(async () => { recreated = true; return null; });
    expect(recreated).toBe(false);

    const host = await Bun.file('./extension/engine-tabs/app-tab/app-tab.js').text();
    const view = host.slice(host.indexOf('// When leaving edit mode,'));
    const flushAt = view.indexOf('await editorApi.flushSave?.()');
    const retiredAt = view.indexOf('dwebBridgeLifecycle.isInvalidated()');
    const reloadAt = view.indexOf('location.reload()');
    expect(flushAt).toBeGreaterThanOrEqual(0);
    expect(retiredAt).toBeGreaterThan(flushAt);
    expect(reloadAt).toBeGreaterThan(retiredAt);
    expect(view.indexOf('await actorAttachment.retry()')).toBeGreaterThan(reloadAt);
  });

  test('concurrent bridge attach and detach share one lifecycle', async () => {
    let releaseCreate!: () => void;
    let releaseLeave!: () => void;
    const creating = new Promise<void>((resolve) => { releaseCreate = resolve; });
    const leaving = new Promise<void>((resolve) => { releaseLeave = resolve; });
    let creates = 0;
    let disposes = 0;
    const lifecycle = createDwebBridgeLifecycle();
    lifecycle.allow();
    const create = async () => {
      await creating;
      creates += 1;
      return { dispose: async () => { disposes += 1; await leaving; } };
    };
    const firstAttach = lifecycle.attach(create);
    const secondAttach = lifecycle.attach(create);
    expect(secondAttach).toBe(firstAttach);
    releaseCreate();
    await firstAttach;
    expect(creates).toBe(1);

    const firstDispose = lifecycle.dispose();
    const secondDispose = lifecycle.dispose();
    expect(secondDispose).toBe(firstDispose);
    await Promise.resolve();
    expect(disposes).toBe(1);
    releaseLeave();
    await firstDispose;

    let retries = 0;
    const retained = createDwebBridgeLifecycle();
    retained.allow();
    await retained.attach(async () => ({
      dispose: async () => { if (++retries === 1) throw new Error('leave-failed'); },
    }));
    await expect(retained.invalidate()).rejects.toThrow('leave-failed');
    retained.allow();
    let recreated = false;
    await retained.attach(async () => { recreated = true; return null; });
    expect(recreated).toBe(false);
    await retained.invalidate();
    expect(retries).toBe(2);
  });

  test('authority invalidation bypasses a generic dispose that waits for a join', async () => {
    let disposeStarted!: () => void;
    let releaseDispose!: () => void;
    const started = new Promise<void>((resolve) => { disposeStarted = resolve; });
    const blocked = new Promise<void>((resolve) => { releaseDispose = resolve; });
    let invalidated = 0;
    const lifecycle = createDwebBridgeLifecycle();
    lifecycle.allow();
    await lifecycle.attach(async () => ({
      dispose: async () => { disposeStarted(); await blocked; },
      invalidate: async () => { invalidated += 1; },
    }));
    const disposing = lifecycle.dispose();
    await started;
    await lifecycle.invalidate();
    expect(invalidated).toBe(1);
    releaseDispose();
    await disposing;

    let fallbackDispose = 0;
    const synchronous = createDwebBridgeLifecycle();
    synchronous.allow();
    await synchronous.attach(async () => ({
      dispose: () => { fallbackDispose += 1; },
      invalidate: () => { invalidated += 1; },
    }));
    await synchronous.invalidate();
    expect(fallbackDispose).toBe(0);
  });

  test('document loss retires authority after a lost page leave and a cold worker', async () => {
    const tracker = await Bun.file('./extension/background/app-tab-tracker.js').text();
    const worker = await Bun.file('./extension/background/kernel-turn-authority-adapter.js').text();
    const authority = await Bun.file('./extension/background/app-dweb-authority.js').text();
    expect(tracker).toContain('const retireDwebTab = dwebAuthority.retire');
    expect(authority).toContain('await purgeOwners(appId, next)');
    expect(worker).toContain('retireAppDweb(instanceId, tabId)');
    expect(worker).toContain("engineLiveness.findByTab('app', tabId)");
    expect(worker).toContain('retireAppDweb(entry.id, tabId)');
    expect(worker).toContain("change?.discarded === true || typeof change?.url === 'string'");
    expect(worker).toContain('await appRetirements.get(sender.tab.id)');
    expect(worker).toContain('retireAppDocument(tabId, change.url, trackedAppId)');
    expect(worker).toContain('await retireAppDweb(appId, tabId)');
    expect(worker).toContain('await trackAppRetirement(tabId, () => retireAppDweb(appId, tabId))');
  });

  test('the host binds owner from its URL, exposes retry, and never delivers owner to App launch data', async () => {
    const source = await Bun.file('./extension/engine-tabs/app-tab/app-tab.js').text();
    const html = await Bun.file('./extension/engine-tabs/app-tab/index.html').text();
    expect(source).toContain("const ownerSessionId = hashParams.get('owner')");
    expect(source).toContain('makeAppActorAttachRecovery');
    expect(source).toContain('request: (type) => uiRuntime.send({ type, appId, ownerSessionId })');
    expect(source).toContain('await actorAttachment.start()');
    expect(source).toContain('await actorAttachment.retry()');
    expect(source).toContain("actorRetry.textContent = unknown ? 'Check status' : 'Try again'");
    expect(source).toContain('Check status before reopening the app.');
    expect(source).toContain('launch: launchParams');
    expect(source).not.toContain('launch: { ...launchParams, ownerSessionId }');
    expect(html).toContain('id="actor-retry"');
  });

  test('the App tab owns the direct actor conversation while App code can only reveal it', async () => {
    const host = await Bun.file('./extension/engine-tabs/app-tab/app-tab.js').text();
    const html = await Bun.file('./extension/engine-tabs/app-tab/index.html').text();
    const runner = await Bun.file('./extension/engine-tabs/app-tab/runner.html').text();
    const attachIndex = host.indexOf('await actorAttachment.start()');
    const directRouteIndex = host.indexOf("type: 'app/actor-chat'");
    expect(attachIndex).toBeGreaterThan(-1);
    expect(directRouteIndex).toBeGreaterThan(-1);
    expect(html).toContain('id="actor-chat-drawer"');
    expect(html).toContain('Direct chat for this app');
    expect(host).toContain("message.textContent = text");
    expect(host).toContain('if (failure?.outcomeKnown === false) {');
    expect(host).toContain('chat.deliveryUnconfirmed = true;');
    expect(html).toContain('id="actor-chat-unlock"');
    expect(html).toContain('Could not check whether your agent is unlocked.');
    expect(html).not.toContain('Unlock your agent to chat with this app.');
    expect(html).not.toContain('actor-chat-locked-msg');
    expect(html).toContain('id="actor-chat-input" maxlength="12000" placeholder="Ask about this app, its data, or a change you want…" disabled');
    expect(html).toContain('id="actor-chat-send" class="primary" type="button" disabled');
    expect(host).toContain('Delivery unconfirmed. Check status before sending again.');
    expect(host).toContain('makeUiRuntimeClient({ browser })');
    expect(host).not.toContain('browser.runtime.sendMessage');
    expect(host).not.toContain('message.innerHTML =');

    const agentApiStart = runner.indexOf('const agentApi = Object.freeze({');
    const peerdGlobalStart = runner.indexOf("Object.defineProperty(window, 'peerd'", agentApiStart);
    const agentApi = runner.slice(agentApiStart, peerdGlobalStart);
    expect(agentApi).toContain('open()');
    expect(agentApi).toContain('navigator.userActivation?.isActive');
    expect(agentApi).toContain("{ peerd: 'app:agent:open' }");
    expect(agentApi).toContain('expose(definition)');
    expect(agentApi).not.toContain('request(');
    expect(agentApi).not.toContain('provider');
  });

  test('edit mode replaces the runner and manifest runtime methods gate playtesting', async () => {
    const source = await Bun.file('./extension/engine-tabs/app-tab/app-tab.js').text();
    for (const expected of [
      "mode !== 'render' || runnerPhase !== 'delivered'", "appMeta?.agent?.runtime?.includes('observe')",
      "appMeta?.agent?.runtime?.includes('act')", "rejectAgentCalls('app_runtime_suspended_for_editing')",
      'pendingAppDataRequests.add(pending)', 'appMeta = null;',
    ]) expect(source).toContain(expected);
    expect(source).toMatch(/frame.src = 'about:blank';\s+await Promise.allSettled\(pendingAppDataRequests\)/);
  });

  test('a timed-out runner generation poisons queued work and requests replacement', async () => {
    const runner = await Bun.file('./extension/engine-tabs/app-tab/runner.html').text();
    const host = await Bun.file('./extension/engine-tabs/app-tab/app-tab.js').text();
    expect(runner).toContain('let agentRuntimePoisoned = false');
    expect(runner).toContain('if (agentRuntimePoisoned)');
    expect(runner).toContain('agentRuntimePoisoned = true');
    expect(runner).toContain("poisoned: request.op === 'act' || error?.poisoned === true");
    expect(host).toContain('recoverPoisonedRunner()');
  });

  test('the sandbox announces its exact generation before receiving a channel', async () => {
    const runner = await Bun.file('./extension/engine-tabs/app-tab/runner.html').text();
    const host = await Bun.file('./extension/engine-tabs/app-tab/app-tab.js').text();
    expect(runner).toContain("type: 'runner-loaded', generation: location.hash.slice(1)");
    expect(host).toContain("e.data?.type === 'runner-loaded'");
    expect(host).toContain("e.data.generation === String(runnerGeneration)");
    expect(host).toContain("if (runnerPhase === 'awaiting-ready') return;");
    expect(host).not.toContain('expectingRunnerLoad');
  });

  test('every rejected post-dispatch act is unknown and retires its runner generation', async () => {
    const runner = await Bun.file('./extension/engine-tabs/app-tab/runner.html').text();
    const host = await Bun.file('./extension/engine-tabs/app-tab/app-tab.js').text();
    expect(host).toContain("const postDispatchActFailure = pending.op === 'act'");
    expect(host).toContain("? { outcomeKnown: false, outcomeKind: 'transport-lost' }");
    expect(host).toContain('if (outcomeUnknown) recoverPoisonedRunner()');
    expect(runner).toContain("if (request.op === 'act') agentRuntimePoisoned = true");
    expect(runner).toContain("poisoned: request.op === 'act' || error?.poisoned === true");
  });

  test('B27: app chat drawer uses plain app naming and offers an in-drawer status check when delivery is uncertain', async () => {
    const html = await Bun.file('./extension/engine-tabs/app-tab/index.html').text();
    const host = await Bun.file('./extension/engine-tabs/app-tab/app-tab.js').text();
    const errorDisplay = await Bun.file('./extension/sidepanel/error-display.js').text();
    // Plain app naming: no internal actor/scope wording in user-facing drawer markup or status.
    expect(html).not.toContain('App actor');
    expect(html).not.toContain("Message this App's actor");
    expect(html).not.toContain('scoped to this app');
    expect(html).toContain('id="actor-chat-check-delivery"');
    expect(host).not.toContain('inspect the actor in Peerd');
    expect(host).not.toContain('Inspect its transcript in Peerd');
    expect(host).not.toContain('Actor is working');
    expect(errorDisplay).not.toContain('Actor recovery');
    expect(host).toContain("actorChatName.textContent = appMeta.name || 'App chat'");

    // Exercise the actual drawer status check flow: resend stays blocked while pending, unknown,
    // or when a replied status lacks a matching operationId, then resolves once checkOnly reports
    // replied with the matching operationId.
    let phase: 'timeout' | 'pending' | 'unknown' | 'replied-no-id' | 'replied-wrong-id' | 'replied' = 'timeout';
    const seenMessages: any[] = [];
    const h = await makeAppTabHarness({
      chatResponder: async (msg: any) => {
        seenMessages.push(msg);
        if (phase === 'timeout') return { ok: false, outcomeKnown: false, code: 'app-actor-chat-timeout' };
        if (phase === 'pending') return { ok: false, outcomeKnown: false, status: 'pending', retryable: false };
        if (phase === 'unknown') return { ok: false, outcomeKnown: false, status: 'unknown', retryable: false };
        if (phase === 'replied-no-id') return { ok: true, outcomeKnown: true, status: 'replied', content: 'Unmatched reply without ID' };
        if (phase === 'replied-wrong-id') return { ok: true, outcomeKnown: true, status: 'replied', operationId: 'other-operation-id', content: 'Unmatched reply wrong ID' };
        return { ok: true, outcomeKnown: true, status: 'replied', operationId: msg.operationId, content: 'Confirmed app reply' };
      },
    });
    await h.api.checkChatVaultStatus();
    h.input.value = 'Update the summary';
    await h.api.sendActorChatMessage();
    expect(h.input.disabled).toBe(true);
    expect(h.sendBtn.disabled).toBe(true);
    expect(h.checkDeliveryBtn.hidden).toBe(false);
    expect(h.checkDeliveryBtn.disabled).toBe(false);

    phase = 'pending';
    await h.api.checkActorChatDelivery();
    expect(seenMessages.at(-1)?.checkOnly).toBe(true);
    expect(seenMessages.at(-1)?.message).toBeUndefined();
    expect(h.input.disabled).toBe(true);
    expect(h.sendBtn.disabled).toBe(true);

    // Unknown outcome keeps Send blocked, does NOT restore draft, and offers plain recovery guidance without reload advice.
    phase = 'unknown';
    await h.api.checkActorChatDelivery();
    expect(h.input.disabled).toBe(true);
    expect(h.sendBtn.disabled).toBe(true);
    expect(h.input.value).toBe('');
    expect(h.lines.at(-1)?.textContent).not.toMatch(/reload/i);
    expect(h.lines.at(-1)?.textContent).toContain('Sending stays paused until a final result arrives.');

    // A successful status reply WITHOUT an operationId or with a DIFFERENT operationId must NOT unblock Send.
    for (const badPhase of ['replied-no-id', 'replied-wrong-id'] as const) {
      phase = badPhase;
      await h.api.checkActorChatDelivery();
      expect(h.input.disabled).toBe(true);
      expect(h.sendBtn.disabled).toBe(true);
      expect(h.checkDeliveryBtn.hidden).toBe(false);
      expect(h.input.value).toBe('');
      expect(h.lines.at(-1)?.textContent).not.toContain('Unmatched reply');
    }

    phase = 'replied';
    await h.api.checkActorChatDelivery();
    expect(h.input.disabled).toBe(false);
    expect(h.sendBtn.disabled).toBe(false);
    expect(h.checkDeliveryBtn.hidden).toBe(true);
    expect(h.lines.at(-1)?.textContent).toBe('Confirmed app reply');
  });

  test('B27: Check status without a matching failed receipt (startup failure, locked vault, wrong op ID) keeps Send blocked and draft unrestored; plain attach copy', async () => {
    const html = await Bun.file('./extension/engine-tabs/app-tab/index.html').text();
    const host = await Bun.file('./extension/engine-tabs/app-tab/app-tab.js').text();
    expect(host).not.toContain('Recheck actor');
    expect(host).not.toContain('Retry actor');
    expect(host).not.toContain('Recheck the exact attachment');
    expect(html).not.toContain('Retry actor');

    let nextReply: any = { ok: false, outcomeKnown: false, code: 'app-actor-chat-timeout' };
    let sentOperationId = '';
    const h = await makeAppTabHarness({
      chatResponder: async (msg: any) => {
        if (!msg.checkOnly && typeof msg.operationId === 'string') sentOperationId = msg.operationId;
        return typeof nextReply === 'function' ? nextReply(msg) : nextReply;
      },
    });
    await h.api.checkChatVaultStatus();
    h.input.value = 'Keep blocked until matching receipt';
    await h.api.sendActorChatMessage();
    expect(sentOperationId.length).toBeGreaterThan(0);
    expect(h.input.disabled).toBe(true);
    expect(h.sendBtn.disabled).toBe(true);
    expect(h.checkDeliveryBtn.hidden).toBe(false);

    // 1. Startup failure during Check status has outcomeKnown: true for the check, but NO delivery receipt.
    nextReply = {
      ok: false,
      error: 'Peerd is still starting up.',
      code: 'kernel-executable-runtime-load-failed',
      outcomeKnown: true,
      phase: 'startup',
      retryable: true,
    };
    await h.api.checkActorChatDelivery();
    expect(h.input.disabled).toBe(true);
    expect(h.sendBtn.disabled).toBe(true);
    expect(h.checkDeliveryBtn.hidden).toBe(false);
    expect(h.input.value).toBe('');
    expect(h.lines.at(-1)?.textContent).not.toContain('did not go through');

    // 2. Locked vault during Check status also has outcomeKnown: true with NO delivery receipt.
    nextReply = { ok: false, error: 'vault-locked', outcomeKnown: true };
    await h.api.checkActorChatDelivery();
    expect(h.input.disabled).toBe(true);
    expect(h.sendBtn.disabled).toBe(true);
    expect(h.checkDeliveryBtn.hidden).toBe(false);
    expect(h.input.value).toBe('');
    expect(h.lines.at(-1)?.textContent).not.toContain('did not go through');

    // 3. Failed receipt without an operationId or for a DIFFERENT operationId must not restore this draft.
    for (const unmatchedFailed of [
      { ok: false, outcomeKnown: true, status: 'failed' },
      { ok: false, outcomeKnown: true, status: 'failed', operationId: 'other-operation-id' },
    ]) {
      nextReply = unmatchedFailed;
      await h.api.checkActorChatDelivery();
      expect(h.input.disabled).toBe(true);
      expect(h.sendBtn.disabled).toBe(true);
      expect(h.checkDeliveryBtn.hidden).toBe(false);
      expect(h.input.value).toBe('');
    }

    // 4. Only a matching failed receipt for THIS operationId restores the draft and re-enables Send.
    nextReply = { ok: false, outcomeKnown: true, status: 'failed', operationId: sentOperationId };
    await h.api.checkActorChatDelivery();
    expect(h.input.disabled).toBe(false);
    expect(h.sendBtn.disabled).toBe(false);
    expect(h.checkDeliveryBtn.hidden).toBe(true);
    expect(h.input.value).toBe('Keep blocked until matching receipt');
    expect(h.lines.at(-1)?.textContent).toContain('Your draft was restored.');
  });

  test('B27: vault/state lock and unlock keep Check status, operation ID, and send block while clearing transcript until a matching receipt arrives', async () => {
    let locked = false;
    let lockEpoch = 1;
    let messageActorCalls = 0;
    let resolveActorDelivery!: (reply: any) => void;
    const handler = makeAppActorChatHandler({
      isTrustedSender: () => true,
      isVaultLocked: () => locked,
      appTabTracker: {
        parseIdFromUrl: () => 'app-1',
        parseOwnerFromUrl: () => 'owner-1',
        getTabId: () => 42,
        getOwnedTabId: () => 42,
      },
      ensureAppActorBinding: async () => 'actor-session-1',
      sessions: { get: async () => ({ parentSessionId: 'owner-1' }) },
      messageActor: () => {
        messageActorCalls += 1;
        return new Promise((resolve) => { resolveActorDelivery = resolve; });
      },
      timeoutMs: 15,
    });
    const sender = { tab: { id: 42, url: 'chrome-extension://ext/engine-tabs/app-tab/index.html#app-1?owner=owner-1' } };
    const seenChecks: any[] = [];
    const h = await makeAppTabHarness({
      statusResponder: async () => ({ ok: true, vault: { initialized: true, locked, lockEpoch } }),
      chatResponder: async (msg: any) => {
        if (msg.checkOnly) seenChecks.push(msg);
        return handler(msg, sender);
      },
    });
    await h.api.checkChatVaultStatus();

    // 1. Time out a send while unlocked: messageActor runs once, receipt stays pending.
    h.input.value = 'Apply the budget change once';
    await h.api.sendActorChatMessage();
    expect(messageActorCalls).toBe(1);
    expect(h.input.disabled).toBe(true);
    expect(h.sendBtn.disabled).toBe(true);
    expect(h.checkDeliveryBtn.hidden).toBe(false);
    expect(h.lines.length).toBeGreaterThan(0);

    // 2. Lock the vault and click Check status while locked (before lock event arrives).
    locked = true;
    lockEpoch = 2;
    await h.api.checkActorChatDelivery();
    const opIdBeforeLock = seenChecks.at(-1)?.operationId;
    expect(typeof opIdBeforeLock).toBe('string');
    expect(h.input.disabled).toBe(true);
    expect(h.sendBtn.disabled).toBe(true);
    expect(h.checkDeliveryBtn.hidden).toBe(false);

    // 3. Deliver vault/state lock event: private transcript is cleared, locked UI shows.
    h.api.onMessage({ type: 'vault/state' }, {});
    await h.flush();
    expect(h.lockedBox.hidden).toBe(false);
    expect(h.lines).toEqual([]);

    // 4. Deliver vault/state unlock event: transcript remains cleared, Check status stays available,
    // and Send stays blocked. Typing the same text again must NOT call messageActor a second time.
    locked = false;
    h.api.onMessage({ type: 'vault/state' }, {});
    await h.flush();
    expect(h.lockedBox.hidden).toBe(true);
    expect(h.lines).toEqual([]);
    expect(h.checkDeliveryBtn.hidden).toBe(false);
    expect(h.checkDeliveryBtn.disabled).toBe(false);
    expect(h.input.disabled).toBe(true);
    expect(h.sendBtn.disabled).toBe(true);
    h.input.value = 'Apply the budget change once';
    await h.api.sendActorChatMessage();
    expect(messageActorCalls).toBe(1);

    // 5. Checking status after unlock queries the SAME operationId and stays blocked while pending.
    await h.api.checkActorChatDelivery();
    expect(seenChecks.at(-1)?.operationId).toBe(opIdBeforeLock);
    expect(h.input.disabled).toBe(true);
    expect(h.sendBtn.disabled).toBe(true);
    expect(h.checkDeliveryBtn.hidden).toBe(false);
    expect(messageActorCalls).toBe(1);

    // 6. Once the matching receipt settles as delivered, Check status resolves and re-enables Send.
    resolveActorDelivery({ ok: true, content: 'Budget updated once' });
    await h.flush();
    await h.api.checkActorChatDelivery();
    expect(seenChecks.at(-1)?.operationId).toBe(opIdBeforeLock);
    expect(h.input.disabled).toBe(false);
    expect(h.sendBtn.disabled).toBe(false);
    expect(h.checkDeliveryBtn.hidden).toBe(true);
    expect(h.lines.at(-1)?.textContent).toBe('Budget updated once');
    expect(messageActorCalls).toBe(1);
  });

  test('B27: lock before send timeout (timeout while locked, during vault check, or after unlock) preserves operation ID and blocks duplicates until matching receipt', async () => {
    for (const order of ['timeout-while-locked', 'timeout-during-check', 'timeout-after-unlock'] as const) {
      let locked = false;
      let lockEpoch = 1;
      let messageActorCalls = 0;
      let resolveActorDelivery!: (reply: any) => void;
      let actorStarted!: () => void;
      const startedPromise = new Promise<void>((resolve) => { actorStarted = resolve; });
      const parseIdFromUrl = (url?: string) => {
        if (typeof url !== 'string') return null;
        const hashIdx = url.indexOf('#');
        if (hashIdx < 0) return null;
        return url.slice(hashIdx + 1).split(/[?&]/)[0] || null;
      };
      const parseOwnerFromUrl = (url?: string) => {
        if (typeof url !== 'string') return null;
        const query = url.split('#', 2)[1]?.split('?', 2)[1] ?? '';
        return new URLSearchParams(query).get('owner') || null;
      };
      const handler = makeAppActorChatHandler({
        isTrustedSender: () => true,
        isVaultLocked: () => locked,
        appTabTracker: {
          parseIdFromUrl,
          parseOwnerFromUrl,
          getTabId: (id: string) => id === 'app-1' ? 42 : null,
          getOwnedTabId: (id: string, root: string) => id === 'app-1' && root === 'owner-1' ? 42 : null,
        },
        ensureAppActorBinding: async () => 'actor-session-1',
        sessions: { get: async () => ({ parentSessionId: 'owner-1' }) },
        messageActor: () => {
          messageActorCalls += 1;
          actorStarted();
          return new Promise((resolve) => { resolveActorDelivery = resolve; });
        },
        timeoutMs: 40,
      });
      const sender = { tab: { id: 42, url: 'chrome-extension://ext/engine-tabs/app-tab/index.html#app-1?owner=owner-1' } };
      let sendOpId = '';
      const seenChecks: any[] = [];
      let statusOverride: (() => Promise<any>) | null = null;
      let checkReplyOverride: ((msg: any) => any) | null = null;
      const h = await makeAppTabHarness({
        statusResponder: () => statusOverride
          ? statusOverride()
          : Promise.resolve({ ok: true, vault: { initialized: true, locked, lockEpoch } }),
        chatResponder: async (msg: any) => {
          if (msg.checkOnly) {
            seenChecks.push(msg);
            if (checkReplyOverride) return checkReplyOverride(msg);
          } else if (typeof msg.operationId === 'string') {
            sendOpId = msg.operationId;
          }
          return handler(msg, sender);
        },
      });
      await h.api.checkChatVaultStatus();

      // Start the send and wait until messageActor has actually begun running.
      h.input.value = 'Transfer once';
      const sendTask = h.api.sendActorChatMessage();
      await startedPromise;
      expect(messageActorCalls).toBe(1);
      expect(sendOpId.length).toBeGreaterThan(0);

      if (order === 'timeout-while-locked') {
        locked = true;
        lockEpoch = 2;
        h.api.onMessage({ type: 'vault/state' }, {});
        await h.flush();
        expect(h.lockedBox.hidden).toBe(false);
        expect(h.lines).toEqual([]);

        // Wait for the send timeout while locked.
        await sendTask;
        expect(h.lines).toEqual([]);

        // Unlock after the timeout: transcript stays empty, Check status stays, Send stays blocked.
        locked = false;
        h.api.onMessage({ type: 'vault/state' }, {});
        await h.flush();
      } else if (order === 'timeout-during-check') {
        let resolveVaultCheck!: (v: any) => void;
        statusOverride = () => new Promise((resolve) => { resolveVaultCheck = resolve; });
        h.api.onMessage({ type: 'vault/state' }, {});

        // Wait for the send timeout while the vault check is still pending.
        await sendTask;

        // Vault check resolves to a new lock epoch (unlocked).
        locked = false;
        lockEpoch = 2;
        statusOverride = null;
        resolveVaultCheck({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 2 } });
        await h.flush();
      } else {
        // Lock, then unlock BEFORE the send timeout fires.
        locked = true;
        lockEpoch = 2;
        h.api.onMessage({ type: 'vault/state' }, {});
        await h.flush();
        expect(h.lockedBox.hidden).toBe(false);
        expect(h.lines).toEqual([]);

        locked = false;
        h.api.onMessage({ type: 'vault/state' }, {});
        await h.flush();
        // Even before timeout fires, Send must already be blocked so no duplicate can start.
        expect(h.input.disabled).toBe(true);
        expect(h.sendBtn.disabled).toBe(true);
        expect(h.checkDeliveryBtn.hidden).toBe(true);
        expect(h.lines).toEqual([]);
        h.input.value = 'Transfer once';
        await h.api.sendActorChatMessage();
        expect(messageActorCalls).toBe(1);

        // Now wait for the send timeout AFTER unlock.
        await sendTask;
      }

      // In all three orders: transcript is cleared, Check status is visible, Send stays blocked,
      // and attempting to send the same text again does NOT call messageActor a second time.
      expect(h.lockedBox.hidden).toBe(true);
      expect(h.lines).toEqual([]);
      expect(h.checkDeliveryBtn.hidden).toBe(false);
      expect(h.checkDeliveryBtn.disabled).toBe(false);
      expect(h.input.disabled).toBe(true);
      expect(h.sendBtn.disabled).toBe(true);
      expect(h.status.textContent).toBe('Delivery unconfirmed. Check status before sending again.');
      h.input.value = 'Transfer once';
      await h.api.sendActorChatMessage();
      expect(messageActorCalls).toBe(1);

      // Status reply without an operationId or with a different operationId must NEVER unblock Send or restore draft.
      for (const badReply of [
        { ok: true, outcomeKnown: true, status: 'replied', content: 'Forged reply without ID' },
        { ok: true, outcomeKnown: true, status: 'replied', operationId: 'different-op-id', content: 'Forged reply wrong ID' },
        { ok: false, outcomeKnown: true, status: 'failed' },
        { ok: false, outcomeKnown: true, status: 'failed', operationId: 'different-op-id' },
      ]) {
        checkReplyOverride = () => badReply;
        await h.api.checkActorChatDelivery();
        expect(seenChecks.at(-1)?.operationId).toBe(sendOpId);
        expect(h.input.disabled).toBe(true);
        expect(h.sendBtn.disabled).toBe(true);
        expect(h.checkDeliveryBtn.hidden).toBe(false);
        expect(h.input.value).toBe('');
      }
      checkReplyOverride = null;

      // Real handler check while still pending keeps Send blocked with the original operationId.
      await h.api.checkActorChatDelivery();
      expect(seenChecks.at(-1)?.operationId).toBe(sendOpId);
      expect(h.input.disabled).toBe(true);
      expect(h.sendBtn.disabled).toBe(true);
      expect(messageActorCalls).toBe(1);

      // Only once the real matching receipt settles does Check status unblock Send.
      resolveActorDelivery({ ok: true, content: `Confirmed once (${order})` });
      await h.flush();
      await h.api.checkActorChatDelivery();
      expect(seenChecks.at(-1)?.operationId).toBe(sendOpId);
      expect(h.input.disabled).toBe(false);
      expect(h.sendBtn.disabled).toBe(false);
      expect(h.checkDeliveryBtn.hidden).toBe(true);
      expect(h.lines.at(-1)?.textContent).toBe(`Confirmed once (${order})`);
      expect(messageActorCalls).toBe(1);
    }
  });

  test('B27 follow-up: fresh drawer after reload recovers pending, unknown and late-success sends without calling messageActor twice, isolated by app and owner', async () => {
    const parseIdFromUrl = (url?: string) => {
      if (typeof url !== 'string') return null;
      const hashIdx = url.indexOf('#');
      if (hashIdx < 0) return null;
      return url.slice(hashIdx + 1).split(/[?&]/)[0] || null;
    };
    const parseOwnerFromUrl = (url?: string) => {
      if (typeof url !== 'string') return null;
      const query = url.split('#', 2)[1]?.split('?', 2)[1] ?? '';
      return new URLSearchParams(query).get('owner') || null;
    };

    for (const outcome of ['pending', 'unknown', 'late-success-after-reload', 'late-success-before-reload'] as const) {
      const store = new Map<string, any>();
      const sessionCache = {
        sessionGet: async (key: string) => {
          const v = store.get(key);
          return v === undefined ? undefined : structuredClone(v);
        },
        sessionSet: async (key: string, value: any) => { store.set(key, structuredClone(value)); },
      };
      const liveTabs = new Map<string, { tabId: number; ownerRoot: string }>([
        ['app-1', { tabId: 42, ownerRoot: 'owner-1' }],
        ['app-2', { tabId: 43, ownerRoot: 'owner-1' }],
      ]);
      let messageActorCalls = 0;
      let resolveDelivery!: (value: any) => void;
      let rejectDelivery!: (err: Error) => void;
      const handler = makeAppActorChatHandler({
        isTrustedSender: () => true,
        isVaultLocked: () => false,
        appTabTracker: {
          parseIdFromUrl,
          parseOwnerFromUrl,
          getTabId: (id: string) => liveTabs.get(id)?.tabId ?? null,
          getOwnedTabId: (id: string, root: string) => (
            liveTabs.get(id)?.ownerRoot === root ? liveTabs.get(id)!.tabId : null
          ),
        },
        ensureAppActorBinding: async (id: string, owner: string) => `actor:${id}:${owner}`,
        sessions: { get: async (actorId: string) => ({ parentSessionId: actorId.split(':')[2] }) },
        sessionCache,
        messageActor: () => {
          messageActorCalls += 1;
          return new Promise((resolve, reject) => {
            resolveDelivery = resolve;
            rejectDelivery = reject;
          });
        },
        timeoutMs: 25,
      });

      const sender1 = { tab: { id: 42, url: 'chrome-extension://ext/engine-tabs/app-tab/index.html#app-1?owner=owner-1' } };
      const seenChecks: any[] = [];
      let sentOpId = '';
      const mountDrawer = (appId: string, sender: any) => makeAppTabHarness({
        appId,
        forwardRecoverToChat: true,
        statusResponder: async () => ({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 1 } }),
        chatResponder: async (msg: any) => {
          if (msg.checkOnly && !msg.recoverPending) seenChecks.push(msg);
          if (!msg.checkOnly && typeof msg.operationId === 'string') sentOpId = msg.operationId;
          return handler(msg, sender);
        },
      });

      // First drawer sends "Transfer once" and times out.
      const h1 = await mountDrawer('app-1', sender1);
      await h1.api.checkChatVaultStatus();
      h1.input.value = 'Transfer once';
      await h1.api.sendActorChatMessage();
      expect(messageActorCalls).toBe(1);
      expect(sentOpId.length).toBeGreaterThan(0);
      expect(h1.input.disabled).toBe(true);
      expect(h1.sendBtn.disabled).toBe(true);
      expect(h1.checkDeliveryBtn.hidden).toBe(false);

      if (outcome === 'unknown') {
        rejectDelivery(new Error('transport lost after dispatch'));
        await h1.flush();
        await h1.api.checkActorChatDelivery();
        expect(h1.lines.at(-1)?.textContent).not.toMatch(/reload/i);
      } else if (outcome === 'late-success-before-reload') {
        resolveDelivery({ ok: true, content: 'Transferred once before reload' });
        await h1.flush();
      } else {
        await h1.api.checkActorChatDelivery();
        expect(h1.input.disabled).toBe(true);
      }

      // Simulate tab reload: pagehide on old drawer, then fresh drawer against the SAME handler.
      h1.win.dispatch('pagehide');
      const h2 = await mountDrawer('app-1', sender1);
      await h2.api.checkChatVaultStatus();

      // Fresh drawer must recover the unresolved op BEFORE enabling Send, keep transcript empty, and show Check status.
      expect(h2.input.disabled).toBe(true);
      expect(h2.sendBtn.disabled).toBe(true);
      expect(h2.checkDeliveryBtn.hidden).toBe(false);
      expect(h2.checkDeliveryBtn.disabled).toBe(false);
      expect(h2.lines).toEqual([]);
      expect(JSON.stringify(store.get('appActorChatPending.v1') ?? {})).not.toContain('Transfer once');

      // Different app (app-2, same owner) must NOT see the pending record.
      const senderApp2 = { tab: { id: 43, url: 'chrome-extension://ext/engine-tabs/app-tab/index.html#app-2?owner=owner-1' } };
      const hOtherApp = await mountDrawer('app-2', senderApp2);
      await hOtherApp.api.checkChatVaultStatus();
      expect(hOtherApp.input.disabled).toBe(false);
      expect(hOtherApp.sendBtn.disabled).toBe(false);
      expect(hOtherApp.checkDeliveryBtn.hidden).toBe(true);

      // Different owner on app-1 must NOT see the pending record.
      liveTabs.set('app-1', { tabId: 42, ownerRoot: 'owner-2' });
      const senderOtherOwner = { tab: { id: 42, url: 'chrome-extension://ext/engine-tabs/app-tab/index.html#app-1?owner=owner-2' } };
      const hOtherOwner = await mountDrawer('app-1', senderOtherOwner);
      await hOtherOwner.api.checkChatVaultStatus();
      expect(hOtherOwner.input.disabled).toBe(false);
      expect(hOtherOwner.sendBtn.disabled).toBe(false);
      expect(hOtherOwner.checkDeliveryBtn.hidden).toBe(true);
      liveTabs.set('app-1', { tabId: 42, ownerRoot: 'owner-1' });

      // Attempting to send the same text in the reloaded drawer must NOT call messageActor a second time.
      h2.input.value = 'Transfer once';
      await h2.api.sendActorChatMessage();
      expect(messageActorCalls).toBe(1);

      if (outcome === 'pending') {
        await h2.api.checkActorChatDelivery();
        expect(seenChecks.at(-1)?.operationId).toBe(sentOpId);
        expect(h2.input.disabled).toBe(true);
        expect(h2.sendBtn.disabled).toBe(true);
        expect(messageActorCalls).toBe(1);

        resolveDelivery({ ok: true, content: 'Transferred once after pending check' });
        await h2.flush();
        await h2.api.checkActorChatDelivery();
        expect(h2.input.disabled).toBe(false);
        expect(h2.sendBtn.disabled).toBe(false);
        expect(h2.checkDeliveryBtn.hidden).toBe(true);
        expect(h2.lines.at(-1)?.textContent).toBe('Transferred once after pending check');
        expect(messageActorCalls).toBe(1);
      } else if (outcome === 'unknown') {
        await h2.api.checkActorChatDelivery();
        expect(seenChecks.at(-1)?.operationId).toBe(sentOpId);
        expect(h2.input.disabled).toBe(true);
        expect(h2.sendBtn.disabled).toBe(true);
        expect(h2.checkDeliveryBtn.hidden).toBe(false);
        expect(h2.lines.at(-1)?.textContent).not.toMatch(/reload/i);
        expect(messageActorCalls).toBe(1);
      } else if (outcome === 'late-success-after-reload') {
        resolveDelivery({ ok: true, content: 'Transferred once after reload' });
        await h2.flush();
        // Still blocked until Check status fetches the matching final receipt; no duplicate send.
        h2.input.value = 'Transfer once';
        await h2.api.sendActorChatMessage();
        expect(messageActorCalls).toBe(1);

        await h2.api.checkActorChatDelivery();
        expect(seenChecks.at(-1)?.operationId).toBe(sentOpId);
        expect(h2.input.disabled).toBe(false);
        expect(h2.sendBtn.disabled).toBe(false);
        expect(h2.checkDeliveryBtn.hidden).toBe(true);
        expect(h2.lines.at(-1)?.textContent).toBe('Transferred once after reload');
        expect(messageActorCalls).toBe(1);
      } else {
        // late-success-before-reload: Check status delivers the matching final receipt and unblocks.
        await h2.api.checkActorChatDelivery();
        expect(seenChecks.at(-1)?.operationId).toBe(sentOpId);
        expect(h2.input.disabled).toBe(false);
        expect(h2.sendBtn.disabled).toBe(false);
        expect(h2.checkDeliveryBtn.hidden).toBe(true);
        expect(h2.lines.at(-1)?.textContent).toBe('Transferred once before reload');
        expect(messageActorCalls).toBe(1);
      }

      // After a final receipt cleared the pending record, a subsequent reload starts cleanly unlocked.
      if (outcome !== 'unknown') {
        const h3 = await mountDrawer('app-1', sender1);
        await h3.api.checkChatVaultStatus();
        expect(h3.input.disabled).toBe(false);
        expect(h3.sendBtn.disabled).toBe(false);
        expect(h3.checkDeliveryBtn.hidden).toBe(true);
      }
    }

    // Also verify with a real makeUiRuntimeClient short UI timeout (40ms) against default handler timeout,
    // plus fail-closed behavior if recovery itself fails on boot.
    {
      const store = new Map<string, any>();
      const sessionCache = {
        sessionGet: async (key: string) => {
          const v = store.get(key);
          return v === undefined ? undefined : structuredClone(v);
        },
        sessionSet: async (key: string, value: any) => { store.set(key, structuredClone(value)); },
      };
      let messageActorCalls = 0;
      let resolveTurn!: (value: any) => void;
      const handler = makeAppActorChatHandler({
        isTrustedSender: () => true,
        isVaultLocked: () => false,
        appTabTracker: {
          parseIdFromUrl,
          parseOwnerFromUrl,
          getTabId: (id: string) => id === 'app-1' ? 42 : null,
          getOwnedTabId: (id: string, root: string) => id === 'app-1' && root === 'owner-1' ? 42 : null,
        },
        ensureAppActorBinding: async () => 'actor-1',
        sessions: { get: async () => ({ parentSessionId: 'owner-1' }) },
        sessionCache,
        messageActor: () => {
          messageActorCalls += 1;
          return new Promise((resolve) => { resolveTurn = resolve; });
        },
      });
      const sender1 = { tab: { id: 42, url: 'chrome-extension://ext/engine-tabs/app-tab/index.html#app-1?owner=owner-1' } };
      const uiClient = makeUiRuntimeClient({
        browser: { runtime: { sendMessage: (msg: any) => handler(msg, sender1) } },
        effectTimeoutMs: 40,
      });
      const mountUiClientDrawer = () => makeAppTabHarness({
        appId: 'app-1',
        forwardRecoverToChat: true,
        statusResponder: async () => ({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 1 } }),
        chatResponder: (msg: any) => uiClient.send(msg),
      });

      const d1 = await mountUiClientDrawer();
      await d1.api.checkChatVaultStatus();
      d1.input.value = 'Transfer once';
      await d1.api.sendActorChatMessage();
      expect(messageActorCalls).toBe(1);
      expect(d1.input.disabled).toBe(true);
      expect(d1.checkDeliveryBtn.hidden).toBe(false);

      // Reload while actor turn is still pending past the UI timeout.
      d1.win.dispatch('pagehide');
      const d2 = await mountUiClientDrawer();
      await d2.api.checkChatVaultStatus();
      expect(d2.input.disabled).toBe(true);
      expect(d2.sendBtn.disabled).toBe(true);
      expect(d2.checkDeliveryBtn.hidden).toBe(false);
      expect(d2.lines).toEqual([]);

      // Late success after reload: Send stays blocked until Check status, still only 1 messageActor call.
      resolveTurn({ ok: true, content: 'Late success via UI client' });
      await d2.flush();
      d2.input.value = 'Transfer once';
      await d2.api.sendActorChatMessage();
      expect(messageActorCalls).toBe(1);

      await d2.api.checkActorChatDelivery();
      expect(d2.input.disabled).toBe(false);
      expect(d2.checkDeliveryBtn.hidden).toBe(true);
      expect(d2.lines.at(-1)?.textContent).toBe('Late success via UI client');
      expect(messageActorCalls).toBe(1);

      // If recovery fails during boot, the drawer fails closed and never enables Send.
      const dFail = await makeAppTabHarness({
        appId: 'app-1',
        statusResponder: async () => ({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 1 } }),
        recoverResponder: async () => ({ ok: false, error: 'startup-failed', phase: 'startup' }),
      });
      await dFail.api.checkChatVaultStatus();
      expect(dFail.input.disabled).toBe(true);
      expect(dFail.sendBtn.disabled).toBe(true);
      expect(dFail.checkBox.hidden).toBe(false);
    }
  });

  test('B27 review: late success after UI timeout (before or after pagehide), stale Check status replies, storage failures, and cap refusals never lose an unresolved send', async () => {
    const parseIdFromUrl = (url?: string) => {
      if (typeof url !== 'string') return null;
      const hashIdx = url.indexOf('#');
      return hashIdx < 0 ? null : (url.slice(hashIdx + 1).split(/[?&]/)[0] || null);
    };
    const parseOwnerFromUrl = (url?: string) => {
      if (typeof url !== 'string') return null;
      const query = url.split('#', 2)[1]?.split('?', 2)[1] ?? '';
      return new URLSearchParams(query).get('owner') || null;
    };

    // 1. Late success after UI timeout (skipping Check status), both before pagehide and between pagehide and recovery.
    for (const timing of ['before-pagehide', 'between-pagehide-and-recovery'] as const) {
      const store = new Map<string, any>();
      const sessionCache = {
        sessionGet: async (key: string) => {
          const v = store.get(key);
          return v === undefined ? undefined : structuredClone(v);
        },
        sessionSet: async (key: string, value: any) => { store.set(key, structuredClone(value)); },
      };
      let messageActorCalls = 0;
      let resolveTurn!: (value: any) => void;
      const handler = makeAppActorChatHandler({
        isTrustedSender: () => true,
        isVaultLocked: () => false,
        appTabTracker: {
          parseIdFromUrl,
          parseOwnerFromUrl,
          getTabId: (id: string) => id === 'app-1' ? 42 : null,
          getOwnedTabId: (id: string, root: string) => id === 'app-1' && root === 'owner-1' ? 42 : null,
        },
        ensureAppActorBinding: async () => 'actor-1',
        sessions: { get: async () => ({ parentSessionId: 'owner-1' }) },
        sessionCache,
        messageActor: () => {
          messageActorCalls += 1;
          return new Promise((resolve) => { resolveTurn = resolve; });
        },
      });
      const sender1 = { tab: { id: 42, url: 'chrome-extension://ext/engine-tabs/app-tab/index.html#app-1?owner=owner-1' } };
      const uiClient = makeUiRuntimeClient({
        browser: { runtime: { sendMessage: (msg: any) => handler(msg, sender1) } },
        effectTimeoutMs: 40,
      });
      const mount = () => makeAppTabHarness({
        appId: 'app-1',
        forwardRecoverToChat: true,
        statusResponder: async () => ({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 1 } }),
        chatResponder: (msg: any) => uiClient.send(msg),
      });

      const d1 = await mount();
      await d1.api.checkChatVaultStatus();
      d1.input.value = 'Transfer once';
      await d1.api.sendActorChatMessage();
      expect(messageActorCalls).toBe(1);
      expect(d1.input.disabled).toBe(true);
      expect(d1.checkDeliveryBtn.hidden).toBe(false);

      if (timing === 'before-pagehide') {
        resolveTurn({ ok: true, content: `Settled ${timing}` });
        await d1.flush();
        await new Promise((r) => setTimeout(r, 15));
        d1.win.dispatch('pagehide');
      } else {
        d1.win.dispatch('pagehide');
        resolveTurn({ ok: true, content: `Settled ${timing}` });
        await d1.flush();
        await new Promise((r) => setTimeout(r, 15));
      }

      const d2 = await mount();
      await d2.api.checkChatVaultStatus();
      expect(d2.input.disabled).toBe(true);
      expect(d2.sendBtn.disabled).toBe(true);
      expect(d2.checkDeliveryBtn.hidden).toBe(false);
      expect(d2.lines).toEqual([]);

      d2.input.value = 'Transfer once';
      await d2.api.sendActorChatMessage();
      expect(messageActorCalls).toBe(1);

      await d2.api.checkActorChatDelivery();
      expect(d2.input.disabled).toBe(false);
      expect(d2.sendBtn.disabled).toBe(false);
      expect(d2.checkDeliveryBtn.hidden).toBe(true);
      expect(d2.lines.at(-1)?.textContent).toBe(`Settled ${timing}`);
      expect(messageActorCalls).toBe(1);

      // Only after the drawer accepted the receipt does a subsequent reload start idle.
      const d3 = await mount();
      await d3.api.checkChatVaultStatus();
      expect(d3.input.disabled).toBe(false);
      expect(d3.sendBtn.disabled).toBe(false);
      expect(d3.checkDeliveryBtn.hidden).toBe(true);
    }

    // 2. Stale Check status reply ignored by drawer (vault lock or pagehide) leaves the stored ID intact for reload.
    for (const interrupt of ['lock', 'pagehide'] as const) {
      const store = new Map<string, any>();
      const sessionCache = {
        sessionGet: async (key: string) => {
          const v = store.get(key);
          return v === undefined ? undefined : structuredClone(v);
        },
        sessionSet: async (key: string, value: any) => { store.set(key, structuredClone(value)); },
      };
      let locked = false;
      let lockEpoch = 1;
      let messageActorCalls = 0;
      let resolveTurn!: (value: any) => void;
      const handler = makeAppActorChatHandler({
        isTrustedSender: () => true,
        isVaultLocked: () => locked,
        appTabTracker: {
          parseIdFromUrl,
          parseOwnerFromUrl,
          getTabId: (id: string) => id === 'app-1' ? 42 : null,
          getOwnedTabId: (id: string, root: string) => id === 'app-1' && root === 'owner-1' ? 42 : null,
        },
        ensureAppActorBinding: async () => 'actor-1',
        sessions: { get: async () => ({ parentSessionId: 'owner-1' }) },
        sessionCache,
        messageActor: () => {
          messageActorCalls += 1;
          return new Promise((resolve) => { resolveTurn = resolve; });
        },
        timeoutMs: 20,
      });
      const sender1 = { tab: { id: 42, url: 'chrome-extension://ext/engine-tabs/app-tab/index.html#app-1?owner=owner-1' } };
      let holdNextCheck = false;
      let releaseHeldCheck!: () => void;
      let checkStarted!: () => void;
      const checkStartedPromise = new Promise<void>((resolve) => { checkStarted = resolve; });
      const heldCheckGate = new Promise<void>((resolve) => { releaseHeldCheck = resolve; });
      const mount = () => makeAppTabHarness({
        appId: 'app-1',
        forwardRecoverToChat: true,
        statusResponder: async () => ({ ok: true, vault: { initialized: true, locked, lockEpoch } }),
        chatResponder: async (msg: any) => {
          const reply = await handler(msg, sender1);
          if (holdNextCheck && msg.checkOnly && !msg.recoverPending && !msg.ackPending) {
            holdNextCheck = false;
            checkStarted();
            await heldCheckGate;
          }
          return reply;
        },
      });

      const d1 = await mount();
      await d1.api.checkChatVaultStatus();
      d1.input.value = 'Transfer once';
      await d1.api.sendActorChatMessage();
      expect(messageActorCalls).toBe(1);
      resolveTurn({ ok: true, content: `Final after ${interrupt}` });
      await d1.flush();

      holdNextCheck = true;
      const checkTask = d1.api.checkActorChatDelivery();
      await checkStartedPromise;

      if (interrupt === 'lock') {
        locked = true;
        lockEpoch = 2;
        d1.api.onMessage({ type: 'vault/state' }, {});
        await d1.flush();
        releaseHeldCheck();
        await checkTask;
        locked = false;
        d1.api.onMessage({ type: 'vault/state' }, {});
        await d1.flush();
        expect(d1.input.disabled).toBe(true);
        expect(d1.sendBtn.disabled).toBe(true);
        expect(d1.checkDeliveryBtn.hidden).toBe(false);
        d1.win.dispatch('pagehide');
      } else {
        d1.win.dispatch('pagehide');
        releaseHeldCheck();
        await checkTask;
      }

      // Reload MUST still recover the unaccepted receipt and keep Send blocked.
      const d2 = await mount();
      await d2.api.checkChatVaultStatus();
      expect(d2.input.disabled).toBe(true);
      expect(d2.sendBtn.disabled).toBe(true);
      expect(d2.checkDeliveryBtn.hidden).toBe(false);
      d2.input.value = 'Transfer once';
      await d2.api.sendActorChatMessage();
      expect(messageActorCalls).toBe(1);

      await d2.api.checkActorChatDelivery();
      expect(d2.input.disabled).toBe(false);
      expect(d2.checkDeliveryBtn.hidden).toBe(true);
      expect(d2.lines.at(-1)?.textContent).toBe(`Final after ${interrupt}`);
      expect(messageActorCalls).toBe(1);

      const d3 = await mount();
      await d3.api.checkChatVaultStatus();
      expect(d3.input.disabled).toBe(false);
      expect(d3.checkDeliveryBtn.hidden).toBe(true);
    }

    // 3. Storage read failure during recovery and storage write failure on send block Send and keep retrying.
    {
      const store = new Map<string, any>();
      let failPendingRead = false;
      let failWrite = false;
      const sessionCache = {
        sessionGet: async (key: string) => {
          if (failPendingRead && key === 'appActorChatPending.v1') throw new Error('read failed');
          const v = store.get(key);
          return v === undefined ? undefined : structuredClone(v);
        },
        sessionSet: async (key: string, value: any) => {
          if (failWrite) throw new Error('write failed');
          store.set(key, structuredClone(value));
        },
      };
      let actorCalls = 0;
      const makeHandler = () => makeAppActorChatHandler({
        isTrustedSender: () => true,
        isVaultLocked: () => false,
        appTabTracker: {
          parseIdFromUrl,
          parseOwnerFromUrl,
          getTabId: (id: string) => id === 'app-1' ? 42 : null,
          getOwnedTabId: (id: string, root: string) => id === 'app-1' && root === 'owner-1' ? 42 : null,
        },
        ensureAppActorBinding: async () => 'actor-1',
        sessions: { get: async () => ({ parentSessionId: 'owner-1' }) },
        sessionCache,
        messageActor: async () => { actorCalls += 1; throw new Error('post-dispatch unknown'); },
      });
      const sender1 = { tab: { id: 42, url: 'chrome-extension://ext/engine-tabs/app-tab/index.html#app-1?owner=owner-1' } };
      let activeHandler = makeHandler();
      const mount = () => makeAppTabHarness({
        appId: 'app-1',
        forwardRecoverToChat: true,
        statusResponder: async () => ({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 1 } }),
        chatResponder: (msg: any) => activeHandler(msg, sender1),
      });

      // Write failure on send: blocks Send, never calls messageActor, keeps retrying via checkChatVaultStatus.
      const dWrite = await mount();
      await dWrite.api.checkChatVaultStatus();
      failWrite = true;
      dWrite.input.value = 'Blocked by storage write failure';
      await dWrite.api.sendActorChatMessage();
      expect(actorCalls).toBe(0);
      expect(dWrite.input.disabled).toBe(true);
      expect(dWrite.sendBtn.disabled).toBe(true);
      expect(dWrite.checkBox.hidden).toBe(false);

      // Once storage recovers, retrying unblocks Send and allows the real send.
      failWrite = false;
      await dWrite.api.checkChatVaultStatus();
      expect(dWrite.input.disabled).toBe(false);
      dWrite.input.value = 'Transfer once';
      await dWrite.api.sendActorChatMessage();
      expect(actorCalls).toBe(1);

      // Restart handler and fail recovery read: Send stays blocked and keeps retrying until read succeeds.
      activeHandler = makeHandler();
      failPendingRead = true;
      const dRead = await mount();
      await dRead.api.checkChatVaultStatus();
      expect(dRead.input.disabled).toBe(true);
      expect(dRead.sendBtn.disabled).toBe(true);
      expect(dRead.checkBox.hidden).toBe(false);
      dRead.input.value = 'Transfer once';
      await dRead.api.sendActorChatMessage();
      expect(actorCalls).toBe(1);

      failPendingRead = false;
      await dRead.api.checkChatVaultStatus();
      expect(dRead.input.disabled).toBe(true);
      expect(dRead.sendBtn.disabled).toBe(true);
      expect(dRead.checkDeliveryBtn.hidden).toBe(false);
      expect(actorCalls).toBe(1);
    }

    // 4. Cap refusal shows a plain message and restores the draft without dispatching.
    {
      const store = new Map<string, any>();
      const sessionCache = {
        sessionGet: async (key: string) => {
          const v = store.get(key);
          return v === undefined ? undefined : structuredClone(v);
        },
        sessionSet: async (key: string, value: any) => { store.set(key, structuredClone(value)); },
      };
      const liveTabs = new Map<string, { tabId: number; ownerRoot: string }>([
        ['app-1', { tabId: 41, ownerRoot: 'owner-1' }],
        ['app-2', { tabId: 42, ownerRoot: 'owner-1' }],
      ]);
      let actorCalls = 0;
      const handler = makeAppActorChatHandler({
        isTrustedSender: () => true,
        isVaultLocked: () => false,
        appTabTracker: {
          parseIdFromUrl,
          parseOwnerFromUrl,
          getTabId: (id: string) => liveTabs.get(id)?.tabId ?? null,
          getOwnedTabId: (id: string, root: string) => liveTabs.get(id)?.ownerRoot === root ? liveTabs.get(id)!.tabId : null,
        },
        ensureAppActorBinding: async (id: string, owner: string) => `actor:${id}:${owner}`,
        sessions: { get: async (actorId: string) => ({ parentSessionId: actorId.split(':')[2] }) },
        sessionCache,
        messageActor: async () => { actorCalls += 1; throw new Error('post-dispatch unknown'); },
        maxPending: 1,
        maxReceipts: 1,
      });
      const sender1 = { tab: { id: 41, url: 'chrome-extension://ext/engine-tabs/app-tab/index.html#app-1?owner=owner-1' } };
      const sender2 = { tab: { id: 42, url: 'chrome-extension://ext/engine-tabs/app-tab/index.html#app-2?owner=owner-1' } };
      await handler({ type: 'app/actor-chat', appId: 'app-1', message: 'First', operationId: 'op-cap-ui-1' }, sender1);
      expect(actorCalls).toBe(1);

      const dCap = await makeAppTabHarness({
        appId: 'app-2',
        forwardRecoverToChat: true,
        statusResponder: async () => ({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 1 } }),
        chatResponder: (msg: any) => handler(msg, sender2),
      });
      await dCap.api.checkChatVaultStatus();
      dCap.input.value = 'Blocked by cap';
      await dCap.api.sendActorChatMessage();
      expect(actorCalls).toBe(1);
      expect(dCap.input.disabled).toBe(false);
      expect(dCap.input.value).toBe('Blocked by cap');
      const statusText = dCap.lines.at(-1)?.textContent ?? '';
      expect(statusText).toContain('waiting for confirmation');
      expect(statusText).not.toMatch(/actor|operationId|pending_limit/i);
    }
  });

  test('B27 save-before-start: held sessions.get across UI timeout and reload never allows a duplicate send', async () => {
    const parseIdFromUrl = (url?: string) => {
      if (typeof url !== 'string') return null;
      const hashIdx = url.indexOf('#');
      return hashIdx < 0 ? null : (url.slice(hashIdx + 1).split(/[?&]/)[0] || null);
    };
    const parseOwnerFromUrl = (url?: string) => {
      if (typeof url !== 'string') return null;
      const query = url.split('#', 2)[1]?.split('?', 2)[1] ?? '';
      return new URLSearchParams(query).get('owner') || null;
    };

    // 1) Hold first send at sessions.get -> UI times out -> reload same tab -> recovery finishes first
    //    -> must recover pending ID, keep Send disabled and Check status visible -> only one actor turn.
    {
      const store = new Map<string, any>();
      const sessionCache = {
        sessionGet: async (key: string) => {
          const v = store.get(key);
          return v === undefined ? undefined : structuredClone(v);
        },
        sessionSet: async (key: string, value: any) => { store.set(key, structuredClone(value)); },
      };
      let holdNextSessionGet = false;
      let firstSessionHeld!: () => void;
      let releaseFirstSession!: () => void;
      const firstSessionHeldPromise = new Promise<void>((resolve) => { firstSessionHeld = resolve; });
      const firstSessionGate = new Promise<void>((resolve) => { releaseFirstSession = resolve; });
      let messageActorCalls = 0;
      const handler = makeAppActorChatHandler({
        isTrustedSender: () => true,
        isVaultLocked: () => false,
        appTabTracker: {
          parseIdFromUrl,
          parseOwnerFromUrl,
          getTabId: (id: string) => id === 'app-1' ? 42 : null,
          getOwnedTabId: (id: string, root: string) => id === 'app-1' && root === 'owner-1' ? 42 : null,
        },
        ensureAppActorBinding: async () => 'actor-1',
        sessions: {
          get: async () => {
            if (holdNextSessionGet) {
              holdNextSessionGet = false;
              firstSessionHeld();
              await firstSessionGate;
            }
            return { parentSessionId: 'owner-1' };
          },
        },
        sessionCache,
        messageActor: async () => {
          messageActorCalls += 1;
          return { ok: true, content: `Completed turn ${messageActorCalls}` };
        },
      });
      const sender1 = { tab: { id: 42, url: 'chrome-extension://ext/engine-tabs/app-tab/index.html#app-1?owner=owner-1' } };
      const uiClient = makeUiRuntimeClient({
        browser: { runtime: { sendMessage: (msg: any) => handler(msg, sender1) } },
        effectTimeoutMs: 40,
      });
      const mount = () => makeAppTabHarness({
        appId: 'app-1',
        forwardRecoverToChat: true,
        statusResponder: async () => ({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 1 } }),
        chatResponder: (msg: any) => uiClient.send(msg),
      });

      const d1 = await mount();
      await d1.api.checkChatVaultStatus();
      holdNextSessionGet = true;
      d1.input.value = 'Transfer once';
      const sendTask = d1.api.sendActorChatMessage();
      await firstSessionHeldPromise;
      await sendTask;
      expect(d1.input.disabled).toBe(true);
      expect(d1.checkDeliveryBtn.hidden).toBe(false);

      // Reload the same tab while the first send is STILL held at sessions.get.
      d1.win.dispatch('pagehide');
      const d2 = await mount();
      await d2.api.checkChatVaultStatus();
      expect(d2.input.disabled).toBe(true);
      expect(d2.sendBtn.disabled).toBe(true);
      expect(d2.checkDeliveryBtn.hidden).toBe(false);

      // Release the held sessions.get and let the first turn succeed.
      releaseFirstSession();
      await new Promise((r) => setTimeout(r, 20));
      expect(messageActorCalls).toBe(1);

      // Send must remain blocked; attempting to send again must NOT start a second turn.
      d2.input.value = 'Transfer once';
      await d2.api.sendActorChatMessage();
      expect(messageActorCalls).toBe(1);

      await d2.api.checkActorChatDelivery();
      expect(d2.input.disabled).toBe(false);
      expect(d2.sendBtn.disabled).toBe(false);
      expect(d2.checkDeliveryBtn.hidden).toBe(true);
      expect(d2.lines.at(-1)?.textContent).toBe('Completed turn 1');
      expect(messageActorCalls).toBe(1);
    }
  });

  test('B27 save-before-start: failed pending-ID and acknowledgment writes keep draft, omit fake user message, explain save failure, and keep Retry blocked while writes fail', async () => {
    const parseIdFromUrl = (url?: string) => {
      if (typeof url !== 'string') return null;
      const hashIdx = url.indexOf('#');
      return hashIdx < 0 ? null : (url.slice(hashIdx + 1).split(/[?&]/)[0] || null);
    };
    const parseOwnerFromUrl = (url?: string) => {
      if (typeof url !== 'string') return null;
      const query = url.split('#', 2)[1]?.split('?', 2)[1] ?? '';
      return new URLSearchParams(query).get('owner') || null;
    };
    {
      const store = new Map<string, any>();
      let failWrite = false;
      const sessionCache = {
        sessionGet: async (key: string) => {
          const v = store.get(key);
          return v === undefined ? undefined : structuredClone(v);
        },
        sessionSet: async (key: string, value: any) => {
          if (failWrite) throw new Error('storage write failed');
          store.set(key, structuredClone(value));
        },
      };
      let actorCalls = 0;
      const handler = makeAppActorChatHandler({
        isTrustedSender: () => true,
        isVaultLocked: () => false,
        appTabTracker: {
          parseIdFromUrl,
          parseOwnerFromUrl,
          getTabId: (id: string) => id === 'app-1' ? 42 : null,
          getOwnedTabId: (id: string, root: string) => id === 'app-1' && root === 'owner-1' ? 42 : null,
        },
        ensureAppActorBinding: async () => 'actor-1',
        sessions: { get: async () => ({ parentSessionId: 'owner-1' }) },
        sessionCache,
        messageActor: async () => {
          actorCalls += 1;
          // Simulate writes failing right before acknowledgment on the real send below.
          if (failAckOnReply) failWrite = true;
          return { ok: true, content: 'Saved reply' };
        },
      });
      let failAckOnReply = false;
      const sender1 = { tab: { id: 42, url: 'chrome-extension://ext/engine-tabs/app-tab/index.html#app-1?owner=owner-1' } };
      const d = await makeAppTabHarness({
        appId: 'app-1',
        forwardRecoverToChat: true,
        statusResponder: async () => ({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 1 } }),
        chatResponder: (msg: any) => handler(msg, sender1),
      });
      await d.api.checkChatVaultStatus();

      failWrite = true;
      d.input.value = 'Keep this unsent draft';
      await d.api.sendActorChatMessage();
      expect(actorCalls).toBe(0);
      expect(d.input.disabled).toBe(true);
      expect(d.sendBtn.disabled).toBe(true);
      expect(d.checkBox.hidden).toBe(false);
      expect(d.lines).toEqual([]);
      expect(d.checkMsg.textContent).toMatch(/could not save/i);
      expect(d.checkMsg.textContent).toMatch(/retry/i);
      expect(d.checkMsg.textContent).not.toMatch(/vault|agent|unlock/i);

      // Clicking Retry while writes still fail must KEEP Send blocked and keep the draft.
      await d.api.checkChatVaultStatus({ focus: true });
      expect(d.input.disabled).toBe(true);
      expect(d.sendBtn.disabled).toBe(true);
      expect(d.checkBox.hidden).toBe(false);
      expect(d.checkMsg.textContent).toMatch(/could not save/i);
      expect(d.checkMsg.textContent).not.toMatch(/vault|agent|unlock/i);

      // Once writes work again, Retry unblocks Send, restores the draft, and shows no fake user message.
      failWrite = false;
      await d.api.checkChatVaultStatus({ focus: true });
      expect(d.input.disabled).toBe(false);
      expect(d.sendBtn.disabled).toBe(false);
      expect(d.checkBox.hidden).toBe(true);
      expect(d.input.value).toBe('Keep this unsent draft');
      expect(d.lines).toEqual([]);

      // Now let the send succeed, but fail writes during ackPending: Send must stay blocked until writes recover.
      failAckOnReply = true;
      await d.api.sendActorChatMessage();
      expect(actorCalls).toBe(1);
      expect(d.input.disabled).toBe(true);
      expect(d.sendBtn.disabled).toBe(true);
      expect(d.checkBox.hidden).toBe(false);
      expect(d.checkMsg.textContent).toMatch(/could not save/i);
      expect(d.checkMsg.textContent).not.toMatch(/vault|agent|unlock/i);

      // Retry while writes still fail keeps Send blocked.
      await d.api.checkChatVaultStatus({ focus: true });
      expect(d.input.disabled).toBe(true);
      expect(d.sendBtn.disabled).toBe(true);
      expect(d.checkBox.hidden).toBe(false);

      // Once writes work again, Retry flushes the ack and re-enables Send.
      failWrite = false;
      await d.api.checkChatVaultStatus({ focus: true });
      expect(d.input.disabled).toBe(false);
      expect(d.sendBtn.disabled).toBe(false);
      expect(d.checkBox.hidden).toBe(true);
    }
  });

  test('B27 storage-failure: Retry stays blocked while receipt writes fail and copy says whether the message went through and what Retry does', async () => {
    const parseIdFromUrl = (url?: string) => {
      if (typeof url !== 'string') return null;
      const hashIdx = url.indexOf('#');
      return hashIdx < 0 ? null : (url.slice(hashIdx + 1).split(/[?&]/)[0] || null);
    };
    const parseOwnerFromUrl = (url?: string) => {
      if (typeof url !== 'string') return null;
      const query = url.split('#', 2)[1]?.split('?', 2)[1] ?? '';
      return new URLSearchParams(query).get('owner') || null;
    };

    const store = new Map<string, any>();
    let failReceiptWrite = false;
    let failAckReceiptOnReply = false;
    const sessionCache = {
      sessionGet: async (key: string) => {
        const v = store.get(key);
        return v === undefined ? undefined : structuredClone(v);
      },
      sessionSet: async (key: string, value: any) => {
        if (failReceiptWrite && key === 'appActorChatReceipts.v1') throw new Error('receipt write failed');
        store.set(key, structuredClone(value));
      },
    };
    let actorCalls = 0;
    const handler = makeAppActorChatHandler({
      isTrustedSender: () => true,
      isVaultLocked: () => false,
      appTabTracker: {
        parseIdFromUrl,
        parseOwnerFromUrl,
        getTabId: (id: string) => id === 'app-1' ? 42 : null,
        getOwnedTabId: (id: string, root: string) => id === 'app-1' && root === 'owner-1' ? 42 : null,
      },
      ensureAppActorBinding: async () => 'actor-1',
      sessions: { get: async () => ({ parentSessionId: 'owner-1' }) },
      sessionCache,
      messageActor: async () => {
        actorCalls += 1;
        if (failAckReceiptOnReply) failReceiptWrite = true;
        return { ok: true, content: 'Already replied content' };
      },
    });
    const sender1 = { tab: { id: 42, url: 'chrome-extension://ext/engine-tabs/app-tab/index.html#app-1?owner=owner-1' } };
    const d = await makeAppTabHarness({
      appId: 'app-1',
      forwardRecoverToChat: true,
      statusResponder: async () => ({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 1 } }),
      chatResponder: (msg: any) => handler(msg, sender1),
    });
    await d.api.checkChatVaultStatus();

    // 1) Reject only appActorChatReceipts.v1 writes while appActorChatPending.v1 writes succeed.
    failReceiptWrite = true;
    d.input.value = 'Unsent draft text';
    await d.api.sendActorChatMessage();
    expect(actorCalls).toBe(0);
    expect(d.input.disabled).toBe(true);
    expect(d.sendBtn.disabled).toBe(true);
    expect(d.checkBox.hidden).toBe(false);
    expect(d.lines).toEqual([]);
    expect(d.checkMsg.textContent).toMatch(/could not save/i);
    expect(d.checkMsg.textContent).toMatch(/not sent/i);
    expect(d.checkMsg.textContent).toMatch(/retry/i);
    expect(d.checkMsg.textContent).not.toMatch(/will retry|vault|agent|unlock/i);

    // Retry while receipt writes still fail (and pending writes succeed) must stay blocked.
    await d.api.checkChatVaultStatus({ focus: true });
    expect(d.input.disabled).toBe(true);
    expect(d.sendBtn.disabled).toBe(true);
    expect(d.checkBox.hidden).toBe(false);
    expect(d.checkMsg.textContent).toMatch(/not sent/i);
    expect(actorCalls).toBe(0);

    // Once receipt writes succeed, Retry restores the draft and enables Send without resending.
    failReceiptWrite = false;
    await d.api.checkChatVaultStatus({ focus: true });
    expect(d.input.disabled).toBe(false);
    expect(d.sendBtn.disabled).toBe(false);
    expect(d.checkBox.hidden).toBe(true);
    expect(d.input.value).toBe('Unsent draft text');
    expect(d.lines).toEqual([]);
    expect(actorCalls).toBe(0);

    // 2) Send succeeds and app replies, then receipt writes fail during ackPending:
    //    copy must say the app already replied and must NOT promise a retry/resend.
    failAckReceiptOnReply = true;
    await d.api.sendActorChatMessage();
    expect(actorCalls).toBe(1);
    expect(d.input.disabled).toBe(true);
    expect(d.sendBtn.disabled).toBe(true);
    expect(d.checkBox.hidden).toBe(false);
    expect(d.checkMsg.textContent).toMatch(/replied/i);
    expect(d.checkMsg.textContent).toMatch(/could not save/i);
    expect(d.checkMsg.textContent).not.toMatch(/will retry|not sent|vault|agent|unlock/i);

    // Retry while receipt writes still fail keeps Send blocked and preserves the already-replied copy.
    await d.api.checkChatVaultStatus({ focus: true });
    expect(d.input.disabled).toBe(true);
    expect(d.sendBtn.disabled).toBe(true);
    expect(d.checkBox.hidden).toBe(false);
    expect(d.checkMsg.textContent).toMatch(/replied/i);
    expect(d.checkMsg.textContent).not.toMatch(/will retry|not sent/i);

    // Once receipt writes succeed, Retry flushes ack and shows the reply without repeating the send.
    failReceiptWrite = false;
    await d.api.checkChatVaultStatus({ focus: true });
    expect(d.input.disabled).toBe(false);
    expect(d.sendBtn.disabled).toBe(false);
    expect(d.checkBox.hidden).toBe(true);
    expect(d.lines.at(-1)?.textContent).toBe('Already replied content');
    expect(actorCalls).toBe(1);
  });

  test('B27 storage-failure: pending write held past UI timeout then rejected with rollback restores draft and shows no user message', async () => {
    const parseIdFromUrl = (url?: string) => {
      if (typeof url !== 'string') return null;
      const hashIdx = url.indexOf('#');
      return hashIdx < 0 ? null : (url.slice(hashIdx + 1).split(/[?&]/)[0] || null);
    };
    const parseOwnerFromUrl = (url?: string) => {
      if (typeof url !== 'string') return null;
      const query = url.split('#', 2)[1]?.split('?', 2)[1] ?? '';
      return new URLSearchParams(query).get('owner') || null;
    };

    const store = new Map<string, any>();
    let holdPendingWrite = false;
    let pendingWriteStarted!: () => void;
    let rejectPendingWrite!: (err: Error) => void;
    const pendingWriteStartedPromise = new Promise<void>((resolve) => { pendingWriteStarted = resolve; });
    const pendingWriteGate = new Promise<void>((_resolve, reject) => { rejectPendingWrite = reject; });
    const sessionCache = {
      sessionGet: async (key: string) => {
        const v = store.get(key);
        return v === undefined ? undefined : structuredClone(v);
      },
      sessionSet: async (key: string, value: any) => {
        if (holdPendingWrite && key === 'appActorChatPending.v1') {
          holdPendingWrite = false;
          pendingWriteStarted();
          await pendingWriteGate;
        }
        store.set(key, structuredClone(value));
      },
    };
    let actorCalls = 0;
    const handler = makeAppActorChatHandler({
      isTrustedSender: () => true,
      isVaultLocked: () => false,
      appTabTracker: {
        parseIdFromUrl,
        parseOwnerFromUrl,
        getTabId: (id: string) => id === 'app-1' ? 42 : null,
        getOwnedTabId: (id: string, root: string) => id === 'app-1' && root === 'owner-1' ? 42 : null,
      },
      ensureAppActorBinding: async () => 'actor-1',
      sessions: { get: async () => ({ parentSessionId: 'owner-1' }) },
      sessionCache,
      messageActor: async () => {
        actorCalls += 1;
        return { ok: true, content: 'should-not-run' };
      },
    });
    const sender1 = { tab: { id: 42, url: 'chrome-extension://ext/engine-tabs/app-tab/index.html#app-1?owner=owner-1' } };
    const uiClient = makeUiRuntimeClient({
      browser: { runtime: { sendMessage: (msg: any) => handler(msg, sender1) } },
      effectTimeoutMs: 40,
    });
    const d = await makeAppTabHarness({
      appId: 'app-1',
      forwardRecoverToChat: true,
      statusResponder: async () => ({ ok: true, vault: { initialized: true, locked: false, lockEpoch: 1 } }),
      chatResponder: (msg: any) => uiClient.send(msg),
    });
    await d.api.checkChatVaultStatus();

    holdPendingWrite = true;
    d.input.value = 'Transfer once';
    const sendTask = d.api.sendActorChatMessage();
    await pendingWriteStartedPromise;
    await sendTask;
    expect(d.input.disabled).toBe(true);
    expect(d.sendBtn.disabled).toBe(true);
    expect(d.checkDeliveryBtn.hidden).toBe(false);

    // Reject the held pending write after the UI timed out; rollback to receipts succeeds.
    rejectPendingWrite(new Error('pending write failed'));
    await new Promise((r) => setTimeout(r, 20));
    expect(actorCalls).toBe(0);

    // Check status must resolve definitely as not sent, restore the draft, enable Send, and show no user message.
    await d.api.checkActorChatDelivery();
    expect(actorCalls).toBe(0);
    expect(d.input.disabled).toBe(false);
    expect(d.sendBtn.disabled).toBe(false);
    expect(d.checkDeliveryBtn.hidden).toBe(true);
    expect(d.input.value).toBe('Transfer once');
    expect(d.lines.filter((line: any) => line.role === 'user')).toEqual([]);
    expect(d.lines.at(-1)?.textContent).toContain('Your draft was restored.');
  });

  test('B27 copy: known attach failures render plain text and never leak internal actor or retry wording', async () => {
    const source = await Bun.file('./extension/engine-tabs/app-tab/app-tab.js').text();
    const failStart = source.indexOf('const fail =');
    const failEnd = source.indexOf('let noticeReturnFocus = null;');
    const showStart = source.indexOf('const describeActorAttachFailure =');
    const showEnd = source.indexOf("toggleBtn.addEventListener('click',");
    expect(failStart).toBeGreaterThan(-1);
    expect(showStart).toBeGreaterThan(-1);
    const bootClasses = new Set<string>();
    const bootMsg = { textContent: '' };
    const actorRetry = { hidden: true, disabled: false, textContent: 'Try again' };
    const api = runInNewContext(
      `${source.slice(failStart, failEnd)}\n${source.slice(showStart, showEnd)}\n({ fail, showActorAttachFailure })`,
      {
        boot: { classList: { remove: (c: string) => bootClasses.delete(c), add: (c: string) => bootClasses.add(c) } },
        bootMsg,
        actorRetry,
      },
    );

    api.showActorAttachFailure({
      ok: false,
      error: 'manifest-defined App actor could not be attached',
      actorRequired: true,
      retryable: true,
    });
    expect(bootMsg.textContent).not.toMatch(/manifest-defined|actor/i);
    expect(actorRetry.textContent).toBe('Try again');
    expect(actorRetry.hidden).toBe(false);

    api.showActorAttachFailure({
      ok: false,
      error: 'The actor retry did not respond.',
      attachOperation: 'app/actor-retry',
      actorRequired: true,
      retryable: true,
    });
    expect(bootMsg.textContent).not.toMatch(/actor|did not respond/i);
    expect(actorRetry.textContent).toBe('Try again');

    api.showActorAttachFailure({
      ok: false,
      outcomeKnown: false,
      actorRequired: true,
      retryable: true,
    });
    expect(bootMsg.textContent).not.toMatch(/actor/i);
    expect(actorRetry.textContent).toBe('Check status');
  });

  test('B30: app unlock dialog uses shared dialog heading, backdrop, action, and action text colors', async () => {
    const html = await Bun.file('./extension/engine-tabs/app-tab/index.html').text();
    expect(html).not.toMatch(/\.vault-prompt-card\s+button\.primary\s*\{[^}]*background:\s*var\(--accent\)/);
    expect(html).not.toMatch(/\.vault-prompt-card\s+button\.primary\s*\{[^}]*color:\s*#fff/i);
    expect(html).toMatch(/\.vault-prompt-card\s+button\.primary\s*\{[^}]*background:\s*var\(--action\)/);
    expect(html).toMatch(/\.vault-prompt-card\s+button\.primary\s*\{[^}]*color:\s*var\(--on-action\)/);
    expect(html).toMatch(/\.vault-prompt-backdrop\s*\{[^}]*background:\s*var\(--backdrop/);
    expect(html).toMatch(/\.vault-prompt-card\s+h2\s*\{[^}]*28px/);
  });

});
