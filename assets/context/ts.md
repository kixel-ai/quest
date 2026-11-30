# TypeScript

- Validate only at trust boundaries (wire, JSON/schemas, user input, attributes); skip runtime checks TypeScript's types already enforce.
- Make teardown/`close()` idempotent and clean up streams, timers, and listeners explicitly. Never `Promise.race` a long-lived promise (losing handlers stay attached).
- Declare every imported package in the consuming `package.json` (hoisting hides missing deps locally).
- Export only the supported public API with TSDoc, and include declaration emit/build in checks (`--noEmit` misses declaration errors).
- Verify browser and UI changes in a real browser (load, interact, check console), not just DOM mocks.
- Model each async or UI flow as one discriminated union whose variants carry their data, failures included, not parallel flags or optionals.
- Branch on error classes (`instanceof`) or structured error codes, never on `message` text.
- In a Bun workspace, use only `bun` for installs and scripts, never npm, pnpm, or Yarn, so one lockfile stays authoritative.
