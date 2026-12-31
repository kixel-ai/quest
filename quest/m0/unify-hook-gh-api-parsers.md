# [S] Unify quest hook gh/gh api parsers and close REST bypasses

## Goal

Collapse the three divergent `gh` and `gh api` flag parsers in `packages/cli/src/quest/rules.ts` (`apiRestMutation`, `ghLandPick`) and `packages/cli/src/quest/github-writes.ts` (`externalGhWrite`) into one shared parser, fixing the REST `PATCH /repos/<owner>/<repo>/issues/<number>` PR-body bypass and bundled short-flag gaps (`-iX PUT`, `-iX PATCH`) introduced when `#2990` and `#2998` landed separately.

Non-goals: inferring owners from GraphQL object IDs or policing arbitrary HTTP clients (`curl`, scripts) inside `quest hook` — hard org/PR write boundaries move to scoped host GitHub tokens and T3 runtime isolation in separate follow-ups.

## Plan

Decided 2026-12-30 (maintainer, `/quest-plan` after 24h PR audit of `#2990` and `#2998`):

- ✅ Unify the three `gh` / `gh api` argument parsers into one shared helper under a protected `agent_rules` path (`packages/cli/src/quest/github-writes.ts` or a shared protected module) and stop expanding `rules.ts` into a general HTTP/CLI static analyzer (rejected: patching `apiRestMutation` in isolation while keeping three drifting flag parsers).
- Parse `gh` subcommands, `--repo`/`-R`, `--method`/`-X` (including bundled short flags such as `-iX PUT` and implicit `POST` on `-f`/`-F`/`--input`), endpoint paths, fields, and value flags in one place, and feed `externalGhWrite`, `apiRestMutation`, and `ghLandPick` from that parsed representation.
- Close the concrete `#2990` bypass in `apiRestMutation(..., "body")` (`packages/cli/src/quest/rules.ts:735-739`): match both `/repos/<owner>/<repo>/pulls/<number>` and `/repos/<owner>/<repo>/issues/<number>` on `PATCH`, since GitHub's REST API edits pull request bodies through the issues endpoint as well.
- Add regression tests in `packages/cli/test/rules.test.ts` and `packages/cli/test/hooks-rules.test.ts` covering `gh api -X PATCH repos/o/r/issues/123 -f body=...`, bundled short flags (`-iX PUT`, `-iX PATCH`, `-sF`), and parity between `ghPrEdit`, `ghLandPick`, and `externalGhWrite`.

## Related

- [Fuzz quest hook shell parser differentially against bash and pwsh](/quest/m1/fuzz-hook-shell-parser.md) - open PR `#3003` is editing `rules.ts` and `command.ts`
- [Protect orchestrator decision and hook gate modules under agent_rules](/quest/m0/protect-gate-and-hook-policy-modules.md) - protects `github-writes.ts` and `command.ts` under `INSTRUCTIONS`
