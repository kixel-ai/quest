# Rebalance XS and S writers around Codex quota

Status: Superseded

Superseded by:

- [Write all code on Claude Opus 5.6 first](2026-12-21-opus-5-6-writers.md)

Supersedes:

- [Route on subscription cost and quota](2026-12-12-subscription-cost-routing.md)

## Record

Amended 2026-12-16 (maintainer, [kixel-ai/quest#2164](https://github.com/kixel-ai/quest/pull/2164)): ✅ Start `XS` and `S` code writers on `claude-opus-5-5 medium` (then `gpt-6.3-astra medium`, then `gemini-4-neon medium`), superseding the 2026-12-13 Astra-first rule on those sizes because Codex is now the tightest subscription pool (projected to run dry days before its weekly reset) while Opus writes an `S` PR for ~30% less API $ with the smallest review-round gap (lifetime `ui_models`: Astra 3.5 rounds / 1.5 first-round findings vs Opus 4.6 / 2.2); `M`–`XL` stay Astra-first, where Astra roughly halves review rounds. Shipped as a full switch rather than a 75/25 A/B since the point is quota relief now. End `xs-astra-low` without a readout (moot once Astra no longer leads `XS`) and `s-neon-writer` (its control changed), and start `s-neon-opus` (`S`, 75/25 Opus medium vs Neon medium, from 2026-12-16) so the dashboard never mixes Astra- and Opus-written control PRs (rejected: keeping `s-neon-writer` with a relabeled control).

Amended 2026-12-17 (maintainer): ✅ With OpenAI quota available, restore Astra as the first code writer for `XS` and `S`, end the `s-neon-opus` and `s-neon-astra` / `m-neon-writer` pilots, and keep Opus then Neon as fallbacks. Run a new `xs-astra-effort` pilot that uses Astra medium on 75% of `XS` paths and low on 25%; retain the `l-astra-medium` and `xl-astra-high` effort pilots. Reviews, advice, and tiebreakers remain independent of code-writing routing.
