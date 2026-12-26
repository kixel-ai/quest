# Decouple merge-conflict magnets and package blast radius

## Goal

Break `kixel-ai/quest`'s remaining high-collision merge-conflict hotspots and wide package dependency fans so concurrent agent PRs touching unrelated endpoints, CLI commands, docs, dashboards, hooks, or test fakes almost never conflict in the merge queue or trigger unrelated ClickHouse and Nix builds.

Non-goals: changing public CLI command names or semantics (tracked in [cli-redesign](/quest/m1/cli-redesign/README.md)), rewriting shipped agent prose (landed in [#2454](https://github.com/kixel-ai/quest/pull/2454)), or changing wire formats on the network.
