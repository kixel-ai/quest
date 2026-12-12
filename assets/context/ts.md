# TypeScript

- Validate only at trust boundaries (wire, JSON/schemas, user input, attributes); skip runtime checks TypeScript's types already enforce.
- Make teardown/`close()` idempotent and clean up streams, timers, and listeners explicitly. Never `Promise.race` a long-lived promise (losing handlers stay attached).
- Declare every imported package in the consuming `package.json` (hoisting hides missing deps locally).
- Export only the supported public API with TSDoc (mark non-public helpers `@internal` with `stripInternal: true`, and still-supported deprecated APIs `@deprecated`), keep side-effectful subpaths out of main entrypoints, and include declaration emit/build in checks (`--noEmit` misses declaration errors).
- Prefer `erasableSyntaxOnly`, avoid runtime import cycles (type-only cycles are fine), handle every promise (no floating or misused promises), keep union switches exhaustive, and delete dead code and unused dependencies.
- Mock time or await events in unit tests rather than sleeping on the host clock or asserting wall-time budgets.
- Model-check state machines as pure reducers explored breadth-first in the test suite (such as `bun test`) rather than in standalone `.tla` copies, property-test with `fast-check`, and refactor repo-wide with AST codemods (`ast-grep`, `ts-morph`).
- Verify browser and UI changes in a real browser (load, interact, check console), not just DOM mocks.
- Branch on error classes or codes, never on message text.
