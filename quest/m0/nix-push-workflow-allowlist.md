# [S] Restrict Nix cache OIDC pushes to nix-cache.yml and tag public-release writes

## Goal

Restrict `nix.kixel.quest` `/push/*` OIDC admission in `packages/cache` to the repository's own `.github/workflows/nix-cache.yml` publishing workflow, refusing any other workflow identity with an error naming the allowed workflow, and restrict `public-release` writes to tag refs, leaving `mbx` and `tasks` admission unchanged.

Non-goals: adding per-repository workflow configuration (`wrangler.jsonc` overrides or `quest.toml` allowlists), changing `POST /mbx/credentials` or `POST /tasks/{lookup,upload}` OIDC admission, or migrating `moq-dev/moq` off static Nix cache secrets.

## Plan

Decided 2026-12-11 (maintainer, `/quest-run`):

- ✅ Plan as a new `[S]` quest in `m0` (`quest/m0/nix-push-workflow-allowlist.md`, `## Closes` [#1797](https://github.com/kixel-ai/quest/issues/1797)) (rejected: closing; folding into [nix-cache.md](/quest/m2/nix-cache.md), [nix-private-per-org.md](/quest/m0/nix-private-per-org.md), or [setup-mbx-guards.md](/quest/m0/ci/setup-mbx-guards.md)).
- ✅ Configless: hard-code `.github/workflows/nix-cache.yml` (the path `quest new` scaffolds in `packages/cli/src/scaffold.ts` and every live OIDC publisher uses) as the sole Nix publisher, with no `wrangler.jsonc` map or repo config (rejected: a fixed list such as `nix-cache.yml` + `release-nix.yml`; a default plus per-repo `NIX_PUSH_WORKFLOWS` overrides in `wrangler.jsonc`; reading an allowlist from each repo's `quest.toml`).
- ✅ Require both `workflow_ref` and `job_workflow_ref` to be present and equal `<claims.repository>/.github/workflows/nix-cache.yml@<claims.ref>` (case-insensitive owner/repo, exact workflow path and ref), parsed in `packages/cache/src/oidc.ts` as optional claims so `mbx` and `tasks` are unaffected (rejected: `job_workflow_ref` only).
- ✅ Fold in server-side `public-release` restriction: refuse `public-release` writes unless `claims.ref` is a tag ref (`packages/cache/src/nix.ts`), matching the client's `targetCache()` in `packages/cli/src/cache-push.ts` (rejected: separate follow-up; skip).

Implementation design (`packages/cache/src/oidc.ts`, `packages/cache/src/nix.ts`, `packages/cache/README.md`, `packages/cache/test/cache.test.ts`):

1. **Optional workflow claims (`packages/cache/src/oidc.ts`):**
   - Extend `Claims` with optional `workflowRef?: string` and `jobWorkflowRef?: string`.
   - In `verify()`, extract `claims.workflow_ref` and `claims.job_workflow_ref` when present as strings (otherwise `undefined`) so `mbx` and `tasks` callers and tokens remain unaffected.
2. **Nix `/push/*` workflow admission (`packages/cache/src/nix.ts`):**
   - Hard-code `.github/workflows/nix-cache.yml` as the sole allowed workflow path for `/push/{missing,upload,narinfo,refresh}`.
   - In `push()`, require both `claims.workflowRef` and `claims.jobWorkflowRef` to be present and match `<claims.repository>/.github/workflows/nix-cache.yml@<claims.ref>`, comparing `<owner>/<repo>` case-insensitively and the `/.github/workflows/nix-cache.yml@<claims.ref>` suffix with exact case.
   - Run this check before `access.push()` and `tagGuarded()` so unauthorized workflows return HTTP 403 immediately with a JSON error naming `.github/workflows/nix-cache.yml`, without triggering GitHub App installation token or ruleset lookups.
   - Preserve existing ref (`main`, `stable`, `refs/tags/*`), `ref_protected`, `EVENTS`, owner (`access.push`), and non-`v*` tag ruleset (`tagGuarded`) checks; leave `packages/cache/src/mbx.ts` and `packages/cache/src/tasks.ts` unchanged.
3. **Tag-only `public-release` targets (`packages/cache/src/nix.ts`):**
   - Narrow `targets` for `claims.visibility === "public"` so tag refs (`release || tag`) target `[pushBuckets[0]]` (`public-release`) and branch refs (`refs/heads/main`, `refs/heads/stable`) target `[pushBuckets[1]]` (`public-ci`), matching `targetCache()` in `packages/cli/src/cache-push.ts`. `target()` then refuses `"cache": "public-release"` on non-tag refs with HTTP 403 (and `refresh()` refuses tag refs with HTTP 403), while `pusher.publicBuckets` stays intact for conflict and missing-path checks.
4. **Docs and contract tests (`packages/cache/README.md`, `packages/cache/test/cache.test.ts`):**
   - Update `packages/cache/README.md` to document the `.github/workflows/nix-cache.yml` workflow requirement and tag-only `public-release` restriction.
   - Update Nix push test tokens in `packages/cache/test/cache.test.ts` to carry matching `workflow_ref` and `job_workflow_ref` claims while verifying `mbx` and `tasks` tests still pass when workflow claims are omitted or belong to another workflow.
   - Add tests for: valid `main`, `stable`, `v*` tag, and guarded non-`v*` tag pushes from `.github/workflows/nix-cache.yml` (including mixed-case `owner/repo`); HTTP 403 refusal naming `.github/workflows/nix-cache.yml` when `workflow_ref` or `job_workflow_ref` is missing, names another workflow, mismatches across caller and reusable workflow, mismatches repository or ref, or uses wrong path casing; HTTP 403 refusal of `"cache": "public-release"` on protected `main` and `stable` runs and acceptance on protected tag runs; and unchanged `POST /mbx/credentials` and `POST /tasks/{lookup,upload}` admission.
5. **Live publishers, cross-repo impact, and rollout:**
   - Must not break the three live OIDC Nix publishers (`kixel-ai/quest`, `kixel-ai/rust2`, and one private `moq-dev` repository), all of which publish from `.github/workflows/nix-cache.yml`.
   - Cross-repo consequence: `moq-dev/moq` currently publishes Nix paths from `cache.yml`, `cache-warm.yml`, and `release-nix.yml` with static secrets; when it adopts OIDC (tracked in [nix-cache.md](/quest/m2/nix-cache.md)), it will fold those publishers into `.github/workflows/nix-cache.yml`.
   - Live enforcement requires a manual `kixel-quest-cache` Wrangler deploy after the code PR merges (`packages/cache/README.md`: `wrangler versions upload` and `wrangler versions deploy`, verified via `X-Cache-Worker-Version` and a passing live `.github/workflows/nix-cache.yml` publish). When implementing this quest, do not delete it on merge; rewrite it to the remaining post-merge deploy and live verification under `## Waiting` as a `Maintainer (action):` step, then delete it once live enforcement is confirmed.

## Closes

- [#1797](https://github.com/kixel-ai/quest/issues/1797)

## Related

- [Alias nix.moq.dev onto nix.kixel.quest after moq-dev/moq migrates](/quest/m2/nix-cache.md) - `moq-dev/moq` folds its Nix publishers into `.github/workflows/nix-cache.yml` when adopting OIDC
- [Give each organization its own private Nix cache bucket](/quest/m0/nix-private-per-org.md) - shares `packages/cache` Nix push admission and manual Worker deploys
- [Add write: false, shallow-writer refusal, and probe retries to setup-mbx](/quest/m0/ci/setup-mbx-guards.md) - related OIDC tightening on the `mbx` surface
