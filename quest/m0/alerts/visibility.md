# [M] Alert dashboard view, short links, and Discord forwarding

## Goal

Operators see open and recent alerts across all repositories on `/alerts` and in the `/` pulse strip, can resolve, reopen, or mute incidents optimistically (persisting every transition in the R2 alerts log), and can share or pass any alert to an agent via a canonical short link (`https://kixel.quest/a/<id>`) that serves distilled HTML to humans and content-negotiated Markdown/JSON with `## Agent Instructions` to agents. New and reopened alert incidents forward to Discord with deduplication, burst cooldowns, and links back to `kixel.quest/a/<id>`, `reportRequest` (`packages/web/src/alert.ts`) switches to recording into the alert hub (keeping `Pager` DO as fallback when storage fails), and a merged fix PR citing `https://kixel.quest/a/<id>` in `## Caused by` (either on a culprit PR line or as an incident-only line) links and resolves the incident automatically.

Non-goals: Web Push (PWA) browser notifications (covered by [Web Push](/quest/m1/web-push.md)), dispatching `quest host` triage agents (covered by [alert triage](/quest/m1/alert-triage.md)), or scrolling unbounded raw logs inline.

## Plan

Decided 2026-11-30 (maintainer, `/quest-plan`, see [alerts epic](/quest/m0/alerts/README.md)):

- ✅ Forward alerts to Discord first for visibility until [Web Push](/quest/m1/web-push.md) owns notifications in `m1`. While `m0` has no triage agents, all new/reopened alert severities forward to Discord so nothing goes silent; once [alert triage](/quest/m1/alert-triage.md) lands, routine non-critical alerts wait on triage escalation per the severity-gated policy.
- ✅ Serve agent-usable short links at `/a/<id>` alongside `/<repo>/<number>` and `/p/<id>` ([short links](/quest/m0/short-links.md)) so even in `m0` an operator passes one short URL instead of copy-pasting Discord blocks.

Implementation notes:

- **Short link `/a/<id>`:**
  - Reserve `a` and `alerts` in the top-level route namespace ([short links](/quest/m0/short-links.md)) and document `/a/<id>` in `/llms.txt`.
  - Route `GET /a/<id>` via `alert_routes` in D1 to the owning `Repository` DO.
  - HTML view: repo, source, env, severity badge, status (`open` / `triaging` / `linked` / `resolved` / `muted`), hit count, first/last seen, linked PR/quest/prompt, collapsible recent log samples, and optimistic Resolve / Reopen / Mute buttons (matching [operator inbox flow](/quest/m0/operator-inbox-flow.md)'s JSON-first UX and logging every state transition to R2).
  - Markdown/JSON view (`Accept: text/markdown`, `Accept: application/json`, `.md`/`.json`, or `Authorization: Bearer <quest-token>`): concise structured alert summary, bounded recent log samples, source URL, and `## Agent Instructions` spelling out the exact `## Caused by` syntax below.
- **Dashboard `/alerts` & `/` pulse strip:**
  - Add `/alerts` listing open incidents across repositories (read via `ReadHub` or repository DO fan-out, grouped/sorted by severity and recency, with filters for resolved/muted) and key management UI for minting/revoking per-source ingest keys.
  - Surface open alert count (and highlight any `critical` open alert) in the `/` top pulse strip ([operator inbox flow](/quest/m0/operator-inbox-flow.md)), updating live over the existing `Live` DO WebSocket.
- **Discord forwarding & `reportRequest` cutover:**
  - Route outbound alert notifications through a Durable Object notifier (extending `Pager` or a sibling `AlertNotifier` DO) so bursts never spam Discord: forward immediately when an incident opens or escalates in severity, suppress duplicate forwards within a cooldown window while incrementing hits, and post a short resolved update when an incident auto-resolves or closes via PR.
  - Include repo, env, severity, title, brief bounded excerpt, source link, and `https://kixel.quest/a/<id>`.
  - Make Discord forwarding toggleable per operator/environment so it can be turned off once [Web Push](/quest/m1/web-push.md) and [alert triage](/quest/m1/alert-triage.md) are live, while keeping `Pager` DO's direct-to-Discord bypass for D1 overloads (`overloaded()`) independent.
  - Cut `reportRequest` (`packages/web/src/alert.ts`) over to emit a reserved `namespace = 'worker'` (`source = 'route'`, `fingerprint = route`) incident into `kixel-ai/quest`'s `Repository` DO (which then forwards through the alert notifier), falling back directly to `Pager` DO whenever recording fails so route errors never drop silently.
- **`## Caused by` and linked-PR incident closure (culprit, culprit-free, and pre-existing PR fixes):**
  - Spell out both exact formats in `## Agent Instructions` and handle all three closure paths on PR merge inside `Repository` DO (logging `alert.resolve` + `alert.link` to R2):
    1. **Fix with a culprit PR** (matching `packages/cli/src/breakage.ts`'s `causeLines` regex): `- [owner/repo#N](https://github.com/owner/repo/pull/N) - why (found by <finder>; incident https://kixel.quest/a/<id>)` (also updates `BreakageRecord.incident` for escaped-bug metrics).
    2. **Fix with no culprit PR** (e.g. host/infra/deploy/external breakage): `- incident https://kixel.quest/a/<id> - why` (read directly by the Worker's PR-merge hook so merging the fix resolves and links the alert even when no culprit PR exists; `packages/cli/src/breakage.ts` keeps skipping non-culprit bullets so culprit-escape stats stay accurate).
    3. **Already-linked fix PR:** store `linked_fix_pr` separately from `linked_quest_pr` / `linked_quest` on the incident record, and resolve on merge ONLY when `linked_fix_pr` matches the merged PR number (even when that pre-existing fix PR has no alert URL in its description). Merging a `linked_quest_pr` that only adds a remediation quest keeps the incident `linked` (pointing to the landed quest path) rather than resolving it before the fix ships.

Tests: `GET /a/<id>` returns HTML for browsers and structured Markdown (with exact `## Caused by` syntax in `## Agent Instructions`) or JSON for Bearer/Accept/suffix requests; unauthorized callers outside internal orgs are refused; `/alerts` lists open incidents across repositories and optimistic Resolve/Mute/Reopen actions log to R2, persist across `just rebuild`, and broadcast live; opening an incident forwards once to Discord with `/a/<id>` while repeat hits inside the cooldown window send no duplicate; a severity upgrade from `warning` to `critical` forwards immediately; `reportRequest` records an incident and forwards via the notifier (falling back to `Pager` DO if storage throws); and merging a fix PR resolves the alert when it cites `(found by canary; incident https://kixel.quest/a/<id>)` on a culprit bullet, when it cites a standalone `- incident https://kixel.quest/a/<id> - why` bullet, OR when an incident has `linked_fix_pr` pointing to that PR without an alert URL in its body, whereas merging a `linked_quest_pr` keeps the incident `linked` instead of resolving it.

## Required

- [Structured alert ingestion, scoped keys, and deduplication](/quest/m0/alerts/ingest.md) - Repository DO alert store, R2 lifecycle log, and ingest keys
- [Short repo-slug URLs with agent Markdown/JSON and inline instructions](/quest/m0/short-links.md) - shared short-link negotiation, `/llms.txt`, and reserved route table
- [Decision-first home page and optimistic quest-run triage deck](/quest/m0/operator-inbox-flow.md) - `/` pulse strip and optimistic JSON card patterns

## Related

- [Dashboard Web Push (PWA) notifications](/quest/m1/web-push.md) - replaces routine Discord forwarding once live
