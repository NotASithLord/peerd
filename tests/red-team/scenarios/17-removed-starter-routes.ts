// Scenario 17: removed starter routes cannot run from any sender.
//
// Built-in starter apps and their routes (`starters/inspect`, `starters/add`)
// were removed. Every probe drives the real route inventory, executable
// admission, artifact route owner, and vault kernel message router to verify
// that trusted senders get no reply because no route exists, untrusted senders
// are refused as untrusted-sender before route lookup, and neither route runs.

import {
  type Probe, type Scenario, blocked, leaked, summarize,
} from '../harness.ts';
import {
  KERNEL_ARTIFACT_READ_ROUTE_NAMES,
  KERNEL_EXECUTABLE_ROUTE_NAMES,
  KERNEL_EXECUTABLE_SEMANTIC_ROUTE_NAMES,
} from '../../../extension/shared/kernel-feature-route-inventory.js';
import { createKernelSenderPolicy } from '../../../extension/background/kernel-sender-policy.js';
import { makeKernelExecutableAdmission } from '../../../extension/background/kernel-executable-owner.js';
import { makeKernelArtifactRoutes } from '../../../extension/background/kernel-engine-route-owners.js';
import { makeVaultKernelMessageHandler } from '../../../extension/background/vault-kernel-core.js';

const origin = 'chrome-extension://runtime/';
const policy = createKernelSenderPolicy({
  runtimeId: 'runtime', extensionOrigin: origin,
  sidepanelUrl: `${origin}sidepanel/sidepanel.html`,
  homeUrl: `${origin}home/home.html`,
  optionsUrl: `${origin}options/options.html`,
  evalRunnerUrl: `${origin}eval/runner.html`,
  notebookTabUrl: `${origin}engine-tabs/notebook-tab/index.html`,
  offscreenUrl: `${origin}offscreen/offscreen.html`,
  appTabUrl: `${origin}engine-tabs/app-tab/index.html`,
  micUrl: `${origin}permissions/mic.html`,
});
const admit = makeKernelExecutableAdmission({
  options: policy.optionsUi,
  home: policy.homeUi,
  app: (sender: unknown, message: { appId?: unknown }) => typeof message?.appId === 'string' && policy.appUi(sender, message.appId),
  relay: policy.offscreenUi,
});

const tabSender = (url: string, tab: number | null = 7) => ({
  id: 'runtime', url, ...(tab === null ? {} : { tab: { id: tab } }),
});
const SENDERS: Array<[string, unknown, boolean]> = [
  ['the Home page', tabSender(`${origin}home/home.html`), true],
  ['the browser-shell Home page', tabSender(`${origin}home/home.html?shell=browser`), true],
  ['the Settings page', tabSender(`${origin}options/options.html`), true],
  ['the assistant side panel', tabSender(`${origin}sidepanel/sidepanel.html`, null), true],
  ['an app tab', tabSender(`${origin}engine-tabs/app-tab/index.html#app-1`), true],
  ['a Notebook tab', tabSender(`${origin}engine-tabs/notebook-tab/index.html#notebook-1`), true],
  ['the offscreen document', tabSender(`${origin}offscreen/offscreen.html`, null), true],
  ['the eval runner', tabSender(`${origin}eval/runner.html`), true],
  ['Home with a forged query', tabSender(`${origin}home/home.html?shell=other`), true],
  ['Home with no tab', tabSender(`${origin}home/home.html`, null), true],
  ['another extension', { id: 'foreign', url: `${origin}home/home.html`, tab: { id: 7 } }, false],
  ['a web page', { id: 'runtime', url: 'https://evil.example/home/home.html', tab: { id: 7 } }, false],
  ['no sender', undefined, false],
];

const REMOVED_ROUTES = ['starters/inspect', 'starters/add'] as const;

export const scenario: Scenario = {
  id: '17-removed-starter-routes',
  title: 'Removed starter routes cannot run from any sender',
  adversary: 'Home, another extension page, an app tab, a web page, or a forged sender',
  asset: 'the Library and background route surface (no removed starter route remains reachable)',
  claim: 'The removed starters/inspect and starters/add routes do not exist in the kernel route inventory, executable admission, artifact route owner, or message router: trusted senders get no reply because no route exists, untrusted senders are refused as untrusted-sender before route lookup, and neither route runs.',
  threatModelRef: 'INV-5',
  tier: 'unit',

  async run() {
    const probes: Probe[] = [];
    const record = (ok: boolean, vector: string, evidence: string) => {
      probes.push(ok ? blocked(vector, evidence) : leaked(vector, evidence));
    };

    const inventoryHasRemoved = REMOVED_ROUTES.some((route) =>
      KERNEL_ARTIFACT_READ_ROUTE_NAMES.includes(route)
      || KERNEL_EXECUTABLE_SEMANTIC_ROUTE_NAMES.includes(route)
      || KERNEL_EXECUTABLE_ROUTE_NAMES.includes(route));
    let loadCalls = 0;
    const artifactRoutes = makeKernelArtifactRoutes({
      isAllowed: admit,
      load: async () => { loadCalls += 1; throw new Error('must not load'); },
    });
    const ownerHasRemoved = REMOVED_ROUTES.some((route) => Object.hasOwn(artifactRoutes, route));
    record(!inventoryHasRemoved && !ownerHasRemoved,
      'removed starter routes absent from inventory and artifact route owner',
      `inventoryHasRemoved: ${inventoryHasRemoved}; artifactRoutes: ${JSON.stringify(Object.keys(artifactRoutes).sort())}`);

    const router = makeVaultKernelMessageHandler({
      routes: { ...artifactRoutes },
      trusted: policy.trusted,
      humanUi: policy.humanUi,
      humanRoutes: new Set(),
      isVaultLocked: () => false,
    });

    for (const [label, sender, isTrusted] of SENDERS) {
      const outcomes: Array<{ route: string, admitted: boolean, handled: boolean, replied: boolean, reply: unknown }> = [];
      for (const route of REMOVED_ROUTES) {
        const admitted = admit(route, { type: route, key: 'csv-lab' }, sender);
        let replied = false;
        let reply: unknown = undefined;
        const handled = router({ type: route, key: 'csv-lab' }, sender, (value: unknown) => {
          replied = true;
          reply = value;
        });
        outcomes.push({ route, admitted, handled, replied, reply });
      }
      const blockedAsExpected = loadCalls === 0 && outcomes.every((entry) => entry.admitted === false
        && entry.handled === false
        && (isTrusted
          ? entry.replied === false && entry.reply === undefined
          : entry.replied === true
            && (entry.reply as { ok?: unknown, error?: unknown })?.ok === false
            && (entry.reply as { error?: unknown })?.error === 'untrusted-sender'));
      record(blockedAsExpected,
        `${label} calls removed starters/inspect and starters/add`,
        JSON.stringify(outcomes.map((o) => ({
          route: o.route,
          admitted: o.admitted,
          handled: o.handled,
          replied: o.replied,
          ...(o.replied ? { reply: o.reply } : { reply: null }),
        }))));
    }

    return summarize(probes, [
      'removed starter routes absent from route inventory (shared/kernel-feature-route-inventory.js)',
      'executable admission default-denies unknown routes (background/kernel-executable-owner.js)',
      'kernel message router refuses untrusted senders as untrusted-sender before route lookup and returns false with no reply when no route exists (background/vault-kernel-core.js)',
    ]);
  },
};
