# T3 workflow orchestrator spike

Measured 2026-12-26 on the Quest checkout used for [PR 2697](https://github.com/kixel-ai/quest/pull/2697), with T3 Code 0.1.18 and the Labs Workflows setting enabled. The prototype files live outside this repository at `~/.t3/workflows/quest-spike.ts`, `quest-spike-agent.ts`, `quest-spike-primitives-v2.ts`, `quest-spike-capabilities.ts`, and `quest-spike-static-import.ts`.

**Recommendation: no-go for production rollout in this spike.** T3 Workflows provides durable steps, pools, agent lifecycle ownership, typed outputs, linked-environment targeting, and a usable Needs you inbox. The documented workflow globals do not include `Bun` or an `Effect.command` helper, but workflow code can access Node's `process` object and import `node:child_process`. A capability probe and a direct durable `quest next` step succeeded through that import. The import is undocumented, replay is at-least-once for an active step, and the spike did not establish the remaining remote typed-return, coordinator spend, `/quest-yolo` comparison, or worker-plus-question recovery criteria. The agent workaround remains an LLM worker turn and therefore cannot support the stated zero-coordinator measurement.

## Setup

- Enabled `workflowsEnabled: true` in the local T3 userdata settings and restarted the service.
- Registered a workflow that calls `quest next --hosts local,<remote> --json` from a `T3.step` using `Bun.spawn`.
- Registered a second workflow that asks a `T3.agent` to run that read-only command in an isolated worktree and return `{ json: string }` through `t3_submit_output`. The workflow also decodes the result, classifies actions, and wraps action steps in `T3.within("quest-actions", { limit: 2 })`.
- Registered a primitive workflow with four durable steps in `T3.within("probe-pool", { limit: 2 })` and a typed `T3.ask` question. This isolated the workflow runtime from the failed direct `Bun` attempt.
- The local environment had six reachable linked environments. Linked remote environments were used as the remote target in the agent brief. A remote agent run was not counted as successful unless its workflow run reported a returned typed value.

## Measurements

| Probe | Observation |
| --- | --- |
| Direct `quest next` | 10.98 seconds, 27 JSON items, 2 `ask_human`, 2 `dispatch_start`, and 23 `wait` items. The command reported one unverified GitHub wait reference but exited successfully. |
| Direct `quest next --afk` | 10.69 seconds, same 27 items. The output marked one item `afk: hold` and one `afk: decide`. |
| `T3.step` command attempt | Paused immediately with `next: Bun is not defined`. No command ran and no child thread started. |
| Workflow command capability | `typeof globalThis.Bun` was `undefined`, `typeof globalThis.process` was `object`, and `typeof Effect.command` was `undefined`. Both static and dynamic `node:child_process` imports worked. `execFile("printf", ["capability-ok"])` returned `capability-ok` from a durable step. |
| Direct durable `quest next` | `execFile("quest", ["next", "--hosts", "local,<remote>", "--json"], { shell: false, cwd, maxBuffer, timeout })` returned exit status 0, 27 JSON items, and two stderr warnings in 15.639 seconds. |
| Direct durable `quest next --afk` | The same step returned exit status 0 and 27 items in 14.045 seconds. The result marked one item `afk: hold` and one `afk: decide`. |
| Workflow registration | Definitions hot-loaded after the setting was enabled. Invalid definitions were rejected with a file and line number. |
| Durable primitive steps | Four steps completed in order, with pool queue records for the workflow and `probe-pool`. The pool limit of two was accepted and replayed after a service restart. |
| Needs you question | `t3 workflow questions --json` exposed the `gate` kind, title, choice details, and answer state. `t3 workflow signal '{"choice":"continue"}' --run ... --wait gate` completed the run and recorded `answeredBy` and `answeredAt`. |
| Withdraw | `t3 workflow withdraw --run ... --wait gate --reason ...` closed the question and retained the withdrawal reason. The first probe's result then paused because the workflow returned an `Option` object, which is not JSON. A corrected v2 workflow mapped `Option` to `null` or the answer and completed successfully. |
| Crash/restart | A primitive run with an open question remained `waiting` after `t3 service restart`; its four completed steps were not duplicated and the question remained in the inbox. A direct `quest next` step restarted while active, replayed at attempt 2, and completed with exit status 0. It was read-only, so this does not prove that `quest pr land` is safe to replay. |
| Agent lifecycle | The agent workflow created an isolated-worktree agent step and typed-return contract. The first run was interrupted by the deliberate restart and paused with a cancellation detail. It was resumed to test lifecycle recovery, then cancelled after three attempts without a successful typed result. The command-execution workaround is still an LLM worker, so it is not a zero-coordinator result. |
| Linked remote typed return | Two runs targeted reachable linked environments and both failed before the worker started because the remote `t3_project_create` operation could not be completed. No typed return was recorded. |
| Coordinator spend and `/quest-yolo` latency | Not measured. The direct workflow path now executes `quest next`, but no `/quest-yolo` dispatch baseline or spend trace was collected. The `$2.3K/week` figure remains an unverified plan baseline. |
| AFK wiring and combined recovery | The direct `--afk` command path produced the expected classifications, but no persistent AFK toggle or `quest pr decide --by afk` loop was wired. Restart replay covered a question and an active read-only step separately, not a worker and question together. |

The baseline claim in the quest plan is approximately `$2.3K/week` for LLM coordinator spend. This spike did not claim a reduction against that baseline because the production command contract and the other acceptance criteria were not established. The two `quest next` timings are command measurements, not a `/quest-yolo` comparison.

## Failure modes and Labs gaps

1. `Bun` and `Effect.command` are unavailable in workflow definitions. Node's `process` global and `node:child_process` imports are available, and `execFile` can provide an argv array, cwd, max buffer, timeout, and exit status. The import is undocumented, and replay after a restart reruns an active step, so idempotency and side-effect safety for `quest pr land` remain untested.
2. `T3.agent` is a viable lifecycle bridge, but it makes the command an LLM worker turn. It cannot support the stated zero-LLM coordination measurement.
3. A workflow return containing an `Option` value is rejected as non-JSON. Authors must explicitly map `Option.none()` to `null` and `Option.some(value)` to the value before returning.
4. A service restart preserves completed steps, open questions, and pool records. An agent turn interrupted by the restart leaves the run paused and requires an explicit resume. This is fail-loud behavior, but it requires a production retry/failover policy around quota and disconnect errors.
5. The documented `signal` and `withdraw` CLI paths work for run-scoped questions. The AFK toggle was not wired to a production workflow because no safe command capability was wired into a complete `quest next --afk` polling loop.
6. The linked environment inventory showed reachable remote environments. Two remote typed-return probes reached linked environments but failed at `t3_project_create` before either worker started. Remote execution remains an acceptance criterion for a follow-up spike.

No upstream issue was filed against `pingdotgg/t3code`. The undocumented Node command path, its missing safety contract, and the remote-run gap need maintainer review before an external report.

## Decision and follow-up surface

Keep `/quest-run`, `/quest-yolo`, `/quest-afk`, and `/quest-back` as the supported non-T3 path. Keep `quest loop` and `quest wait decisions` in place. The former `Rotation` guidance is already absent on the current base. Do not change `quest setup`, delete skills, or retire `quest/m1/t3-async-questions-upstream.md` from this spike.

A go follow-up should use `execFile` with explicit argv, checkout `cwd`, `maxBuffer`, timeout, and cancellation, then establish idempotency for `quest pr land`. It should complete the linked-remote typed-return probe, exercise `merge_candidate` with both empty and non-empty `judge`, measure coordinator spend and dispatch latency against `/quest-yolo`, wire AFK toggles through the workflow, and measure crash recovery while a worker and question are active. Only after that evidence should production work remove `quest loop` or `quest wait decisions` and add a rollout issue.

## Validation

- `quest next --hosts local,<remote> --json` and `--afk` were run against the live Quest tree.
- T3 workflow registration, typed steps, a bounded pool, `ask`, `signal`, `withdraw`, and restart replay were exercised on the local T3 server.
- `Bun` and `Effect.command` were absent, while static and dynamic `node:child_process` imports, a `printf` child process, and direct durable `quest next` steps succeeded. The active-step restart replayed at attempt 2. The report treats the undocumented import and untested side-effect replay as insufficient for production use.
- `nix develop --command quest gate --tail 80 just check` passed.
- `nix develop --command quest gate --tail 80 just test` passed.
