# [S] Delete saxes with Bun.XML and replace commander in quest-land with parseArgs

## Goal

Delete `saxes` (`6.0.0`) and `xmlchars` (`2.2.0`) from the entire workspace by replacing JUnit XML parsing and splitting in `packages/core/src/ci-reports.ts` with Bun's built-in `Bun.XML.parse` and `Bun.XML.stringify` (-52.0 KB from both `dist/quest.js` and `quest-land.js`, -2 packages from `bun.lock` and all Nix closures), and drop `commander` (`15.1.0`) from `packages/land` in favor of `node:util` `parseArgs` (-69.6 KB from `quest-land.js`).

Non-goals: removing `commander` from `packages/cli` (36 commands + `quest schema` option introspection) or changing `readMetrics`/`reportDirs` behavior.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` dependency audit + review):

- ✅ Delete `saxes@6.0.0` (+ `xmlchars@2.2.0`) completely using Bun 1.4.5's conforming built-in `Bun.XML.parse(text, { compact: false })` and `Bun.XML.stringify(...)` paired with an XML prolog `<!DOCTYPE` refusal check, cutting 52.0 KB from both `dist/quest.js` and `quest-land.js`, -5.6 ms cold import, and -2 Nix tarballs from `package.nix`/`land.nix`/`server.nix` (rejected: moving `saxes` into `packages/cli` and splitting `manifestProblems` out of `packages/cli/src/ci/test.ts`, which still leaves `saxes` + `xmlchars` in `dist/quest.js` and `bun.lock`).
- ✅ Drop `commander@15.1.0` from `packages/land` and replace `packages/land/src/bin.ts` (95-line flat daemon CLI with 11 flags and no subcommands) with `node:util` `parseArgs`, cutting 69.6 KB (-7.9%) and ~3.9 ms in-process startup from `quest-land.js` (rejected: keeping `commander` in `packages/land` for CLI consistency with `packages/cli`).

Implementation and verification checklist:

- **Replace `saxes` in `packages/core/src/ci-reports.ts` with `Bun.XML`**:
  - Ensure `packages/core/tsconfig.json` includes `"bun"` types (shared with [drop-noble-hashes-and-smol-toml.md](/quest/m1/slim-quest/drop-noble-hashes-and-smol-toml.md)).
  - Add a small XML prolog check before calling `Bun.XML.parse(text, { compact: false })` that skips optional BOM, whitespace, XML declarations (`<?...?>`), comments (`<!--...-->`), and processing instructions up to the root `<` tag and throws `"it declares a DTD"` if `<!DOCTYPE` appears (since `Bun.XML.parse` never reads external DTDs and omits doctype declarations from the returned tree).
  - Rewrite `readJunit(text)` over the ordered `{ name, attributes, children }` tree from `Bun.XML.parse(text, { compact: false })`: enforce root `testsuites` or `testsuite`, reject a `testcase` outside a `testsuite` or with an empty `name`, ignore comment/PI nodes, and inspect only direct element children of `testcase` for `FAILED`, `FLAKY`, and `skipped`.
  - Rewrite `splitJunit(text, key)` over the same tree: collect outermost `testsuite` elements grouped by `key(suiteName)` (recursively stripping comment/PI nodes and anything outside those suites, matching existing output semantics), and serialize each group with `<?xml version="1.0" encoding="UTF-8"?>\n${Bun.XML.stringify({ name: "testsuites", attributes: {}, children: suites })}\n`.
  - Remove `"saxes": "6.0.0"` from `packages/core/package.json`.
  - Verify existing JUnit tests in `packages/cli/test/ci-post.test.ts` and `packages/cli/test/task-cache.test.ts`, plus unit coverage for malformed XML, undeclared entities, nested `<failure>` inside `<system-out>`, and prolog `<!DOCTYPE` refusal (both standalone and after `<?xml ...?>` / comments).
- **Replace `commander` in `packages/land/src/bin.ts`**:
  - Parse all 11 flags (`--root`, `--base`, `--method`, `--batch-size`, `--timeout`, `--state`, `--app-id`, `--generator`, `--alert-url`, `--refuse-forks`, repeatable `--candidate-check`, plus `-h`/`--help`) with `node:util` `parseArgs({ strict: true, allowPositionals: false })`.
  - Preserve exact defaults (`--root .`, `--method squash`, `--timeout 60`, `--batch-size` 8 for squash / 1 for merge), validation (`--app-id` required, `--method` in `squash|merge`, positive safe integers, `--batch-size > 1` with `--method merge` refused, `parseCandidateCheck`), `--help` output (exit 0, exercised by `nix/land.nix`'s `installCheckPhase`), and exit code `2` on usage errors / `1` on runtime errors.
  - Add a focused CLI parsing test in `packages/land/test/` covering defaults, repeatable `--candidate-check`, `--help`, and exit code `2` on invalid flags.
  - Remove `"commander"` from `packages/land/package.json`.
- **Verification**:
  - Refresh `bun.lock` (`bun install`), confirm `saxes` and `xmlchars` are absent from `bun.lock`, `dist/quest.js`, `quest-land.js`, and `nix/server.nix`, and confirm `commander` is absent from `quest-land.js`.
  - Run `just check` and `just test` (including `packages/core`, `packages/cli`, `packages/land`, `package-cli`, and `package-server`).

## Related

- [Delete @noble/hashes and smol-toml in favor of node:crypto and Bun.TOML.parse](/quest/m1/slim-quest/drop-noble-hashes-and-smol-toml.md) - also adds `"bun"` types to `packages/core/tsconfig.json`
