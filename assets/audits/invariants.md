# Invariants audit

Identify the invariants that matter most, ranked by violation cost (incorrect charges, unauthorized access, data loss), stating what must hold, where code relies on it, and what breaks if false.

Look for: assumptions in comments/names, check-then-write races, retried/replayed writes, concurrent writers, cross-component value agreement, persisted state transitions, and arithmetic on peer input.

Verify each: note what prevents violations (types, DB constraints, single owner), property-test pure functions, run/update existing model checkers (reconciling drift against current code and recording the checked commit in the next stub), or exercise controlled event sequences. Record coverage and gaps, and file follow-up issues for tooling, with its cost. Preserve minimal failing inputs/sequences as regression tests (or in a fix issue).

For stored state, query deployed data only via an authorized read-only method in the stub's Plan (otherwise ask or list under `## Waiting`); report only sanitized queries, scope, and violation counts, reproducing matches with synthetic data and naming unchecked stores. If no invariants warrant recurring runs, propose adding this audit to `## Skipped audits`.
