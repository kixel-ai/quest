# Factory insight

## Goal

Every `quest-*` skill session's telemetry lands in Kixel Quest through the `quest` binary, and Kixel Quest keeps it raw, forever, and distills it, so the maintainer sees how the software factory performs and what to improve without reading code or asking a session.
Each model decision is visible with its outcome: who wrote, fixed, classified, and reviewed each PR (harness, model, effort, A/B arm or shadow seat, fall-through), its quest size and risk tier, what it cost including the PRs that later fixed it, how its reviews went round by round, and what escaped and who found it.
Anything the analysis needs that isn't recorded is recorded; anything recorded can be re-derived from the raw store.

GitHub keeps only what starting and landing a quest needs: quest files, the PR, its `## Models` size, and its `## Caused by` lines. Review records and `Implementer:` lines move out of PR bodies into posts to Kixel Quest.

Non-goals: running review agents on kixel.quest itself; any repository-level model or routing setting; a blended score across axes; a replay bench (rejected 2026-11-22). [Routing evidence archive](https://github.com/kixel-ai/quest/blob/00ccce59737cbe982152be3e9d2916aebf9520eb/quest/m1/routing-evidence/README.md#L231-L234)

## Plan

Decided 2026-11-22 with the maintainer (`/quest-plan`, "make sure these sorts of metrics/graphs are planned on kixel.quest? I need insight into our model decisions and full breakdowns of what needs to be improved. If we're not recording something potentially useful then that needs to be fixed", after the routing audit of [kixel-ai/quest#826](https://github.com/kixel-ai/quest/pull/826)).

Why: that audit charted 1,082 merged PRs by size, tier, writer, and arm by hand, from `quest usage` run on each host, with the laptop offline. It found that 68% of `Implementer:` lines said effort `unknown`, 67% of merged PRs had no writing session attributed, and 76% of `## Caused by` lines named no finder. Kixel Quest stores no writer per PR, no A/B arm, no review round, and nothing of online reviewers but a GitHub review state; its factory page breaks nothing down by model, and on 2026-11-22 production's D1 held no session records at all.

Decisions:

- **Goal.** ✅ Record every routing decision and its outcome, chart quality against cost per cell, and move the hand-run readouts here (rejected: records only, no view; drop). Restated and confirmed after the reversal below.
- **`quest` posts; no `kixel-quest` binary.** ✅ "No use the quest binary, delete the kixel-quest binary. I changed my mind, `quest` is public. … quest is the public binary that contributors and maintainers run that posts metrics to kixel.quest, which is a public website and dashboard. We're focusing on metrics first but the idea is to move spawning/workers/etc to kixel.quest eventually." This reverses the 2026-11-21 split (rejected: sender fields in kixel-ai/quest now with a later port; waiting for `kixel-quest` in m1; pulling the records port into m0).
- **Data split.** ✅ "Anything needed to start a quest is in Github. Any data used for metrics/analysis is in kixel.quest." `## Review` and `Implementer:` lines become posts (rejected: `## Caused by` moving too, which would take the culprit link out of the PR its author and reviewers read and leave the queue checking a post; only `## Review` moving, which keeps agent-written effort lines that session records measure directly).
- **Sign-in required.** ✅ Running `quest`'s posting commands needs `quest login`, a free GitHub sign-in at kixel.quest, with no local fallback (rejected: optional; required only on repositories that installed the App), since both keep a second home for review records.
- **Public, mirroring GitHub.** ✅ A repository's pages are visible to whoever GitHub lets read it, signed out included for public repositories (rejected: signed-in readers only; owner and maintainers only).
- **2026-11-29 operator reset (maintainer, `/quest-plan`):** Reverses the 2026-11-22/24 public-site and separate-public-`quest` decisions above:
  - ✅ Restrict `kixel.quest` to `kixelated`, `kixel-ai`, and `moq-dev` (internal only; deleted `contributor-posts.md`).
  - ✅ Fold `kixel.quest` into `kixel-ai/quest` as one Bun workspace monorepo, eliminating cross-repo SHA pinning.
  - ✅ Drop the LLM `TimeSplit` 16-category classifier in favor of deterministic timers (drop auto-filers), persist all operator web decisions/taps to measure human-vs-AI convergence and reviewer ROI ([operator decisions and convergence](/quest/m0/insight/operator-decisions-and-convergence.md)), and collect host CPU/memory/disk/shell-CPU trends ([host metrics](/quest/m1/host-metrics/README.md)).
- **Anyone signs in; only writers post until the client knows where.** (Superseded 2026-11-29 by internal only above; kept for historical context: on 2026-11-24/25, open sign-in added per-repository generation fencing, `access_unknown` 503s, and `app.subscribed` checks, which `internal-only` removes.)
- **Transcripts with permission.** ✅ Opt-in per person, and a stored transcript is readable by its sender and the repository's maintainers (rejected: the sender only; asked per session).
- **Storage.** "Make sure we have a proper database … CF is probably fine to start with so long as we store the raw data." ✅ Decided 2026-11-23 (maintainer, `/quest-run`, the earlier change): plain R2 log objects (rejected: Basin Pipelines into Iceberg, the agent's choice of 2026-11-22). Built in `packages/web/src/raw.ts`: each accepted post and each GitHub read is one immutable JSON object in an R2 bucket, in a log per stream (`posts`, and one per repository), transcripts are R2 objects beside it, and the D1 tables are views replayed from the log (`just rebuild`). A new post is a kind of entry in the `posts` stream: its text is appended as sent, and a function derives its rows from the entry alone. Basin Pipelines makes a row readable a minute or more after it is acknowledged, so a rebuild cannot give the rows the views hold, drops an event that breaks its schema without an error, caps a request at 5 MB, and deletes a row only from Spark or PyIceberg, never from a Worker. Iceberg stays open as a view: the objects are plain JSON, which DuckDB reads in place and a pipeline can load into Basin Catalog when a query outgrows D1. ClickHouse would be overkill at millions of rows a year.
- **2026-12-01 visibility and ClickHouse reset (maintainer, `/quest-plan`, see [visibility epic](/quest/m0/visibility/README.md)):** supersedes the Cloudflare R2/D1/DO storage, `quest login` OAuth, transcript upload, and mechanical inbox-prompt readout decisions above:
  - ✅ Store all telemetry and versioned quest/PR snapshots directly in self-hosted **ClickHouse** (with one-time R2 backfill and scheduled B2 backups; transcripts stay local on hosts).
  - ✅ Authenticate ingest and `quest query` with static bearer tokens + GitHub Actions OIDC (no `quest login` OAuth or GitHub membership polling).
  - ✅ Surface routing cells, reviewer ROI, and experiment tallies on the thin visibility web UI and via `quest query` (deleted `quest/m0/insight/readouts.md` inbox prompts).
- **Finders are required.** ✅ The queue refuses a fix whose `## Caused by` line names no finder (rejected: flagging in the view only; inferring a finder), reversing the 2026-11-11 rejection of a PR-body hook for this one line.
- **Routing ships in `quest`.** ✅ `quest` ships one order of models and efforts per quest size and nobody configures it: Claude, Codex, then Gemini write; Codex, Gemini, then Claude review; the size sets model and effort, the risk tier the number of reviewers (rejected: a user picking within shipped lists; lists per reasoning effort). Writers fall back Claude to Codex to Gemini (rejected: Claude-only, planned in [kixel-ai/quest#827](https://github.com/kixel-ai/quest/pull/827)). That is kixel-ai/quest's work; the readouts here recommend changes to it.
- **Milestone.** ✅ m0, chosen by the planner: "we're focusing on metrics first", and m0 is the milestone that sees. Nothing here runs an agent from Kixel Quest.

The wire shapes of these posts live in `packages/core` of the `kixel-ai/quest` monorepo, imported directly by `packages/server` so the sender and server cannot drift.

This epic owns the end-to-end test, against a fake GitHub and `packages/server` backed by ClickHouse: a session run through `quest` posts its record, routing decision, and review rounds to `/ingest/*`; querying `v_model_cells`, `v_pr_cost`, and the generated Cost & Routing Grafana panel SQL via `quest query` / `quest_grafana` then shows the merged PR under its writer's cell with its cost, rounds, and findings; and a later fix naming it under `## Caused by` adds its cost to that cell and surfaces in `v_escaped_bugs` and the generated Bugs & Follow-ups Grafana panel SQL.

Deploy each new ingestion capability before a released client begins sending it.
