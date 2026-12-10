# [M] Standalone fast external security pre-check (quest security-check)

## Goal

Decouple external contributor security clearance from full 2-seat Opus+Sol `quest review` by adding a standalone, fast, read-only `quest security-check` command (reading only complete diff content, escaped PR body, and commit messages with zero code execution): `claude-haiku-5-5` alone clears only docs/plan-only diffs and automatically escalates all code, config, build, workflow, script, lockfile, hook, test, or agent-instruction diffs (as well as incomplete/oversized diffs or any Haiku risk flag) to a stronger read-only model or human review, posting a `(head_sha, bodyDigest)` clearance commit status accepted by `contributorClearance()` under fail-closed precedence (any current attested `failed` from either `quest security` or `quest review` blocks execution).

Non-goals: replacing 2-seat Opus+Sol `quest review` for code quality/correctness before merge, running any code from an untrusted contributor PR checkout, granting cache-write credentials to cleared external contributor runs (those remain read-only per [Share task results across hosts through Kixel Quest](/quest/m0/ci/task-cache-remote.md)), or letting an automated check clear an escalated high-risk finding without fixing and re-checking.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` CI velocity overhaul, Q3, refined after Round 1 review):

- ✅ **Decoupled fast read-only pre-check with docs/plan-only Haiku scope:** run a read-only `claude-haiku-5-5` pass over complete diff text, escaped PR body, and commit messages with zero code execution. Haiku alone may clear only docs/plan-only diffs; any diff touching code, config, build, workflow, script, lockfile, hook, test, or agent-instruction surfaces, any binary/missing-patch or oversized diff, or any Haiku risk flag automatically escalates to a stronger read-only model or human review.
- ✅ **Independent `(head_sha, bodyDigest)` clearance with fail-closed precedence:** post a dedicated writer/App-attested commit status (`quest security`) accepted by `contributorClearance()` independently of 2-seat Opus+Sol `quest review`, but never allow a `clear` from one context to override a current attested `failed` from the other: any current attested `failed` from either `quest security` or `quest review` blocks execution.
- ✅ **Complete textual diff evidence required:** never clear a head when any changed file lacks complete textual diff content (either compute the diff in a bare/local repository with zero checkout via hardened `git diff --attr-source=<empty-tree> --text`, or refuse/escalate whenever GitHub's compare API omits any file's `patch`).

Implementation design:

1. **Dedicated security status contract and shared fail-closed verdict resolver (`packages/core/src/github/review-trust.ts`):**
   - Add a dedicated commit status context (`SECURITY_CONTEXT = "quest security"`) posted on the exact `head_sha`, bound to the diff target (`reviewTarget(repo, mergeBase, headSha)`) and carrying `body <bodyDigest>, security clear|failed` (reusing `bodyDigest()` and writer/App creator verification from `review-trust.ts`).
   - Implement one shared verdict resolver used by both `contributorClearance()` (`packages/core/src/github/review-trust.ts:646`) and `quest status` (`packages/cli/src/status.ts`): inspect current writer/App-attested statuses for both `quest security` and `quest review` matching `(mergeBase...headSha, live bodyDigest)`.
     - **Fail-closed precedence:** if EITHER context carries a current attested `failed` verdict for that `(head_sha, bodyDigest)`, return `failed` and block execution (neither context may OR-override a failure recorded by the other).
     - Otherwise, accept a current attested `clear` from either `quest security` or `quest review`.
     - Any push to a new `head_sha` or edit to the PR body immediately invalidates clearance (`missing` / `stale-body`).
   - Update `quest status` (`packages/cli/src/status.ts`) and `quest land` (`packages/cli/src/land-queue.ts`, `packages/cli/src/land-watch-fix.ts`, `packages/cli/src/hold.ts`) to use the same shared verdict resolver everywhere `security-pass` is reported or enforced.
2. **Standalone `quest security-check` command (`packages/cli/src/security-check.ts`, `packages/cli/src/main.ts`, `packages/cli/src/models.ts`):**
   - Add `quest security-check <pr>` (runnable locally by a maintainer or from an automated host watcher with a writer/App token).
   - Fetch the PR metadata, live body, and commit messages over the GitHub API without checking out or executing any file, build, test, hook, or package manager from the PR.
   - **Complete textual diff evidence:** require complete reviewable textual content for every changed file before clearing. Either fetch the PR's git objects into a bare/local repository with zero working-tree checkout and generate the diff using hardened `git diff --attr-source=<empty-tree> --text <mergeBase> <headSha>` (matching `packages/cli/src/review.ts:1836-1845` so a PR's `.gitattributes` cannot hide hunks), or, when reading `compare/<mergeBase>...<headSha>` over the GitHub API, require every changed file entry to carry a complete textual `patch` (refusing to clear and escalating/failing closed if any file is binary, omits `patch`, or hits GitHub's 300-file/truncation cap).
   - Reuse the untrusted-data framing from `contributorBody()` / `contributorPrompt()` (`packages/cli/src/review.ts:2888-2912`): enforce `BODY_LIMIT`, JSON-escape `<` in `<pull-request-body>`, and instruct the model to treat diff, commit messages, and PR body strictly as hostile data.
   - **Strict docs/plan-only classifier for Haiku clearance:** classify a diff as docs/plan-only ONLY when every changed/renamed file matches an explicit allowlist of non-executable documentation or quest-plan paths (for example `quest/**/*.md`, `docs/**/*.md`, `README.md`, `CHANGELOG.md`, `LICENSE*`) and is NOT an agent-instruction or skill surface (`AGENTS.md`, `CLAUDE.md`, `.agents/`, `.claude/`). Every other path (all source code, test files, `quest.toml`, `package.json`, `bunfig.toml`, `scripts/`, `.github/`, `nix/`, `flake.*`, `build.rs`, `justfile`, lockfiles, git hooks, binaries, or unknown file types) is classified as executable/non-doc and must escalate. Also escalate any diff exceeding Haiku's safe input budget (well under 100k tokens).
   - **Two-tier model flow (`packages/cli/src/models.ts`):**
     - Fast pass: run `claude-haiku-5-5` (read-only, structured JSON verdict: `clear` vs `risk` with concrete findings). Haiku alone may post `security clear` ONLY when the diff has complete textual content, is within budget, matches the strict docs/plan-only allowlist, and Haiku returns `clear` with zero findings.
     - Escalation: if the diff touches any code, config, build, workflow, script, lockfile, hook, test, or agent-instruction path, has missing/binary patches, exceeds budget, or Haiku flags risk, escalate to a stronger read-only model (e.g. `ADVICE` / `claude-opus-5-5` or `gpt-6.2-sol`) or mark `escalated` for human maintainer review (never posting `clear` from Haiku alone). Post `security clear` only when the escalated stronger read-only pass (with complete textual diff evidence) finds zero security issues; if risk remains or diff evidence is incomplete, post `security failed` (or leave un-cleared for human review) so `contributorClearance()` refuses execution and prompts a maintainer.
3. **Retire blanket `--refuse-forks` where cleared (`packages/cli/src/land-queue.ts`, `README.md`):**
   - Document how repositories running trusted queues can rely on `quest security-check` clearance for read-only candidate execution (with `--no-local-cache` and no cache-write tokens, per [Share task results across hosts through Kixel Quest](/quest/m0/ci/task-cache-remote.md)) instead of blanket `--refuse-forks` once enabled, while keeping `--refuse-forks` available for private repositories that explicitly disallow fork builds.
4. **Verification:**
   - Add unit tests in `test/security-check.test.ts` and `test/review-forks.test.ts` covering:
     - Fail-closed precedence in both directions: `quest review` `failed` + `quest security` `clear` returns `failed`, and `quest security` `failed` + `quest review` `clear` returns `failed`;
     - Missing `patch`, binary file, or truncated compare response refusing to clear and escalating/failing closed (and bare-repo `--attr-source=<empty-tree> --text` showing every hunk without checkout);
     - Clean Haiku pass on a complete docs/plan-only diff posting `(head_sha, bodyDigest)` `quest security` `clear` status with zero code execution;
     - Any code, test (`packages/cli/test/*.test.ts`), config (`quest.toml`, `package.json`, `bunfig.toml`), `scripts/`, `.github/`, `nix/`, `flake.*`, `build.rs`, `justfile`, lockfile, hook, or agent-instruction (`AGENTS.md`, `CLAUDE.md`, `.agents/`, `.claude/`) diff escalating even when Haiku says clean;
     - Haiku risk flag or oversized diff triggering escalation and posting `failed` when risk is confirmed;
     - `contributorClearance()` accepting `quest security` `clear` independently of `quest review` when neither failed, rejecting non-writer statuses, rejecting mismatched `mergeBase...headSha` target URLs, and flipping to `stale-body` on any PR body edit;
     - `quest status` using the shared verdict resolver to display `security-pass clear|failed|stale-body|missing`.
   - Update `README.md` with `quest security-check` usage.

## Related

- [Share task results across hosts through Kixel Quest](/quest/m0/ci/task-cache-remote.md) - cleared external PRs run read-only on queues with no cache-write credentials
