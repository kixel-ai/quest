# [S] Keep a merged PR terminal across same-second deliveries

## Goal

A delayed open snapshot sharing a GitHub timestamp with the merge leaves the PR merged in the index, claim views and open-PR list.

## Plan

`pulls` currently versions rows by `updated_at` alone. Choose a deterministic tie rule that keeps a merge terminal while allowing a genuine reopen of a closed-unmerged PR. Exercise both delivery orders and redelivery through the webhook, then verify `pulls FINAL` and `v_open_prs` after ClickHouse merges. Include a later reopen and the linked quest’s claim.
