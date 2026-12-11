# [M] Offline commit-range review for mesh reviewer hosts

## Goal

A reviewer host can run `quest review` with the reviewer named (`--harness`, `--model`, `--effort`) on a given head and base commit in a local repository with no remote, reviewing from their merge base, with no forge or network access from quest itself, no PR lookup, sign-in check, posting, or saved session, and no automatic level routing or classifier turn. `quest review` also lists every `{harness, model, effort}` any level names as JSON, and reports per harness, without a model call, whether it is installed, logged in, and confinable on this host, with any usage-limit reset as a structured field.

Non-goals: relaxing read-only or offline sandboxing; running the mesh itself (kixel-ai/kixel.ai owns that).

## Plan

Decided 2026-12-04 (maintainer, `/quest-import` of [#1373](https://github.com/kixel-ai/quest/issues/1373)): ✅ plan in `m2`, matching its only consumer, kixel-ai/kixel.ai's `quest/m2/apps/quest/review.md`, which runs `quest review` so sandboxing and `REVIEW.md` handling stay written once (rejected: parking until kixel.ai's prerequisites land; closing).

- Both commits must resolve to local objects with a readable merge base; fail loudly otherwise, with no fallback to PR discovery, saved sessions, or another reviewer.
- A named reviewer skips automatic level/classifier routing, never the sandbox or confinement checks.
- Readiness includes confinement, not just login: a harness is ready only when the host passes its confinement preflight (Codex on native Windows fails it where its MXC sandbox cannot start a command, such as over SSH).
- Acceptance from the issue: on a bare repository holding two commits and no remotes, a stub harness reviews the range under denied network, prints `--json` findings, and leaves no session or record behind.

## Closes

- [#1373](https://github.com/kixel-ai/quest/issues/1373)
