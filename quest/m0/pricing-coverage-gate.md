# [XS] Fail tests when a routed model has no catalog price

## Goal

`just test` fails when any model in `WRITERS`, `REVIEWS`, or `ADVICE` (`packages/cli/src/models.ts`) has no price in the pinned `token-max` catalog, so a model ladder change cannot ship and silently record `$0` spend.

Non-goals: adding prices in `kixel-ai/quest` (owned by `kixel-ai/token-max`), or exempting an unpriced model from the test.

## Plan

Decided 2026-12-22 (maintainer, `/quest-plan` factory audit): ✅ gate the shipped ladder on catalog coverage. Split from [the health check and telemetry gaps](/quest/m0/host-telemetry-gaps.md), which can land now, because this test fails until `claude-opus-5-6` is priced: it leads every `WRITERS` size and sits in `REVIEWS` and `ADVICE`.

- Bump the `token-max` lock in `flake.nix` to a revision that prices every routed model.
- Add the test in `test/`, reading models from the three ladders rather than a second list. See it fail with one routed model removed from the catalog fixture.

## Waiting

- kixel-ai/token-max: [token-max#518](https://github.com/kixel-ai/token-max/issues/518) prices `claude-opus-5-6`; check that `src/prices/models.json` on `main` lists it

## Related

- [Alert on unpriced sessions and fix host telemetry gaps](/quest/m0/host-telemetry-gaps.md) - catches an unpriced model in live sessions
- [Model check](/quest/m1/model-check.md) - owns the model ladders this gates
