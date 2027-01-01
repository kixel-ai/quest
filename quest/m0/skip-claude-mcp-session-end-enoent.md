# [S] Silently skip Claude SessionEnd ENOENT for non-session Claude MCP commands

## Goal

Make Claude Code's `SessionEnd` hook silently skip queueing without error when a non-session Claude CLI subcommand (such as `claude mcp list` or `claude mcp get`) exits inside a Quest checkout without creating a transcript, while preserving fail-loud errors on missing, unreadable, empty, or malformed transcripts for real sessions and on all non-transcript failures.

Non-goals: suppressing `ENOENT` across all `SessionEnd` invocations, changing Codex or Antigravity hook behavior, adding a new hook debug-log subsystem, or moving Claude-specific hook classification out of `packages/cli/src/quest/hooks/`.

## Plan

Decided 2026-12-31 (orchestrator, `/quest-import` triage of [kixel-ai/quest#3039](https://github.com/kixel-ai/quest/issues/3039)): ✅ classify non-session `claude mcp` CLI invocations deterministically from the `CLAUDE_PID` ancestor argv and exempt only Claude `SessionEnd` when `transcriptStart()` fails with `ENOENT` opening `stopped.transcript` and `readStarted()` is `null` (rejected: suppressing every `ENOENT` on `SessionEnd`, which would hide real broken transcripts; classifying solely by `readStarted === null`, which breaks `resume`/`compact` sessions that skip `keepStart`; adding process-lifetime heuristics and a new hook debug-log subsystem from the automated issue comment; and closing as upstream).

- **Isolate transcript-open `ENOENT` in `packages/cli/src/telemetry/queue.ts`:**
  - In `queue.ts:79-91,161-164` (`transcriptStart()` / `queue()`), wrap only an `ENOENT` thrown by `eachLine(stopped.transcript, ...)` (`packages/cli/src/telemetry/session-logs.ts:11-31`) when opening `stopped.transcript` in a harness-agnostic `TranscriptNotFoundError` (preserving `.code = "ENOENT"`, `.path = stopped.transcript`, and the underlying message).
  - Never match generic `ENOENT` errors from `spawnSync("git", ...)`, `ingestTarget(env)`, `enqueue()`, or state directories. Keep all Claude-specific classification strictly in `packages/cli/src/quest/hooks/`—never move it into `telemetry/queue.ts` to bypass `agent_rules`.
- **Reuse and harden ancestor argv lookup in `packages/cli/src/sys/session.ts`:**
  - Export `Ancestor` and `ancestors()` from `packages/cli/src/sys/session.ts:34-68` so `packages/cli/src/quest/hooks/` reuses the same process-tree reader, and add an optional lazy `ancestors?: () => Ancestor[]` dependency to `HookDependencies` (`packages/cli/src/quest/hooks/types.ts:47-58`) so unit tests stay hermetic and hot hook paths pay zero process-inspection cost.
  - Fix Linux `/proc/<pid>/cmdline` splitting (`session.ts:48`) to strip only a single trailing `\0` delimiter before splitting on `\0`, removing the trailing empty element without dropping internal empty arguments (such as `claude -p "" mcp`).
  - Account for macOS `/bin/ps -A -o pid=,ppid=,command=` (`session.ts:57-68`) space-splitting when scanning options (below).
  - **Windows handling:** keep `ancestors()` returning `[]` on `win32` so Windows remains fail-loud (matching `callingSession` in `session.ts:81`). There is no Windows report, the `ENOENT` loses no session data, and avoiding a PowerShell `Get-CimInstance Win32_Process` walker + Windows argv-quoting parser keeps `sys/session.ts` lean and avoids up to multi-second PowerShell spawns on hook errors.
- **Classify non-session `claude mcp` invocations in `packages/cli/src/quest/hooks/claude.ts`:**
  - Add a pure classifier helper (e.g. `isClaudeMcpInvocation(env, readAncestors)`) that parses `env.CLAUDE_PID` strictly as a positive integer (`/^[1-9]\d*$/`), finds the ancestor with `pid === claudePid` (failing closed if absent), drops `argv[0]` (and `argv[1]` when `basename(argv[0])` is `node`, `node.exe`, `bun`, or `bun.exe` so npm-installed Claude wrappers match alongside native versioned binaries like `/.../versions/2.1.358`), and scans leading options before the subcommand.
  - Allowlist only known non-prompt Claude global options before `mcp` (boolean flags such as `--verbose`, `--strict-mcp-config`; `-d`/`--debug` with optional `=filter`; and path/config flags `--settings`, `--setting-sources`, `--mcp-config`, `--plugin-dir` in `--flag=val` or `--flag val` form). Explicitly refuse `-p`/`--print`, `--`, session prompt flags (`--system-prompt`, `--append-system-prompt`, etc.), and any unrecognized flag or positional argument before `mcp`—ensuring `claude -p "mcp list"`, `claude -- mcp`, and macOS `ps`-split prompt strings can never be misclassified. Return `true` only when the first positional subcommand token is `"mcp"`.
- **Scope the exemption in `packages/cli/src/quest/hooks/dispatch.ts`:**
  - In `stopped()` (`dispatch.ts:201-225`), when `queue()` throws, silently return `""` (without queueing, calling `deps.flush`, or touching session state) **only** when all four hold:
    1. `harness === "claude"` and `value.hook_event_name === "SessionEnd"`;
    2. `error instanceof TranscriptNotFoundError`;
    3. `readStarted(deps.env, "claude", session) === null` (`packages/cli/src/review/routing.ts:297-305`, secondary belt-and-suspenders guard ensuring no recorded started session is ever exempted); and
    4. `isClaudeMcpInvocation(deps.env, deps.ancestors)` is `true`.
  - Rethrow every other error unchanged so `EACCES`/`EISDIR`, empty/corrupt/timestamp-less transcripts, corrupt `ingest.json`, unwritable state dirs, `Stop`/`SubagentStop`, Codex hooks, and `ENOENT` on real sessions (`startup`, `clear`, `resume`, `compact`) continue to fail loudly.
- **Maintainer approval note:** editing `packages/cli/src/quest/hooks/` matches `INSTRUCTIONS` in `packages/core/src/paths.ts:144`, triggering `agent_rules`; the implementing PR will require a maintainer `--pick`.
- **Proof & verification:**
  - Extend `packages/cli/test/session.test.ts` for Linux trailing-`\0` preservation of inner empty args.
  - Extend `packages/cli/test/send-queue.test.ts` (and/or `packages/cli/test/hooks-stop.test.ts`) with hermetic unit tests using injected `deps.ancestors` covering:
    - `claude mcp list` and `claude mcp get <name>` (bare, native versioned binary, `node cli.js` wrapper, and with leading global options like `--verbose`, `--settings`, `--mcp-config`, `--debug`) returning `""` with 0 queued files and 0 flushes;
    - `claude -p "mcp list"`, `claude --print "mcp list"`, `claude -- mcp`, `claude --system-prompt "foo mcp"` (including macOS space-split argv), missing/non-ancestor `CLAUDE_PID`, empty `ancestors()` (as on Windows), and `readStarted !== null` all failing loudly;
    - Real sessions (`startup`, `clear`, `resume`, `compact`) with missing transcript `ENOENT`, `Stop`/`SubagentStop` with missing transcript, and `claude mcp list` hitting `EACCES`, empty/corrupt/timestamp-less transcript, or corrupt `ingest.json` all failing loudly.
  - Run `just gate`.

## Closes

- [kixel-ai/quest#3039](https://github.com/kixel-ai/quest/issues/3039) - silently skip Claude SessionEnd ENOENT for non-session `claude mcp` CLI invocations
