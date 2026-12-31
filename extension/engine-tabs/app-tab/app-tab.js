// @ts-check
// Host a rendered App or its editor in one trusted parent tab.
// why: App code stays in the opaque runner while the parent owns storage and controls.

import browser from '/shared/browser-api.js';
import { assertAppRuntime, appRuntimeFromFiles } from '/shared/app-runtime.js';
import { makeUiRuntimeClient } from '/shared/ui-runtime-client.js';
import {
  composeApp,
  stripMetaRefresh,
  createEditor,
  isBinaryAppFile,
  isBinaryAssetPath,
  opfsHelpers,
} from '/peerd-engine/index.js';
import { loadDweb } from '/shared/dweb-loader.js';
import { mountPullInPeerd, onPanelOpenChange, openPanel, panelKind } from '/shared/pull-in-peerd.js';
import { isServiceWorkerSender } from '/shared/messaging.js';
import { sameDocumentUrlIgnoringHash } from '/shared/sender-trust.js';
import { createAppDataClient } from './app-data-client.js';
import { mithrilClassicSource } from './mithril-classic-source.js';
import { createDwebBridgeLifecycle } from './dweb-bridge-lifecycle.js';
import { showConsentBar } from './consent-bar.js';
import { mountFullScreen } from './full-screen.js';
import { makeAppActorAttachRecovery } from './actor-attach-recovery.js';
import { appProblemNotices } from './app-problem.js';
import { mapError } from '/sidepanel/error-display.js';
import { openHome } from '/shared/open-home.js';
import { ICONS } from '/shared/icons.js';
import { appFaviconHref, manageView } from './tab-identity.js';

const uiRuntime = makeUiRuntimeClient({ browser });

const appId = location.hash.slice(1).split(/[?&]/)[0];
const hashParams = new URLSearchParams(location.hash.slice(1).split('?')[1] ?? '');
// Launch params ride the hash past the appId (`#<id>?room=…&url=…`) —
// the dweb bridge hands them to the app at hello (deep-link into a room).
const launchParams = {
  room: hashParams.get('room') ?? undefined,
  url: hashParams.get('url') ?? undefined,
};
// Actor ownership is host metadata and is never delivered to App code.
const ownerSessionId = hashParams.get('owner') ?? undefined;
// why the cast: these IDs are static in index.html and present at load; a single
// non-null cast at the boundary keeps the call sites clean.
/** @param {string} id @returns {HTMLElement} */
const byId = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
const boot    = byId('boot');
const bootMsg = byId('boot-msg');
const actorRetry = /** @type {HTMLButtonElement} */ (byId('actor-retry'));
const frame   = /** @type {HTMLIFrameElement} */ (byId('app-frame'));
const editorPanel = byId('editor-panel');
const editorMount = byId('editor-mount');
const toggleBtn = byId('mode-toggle');
const manageBtn = byId('manage-btn');
const exportBtn = /** @type {HTMLButtonElement} */ (byId('export-btn'));
const noticeStack = byId('app-notice-stack');
const saveStatus = byId('app-save-status');
const saveMessage = byId('app-save-message');
const saveRetry = /** @type {HTMLButtonElement} */ (byId('app-save-retry'));
const actorChatToggle = /** @type {HTMLButtonElement} */ (byId('actor-chat-toggle'));
const actorChatDrawer = byId('actor-chat-drawer');
const actorChatClose = /** @type {HTMLButtonElement} */ (byId('actor-chat-close'));
const actorChatName = byId('actor-chat-name');
const actorChatMessages = byId('actor-chat-messages');
const actorChatCompose = byId('actor-chat-compose');
const actorChatInput = /** @type {HTMLTextAreaElement} */ (byId('actor-chat-input'));
const actorChatSend = /** @type {HTMLButtonElement} */ (byId('actor-chat-send'));
const actorChatCheckDelivery = /** @type {HTMLButtonElement} */ (byId('actor-chat-check-delivery'));
const actorChatStatus = byId('actor-chat-status');
const actorChatLocked = byId('actor-chat-locked');
const actorChatUnlock = /** @type {HTMLButtonElement} */ (byId('actor-chat-unlock'));
const actorChatCheck = byId('actor-chat-check');
const actorChatCheckMsg = byId('actor-chat-check-msg');
const actorChatRetry = /** @type {HTMLButtonElement} */ (byId('actor-chat-retry'));
const vaultPromptRoot = byId('vault-prompt-root');

// why a path per button: the buttons show an icon only, and the toggle
// changes its icon with the mode.
const VIEW_ICON = 'M7 4L20 12L7 20Z';
/** @param {HTMLElement} button @param {string} d */
const drawIcon = (button, d) => button.querySelector('path')?.setAttribute('d', d);
/** @param {'Edit'|'View'} name */
const nameToggle = (name) => {
  toggleBtn.title = name;
  toggleBtn.setAttribute('aria-label', name);
  drawIcon(toggleBtn, name === 'Edit' ? ICONS.edit : VIEW_ICON);
};
drawIcon(manageBtn, ICONS.settings);
drawIcon(exportBtn, ICONS.download);
nameToggle('Edit');
manageBtn.addEventListener('click', () => { void openHome(manageView(appId)); });

/** @param {string} msg @param {{retryActor?:boolean}} [options] */
const fail = (msg, { retryActor = false } = {}) => {
  boot.classList.remove('is-hidden');
  boot.classList.add('is-failed');
  bootMsg.textContent = `Failed: ${msg}`;
  actorRetry.hidden = !retryActor;
  actorRetry.disabled = false;
};

/** @type {HTMLElement | null} */
let noticeReturnFocus = null;
const NOTICE_ID = 'app-security-notice';

/** Close a notice after 6 seconds, or later while the keyboard focus is in it. @param {HTMLElement} notice */
const closeNoticeLater = (notice) => {
  clearTimeout(Number(notice.dataset.timer || 0));
  notice.dataset.timer = String(setTimeout(() => {
    if (notice.contains(document.activeElement)) closeNoticeLater(notice);
    else notice.remove();
  }, 6000));
};

/** @param {string} text @param {{ persistent?: boolean, details?: string, id?: string }} [options] */
const showNotice = (text, { persistent = false, details = '', id = NOTICE_ID } = {}) => {
  let notice = document.getElementById(id);
  const noticeHadFocus = Boolean(notice?.contains(document.activeElement));
  // why: Dismiss removes notice controls, but Retry save stays in the page.
  if (document.activeElement instanceof HTMLElement && !document.activeElement.closest('#app-security-notice, #app-problem-notice')) {
    noticeReturnFocus = document.activeElement;
  }
  if (!notice) {
    notice = document.createElement('div');
    notice.id = id;
    notice.setAttribute('role', 'status');
    notice.setAttribute('aria-live', 'polite');
    notice.className = 'app-notice';
    noticeStack.prepend(notice);
  }
  notice.replaceChildren();
  const message = document.createElement('span');
  message.textContent = text;
  if (details) {
    const more = document.createElement('details');
    more.style.marginTop = '4px';
    const summary = document.createElement('summary');
    summary.textContent = 'Technical details';
    summary.style.cursor = 'pointer';
    more.append(summary, details);
    message.append(more);
  }
  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = 'Dismiss';
  close.className = 'secondary';
  const dismiss = () => {
    notice?.remove();
    if (noticeReturnFocus?.isConnected) noticeReturnFocus.focus({ preventScroll: true });
  };
  close.addEventListener('click', dismiss);
  notice.append(message, close);
  if (noticeHadFocus) close.focus({ preventScroll: true });
  notice.onkeydown = (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    dismiss();
  };
  clearTimeout(Number(notice.dataset.timer || 0));
  notice.dataset.timer = '';
  if (!persistent) closeNoticeLater(notice);
};

/** @param {boolean} open */
const setActorChatOpen = (open) => {
  if (!open) {
    actorChatDrawer.hidden = true;
    actorChatToggle.setAttribute('aria-expanded', 'false');
    chat.focusOnSettle = false;
    chat.focusOrigin = null;
    chat.restoreInputFocus = false;
    return;
  }
  const wasHidden = Boolean(actorChatDrawer.hidden);
  // why: fail closed before revealing the drawer so an expired session never
  // flashes prior transcript or draft while live status is pending.
  void checkChatVaultStatus({ focus: wasHidden });
  actorChatDrawer.hidden = false;
  actorChatToggle.setAttribute('aria-expanded', 'true');
};

/** @param {'user'|'actor'|'status'} role @param {string} text */
const appendActorChatMessage = (role, text) => {
  const message = document.createElement('div');
  message.className = 'actor-chat-message';
  message.dataset.role = role;
  // Actor output is data, never trusted markup from either the model or App.
  message.textContent = text;
  actorChatMessages.append(message);
  actorChatMessages.scrollTop = actorChatMessages.scrollHeight;
  return message;
};

/** @type {any} */
let vaultPromptMithril = null;
/** @type {HTMLElement | null} */
let vaultPromptReturnFocus = null;
let vaultPromptOpen = false;
let vaultPromptNonce = 0;

const closeVaultPrompt = (restoreFocus = false) => {
  if (!vaultPromptOpen) return;
  vaultPromptOpen = false;
  vaultPromptNonce += 1;
  if (vaultPromptMithril) {
    try { vaultPromptMithril.mount(vaultPromptRoot, null); } catch {}
  }
  vaultPromptRoot.hidden = true;
  frame.inert = false;
  if (restoreFocus && vaultPromptReturnFocus?.isConnected) {
    vaultPromptReturnFocus.focus({ preventScroll: true });
  }
  vaultPromptReturnFocus = null;
};

/** @type {{ hydrated: boolean, vault: any, settings: Record<string, any> } | null} */
let vaultPromptState = null;
/** @type {'agent' | 'share' | 'join'} */
let vaultPromptScope = 'agent';

/**
 * @typedef {'checking' | 'unlocked' | 'locked' | 'failed'} ChatVaultMode
 * @typedef {'vault' | 'storage-send' | 'storage-ack-replied' | 'storage-ack-failed' | 'storage-check' | null} ChatFailureKind
 * @typedef {{ role: 'user' | 'actor' | 'status', text: string }} ChatEntry
 * @typedef {{ epoch: number, operationId: string, prompt: string, row: ChatEntry, settled: null | { kind: 'reply' | 'error', value: any }, stale: boolean }} PendingChatSend
 */
const chat = {
  mode: /** @type {ChatVaultMode} */ ('checking'),
  failureKind: /** @type {ChatFailureKind} */ (null),
  epoch: /** @type {number | null} */ (null),
  transcriptEpoch: /** @type {number | null} */ (null),
  entries: /** @type {ChatEntry[]} */ ([]),
  draft: '',
  pendingSend: /** @type {PendingChatSend | null} */ (null),
  pendingAcks: 0,
  deliveryUnconfirmed: false,
  unconfirmedOp: /** @type {{ operationId: string, prompt: string, row?: ChatEntry | null } | null} */ (null),
  pendingRecovered: false,
  checkingDelivery: false,
  deliveryCheckSeq: 0,
  appName: '',
  focusOnSettle: false,
  focusOrigin: /** @type {any} */ (null),
  restoreInputFocus: false,
  checkSeq: 0,
};

/** @param {ChatFailureKind} kind */
const isStorageFailure = (kind) => (
  kind === 'storage-send' || kind === 'storage-ack-replied'
  || kind === 'storage-ack-failed' || kind === 'storage-check'
);

/** @param {unknown} value @returns {value is number} */
const isKnownEpoch = (value) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** @param {string} operationId @param {'replied' | 'failed'} [outcome] */
const acknowledgePendingOperation = async (operationId, outcome = 'failed') => {
  if (!operationId) return;
  chat.pendingAcks += 1;
  renderChat();
  try {
    const ackReply = /** @type {any} */ (await uiRuntime.send({
      type: 'app/actor-chat',
      appId,
      checkOnly: true,
      ackPending: true,
      operationId,
    }));
    if (ackReply?.error === 'app_actor_chat_storage_unavailable') {
      chat.pendingRecovered = false;
      if (chat.mode !== 'locked') {
        chat.failureKind = outcome === 'replied' ? 'storage-ack-replied' : 'storage-ack-failed';
        chat.mode = 'failed';
      }
    }
  } catch { /* next reload safely recovers any unacknowledged receipt */ }
  finally {
    chat.pendingAcks = Math.max(0, chat.pendingAcks - 1);
    renderChat();
    if (chat.mode === 'failed') {
      focusChatControl();
    } else if (!actorChatInput.disabled && !actorChatDrawer.hidden
        && (isBodyFocus() || isChatElement(document.activeElement))) {
      actorChatInput.focus({ preventScroll: true });
    }
  }
};

/** @param {PendingChatSend} item */
const applyStaleSettledSend = (item) => {
  const settled = item.settled;
  if (!settled) return null;
  const failure = /** @type {{outcomeKnown?:boolean,error?:string,pendingOperationId?:string}} */ (settled.value);
  if (failure?.error === 'app_actor_chat_storage_unavailable') {
    chat.pendingRecovered = false;
    chat.failureKind = 'storage-send';
    chat.mode = 'failed';
    return null;
  }
  if (failure?.error === 'app_actor_chat_pending_exists'
      && typeof failure.pendingOperationId === 'string' && failure.pendingOperationId.length > 0) {
    chat.deliveryUnconfirmed = true;
    chat.unconfirmedOp = { operationId: failure.pendingOperationId, prompt: '', row: null };
    return null;
  }
  if (failure?.outcomeKnown === false) {
    chat.deliveryUnconfirmed = true;
    chat.unconfirmedOp = { operationId: item.operationId, prompt: item.prompt, row: null };
    return null;
  }
  if (settled.kind === 'reply') {
    const outcome = settled.value?.ok === true && typeof settled.value?.content === 'string'
      ? 'replied' : 'failed';
    return acknowledgePendingOperation(item.operationId, outcome);
  }
  return null;
};

const discardTranscript = () => {
  chat.transcriptEpoch = null;
  chat.entries = [];
  if (chat.unconfirmedOp) chat.unconfirmedOp = { ...chat.unconfirmedOp, row: null };
  if (chat.pendingSend) {
    if (chat.pendingSend.settled) {
      const ready = chat.pendingSend;
      chat.pendingSend = null;
      applyStaleSettledSend(ready);
    } else {
      chat.pendingSend.stale = true;
    }
  }
  // why: keep in-flight pendingSend and deliveryUnconfirmed + unconfirmedOp
  // across lock/unlock so a vault/state event never clears an unresolved send
  // block before a matching receipt arrives.
  chat.deliveryCheckSeq += 1;
  chat.checkingDelivery = false;
};

const isBodyFocus = () => {
  const active = document.activeElement;
  return !active || active === document.body || active === document.documentElement;
};

/** @param {any} el */
const isChatElement = (el) => Boolean(el && (
  el === actorChatInput || el === actorChatUnlock || el === actorChatRetry
  || el === actorChatSend || el === actorChatToggle || el === actorChatClose
  || (typeof actorChatDrawer.contains === 'function' && actorChatDrawer.contains(el))
));

const hideChatForSuspension = () => {
  if (chat.mode === 'unlocked' && !actorChatInput.disabled) chat.draft = actorChatInput.value;
  if (document.activeElement === actorChatInput) chat.restoreInputFocus = true;
  else if (!isBodyFocus()) chat.restoreInputFocus = false;
  chat.focusOnSettle = false;
  chat.focusOrigin = null;
  chat.checkSeq += 1;
  chat.deliveryCheckSeq += 1;
  chat.checkingDelivery = false;
  chat.mode = 'checking';
  renderChat();
};

const renderChat = () => {
  const unlocked = chat.mode === 'unlocked';
  const locked = chat.mode === 'locked';
  const failed = chat.mode === 'failed';
  actorChatMessages.replaceChildren();
  actorChatMessages.hidden = !unlocked;
  if (unlocked) {
    for (const entry of chat.entries) appendActorChatMessage(entry.role, entry.text);
    actorChatInput.value = chat.draft;
  } else {
    actorChatInput.value = '';
  }
  actorChatCompose.hidden = locked || failed;
  actorChatLocked.hidden = !locked;
  if (typeof actorChatCheck !== 'undefined' && actorChatCheck) actorChatCheck.hidden = !failed;
  if (typeof actorChatCheckMsg !== 'undefined' && actorChatCheckMsg) {
    actorChatCheckMsg.textContent = chat.failureKind === 'storage-send'
      ? (chat.draft
        ? 'Peerd could not save this message, so it was not sent. Select Retry to check storage again and return to your draft.'
        : 'Peerd could not save this message, so it was not sent. Select Retry to check storage again.')
      : chat.failureKind === 'storage-ack-replied'
        ? 'The app already replied, but Peerd could not save that status yet. Select Retry to check storage again. Your message will not be sent again.'
        : chat.failureKind === 'storage-ack-failed'
          ? 'Your message did not go through, and Peerd could not save that status yet. Select Retry to check storage again.'
          : chat.failureKind === 'storage-check'
            ? 'Peerd could not save or check chat status right now. Select Retry to check storage again.'
            : 'Could not check whether your agent is unlocked.';
  }
  if (typeof actorChatRetry !== 'undefined' && actorChatRetry) actorChatRetry.disabled = !failed;
  const disabled = !unlocked || chat.pendingSend !== null || chat.deliveryUnconfirmed || chat.pendingAcks > 0;
  actorChatInput.disabled = disabled;
  actorChatSend.disabled = disabled;
  if (typeof actorChatCheckDelivery !== 'undefined' && actorChatCheckDelivery) {
    actorChatCheckDelivery.hidden = !unlocked || !chat.deliveryUnconfirmed;
    actorChatCheckDelivery.disabled = !unlocked || !chat.deliveryUnconfirmed || chat.checkingDelivery;
    actorChatCheckDelivery.textContent = chat.checkingDelivery ? 'Checking…' : 'Check status';
  }
  const appLabel = chat.appName || 'This app';
  if (chat.mode === 'checking') {
    actorChatStatus.textContent = 'Checking whether your agent is unlocked…';
  } else if (chat.deliveryUnconfirmed) {
    actorChatStatus.textContent = chat.checkingDelivery
      ? 'Checking whether your message went through…'
      : 'Delivery unconfirmed. Check status before sending again.';
  } else if (chat.pendingSend !== null) {
    actorChatStatus.textContent = `${appLabel} is replying…`;
  } else {
    actorChatStatus.textContent = 'Enter to send · Shift+Enter for a new line';
  }
};

/** @param {boolean} [extraFocus] */
const focusChatControl = (extraFocus = false) => {
  const wantFocus = chat.focusOnSettle || extraFocus;
  const restoreInput = chat.restoreInputFocus;
  const origin = chat.focusOrigin;
  chat.focusOnSettle = false;
  chat.focusOrigin = null;
  chat.restoreInputFocus = false;
  if (actorChatDrawer.hidden) return;
  const active = document.activeElement;
  if (wantFocus) {
    if (!isBodyFocus() && !isChatElement(active) && (origin === null || active !== origin)) return;
    if (chat.mode === 'unlocked' && !actorChatInput.disabled) {
      actorChatInput.focus({ preventScroll: true });
    } else if (chat.mode === 'locked' && !vaultPromptOpen) {
      actorChatUnlock.focus({ preventScroll: true });
    } else if (chat.mode === 'failed' && typeof actorChatRetry !== 'undefined' && actorChatRetry) {
      actorChatRetry.focus({ preventScroll: true });
    }
    return;
  }
  if (restoreInput && chat.mode === 'unlocked' && !actorChatInput.disabled
      && (isBodyFocus() || active === actorChatInput)) {
    actorChatInput.focus({ preventScroll: true });
  }
};

/** @param {PendingChatSend} item */
const applySettledSend = (item) => {
  const settled = item.settled;
  if (!settled) return null;
  const cause = settled.value;
  if (settled.kind === 'reply' && cause?.ok === true && typeof cause.content === 'string') {
    chat.entries.push({ role: 'actor', text: cause.content });
    return acknowledgePendingOperation(item.operationId, 'replied');
  }
  const failure = /** @type {{outcomeKnown?:boolean,error?:string,pendingOperationId?:string}} */ (cause);
  if (failure?.error === 'app_actor_chat_storage_unavailable') {
    const idx = chat.entries.lastIndexOf(item.row);
    if (idx >= 0) chat.entries.splice(idx, 1);
    if (!chat.draft) chat.draft = item.prompt;
    chat.pendingRecovered = false;
    chat.failureKind = 'storage-send';
    chat.mode = 'failed';
    return null;
  }
  if (failure?.error === 'app_actor_chat_pending_exists') {
    const idx = chat.entries.lastIndexOf(item.row);
    if (idx >= 0) chat.entries.splice(idx, 1);
    if (!chat.draft) chat.draft = item.prompt;
    if (typeof failure.pendingOperationId === 'string' && failure.pendingOperationId.length > 0) {
      chat.deliveryUnconfirmed = true;
      chat.unconfirmedOp = { operationId: failure.pendingOperationId, prompt: '', row: null };
      chat.entries.push({
        role: 'status',
        text: 'An earlier message is still waiting for confirmation. Check status before sending another.',
      });
      return null;
    }
  }
  if (failure?.outcomeKnown === false) {
    chat.deliveryUnconfirmed = true;
    chat.unconfirmedOp = { operationId: item.operationId, prompt: item.prompt, row: item.row };
  }
  if (!chat.deliveryUnconfirmed && !chat.draft) chat.draft = item.prompt;
  const mapped = mapError(failure?.error);
  // why: some mappings append provider text. Only fixed lines can cross here.
  const fixed = ['provider-key-missing', 'unknown-provider', 'actor-recovery-pending', 'provider-usage-limit', 'provider-http-401', 'provider-http-429', 'provider-http-529', 'insufficient_quota'].some((code) => mapError(code) === mapped);
  const appLabel = chat.appName || 'this app';
  chat.entries.push({
    role: 'status',
    text: chat.deliveryUnconfirmed
      ? `Peerd could not confirm whether ${appLabel} received that message. Check status before sending another.`
      : failure?.error === 'app_actor_chat_pending_limit'
        ? 'Too many app messages are waiting for confirmation. Check status in an open app tab before sending another.'
        : fixed ? mapped.replace(/\p{Dash_Punctuation}/gu, '-') : cause instanceof Error
          ? 'The chat connection was interrupted. Try again.' : 'No reply came back. Try again.',
  });
  if (settled.kind === 'reply' && !chat.deliveryUnconfirmed) {
    return acknowledgePendingOperation(item.operationId, 'failed');
  }
  return null;
};

/** @param {{ focus?: boolean }} [options] @returns {Promise<{ ok: boolean, mode: ChatVaultMode, vault: any }>} */
const checkChatVaultStatus = async ({ focus = false } = {}) => {
  if (chat.mode === 'unlocked' && !actorChatInput.disabled) {
    chat.draft = actorChatInput.value;
  }
  const activeBefore = document.activeElement;
  if (activeBefore === actorChatInput) chat.restoreInputFocus = true;
  else if (!isBodyFocus()) chat.restoreInputFocus = false;
  if (focus) {
    chat.focusOnSettle = true;
    chat.focusOrigin = isBodyFocus() || isChatElement(activeBefore) || activeBefore === frame
      ? activeBefore : null;
  }
  const prevFailureKind = chat.failureKind;
  const verifyStorageWrite = isStorageFailure(prevFailureKind);
  const mySeq = ++chat.checkSeq;
  chat.mode = 'checking';
  renderChat();

  /** @type {any} */
  let statusReply;
  try {
    statusReply = await uiRuntime.send({ type: 'vault/prfStatus', includeVault: true });
  } catch {
    if (chat.checkSeq !== mySeq) return { ok: false, mode: chat.mode, vault: null };
    chat.failureKind = 'vault';
    chat.mode = 'failed';
    renderChat();
    focusChatControl();
    return { ok: false, mode: 'failed', vault: null };
  }
  if (chat.checkSeq !== mySeq) return { ok: false, mode: chat.mode, vault: null };

  const v = statusReply?.ok === true && statusReply.vault && typeof statusReply.vault === 'object'
    ? statusReply.vault : null;
  if (!v || typeof v.initialized !== 'boolean' || typeof v.locked !== 'boolean') {
    chat.failureKind = 'vault';
    chat.mode = 'failed';
    renderChat();
    focusChatControl();
    return { ok: false, mode: 'failed', vault: null };
  }

  if (v.initialized === false || v.locked === true) {
    discardTranscript();
    chat.failureKind = null;
    chat.mode = 'locked';
    chat.epoch = isKnownEpoch(v.lockEpoch) ? v.lockEpoch : null;
    if (vaultPromptOpen && vaultPromptState) {
      vaultPromptState.vault = { ...v };
      vaultPromptMithril?.redraw?.();
    }
    renderChat();
    focusChatControl();
    return { ok: true, mode: 'locked', vault: v };
  }

  if (!isKnownEpoch(v.lockEpoch)) {
    discardTranscript();
    chat.epoch = null;
    chat.failureKind = 'vault';
    chat.mode = 'failed';
    renderChat();
    focusChatControl();
    return { ok: false, mode: 'failed', vault: v };
  }

  const epoch = v.lockEpoch;
  if ((chat.transcriptEpoch !== null && chat.transcriptEpoch !== epoch)
      || (chat.pendingSend !== null && chat.pendingSend.epoch !== epoch)) {
    discardTranscript();
  }
  if (!chat.pendingRecovered && !chat.pendingSend && !chat.deliveryUnconfirmed) {
    /** @type {any} */
    let recoveryReply;
    try {
      recoveryReply = await uiRuntime.send({
        type: 'app/actor-chat',
        appId,
        checkOnly: true,
        recoverPending: true,
        ...(verifyStorageWrite ? { verifyStorageWrite: true } : {}),
      });
    } catch {
      if (chat.checkSeq !== mySeq) return { ok: false, mode: chat.mode, vault: null };
      chat.failureKind = verifyStorageWrite ? prevFailureKind : 'vault';
      chat.mode = 'failed';
      renderChat();
      focusChatControl();
      return { ok: false, mode: 'failed', vault: v };
    }
    if (chat.checkSeq !== mySeq) return { ok: false, mode: chat.mode, vault: null };
    if (recoveryReply?.error === 'vault-locked') {
      discardTranscript();
      chat.failureKind = null;
      chat.mode = 'locked';
      chat.epoch = null;
      renderChat();
      focusChatControl();
      return { ok: true, mode: 'locked', vault: v };
    }
    if ((recoveryReply?.ok === true && recoveryReply?.status === 'idle' && !recoveryReply?.operationId)
        || recoveryReply?.error === 'app_actor_chat_owner_missing') {
      chat.pendingRecovered = true;
    } else if (typeof recoveryReply?.operationId === 'string'
        && recoveryReply.operationId.length > 0
        && (recoveryReply?.status === 'pending' || recoveryReply?.status === 'unknown')) {
      chat.pendingRecovered = true;
      chat.deliveryUnconfirmed = true;
      chat.unconfirmedOp = { operationId: recoveryReply.operationId, prompt: '', row: null };
    } else {
      chat.failureKind = recoveryReply?.error === 'app_actor_chat_storage_unavailable'
        ? (verifyStorageWrite ? prevFailureKind : 'storage-check')
        : 'vault';
      chat.mode = 'failed';
      renderChat();
      focusChatControl();
      return { ok: false, mode: 'failed', vault: v };
    }
  }
  chat.failureKind = null;
  chat.mode = 'unlocked';
  chat.epoch = epoch;
  let finishedAgentPrompt = false;
  if (vaultPromptOpen) {
    finishedAgentPrompt = vaultPromptScope === 'agent';
    vaultPromptState = null;
    closeVaultPrompt(!finishedAgentPrompt || !actorChatDrawer.hidden);
  }
  let ackTask = null;
  if (chat.pendingSend?.settled) {
    const ready = chat.pendingSend;
    chat.pendingSend = null;
    ackTask = ready.stale ? applyStaleSettledSend(ready) : applySettledSend(ready);
  }
  renderChat();
  focusChatControl(finishedAgentPrompt);
  if (ackTask) await ackTask;
  return { ok: chat.mode === 'unlocked', mode: chat.mode, vault: v };
};

/** @param {{ promptScope?: 'agent' | 'share' | 'join' }} [options] */
const openVaultPrompt = async ({ promptScope = 'agent' } = {}) => {
  if (document.activeElement instanceof HTMLElement) {
    vaultPromptReturnFocus = document.activeElement;
  }
  const myNonce = ++vaultPromptNonce;
  const checkTask = checkChatVaultStatus({ focus: promptScope === 'agent' });
  try {
    const [check, mithrilMod, gateMod] = await Promise.all([
      checkTask,
      import('/vendor/mithril/mithril.js'),
      import('/sidepanel/components/vault-gate.js'),
    ]);
    if (vaultPromptNonce !== myNonce) return;
    if (check.mode === 'unlocked') return;
    if (check.mode !== 'locked' || !check.vault) {
      if (check.mode === 'failed') showNotice('Could not open unlock prompt. Try again.');
      return;
    }
    const m = mithrilMod.default;
    const { VaultGate } = gateMod;
    vaultPromptMithril = m;
    const promptState = { hydrated: true, vault: { ...check.vault }, settings: {} };
    vaultPromptState = promptState;
    vaultPromptScope = promptScope;
    vaultPromptOpen = true;
    vaultPromptRoot.hidden = false;
    frame.inert = true;
    m.mount(vaultPromptRoot, {
      view: () => {
        const label = promptScope === 'share'
          ? (promptState.vault.initialized ? 'Unlock to share' : 'Set up your vault')
          : promptScope === 'join'
            ? (promptState.vault.initialized ? 'Unlock to join' : 'Set up your vault')
            : (promptState.vault.initialized ? 'Unlock your agent' : 'Set up your agent');
        return m('.vault-prompt-backdrop', {
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': label,
        }, m('.vault-prompt-card', [
          m(VaultGate, {
            state: /** @type {any} */ (promptState),
            send: (/** @type {any} */ msg) => uiRuntime.send(msg),
            promptScope,
            onRetryCleanup: async () => { await checkChatVaultStatus(); },
            onUnlocked: () => {
              if (!vaultPromptOpen || vaultPromptNonce !== myNonce) return;
              vaultPromptState = null;
              closeVaultPrompt(true);
              void checkChatVaultStatus({ focus: promptScope === 'agent' });
            },
          }),
          m('.vault-prompt-actions', m('button.secondary', {
            type: 'button',
            onclick: () => {
              vaultPromptState = null;
              closeVaultPrompt(true);
            },
          }, 'Cancel')),
        ]));
      },
    });
  } catch {
    showNotice('Could not open unlock prompt. Try again.');
  }
};

const sendActorChatMessage = async () => {
  const prompt = actorChatInput.value.trim();
  if (!prompt || actorChatInput.disabled || chat.mode !== 'unlocked'
      || !isKnownEpoch(chat.epoch) || chat.pendingSend !== null
      || chat.deliveryUnconfirmed || chat.pendingAcks > 0) return;
  const epoch = chat.epoch;
  const row = { role: /** @type {'user'} */ ('user'), text: prompt };
  if (chat.transcriptEpoch !== epoch) {
    chat.transcriptEpoch = epoch;
    chat.entries = [];
  }
  chat.entries.push(row);
  chat.draft = '';
  const operationId = typeof globalThis.crypto?.randomUUID === 'function'
    ? `app-chat-${globalThis.crypto.randomUUID()}`
    : `app-chat-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  /** @type {PendingChatSend} */
  const mySend = { epoch, operationId, prompt, row, settled: null, stale: false };
  chat.pendingSend = mySend;
  renderChat();

  /** @param {'reply' | 'error'} kind @param {any} value */
  const settle = (kind, value) => {
    const confirmedLockRefusal = kind === 'reply'
      && value?.ok !== true
      && value?.error === 'vault-locked'
      && value?.outcomeKnown !== false;
    if (confirmedLockRefusal) {
      if (chat.pendingSend === mySend) {
        const idx = chat.entries.lastIndexOf(row);
        if (idx >= 0) chat.entries.splice(idx, 1);
        chat.pendingSend = null;
      }
      if (chat.mode === 'unlocked' && !chat.pendingSend && actorChatInput.value) {
        chat.draft = actorChatInput.value;
      }
      if (!chat.draft) chat.draft = prompt;
      if (chat.mode === 'unlocked' && chat.epoch !== epoch) {
        renderChat();
        return;
      }
      if (!vaultPromptOpen) void openVaultPrompt({ promptScope: 'agent' });
      else void checkChatVaultStatus();
      return;
    }
    if (chat.pendingSend !== mySend) return;
    mySend.settled = { kind, value };
    if (mySend.stale) {
      chat.pendingSend = null;
      const ackTask = applyStaleSettledSend(mySend);
      renderChat();
      if (!actorChatInput.disabled && !actorChatDrawer.hidden
          && (isBodyFocus() || isChatElement(document.activeElement))) {
        actorChatInput.focus({ preventScroll: true });
      }
      return ackTask;
    }
    if (chat.mode !== 'unlocked') {
      renderChat();
      return null;
    }
    chat.pendingSend = null;
    const ackTask = applySettledSend(mySend);
    renderChat();
    if (!actorChatInput.disabled && !actorChatDrawer.hidden
        && (isBodyFocus() || isChatElement(document.activeElement))) {
      actorChatInput.focus({ preventScroll: true });
    }
    return ackTask;
  };

  try {
    const reply = /** @type {any} */ (await uiRuntime.send({
      type: 'app/actor-chat', appId, message: prompt, operationId,
    }));
    await settle('reply', reply);
  } catch (cause) {
    await settle('error', cause);
  }
};

const checkActorChatDelivery = async () => {
  if (!chat.deliveryUnconfirmed || !chat.unconfirmedOp || chat.checkingDelivery || chat.mode !== 'unlocked') return;
  const op = chat.unconfirmedOp;
  const epoch = chat.epoch;
  const myDeliveryCheckSeq = ++chat.deliveryCheckSeq;
  chat.checkingDelivery = true;
  renderChat();
  /** @type {string | null} */ let ackOpId = null;
  /** @type {'replied' | 'failed'} */ let ackOutcome = 'failed';
  try {
    const reply = /** @type {any} */ (await uiRuntime.send({
      type: 'app/actor-chat',
      appId,
      checkOnly: true,
      operationId: op.operationId,
    }));
    if (chat.deliveryCheckSeq !== myDeliveryCheckSeq || chat.mode !== 'unlocked'
        || chat.epoch !== epoch || chat.unconfirmedOp !== op) return;
    if (chat.transcriptEpoch !== epoch) {
      chat.transcriptEpoch = epoch;
      chat.entries = [];
    }
    if (reply?.ok === true && typeof reply.content === 'string'
        && reply.operationId === op.operationId) {
      chat.deliveryUnconfirmed = false;
      chat.unconfirmedOp = null;
      chat.entries.push({ role: 'actor', text: reply.content });
      ackOpId = op.operationId;
      ackOutcome = 'replied';
    } else if (reply?.status === 'failed'
        && reply?.outcomeKnown === true
        && reply?.operationId === op.operationId) {
      chat.deliveryUnconfirmed = false;
      chat.unconfirmedOp = null;
      if (op.row) {
        const idx = chat.entries.lastIndexOf(op.row);
        if (idx >= 0) chat.entries.splice(idx, 1);
      }
      const restoredDraft = Boolean(op.prompt && !chat.draft);
      if (restoredDraft) chat.draft = op.prompt;
      const mapped = mapError(reply?.error);
      const fixed = ['provider-key-missing', 'unknown-provider', 'actor-recovery-pending', 'provider-usage-limit', 'provider-http-401', 'provider-http-429', 'provider-http-529', 'insufficient_quota'].some((code) => mapError(code) === mapped);
      chat.entries.push({
        role: 'status',
        text: fixed
          ? mapped.replace(/\p{Dash_Punctuation}/gu, '-')
          : restoredDraft
            ? 'The earlier message did not go through. Your draft was restored.'
            : 'The earlier message did not go through. You can send a new message.',
      });
      ackOpId = op.operationId;
      ackOutcome = 'failed';
    } else if (reply?.status === 'pending') {
      chat.entries.push({
        role: 'status',
        text: 'Still waiting to confirm whether that message went through. Check status again in a moment.',
      });
    } else if (reply?.error === 'vault-locked') {
      chat.entries.push({
        role: 'status',
        text: 'Could not check message status while the vault is locked. Unlock and check status again.',
      });
    } else if (reply?.phase === 'startup' || reply?.error === 'app_actor_chat_storage_unavailable'
        || (reply?.ok === false && reply?.status !== 'unknown')) {
      chat.entries.push({
        role: 'status',
        text: 'Could not check message status right now. Try checking status again in a moment.',
      });
    } else {
      chat.entries.push({
        role: 'status',
        text: 'Peerd could not confirm whether that message went through. Check the app for changes. Sending stays paused until a final result arrives.',
      });
    }
  } catch {
    if (chat.deliveryCheckSeq === myDeliveryCheckSeq && chat.mode === 'unlocked'
        && chat.epoch === epoch && chat.unconfirmedOp === op) {
      if (chat.transcriptEpoch !== epoch) {
        chat.transcriptEpoch = epoch;
        chat.entries = [];
      }
      chat.entries.push({
        role: 'status',
        text: 'Could not check message status right now. Try checking status again in a moment.',
      });
    }
  } finally {
    if (chat.deliveryCheckSeq === myDeliveryCheckSeq) {
      chat.checkingDelivery = false;
      renderChat();
    }
  }
  if (ackOpId) await acknowledgePendingOperation(ackOpId, ackOutcome);
};

renderChat();

actorChatToggle.addEventListener('click', () => setActorChatOpen(Boolean(actorChatDrawer.hidden)));
actorChatClose.addEventListener('click', () => setActorChatOpen(false));
actorChatSend.addEventListener('click', sendActorChatMessage);
actorChatCheckDelivery.addEventListener('click', () => { void checkActorChatDelivery(); });
actorChatUnlock.addEventListener('click', () => { void openVaultPrompt({ promptScope: 'agent' }); });
actorChatRetry.addEventListener('click', () => { void checkChatVaultStatus({ focus: true }); });
document.addEventListener('focusin', (event) => {
  const target = event?.target;
  if (!target || target === document.body || target === document.documentElement) return;
  if (target !== actorChatInput) chat.restoreInputFocus = false;
  if (!isChatElement(target)) {
    chat.focusOnSettle = false;
    chat.focusOrigin = null;
  }
});
actorChatInput.addEventListener('input', () => {
  if (chat.mode === 'unlocked' && !chat.pendingSend && !chat.deliveryUnconfirmed) chat.draft = actorChatInput.value;
});
actorChatInput.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  sendActorChatMessage();
});

if (!appId) {
  fail('No appId in URL hash.');
  throw new Error('No appId in URL hash');
}

const opfs = opfsHelpers(['peerd-apps', appId]);
const appData = createAppDataClient({ appId, opfs, send: (message) => uiRuntime.send(/** @type {any} */ (message)) });
/** @type {Set<Promise<void>>} */
const pendingAppDataRequests = new Set();
/** @type {{ name: string, entryFile: string, fileKinds: Record<string, 'text' | 'binary'>, dweb: any, agent: { kind: string, name?: string, instructions?: string, runtime?: string[] } } | null} */
let appMeta = null;        // { name, entryFile }
/** @type {Awaited<ReturnType<typeof createEditor>> | null} */
let editorApi = null;
let mode = 'render';
const binaryFilePaths = new Set();

// Repository replacement must first drain the editor's debounced write. The
// SW requests this before taking the repository coordinator; taking the lock
// first would deadlock because flushSave itself writes through that lane.
browser.runtime.onMessage.addListener(/** @type {any} */ ((
  /** @type {any} */ message,
  /** @type {any} */ sender,
  /** @type {(value:any)=>void} */ sendResponse,
) => {
  if (isServiceWorkerSender(sender) && message?.type === 'vault/state') {
    if (document.visibilityState === 'hidden') hideChatForSuspension();
    else void checkChatVaultStatus();
    return false;
  }
  if (!isServiceWorkerSender(sender)
      || message?.type !== 'app/quiesce'
      || message.appId !== appId) return false;
  if (message.action === 'invalidate-dweb') {
    dwebBridgeLifecycle.invalidate().then(
      () => sendResponse({ ok: true }),
      (/** @type {{message?:string}} */ error) => sendResponse({ ok: false, error: error?.message ?? String(error) }),
    );
    return true;
  }
  if (message.action === 'release') {
    document.body.inert = false;
    sendResponse({ ok: true });
    return false;
  }
  if (message.action !== 'acquire') {
    sendResponse({ ok: false, error: 'invalid App quiesce action' });
    return false;
  }
  document.body.inert = true;
  Promise.resolve(editorApi?.flushSave?.()).then(
    () => sendResponse({ ok: true }),
    (error) => {
      document.body.inert = false;
      sendResponse({ ok: false, error: /** @type {{message?:string}} */ (error)?.message ?? String(error) });
    },
  );
  return true;
}));
/** @type {HTMLElement | null} */
let saveReturnFocus = null;
let saveOutcomeUnknown = false;
/** @param {unknown} reply @param {string} knownMessage */
const replyFailure = (reply, knownMessage) => Object.assign(
  new Error(/** @type {{outcomeKnown?:boolean}} */ (reply)?.outcomeKnown === false
    ? 'Peerd could not confirm whether the change finished.' : knownMessage),
  /** @type {object} */ (reply ?? {}),
);
/** @param {string} path @param {unknown} error @param {'save'|'create'|'delete'} [action] */
const showSaveFailure = (path, error, action = 'save') => {
  if (saveStatus.hidden && document.activeElement instanceof HTMLElement) {
    saveReturnFocus = document.activeElement;
  }
  const refusal = /** @type {{outcomeKnown?:boolean,error?:string,code?:string}} */ (error);
  saveOutcomeUnknown ||= refusal?.outcomeKnown === false;
  const pastAction = action === 'delete' ? 'deleted' : action === 'create' ? 'created' : 'saved';
  saveMessage.textContent = saveOutcomeUnknown
    ? `Peerd could not confirm whether ${path} was ${pastAction}. Your edits are still open. Download a copy before reopening the App to check the saved file.`
    : refusal?.error === 'vault-locked'
      ? `Could not ${action} ${path}: the vault is locked. Your edits are still open. Unlock it in the Peerd panel, then retry.`
    : refusal?.code === 'app-file-invalid-json'
      ? `${path} is not valid JSON, so it is not saved yet. Fix the JSON to save it.`
    : `Could not ${action} ${path}. Your edits are still open. Reduce the file or free browser storage, then retry.`;
  saveStatus.hidden = false;
  saveRetry.disabled = false;
  saveRetry.textContent = saveOutcomeUnknown ? 'Download edits' : 'Retry';
};
const clearSaveFailure = () => {
  // why: an editor's clean-state callback is not a receipt or reconciliation.
  if (saveOutcomeUnknown) return;
  const restoreFocus = saveStatus.contains(document.activeElement);
  saveStatus.hidden = true;
  if (restoreFocus) {
    if (saveReturnFocus?.isConnected) saveReturnFocus.focus({ preventScroll: true });
    else editorApi?.focus?.();
  }
  saveReturnFocus = null;
};
saveRetry.addEventListener('click', async () => {
  if (!editorApi) return;
  if (saveOutcomeUnknown) {
    // why: a lost save receipt may be the only copy of these edits. Export
    // the current buffer without replacing it or repeating the uncertain write.
    const url = URL.createObjectURL(new Blob([editorApi.getActiveContent()], { type: 'text/plain;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = editorApi.getActiveFile().split('/').at(-1) || 'app-edits.txt';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return;
  }
  saveRetry.disabled = true;
  try {
    await editorApi.flushSave();
    if (!editorApi.hasUnsavedChanges()) clearSaveFailure();
  } catch { saveRetry.disabled = false; }
});
window.addEventListener('beforeunload', (event) => {
  if (!editorApi?.hasUnsavedChanges()) return;
  event.preventDefault();
  event.returnValue = '';
});
/** @param {unknown} value */
const copyFileKinds = (value) => Object.assign(
  Object.create(null),
  value && typeof value === 'object' ? value : {},
);
const APP_DATA_PATH_RE = /^data\/[a-z0-9][a-z0-9._-]{0,63}\.json$/i;

// ---------------------------------------------------------------------------
// Render mode — compose multi-file from OPFS, post to the runner iframe
// ---------------------------------------------------------------------------

const readForRender = async () => {
  const entries = await opfs.list();
  /** @type {Record<string, string>} */
  const textFiles = Object.create(null);
  /** @type {Record<string, ArrayBuffer>} */
  const binaryAssets = Object.create(null);
  // why: The App file server answers reads of text files too. It needs the
  // original bytes, because decoding is lossy for invalid UTF-8 and a BOM.
  /** @type {Record<string, ArrayBuffer>} */
  const textBytes = Object.create(null);
  binaryFilePaths.clear();
  for (const e of entries) {
    const path = e.path.replace(/^\/+/, '');
    const bytes = await opfs.readBytes(path);
    if (APP_DATA_PATH_RE.test(path)) {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      JSON.parse(text);
      textFiles[path] = text;
      textBytes[path] = bytes.buffer;
      continue;
    }
    if (isBinaryAppFile(path, bytes, appMeta?.fileKinds?.[path])) {
      binaryFilePaths.add(path);
      binaryAssets[path] = bytes.buffer;
    } else {
      textFiles[path] = new TextDecoder().decode(bytes);
      textBytes[path] = bytes.buffer;
    }
  }
  return { textFiles, textBytes, binaryAssets };
};

// Built-in libraries available to every app without a download. Apps run in
// a sandboxed iframe (opaque origin, no ES-module resolution), so the one
// canonical vendored source is projected to a classic script before compose.
// Lazily fetched + cached; compose omits it from rendered output unless referenced.
/** @type {Record<string, {path:string, toClassic:(source:string)=>string}>} */
const BUILTIN_LIBS = {
  'mithril.js': { path: '/vendor/mithril/mithril.js', toClassic: mithrilClassicSource },
};
/** @type {Record<string, string>} */
const builtinCache = {};
/** @param {string} name */
const loadBuiltinLib = async (name) => {
  if (builtinCache[name] != null) return builtinCache[name];
  const spec = BUILTIN_LIBS[name];
  if (!spec) throw new TypeError(`unknown-builtin-library:${name}`);
  // why: fetches our OWN bundled asset via a chrome-extension:// URL
  // (runtime.getURL), not a network egress. The egress allowlist
  // intentionally wouldn't admit our own extension origin, so safeFetch
  // isn't the right tool here (same case as peerd-runtime/loop/system-prompt.js).
  // eslint-disable-next-line no-restricted-globals
  const res = await fetch(browser.runtime.getURL(spec.path));
  if (!res.ok) throw new Error(`builtin ${name}: HTTP ${res.status}`);
  builtinCache[name] = spec.toClassic(await res.text());
  return builtinCache[name];
};

// Inject built-in libs the app didn't ship itself, so `<script
// src="./mithril.js">` resolves. composeApp only inlines REFERENCED
// files, so unused injections cost nothing in the rendered output.
/** @param {Record<string, string>} files */
const withBuiltinLibs = async (files) => {
  for (const name of Object.keys(BUILTIN_LIBS)) {
    if (name in files) continue;  // app shipped its own — respect it
    try { files[name] = await loadBuiltinLib(name); }
    catch (e) { console.warn('[app-tab] builtin lib inject failed:', name, e); }
  }
  return files;
};

/** @type {'idle' | 'awaiting-ready' | 'ready' | 'delivered' | 'suspended' | 'poisoned'} */
let runnerPhase = 'idle';
// Watchdog timer for the runner-ready handshake — so a runner iframe that
// throws / never loads doesn't strand the app on the boot screen forever.
/** @type {ReturnType<typeof setTimeout> | null} */
let runnerWatchdog = null;
/** @type {string | null} */
let pendingBody = null;
/** @type {import('/shared/app-runtime-contract.js').AppRuntime | undefined} */
let pendingRuntime;
/** @type {string[]} */
let runnerFeatures = [];
/** @type {Record<string, ArrayBuffer>} */
let pendingAssets = {};
/** @type {Record<string, ArrayBuffer>} */
let pendingFiles = {};
/** @type {MessagePort | null} */
let runnerPort = null;
// The frame starts with NO src, so the browser fires one `load` for its initial
// about:blank — before we've ever pointed it at the runner. That isn't an app
// navigation; flip this true once we DO start the runner so the load handler
// ignores that first empty load (it would otherwise log a spurious "navigated
// unexpectedly" on every open).
let runnerStarted = false;
// The runner renders the app body with document.open()/write()/close() — and
// closing a written document fires a FRESH `load` on the iframe. That load is
// OUR delivery, not the app navigating away; flip this true right before we
// post the body so the load handler consumes it instead of mistaking it for an
// app navigation (which would log a spurious warning AND tear down the dweb
// bridge we just attached on runner-ready). One-shot per delivery.
let expectingBodyLoad = false;
let linkPromptOpen = false;
const PROBLEM_NOTICE_ID = 'app-problem-notice';
let problemNotices = appProblemNotices();
let runnerGeneration = 0;
let agentCallSequence = 0;
/** @type {Map<string, { resolve: (value: unknown) => void, timer: ReturnType<typeof setTimeout>, op: 'observe'|'act' }>} */
const agentCallPending = new Map();
const APP_AGENT_RESULT_MAX_CHARS = 100_000;

/** @param {string} reason */
const rejectAgentCalls = (reason) => {
  for (const pending of agentCallPending.values()) {
    clearTimeout(pending.timer);
    pending.resolve({ ok: false, error: reason, outcomeKnown: false, outcomeKind: 'transport-lost' });
  }
  agentCallPending.clear();
};

// The service worker reaches the App's opt-in playtest API only through this
// exact tab. The sandbox remains opaque and offline: this relay grants no
// browser primitive, just request/reply with code already inside the App.
browser.runtime.onMessage.addListener((/** @type {any} */ message, /** @type {any} */ sender) => {
  if (!isServiceWorkerSender(sender)
      || message?.type !== 'app/agent-call'
      || message.appId !== appId) return false;
  if (mode !== 'render' || runnerPhase !== 'delivered' || !frame.contentWindow) {
    return Promise.resolve({ ok: false, error: 'app_runtime_not_ready', outcomeKnown: true, outcomeKind: 'pre-effect-failure' });
  }
  const op = message.op;
  if ((op !== 'observe' && op !== 'act')
      || (op === 'observe' && appMeta?.agent?.runtime?.includes('observe') !== true)
      || (op === 'act' && appMeta?.agent?.runtime?.includes('act') !== true)) {
    return Promise.resolve({ ok: false, error: 'app_runtime_operation_not_declared', outcomeKnown: true, outcomeKind: 'pre-effect-failure' });
  }
  const id = `${runnerGeneration}:${++agentCallSequence}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      agentCallPending.delete(id);
      recoverPoisonedRunner();
      resolve({ ok: false, error: 'app_runtime_call_timed_out_outcome_unknown', outcomeKnown: false, outcomeKind: 'transport-lost' });
    }, 12_000);
    agentCallPending.set(id, { resolve, timer, op });
    frame.contentWindow?.postMessage({
      peerd: 'app:agent:request', id, op, args: message.args ?? {},
    }, '*');
  });
});

const tryDeliver = () => {
  if (runnerPhase !== 'ready' || pendingBody == null) return;
  try { assertAppRuntime(pendingRuntime, runnerFeatures); }
  catch (error) { fail(/** @type {Error} */ (error).message); return; }
  expectingBodyLoad = true;
  // why: sandbox flags are fixed for the active document. Removing script
  // permission here leaves the already-loaded trusted runner able to execute
  // the App, while every later data:, blob:, or URL navigation enters a realm
  // where scripts cannot run. startRunner restores the token only for a fresh
  // trusted runner load.
  frame.sandbox.remove('allow-scripts');
  runnerPort?.postMessage(
    {
      type: 'app-body',
      html: pendingBody,
      assets: pendingAssets,
      files: pendingFiles,
      entry: appMeta?.entryFile,
      agentRuntime: {
        observe: appMeta?.agent?.runtime?.includes('observe') === true,
        act: appMeta?.agent?.runtime?.includes('act') === true,
      },
    },
    [...Object.values(pendingAssets), ...Object.values(pendingFiles)],
  );
  // Transfer detaches these parent-side buffers. Clear the queue immediately;
  // every later delivery re-reads OPFS and gets fresh ownership.
  pendingBody = null;
  pendingAssets = {};
  pendingFiles = {};
  runnerPhase = 'delivered';
  if (appMeta?.name) document.title = appMeta.name;
  boot.classList.add('is-hidden');
};

const startRunner = () => {
  rejectAgentCalls('app_runtime_restarted');
  runnerPort?.close();
  runnerPort = null;
  runnerPhase = 'awaiting-ready';
  runnerFeatures = [];
  runnerStarted = true;
  runnerGeneration += 1;
  frame.sandbox.add('allow-scripts');
  frame.src = `/engine-tabs/app-tab/runner.html#${runnerGeneration}`;
  if (runnerWatchdog) clearTimeout(runnerWatchdog);
  runnerWatchdog = setTimeout(() => {
    if (runnerPhase === 'awaiting-ready') {
      fail('the app runner did not start. Try reopening the app or reload this tab.');
    }
  }, 8000);
};

/** Stop the current App document before the editor becomes interactive. */
const suspendRunnerForEdit = async () => {
  rejectAgentCalls('app_runtime_suspended_for_editing');
  if (runnerWatchdog) { clearTimeout(runnerWatchdog); runnerWatchdog = null; }
  runnerPort?.close();
  runnerPort = null;
  pendingBody = null;
  pendingAssets = {};
  pendingFiles = {};
  runnerPhase = 'suspended';
  runnerStarted = false;
  expectingBodyLoad = false;
  // why: The reasons of this load end with it. A load that the App starts by a
  // navigation of its own frame does not come here, so it gets no new set.
  document.getElementById(PROBLEM_NOTICE_ID)?.remove();
  problemNotices = appProblemNotices();
  await dwebBridgeLifecycle.dispose();
  // why: stop the old document and finish accepted writes before the editor reads files.
  frame.src = 'about:blank';
  await Promise.allSettled(pendingAppDataRequests);
};

let poisonRecoveryScheduled = false;
const recoverPoisonedRunner = () => {
  if (poisonRecoveryScheduled) return;
  poisonRecoveryScheduled = true;
  runnerPhase = 'poisoned';
  rejectAgentCalls('app_runtime_generation_poisoned');
  setTimeout(() => {
    poisonRecoveryScheduled = false;
    if (mode !== 'render') return;
    appMeta = null;
    runnerPhase = 'idle';
    renderMode().catch((error) => fail(
      /** @type {{message?:string}} */ (error)?.message ?? String(error),
    ));
  }, 0);
};

const initializeRunnerChannel = () => {
  const channel = new MessageChannel();
  runnerPort = channel.port1;
  runnerPort.addEventListener('message', (event) => {
    if (runnerPhase !== 'awaiting-ready') return;
    if (event.data?.type === 'runner-failed') {
      fail('The browser could not enforce the App sandbox.');
      return;
    }
    if (event.data?.type !== 'runner-ready') return;
    // This private port belongs to the trusted runner before App code loads.
    // Treat absence/malformed reports as no features, never optimistic support.
    runnerFeatures = Array.isArray(event.data.runtimeFeatures)
      ? event.data.runtimeFeatures.filter((/** @type {unknown} */ feature) => feature === 'wasm-core' || feature === 'wasm-simd') : [];
    runnerPhase = 'ready';
    if (runnerWatchdog) { clearTimeout(runnerWatchdog); runnerWatchdog = null; }
    tryDeliver();
    attachDwebBridge();
  });
  runnerPort.start();
  frame.contentWindow?.postMessage({ type: 'runner-init' }, '*', [channel.port2]);
};

const renderMode = async () => {
  mode = 'render';
  void checkChatVaultStatus();
  document.body.classList.remove('mode-edit');
  document.body.classList.add('mode-render');
  nameToggle('Edit');
  // why: the editor panel (z-index 20) is shown/hidden ONLY by its
  // `hidden` attribute. editMode() unhides it; without re-hiding here it
  // stays painted over the freshly-rendered iframe, so toggling View
  // looked like a no-op even though the render happened underneath.
  editorPanel.hidden = true;

  // Always refetch on entry. Edit mode can change peerd.json and a dweb update
  // can replace the package while this tab remains alive.
  const meta = /** @type {any} */ (await uiRuntime.send({ type: 'app/get-meta', appId }));
  if (!meta?.ok) { fail('App metadata is temporarily unavailable.', { retryActor: true }); return; }
  appMeta = {
    name: meta.name,
    entryFile: meta.entryFile,
    fileKinds: copyFileKinds(meta.fileKinds),
    dweb: meta.dweb ?? null,
    agent: meta.agent ?? { kind: 'bound-app' },
  };
  chat.appName = appMeta.name || '';
  actorChatName.textContent = appMeta.name || 'App chat';
  dwebBridgeLifecycle.allow();
  attachDwebBridge(); // no-op unless this app is a dwapp on a dweb build

  let textFiles, textBytes, binaryAssets;
  try { ({ textFiles, textBytes, binaryAssets } = await readForRender()); }
  catch (e) { fail(`couldn't read app files: ${/** @type {{ message?: string }} */ (e)?.message ?? String(e)}`); return; }

  if (!(appMeta.entryFile in textFiles)) {
    fail(`entry file ${appMeta.entryFile} not found in OPFS`);
    return;
  }

  let runtime;
  try {
    runtime = appRuntimeFromFiles({ ...textFiles, ...(binaryAssets['peerd.json']
      ? { 'peerd.json': new Uint8Array(binaryAssets['peerd.json']) } : {}) });
  }
  catch (error) { fail(/** @type {Error} */ (error).message); return; }

  // Make built-in libs (Mithril) available before composing.
  await withBuiltinLibs(textFiles);

  let composed;
  try { composed = stripMetaRefresh(composeApp(textFiles, appMeta.entryFile)); }
  catch (e) { fail(`compose failed: ${/** @type {{ message?: string }} */ (e)?.message ?? String(e)}`); return; }

  // Ensure the iframe is in the DOM (re-create on mode switch).
  if (!frame.isConnected) document.querySelector('.frame-host')?.appendChild(frame);
  frame.hidden = false;
  // Commit requirements and bytes together after asynchronous preparation.
  pendingRuntime = runtime;
  pendingBody = composed;
  pendingAssets = binaryAssets;
  pendingFiles = textBytes;

  if (runnerPhase === 'ready') {
    tryDeliver();
  } else if (runnerPhase !== 'awaiting-ready') startRunner();
};

// The trusted embedding page owns frame-src, so it sees blocked attempts to
// replace the runner. Keep the notice URL-free: App input must not reach a
// trusted UI surface without normalization.
window.addEventListener('securitypolicyviolation', (event) => {
  if (!String(event.effectiveDirective).startsWith('frame-src')) return;
  showNotice('Blocked navigation: Apps stay inside their offline sandbox.');
});

window.addEventListener('message', (/** @type {MessageEvent} */ e) => {
  if (e.source !== frame.contentWindow) return;
  if (e.data?.type === 'runner-loaded') {
    if (runnerPhase === 'awaiting-ready'
        && runnerPort == null
        && e.data.generation === String(runnerGeneration)) {
      initializeRunnerChannel();
    }
    return;
  }
  if (e.data?.peerd === 'app:data:request' && runnerPhase === 'delivered') {
    const id = typeof e.data.id === 'string' && e.data.id.length <= 100 ? e.data.id : null;
    const op = ['get', 'set', 'delete', 'list'].includes(e.data.op) ? e.data.op : null;
    if (!id || !op) return;
    const pending = appData.request(op, e.data.key, e.data.json).then((reply) => {
      frame.contentWindow?.postMessage({
        peerd: 'app:data:result', id, ok: reply.ok,
        ...(reply.ok ? { value: reply.value } : { error: String(reply.error || 'App data request failed').slice(0, 1_000) }),
      }, '*');
    }).catch((error) => frame.contentWindow?.postMessage({
      peerd: 'app:data:result', id, ok: false, error: String(error?.message ?? error).slice(0, 1_000),
    }, '*'));
    pendingAppDataRequests.add(pending);
    void pending.finally(() => pendingAppDataRequests.delete(pending));
    return;
  }
  if (e.data?.peerd === 'app:agent:open' && runnerPhase === 'delivered') {
    setActorChatOpen(true);
    return;
  }
  if (e.data?.peerd === 'app:agent:result') {
    const pending = agentCallPending.get(e.data.id);
    if (!pending) return;
    agentCallPending.delete(e.data.id);
    clearTimeout(pending.timer);
    if (e.data.ok !== true) {
      // Only this trusted host's checks above can prove an act was refused
      // before dispatch. Once posted into the App document, a handler may
      // mutate and then throw (or forge an unclassified failure), so every
      // rejected act has unknown outcome and retires this document generation.
      const postDispatchActFailure = pending.op === 'act';
      const outcomeUnknown = postDispatchActFailure
        || e.data.outcomeKnown === false
        || e.data.poisoned === true;
      pending.resolve({
        ok: false,
        error: String(e.data.error || 'app_runtime_operation_failed').slice(0, 1_000),
        ...(outcomeUnknown
          ? { outcomeKnown: false, outcomeKind: 'transport-lost' }
          : { outcomeKnown: true, outcomeKind: 'pre-effect-failure' }),
      });
      if (outcomeUnknown) recoverPoisonedRunner();
      return;
    }
    try {
      const value = e.data.value ?? null;
      const encoded = JSON.stringify(value);
      if (typeof encoded !== 'string' || encoded.length > APP_AGENT_RESULT_MAX_CHARS) {
        pending.resolve({
          ok: false,
          error: 'app_runtime_result_too_large',
          ...(pending.op === 'act'
            ? { outcomeKnown: false, outcomeKind: 'transport-lost' }
            : { outcomeKnown: true, outcomeKind: 'pre-effect-failure' }),
        });
        if (pending.op === 'act') recoverPoisonedRunner();
      } else pending.resolve({ ok: true, value });
    } catch {
      pending.resolve({
        ok: false,
        error: 'app_runtime_result_not_serializable',
        ...(pending.op === 'act'
          ? { outcomeKnown: false, outcomeKind: 'transport-lost' }
          : { outcomeKnown: true, outcomeKind: 'pre-effect-failure' }),
      });
      if (pending.op === 'act') recoverPoisonedRunner();
    }
    return;
  }
  if ((e.data?.type === 'app-policy-blocked' || e.data?.type === 'app-problem') && runnerPhase === 'delivered') {
    const shown = document.getElementById(NOTICE_ID);
    const shownText = shown?.querySelector('span')?.firstChild?.textContent;
    const notice = problemNotices.next(e.data, shownText);
    // why only a new timer: the same notice is on screen, so it must not blink or be read out again.
    if (shown && notice?.text === shownText) closeNoticeLater(shown);
    // why its own element: no other notice replaces or closes the reason that stays.
    else if (notice) {
      showNotice(notice.text, {
        details: notice.details, persistent: notice.stays, id: notice.stays ? PROBLEM_NOTICE_ID : undefined,
      });
    }
    return;
  }
  if (e.data?.type === 'app-link' && runnerPhase === 'delivered') {
    if (linkPromptOpen) { showNotice('Finish the open-link prompt first.'); return; }
    let target;
    try { target = new URL(String(e.data.href)); }
    catch { showNotice('That link is unavailable inside this offline App.'); return; }
    if (!['http:', 'https:'].includes(target.protocol)) {
      showNotice('Only confirmed HTTP(S) links can leave an App.');
      return;
    }
    const safeTarget = new URL(target.href);
    safeTarget.username = '';
    safeTarget.password = '';
    const remainder = `${safeTarget.pathname}${safeTarget.search}${safeTarget.hash}`;
    const shownRemainder = remainder.length > 120 ? `${remainder.slice(0, 117)}…` : remainder;
    const shown = `${safeTarget.origin}${shownRemainder}`;
    linkPromptOpen = true;
    confirmAction({ appName: appMeta?.name ?? 'This App', detail: `open this external link: ${shown}`, approveLabel: 'Open link' })
      .then((allowed) => {
        if (allowed) return browser.tabs.create({ url: safeTarget.href });
        return undefined;
      })
      .catch(() => showNotice('The external link could not be opened.'))
      .finally(() => { linkPromptOpen = false; });
  }
});

// A frame load WE didn't initiate means the app navigated its own (sandboxed)
// frame elsewhere. The dweb bridge posts room events (other peers' messages and
// dids) to frame.contentWindow with targetOrigin '*' for the opaque sandbox, so
// rather than rely on origin matching we CUT delivery: stop the bridge so those
// events can't reach whatever now occupies the frame.
frame.addEventListener('load', () => {
  if (!runnerStarted) return;                 // the empty iframe's initial about:blank load — not an app navigation
  if (runnerPhase === 'awaiting-ready') return;
  if (expectingBodyLoad) { expectingBodyLoad = false; return; }  // the runner's document.write delivery — not a navigation
  runnerPhase = 'idle';
  console.warn('[app-tab] app frame navigated unexpectedly; restarting the trusted runner');
  dwebBridgeLifecycle.dispose().then(() => {
    startRunner();
    return renderMode();
  }).catch((/** @type {{message?:string}} */ error) => fail(error?.message ?? String(error)));
});

// ---------------------------------------------------------------------------
// Dweb bridge — only for dwapps (apps carrying dweb metadata), only when
// the build has the module (loadDweb → stub elsewhere). The bridge itself
// lives behind the dweb boundary; this is just the hosting glue: the
// confirm bar (consent UI) + OPFS/SW accessors it needs injected.
// ---------------------------------------------------------------------------

const dwebBridgeLifecycle = createDwebBridgeLifecycle();

let confirmationTail = Promise.resolve();

/** @param {{ appName: string, detail: string, kind?: string, approveLabel?: string }} args @returns {Promise<boolean>} */
const showConfirmation = async (args) => {
  // why leave full screen first: for its first seconds, full screen shows the
  // browser's own exit message at the top center, over this bar's text and buttons.
  if (document.fullscreenElement) {
    try { await document.exitFullscreen(); } catch { return false; }
    if (document.fullscreenElement) return false;
  }
  return showConsentBar(args, { inert: frame });
};

/** Serialize every trusted-parent consent surface so App prompts cannot overlap.
 * @param {{ appName: string, detail: string, kind?: string, approveLabel?: string }} args */
const confirmAction = (args) => {
  const result = confirmationTail.then(() => showConfirmation(args));
  confirmationTail = result.then(() => undefined, () => undefined);
  return result;
};

const attachDwebBridge = () => {
  const meta = appMeta;
  if (!meta?.dweb) return;
  const dweb = meta.dweb;
  void dwebBridgeLifecycle.attach(async () => {
    try {
      const client = /** @type {any} */ (await loadDweb());
      if (appMeta?.dweb !== dweb || !client.available || !client.createAppBridge) return null;
      return client.createAppBridge({
        appId, appName: meta.name, appDweb: dweb, entryFile: meta.entryFile,
        frame, client,
        swCall: async (/** @type {string} */ type, /** @type {any} */ payload = {}) => {
          const reply = /** @type {any} */ (await uiRuntime.send({ type, ...payload }));
          if (type === 'dweb/base/room' && (payload?.op === 'publish-app' || payload?.op === 'join')
              && reply?.ok === false && reply?.error === 'vault-locked') {
            void openVaultPrompt({ promptScope: payload.op === 'join' ? 'join' : 'share' });
          }
          return reply;
        },
        storage: browser.storage.local,
        confirmAction,
        onHostEvent: (/** @type {(msg: any) => void} */ handler) => {
          const offscreenUrl = browser.runtime.getURL('offscreen/offscreen.html');
          const fn = (/** @type {any} */ msg, /** @type {any} */ sender) => {
            if (!sameDocumentUrlIgnoringHash(sender?.url, offscreenUrl)) return;
            if (msg?.type === 'dweb/base-room/event'
                || msg?.type === 'dweb/base-host/generation') handler(msg);
          };
          browser.runtime.onMessage.addListener(fn);
          return () => browser.runtime.onMessage.removeListener(fn);
        },
        launch: launchParams,
      });
    } catch (e) {
      console.warn('[app-tab] dweb bridge unavailable:', e);
      return null;
    }
  });
};

// ---------------------------------------------------------------------------
// Edit mode — mount the shared editor over the iframe
// ---------------------------------------------------------------------------

const editMode = async () => {
  mode = 'edit';
  void checkChatVaultStatus();
  await suspendRunnerForEdit();
  document.body.classList.remove('mode-render');
  document.body.classList.add('mode-edit');
  nameToggle('View');
  frame.hidden = true;

  if (!appMeta) {
    const meta = /** @type {any} */ (await uiRuntime.send({ type: 'app/get-meta', appId }));
    if (!meta?.ok) { fail('App metadata is temporarily unavailable.', { retryActor: true }); return; }
    appMeta = {
      name: meta.name,
      entryFile: meta.entryFile,
      fileKinds: copyFileKinds(meta.fileKinds),
      dweb: meta.dweb ?? null,
      agent: meta.agent ?? { kind: 'bound-app' },
    };
    chat.appName = appMeta.name || '';
  actorChatName.textContent = appMeta.name || 'App chat';
  }

  if (!editorApi) {
    // why: classify files by their bytes before the editor builds its tree.
    await readForRender();
    const status = byId('app-edit-status');
    editorApi = await createEditor({
      mountEl: editorMount,
      opfsBase: ['peerd-apps', appId],
      pinnedFile: appMeta.entryFile,
      isReadOnlyFile: (path) => binaryFilePaths.has(path) || isBinaryAssetPath(path),
      onReadOnlyFile: (path) => showNotice(
        `${path} is read-only. Ask Peerd to replace it. To import an app, open Library > More actions. Choose Add from a file or Import from Git.`,
        { persistent: true },
      ),
      writeFile: async (path, content) => {
        // why: autosave, export and suspension all flush through this boundary;
        // none may replay an uncertain write before the user reconciles it.
        if (saveOutcomeUnknown) throw replyFailure({ outcomeKnown: false }, 'The previous save needs verification.');
        const reply = /** @type {any} */ (await uiRuntime.send({
          type: 'app/editor-write', appId, path, content,
        }));
        if (!reply?.ok) throw replyFailure(reply, 'Could not save this file.');
        binaryFilePaths.delete(path);
        if (appMeta) appMeta.fileKinds[path] = 'text';
      },
      deleteFile: async (path) => {
        if (saveOutcomeUnknown) throw replyFailure({ outcomeKnown: false }, 'The previous save needs verification.');
        const reply = /** @type {any} */ (await uiRuntime.send({
          type: 'app/editor-delete', appId, path,
        }));
        if (!reply?.ok) throw replyFailure(reply, 'Could not delete this file.');
        binaryFilePaths.delete(path);
        if (appMeta) delete appMeta.fileKinds[path];
      },
      onSaveError: showSaveFailure,
      onMutationError: (action, path, error) => {
        status.textContent = 'App editor';
        showSaveFailure(path, error, action);
      },
      onDirtyChange: (dirty) => { if (dirty) status.textContent = 'App editor'; else clearSaveFailure(); },
      onSaved: () => {
        if (!saveOutcomeUnknown && !editorApi?.hasUnsavedChanges()) status.textContent = 'Edits saved.';
      },
    });
  }
  editorPanel.hidden = false;
  editorApi.focus?.();
  boot.classList.add('is-hidden');
};

// ---------------------------------------------------------------------------
// Export — download this app as a .peerd file (DESIGN-10). The SW owns
// the format; this is flush (if editing) → fetch envelope → Blob+anchor.
// why a notice: the button shows an icon only, and the boot overlay is
// too heavy for a failed download.
// ---------------------------------------------------------------------------

const exportApp = async () => {
  exportBtn.disabled = true;
  try {
    if (editorApi) await editorApi.flushSave?.();
    const reply = /** @type {any} */ (await uiRuntime.send({
      type: 'export/artifact', kind: 'app', id: appId,
    }));
    if (!reply?.ok) throw replyFailure(reply, 'Could not export this App.');
    const blob = new Blob([JSON.stringify(reply.envelope)], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = reply.filename;
    a.click();
    URL.revokeObjectURL(url);
  } catch (e) {
    console.warn('[app-tab] export failed:', e);
    showNotice('Could not export this App. Try again.');
  } finally {
    exportBtn.disabled = false;
  }
};

exportBtn.addEventListener('click', exportApp);

// Closing the tab (or navigating away) must LEAVE the dwapp's room — otherwise
// the offscreen room ref never decrements and the base node keeps beaconing our
// presence as a ghost in a room whose tab is gone. pagehide fires on tab close
// and navigation; dispose() runs the bridge's leave op (a fire-and-forget swCall
// that still flushes to the SW before teardown).
const flushEditorBeforeSuspension = () => {
  editorApi?.flushSave?.().catch((error) => {
    console.warn('[app-tab] final editor save failed:', error);
  });
};
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    flushEditorBeforeSuspension();
    hideChatForSuspension();
  } else {
    void checkChatVaultStatus();
  }
});
window.addEventListener('pageshow', (event) => {
  if (event.persisted) void checkChatVaultStatus();
});
window.addEventListener('pagehide', () => {
  flushEditorBeforeSuspension();
  hideChatForSuspension();
  rejectAgentCalls('app_runtime_closed');
  runnerPort?.close();
  void dwebBridgeLifecycle.invalidate().catch(() => {});
});

// ---------------------------------------------------------------------------
// Boot + toggle
// ---------------------------------------------------------------------------

const actorAttachment = makeAppActorAttachRecovery({
  request: (type) => uiRuntime.send({ type, appId, ownerSessionId }),
});

/** @param {any} reply @param {string} [knownFallback] */
const describeActorAttachFailure = (reply, knownFallback = 'This app is not ready yet. Try again.') => {
  if (reply?.outcomeKnown === false) {
    return 'Peerd could not confirm whether this app connected. Check status before reopening the app.';
  }
  const code = typeof reply?.error === 'string' ? reply.error : '';
  if (code === 'app-already-open') return 'This app is already open in another tab.';
  if (code === 'app-not-found') return 'This app could not be found.';
  if (code === 'vault-locked') return 'Unlock Peerd before opening this app.';
  if (reply?.actorRequired === true && reply?.retryable === true) {
    return reply?.attachOperation === 'app/actor-retry'
      ? 'Could not reconnect this app. Try again.'
      : 'This app could not connect to Peerd. Try again.';
  }
  return knownFallback;
};

/** @param {any} reply @param {string} [knownFallback] */
const showActorAttachFailure = (reply, knownFallback = 'This app is not ready yet. Try again.') => {
  const unknown = reply?.outcomeKnown === false;
  actorRetry.textContent = unknown ? 'Check status' : 'Try again';
  fail(describeActorAttachFailure(reply, knownFallback), {
    retryActor: reply?.actorRequired === true && reply?.retryable === true,
  });
};

toggleBtn.addEventListener('click', async () => {
  try {
    if (mode === 'render') {
      await editMode();
    } else {
      void checkChatVaultStatus();
      // When leaving edit mode, flush save + force a fresh render.
      if (editorApi) await editorApi.flushSave?.();
      if (dwebBridgeLifecycle.isInvalidated()) {
        // why: code edits retire this trusted document's bridge permanently.
        // A fresh host rehydrates consent/actor custody through normal gates;
        // rearming the old host could grant its retired iframe new authority.
        location.reload();
        return;
      }
      const attachment = await actorAttachment.retry();
      if (!attachment?.ok) {
        showActorAttachFailure(attachment);
        return;
      }
      appMeta = null;
      runnerPhase = 'idle';          // force the runner to re-emit ready
      await renderMode();
    }
  } catch (error) {
    console.warn('[app-tab] mode switch failed:', error);
    // why: a failed flush must leave the draft and its recovery action visible.
    if (editorApi?.hasUnsavedChanges()) return;
    fail(
      /** @type {{outcomeKnown?:boolean}} */ (error)?.outcomeKnown === false
        ? 'Peerd could not confirm the App state. Reopen the App to reconcile.'
        : 'The App could not switch modes. Retry after Peerd reconnects.',
      { retryActor: /** @type {{outcomeKnown?:boolean}} */ (error)?.outcomeKnown !== false },
    );
  }
});

// Arm the network floor, announce ready, then start in render mode. Live-reload after agent
// edits flows via chrome.tabs.reload (in app-client.reloadTab); this
// page re-runs, refetches OPFS + recomposes. No extra message
// channel needed.
const isolation = /** @type {{ ok?: boolean, error?: string, actorRequired?: boolean, retryable?: boolean, outcomeKnown?:boolean }} */ (
  await actorAttachment.start()
);

// why: a pinned App tab shows its own icon. The page keeps the Peerd icon
// when the App has none or the read is refused.
uiRuntime.send({ type: 'apps/art', appIds: [appId] }).then((reply) => {
  byId('app-favicon').setAttribute('href', appFaviconHref(reply, appId));
}, () => {});

// A peerd-owned tab carries the trigger to pull the side panel in — so you can
// keep chatting from this App without a round-trip back to home.
mountPullInPeerd();
// Full screen keeps the trigger as the P handle at the left edge.
mountFullScreen({
  doc: document, target: document.documentElement, frame,
  button: byId('fullscreen-btn'), handle: byId('peerd-handle'), status: byId('fullscreen-status'),
  panelKind: panelKind(), openPanel, onPanelOpenChange, onFailure: showNotice,
});

if (!isolation?.ok) {
  showActorAttachFailure(isolation, 'This app could not open in this browser.');
} else {
  renderMode().catch((error) => fail(
    /** @type {{outcomeKnown?:boolean}} */ (error)?.outcomeKnown === false
      ? 'Peerd could not confirm the App state after worker recovery. Reopen the App to reconcile.'
      : 'The App could not finish loading. Retry after Peerd reconnects.',
    { retryActor: /** @type {{outcomeKnown?:boolean}} */ (error)?.outcomeKnown !== false },
  ));
}

actorRetry.addEventListener('click', async () => {
  if (actorAttachment.pending()) return;
  const operation = actorAttachment.nextOperation();
  actorRetry.disabled = true;
  boot.classList.remove('is-failed');
  bootMsg.textContent = operation === 'app/tab-ready'
    ? 'Checking app connection…'
    : 'Connecting to this app…';
  const reply = await actorAttachment.retry();
  if (!reply?.ok) {
    showActorAttachFailure(reply);
    return;
  }
  actorRetry.hidden = true;
  actorRetry.textContent = 'Try again';
  boot.classList.remove('is-failed');
  renderMode().catch(() => fail(
    'This app could not finish loading. Try again.',
    { retryActor: true },
  ));
});
