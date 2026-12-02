# [XS] Accept protected refs/heads/stable pushes in packages/cache

## Goal

`packages/cache` accepts protected `refs/heads/stable` OIDC pushes for Nix closures (and aligns `tasks.ts` from `refs/heads/release` to `refs/heads/stable`), using the same visibility and protection checks as `refs/heads/main`, so release builds on `stable` publish and reuse cached closures.

Non-goals: accepting unprotected branches, accepting legacy `refs/heads/release`, or editing retired `packages/web/src/nix.ts`.

## Plan

Decided 2026-12-02 (maintainer, `/quest-import` of [kixel-ai/quest#1199](https://github.com/kixel-ai/quest/issues/1199)): ✅ accept `refs/heads/stable` only in `packages/cache`, aligning with [release-check-target.md](/quest/m0/ci/release-check-target.md)'s rename of `release` to `stable` and replacing `refs/heads/release` in `packages/cache/src/tasks.ts` too (rejected: accepting both `refs/heads/stable` and `refs/heads/release` during transition, which leaves legacy branch names behind).

Current code (after [kixel-ai/quest#1180](https://github.com/kixel-ai/quest/pull/1180) split stateless caches into `packages/cache`):
- `packages/cache/src/nix.ts` (`push`) checks `claims.ref === "refs/heads/main" || release || tag` (where `release` is `refs/tags/v*`), rejecting `refs/heads/stable` with 403.
- `packages/cache/src/tasks.ts` (`BRANCHES`) still lists `"refs/heads/release"` instead of `"refs/heads/stable"`.

Implementation notes:
- Allow `claims.ref === "refs/heads/stable"` alongside `refs/heads/main` and tags in `packages/cache/src/nix.ts` (under the same `claims.protected && EVENTS.has(claims.event)` and public/private visibility rules) and update the 403 error message to name `main`, `stable`, and tags.
- Replace `"refs/heads/release"` with `"refs/heads/stable"` in `packages/cache/src/tasks.ts` (`BRANCHES`), update the stale doc comment at `packages/cli/src/cache-push.ts:299` (which currently says only a protected `main` run is accepted; the function itself picks buckets by tag vs `public-ci` and has no branch check), and update `packages/cache/README.md` to document the `stable` policy.
- Check `packages/cache/src/mbx.ts` (`write`) as well: if `stable` builds push to mbx or if mbx stays `main`-only, keep the rule explicit and documented.

Tests: workerd tests in `packages/cache/test/cache.test.ts` verifying a protected `refs/heads/stable` push is accepted for both public and private repos (routed to the matching bucket), an unprotected `refs/heads/stable` push is refused with 403, and `refs/heads/release` and arbitrary feature branches are refused.

## Closes

- [#1199](https://github.com/kixel-ai/quest/issues/1199)

## Related

- [Uniform main/stable promotion and release gate](/quest/m0/ci/release-check-target.md) - standardizes managed repositories on `main` and `stable`
