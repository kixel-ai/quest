# [M] Complete T3 workflow orchestrator acceptance probes

## Goal

Complete the remaining acceptance probes for the T3 workflow orchestrator spike before any production rollout. The initial spike report in `docs/spikes/t3-workflow-orchestrator.md` proves local durable steps, direct `quest next` execution, AFK classification, and active-step restart replay. This follow-up must establish linked-remote typed returns, coordinator spend and `/quest-yolo` latency, safe replay for side-effecting commands, and recovery while a worker and a Needs you question are active together.

## Plan

- Use a throwaway workflow outside the repository with `node:child_process.execFile`, explicit argv, checkout `cwd`, `shell: false`, bounded `maxBuffer`, timeout, cancellation, and captured exit status.
- Run the direct local and `--afk` probes again after any workflow or T3 service restart. Record command duration, item counts, stderr, and AFK classifications.
- Run a typed-return `T3.agent` against a linked remote environment and record either the returned value or the exact operation that fails before the worker starts.
- Measure coordinator spend and dispatch-to-start latency for the direct workflow and `/quest-yolo` on the same read-only `quest next` workload. If `/quest-yolo` cannot be run in this environment, record the blocker and leave the comparison open.
- Exercise a dry-run `merge_candidate` and a real side-effecting command under restart to determine whether replay can duplicate work. Keep all production-affecting commands disabled unless their idempotency is proven.
- Start a worker and a `T3.ask` question concurrently, restart T3, and verify that no worker, question, or hold is duplicated or orphaned.
- Update the spike report with evidence and either delete this follow-up quest when every acceptance probe passes or keep it with a precise outside wait or maintainer decision.

## Related

- [Deterministic next gates](/quest/m1/orchestrator/deterministic-next-gates.md) - removes mechanical judge gates needed by a deterministic workflow
- [T3 async questions upstream](/quest/m1/t3-async-questions-upstream.md) - remains open until the combined recovery and decision UX probes pass
