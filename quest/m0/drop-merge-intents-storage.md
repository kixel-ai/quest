# [XS] Drop the retired merge intent table and Cancel RPC

## Goal

Repository objects no longer keep the retired merge intent table or expose the inbox's former Cancel RPC. The raw log still replays historical merge wait times and tap attribution.

## Plan

- Decided 2026-12-01 (maintainer, /quest-run): ✅ a production deploy shipped the removal of the Merging list, Cancel route, and background merge retries. The [deploy run](https://github.com/kixel-ai/quest/actions/runs/46542164536) from public `main` at `8fea777a0a85ee9e702162d7f85e708ce0cc7985`, which has `2cb1ee52` as an ancestor, made Worker version `beb49741-6525-47f4-8643-bd97586daa62` serve at 2026-12-01 00:07:47Z. Link it in the PR validation.
- Preserve completed stretches with no closing record in the raw log yet, including PRs that are still open.
- Remove `Repository.cancel` and the local table, including its indexes, and stop copying its rows from D1. Drop existing local tables when the objects open. The [repository index D1 cleanup](/quest/m0/d1-exit/index-drop.md) owns the D1 table.
