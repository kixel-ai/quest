# [S] Diagnose and fix the underlying moq.pro quest break exit-3 failure

## Goal

Using the redacted `BreakIncomplete(phase, reason)` diagnostics landed in [#2145](https://github.com/kixel-ai/quest/pull/2145), reproduce and diagnose one failing `moq-dev/moq.pro` head from [#2143](https://github.com/kixel-ai/quest/issues/2143) to identify why `quest break --auto` exited `3`, then fix the underlying bug in `quest break` if it is a small in-scope defect here or file a verified, redacted follow-up issue in the owning repository.

Non-goals: re-implementing redacted exit-3 diagnostics (already landed on `main` in [#2145](https://github.com/kixel-ai/quest/pull/2145)); weakening exit-3 fail-closed or [#2079](https://github.com/kixel-ai/quest/pull/2079) evidence-privacy boundaries; or changing OS sandboxing architecture ([sandbox.md](/quest/m1/adversarial-breaker/sandbox.md) / PR [#2116](https://github.com/kixel-ai/quest/pull/2116)).

## Plan

Decided 2026-12-16 (maintainer, `/quest-import` of [#2143](https://github.com/kixel-ai/quest/issues/2143)): ✅ plan as a quest coordinated with open PR [#2116](https://github.com/kixel-ai/quest/pull/2116) (rejected: inline fix without diagnosing a failing `moq-dev/moq.pro` head, or closing).

Already shipped on `main` in [#2145](https://github.com/kixel-ai/quest/pull/2145) (`1d6ad101c`): `BreakIncomplete(phase, reason)` in `packages/cli/src/break.ts` and `packages/cli/src/main.ts` now preserves exit `3` and [#2079](https://github.com/kixel-ai/quest/pull/2079)'s evidence-privacy boundary while reporting the failing stage and redacted reason (covering cache, same-head replay, proposal, patch/build/test, adjudication, workspace setup, and PR lookup).

Remaining work to close `#2143`:

- **Reproduce against a failing `moq-dev/moq.pro` head:** run `quest break` against an open failing `moq-dev/moq.pro` PR from `#2143` (`#6811`, `#6226`, `#6842`, or `#6846` if still open). If those PRs have since moved or closed, reproduce locally by invoking `checkBreaker` against their recorded `(base, head)` commits in a local checkout (`quest break <pr>` calls `selectPull`, which requires an open PR and does not accept a bare commit range).
- **Classify and fix or file:** inspect the failing phase and redacted reason surfaced by `BreakIncomplete` (coordinating with PR [#2116](https://github.com/kixel-ai/quest/pull/2116)'s `SandboxError` passthrough if sandbox setup is involved).
  - If the root cause is a small in-scope `quest break` defect in `kixel-ai/quest`, fix it with regression coverage in `test/break.test.ts` while keeping [#2079](https://github.com/kixel-ai/quest/pull/2079) / [#2145](https://github.com/kixel-ai/quest/pull/2145)'s fail-closed and evidence-privacy contracts intact.
  - Otherwise file a verified follow-up issue in the owning repository (`kixel-ai/quest` or `moq-dev/moq.pro`). Any issue filed in the public `kixel-ai/quest` repository must contain only redacted, generic reproduction details and never quote private `moq-dev/moq.pro` probe output, paths, or code.

## Closes

- [#2143](https://github.com/kixel-ai/quest/issues/2143)

## Related

- [Pilot adversarial breaker on L-XL PRs](/quest/m1/adversarial-breaker/README.md) - parent epic and pilot contract
- [Confine quest break subprocesses with Linux and macOS OS sandboxing](/quest/m1/adversarial-breaker/sandbox.md) - open PR [#2116](https://github.com/kixel-ai/quest/pull/2116) adding `SandboxError` passthrough in `break.ts` and `main.ts`
