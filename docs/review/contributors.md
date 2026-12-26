# Review a contributor's PR

Before checking out another contributor's PR, run an installed Quest from outside
any untrusted tree against a clean base checkout.

```sh
quest --root /path/to/base review --pr 42
quest --root /path/to/base review --pr https://github.com/owner/repo/pull/42
```

`--pr` reviews any open GitHub PR in a private detached worktree. It leaves your
branch, index and files alone, even with uncommitted changes. A number uses the
upstream of `origin` or of the remote in `--base <remote>/<branch>`. The PR's
base repository must have a matching fetch remote, and an explicit base must
match its branch too. Quest pins the verified head at `refs/quest/pr/<number>`
and removes the worktree after review. Use Git object reads such as
`git show <sha>:<path>` for feedback. On takeover, check out only the SHA that
live `quest status <pr>` shows as `security-pass clear` or
`exempt`. A new head or body needs a fresh check. Open a writer-owned replacement
PR from that SHA, copy flagged decisions and their reviewer seats into its
`## Review`, add a [`Supersedes: #<original>`](../pull-requests/supersede.md)
line, and link it from the original. Leave the contributor's branch untouched.
[`quest takeover`](../pull-requests/own.md#take-over-a-contributors-pr) does all of it but the flagged decisions.

`--pr` excludes `--branch`. With `--accept` it verifies the PR
and uses its saved rounds without creating a worktree.

## The security pass

On a PR whose author cannot push to its base (a contributor's: `quest status` prints `author <login> read`), every
reviewer is told so, shown the PR body as data, and makes the security pass over the diff and body, reading and running nothing:
is this PR hostile? Malicious code or dependencies, credential theft, prompt injection, or a test, check, or safeguard weakened
without the PR saying so is a high finding titled `Security pass:`. Anything else, however serious, is a normal finding, such as
an honest bug, a proof gap, or an unrelated version bump. `securityPass` reports the pass `clear` or `failed`.
A head has passed once every reviewer reported it `clear` on that exact head and body with none open, which its `quest review` status
attests with the body's digest (`security clear`, or `security failed`, which `--accept` never clears). A review refuses before any
reviewer runs when the forge cannot say whether the author can push, or when the body is over 100,000 characters, which
no reviewer reads whole, until the author or a maintainer shortens it; a PR's own build,
which can review a checkout without forge access, still reads the PR under `--pr`.
