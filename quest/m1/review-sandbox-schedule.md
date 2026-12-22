# [S] Pass review-sandbox's Claude checks on Linux and macOS

## Goal

`QUEST_SANDBOX_CLIS=claude just review-sandbox` exits 0 on signed-in Linux and macOS hosts, with every Claude check passing under the suite's fresh `HOME`. Then [model-check.md](/quest/m1/model-check.md) no longer lists Claude as uncovered, and host timers can drop their `QUEST_SANDBOX_CLIS` override.

Non-goals: running the suite on GitHub-hosted runners or in `tier = "gate"` (it spends real CLI logins and usage), or keeping host timers and alerting in this repository.

## Plan

- ✅ Host-configuration timers on signed-in Linux and macOS hosts run `just review-sandbox` weekly and on each CLI upgrade, while this repository owns the harness (maintainer, 2026-12-07).
- The harness already reports each CLI's version and status and exits nonzero when one is missing or fails. Codex and Antigravity pass on both platforms.
- A host's `claude` launcher withholds the subscription proxy's client key under a changed `HOME`, so `claude auth status` failed there before any turn.
- ✅ Claude reaches the proxy through an explicit launcher opt-in (maintainer, 2026-12-22; rejected: a separate `CLAUDE_CODE_OAUTH_TOKEN` on the timer hosts), accepting that Claude and the suite's planted commands could then see the proxy key. The opt-in is a command, `claude-gateway`, that the suite runs as `claude` where a host installs it. A plain or nested `claude` still gets no key.
- With that launcher run from its branch, every Claude check passes on Linux and macOS (2.1.355, 2026-12-22). Once hosts install it, run the Goal's command on one of each, then finish this quest and update [model-check.md](/quest/m1/model-check.md).

## Waiting

- kixel-ai/dotfiles: the launcher's `claude-gateway` command must land and reach the hosts, checked by `command -v claude-gateway` on `fedora` and `mini`. Added by [kixel-ai/dotfiles#1352](https://github.com/kixel-ai/dotfiles/pull/1352).

## Related

- [Model check](/quest/m1/model-check.md) - runs `just review-sandbox` on model and CLI bumps
