# [S] Account for unrouted sessions in model-cell reports

## Goal

Historical and direct sessions contribute their known spend and linked PR outcomes without inventing a routing pick.

## Plan

Migration 0008 filters `model IS NOT NULL` in both the session and PR membership inputs. Exercise a routed session, an unrouted single-model session, mixed spend, missing effort and unknown size. Reconcile spend to `v_sessions`, preserve unique PR counts within a cell and distinguish unassigned spend. Verify the chosen attribution rule in `v_model_cells` and the routing report.

## Waiting

- Maintainer: How should model cells account for a historical session with no recorded routing pick? ([issue 1235](https://github.com/kixel-ai/quest/issues/1235))
  - Separate measured from routed attribution (Recommended) - show recorded model spend and linked PR size where known, label missing effort or ambiguous attribution, and preserve the distinction from a deliberate routing pick.
  - Assign the largest-spend model to the session - produces one cell per session but can misattribute mixed-model work and PR outcomes.
  - Show all unrouted work in an unknown cell - reconciles totals without using model evidence that some sessions do have.

## Related

- [Routing view](/quest/m0/insight/routing-view.md) - consumes cell costs and PR outcomes.
