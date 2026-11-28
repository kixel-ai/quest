# Invariants audit

For each invariant that matters, state what must hold, where the code relies on it, and what breaks if it is false. Rank by the cost of a violation, such as an incorrect charge, unauthorized access, or lost data. Start with the most costly even when another is easier to prove.

Look for assumptions in comments and names, gaps between a check and a write, retried or replayed writes, concurrent writers to one record, values two components must agree on, persisted state transitions, and arithmetic on peer-supplied values.

Identify what makes a violation impossible, such as a type, a database constraint, or one owner of a transition. Where correctness depends on event order, check the invariant with the repository's model checker. For a pure function, property-test the real implementation. Record the evidence and its scope. For each counterexample, preserve the smallest failing input or sequence of events in a fix quest. Leave unresolved invariants visible with the work needed to check them.

For invariants over stored state, where deployed data is available and safe to read, run a read-only query for violations. Record the query, scope, and count, including which stores went unchecked. A matching row is a counterexample. Zero matches describe the observed data only.

For each existing model, compare its actions and assumptions with implementation changes since the commit it last matched. Resolve a disagreement against the intended invariant, fixing the code or the model as the evidence warrants. Re-run the checker and record the code revision checked for the next audit.
