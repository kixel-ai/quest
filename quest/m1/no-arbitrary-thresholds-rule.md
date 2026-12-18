# [XS] Add provenance rule against arbitrary thresholds and gates to CONTEXT.md

## Goal

Audit cross-host transcripts for agents inventing arbitrary numeric thresholds or gates beyond `moq-dev/moq#12375`, then add one concise provenance rule to `assets/CONTEXT.md` (synced to `docs/context.md`, trimming equivalent prose if needed to stay within Claude Code's 10,000-character hook limit alongside primary language packs, with no duplicate copy in `assets/AGENTS.md` and no incident examples per `quest guide prompting`) requiring enforced thresholds and gates to come from a real constraint or maintainer decision rather than informal observations.

## Plan

Decided 2026-12-18 (maintainer, `/quest-import` of [#2202](https://github.com/kixel-ai/quest/issues/2202)):

- ✅ Plan with a cross-host transcript audit first and explicit maintainer approval for editing `assets/CONTEXT.md` (rejected: waiving the audit for an inline fix, closing).

Implementation notes:

- Follow the `tune-instructions` procedure across hosts first to verify how often agents invent arbitrary numeric thresholds, budgets, or gates when filing issues, planning quests, or writing benchmarks/checks beyond `moq-dev/moq#12375`, and cite the audit findings in the PR description.
- Add one concise provenance rule to `assets/CONTEXT.md` (synced to `docs/context.md` so `test/rules.test.ts` stays green) requiring enforced thresholds and gates to cite a real protocol/hardware/user constraint or maintainer decision rather than informal observations, while keeping observations/report-only calibration distinct from enforced gates and preserving `assets/context/perf.md`.
- Trim equivalent redundant prose in `assets/CONTEXT.md` if needed so `assets/CONTEXT.md` plus primary language packs stay within `CONTEXT_LIMIT` (`10_000` characters in `packages/cli/src/hooks.ts`), with no duplicate rule copy in `assets/AGENTS.md` and no incident examples per `quest guide prompting`.

## Role

- advice - cross-host transcript audit and rule wording

## Closes

- [#2202](https://github.com/kixel-ai/quest/issues/2202)
