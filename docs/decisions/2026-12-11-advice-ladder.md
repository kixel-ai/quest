# Reorder advice, then retire Fable from it

Status: Superseded

Superseded by:

- [Route on subscription cost and quota](2026-12-12-subscription-cost-routing.md)
- [Write all code on Claude Opus 5.6 first](2026-12-21-opus-5-6-writers.md)
- [Retire the review courtroom, `quest advise`, and the Neon reviewer](2026-12-24-retire-review-courtroom.md)

Supersedes:

- [Add code, review, and advice model roles](2026-12-06-model-roles.md)
- [Seat Sol on XL reviews and drop levels XXS and XXL](2026-12-07-sol-xl-reviews.md)

## Record

Amended 2026-12-11 (maintainer, [kixel-ai/quest#1869](https://github.com/kixel-ai/quest/pull/1869)): ✅ Advice runs `gemini-4-neon` → `gpt-6.3-astra` → `claude-fable-5-2` at unchanged efforts, superseding the 2026-12-07 "Advice keeps Astra as its last fallback"; the tiebreaker stays `Neon -> Fable`, whose Astra rejection measured `gpt-6.2-astra`.

Amended 2026-12-13 ([kixel-ai/quest#1928](https://github.com/kixel-ai/quest/pull/1928)): ✅ Retire Fable from advice and review tiebreaks, superseding the fallback orders in `#1869` and `#1874`. Both try `gemini-4-neon` then `gpt-6.3-astra` at unchanged efforts and report an outage if neither can run.
