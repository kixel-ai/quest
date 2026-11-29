# [M] Investigate bugs/escaped/found:check (count), cost/by-model/model:claude-opus-5-5 (USD), and 1 more

## Goal

Kixel Quest measured what the Plan lists and filed it here on its own. For each finding:

1. Diagnose its cause, starting from the culprit's diff and sessions where it has them.
2. Have a second session, one that did not write the diagnosis, try to refute it, and diagnose again when it does.
3. Fix it, accept it with the reason recorded in this Plan, or improve on it further. A fix carries the measurement that shows it.

Then look past the finding: make the related improvements the diagnosis turns up where they fit here, and add the rest as follow-up quests.

## Plan

Each finding keeps the comment Kixel Quest finds it by, so a later run that sees it again adds its sighting here instead of filing it anew.

### `bugs/escaped/found:check (count)`: bottleneck

<!-- kixel.quest finding {"series":"bugs/escaped/found:check (count)","culprit":null} -->

- Series: [`bugs/escaped/found:check (count)`](https://kixel.quest/factory#bottlenecks-1377544394).
- 2026-11-29: 1 against a baseline of 0, +1. Worsening: its last 7 days ran worse than the 30 before, median 1 over 7 days against 0 over 30, one-sided Mann-Whitney U, p = 0.0005299, under 0.01 over the 5 series tested; 12.12% of its measure.

### `cost/by-model/model:claude-opus-5-5 (USD)`: bottleneck

<!-- kixel.quest finding {"series":"cost/by\u002dmodel/model:claude\u002dopus\u002d5\u002d5 (USD)","culprit":null} -->

- Series: [`cost/by-model/model:claude-opus-5-5 (USD)`](https://kixel.quest/factory#bottlenecks-1377544394), in USD.
- 2026-11-29: 1.212 USD against a baseline of 1.212 USD, +0 USD (+0%). The largest share of cost, 85.43% of its measure over the 30 days to 2026-11-29; too few measurements for a trend.

### `reviews/findings/reviewer:Codex, gpt-6.2-sol, xhigh effort (count)`: bottleneck

<!-- kixel.quest finding {"series":"reviews/findings/reviewer:Codex, gpt\u002d6.2\u002dsol, xhigh effort (count)","culprit":null} -->

- Series: [`reviews/findings/reviewer:Codex, gpt-6.2-sol, xhigh effort (count)`](https://kixel.quest/factory#bottlenecks-1377544394).
- 2026-11-29: 6 against a baseline of 6, +0 (+0%). The largest share of reviews, 32.6% of its measure over the 30 days to 2026-11-29; too few measurements for a trend.
