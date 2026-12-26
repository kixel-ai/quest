# Park a blocked draft

A draft that only a person, a machine, or an outside party can move goes stale
while it stays open. Park it to put its waits back in the quest tree without
losing its commits:

```console
$ quest pr park 128
kept parked/m0/export 0123456789abcdef0123456789abcdef01234567
https://github.com/OWNER/REPO/pull/131
queued 89abcdef0123456789abcdef0123456789abcdef
```

It keeps the draft's head on `parked/<quest path>` and opens a `quest-park/*` PR
that changes only the quest: it adds the `## Waiting` and `## Scheduled` items
in the draft's body and those the draft added to its copy of the quest (whose
date replaces the quest's), drops the outside waits the draft had removed as
cleared, and names the commits in `## Plan`:

```markdown
Parked: parked/m0/export @ 0123456789abcdef0123456789abcdef01234567 (https://github.com/OWNER/REPO/pull/128)
```

Anything else the draft changed in the quest, such as a narrower Goal, stays
with the commits. The PR lands as [`quest pr ready` lands
one](../pull-requests.md#land-without-a-pick), or prints `not landed:` and why. The draft and its
`quest/*` branch stay until it lands, so nobody claims the quest meanwhile. Then
`quest-land` closes the draft and deletes the branch, or `quest pr park` does
where the base merges at once. Either leaves a head that moved since. Run it
again on the same draft to finish a run that stopped, to clean up after a PR
that landed later with no `quest-land` watching, or to park newer commits.

It refuses, before writing anything, a PR that is ready, held, from a fork, or
into a branch other than the default one; a draft without `## Waiting`; waits
`quest check` rejects; and a base that GitHub's auto-merge lands later with no
`quest-land` or merge queue. `--quest <path>` names the quest for a draft whose
branch does not; that PR needs a pick.

Once the waits are settled, [`quest start`](../quest-log.md#claim-a-quest) resumes
the commits.
