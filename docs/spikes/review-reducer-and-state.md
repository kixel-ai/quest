# Stateless `RoundRecord[]` reducer and structured PR state for `quest review`

**Verdict: Conditional GO (targeted, 3 sequenced slices) — do not attempt a whole-subsystem rewrite.**

`packages/cli/src/review/` (9,605 LOC) and `packages/github/src/review-trust.ts` (752 LOC) total **10,357 LOC**, of which ~73% is irreducible harness integration, sandboxing, prompting, verdict validation, and forge trust verification. Collapsing the mutable state core into an append-only `RoundRecord[]` pure reducer, retiring cross-host ClickHouse hydration + legacy `ATTESTED` regex branches (Option B, subject to a maintainer policy decision on cross-host open findings), and running every review in an isolated remote-free local clone yields a **net ~605 LOC production reduction** (~22% of the 2,800-LOC state/engine/confinement core) plus **-257 LOC** of hydration tests. The primary win is eliminating 12 interrelated mutable state fields and read-time ClickHouse coupling, not collapsing the subsystem to ~1k LOC.

---

## Where the 10,357 LOC actually live

| Subsystem | Files | LOC | Reducible by this design? |
| --- | --- | ---: | --- |
| Harnesses, sandboxes, process/stream parsing, rate limits | `harnesses/*`, `claude-sandbox.ts`, `codex-route.ts`, `runner.ts`, `process.ts`, `limit.ts`, `harness.ts`, `errors.ts`, `sandbox-env.ts` | 2,734 | Only `embeddedGitCredential` (-50 LOC, conditional) |
| Prompts, verdict schema, reporting, sizing, lineup, routing, queue, audit, triage, git history | `prompt.ts`, `verdict.ts`, `report.ts`, `instructions.ts`, `size.ts`, `models.ts`, `models-config.ts`, `lineup.ts`, `routing.ts`, `queue.ts`, `audit.ts`, `triage.ts`, `base.ts`, `history.ts`, `host.ts`, `covered.ts`, `diagnostic.ts`, `roles.ts`, `values.ts`, `round.ts` | 3,294 | No (domain policy & CLI UX) |
| GitHub PR selection, attestation publishing, land-gate trust | `record.ts` (777), `review-trust.ts` (752) | 1,529 | Only legacy `ATTESTED` branches & `localReview` (~-45 LOC) |
| **Mutable review state, outcomes, hydration, seating, engine glue, worktree** | `review.ts` (783), `seats.ts` (656), `state.ts` (447), `types.ts` (419), `outcomes.ts` (194), `hydrate.ts` (162), `stall.ts` (73), `worktree.ts` (66) | 2,800 | **Yes: ~-510 LOC net** (after adding the reducer & record schema) |
| **Total** | | **10,357** | **~-605 LOC net production** |

---

## 1. Pure `reduceRounds(RoundRecord[]) -> ReducedState` prototype

### Event model & atomic commit semantics

Instead of persisting 12 interrelated mutable fields (`sessions`, `tallies`, `history`, `floor`, `pending`, `turns`, `runSeat`, `decisions`, `askFirst`, `acceptedAt`, `continuedFrom`, plus per-session `rounds`, `last`, `unneeded`, `posted`, `held`), each target stores an append-only array of 5 discriminated records:

1. `round`: one finished reviewer round (`at`, `started`, `reviewer`, `seat?`, `model`, `effort`, `session`, `round`, `head`, `mergeBase`, `baseRef`, `level`, `size`, `sizeFrom`, `score`, `rationale`, `recommendation`, `alone?`, `findings`, `notes`, `earlier`, `decisions?`, `askFirst?`, `securityPass?`, `unneeded?`, `given`, `pull?`, `continuesTrack`, plus `settledCopies?` while telemetry tracks per-finding outcomes).
2. `reset`: `--new` marker (`at`, plus `droppedTurns?` if cross-host hydration is kept). Clears active seats, decrements their open findings from derived tallies, emits `superseded` outcomes for their posted copies, and preserves `floor`, `history`, `decisions`, `askFirst`, `acceptedAt`, and `pending`.
3. `accept`: `quest review accept` marker (`at`, `head`, `mergeBase`, `level`, `reason`, `acceptedBy`, `moved?`, `pull?`). Updates `acceptedAt`, adds non-security open findings to `history` as `accepted`, raises `floor.level` monotonically, keeps `floor.head = moved?.head ?? head`, and emits `deferred` outcomes.
4. `stamp`: lightweight marker (`at`, `reviewer`, `seat?`, `level`, `alone?`, `head`, `pull?`) when an unchanged clean round repeats at a higher `level` (after resize) or changes `alone`, avoiding in-place mutation of an earlier `round` record.
5. `posted`: telemetry receipt (`at`, `pull`, `sessions[]`). Clears `pending` and marks listed sessions' latest rounds as stored on `pull` (clearing `held`).

**Atomic append rule (matches existing `savePending`):** `reset` and every seat's `round` records for a run are appended as **one atomic write** only after all required seats finish (with unfinished seats held in `.seats.json` checkpoints). An interrupted `--new` or two-seat run (usage limit, Ctrl-C, or seat crash) leaves the prior log untouched so open findings are never lost before a replacement round completes. `accept` is appended only after GitHub attests it (`markCommitted`), matching today's contract.

### Scenario parity verification

A throwaway TypeScript prototype (`reduceRounds` + `reducedStall`, ~250 LOC without schema) was verified with `bun test` (8 tests, 37 assertions) against scenarios from `review-rounds.test.ts`, `review-accept.test.ts`, `review-second.test.ts`, `review-contributors.test.ts`, and `review-hydrate.test.ts`:

| Scenario | Parity | Key design requirement surfaced |
| --- | --- | --- |
| Two-seat M–XL + Neon fallback | Pass | Tally map keyed by `seatKey({ reviewer, seat })` keeps pick, second, and backup seats distinct. |
| Round 2+ second-seat skip (`sparable` / `relieved`) | Pass | Applying a round with `unneeded` or cross-seat `settledCopies` clears the relieved seat's open findings during reduction, preventing double-counting in `opens` and `tallies`. |
| Cross-seat carry & fix credit | Pass | `findings[].raised` credits `fixed`/`refuted`/open counts to the original raiser; unposted Round 2 retains Round 1's posted `Copy` via `held`. |
| `--new` reset | Pass | Drops active seats and their open tally counts while preserving `floor`, `history`, `decisions`, `askFirst`, `acceptedAt`, and `pending`. |
| `--harness` lone run (`alone: true`) | Pass | Keeps other seats untouched; `alone` on the latest round lets `accept` keep refusing lone-seat acceptance when `required > 1`. |
| Contributor `Security pass:` sole-settler | Pass | Refuted and accepted `Security pass:` findings are filtered out of `history` inside the reducer so no later reviewer is told to skip them. |
| Acceptance, moved acceptance, orchestrator acceptance | Pass | `accept` preserves `seats`/`tallies` and `floor.head = moved?.head ?? head`; orchestrator policy guards remain pure pre-checks before emitting `accept`. |
| Stall detection (`sessionStall`) | Pass | Derived directly over `ReducedState.seats[].rounds[].at` and `acceptedAt` without storing per-open timestamps. `attemptStall` stays in `stall.ts` for `quest next`. |
| Repeated round resize (`stamp`) | Pass | Updates latest round `level` and `floor.level` without duplicating `decisions` or findings. |
| Cross-host `hydrate` compatibility | **Partial** | The 5-record model alone does **not** persist `elsewhere.settled` (findings settled on another host, which `recounted` removes from local tallies) or `recordedTurns(progress)` dropped by `--new`. Either land **Slice 2 (retire `hydrate.ts`) before or together with Slice 1**, or add `droppedTurns` to `reset` plus a 6th `externalSettled` record if keeping `hydrate.ts`. |

### Inherent complexity that stays

- **Concurrency & target continuity (`state.ts`):** `openStore` file locking, `checkpoints` (`.seats.json`), and `continued`/`holds`/`landedFor` (branch-to-PR handoff across squash merges) are I/O and git-ancestry concerns (~180 LOC).
- **Telemetry outbox (`outcomes.ts`):** While Kixel Quest records per-finding `FindingOutcome` rows keyed by `(repository, number, harness, session, round, finding)`, `posted` events and `settledCopies` remain necessary so failed uploads retry accurately.
- **Remote stall detection (`stall.ts`):** `attemptStall` (~40 LOC) is used by `packages/cli/src/pr/next/gather.ts` and must remain even if `sessionStall` simplifies.

### Quantified LOC delta (Slice 1)

| File | Current LOC | Projected LOC | Delta |
| --- | ---: | ---: | ---: |
| `packages/cli/src/review/state.ts` (locking, checkpoints, continuity, log I/O) | 447 | ~180 | -267 |
| `packages/cli/src/review/reducer.ts` (new: `reduceRounds` ~250 + record schema ~60) | 0 | ~310 | +310 |
| `packages/cli/src/review/outcomes.ts` | 194 | ~75 | -119 |
| `packages/cli/src/review/review.ts` | 783 | ~620 | -163 |
| `packages/cli/src/review/stall.ts` (`sessionStall` simplified; `attemptStall` kept) | 73 | ~63 | -10 |
| `packages/cli/src/review/types.ts` | 419 | ~360 | -59 |
| **Slice 1 net subtotal** | **1,916** | **~1,608** | **~-308** |

---

## 2. PAT-compatible attestation & structured PR state (Option A vs Option B)

### Hard constraints & security invariants

External `/quest-run` users authenticate via `gh` CLI PAT/OAuth tokens, not a GitHub App. GitHub Check Runs (`POST /check-runs`) require a GitHub App installation token and are unavailable to external users. Meanwhile, `quest-land`, `quest pr land --auto`, `quest pr status`, and `quest next` rely on `packages/github/src/review-trust.ts` enforcing six load-bearing invariants on the `quest review` commit status:

1. **Writer verification (`writerFault`):** `creator.__typename === "User"` with live collaborator write permission (rejects bots/Apps and non-writers). Both Option A and Option B share this boundary: external users with write access to their own repository can attest via PAT/OAuth, whereas fork contributors without push access still get `status skipped: you cannot push` and require a maintainer's round.
2. **Merge-base binding (`bindingFault`):** `targetUrl` must end with `/compare/${merge_base}...${sha}` against live GitHub compare, preventing PR retargeting or base resets under a reviewed commit.
3. **Contributor security pass + body digest (`securityPass`, `contributorClearance`):** Only a status on `head` itself (`state === "current"`, never `diff-identical`) matching the 22-char base64url SHA-256/128 digest of the live PR body with `security clear` clears a contributor PR.
4. **Authenticated `decisions` & `askFirst` gates (`reviewAttestation`):** Read directly from the writer-verified status description (max length for writer PRs is ~100 chars, within GitHub's 140-char limit; contributor PRs omit `asks` because they always require a human pick).
5. **Local-only diff replay ([2026-12-27-revert-cross-host-replay.md](/docs/decisions/2026-12-27-revert-cross-host-replay.md)):** Neither ClickHouse nor a PR artifact may authorize a passing commit status without locally saved rounds.
6. **Proven regeneration carry-forward (`unreviewedProtected`, `regeneratedCoverage`):** `quest-land` carries a writer-verified pass across `check-fix` and `[land.generated]` parent chains without minting a forged status.

### Comparison: Option A vs Option B

| Dimension | Option A: Commit status + canonical PR artifact (hidden JSON comment or `refs/quest/reviews/<pr>`) | **Option B (Recommended, with policy mitigation): Local `RoundRecord[]` + cleaned commit status, retiring `hydrate.ts`** |
| --- | --- | --- |
| PAT/OAuth external writers | Commit status works for writers; `refs/quest/reviews/<pr>` triggers `push` webhooks and breaks shallow/mirror clones; hidden JSON comments pollute PR timelines and email notifications. | Works identically for external PAT/OAuth writers and internal hosts with zero extra GitHub API writes. (Fork contributors without push access remain unattested under both options.) |
| Security & trust surface | Comments are mutable by PR authors and spoofable by non-writers (requiring live `writerComments` verification on every read). Neither artifact can authorize pass replay anyway. | Zero new storage trust surface, **but** retiring `hydrate.ts` introduces a cross-host open-finding supersession gap unless mitigated (see below). |
| `quest-land` compatibility | Unchanged (still reads commit status). | Unchanged; removes 7 dead legacy `ATTESTED` patterns (`Risk low\|medium\|high`, `class`, `risk file`, `passed with no local reviewer`, `carried from`, `unrecorded`, `locked`) plus dependent `Outcome` variant, `localReview` in `packages/github/src/status.ts:280`, and legacy test fixtures in `status-review.test.ts` / `hold-protected.test.ts`. |
| Commit status versioning | Unchanged unversioned regex. | **Drop version prefix (reject `v1`):** `AGENTS.md` establishes pre-production direct format changes without shims. A `v1` prefix (`Review v1: ...`, +3 chars, fits in ≤118/140 chars) buys nothing without concurrent multi-version readers; keeping the clean unversioned `Review[, body ..., security ...]: <outcome>[, decisions][, asks ...]` format avoids extra parser branches. |
| Complexity delta | **Net increase** (+200–350 LOC for comment/ref read-write, verification, and conflict handling). | **Net deletion** (~-247 LOC production + -257 LOC `review-hydrate.test.ts`). |

### Policy trade-offs requiring maintainer decision before Slice 2

Retiring `hydrate.ts` and read-time `PullProgress` is **not** a zero-policy-change refactor. Two current behaviors change and require explicit maintainer sign-off (and corresponding updates to `docs/review/rounds.md`):

1. **Cross-host open findings & `Security pass:` supersession (Security):** Today `merged()` forces Host B to settle Host A's open findings and never lets a recorded outcome close a contributor's `Security pass:` finding. Without `hydrate.ts`, Host B (with no local state) could run a fresh Round 1 on the same head, miss Host A's high or `Security pass:` finding, and post `passed` / `security clear` — which `countedReview` takes as the newest writer status on the diff.
   - **Recommended mitigation (PAT-compatible, zero ClickHouse):** Before starting a review run on a PR, inspect the newest writer-verified `quest review` commit status across **all commits of the PR** (`reviewStatuses` already returns them newest first). Whenever that newest writer-verified status is a `FAILURE` (`findings open` or `security failed`) that this clone's own local log did not produce (matched by recorded status ID or `(head, statusNode)`), **refuse the run** — whether or not this clone has older local state, and even after a new head has been pushed — unless the caller explicitly passes `--new`. This closes both the pushed-new-head supersession case and the stale-local-state case using only GitHub's commit status (while noting that unlike `hydrate.ts`, Host B still cannot auto-import Host A's finding text and must either review on Host A or explicitly opt into `--new`).
2. **Cross-host level floor (`postedLevel` in `size.ts:141`):** Today `postedLevel(progress)` prevents a fresh clone on Host B from reviewing a PR at a lower level than Host A used — covering three cases: (a) an ad-hoc `--size` override not recorded in `## Models`, (b) a PR whose `## Models` `Size:` was lowered after Round 1, and (c) a PR where an earlier head planned a larger quest that a later head removed. Dropping read-time `PullProgress` drops that cross-host floor (and requires updating the promise in `docs/review/rounds.md`). If preserving the floor matters without ClickHouse, the commit status description has ~25–40 chars of headroom to carry the level (e.g. `Review (L): ...`).

---

## 3. Isolated snapshot confinement & retiring `embeddedGitCredential`

### Current gap

`detachedReview` (`packages/cli/src/review/worktree.ts`) creates a `git worktree add --detach` linked to the caller's clone, so `<parent-common>/config`, `<parent-common>/FETCH_HEAD`, and `<parent-common>/worktrees/*/config.worktree` remain inside the reviewer's readable Git common dir. Furthermore, `detachedReview` is called from **three** places — `review.ts:207` (`quest review <pr>`), `triage.ts:154` (`quest triage`), and `audit.ts:81` (`quest review range`) — while ordinary local-branch `quest review` (`review.ts:208`) runs directly inside `checkout`. That is why `embeddedGitCredential` (`claude-sandbox.ts:216-259`, called from `seats.ts:148` and `triage.ts:150`) currently scans the shared `.git/` before every run.

### Prototype measurement on Linux

We created a remote-free local snapshot in `.tmp/spike-confinement/snap` using `git init`, writing only `<parent-common>/objects` into `.git/objects/info/alternates`, `git update-ref --no-deref HEAD <head>`, and `git --attr-source=<emptyTree> reset --hard <head>`:

- **Creation latency:** **76 ms** on `kixel-ai/quest` (zero object copies; borrows content-addressed blobs/trees/commits from `<parent-common>/objects`).
- **Inspected settings (`confinementPaths` & `claudeSandbox`):**
  - `paths.common` resolves to `snap/.git` (not `<parent-common>`).
  - `snap/.git/config` contains zero remotes, zero `http.*.extraHeader`, zero `credential.helper`, and zero `core.sshCommand`.
  - `paths.alternates` contains only `<parent-common>/objects`.
- **Live Linux `codex sandbox` verification (Bubblewrap `:minimal`, `codex-cli 0.177.4`):**
  - Ran a probe script matching `codexSandbox` (`packages/cli/src/review/harnesses/codex.ts:346-352`) that exits with sentinel code `42` only if `git diff --stat <parent>..<head>` succeeds and reading `<parent-common>/config` and `<parent-common>/quest` both fail.
  - Result: **exit 42** (all three checks passed; empty stderr).

### Cross-platform & harness matrix

| Harness | Linux | macOS | Windows |
| --- | --- | --- | --- |
| **Claude Code** (native sandbox per [2026-12-25-claude-reviewer-sandbox.md](/docs/decisions/2026-12-25-claude-reviewer-sandbox.md)) | **Not tested live** (`bwrap` absent on PATH here); inferred from `claudeSandbox` settings. **Gap found:** `claudeSandbox` is deny-list based (`confinementDeniedRead`), so a parent clone **outside `$HOME`** (e.g. `/srv/work/repo/.git/config`) would NOT be denied unless explicitly added to `denyRead` (see Condition 2). | **Not tested live** (inferred from Seatbelt `denyRead` / `allowRead` settings; same outside-`$HOME` deny-list requirement applies). | **No native sandbox** (`confinable("win32") === false`). Contributor PRs are already refused; writer PRs run under `dontAsk` without filesystem confinement. |
| **Codex** (`codex sandbox` `:minimal`) | **Tested live** (exit 42: `git diff` works; `<parent-common>/config` and `<parent-common>/quest` denied). | **Not tested live** (inferred from `:minimal` + `allowRead` Seatbelt profile). | **Not tested live** (inferred from MXC sandbox `profile(paths, env)`). |
| **Antigravity (`agy`)** (`read_file`-only) | **Not tested live** (inferred from `agySettings`: allows only `snap` and `readable`, denies `home` and parent `.git`). | **Not tested live** (inferred from `agySettings`). | Refused (`!confinable()`). |

### Mandatory conditions for retiring `embeddedGitCredential`

Deleting `embeddedGitCredential` is safe **only** if all six conditions hold:

1. **Wrap every review caller in `isolatedSnapshot`:** Replace `detachedReview` in `review.ts` (both local-branch and `selected` PR runs), `triage.ts`, and `audit.ts` (`quest review range`).
2. **Explicitly deny the caller's real `checkout` and `<parent-common>` in `confinementDeniedRead`:** Because Claude's sandbox is deny-list based, a clone outside `$HOME` (e.g. `/srv/work/repo`) and its `<parent-common>/quest` directory would otherwise remain readable once `paths.common` points to `snap/.git`. Pass the caller's real `checkout` and `<parent-common>` as explicit `denyRead` entries, reopening only `<parent-common>/objects` in `allowRead`.
3. **Keep the caller's `GitContext` for forge lookups:** `openPull`, `parseBase`, `## Models`, and `author` read remotes from `context`. Only the reviewer processes (`cwd` / sandbox `root`) use `snap`; forge lookups and `deps.queue` (`cwd: checkout`) stay on the caller's checkout.
4. **Preserve object format, shallow boundaries, and attributes:** Pass `--object-format=<fmt>` from `git rev-parse --show-object-format` to `git init`, copy `<parent-common>/shallow` into `snap/.git/shallow` when present so `git merge-base` does not walk past a shallow boundary, and keep `--attr-source=<emptyTree>` on `reset --hard`.
5. **Preserve `LOGIN_PATHS`:** `LOGIN_PATHS` (`KUBECONFIG`, `AWS_SHARED_CREDENTIALS_FILE`, `GH_CONFIG_DIR`, etc.) protects out-of-home credentials and stays intact.
6. **Live sandbox verification before deleting the scan:** Pass `just review-sandbox` for Claude, Codex, and Antigravity on Linux and macOS (and Codex MXC on Windows), including a test case with a parent clone outside `$HOME` containing an `http.extraHeader` credential.

**Slice 3 LOC delta:** `-15` (`worktree.ts`) + `-50` (`embeddedGitCredential` in `claude-sandbox.ts`, `seats.ts`, `triage.ts`) + `+15` (explicit parent `denyRead` + shallow copy) = **~-50 LOC**.

---

## 4. Go / No-Go & sequenced slice plan

**Decision: Conditional GO — adopt in 3 slices (~-605 LOC net production, -257 LOC hydration tests).** Sequence Slice 2 **before or together with** Slice 1 so the reducer does not need throwaway hydration records, and gate Slice 3's deletion of `embeddedGitCredential` on live cross-platform `just review-sandbox` runs.

| Slice | Scope | Est. Size | Net LOC Delta | Prerequisites / Decisions |
| --- | --- | :---: | ---: | --- |
| **1 (or 2a). Option B state & status cleanup** | Retire `hydrate.ts` (`merged`, `recounted`, `requireAnswers`, `.shown`, `turns`, read-time `PullProgress` in `review.ts`) + `review-hydrate.test.ts`; add a PR-wide commit-status guard over `reviewStatuses` refusing any run (with or without local state, on the same or a newer head) when the newest writer-verified `quest review` status across the PR's commits is a `FAILURE` not produced by this clone's log unless `--new` is passed; update `docs/review/rounds.md`; prune the 7 dead legacy `ATTESTED` patterns in `review-trust.ts` plus `passed with no local reviewer` in `Outcome`, `packages/github/src/status.ts:280` (`localReview`), and legacy tests (`status-review.test.ts`, `hold-protected.test.ts`). | `S` | ~-247 prod, -257 test | **Maintainer decision** on cross-host `findings open` guard and dropping cross-host `postedLevel` (or encoding level in status). |
| **2 (or 2b). Pure `reduceRounds` core** | Replace mutable `State`/`Session` with append-only `RoundRecord[]` (`round`, `reset`, `accept`, `stamp`, `posted`) committed atomically at run end, plus pure `reduceRounds()` in `reducer.ts`, `state.ts`, `outcomes.ts`, `stall.ts`, `review.ts`, `types.ts`. | `M` | ~-308 prod | Cleaner once `hydrate.ts` is retired (avoids persisting `droppedTurns` / `externalSettled`). |
| **3. Isolated snapshot confinement** | Replace `detachedReview` with `isolatedSnapshot` across `review.ts` (local + selected), `triage.ts`, and `audit.ts`, keeping caller `GitContext` for forge lookups, copying `.git/shallow`, and adding parent `checkout`/`common` to `confinementDeniedRead`; delete `embeddedGitCredential`. | `S` | ~-50 prod | **Live `just review-sandbox`** on Linux + macOS (Claude, Codex, `agy`) and Windows (Codex MXC), including an outside-`$HOME` credential probe. |
