# [S] Breakages come from the indexed body, and a reviewer finder names the reviewer

## Goal

Kixel Quest parses every merged PR's `## Caused by` lines itself, from the indexed body, so a PR merged by hand is read too, and a breakage records the reviewer a `found by reviewer <name>` line names, such as `found by reviewer Pullfrog`.
Its merge queue refuses a bare `found by reviewer`, so the routing view can say which seat missed the bug and which caught it later. The refusal says which line and how to fix it.

## Plan

Decided in the [epic](/quest/m0/insight/README.md): ✅ the queue refuses, and cheap agents classify the historical lines (rejected: flagging in the view only; inferring a finder). This reverses, for this one line, kixel-ai/quest's 2026-11-11 rejection of a PR-body hook validating `## Models` and `## Caused by`.

Why: 76% of `## Caused by` lines named no finder in kixel-ai/quest's 2026-11-22 audit, so no guardrail can be credited or blamed for most escapes.

Done: `src/caused.ts` parses a body's `## Caused by` lines (culprit, finder, reviewer name, severity, replaced fix, incident), and the GitHub queue drops a pick, before any candidate is built, whose line names a culprit but no finder or one outside the guide's list (`caused_by`, naming the line). A bare `reviewer` passes until the wording below lands. The index appends each merged PR's lines to the posts log as its own upload (sender 0), whose copy of a breakage stands over a host's; the breakage records the reviewer, severity, and replaced fix, for a culprit in the fix's own repository ([cross-repository culprits](/quest/m0/insight/cross-repo-culprits.md) are their own quest); and mending the description alone re-admits a `caused_by` drop, in the inbox and for a pick no person made, without counting the time it sat dropped as queued.

Left, each once Waiting's wording lands (amended 2026-12-01 in the [visibility epic](/quest/m0/visibility/README.md): only `quest land` remains as the merge queue, sharing `packages/core`'s `## Caused by` parser with `packages/server`):

- **Refuse a bare `found by reviewer`** in the shared `caused` refusal validator used by `quest land` (moving the shared validator into `packages/core` if still only in `packages/web/src/caused.ts`).
- **Unify CLI breakage parsing onto `packages/core`'s `causedBy`** (decided 2026-12-02 in `/quest-import` of [kixel-ai/quest#1201](https://github.com/kixel-ai/quest/issues/1201)): replace `packages/cli/src/breakage.ts`'s stricter regex with the shared `packages/core` parser so CLI escape reads match server parsing, and record 404 culprit PRs in `packages/cli/src/usage.ts` (`unreadCauses`) rather than silently skipping them (rejected: building separate unclassified-bullet or escape-sensitivity reporting tables).
- **Refuse a line naming a culprit but no severity**, in `quest land`, only in a repository whose authors get the wording: one whose PR's target branch's `flake.lock` pins a `quest` carrying it, so a release-branch queue follows that branch's pin, or, pinning none, whose hosts' installed `quest` does (✅ decided 2026-11-28 in [kixel-ai/quest#988](https://github.com/kixel-ai/quest/pull/988); rejected: an optional severity, which left 74% of finders blank before they were required).

Tests: `quest land` refuses a bare `found by reviewer`, naming its line; a line with no severity is refused in a repository pinning the new wording and passes in one pinning an older `quest`; `packages/cli/src/breakage.ts` parses the same bullet/reference forms as `packages/core`'s `causedBy` and `usage.ts` reports unreadable culprit PRs in `unreadCauses`.

## Waiting

- CLI rollout: the guide's `## Caused by` format in `assets/context/pr.md` names the reviewer, as `found by reviewer Pullfrog`. Check that a `quest` release carries it and that host configuration pins it, so authors get the wording before the queue refuses a bare `found by reviewer`.
- CLI rollout: the guide's `## Caused by` format in `assets/context/pr.md` names a severity and a replaced fix, as `(found by check; severity medium; replaces <PR URL>)`, planned in its `quest/m1/caused-by-severity.md` and `quest/m0/escape-window.md`. Check that a `quest` release carries both fields and that host configuration pins it, so the `quest` installed on the agent hosts gives authors the wording before the queues refuse a line without a severity.

## Closes

- [#1201](https://github.com/kixel-ai/quest/issues/1201)
