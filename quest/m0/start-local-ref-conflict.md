# [XS] Give recovery steps when a local branch blocks a quest claim checkout

## Goal

Let an agent resume a successful remote claim when Git cannot create the matching local branch, without deleting or renaming anyone else's branch.

## Plan

In [PR 2032](https://github.com/kixel-ai/quest/pull/2032), a local `quest/m0/github-quota` branch blocked creation of `quest/m0/github-quota/hook-gh-job-logs`. After opening the draft, `checkout` in `packages/cli/src/start.ts` tried both `switch` and `update-ref` and reported only the Git error. Detect local parent or child ref conflicts and name the claim SHA, a safe local alias, the explicit push refspec and the review branch override in the recovery message. Test a local-only collision with a successful remote claim and verify the original ref stays intact.
