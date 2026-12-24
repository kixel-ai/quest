# [M] Sandbox Claude reviewers instead of relying on dontAsk

## Goal

Confine `quest review`'s Claude reviewer and its subagents in an OS read-only sandbox so they keep full read-only `Bash` (`git show`, `git log`, pipelines, `cd &&`) and read-only dependency reads without `--permission-mode dontAsk` denials, while keeping write, credential, network-egress, and untrusted-code-execution isolation at least as strong as `dontAsk` (reviewer `Bash` must have no network egress and no inherited API/login credentials while the Claude CLI process itself reaches its model API).

Non-goals: changing Codex or Antigravity reviewers, or relaxing contributor-PR isolation.

## Plan

Decided 2026-12-23 (maintainer, `/quest-plan` after a 4-day fleet transcript audit found 6,780 `dontAsk` denials and 741 consecutive Bash retry loops — a 19% Bash denial rate inside Claude reviewer sessions where `Bash` still succeeded 5,431 times, including 1,272 `git show`/`git log`/`git rev-parse` calls that `Read`/`Grep`/`Glob` cannot replace): ✅ confine the Claude reviewer in an OS read-only sandbox and drop `dontAsk`, spiking sandbox compatibility first (rejected: dropping `Bash` from `--tools`, which removes git history inspection; keeping `dontAsk` with narrower `permissions.allow` + `--add-dir` heuristics; living with the 19% denial rate).

- Spike first in a throwaway check comparing Claude Code's native read-only sandbox (which isolates Bash child processes separately from the CLI's own API connection) against wrapping `claude` in `packages/cli/src/review/sandbox.ts` (`bwrap` on Linux, `seatbelt.ts` on macOS) across a real `/code-review` round. Verify compound read-only `Bash` commands, `git show`/`git log`, `Agent` subagents, write denial, credential-path denial, and that reviewer `Bash` cannot reach external networks (`curl` exfiltration) or read the CLI's own login/API tokens. If no OS sandbox can separate Bash's network/credentials from the CLI process itself, keep a read-only command allowlist layered with the sandbox rather than exposing egress or tokens.
- Wire the winning sandbox into `packages/cli/src/review/harnesses/claude.ts` (keeping `--setting-sources ""`, `crossSessionInbound: "refuse"`, `--strict-mcp-config`, and `--add-dir` for the worktree and diff directory), failing closed on any host where the sandbox cannot confine the process (or retaining `dontAsk` only on platforms lacking a supported OS sandbox if Windows requires it).
- Update `docs/review.md` and `quest/README.md` so documented Claude reviewer isolation matches the new sandbox contract.
- Extend `packages/cli/test/` and `just review-sandbox` (`test/live`) to verify writes, credential reads, network egress from `Bash`, and untrusted script execution are blocked while compound read-only `Bash` commands succeed without denials.
