# Triage issues only in `/quest-import`

Status: Current

## Record

Amended 2026-12-06 (maintainer, [kixel-ai/quest#1458](https://github.com/kixel-ai/quest/pull/1458)): ✅ Superseded 2026-12-10 by [standalone import](https://github.com/kixel-ai/quest/pull/1955). Only `/quest-import` triages issues and can waive the planning PR pick for explicitly picked keepers without open or `Agent:` decisions. Reaffirmed 2026-12-21 (maintainer direct request, reverting [#2310](https://github.com/kixel-ai/quest/pull/2310)): ✅ issue triage stays in its own `/quest-import` session, because a question about an issue then cannot stall the run loop (rejected: `/quest-run` and `/quest-yolo` dispatching triage themselves, where triage workers are asynchronous but their questions still share the loop's session).
