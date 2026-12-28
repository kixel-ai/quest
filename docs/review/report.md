# The report, status, and record

It prints the size and its source, base, and head; the `level`; a `not needed` line when the round skipped the second reviewer; then for each reviewer its
harness, model, and effort, session, round,
an `unchanged` line for a repeated round, or an `accepted` line for a round `quest review accept` repeats, a `usage` line per turn (input tokens, the part read from the prompt cache, and output),
the score, a `recommendation` line when the reviewer would build it another way, the
finding count, then each finding as its number, severity, `path:line`, and title over its
indented body, then `notes` and each note as `- path:line title` over its body, then `earlier` with the last round's head and its findings, each
as its number, disposition, severity, `path:line`, and title over its reason.
After the rounds, `decisions` lists each consequential choice the branch's
rounds flagged unasked (a public API, wire format, or schema beyond the quest's
Plan, a pick between competing designs, or a policy or default shift that no
base quest Plan or writer comment settles; with push access, quest reads the PR's comments,
review bodies, and inline review comments by accounts with write access before
any reviewer runs and gives them to every prompt) as `- <seats> path:line title` over
its body, the seats that flagged it comma-separated (`pick`, `second`). Locations are printed as code spans, so a
whole-file path or a `path:line` stays unambiguous beside the decision title.
Decisions take no number or answer and never fail the review; they stay listed
on later runs in this checkout, `--new` included. Another clone does not know
them, so keep them in a writer PR's `## Review`, which `quest next` holds until a
`Maintainer:` entry settles it. The maintainer settles each. Last
come a `record` line and a `next` line. `--json` prints one object, whose
fields `quest schema review` prints: `disposition`, `done`, `respond`, or `unrecorded` when GitHub does not attest the
round, `recordError`, why recording failed or null, `rounds`, one per reviewer, `tallies`, every reviewer's findings across the
branch's rounds, `level`, `skipped`, `unneeded`, the second reviewer the round skipped or null,
`decisions`, the branch's flagged decisions, `accepted`, the acceptance reason under `quest review accept` or null, `stalled` and
`stallReason`, whether and why the review stopped converging, so a `respond` waits for the maintainer, `record`, where the round went or null, and `next`.

Only GitHub validation is required for attestation. The records uploader
checks the host's ingest token and `GET /ingest/repositories` before posting.
A pass or acceptance with a decision hold tries to flush the choices and
reviewer seats before returning. The upload also includes author access,
and changes to agent rules and merge gates.
Given no PR, `quest review` finds the open PR from the branch into the base,
among the upstream's PRs: the one from the repository the base's remote pushes
to, else the only one from another repository whose pushed head the
checked-out `HEAD` contains, as in a maintainer's checkout of a contributor's
fork PR. On GitHub it first sets the `quest review` commit status on the head,
on the GitHub token (`GH_TOKEN`, `GITHUB_TOKEN`, or `gh auth token`), so push
the head first. It sets `failure` for open findings or `success` for a pass
or acceptance in one write. A passing outcome on a
branch with flagged decisions ends with `, decisions`, as in
`Review: passed, decisions`, which `quest pr status` prints as `decisions pending`
and the land gate accepts as a pass. On a writer's PR it then names the
`Ask first` gates the change trips, as in `Review: passed, asks none` or
`Review: passed, asks pivot+irreversible`: `plan_override`, `pivot`,
`trust_boundary`, and `irreversible`. Each reviewer reports them in `askFirst`,
the report prints them as `ask-first`, and one tripped in any round stays with
the branch's review state in that clone. The suffix is missing when a reviewer
of the head judged none, which attests nothing. `quest pr status --json` gives
them as `reviewRecord.askFirst`, null when unattested.
[`quest pr ready`](../pull-requests.md#land-without-a-pick) leaves a tripped or
unattested gate for a pick. [`quest next`](../pull-requests/next.md) asks the
maintainer about tripped gates and dispatches a fresh review for a missing
writer attestation unless the head is exempt or already picked.
Bot and contributor statuses bind the PR body and omit Ask first gates.
On an orchestrator-decides base, only `trust_boundary` requires a human pick. An older `quest` or `quest-land` reads no review in a status that
names them.
Open findings keep the unsuffixed failure
format. Choices first flagged in a failed round mark the next pass. The land gate still
reads the `Risk <tier>` descriptions an older `quest` set.
The status targets the diff from the head's merge base with the PR's base. The land gate counts it only from
someone who can push, and a failing one blocks `quest pr land` as any
failed check does. A token that cannot push sets none, printing `; status
skipped: <why>` after the record's URL, and the run exits 1.

It queues the run for `quest records flush` and prints `record
<url>`: the PR, its head, base branch, and merge base, its review level, the run's outcome as the status names it, the version of the `quest` that ran it as `rulesVersion`, and each reviewer's round
with its harness, model, effort, seat (`pick` for the first, then `second` on
two-seat levels, with `third` retained for historical records), session, round number, score and rationale, and findings and notes,
each with its file, line, severity, title, and body. A run names the reviewer it did not need as `unneeded`. Deploy the server with migration 0007 before releasing a CLI that sends it. The status's numeric ID orders one person's reviewer sessions in a seat across hosts.
Beside the run go the outcomes of the findings an earlier posted round
raised that this one fixed, refuted, carried forward, or dropped with `--new`.
A carried or dropped finding is marked `superseded`. Each outcome includes its reason,
names the earlier round's session and number and the finding's place in it,
and goes to the PR that held the finding, even after a replacement PR took
the branch. The queue retains failed uploads across checkout removal. Temporary
failures warn through the records log and wait for another `quest records flush`.
A 401 holds uploads until the ingest token changes, and a 403 backs them off from a minute to six hours.
Unserved repositories and permanent refusals are reported and skipped.
No retry writes a GitHub status. A fork's own PR records against the fork
and uploads only when the destination serves it. Without a destination,
the status alone records the run. Without an open PR, Quest prints
`record skipped: <why>`. If the PR changes during review, recording fails.
GitHub refusing the status prints `; status refused: <why>`.

The rounds are saved before the first GitHub request and marked recorded after the last, so a run whose recording
fails or is interrupted repeats a clean round without a reviewer when run again. Reviews of one branch or PR take turns, in
every worktree of the clone: a later one says who it waits for. On `SIGINT`, `SIGTERM`, or `SIGHUP` the
command stops its fetch or reviewers, removes its private checkout and refs, and exits 128 plus the signal's number. The next
review in the clone removes what a killed one left.

The command exits:

- 0 once GitHub attests the round, whatever it found: `next done` or `next respond`
- 1 when the round finished but GitHub does not attest it (`next stop`: no open PR, the PR's own build, a clean lone
  `--harness` run, a status refused or skipped, or a failed recording), and for other failures, such as a reviewer that crashed twice
- 2 for invalid arguments, which another command line fixes
- 3 when refused, as by a dirty checkout, an oversized contributor's body, a provider's content policy, or an acceptance
  whose conditions do not hold, and when too few reviewers could run to fill the level's
  seats, each not installed, logged out, its login
  rejected, forbidden the model (403), at its usage limit, a rate limit, or capacity, or unable to run on this host, or
  failing any other way but a policy refusal once another model was passed over

An error quotes the first and last lines of a failed CLI's stderr, with credentials removed.
A CLI that ends without a result is retried once, then reported by its phase and how it ended. A reviewer named with `--harness`, `--model`, or `--effort` that
cannot run prints its own error, such as
`error: <harness> hit its usage limit; resets <time>`, where `<time>` is the
reset as an ISO 8601 UTC timestamp, or `unknown` when the CLI named none,
`hit a rate limit` for a provider rate limit, `reported <model> at capacity`
for a model the provider has no capacity for, or `gave up retrying a 429, a
usage limit or throttle` for a gateway's 429 Codex gave up on;
otherwise it prints `error: too few level <level> reviewers could run: <model>
<effort> (<error>), ...`.
Through a gateway that pools accounts, such as CLIProxyAPI, the limit is the
pool's: Claude Code shows its "All credentials for model ... are cooling down",
and Codex counts the first 429 it gives up on, which may be the pool's limit or a
throttle, as passing the seat over for a gateway set by
`OPENAI_BASE_URL` or `openai_base_url`, or a custom `model_provider`, ending the
turn rather than sleeping through the pool's Retry-After.
`/quest-review` runs the rounds and marks the PR ready.
