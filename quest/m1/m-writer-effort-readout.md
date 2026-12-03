# [S] Read out M's Opus writer-effort trial

## Goal

Use the `m-writer-effort` cohort's 7-day escapes to choose M's default Opus effort and end the draw. Report first-round findings and mean cost per merged PR, including later fixes, beside the escape rates.

## Plan

- Run `quest usage --json --since 2026-11-29` for every repository that enrolled quests. That date precedes enrollment. Include all hosts with session spend and pool `arms` rows for `m-writer-effort` by arm A (high) and B (medium) across all reported sizes, since an enrolled M PR can be resized. Pool only rows whose `model` and `effort` match their arm's treatment (Opus high for A, Opus medium for B; `unknown` effort stays apart) and report the mismatched rows separately. Sum `escaped` and `judged`, the first-round finding counts and their PR counts, and `mergedSpend.cost` and `mergedSpend.pulls` before taking rates and means. Report both denominators and call out missing hosts or incomplete session spend.
- Read out at about 685 `judged` PRs per arm, the planned sample for detecting a rise from 10% to 15%. Show the uncertainty on the difference in escape rates. Escapes a fix in `unreadFixes` could decide stay out of `judged`, and its arm costs are lower bounds, so check `unreadFixes` before reading either. Recommend medium if the data rule out a rise of 5 percentage points and it saves money. Recommend high if the data show an unacceptable rise or remain inconclusive.
- Take the effort choice to the maintainer with the readout, then remove the cohort and set M's first writer to the selected effort. Keep historical records readable.

## Waiting

- Writer cohort: Wait until both arms reach about 685 merged PRs with a full 7-day escape window. Check `judged` in the pooled usage readout.
- Maintainer: How should the M writer trial count sessions that used more than one effort? [Issue 1238](https://github.com/kixel-ai/quest/issues/1238)
  - Report mixed treatments separately (Recommended) - derive exposure across turns or model/effort records and keep ambiguous histories out of single-arm rates.
  - Use the recorded session effort - retains sample size but a final matching effort can mask earlier treatment.

## Required

- [Usage reads posted reviews](/quest/m0/telemetry/usage-reviews.md) - first-round findings for the cohort's local reviews

## Related

- [Routing evidence](/quest/m1/routing-evidence/README.md) - the audit and agreed primary metric
- [Implementer cutover](/quest/m0/telemetry/implementer-cutover.md) - preserve enrolled PRs across writer-record formats
