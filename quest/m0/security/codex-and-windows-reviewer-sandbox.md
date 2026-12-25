# [M] Confine Codex tool subprocesses natively, tighten contributor confinement, and escape review prompts

## Goal

Bring `quest review`'s Codex seat to parity with Claude Code's native per-tool confinement ([2026-12-25 decision](/docs/decisions/2026-12-25-claude-reviewer-sandbox.md)) using Codex's built-in permission profiles and `shell_environment_policy` (confining tool subprocesses on Linux, macOS, and Windows while the CLI reaches its model), fail closed on untrusted contributor PRs (`contributor !== null`) for any seat whose sandbox cannot confine tool reads/writes/network/env, inspect `.git/config` for embedded credentials without making it unreadable to Git, add `XDG_CACHE_HOME` to Claude's read-deny list, and uniformly escape XML delimiters across all review prompt builders — without degrading review turnaround or prompt-cache hit rates.

Non-goals: wrapping the outer Codex CLI process in `bwrap`/Seatbelt (already rejected for Claude in [2026-12-25 decision](/docs/decisions/2026-12-25-claude-reviewer-sandbox.md)), breaking local pre-PR reviews on Windows (`contributor === null`), or changing the review model ladder.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan`, amending after review): ✅ confine Codex's tool subprocesses via Codex's native permission profiles (`default_permissions`, `permissions.<profile>.filesystem`, `permissions.<profile>.network.enabled = false`) and `shell_environment_policy` plus a host-side env allowlist, and fail closed on `contributor !== null` only when a seat's sandbox cannot confine it (keeping Codex on Windows wherever its native MXC sandbox passes verification, and keeping local pre-PR reviews working on Windows) (rejected: wrapping the outer Codex CLI process, which breaks nested macOS Seatbelt and shares the CLI's network/auth with tools; dropping Codex unconditionally on contributor PRs; using env allowlist alone without filesystem confinement).

Performance constraint: rely solely on each harness's lightweight kernel-native per-tool sandbox (`bwrap`/Landlock on Linux, Seatbelt on macOS, MXC on Windows — no container/VM wrappers or checkout copies), keep deterministic prompt/temp paths so Claude and Codex prompt caches stay intact, and check `.git/config` once per review before seating.

Implementation:

- **Codex native per-tool sandbox & env allowlist (`packages/cli/src/review/harness.ts`, `packages/cli/src/review/runner.ts`, `packages/cli/src/review/harnesses/codex.ts`, `packages/cli/src/review/claude-sandbox.ts`)**:
  - Replace Codex's denylist env inheritance (`STRIPPED` in `harness.ts` / `runner.ts`) with an explicit allowlist matching Claude's `KEPT` variables plus only Codex's explicit auth/route variables (`CODEX_HOME`, configured gateway/provider keys, proxy vars).
  - Spike and wire Codex's native permission profile (`default_permissions`, `permissions.<profile>.filesystem`, `permissions.<profile>.network.enabled = false`) and `shell_environment_policy` (`inherit = "core"`, explicit allowlist) in `codexFlags()` so tool subprocesses run offline with `$HOME`, `LOGIN_PATHS`, `XDG_CACHE_HOME`, `/tmp`, and `XDG_RUNTIME_DIR` denied while allowing read-only access to the checkout, diff directory, `codex` binary dir, system paths, and dependency caches. Factor shared path-list helpers cleanly so [confined external-issue triage](/quest/m0/security/confined-import-triage-and-skills.md) can reuse both Claude and Codex confined runners.
  - Extend `codexSandbox()`'s startup probe to verify write denial, `$HOME`/hidden-path read denial, and env scrubbing before seating Codex; where a Codex version or host platform cannot enforce those guarantees, report `ReviewerUnavailableError` as unsupported.
- **Contributor fail-closed & Claude sandbox hardening (`packages/cli/src/review/harnesses/claude.ts`, `packages/cli/src/review/harnesses/codex.ts`, `packages/cli/src/review/claude-sandbox.ts`)**:
  - When a seat has no OS sandbox (e.g., Claude on Windows where `!confinable()`), fail closed with `ReviewerUnavailableError` only when `contributor !== null` (a known PR author lacking base push access), preserving local pre-PR reviews where `author` is unset and allowing Codex on Windows whenever `codexSandbox()` passes.
  - In `claudeSandbox()`, add `XDG_CACHE_HOME` (and `readTokenCacheDirectory(env)`) to `denyRead`.
  - Keep `<common>/config` (`.git/config`) readable so `git` commands never exit 128 on macOS/Linux; instead, inspect `<common>/config` once before launching reviewers and refuse the seat (or stage a sanitized copy via `GIT_CONFIG_PARAMETERS` / clean temp config) when it contains embedded URL userinfo or `http.*.extraHeader`.
- **Uniform XML delimiter escaping (`packages/cli/src/review/prompt.ts`)**:
  - Apply one shared tag-escaping helper across `earlierList`, `pastParts`, `ownParts`, `notedParts`, `decidedParts`, `questParts`, `writerParts`, and `responseParts` (matching `contributorBody`'s discipline) so multi-round prompt sections cannot close enclosing XML tags.
- **Docs & tests (`docs/review.md`, `packages/cli/test/`, `just review-sandbox`)**:
  - Update `docs/review.md` to document Codex's native permission profile, `shell_environment_policy`, and contributor-only Windows fail-closed behavior.
  - Add unit tests for Codex env allowlist filtering, `contributor !== null` vs `contributor === null` gating on `!confinable()`, `.git/config` credential detection without breaking `git show`, `XDG_CACHE_HOME` `denyRead`, and XML escaping across all prompt builders; extend `just review-sandbox` to verify Codex tool subprocesses cannot read `$HOME` files, see non-allowlisted env vars, write, or reach the network.

## Related

- [Keep review rules in a cached prefix](/quest/m0/token-efficiency/review-prompt-cache.md) - edits `packages/cli/src/review/prompt.ts`
- [Confine external-issue triage and harden review/import/afk skills](/quest/m0/security/confined-import-triage-and-skills.md) - reuses the native-sandboxed reviewer runner for `quest triage`
