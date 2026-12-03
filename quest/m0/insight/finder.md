# [S] Breakages come from the indexed body, and a reviewer finder names the reviewer

## Goal

Kixel Quest parses every merged PR's `## Caused by` lines itself, from the indexed body, so a PR merged by hand is read too, and a breakage records the reviewer a `found by reviewer <name>` line names, such as `found by reviewer Pullfrog`.
Its merge queue refuses a bare `found by reviewer`, so the routing view can say which seat missed the bug and which caught it later. Once authors have the wording, the queue also refuses a culprit line without severity. Each refusal says which line and how to fix it.

## Plan

Decided in the [epic](/quest/m0/insight/README.md): ✅ the queue refuses, and cheap agents classify the historical lines (rejected: flagging in the view only; inferring a finder). This reverses, for this one line, kixel-ai/quest's 2026-11-11 rejection of a PR-body hook validating `## Models` and `## Caused by`.

Why: 76% of `## Caused by` lines named no finder in kixel-ai/quest's 2026-11-22 audit, so no guardrail can be credited or blamed for most escapes.

Done: `packages/core` parses a body's `## Caused by` lines (culprit, finder, reviewer name, severity, replaced fix, incident). Before building a candidate, `quest land` uses the shared validator to eject a pick whose line has a missing or unknown finder or a bare `found by reviewer` (`caused_by`, naming the line). Editing the description is enough to pick the same head again. The index appends each merged PR's lines to the posts log as its own upload (sender 0), whose copy of a breakage stands over a host's; the breakage records the reviewer, severity, and replaced fix, for a culprit in the fix's own repository ([cross-repository culprits](/quest/m0/insight/cross-repo-culprits.md) are their own quest).

Left once Waiting's wording lands (amended 2026-12-01 in the [visibility epic](/quest/m0/visibility/README.md): only `quest land` remains as the merge queue, sharing `packages/core`'s `## Caused by` parser with `packages/server`):
- **Refuse a line naming a culprit but no severity**, in `quest land`, only in a repository whose authors get the wording: one whose PR's target branch's `flake.lock` pins a `quest` carrying it, so a release-branch queue follows that branch's pin, or, pinning none, whose hosts' installed `quest` does (✅ decided 2026-11-28 in [kixel-ai/quest#988](https://github.com/kixel-ai/quest/pull/988); rejected: an optional severity, which left 74% of finders blank before they were required).

Tests: a line with no severity is refused in a repository pinning the new wording and passes in one pinning an older `quest`.

## Waiting

- CLI rollout: the guide's `## Caused by` format in `assets/context/pr.md` names a severity and a replaced fix, as `(found by check; severity medium; replaces <PR URL>)`, planned in its `quest/m1/caused-by-severity.md` and `quest/m0/escape-window.md`. Check that a `quest` release carries both fields and that host configuration pins it, so the `quest` installed on the agent hosts gives authors the wording before the queues refuse a line without a severity.
