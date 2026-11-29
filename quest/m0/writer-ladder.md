# [M] Writer ladder with a Sol fallback and a 25% skip

## Goal

Each quest size's writers become a two-model ladder with Sol behind Claude, and 25% of quests skip the first writer:

| Size | Writers, in order |
|---|---|
| XS | Sonnet `high`, then Sol `xhigh` |
| S | Opus `medium`, then Sol `high` |
| M | Opus `high`, then Sol `xhigh` |
| L | Opus `high`, then Sol `xhigh` |
| XL | Opus `xhigh`, then Sol `xhigh` |

Sol writes only where Claude Code isn't installed or is logged out, or when the 25% skip picks it. A writer at its usage limit waits instead of falling through, since the model that starts a PR writes all of it. The skip is drawn once per quest from a hash of its path only to give Sol samples, and `quest usage` credits each quest's results to the writer that ran, read from its `Implementer:` line rather than a skip tag or field.

Non-goals: the writer advisor A/B's arms, which stay as they are; review, advice, and audit ladders ([Add Neon, Astra, and Fable to top review rungs](/quest/m0/review-third-seat.md), [Make quest advise manual](/quest/m0/advise.md), [Manual post-hoc frontier PR audits](/quest/m0/audit-pr.md)); the `XXS` and `XXL` levels, which no quest is ever sized.

## Plan

Decided 2026-11-28 (maintainer, `/quest-run`), replacing the 2026-11-25 "Claude writes" order in [quest/README.md](/quest/README.md):

- Writer ladder? ✅ The table above, for sizes `XS`–`XL` only, with the advisor A/B arms unchanged (rejected: Sol first; Claude only).
- Vendor preference? ✅ Claude (Opus) for writing, Codex first for reviews and audits, Neon then Fable for advice.
- Availability? ✅ Fall through a writer that isn't installed or is logged out, recording the skip in the report and telemetry; a writer at its usage limit waits (rejected: falling through on usage limits, as `/quest-run` does today while nothing beyond the claim is written).
- Exploration? ✅ 25% of quests skip the first writer, decided once per quest from a hash only to give Sol samples, with results attributed to the writer that ran ([2026-11-28](https://github.com/kixel-ai/quest/pull/1014#issuecomment-7248801040)), on writers as on reviews, advice, and audits (rejected: reviews, advice, and audits only; reviews only).

This decision authorizes the edits needed in `assets/skills/run.md`, `assets/AGENTS.md`'s Coordination section, and `README.md`.

Recommended, for the implementer to confirm:

- `src/cli/models.ts`: add Sol to each size's `WRITERS` list and draw the skip in `questWriters` from a salted hash of the quest's path, such as `sha256("writer-skip:" + path)`, so it is independent of the advisor arm's draw and stable across restarts and respawns. Reuse the shared skip helper [Add Neon, Astra, and Fable to top review rungs](/quest/m0/review-third-seat.md) builds, with its own salt. Rewrite the `WRITERS` comment that says only Claude writes.
- A skipped quest leaves the advisor A/B and runs Sol, and the other 75% draw the advisor arm as today, so the advisor readout never counts a quest Sol wrote. This shrinks the advisor trial's sample by a quarter until [Advisor trial readout](/quest/m0/advisor-readout.md) ends it. An armed quest whose writer falls through to Sol because Claude can't run leaves the advisor arm too: it starts with no arm or cohort on its `Implementer:` line, so the advisor readout never counts a Codex writer.
- Draw the skip before `questWriters`' branch for a quest with an open `Maintainer:` decision, which runs the next size's list with no advisor arm: a skipped quest there runs Sol at the next size's entry.
- A skipped quest falls through like any other, its list being Sol, then Claude: where Codex isn't installed or is logged out, Claude writes it, since results count for the writer that ran.
- Record no skip tag or field: each PR's `Implementer:` line, or its session record once [Implementer cutover](/quest/m0/telemetry/implementer-cutover.md) lands, names the writer that ran, and the readout attributes each quest's first-round findings, fix rate, 7-day escapes, and cost to that writer's model and effort, counting every quest, a hand-picked start's, a fallthrough's, and an older release's included, with no arm recomputed or left out ([maintainer, 2026-11-28](https://github.com/kixel-ai/quest/pull/1014#issuecomment-7248801040), replacing the intent-to-treat arm readout). Keep the draw in `quest/core`, keyed on the quest file's path with `.md`.
- `/quest-iterate` already runs a PR's writer from its first `Implementer:` line through `quest models <size> --writer <model>`; with Sol in every size's list, `writerAt` finds Sol's entry, so a Sol-written PR iterates on Sol.
- `assets/skills/run.md`: fall to the next writer only when its CLI is missing or logged out, and wait out a usage limit even when nothing beyond the claim commit is written.

Tests: each size lists Claude, then Sol; the skip draw is stable for a quest path, takes about 25% of paths, and skipped quests, like armed quests that fall through to Sol, carry no advisor arm; an unskipped quest falls to Sol only on a missing or logged-out Claude, and waits on Claude's usage limit; a skipped quest falls to Claude only where Sol cannot run, and one with an open `Maintainer:` decision runs Sol at the next size's entry; `quest usage` reports each size's results by the writer that ran.

## Related

- [Advisor trial readout](/quest/m0/advisor-readout.md) - ends the advisor arms the skip shares quests with
- [M writer effort](/quest/m0/m-writer-effort.md) - a later writer A/B at M
- [Routing evidence](/quest/m0/routing-evidence/README.md) - tracks writer quality per dollar
