# [S] Choose the milestone that gates newly planted audits

## Goal

New audit stubs from `quest init` wait for the intended development work when m0 can repeatedly empty and refill.

## Plan

`planAudits` currently selects the **lowest** open milestone with `Math.min`. When only m0 is open it plants into m1 with an m0 requirement. Check a fresh repository, only m0 open, m0 alongside multiple development milestones, and a second init with existing stubs. Preserve explicit triggers on existing audits.

## Waiting

- Maintainer: How should `quest init` place new audit stubs now that m0 holds recurring release blockers? [Issue 1226](https://github.com/kixel-ai/quest/issues/1226)
  - Import and depend on the last open non-m0 milestone (Recommended) - plant in its successor, or in m1 without a dependency when there is no open development milestone.
  - Import and omit all generated prerequisites - simpler but milestone prose cannot enforce ordering.
  - Close and document current behavior - retains the lowest open milestone rule and audits become eligible the first time m0 clears.

## Closes

- [#1226](https://github.com/kixel-ai/quest/issues/1226)
