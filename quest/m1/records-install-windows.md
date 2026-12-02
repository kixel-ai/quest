# [S] Support Windows Task Scheduler in quest records install

## Goal

`quest records install` registers, updates, and uninstalls an idempotent per-user Windows Scheduled Task running `quest records sender` at user logon (matching the cadence and idempotency of systemd on Linux and launchd on macOS), so native Windows hosts drain `~/.local/state/quest/records` automatically using the same `quest records install` command as every other OS.

Non-goals: installing a system-wide Windows service, requiring Administrator elevation, or changing the record wire format or sender upload targets.

## Plan

`packages/cli/src/service.ts` currently rejects `win32` (supporting only systemd user units and launchd user agents), and `questOnPath` checks only POSIX `quest` with `X_OK` rather than `quest.exe`. On native Windows (found while setting up `kixel-ai/dotfiles#507`), quest hooks queue session records under `~/.local/state/quest/records`, but nothing drains them.

- Teach `packages/cli/src/service.ts` (`questOnPath` and `install`/`uninstall`/status helpers) to locate `quest.exe` on Windows and manage a per-user Windows Scheduled Task (via `schtasks` or PowerShell ScheduledTasks XML, without requiring elevation) that starts `quest records sender` hidden/backgrounded at user logon and restarts or stays alive cleanly on failures.
- Match the idempotency rule from [kixel-ai/quest#1139](https://github.com/kixel-ai/quest/pull/1139): re-running `quest records install` when the installed task definition is unchanged does not churn or duplicate the running sender, and updating the binary/args restarts it cleanly.
- Ensure `quest records uninstall` (or equivalent cleanup path) removes the scheduled task and stops the installed sender process cleanly.
- Update `quest records install --help` and `README.md` to document Windows support alongside Linux and macOS.

Tests: unit tests covering Windows scheduled-task XML/command generation, `quest.exe` discovery, and idempotent no-op when definition matches; real-surface verification on a native Windows host running `quest records install`, signing out and back in (or triggering the scheduled task), starting a session, and observing its queued record drain and arrive.

## Hosts

- windows - requires verifying Windows Task Scheduler registration and logon execution on Windows

## Closes

- [#1179](https://github.com/kixel-ai/quest/issues/1179)
