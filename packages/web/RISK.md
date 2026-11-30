# Risk

Kixel Quest is one Cloudflare Worker, deployed from `main` on every merge, with D1, Durable Objects, and the raw log in R2.
Anyone can see the welcome page. The operator pages, such as `/factory` and the inbox, need sign-in.
Private repository data, the tokens each host's `quest` uses to post records, and the GitHub App's credentials need protection. Credential leaks, private data exposure, and stored record loss can outlast the deploy that caused them.

Some risky checks sit in busy files that are not held high below, so judge them by what they do: a change to any access check (who may read or write a repository, page, or route, as in `src/index.tsx`), or to how the queue merges and pushes to installed repositories' bases (`src/queue.ts`), is high.

## High

- `.github/` - CI workflows hold the deploy credentials and run the merge queue's checks
- `.githooks/` - its `pre-push` is the only check before code lands on `main` once pull requests run none, until this repository's queue is live
- `migrations/` - D1 schema changes apply on deploy and do not roll back
- `justfile` - its `deploy` recipe applies production D1 migrations and uploads the Worker
- `wrangler.jsonc` - the bindings, routes, crons, and Durable Object migrations the deploy ships
- `src/auth.ts` - who can sign in and what each session may do
- `src/tokens.ts` - each person's GitHub token, refreshed and sealed, which every read on their behalf uses
- `src/installation.ts` - mints the GitHub App's installation tokens, which write to every installed repository
- `src/crypto.ts` - the key that seals stored credentials, and the hashes sessions and tokens are kept as
- `src/records.ts` - issues and checks the tokens `quest` posts records with, and stores the records
- `src/webhook.ts` - checks GitHub's signature, the only thing between a forged event and the queue
- `src/visible.ts` - the one rule that keeps a private repository's data off another person's pages
- `src/risk.ts` - decides which pull requests land without the maintainer's pick
- `src/review.ts` - decides which review records count for a merge without a pick
- `src/nix.ts` - who may read the private Nix cache and push to every Nix cache, holding their B2 write keys
- `src/oidc.ts` - verifies the GitHub Actions tokens that stand in for a Nix cache write key
- `src/mbx.ts` - decides which jobs get an mbx cache key, minted with a B2 key that can mint one for any bucket
- `src/narinfo.ts` - signs what the Nix caches serve, with keys every machine using them trusts
