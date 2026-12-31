# [S] Add --review-hosts pool for provably read-only reviews decoupled from build-arch pinning

## Goal

Add `--review-hosts <host,...>` to `quest next` (defaulting to `--hosts` with unchanged behavior when omitted) and decouple provably read-only `dispatch_review` sessions from build-arch `## Hosts` pinning so read-only `quest review` passes can run on idle non-x86 hosts with reviewers ready while build, fix, iterate, and proof work remains strictly pinned to `--hosts` and `## Hosts`.

Non-goals: routing `dispatch_start`, `dispatch_iterate`, or mutating build/fix `/quest-review` passes onto incompatible `--review-hosts`-only hosts, relaxing `## Hosts` for builds or proofs, storing repo placement rules inside Quest, or editing `packages/cli/assets/skills/{review,yolo}.md` in this quest (avoids `agent_rules` auto-merge block, open PR [#3000](https://github.com/kixel-ai/quest/pull/3000) conflicts, and fleet-skew before `--review-hosts` ships to hosts).

## Plan

Decided 2026-12-31 (orchestrator, `/quest-import` for [#3011](https://github.com/kixel-ai/quest/issues/3011)):

- ✅ Add an explicit `--review-hosts <host,...>` flag to `quest next` (defaulting to `--hosts` with zero behavior change when omitted) and bypass build-arch `unmetHosts` checks **only** when `--review-hosts` is explicitly supplied for provably read-only reviews (contributor PRs immediately, and writer PRs tagged `readOnly: true` so the review host runs isolated `quest review` only and hands findings back to `dispatch_iterate` on `--hosts`), keeping `dispatch_start`, `dispatch_iterate`, and build/fix sessions strictly bound to `--hosts` and `## Hosts` (rejected: bypassing `unmetHosts` when `--review-hosts` is omitted; running full mutating `/quest-review` steps 2–4 on incompatible architectures; hard-coding repo placement rules in Quest; editing `packages/cli/assets/skills/{review,yolo}.md` before `--review-hosts` rolls out to hosts).

Root cause verified in code:

- `packages/cli/src/pr/next/plan.ts:44,85-89` copies `standingHosts` onto `dispatch_review` items, and `packages/cli/src/pr/fleet.ts:375` enforces `unmetHosts({ os, arch, nix }, probe)`. While PR [#2994](https://github.com/kixel-ai/quest/pull/2994) isolates the `quest review` subprocess itself in a read-only, remote-free Git snapshot, `/quest-review` (`packages/cli/assets/skills/review.md` steps 2–4; `packages/cli/assets/skills/run.md:15`) is currently read-only **only on contributor PRs**—for writer PRs it merges the base, runs local checks, fixes findings, and re-runs full local checks.
- `packages/cli/src/commands/next.ts:50-160` accepts only one `--hosts` list (and Quest stores no repo placement rules, `docs/pull-requests/next.md:166-169`), so x86-64-pinned build/proof repos never pass idle ARM hosts to `quest next`, piling 140 review sessions in 24h onto the saturated x86-64 builder in [#3011](https://github.com/kixel-ai/quest/issues/3011).

Implementation details:

- **CLI option (`packages/cli/src/commands/next.ts`)**: add `--review-hosts <host,...>` reusing `hostList` and conflicting with `--back` (matching `--hosts`). When `--review-hosts` is omitted, keep exact existing behavior (`dispatch_review` stays on `hosts` and enforces `unmetHosts`). With `--apply` and no `--hosts`, keep `hosts = ["local"]` while honoring `--review-hosts` for `dispatch_review`.
- **Deduplicated probing**: when `--review-hosts` is passed, probe `union(hosts, reviewHosts)` once via `probeFleet`, preserving caller order per pool, and pass both pools into `rankFleet` / `placements` (`packages/cli/src/pr/fleet.ts`) and `applyActions` (`packages/cli/src/pr/next/apply.ts`).
- **Provably read-only placement contract (`packages/cli/src/pr/fleet.ts`)**:
  - **When `--review-hosts` is explicitly passed**: evaluate `dispatch_review` candidates from `reviewHosts`, skip `unmetHosts({ os, arch, nix }, probe)` (including not excluding an unprobed host solely for `item.hosts`), and continue enforcing `unreviewable()` reviewer CLI readiness, review-seat count (including 2 seats for contributor PRs), model/quota eligibility, and host `ready`/admission checks.
  - **Mechanical `readOnly` tag on off-arch / `--review-hosts` placements**: mark any `dispatch_review` placement routed through `--review-hosts` where the host is outside `--hosts` or fails `unmetHosts` (and every contributor-PR review) with `readOnly: true` in `fleet.ranked` / `apply` dispatches (optional/additive field in the JSON schema). A `readOnly: true` review dispatch is strictly a read-only `quest --root <clean-base> review <pr-url>` pass—never editing, building, or running repo proofs—so clean passes advance to `merge_candidate`/`decide` (the head was already validated on `--hosts` by `/quest-start` or `/quest-iterate`) and any findings trigger `dispatch_iterate` on `--hosts` on the next round.
  - **Strict build/proof pinning**: for `dispatch_start`, `dispatch_iterate`, and any `dispatch_review` when `--review-hosts` is omitted, strictly restrict candidates to `hosts` and strictly enforce `unmetHosts({ os, arch, nix }, probe)`.
  - **`quest admit --rank` (`rankWork`)**: preserve existing `unmetHosts` enforcement by default when ranking `dispatch_review`, and accept an explicit optional `readOnlyReview: true` flag on `rankInput` to opt into the same `unmetHosts`-free read-only review ranking (emitting `readOnly: true`).
  - **Shared accounting across pools**: when a host appears in both `hosts` and `reviewHosts`, share its single probe/pending state in `placements()` so admitting a review on a dual-pool host deducts its pending slot/headroom from subsequent build dispatches on that host.
- **Fleet-skew & `agent_rules` rollout guard**: do not touch `packages/cli/assets/skills/{review,yolo}.md` (or anything under `packages/cli/assets/`) in this quest's PR. During implementation, file two explicit follow-up issues:
  1. In `kixel-ai/quest`: update `packages/cli/assets/skills/{review,yolo}.md` after this flag ships (and `#3000` settles) so coordinators honor `readOnly: true` on `dispatch_review` by running read-only `quest review <pr-url>` without builds/fixes and handing findings to `dispatch_iterate` on `--hosts`.
  2. In `kixel-ai/dotfiles`: wire `--review-hosts` from `fleet.toml` for x86-pinned repos once both the CLI release and the read-only review skill update have rolled out (contributor PRs can already use `--review-hosts` safely without the skill change).
- **Documentation**: update `docs/pull-requests/next.md` (and `quest next --help`) to document `--review-hosts`, the `readOnly` review contract, and unchanged behavior when `--review-hosts` is omitted.

Verification:

- Add unit and apply tests in `packages/cli/test/next-fleet.test.ts` and `packages/cli/test/next-apply.test.ts`:
  - With `--review-hosts` passed, `dispatch_review` for a PR whose quest declares `## Hosts: x86_64` routes onto an ARM host in `--review-hosts` with `readOnly: true` when reviewers are ready, and still excludes hosts failing `unreviewable()` (missing/unsupported reviewer CLI, exhausted reviewer quota, or insufficient seats for a contributor PR).
  - **Canary test**: a `## Hosts: x86_64` `dispatch_start` and `dispatch_iterate` action can never route onto a `--review-hosts`-only ARM host (absent from its candidate pool and rejected by `unmetHosts` even if passed to `rankWork`).
  - **Backward-compatibility test**: when `--review-hosts` is omitted (and in `rankWork` without `readOnlyReview: true`), `dispatch_review` for a `## Hosts: x86_64` PR still enforces `unmetHosts` and excludes ARM hosts identically to today.
  - Dual-pool hosts present in both `--hosts` and `--review-hosts` are probed only once and share `count(host)` pending/headroom accounting.
  - Combining `--review-hosts` with `--back` exits 2.

## Related

- [#3011](https://github.com/kixel-ai/quest/issues/3011) - fleet admission and review placement investigation
