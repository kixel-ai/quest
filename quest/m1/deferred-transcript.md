# [XS] Settle session stops using the scan that counted their tokens

## Goal

Completing a transcript line after token-max scans it leaves the stop eligible for the existing follow-up pass. Fully read sessions with unknown pricing settle normally.

## Plan

[The incomplete-read fix](https://github.com/kixel-ai/quest/pull/1257) checks the file tail after token-max returns. A split-write reproduction reported 3 of 12 input tokens before the stop settled. Consume [token-max’s scan-time signal](https://github.com/kixel-ai/token-max/issues/378) for the session and its children. Keep the existing follow-up and same-session replacement. Remove the tail probe when every supported scanner exports the new signal. Test the split write and an unpriced, fully read control.

## Waiting

- Maintainer: Finishing a transcript line between the token-max scan and Quest’s tail check can settle a partial total. Should Quest plan to consume the scanner’s field when it ships? ([issue 1267](https://github.com/kixel-ai/quest/issues/1267))
  - Plan (Recommended) - A small consumer change would preserve the existing follow-up pass and prevent a reproduced permanent undercount.
  - Close - The race window is narrow, a later stop may refresh the record, and the upstream exporter has neither shipped the field nor opened a PR for it.

## Parked

- until a supported token-max release exports scan-time deferred data - verify [the upstream issue](https://github.com/kixel-ai/token-max/issues/378) and the scanner version Quest uses before starting.

## Closes

- [#1267](https://github.com/kixel-ai/quest/issues/1267)
