# [M] Unified Nix-backed CI runner, flake helper, and shared workflows

## Goal

Any repository opting into Kixel Quest requires Nix (`flake.nix`) and declares its CI, caching, and release lifecycle in a root `quest.toml` (keeping `justfile` only for interactive local dev menus), using `quest` as its single CLI for running tasks (`quest test`), fast formatting (`quest fmt`), Nix cache publishing (`quest cache push`), flake boilerplate (`quest.lib.mkFlake`), and thin reusable GitHub Actions workflows for non-Linux legs and npm OIDC publishing.

Non-goals: configuring agent or review model routing in `quest.toml` (Quest keeps its single shipped model routing), moving interactive local dev menus (`just dev`, `just demo`) out of `justfile`, or owning the merge queue, host scheduler, or cache Worker (which live in Kixel Quest).

## Plan

Decided 2026-11-26 (maintainer, `/quest-plan`):

- **Ownership split.** ✅ CLI runner (`quest test`), diff and content-addressed task dispatcher, `quest cache push`, `quest.lib.mkFlake`, and thin shared GitHub Actions reusable workflows live here in public `kixel-ai/quest` (already pinned in every repository's `flake.nix`); the control plane (queues, nightly/release scheduling, CI runner dispatch, shared binary and artifact caches) lives in `kixel.quest` (rejected: keeping the runner/Nix helper private in `kixel.quest`; adding a third repo and pin loop).
- **Contract format and scope.** ✅ Root `quest.toml` covering CI and lifecycle stages only, keeping `justfile` for interactive local dev menus (rejected: task definitions inside `flake.nix`, which a Cloudflare Worker cannot evaluate and which add Nix eval/copy latency locally; dropping `justfile` for dev menus).
- **Flake helper.** ✅ Plain `quest.lib.mkFlake` hiding `treefmt-nix` internally so downstream repositories add zero extra flake inputs beyond `nixpkgs` and `quest` (rejected: requiring downstream repos to adopt `flake-parts`).
- **Formatting.** ✅ Default `quest fmt` to `treefmt-nix` via `quest.lib.mkFlake`, placing the built `treefmt` wrapper directly on `$PATH` inside `devShells.default` so `quest fmt` runs in ~50ms with zero Nix eval while `nix fmt` remains available, overridable by `[fmt]` (formerly `tasks.fmt`) in `quest.toml` (rejected: manual `tasks.fmt` per repo).
- **Three-layer caching.** ✅ Support Nix binary cache (`nix.kixel.quest`), shared S3 (R2) `mbx` compilation caches, and content-addressed task/test result skipping in `quest test` (including `cargo metadata --locked` per-crate closure hashing) with strict public/private isolation (rejected: stopping at git-diff path selection).
- **Milestone.** ✅ `m0`: CI, merge-queue, and cache velocity work stays in `m0` (milestones do not gate releases per `#1391`).

Decided 2026-11-27 (maintainer, `/quest-run`), since Kixel Quest has no task-result endpoint yet and a per-person `quest login` token cannot prove a run is trusted:

- **Split the result cache.** ✅ The client half landed in m0 with a per-host, per-user cache on disk: digests over the dev shell's derivation, run script, environment, OS and CPU, and input blob ids; per-crate Cargo closures from `cargo metadata --locked`; `cache = false` and `--no-cache`; and `cached (hit)` and `ran` summary lines with hit counts. The remote lookup and upload shipped in [kixel-ai/quest#1092](https://github.com/kixel-ai/quest/pull/1092) (rejected: holding all of it in m1; digests with no store).
- **Cargo & JS workspaces:** `workspace = "cargo" | "js"` with diff-scoped member selection and batched execution landed in [#1432](https://github.com/kixel-ai/quest/pull/1432). Cargo batches reuse passes for the same selection and build inputs because Cargo unifies features across crates it builds together. [#1766](https://github.com/kixel-ai/quest/issues/1766)
- **Merge-queue trust in local passes.** ✅ Local `~/.cache/quest/tasks` stays strictly single-UID (`0o700`); a runner executing external-contributor code stays read-only (`--no-local-cache`, no write token in environment), and direct remote-write tokens are granted only to runner accounts that never execute unreviewed external-contributor jobs (see [kixel-ai/quest#1092](https://github.com/kixel-ai/quest/pull/1092)).
- **Remote task cache & tailnet backend (2026-12-10):**
  - Unparked and shipped remote task caching in [kixel-ai/quest#1092](https://github.com/kixel-ai/quest/pull/1092) without waiting on `v_cache_repeats`, shipping protected OIDC writes (`main`/`nightly`/`stable`) and read-only queue/agent lookups first. Amended 2026-12-21 (maintainer, [#2303](https://github.com/kixel-ai/quest/issues/2303), [task-cache-queue-candidates.md](/quest/m0/ci/task-cache-queue-candidates.md)): protected `quest-queue/<main|nightly|stable>/candidate` pushes (which carry only maintainer-reviewed, `security-pass clear` picks) may also read private passes and record new ones via OIDC on ephemeral jobs that grant `id-token: write`.
  - Same-host (loopback) and cross-host (tailnet) agent + CI runner pass sharing both run over the token-gated HTTP backend through `quest test`'s `QUEST_TASK_CACHE_URL` client.
  - Direct queue-runner and agent/workstation cache writes are permitted strictly on writer-authored heads on isolated runner accounts, while unreviewed external-contributor heads stay read-only (`--no-local-cache`, no write token).
  - Dropped `quest/m0/security-check.md` on 2026-12-10 (maintainer, `/quest-plan` backlog audit): external contributor PRs use read-only Round 1 `quest review` rather than a separate security pre-check that conflicted with `hold.ts`/`wait.ts`/`status.ts` and added a third frontier pass on code/test PRs.
  - Kept `ci/` in `m0` alongside the other CI, merge-queue, cache, and gate velocity quests.
- **CPU-velocity rollout priority (2026-12-10, maintainer, `/quest-plan` + PR #1790 tiebreaker):**
  - ✅ Prioritize landing `task-cache-remote`, `task-cache-tailnet`, standalone `quest cache serve`, split gate/test-engine/Nix-build overhead fixes, partial JS pass caching + gate-tier `phase = "fast" | "main"` fail-fast ordering, and per-language `mkFlake` `dev_shell` keys ahead of `spike-warm-nightly` / `release-plz` rollout (enforced via `Required` on the spike, [completed](https://github.com/kixel-ai/quest/pull/1931)) to unblock onboarding `moq-dev/moq.pro` and `moq-dev/moq` (76% of fleet gated CPU) onto `quest.toml` + tailnet task cache first (rejected: keeping `m0/ci` order unchanged without prioritizing `moq.pro`/`moq` onboarding; blocking the HTTP task-cache server behind `quest daemon`).

This epic finishes once every child lands and a real repository validates `quest.lib.mkFlake`, `quest fmt`, `quest test --tier gate`, `quest cache push`, and content-addressed crate skipping end to end.
