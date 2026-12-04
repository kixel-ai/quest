# [M] Gated commands end with their deadline or their caller

## Goal

No command an agent runs, on its own host or on another over SSH, outlives that command:

- `quest gate` has a deadline, 55 minutes from admission unless `--timeout <duration>` sets another. Once it passes, the gate stops the command and every process it started, and exits 124.
- The gate also stops its command and the command's process tree when its own parent process exits, as when an SSH session drops.
- The context rule has agents run CPU-heavy work through `quest gate` on the host that runs it, including over SSH (`ssh host 'cd <dir> && exec quest gate … <cmd>'`), rather than with the platform's `timeout`.

Non-goals:

- Letting local agents stop processes that elevated SSH sessions started, which belongs to host configuration ([kixel-ai/dotfiles#617](https://github.com/kixel-ai/dotfiles/issues/617)).
- A process that hangs in its own exit and survives termination ([kixel-ai/swole#204](https://github.com/kixel-ai/swole/issues/204)).

## Plan

Decided 2026-12-04 (maintainer, `/quest-plan`), after a test binary that a remote agent started with `ssh windows '… timeout 400 cargo test …'` held one of a Windows host's cores for 10+ hours. Git Bash's `timeout` killed cargo but not the test binary, the SSH session closed, and nothing owned what was left:

- ✅ **Gate deadline and remote rule** (rejected: only widening the rule, which leaves agents on each platform's `timeout`, and that leaks descendants on Windows; dropping it).
- ✅ **55-minute default deadline** for every gated command, with `--timeout` for longer ones (rejected: an opt-in `--timeout` only). Callers that run longer pass a longer `--timeout`, such as nightly or benchmark runs. `quest run` gates every task, so the merge queue and land daemon inherit the default: audit `quest.toml`, the workflows, and the land daemon's checks. If any task needs longer, add a per-task `timeout` to `quest.toml` that `quest run` passes to the task's gate.
- ✅ **Cancel when the parent exits** (rejected: deadline only, which leaves a dropped session's command running until its deadline). The gate watches its parent process on every platform. A non-pty `ssh host '…'` gets no SIGHUP when the client goes away on Linux or macOS, and on Windows sshd ends only the shell it started.
- Agent: at the deadline or when the parent exits, the gate cancels as it does on a first signal. After a short grace, it stops the whole tree as on a second signal if anything in that tree still runs, the command or any descendant. The escalation stays armed until supervision finishes, even if a wrapper exits on the first signal while a grandchild ignores it.
- Agent: the deadline counts from admission, so time queued for CPU or memory doesn't count against it.
- Agent: a nested gate, such as `quest run`'s per-task gates inside `quest gate just test`, takes no default deadline and honors only an explicit `--timeout`. The outer gate's forced stop reaches every nested gate's processes, including the separate process groups nested gates start on macOS and on Linux without systemd.
- Agent: exit 124 on a deadline, as GNU `timeout` does. The gate's help says a command can also exit 124 on its own, which the gate passes through unchanged.
- Agent: over SSH, gate only the remote side, and `exec` the gate as the session's last command (`ssh host 'cd <dir> && exec quest gate …'`). The gate then replaces the remote shell, so its parent is sshd's session process, which exits when the client goes away. A shell left waiting to run a follow-up command after the gate would keep the gate's parent alive. Without a pty, a dropped session gets no SIGHUP, and a pty would change the command's output. The local `ssh` stays ungated, so the local host's load doesn't hold remote work.

Tests:

- With mocked time, a command past its deadline, and one whose parent exits, has its whole process tree stopped on each platform's owner: a systemd scope, a process group, or a Job Object. Each case uses a wrapper that exits on the first signal while its grandchild ignores it.
- Also cover: the 124 exit; a deadline counted from admission, not from queueing; and expiry through `quest run` on the process-group backend, where a task ignores the first signal.
- Then run it for real over a non-pty SSH session to Linux, macOS, and Windows. Use `ssh host 'exec quest gate --timeout 1m …'` with a grandchild that ignores signals, drop the session, and check the grandchild is gone well before the deadline.

Widen the existing rule in `assets/CONTEXT.md` (and `docs/context.md`) rather than adding one: gated commands run through `quest gate` on the host that runs them, over SSH too, with only the remote side gated and the gate `exec`ed as the session's last command.
