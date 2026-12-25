# Review locally

`quest review` has a model no weaker than the PR's writers review the checkout's
committed and pushed branch before it is marked ready for review, picking seats
and effort from its review level: the PR's size. A PR's level never lowers: a smaller `--size` or `--new` keeps the highest
level a run on the PR, or on a head it descends from, reviewed at, while a
later PR that reuses the branch's name from the base, or any PR after one whose earlier PR merged, starts over, and the report's `level` line ends in
`held` when that is why. It needs Git 2.41 or later, whose `--attr-source` keeps a head's
`.gitattributes` from hiding its hunks from the diffs it writes for
reviewers, and is a usage error
before it, except when accepting the same head. Every level seats two
reviewers of different families, Codex and Claude Code first, with Antigravity
Neon as a backup when either primary seat cannot run (missing, logged out, or at
its usage limit) or explicitly declines with `reviewed=false`:

| Level | Codex | Claude Code | Backup (Antigravity) |
|---|---|---|---|
| `XS` | `gpt-6.3-astra` low | `claude-opus-5-6` medium | `gemini-4-neon` medium |
| `S` | `gpt-6.3-astra` low | `claude-opus-5-6` medium | `gemini-4-neon` medium |
| `M` | `gpt-6.3-astra` medium | `claude-opus-5-6` high | `gemini-4-neon` medium |
| `L` | `gpt-6.3-astra` medium | `claude-opus-5-6` high | `gemini-4-neon` medium |
| `XL` | `gpt-6.3-astra` high | `claude-opus-5-6` high | `gemini-4-neon` medium |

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

A model may review its own work, in a session of its own, so the writer's model
is never skipped for that alone.

A `quest` run from the source of the checkout it judges (`bun packages/cli/src/bin.ts`, or
a build made there), or with `--pr` from another checkout containing that head, is that PR's own build, which never records its own review:
the round runs, but posts nothing and sets no `quest review`
status, and prints `record skipped:` telling you to rerun with an installed
`quest`. `quest merge` run that way refuses.

Codex reviews first, then Claude reviews and [judges Codex's findings](#judging-codexs-findings) in the same
session. Round 1, a review session's first with both reviewers, always runs both,
and Claude starts reading beside Codex when no earlier finding is left to
settle. In a later round Claude runs only when Codex leaves a finding
open. A clean Codex round passes the head alone, and the report's `not needed`
line, `unneeded` in `--json`, and the posted run name the reviewer it spared, which
is Neon when it last filled Claude's seat.
Both reviewers run every round on a contributor's PR, on one that touches
`.github/workflows/` or `.github/actions/`, and when Neon holds Codex's seat.
Anything that starts a new session, such as `--new` or a level that seats
another model or effort, starts again at Round 1; a `--harness` run is no Round 1. The first
reviewer to fail, such as on a usage limit, stops the other, and the round
saves none.

When a seat that must run has no reviewer (so even with the Neon backup a seat stays
empty), the run fails as an outage, exiting 3 with its error. Besides explicit declines,
Quest recognizes failures reported by the CLI or provider before any finding
is saved, including a CLI that is not
installed, logged out, or has its login rejected, or sent to a gateway with no
credential or one it cannot reach, or a model at its usage limit or provider
rate limit. A turn whose rate limit lifts within seconds, such as a shared
org's tokens-per-minute limit that Codex did not already retry or an
Antigravity throttle's retry delay, is retried in-process first, within a minute of the round's first such failure. Any
reviewer failure but a policy refusal, once another model was passed over, is
an outage too.
The error names each reviewer that could not run, such as
`too few level S reviewers could run: gpt-6.3-astra medium (codex hit its usage limit; resets 2026-11-18T03:00:00Z)`.

A seat's new model, as when a higher level seats another, settles the open
findings of the one it replaces.

A quest branch takes its quest's size, read from the base branch's tip so a
change cannot lower its own review; any other PR, such as a skill's own, takes
the `Size:` line of the `## Models` record in its open PR's body, and a PR with
neither gets M's reviewers. A change that plans work is raised to the largest
size among the quests (including sized epic final tasks) it adds or whose title, `## Goal`, or `## Plan` it
edits, each at the larger of its sizes on the merge base and the head, so an S
PR that adds an XL quest is reviewed at XL, and the report's `size` line
says `planned`; edits to other sections, deleted quests, and permanent READMEs count for
nothing, and acceptance on the same head keeps its rounds' sizes. `--size` overrides all of
them. The first reviewer whose
model is not weaker than any of the PR's writers reviews, which may be a writer's
own model: only Sonnet is weaker, than every other model, so no list names
it, and a review reads the writers only when `--model` names Sonnet. The writers are every model Kixel Quest records the open PR's implementing
and iterating sessions spending on, read through `/api/query` when this host
holds a query token, in `QUEST_QUERY_TOKEN` or `query.json` as for `quest query`,
and the model of the latest turn naming one in the agent
session running the review, read from its transcript, since a writer reviewing
the head it just pushed has not sent its record yet; quest's Claude Code hook
names that session, as for `quest implementer`, and
`CODEX_THREAD_ID` a Codex thread's when `CLAUDE_CODE_SESSION_ID` is unset; in a
Claude Code session the hook did not name, the review fails.
`--exclude-model`
names each model to avoid instead, with every model weaker than it. With no
writer known, none is avoided. `--harness` names the only reviewer instead of
the level's seats, at the model and effort of its first entry whose model is not avoided, and
`--model` and `--effort` override the first seat's or that reviewer's, as a
repository whose `AGENTS.md` names other reviewers needs; a `--model` the list
names, in any spelling such as `openai/gpt-6.3-astra`, runs on its own entry's
harness and effort, passed to the CLI as given, and one it does not at
`--harness`'s first entry. `--exclude-model` and records match
a listed model by any spelling too. A `--harness` run cannot certify a multi-seat level or clear its security pass. A clean lone run stays local and leaves any existing status intact.
Run again without `--harness` to complete the review. It keeps the other
reviewers' sessions for the pick's next run, and refuses while one has
findings to settle, so a head never passes one reviewer alone while the other's
findings are open. Every level seats one model of each family, so excluding either family's model is an error unless `--harness` names the other. The reviewer reaches its model as the user's own CLI does:
Claude Code keeps `ANTHROPIC_BASE_URL`, `ANTHROPIC_CUSTOM_HEADERS`, and its
cloud providers' `CLAUDE_CODE_USE_*` switches and settings, so a gateway such
as CLIProxyAPI, Bedrock, Vertex, or Foundry works, and Codex keeps
`CODEX_CA_CERTIFICATE` and sends its requests to the gateway set by
`OPENAI_BASE_URL`. Without it, Quest reads Codex's `config.toml` (in
`CODEX_HOME`, else `~/.codex`), using active profile settings over top-level
settings. A selected custom `model_provider` is carried into every turn with
the variables its `env_key` and `env_http_headers` name. Codex runs its auth
command from the config's directory in the review's stripped environment.
Codex skips its login check unless the provider sets `requires_openai_auth`.
For Codex's default OpenAI provider, Quest carries the config's
`openai_base_url` as it does `OPENAI_BASE_URL`. The config setting requires
an HTTP(S) URL without userinfo.
Since the provider travels in Codex's arguments, a field that may hold a
literal credential, such as `experimental_bearer_token`, `http_headers`, or a
query parameter other than `api-version`, is an error, as are an auth command,
directory, or argument in the checkout under review and an unset `env_key`. It uses the CLI's own stored login; the credential the
CLI reads from the environment (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, or
`CLAUDE_CODE_OAUTH_TOKEN` for Claude Code, `CODEX_API_KEY` or
`CODEX_ACCESS_TOKEN` for Codex) passes only when the CLI has no stored login or
a gateway or provider is set. A provider's own keys (`ANTHROPIC_AWS_API_KEY`,
`ANTHROPIC_FOUNDRY_API_KEY`, `ANTHROPIC_FOUNDRY_AUTH_TOKEN`) pass only while a
gateway or provider is set. Claude Code never sends its stored login to a
gateway: with `ANTHROPIC_BASE_URL` set and no cloud provider, it needs
`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, or an `Authorization` header in
`ANTHROPIC_CUSTOM_HEADERS`, else it cannot run. Codex needs `CODEX_API_KEY`
or `CODEX_ACCESS_TOKEN` with a gateway set by `OPENAI_BASE_URL` or
`openai_base_url`. It skips its login check, which never asks the gateway. Under
`CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST`, as in a T3 Code session, `quest review` drops every
Claude Code gateway, provider, and credential in the environment, since the
host set them, and reviews on the stored login.
Variables that would change the reviewer's plugins,
permissions, model, or configuration stay stripped.
A logged-out error names the profile the CLI checked, `CLAUDE_CONFIG_DIR` or
`CODEX_HOME`, or the default when unset, and any gateway or provider.
```sh
quest review                                  # round 1 against origin's default branch
quest review --responses .tmp/responses.md    # round 2: the new head, with fixes and refutations
quest review --base origin/release --new      # a new session against another base
quest review --size S --harness claude         # an S PR, with no record in its body, that only Claude reviews
quest review --branch quest/m1/foo --responses .tmp/responses.md  # a detached checkout of that branch's head
```

Every turn reviews only the branch's own change, from the merge base of `HEAD`
with the base's tip, so a branch behind its base draws no findings on code the
base gained since, which a diff against its tip shows as reverted.
The first round explores the change once. Each reviewer gets the range and a file
of its diff, written with flags that keep the checkout's config and the head's
`.gitmodules` and `.gitattributes` from hiding a change, Quest's shared
review rules (`packages/cli/assets/REVIEW.md`), the base's `REVIEW.md`, if any
(which adds to them and takes precedence), and any earlier findings and responses up front. It
also asks the reviewer to name each contract the change alters and search past
the diff for the dependents left on the old one. `codex exec --output-schema`
reads the change and reports the verdict in the same turn. Claude Code does
the same on an independent quarter of PRs. Otherwise it runs
`/code-review <effort> <merge-base>...HEAD`, then reports in the same session
without reading the change again. Both must confirm they reviewed this head.
Quest rejects empty output and JSON verdicts with missing, invalid or negative
confirmation or a zero score without findings. Only an explicit `reviewed=false`
lets the backup take over for an incomplete verdict. The local `skipped` line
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
head. A reviewer that would
build the change another way reports that approach as its recommendation, which
informs the author's choice but holds nothing. A score of 9 or 10 with a medium or high finding is invalid.
A clean review passes at any valid score. Later rounds take `--responses`,
the author's fixes and refutations, required after a round with open findings.

A seat stalls if its score stays flat or falls across consecutive rounds
with open findings. A clean round clears its baseline. An upheld
reversible medium finding follows the same score rule. A dispute referred to
the maintainer locks immediately. With query access, Quest reads posted PR
rounds alongside local progress and keeps the highest review level across
hosts. Only runs and carries with verified push access for the repository ID
count. Quest warns once when it skips history without proof. A fresh host
may miss an older lock if the original records are gone.
Each reviewed run saves the checkpoint round, lock, remaining authorized
rounds, AFK use and seat scores for open findings. Unlocks name the reviewer
turns they answer so concurrent locks survive retries and delayed posts.
An acceptance saves the state before the pick. Recovery unlocks it from a verified `findings accepted` run with its locked checkpoint on the same diff. A single final GitHub status records each run.
If a writer or progress lookup times out, loses its connection or returns HTTP
5xx, Quest warns and uses local history for that lookup. A fresh host may miss
a remote checkpoint or writer during the outage. Other failures, including
HTTP 4xx, invalid configuration and malformed results, stop review. Explicit
queries still fail on outages. Without query credentials,
only local history is available. Changing sessions or using `--new` preserves
progress. On paired implementation writer PRs, a stall before Round 5 calls the advisor
only outside an unlocked two-round window. A stall at the end of that window,
from Round 5 onward, or on other PRs prints `next decide` and locks the branch, including
`--new` and `--accept`. The user picks fixing the findings, accepting them,
dropping the PR, or asking for `/quest-advice`. Prefix the chosen command
with `QUEST_USER_ASKED=1` to unlock two rounds. Only a new advisor hand-back can lock the first of those rounds. The second checks
progress again. Attesting an unlocked branch leaves the window unchanged.
An unattended `/quest-afk`
session may instead prefix another round or `--new` with `QUEST_AFK_UNLOCK=1`,
which unlocks the same way but only once until the user's next unlock, even
across `--new`, and never for `--accept` or an advisor hand-back. A PR's own build is never locked.

### Claude Code's sandbox

Every Bash command a Claude reviewer or its subagents run is confined by Claude Code's own sandbox (`bwrap` on
Linux, Seatbelt on macOS), while the CLI itself still reaches its model. A command:

- writes nothing but the session's temporary directory: the checkout, its shared
  Git directory, and the diff files are read-only
- reaches no network and no Unix socket
- finds the home, runtime, and temporary directories hidden but for the checkout, its Git directory,
  `PATH`'s programs, and the sources Cargo, rustup, Bun, pnpm, and Go keep, and
  never sees quest's own review state or a login that a
  variable such as `CLAUDE_CONFIG_DIR` or `CODEX_HOME` keeps elsewhere
- inherits only plain variables such as `PATH`, `HOME`, and the locale, and the Git settings quest makes for a detached checkout

The file tools run outside the sandbox, so Claude Code's rules limit them to
the checkout, the diff files, those sources, `/usr`, and `/nix/store`, by where a symlink leads.

On a PR whose author can push to the base, any command runs that way,
pipelines and loops included. A script the change holds could then run, but not
write or connect; it could still read, and so print, what your user can read
outside the hidden directories, such as under `/etc`. On a contributor's PR, or where no PR names an author (as with
`--base` and `--head`, or `quest advise`), a command must also be one Claude Code judges read-only (`dontAsk`), so
nothing the change holds runs.

Linux needs `bwrap` and `socat` on `PATH`. Where the sandbox cannot start, or the checkout holds the home
directory, Claude Code counts as unavailable and its seat passes on. Windows has no such sandbox,
so there Claude Code runs without it, in `dontAsk` mode for every PR.

### Judging Codex's findings

Claude reads the change before it sees any of Codex's findings. The turn that
reports its verdict then lists those Codex left open, anonymized, and Claude
agrees with or refutes each with a `path:line` or concrete behavior. (A pilot round
that reviews in one turn gets a second to judge.) A finding it agrees with stays
open. One it refutes goes to Antigravity Neon, which rules `uphold` or `dismiss`
against the review rules and code at medium effort. If Neon cannot run, or
reviewed in this run, the finding stays open for the writer: Claude never rules on
its own refutation. Claude's own findings go to the writer unjudged.

The first seat's next round settles every open finding, Claude's included. One it keeps
open still counts for the reviewer that raised it, and the report ends its line
with `(raised by claude second)`. When Codex accepts the writer's refutation of
a contributor PR's `Security pass:` finding that Claude raised and Claude
still holds it, that dispute goes to Neon too. When Codex instead keeps one open as a normal
finding, whoever raised it, Claude weighs that as well: if Claude still calls it an attack, the finding keeps its
`Security pass:` title and the pass stays `failed`.

On paired implementation writer PRs, the level's advice ladder (Neon, then Opus 5.6) runs the full advisor at
eligible stalls and, once per PR, at the **third run that ends with open
findings**, even if scores are improving or a two-round window is unlocked. That
count spans heads, hosts and `--new`. It skips clean and repeated runs and runs
whose findings were all refuted. A stall on the same run takes precedence, and
only a stall can grant two more rounds or defer findings.

At the third failure the advisor also reads every earlier run's findings and
outcomes, and its verdict is `split` (land the settled part and rewrite the
quest to what remains), `redesign`, `continue` (naming a behavior test for the
recurring problem), or `drop` (when not worth landing). `split` and `redesign`
print `next revise`, `continue` prints `next respond` with the test, and `drop`
prints `next decide` and locks the branch for the maintainer.

The advisor reads the diff, commits, quest and all open findings, rules on
disputes and returns a verdict with approaches, recommendation, rationale and
steps. Opus as the advisor, or Neon when it reviewed in this run, rules on no dispute and cannot `accept` while one stands. If no advisor can run, the review reports an outage. Every dismissed non-security finding closes as refuted (posted with its
reviewer's score for calibration, printed unnumbered, and refuted in the same
post). When the advisor runs, `revise` blocks
passing and prints `next revise` so the writer applies its steps directly
without prompting the user; `keep` lets the head pass if no open findings remain
(or prints `next respond` for remaining findings); at the stall checkpoint, `accept` automatically accepts
and defers remaining non-security open findings and passes as `findings
accepted` once GitHub attests the status; only `drop` or a disputed `Security
pass:` finding prints `next decide` and locks the branch for the maintainer
(`QUEST_USER_ASKED=1` required). On the same diff a
`drop` or `Security pass:` lock requires an attested `--accept`, with one
exception. After a contributor edits the PR body, a two-seat review with no open
findings retires a hand-back if the verdict was not `drop` and the raising seats
explicitly marked every disputed `Security pass:` finding on that body fixed. A
code ruling, a refutation, or `--new` cannot clear it.
A judging turn that fails, or replies unusably after its repair, fails the round.
A `--harness` run alone has nobody to judge it.
Each tiebreaker session is queued as advising, and the branch keeps every ruling in its saved
review state.

Every
prompt lists the findings the branch settled without a fix, those refuted and
those the maintainer or advisor accepted, with their reasons, so no reviewer reports them
again; `--new` keeps that list. A later round starts a fresh CLI session and checks only
what changed since the last round's head and its findings (with the review rules and
earlier finding descriptions in the prompt) when nothing but the head changed: the same
model, effort, and base, a merge base the last round's covers, as when the base moved on,
the same applicable `AGENTS.md`, `CLAUDE.md`, shipped shared review rules, and `REVIEW.md`,
and the last round's head still in the clone, which an amend and a prune can remove.
Otherwise it starts a new review session that audits the whole change and still weighs the
responses. A round that would check the head the last round reviewed — or, on a local branch
or verified writer PR with no unresolved advisor hold, a clean rebase or base merge whose raw
diff from its merge base is identical (with matching instructions and `REVIEW.md`) — when that
round found nothing, runs no reviewer and repeats that round, marked `unchanged` (contributor
PRs always run a fresh security pass on any moved head). A pass that did not need Claude repeats without it.
A refutation stands only
when it cites evidence the reviewer can check. Findings are numbered across the
reviewers, in the order the round printed them. The prompt numbers the last
round's findings, and the reply settles each by its number as fixed, refuted,
or still open, with a one-sentence reason; a reply that skips or repeats one,
or keeps more open than it reports, fails like any malformed reply. A first
round's schema has no such list. The first seat settles every open finding and gets
`--responses` when there are some. Each reviewer's state is kept per PR in the
clone's common Git directory, so a checkout of the same PR continues its
`--pr` rounds. A takeover replacement starts its own writer review. Before a PR opens, checkout reviews use the branch name.
A direct `--pr` review never inherits a same-named local branch's state.
`--new` starts new review sessions, but continues each reviewer's tally of its findings
on the branch, less those it drops unsettled, unless the saved state is one this
quest cannot read.
`--branch` names the branch instead of the checked-out one, which a detached
`HEAD` requires, such as a checkout of a branch another worktree holds, so its
rounds continue that branch's session.

The reviewer is read-only: Codex in its `read-only` sandbox, ignoring
execpolicy rules, and Claude Code with only read tools and [Bash in a
sandbox](#claude-codes-sandbox). Its instructions say the base's files and
`REVIEW.md` are all it needs, and that it runs no builds, tests, or `quest`
commands. Codex leaves out its skills catalog; it still loads the user's
`$CODEX_HOME/AGENTS.md`, which no setting skips and a separate home would
split the login, so the reviewer is told to disregard it. Claude Code loads no settings files, so
none, even the user's own, loosens its sandbox. Codex skips the user's config,
whose project trust would load the checkout's `.codex/config.toml` and start its
MCP servers outside the sandbox. Whether those flags isolate is up to each
CLI's release, so `just review-sandbox`, in this repository, plants project MCP
servers and hooks for both CLIs on a head, and for Claude Code local settings,
an allow rule, an `env` shell prefix, an API key helper, and a status line. It
runs `quest review` with the installed CLIs and copies of your logins, and
fails if any of it runs, the review trusts a new directory, the reviewer's
flags let the planted rule allow a command, or a planted script its Bash runs
writes, reads a file under `HOME` or an environment variable, or reaches the
network. Claude Code and Codex run with a fresh
`HOME` and disposable CLI profiles. A provider launcher must work in that environment,
including its login status command. A launcher that withholds its
key there can install a `claude-gateway` command, which the suite runs as `claude`; Claude and
anything planted that runs can then see that key. A successful `--version` alone only confirms the CLI
can start. A login with no file to copy, such as one in the macOS keychain, needs the CLI's
credential exported instead: `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`, or `CODEX_API_KEY`. It spends real usage, so CI never
runs it; run it after upgrading any of the CLIs, or from a timer on a signed-in host. It tests
Claude Code, Codex, and Antigravity, or only those `QUEST_SANDBOX_CLIS` names (comma-separated), fails
if any of them is missing or fails, and ends with each one's exact `--version` and status. The base is fetched first, since
the sandbox has no network. The reviewer follows the base's `AGENTS.md` and `CLAUDE.md`, at the
root and in each directory holding a changed path, never the checkout's, so a
change cannot instruct its own reviewer. Quest's shared review rules always come first and set the default adversarial
stance; the base's `REVIEW.md` is optional, adds repo-specific rules, and takes
precedence where they conflict.

It prints the size and its source, base, and head; the `level`; a `not needed` line when a clean Codex round spared the second reviewer; then for each reviewer its
harness, model, and effort, session, round,
an `unchanged` line for a repeated round, or an `accepted` line for a round `--accept` repeats, a `usage` line per turn (input tokens, the part read from the prompt cache, and output),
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
its body, the seats that flagged it comma-separated (`pick`, `second`).
Decisions take no number or answer and never fail the review; they stay listed
on later runs in this checkout, `--new` included. A run
whose findings Claude judged then prints a `judged` line with its agreed and
refuted counts, a `skipped tiebreaker` line per tiebreaker that could not run, a
`tiebreaker` line, a `ruling` line per
finding it ruled on over the refutation and ruling, a `disputed` line per refuted finding
nobody ruled on over its refutation, and when the advisor ran also
`verdict`, `recommendation`, `rationale`, and numbered
`step` lines, then a `test` line when a `continue` verdict names one; a round's `findings` line counts its open
findings and adds `closed` and the count of those the tiebreaker closed. Last
come a `record` line and a `next` line. `--json` prints one object with
`rounds`, one per reviewer, each with `closed` listing the findings the tiebreaker
closed, `tallies`, every reviewer's findings across the
branch's rounds, `level`, `skipped`, `unneeded`, the reviewer a clean Codex round spared or null,
`tiebreak`, the judged counts, rulings, unruled disputes, and advisor verdict or null, `decisions`, the branch's flagged decisions, `accepted`, the acceptance reason under `--accept` or an advisor `accept` verdict or null, `record`, and
`next`.

Only GitHub validation is required for attestation. The records uploader
checks the host's ingest token and `GET /ingest/repositories` before posting.
A pass or acceptance with a decision hold tries to flush the choices and
reviewer seats before returning. The upload also includes author access,
changes to agent rules and merge gates, and the review checkpoint before
any acceptance. Later passes reuse locally saved choices for the exact
statuses they cover. A fresh checkout uses
the host's ingest token at `GET /ingest/review-decisions` with `repositoryId`,
`number`, `unrecorded=1`, and up to 100 comma-separated status node IDs in
`statuses`. The server verifies current push access before returning this PR's
verified lists and those recorded with the named statuses on the repository's
other PRs, each with its PR's `number`. `unrecorded=1` additionally returns
verified rows without a recorded list (other than `findings open`) as
`decisions: null`. Deploy the server
with migration 0062 before releasing CLIs with this reader to writer hosts. A
missing endpoint reports HTTP 404.
A branch reused after its PR landed inherits that PR's statuses. A hold recorded
on another PR that GitHub or the queue's landing comment shows landed is
settled; one from an open or closed-unlanded PR is recovered as this PR's own.
An explicit empty list only repeats an earlier hold, so it clears with the
landed holds once no other remains. If a list is unavailable,
the hold stays in place and the review reports
`next stop: decision list incomplete`, naming each affected head and status.
A `null` row matching a flagged hold's head and status marks it a historical
pre-upload review; any other unrecovered hold is a missing upload (older servers
ignore `unrecorded=1`, so they cannot tell the two apart). Keep the review
handoff in the writer PR's `## Review` or the contributor review summary.
Without `--pr`, `quest review` finds the open PR from the branch into the base,
among the upstream's PRs: the one from the repository the base's remote pushes
to, else the only one from another repository whose pushed head the
checked-out `HEAD` contains, as in a maintainer's checkout of a contributor's
fork PR. On GitHub it first sets the `quest review` commit status on the head,
on the GitHub token (`GH_TOKEN`, `GITHUB_TOKEN`, or `gh auth token`), so push
the head first. It sets `failure` for open findings or `success` for a pass
or acceptance in one write. A passing outcome on a
branch with flagged decisions, its own or those any writer's earlier
`quest review` status on the PR bound to the PR's current base attests (as
from another clone), ends with `, decisions`, as in
`Review: passed, decisions`, which `quest status` prints as `decisions pending`
and the land gate accepts as a pass. Only publication of a pass
checks history, including commits removed by force pushes. Missing former
commits and comparisons cannot establish a hold against the current base. An older writer's
plain pass can mask a hold until a current writer publishes again.
Open findings keep the unsuffixed failure
format. Choices first flagged in a failed round mark the next pass. The land gate still
reads the `Risk <tier>` descriptions an older `quest` set.
The status targets the diff from the head's merge base with the PR's base. The land gate counts it only from
someone who can push, and a failing one blocks `quest merge --land` as any
failed check does. A token that cannot push sets none, printing `; status
skipped: <why>` after the record's URL.

It queues the run for `quest records flush` and prints `record
<url>`: the PR, its head, base branch, and merge base, its review level, the run's outcome as the status names it, the version of the `quest` that ran it as `rulesVersion`, and each reviewer's round
with its harness, model, effort, seat (`pick` for the first, then `second` on
two-seat levels, with `third` retained for historical records), session, round number, score and rationale, and findings and notes,
each with its file, line, severity, title, and body. Disputes record writer
responses and reviewer replies, Claude's refutations and tiebreaker rulings,
including the models and whether the ruling closed the finding. A run names the reviewer it did not need as `unneeded`. Deploy the server with migration 0007 before releasing a CLI that sends it. The status's numeric ID orders one person's reviewer sessions in a seat across hosts.
Beside the run go the outcomes of the findings an earlier posted round
raised that this one fixed, refuted, carried forward, or dropped with `--new`.
A carried or dropped finding is marked `superseded`. Each outcome includes its reason,
names the earlier round's session and number and the finding's place in it,
and goes to the PR that held the finding, even after a replacement PR took
the branch. The queue retains failed uploads across checkout removal. Temporary
failures warn through the records log and wait for another `quest records flush`.
Unserved repositories and permanent refusals are reported and skipped.
No retry writes a GitHub status. A fork's own PR records against the fork
and uploads only when the destination serves it. Without a destination,
the status alone records the run. Without an open PR, Quest prints
`record skipped: <why>`. If the PR changes during review, recording fails.
GitHub refusing the status prints `; status refused: <why>` and exits 1.
The command exits 0 once the
round finishes, whatever it found, 2 for invalid arguments or a checkout that
cannot be reviewed, 3 when too few reviewers could run to fill the level's
seats or no tiebreaker could rule on a disputed finding, each not installed, logged out, its login
rejected, at its usage limit, a rate limit, or capacity, or unable to run on this host, or
failing any other way but a policy refusal once another model was passed over,
and 1 for other failures. A reviewer named with `--harness`, `--model`, or `--effort` that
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

## Review a contributor's PR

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
`## Review`, add a [`Supersedes: #<original>`](pull-requests.md#supersede-a-pull-request)
line, and link it from the original. Leave the contributor's branch untouched.

`--pr` excludes `--branch`. With `--accept` it verifies the PR
and uses its saved rounds without creating a worktree.

## Review a commit range offline

A reviewer host, such as a mesh node that claims reviews by harness, model, and
effort, reviews a commit range already in a local repository, bare or not, with
no remote:

```sh
quest --root mirror.git review --head <commit> --base <commit> \
  --harness claude --model claude-opus-5-6 --effort medium --json
```

The named reviewer alone reviews the change from the two commits' merge base to
the head, in a new session, in the same read-only sandbox and with the base
commit's `AGENTS.md`, `CLAUDE.md`, and `REVIEW.md` as a branch's round. Quest
itself makes no network call: no fetch, PR lookup, ingest configuration, size,
level, judging, status, or post, and it saves no review session and leaves
no record or checkout behind. Antigravity reads an isolated export of the head
and its diff. Claude Code and Codex read a temporary copy of the head in
a scratch repository that borrows the repository's objects: Quest writes it
reading no Git configuration, attributes, or hooks, and the reviewer's own `git`
there runs no hook or fsmonitor and reads no attributes file of the user's. A commit the repository lacks, or a head
the base already holds, is a usage error. `--json` prints `reviewer`, `base`,
`mergeBase`, `head`, `usage`, `score`, `rationale`, `recommendation`, `findings`, and `notes`; a
reviewer that cannot run also prints `{"unavailable": {...}}` with its
`harness`, `state` (`missing`, `logged-out`, `unsupported`, `unavailable`, or
`limited` with `model` and `resets`), and `error`, exiting 3.

`quest review --reviewers --json` prints every `{harness, model, effort}` a level
seats, and for each harness whether it can run on this host, as a round checks
before its first turn and with no model call: `ready`, or a state above with its
error.

## Protected paths

A head's level comes from the PR's size alone, whatever it changes. A change to `.github/workflows/` or `.github/actions/`, on
either side of a rename, is protected, since workflows and actions run on a PR's
branch with the repository's secrets, where a mistake can leak them before any
check catches it. The land gate holds a protected head until a `quest review` of
its own diff passes, and both reviewers read it; no other path is held, and no repository file changes the
list.

In an interactive `/quest-run` session (unless `CONTRIBUTING.md` opts out), clean write-access and reviewed `security-pass exempt` bot PRs auto-merge without a pick unless they hit an `Ask first` gate (irreversible/high-blast-radius changes, dramatic changes in direction, or hard stops); `/quest-run` carries active picks and prompts only when maintainer attention is genuinely needed.

Every level seats two reviewers, though after Round 1 a clean Codex round passes a head alone. The seat past the first is marked `second` (or `third` in historical
records), in a review track of its own, and a seat whose
model changes starts a new review session.
`--model` and `--effort` override the entry they name (the first unless
`--model` names the other's), which takes the first seat beside the level's other
model, and the one reviewer `--harness` names runs alone.

`--accept <reason>` records acceptance of the findings the
head's last rounds left open, as when the maintainer sides with the author at a
`next decide`. It needs the `QUEST_USER_ASKED=1` prefix attesting that the user
picked acceptance, and is a usage error without it. It
runs no reviewer: it repeats each reviewer's last round of
the last reviewed diff against this base, sets the `quest review` status to
`success` with `findings accepted`, and queues the rounds with each finding
deferred for the given reason on every PR holding it. It is a usage error when no round
reviewed that diff, when a level lacks its second reviewer's
round, when a round not run alone under `--harness` ran at a lower level than
the head needs, as after a resize or a lone `--harness` run that raised the
level, which takes another review, or when there is no open finding, tiebreaker
hand-back, or missing upload to release. A lone `--harness` run cannot stand in for the level's first seat.

After a base merge, `--accept` can attest the merged head directly. The
rounds stay on the reviewed commit and the merged head records their reuse. The last
rounds must meet the current review level, and each changed path must have
the same mode and object ID on both sides of the diff as before. The base
instructions and `REVIEW.md` must also match. Reviewers do not read a writer's
PR body, so editing `## Waiting` or `## Validation` does not invalidate their
rounds. A contributor's new head needs its own security pass on the current
PR body. If these checks fail, nothing is
accepted. Review the same target again, passing `--responses <file>` for
open findings and prefixing the command with `QUEST_USER_ASKED=1` on a
locked branch once the maintainer picks another round.

`--accept` takes no option that would run or reset a round. Its status goes
first, so a token that cannot push records nothing, printing `next stop` and
exiting 1.

When a pass stops with `missing verified upload(s)`, a maintainer may release
specific missing status IDs with `QUEST_USER_ASKED=1 quest review --accept
<reason> --release-missing-upload <status>`. Repeat the option for multiple
statuses. Use the checkout that reviewed the current diff. This also accepts
its open findings and posts the reason, heads and status IDs in a PR comment.
The decision hold remains for the maintainer’s pick. Only missing uploads for writer statuses on this PR's
reviewed history qualify. A verified acceptance records the IDs in
`coveredStatuses` so another checkout can recover the release. A late upload
still supplies its decisions. Historical records without decisions, unreadable
uploads and unlisted holds stay pending.

## Ask for advice

`quest advise` asks a stronger model, read-only, about a PR decision or a fresh
approach when a branch is stuck.
It prioritizes the best long-term architectural direction and simplicity, and
may challenge settled maintainer decisions when codebase reality clashes with
them or a meaningfully simpler alternative exists. Standalone `quest advise` is
read-only (used directly by `/quest-advice`, or auto-applied on non-plan,
non-import PRs by `/quest-run`, `/quest-yolo`, `/quest-iterate`, and
`/quest-review`).

```console
$ quest advise "Three rounds keep flagging the cache invalidation; I patched each case and the reviewer finds another."
level M
advisor agy gemini-4-neon high
verdict revise
recommendation Key the cache by content hash
...
```

State the choices and constraints, or what was tried and where it is stuck. `-`
reads the question from stdin, and `--json` prints the advice as JSON. The
advisor also reads the change, the quest file its branch names, the open PR's
body, the saved review rounds, and the base's `AGENTS.md` and `REVIEW.md`. It
compares two or three approaches and recommends one. The verdict is `keep` to
retain the current design when no findings are open, `revise` to change the PR
(including scope or architecture), `accept` to accept the review's open
findings, or `drop` to close the PR. `--limit` passes an explicit limit the
request states, such as "fix the packaging only", and the advisor says whether
its recommendation goes past it.

One model advises, chosen by the PR's review level: its size, held at the level
its reviews reached. Before any review, or with
no PR, advice uses the size `quest review` reads, including planned quests. The first model that can run answers, past any that is not
installed, logged out, at its usage limit, unable to run sandboxed on this host,
or whose login check did not answer within 60s, each named in a `skipped` line
(a timed-out check adds the command in parentheses):

| Levels | First | Then |
|---|---|---|
| `XS`-`S` | Antigravity (`agy`) `gemini-4-neon` medium | Claude Code `claude-opus-5-6` medium |
| `M`-`XL` | Antigravity (`agy`) `gemini-4-neon` high | Claude Code `claude-opus-5-6` high |

Neither runs at `low`.

`agy` runs read-only here (as it does as the backup reviewer in `quest review` and on `advice` quests via `delegate_task`). Claude Code runs as `quest review` runs its reviewers.
`agy` runs on your own Antigravity login with no `ANTIGRAVITY_*` or `AGY_*`
variable, as an agent whose only tools are reading a file and replying, from a
private directory outside any repository holding an export of the head and the
change's diff, with deny rules on commands, writes, web requests, MCP calls,
and reads outside that directory. It compares those rules case-sensitively, so
on macOS it also runs on a home of its own in that directory, holding only a
copy of its login's scope and a link to your keychains, so none of your agy
state or configuration (conversation summaries, `mcp_config.json`) reaches it,
under a Seatbelt (`sandbox-exec`) profile that lets it
read only that directory, the system's libraries, and its own install (under Nix,
its store closure, from which its wrapper starts the real binary), whatever
spelling a path uses (any file's existence and size stay visible); write only
that home, which goes with the turn, as does its transcript; start no program outside its install but `/usr/sbin/scutil`, confined,
to read the proxy settings, and the keychain helper `/usr/bin/security`, which
runs unconfined to read its login;
and connect only
to port 443 and to local ports. There it is passed over while it keeps its login
in a file rather than the keychain, as when signed in over ssh. On
another case-insensitive volume it is passed over, as is an `agy` older than
1.5.18, whose rules miss a path given as a `file://` URI.
`--harness` asks only that harness's model at the level, never passing it over,
and `--model` and `--effort` replace its listed ones.

Asking is not capped: a branch is advised as often as the maintainer asks. A call
refuses while another runs on the branch, which holds an OS lock (`flock`
from util-linux on Linux, the base system's `lockf` on macOS, either of which
must be on `PATH`) that the kernel drops however the call ends. Ctrl-C
stops the call at once, even mid PR lookup, and asks no further advisor. An advisor whose turn fails passes the question
on, and Claude Code reads the change from diff files written as a review's
are. Calls are kept under the clone's common Git directory in
`quest/advise/` with their level and the models passed over, and each session is
queued for Kixel Quest with the role
`advising`. An `agy` session's spend is
token-max's price for its transcript, read before a macOS turn's temporary home is
removed, or marked incomplete where token-max priced none. It exits 3 when no advisor could run.
