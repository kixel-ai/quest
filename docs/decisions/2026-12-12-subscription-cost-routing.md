# Route on subscription cost and quota

Status: Partly superseded

Superseded by:

- [Add Neon as a backup reviewer](2026-12-13-neon-backup-reviewer.md)
- [Cap XL review effort and declare experiments in one registry](2026-12-15-experiment-registry.md)
- [Rebalance XS and S writers around Codex quota](2026-12-16-xs-s-writers.md)
- [Write all code on Claude Opus 5.6 first](2026-12-21-opus-5-6-writers.md)
- [Review XS and S writer PRs with one seat](2026-12-24-single-seat-small-reviews.md)
- [Retire the review courtroom, `quest advise`, and the Neon reviewer](2026-12-24-retire-review-courtroom.md)

Supersedes:

- [Rank reviewers, writers, and advisors by review level](2026-11-28-review-levels.md)
- [Require two cross-family review seats](2026-12-05-two-cross-family-seats.md)
- [Pilot Neon as the backup writer on L and XL](2026-12-07-neon-writer-pilot.md)
- [Seat Sol on XL reviews and drop levels XXS and XXL](2026-12-07-sol-xl-reviews.md)
- [Reorder advice, then retire Fable from it](2026-12-11-advice-ladder.md)

## Record

Amended 2026-12-12 (maintainer, [kixel-ai/quest#1908](https://github.com/kixel-ai/quest/pull/1908)): ✅ Recalibrate `WRITERS` and `REVIEWS` for $200/mo subscription costs (`Claude Ultra` 66.07× Opus/Sonnet, `ChatGPT Pro 20x` 45.94× GPT-6.3 Astra vs 19.42× GPT-6.2 Sol, `Google AI Ultra 20x` 48.04× Neon), superseding the 2026-12-07 API-list-price Sol pick: replace `gpt-6.2-sol` with `gpt-6.3-astra` across all `WRITERS` Codex fallbacks (`XS`/`S`: `medium`, `M`/`L`: `high`, `XL`: `xhigh`) and every `REVIEWS` level (`XS`: Astra `low` + Opus `medium`; `S`: Astra `medium` + Opus `medium`; `M`: Astra `medium` + Opus `high`; `L`: Astra `high` + Opus `high`; `XL`: Astra `xhigh` + Opus `xhigh`), directly without a Sol control (`reviewShift` ±1 rung exploration evaluates adjacent Astra efforts; lifetime ClickHouse `ui_reviewers` on XL showed `gpt-6.2-astra high` at 3.96 vs 2.36 fixed/PR and 16.8% vs 39.5% refuted against `gpt-6.2-sol xhigh`, and GPT-6.3 Astra gets 3× GPT-6.2 Astra's quota). Track $200/mo subscription-effective spend in ClickHouse (`v_subscription_multipliers`, `ui_spend`, `ui_models`, `ui_reviewers`) and Grafana alongside API list prices (rejected: keeping Sol as a review control cohort; switching XS primary writer off Sonnet `high`, which had 0/24 7-day escapes in ClickHouse).
Amended 2026-12-12 (maintainer, [kixel-ai/quest#1874](https://github.com/kixel-ai/quest/pull/1874)): ✅ The tiebreaker runs the advice ladder (`gemini-4-neon` → `gpt-6.3-astra` → `claude-fable-5-2`, so `M` rules at `high`), superseding the 2026-12-05 "no `Astra`" and the 2026-12-11 "tiebreaker stays `Neon -> Fable`"; code writers keep Claude → Astra 6.3 on `XS`–`M`, promote `gpt-6.3-astra` ahead of Opus on `L` (`high`) and `XL` (`xhigh`), and add `gemini-4-neon` last on every size (`medium` on `XS`/`S`, `high` on `M`–`XL`), superseding the 2026-12-07 and `#1908` `L`/`XL` writer orders; `l-neon-writer` and `xl-neon-writer` become `l-backup-writer` and `xl-backup-writer` splitting 75/25 between the first writer (Astra 6.3) and the second (Opus 5.5); no size writes with Fable.
Amended 2026-12-12 (maintainer): ✅ End `m-writer-effort` (Opus `medium` saved only ~$0.024/session sub-effective while trending worse on findings and 7-day escapes), drop `l-backup-writer` and `xl-backup-writer` so `L` (`gpt-6.3-astra high` → `claude-opus-5-5 xhigh` → `gemini-4-neon high`) and `XL` (`gpt-6.3-astra xhigh` → `claude-opus-5-5 xhigh` → `gemini-4-neon high`) run 100% Astra-first, and start `m-backup-writer` splitting `M` (`claude-opus-5-5 high` → `gpt-6.3-astra medium` → `gemini-4-neon high`) 75/25 between Opus `high` and Astra `medium`.
Amended 2026-12-12 (maintainer, `/quest-run`): ✅ Flip `m-backup-writer` to 25/75 so 75% of `M` code quests start on `gpt-6.3-astra medium` (Codex quota is plentiful); arm B is drawn as `hash < shareB`, so every quest already in arm B stays there and recorded PRs keep their arms (rejected: a new cohort name, which would orphan the arm records iterates already resolve).
Amended 2026-12-13 (maintainer, `/quest-run`): ✅ “quest should tell them to use Astra”. Codex quota is plentiful. End `m-backup-writer` and start code spawns and iterates on `gpt-6.3-astra` at every size (`medium` on `XS`–`M`, `high` on `L`, `xhigh` on `XL`). Keep Claude then Neon as fallbacks and retain historical arm attribution.
