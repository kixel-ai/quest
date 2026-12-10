# [XS] Settle session stops using the scan that counted their tokens

## Goal

Completing a transcript line after token-max scans it leaves the stop eligible for the existing follow-up pass. Fully read sessions with unknown pricing settle normally.

## Plan

[The incomplete-read fix](https://github.com/kixel-ai/quest/pull/1257) checks the file tail after token-max returns. A split-write reproduction reported 3 of 12 input tokens before the stop settled. Consume [token-max’s scan-time signal](https://github.com/kixel-ai/token-max/issues/378) for the session and its children. Keep the existing follow-up and same-session replacement. Remove the tail probe when every supported scanner exports the new signal. Test the split write and an unpriced, fully read control.

Decided 2026-12-03 (maintainer, /quest-run): ✅ Plan the scanner consumer and wait until token-max exports its scan-time signal. The existing follow-up pass can then recover the reproduced split-write undercount. (Rejected: close.) [Maintainer decision](https://github.com/kixel-ai/quest/pull/1308#issuecomment-7367456846). Amended 2026-12-10 (maintainer, removing `## Parked` from Quest): ✅ convert `## Parked` to `## Waiting` and move to `m2`.

## Waiting

- kixel-ai/token-max: a supported token-max release exports scan-time deferred data; verify [kixel-ai/token-max#378](https://github.com/kixel-ai/token-max/issues/378) is resolved and check the token-max version pinned in `flake.lock` before starting.

## Closes

- [#1267](https://github.com/kixel-ai/quest/issues/1267)
