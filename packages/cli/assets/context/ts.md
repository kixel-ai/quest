# TypeScript

- Export only the supported public API (`@internal` + `stripInternal: true` for helpers); keep side-effectful subpaths out of main entrypoints and declare every imported package in `package.json`.
- Make teardown/`close()` idempotent; never `Promise.race` a long-lived promise.
- Model-check tricky state machines as pure breadth-first reducers and property-test with `fast-check`.
