# [M] Isolate packages/cache out of root workspace, drop hono, and scope nodejs_24

## Goal

Remove `packages/cache` from the root Bun workspace so routine worktree installs, CI runs, and Windows checkouts stop installing 199 cache-only packages (353.6 MB, 90.2% of `node_modules`, all 4 duplicate lockfile versions) and stop requiring `pkgs.nodejs_24` (200.8 MiB) in `devShells.{test,server,default}`; delete `hono` from `packages/cache` in favor of raw `fetch` dispatch; and fix Windows `bun run check` ([#2489](https://github.com/kixel-ai/quest/issues/2489)).

Non-goals: changing the Cache Worker's runtime routes, auth, or R2/B2 storage behavior, replacing `aws4fetch` (10.9 KB, zero deps), or aliasing `nix.moq.dev` (remains in [nix-cache.md](/quest/m2/nix-cache.md)).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` dependency audit):

- ✅ Isolate `packages/cache` with its own `packages/cache/bun.lock` and a dedicated Nix `devShells.cache` holding `pkgs.nodejs_24`, wiring cache install/types/typecheck/vitest in `quest.toml` so only changes touching `packages/cache/` or `packages/protocol/` install or run the Cloudflare Worker toolchain (rejected: keeping `packages/cache` in root `workspaces` and only patching `#2489`'s `/dev/null` flag).
- ✅ Delete `hono` (`^5.0.1`) from `packages/cache` (44.2 KB / 33.2% of the Worker bundle for only 3 `POST` routes) and replace it with raw `fetch` dispatch using `@kixel-ai/quest-protocol/http`'s `boundedBytes` helper.

Implementation and verification checklist:

- **Remove `hono` from `packages/cache`**:
  - Delete `"hono"` from `packages/cache/package.json`.
  - In `packages/cache/src/index.ts`, replace `Hono` and `hono/body-limit` on the `kixel.quest` branch (`/mbx/credentials`, `/tasks/lookup`, `/tasks/upload`) with explicit method/pathname dispatch and `@kixel-ai/quest-protocol/http`'s `boundedBytes(request, limit)` paired with `new TextDecoder("utf-8", { fatal: true, ignoreBOM: false })` (do not use `bounded`, which decodes invalid UTF-8 without throwing). Preserve HTTP `413` (`Over ${limit} bytes.`), `400` (`Not UTF-8.`), `404` (`Not Found`), and `500` (`Cache request failed.`) + `logError`.
- **Isolate `packages/cache` into its own lockfile**:
  - Replace `"packages/*"` in root `package.json`'s `workspaces` with explicit workspace directories (`packages/cli`, `packages/core`, `packages/github`, `packages/land`, `packages/protocol`, `packages/server`, `packages/test-support`, plus `tests/*`) so `packages/cli/src/ci/js-workspace.ts` keeps working without negation globs and `packages/cache` keeps its existing path.
  - Point `packages/cache/package.json`'s `@kixel-ai/quest-protocol` dependency at `"link:../protocol"` (verified with `bun install --frozen-lockfile`: `file:../protocol` fails standalone install on `packages/protocol`'s `workspace:*` `devDependencies`, whereas `link:../protocol` creates a live symlink that stays fresh across edits and matches `tsc`'s `../protocol` project reference).
  - Update `packages/cache/package.json` scripts and `packages/cache/wrangler.jsonc`'s `$schema` from `../../node_modules/...` to `./node_modules/...`, and fix `packages/cache/package.json`'s `types` script so it does not pass POSIX-only `/dev/null` (verify whether `wrangler types` needs `--env-file` at all; if needed to suppress local `.env` discovery, use an explicit tracked empty file instead of `/dev/null`). Add a standalone `check` script (`bun run types && tsc -b`) in `packages/cache/package.json`.
  - Regenerate root `bun.lock` (dropping the 199 cache-only dev packages and all 4 duplicate versions) and generate `packages/cache/bun.lock`.
  - Remove `packages/cache` from root `tsconfig.json`'s `references` and change root `package.json`'s `"check"` script from `bun run --cwd packages/cache types && tsc -b` to `tsc -b`.
  - Update `scripts/boundaries.test.ts` to accept explicit directory entries in `package.json` `workspaces` and continue scanning `packages/cache` so cross-package relative imports stay forbidden there too.
  - Check `scripts/release/release-plan.test.ts` and `scripts/test.ts` for any root-workspace assumptions about `packages/cache`.
- **Nix devShells, `bun-run.test.ts`, `quest.toml`, and docs**:
  - In `flake.nix`, remove `pkgs.nodejs_24` from `testTools` and add `devShells.cache = jsShell { packages = [ pkgs.nodejs_24 ]; };`.
  - Move `packages/cli/test/bun-run.test.ts` (which checks `bun run` leaves `node` as Node specifically for Wrangler/Vitest/miniflare and fails without `pkgs.nodejs_24` in `devShells.server`) to `scripts/bun-run.test.ts` (updating its `cwd` to `new URL("..", import.meta.url)` so `scripts/tsconfig.json` type-checks it with `node` and `bun-types/test` while `scripts/test.ts` and Vitest skip it), exclude `scripts/bun-run.test.ts` from `[tests.test-scripts]` alongside `scripts/boundaries.test.ts`, and run `bun test scripts/bun-run.test.ts` inside `[tests.cache-test]` under `devShells.cache`.
  - In `quest.toml`, add `"devShells.cache"` to `[repo] cache`, remove `[setup.cache-types]` and `after = ["cache-types"]` from `[tests.tsc]`, and add:
    - `[setup.cache-install]` (`dev_shell = "cache"`, `inputs = ["packages/cache/package.json", "packages/cache/bun.lock"]` — no `paths`, which `manifest.ts` forbids on setup steps — running `bun install --frozen-lockfile --cwd packages/cache`).
    - `[tests.cache-check]` (`tags = ["check"]`, `dev_shell = "cache"`, `tier = "gate"`, `phase = "fast"`, `after = ["cache-install"]`, `paths = ["packages/cache/", "packages/protocol/", "tsconfig.json"]`).
    - `[tests.cache-test]` (`tags = ["test"]`, `dev_shell = "cache"`, `tier = "gate"`, `after = ["cache-install"]`, `paths = ["packages/cache/", "packages/protocol/", "scripts/bun-run.test.ts"]`, running `bun test scripts/bun-run.test.ts && bun run --cwd packages/cache test`).
  - Update `CONTRIBUTING.md` (explicitly authorized by this quest) and `packages/cache/README.md` to document standalone `packages/cache` install/check/test commands.
- **Verification**:
  - Run `just check` and `just test` (including `cache-check`, `cache-test`, `boundaries`, `package-cli`, `package-server`, `package-mk-flake`), verify root `bun.lock` has zero `wrangler`/`vitest`/`sharp` entries and zero duplicate versions, and verify `bun run check` passes on Windows (per [#2489](https://github.com/kixel-ai/quest/issues/2489)).

## Closes

- [#2489](https://github.com/kixel-ai/quest/issues/2489)

## Related

- [Alias nix.moq.dev onto nix.kixel.quest after moq-dev/moq migrates](/quest/m2/nix-cache.md) - also edits `packages/cache/src/index.ts`
- [Trim CLI gate, runner, cache, and telemetry test monoliths](/quest/m0/test-purge/cli-gate-and-telemetry.md) - defers `packages/cli/test/bun-run.test.ts` relocation to this quest
