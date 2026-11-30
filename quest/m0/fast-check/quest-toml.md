# [M] Adopt quest.toml gate tasks and fast parallel checks in kixel-ai/quest

## Goal

`kixel-ai/quest` declares its full `gate` check and test tasks in root `quest.toml` with complete, tight `paths`/`inputs` globs, parallel execution, cached formatting, and content-addressed task caching; `just check` and `just test` delegate to `bun run --silent quest run` with diff routing preserved (and keep the documented non-Nix fallback when `nix` is absent), and `.github/workflows/queue-build.yml` runs the same `quest.toml` gate tasks against `$BASE` (keeping the base-CLI quest-completion check and `nix flake check`), so unrelated edits skip unaffected checks and both `lifecycle-check.sh` runs and finish in ~1–3s.

## Plan

Decided 2026-11-28 (maintainer, `/quest-plan`, see the [fast-check epic](/quest/m0/fast-check/README.md)):

- ✅ Adopt `quest.toml` gate tasks in both local `just` wrappers and `.github/workflows/queue-build.yml` (rejected: local `just` only with unrouted `--all` in `queue-build.yml`; bespoke diff-routing scripts in `justfile`/`scripts/`).
- ✅ Keep both `lifecycle-check.sh` checks (`dist/quest.js` and compiled `dist/quest`) in the gate, running them in parallel and path-routed so unrelated edits skip both (rejected: dropping the compiled-binary lifecycle check from default local `just test`).

Measured 2026-11-28 baseline: `just check` 3.9s (`prettier --check .` 3,001ms vs `treefmt --fail-on-change` warm 9ms and `prettier --cache --check .` warm 185ms; 3 sequential `tsc` calls 412ms; linters ~500ms); dual sequential `lifecycle-check.sh` 9.5s (`dist/quest.js` 4.3s + `bun run compile` 1.0s + `dist/quest` 4.2s).

Implementation notes:

- Expand root `quest.toml` (alongside `[tasks.windows]`) with `[repo]` (`invalidate_all` covering `flake.nix`, `flake.lock`, `package.json`, `bun.lock`, `bunfig.toml`, and `quest.toml`) and granular `tier = "gate"` tasks that run in parallel, ensuring every task's `paths`/`inputs` cover every file it reads or builds from:
  - Typechecks (`tsc`, `tsc-core`, `tsc-github`) routed to TypeScript/config inputs (`packages/cli/**`, `packages/core/**`, `test/**`, `tsconfig.json`, `packages/{cli,core}/package.json` and package TypeScript configs).
  - Fast cached formatting (`treefmt --fail-on-change` in the Nix shell, keeping `prettier --cache --check .` for non-Nix/Windows `bun run check` so `[tasks.windows]` stays fast too).
  - Quest tree checks (`quest check` and `quest --root examples/export check`): include `quest/**`, `examples/export/**`, `packages/cli/**`, `packages/core/**`, `assets/**`, `.claude/skills/**`, and `.agents/skills/**` (or leave `paths` unset, since both checks take ~220ms total) so CLI, skill, or stub changes always re-run `quest check` as `.github/workflows/queue-build.yml:51-53` relies on.
  - Workflow linters (`actionlint`, `zizmor --offline .github`), shell linters (`shellcheck`, `shfmt -d`), and Nix formatting (`nixfmt --check`), each scoped to its own file globs.
  - Shell script tests (`install-check.test.sh`, `installer.test.sh`, `release-plan.test.sh`) scoped to `scripts/**` and `.github/workflows/release.yml`.
  - Test suite (`bun run test`) whose `paths`/`inputs` cover `packages/cli/**`, `packages/core/**`, `test/**`, `assets/**`, `scripts/**`, `docs/context.md` (read by `test/rules.test.ts`), and every other repository file audited in `test/` (audit all `readFileSync`/repo-path references in `test/` so no tested file is omitted from routing or digests). If routing locally via `bun test --changed=$QUEST_BASE`, mark any base-dependent task `cache = false` because `quest run`'s pass digest omits the base ref; keep full-suite gate tasks cacheable by input digest.
  - Separate `lifecycle-js` (`bun run build && bash scripts/lifecycle-check.sh "$PWD/dist/quest.js" dev`) and `lifecycle-bin` (`bun run compile && bash scripts/lifecycle-check.sh "$PWD/dist/quest" dev`) tasks running in parallel and routed to `packages/cli/**`, `packages/core/**`, `assets/**`, `scripts/executable.mjs` (used by `bun run build`), and `scripts/lifecycle-check.*` so quest-only, doc-only, or workflow-only edits skip both while build-helper edits still trigger them.
- **Preserve diff routing in `just check` and `just test` wrappers:** follow `AGENTS.md` so in this checkout `quest` means `bun run --silent quest` (never the dev shell's older pinned `quest`), and drop the redundant outer `quest gate` wrapper since `quest run` gates each task itself. Do not pass `--only` unconditionally to split `just check` from `just test`: `pickTasks` (`packages/core/src/core/manifest.ts`) bypasses changed-path diff routing when `--only` is set. Instead, intersect each wrapper's task subset with normal diff selection (for example via `quest run --query` filtered to the check or test subset and run only when non-empty, or a diff-respecting subset filter / tier split), keeping `--all` as the explicit override to run every task regardless of diff, and forwarding `--base <ref>`.
- **Preserve the documented non-Nix check and test path (`CONTRIBUTING.md:22-23`):** contributors who install the tools listed in `flake.nix` without Nix must still be able to run both `just check` and `just test` (including linters and lifecycle checks, not only `bun run check`). When `nix` is not on `PATH` (and not inside a Nix dev shell), fall back cleanly to running the check/test commands directly without requiring `nix`.
- Update `.github/workflows/queue-build.yml` to run the checkout's `quest.toml` gate tasks against `--base "$BASE"` (keeping the base-built CLI quest-completion check and `nix flake check` intact). Note that `queue-build.yml` runs from `main`, so its change takes effect after this PR lands.
- Update `CONTRIBUTING.md` only if the user-facing `just` commands or flags change.

Tests: verify a clean second run hits the local task cache on every cacheable task; a `quest/`-only edit skips `test`, `tsc`, and both `lifecycle-*` tasks in both `just check` and `just test` and finishes in ~1–3s; edits to `docs/context.md`, `scripts/executable.mjs`, and `assets/skills/**` trigger `test`, `lifecycle-js`, and `quest-check` respectively; a `packages/cli/src/` or `packages/core/src/` edit runs typechecks, linters, tests, and both lifecycle checks in parallel; `--all` runs every gate task; both `just check` and `just test` still work without `nix` on `PATH`; and `just check`, `just test`, and `nix flake check` pass.

## Related

- [Unified Nix-backed CI runner, flake helper, and shared workflows](/quest/m0/ci/README.md) - validates `quest run --tier gate` on a real repository
- [Add Worker tasks to the shared gate](/quest/m0/quest-toml.md) - extends the same manifest with Worker-specific tasks
- [Share task results across hosts through Kixel Quest](/quest/m0/ci/task-cache-remote.md) - shares passing task digests from these tasks across hosts once landed
