# Protected paths

A head's level comes from the PR's size alone, whatever it changes. A change to `.github/workflows/` or `.github/actions/`, on
either side of a rename, is protected, since workflows and actions run on a PR's
branch with the repository's secrets, where a mistake can leak them before any
check catches it. The land gate holds a protected head until a `quest review` of
its own diff passes, and `quest review accept --orchestrator` refuses its findings, as it does a `CODEOWNERS` change's. No other path is held, no repository file changes the
list, and a protected path adds [no reviewer](seats.md) to a writer's PR.

In an interactive `/quest-run` session (unless the base's `quest.toml` sets `[repo] auto_merge = false`), clean write-access and reviewed `security-pass exempt` bot PRs auto-merge without a pick unless they hit an `Ask first` gate (irreversible/high-blast-radius changes, dramatic changes in direction, or hard stops); `/quest-run` carries active picks and prompts only when maintainer attention is genuinely needed.
