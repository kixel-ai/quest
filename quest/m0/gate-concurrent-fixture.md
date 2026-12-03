# [S] Diagnose the concurrent admission test’s Linux failure

## Goal

A full-suite failure identifies which caller, output or admission invariant failed, and the fixture reliably checks spacing and eventual admission.

## Plan

The report has one Linux suite failure and an isolated pass, with the failing assertion missing. In `test/gate.test.ts` the fixture snapshots stdout on child `exit`, before stdio necessarily closes. Its ready promise only resolves on a printed marker. The fixture already supplies its own load and memory readings.

Capture the assertion, child statuses and ledger. Drive delayed final output and an early child exit in the fixture, reap all spawned children, then test whether either explains the original failure. If the drained output shows an actual spacing or fairness violation, preserve that evidence for a gate fix.

## Hosts

- linux - investigate the reported full-suite failure

## Waiting

- Maintainer: For issue [1246](https://github.com/kixel-ai/quest/issues/1246), should the admission failure be investigated starting with the fixture’s child observations?
  - Plan (Recommended) - The fixture has two verifiable observation gaps while the failing assertion is unknown.
  - Close - Close for insufficient evidence and wait for another full-suite failure.

## Closes

- [#1246](https://github.com/kixel-ai/quest/issues/1246)
