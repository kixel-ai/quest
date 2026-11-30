# [M] Dashboard Web Push (PWA) notifications

## Goal

`kixel.quest` installs cleanly as a PWA on mobile and desktop browsers and delivers native Web Push notifications directly to each signed-in operator's subscribed devices for high-signal events: immediate `critical` alerts, [alert triage](/quest/m1/alert-triage.md) escalations/failures, default-branch or deploy breakages, and the [daily digest](/quest/m1/digest.md). While [alert triage](/quest/m1/alert-triage.md) is not live yet (or disabled for a repository), non-critical (`warning` and `info`) alerts also continue delivering through the notification router so nothing goes silent during rollout. Tapping a notification opens straight to the matching `/a/<id>`, `/p/<id>`, or `/factory` view. Operators can disable routine Discord alert forwarding once Web Push is active, leaving Discord strictly as `Pager` DO's self-outage fallback when `kixel.quest` itself is impaired.

Non-goals: pinging single routine PR decisions or auto-fixed alerts one by one once triage is live (the inbox stays pull-first for ordinary triage), building a native mobile app, or replacing `Pager` DO's direct-to-Discord bypass for D1 overloads.

## Plan

Decided 2026-11-30 (maintainer, `/quest-plan`, see [alerts epic](/quest/m0/alerts/README.md)):

- ✅ Ship Discord forwarding first in `m0`, then add Web Push (PWA) in `m1` (also serving [daily digest](/quest/m1/digest.md)) so Discord becomes optional/fallback only (rejected: building Web Push up front in `m0`; keeping Discord as the permanent primary channel).
- ✅ High-signal severity-gated pushes once triage is live: `critical` alerts, triage escalations/failures, default-branch/deploy breaks, and the daily digest (rejected: pushing every raw alert forever or every PR decision). Until [alert triage](/quest/m1/alert-triage.md) is active for a repository, route `warning` and `info` alerts through the notification router (Web Push and/or Discord) so enabling Web Push and disabling Discord before triage ships never drops non-critical alerts silently.

Implementation notes:

- **PWA & Service Worker (`packages/web`):**
  - Serve a minimal Web App Manifest (`manifest.webmanifest`) with `kixel.quest` icons and standalone display mode, plus a lightweight Service Worker (`sw.js`) focused solely on `push` and `notificationclick` (avoiding aggressive offline fetch caching that fights live SSR/ReadHub freshness).
  - Clicking a push notification focuses an existing `kixel.quest` tab or opens the payload's deep link (`/a/<id>`, `/p/<id>`, `/factory`).
- **VAPID & subscription storage:**
  - Hold VAPID keys in Worker secrets (`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`).
  - Store per-operator device subscriptions in D1 (`push_subscriptions`: `id`, `github_id`, `endpoint`, `p256dh`, `auth`, `label`, `created_at`, `last_error`, `disabled_at`, global per-person state matching [d1-exit](/quest/m0/d1-exit/README.md)), with enable/disable/test-push controls in operator settings.
  - Automatically prune subscriptions that return HTTP `404` or `410` from the browser push service, and surface a visible banner on `/` if all of an operator's subscriptions fail so notifications never drop silently.
- **Unified notification router:**
  - Route outbound notifications (`alert.critical`, `alert.warning` and `alert.info` while triage is inactive, `alert.escalated`, `breakage`, `digest`) through one sender module that delivers to active Web Push subscriptions and, when enabled (or when no healthy Web Push subscription exists for the operator), forwards to Discord.
  - Keep `packages/web/src/alert.ts` `Pager` DO's direct-to-Discord path independent so a D1 or Worker outage still pages even if Web Push storage is unreachable.

Tests: subscribing a browser endpoint stores it scoped to the signed-in operator and sends a valid VAPID-signed encrypted push payload on a `critical` alert, triage escalation, or test push; a `410 Gone` push response prunes the stale subscription; when an operator has zero healthy Web Push subscriptions, high-signal alerts fall back to Discord instead of dropping silently; while triage is inactive, both `warning` and `info` alerts still deliver via Web Push (and Discord if enabled) even when Discord forwarding is disabled; once triage is active, a non-critical alert that auto-fixes sends no Web Push; and `notificationclick` routes to the notification's deep link.

## Required

- [Incoming alert hub, nightly run alerts, and Discord forwarding](/quest/m0/alerts/README.md) - alert incidents and notification triggers
- [Decision-first home page and optimistic quest-run triage deck](/quest/m0/operator-inbox-flow.md) - mobile-friendly inbox and alert views that notifications open into

## Related

- [Automated alert and nightly triage agents](/quest/m1/alert-triage.md) - enables severity-gated suppression of non-critical raw alerts and triggers escalation pushes
- [Daily digest](/quest/m1/digest.md) - delivered through this Web Push channel
