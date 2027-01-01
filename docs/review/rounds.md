# Rounds and findings

```sh
quest review                                  # round 1 against origin's default branch
quest review --responses .tmp/responses.md    # round 2: the new head, with fixes and refutations
quest review 42                               # an open PR, without checking it out here
quest review --base origin/release --new      # a new session against another base
quest review --size S --harness claude         # an S PR, with no record in its body, that only Claude reviews
quest review --branch quest/m1/foo --responses .tmp/responses.md  # a detached checkout of that branch's head
QUEST_USER_ASKED=1 quest review accept 42 --reason "Out of scope." --user-asked      # the findings the user picked to accept
quest review range --base v1.2.0 --head v1.3.0 --seat claude/claude-opus-5-6/high  # an audit that records nothing
```

`quest review`, `quest review accept`, and `quest review range` each take only their own flags, after their name.

`--size` may match or raise the [review floor](seats.md). A smaller request exits 3 and names the source
that set the floor. Omitting the flag keeps the highest level already used for this PR.

Every turn reviews only the branch's own change, from the merge base of `HEAD`
with the base's tip, so a branch behind its base draws no findings on code the
base gained since, which a diff against its tip shows as reverted.
The first round explores the change once. Each reviewer gets the range and a file
of its diff, written with flags that keep the checkout's config and the head's
`.gitmodules` and `.gitattributes` from hiding a change, the base's agent instructions for the
subdirectories it touches, and any earlier findings and responses up front.
What stays the same across PRs goes in the system or developer instructions instead, where the
prompt cache keeps it from one review to the next: Quest's shared review rules
(`packages/cli/assets/REVIEW.md`), the rating scales, the base's root `AGENTS.md` and `CLAUDE.md`, and its
`REVIEW.md`, if any (which adds to the shared rules and takes precedence). They
also ask the reviewer to name each contract the change alters and search past
the diff for the dependents left on the old one, bound its searches, and keep its
progress through a context handoff. `codex exec --output-schema`
reads the change and reports the verdict in the same turn. Claude Code runs
`/code-review <effort> <merge-base>...HEAD`, which Claude Code (2.1.261 or later) runs in a sub-agent given the
same instructions, then reports in the same session without reading the change again. Both must confirm they reviewed this head.
Quest rejects empty output and JSON verdicts with missing, invalid or negative
confirmation or a zero score without a high or medium finding. Only an explicit `reviewed=false`
lets another reviewer take over for an incomplete verdict. The local `skipped` line
and `--json` skip detail include the refusal rationale when supplied. Nonempty prose and
other schema errors get one repair turn in the same session. That turn must
confirm review under the same rule and preserve any refusal.
Each review includes a score from 0 to 10 for how ready the
head is to land and one sentence on why: 10 lands as is, 9 leaves only low mechanical nits, 7 to 8 lands after the
findings are fixed, 4 to 6 needs rework, and 0 to 3 is the wrong approach.
Notes never lower the score. A reply without a valid score fails like any
malformed reply. Each finding is high, medium, or low severity, and its body
ends with the fix the reviewer recommends. A high or medium finding holds the
head until a round settles it or the maintainer accepts it. A low one is a
note, printed and recorded for the author to take or leave, never numbered,
answered, or carried to a later round, so a round with only notes passes the
head, unless it scores 0, which counts as no review. A reviewer that would
build the change another way reports that approach as its recommendation, which
informs the author's choice but holds nothing. A score of 9 or 10 with a medium or high finding is invalid.
A clean review passes at any score above 0. Later rounds take `--responses`,
the author's fixes and refutations, required after a round with open findings.

Each round with open findings prints `next respond`, and the writer fixes or
refutes them. Once the review stalls it prints `next escalate` with the reason
instead: the writer stops and asks the maintainer to change the approach, accept
the findings, or drop the PR. Where GitHub does not attest the round, `next stop` gives the same reason and advice. A review stalls after 3 consecutive failing review attempts on the PR, across hosts, seats, harness failovers, level changes, and fresh sessions, or when a finding is carried through 2 more rounds. Replayed unordered attempts and duplicate status uploads do not add rounds. Only a passing review, an attested acceptance, or a comment by an account with write access resets the count. `--new` and a fresh local session preserve it. A token without write access reads no comments, so on a fork PR only a passing review or a maintainer's comment or attested acceptance restarts it. Nothing locks: an attested round still exits 0 with the usual failing status, and
another round or an acceptance runs without a flag to unlock it. [`quest next`](../pull-requests.md#plan-the-next-actions)
asks for the same PR as `review_stall`.

With an ingest token, Quest keeps the highest level any host posted for the PR, so
a fresh clone never reviews it lower. Only runs with verified push access for
the repository ID count. One request reads both that and the PR's writers. A
host that sets neither `QUEST_INGEST_URL` nor `ingest.json` uses local history alone. When
`QUEST_INGEST_URL` is set without a token, or the request times out, loses its connection,
or returns HTTP 5xx, 429 (rate limited) or 403 (a repository Kixel Quest does not serve, or one the
token's holder cannot push to), Quest warns and does the same. Other
failures, including any other HTTP 4xx, invalid configuration and malformed
results, stop the review.

The same answer carries what other hosts' reviews of the PR settled and left open.
A round drops this clone's findings that another host settled, and also settles those the
latest run on another host left open, posting each outcome to the round that raised
it. When either changes the list, the round first stops and prints every open
finding with its new number, and takes `--responses` only once it has. `quest review accept`
takes none of the other host's findings.

### Resetting a review

`--new` starts over and discards open findings, including those from other hosts.
In an agent session this exits 3 if any findings are open or the saved log cannot be read. Fix or refute them with
`--responses`. Only when the user explicitly asks to discard them may the agent run
`QUEST_USER_ASKED=1 quest review --new`. A person running the command directly in a shell
needs no prefix. A clean review or an unrelated pre-PR branch review needs none either.

On a contributor PR, `--new` cannot discard a `Security pass:` finding on the current head
while the reviewer that raised it is listed at this level on the host, even with the prefix or
`--harness`. Findings from other hosts have no recorded head, so the same rule applies.
Fix the issue on a new commit or answer with `--responses`.

If that reviewer is absent from the host's ladder, or a foreign finding has no title
or an unsupported reviewer, the user can authorize a full reset as above. This also
works when an unreadable finding blocks responses to other security findings in the same review.

### Settling earlier findings

The first seat's next round settles every open finding, the second's included. One it keeps
open still counts for the reviewer that raised it, and the report ends its line
with `(raised by codex second)`. On a contributor's PR, only the reviewer that
raised a `Security pass:` finding settles it, whatever seat it sits in, so no
reviewer dismisses a threat another found; both run every round
there. If the reviewer is missing, add it to this level in `models.json`, switch
hosts, or follow the [reset instructions](#resetting-a-review).

Every
prompt lists the findings the branch settled without a fix, those refuted and
those the maintainer accepted, with their reasons, so no reviewer reports them
again, but never a `Security pass:` one; `--new` keeps that list. A later round starts a fresh CLI session and checks only
what changed since the last round's head and its findings (with
earlier finding descriptions in the prompt) when nothing but the head changed: the same
model, effort, and base, a merge base the last round's covers, as when the base moved on,
the same applicable `AGENTS.md`, `CLAUDE.md`, shipped shared review rules, and `REVIEW.md`,
and the last round's head still in the clone, which an amend and a prune can remove.
Otherwise it starts a new review session that audits the whole change and still weighs the
responses. A round that would check the head the last round reviewed — or, on a local branch
or verified writer PR, a clean rebase or base merge whose raw
diff from its merge base is identical (with matching instructions and `REVIEW.md`) — when that
round found nothing, runs no reviewer and repeats that round, marked `unchanged` (contributor
PRs always run a fresh security pass on any moved head). Only rounds saved in this
clone can repeat. A pass that skipped its second seat repeats without it.
A refutation stands only
when it cites evidence the reviewer can check. Findings are numbered across the
reviewers, in the order the round printed them. The prompt numbers the last
round's findings, and the reply settles each by its number as fixed, refuted,
or still open, with a one-sentence reason; a reply that skips or repeats one,
or keeps more open than it reports, fails like any malformed reply. A first
round's schema has no such list. A seat that settles findings gets
`--responses`; one that settles none is never shown them. The clone keeps a log of completed runs per PR in its common Git directory.
A checkout of that PR continues the rounds of a review that named it. If a run stops
before every required reviewer finishes, the completed seats wait in a separate
checkpoint. The previous findings stay open, even during a `--new` run.
An acceptance enters the log only after GitHub attests it. A takeover replacement starts its own writer review. Before a PR opens, checkout reviews use the branch name.
A review given its PR never inherits a same-named local branch's state.
`--new` starts new review sessions, but continues each reviewer's tally of its findings
on the branch, less those it drops unsettled, unless the saved state is one this
quest cannot read.
`--branch` names the branch instead of the checked-out one, which a detached
`HEAD` requires, such as a checkout of a branch another worktree holds, so its
rounds continue that branch's session.
