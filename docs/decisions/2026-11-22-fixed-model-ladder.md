# Ship one fixed model ladder per quest size

Status: Partly superseded

Superseded by:

- [Add `quest advise` and trial writer advisors](2026-11-26-advise-and-advisor-ab.md)
- [Rank reviewers, writers, and advisors by review level](2026-11-28-review-levels.md)
- [Delete risk tiers and shipped audits, then the diff-size bump](2026-12-10-delete-risk-tiers.md)
- [Scope reset: public `/quest-run`, frozen internal infra, drop fleet CI & `quest run`, externalize routing & pricing](2026-12-27-scope-reset-and-routing-config.md)

## Record

✅ "Leave quest public and don't make it too extensible.
Like we should just ship the allowed models per effort level; don't fuck
around with letting repos configure any special settings": Quest ships one
order of models and efforts per quest size and nobody configures it. Claude,
Codex, then Gemini write; Codex, Gemini, then Claude review; "T-shirt size determines model/effort, while risk determines number of reviewers" (amended 2026-12-10 below: risk tiers deleted)
(rejected: a user ranking within shipped lists, which deletes
`quest/m1/model-config.md`; lists per reasoning effort; Claude-only
writers). Amended 2026-11-23 (maintainer, `/quest-run` on
[kixel-ai/quest#831](https://github.com/kixel-ai/quest/pull/831#issuecomment-7111249892)):
reviewers draw from cross-vendor rungs each round instead of a fixed order.
Superseded 2026-11-25 (maintainer, on the audit of 2026-11-24's sessions,
which spent 62% on review and its rework): the risk tier seats no reviewer
when low, Sol when medium, and Sol and Opus when high, each at its size's
effort; Opus writes every size above XS, S's Sonnet arm aside while the
writer A/B runs; and no rung, shadow, or vendor
quorum runs. A high head waits for both: while either cannot run, its round
fails as an outage (rejected: review with the one left). The 2026-11-28
second-seat ablation on level `M`–`L` was parked the same day while raising the
review bar ("never lower rungs"), superseded by two cross-family seats on
2026-12-05, and deleted 2026-12-10 when `## Parked` was removed.
Narrowed 2026-11-25 (maintainer, closing
[kixel-ai/quest#898](https://github.com/kixel-ai/quest/pull/898) and
[kixel-ai/quest#891](https://github.com/kixel-ai/quest/pull/891)): ✅ "keep it
simple. Claude writes, codex+claude reviews" (rejected: Codex, then Gemini, as
fallback writers; Gemini as an opt-in reviewer). Quest runs no Antigravity (superseded by the 2026-11-26, 2026-12-06, and 2026-12-07 amendments below).
