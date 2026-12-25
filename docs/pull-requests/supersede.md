# Supersede a pull request

A PR that replaces others, such as a contributor takeover, names each on its own line of its description:

```markdown
Supersedes: #128
Supersedes: https://github.com/OWNER/REPO/pull/129
Supersedes: #130 (head 0123456789abcdef0123456789abcdef01234567)
```

Once it lands on the default branch, `quest-land` comments on each open one,
naming the replacement and its commit, and closes it. The replacement's author
needs write access to the repository. Lines in code, other repositories' PRs
and a PR pinned to two different heads are ignored.

With `(head <sha>)`, a PR whose head moved since stays open with a comment
saying so. When the replacement lands from a `quest-park/*` branch of the same
repository, the pinned PR's `quest/*` branch is deleted too, if it is still at
that commit, even when the PR was already closed unmerged. A failure is logged
and skipped, never holding the queue.
