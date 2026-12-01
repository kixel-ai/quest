# [S] Cut over the Worker deploy to the public repository

## Goal

The Worker deploys from public `kixel-ai/quest`, both hostnames pass the production smoke checks, and the previous private repository is archived.

## Plan

- The public `production` environment allows deploys from protected branches only. Its scoped `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_D1_DATABASE_ID`, and `CLOUDFLARE_RAW_BUCKET` secrets are set.
- The previous repository's deploy workflow is paused.

Decided 2026-12-01 (maintainer, /quest-run): ✅ the first public deploy is done and verified. The [deploy run](https://github.com/kixel-ai/quest/actions/runs/46542164536) (`workflow_dispatch`, success) deployed public `main` at `8fea777a0a85ee9e702162d7f85e708ce0cc7985` over baseline version `2400f60c-71c4-4507-a438-906d24a3bfd4`. It applied D1 migrations `0040`–`0043`, and Worker version `beb49741-6525-47f4-8643-bd97586daa62` has served production since 2026-12-01 00:07:47Z. Its version-specific smoke checks passed on kixel.quest and nix.kixel.quest, and the `*/15 * * * *` cron is set. The production baseline variables are cleared and `QUEST_DEPLOY_ENABLED=true` is set, so each push to `main` deploys.

Preserve or move remaining drafts and claim references from the previous repository before archiving it.

## Waiting

- kixel-ai/kixel.quest: Compare the previous repository's `main` with `packages/web` for Worker changes since the [fold](https://github.com/kixel-ai/quest/pull/1057) (2026-11-30 17:37 UTC), and port any before archiving, renumbering migrations after this repository's. The last check found none.
- kixel-ai/quest: Confirm that [outside collaborator support](https://github.com/kixel-ai/quest/pull/1100), the public equivalent of the previous repository's fix, lands; another session owns it.
- Maintainer (action): Sign in at https://kixel.quest and check that the factory page opens, as the first-deploy runbook requires; the deploy's smoke checks ran signed out.
- Maintainer (action): Once the ports and the signed-in check are complete, approve archiving the previous repository. Verify GitHub reports it archived.
