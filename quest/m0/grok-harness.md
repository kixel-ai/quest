# [L] Grok harness, first on the XXS review level

## Goal

`quest review` runs `grok-4.7` through the Grok Build CLI (`grok`) as the first reviewer on the `XXS` review level, ahead of Sol, read-only, with its sessions' usage posted like every other reviewer's. When Grok is at its usage limit, not installed, or logged out, the level falls through to Sol `medium` and then Opus `medium`, recording the skip. Every other level, and every writer, advice, and audit ladder, stays as it is.

Non-goals: Grok at any other level or as a writer; Grok for `quest advise` or `quest audit-pr`; the level, fallthrough, and 25% skip machinery itself ([Add Neon, Astra, and Fable to top review rungs](/quest/m0/review-third-seat.md)).

## Plan

Decided 2026-11-28 (maintainer, `/quest-run`, on [kixel-ai/quest#1009](https://github.com/kixel-ai/quest/pull/1009#issuecomment-7247240870)):

- Where Grok runs? ✅ First on the `XXS` review level only, ahead of Sol, falling through to Sol at its usage limit, since the maintainer's yearly plan has a small token allowance (rejected: `XS` as well; Grok as an `XS` writer; both).
- Harness? ✅ `grok-4.7` through the Grok Build CLI, `grok` 1.0.92 on the maintainer's desktop, logged in to grok.com, run headless with `-p`, `--model`, `--reasoning-effort`, `--output-format json`, `--json-schema`, resume, `--sandbox`, and `--permission-mode`. Reviews run read-only, with usage telemetry.
- Fallbacks? ✅ A plain priority order: `XXS` runs Grok, then Sol `medium`, then Opus `medium`.

Recommended, for the implementer to confirm:

- `src/cli/models.ts`: put `grok-4.7` first on the `XXS` level's list. Use the effort that matches Sol `medium`, checked against the values `grok --reasoning-effort` takes. The 25% skip then skips Grok on a quarter of `XXS` PRs, as it skips every level's first model, so Sol's `XXS` reviews keep a randomized baseline to compare Grok against. That readout enrolls an `XXS` PR only when its first `XXS` review's posted rounds show the Grok ladder ran: in the Grok arm, a Grok seat or a recorded Grok fallthrough; in the skip arm, a Sol seat or a recorded Sol fallthrough to Opus. A build without Grok, such as a repository pinned to an older release, runs Sol in the Grok arm and Opus in the skip arm with no such record, so its reviews stay out instead of pooling the earlier Sol-versus-Opus split into Grok's.
- `src/cli/review.ts`: add a `grok` reviewer beside the `agy` one, whose read-only runner it follows:
  - first turns review an export of the head with `--json-schema` for the verdict;
  - later rounds resume the session;
  - `--sandbox` and `--permission-mode` deny edits, shell, network, and reads outside the export.
  - Parse the CLI's usage-limit and logged-out errors into the same skip reasons Codex and Claude give, so the ladder falls through instead of failing.
  - Fail loud, at setup, on a host where the sandbox can't confine it, as `agy` does on a case-insensitive volume.
- Telemetry: read each turn's tokens from `--output-format json` and queue the session's running total the way `agy` sessions' `untracked` tokens are queued. Price it at Grok's API list rates, as `quest advise` prices `agy`. `harness` is a free string on the wire (`src/core/record.ts`, `src/core/reviews.ts`), so posts need no schema change; check that Kixel Quest's views show the new harness.
- Docs: README's review table and `quest review --help` name Grok at `XXS`.

Tests: `XXS` seats Grok first and falls through to Sol, then Opus, on a usage limit, a missing CLI, or a logout, recording the skip; a skip-arm `XXS` PR starts on Sol; the readout enrolls only PRs whose first `XXS` review shows the Grok ladder; `XS` and above never seat Grok; Grok's verdict parses from its JSON output; and its session's tokens reach the sender. Add a `just review-sandbox` case that runs `grok` read-only and shows that edits, shell, network, and reads outside the export are refused. It needs `grok` installed and logged in, as the other cases need their CLIs, so a missing `grok` fails the run.

## Required

- [Add Neon, Astra, and Fable to top review rungs](/quest/m0/review-third-seat.md) - builds the review levels, the fallthrough, and the 25% skip that seat Grok at `XXS`

## Related

- [Routing evidence](/quest/m0/routing-evidence/README.md) - tracks reviewer quality per dollar, Grok's `XXS` reviews included
