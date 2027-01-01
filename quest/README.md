# Quest

## Goal

Quest is a public CLI for planning and coordinating repository work through
versioned Markdown. The same workspace contains the self-hosted `kixel.quest`
ClickHouse visibility and metrics server (quests, milestones, cost, model/review
quality, escaped bugs, CI health, and host/quota telemetry) and a tiny stateless
Cloudflare Worker for shared build caches (Nix on R2, `mbx-public` on R2 since [#2144](https://github.com/kixel-ai/quest/issues/2144), and tasks on B2). GitHub remains the forge, T3Code + skills run agents, and the merge
queue runs on the self-hosted CI/land host via `quest-land`.

## Plan

Settled cross-cutting decisions live in [`docs/decisions/`](/docs/decisions/),
one dated file each with its rationale and rejected options. Record a new one as
`docs/decisions/YYYY-MM-DD-<slug>.md`, never by appending here, so parallel PRs
do not conflict. A record's text never changes: to replace a decision, add a file
that links the old one under `Supersedes:`, and update only the old file's
`Status:` and `Superseded by:` lines. Edit this summary only when it stops being
true.

- **CLI:** `quest` is public so external users can run `/quest-run` (quest tree,
  PR workflow, `quest next`, `quest review`, `quest gate`, skills, and hooks),
  [installed once per host](/docs/decisions/2026-12-13-host-installed-cli.md).
  Internal factory packages (`packages/server`, `packages/land`, `packages/cache`,
  and `quest test` / `mkFlake`) stay lean in this monorepo—building or rewriting
  only what compounds product-repo velocity, proof strength, or reliability and
  deleting the rest (see
  [2026-12-29-vision-leverage-and-verification.md](/docs/decisions/2026-12-29-vision-leverage-and-verification.md)
  and
  [2026-12-27-scope-reset-and-routing-config.md](/docs/decisions/2026-12-27-scope-reset-and-routing-config.md)).
- **Routing and review:** [routing](/docs/routing.md) and [review](/docs/review.md)
  describe the default ladders; model routing is moving to a host-level config
  file (`~/.config/quest/models.json`) over clean built-in defaults, and
  model price catalogs are moving to `packages/server` (`GET /ingest/prices`)
  ([2026-12-27-scope-reset-and-routing-config.md](/docs/decisions/2026-12-27-scope-reset-and-routing-config.md)).
  The [review decision](/docs/decisions/2026-12-27-restore-two-seats-and-neon.md)
  explains how reviewers are chosen. Changes are judged on real PRs, [never evals](/docs/decisions/2026-11-23-stop-evals.md).
- **Autonomy:** clean PRs land automatically, except
  [irreversible or direction-changing ones](/docs/decisions/2026-11-28-decision-and-review-bar.md),
  and issues are triaged [only in `/quest-import`](/docs/decisions/2026-12-06-standalone-issue-import.md).
- **Visibility:** `kixel.quest` is a [read-only ClickHouse metrics layer](/docs/decisions/2026-12-01-clickhouse-visibility.md)
  in `packages/server`; `packages/cache` is the stateless cache Worker, and both
  share `packages/core` with the CLI. Transcripts stay on their hosts.
- **CI:** Nix-backed tasks in `quest.toml` (with `mise` for Windows toolchains
  and `justfile` kept for interactive dev tasks) run in the self-hosted
  `quest land` merge queue on GitHub Actions with no PR CI (`main` development
  branch, `stable` release branch); custom fleet CI and `quest run` were
  cancelled in [2026-12-27-scope-reset-and-routing-config.md](/docs/decisions/2026-12-27-scope-reset-and-routing-config.md).
- **Milestones:** they [rank work and gate nothing](/docs/decisions/2026-12-01-milestones.md);
  `m0` holds urgent breakage, trust-boundary and pre-release fixes, and CI velocity.
- **Hosts:** they are [trusted](/docs/decisions/2026-11-08-trusted-hosts.md), with
  no sandbox per job and one build cache each.

Prior art to read before designing:

- [bors](https://github.com/rust-lang/bors): test the merge result on a staging branch, then fast-forward the base to it (`quest land`'s merge queue).
