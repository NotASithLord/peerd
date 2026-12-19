// CI guard against the v0.2.0 home black-screen class of bug: a file that
// packaging PRUNES is still STATICALLY imported by a shipped page, so in the
// packaged build the import 404s, the page's module graph fails to load, and the
// page renders blank. The e2e suite runs the UNPACKED source (nothing pruned), so
// it can never catch this — only resolving imports against the PRUNED build does.
//
// For each channel, this stages the real packaged tree (reusing packageArtifact's
// prune + generated manifest/channel-config), then walks every page's static
// import graph and asserts every target ships. Fixed literal import() and module
// Worker roots are separately reconciled with the target-aware lazy inventory;
// only named, channel-gated unavailable roots such as Store's Home Lab may stay
// outside the selected graph.
//
// Run: bun packaging/check-packaged-imports.ts   (also wired into CI + preflight)

import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, dirname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packageArtifact } from './package.ts';
import {
  pathIsInside,
  resolveStaticSpecifier,
  staticImportSpecifiers,
} from './static-module-graph.ts';
import {
  packagedLazyAssetEntries,
  packagedLazyModuleEntries,
  packagedUnavailableRuntimeModuleEdges,
} from './lazy-entry-manifest.ts';
import { uninventoriedRuntimeModuleEdges } from './runtime-module-roots.ts';
import { dwebEnabledForTarget } from './gen-channel-config.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const version = String(JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')).version);

/** Recursively list every file under `dir`. */
const walk = (dir: string, out: string[] = []): string[] => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
};

/** BFS an entry's static import graph; return every specifier that doesn't ship. */
const unresolved = async (
  entry: string,
  root: string,
): Promise<Array<{ spec: string; from: string }>> => {
  const miss: Array<{ spec: string; from: string }> = [];
  if (!existsSync(entry) || !statSync(entry).isFile()) {
    return [{ spec: relative(root, entry), from: '(html entry)' }];
  }
  const seen = new Set<string>([entry]);
  const queue: string[] = [entry];
  while (queue.length) {
    const file = queue.shift() as string;
    let src: string;
    try { src = readFileSync(file, 'utf8'); } catch { continue; }
    for (const spec of await staticImportSpecifiers(src, relative(root, file))) {
      const r = resolveStaticSpecifier(spec, file, root);
      if (!pathIsInside(root, r) || !existsSync(r) || !statSync(r).isFile()) {
        miss.push({ spec, from: relative(root, file) });
        continue;
      }
      if (!seen.has(r)) { seen.add(r); queue.push(r); }
    }
  }
  return miss;
};

/** Every module entry point that ships: each page's <script src> + the SW. */
const entryPoints = (
  root: string,
  dweb: boolean,
  contributor: boolean,
  browser: 'chrome' | 'firefox',
): string[] => {
  const entries = new Set<string>();
  for (const f of walk(root)) {
    if (!f.endsWith('.html')) continue;
    const html = readFileSync(f, 'utf8');
    const re = /<script[^>]*\bsrc\s*=\s*["']([^"']+)["']/g;
    let mm: RegExpExecArray | null;
    while ((mm = re.exec(html))) {
      const src = mm[1];
      entries.add(src.startsWith('/') ? join(root, src) : resolve(dirname(f), src));
    }
  }
  try {
    const bg = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'))?.background;
    // Chrome: background.service_worker (string). Firefox: gen-manifest rewrites
    // it to background.scripts (array) — so the Firefox SW import graph would be
    // silently never walked if we only read service_worker. Handle both shapes.
    if (typeof bg?.service_worker === 'string') entries.add(join(root, bg.service_worker));
    if (Array.isArray(bg?.scripts)) {
      for (const s of bg.scripts) if (typeof s === 'string') entries.add(join(root, s));
    }
  } catch { /* no manifest — staging always writes one */ }
  // Fixed module Workers and post-vault dynamic imports are not reachable from
  // the cold static graph by design. Seed the reviewed inventory explicitly;
  // unlike the old actor-worker special case, missing entries must fail instead
  // of being silently skipped.
  for (const lazyEntry of packagedLazyModuleEntries(dweb, contributor, browser)) {
    entries.add(join(root, lazyEntry));
  }
  return [...entries];
};

const missingLazyAssets = (root: string, browser: 'chrome' | 'firefox'): string[] =>
  packagedLazyAssetEntries(browser).filter((entry) => !existsSync(join(root, entry)));

/**
 * Shipped packages must never contain test fixtures or bundled .peerd app envelopes.
 */
const forbiddenPackagedFiles = (root: string): string[] => {
  const hits: string[] = [];
  for (const file of walk(root)) {
    const rel = relative(root, file).replace(/\\/g, '/');
    if (
      rel.toLowerCase().endsWith('.peerd')
      || rel === 'tests/fixtures'
      || rel.startsWith('tests/fixtures/')
      || rel.includes('/tests/fixtures/')
    ) {
      hits.push(rel);
    }
  }
  return hits;
};

/**
 * Manifest-declared asset paths that must ship in the pruned tree: icons,
 * action.default_icon, and web_accessible_resources. A channel patch pointing any
 * of these at a pruned/missing file ships a broken icon or a 404'd resource that
 * neither the import walk nor a page boot would catch. Returns the missing paths.
 */
const missingManifestAssets = (root: string): string[] => {
  let manifest: {
    icons?: Record<string, string>;
    action?: { default_icon?: string | Record<string, string>; default_popup?: string };
    web_accessible_resources?: Array<{ resources?: string[] }>;
    side_panel?: { default_path?: string };
    options_ui?: { page?: string };
    sidebar_action?: { default_panel?: string };
    sandbox?: { pages?: string[] };
  };
  try { manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8')); }
  catch { return []; }
  const miss: string[] = [];
  const check = (p: unknown, where: string): void => {
    if (typeof p !== 'string' || /^(https?:|data:)/.test(p)) return;
    if (!existsSync(join(root, p.replace(/^\//, '')))) miss.push(`${p}  (${where})`);
  };
  for (const p of Object.values(manifest.icons ?? {})) check(p, 'icons');
  const di = manifest.action?.default_icon;
  if (typeof di === 'string') check(di, 'action.default_icon');
  else for (const p of Object.values(di ?? {})) check(p, 'action.default_icon');
  // HTML ENTRY POINTERS — a manifest field aiming at a page that doesn't ship is a
  // blank surface when the browser opens it (the entryPoints walk only finds pages
  // that EXIST, so it can't see a pointer at a pruned one).
  check(manifest.action?.default_popup, 'action.default_popup');
  check(manifest.side_panel?.default_path, 'side_panel.default_path');
  check(manifest.options_ui?.page, 'options_ui.page');
  check(manifest.sidebar_action?.default_panel, 'sidebar_action.default_panel');
  for (const p of manifest.sandbox?.pages ?? []) check(p, 'sandbox.pages');
  for (const war of manifest.web_accessible_resources ?? []) {
    for (const r of war?.resources ?? []) {
      if (typeof r !== 'string') continue;
      // Literal path → check directly; glob → check its base dir still ships (a
      // glob into a fully-pruned dir, e.g. tests/**, then matches nothing).
      if (r.includes('*')) {
        const base = r.split('*')[0].replace(/\/$/, '').replace(/^\//, '');
        if (base && !existsSync(join(root, base))) miss.push(`${r}  (web_accessible_resources — base '${base}' pruned)`);
      } else check(r, 'web_accessible_resources');
    }
  }
  return miss;
};

let failed = false;
// The full 2×2 release matrix. Firefox diverges most (manifest transform strips
// sidePanel/offscreen/debugger and rewrites the SW shape), so its import graph
// needs its own walk — the static resolver needs no browser to run.
for (const channel of ['preview', 'store'] as const) {
  for (const browser of ['chrome', 'firefox'] as const) {
    await packageArtifact({ channel, browser, version, sign: false, verify: false });
    const root = join(REPO_ROOT, 'artifacts', 'staging', `${channel}-${browser}`);
    const dweb = dwebEnabledForTarget(channel, browser);
    const contributor = channel === 'preview';
    const runtimeEntries = packagedLazyModuleEntries(dweb, contributor, browser);
    const entries = entryPoints(root, dweb, contributor, browser);
    let chMiss = 0;
    for (const entry of entries) {
      const miss = await unresolved(entry, root);
      if (!miss.length) continue;
      failed = true;
      chMiss += miss.length;
      console.error(`✗ [${channel}/${browser}] ${relative(root, entry)} — ${miss.length} pruned-but-imported:`);
      for (const m of miss) console.error(`    ${m.spec}  (from ${m.from})`);
    }
    const assetMiss = missingManifestAssets(root);
    for (const a of assetMiss) { failed = true; console.error(`✗ [${channel}/${browser}] manifest asset missing — ${a}`); }
    const lazyAssetMiss = missingLazyAssets(root, browser);
    for (const a of lazyAssetMiss) { failed = true; console.error(`✗ [${channel}/${browser}] lazy asset missing: ${a}`); }
    const forbidden = forbiddenPackagedFiles(root);
    for (const f of forbidden) { failed = true; console.error(`✗ [${channel}/${browser}] forbidden packaged file (.peerd or tests/fixtures): ${f}`); }
    const runtimeMiss = await uninventoriedRuntimeModuleEdges(
      root, runtimeEntries, packagedUnavailableRuntimeModuleEdges(channel, browser),
    );
    for (const edge of runtimeMiss) {
      failed = true;
      console.error(
        `✗ [${channel}/${browser}] unseeded ${edge.kind}: ${edge.target} (from ${edge.from})`,
      );
    }
    console.log(`[${channel}/${browser}] ${entries.length} entry points · ${chMiss} unresolved import(s) · ${runtimeMiss.length} unseeded runtime root(s) · ${assetMiss.length} missing manifest asset(s) · ${lazyAssetMiss.length} missing lazy asset(s) · ${forbidden.length} forbidden file(s)`);
  }
}

if (failed) {
  console.error('\nPACKAGED IMPORT CHECK FAILED: a shipped static or fixed runtime module graph is incomplete for its target.');
  process.exit(1);
}
console.log('packaged import check OK: every page\'s static import graph resolves in all channel×browser builds.');
