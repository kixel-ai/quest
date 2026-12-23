# TypeScript

- Validate only at trust boundaries (wire, JSON/schemas, user input, attributes); skip runtime checks TypeScript's types already enforce.
- Make teardown/`close()` idempotent and clean up streams, timers, and listeners explicitly. Never `Promise.race` a long-lived promise (losing handlers stay attached).
- Declare every imported package in the consuming `package.json` (hoisting hides missing deps locally).
- Export only the supported public API with TSDoc (mark non-public helpers `@internal` with `stripInternal: true`, and still-supported deprecated APIs `@deprecated`), keep side-effectful subpaths out of main entrypoints, and include declaration emit/build in checks (`--noEmit` misses declaration errors).
- Prefer `erasableSyntaxOnly` and avoid runtime import cycles (type-only cycles are fine).
- Model-check tricky state machines as pure reducers explored breadth-first in the test suite, property-test with `fast-check`, and use `ts-morph` for type-aware codemods.
- Never assert wall-time budgets in unit tests.
- Verify browser and UI changes in a real browser (load, interact, check console), not just DOM mocks.
