# [S] Detect local branch name collisions before publishing a claim

## Goal

Prevent `quest start` from opening a draft it cannot check out because a local branch occupies a prefix of the claim name or vice versa.

## Plan

Starting [the rename cache quest](https://github.com/kixel-ai/quest/pull/2040) pushed the claim and opened the PR before Git refused to create its local branch under the existing `quest/m0/github-quota` branch. Check local ref conflicts before publishing, name the conflicting branch in the refusal, and leave it intact. Cover both prefix directions with real Git refs and verify no remote claim is left behind.
