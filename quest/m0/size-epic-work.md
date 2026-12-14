# [S] Size an epic's own work before its last child lands

## Goal

Make the existing title size tell the merge queue whether an epic has work of its own. An unsized epic groups its children. A sized epic has a final task that becomes eligible only after all its children finish.

## Plan

Decided 2026-12-13 (maintainer, /quest-run) after [the GitHub quota queue failure](https://github.com/kixel-ai/quest/pull/2033). ✅ Use the normal quest size for the final task. Rejected a new marker, guessing from prose at merge time and assigning every empty group a follow-up.

- Update the epic and sizing rules in `assets/AGENTS.md` and the README examples. Size only the remaining task, even with children present. Keep directory membership, inherited blockers, and permanent root and milestone READMEs unchanged. A size must never make a parent startable early.
- Audit every nested epic README in this repository. Keep the actual work in its Goal and Plan. Examples include the final checks for telemetry, CI and insight, and the slim CLI and documentation work. Preserve issue ownership. A group with no final task needs no edit.
- Document the adoption order for existing and newly enrolled repositories. Update the planning instructions in use, size outstanding tasks, then enable cleanup. A watcher upgrade cannot infer that review from a CLI pin.

Verify a sized parent still blocks on its children and becomes a normal quest after the last one finishes. Check the real tree with `quest check` and `quest unblocked`. This step deletes no READMEs.
