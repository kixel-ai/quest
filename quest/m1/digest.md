# [M] Daily digest

## Goal

Once a day the maintainer is sent a short digest of the factory page (`/factory`, built by `src/factory.tsx`): what shipped and how it landed, cost and blocked time against the day before, what broke and which guardrail missed it, alerts auto-fixed or resolved since the prior digest, and how many decisions wait on them. Each item links to its place in the app.
A breakage of a default branch or of production, and a flagged class of change, is sent at once and not held for the digest.

A source the digest could not read is named as unread, never shown as a quiet day, and each item is checked again just before sending.

## Plan

Decided 2026-11-13 (maintainer, `/quest-plan` in kixel-ai/quest, [kixel-ai/quest#711](https://github.com/kixel-ai/quest/pull/711)): ✅ the page plus a pushed digest (rejected: the page alone; a CLI report alone), ✅ daily with breakage at once (rejected: weekly; breakage only).
This reverses the inbox's "decisions are pulled, never pushed", which had rejected a daily digest on 2026-11-08, for the report only: single decisions are still not pinged one by one.
In the six weeks before, the maintainer asked sessions "what's the status" about 15 times.
Amended 2026-11-30 (maintainer, `/quest-plan`, see [alerts epic](/quest/m0/alerts/README.md)): ✅ deliver through `kixel.quest`'s [Web Push (PWA) notifications](/quest/m1/web-push.md) (with Discord as fallback when no healthy push subscription exists), and include a quiet summary of auto-fixed/resolved alerts from [alert triage](/quest/m1/alert-triage.md) so non-critical fixes need no per-alert ping (rejected: leaving Discord as the permanent channel; pinging every auto-fix individually).

- Built from stored numbers by the daemon, with no model call, so it costs no tokens and cannot invent a quiet day.
- The two rules in the Goal's last sentence are from Anthropic's [Building effective agent automations](https://claude.dev/blog/building-effective-agent-automations/): "Report a failed read as unreadable, never as a quiet day", and "One stale 'still waiting on you' costs more trust than ten missing items."

Tests: with seeded records, a day with merges, auto-fixed alerts, and a breakage sends one digest naming all three through the notification router; a breakage sends its own message once, not again in a resend; a store that cannot be read sends a digest saying so; and a decision answered before sending is not counted.

## Required

- [Dashboard Web Push (PWA) notifications](/quest/m1/web-push.md) - delivers the daily digest and immediate breakage pushes to the operator's devices

## Related

- [Automated alert and nightly triage agents](/quest/m1/alert-triage.md) - produces the auto-fixed and escalated alert counts summarized here
