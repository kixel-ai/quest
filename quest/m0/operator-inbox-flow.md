# [L] Decision-first home page and optimistic quest-run triage deck

## Goal

`/` opens directly on the operator's decision and merge deck with a compact top pulse strip (distilled KPIs and active anomalies only), matching the interactive flow of `quest-run` and `quest-plan`. Every triage action (answer decision, merge, batch-merge low-risk PRs, skip, defer, delete with reason) runs via optimistic `fetch()` with <100ms perceived advance and inline undo/error toasts (never blocking form-POST reloads or raw `text/plain` error pages). `PromptCard` separates option selection from optional free-text notes, `MergeCard` shows PR dollar cost beside color-coded size, risk tier, and review score/rounds and surfaces follow-up counts directly on the Merge action instead of silently submitting hidden radios, and `/queue` hides idle queues by default.

Non-goals: scrolling agent transcripts, inline code-diff reading, or running live LLM agents from the Worker (covered by [agent prompts](/quest/m1/prompts.md) and [typed requests](/quest/m1/requests.md)).

## Plan

Found by the 2026-11-29 operator audit:

- Every triage tap currently takes 4-8s (blocking `<form method="post">` -> 302 -> ~3s reload -> WebSocket `onopen` second ~3s reload), making 100-1,000 PRs/day unworkable.
- `PromptCard` (`src/ui/inbox.tsx:222-259`) submits immediately on option click, trapping operators who want to select an option and add a clarifying note.
- `MergeCard` (`src/ui/merge-card.tsx:453-506`) pre-checks follow-up radios below the fold (so pressing `m` commits unseen follow-ups), omits the PR's dollar cost, and validation/conflict errors return bare `text/plain` 400/409/502 pages (`src/index.tsx:2710`) that wipe typed input.
- Green low-risk merge cards lack batch-merge support even though decisions have bulk accept.

Changes:

- Make `/` the primary Decision & Merge deck topped by a 1-row distilled pulse strip (`24h/7d merged`, `spend & $/PR`, `escaped bugs`, `human-AI agreement %`, active anomalies), moving the full repository matrix behind a drill-down.
- Convert inbox POST endpoints to return JSON when called with `Accept: application/json` (keeping progressive-enhancement form fallback without bare `text/plain` error dumps), and drive card transitions in `src/client/` optimistically with inline error/undo toasts.
- Fix `PromptCard`: clicking an option or pressing `1-4` selects it (highlighting the recommended choice), optional free-text input stays editable below, and Confirm/`Enter` submits (plus a fast-submit shortcut when no note is needed).
- Fix `MergeCard`: show `$cost` (writer + review + rework), color-coded size, risk tier, review score/rounds, and 1-line brief up front; collapse full review rounds/findings behind an explicit toggle; show the exact follow-up count on the Merge button (`Merge + keep 2 follow-ups`) and block silent submission when a follow-up requires free text; capture a structured reason on `Delete` (`wrong approach`, `out of scope`, `duplicate`, `broken`, or custom note).
- Add one-tap batch merge for green low-risk PRs meeting the review threshold (with explicit count preview, never unconfirmed).
- Hide idle queues behind a toggle on `/queue` so active and broken queues stand out immediately.
- Verify at 390px and 1440px in dark and light mode with zero horizontal overflow.

Tests: optimistic JSON triage actions advance and surface inline errors on 400/409/502 without losing input; `PromptCard` submits both selected option and free-text note together; `MergeCard` shows PR cost and refuses silent submission of unanswered prose follow-ups; batch merge previews and queues only eligible low-risk PRs; keyboard shortcuts (`1-4`, `m`, `s`, `d`, `Enter`) behave consistently across cards.

## Required

- [Serve hot pages from a shared ReadHub Durable Object](/quest/m0/fast-pages/read-hub.md) - sub-50ms deck and pulse snapshots
- [Keep WebSockets alive across nav without double-fetches](/quest/m0/fast-pages/edge-and-nav.md) - eliminates WS `onopen` reload lag during triage
