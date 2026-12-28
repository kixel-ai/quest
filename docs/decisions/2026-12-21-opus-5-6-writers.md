# Write all code on Claude Opus 5.6 first

Status: Partly superseded

Superseded by:

- [Retire the review courtroom, `quest advise`, and the Neon reviewer](2026-12-24-retire-review-courtroom.md)
- [Seat Opus first in reviews and escalate stalled rounds](2026-12-25-opus-first-reviews.md)

Supersedes:

- [Reorder advice, then retire Fable from it](2026-12-11-advice-ladder.md)
- [Route on subscription cost and quota](2026-12-12-subscription-cost-routing.md)
- [Rebalance XS and S writers around Codex quota](2026-12-16-xs-s-writers.md)

## Record

Amended 2026-12-21 (maintainer): ✅ Bump Claude Opus across `WRITERS`, `REVIEWS`, and `ADVICE` to `claude-opus-5-6` (retiring `claude-opus-5-5` and `claude-fable-5-2` from active ladders; `ADVICE` becomes `Neon -> Opus 5.6`), and make `claude-opus-5-6` the default code writer across every size (`XS` low, `S`/`M` medium, `L` high, `XL` xhigh, followed by `gpt-6.3-astra` then `gemini-4-neon`) on Opus 5.6's FrontierCode 2.0 / Terminal-Bench 4.1 lead, half list token pricing ($4/$20 vs $8/$40), and Anthropic's Dec 21–Jan 3 2× usage promo. End the moot Astra-effort cohorts (`xs-astra-effort`, `l-astra-medium-75`, `xl-astra-high-75`) and start 75/25 Opus 5.6 vs Astra writer A/B cohorts on `M`, `L`, and `XL` (`m-opus-astra`, `l-opus-astra`, `xl-opus-astra`) to validate real PR rounds and escapes in ClickHouse (rejected: 100% Opus 5.6 without an Astra control; keeping `REVIEWS` on Opus 5.5 or `ADVICE` on Fable 5.2).

Amended 2026-12-22 (maintainer): ✅ “switch to 100% Claude for coding”. End the `m-opus-astra`, `l-opus-astra`, and `xl-opus-astra` cohorts without a readout, so every code quest and iterate starts on `claude-opus-5-6`, superseding the 2026-12-21 25% Astra control. Astra then Neon stay as fallbacks for outages and usage limits; reviews and advice are unchanged.
Amended 2026-12-23 (maintainer): ✅ “bump up the Opus effort level”. Raise the `claude-opus-5-6` code writer one rung (`XS` medium, `S`/`M` high, `L` xhigh; `XL` stays xhigh, the highest effort allowed) to use Claude quota that Anthropic's Dec 21–Jan 3 2× usage promo would otherwise leave unspent, superseding the 2026-12-21 efforts. On Opus 5.5 at `M`, `high` had 29 7-day escapes in 207 merged PRs against 27 in 127 at `medium`. Reviews and advice are unchanged, so the `claude-ask` pilot keeps one Opus effort per size. Revisit when the promo ends.
Amended 2026-12-24 (maintainer): ✅ “go back to the regular claude effort levels”. Return the `claude-opus-5-6` code writer to the 2026-12-21 efforts (`XS` low, `S`/`M` medium, `L` high, `XL` xhigh) before the promo ends, superseding the 2026-12-23 raise. Fallback writers, reviews, and advice are unchanged.
Amended 2026-12-25 (maintainer): ✅ “switch coding agents to Astra at +1 effort level and fast mode” for 24 hours through the 2026-12-26 16:00 PST Codex quota reset, since active pooled Claude accounts are projected to exhaust weekly limits in 18–37 hours before their resets while all 5 Codex subscriptions just reset to 0–1% and reset again in 24 hours. Lead `WRITERS` with `gpt-6.3-astra` one effort rung higher (`XS`/`S`/`M` high, `L`/`XL` xhigh; capped at `xhigh` since `max` is never run), with `claude-opus-5-6` and `gemini-4-neon` as fallbacks, and pause `s-opus-effort-down` through `xl-opus-effort-down` in `ENDED_EXPERIMENTS` so new starts and iterates run Astra. Reviews stay unchanged; Codex fast mode (`service_tier = "fast"`) is configured in host defaults (`kixel-ai/dotfiles`). Revert after the 2026-12-26 16:00 PST reset.
Amended 2026-12-26 (maintainer): ✅ Bump Astra reviewer effort (`S`/`M` high, `L`/`XL` xhigh; standard tier, not fast mode), bump writer efforts (`XS` Astra high / Opus low, `S`/`M` Astra xhigh / Opus high, `L`/`XL` Astra xhigh / Opus xhigh; capped at `xhigh`), and start the 75/25 `s-astra-opus` through `xl-astra-opus` writer split so 25% of `S`–`XL` code quests run Claude Opus 5.6 alongside 75% Astra to use both the upcoming Codex reset and imminent Claude account resets.
Amended 2026-12-27 (maintainer): ✅ Reduce Claude Opus 5.6 effort across writers and pilot lower effort in reviews after Dec 21–27 fleet telemetry showed `high` on `S`/`M` writers and `xhigh` on `L` writers cost 1.5–2.5× more with worse 48h escapes in every shared repository: lower `WRITERS.XL` Opus 5.6 from `xhigh` to `high`; end `s-astra-opus` through `xl-astra-opus` and launch `s-astra-opus-base` through `xl-astra-opus-base` (75% Astra `xhigh` / 25% Opus 5.6 at `WRITERS` efforts: `S`/`M` `medium`, `L`/`XL` `high`); and launch 75/25 `review-opus-medium` in the open reviewer slot to test Opus 5.6 `medium` vs `high` on unguarded `M`–`XL` writer PRs (keeping `XS`/`S` reviews at `medium` and guarded/docs-only PRs excluded).
