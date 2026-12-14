# [S] Fix authenticated Chrome dashboard load stall and bootstrap errors

## Goal

Complete the clean-profile comparison for the intermittent authenticated Chrome stall on `/dashboard.js` and isolate the cause if it recurs.

## Waiting

- Maintainer (PC): Sign in through Cloudflare Access at https://kixel.quest/ in a fresh Chrome profile and make that profile available for the navigation trace. The shared authenticated profile rendered Overview normally and with the cache disabled. An isolated profile reached the Access login.

## Plan

- Compare normal and cache-disabled navigation across the dashboard modules against the authenticated trace in [the draft PR](https://github.com/kixel-ai/quest/pull/2101). Keep credentials out of traces. Correlate any stall with server and tunnel logs, fix a confirmed server or UI cause here, or file a targeted host configuration issue for a proven edge or tunnel cause.
- The original incident coincided with a remote cancellation of `/dashboard.js` at the tunnel at 07:29:46 UTC on 2026-12-14. The cancellation alone does not establish the cause. Avoid speculative cache busting or pre-bundling.

## Related

- [kixel-ai/dotfiles#1139](https://github.com/kixel-ai/dotfiles/pull/1139) - downstream draft PR (`builtin-dashboard.md`) waiting on [#2097](https://github.com/kixel-ai/quest/issues/2097)

## Closes

- [#2097](https://github.com/kixel-ai/quest/issues/2097)
