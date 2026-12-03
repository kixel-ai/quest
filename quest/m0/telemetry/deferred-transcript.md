# [S] Settle session stops from the transcript snapshot that was read

## Goal

Completing a line after token-max scans it leaves the session eligible for the existing follow-up pass. A fully read session with unknown pricing settles normally.

## Plan

The [partial-read change](https://github.com/kixel-ai/quest/pull/1257) inspects the file tail after the scanner has returned. Consume the upstream export’s explicit deferred-data signal for the session and its children, alongside skipped lines. Check the pinned scanner supports the field before removing the tail check. Keep the bounded retry and same-session replacement. In a split-write fixture finish the line between scan and settlement, then verify the next pass replaces the partial token count. Exercise a fully read, unpriced session as a control.

## Waiting

- Maintainer: Quest can settle an incomplete session when the writer finishes a line after token-max scans. Should the sender use the scanner’s own read-completeness signal? ([issue 1267](https://github.com/kixel-ai/quest/issues/1267))
  - Import behind the upstream field (Recommended) - preserves exact token counts and the current bounded retry without confusing unknown prices with unread lines.
  - Drop the import - avoids a scanner dependency change but can permanently undercount completed sessions.
- kixel-ai/token-max: [Export scan-time deferred transcript data](https://github.com/kixel-ai/token-max/issues/378) and make it available at a revision Quest can pin.

## Closes

- [#1267](https://github.com/kixel-ai/quest/issues/1267)
