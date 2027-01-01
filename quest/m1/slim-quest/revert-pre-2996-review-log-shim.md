# [S] Revert pre-#2996 review log resume shim

## Goal

Revert PR `#3017` (`95a954842`) by deleting the pre-`#2996` mutable review state compatibility layer (`legacy.ts`, `kind: "legacy"` in `reducer.ts`, and `.json`/`.json.last` fallbacks in `state.ts`), bumping the local review state filename from `.v2.json` to `.v3.json` so any post-`#3017` `.v2.json` containing a `legacy` record does not trap `quest review` behind `--new`, and restoring `AGENTS.md`'s zero-shim rule for single-repo local CLI state.

Non-goals: changing the `RoundRecord` log semantics beyond dropping `legacy`, removing cross-host Kixel Quest hydration, or pruning unrelated review/land code (owned by `/quest/m1/slim-quest/prune-review-and-land-after-refactors.md`).

## Plan

Decided 2027-01-01 (maintainer, `/quest-plan` after 2027-01-01 PR audit): ✅ revert `#3017` immediately and bump the local review state filename to `.v3.json` — `<git-common-dir>/quest/review/` is local CLI state and Kixel Quest hydrates open findings across hosts, so carrying 402 LOC of pre-`#2996` compatibility code violates `AGENTS.md`, while bumping `.v2.json` → `.v3.json` cleanly isolates any `.v2.json` file that already persisted a `kind: "legacy"` record at index 0 (rejected: keeping `#3017` until a later pruning pass; dropping `legacyRecord` while reusing `.v2.json`, which would trigger a schema error requiring `QUEST_USER_ASKED=1 --new`).

- **Delete legacy reader (`packages/cli/src/review/legacy.ts`):**
  - Remove `packages/cli/src/review/legacy.ts` and all legacy-resume tests introduced by `#3017`.
- **Clean reducer & version state filename (`packages/cli/src/review/reducer.ts`, `state.ts`):**
  - Remove `legacyRecord` from the `roundRecord` union and delete the `if (record.kind === "legacy")` branch (and `LegacyRecord` cast) in `reduceRounds()`.
  - Bump the local review log filename from `.v2.json` to `.v3.json` (per `AGENTS.md`: *"version local cache filenames only when concurrent host binaries share them"*), remove `oldSessionPath` (`.json` / `.json.last`) fallbacks in `sessionFile()` / `loadState()`, and remove the `legacyDigest === candidate.continuedFrom` special case in `openStore()`.
- **Verification:**
  - Add a test confirming that an existing `.v2.json` file starting with a `kind: "legacy"` record is ignored cleanly (starts a fresh `.v3.json` without throwing a schema error or requiring `--new`).
  - Record `#3017` in `## Caused by` (`low` severity — local CLI shim violating `AGENTS.md`).
  - Run `just gate`.
