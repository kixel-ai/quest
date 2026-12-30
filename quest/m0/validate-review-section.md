# [S] Enforce a shared ## Review format contract across PR writes and landing gates

## Goal

Enforce one shared `## Review` format contract across PR writes (`quest pr create`, `quest pr edit`, `quest pr ready`) and landing gates (`quest next`, `quest pr land`, `quest-land`) so non-decision review prose is rejected at write/ready time with an actionable message pointing review history to `## Validation`, unreadable `## Review` lines are quoted in `decisions_pending` refusals, and fail-closed review settlement holds even for mixed prose plus cited items.

Non-goals: weakening `listsReview` to ignore prose when a review attests `asks none` (cross-clone safety invariant pinned in `packages/core/test/pr-policy.test.ts:990-1002`), mutating `status.decisions` commit-status attestation semantics (`packages/github/src/status.ts:285`, `packages/core/src/forge.ts:196-201`), changing the `mechanical fix by ...` line format or `<!-- quest land: decisions_pending -->` marker across deployed boundaries, or adding behavioral prose rules to `packages/cli/assets/`.

## Plan

Decided 2026-12-29 (triage, `/quest-import` on [#2956](https://github.com/kixel-ai/quest/issues/2956)):

- ✅ Combine write/ready-time AST validation, quoted unreadable-line detail on `decisions_pending` refusals, mixed prose + cited-item fail-closed settlement, and `takeoverBody` stripping of untrusted `## Review` under one shared `reviewProblems(body)` contract (rejected: write-time only, which misses `gh pr create` / web UI / older CLIs; diagnostics only without write refusal; ignoring prose under `asks none`, which weakens cross-clone decision safety; mutating `status.decisions` commit-status attestation; adding behavioral prose rules to `packages/cli/assets/`).

### 1. Shared `## Review` AST validator and `MECHANICAL_FIX` (`packages/core/src/pr-body.ts`, `packages/core/src/pr-policy.ts`)

- Export a shared `MECHANICAL_FIX` regex (``/^mechanical fix by .+: `.*` \(head [a-f0-9]{40}\)$/``, matching `packages/land/src/land-publish.ts:108-112`) and `reviewProblems(body)` from `packages/core/src/pr-body.ts` (`340-385`), and reuse `MECHANICAL_FIX` in `listsReview` (`packages/core/src/pr-policy.ts:312-320`).
- Walk every `## Review` section's top-level mdast nodes (`sections(body, "Review")`). Allow only:
  1. empty or whitespace-only sections (`nodes.length === 0`);
  2. `paragraph` nodes whose non-blank trimmed source lines (`body.slice(...span(node))`) all match `MECHANICAL_FIX`;
  3. `list` nodes whose every leaf `listItem` yields a valid `reviewPlace` (defined and not a bare `:<line>`, matching `reviewPlaces(body)` and `flaggedLines()` in `packages/cli/src/review/report.ts:165-177`);
  4. link `definition` nodes (`[ref]: ...`) only when at least one `list` item exists under `## Review`.
- Reject every other node or uncited leaf item, quoting the offending line(s) with guidance tailored to the failure kind so the error never prescribes an edit `validatePrBodyWrite` refuses:
  - for non-list content (stray prose paragraphs, subheadings, quotes, code fences, HTML comments, thematic breaks, orphan definitions): direct review history to `## Validation` and clear `## Review`;
  - for uncited leaf `listItem`s: require a cited `path:line` (or `` `path` `` beside a seat such as `pick`), instructing the caller to repair a flagged decision in place by adding its location, or on an existing PR to ask a maintainer to clear/move mistaken bullet history (`QUEST_USER_ASKED=1 quest pr edit --section Review` or outside an agent session) since agents cannot remove `## Review` list items.

### 2. Write-time validation (`packages/core/src/pr-body.ts`, `packages/cli/src/pr/body.ts`, `packages/cli/src/commands/pr/create.ts`, `packages/cli/src/pr/writes.ts`)

- Enforce `reviewProblems(after)` in `validatePrBodyWrite` (`packages/core/src/pr-body.ts:511-567`, wired through `checkBodyWrite` in `packages/cli/src/pr/body.ts:9-13`, `packages/cli/src/commands/pr/create.ts:36-37`, and `GitHubWrites.edit` in `packages/cli/src/pr/writes.ts:122-145`) before the `allowGovernanceBypass` early return (`packages/core/src/pr-body.ts:517`):
  - run on create (`before === undefined`) and whenever `## Review` changes (`sectionText(after, "Review") !== sectionText(before, "Review")`), including with `allowGovernanceBypass: true`;
  - skip when an edit leaves `## Review` unchanged so a pre-existing PR with `## Review` prose can move its summary via `--section Validation` first before clearing `## Review`.
- Note overlap with open draft PR [#2939](https://github.com/kixel-ai/quest/pull/2939) (`quest/m0/fix-pr-body-and-hook-guards.md`) on `packages/core/src/pr-body.ts` (`485-567`, `744-779`): keep monotonic `validReviewPlaces` (`552-555`) and `reviewItems(after) < reviewItems(before)` (`558`, pinned by `packages/core/test/pr-body.test.ts:296-301`) intact so agents can neither delete an uncited `## Review` decision nor evade `decisions_pending` by copying it to `## Validation`. Under this guard, clearing non-list prose (`reviewItems(before) === 0`) and repairing an uncited bullet in place by adding its `path:line` (`reviewItems(after) === reviewItems(before)`) both succeed autonomously, while removing an uncited bullet requires `allowGovernanceBypass: true` (`QUEST_USER_ASKED=1` or outside an agent session).

### 3. Ready-time validation & takeover strip (`packages/cli/src/pr/hold.ts`, `packages/cli/src/pr/takeover.ts`)

- Enforce `reviewProblems` in `finish()` (`packages/cli/src/pr/hold.ts:334-396`, beside `validCausedBy` at lines `358`, `368`, and `967-970`) before marking ready or releasing the hold, catching PRs written via `gh pr create`, the GitHub web UI, or older CLIs, and surfacing the tailored refusal guidance above (move non-list prose to `## Validation`, or for uncited bullets either add a `path:line` in place or ask the user to remove mistaken history).
- Strip `## Review` alongside `Waiting`, `Decisions`, and `Models` in `takeoverBody()` (`packages/cli/src/pr/takeover.ts:33-47`) so untrusted contributor `## Review` prose is not copied verbatim into replacement PRs.

### 4. Fail-closed settlement & `decisions_pending` refusal detail (`packages/core/src/pr-body.ts`, `packages/core/src/pr-policy.ts`, `packages/cli/src/pr/hold.ts`, `packages/land/src/land-gates.ts`)

- Tighten `settlesReview` (`packages/core/src/pr-body.ts:377-385`) to return `false` whenever `reviewProblems(body).length > 0`, closing the latent mixed prose + cited-item fail-open bug across `LAND_GATES.decisions_pending`, `enqueueBlockers`, `triage`, and `packages/cli/src/review/covered.ts:51`.
- Populate `blocker("decisions_pending", detail)` in `LAND_GATES.decisions_pending` (`packages/core/src/pr-policy.ts:476-482`) and `enqueueBlockers` (`packages/core/src/pr-policy.ts:616, 660-662`) with the quoted unreadable `## Review` line(s) from `reviewProblems(body)` when `trusted` is true and problems exist (leaving untrusted contributor bodies unquoted so `quest-land` and CLI refusals never echo untrusted `## Review` prose), and surface non-null `detail` across `triage` (`packages/core/src/pr-policy.ts:848-855`), `quest pr land` (`packages/cli/src/pr/hold.ts:828-835`), and `quest-land` (`packages/land/src/land-gates.ts:72-97`).
- Keep `status.decisions` strictly as commit-status attestation (`packages/github/src/status.ts:285`, `packages/core/src/forge.ts:196-201`), and leave `mechanical fix by ...` (`packages/land/src/land-publish.ts:108-112`) and `<!-- quest land: decisions_pending -->` unchanged for rollout skew safety.

### 5. Documentation (`docs/pull-requests/pr.md`, `docs/pull-requests/own.md`)

- Update `docs/pull-requests/pr.md:56-62` to document `## Review` format validation on `quest pr create` and `quest pr edit`.
- Update `docs/pull-requests/own.md:49-53, 90, 137-138` to document `quest pr ready`'s `## Review` check, quoted unreadable-line refusals for `decisions_pending`, and `## Review` stripping in `quest takeover`.

### Verification

- Add unit and property tests in `packages/core/test/pr-body.test.ts` and `packages/core/test/pr-policy.test.ts` proving the biconditional invariant (`reviewProblems(body).length === 0 => listsReview(body) === (reviewPlaces(body).length > 0)`), covering empty sections, `MECHANICAL_FIX` paragraphs, valid cited items (seat + location, inline code, links, definitions), uncited items (in-place citation repair succeeds, agent deletion stays refused, `allowGovernanceBypass: true` deletion succeeds), stray prose, mixed prose + cited items, and preserving the `asks none` cross-clone invariant (`packages/core/test/pr-policy.test.ts:990-1002`).
- Add command and integration coverage in `packages/cli/test/pr-body-writes.test.ts`, `packages/cli/test/forge-writes.test.ts`, `packages/cli/test/hold-ready.test.ts` (including tailored refusal guidance for non-list prose vs uncited bullets), `packages/cli/test/hold-protected.test.ts`, `packages/cli/test/next-decide.test.ts`, `packages/cli/test/checkpoint-takeover.test.ts`, and `packages/land/test/land-queue-picks.test.ts`.
- Run `just gate`.

## Closes

- [#2956](https://github.com/kixel-ai/quest/issues/2956)

## Related

- [Harden destructive-migration landing gates, agent_rules coverage, and VISION/AGENTS doc checks](/quest/m0/harden-land-and-agent-rules-gates.md) - also updates landing gates in packages/core/src/pr-policy.ts, packages/cli/src/pr/hold.ts, and packages/land/src/land-gates.ts
- [Model-check Quest's core state machines and add fast-check property suites](/quest/m1/verify-state-machines.md) - extends property-based testing across packages/core/src/pr-policy.ts and landing gates
