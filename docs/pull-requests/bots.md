# Land Dependabot pull requests

[`quest-land --dependabot`](../merge-queue.md#dependabot-pull-requests) lands
eligible Dependabot PRs with no one picking them. It reads only GitHub, never
the PR's code:

| PR | Outcome |
| --- | --- |
| Open, non-draft `dependabot[bot]` update | Requested once per head |
| One changing `.github/workflows/`, `.github/actions/`, `CODEOWNERS`, agent instructions, or a `--deny` path | Left to a maintainer |
| One changing a Nix file or a lockfile such as `bun.lock` or `Cargo.lock` | Left to a maintainer, unless `--allow` matches the file |
| One making a major bump, or whose commits do not say how big each bump is | Left to a maintainer, unless `--allow-major` is set |
| Any into a base on GitHub's merge queue | Left to a maintainer |
| One holding a commit Dependabot did not make, or a push by anyone else | Left to a maintainer |
| Any into a base whose `quest.toml` sets `[repo] auto_merge = false` | Left to a maintainer |
| One from a fork, or changing 300 or more files | Left to a maintainer |
| Another author's, other bots included | Ignored |

Both sides of a rename count. The size of a bump is Dependabot's own
`update-type`, read from the commits it signs. A request passes the same gates as
`quest pr land`: a hold, a failed check, requested changes, a review
thread the base requires resolved, an unanswered finding, a breaking title, or a `quest check` finding refuses it until that clears. A missing
approval refuses nothing, since auto-merge waits for it. To land a PR
the watcher left, review it and run `quest pr land <pr> <sha>`.
