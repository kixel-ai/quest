# Cross-platform Windows and worktree fixes

## Goal

Fix three verified cross-platform failures affecting native Windows users and linked Git worktrees — PowerShell hooks and Codex `.cmd` shims, `mise` isolation in linked worktrees and Windows `PATH`, and Windows Git Bash / task-cache path and mode handling — kept distinct from external-OSS Kixel-infra decoupling in [`oss-adoption`](/quest/m1/oss-adoption/README.md).
