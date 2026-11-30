# m0: see, decide, merge

## Goal

The maintainer signs in at kixel.quest (restricted to `kixelated`, `kixel-ai`, and `moq-dev`), on a desktop or a phone, and lands on a fast, distilled decision-first operator inbox and pulse summary: answering decisions interactively like `quest-run`/`quest-plan`, landing PRs with a tap (or batch-merging green low-risk PRs) through Kixel Quest's own queue, and linking PRs via agent-usable short URLs (`https://kixel.quest/<repo>/<number>` with content-negotiated Markdown/JSON and inline instructions).
Every `quest-*` session's telemetry, host resource stats, review calibration, and human vs AI decision outcomes land in the immutable R2 raw store and are distilled into operator summaries, costs, reviewer ROI, and convergence metrics ([factory insight](/quest/m0/insight/README.md)).
`kixel.quest` folds into the `kixel-ai/quest` Bun workspace monorepo so client and server changes land together.
Agents still start from T3 and terminals: nothing in this milestone runs one.

The public CLI continues to serve repository workflows, with the hosted dashboard running in the same workspace.

## Plan

Decided 2026-11-10 (maintainer, `/quest-plan`, see the [questline](/quest/README.md)): ✅ see, decide, and merge come first (rejected: everything needed to turn T3 off in one milestone; hosts and the scheduler first).
The backlog nobody can see and the merge picks that hold threads for hours are the two largest costs in the transcripts, and both are fixed without running a single agent.

Sessions outside Kixel Quest keep working through this milestone, so everything here reads and writes the places they already use: quest files, PR bodies and comments, and the pick `quest merge` sets.

This milestone owns the end-to-end test, against a fake GitHub that serves the App's API and sends its webhooks: a repository with a quest tree is added and its counts appear; a handed-back draft's `## Waiting` item shows in the inbox, and answering it posts a comment in the person's name; an answer to a quest's `Maintainer:` item lands as a commit in that quest; a reviewed, green PR shows a merge card, and a tap lands it through the queue and moves the counts; and a PR that fails in the queue is dropped with its failing check shown.

Moving each repository onto the queue is that repository's own change, since it changes its CI triggers and branch rules: the queue serves a base whose ruleset requires the `quest land` check and lets the Kixel Quest App bypass it, and tests candidates pushed to `quest-queue/<base>/candidate`, which a repository on Quest's own queue already builds.
The host daemons in host configuration (`nixos/`, `quest land`) and Quest's queue-watcher quests retire as repositories move.
