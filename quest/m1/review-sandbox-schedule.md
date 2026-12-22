# [S] Pass review-sandbox's Claude checks on Linux and macOS

## Goal

`QUEST_SANDBOX_CLIS=claude just review-sandbox` exits 0 on signed-in Linux and macOS hosts, with every Claude check passing under the suite's fresh `HOME`. Then [model-check.md](/quest/m1/model-check.md) no longer lists Claude as uncovered, and host timers can drop their `QUEST_SANDBOX_CLIS` override.

Non-goals: running the suite on GitHub-hosted runners or in `tier = "gate"` (it spends real CLI logins and usage), or keeping host timers and alerting in this repository.

## Plan

- ✅ Host-configuration timers on signed-in Linux and macOS hosts run `just review-sandbox` weekly and on each CLI upgrade, while this repository owns the harness (maintainer, 2026-12-07).
- The harness already reports each CLI's version and status and exits nonzero when one is missing or fails. Codex and Antigravity pass on both platforms.
- Claude 2.1.354 fails all six checks on both platforms before any turn: `claude --version` works, but `claude auth status` fails because the host's launcher deliberately withholds the subscription proxy's client key under a changed `HOME`. Claude's isolation is therefore unverified by this suite.
- Apply the choice below, changing only the Claude setup in `test/live/review-sandbox.test.ts` if it needs any change here. Keep the fresh `HOME`, disposable profiles, planted controls, and denial assertions.

## Waiting

- Maintainer: how should Claude reach the subscription proxy when `just review-sandbox` runs it under a fresh `HOME`? The launcher withholds the proxy's client key there on purpose, so no Claude check gets as far as a turn. The choice decides who can see a credential.
  - Explicit launcher opt-in (Recommended) - keeps the decision to use the proxy and stays closed by default, but Claude and the test's planted commands could see the proxy key. Needs [launcher support](https://github.com/kixel-ai/dotfiles/issues/1016) first.
  - Separate `CLAUDE_CODE_OAUTH_TOKEN` on the timer hosts - keeps the proxy key out of the test, but reverses the maintainer's later decision to use the proxy with no direct login ([recorded in the harness PR](https://github.com/kixel-ai/quest/pull/1891)).

## Related

- [Model check](/quest/m1/model-check.md) - runs `just review-sandbox` on model and CLI bumps
