# [L] Jobs

## Goal

The control plane runs one headless agent per job on a host and follows it to its end.
A job names a repository, a quest, an alert, or a PR, what to do (`/quest-start`, `/quest-iterate`, `/quest-review`, a queue fix, an alert triage, or a typed request), and the harness, model, and effort `quest`'s shipped routing picks first for its size.
The host fetches into its mirror of the repository, makes a worktree with `quest worktree`, and runs `quest agent` there in the repository's dev shell, with the job's GitHub traffic on the [forwarder](/quest/m1/forwarder.md).
A job page shows its state, checkpoints, result, token usage, total CPU and wall time, the commands it ran through `quest gate` with each one's wait, CPU, and wall time, and its transcript, and the person can stop it there.
The agent ends with a result and nothing runs between jobs.
A quest, alert, or PR has at most one job at a time.
When a host's lease lapses, its jobs start again on another of that person's hosts from their pushed branches.

## Plan

Decided 2026-11-10 (maintainer, `/quest-plan`, see the [questline](/quest/README.md) and [m1](/quest/m1/README.md)): ✅ short-lived agents, one per job (rejected: long-running coordinator sessions that spawn children).
Kept from 2026-11-08: Claude Code and Codex through `quest agent`, and trusted hosts with no sandbox per job and one build cache. `agent`, `worktree`, `gate`, and model routing live in the `quest` CLI beside the Worker in the unified `kixel-ai/quest` monorepo.

- One job per quest, alert, or PR is a unique row, not a convention. From 2026-11-08 to 2026-11-10, 102 of 406 PRs were worked by more than one thread.
- A job respects Quest's holds: it takes a PR with `quest iterate` and releases it at its end, and never starts on one another session holds.
- A host runs its owner's jobs only, with that person's own Claude Code and Codex settings, `CLAUDE.md`, and skills as they are on the host. Nothing is copied to it.
- Fall through `quest`'s shipped routing: to the next entry when a CLI is missing or logged out (`quest agent` exits 4), or stops on a usage limit (exits 3) with nothing written beyond the claim. Once a model has written anything the PR is its, and the job resumes that session after the reset.
- A job that reports nothing for long enough is stalled: stop it and mark it, as [Symphony](https://github.com/openai/symphony/blob/main/SPEC.md) does. Settle what long enough is from the harness's own turn limits rather than a guess.
- The worktree lives as long as its PR is open and is removed when it merges or closes. `desktop` reached 96% of its disk under T3 worktrees whose threads had ended.
- Transcripts go to R2, loaded on demand, as kix did (`cloudflare/src/jobs/output.ts`). Read its `jobs`, `job_events`, and `job_output` tables, `cloudflare/src/jobs/{protocol,prompt,store}.ts`, and `src/runner/{job,adapter,claude}.ts` at kixel-ai/quest's `19c6602e`.
- CPU per job and per command. Decided 2026-11-12 (maintainer, `/quest-plan`): ✅ the job page totals the job's CPU and wall time from its own process tree, not by summing commands, and lists each command it ran through `quest gate` with its wait, CPU, and wall time, read from the gate's record of each run. A gate nested inside an admitted command is admitted and measured as part of it, so the list holds the outermost gated commands (rejected: systemd's per-scope journal lines alone, which hold no wait time and exist only on Linux).
  Decided 2026-11-15 (maintainer, `/quest-complete`): ✅ take the record shape shipped in [kixel-ai/quest#685](https://github.com/kixel-ai/quest/pull/685): each command's wait is its `admitted` minus `started`, and its CPU and wall time come from the systemd user journal's `Consumed` line for the record's `unit` (rejected: waiting until the record itself carries CPU and wall time). Until the record itself carries CPU and wall time, show them as unknown whenever the journal lacks them: a null `unit`, as on macOS; no `Consumed` line, since systemd logs one at info level only for a scope above about a second of CPU; or a line with no wall-clock figure, from an older systemd. A run cancelled while queued has a null `admitted` and shows no wait. Time waiting for room is the signal that a host is too contended to iterate quickly; the CPU audit ranked it by hand on 2026-11-12.
- Close cross-session messaging. Decided 2026-11-22 (maintainer, `/quest-plan`, "is there any use-case we might have for https://code.claude.com/docs/en/cross-session-messaging"): ✅ `quest agent` starts Claude Code with `--settings` holding `crossSessionInbound: refuse` and deny rules for `SendMessage` and `ListAgents` (rejected: building job steering on it, which is Claude only and needs jobs to accept messages; leaving the default under "hosts are trusted").
  Why: by default a session bypassing permission prompts accepts messages from another session that bypasses them, and every job does, so job A could ask job B to act on B's repository. That undoes the [forwarder](/quest/m1/forwarder.md)'s point, that a misled job reaches one repository for one job.
  No feature needs it: [agent prompts](/quest/m1/prompts.md) resumes a warm session with `--resume`, since the cache belongs to the session and not the process, and nothing waits on another session going idle. Denying `SendMessage` also stops a job resuming its own sub-agents, which the job skills (`/quest-start`, `/quest-iterate`, `/quest-review`) never do; only `/quest-run` does, and jobs replace it.
  Both sides are needed: refusing inbound protects jobs, and denying outbound protects the person's own sessions, which also bypass prompts. Denying the tools is not enough on its own: a job runs unsandboxed as the same OS user, so its shell can write to another session's inbox socket directly and declare bypass mode itself. So the person's own sessions on a host must refuse inbound peer messages too (`crossSessionInbound: refuse` in their user settings, host configuration' change), and a job must not deliver an approval-free message to any session on the host. Pin the Claude Code version this is checked against, and test the socket path, not only the tools. Confirm the effective `crossSessionInbound` value by reading the settings files that apply to a job session under the settings reference's precedence, not with `/status`, which lists loaded files but not which supplies each key; an undelivered message proves nothing, since other causes block delivery too. Codex has no such channel today; check again when porting.
- The job page shows the session's ID and host, so a person can resume it in a terminal there when they want to drive it by hand.

Tests: with a host, a stub harness, and a fake GitHub, a start job claims a quest and its draft PR appears through the forwarder; stop ends the agent; a gated command the stub runs shows on the job page with its wait, CPU, and wall time; a second job for the same quest is refused; killing the host restarts the job on another host from the pushed branch; a limit exit with nothing written falls to the next model; and a merged PR's worktree is gone.

## Waiting

- Host configuration: the person's own Claude Code sessions refuse inbound peer messages, as decided above. Check each host's user settings for `crossSessionInbound: refuse`.

## Required

- [Hosts](/quest/m1/host.md) - the machines a job runs on
- [GitHub forwarder](/quest/m1/forwarder.md) - how a job pushes and opens its PR with no token
