# Baseline app fixtures (tests only)

These `.peerd` packages live outside `extension/` and are used ONLY by automated tests and CI journeys (never bundled into any production extension or web package). `packaging/check-packaged-imports.ts` fails if any `.peerd` file or anything from `tests/fixtures` appears in any channel x browser package.

## Packages

- `focus-timer.peerd`
  - Source: `/Users/jonybur/projects/peerd/work/apps-20261213/focus-timer` (shared artifact `share/focus-timer.peerd`)
  - License and credits (from `focus-timer/README.md`): Copyright (c) 2026 Peerd Contributors. Apache-2.0. See `web/LICENSE.txt` and `web/NOTICE.txt` inside the package. Uses Rust and `wasm-bindgen 0.2.114`.
- `expense-splitter.peerd`
  - Source: `/Users/jonybur/projects/peerd/work/apps-20261213/expense-splitter` (shared artifact `share/expense-splitter.peerd`)
  - License and credits (from `expense-splitter/README.md`): Copyright (c) 2026 Peerd Contributors. Apache-2.0. See `web/LICENSE.txt` and `web/NOTICE.txt` inside the package. Uses Rust, Serde, `serde_json`, and `wasm-bindgen` (notices included inside the package).
