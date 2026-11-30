# [S] Cut over the Worker deploy to the public repository

## Goal

The Worker deploys from public `kixel-ai/quest`, both hostnames pass the production smoke checks, and the previous private repository is archived.

## Plan

Land the [deployment safeguards](https://github.com/kixel-ai/quest/pull/1086) before the first public deploy. Keep this quest open until production verification and archiving are complete.

- The public `production` environment allows deploys from protected branches only. Its scoped `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_D1_DATABASE_ID`, and `CLOUDFLARE_RAW_BUCKET` secrets are set. The deploy needs Workers Editor for the existing Worker, Account Analytics Read, and D1 write access. If it needs to update routes or domains, it also needs Workers Routes Write for the affected zone.
- The previous repository's deploy workflow is paused.
- The initial two-way Durable Object RPC check passed against serving commit `81d2307c`.

After the safeguards land, use the [first-deploy runbook on main](https://github.com/kixel-ai/quest/blob/main/packages/web/README.md#first-deploy-from-this-repository). Confirm there is no deploy in progress, `QUEST_DEPLOY_ENABLED` is unset, and the current Worker has its existing secrets, both custom domains, the `*/15 * * * *` cron, and the D1, R2, and Durable Object bindings. Verify the exact serving version (`2400f60c-71c4-4507-a438-906d24a3bfd4` at the last check) and rerun the compatibility check privately against the current public tip of `main`. Use the newly verified pair if either side has changed.

Verify the first public deployment's commit tag, version-specific smoke checks on both hostnames, bindings, cron, and signed-in factory page. Once verified, clear the production baseline variables and set the public repository variable `QUEST_DEPLOY_ENABLED=true`. Preserve or move remaining drafts and claim references from the previous repository before archiving it.

## Waiting

- Maintainer (action): After compatibility is verified, approve the first public deploy. Set production environment variables `DEPLOY_BASELINE_VERSION` to `2400f60c-71c4-4507-a438-906d24a3bfd4` if it is still the verified serving version and `DEPLOY_BASELINE_COMMIT` to the full verified public commit SHA. Dispatch `deploy.yml` on public `main`.
- kixel-ai/kixel.quest: Compare the previous repository's `main` with `packages/web` for Worker changes since the [fold](https://github.com/kixel-ai/quest/pull/1057) (2026-11-30 17:37 UTC). Port any changes required to preserve production behavior before the first public deploy. Port remaining post-fold Worker changes before archiving, renumbering migrations after this repository's. [Outside collaborator support](https://github.com/kixel-ai/kixel.quest/pull/321) has its own owner; confirm its public equivalent before archiving if it lands in the previous repository.
- Maintainer (action): Once production is verified, public push deploys are enabled, and the ports are complete, approve archiving the previous repository. Verify GitHub reports it archived and the public push trigger is enabled.
