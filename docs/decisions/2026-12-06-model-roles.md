# Add code, review, and advice model roles

Status: Partly superseded

Superseded by:

- [Delete risk tiers and shipped audits, then the diff-size bump](2026-12-10-delete-risk-tiers.md)
- [Reorder advice, then retire Fable from it](2026-12-11-advice-ladder.md)

## Record

Extended 2026-12-06 (maintainer, [kixel-ai/quest#1526](https://github.com/kixel-ai/quest/pull/1526)): ✅ Add model roles (`code`, `review`, `advice`) and optional `## Role` on quests; `## Audit` quests default to `advice` (`Neon -> Fable -> Astra`, via `delegate_task` or `quest agent --harness agy`; superseded 2026-12-10: shipped audits deleted), `quest models --role advice` drives triage/import and `advice` quests, and the 25% first-model skips on `WRITERS` and `ADVICE` are removed (keeping `m-writer-effort` and `reviewShift`).
