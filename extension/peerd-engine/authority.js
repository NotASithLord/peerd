// @ts-check
// Exact engine-side policy constants retained by the privileged turn adapter.

export { ALLOWED_METHODS, needsWebWriteConfirm } from './vm-net/http-bridge.js';
export { WEB_WRITE_CONFIRM_KEY } from './vm-net/vm-http-fetch.js';
import { parsePodShell, podGitRemoteIntents } from './pod-shell.js';
export { parsePodShell, podGitRemoteIntents };
export {
  gitRemoteOwnsRequest,
  normalizeGitRemote,
  smartHttpAuthHeader,
} from './repository/remote.js';
export { parseAppManifest } from './app-manifest.js';

// why: Both hosts must bind each consent to the command that selected the Pod.
/** @param {unknown} command */
export const podCommandForCall = (command) => {
  if (command === undefined) return {};
  if (typeof command !== 'string' || !command.trim()) return null;
  try {
    const intents = podGitRemoteIntents(command);
    if (intents.length > 1) return null;
    return { command, intent: intents[0], background: parsePodShell(command).background };
  } catch { return null; }
};
