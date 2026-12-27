# Ban Codex/Astra from advice routing and restore the advice ladder

Status: Partly superseded

Superseded by:

- [Scope reset: public `/quest-run`, frozen internal infra, drop fleet CI & `quest run`, externalize routing & pricing](2026-12-27-scope-reset-and-routing-config.md)

Supersedes:

- [Retire the review courtroom, `quest advise`, and the Neon reviewer](2026-12-24-retire-review-courtroom.md)

## Record

Decided 2026-12-26 (maintainer): ✅ Ban Codex/Astra (`gpt-6.*-astra`) from all advice work, second opinions, adversarial triage, scoping, and `## Role: advice` quests (both starts and iterates), restoring the `ADVICE` ladder (`XS`/`S`: Antigravity Neon `medium` → Claude Opus 5.6 `medium`; `M`–`XL`: Neon `high` → Opus 5.6 `high`) and `quest models <size> --role advice` (also accepted with `--pr`). Keeps `#2496`'s retirement of the review courtroom, `quest advise`, `/quest-advice`, and the Neon reviewer unchanged, and leaves `quest review` seats unaffected. Astra goes down review rabbit holes on advice work, and routing `## Role: advice` quests through `WRITERS` sent them to Astra first once `#2681` led `WRITERS` with Astra (rejected: leaving `advice` quests on `WRITERS`; filtering Astra out of `WRITERS` inline without a dedicated `--role advice` command).
