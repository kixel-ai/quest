# [M] Short repo-slug URLs with agent Markdown/JSON and inline instructions

## Goal

Every onboarded repository has a unique short slug (defaulting to the repository name such as `moq`, checked for collisions before onboarding, dropping org prefixes), and `kixel.quest` serves canonical short links usable by both humans and agents:

- `https://kixel.quest/<repo>/<number>` for GitHub PRs and issues (e.g. `https://kixel.quest/moq/69`)
- `https://kixel.quest/<repo>/q/<quest-path>` for quest documents
- `https://kixel.quest/p/<id>` for decision prompts
- `https://kixel.quest/llms.txt` documenting URL patterns, `quest login` Bearer auth, and CLI/API actions

Every short URL accepts `Authorization: Bearer <quest-token>`, returns concise content-negotiated Markdown or JSON (`Accept: text/markdown`, `Accept: application/json`, `.md`/`.json` suffix, or Bearer auth) with an inline `## Agent Instructions` footer naming the exact `quest` CLI commands and endpoints to act on that item, and links to `<link rel="alternate" type="text/markdown">` from HTML responses.

Non-goals: an MCP server mirroring CLI commands, `k<n>` hosted PR IDs, changing machine-readable `## Caused by` GitHub PR URLs, or auto-expanded code diffs on PR pages.

## Plan

Decided 2026-11-29 (maintainer, `/quest-plan` operator audit):

- **Short URLs without org prefix.** ✅ Assign unique short slugs per onboarded repository (checking collisions before onboarding) and use GitHub PR/issue numbers directly (`https://kixel.quest/<repo>/<number>`) now that hosted forge is dropped (rejected: `k<n>` hosted identity; keeping `/:owner/:repo/pull/:number`).
- **Agent consumption.** ✅ Content-negotiated Markdown/JSON on every short URL + inline `## Agent Instructions` footer + `/llms.txt` (rejected: building an MCP server alongside short URLs; CLI-only with human-only URLs).

Design notes:

- Store `slug` (unique, case-insensitive, normalized) on `repositories` in D1, reserving top-level route names (`inbox`, `alerts`, `a`, `stats`, `factory`, `ops`, `queue`, `repos`, `people`, `tokens`, `login`, `sign-in`, `sign-out`, `p`, `api`, `llms.txt`, `github`, `forge`, `records`, `reviews`, `decisions`, `heartbeats`, `quota`, `transcripts`, `mbx`, `rebuild`, `live`). Refuse onboarding a colliding repo until an explicit non-colliding slug is chosen.
- `GET /<repo>/<number>`:
  - HTML view for humans: distilled PR brief (title, status, color-coded size and risk tier, review score/rounds, dollar cost, open findings/prompts, GitHub link; deep details collapsed on demand, never auto-expanded code diffs).
  - Markdown/JSON view for agents: crisp structured summary + open decisions/findings + `## Agent Instructions` naming `quest status`, `quest pr view`, `quest merge`, and the `.json` endpoint.
- Emit canonical short URLs for dashboard navigation, PR summaries, agent briefs, and CLI display output, while **keeping full GitHub PR URLs inside machine-readable `## Caused by` lines** (`node_modules/quest/packages/cli/src/breakage.ts:39-42` parses GitHub PR URLs, so older pinned hosts never silently drop culprits or incident links).

Tests: onboarding refuses a colliding repo slug or reserved top-level route name; `GET /moq/69` with `Accept: text/markdown`, `GET /moq/69.md`, and `GET /moq/69` with Bearer auth all return structured Markdown including `## Agent Instructions`; `GET /moq/69.json` returns structured JSON; HTML responses include `<link rel="alternate" type="text/markdown">`; `GET /llms.txt` documents all short URL patterns and auth; `## Caused by` lines retain full GitHub URLs.
