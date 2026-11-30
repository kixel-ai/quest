# Keep only global state in D1

## Goal

D1 holds only global state: `app`, `people`, `tokens`, `sessions`, `accounts`, `record_tokens`, `deliveries`, `installations`, `pending_installations`, `github_windows`, `github_graphql_windows`, `github_spend`, `github_routes`, `github_samples`, `github_hosts`, `repositories`, `raw_cursors`, `raw_skipped`, `transcript_reads`, a person's log of who read their transcripts, and `session_owners`, each session's sender and repository, which a transcript's URL names neither of.
Every repository's rows live in that repository's Durable Object SQLite, so one repository's load never takes D1 down for the rest of the site, and no code budgets its queries against D1's per-invocation limit.
Every page keeps what it shows today. The R2 raw log stays the source of truth that derived views rebuild from.

## Plan

Decided 2026-11-25 (maintainer, `/quest-plan`). The reason for the move: on 2026-11-25, about four `/factory` loads in a row overloaded D1, and for seconds every query on the site failed, sign-in and webhooks included. Budgets such as `runs.COST` and `judging.QUERIES` shape code around D1's 1,000 queries per invocation.
- ✅ Move every repository's rows out of D1 (rejected: only the high-volume tables, which leaves the shared overload path; dropping the move for query tuning).
- ✅ Cross-repository pages fan out (superseded 2026-11-28 by [ReadHub](/quest/m0/fast-pages/read-hub.md) and simplified 2026-11-29 by org-scoped auth in internal only):
  - Heavy per-repository tables stay in each repository's `Repository` DO while `ReadHub` serves precomputed cross-repository snapshots in one RPC, keeping D1 strictly global.
- ✅ One database per repository, in its `Repository` DO (rejected: each DO owning its own tables, which turns today's SQL joins into RPC):
  - The queue and run-read tables join the index there. (Hosted forge tables and Durable Objects are removed by [the storage cleanup](/quest/m0/remove-retired-forge-storage.md).)

Each child moves one group of tables, with every writer, reader, and rebuild of those tables, in one PR.
- Derived views rebuild into the DO from the R2 log.
- The index is a cache of GitHub, yet it is copied too, so pages and the queue stay whole until a marker under `src/reread/` reads it again. Read alone, a repository's pulls stay empty for up to a sweep or two after the deploy, and the queue would drop the class picks it reads from them.
- Primary state (queue picks, hosted pulls, detector filings) is copied from D1 once. A row the previous Worker writes during the deploy window must not be lost.
  - `src/store.ts` does this for the index: each repository's object copies its rows from D1 when it first opens, and catches up once the window has passed. The other children extend its table lists.
- Each D1 table is dropped in a later PR, after a successful deploy, as `migrations/AGENTS.md` says.

The `index` child adds the fan-out reader the other children use.

This epic's own work, once every child lands:
- Drop any per-repository D1 table left over.
- Delete query budgets that only D1 needed.
- Make `just check` fail on a migration that adds a table keyed by repository to D1.
