# [S] Keep WebSockets alive across nav without double-fetches

## Goal

Navigation across `/`, `/inbox`, `/factory` (`/stats`), and `/queue` swaps page content without full-document reloads, keeps the existing `/live` WebSocket open across tab switches, and skips the initial `socket.onopen` `fetch(location.href)` double-fetch whenever the rendered HTML's `ReadHub` snapshot revision already matches `/live`'s current revision.

Non-goals: signed-out edge caching (dropped with public access in internal only).

## Plan

Amended 2026-11-29 (maintainer, `/quest-plan` operator audit): dropped the signed-out `caches.default` and `public_visibility_epoch` half after locking `kixel.quest` to internal orgs, keeping persistent `/live` WebSocket navigation and eliminating the `onopen` double-fetch (`src/client/app.ts:280`).

Design notes:

- Intercept same-origin clicks on the top-level nav links (`/`, `/inbox`, `/factory`, `/queue`) in `src/client/app.ts` to fetch the target HTML, swap `<main>` (and header nav active state, title, and history via `pushState`), and keep `/live` open instead of tearing down and re-handshaking on every tab switch. Preserve normal full-page fallback for modifier clicks, non-200 responses, signed-out redirects, `data-person` account-switch mismatches (`src/client/app.ts:257-260`), effective org/role scope mismatches, and `popstate`.
- Stamp the rendered `ReadHub` snapshot revision, `data-person` identity, AND a revision/digest of the viewer's effective orgs and roles (from D1) into the HTML, and compare all three on `/live` open and reconnect. Skip the initial `socket.onopen` `fetch(location.href)` ONLY when snapshot revision, `data-person`, and effective org/role scope all match and can be verified; fetch or full-reload immediately if any differs (such as losing membership in one org while staying signed in through another).

Measure client tab-switch latency before and after, and check dark/light mode and phone/desktop viewports with no focus or history regressions.

Tests: client and server tests for nav swap, `popstate`, modifier-click passthrough, full reload on `data-person` mismatch across account switches, refetch/reload when effective org membership or role scope changes while `data-person` and `ReadHub` revision stay unchanged, and `onopen` skipping fetch only when snapshot revision, person, and effective org/role digest all match.

## Required

- [Serve hot pages from a shared ReadHub Durable Object](/quest/m0/fast-pages/read-hub.md) - supplies fast snapshot reads and monotonic snapshot revision tracking
