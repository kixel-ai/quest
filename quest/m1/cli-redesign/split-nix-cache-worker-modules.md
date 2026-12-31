# [S] Split packages/cache/src/nix.ts and unify cache authorization policy

## Goal

Decompose `packages/cache/src/nix.ts` (879 LOC) into focused pure and I/O modules (`nix/range.ts`, `nix/stream.ts`, `nix/read.ts`, `nix/push.ts`) and extract a single pure `packages/cache/src/policy.ts` authorization layer shared across `nix`, `tasks`, and `mbx`.

Non-goals: changing cache Worker HTTP routes, R2/B2 buckets, or authorization semantics (hardened first in `/quest/m0/ci/harden-nix-cache-worker.md`).

## Plan

Decided 2026-12-31 (maintainer, `/quest-plan` after codebase bug hunt): ✅ split `packages/cache/src/nix.ts` and unify cache authorization in its own `[S]` quest gated on `harden-nix-cache-worker.md` so Worker architecture cleanup lands cleanly with minimal blast radius (rejected: combining the Cloudflare Worker split with CLI/core monolith splits).

- Extract `packages/cache/src/policy.ts` consolidating OIDC/static-token/ruleset admission across `nix.ts`, `tasks.ts`, and `mbx.ts` on top of unified `oidc.isJwt` detection.
- Split `packages/cache/src/nix.ts` into `nix/range.ts` (pure RFC 9110 Range parser), `nix/stream.ts` (resumable reader with explicit EOF/backoff handling), `nix/read.ts`, and `nix/push.ts`.
- Keep the exhaustive auth-matrix, `tags.ts`, `narinfo.ts`, and `resume()` fault-injection tests green under `just gate`.

## Required

- [Harden Nix cache Worker auth, resumable streaming, and narinfo conflict checks](/quest/m0/ci/harden-nix-cache-worker.md) - closes live Worker bugs and adds the auth/stream proof suites before splitting `nix.ts`
