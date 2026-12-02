# [L] Mistake audit

## Goal

Every week, the mistakes agents keep making in moq-dev's quest
repositories are grouped into classes, from the forge's records and the
maintainer's typed messages, and each class that recurred gets a follow-up
GitHub issue, in the repository that owns its source, proposing the fix
there for `/quest-import` triage. Recurring; nothing ends it.

## Plan

Moved whole from kixel-ai/quest's `quest/m0/mistake-audit.md` on 2026-11-22 (maintainer, `/quest-plan` of the follow-ups of the earlier change): ✅ move the audit whole into kixel.quest, keeping its weekly date, then delete it there (rejected: deleting it in favor of the former bottleneck ranking's friction axis, which reads only session records and would drop escape classification, eval-set cases, and typed messages; dropping the follow-up). Server-coupled factory tooling lives here since 2026-11-21. Use the deterministic measurements in the factory page where they cover part of the audit. The auto-filer removal retired the friction ranking.

A public audit PR and its issues may use public references and aggregates safe to publish. Keep private repository and organization names, PR numbers, paths, host identifiers, and typed messages in local evidence. Never quote a typed message or publish identifying details from a private deployment.

Decided 2026-11-09 (user, /quest-plan, from a comparison with
[pstack](https://github.com/cursor/plugins/tree/main/pstack)'s `/correct`
and `/reflect`):

- What does the plan cover?
  - ✅ The verification rule in `quest context` and this audit
  - Rejected: either alone
- A rule that agents settle by experiment what running something would
  answer, instead of asking?
  - ✅ Dropped: no typed message supported it. This audit measures the
    prompts first, below.
  - Rejected: planning it as stated; asking less by default, which
    reverses the guide's "block on user decisions"
- Which inputs?
  - ✅ The forge's records and the maintainer's typed messages, through
    `quest messages`
  - Rejected: forge records only; transcripts through a script each run
- What gates each run?
  - ✅ A week since the last run, the way
    the release cut waited. The decision named a
    `## Waiting` item because quests could not yet be held until a date;
    since `## Scheduled` exists, the run holds the date there (agent,
    2026-11-11).
  - Rejected: each milestone, as
    [the model check](https://github.com/kixel-ai/quest/blob/main/quest/m1/model-check.md) runs, since m0 has been
    open since 2026-09-26; each release cut
- Which milestone? ✅ m0 (rejected: m1)

Agent's choices, for the implementer to revisit. Each run:

- Read the Worker and host configuration, the factory's own quest repositories, beside moq-dev/moq, a private deployment repository, and kixel-ai/quest (kixel-ai/quest until it moved), keeping their counts apart from the moq-dev baseline.
- Read, since the last run's date: `quest usage --since <date> --json --ssh <host>` on
  desktop, the only host whose `gated` and shell lists the baseline below reads, in each repository's clone (as `--root`; run them in parallel, with `QUEST_FORGE=github` while Kixel Quest's own token is spent),
  for each PR's review rounds, findings fixed and refuted, risk tier,
  hand-backs, and the later PRs naming it under `## Caused by`; the diffs
  of those culprits and their fixes; and the typed messages from
  `quest messages --all --since <date> --json` on every host the maintainer
  types on (`every-host --list`), since `quest messages` reads only its own host.
  Use hosts available over SSH, using `ssh <host> quest messages --all --since <date> --json` for their typed messages. Record missing inputs in the audit without naming the hosts publicly.
- Count a culprit pair once its fix merged since the last run's read, so a fix
  open across a run's start counts in exactly one run: the 2026-11-25 run read
  fixes merged from 2026-11-19T00:00Z to 2026-11-25T12:30Z, so the next counts
  fixes merged after 2026-11-25T12:30Z. Enumerate pairs from the
  `## Caused by` bullets of every fix whose GitHub `mergedAt` falls in the
  window, deduplicated by fix and culprit PR, not from the culprits'
  `fixedBy`, which holds only culprits updated in the window (168 of this
  run's 243 pairs were not), nor from the report's `breakages` alone, which
  keeps one entry per incident ID (this run's held one with an incident). Fetch both PRs of every pair in a few
  batched GraphQL queries (title, body, merge commit, last commit's checks,
  files), write one bundle per pair under `.tmp/`, and point sub-agents at the
  local clones' `git diff <merge>^1 <merge>` rather than the API, which the
  token's quota cannot afford for 260 pairs. Split pairs into sub-agents of
  about 45, each writing one JSON line per pair, and classify messages in
  others. Sonnet sub-agents judged most 2026-11-25 pairs from the bundle text
  without opening the diffs, and labeled messages from their first 200
  characters: tell them to open both diffs and read each message whole, or
  verify a sample yourself.
- Read each culprit pair's `## Caused by` line before counting it. On
  2026-11-11 only 7 of 20 pairs were escapes. `fixedBy` now counts only a
  merged fix's bullet that opens with the culprit's link, but a culprit
  can still name a PR that left the work to a planned follow-up or kept
  older behavior.
- Read both kinds of gating mistake from each record's `gated` and
  `shell` lists: gated runs ranked by least CPU, and unshared shell groups
  by most, with no threshold, judging each command's class rather than one
  cheap run of a usually heavy command. List `shared` groups apart, as CPU
  no command owns: their `cpu` also covers another session's calls in the
  cgroup, such as a sub-agent's build, so ranking them per command would
  make a cheap parent command look CPU-heavy. A `command` holds only program names and
  subcommands, such as `cd; cargo build`, so judge the class by those. Count
  `nix build` apart, since
  `nix-daemon` builds outside its gate's scope. A `shell` group's `cpu` is
  null outside a cgroup that holds the session alone, as in a terminal, so
  say how many groups were unmeasured. Records only hold calls from hosts
  whose hooks `quest setup` updated since that PR.
- `quest messages` returns every human turn as a `kind: "message"` entry,
  beside the `kind: "answer"` entries tallied below, so set aside machine-written
  ones yourself: bare skill invocations, pasted relays and logs, accepted
  suggested prompts, and `/compact`, `/clear`, and `/goal` commands.
- Group them into classes by the agent behavior behind them. A class is
  the same behavior in two or more PRs or messages; one failure is not a
  class.
- Classify each escape named under `## Caused by` as catchable from the
  culprit's diff, including one a reviewer might plausibly have caught, or
  as runtime: a nightly-only or platform lane, or a test the gate skipped.
  Tag races separately; a race is runtime only when the diff does not show
  it. Each runtime class's follow-up issue goes to the repository that
  owns that gate (user, 2026-11-11, [routing evidence](https://github.com/kixel-ai/quest/blob/main/quest/m1/routing-evidence/README.md);
  filed as issues since 2026-12-01, maintainer, `/quest-plan`).
- Record an escape only as its fix's `## Caused by` line: add no eval
  case and keep no eval set or baseline (maintainer, 2026-11-23,
  [kixel-ai/quest#850](https://github.com/kixel-ai/quest/pull/850#issuecomment-7118749036),
  which deleted `quest eval`: "please stop doing evals", "we don't want to
  waste tokens on throw-away reviews/code"; rejected: keep the step).
- Before proposing a fix, find the quest, check, or rule that already owns
  the class, and report whether its count fell since that landed. A rule
  whose class still recurs is the case for moving it up a level.
- Fix each class at the highest level that holds: a design change that
  removes the mistake, then a check whose message names the fix (a type,
  a lint, a hook, a command's refusal), then a test, and a prose rule
  last, only for a judgment call. A check's issue cites public evidence or summarizes the anonymized example it would have caught.
- File each fix as a follow-up issue on the repository that owns it
  (searching its open issues first) and link it in the run PR's
  `## Follow-ups`; the run adds no quests besides its own next run. The
  audit itself edits no `AGENTS.md`, `CONTRIBUTING.md`, or skill.
- Tally the decision prompts per skill: how often the answer was the
  agent's own recommendation. Propose a change only where that is nearly
  always. `quest messages --json` prints each answer as a `kind: "answer"`
  entry with the skill, the `recommended` options, and the `picked` ones.
- Leave model and effort tallies to
  [the model check](https://github.com/kixel-ai/quest/blob/main/quest/m1/model-check.md),
  and to the [routing view](/quest/m0/insight/routing-view.md) once it lands.
- The run's PR rewrites this quest at this path, or at the same path in the lowest milestone from `m1` on that still holds another open quest, never `m0`: a weekly quest left alone in a milestone would hold it open, and one in `m0` would hold every release. It carries the new baseline, what to check first, and a `## Scheduled` date one week after the run's date, checked with `date`. If the last other quest of its milestone lands between runs, move this file with `quest mv` in that PR.

Check first next run:

- Contract changes that left a dependent on the old contract, still the
  largest escape class: 51 of 221 real escapes (moq-dev/moq 39,
  a private deployment repository 12; 31 catchable or maybe). Since the review prompt began
  asking reviewers to trace each changed contract to its dependents
  ([kixel-ai/quest#799](https://github.com/kixel-ai/quest/pull/799),
  2026-11-22T06:47Z), 2 of the 11 moq-dev escapes whose culprit merged after
  it were this class, against 37 of 108 for culprits merged 2026-11-15 to
  11-22. Too few culprits have had time to fail; compare the share again.
- Tests that read the real clock or depend on scheduling, then fail under
  load: 17 escapes (15 in moq-dev/moq), the third-largest class, though
  `quest context` already says unit tests mock time and moq-dev/moq's
  test-flakes-4 epic repeats it. The 2026-11-25 run proposed a check in
  moq-dev/moq; count whether it landed and the class fell.
- Races: 39 (moq-dev/moq 36, 21 runtime; a private deployment repository 3), against 44.
  a private deployment repository's fell from 17 after its agents moved to learning state
  through MoQ instead of polling
  (the earlier change).
- Platform assumptions: 2 runtime in moq-dev/moq, against 12 runtime last
  run; moq-dev/moq's cross-target lint work
  ([moq-dev/moq#9390](https://github.com/moq-dev/moq/pull/9390)) landed in
  the window. 2 more in host configuration (Python 3.11 assumed on macOS).
- Gating mistakes, 7 days on this host (desktop), the only one whose `gated`
  lists `quest usage` reads: 3,033 of 11,193 measured gated runs (27.1%) used
  under 5 CPU-seconds, together 0.24% of gated CPU, against 29% last run.
  They queued 124,800 agent-seconds, a median 8 each. `bun test` in
  moq-dev/moq made 1,045 of them at a median 0.15 CPU-seconds. `quest review`
  was gated 10 times. 32 `nix build` runs counted apart.
- Ungated shell CPU, measured for the first time (this host only, 283
  sessions): 29,870 shell groups, 16,113 of them unmeasured and 253 shared.
  Unshared measured groups used 11.0 CPU-hours; 53 groups over 60
  CPU-seconds used 7.5 of them: `nix shell` with Python (4 groups, 16,500
  CPU-seconds, one moq-dev/moq session's 78-minute group 16,000 of it),
  `nix develop` (16, 3,800), other Python (11, 2,000), the Worker
  bisect scripts (4, 1,900), and cargo (7, 900). What to gate stays the
  agents' call (maintainer, 2026-11-22); count it again.
- Stalls until nudged: 3.3 per 100 typed messages in the moq-dev baseline
  repositories (9 of 271), against 5.0, and 6 of 97 in the factory's. The
  labels were shallower this run (see the read above), so verify before
  calling it a fall.
- Output handed back unchecked: 1 of 271 in the baseline repositories, 4 of
  97 in the factory's, all in host configuration (host tooling fixes not
  tried on the host).
- Heads that landed past a related finding or decision: 2, a finding on the
  very defect refuted in kixel-ai/quest
  ([#619](https://github.com/kixel-ai/quest/pull/619), fixed by
  [#860](https://github.com/kixel-ai/quest/pull/860)), and one deferred to a
  follow-up in a private deployment repository. 4 in two runs, by two different behaviors;
  a class if either recurs.
- High-risk heads merged with one local reviewer: 61 since the second
  reviewer for high heads landed
  ([kixel-ai/quest#802](https://github.com/kixel-ai/quest/pull/802),
  2026-11-22), none after 2026-11-24T12:00Z, so a rollout lag while
  repositories' pins caught up. Confirm it stays at none.
- Repositories with no `RISK.md` (a private deployment repository, host configuration,
  the Worker): every head classifies `medium` by default, so none
  is low and a high one gets its second reviewer only once a reviewer raises
  the tier. Reviewers raised 55 of 248 merged a private deployment repository PRs, 21 of 107
  in host configuration, and 18 of 71 in the Worker. Check whether
  each has one; the Worker's is
  the earlier change.
- Long reviews: 187 of 998 merged PRs (19%) had a reviewer run four or
  more rounds, 25 of 71 (35%) in the Worker. `next decide` stops
  only arrived with [kixel-ai/quest#882](https://github.com/kixel-ai/quest/pull/882)
  (2026-11-25T07:36Z), after all but one of them merged, and a fourth round
  needs no stop when round three found nothing. Count the actual `next
  decide` stops since then, and whether they end in fixes the reviewer
  recommended; a change to the stop needs that count.
- Parallel PRs colliding on `SCHEMA` in the Worker: fixed by
  marker files under `src/reread/` (the earlier Worker change); count any
  hand-edited revision since. Migration renumbering
  (at least four renames on main since 2026-11-18, some before
  the retired `self-queue` quest decided on 2026-11-24 that a shared
  number is fine) is the baseline; count renumbers after its rule lands.
- Unbounded lists rendered inline in the Worker's pages: 2
  escapes, fixed with a size test for `/factory` alone
  (the earlier change);
  count escapes on the other pages.
- GitHub quota: Kixel Quest's installation token answered agents' forge
  reads with 502 "core rate limit spent" and 429s on 2026-11-25, and most
  agents fell back to `QUEST_FORGE=github`; 5 factory typed messages and 1
  baseline one were about it. The quota spender quest, since finished,
  measured that no hour since reached the limit, the busiest using 4,351 of 5,000, though the reserve still refused a coordinator's `quest wait` polls once. One agent also saw "malformed forge
  answer" from `quest status`, unreproduced by this run.
- Hand-run `/quest-complete`: 8 in 7.5 days (1.1 a day), against 1.7;
  `/quest-run` was typed 61 times (8.1 a day) and an `afk` mode 95 times.
- `## Review` records `quest usage` could not read: 1, in kixel-ai/quest.

Baseline from the 2026-11-25 run (PRs updated since 2026-11-18; culprit
pairs whose fix merged 2026-11-19T00:00Z to 2026-11-25T12:30Z; typed
messages since 2026-11-18 on all five hosts, in the five repositories; each
class from sub-agents' hand labels, so approximate):

- PRs (merged): moq-dev/moq 541 (470), a private deployment repository 291 (248),
  kixel-ai/quest 127 (102), host configuration 124 (107),
  the Worker 92 (71). Sessions attributed from desktop, a Linux host,
  and nixos (4,586); mini had none on these branches.
- Hand-backs: moq-dev/moq 96, a private deployment repository 72, kixel-ai/quest 31,
  host configuration 29, the Worker 22.
- Escapes: 221 real of 243 pairs. moq-dev/moq 153 of 166 (catchable 11,
  maybe 67, runtime 75; races 36, 21 runtime); a private deployment repository 50 of 56
  (13, 31, 6; races 3, 1 runtime); kixel-ai/quest 2 of 3;
  the Worker 11 of 12 (5, 6, 0; 6 unbounded growth or size
  bounds); host configuration 5 of 6. 75 of the 167 distinct culprits merged
  before 2026-11-11. Not escapes: 22, mostly a design the maintainer later
  reversed (8) or older or upstream behavior the culprit kept (9). The 19
  carried fixes (opened before 2026-11-11, merged before 11-19) held 15
  more: moq-dev/moq 9, a private deployment repository 6.
- Found by: check 100, person 54, reviewer 52, queue 11.
- Classes: contract changed without its dependents, 51; races, 39; tests on
  the real clock or scheduling, 17; unbounded growth, 16 (moq-dev/moq 10,
  the Worker 6); edge case missed in a new rule, 7; hot-path
  performance regressions, 6.
- Merged past an open signal, any escape: moq-dev/moq 33, a private deployment repository 18,
  the Worker 7, host configuration 3, kixel-ai/quest 2, almost all
  red checks or findings unrelated to the defect.
- Typed messages: in moq-dev/moq, a private deployment repository, and kixel-ai/quest, 361,
  90 set aside as machine-written, 271 left. Per 100: stalls 3.3; UI and copy
  rejected 3.3 (all a private deployment repository); rules broken 2.2; routine choices asked
  1.8; proposals steered simpler 1.5; resumed after an API error 1.5;
  misread intent 1.1; searched only its own host 1.1; blocked dependency,
  unchecked output, and reported instead of fixed, 0.4 each. In
  the Worker and host configuration, 123, 26 set aside, 97 left:
  routine choices asked 10, stalls 6, GitHub quota 5, unchecked output 4,
  reported instead of fixed 3, blocked dependency 3, simpler 3, own host
  only 3.
- Decision prompts: in the moq-dev baseline repositories, 1,315 answers,
  1,301 with a recommendation, 76% of which picked it. Merge picks 89%
  (392), follow-up keep-or-drop 91% (167), other questions 67% (742), with
  219 typed answers. By skill: `/quest-merge` 92%, `/quest-complete` 87%,
  `/quest-run` 83%, `/quest-review` 75%, `/quest-afk` 68%, `/quest-plan`
  68%. In the factory's two repositories, 81% of 392, merge picks 91%. The
  merge and follow-up split now matches option text, so it is not
  comparable with last run's 94% and 79%.

## Scheduled

- 2026-12-02 - one week after the 2026-11-25 run

## Related

- [Routing evidence](https://github.com/kixel-ai/quest/blob/main/quest/m1/routing-evidence/README.md) - the escape
  baseline and the runtime-escape split
- [Model check](https://github.com/kixel-ai/quest/blob/main/quest/m1/model-check.md) - tallies the same PR records by
  model and effort
