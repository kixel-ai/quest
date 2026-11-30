# [M] Delegated sessions record their routing

## Goal

A writer, iterate, or review session a coordinator dispatches through `delegate_task` or a native subagent, rather than `quest agent`, carries the same `routing` in its record as a `quest agent start --size` session: the size its entry was ranked for, the entry, its writer A/B arm and cohort, and each entry passed over with why.

## Plan

`quest agent start --size` and `quest review` seats record routing (`packages/cli/src/routing.ts`), but the README's Headless agents section has coordinators reach `quest agent` only when neither `delegate_task` nor a native subagent can set the entry, so most writer sessions record none, and an armed writer's cohort reaches Kixel Quest only through its `Implementer:` line.

Tests: a session dispatched without `quest agent` records the routing its brief named, a fallback included; an armed one records its cohort.

## Waiting

- Maintainer: Where does a session dispatched without `quest agent` get its routing record from?
  - The child records it (Recommended) - the brief carries one `quest records route --size <size> --harness <h> --model <m> --effort <e> [--arm --cohort] [--passed <entry>=<reason>]` line the child runs first, writing routing for its own session, found from its environment as `quest gate` finds a wait's session; works on every dispatch path and replaces the fields `Implementer:` lines carry.
  - The coordinator records it - the coordinator writes routing under the child's session ID once its dispatch tool reports it; no step in the child, but not every tool reports that ID, and a child's record may be sent first.
  - Dispatch writers only through `quest agent` - no new command, but gives up `delegate_task`'s worktree handling and the harness's own task view.
