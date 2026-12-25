# [S] Delete @noble/hashes and smol-toml in favor of node:crypto and Bun.TOML.parse

## Goal

Remove `@noble/hashes` (`2.5.0`) and `smol-toml` (`1.9.1`) from the workspace and Nix runtime closures by switching SHA-256 hashing to native `node:crypto` and TOML parsing to Bun's built-in `Bun.TOML.parse`.

Non-goals: keeping Worker/browser zero-`node:*` compatibility in `packages/core` or `packages/github` (the legacy `packages/web` Worker is deleted and `packages/cache` imports only `packages/protocol`), or adding a fallback TOML parser for `:line:column` syntax error offsets.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` dependency audit):

- ✅ Delete `@noble/hashes` and use `node:crypto` (`createHash("sha256")`) in `packages/core` and `packages/github`, removing 890 KB unpacked / 12.7 KB in `dist/quest.js` / 12.1 KB in `quest-land.js` / 7.1 ms cold import and switching streaming diff digests to hardware-accelerated native SHA-256 (rejected: keeping `@noble/hashes` for legacy Worker/browser purity).
- ✅ Delete `smol-toml` and use `Bun.TOML.parse` across `packages/{core,cli,land}`, removing 130 KB unpacked / 37.6 KB in `dist/quest.js` / 36.2 KB in `quest-land.js` / 4.8 ms cold import and accepting reason-only TOML syntax errors without `:line:column` (rejected: keeping `smol-toml` for `:line:column` diagnostics).

Implementation and verification checklist:

- **Replace `@noble/hashes`**:
  - In `packages/core/src/experiments.ts`, replace `sha256(utf8ToBytes(input))[0]!` with `createHash("sha256").update(input).digest()[0]!`.
  - In `packages/github/src/client.ts`, replace `sha256.create()` + `bytesToHex(hash.digest())` in `sha256Hex()` with `createHash("sha256")` (`hash.update(chunk.value)` -> `hash.digest("hex")`), and update stale "no Node APIs" header comments in `packages/github/src/client.ts` and `packages/core/src/index.ts`.
  - Update `packages/github/tsconfig.json` so it inherits `"types": ["node"]` from root `tsconfig.json` (instead of `"types": []`).
  - Remove `"@noble/hashes"` from `packages/core/package.json` and `packages/github/package.json`.
- **Replace `smol-toml`**:
  - Add `"bun"` (or `"bun-types"`) to `packages/core/tsconfig.json`'s `types` so `Bun.TOML.parse` type-checks cleanly under `tsc -b`.
  - Replace `smol-toml` `parse`/`TomlError` with `Bun.TOML.parse` (catching `SyntaxError`) in:
    - `packages/core/src/manifest.ts` (`parseQuestManifest`, formatting `${MANIFEST_FILE}: ${message}` with the `TOML Parse error: ` prefix stripped; update `packages/core/test/manifest.test.ts` where it asserts `quest.toml:2:9: invalid value`).
    - `packages/cli/src/review/codex-route.ts` (`codexRoute`, reporting `"it is not valid TOML"` without echoing `error.message` or source lines so credentials never leak; update `packages/cli/test/review-gateways.test.ts`).
    - `packages/cli/src/ci/task-cache.ts` (`discoverCargoConfigs` and `Cargo.lock` parsing).
    - `packages/land/src/land-watch-red.ts` (`repoBranches`).
  - Verify `isTable()` in `packages/core/src/manifest.ts` still distinguishes TOML tables (null prototype in `Bun.TOML.parse`) from TOML dates (`Temporal.PlainDate`/`PlainDateTime` in Bun 1.4.5, which carry a prototype).
  - Remove `"smol-toml"` from `packages/core/package.json`, `packages/cli/package.json`, and `packages/land/package.json`.
- **Verification**:
  - Refresh `bun.lock` (`bun install`) and confirm neither `@noble/hashes` nor `smol-toml` remains in `bun.lock`.
  - Run `just check` and `just test` (including `package-cli`, `package-server`, `server-skew`, and all experiment/manifest/codex-route/github digest tests).
