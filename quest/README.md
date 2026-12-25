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

- **CLI:** `quest` is public and generic, ships one model ladder per quest size
  with nothing to configure, and is [installed once per host](/docs/decisions/2026-12-13-host-installed-cli.md).
- **Routing and review:** [routing](/docs/routing.md) and [review](/docs/review.md)
  describe the shipped ladders. Claude Opus writes first, and Claude Code and
  Codex are the only reviewers. The [token-efficiency epic](/quest/m0/token-efficiency/README.md)
  carries the [newest review picks](/docs/decisions/2026-12-25-opus-first-reviews.md)
  still to land. Changes are judged on real PRs, [never evals](/docs/decisions/2026-11-23-stop-evals.md).
- **Autonomy:** clean PRs land automatically, except
  [irreversible or direction-changing ones](/docs/decisions/2026-11-28-decision-and-review-bar.md),
  and issues are triaged [only in `/quest-import`](/docs/decisions/2026-12-06-standalone-issue-import.md).
- **Visibility:** `kixel.quest` is a [read-only ClickHouse metrics layer](/docs/decisions/2026-12-01-clickhouse-visibility.md)
  in `packages/server`; `packages/cache` is the stateless cache Worker, and both
  share `packages/core` with the CLI. Transcripts stay on their hosts.
- **CI:** Nix-backed tasks in `quest.toml` run in the self-hosted `quest land`
  merge queue with no PR CI (`main` development branch, `stable` release branch);
  the [CI epic](/quest/m0/ci/README.md) carries the planned
  [hardware-native fleet CI, `quest run` (replacing `just`), and `mise` Windows toolchain](/docs/decisions/2026-12-25-fleet-ci-and-quest-run.md)
  redesign still to land.
- **Milestones:** they [rank work and gate nothing](/docs/decisions/2026-12-01-milestones.md);
  `m0` holds urgent breakage, visibility, and CI velocity.
- **Hosts:** they are [trusted](/docs/decisions/2026-11-08-trusted-hosts.md), with
  no sandbox per job and one build cache each.

Prior art to read before designing:

- [bors](https://github.com/rust-lang/bors): test the merge result on a staging branch, then fast-forward the base to it (`quest land`'s merge queue).
