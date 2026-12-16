# [S] Cut over and verify mbx-public on Cloudflare R2

## Goal

Roll out R2-backed `mbx-public` safely across pinned `setup-mbx` consumers, deploy `packages/cache` with R2 temporary-credential secrets, verify live hosted public Rust builds read, write, and handle conditional writes cleanly on R2 without B2 requests, and report the obsolete B2 `mbx-public` key and bucket for separate retirement approval once production runs stabilize.

## Plan

Decided 2026-12-16 (maintainer, `/quest-import` of [#2144](https://github.com/kixel-ai/quest/issues/2144)): ✅ keep `mbx-public` cutover separate from `tasks-*` and Nix (`nix.kixel.quest` is already live on R2 from [#2080](https://github.com/kixel-ai/quest/pull/2080)/[#2088](https://github.com/kixel-ai/quest/pull/2088)). This quest owns `## Closes` for `#2144` so downstream `moq-dev/moq` quests (`quest/0.22.0/ci/retire-infra-nix.md` and `quest/0.22.0/ci/mbx-b2-verify.md`, which waits for `#2144` to close plus 30 days of R2 Nightlies) unblock only after production `mbx-public` is live on R2.

Rollout steps (expand before contract):

1. **Bump pinned downstream `setup-mbx` consumers first:** check every downstream repository referencing `kixel-ai/quest/.github/actions/setup-mbx` (notably `moq-dev/moq`'s `.github/actions/rust-cache/action.yml`, pinned by commit SHA) and update them to a `main` SHA containing [mbx-r2.md](/quest/m0/mbx-r2.md)'s `AWS_SESSION_TOKEN` support. Confirm they still pass against the live B2 Worker before switching the backend.
2. **Stage Worker secrets for `mbx-public`:** confirm the private `mbx-public` R2 bucket (30-day object expiration lifecycle, public endpoints disabled) provisioned during [mbx-r2.md](/quest/m0/mbx-r2.md) is ready (or create it if the proof used a disposable bucket), and stage the required R2 temp-credential minting secrets in `packages/cache` (`wrangler.jsonc`) while keeping the prior B2 Worker version and B2 secrets intact for rollback.
3. **Deploy and verify live:** deploy `packages/cache`, verify a real GitHub-hosted public Rust workflow run (`moq-dev/moq` or another admitted public repo) trades its OIDC token at `https://kixel.quest/mbx/credentials`, passes `mbx doctor --json` with `AWS_SESSION_TOKEN`, writes and restores artifacts from R2 `mbx-public` with conditional writes active, and makes zero requests to Backblaze B2. Update `quest/README.md` to mark `mbx` live on R2 alongside Nix.
4. **Keep B2 rollback and report obsolete B2 resources for separate retirement:** keep the old `MBX_B2_KEY_ID` / `MBX_B2_KEY` minting key and B2 `mbx-public` bucket intact through initial production runs as a rollback path. Once live verification succeeds, inventory remaining consumers and report the obsolete B2 `mbx-public` key and bucket for separate maintainer retirement approval (matching the prior Nix R2 cutover), leaving `tasks-public`, `tasks-private`, and `moq.pro` B2 buckets untouched.

## Required

- [Move shared mbx-public Rust cache off Backblaze B2 onto Cloudflare R2](/quest/m0/mbx-r2.md) - lands `setup-mbx` `AWS_SESSION_TOKEN` support, R2 temp-credential minting, and concurrent conditional-write proof first

## Closes

- [#2144](https://github.com/kixel-ai/quest/issues/2144)

## Related

- [Alias nix.moq.dev onto nix.kixel.quest](/quest/m2/nix-cache.md) - separate Nix alias follow-up
- `moq-dev/moq` downstream quests waiting on `#2144`: `quest/0.22.0/ci/retire-infra-nix.md` and `quest/0.22.0/ci/mbx-b2-verify.md`
