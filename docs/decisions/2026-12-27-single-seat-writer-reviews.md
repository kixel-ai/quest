# Review every writer PR with one seat

Status: Superseded

Superseded by:

- [Restore two-seat reviews from M and back them up with Neon](2026-12-27-restore-two-seats-and-neon.md)

Supersedes:

- [Review XS and S writer PRs with one seat](2026-12-24-single-seat-small-reviews.md)
- [Seat Opus first in reviews and escalate stalled rounds](2026-12-25-opus-first-reviews.md)

## Record

Decided 2026-12-27 (maintainer, interactive): ✅ Claude Opus 5.6 alone reviews a writer's PR at every size (`XS`/`S` `medium`, `M`–`XL` `high`), with Codex Astra as its backup when Opus cannot run (`XS`–`L` `medium`, `XL` `high`). This extends the December 24 single seat from `XS`/`S` to every size, and drops the second seat on writers' protected paths (`.github/workflows/`, `.github/actions/`, `CODEOWNERS`). Two cross-family seats remain only on an untrusted contributor's PR, every round.

A writer's protected-path PR keeps its other gates: it lands only once a review of its own diff passes, its `trust_boundary` and `agent_rules` holds still wait for the maintainer's pick, and `quest review accept --orchestrator` still refuses its findings.

The decision ends `review-m-single-opus` on 2026-12-27, before its mature readout: `M` now runs its treatment arm. Its recorded arms stay on the dashboard, and [the readout](https://github.com/kixel-ai/quest/blob/20ff48b39/quest/m1/experiments/m-single-opus-readout.md) checks the decision against them.
