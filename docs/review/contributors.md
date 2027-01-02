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
can diff against one the author has since amended away. A later branch or named review
removes pins for closed PRs once no saved round needs those heads. A closed
PR can reopen or pass its rounds to a replacement, so Quest keeps its log.

Once GitHub reports `MERGED`, the same cleanup removes the log, its checkpoints
and newly unused pins. A queue landing that GitHub reports as `CLOSED` keeps
its log. A live branch, an active review or a chain of replacement reviews
keeps the logs it references. An incomplete read or an outage protects that PR
and its predecessors. Other PRs with confirmed answers can still expire.

If GitHub explicitly reports a repository or PR missing, Quest records when
that PR first went missing in a `.missing.v1.json` file beside its log.
Checkout and installed builds share this record under their existing PR locks.
Another definite missing answer at least 14 days later lets
cleanup remove unreferenced logs and pins, including pins without a log.
An error never counts as a missing answer. A readable answer or a new review
clears the record.

Reviews by the checkout's own build live separately in `review/own/`. Dead
branch pointers go when their log is gone. Pre-v3 logs and pointers and
old flat own logs need 14 days without a write and no lock to expire. Live
pointers and replacement reviews still protect flat logs. Unused SHA-only pins expire two
weeks after the January 1, 2027 switch to per-PR pins (#3103).

Use Git object reads such as
`git show <sha>:<path>` for feedback. On takeover, check out only the SHA that
live `quest pr status <pr>` shows as `security-pass clear` or
`exempt`. A new head or body needs a fresh check. Open a writer-owned replacement
PR from that SHA, copy flagged decisions and their reviewer seats into its
`## Review`, add a [`Supersedes: #<original>`](../pull-requests.md#supersede-a-pull-request)
line, and link it from the original. Leave the contributor's branch untouched.
[`quest takeover`](../pull-requests.md#take-over-a-contributors-pr) does all of it but the flagged decisions.

It takes no `--branch`. `quest review accept <pr>` verifies the PR
and uses its saved rounds without creating a snapshot.
