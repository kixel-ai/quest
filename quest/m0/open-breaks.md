# [M] Count a break on main while main is still red

## Goal

A default-branch push run that failed counts as a break as soon as it fails, so the factory, the home page, and the escaped-bug metrics show main broken while it is, and a break fixed forward by the next merge still names its culprit.
A run that failed because its runner was killed is told apart by the run's own jobs, not by what the next commit's run does.

## Plan

Found by re-reviewing the earlier change under the `v0.30.0` review ladder (Opus `medium`); still present on `main` at `cc27a09`.

- `RED` in `src/records.ts` requires the next push run to fail too (`u.after = 'failure'`), so while main's newest run is red there is no next run and nothing shows broken, and a break the next merge fixed forward (not a revert) never counts. Consumers: `src/records.ts` (breakages), `src/workflow.ts`, `src/overview.ts`.
- The next-run rule exists to skip runs that failed only because their runner died, but it also skips every fix-forward.
- Agent's recommendation: count an open break (`u.after IS NULL`) at once, and replace the next-run condition with the run's own jobs: a run whose failing jobs were all cancelled or exited 143 or 129 (killed) is no break. A rerun attempt that passed stays the flake signal.
- Fixed in this repository's re-review PR, so not part of this quest: a batch of PRs sharing one `merged_at` second now leaves the culprit unknown instead of blaming the batch's tip.
