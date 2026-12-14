# [S] Measure queue handback latency after fixer retirement

## Goal

Measure whether [automatic handback dispatch](https://github.com/kixel-ai/quest/pull/1978#issuecomment-7677219460) shortens time from handback to pickup, requeue and landing. Compare matching repositories and causes before and after rollout. Report median and tail times, unresolved picks, and how often a pick exhausts both rounds.

## Plan

Use rerunnable queries over queue events and PR timelines. Separate idle periods from active coordinator sessions where the records allow it. Report any remaining pickup gap before proposing unattended dispatch.
