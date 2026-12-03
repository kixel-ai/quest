# [S] The review replacement fixture waits for its first seat to start

## Goal

The usage-limit test consistently cancels the first fake Codex and finishes the replacement review, regardless of which fake starts first.

## Plan

In `test/review-rounds.test.ts`, fake Claude can report its limit before fake Codex reaches `FAKE_HANG`. The replacement then sees no first-attempt marker and hangs. The reporter reproduced this on main by delaying only fake Codex. The [mistake audit](/quest/m1/mistake-audit.md) cites the issue as evidence but does not repair the fixture.

Reuse the handshake pattern in `test/review-fakes.ts`. Let Claude report its limit after Codex installs its cancellation handler and publishes its marker. Fail explicitly if the first child exits before readiness. Exercise the delayed start, cancellation, replacement completion and child cleanup with production routing intact.

## Hosts

- linux - the fixture requires a POSIX host with case-sensitive paths

## Waiting

- Maintainer: Plan or close the review fixture’s first-seat race? [Issue 1290](https://github.com/kixel-ai/quest/issues/1290)
  - Plan (Recommended) - A reproduced five-minute gate hang with a surviving fake child justifies a narrow handshake fix.
  - Close - The race is limited to the fake reviewer and a readiness handshake adds fixture lifecycle code.

## Closes

- [#1290](https://github.com/kixel-ai/quest/issues/1290)
