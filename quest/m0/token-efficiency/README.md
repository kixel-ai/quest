# Cut fleet token burn, review rounds, and subscription cost

## Goal

Cut fleet token burn, review rounds, and realized subscription cost per merged PR across `quest`-managed repositories without degrading escaped-bug rates by stabilizing `quest review` prompt-cache prefixes, putting Opus first on `M`–`XL` reviews with R1-only Astra second seats, seating Opus alone on unguarded markdown/quest-only writer PRs, adding a non-locking Round 3+ review-stall escalation, tightening coordinator/iterate/planner effort and rotation, enabling cross-host identical-diff base-merge replays, and running disciplined 75/25 effort and `M`-seating experiments.

Non-goals: duplicating the shipped prose cut and `trivial.ts` in [cut-shipped-agent-prose.md](/quest/m1/cut-shipped-agent-prose.md) ([PR #2454](https://github.com/kixel-ai/quest/pull/2454)), reintroducing branch-locking review checkpoints or `quest advise` retired in [PR #2496](https://github.com/kixel-ai/quest/pull/2496), relaxing contributor or protected-path (`.github/workflows/`, `.github/actions/`, `CODEOWNERS`) two-seat guards, or managing host CLI upgrade timers and `~/.codex/config.toml` here (tracked downstream in [kixel-ai/dotfiles#1535](https://github.com/kixel-ai/dotfiles/issues/1535)).

## Related

- [Cut shipped agent prose by about two thirds and encode its rules in the CLI](/quest/m1/cut-shipped-agent-prose.md) - owns the 66% asset prose cut and `trivial.ts` (`--if-needed`)
- [Split quest review subcommands, fix exit codes, and decouple engine from recorder](/quest/m1/cli-redesign/review-subcommands-and-engine-split.md) - touches `commands/review.ts`, `review.ts`, and `report.ts`
- [Add single-PR quest next, retire quest writer, and unify JSON and exit codes](/quest/m1/cli-redesign/next-single-pr-json-and-exit-codes.md) - touches `next.ts` `dispatch_iterate` routing and `quest models --pr`
- [Model check](/quest/m1/model-check.md) - owns recurring model-ladder and subscription-multiplier refreshes
