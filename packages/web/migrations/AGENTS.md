# Migrations

A deploy applies migrations before the new Worker goes live, and a failed deploy leaves the old Worker serving the new schema.
So every migration must work with the Worker one deploy back.

- Add in one PR; drop, rename, or tighten only in a later PR, once a successful `deploy` run on `main` shipped the code that stopped using it. That PR's `## Validation` links the run: a failed or dropped pending run means a later merge alone proves nothing.
- Durable Object class deletions and renames in `wrangler.jsonc` follow the same rule.
- Migrations don't roll back, and neither does a deploy.
