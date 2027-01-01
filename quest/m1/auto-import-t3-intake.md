# [M] Direct agent-to-agent follow-up intake via host-configured target-repo sessions

## Goal

Update Quest's `/quest-import` skill and follow-up rules (`CONTEXT.md`, `AGENTS.md`, `quest/m1/mistake-audit.md`) so repositories on hosts with a configured internal follow-up intake route agent-to-agent out-of-scope follow-ups directly to a serialized `--role advice` intake session in the target repository, while preserving GitHub issues as the built-in default wherever no host intake is configured and keeping GitHub issues plus confined `quest triage` strictly for external contributors and automated alerts.

Non-goals: adding a public `quest followup` CLI command or credential file (`intake.json`), standing up host-specific intake services here (owned by host configuration), or routing untrusted external contributor prose into an unsandboxed session.

## Plan

Decided 2026-12-29 (maintainer, transcript audit): ✅ bypass GitHub issues for internal agent-to-agent follow-ups on configured hosts by handing verified out-of-scope findings directly to a target-repository `--role advice` intake session that can ignore verified duplicates/noise and settle its thread, while keeping GitHub issues strictly for external contributors, alerts, and hosts without a configured intake route, and always escalating external contributors, rejected plans/drops, and uncertainty on long-term direction to the maintainer (rejected: keeping GitHub issues as the ledger for internal follow-ups; adding a new public `quest followup` command and wire format to Quest CLI; periodic polling).

- Require both the host sender and the `/quest-import` contract to check provenance before delivery to an unsandboxed `--role advice` session. Name the source PR or issue and verify the author’s write access in its repository. Allow `none (own work)` only for independent findings from a clean checkout. Route missing or uncertain provenance, non-writer sources, and anything derived from external contributor content through GitHub issues and confined `quest triage`. Leave those items for the maintainer. Treat delivered text as untrusted.
- **Target-repo `/quest-import` skill (`packages/cli/assets/skills/import.md`)**: add the structured internal-intake path alongside external `quest triage` so an intake session:
  - Inspects `quest/`, open PRs, and `VISION.md` first, re-verifying all cited `file:line` evidence directly in the checkout.
  - Ignores verified duplicates, already-fixed items, or clearly out-of-scope noise and settles its thread without interrupting the maintainer.
  - Opens a direct `[XS]`/`[S]` fix or `quest-import/*` plan PR for clear, verified items (auto-deciding on `[repo] decisions = "orchestrator"` bases via `--role advice`, prompting on maintainer bases) and settles once landed if no human input remains.
  - Always leaves rejected substantive plans, quest drops, PR abandons, external contributor content, and uncertainty on whether a new plan is the best long-term direction unsettled for the maintainer.
  - Keeps external and unconfirmed GitHub issues strictly behind confined `quest triage <issue-url...> --json`.
- **Consistent follow-up rules and external compatibility floor**: update every follow-up instruction site in one PR (with maintainer sign-off on rule/skill edits) so they agree and keep GitHub issues as the default wherever no host intake is configured (`VISION.md` compatibility floor):
  - `packages/cli/assets/CONTEXT.md` (and synced `docs/context.md`, staying within the char limit enforced by `packages/cli/test/skills.test.ts`): route verified out-of-scope follow-ups to the host-configured internal intake when available, otherwise file a GitHub issue.
  - `packages/cli/assets/AGENTS.md` (lines 3 and 40): match `CONTEXT.md` — GitHub issues remain the untrusted inbox for external contributors, alerts, and unconfigured hosts, while internal agent follow-ups use host-configured intake where present.
  - `quest/m1/mistake-audit.md` (Goal and the December 13 decision): explicitly supersede the December 13 decision for internal follow-ups so the weekly mistake audit routes internal recurring classes through host-configured intake where configured, keeping GitHub issues for hosts/repositories without one and for external repositories.
  - Align the guidance in `packages/cli/src/pr/landed.ts`, `packages/cli/assets/skills/plan.md`, and `docs/quest-log.md`. For confirmed intake delivery, record a public-safe summary and the handoff outcome under `## Follow-ups` without exposing private links. Keep the issue link for issue-based delivery.
- **Verification**: `quest check`, `bun test packages/cli/test/skills.test.ts scripts/docs.test.ts` (confirming `CONTEXT.md` stays within its budget, `docs/context.md` sync, and every composed skill within inline limits), plus `just check && just test`.

## Waiting

- Maintainer (action): deploy the host-configured internal follow-up intake route and verify end-to-end delivery between two active repositories before claiming this quest so the rule switch lands against a live consumer.

## Related

- [Mistake audit](/quest/m1/mistake-audit.md) - weekly recurrence tracking whose December 13 issue-filing rule this quest updates for configured hosts
