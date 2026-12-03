# Cache Worker

The Worker serves the Nix binary cache at `nix.kixel.quest`, mbx credentials at `kixel.quest/mbx/credentials`, and task results at `kixel.quest/tasks/{lookup,upload}`. It uses Backblaze B2 in `us-east-005`. Public Nix reads can fill Cloudflare's edge cache. Private Nix reads bypass it, and task and mbx responses use `Cache-Control: no-store`.

The route at `nix.kixel.quest/*` takes precedence over the legacy Worker's custom domain during cutover. Keep the hostname proxied in Cloudflare DNS when retiring that custom domain. Nix responses carry `X-Cache-Worker-Version` for rollout checks.

The site's `deploy` workflow releases `packages/web`. The cache rollout has its own release and uses `X-Cache-Worker-Version` to verify the uploaded version.

## Credentials

- `GITHUB_OWNER_IDS` pairs each lowercase repository owner with its GitHub account ID. A GitHub Actions token needs audience `kixel.quest` and signed repository and owner claims matching that map.
- `ORG_READ_TOKEN_SHA256` is a JSON object mapping allowed organizations to arrays of SHA-256 digests in hex. Use base64url tokens generated from 32 random bytes, hash each token as sent without a newline, and store only its digest in the Worker. Multiple digests let an organization rotate its token. Use the same digest under multiple organizations to grant access to each of them.
- `TASKS_RUNNER_TOKEN_SHA256` is the SHA-256 hex digest of a separate token held by the merge queue's outer runner. The runner supplies the visibility it verified on every task request.
- `TASK_CACHE_EVENTS_TOKEN` authenticates the Worker to `POST https://kixel.quest/ingest/task-cache`. Deploy the visibility server and route `/ingest/*` to it with Cloudflare Access bypass before releasing the cache Worker with this binding. Provision the token and configure its digest as `QUEST_TASK_CACHE_EVENTS_TOKEN_SHA256` on the server. Confirm that an unauthenticated `POST` to the endpoint returns `401` before releasing the Worker.
- `GITHUB_INSTALLATION_IDS` names each allowed owner's installation of `GITHUB_APP_ID`. Set `GITHUB_APP_PRIVATE_KEY` to the App's RSA PEM. For non-`v*` release tags, the Worker mints an installation token scoped to the signed repository, with the Administration permission GitHub requires to read a ruleset's bypass actors.
- `wrangler.jsonc` lists the required bucket-scoped B2 keys and two Nix signing keys. The existing `MBX_B2_KEY_ID` and `MBX_B2_KEY` authorize minting six-hour B2 credentials scoped to `mbx-public`.

## Nix and mbx

Public Nix clients keep using `https://nix.kixel.quest` with their existing trusted public key. Private clients use `https://nix.kixel.quest/private` with both signing public keys. Put the organization's token in the Nix `netrc-file` as `machine nix.kixel.quest login quest password <token>`. A bearer header works too. The private cache reads the shared `nix-private` bucket before the public buckets. Until the per-organization bucket split, any allowed organization's token grants access to that entire private Nix bucket.

OIDC authorizes `/push/{missing,upload,narinfo,refresh}` for protected `main`, `stable`, and tag runs started by `push`, `schedule`, `workflow_dispatch`, or `release`. A public repository writes public buckets and a private or internal repository writes `nix-private`. A protected non-`v*` tag also needs active rulesets that restrict both creating and updating it.

Public GitHub Actions jobs use `POST https://kixel.quest/mbx/credentials` with their OIDC token as a bearer credential. Only protected `main` push or schedule runs receive read-write mbx credentials. All other public runs, including `stable`, receive read-only credentials.

## Task results

Use the wire types in `@kixel-ai/quest-core/core`. Each pass lives at `<owner>/<repo>/<os>/<arch>/<task>/<crate or ->/<digest>.json` in `tasks-public` or `tasks-private`. The repository name is lowercase. Numeric repository IDs are absent from this format.

- `POST /tasks/lookup` takes a repository, OS, architecture, a list of units, and optional `visibility`. It returns an ordered list of misses or hits with the run time and a 15-minute, version-pinned B2 download URL.
- Anonymous callers and static tokens look in `tasks-public` by default. A static token may request `visibility: "private"` for its own organizations. The runner must specify visibility. OIDC uses its signed repository and visibility, and requires a protected push or schedule on `main`, `nightly`, or `stable` to read private passes.
- `POST /tasks/upload` takes a repository, OS, architecture, visibility, digest, and result. It returns `{"stored": true}` on success. The outer runner and the same protected OIDC runs may upload. Static organization tokens receive HTTP 403.

Every completed lookup reports its repository, authentication flag, task names and hit durations in the background. The server uses the receipt hour in UTC and retains 31 days of hourly counts. A dropped event during an ingest outage is logged by the Worker. The producing runs' recorded wall seconds estimate time saved on hits in `/ops`, which defaults to authenticated lookups.

Run `just check` and `just test` from the repository root. The cache contract tests run the Worker with its Wrangler config against faked GitHub and B2.
