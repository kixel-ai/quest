# [M] Record the actual writer in top-level and delegated T3 sessions

## Goal

A standalone route call inside T3 records the invoking Claude or Codex session, including a delegated child, or reports the observed reason it could not do so.

## Plan

The Linux report saw Claude execute the unrewritten call and Codex reach its fallback error. `claudeRoute` supplies updated input, while Codex saves a trusted record in the hook. This import confirmed the latter path on native Windows despite its broken acknowledgment. The Linux Codex cause and Claude SDK behavior are still unverified.

Compare the same harmless standalone call in native and T3 sessions, top-level and delegated, on each affected harness. Check hook invocation, applicable trust configuration, applied input and the stored identity. Preserve the child/parent boundary and limit any change in hook permissions to the demonstrated case. Verify the actual child’s routed record.

## Waiting

- Maintainer: For issue [1241](https://github.com/kixel-ai/quest/issues/1241), should Quest diagnose both T3 harnesses using live session and child attribution?
  - Plan (Recommended) - The broken Linux path can lose routing across an entire run and the Windows acknowledgment fix covers only a later step.
  - Close - Treat it as provider-specific support and leave those sessions without attribution.
- Maintainer: For issue [1241](https://github.com/kixel-ai/quest/issues/1241), how should an unsupported T3 hook path behave?
  - Report a verified cause and retain trusted identity (Recommended) - Change a harness adapter only after observing its failure and verifying child ownership.
  - Permit an environment fallback for proven top-level sessions - This recovers some calls but requires a reliable distinction between a parent and its delegated child.

## Closes

- [#1241](https://github.com/kixel-ai/quest/issues/1241)
