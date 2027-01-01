# Review a contributor's PR

Before checking out another contributor's PR, run an installed Quest from outside
any untrusted tree against a clean base checkout.

```sh
quest --root /path/to/base review 42
quest --root /path/to/base review https://github.com/owner/repo/pull/42
```

Given a PR, `quest review` reads any open GitHub one in a private snapshot. It leaves your
branch, index and files alone, even with uncommitted changes. A number uses the
upstream of `origin` or of the remote in `--base <remote>/<branch>`. The PR's
base repository must have a matching fetch remote, and an explicit base must
match its branch too. Quest pins the verified head at `refs/quest/pr/<number>`
and removes the snapshot after review. It also pins each head it reviewed under `refs/quest/reviewed/`, so a later round
can diff against one the author has since amended away. Once GitHub says the PR closed, a later named review deletes both, but for the heads the PR's next round would diff
against if it reopened: the last that each of its review sessions read, and the last reviewed at all. Use Git object reads such as
`git show <sha>:<path>` for feedback. On takeover, check out only the SHA that
live `quest pr status <pr>` shows as `security-pass clear` or
`exempt`. A new head or body needs a fresh check. Open a writer-owned replacement
PR from that SHA, copy flagged decisions and their reviewer seats into its
`## Review`, add a [`Supersedes: #<original>`](../pull-requests.md#supersede-a-pull-request)
line, and link it from the original. Leave the contributor's branch untouched.
[`quest takeover`](../pull-requests.md#take-over-a-contributors-pr) does all of it but the flagged decisions.

It takes no `--branch`. `quest review accept <pr>` verifies the PR
and uses its saved rounds without creating a snapshot.
