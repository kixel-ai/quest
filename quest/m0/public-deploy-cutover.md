# [S] Cut over the Worker deploy to the public repository

## Goal

The Worker deploys from public `kixel-ai/quest`, both hostnames pass the production smoke checks, and the previous private repository is archived.

## Plan

Start after the monorepo implementation merges. Use the [first-deploy runbook on main](https://github.com/kixel-ai/quest/blob/main/packages/web/README.md#first-deploy-from-this-repository) after the implementation branch is removed.

## Waiting

- Maintainer (action): Before the first public deploy, authorize `kixel-ai/quest/.github/workflows/deploy.yml@refs/heads/main` on the dedicated `kixel-quest-deploy` runner group and restrict the public repository's `production` environment to protected `main`. Add environment secrets `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_D1_DATABASE_ID`, and `CLOUDFLARE_RAW_BUCKET` for the existing Worker and bindings. Use Workers Editor for the existing Worker, Account Analytics Read, and D1 write access for migrations. If the deploy must update routes or domains, grant Workers Routes Write for the affected zone. Verify existing Worker secrets are still in place. [Cloudflare Workers roles and permissions](https://developers.cloudflare.com/workers/authorization/workers/)
- Maintainer (action): Keep `QUEST_DEPLOY_ENABLED` unset and pause the previous deploy workflow. Confirm no deploy is in progress and confirm the current Worker still has both custom domains, the `*/15 * * * *` cron, and the existing D1, R2, and Durable Object bindings.
- Maintainer (action): Follow the [first-deploy runbook](https://github.com/kixel-ai/quest/blob/quest/m0/monorepo-merge/packages/web/README.md#first-deploy-from-this-repository). Check out the commit tagged on the exact serving Cloudflare version privately, verify its Durable Object RPC surface against the first public Worker commit on `main`, and set the production environment variables `DEPLOY_BASELINE_VERSION` and `DEPLOY_BASELINE_COMMIT` to that pair. Dispatch `deploy.yml` on public `main`. Confirm the public commit tag, both smoke checks, the same bindings and cron, and a signed-in factory page. Clear the two baseline variables and set the public repo variable `QUEST_DEPLOY_ENABLED=true`.
- Maintainer (action): After the public deploy is verified, preserve or move the remaining drafts and claim references from the previous repository, archive it, and verify GitHub reports it archived and the public deploy trigger is enabled.
