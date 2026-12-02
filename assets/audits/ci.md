# CI audit

Goal: scheduled, release-gate, and dispatched CI runs only essential signal, and every CI job runs warm. (Other workflows' signal and runtime, test timing, the dev loop, and artifact size belong to `cost`; release branching and merge-queue mechanics are out of scope.)

Measure and audit:
- **Jobs**: table every workflow and job (nightly, weekly, release gate, dispatch) by 30-day pass rate, p50 duration, cache hit % per layer (Nix binary cache such as `nix.kixel.quest`, compiler cache such as `mbx`, `quest run` task cache), 30-day job-hours, unique bugs caught in 90 days (failures traced to a distinct fix, not reruns of one), runner class, and non-scheduled dispatch/bisect job-hours. Read run history from the forge API rather than rerunning.
- **Cold builds**: every job, merge queue included, building from scratch where one of those caches should hit is a bug; find why it missed (key churn, unpinned inputs, missing substituter or credentials, non-hermetic task, cache disabled) and fix it.
- **Bisect & dispatch**: bisects and branch dispatches run only the single failing task or test, never a whole nightly workflow; each full-workflow bisect or agent dispatch is a bug (a maintainer's deliberate full run is not).
- **Always-red jobs**: a job failing most of the last 30 days gets its root cause fixed or filed as an issue; it signals nothing while red.
- **Tiers**: the nightly holds only essential cross-platform, FFI, packaging, and feature-matrix signal and stays within 5–15 minutes warm; heavy formal, exhaustive, or nondeterministic suites (fuzzing, miri, constant-time checks, mutation testing, slow proofs, real-time quality checks, full interop matrices) run weekly as signal-only.

Delete redundant or low-signal jobs whose platform, feature, and target another scheduled job still covers (noting their measured job-hours and the bugs they caught in the PR), demote heavy suites to weekly, and fix cache misses and full-workflow bisects or agent dispatches in this PR; file follow-up issues for structural fixes (new cache layers, runner moves). Dropping a platform, feature, or release target from scheduled CI is a maintainer decision. Record per-repository baselines (nightly wall-clock p50/p90, cache hit % per layer, 30-day job-hours) and intentional exclusions in the next stub.
