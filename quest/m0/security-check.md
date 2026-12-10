# [M] Standalone fast Haiku external security pre-check (quest security-check)

## Goal

Decouple external contributor security clearance from full 2-seat Opus+Sol `quest review` by adding a standalone, fast, read-only `quest security-check` command powered by `claude-haiku-5-5` (reading only the diff, escaped PR body, and commit messages with zero code execution) that automatically escalates to a stronger model or human review only when Haiku flags risk or the diff touches execution surfaces, posting a `(head_sha, bodyDigest)` clearance commit status accepted by `contributorClearance()` independently of `quest review`.

Non-goals: replacing 2-seat Opus+Sol `quest review` for code quality/correctness before merge, running any code from an untrusted contributor PR checkout, or letting an automated check clear an escalated high-risk finding without fixing and re-checking.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` CI velocity overhaul, Q3):

- ✅ **Decoupled fast Haiku pre-check with execution-surface escalation:** run a read-only `claude-haiku-5-5` pass over diff + escaped PR body + commit messages with zero execution, auto-escalating to a stronger model/human only when Haiku flags risk or the diff touches execution surfaces (`.github/`, `nix/`, `flake.*`, `build.rs`, `justfile`, lockfiles, hooks).
- ✅ **Independent `(head_sha, bodyDigest)` clearance status:** post a dedicated writer/App-attested commit status accepted by `contributorClearance()` independently of 2-seat Opus+Sol `quest review`, unlocking unified trusted caches and merge queues for cleared external PRs without blocking them on full 2-seat review or blanket `--refuse-forks`.

Implementation design:

1. **Dedicated security status contract (`packages/core/src/github/review-trust.ts`):**
   - Add a dedicated commit status context (`SECURITY_CONTEXT = "quest security"`) posted on the exact `head_sha`, bound to the diff target (`reviewTarget(repo, mergeBase, headSha)`) and carrying `body <bodyDigest>, security clear|failed` (reusing `bodyDigest()` and writer/App creator verification from `review-trust.ts`).
   - Update `contributorClearance()` (`packages/core/src/github/review-trust.ts:646`) to accept either a valid writer-attested `quest security` status on `head_sha` matching the live PR `bodyDigest` OR an existing `quest review` embedded security pass on `head_sha` (keeping backwards compatibility with reviewed heads). Any push to a new `head_sha` or edit to the PR body immediately invalidates clearance (`missing` / `stale-body`).
   - Update `quest status` (`packages/cli/src/status.ts`) and `quest land` (`packages/cli/src/land-queue.ts`, `packages/cli/src/land-watch-fix.ts`, `packages/cli/src/hold.ts`) so standalone clearance is reflected everywhere `security-pass` is reported or enforced.
2. **Standalone `quest security-check` command (`packages/cli/src/security-check.ts`, `packages/cli/src/main.ts`, `packages/cli/src/models.ts`):**
   - Add `quest security-check <pr>` (runnable locally by a maintainer or from an automated host watcher with a writer/App token).
   - Fetch the PR metadata, live body, commit messages, and diff (`compare/<mergeBase>...<headSha>`) strictly over the GitHub API without checking out or executing any file, build, test, hook, or package manager from the PR.
   - Reuse the untrusted-data framing from `contributorBody()` / `contributorPrompt()` (`packages/cli/src/review.ts:2888-2912`): enforce `BODY_LIMIT`, JSON-escape `<` in `<pull-request-body>`, and instruct the model to treat diff, commit messages, and PR body strictly as hostile data.
   - **Deterministic execution-surface detector:** inspect every changed/renamed path in the diff against the execution-surface escalation list: `.github/`, `nix/`, `flake.nix`, `flake.lock`, `build.rs`, `justfile`, lockfiles (`Cargo.lock`, `bun.lock`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `uv.lock`, `mise.lock`), git hooks (`.githooks/`, `.husky/`), and agent instruction/skill surfaces (`AGENTS.md`, `CLAUDE.md`, `.agents/`, `.claude/`). Also treat diffs exceeding Haiku's safe input budget (well under 100k tokens) or GitHub's 300-file compare cap as escalated rather than silently truncating.
   - **Two-tier model flow (`packages/cli/src/models.ts`):**
     - Fast pass: run `claude-haiku-5-5` (read-only, structured JSON verdict: `clear` vs `risk` with concrete findings).
     - Escalation: if Haiku flags any risk, or if the deterministic detector matched any execution surface or size cap, escalate to a stronger read-only model (e.g. `ADVICE` / `claude-opus-5-5` or `gpt-6.2-sol`) or mark `escalated` for maintainer review. Post `security clear` only when the active pass (Haiku for non-execution-surface diffs, or the escalated stronger pass when execution surfaces are touched and benign) finds zero security issues; if risk remains, post `security failed` with findings so `contributorClearance()` refuses execution and prompts a maintainer.
3. **Retire blanket `--refuse-forks` where cleared (`packages/cli/src/land-queue.ts`, `README.md`):**
   - Document how repositories running trusted queues can rely on `quest security-check` clearance instead of blanket `--refuse-forks` once enabled, while keeping `--refuse-forks` available for private repositories that explicitly disallow fork builds.
4. **Verification:**
   - Add unit tests in `test/security-check.test.ts` and `test/review-forks.test.ts` covering:
     - Clean Haiku pass on a non-execution-surface diff posting `(head_sha, bodyDigest)` `quest security` `clear` status with zero code execution;
     - Every execution-surface pattern (`.github/`, `nix/`, `flake.*`, `build.rs`, `justfile`, lockfiles, hooks) triggering automatic escalation even when Haiku says clean;
     - Haiku risk flag or oversized diff triggering escalation and posting `failed` when risk is confirmed;
     - `contributorClearance()` accepting `quest security` `clear` independently of `quest review`, rejecting non-writer statuses, rejecting mismatched `mergeBase...headSha` target URLs, and flipping to `stale-body` on any PR body edit;
     - `quest status` displaying `security-pass clear|failed|stale-body|missing` from the standalone status.
   - Update `README.md` with `quest security-check` usage.

## Related

- [Share task results across hosts through Kixel Quest](/quest/m0/ci/task-cache-remote.md) - cleared external PRs can share trusted queues and caches without a heavy outer candidate sandbox
