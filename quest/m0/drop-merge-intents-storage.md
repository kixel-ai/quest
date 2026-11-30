# [XS] Drop the retired merge intent table and Cancel RPC

## Goal

Repository objects no longer keep the retired merge intent table or expose the inbox's former Cancel RPC. The raw log still replays historical merge wait times and tap attribution.

## Plan

- Verify a successful production Worker deploy shipped the removal of the Merging list, Cancel route, and background merge retries. Link the deploy in the PR validation.
- Preserve completed stretches with no closing record in the raw log yet, including PRs that are still open.
- Remove `Repository.cancel` and the local table, including its indexes, and stop copying its rows from D1. Drop existing local tables when the objects open. The [repository index D1 cleanup](/quest/m0/d1-exit/index-drop.md) owns the D1 table.

## Required

- [Cut over the Worker deploy to the public repository](/quest/m0/public-deploy-cutover.md) - provides a verified production deploy
