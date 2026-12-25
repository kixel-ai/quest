# [M] Drop outer nix develop, skip unchanged devShells in nix-cache.yml, and parallelize cache push builds

## Goal

Cut `nix-cache.yml` hosted runner time from 47–63 s/leg to ~12–16 s/leg on code-only `main` pushes (~77% of pushes) and ~24–32 s/leg on shell-input pushes, while speeding up multi-output `quest cache push` across every downstream repository.

On `origin/main`, `nix-cache.yml` ran 863 times across 2 architectures (~85 hosted runner-hours/30 d), spending 21–30 s per leg inside an outer `nix develop` just to launch `bun` (downloading ClickHouse and ~240 paths) and rebuilding/refreshing all 6 `devShells.*` on code-only pushes even though host updates only substitute `packages.default` and `packages.default.bundle` and the weekly schedule refreshes all 6 shells well inside the 30-day CI cache TTL. Meanwhile `packages/cli/src/ci/cache-push.ts` builds `[repo] cache` outputs serially.

Non-goals: moving `nix-cache.yml` off GitHub-hosted runners (it stays hosted so it never contends with the merge queue), changing the 30-day CI cache retention or weekly schedule, or aliasing `nix.moq.dev` (owned by [nix-cache.md](/quest/m2/nix-cache.md)).

## Plan

- **Parallelize `buildOutputs()` in `packages/cli/src/ci/cache-push.ts` (`:464-475`, `:545-552`):**
  - Build `[repo] cache` entries concurrently (with bounded parallelism) instead of sequentially, keeping each entry's isolated `root-<i>` GC-root symlink under `work` and preserving the deterministic output order `push()` returns.
  - Batch non-`devShells` flake attributes into a single `nix build` call or run `io.nix.develop` / `io.nix.build` concurrently, ensuring errors cancel or propagate cleanly without leaking unrooted paths or corrupting stderr progress lines.
  - Extend `packages/cli/test/cache-push.test.ts` to verify concurrent `buildOutputs()` execution, deterministic output ordering, and error handling.
- **Optimize `.github/workflows/nix-cache.yml` (`:42-98`):**
  - Replace the outer `nix develop --command ...` in `Publish` (and the non-push verification step `Check a second push uploads nothing`) with `$/setup-bun` (`package-json: package.json`) + `bun install --frozen-lockfile`, invoking `bun run --silent quest cache push` directly.
  - Add narrow `actions: read` alongside `contents: read` and `id-token: write` on the `push` job so the workflow can inspect prior `nix-cache.yml` runs on `main`.
  - Add a concurrency-safe, fail-open shell-input diff step before publishing (following the pattern proven in downstream `nix-cache.yml` workflows):
    - On `schedule`, `workflow_dispatch`, `GITHUB_RUN_ATTEMPT != 1`, or any ref other than `refs/heads/main`, set `shells=true`.
    - On `push` to `main`, query recent `nix-cache.yml` runs on `main` via `gh api`, locate the latest prior run whose job for the current `matrix.runner` concluded `success` (per-architecture check so a green x86_64 leg never lets an aarch64 leg skip a shell change), and call `gh api "repos/$GITHUB_REPOSITORY/compare/${last_sha}...${GITHUB_SHA}"`.
    - Fail open (`shells=true`) on any API error, missing/equal `last_sha`, non-`ahead` status, `total_commits >= 250`, or `files >= 300`.
    - Check changed paths (`filename` and `previous_filename`) against shell/flake inputs: `^(flake\.(nix|lock)|nix/|quest\.toml|\.github/workflows/nix-cache\.yml|\.github/actions/setup-nix/)`.
  - When `shells=false` (code-only push), build only `.#default` and `.#default.bundle` rooted under `$RUNNER_TEMP` (`nix build --out-link "$RUNNER_TEMP/out" --print-out-paths .#default .#default.bundle`) and pass those store paths to `bun run --silent quest cache push "${paths[@]}"` (preserving the `^quest: pushed [0-9]+ paths to public-ci$` output check). When `shells=true`, run `bun run --silent quest cache push` to build and publish all `[repo] cache` outputs.
- **Verification:**
  - Add a shell test under `scripts/` exercising the `nix-cache.yml` shell-input diff step against mocked `gh` (code-only push, shell-input push, per-architecture success lookup, truncated compare fail-open, rerun attempt > 1, and schedule/dispatch bypass).
  - Run `packages/cli/test/cache-push.test.ts`, `just check` (`actionlint`, `zizmor --offline .github`), and `just test`.

## Related

- [Unified Nix-backed CI runner, flake helper, and shared workflows](/quest/m0/ci/README.md) - shared `quest cache push` contract
- [Alias nix.moq.dev onto nix.kixel.quest after moq-dev/moq migrates](/quest/m2/nix-cache.md) - separate Nix cache migration quest
