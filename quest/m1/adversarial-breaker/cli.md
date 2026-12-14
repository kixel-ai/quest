# [M] Ship quest break CLI and quest-review pilot integration

## Goal

Ship the standalone `quest break` command and integrate `quest break --auto` into `/quest-review` for the deterministic 25% pilot on write-access `L`-`XL` PRs (taken-over contributor PRs stay excluded until kernel confinement lands in [sandbox.md](/quest/m1/adversarial-breaker/sandbox.md)). `quest break` runs `gpt-6.2-sol` in an isolated disposable worktree with scrubbed credentials/HOME through `quest gate`, verifies any failing reproducer against the PR's stated contract/Goal/invariants, blocks `/quest-review` (including resumed reviews) on verified defects, keeps `quest review` strictly zero-execution, and uploads `"breaking"` telemetry to Kixel Quest (dropping the fields/enums from `Unsent` and `Unemitted`).

Non-goals: modifying `quest review`'s zero-execution sandbox; running contributor PRs before kernel OS confinement lands in [sandbox.md](/quest/m1/adversarial-breaker/sandbox.md); replacing Seat 2 (Opus).

## Plan

The settled decisions and shared design are in the [epic README](/quest/m1/adversarial-breaker/README.md).

- **Deterministic draw & effort (`packages/cli/src/models.ts`):**
  - Add `breakerPilot(key, size)` using `sha256("breaker:<owner/repo#number>")[0] < 64` (25%) for `size` in `["L", "XL"]`.
  - Select `sol(effort)` using the nominal `REVIEWS[size]` Codex effort (`sol("xhigh")` across `L`/`XL`, unaffected by `reviewShift`, so breaker cost and catch rate stay independent of rung exploration).
  - Support manual `quest break <pr>` (`--force` to bypass the 25% draw and cache) alongside `--auto` (used by `/quest-review`), where `--auto` exits cleanly as `skipped` when the PR is outside the 25% arm, below `L`, or already has a cached `clean` result for the current head SHA.
- **Trust gate (`packages/cli/src/break.ts`):**
  - Read live PR author permissions, takeover state, and `security-pass` from GitHub (`QUEST_FORGE=github` semantics, matching `quest merge --land`).
  - For write-access authors, proceed directly. Until OS confinement ships in [sandbox.md](/quest/m1/adversarial-breaker/sandbox.md), refuse all non-write-access contributor PRs cleanly (`skipped` under `--auto`, explicit non-zero refusal on manual `quest break <pr>`). Once `sandbox.md` lands, contributor PRs require **both** a live writer takeover (`Maintainer decision: takeover`, per `assets/AGENTS.md` Contributors) **and** live `security-pass clear` for the exact head SHA and PR body in **both** `--auto` and manual runs.
  - Keep `quest review` untouched on execution; `just review-sandbox` must remain green unchanged.
- **Credential & filesystem isolation for generated commands:**
  - Create a disposable worktree at the PR's committed head SHA under `.worktrees/` (always removed on exit/signals).
  - Because `quest break` runs LLM-generated tests and commands, scrub maintainer credential environment variables (`GH_TOKEN`, `GITHUB_TOKEN`, `KIXEL_TOKEN`, `BWS_ACCESS_TOKEN`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `CODEX_API_KEY`, `AWS_*`, cloud/package tokens) from the command environment passed to `quest gate` / test subprocesses and point `HOME`/`TMPDIR`/`XDG_CONFIG_HOME` at an ephemeral scratch directory so `~/.ssh`, `~/.config/gh`, `~/.netrc`, and CLI login stores are not exposed via env or `$HOME` (OS-level namespace/Seatbelt confinement follows in [sandbox.md](/quest/m1/adversarial-breaker/sandbox.md)).
- **Contract-aware reproducer verification:**
  - Feed the breaker session the PR diff, merge base, quest Goal/Plan, and repo docs/invariants, focusing on high-escape classes (stale contract dependents, races/wakes, bounds/state accounting, panic/error paths), running builds/tests through `quest gate`.
  - Before recording `reproduced`, independently verify the reproducer:
    1. Apply the minimal reproducer test/command on the PR head and confirm it compiles cleanly and **fails** (capturing exact command, exit code, and minimal failure output; discard compile/setup errors or prose-only claims).
    2. Guard against false positives on intended behavior changes and unpromised new-API assumptions: check the reproducer against the PR's quest Goal/Plan and documented contracts/invariants. For regressions on existing behavior, confirm the behavior was not intentionally changed by the PR/quest and that the test passes on the merge base; for new APIs, require that the failure violates an explicit documented contract or invariant (panic/crash, data corruption, race/deadlock, wire/schema mismatch, bound violation) rather than an invented expectation (such as unpromised sort order).
  - If no verified reproducer is produced within the session budget, record `clean`.
- **Resumed-review enforcement & `/quest-review` integration (`assets/skills/review.md`, `README.md`):** (This quest explicitly authorizes the required `assets/skills/review.md` edits per `AGENTS.md`.)
  - Cache `(head_sha, verdict, reproducer_summary)` locally.
  - Run `quest break --auto --base <remote>/<base>` **after** prose review settles on the head (so every catch is strictly incremental over Sol + Opus) AND enforce the `--auto` check at the shared step-3/step-5 handoff before `quest ready`, so a resumed `/quest-review` whose prose review already counts cannot skip an unrun, errored, or cached `reproduced` breaker result.
  - On `reproduced`, evaluate the reproducer skeptically like a blocking finding: normally fix the root cause (keeping the reproducer as a permanent regression test when existing suites do not already cover that contract or race; on the next head, re-verify the prior reproducer passes first rather than blindly multiplying redundant tests) and return to step 3; if the reproducer falsely flags an intended behavior change or unpromised assumption, refute it with hard evidence via maintainer decision (`QUEST_USER_ASKED=1` acceptance) rather than reverting intended work.
  - On exit 3 (Codex outage), handle like a reviewer outage (keep draft, record under `## Waiting`).
- **Telemetry emission & tests:**
  - Rollout verified 2026-12-14 UTC. The [live server](https://github.com/kixel-ai/quest/commit/1ab3eecf4fbb688aba291c1ca2bad45b6b51faec) has `sessions.breaker_verdict`. After deploying the [legacy Worker](https://github.com/kixel-ai/quest/commit/d6c27d5e09b1a888f1f914bf81727da9d19f586d) and letting its Durable Objects roll over, the deploying agent sent a synthetic `"breaking"` record to `/records` and received HTTP 200 with one record accepted and none refused.
  - Emit `"breaking"` session records with `breakerVerdict` only (removing it from `Unsent` and `records.role=breaking`, `records.breakerVerdict=*`, and `decisions.actor.role=breaking` from `Unemitted` in `packages/server/test/wire.ts`; no `arm` wire field). The reproducer summary stays in the local cache and the PR, never on the session record, which holds no prompt, reply, or transcript text.
  - Add tests covering `breakerPilot` hash distribution/independence, contributor refusal in v1 (both `--auto` skip and manual non-zero refusal), credential env/HOME scrubbing, worktree cleanup on error, base-vs-head + contract-check verification, cached `reproduced` blocking on resumed `/quest-review`, and `server-skew`.

## Related

- [Confine quest break subprocesses with Linux and macOS OS sandboxing](/quest/m1/adversarial-breaker/sandbox.md) - adds kernel-enforced filesystem confinement on top of v1's disposable worktree and env/HOME scrubbing
