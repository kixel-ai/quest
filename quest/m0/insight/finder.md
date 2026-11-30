# [M] Breakages come from the indexed body, and a reviewer finder names the reviewer

## Goal

Kixel Quest parses every merged PR's `## Caused by` lines itself, from the indexed body, so a PR merged by hand is read too, and a breakage records the reviewer a `found by reviewer <name>` line names, such as `found by reviewer Pullfrog`.
Its merge queue refuses a bare `found by reviewer`, so the routing view can say which seat missed the bug and which caught it later. The refusal says which line and how to fix it.

## Plan

Decided in the [epic](/quest/m0/insight/README.md): ✅ the queue refuses, and cheap agents classify the historical lines (rejected: flagging in the view only; inferring a finder). This reverses, for this one line, kixel-ai/quest's 2026-11-11 rejection of a PR-body hook validating `## Models` and `## Caused by`.

Why: 76% of `## Caused by` lines named no finder in kixel-ai/quest's 2026-11-22 audit, so no guardrail can be credited or blamed for most escapes.

Done in its first PR: `src/caused.ts` parses a body's `## Caused by` lines (culprit, finder, reviewer name, incident), and the GitHub queue drops a pick, before any candidate is built, whose line names a culprit but no finder or one outside the guide's list (`caused_by`, naming the line). A bare `reviewer` passes until the wording below lands.

Left:

- **Parse the indexed body into breakages.** Breakages are sent by `quest records` today, parsed on the host. The index derives each merged PR's lines with `causedBy` and records them, so drop the host-side parse in kixel-ai/quest as a follow-up there. Two facts shape it:
  - ✅ Decided 2026-11-28 (maintainer's recommendation, taken by the coordinator on the earlier change): the index appends a system-sent upload to the posts log for each merged PR it reads (rejected: a table of the lines that `FOUND`, `CULPRIT`, `FIXES`, and the rework series in `src/workflow.ts` union). A repository's object holds `breakages` as a view of the posts log alone, swapped in whole by its rebuild, so its own log cannot write rows into it; the append keeps one source of breakages, and the existing key (`pull:<culprit>:<fix>`) makes a host's copy and the index's one breakage.
  - Object tables gain columns only through a new table, since `CREATE TABLE IF NOT EXISTS` never alters one, so the reviewer's name needs a step that adds a `reviewer` column to an existing object's `breakages`, or a table beside it.
  - A culprit in another repository belongs in that repository's object; a line naming an incident closes that incident's report.
- **Severity and replacement.** ✅ Decided 2026-11-28 (maintainer, kixel-ai/quest's `/quest-plan` of its agent audit, [kixel-ai/quest#988](https://github.com/kixel-ai/quest/pull/988)): the line's parenthesis gains a required `severity low|medium|high`, by who the regression reached, and a `replaces <PR URL>` field a fix carries when it redoes an earlier closed fix without sharing its incident. `causedBy` parses both (`FOUND` already tolerates the extra `;` fields), the breakage records them, and both queues refuse a line naming a culprit but no severity, once Waiting's wording lands and only in a repository whose authors get it: one whose PR's target branch's `flake.lock` pins a `quest` carrying it, so a release-branch queue follows that branch's pin, or, pinning none, whose hosts' installed `quest` does (rejected: an optional severity, which left 74% of finders blank before they were required).
- **Refuse a bare `found by reviewer`** in `src/caused.ts`, once Waiting's wording lands, and add the reviewer to the breakage view (`Breakage`) and where the breakage is shown.
- **Mending the description alone** re-admits a dropped pick: the queue already takes a fresh pick of the same head, but the refusal (`refused` in `src/caused.ts`) still tells the author to push, and a manual pick's drop hides it from the inbox until the head moves (`LANDABLE` in `src/cards.ts`, which excuses a same-head drop only for `unreviewed`), and a class or control-plane pick's resumed stint must not count the days it sat dropped as queue time (`#stretch` in `src/queue.ts`).
- Lines from before this landed are the [backfill](/quest/m0/insight/backfill.md)'s.

Tests: a fix whose line names no finder is refused with a message naming the line (done); one naming `found by reviewer Pullfrog` is accepted and its breakage records the reviewer; a line with no severity is refused in a repository pinning the new wording and passes in one pinning an older `quest`; `severity` and `replaces` are parsed and recorded; a bare `found by reviewer` is refused; a PR with no `## Caused by` is unaffected (done); and a PR merged by hand records its lines, which a rebuild derives again.

## Waiting

- CLI rollout: the guide's `## Caused by` format, in `assets/context/pr.md` on its main (line 7 reads `found by check|reviewer|queue|canary|person`), names the reviewer, as `found by reviewer Pullfrog`, planned in its `quest/m0/telemetry/sessions.md`. Check that file shows the reviewer's name in the format.
- CLI rollout: the guide's `## Caused by` format in `assets/context/pr.md` names a severity and a replaced fix, as `(found by check; severity medium; replaces <PR URL>)`, planned in its `quest/m0/caused-by-severity.md` and `quest/m0/escape-window.md`. Check that a `quest` release carries both fields and that host configuration pins it, so the `quest` installed on the agent hosts gives authors the wording before the queues refuse a line without a severity.
