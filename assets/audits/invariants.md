# Invariants audit

For each invariant that matters, state what must hold, where the code relies on it, and what breaks if it is false. Rank by the cost of a violation, such as an incorrect charge, unauthorized access, or lost data. Start with the most costly even when another is easier to prove.

Look for assumptions in comments and names, gaps between a check and a write, retried or replayed writes, concurrent writers to one record, values two components must agree on, persisted state transitions, and arithmetic on peer-supplied values.

Identify what makes a violation impossible, such as a type, a database constraint, or one owner of a transition. For a pure function, property-test the implementation. When event order matters, run the repository's model checker when a model covers this invariant. Otherwise exercise the implementation with controlled event sequences. Record which cases the evidence covers and what remains unresolved. If new tooling would resolve a gap, propose it as a follow-up with its cost.

Preserve the smallest failing input or event sequence in the fix's regression test, or in a fix quest when the work needs its own PR.

For invariants over stored state, check deployed data when the stub's Plan identifies a safe, authorized read-only connection or query method. If a deployed store is relevant but the Plan does not cover access, ask the maintainer to authorize the sanitized query or leave the store unchecked under `## Waiting`. Count violations in the store. Report only the query with sensitive literals removed, its scope and the count. Use synthetic data to reproduce a matching row. Zero matches describe the observed data only. Name any stores left unchecked.

For each existing model, compare its actions and assumptions with implementation changes since the commit it last matched. Without a baseline, compare it with the current code. Resolve a disagreement against the intended invariant, fixing the code or the model as the evidence warrants. Re-run the checker and record the checked revision in the next stub's Plan.

If the repository has no invariants whose violation warrants another run, propose listing this audit under `## Skipped audits`.
