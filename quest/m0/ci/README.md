# Unified Nix-backed CI runner, flake helper, and shared workflows

## Goal

Any repository opting into Kixel Quest requires Nix (`flake.nix`) and declares its CI, caching, and release lifecycle in a root `quest.toml` (keeping `justfile` only for interactive local dev menus), using `quest` as its single CLI for running tasks (`quest test`), fast formatting (`quest fmt`), Nix cache publishing (`quest cache push`), flake boilerplate (`quest.lib.mkFlake`), and thin reusable GitHub Actions workflows for non-Linux legs and npm OIDC publishing.

Non-goals: configuring agent or review model routing in `quest.toml` (Quest keeps its single shipped model routing), moving interactive local dev menus (`just dev`, `just demo`) out of `justfile`, or owning the merge queue, host scheduler, or cache Worker (which live in Kixel Quest).

## Plan

Decided 2026-11-26 (maintainer, `/quest-plan`):

- **Ownership split.** ✅ CLI runner (`quest test`), diff and content-addressed task dispatcher, `quest cache push`, `quest.lib.mkFlake`, and thin shared GitHub Actions reusable workflows live here in public `kixel-ai/quest` (already pinned in every repository's `flake.nix`); the control plane (queues, nightly/release scheduling, CI runner dispatch, shared binary and artifact caches) lives in `kixel.quest` (rejected: keeping the runner/Nix helper private in `kixel.quest`; adding a third repo and pin loop).
- **Contract format and scope.** ✅ Root `quest.toml` covering CI and lifecycle stages only, keeping `justfile` for interactive local dev menus (rejected: task definitions inside `flake.nix`, which a Cloudflare Worker cannot evaluate and which add Nix eval/copy latency locally; dropping `justfile` for dev menus).
- **Flake helper.** ✅ Plain `quest.lib.mkFlake` hiding `treefmt-nix` internally so downstream repositories add zero extra flake inputs beyond `nixpkgs` and `quest` (rejected: requiring downstream repos to adopt `flake-parts`).
- **Formatting.** ✅ Default `quest fmt` to `treefmt-nix` via `quest.lib.mkFlake`, placing the built `treefmt` wrapper directly on `$PATH` inside `devShells.default` so `quest fmt` runs in ~50ms with zero Nix eval while `nix fmt` remains available, overridable by `[fmt]` (formerly `tasks.fmt`) in `quest.toml` (rejected: manual `tasks.fmt` per repo).
- **Three-layer caching.** ✅ Support Nix binary cache (`nix.kixel.quest`), shared S3/B2 `mbx` compilation caches, and content-addressed task/test result skipping in `quest test` (including `cargo metadata --locked` per-crate closure hashing) with strict public/private isolation (rejected: stopping at git-diff path selection).
- **Milestone.** ✅ `m0`: unlocks CI consolidation across `moq-dev` and `kixel-ai` repositories before public release (`m1`).

Decided 2026-11-27 (maintainer, `/quest-run`), since Kixel Quest has no task-result endpoint yet and a per-person `quest login` token cannot prove a run is trusted:

- **Split the result cache.** ✅ The client half landed in m0 with a per-host, per-user cache on disk: digests over the dev shell's derivation, run script, environment, OS and CPU, and input blob ids; per-crate Cargo closures from `cargo metadata --locked`; `cache = false` and `--no-cache`; and `cached (hit)` and `ran` summary lines with hit counts. The remote lookup and upload are [Share task results across hosts](/quest/m0/ci/task-cache-remote.md) (rejected: holding all of it in m1; digests with no store).
- **Cargo discovery.** ✅ A separate `cargo = true` task key, since `inputs` holds path patterns (rejected: `inputs = "cargo"`). Superseded 2026-12-04 by `workspace = "cargo" | "js"` in [#1432](https://github.com/kixel-ai/quest/pull/1432).
- **Crate granularity.** ✅ A Cargo task runs once per crate with `QUEST_CRATE` set, so each crate's pass is cached on its own (rejected: one run cached per workspace). Superseded 2026-12-04 by diff-scoped crate selection and batched miss execution in [#1432](https://github.com/kixel-ai/quest/pull/1432).
- **Merge-queue trust in local passes.** ✅ Same user, same host: a host's cache is trusted exactly as far as the user account that holds it, since anything running as that user could already subvert its next run some other way. `quest test` refuses a cache directory another user owns or can write. The merge queue's runner user, separate from interactive and agent sessions, runs its gate with the cache only while it runs nothing but reviewed heads; a runner user that also runs unreviewed pull request code, such as an approved outside contributor's, must keep bypassing the local disk cache (`--no-cache`, or a remote-only read mode once [Share task results across hosts](/quest/m0/ci/task-cache-remote.md) adds one that neither reads nor trusts same-user disk entries), and must never hold remote-write credentials unless every unreviewed job is isolated from the writer's OS account, state, and credentials. Each host's runner setup, planned in host configuration' quest tree, applies it (rejected: the gate always runs `--no-cache` until remote caching).

Amended 2026-11-28 (maintainer, `/quest-plan`, aligned with the earlier change): pulled [Share task results across hosts](/quest/m0/ci/task-cache-remote.md) from `m1` into `m0/ci/` with `m0` auth (protected GitHub Actions OIDC writes, two-phase outer trusted queue-runner digest verification/upload outside credential-free candidate sandboxes, and `quest login` read-only hits).

Amended 2026-12-10 (maintainer, `/quest-plan` CI velocity overhaul and Round 1 review):
- Unparked [Share task results across hosts](/quest/m0/ci/task-cache-remote.md) ([kixel-ai/quest#1092](https://github.com/kixel-ai/quest/pull/1092)) without waiting on `v_cache_repeats`, shipping protected OIDC writes (`main`/`nightly`/`stable`) and read-only queue/agent lookups first.
- Kept local `~/.cache/quest/tasks` single-UID (no shared-group disk cache); same-host (loopback) and cross-host (tailnet) agent + CI runner pass sharing both run over the token-gated HTTP backend in [Support fast tailnet and loopback HTTP backend for quest test remote task cache](/quest/m0/task-cache-tailnet.md).
- Superseded the 2026-11-28 two-phase outer candidate sandbox strictly for maintainer/writer-authored heads: direct queue-runner and agent/workstation cache writes are permitted only on writer-authored heads, while external-contributor heads (including Haiku-cleared runs and land-fixer/agent runs on external PRs) stay read-only (`--no-local-cache`, no write token in environment).
- Kept `ci/` in `m0` alongside the other CI, merge-queue, cache, and gate velocity quests (aligned with [Move quest's claimed m0 epics to m1](/quest/m0/m0-blocks-releases.md)).

This epic finishes once every child lands and a real repository validates `quest.lib.mkFlake`, `quest fmt`, `quest test --tier gate`, `quest cache push`, and content-addressed crate skipping end to end.
