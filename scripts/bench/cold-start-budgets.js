// Install status/cancellation adds 1,308 authored authority bytes, no modules.
// Preview route identifier compaction reduces shipped bytes; timings and the
// package byte ceilings remain independent release gates, with no reserve.
// API-first integration removes six Chrome cold modules; typed run custody adds
// 428 Firefox source bytes / 192 packaged bytes. Exact measured values, no reserve.
// Integrated authority, consent, Discover and recovery fixes are measured
// together below, with no byte reserve; readiness and ownership gates stay fixed.
// Executable cold-start policy constants shared by packaging, static graph
// tests, browser assessment, CI and release promotion. Keep numeric tuning out
// of prose and do not duplicate these ceilings elsewhere.

export const COLD_START_LANES = Object.freeze({
  local: Object.freeze({
    enforcement: 'release-safety',
    timeoutMs: 10_000, graphPolicy: 'ratchet', requireTimingTargets: true,
    chrome: Object.freeze({ fresh: 1, wakes: 1 }),
    firefox: Object.freeze({ fresh: 1, wakes: 1, idleMs: 45_000 }),
  }),
  device: Object.freeze({
    enforcement: 'release-safety',
    timeoutMs: 10_000, graphPolicy: 'ratchet', requireTimingTargets: true,
    chrome: Object.freeze({ fresh: 15, wakes: 15 }),
    firefox: Object.freeze({ fresh: 15, wakes: 15, idleMs: 45_000 }),
  }),
  pr: Object.freeze({
    enforcement: 'release-safety',
    timeoutMs: 10_000, graphPolicy: 'ratchet', requireTimingTargets: true,
    chrome: Object.freeze({ fresh: 7, wakes: 7 }),
    firefox: Object.freeze({ fresh: 7, wakes: 5, idleMs: 45_000 }),
  }),
  main: Object.freeze({
    enforcement: 'release-safety',
    timeoutMs: 10_000, graphPolicy: 'ratchet', requireTimingTargets: true,
    chrome: Object.freeze({ fresh: 15, wakes: 15 }),
    firefox: Object.freeze({ fresh: 7, wakes: 7, idleMs: 45_000 }),
  }),
  release: Object.freeze({
    enforcement: 'release-safety',
    timeoutMs: 10_000, graphPolicy: 'ratchet', requireTimingTargets: true,
    chrome: Object.freeze({ fresh: 15, wakes: 15 }),
    firefox: Object.freeze({ fresh: 7, wakes: 7, idleMs: 45_000 }),
  }),
});

// Complete raw phase contracts. Browser harnesses and policy validation both
// consume this table so a new user-visible readiness phase cannot be measured
// but silently omitted from release evidence (or vice versa).
export const COLD_START_PHASES = Object.freeze({
  chrome: Object.freeze({
    freshProfile: Object.freeze({
      requiredKey: 'fresh', completedKey: 'completed',
      boundary: 'browser-process-launch',
      // Browser process launch is recorded, but it is not service-worker work.
      // The UX gate starts at the first navigation that asks the extension to render.
      usableMetric: 'vaultGateReadyFromNavigationMs',
      metrics: Object.freeze([
        'cdpReadyMs', 'workerTargetMs', 'navigationFromLaunchMs',
        'staticShellFromLaunchMs',
        'bootstrapFromLaunchMs',
        'stateFromLaunchMs', 'vaultGateReadyFromLaunchMs',
        'vaultGateReadyFromWorkerTargetMs', 'vaultGateReadyFromNavigationMs',
      ]),
      ordering: Object.freeze([
        Object.freeze([
          'cdpReadyMs', 'workerTargetMs', 'navigationFromLaunchMs',
          'staticShellFromLaunchMs',
        ]),
        Object.freeze(['staticShellFromLaunchMs', 'vaultGateReadyFromLaunchMs']),
        Object.freeze(['bootstrapFromLaunchMs', 'stateFromLaunchMs']),
      ]),
    }),
    forcedColdWake: Object.freeze({
      requiredKey: 'wakes', completedKey: 'completed',
      boundary: 'confirmed-worker-stop-to-actionable-ui',
      usableMetric: 'vaultGateReadyFromWakeMs',
      metrics: Object.freeze([
        'workerTargetFromWakeMs', 'staticShellFromWakeMs',
        'bootstrapFromWakeMs', 'stateFromWakeMs',
        'vaultGateReadyFromWakeMs',
      ]),
      ordering: Object.freeze([
        Object.freeze(['staticShellFromWakeMs', 'vaultGateReadyFromWakeMs']),
        Object.freeze(['bootstrapFromWakeMs', 'stateFromWakeMs']),
      ]),
    }),
  }),
  firefox: Object.freeze({
    freshProfile: Object.freeze({
      requiredKey: 'fresh', completedKey: 'completed',
      boundary: 'webdriver-session-launch',
      // WebDriver/browser launch remains visible evidence, while the extension
      // budget begins at the exact add-on install boundary.
      usableMetric: 'vaultGateReadyFromInstallMs',
      metrics: Object.freeze([
        'webdriverSessionMs', 'addonInstallMs', 'staticShellFromInstallMs',
        'bootstrapFromInstallMs',
        'stateFromInstallMs', 'vaultGateReadyFromInstallMs',
        'vaultGateReadyFromSessionMs', 'hostRoundTripMs', 'workerAgeAtProbeMs',
      ]),
      ordering: Object.freeze([
        Object.freeze(['staticShellFromInstallMs', 'vaultGateReadyFromInstallMs']),
        Object.freeze(['bootstrapFromInstallMs', 'stateFromInstallMs']),
      ]),
    }),
    idleDiscardWake: Object.freeze({
      requiredKey: 'wakes', completedKey: 'discarded',
      boundary: 'post-idle-navigation-to-actionable-ui',
      usableMetric: 'vaultGateReadyFromWakeMs',
      metrics: Object.freeze([
        'staticShellFromWakeMs',
        'bootstrapFromWakeMs', 'stateFromWakeMs',
        'vaultGateReadyFromWakeMs', 'workerAgeAtProbeMs',
        'hostRoundTripMs',
      ]),
      ordering: Object.freeze([
        Object.freeze(['staticShellFromWakeMs', 'vaultGateReadyFromWakeMs']),
        Object.freeze(['bootstrapFromWakeMs', 'stateFromWakeMs']),
      ]),
    }),
  }),
});

export const COLD_START_COMPARISON = Object.freeze({
  relativeTolerance: 0.1,
  minimumToleranceMs: 100,
});

export const COLD_SOURCE_TARGETS = Object.freeze({
  sidepanel: Object.freeze({ modules: 75, graphBytes: 650_000, entryBytes: 50_000 }),
  home: Object.freeze({ modules: 75, graphBytes: 650_000, entryBytes: 50_000 }),
  offscreen: Object.freeze({ modules: 25, graphBytes: 200_000, entryBytes: 40_000 }),
});

// Final lock publication reuses known locked authority instead of reacquiring
// its retired host: exactly 386 source and 156 packaged bytes per worker.
// Vault bootstrap retirement now rejects pending readiness immediately. The
// measured shared closure adds 556 source bytes and 141 packaged bytes per
// worker target, with no module or timing-budget changes and no reserve.
// The opt-in first tab adds one kernel module (the windows.onCreated owner and
// its kept-window record), the faster side panel close, a same-window Home
// pick and two default settings. Exact, no reserve.
// The first tab owner also knows a reopened window by its tabs (3,630 source
// bytes), and the preview update notice asks for a restart while the setting
// is on (312 source bytes). No module. Exact, no reserve.
// Combined first-tab custody and Discover declaration/read routes: measured
// source and packaged closures, with no reserve or readiness changes.
// Optional app icon and picture, measured once on the combined tree. No module:
// the art checker, store, relay and cache stay out of every cold graph. Source
// bytes in existing kernel leaves: 2,272 for the soft art fields (manifest,
// declaration, registry), 7,269 for the art digests in the app and share
// clients, 1,256 for the 'apps/art' route, 44 for the browserShell key. The
// Firefox kernels carry only the route name and the stamped key: 30 bytes.
// Co-op 06 app data and browser shell, measured once on the combined tree.
// - Firefox: shared/channel-config.js (2,017 bytes). open-home.js reads the
//   browserShell flag from the generated channel config.
// Built-in starter apps and their catalog/routes were removed; Chrome cold
// kernels drop 1 module (shared/starter-catalog.js) and tighten below. Exact.
// why: app pictures are now connected, and a service worker cannot load on
// demand. Three modules join each Chrome kernel: background/app-art-client.js
// (2,467 bytes, the relay to the keyless decode context),
// background/app-art-store.js (2,141, the checked rows outside the catalog) and
// shared/app-art.js (10,694, the header, size and data-URI checks that run
// before any byte leaves the worker). Existing leaves gain 750 source bytes:
// 596 in kernel-executable-live.js (the art host, Chrome only) and 154 for the
// two share paths. The decoder (offscreen/app-art-sanitize.js and its Worker)
// stays out of every cold graph: the offscreen supervisor loads it on demand,
// which adds 308 source bytes to its entry. The Firefox kernels do not change:
// no keyless decode context exists there, so no picture is decoded. Exact.
// why: the Home button in the browser shell focuses a Home tab in the current
// window before it opens one. No module. open-home.js gains 322 source bytes
// in the Chrome kernels and 320 in the Firefox kernels, and 99 packaged bytes
// in every service worker. Measured once on the combined tree. Exact.
// The Library file import adds a route and a Preview flag. The ZIP reader loads on demand.
export const PREVIEW_KERNEL_SOURCE_CONTRACT = Object.freeze({
  // Chrome's authored graph is the same complete closure that Bun packages;
  // import() is not counted as a lazy boundary in an MV3 service worker.
  // Remeasured after the Co-op 06 cleanup: both are 4 bytes smaller. Exact.
  // why: Share descriptions, the exclusion of App data and local dweb records
  // add 990 source bytes and 679 packaged bytes to both Chrome graphs. No new module.
  // Unlocked Discover, Library, and apps; Preview Chrome statically imports
  // shared/dweb-signing-key.js (+1 module) because MV3 SW forbids dynamic import().
  // Window-scoped side panel visibility/close, in-drawer app chat status checks,
  // pending app chat send recovery across reloads, accurate backup import
  // provider warnings, verified release byte-count handoff, and Settings
  // read-only network status admission grow existing kernel leaves without
  // adding cold modules. Exact, no reserve.
  shared: Object.freeze({ modules: 412, graphBytes: 4_221_397 }),
  target: Object.freeze({ modules: 416, graphBytes: 4_332_048 }),
  // Preview-exclusive update, dweb custody and contributor consent remain
  // fixed authority. This is the exact achieved preview-only closure.
  exclusive: Object.freeze({ modules: 5, graphBytes: 119_156 }),
  entryBytesCeiling: 236,
  directImportsCeiling: 3,
});
export const FIREFOX_KERNEL_SOURCE_CONTRACT = Object.freeze({
  // Exact shared authority closure including synchronous session revocation,
  // session lock epoch, startup cleanup retry, and per-window panel tracking.
  modules: 92, graphBytes: 709_245, entryBytes: 239, directImports: 3,
});
export const PREVIEW_FIREFOX_KERNEL_SOURCE_CONTRACT = Object.freeze({
  modules: 94, graphBytes: 716_876, entryBytes: 250, directImports: 2,
});

// The offscreen entry is a broker/supervisor, not a feature host. Its former
// absolute ratchet was also never achieved. Pin the real deletion instead: the
// supervisor must stay at least this far below its immediately preceding,
// executable graph while also satisfying the architectural cold-source target.
export const OFFSCREEN_SUPERVISOR_SOURCE_CONTRACT = Object.freeze({
  baseline: Object.freeze({
    modules: 12, graphBytes: 90_502, entryBytes: 31_533, directImports: 5,
  }),
  // 9_049 -> 8_717: the supervisor gained the controller-offer startMessages
  // drain (client.postMessage queues never drain on addEventListener alone).
  minimumReduction: Object.freeze({ modules: 2, graphBytes: 8_717 }),
  // Document extraction settlement is a fixed lease/cancellation boundary,
  // not feature semantics; keep its one explicit lifecycle import visible.
  directImportsCeiling: 6,
});

export const COLD_SOURCE_RATCHETS = Object.freeze({
  // Reviewed pacing, App consent generations and final-send revocation add ten
  // finite authority leaves. Pin their measured complete closure with no reserve;
  // forbidden-owner imports and physical readiness targets remain independent gates.
  // Provider inventory observations now retain exact host and vault custody.
  // Their finite read policy grows existing leaves only; no import or timing
  // gate changes. These are the remeasured combined bytes, with no reserve.
  // The final main integration preserves those authority fixes and removes
  // duplicated legacy implementations. Remeasure without adding graph reserve.
  // Exact Settings/Home/Lab admission and chat-scoped integration metadata
  // repair existing leaves without new modules. Pin their measured closure
  // without reserve; Lab requests retain their narrow payload validators.
  // The opt-in first tab owns windows.onCreated in one small module. Exact.
  // It also knows a reopened window by its tabs. Same module. Exact.
  // App art fields, digests and the 'apps/art' route grow existing leaves. Exact.
  // Remeasured after the Co-op 06 cleanup: 4 bytes smaller. Exact.
  // why: the art relay, store and checks join it as three modules. Exact.
  // Window-scoped panel visibility/close, app chat delivery status checks,
  // verified release byte-count handoff, and Settings read-only network status
  // admission grow existing leaves only; no new cold module. Exact.
  // Removing the built-in starter catalog and routes removes 1 module and 4,597 bytes. Exact.
  // Pending app chat send acknowledgment, save-before-start, fail-closed storage,
  // cap refusal, and backup import provider warnings grow existing leaves only. Exact.
  kernel: Object.freeze({ modules: 412, graphBytes: 4_221_397, entryBytes: 200, directImports: 2 }),
  // The 8,235-byte shared schema/provenance validator rejects partial or
  // corrupt authority state before first-install actions become clickable.
  // Both shells share the exact module; the increase is reviewed integrity
  // code and these achieved values contain no headroom.
  // Two renderer frames separate module registration from the visible rich-app
  // postcondition, preventing a healthy Mithril mount from being replaced by a
  // false terminal failure. Rich-app effect policy stays outside the transport-
  // only vault shell graph. Exact shared-shell values, no reserved headroom.
  // The shared utility now supports abortable pacing sleeps; neither shell gains
  // a module or execution owner. These are the exact measured source bytes.
  // Mithril's unused network API is removed from the single canonical asset;
  // ratchet both shells down to their measured closure rather than retain slack.
  // Co-op 06 boot shell: two modules in both shells. shared/peerd-logo.js
  // (2,242 bytes) draws the same wordmark SVG as the static page in the
  // "Opening Peerd" and failure stages. shared/icons.js (5,299 bytes) holds the
  // icon symbols that were inline markup in both pages; the gate draws its
  // lock from them before the app loads. vault-shell.js gains 557 bytes (the
  // wordmark stages, the sprite mount, the "Peerd" text). Exact, no reserve.
  // The gate without the code stream, tagline, lock chip and version line:
  // vault-gate.js is 2,717 bytes smaller in both shells. Remeasured once. Exact.
  // Unlocked Discover, Library, and sidepanel shell pass allowLocked: true. Exact.
  // Restored original five-colour outlined wordmark and five-stripe icon paths
  // in shared/peerd-logo.js (with per-placement clipId support), plus startup
  // cleanup retry/restart guidance in vault-gate.js. Exact.
  sidepanel: Object.freeze({ modules: 13, graphBytes: 147_164, entryBytes: 419, directImports: 1 }),
  // The browser new tab sets its look before paint. Exact.
  home: Object.freeze({ modules: 13, graphBytes: 147_518, entryBytes: 773, directImports: 1 }),
});

// Cold-start is an observed user-visible outcome, not a bundle-size contest.
// The graph remains protected by achieved no-growth ratchets and dependency
// boundary tests; only actionable readiness carries an absolute target.
export const COLD_START_TIMING_TARGETS = Object.freeze({
  chrome: Object.freeze({ usableMaxMs: 3_000 }),
  firefox: Object.freeze({ usableMaxMs: 3_000 }),
});

export const COLD_GRAPH_RATCHETS = Object.freeze({
  chrome: Object.freeze({
    // Chrome's complete executable MV3 closure is static: runtime import() is
    // not a supported demand boundary. This is the exact achieved minified
    // authored graph in the disposable, module-preserving release staging tree.
    // Pin the measured pacing/consent/revocation closure with no reserve.
    // The first tab owner (background/kernel-first-tab.js) joins it. Exact.
    // Its reopened-window rows add 1,700 packaged bytes and no module. Exact.
    // App art fields, digests and the 'apps/art' route: no module. Exact.
    // Remeasured after the Co-op 06 cleanup: 7 bytes smaller. Exact.
    // why: the art relay, store and checks join it as three modules. Exact.
    // Built-in starter catalog and routes removed: -1 module, -2,526 bytes. Exact.
    // Pending app chat send persistence and TTL bounds add 4,490 packaged bytes. Exact.
    // Backup import kept/skipped custom provider separation adds 1,692 packaged bytes. Exact.
    // Explicit app chat receipt ack, fail-closed storage, and non-evicting caps add 7,656 packaged bytes. Exact.
    // Saving pending app chat IDs before dispatch and settling timed-out writes add 4,877 packaged bytes. Exact.
    serviceWorker: Object.freeze({
      modules: 408, graphBytes: 2_176_864, entryBytes: 173,
      inputSha256: '7dd92bca2afcc274b3c57cc1624ea5b06bb48c07dfbe08e87245da994e11e779',
    }),
    // One shared read-only authority schema/provenance validator rejects
    // corrupt or partial state before cold human controls become actionable.
    // The wordmark and the icon symbols join both shells as two modules. Exact.
    // The smaller gate gives back 2,717 bytes in both shells. Exact.
    sidepanel: Object.freeze({ modules: 13, graphBytes: 130_500, entryBytes: 419 }),
    home: Object.freeze({ modules: 13, graphBytes: 130_900, entryBytes: 773 }),
    // The feature-lease supervisor owns only broker/lifecycle code; controller,
    // repository, model, job and dweb owners remain fixed lazy entries. The
    // stamped build identity replaces runtime.getManifest, which Chrome does
    // not expose in an offscreen document.
    // Exact supervisor closure with fixed document-extraction admission and
    // lease-bound Stop settlement; document parsing stays outside this graph.
    // The stamped build facts carry the two first tab defaults.
    // Remeasured on the combined tree with the pinned bun; no source change. Exact.
    // why: the supervisor admits 'app-art/sanitize' and loads the decoder on
    // demand: 124 packaged entry bytes and no module. Exact.
    offscreen: Object.freeze({ modules: 7, graphBytes: 21_897, entryBytes: 13_138 }),
  }),
  firefox: Object.freeze({
    // The stamped channel config joins it for the browser-shell flag. Exact.
    // Unlocked Discover, Library, and apps; session lock epoch and startup cleanup retry. Exact.
    serviceWorker: Object.freeze({ modules: 92, graphBytes: 446_889, entryBytes: 210 }),
    sidepanel: Object.freeze({ modules: 13, graphBytes: 135_000, entryBytes: 419 }),
    home: Object.freeze({ modules: 13, graphBytes: 135_400, entryBytes: 773 }),
  }),
});

// Packaging runs every channel/browser cell. Preview Chrome carries the real
// dweb loader while Store carries the reviewed stub, so their otherwise equal
// cold graphs differ by the exact generated loader bytes. Keep a separate
// no-growth fence for every shipped cell instead of granting the smaller Store
// build unused headroom.
export const PACKAGE_COLD_GRAPH_RATCHETS = Object.freeze({
  store: COLD_GRAPH_RATCHETS,
  preview: Object.freeze({
    chrome: Object.freeze({
      // The Home routes that block, unblock and list makers (the same durable
      // user peer policy dweb_block writes, with the same A2A consent
      // revocation through the turn relay) add thin handlers to an existing
      // module and no module. Remeasured with no reserve.
      // The first tab owner joins it as one module. Exact.
      // Its reopened-window rows and the restart notice add 1,877 bytes. Exact.
      // App art fields, digests and the 'apps/art' route: no module. Exact.
      // Remeasured after the Co-op 06 cleanup: 7 bytes smaller. Exact.
      // why: the art relay, store and checks join it as three modules. Exact.
      // Built-in starter catalog and routes removed: -1 module, -2,526 bytes. Exact.
      // Pending app chat send persistence and TTL bounds add 4,490 packaged bytes. Exact.
      // Backup import kept/skipped custom provider separation adds 1,692 packaged bytes. Exact.
      // Explicit app chat receipt ack, fail-closed storage, and non-evicting caps add 7,656 packaged bytes. Exact.
      // Saving pending app chat IDs before dispatch and settling timed-out writes add 4,877 packaged bytes. Exact.
      serviceWorker: Object.freeze({
        modules: 416, graphBytes: 2_304_126, entryBytes: 207,
        inputSha256: 'a5690cedba2a4871fece8e15a82ba78d04aac6a84e5a04a69e3d2bf21b62e06d',
      }),
      sidepanel: Object.freeze({ modules: 13, graphBytes: 130_500, entryBytes: 419 }),
      home: Object.freeze({ modules: 13, graphBytes: 130_900, entryBytes: 773 }),
      offscreen: Object.freeze({ modules: 7, graphBytes: 21_979, entryBytes: 13_138 }),
    }),
    // Firefox has no dweb host yet, but Preview still carries its distinct
    // generated channel policy bytes.
    firefox: Object.freeze({
      // Unlocked Discover, Library, and apps; session lock epoch and startup cleanup retry. Exact.
      serviceWorker: Object.freeze({ modules: 94, graphBytes: 452_157, entryBytes: 81 }),
      sidepanel: Object.freeze({ modules: 13, graphBytes: 135_000, entryBytes: 419 }),
      home: Object.freeze({ modules: 13, graphBytes: 135_400, entryBytes: 773 }),
    }),
  }),
});
