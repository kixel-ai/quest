# [M] Drop headless agy review harness, scratch-git exporter, and Seatbelt sandbox

## Goal

Cut ~2,760 LoC of complex workarounds for running shell-less Antigravity (`agy`) as a headless reviewer/advisor by deleting `review/harnesses/agy.ts`, `review/export.ts` (scratch `.git` + `\xHH` binary/UTF-8 escaping), `review/seatbelt.ts` (macOS SBPL + `nix-store` closure crawler), and `review/sandbox.ts` (`beside()` sibling-directory deny enumerator), while keeping `codex-route.ts` for CLIProxyAPI gateways, interactive T3 Code `agy acp`, and `quest hook --agy`.

Non-goals: removing `codex-route.ts` (needed for CLIProxyAPI gateways), removing `quest hook --agy` or `agy` writer entries in `WRITERS`, or changing Claude Code / Codex reviewer sandboxing (owned by [claude-reviewer-sandbox.md](/quest/m0/claude-reviewer-sandbox.md)).

## Plan

Decided 2026-12-24 (maintainer, `/quest-plan` CLI deletion diet, superseding the 2026-12-13 Neon 3rd-seat backup decision in [quest/README.md](/quest/README.md)): ✅ drop `agy` as a headless review/tiebreaker/advice harness (deleting `agy.ts`, `export.ts`, `agy`-specific Seatbelt/sandbox code, and `untracked` spend-capture hacks), accept an outage on 2-seat PRs (`M+` writer, contributor, protected-path) when Claude or Codex hits a usage limit (matching pre-Dec 13 behavior; `XS`/`S` non-protected writer PRs stay single-seat Opus with Astra fallback), and keep `codex-route.ts` for CLIProxyAPI (rejected: allowing 1-seat degradation on writer `M+` PRs during a quota outage; keeping `agy` as a 3rd backup seat; also deleting `codex-route.ts`; keeping `agy` only for `quest advise`).

Implementation:

- **Remove `agy` from headless review harnesses**:
  - Remove `"agy"` from `REVIEW_HARNESSES` in `packages/cli/src/review/harness.ts` and `REVIEWERS` in `packages/cli/src/review/harnesses/index.ts`, and remove `neon(...)` backup entries from `REVIEWS` in `packages/cli/src/review/models.ts` (keeping `agy`/`neon` in `WRITERS` for interactive coding sessions). With 2 models (`opus` + `astra`) for 2 required seats on `M+`, contributor, and protected-path PRs, a single-provider usage limit cleanly reports an exit-3 review outage until quota resets; single-seat `XS`/`S` writer PRs continue falling back from Opus to Astra. If [drop-review-courtroom-and-advise.md](/quest/m0/drop-review-courtroom-and-advise.md) has not landed yet, also drop `agy`/`neon` from `ADVICE`/`TIEBREAKER` (falling back to Opus) so both quests execute independently.
  - Delete `packages/cli/src/review/harnesses/agy.ts` and `packages/cli/src/review/export.ts`.
  - Delete `packages/cli/src/review/seatbelt.ts` and `packages/cli/src/review/sandbox.ts` once [claude-reviewer-sandbox.md](/quest/m0/claude-reviewer-sandbox.md) completes — if Claude's sandbox adopts macOS Seatbelt, delete only the `agy`-specific functions (`agyHome`, `agyProfile`, `agyPrograms`, `agyToken`, `beside`, `caseSensitive`) and retain the generic `sandbox-exec` wrapper Claude uses.
  - Remove `untracked` / isolated-Antigravity-home spend-capture branches from `packages/cli/src/telemetry/send.ts` and `sessions.ts` (and `advise.ts`/`arbitrate.ts` if still present), and drop `agy`-specific export/escaping prompt notes (`ESCAPES`) from `packages/cli/src/review/review.ts` and `prompt.ts`.
  - Note: if `packages/cli/src/review/host.ts`'s `reviewRange` (`--head`) is still present before [drop-zero-caller-cli-features.md](/quest/m1/slim-quest/drop-zero-caller-cli-features.md) lands, replace its `exportHead` call with `git worktree add --detach` (matching `detachedReview` in `review.ts`) so the two quests stay parallel.
- **Docs & tests**:
  - Delete `packages/cli/test/seatbelt.test.ts` (or trim to Claude Seatbelt if retained) and `packages/cli/test/review-unreadable.test.ts`; remove `agy` review/sandbox cases from `packages/cli/test/review.test.ts`, `review-fakes.ts`, `review-host.test.ts`, and `test/live/review-sandbox.test.ts` (keep `test/live/agy-hooks.test.ts` for `quest hook --agy`!).
  - Update `docs/review.md` and `docs/routing.md` to document Claude + Codex as the headless review harnesses and the 2-seat outage behavior when either family is quota-limited.
  - Verification: `just check`, `just test`, and `server-skew` pass.

## Required

- [Sandbox Claude reviewers instead of relying on dontAsk](/quest/m0/claude-reviewer-sandbox.md) - settles whether Claude's macOS sandbox reuses `seatbelt.ts` before deleting it

## Related

- [Blow up review courtroom, tiebreaker, checkpoint locks, and quest advise](/quest/m0/drop-review-courtroom-and-advise.md) - retires `TIEBREAKER` and `quest advise`
- [Drop TTY theme, quest advisories, offline review --head, and move backfills to scripts](/quest/m1/slim-quest/drop-zero-caller-cli-features.md) - removes `review --head`
- [kixel-ai/dotfiles#1447](https://github.com/kixel-ai/dotfiles/issues/1447) - retires `launchd/review-sandbox.plist` after `agy` headless review drops
