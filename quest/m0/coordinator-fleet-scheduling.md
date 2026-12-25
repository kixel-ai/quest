# [M] Add fleet host probing, reviewer readiness, and routeCommand to quest next

## Goal

Eliminate ad-hoc multi-host SSH/`jq` probe loops, hand-assembled `quest records route` brief flags, and blind dispatches onto hosts with broken review sandboxes by adding cached reviewer-sandbox readiness to `quest gate admit --probe`, emitting a ready-to-paste `routeCommand` on `quest next` and `quest models`, and adding a generic `quest next --hosts <list>` fleet scheduler.

Non-goals: hardcoding private hostnames or deployment inventory in `quest` (host lists stay caller-supplied), moving worker execution off T3 Code, or changing model ladders.

## Plan

Decided 2026-12-24 (maintainer, `/quest-plan` after fleet coordinator transcripts showed coordinators running hundreds of manual `ssh -S none <host> 'export PATH=...; quest gate admit --probe | jq ...'` calls, mistyping `quest records route` flags, guessing `quest gate status`, and dispatching PRs to a workstation whose Codex sandbox could not start): ✅ add cached reviewer-readiness to `quest gate admit --probe`, emit ready-to-paste `routeCommand` in `quest next --json` and `quest models`, add generic `quest next --hosts <host,...>` multi-host probing/ranking, alias `quest gate status` to `quest gate admit --probe`, and slim `packages/cli/assets/skills/yolo.md` around it (rejected: keeping SSH fan-out and ranking prose in `/quest-yolo`).

Implementation:

- **Reviewer-readiness in `quest gate admit --probe`** (`packages/cli/src/ci/admission.ts`, `packages/cli/src/review/`): expose a cached per-harness `reviewers` readiness summary (auth status and sandbox availability for `claude`, `codex`, `agy`, reusing the non-model checks behind `quest review --reviewers` with a short local cache so `--probe` stays fast) alongside existing CPU, memory, and `quota` fields.
- **Alias `quest gate status`**: register `status` (or handle `quest gate status`) to print `quest gate admit --probe` output cleanly instead of failing with a usage error when agents guess `quest gate status`.
- **Pre-built per-entry `routeCommand`** (`packages/cli/src/pr/next.ts`, `packages/cli/src/commands/review.ts` / `models`): emit `routeCommand` on **each** ranked `models` entry in `dispatch_start` (and `quest models --route <size> [--passed ...]`) containing the exact standalone `quest records route --size ... --harness ... --model ... --effort ...` command, including `--arm`/`--cohort` **only** on `models[0]`, and specify how the coordinator appends `--passed <harness/model/effort=reason>` flags in rank order when falling through unavailable or limited entries (and `--role` once [telemetry-role-attribution.md](/quest/m0/telemetry-role-attribution.md) lands).
- **Fleet probing & ranking in `quest next --hosts <host,...>`** (`packages/cli/src/pr/next.ts`, `packages/cli/src/commands/pr.ts`): accept an optional comma-separated `--hosts` list (with `local` meaning this host and other entries probed in parallel over non-pty `ssh -S none` running `quest gate admit --probe` with bounded timeout and graceful partial-failure reporting). Attach ranked eligible hosts to each dispatchable action using the placement/headroom/CPU-load/quota/reviewer-readiness rules currently written as prose in `/quest-yolo`, keeping private host names completely outside the repository.
- **Skill & doc updates**: update `packages/cli/assets/skills/yolo.md`, `docs/agents.md`, `docs/gate.md`, and `docs/pull-requests.md` to drive fleet scheduling through `quest next --hosts ... --json` and pass the selected `models[i].routeCommand` (plus any `--passed` skips) verbatim into worker briefs.
- **Tests**: add unit tests in `packages/cli/test/next.test.ts`, `packages/cli/test/gate.test.ts`, and `packages/cli/test/skills.test.ts` covering per-entry `routeCommand` generation (with `--arm`/`--cohort` restricted to `models[0]` and `--passed` formatting on fallthrough), cached reviewer-readiness in `--probe`, `quest gate status`, and multi-host ranking (including excluding hosts with broken review sandboxes or exhausted quotas).

## Related

- [Add mechanical checkpoint and rotation for long coordinator sessions](/quest/m0/coordinator-mechanical-rotation.md) - sibling coordinator velocity quest
