# Decouple merge-conflict magnets and package blast radius

## Goal

Break `kixel-ai/quest`'s remaining high-collision merge-conflict hotspots and wide package dependency fans so concurrent agent PRs touching unrelated endpoints, CLI commands, docs, dashboards, hooks, or test fakes almost never conflict in the merge queue or trigger unrelated ClickHouse and Nix builds.

Non-goals: changing public CLI command names or semantics (tracked in [cli-redesign](/quest/m1/cli-redesign/README.md)), rewriting shipped agent prose (tracked in [cut-shipped-agent-prose.md](/quest/m1/cut-shipped-agent-prose.md)), or changing wire formats on the network.
