# [XS] Deploy the self-hosted kixel.quest and verify it end to end

## Goal

Verify end to end that the stateless B2 cache Worker serves the cache routes, the ClickHouse server receives CLI, CI, webhook and queue events, R2 history is available, the legacy Worker is retired and the authenticated Quest dashboard renders live data. Confirm the maintainer can use the deployed site for daily checks.

## Plan

- ✅ Replace the provisioned Grafana checks from [#1665](https://github.com/kixel-ai/quest/pull/1665) with the built-in dashboard checks. Keep the original cutover, data parity and maintainer trial requirements.
- Check that the page, assets and named reads require Access while machine routes retain their own authentication. Verify imports against GitHub, actionable PR backlog counts, queue progress, and a cross-repository fix traced to its culprit. Compare a complete UTC window against `quest query`, including a mature PR with seven days of follow-up in `v_escaped_bugs`. Compare actual and missing host readings. Dispute verification stays with the [sender](https://github.com/kixel-ai/quest/pull/2028).
- Host deployment and Grafana retirement cleared on 2026-12-23 ([kixel-ai/dotfiles#1010](https://github.com/kixel-ai/dotfiles/issues/1010) closed).
- After the maintainer trial clears, record evidence and any usability issues in the completion PR. Leave [#1264](https://github.com/kixel-ai/quest/issues/1264) for the epic completion PR.

## Waiting

- Maintainer (action): try the deployed [dashboard](https://kixel.quest) on desktop and mobile. Confirm you can find the next repository needing attention, inspect the backlog and queue and spot a cost or quality change. Only the daily operator can judge the workflow. File any friction or confirm none remains. Promotion stays your call.
