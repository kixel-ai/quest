# Cache Worker

The Worker serves the Nix binary cache at `nix.kixel.quest`, mbx credentials at `kixel.quest/mbx/credentials`, and task results at `kixel.quest/tasks/{lookup,upload}`. Nix and mbx use private Cloudflare R2 buckets. Task results use Backblaze B2 in `us-east-005`. Nix downloads honor single byte `Range` requests, which Nix sends to resume a broken download. Public Nix reads can fill Cloudflare's edge cache with whole objects. Private Nix reads bypass it, and task and mbx responses use `Cache-Control: no-store`.

The proxied `nix.kixel.quest` DNS record routes `nix.kixel.quest/*` to `kixel-quest-cache`. The cache rollout has its own release and uses `X-Cache-Worker-Version` on Nix responses to verify the uploaded version.

## Credentials

- `GITHUB_OWNER_IDS` pairs each lowercase repository owner with its GitHub account ID. A GitHub Actions token needs audience `kixel.quest` and signed repository and owner claims matching that map.
- `ORG_READ_TOKEN_SHA256` is a JSON object mapping allowed organizations to arrays of SHA-256 digests in hex. Use base64url tokens generated from 32 random bytes, hash each token as sent without a newline, and store only its digest in the Worker. Multiple digests let an organization rotate its token. Use the same digest under multiple organizations to grant access to each of them.
- `TASKS_RUNNER_TOKEN_SHA256` is the SHA-256 hex digest of a separate token held by the merge queue's outer runner. The runner supplies the visibility it verified on every task request.
- `TASK_CACHE_EVENTS_TOKEN` authenticates the Worker to `POST https://kixel.quest/ingest/task-cache`. Configure its SHA-256 hex digest (or comma-separated digests for rotation) on the server as `QUEST_TASK_CACHE_EVENTS_TOKEN_SHA256`, with a Cloudflare Access bypass on `/ingest/*`. Authenticated lookups appear on the dashboard under **System → Caches**.
- `GITHUB_INSTALLATION_IDS` names each allowed owner's installation of `GITHUB_APP_ID`. Set `GITHUB_APP_PRIVATE_KEY` to the App's RSA PEM. For repository tag checks, the Worker mints an installation token scoped to the signed repository, with the Administration permission GitHub requires to read a ruleset's bypass actors.
- `wrangler.jsonc` lists the required R2, B2, and Nix signing secrets:
  - Set `NIX_R2_ENDPOINT` to `https://<account-id>.r2.cloudflarestorage.com` (region `auto`). Give each of `nix-public-release`, `nix-public-ci`, and the three private buckets separate R2 object read and object read/write credentials. Each `nix-private-<owner>` bucket has its own `NIX_R2_PRIVATE_<OWNER>_{READ,WRITE}_KEY{,_ID}` and `NIX_SIGNING_KEY_PRIVATE_<OWNER>` bindings.
  - Give `tasks-public` and `tasks-private` separate Backblaze B2 read and write credentials: `TASKS_B2_{PUBLIC,PRIVATE}_{READ,WRITE}_KEY{,_ID}`.
- mbx uses the same account endpoint. Set `MBX_R2_PARENT_KEY_ID` to the access key ID of an R2 Object Read & Write token scoped to `mbx-public`. Allow time for a new parent to propagate before testing both session modes.
- `MBX_R2_API_TOKEN` authorizes the [temporary credentials API](https://developers.cloudflare.com/r2/api/s3/temporary-credentials/). [Object permissions](https://developers.cloudflare.com/r2/api/tokens/#permissions) only authorize S3 requests. Use a separate bearer with account-wide Workers R2 Storage Write in the existing account. Keep it in the Worker only. It can delete other buckets, including private caches. Jobs receive only temporary credentials scoped to `mbx-public`.

## Nix and mbx

Public Nix clients use `https://nix.kixel.quest` with the public signing key. Private clients use `https://nix.kixel.quest/private` and trust the public signing key and the signing keys for the accounts their token covers. Put the token in the Nix `netrc-file` as `machine nix.kixel.quest login quest password <token>`. A bearer header works too. The private cache checks only the accounts that list the token's digest, in the order `kixel-ai`, `kixelated`, `moq-dev`, followed by the public release and CI buckets. An object held only by an account outside the token's scope is a cache miss.

Only the repository's own `.github/workflows/nix-cache.yml` may use `/push/{missing,upload,narinfo,refresh}`. The OIDC claim `workflow_ref` must match `<owner>/<repo>/.github/workflows/nix-cache.yml@<ref>` for the signed repository and full ref. `job_workflow_ref` must match the same, or name the shared publisher that file may call, `kixel-ai/quest/.github/workflows/nix-cache-publish.yml@<ref>`, at a full lowercase commit SHA, a `refs/tags/v*` tag without a further `/`, or `refs/heads/main`. Only the owner and repository names are case-insensitive.

The run must start on protected `main`, `stable`, a private or internal repository's protected `release`, or a protected tag via `push`, `schedule`, `workflow_dispatch`, or `release`. Tags need active rulesets that restrict both creation and updates. For `v*` tags without a slash under `kixel-ai` and `moq-dev`, the Worker relies on the shared organization ruleset. It checks repository rulesets for all other tags, including personal accounts' `v*` tags.

Public repositories write only to `public-ci` on branches and only to `public-release` on tags. Only `public-ci` supports refresh. A private or internal repository sends `"cache": "private"`, and the Worker selects `nix-private-<owner>` from the signed repository name and owner ID checked against `GITHUB_OWNER_IDS`. Its missing-path and conflict checks consult that account's bucket and the public buckets.

Public GitHub Actions jobs use `POST https://kixel.quest/mbx/credentials` with their OIDC token as a bearer credential. With no body or `{}`, only protected `main` push or schedule runs receive read-write mbx credentials. All other public runs, including `stable`, receive read-only credentials. Send `{"mode":"read-only"}` to request `object-read-only` even on protected `main`. The Worker rejects other modes. setup-mbx sends this mode for `mbx-write: false` and refuses a write key in response.

The Worker returns six-hour R2 credentials including `sessionToken`. Only B2 remotes disable conditional writes. R2's `object-read-write` includes deletion with no hidden versions to recover. Keep the bucket private and expire rebuildable objects after 30 days.

## Task results

Use the wire types in `@kixel-ai/quest-protocol/task-cache`. Each pass lives at `<owner>/<repo>/<os>/<arch>/<task>/<unit>/<digest>.json` in `tasks-public` or `tasks-private`. The repository name is lowercase. The wire field `crate` supplies the unit name: a bare crate keeps its name, a scoped npm package uses a single URL-encoded segment such as `%40moq%2Flite` (trailing `.` encoded as `%2E`), and `null` uses `-`.

- `POST /tasks/lookup` takes a repository, OS, architecture, a list of units, and optional `visibility`. It returns an ordered list of misses or hits with the run time and a 15-minute, version-pinned B2 download URL.
- A lookup without a credential names up to 64 units, and one address (IPv4 address or IPv6 `/64` prefix) may send 60 a minute (`ratelimits` in `wrangler.jsonc`, counted per Cloudflare location). Both refuse with HTTP 429, which the CLI treats as an unavailable cache.
- Anonymous callers and static tokens look in `tasks-public` by default. A static token may request `visibility: "private"` for its own organizations. The runner must specify visibility. OIDC uses its signed repository and visibility, and requires a protected push or schedule on `main`, `nightly`, or `stable`, or a protected push to `quest-queue/<main|nightly|stable>/candidate`, to read private passes.
- `POST /tasks/upload` takes a repository, OS, architecture, visibility, digest, and result. It returns `{"stored": true}` on success. The outer runner and the same protected OIDC runs may upload. Static organization tokens receive HTTP 403.

When a configured primary cache misses, a public repository may use its
`fallback_url` anonymously. A `task-cache.json` host with no
`QUEST_TASK_CACHE_TOKEN` therefore commonly reaches `https://kixel.quest` as
an anonymous fallback. The CLI sends `X-Quest-Cache-Caller` only on those
anonymous Kixel Quest lookups. `fallback`, `gha-no-oidc`, and `local` are the
only values.

The CLI and Worker share `taskCacheTrusted`. When it trusts a new ref, deploy the Worker before releasing the CLI, which fails a run when an older Worker answers 403.

Every completed lookup, up to 60 a minute per location of those without a credential, reports its repository, authentication flag, task names and hit durations in the background. The server uses the receipt hour in UTC and retains 31 days of hourly counts. A dropped event during an ingest outage is logged by the Worker. The producing runs' recorded wall seconds estimate time saved on hits on the remote task cache report, which defaults to authenticated lookups.

The Worker also emits a structured `task_cache_lookup` Workers Log entry for
each completed lookup. Filter on `event = task_cache_lookup` and group by
`auth_kind`. Anonymous entries have `anonymous_caller` set to `gha-no-oidc`,
`fallback`, `local`, `none`, or `other`. The first three identify missing-OIDC
Actions runs, fallback hosts, and local public checkouts. Unknown or oversized
headers are recorded as `other` without retaining their raw value.

## Development

The Worker installs from its own `bun.lock`, outside the root workspace, and needs Node 24, which `nix develop .#cache` provides. From the repository root:

```sh
bun install --frozen-lockfile --cwd packages/cache
bun run --cwd packages/cache check  # Generate the Worker's types, then type-check
bun run --cwd packages/cache test
```

`just check` and `just test` run the same when a change reaches `packages/cache` or `packages/protocol`. The cache contract tests run the Worker with its Wrangler config against faked GitHub, R2 and B2.
