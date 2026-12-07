# [M] Enforce contributor security-pass clearance in quest review, status, and merge

## Goal

`quest review` encodes contributor security-pass clearance and a 128-bit base64url SHA-256 fingerprint of the reviewed PR body into its `quest review` commit status description (and raises `BODY_LIMIT` from 20,000 to 100,000 characters), `quest status` reports the resulting security-pass state against the exact head and PR body, `quest merge --land`, the self-hosted merge queue (`quest land`), and `quest land watch`'s fixer enforce live contributor clearance in code, and agent skills drop manual `Security pass: clear` PR comment conventions and comment scraping.

Non-goals: adding a separate pre-review security pass, adding a second GitHub commit status context, or altering how `quest review`'s read-only sandboxes run.

## Plan

Today contributor security-pass attestation lives only in prose PR comments (`assets/AGENTS.md` -> `## Contributors`), which agents post in inconsistent formats and scrape with ad-hoc `jq`/GraphQL loops while `quest merge --land` (`packages/cli/src/hold.ts`) and the self-hosted merge queue (`packages/cli/src/land.ts`, `packages/cli/src/land-queue.ts`) do not verify a security pass in code. Meanwhile, `BODY_LIMIT = 20_000` (`packages/cli/src/review.ts`) repeatedly blocked legitimate contributor and dependabot PRs whose validation logs or release notes exceeded 20k characters ([moq-dev/moq#9688](https://github.com/moq-dev/moq/pull/9688), [#9598](https://github.com/moq-dev/moq/pull/9598), [#10131](https://github.com/moq-dev/moq/pull/10131), [#10088](https://github.com/moq-dev/moq/pull/10088)).

Decided 2026-12-07 (maintainer, `/quest-plan`):
- ✅ Extend the existing `quest review` commit status description for contributor PRs with `body <digest>, security clear|failed` (encoding 128 bits of SHA-256 in 22-char base64url, e.g. `Risk medium, risk file <12-hex>, body <22-b64url>, security clear: <outcome>`, max ~123 of GitHub's 140-char limit so a contributor who controls both bodies cannot birthday-collide a 48-bit digest) rather than adding a separate commit status context (rejected: a separate `quest security` commit status context, which doubles status writes/reads and adds a second check row without extra expressiveness).
- ✅ Raise `BODY_LIMIT` in `packages/cli/src/review.ts` from `20_000` to `100,000` characters (rejected: keeping `20_000`).

Implementation:
- **Status description & parser (`packages/core/src/github/review-trust.ts`, `packages/cli/src/review-record.ts`)**:
  - Extend `attestation(...)` and `ATTESTED` to carry an optional contributor segment `, body <22-b64url>, security (clear|failed)` before `: <outcome>` (22-char unpadded base64url of the first 16 bytes / 128 bits of SHA-256 of the PR body string reviewed by `quest review`).
  - Mark `security clear` only when a completed contributor review round leaves **zero open `Security pass:` findings** (case-insensitive title prefix); mark `security failed` whenever any open `Security pass:` finding remains. Never let `quest review --accept` flip an open `Security pass:` finding to `security clear` (an open `Security pass:` finding must be fixed and re-reviewed per `assets/AGENTS.md`, which also prevents unrecorded interim `--accept` statuses from manufacturing clearance). Crucially, `security clear` is independent of `outcome === "findings open"`, so a completed contributor review with only non-security code findings still attests `security clear` and allows an approved takeover to run checks.
  - Keep existing writer (non-contributor) status descriptions unchanged and continue parsing pre-change descriptions cleanly.
- **Reviewer body limit & docs (`packages/cli/src/review.ts`, `packages/cli/src/main.ts`, `README.md`)**:
  - Raise `BODY_LIMIT` from `20_000` to `100_000` and update the refusal message, `quest review` help text in `packages/cli/src/main.ts`, and `README.md` (both the body-limit note and the fixer takeover description).
  - Pass the security-pass verdict (`clear` / `failed`) and reviewed body digest into `recordRounds(...)` (`packages/cli/src/review-record.ts`) for contributor PRs (`contributor !== null`).
- **Status reporting (`packages/core/src/core/forge.ts`, `packages/core/src/github/status.ts`, `packages/cli/src/status.ts`)**:
  - For contributor PRs (`status.author?.access !== "write"`), bind contributor security-pass clearance strictly to a **`current`** writer `quest review` status on the exact head SHA (never `diff-identical` via base merges, matching `assets/AGENTS.md`'s rule that every new head invalidates the pass, while keeping `diff-identical` reuse for ordinary review), even when `outcome === "findings open"`. Compare `attested.body` against the 128-bit base64url SHA-256 of the PR's current `body`:
    - `clear` when `attested.security === "clear"` and `attested.body === bodyHash(body)`,
    - `failed` when `attested.security === "failed"` and `attested.body === bodyHash(body)`,
    - `stale-body` when a current contributor status carries `attested.body` that differs from `bodyHash(body)`,
    - `missing` when no current writer `quest review` status covers the exact head, or when the status predates this change (has no `body`/`security` segment).
  - Print `security-pass <state>` in `quest status` output for contributor PRs (and omit for write-access authors).
  - Because Kixel Quest's webhook-indexed cache can lag live PR body edits by up to a minute (both risking stale `clear` after an edit and false `stale-body` right after a review), keep indexed `quest status` for reporting only and require a **live GitHub clearance read** (via GitHub directly, hashing the live PR body) before running contributor code or landing.
- **Code-level enforcement (`packages/cli/src/hold.ts`, `packages/cli/src/land.ts`, `packages/cli/src/land-queue.ts`, `packages/cli/src/land-watch-fix.ts`)**:
  - Extract one shared live GitHub contributor-clearance helper and call it at every execution and landing boundary:
    - `land(...)` (`packages/cli/src/hold.ts`): refuse to land a contributor PR before `request.check` (and re-verify `fresh.body === snapshot.body` in `unchanged()`) unless the exact head and live PR body have `security clear`.
    - Self-hosted merge queue (`packages/cli/src/land.ts`, `packages/cli/src/land-queue.ts`): re-verify live contributor clearance both before starting a queue build and immediately before landing (closing the TOCTOU window if the PR body is edited after `quest merge --land` arms auto-merge).
    - `packages/cli/src/land-watch-fix.ts`: even after `Maintainer decision: takeover`, require the same live clearance on the exact head SHA and live PR body before running checks or the fixer (no commit-author exception, since git author/committer metadata on a contributor fork is forgeable). When the fixer publishes a repair commit on a taken-over contributor PR (which moves the head and edits the PR body's `## Review` section at `packages/cli/src/land-fixer.ts:714`), hand the PR back for a fresh `quest review` pass on the new head and body instead of re-enqueueing it directly.
- **Skills & guide cleanup (`assets/AGENTS.md`, `assets/skills/run.md`, `assets/skills/review.md`, `assets/skills/iterate.md`, `assets/skills/merge.md`)**:
  - Update `assets/AGENTS.md` (`## Contributors`) and the skills so clearance is read from `quest status` (requiring a live GitHub check before running contributor code in `/quest-iterate`) and enforced by `quest review`/`quest merge`/`quest land`, removing instructions to post separate `Security pass: clear` PR comments or scrape comment timestamps/body edits manually.
- **Tests**: cover status description formatting/parsing (including the 140-char worst-case bound with 22-char base64url body digest), `BODY_LIMIT = 100_000` (including `test/review-checkouts.test.ts`), `security clear` with `findings open` vs `security failed`, `--accept` refusing to clear an open `Security pass:` finding, `current`-only head binding (rejecting `diff-identical`), pre-upgrade statuses reporting `missing`, body-edit invalidation (`stale-body`), `quest status` output, `quest merge --land` and `quest land` queue refusals on missing/failed/stale-body clearance, and `land-watch-fix` refusing un-cleared heads/bodies and handing back after publishing a repair on a contributor PR.

## Related

- [Gate untracked feature PRs in quest-run and check quest Goal fidelity in REVIEW.md](/quest/m1/contributor-pr-triage-and-quest-fidelity.md) - pairs with this quest to tighten contributor PR triage and review alignment
