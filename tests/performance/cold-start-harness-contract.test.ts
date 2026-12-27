import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

const harness = join(import.meta.dir, '..', '..', 'scripts', 'bench', 'cold-service-worker.mjs');

type NodeStyle = {
  display: string;
  visibility: string;
  pointerEvents: string;
};

type NodeOptions = {
  classes?: string[];
  attrs?: Record<string, string>;
  text?: string;
  disabled?: boolean;
  readOnly?: boolean;
  isConnected?: boolean;
  rect?: { width: number; height: number };
  style?: Partial<NodeStyle>;
  children?: FakeElement[];
};

const matchesCompound = (el: FakeElement, part: string): boolean => {
  const [tagPart, ...classes] = part.split('.');
  if (tagPart && el.tagName !== tagPart.toUpperCase()) return false;
  return classes.every((cls) => el.classes.has(cls));
};

const matchesChain = (el: FakeElement, parts: string[], scope: FakeElement | null): boolean => {
  if (!matchesCompound(el, parts[parts.length - 1])) return false;
  let idx = parts.length - 2;
  let cur = el.parent;
  while (idx >= 0 && cur && cur !== scope) {
    if (matchesCompound(cur, parts[idx])) idx -= 1;
    cur = cur.parent;
  }
  return idx < 0;
};

class FakeElement {
  readonly tagName: string;
  readonly classes: Set<string>;
  readonly attrs: Map<string, string>;
  readonly textContent: string;
  readonly disabled: boolean;
  readonly readOnly: boolean;
  readonly isConnected: boolean;
  readonly rect: { width: number; height: number };
  readonly style: NodeStyle;
  readonly children: FakeElement[];
  parent: FakeElement | null = null;

  constructor(tag: string, options: NodeOptions = {}) {
    this.tagName = tag.toUpperCase();
    this.classes = new Set(options.classes ?? []);
    this.attrs = new Map(Object.entries(options.attrs ?? {}));
    this.textContent = options.text ?? '';
    this.disabled = options.disabled ?? false;
    this.readOnly = options.readOnly ?? this.attrs.has('readonly');
    this.isConnected = options.isConnected ?? true;
    this.rect = options.rect ?? { width: 120, height: 32 };
    this.style = {
      display: options.style?.display ?? 'block',
      visibility: options.style?.visibility ?? 'visible',
      pointerEvents: options.style?.pointerEvents ?? 'auto',
    };
    this.children = options.children ?? [];
    for (const child of this.children) child.parent = this;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name.toLowerCase());
  }

  getBoundingClientRect(): { width: number; height: number } {
    return this.rect;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const groups = selector.split(',').map((s) => s.trim().split(/\s+/).filter(Boolean));
    const matches: FakeElement[] = [];
    const visit = (node: FakeElement) => {
      for (const child of node.children) {
        if (groups.some((parts) => matchesChain(child, parts, this))) {
          matches.push(child);
        }
        visit(child);
      }
    };
    visit(this);
    return matches;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

class FakeHTMLButtonElement extends FakeElement {
  constructor(options: NodeOptions = {}) {
    super('button', options);
  }
}

class FakeHTMLTextAreaElement extends FakeElement {
  constructor(options: NodeOptions = {}) {
    super('textarea', options);
  }
}

const el = (tag: string, options?: NodeOptions) => {
  const lower = tag.toLowerCase();
  if (lower === 'button') return new FakeHTMLButtonElement(options);
  if (lower === 'textarea') return new FakeHTMLTextAreaElement(options);
  return new FakeElement(lower, options);
};

const evaluateReadyFixture = (expression: string, children: FakeElement[]): boolean => {
  const root = new FakeElement('#document', { children });
  return Boolean(runInNewContext(expression, {
    document: root,
    getComputedStyle: (node: FakeElement) => node.style,
    HTMLButtonElement: FakeHTMLButtonElement,
    HTMLTextAreaElement: FakeHTMLTextAreaElement,
  }));
};

const homeShell = (contentChildren: FakeElement[], navOptions?: NodeOptions) =>
  el('div', {
    classes: ['home-shell'],
    children: [
      el('nav', {
        classes: ['home-rail'],
        children: [
          el('button', { classes: ['home-nav-item'], text: 'Chat', ...navOptions }),
        ],
      }),
      el('main', {
        classes: ['home-content'],
        children: contentChildren,
      }),
    ],
  });

describe('cold-start browser harness contract', () => {
  test('imports without launching browsers or packaging artifacts', async () => {
    const module = await import('../../scripts/bench/cold-service-worker.mjs');
    expect(typeof module.main).toBe('function');
    expect(module.interleavedRoleOrder(1)).toEqual(['base', 'candidate']);
    expect(module.interleavedRoleOrder(2)).toEqual(['candidate', 'base']);
  });

  test('matches only the exact service-worker script and state', async () => {
    const { exactChromeWorkerVersion } = await import(
      '../../scripts/bench/cold-service-worker.mjs'
    );
    const scriptURL = 'chrome-extension://abc/background/vault-kernel.js';
    const exact = { scriptURL, status: 'activated', runningStatus: 'running' };
    const sibling = { ...exact, scriptURL: `${scriptURL}?forged` };
    expect(exactChromeWorkerVersion([sibling, exact], scriptURL, {
      runningStatus: 'running',
    })).toBe(exact);
    expect(exactChromeWorkerVersion([sibling], scriptURL, { status: 'activated' })).toBeNull();
  });

  test('derives the worker target from the exact packaged manifest entry', async () => {
    const module = await import('../../scripts/bench/cold-service-worker.mjs');
    const root = mkdtempSync(join(tmpdir(), 'peerd-cold-entry-contract-'));
    mkdirSync(join(root, 'background'));
    writeFileSync(join(root, 'manifest.json'), JSON.stringify({
      background: { service_worker: 'background/vault-kernel.js', type: 'module' },
    }));
    expect(module.packagedBackgroundEntry(root, 'chrome'))
      .toBe('background/vault-kernel.js');
    writeFileSync(join(root, 'manifest.json'), JSON.stringify({
      background: { scripts: ['background/vault-kernel.js'], type: 'module' },
    }));
    expect(module.packagedBackgroundEntry(root, 'firefox'))
      .toBe('background/vault-kernel.js');
    writeFileSync(join(root, 'manifest.json'), JSON.stringify({
      background: { service_worker: '../outside.js', type: 'module' },
    }));
    expect(() => module.packagedBackgroundEntry(root, 'chrome')).toThrow();
  });

  test('uses one visible actionable Home endpoint across historical and current builds', async () => {
    const text = await Bun.file(harness).text();
    expect(text).toContain('allowExternalSpecifiers: true');
    expect(text).toContain('button instanceof HTMLButtonElement');
    expect(text).toContain('button.isConnected && !button.disabled');
    expect(text).toContain("label.startsWith('create vault')");
    expect(text).toContain("style.pointerEvents !== 'none'");
    expect(text).toContain('nav.home-rail button.home-nav-item');
    expect(text).toContain('.home-content form.input-bar textarea');
    expect(text.match(/HOME_ACTIONABLE_EXPRESSION, /g)).toHaveLength(4);
    expect(text.match(/reply\.state\?\.vault\?\.initialized !== false/g)).toHaveLength(2);
    expect(text).toContain("state.state?.vault?.initialized === false");
    expect(text).toContain("state.state.vault.locked === true");
    expect(text).not.toContain('peerdBootStage');
    expect(text).not.toContain('peerdBootModule');
    expect(text).not.toContain('peerdStaticShellPainted');
  });

  test('ready check rejects loading, failure, Bring-it-here, and list-toggle-only DOM fixtures', async () => {
    const { HOME_ACTIONABLE_EXPRESSION } = await import(
      '../../scripts/bench/cold-service-worker.mjs'
    );
    const bringItHereBar = () => el('div', {
      classes: ['home-panel-bar'],
      children: [
        el('span', { text: 'Chat is in the side panel.' }),
        el('button', { classes: ['home-popout'], text: 'Bring it here' }),
      ],
    });

    // Boot loading state
    expect(evaluateReadyFixture(HOME_ACTIONABLE_EXPRESSION, [
      el('div', { classes: ['options-gate'], children: [el('p', { attrs: { role: 'status' }, text: 'Loading...' })] }),
    ])).toBe(false);

    // Vault loader status inside home shell (with and without Bring it here)
    expect(evaluateReadyFixture(HOME_ACTIONABLE_EXPRESSION, [
      homeShell([
        el('div', {
          classes: ['options-gate'],
          children: [el('p', { attrs: { role: 'status' }, text: 'Vault locked. Loading unlock controls...' })],
        }),
      ]),
    ])).toBe(false);
    expect(evaluateReadyFixture(HOME_ACTIONABLE_EXPRESSION, [
      homeShell([
        bringItHereBar(),
        el('div', {
          classes: ['options-gate'],
          children: [el('p', { attrs: { role: 'status' }, text: 'Vault locked. Loading unlock controls...' })],
        }),
      ]),
    ])).toBe(false);

    // Failure / retry states (boot failure, vault loader retry, section Try again)
    expect(evaluateReadyFixture(HOME_ACTIONABLE_EXPRESSION, [
      el('div', {
        classes: ['options-gate'],
        children: [el('div', {
          classes: ['options-gate-card'],
          children: [el('button', { text: 'Retry' })],
        })],
      }),
    ])).toBe(false);
    expect(evaluateReadyFixture(HOME_ACTIONABLE_EXPRESSION, [
      homeShell([
        bringItHereBar(),
        el('div', {
          classes: ['options-gate'],
          children: [el('button', { text: 'Retry loading vault controls' })],
        }),
      ]),
    ])).toBe(false);
    expect(evaluateReadyFixture(HOME_ACTIONABLE_EXPRESSION, [
      homeShell([el('button', { classes: ['secondary'], text: 'Try again' })]),
    ])).toBe(false);

    // Bring it here only (Chat owned by side panel)
    expect(evaluateReadyFixture(HOME_ACTIONABLE_EXPRESSION, [
      homeShell([
        bringItHereBar(),
        el('div', {
          classes: ['home-chat'],
          children: [el('div', { classes: ['peerd-net-empty'], text: 'Chat is open in the side panel.' })],
        }),
      ]),
    ])).toBe(false);

    // Chat list toggle only (no input-bar textarea)
    expect(evaluateReadyFixture(HOME_ACTIONABLE_EXPRESSION, [
      homeShell([
        el('div', {
          classes: ['home-chat-layout'],
          children: [
            el('div', {
              classes: ['chat-list'],
              children: [
                el('div', {
                  classes: ['chat-list-head'],
                  children: [el('button', { classes: ['chat-list-toggle'], text: '<<' })],
                }),
              ],
            }),
          ],
        }),
      ]),
    ])).toBe(false);

    // Incomplete / non-editable Chat states
    const chatComposer = (textareaOptions?: NodeOptions) => el('div', {
      classes: ['home-chat-layout'],
      children: [
        el('div', {
          classes: ['home-chat'],
          children: [
            el('form', {
              classes: ['input-bar'],
              children: [el('textarea', textareaOptions)],
            }),
          ],
        }),
      ],
    });
    expect(evaluateReadyFixture(HOME_ACTIONABLE_EXPRESSION, [
      el('div', {
        classes: ['home-shell'],
        children: [el('main', { classes: ['home-content'], children: [chatComposer()] })],
      }),
    ])).toBe(false);
    expect(evaluateReadyFixture(HOME_ACTIONABLE_EXPRESSION, [
      homeShell([chatComposer()], { disabled: true }),
    ])).toBe(false);
    expect(evaluateReadyFixture(HOME_ACTIONABLE_EXPRESSION, [
      homeShell([chatComposer({ disabled: true })]),
    ])).toBe(false);
    expect(evaluateReadyFixture(HOME_ACTIONABLE_EXPRESSION, [
      homeShell([chatComposer({ readOnly: true })]),
    ])).toBe(false);
    expect(evaluateReadyFixture(HOME_ACTIONABLE_EXPRESSION, [
      homeShell([chatComposer({ attrs: { readonly: '' } })]),
    ])).toBe(false);
    expect(evaluateReadyFixture(HOME_ACTIONABLE_EXPRESSION, [
      homeShell([chatComposer({ style: { display: 'none' } })]),
    ])).toBe(false);
    expect(evaluateReadyFixture(HOME_ACTIONABLE_EXPRESSION, [
      homeShell([chatComposer({ style: { visibility: 'hidden' } })]),
    ])).toBe(false);
    expect(evaluateReadyFixture(HOME_ACTIONABLE_EXPRESSION, [
      homeShell([chatComposer({ style: { pointerEvents: 'none' } })]),
    ])).toBe(false);
    expect(evaluateReadyFixture(HOME_ACTIONABLE_EXPRESSION, [
      homeShell([chatComposer({ rect: { width: 0, height: 0 } })]),
    ])).toBe(false);
    expect(evaluateReadyFixture(HOME_ACTIONABLE_EXPRESSION, [
      homeShell([el('textarea')]),
    ])).toBe(false);

    // Modal vault prompt still loading over Chat must not report ready
    expect(evaluateReadyFixture(HOME_ACTIONABLE_EXPRESSION, [
      homeShell([chatComposer()]),
      el('div', {
        classes: ['vault-prompt-backdrop'],
        children: [el('p', { attrs: { role: 'status' }, text: 'Vault locked. Loading unlock controls...' })],
      }),
    ])).toBe(false);

    // Non-actionable gate card states
    expect(evaluateReadyFixture(HOME_ACTIONABLE_EXPRESSION, [
      el('div', {
        classes: ['gate-card'],
        children: [el('button', { disabled: true, text: 'Create vault' })],
      }),
    ])).toBe(false);
    expect(evaluateReadyFixture(HOME_ACTIONABLE_EXPRESSION, [
      el('div', {
        classes: ['gate-card'],
        children: [el('button', { style: { display: 'none' }, text: 'Create vault' })],
      }),
    ])).toBe(false);
    expect(evaluateReadyFixture(HOME_ACTIONABLE_EXPRESSION, [
      el('div', {
        classes: ['gate-card'],
        children: [el('button', { text: 'Use a passkey instead' })],
      }),
    ])).toBe(false);
  });

  test('ready check accepts real Chat and real vault gate DOM fixtures', async () => {
    const { HOME_ACTIONABLE_EXPRESSION } = await import(
      '../../scripts/bench/cold-service-worker.mjs'
    );

    // Real Chat: rail navigation + editable form.input-bar textarea
    expect(evaluateReadyFixture(HOME_ACTIONABLE_EXPRESSION, [
      homeShell([
        el('div', {
          classes: ['home-chat-layout'],
          children: [
            el('div', {
              classes: ['chat-list'],
              children: [el('button', { classes: ['chat-list-toggle'], text: '<<' })],
            }),
            el('div', {
              classes: ['home-chat'],
              children: [
                el('form', {
                  classes: ['input-bar'],
                  children: [el('div', { classes: ['composer'], children: [el('textarea')] })],
                }),
              ],
            }),
          ],
        }),
      ]),
    ])).toBe(true);

    // Real standalone gate (historical build)
    expect(evaluateReadyFixture(HOME_ACTIONABLE_EXPRESSION, [
      el('div', {
        classes: ['gate-card'],
        children: [el('button', { text: 'Create vault' })],
      }),
    ])).toBe(true);

    // Real gated view inside Home shell (e.g. Firefox Actors view after lazy load)
    expect(evaluateReadyFixture(HOME_ACTIONABLE_EXPRESSION, [
      homeShell([
        el('div', {
          classes: ['options-gate'],
          children: [
            el('div', {
              classes: ['gate-card'],
              children: [el('button', { text: 'Create vault with a passkey on this device' })],
            }),
          ],
        }),
      ]),
    ])).toBe(true);
  });

  test('does not silently switch a required lane onto the not-yet-required pair gate', () => {
    const run = spawnSync(process.execPath, [
      harness, '--lane=pr', '--comparison=interleaved-candidate-base', '--help',
    ], { encoding: 'utf8' });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('not a required-lane gate');
  });

  test('device lane accepts the interleaved pair gate without launching browsers', () => {
    const run = spawnSync(process.execPath, [
      harness, '--lane=device', '--comparison=interleaved-candidate-base', '--help',
    ], { encoding: 'utf8' });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('local|device|pr|main|release');
    expect(run.stderr).toBe('');
  });

  test('has a runnable side-effect-free help path', () => {
    const run = spawnSync(process.execPath, [harness, '--help'], { encoding: 'utf8' });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('usage: bun run bench:cold-sw');
    expect(run.stdout).toContain('--runtime-channel=<store|preview>');
    expect(run.stderr).toBe('');
  });

  test('allows Preview timing locally but keeps fixed lanes on Store', () => {
    const local = spawnSync(process.execPath, [
      harness, '--lane=local', '--runtime-channel=preview', '--help',
    ], { encoding: 'utf8' });
    expect(local.status).toBe(0);
    expect(local.stderr).toBe('');

    const fixed = spawnSync(process.execPath, [
      harness, '--lane=pr', '--runtime-channel=preview', '--help',
    ], { encoding: 'utf8' });
    expect(fixed.status).not.toBe(0);
    expect(fixed.stderr).toContain('--runtime-channel is local-only');
  });

  test('required lane cardinality cannot be weakened or inflated', () => {
    for (const processes of ['6', '8']) {
      const run = spawnSync(process.execPath, [
        harness, '--lane=pr', `--chrome-processes=${processes}`, '--help',
      ], { encoding: 'utf8' });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain('--chrome-processes cannot alter the immutable pr lane');
    }
  });

  test('required lane timeout, discard, graph, timing, and browser posture are immutable', () => {
    const attacks = [
      ['--cold-timeout-ms=10001', '--cold-timeout-ms cannot alter the immutable pr lane'],
      ['--firefox-idle-ms=1', '--firefox-idle-ms cannot alter the immutable pr lane'],
      ['--graph-policy=integrity', '--graph-policy cannot alter the immutable pr lane'],
      ['--require-timing-targets=false', '--require-timing-targets cannot alter the immutable pr lane'],
      ['--browser=chrome', 'the pr lane requires --browser=all'],
    ];
    for (const [attack, message] of attacks) {
      const run = spawnSync(process.execPath, [harness, '--lane=pr', attack, '--help'], {
        encoding: 'utf8',
      });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain(message);
    }
  });

  test('device lane sample, safety, timing, and browser posture are immutable', () => {
    const attacks = [
      ['--chrome-processes=14', '--chrome-processes cannot alter the immutable device lane'],
      ['--firefox-processes=14', '--firefox-processes cannot alter the immutable device lane'],
      ['--firefox-wakes=14', '--firefox-wakes cannot alter the immutable device lane'],
      ['--firefox-idle-ms=1', '--firefox-idle-ms cannot alter the immutable device lane'],
      ['--graph-policy=integrity', '--graph-policy cannot alter the immutable device lane'],
      ['--require-timing-targets=false', '--require-timing-targets cannot alter the immutable device lane'],
      ['--browser=firefox', 'the device lane requires --browser=all'],
      ['--allow-failures=true', '--allow-failures is local-only'],
      ['--no-sandbox=true', '--no-sandbox is local-only'],
    ];
    for (const [attack, message] of attacks) {
      const run = spawnSync(process.execPath, [harness, '--lane=device', attack, '--help'], {
        encoding: 'utf8',
      });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain(message);
    }
  });

  test('release runner binds two packaged graphs and the actionable Home surface', async () => {
    const text = await Bun.file(harness).text();
    expect(text).toContain("for (const channel of ['store', 'preview'])");
    expect(text).toContain('extensionDir: selectedRuntimeArtifact(prepared).extensionDir');
    expect(text).toContain('artifact: selectedRuntimeArtifact(prepared).archive');
    expect(text).toContain('packagedGraphs: runtimeArtifact.graphs');
    expect(text).toContain('prepareHistoricalBrowserArtifacts');
    expect(text).toContain("'packaging/package.ts', `--channel=${channel}`");
    expect(text).toContain("coldBudgetMode: 'measure-only'");
    expect(text).not.toContain('...(hostQuiescence');
    expect(text).toContain("const runtimeSurface = 'home'");
    expect(text).toContain("const surfacePath = 'home/home.html'");
    expect(text).not.toContain("'sidepanel/sidepanel.html'");
    expect(text).toContain('wakeSamples: sample < chromeWakes ? 1 : 0');
    expect(text).toContain('vaultGateReadyFromWorkerTargetMs');
    expect(text).toContain('deadlineAt = hostNowMs() + coldTimeoutMs');
    expect(text).toContain('exactChromeWorkerVersion(');
    expect(text).toContain("{ runningStatus: 'running' }");
    expect(text).toContain('findChromeWorker(port, backgroundEntry, current.targetId)');
    expect(text).not.toContain('Chrome service worker did not terminate');
    expect(text).not.toContain("row.scriptURL.endsWith(backgroundEntry)");
    expect(text).not.toContain("worker.send('Runtime.runIfWaitingForDebugger'");
    expect(text).toContain("location.href === 'about:blank'");
    expect(text).not.toContain('native-floor');
    expect(text).not.toContain('native-target');
  });
});
