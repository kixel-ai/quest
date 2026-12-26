# [M] Fix non-Nix, non-ARM64, custom-cache, and non-main-branch portability in quest.toml and quest changed

## Goal

Remove four sharp edges external OSS maintainers hit when adopting `quest changed`, `quest fmt`, `quest test`, or `quest.toml` on repositories that use `master` as their default branch, run on x86_64 without ARM64, do not use Nix, or host their own `quest cache serve` — while preserving every Kixel default, token boundary, and `nix.kixel.quest` safeguard verbatim:

- **Default-branch resolution (`master` / `trunk`):** resolve `refs/remotes/origin/HEAD` in both `quest changed` and `quest test` when `quest.toml` is absent or omits `[repo] merge`, and include `master` + the resolved default branch in trunk detection.
- **Non-ARM64 `quest.toml` repos:** keep `[repo] primary = "linux/aarch64"` whenever `linux/aarch64` is in `[repo] platforms` ([2026-12-25 decision](/docs/decisions/2026-12-25-fleet-ci-and-quest-run.md)), and default `primary` to `repo.platforms[0]` when a repository explicitly narrows `platforms` or `arch` to exclude `linux/aarch64`.
- **Optional `[repo] task_cache_url` with strict credential isolation and non-Kixel cache decoupling:** keep `https://kixel.quest` as the default (and keep `#2591`'s `nix.kixel.quest` check in `flake.nix` unchanged) when `task_cache_url` is omitted, while letting external repos set `[repo] task_cache_url = "https://..."` (read-only anonymous unless the host's own config explicitly names the same base) or `""` (env-only `QUEST_TASK_CACHE_URL`) so they never leak lookups to `https://kixel.quest` or fail `quest check` for omitting `nix.kixel.quest` when `[repo] cache` is empty.
- **Toolchain hints:** point missing-`flake.nix` errors at `[repo] toolchain = "host"` / `"mise"` in addition to per-task `nix = false`.

Non-goals: changing Kixel's default `primary = "linux/aarch64"`, relaxing `nix.kixel.quest` checks on repos using Kixel's default cache, adding a `QUEST_NIX_CACHE_URL` override for `quest cache push`, changing default `toolchain = "nix"` for existing manifests, or altering the remote task-cache wire protocol.

## Plan

1. **Resolve `origin/HEAD` and recognize `master` in `quest changed` and `quest test` (`packages/core/src/manifest.ts`, `packages/cli/src/ci/changed.ts`, `packages/cli/src/ci/test.ts`, `packages/cli/src/commands/ci.ts`):**
   - Keep an omitted `[repo] merge` in `ManifestRepo` distinguishable from an explicit `merge = "main"` (for example, `merge: string | null`, defaulting to `null` when omitted in `readRepo()`), so both `quest test` (`packages/cli/src/ci/test.ts`) and `quest changed` (`packages/cli/src/commands/ci.ts`) resolve `origin/HEAD` whenever `quest.toml` is absent or omits `[repo] merge` (falling back to `"main"` only when `refs/remotes/origin/HEAD` is unset).
   - Check all existing readers of `manifest.repo.merge` across `packages/` so any caller expecting a string falls back via `?? "main"` (or resolves the repository's default branch where appropriate).
   - Include `"master"` and the resolved default branch in `TRUNKS` (`packages/cli/src/ci/changed.ts`) so branches tracking `origin/master` or another default branch are recognized accurately.

2. **Fallback `[repo] primary` when `linux/aarch64` is excluded (`packages/core/src/manifest.ts`):**
   - In `readRepo()`, when `table.primary === undefined`, keep `repo.primary = "linux/aarch64"` whenever `repo.platforms.includes("linux/aarch64")`, and otherwise set `repo.primary = repo.platforms[0]!` (once `repo.platforms.length > 0`).
   - Keep explicit invalid `[repo] primary` (outside `repo.platforms`) failing validation as today.

3. **Optional `[repo] task_cache_url` with strict credential isolation, scoped `nix.kixel.quest` check, and toolchain hints (`packages/core/src/manifest.ts`, `packages/cli/src/ci/test.ts`, `packages/cli/src/ci/task-cache-remote.ts`, `packages/cli/src/ci/fmt.ts`):**
   - Add optional `[repo] task_cache_url` (`string | null`, default `null` meaning `https://kixel.quest`; validated as an HTTPS/loopback/tailnet origin when non-empty, or `""` for local/env-only `QUEST_TASK_CACHE_URL` without falling back to `https://kixel.quest`; rejected if `[repo] task_cache` is unset).
   - In `remoteTaskCache()` (`packages/cli/src/ci/task-cache-remote.ts`), resolve the primary server in order: host config (`QUEST_TASK_CACHE_URL` / `task-cache.json`) -> `manifest.repo.taskCacheUrl` -> `ORIGIN` (`https://kixel.quest`), skipping remote cache cleanly when `taskCacheUrl === ""` and no host URL is set.
   - **Credential isolation (trust boundary):** a server named only by `quest.toml`'s `[repo] task_cache_url` is untrusted repository input — it must be read **anonymously and read-only** (never receiving `QUEST_TASK_CACHE_URL_TOKEN`, `QUEST_TASK_CACHE_URL_WRITE_TOKEN`, `QUEST_TASK_CACHE_TOKEN`, or Actions OIDC upload tokens) unless the host's own `QUEST_TASK_CACHE_URL` or `task-cache.json` explicitly configures the exact same normalized base origin. Preserve `docs/caching.md`'s rule ("Only the configured server gets its token") strictly.
   - In `manifestProblems()` (`packages/cli/src/ci/test.ts`), require `nix.kixel.quest` + `NIX_CACHE_KEY` in `flake.nix`'s `nixConfig` when `repo.cache.length > 0` OR (`repo.taskCache !== null && repo.taskCacheUrl === null`) — preserving `#2591`'s check 100% on every Kixel repository while unblocking external Nix repos using a custom or env-only `quest cache serve`.
   - Update missing-`flake.nix` error messages in `toolchainProblem()`, `manifestProblems()`, and `fmt()` (`packages/cli/src/ci/fmt.ts`) to mention `[repo] toolchain = "host"` or `"mise"` alongside per-task `nix = false` / `[fmt]`.

4. **Verification:**
   - Add unit tests in `packages/core/test/manifest.test.ts` (omitted vs explicit `[repo] merge`, x86_64-only default `primary`, explicit invalid `primary`, `task_cache_url` validation) and `packages/cli/test/` (`changed.test.ts` and `test.test.ts` with `origin/master` + `quest.toml` omitting `merge`, `test.test.ts` keeping `nix.kixel.quest` enforcement when `task_cache_url` is omitted and skipping it when `task_cache_url` is custom/`""`, `fmt.test.ts` hints, and `task-cache-remote.test.ts` explicitly proving that a `quest.toml`-only `task_cache_url` sends no host read/write/OIDC Bearer token even when `QUEST_TASK_CACHE_URL_WRITE_TOKEN` is exported in the environment).
   - Update `docs/ci.md` and `docs/caching.md` (`scripts/docs.test.ts`).
   - Run `just check` and `just test`.
