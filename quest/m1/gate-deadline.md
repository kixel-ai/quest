# [M] Gated commands end with their deadline or their caller

## Goal

No command an agent runs, on its own host or on another over SSH, outlives that command:

- `quest gate` has a deadline, 55 minutes unless `--timeout <duration>` sets another. Once it passes, the gate stops the command and every process it started, and exits 124.
- The gate also stops its command and the command's process tree when its own parent process exits, as when an SSH session drops.
- The context rule has agents run CPU-heavy work through `quest gate` on the host that runs it, including over SSH (`ssh host 'quest gate … <cmd>'`), rather than with the platform's `timeout`.

Non-goals:

- Letting local agents stop processes that elevated SSH sessions started, which belongs to host configuration ([kixel-ai/dotfiles#617](https://github.com/kixel-ai/dotfiles/issues/617)).
- A process that hangs in its own exit and survives termination ([kixel-ai/swole#204](https://github.com/kixel-ai/swole/issues/204)).

## Plan

Decided 2026-12-04 (maintainer, `/quest-plan`), after a test binary that a remote agent started with `ssh windows '… timeout 400 cargo test …'` held one of a Windows host's cores for 10+ hours. Git Bash's `timeout` killed cargo but not the test binary, the SSH session closed, and nothing owned what was left:

- ✅ **Gate deadline and remote rule** (rejected: only widening the rule, which leaves agents on each platform's `timeout`, and that leaks descendants on Windows; dropping it).
- ✅ **55-minute default deadline** for every gated command, with `--timeout` for longer ones (rejected: an opt-in `--timeout` only). 55 minutes matches the longest foreground command an agent harness allows. Callers that run longer, such as nightly or benchmark runs, pass a longer `--timeout`; check `quest.toml`, the workflows, and the land daemon's checks for any that need one.
- ✅ **Cancel when the parent exits** (rejected: deadline only, which leaves a dropped Windows session's command running until its deadline). On Linux and macOS a disconnect already reaches the gate as SIGHUP. On Windows, sshd ends only the shell it started, so the gate watches its parent process.
- Agent: at the deadline or when the parent exits, the gate cancels as it does on a first signal, then stops the whole tree as on a second signal if the command hasn't exited after a short grace. Only the outermost gate keeps a deadline; nested gates run inside it.
- Agent: exit 124 on a deadline, as GNU `timeout` does, so callers can tell it apart from the command's own failure.

Tests: with mocked time, a command past its deadline, and one whose parent exits, has its whole process tree stopped (a grandchild included) on each platform's owner: a systemd scope, a process group, or a Job Object. Also cover the 124 exit and a nested gate that sets no deadline of its own. Then run it for real: `ssh windows 'quest gate --timeout 1m …'` with a grandchild that ignores signals, drop the session, and check the grandchild is gone.

Widen the existing rule in `assets/CONTEXT.md` (and `docs/context.md`) rather than adding one: gated commands run through `quest gate` on the host that runs them, over SSH too.
