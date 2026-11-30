# [L] Backfill everything still on disk and on GitHub

## Goal

Once live posting works, Kixel Quest holds the factory's history, not only what happened after it went live:
- Every closed PR GitHub still serves for each installed repository, indexed as if it had closed after install.
- Every review round still saved on a host under a clone's `.git/quest/review/`, sent as the round it was, with each finding's location. The PR's old `## Review` section is parsed too, for its tallies, latest findings, and each reviewer's latest score and rationale where the record has one: it fills whatever the saved rounds don't cover, such as a round another host ran, and neither source hides the other.
- Each closed PR's `Implementer:` lines, read into each session's arm and the writer the agent claimed, marked as claimed by the agent where no session record backs them.
- Every `## Caused by` finder, with the lines that named none classified.
- Every Pullfrog run's model, effort, and cost while its log lasts: reading a finished run of an online reviewer that runs in Actions keeps its jobs' logs (`reviewerLogs` in `src/forge.ts`), so reading each such run again is enough. the Worker retired Pullfrog on 2026-11-24, and its oldest runs there, from 2026-11-13, lose their logs around 2027-02-11.
- Every closed PR's online review threads: a closed PR read before they were kept has no rounds or findings (`review_rounds`, `review_findings`) until it is read again.
- Every session transcript still on every host, sent as records and, for people who opted in, as transcripts.

The factory and routing pages then show the weeks before go-live, with each derived number marked by how it was obtained.

## Plan

Decided in the [epic](/quest/m0/insight/README.md): ✅ everything still on disk and on GitHub (rejected: since 2026-11-07, when routing landed; since 2026-11-14, the last audit's window), and ✅ cheap agents classify the missing finders. The maintainer asked for it on 2026-11-22: "backfill the kixel.quest database once we're pushing live metrics? the factory page is empty."

Posting has been live since 2026-11-22 on the maintainer's four hosts and on kixel-ai's and three moq-dev repositories.

Inventory the available Claude Code and Codex transcripts before scheduling the backfill. Older transcripts and Actions logs may have expired on the source.

- Backfilled rows go through the same posts and the same raw store (`src/raw.ts`) as live ones, and resending is idempotent in the views: a session or PR sent twice derives one row, though the raw store keeps each send as an object of its own.
- A body's `## Review` keeps only cumulative tallies and the latest round, so saved rounds are the only source of per-round findings and of which seat found what on the same head; kixel-ai/quest's 2026-11-22 readout read them from three hosts.
- Each derived value records how it was obtained, so the view can show or filter it: measured (a session record), claimed (an `Implementer:` line), parsed (a body section), or classified (an agent's label).
- Check the seat comparison (`match` in `src/rounds.ts`) on every pair of seats' findings within ten lines on one head that the backfilled rounds hold, as its 2026-11-25 check could only on five pairs, and retune its thresholds to what the sample shows. Decided 2026-11-25 (maintainer, /quest-run): ✅ keep this re-check (rejected: dropping it).
- Classify a missing finder from the fix PR, its culprit, and their threads and checks, with the cheapest model that agrees with a hand-labelled sample of about 30 lines. Record the model, the agreement, and the prompt here. A label the classifier isn't sure of stays unknown.
- A resend also corrects sessions an older sender attributed differently, since Kixel Quest replaces a session's record and its PRs when its sender sends it again. kixel-ai/quest#850 is the check: on 2026-11-25 the factory priced it at $50.73 from one 2026-11-24 upload that tied each of 25 sessions to one PR, where `quest usage --pr 850 --since 2026-11-23 --ssh a Linux host --ssh nixos` on a macOS host found 30, its coordinator and 18 sub-agents shared with #837, for $100.69 as shares; its four Codex review sessions were never sent, as reviewer sessions reached Kixel Quest only with kixel-ai/quest#893. After the backfill the two agree. Decided 2026-11-25 (maintainer, /quest-run): ✅ keep this check (rejected: dropping it).
- Run the host side with `quest`'s backfill command on each host. The mistake audit's `quest usage` copies and kixel-ai/quest's routing-evidence baselines are not sources: rebuild from originals.
- Afterwards, compare the page with kixel-ai/quest's 2026-11-22 audit of the 1,082 PRs merged 2026-11-14 to 11-22 (later-culprit rate by size: XS 0%, S 5%, M 9%, L 19%, XL 82%), and record and explain any gap.

Tests: replaying a seeded host's transcripts twice stores each session once; a saved round is stored as posted; a body whose latest round has no saved copy still yields that round's findings, marked parsed, beside the saved earlier ones; a round present in both is stored once; an `Implementer:` line's arm attaches to the matching session; and a classified finder shows as classified.

## Waiting

- kixel-ai/quest: a `quest` command sends every session since a date from a host's transcripts, and every saved review round, planned there as [`quest/m0/telemetry/backfill.md`](https://github.com/kixel-ai/quest/blob/main/quest/m0/telemetry/backfill.md). Check that its latest release has it.

## Required

- [Finder](/quest/m0/insight/finder.md) - the server-side `## Caused by` parse
