# [S] Protect orchestrator decision and hook gate modules under agent_rules

## Goal

Close the remaining `agent_rules` self-modification gaps in `INSTRUCTIONS` (`packages/core/src/paths.ts`) and landing policy (`packages/core/src/pr-policy.ts`) so no agent can loosen orchestrator decision gates, pick/attestation trust checks, external GitHub write guards, the hook shell parser, or `[repo] decisions` in `quest.toml` without a maintainer pick, while keeping routine edits to large files (`manifest.ts`, `land.ts`, `signals.ts`) free of false-positive `agent_rules` holds.

Non-goals: changing `[repo] decisions = "orchestrator"` semantics or switching `quest.toml` here (owned by [Enable orchestrator decisions on kixel-ai/quest](/quest/m1/enable-orchestrator-decisions.md)).

## Plan

Decided 2026-12-30 (maintainer, `/quest-plan` after 24h PR audit of `#2939`–`#3004` and [kixel-ai/quest#3005](https://github.com/kixel-ai/quest/issues/3005)):

- ✅ Extract small dedicated policy/gate modules out of `manifest.ts`, `land.ts`, and `signals.ts`, protect them alongside `landing-gates.ts`, `land-gates.ts`, `land-pick.ts`, `review-trust.ts`, `github-writes.ts`, and `command.ts` in `INSTRUCTIONS` (`packages/core/src/paths.ts`), and mechanically gate changes to `[repo] decisions` in `auto_land` and `queue_tick` (rejected: adding entire 600–1,700-LOC files like `manifest.ts`, `land.ts`, and `signals.ts` directly to `INSTRUCTIONS`, which would force manual picks on unrelated edits; relying solely on reviewer `trust_boundary` attestation).
- Extract `orchestratorDecisions` (and the minimal decision-mode parsing it reads) out of `packages/core/src/manifest.ts` into a small dedicated module (re-exported from `manifest.ts` for existing callers).
- Extract the `agent_rules`, `quest_drop`, and `destructive_migration` ejection policy out of `packages/land/src/land.ts` into `packages/land/src/land-gates.ts` (or a sibling protected policy module).
- Extract `landPicked` / `landUnreviewed` / `tookOver` pick-comment verification out of `packages/github/src/signals.ts` into a small dedicated module (re-exported from `signals.ts`).
- Add those extracted gate modules plus `packages/cli/src/pr/landing-gates.ts` (`baseDecisions`, `readGates`), `packages/land/src/land-gates.ts`, `packages/core/src/land-pick.ts` (`LAND_PICK`, `maintainerDecision`), `packages/github/src/review-trust.ts` (`reviewAttestation`, `passExempt`, `contributorClearance`), `packages/cli/src/quest/github-writes.ts` (extracted in `#2998`), and `packages/core/src/command.ts` (the shell lexer `rules.ts` relies on) to `INSTRUCTIONS` in `packages/core/src/paths.ts`.
- Add a mechanical hold in `auto_land` and `queue_tick` (`packages/core/src/pr-policy.ts:541-568` and its `packages/land/src/land.ts` / `packages/cli/src/pr/hold.ts` callers) whenever a PR changes `[repo] decisions` in `quest.toml` (only `cli_auto_enqueue` currently holds `quest.toml` changes at `pr-policy.ts:627-631`), without holding unrelated `quest.toml` edits.
- Update `docs/decisions/2026-12-29-orchestrator-advice-and-quest-drop.md` to record that the gate-protection prerequisite is met once this quest lands (noting PR `#3001` flips `kixel-ai/quest` to `decisions = "orchestrator"`).
- Add regression tests in `packages/core/test/paths.test.ts`, `packages/core/test/pr-policy.test.ts`, `packages/cli/test/hold-protected.test.ts`, and `packages/land/test/land-gates.test.ts` verifying each newly protected path trips `agent_rules` on edits and renames, `[repo] decisions` edits require a manual pick in `auto_land` and `queue_tick`, and unrelated edits to `manifest.ts`, `land.ts`, `signals.ts`, and `quest.toml` do not.

Note: editing `packages/core/src/paths.ts` and `packages/core/src/pr-policy.ts` trips `agent_rules`, so the implementation PR will require a maintainer `--pick`.

## Closes

- [kixel-ai/quest#3005](https://github.com/kixel-ai/quest/issues/3005) - protects orchestrator decision and hook gate modules under agent_rules

## Related

- [Enable orchestrator decisions on kixel-ai/quest](/quest/m1/enable-orchestrator-decisions.md) - switches this repository to orchestrator decisions once gate modules are protected
- [Unify quest hook gh/gh api parsers and close REST bypasses](/quest/m0/unify-hook-gh-api-parsers.md) - consolidates `rules.ts` and `github-writes.ts` under the protected hook paths
