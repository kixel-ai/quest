Turn software development into an autonomous, closed-loop factory where a tiny team out-ships a big-tech org at 10/10 startup speed without bureaucracy. Humans set vision, make irreversible or direction-changing calls, and steer off anomalies; agents plan, write, verify, review, and land the rest.

## What Quest replaces

- **Issue trackers and hidden memory**: Git-native Markdown DAG (`quest/`) and repo decisions (`docs/decisions/`, `VISION.md`). One quest is one PR; merging deletes it beside the code.
- **PR babysitting and approval fatigue**: local multi-model review (`quest review`), mechanical gates (`quest next`), and earned autonomy calibrated on escapes. Agents handle internal choices; low-blast-radius repos run `[repo] decisions = "orchestrator"` so the slop cannon never stalls.
- **LLM babysitting loops and alert relay**: push orchestration toward zero-LLM mechanics (durable workflows, deterministic `quest next`) so agents only plan, write, or verify code, while CI, nightly, and prod alerts route straight to agents instead of copy-pasting from chat.
- **Synthetic evals and PR CI**: live benchmark in ClickHouse (`kixel.quest`) on real cost, review precision, and 7-day `## Caused by` escapes. Land fast on `main` via `quest-land` with zero PR CI; gate releases on `stable`.

## Product boundary

- **External `/quest-run` is a compatibility floor**: outside users run `/quest-run`, `quest next`, `quest review`, and `quest gate` with clean defaults and host-level routing overrides rather than compiled quota hacks, without dragging Quest into general-purpose extensibility.
- **Quest serves product repos, not itself**: T3 Code runs agents, GitHub stays the forge, and `kixel.quest` is strictly read-only visibility (Grafana-style dashboard for trends, anomalies, backlogs). Keep `packages/server`, `packages/land`, `packages/cache`, and `quest test`/`mkFlake` in this monorepo, frozen against new feature expansion outside bug, security, and scaling fixes.

## Bets to favor

- **Verification over review bureaucracy**: cut `## Caused by` escapes with invariants, simulations, property tests, and oracles. Review and coordination must cost less than writing product code.
- **Mechanical gates over prose**: turn recurring mistakes into CLI, hook, or lint checks; delete prose rules that fail to cut escapes across two weekly audits.
- **Speed and correctness compound**: coding time is cheap. Delete bad layers, rewrite when better, and prove bold bets with throwaway spikes.

## Anti-goals

- **No replacing T3 Code, agent clouds, or inboxes**: 60k LOC of `kix` and the D1/DO scheduler were cut; `kixel.quest` stays visibility only.
- **No custom CI platform, `just` replacement, or Bazel clone**: no CI scheduler, pull workers, log viewer, or task runner (keep `just`, `mise`, Nix, and GHA or Buildkite). No Buck2, TIA, or `qemu-user`/binfmt.
- **No synthetic evals or review courtrooms**: no throwaway evals, cross-seat judging, tiebreakers, advisors, breakers, multi-source brainstorms, spend caps, or risk classifiers.
- **No silent drift**: never auto-merge rule/skill/`VISION.md` edits, leave unsettled `Maintainer:` waits in `/quest-import`, upload transcripts, or put routing in `quest.toml`.
