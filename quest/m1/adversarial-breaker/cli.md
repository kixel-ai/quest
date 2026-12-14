# [M] Ship quest break CLI and quest-review pilot integration

## Goal

Ship the standalone `quest break` command and integrate `quest break --auto` into `/quest-review` for the deterministic 25% pilot on write-access `L`-`XL` PRs (taken-over contributor PRs stay excluded until kernel confinement lands in [sandbox.md](/quest/m1/adversarial-breaker/sandbox.md)). `quest break` uses the nominal Codex reviewer for the PR size in an isolated disposable worktree with scrubbed credentials/HOME through `quest gate`, verifies any failing reproducer against the PR's stated contract/Goal/invariants, blocks `/quest-review` (including resumed reviews) on verified defects, keeps `quest review` strictly zero-execution, and uploads actual `"breaking"` session outcomes to Kixel Quest.

Non-goals: modifying `quest review`'s zero-execution sandbox; running contributor PRs before kernel OS confinement lands in [sandbox.md](/quest/m1/adversarial-breaker/sandbox.md); replacing Seat 2 (Opus).

## Plan

The settled decisions and shared design are in the [epic README](/quest/m1/adversarial-breaker/README.md).

- **Deterministic draw & effort (`packages/cli/src/models.ts`):**
  - Add `breakerPilot(key, size)` using `sha256("breaker:<owner/repo#number>")[0] < 64` (25%) for `size` in `["L", "XL"]`.
  - Take the Codex model and effort from `REVIEWS[size]` before `reviewShift`, as decided in the epic.
  - Support manual `quest break <pr>` (`--force` to bypass the 25% draw and cache) alongside `--auto` (used by `/quest-review`), where `--auto` exits cleanly as `skipped` when the PR is outside the 25% arm, below `L`, or already has a cached `clean` result for the current head SHA and merge base.
- **Trust gate (`packages/cli/src/break.ts`):**
  - Decided 2026-12-13 (maintainer, `/quest-run`): ✅ Check live GitHub author write access in v1, including with `--force`. Defer takeover and `security-pass` reads to the sandbox quest because neither can authorize a v1 run.
  - For write-access authors, proceed directly. Until OS confinement ships in [sandbox.md](/quest/m1/adversarial-breaker/sandbox.md), refuse all non-write-access contributor PRs cleanly (`skipped` under `--auto`, explicit non-zero refusal on manual `quest break <pr>`). Once `sandbox.md` lands, contributor PRs require **both** a live writer takeover (`Maintainer decision: takeover`, per `assets/AGENTS.md` Contributors) **and** live `security-pass clear` for the exact head SHA and PR body in **both** `--auto` and manual runs.
  - Keep `quest review` untouched on execution; `just review-sandbox` must remain green unchanged.
- **Credential & filesystem isolation for generated commands:**
  - Create a disposable worktree at the PR's committed head SHA under `.worktrees/` (always removed on exit/signals).
  - Because `quest break` runs LLM-generated tests and commands, scrub maintainer credential environment variables (`GH_TOKEN`, `GITHUB_TOKEN`, `KIXEL_TOKEN`, `BWS_ACCESS_TOKEN`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `CODEX_API_KEY`, `AWS_*`, cloud/package tokens) from the command environment passed to `quest gate` / test subprocesses and point `HOME`/`TMPDIR`/`XDG_CONFIG_HOME` at an ephemeral scratch directory so `~/.ssh`, `~/.config/gh`, `~/.netrc`, and CLI login stores are not exposed via env or `$HOME` (OS-level namespace/Seatbelt confinement follows in [sandbox.md](/quest/m1/adversarial-breaker/sandbox.md)).
- **Contract-aware reproducer verification:**
  - Keep the model session read-only. Have a separate runner apply proposed tests, run builds and tests through `quest gate` in the scrubbed worktree, and return bounded diagnostic output to the session for corrections within its budget.
  - Feed the breaker session the PR diff, merge base, quest Goal/Plan, and repo docs/invariants, focusing on high-escape classes (stale contract dependents, races/wakes, bounds/state accounting, panic/error paths).
  - Before recording `reproduced`, independently verify the reproducer:
    1. Apply the minimal reproducer test/command on the PR head and confirm it compiles cleanly and **fails** (capturing exact command, exit code, and minimal failure output; discard compile/setup errors or prose-only claims).
    2. Guard against false positives on intended behavior changes and unpromised new-API assumptions: check the reproducer against the PR's quest Goal/Plan and documented contracts/invariants. For regressions on existing behavior, confirm the behavior was not intentionally changed by the PR/quest and that the test passes on the merge base; for new APIs, require that the failure violates an explicit documented contract or invariant (panic/crash, data corruption, race/deadlock, wire/schema mismatch, bound violation) rather than an invented expectation (such as unpromised sort order).
  - Decided 2026-12-13 (maintainer, `/quest-run`): ✅ Automatically give the tiebreaker advisor the failing test, observed results, diff and contract evidence. It must explain whether the failure violates the contract. An upheld violation records `reproduced`. A dismissal for intended behavior or an unsupported assumption resolves that claim without prompting the maintainer or requiring `--accept`. Record `clean` only when the completed pass has no upheld or unresolved claims. A missing or invalid ruling leaves the check incomplete.
- **Resumed-review enforcement & `/quest-review` integration (`assets/skills/review.md`, `README.md`):** (This quest explicitly authorizes the required `assets/skills/review.md` edits per `AGENTS.md`.)
  - Cache the outcome, evidence summary and advisor ruling locally for the exact head and merge base. Reuse a settled ruling on resume. Include dismissals and reasons in the PR review summary so the pilot can count refutations.
  - Run `quest break --auto --base <remote>/<base>` **after** prose review settles on the head (so every catch is strictly incremental over both prose reviewers) AND enforce the `--auto` check at the shared step-3/step-5 handoff before `quest ready`, so a resumed `/quest-review` whose prose review already counts cannot skip an unrun, errored, or cached `reproduced` breaker result.
  - On `reproduced`, fix the root cause, keep a regression test where existing suites lack coverage, and return to step 3. On the next head, verify the prior reproducer passes first.
  - On exit 3 (breaker or advisor unavailable), handle like a reviewer outage (keep draft, record under `## Waiting`).
- **Telemetry emission & tests:**
  - Rollout verified 2026-12-14 UTC. The [live server](https://github.com/kixel-ai/quest/commit/1ab3eecf4fbb688aba291c1ca2bad45b6b51faec) has `sessions.breaker_verdict`. After deploying the [legacy Worker](https://github.com/kixel-ai/quest/commit/d6c27d5e09b1a888f1f914bf81727da9d19f586d) and letting its Durable Objects roll over, the deploying agent sent a synthetic `"breaking"` record to `/records` and received HTTP 200 with one record accepted and none refused.
  - Decided 2026-12-13 (maintainer, `/quest-run`): ✅ Emit `breakerVerdict` only for real `"breaking"` sessions. Record `outage` if a started session fails. Before a session exists, report the outage locally and exit 3. Keep prompts, replies, transcripts, reproducer details and pilot arm off the wire.
  - In `packages/server/test/wire.ts`, remove `breakerVerdict` from `Unsent` and its values and `records.role=breaking` from `Unemitted`. Test verdict variants with a breaking session. Keep `decisions.actor.role=breaking` in `Unemitted` and correct the fixture comment because the pilot emits no decision records.
  - Add tests covering `breakerPilot` hash distribution/independence, contributor refusal in v1 (both `--auto` skip and manual non-zero refusal), credential env/HOME scrubbing, worktree cleanup on error, base-vs-head + contract-check verification, automatic dismissal and upheld failures on resume, changed bases, unavailable or invalid rulings, outages before and after session start, and `server-skew`.

## Related

- [Confine quest break subprocesses with Linux and macOS OS sandboxing](/quest/m1/adversarial-breaker/sandbox.md) - adds kernel-enforced filesystem confinement on top of v1's disposable worktree and env/HOME scrubbing
