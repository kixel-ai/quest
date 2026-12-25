# Purge slow, flaky, and low-signal tests

## Goal

Cut genuinely redundant, retired, and slow unit and integration tests across `kixel-ai/quest` and remove the worst test-harness bottlenecks (dead ClickHouse cutover servers, excessive concurrent ClickHouse fanout, repeated `git init` setup in `review-fakes.ts`, and cartesian git-repo subprocess loops) while protecting every empirically verified bug-catching, security, merge-safety, and data-integrity test. Every quest names tests to delete, collapse, or move by title paired with the surviving test that covers the behavior — never by fragile line ranges — and uses no arbitrary coverage, LoC, or timing gates.

Non-goals: deleting protected bug-catching tests, security/authorization/XSS guards, or historical `breaking` server/ClickHouse ingestion tests kept for `server-skew` ([quest/README.md](/quest/README.md), 2026-12-16); duplicating work already owned by [drop-records-install-shim.md](/quest/m1/slim-quest/drop-records-install-shim.md) (`service.test.ts`), [PR #2454](https://github.com/kixel-ai/quest/pull/2454) (`skills.test.ts` prose assertions), [PR #2461](https://github.com/kixel-ai/quest/pull/2461) (JS workspace test-only edit invalidation, [#2400](https://github.com/kixel-ai/quest/issues/2400)), [collapse-gate.md](/quest/m0/collapse-gate.md), [drop-review-courtroom-and-advise.md](/quest/m0/drop-review-courtroom-and-advise.md), [drop-transcript-forensics.md](/quest/m0/drop-transcript-forensics.md), or [release-checks-speed.md](/quest/m1/release-checks-speed.md); changing public CLI, wire, or Nix flake contracts.

## Related

- [Release checks in about 20 minutes on our runners](/quest/m1/release-checks-speed.md) - tracks overall CI runner placement and wall-time budget
- [Remove deprecated quest records install self-teardown shim](/quest/m1/slim-quest/drop-records-install-shim.md) - owns deleting `packages/cli/test/service.test.ts`
- [Collapse quest gate to a slot/memory-floor semaphore](/quest/m0/collapse-gate.md) - replaces `gate.ts`, `admission.ts`, and their test suites
- [Blow up review courtroom, tiebreaker, checkpoint locks, and quest advise](/quest/m0/drop-review-courtroom-and-advise.md) - deletes `review-tiebreak*.test.ts`, `advise.test.ts`, and `review-progress.test.ts`
- [Drop transcript-forensics parsers and role-guessing](/quest/m0/drop-transcript-forensics.md) - deletes `decisions.test.ts`, `posted.test.ts`, and `transcript-parse.test.ts`
