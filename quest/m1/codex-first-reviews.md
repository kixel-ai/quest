# [L] Review with Codex first, feed Opus its findings, and drop the two-way cross-check

## Goal

`quest review` runs one ordered pass. Codex reviews, then Opus reviews and judges Codex's findings in the same session, and Neon rules only on Codex findings Opus rejects. Round 1 always runs both reviewers. In later rounds Opus runs only when Codex leaves a finding open.

The separate cross-check sessions and the clean-Claude carry are deleted.

Non-goals: skipping Opus on contributor PRs or PRs that touch `.github/workflows/` or `.github/actions/`, where both reviewers still run every round; changing when the stall and third-failure advisor runs, the Round 5 lock, or models and efforts in `REVIEWS`; or concluding the `claude-ask` pilot, which compares first rounds.

## Plan

Decided 2026-12-22 (maintainer, `/quest-plan`), replacing the same day's plan to skip the first round's cross-check on `XS` and `S`, and superseding the Round 1 cross-check from [#1715](https://github.com/kixel-ai/quest/pull/1715):

- ✅ Codex first, its findings fed to Opus, and Opus skipped after Round 1 when Codex finds nothing (rejected: the same skip in Round 1, at every size or only on `XS` and `S`).
- ✅ Keep the Neon tiebreaker for Codex findings Opus rejects (rejected: Opus or the writer deciding). Neon as a third seat ruling on every PR was raised and not chosen: the advisor already reads both reviews and proposes new approaches on stalls and third failures ([#2329](https://github.com/kixel-ai/quest/pull/2329)).

Measured from ClickHouse over the 14 days to 2026-12-22, high and medium findings only, Astra 6.3 against Opus 5.5 and 5.6:

| Codex clean, but Opus raised a finding that was fixed | First round | Later rounds |
| --- | ---: | ---: |
| `M`–`XL` | 269 of 1,109 (24%), 27 with a high | 201 of 2,966 (7%), 28 with a high |
| `XS`–`S` | 120 of 1,141 (11%), 8 with a high | 42 of 843 (5%), 4 with a high |

- On PRs Opus wrote, the later-round rates were 4% and 1%, from 433 rounds. The accepted cost is the later-round column.
- Neon dismissed 81% of the disputed Codex findings it ruled on. Opus 5.6, standing in for Neon, dismissed all 61, so it cannot rule on its own rejections.
- Skipped later Opus rounds cost about $1.2k and cross-checks $2.7k of about $85k, at list prices before Opus 5.6 was priced.

Implementation, mostly in `packages/cli/src/review.ts`:

- **Neon first:** if [#2357](https://github.com/kixel-ai/quest/issues/2357) is still open, fix it before the rest. It stops every Neon ruling on some hosts, and here each dispute would then stay open.
- **Judging:** Opus forms its own findings before it sees Codex's. Claude already reports in a second turn of the same session, so give that turn Codex's open findings, anonymized as the cross-check does now, and have it agree with or refute each with evidence. The pilot's direct-ask arm has one turn, so resume it once to judge. Opus may start reading alongside Codex in Round 1, since only the second turn needs Codex's findings.
- **Round 1** is a review session's first round with both reviewers. A lone `--harness` run does not count, and whatever starts a new session today, such as `--new`, starts again at Round 1.
- **Later rounds:** Codex settles every finding still open, Opus's included. One it keeps open counts as a finding, stays credited to the reviewer that raised it, and brings Opus in. A clean Codex round passes the head, and the report, `--json`, and the posted record say Opus was not needed, so `quest status` and `quest merge` count it and nobody reads it as an outage.
- **Rulings:** a Codex finding Opus refutes goes to Neon. If Neon cannot run or holds a seat in that review, leave the finding open for the writer instead of falling back to Opus. When the stall or third-failure advisor falls back to Opus, it still gives a verdict and steps, but can neither dismiss nor accept a finding Opus refuted. Opus's own findings go to the writer without a peer check, and Codex settles the reply next round.
- **Contributor PRs:** without the same-round peer check, an Opus `Security pass:` finding becomes disputed when Codex settles it as refuted in a later round and Opus keeps it open. That dispute goes to Neon, and a dismissal still locks the branch for the maintainer. The head still needs both reviewers to report the pass `clear`.
- **Backup seats:** when Codex or Opus cannot run, the next `REVIEWS` entry takes that place in the order. Only a clean Codex round skips the second reviewer, so without Codex both seats run every round.
- **Delete** `crossCheck`'s peer turns, the clean-Claude carry and `docs/clean-claude.md`, and their tests. Codex running alone after Round 1 covers what the carry did on `XS`–`M`.
- **Docs:** update `docs/review.md`, the `#1715` entry in `quest/README.md`, [the tiebreaker audit](/quest/m1/tiebreaker-v3-audit.md), and [the pilot readout](/quest/m1/experiments/claude-review-readout.md). Both samples split at this release.

Test with the fake CLIs: a clean later Codex round starts no Opus turn and passes; one open finding starts Opus; Round 1 always runs both; Opus's first turn never contains Codex's findings; a Codex finding Opus refutes reaches Neon, and stays open when Neon is out or seated and when Opus stands in as advisor; an unfixed Opus finding cannot pass on Codex alone; a clean Neon round in Codex's place still runs Opus; a disputed Opus `Security pass:` finding still locks for the maintainer; and contributor and workflow PRs run both every round.

Report review cost, rounds, and findings fixed per PR by size before and after in the PR. Ship to every PR rather than as an experiment, since `claude-ask` holds the one reviewer slot.

## Related

- [Audit live tiebreaker v3 rulings after rollout](/quest/m1/tiebreaker-v3-audit.md) - audits the rulings that remain
- [Read out the Claude review pilot (claude-ask)](/quest/m1/experiments/claude-review-readout.md) - first rounds this keeps comparable
- [Mistake audit](/quest/m1/mistake-audit.md) - watches for escapes from later rounds Codex passed alone
