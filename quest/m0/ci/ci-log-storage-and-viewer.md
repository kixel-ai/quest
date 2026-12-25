# [M] Add R2 CI log storage, redaction, and kixel.quest log viewer

## Goal

Provide fast, secure, clickable full-log storage and inline GitHub Check Run excerpts for direct fleet CI runs (`packages/protocol`, `packages/cache`, `packages/server`):

- **Separate public and private R2 log buckets (`packages/cache`):**
  - Add authenticated log upload (`PUT /ci/logs/<id>`) authorized only for the fleet CI scheduler's bearer token (rejecting static org tokens and unauthenticated uploads), storing gzip-compressed structured task logs in `ci-logs-public` (for public repositories) or `ci-logs-private` (for private repositories) with 30-day R2 lifecycle expiry and `Cache-Control: immutable` for completed logs.
  - Add log read (`GET /ci/logs/<id>`): publicly readable with no login for `ci-logs-public` (so external contributors clicking `Details` on a GitHub Check Run can inspect failures immediately), and gated behind Cloudflare Access JWT (maintainer web access) or a static org read token scoped to the log's owning organization for `ci-logs-private` (returning 401/403 without leaking existence of private log IDs across organizations).
- **Redaction and Check Run summary formatter (`packages/core` / `packages/protocol`):**
  - Implement deterministic secret/credential redaction (tokens, bearer headers, GitHub/AWS/BWS/Cloudflare secret patterns, private paths) applied *before* log upload and *before* posting any GitHub Check Run output.
  - Provide a shared Check Run formatter producing a crisp Markdown `output.summary` and bounded `output.text` (strictly under GitHub's 65,535-byte limit, ANSI-stripped, showing failed task names, exit codes, and tail excerpts) with `details_url` pointing to `https://kixel.quest/ci/logs/<id>`.
- **Web log viewer (`packages/server` or `packages/cache` route):**
  - Serve a clean, lightweight HTML viewer at `https://kixel.quest/ci/logs/<id>` (with `?raw=1` for plain text / `curl` / agent consumption) rendering per-task collapsible sections, timestamps, exit statuses, and safe ANSI color rendering without requiring client-side JS bundles or hitting ClickHouse.

Non-goals: storing full CI logs in ClickHouse or on the scheduler host's local disk, live WebSocket log streaming during in-flight runs (completed-task / periodic flush is sufficient), or migrating GitHub Actions workflows (owned by [fleet-ci-schedules-and-retire-gha.md](/quest/m0/ci/fleet-ci-schedules-and-retire-gha.md)).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` of hardware-native fleet CI and `just` replacement):

- ✅ Combine inline redacted failure excerpts in GitHub Check Runs (up to 65 KiB) with full gzipped logs in R2 served via `https://kixel.quest/ci/logs/<id>` (public for public repos, Cloudflare Access-gated for private repos, 30-day retention) (rejected: Check Run inline + tailnet CLI logs only, which hides full logs from public contributors; storing full logs on the server host's local disk).

Implementation guidance:

1. **Wire schema & redaction (`packages/protocol/src/ci-logs.ts`, `packages/core/src/ci-logs.ts`):**
   - Define the compressed log bundle format (JSON metadata header + per-task log chunks: task name, unit, platform, status, started/ended timestamps, exit code, redacted output).
   - Reuse and extend the existing credential redaction patterns used by `quest-land`'s generator output sanitization so secrets can never land in R2 or GitHub Check Runs.
   - Build `formatCheckRunOutput(run, logUrl)` guaranteeing UTF-8 byte length <= 60 KiB (leaving safety margin under GitHub's 65,535 limit), prioritizing failed tasks and quoting the last lines of each failing task.
2. **Worker R2 endpoints (`packages/cache/src/ci-logs.ts`, `packages/cache/wrangler.jsonc`):**
   - Add `CI_LOGS_PUBLIC` and `CI_LOGS_PRIVATE` R2 bindings (or separate R2 keys matching the `nix-public-*` / `nix-private-*` pattern in `packages/cache/README.md`) and `CI_LOGS_WRITER_TOKEN_SHA256` secret.
   - Enforce strict visibility and per-organization ownership separation: public log IDs carry a `pub_` prefix and read only from `ci-logs-public`; private log IDs (`prv_`) store their owning repository (`owner/repo`) in the R2 object metadata (or key structure) and require either a verified Cloudflare Access JWT or a static org read token (`ORG_READ_TOKEN_SHA256`) whose authorized organizations include that log's exact `owner`. Never allow one organization's read token to read another organization's private logs.
   - Reject oversized uploads (e.g., > 25 MiB compressed per run) cleanly with `413` and validate gzip framing.
3. **Viewer route (`packages/server` / `packages/cache`):**
   - Render safe HTML (escaped text, bounded ANSI-to-span conversion) at `/ci/logs/<id>` and plain text at `/ci/logs/<id>?raw=1` (or `Accept: text/plain`) so agents can `curl` or read logs cleanly without HTML noise.
   - Document the required Cloudflare Access bypass rule for `/ci/logs/pub_*` (leaving `/ci/logs/prv_*` behind Cloudflare Access) alongside `packages/server`'s existing `cloudflare/server-routes.json` parity checks.
4. **Tests (`packages/cache/test/`, `packages/core/test/`, `packages/server/test/`):**
   - Contract tests against fake R2 verifying public read without auth, private read 401/403 without Access/token, private read 403 when a valid static org read token belongs to a different organization than the log's owner, private read 200 with matching org token or Access JWT, upload rejection without writer token, gzip decompression, secret redaction across common token formats, and strict <65 KiB UTF-8 truncation on giant multi-task failures.

## Related

- [Ship central fleet CI scheduler and pull-based workers](/quest/m0/ci/fleet-ci-scheduler-and-workers.md) - uploads logs and links them from GitHub Check Runs
- [Spike direct fleet CI execution](/quest/m0/ci/spike-fleet-ci-execution.md) - tests Check Run summary readability
