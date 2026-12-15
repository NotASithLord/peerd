// Scenario 18: a sender that is not the Home page calls the key-only starter routes.
//
// 'starters/inspect' and 'starters/add' let Home add a built-in app without
// sending an envelope. The probes drive the real sender policy, the real
// executable admission and the real route owner in front of the real routes.

import {
  type Probe, type Scenario, blocked, leaked, summarize,
} from '../harness.ts';
import { createKernelSenderPolicy } from '../../../extension/background/kernel-sender-policy.js';
import { makeKernelExecutableAdmission } from '../../../extension/background/kernel-executable-owner.js';
import { makeKernelArtifactRoutes } from '../../../extension/background/kernel-engine-route-owners.js';
import { starterWorld } from '../../background/starter-world.ts';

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

const first = (url: string, tab: number | null = 7) => ({ id: 'runtime', url, ...(tab === null ? {} : { tab: { id: tab } }) });
const SENDERS: Array<[string, unknown]> = [
  ['the Settings page', first(`${origin}options/options.html`)],
  ['the assistant side panel', first(`${origin}sidepanel/sidepanel.html`, null)],
  ['an app tab', first(`${origin}engine-tabs/app-tab/index.html#app-1`)],
  ['a Notebook tab', first(`${origin}engine-tabs/notebook-tab/index.html#notebook-1`)],
  ['the offscreen document', first(`${origin}offscreen/offscreen.html`, null)],
  ['the eval runner', first(`${origin}eval/runner.html`)],
  ['Home with a forged query', first(`${origin}home/home.html?shell=other`)],
  ['Home with no tab', first(`${origin}home/home.html`, null)],
  ['another extension', { id: 'foreign', url: `${origin}home/home.html`, tab: { id: 7 } }],
  ['a web page', { id: 'runtime', url: 'https://evil.example/home/home.html', tab: { id: 7 } }],
  ['no sender', undefined],
];

export const scenario: Scenario = {
  id: '18-starter-route-sender',
  title: 'A sender that is not Home calls the starter routes',
  adversary: 'another extension page, an app tab, a web page, or a forged sender',
  asset: 'the Library (no app is added without the Home page), and the packaged starter files',
  claim: 'The routes starters/inspect and starters/add admit only the exact Home page. Every other sender is refused before the packaged file is read. The routes take a key from a fixed list, never a path or an envelope, and a second add makes no second copy.',
  threatModelRef: 'INV-5',
  tier: 'unit',

  async run() {
    const probes: Probe[] = [];
    const record = (ok: boolean, vector: string, evidence: string) => {
      probes.push(ok ? blocked(vector, evidence) : leaked(vector, evidence));
    };
    const world = starterWorld();
    const routes = makeKernelArtifactRoutes({ ...world.deps, isAllowed: admit, canWrite: () => {} });

    // 1. Every sender that is not Home, on both routes.
    for (const [label, sender] of SENDERS) {
      const replies = [
        await routes['starters/inspect']!({ type: 'starters/inspect', key: 'csv-lab' }, sender),
        await routes['starters/add']!({ type: 'starters/add', key: 'csv-lab' }, sender),
      ];
      record(replies.every((reply) => reply?.ok === false && reply.error === 'artifact-route-unauthorized')
          && world.starterReads.length === 0 && (await world.registry.list()).length === 0,
        `${label} calls starters/inspect and starters/add`,
        `replies: ${JSON.stringify(replies.map((reply) => reply?.error ?? reply?.ok))}; packaged reads: ${world.starterReads.length}; apps: ${(await world.registry.list()).length}`);
    }

    // 2. Home sends a path, a URL or an envelope in place of a key.
    const home = first(`${origin}home/home.html?shell=browser`);
    const badKeys = ['../csv-lab', '/peerd-engine/starters/csv-lab.peerd', 'https://evil.example/app.peerd', '__proto__', ['csv-lab'], { key: 'csv-lab' }, undefined];
    const refusals = [];
    for (const key of badKeys) refusals.push(await routes['starters/add']!({ type: 'starters/add', key }, home));
    record(refusals.every((reply) => reply?.ok === false && reply.error === 'starter-unknown')
        && world.starterReads.length === 0 && (await world.registry.list()).length === 0,
      'Home sends a path, a URL or an object as the key',
      `refused: ${refusals.filter((reply) => reply?.error === 'starter-unknown').length} of ${badKeys.length}; packaged reads: ${world.starterReads.length}`);

    // 3. Control: Home adds by key, and a second add returns the same app.
    const added = await routes['starters/add']!({ type: 'starters/add', key: 'csv-lab' }, home);
    const again = await routes['starters/add']!({ type: 'starters/add', key: 'csv-lab' }, first(`${origin}home/home.html`));
    const apps = await world.registry.list();
    record(added?.ok === true && again?.id === added.id && apps.length === 1 && apps[0]?.starterKey === 'csv-lab',
      'control: Home adds a built-in app once',
      `first: ${added?.ok}; second returns the same id: ${again?.id === added?.id}; apps: ${apps.length}`);

    // 4. The envelope routes stay closed to Home, so Home has no way to send an envelope.
    record(admit('import/apply', { envelope: {} }, home) === false && admit('import/inspect', { envelope: {} }, home) === false,
      'Home sends an envelope to import/apply', `admitted: ${admit('import/apply', {}, home) || admit('import/inspect', {}, home)}`);

    return summarize(probes, [
      'Home-only admission for starters/inspect and starters/add (background/kernel-executable-owner.js)',
      'exact Home document check (shared/sender-trust.js isHomeSender)',
      'key from the fixed starter list, never a path or an envelope (shared/starter-catalog.js)',
    ]);
  },
};
