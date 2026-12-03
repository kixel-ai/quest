# [M] Keep routine Quest reads within GitHub quota

## Goal

Agents can wait for work and read PR state across hosts without draining the installation reserve or exhausting the maintainer’s personal REST allowance.

## Plan

The incident report counted about 6,400 Quest requests on the personal token in an hour. `github-requests.ts` counts transport attempts by host and hour, while the legacy Worker’s `spend.ts` already distinguishes installation request classes. Attribute requests on both paths, including retries and long-running subcommands. Keep diagnostic dimensions bounded to known commands and operations. Compare charged calls, conditional responses, refusals and explicit personal-token use under the same multi-caller workload before and after repairing the measured cause.

Preserve fresh evidence for decisions that authorize a merge or review. Verify a busy PR, concurrent waits and a missed webhook before changing shared-answer freshness. Give a refusal an actionable cause without directing every waiting agent onto the personal token. The planned Worker retirement removes `/forge`, so check which repair still applies to direct reads after cutover.

## Waiting

- Maintainer: Several hosts exhausted a shared personal GitHub quota while the installation reserved capacity. How should Quest address the read load through the planned removal of `/forge`? ([issue 1300](https://github.com/kixel-ai/quest/issues/1300))
  - Attribute reads and fix the dominant caller (Recommended) - command and operation counts can distinguish long waits, review, merge, and Worker traffic before choosing a remedy that survives cutover.
  - Tune the legacy proxy first - caching may relieve the installation but leaves the measured personal-token traffic unexplained.
  - Drop the import - saves work on retiring code but leaves daily read failures with no owner.

## Closes

- [#1300](https://github.com/kixel-ai/quest/issues/1300)

## Related

- [Retire the legacy Worker](/quest/m0/visibility/retire-cf-worker.md) - removes the shared proxy.
