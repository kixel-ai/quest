# Kixel Quest

Our software factory, served at [kixel.quest](https://kixel.quest): any GitHub account can sign in to approve `quest login` and manage host tokens, while dashboards, stats, and repository access are limited to members of our organizations (`kixelated`, `kixel-ai`, `moq-dev`), each seeing the repositories of the accounts they belong to.
It starts ready [quests](../../README.md) on our own machines, takes each pull request to merged through its own queue, and puts every decision that needs a person in one inbox.

A repository's short slug defaults to its lowercase GitHub name and stays tied
to the same GitHub repository ID through renames and removal. If the name is
reserved or already in use, reserve a different slug in **Repositories** before
the next installation refresh. The form takes GitHub's numeric repository ID,
which `gh api repos/OWNER/REPO --jq .id` prints. Administrators can change or
release an unused reservation before the repository acquires it. See the Worker's
`/llms.txt` for the short URL patterns, formats, and CLI commands.

Each host's `quest` sends its agent sessions' records to `/records` with the token `quest login` keeps, for the benchmark the factory reports. A record's host is the label of the token that sent it, which `quest login` sets to the machine's name, and a routed session carries its quest size, ranked entry, any A/B arm and cohort, and each entry it passed over and why. Every 45 to 60 minutes, each host posts to `/heartbeats` the sessions it found served since its last heartbeat, even if a record upload failed. The factory page flags a host whose heartbeat went quiet or that names a session no record matches. `POST /login/revoke` with `{"token": "..."}` revokes that token, answering 200 whether or not it was still issued, as RFC 7009 does, so a retried logout succeeds; the token is its own authorization. Members of a repository's account post its sessions and breakages; a 200 names what it left out in `refused`, and an upload of breakages alone, none of them taken, is a 409. The index reads each merged PR's `## Caused by` lines itself, whoever merged it and however, and appends them to the posts log as its own upload: each line's culprit, finder and named reviewer, severity, replaced fix, and incident, for culprits in the fix's own repository only; its copy of a breakage stands over a host's. Membership is read from GitHub (`GET /orgs/{org}/memberships/{login}`, which needs the App's `Members: read` permission) when someone signs in and again once it is 15 minutes old; while GitHub cannot say, what was last read stands for 6 hours, then ends, and a token whose holder has no membership on record and no recent read is answered 503 with `Retry-After`, never 401, so `quest` asks again. `/quota` takes a host's samples of its person's GitHub token, REST and GraphQL, as `GET /rate_limit` (which costs no quota) reports them (`{"host", "at", "samples": [{"resource", "limit", "used", "reset"}]}`, `at` the epoch seconds it sampled, within the last week): one row a person, host, resource, and hour of `at`, from any member of an allowed account. Admins see them on the factory page beside each installation's own, against their limits. The CLI samples and uploads them during its scheduled quota check. The same bearer token authorizes `PUT /quota` with `{"host", "at", "samples": [], "requests"}`. The optional `requests` field is a whole number from 0 through 4,294,967,295 and refers to the UTC clock hour before `at`. A positive count can include `partial: true` when coverage started partway through that hour. The Worker stores it once per person, the host named on the sign-in token, and hour. The factory displays it even when GitHub failed to report account headroom.

`POST /reviews` stores review telemetry from organization members. To let a run govern unattended merges, the Worker checks the sender's push access to that repository through GitHub. A grant it read within the last 15 minutes stands, so a person who loses push access can upload governing runs for up to 15 minutes more, while anything short of a grant is read again on each upload. A run stored as governing keeps counting after its sender loses access, as it always has. When GitHub cannot confirm access, the upload returns 503 with `Retry-After`. An ordered review also returns 503 with `Retry-After` if GitHub's listing omits its status ID. A visible status with a different context or creator returns 400.

A person who answers yes when `quest login` asks to store their transcripts (`"transcripts": true` beside the label it posts to `/login/device`) agrees for every host of theirs: any of their hosts may then upload each session's transcript, gzipped as the harness wrote it, after its record, with `PUT /transcripts/<harness>/<session>` and a `Content-Length`, since it streams into R2. Kixel Quest keeps it in the raw store, under `transcripts/<person>/`, once it is one whole gzip stream of up to Cloudflare's 100 MB request limit, and answers 403 to a person who has not agreed and 404 until the session's record from them is stored. `GET` on the same path serves it, gzipped, to its sender and, while they agree, to the maintainers of the repository its record names, as GitHub's organization roles read within the last minute (an organization's owners maintain); each maintainer's read is logged first and listed on the sender's Tokens page, where turning transcripts off deletes every one they sent and refuses the next upload.

`/decisions` takes `quest`'s decision records (`{"decisions": [...]}`, `quest/core`'s `DecisionRecord`: who decided under which A/B arm, the category, whether the maintainer saw it and how they answered, the maintainer's load, and the rulings on any refuted findings) from members of the repository's account. A 200 names in `refused` each decision it left out, for a key another person sent, and logs none of them, since these records weigh on relaxing merge gates; a malformed decision refuses the whole post with a 400, and so does a repository not indexed here or unreadable to its sender with a 404, so post one repository's decisions at a time. A resend by its sender under the same repository, actor harness, session, surfacing, and index replaces the decision and its disputes, so each counts once, and a session's asked and unasked decisions number apart. A post may leave out `outcome` and `disputes`, which nothing produces. The rows are `decision_records` and `decision_record_disputes` in each repository's object, apart from the inbox's decisions.

`POST /alerts` takes one operational alert from a service, host, or job, with `Authorization: Bearer <alert key>`. A maintainer of a repository mints each key at `/alerts/keys`, bound to that repository and one source, such as `probe:prod`, and sees its secret (`kq_alert_...`) only then; revoking it refuses its next post with a 401, a repository moved to another account answers its keys 404, and a key is no token anywhere else. The body is JSON of at most 64 KiB, `packages/core`'s `AlertEvent`, and an unknown field, a bad value, or a `source` other than the key's is a 400:

```json
{
  "env": "prod",
  "severity": "critical",
  "fingerprint": "healthcheck",
  "title": "Health check failing",
  "detail": "GET /health answered 502",
  "url": "https://status.example.com/checks/1",
  "occurred_at": "2030-03-04T12:00:00Z",
  "metadata": { "host": "web-1" }
}
```

`severity` is `info`, `warning`, or `critical`; `fingerprint` and `title` are one line of at most 200 characters, `env` a short lowercase label, `url` https only, and `metadata` at most 16 strings; `source`, `url`, `occurred_at`, and `metadata` may be left out. Hits with the same fingerprint from the same source count toward one incident of the repository, which the answer names (`{"id", "status", "hits", "opened"}`, `status` and `hits` null when the hit was kept but its count derives later, so it is never sent again): a hit raises its severity, never lowers it, and reopens it once resolved, and it keeps the details of its latest 5 hits, each cut to 4,096 characters. Two sources never share an incident, nor does a source with Kixel Quest's own producers, such as CI. Each key posts at most 30 alerts in a burst, then one a minute, and is answered 429 with `Retry-After` past that. Each hit, and each change of an incident's status, is an entry of the repository's alerts log in the raw store (`log/alerts/<id>/`), from which its object derives its incidents and D1 derives only `alert_routes`, the repository holding each one.

A repository reports measurements by uploading an artifact named `kixel-metrics`, or `kixel-metrics-<suffix>` for one per job, holding a `metrics.json` at its root, or the report directory `quest run --report <dir>` writes, uploaded as is. Kixel Quest reads it when the run attempt finishes, and [`/factory/metrics`](https://kixel.quest/factory/metrics) lists each series by folder of its name, searchable, beside what went unread and what regressed. The file declares each measure's unit and lists samples, each in the [Bencher Metric Format](https://bencher.dev/docs/reference/bencher-metric-format/) and, when it measured another commit than the run's, such as a paired comparison's base, naming that commit:

```json
{
  "units": { "latency": "ns" },
  "samples": [
    { "commit": "<the base's full commit ID>", "metrics": { "session/fanout": { "latency": { "value": 100.2 } } } },
    { "metrics": { "session/fanout": { "latency": { "value": 98.7, "lower_value": 97.1, "upper_value": 99.9 } } } }
  ]
}
```

The artifact may also hold, or hold instead, the job's test results as JUnit XML in a `junit.xml` at its root, as cargo-nextest, Vitest, pytest, and most runners write it.

A report directory holds `<task>/junit.xml` and `<task>/metrics.json`, and `<task>/<crate>/` for a Cargo task: Kixel Quest reads every `metrics.json` and `junit.xml` at the root, one directory down, or two, each directory as a report of its own, named `<artifact>/<task>` or `<artifact>/<task>/<crate>` where a result or point names its artifact, and a root one by the artifact's name alone, so one test name in two tasks is two tests. An artifact may hold both layouts. One that holds neither file, a report deeper than that, or a path with an empty, `.`, or `..` segment or a control character is unread as a whole, so an artifact holding a root report beside a stray `junit.xml` deeper down (as nextest writes under `target/`) must leave the stray one out.

A file that breaks this shape, or one run attempt whose artifacts exceed 1 MiB compressed or whose `metrics.json` and `junit.xml` files exceed 8 MiB inflated, or whose points and test results together exceed a 48 MiB storage estimate (each point counts its benchmark, measure, and unit names' lengths in UTF-8 bytes plus 80, so a long benchmark name shared by many measures counts once per measure, and each test that did not pass counts its stored name), store nothing from that attempt, and the factory page shows its metrics unread. A rerun adds a second observation only if it uploads again, with `overwrite: true` or a new name. A run already indexed as finished is never read back for metrics, and only the default branch's points are kept past 30 days.

From those records, the index, and its queue, Kixel Quest also derives each repository's workflow series beside its metrics: each merged PR's time to ship by phase, conflicts, rework, local reviews, cost, and gated host time, each escaped bug, the friction in its sessions (iterates that pushed nothing, shell calls that repeat the failure before them, and refused tool requests), and a daily count of open PRs and the first milestone's quests (in path order) by age.

The factory page and the home page compare each number with the period before only where Kixel Quest read that period whole: each repository's `Repository` object records when it began reading its closed PRs, Actions runs, and posts (from the first time it indexes the repository, or, for an object from before it kept that, the first time it opens since), and a period across repositories counts only when each one's does. A run attempt whose read failed or was given up leaves every period from its start to its end (as far back as a run can last when its start is unknown) without the history of runs, and another installation taking a repository over starts its history again. Otherwise the comparison says "no history" in gray, whatever rows the period holds, such as a session a backfill posted from before; a culprit rate then never goes red or flags its low path. A repository indexed again after a removal starts over.

A repository gates its releases on scheduled CI by listing, in its `RISK.md`, the branches its release PRs come from, each as a backticked pattern and why, and requiring the `kixel.quest release` check in its ruleset:

```markdown
## Releases

- `release-plz-*` - release-plz opens each release from one
```

Kixel Quest then reports the check on every open PR's head. A release PR fails it when the newest scheduled run to reach a result for any active workflow on the default branch failed. The check links those runs. Rerunning an older run or cancelling a newer one leaves that failure intact. Disabled workflows and workflows whose default-branch file no longer schedules a run stop holding releases. A release PR waits while a queued read could discover or ingest a scheduled run from the default branch. A suite on the default branch can hold until GitHub reports what triggered it; a rerun suite whose run is already indexed holds only when that run is a default-branch nightly. If reading an attempt from the default branch is given up and the trigger is scheduled or unknown, the check names it until the attempt is read or cleared. Every other PR, and every queue candidate, passes at once.

Every upload to `/records`, every alert hit and incident change, every read of a closed PR or an Actions run from GitHub, and every `kixel-metrics` archive a finished run attempt uploaded, as GitHub served it, is appended to the raw store before anything derives from it, and answered only once it is there: an R2 bucket holding one JSON object per upload or read, as it arrived (an upload less any record it left out, and none for an upload it left wholly out), in a log per stream (`log/posts/`, `log/repository/<id>/`, and `log/alerts/<id>/`) whose keys sort in the order accepted. Nothing in a log is rewritten or deleted. The tables those fill are views of it: sessions, breakages, closed PRs, runs, metrics, test results, and alert incidents in each repository's `Repository` object, and heartbeats, whose each session is, and which repository holds each alert incident in D1. The views are written only by replaying a log past the cursor their database keeps beside them (`raw_cursors`). So an entry kept whose rows D1 then refused is derived by the next upload, the repository's next operation, or the sweep, and D1 restored from an older copy catches up by itself; an upload or read whose rows D1 would refuse is refused before it is appended, and an entry a replay still cannot derive is skipped and named in `raw_skipped`, which no later upload or sweep tries again; a rebuild does. `just rebuild`, with an admin's token, the one `quest login` keeps in `~/.config/quest/login.json` for that origin (select the same origin for `quest login` with `QUEST_KIXEL_URL`, and pass that origin explicitly to the recipe as `just rebuild <origin>`), in `KIXEL_TOKEN`, replays each log into shadow tables (each repository's object reading the posts log through the index described below) and swaps their rows in at once, so pages show the old rows until the new are whole, and keep them if the swap would lose an entry they hold (to mean the loss, name the entry in `raw_skipped` under its stream), as after a change to what a column derives or the loss of D1.

The sweep indexes post keys in D1 for the repositories they name and for any repository a session leaves. Each repository replays the keys it needs through the index's cursor, advancing its own cursor across the gaps. It reads the log directly past the index or from the first entry the index skipped. D1 still replays the whole log for its shared views.

The rows from before the raw store are copied into each log once, as it begins or as a table joins its stream. A question no column answers is asked of the objects, which DuckDB reads in place over R2's S3 API (`read_json('s3://RAW_BUCKET/log/posts/*.json')`). Transcripts are kept beside the logs, under `transcripts/<person>/`, where withdrawing permission deletes them.

Rebuild skips retired negative-ID repository streams and stored `hosted-closed-pull` entries. Their raw R2 objects stay intact.

The bucket is made once, with a lock on its logs so no object in them can be overwritten or deleted:

```sh
node ../../node_modules/wrangler/bin/wrangler.js r2 bucket create "$RAW_BUCKET"
node ../../node_modules/wrangler/bin/wrangler.js r2 bucket lock add "$RAW_BUCKET" log log/ --retention-indefinite
```

A D1 overload, which fails every query until its 10 second window passes, and a request that fails with an error no route handled each post to a Discord channel, each kind at most once an hour, from whichever request, sweep, or background job logs it ([`src/alert.ts`](src/alert.ts)); the request's page names its route, the Worker version, and its `cf-ray`, which its response also names. The channel's webhook URL is the Worker secret `ALERT_WEBHOOK`, which a deploy requires:

```sh
node ../../node_modules/wrangler/bin/wrangler.js secret put ALERT_WEBHOOK
```

## Nix cache

The [Cache Worker](../cache/README.md) serves `nix.kixel.quest`, `kixel.quest/mbx/*` and `kixel.quest/tasks/*` through its zone routes, which take precedence over this Worker. This section, [mbx cache](#mbx-cache) and [Task result cache](#task-result-cache) describe this Worker's unreachable handlers until the [per-account cutover](../../quest/m1/nix-private-per-org.md) removes them. Build clients against the Cache Worker's README instead.

The same Worker serves a Nix binary cache at `nix.kixel.quest` ([`src/nix.ts`](src/nix.ts)) from three private Backblaze B2 buckets in `us-east-005`, whose egress to Cloudflare is free: `nix-public-release` and `nix-public-ci` (which a lifecycle rule hides 30 days after an object's last upload, and a refresh uploads it again) serve anyone at `https://nix.kixel.quest`, signed by `nix.kixel.quest-2:VxG5pPqlpBKsAoH+pudaBvTehL5DRBbkMtblKZnK8qY=`, and `nix-private` serves `https://nix.kixel.quest/private`, signed by `nix.kixel.quest-private-2:3vrSRUMXpRqYJ6AzA0CSsA+MyD2973dFccRrc0+h378=`, to a `quest login` token whose holder can read a private repository here. Nix sends that token, the one `quest login` keeps in `~/.config/quest/login.json` for https://kixel.quest, from its `netrc-file` (`machine nix.kixel.quest login quest password <token>`). The private cache answers public paths too, so a private repository's machine lists only it, trusting both keys. A public request never reads `nix-private`. Each Cloudflare data center keeps the public narinfos (5 minutes) and NARs (up to 512 MB, a year) it serves in its Cache API, so a closure many hosts substitute is read from B2 about once per data center. The private cache never reads or writes it, and its answers say `private, no-store`.

CI writes with its GitHub Actions OIDC token, minted with `id-token: write` for the audience `kixel.quest`, so no repository holds a B2 key or a signing key. Only a run of a repository the App is installed on, under an allowed account, on a protected `main` or release tag and started by `push`, `schedule`, `workflow_dispatch`, or `release`, may write: a public repository to `public-ci` or `public-release`, a private one only to `private`. A release tag is a `v*` tag, which the organizations' shared ruleset lets only admins create or move, or any other tag the repository's active tag rulesets (its organization's included), read through the App on each push, restrict both creating and updating for everyone but organization or enterprise owners, its Admin and Maintain roles, and Apps other than GitHub Actions; a tag a rule guards only against deletion, or one a writer, team, deploy key, or GitHub Actions may bypass, is refused, a ruleset whose bypass list the App cannot read (an organization's) counts for none, a failed ruleset read answers `503`, and a refused tag stays refused a minute without reading again. Each call is a `POST` with `Authorization: Bearer <token>` and a JSON body of at most 1 MiB, its `Content-Length` given:

- `/push/missing` takes `{"cache", "hashes": ["<store path hash>", ...]}`, at most 1000, and answers `{"missing": [...]}`, those whose narinfo no bucket the cache's readers ask holds: `public-ci` both public buckets, `private` all three, and `public-release` only its own, so a release uploads every path it lacks even when `public-ci` holds it. The first bucket holding a path's narinfo decides, and a `nix-public-ci` narinfo counts only while the NAR it names is there too, since the lifecycle can hide a NAR before its narinfo. `public-ci` asks its own bucket first, since `/push/refresh` needs both of its copies, so it re-uploads such a path even when a release holds it. `quest cache push` asks it first, so an unchanged closure uploads nothing.
- `/push/upload` takes `{"cache", "nars": ["nar/<filehash>.nar.<ext>", ...]}` and answers `{"uploads": {"<nar>": {"url": "<presigned PUT URL>", "headers": {"Content-Encoding": "identity", "x-amz-checksum-sha256": "..."}}}, "expiresAt"}`, each URL good for an hour. `PUT` each NAR to its URL directly, with its headers, since a Worker request caps at 100 MB. The URL is bound to the SHA-256 the key names, so B2 refuses any other bytes (`400 BadDigest`), and a URL can never overwrite a stored NAR with other contents. It is also bound to `Content-Encoding: identity`, so an upload can't store an encoding that reads would undo.
- `/push/narinfo` takes `{"cache", "narinfos": ["StorePath: ...", ...]}`, as `nix copy` writes them, checks that each one's NAR is in the same bucket at its `FileSize` and with the checksum B2 verified on upload (in `public-ci`, one uploaded over an hour ago is copied onto itself first, so the lifecycle never drops a NAR long before its narinfo) and that no bucket its readers ask already names other contents for its path (for `public-release`, only `public-release`, so a release keeps its own build of a path `public-ci` holds), then signs and stores each. Any `Sig` sent is dropped. A `409` stores nothing and names the NARs to upload (`missing`) or the paths to drop, since the first build of a path stays the one served (`conflicts`). A storage failure while storing (`500`) may leave some stored: send the same batch again.
- `/push/refresh` takes `{"hashes": ["<store path hash>", ...]}`, at most 1000, naming the paths a public repository's build reused, and copies each one's NAR, then its narinfo, onto themselves in `nix-public-ci`, which B2 stores as a new upload, so the lifecycle keeps them another 30 days. It answers `{"hashes": {"<hash>": "refreshed" | "release"}}`, `release` for a path only `nix-public-release` holds, which never expires. A `409` names each path held in neither bucket, or whose `nix-public-ci` copies did not both succeed, even if a release also holds it (`missing`): push those anew. A private repository's push refreshes nothing, since `nix-private` keeps every path.

The B2 keys (`NIX_B2_{PUBLIC_RELEASE,PUBLIC_CI,PRIVATE}_{READ,WRITE}_KEY{_ID,}`, each scoped to its bucket) and both caches' secret keys (`NIX_SIGNING_KEY_{PUBLIC,PRIVATE}`) are Worker secrets, which a deploy requires.

From the workspace root, `nix develop` provides the tools. Run `just install`, then `just check` to typecheck, lint, compare Durable Object RPC across versions, and run the Worker suites affected by the branch. Use `just check --all` to select every check or `just check <base>` to select checks against a different base. To select every check and compare RPC against another ref locally, use `QUEST_LAND_BASE=<ref> just check --all`. The gate tasks in [quest.toml](../../quest.toml) reuse passing results for identical inputs and regenerate the Worker assets and types as needed.

`just test` covers the CLI and Worker suites. The Worker gate runs the Node unit tests in `test/unit/`, the integration suite, and the runtime contract tests in `test/workers/` as separate tasks. The integration and contract suites currently both use workerd. `just preview` serves the Worker with GitHub faked and seeded repositories, pull requests, prompts, and history. The plan is in the workspace's [quest tree](../../quest/README.md).

## mbx cache

Legacy: the [Cache Worker](../cache/README.md) serves this route (see [Nix cache](#nix-cache)).

`mbx-public`, a private B2 bucket in the same `us-east-005` account, is the remote mbx Rust compilation cache every public repository's GitHub-hosted jobs share ([`src/mbx.ts`](src/mbx.ts)). mbx talks to B2's S3 endpoint directly; the Worker only hands out keys. A lifecycle rule hides an object 30 days after its upload and deletes it a day later.

A job with `id-token: write` trades its GitHub Actions OIDC token, minted for the audience `kixel.quest`, for a B2 key of its own, which expires after 6 hours. The answer is `{"bucket": "mbx-public", "endpoint": "https://s3.us-east-005.backblazeb2.com", "region": "us-east-005", "mode": "read-write" | "read-only", "accessKeyId", "secretAccessKey", "expires"}`. Keep it out of the log by masking the secret before anything prints it. Run the exchange as its own Bash step before the one that runs mbx, since `$GITHUB_ENV` reaches only later steps:

```yaml
- name: mbx credentials
  shell: bash
  run: |
    token=$(curl -sSf -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=kixel.quest" | jq -r .value)
    echo "::add-mask::$token"
    creds=$(curl -sSf -X POST -H "Authorization: Bearer $token" https://kixel.quest/mbx/credentials)
    secret=$(jq -r .secretAccessKey <<<"$creds")
    echo "::add-mask::$secret"
    mode=$(jq -r .mode <<<"$creds")
    {
      echo "AWS_ACCESS_KEY_ID=$(jq -r .accessKeyId <<<"$creds")"
      echo "AWS_SECRET_ACCESS_KEY=$secret"
      echo "MBX_REMOTE_MODE=$mode"
      echo "MBX_REMOTE_S3_CONDITIONAL_WRITES=off" # B2 refuses conditional writes.
      # The Worker already decided this run may write; mbx's own policy would let only a push write, not a schedule.
      if [ "$mode" = read-write ]; then echo "MBX_REMOTE_TRUST_WRITES=true"; fi
    } >>"$GITHUB_ENV"
```

A public repository the App is installed on, under an allowed account, gets `read-write` on a protected `main` run started by `push` or `schedule`, and `read-only` on any other ref or event, merge queues, pull requests, and `workflow_dispatch` (whose inputs no review covered) included. A private repository gets nothing (`403`), and a fork's pull request, which GitHub gives no OIDC token, builds cold. Share one namespace per runner platform (such as `${{ runner.os }}-${{ runner.arch }}`), not per repository, so one repository's `main` builds serve the others.

The Worker mints each key with `MBX_B2_KEY{_ID,}` (`mbx-public-mint`), a Worker secret that a deploy requires. B2 allows `writeKeys` only on an account-wide key, so it could mint a key for any bucket in the account.

## Task result cache

Legacy: the [Cache Worker](../cache/README.md) serves this route (see [Nix cache](#nix-cache)).

`POST /tasks/lookup` and `POST /tasks/upload` serve the passes of tasks and crates whose inputs a trusted run already passed, so a run on any host can skip them ([`src/tasks.ts`](src/tasks.ts), shapes and limits in `@kixel-ai/quest-core`'s `task-cache.ts`). `quest run` reads only its own host's cache until [its client](../../quest/m0/ci/task-cache-remote.md) lands. Two private B2 buckets in `us-east-005` hold the passes, one per visibility, and nothing reads across them: a public repository's passes live only in `tasks-public` and a private one's only in `tasks-private`. A lifecycle rule hides an object 30 days after its upload, as in `nix-public-ci`. Each pass is stored at `<repository id>/<os>/<arch>/<task>/<crate or ->/<digest>.json`, so one repository's writer never answers another's lookups, whatever digest it names.

- `/tasks/lookup` takes `{"repository": "<owner/repo, lowercase>", "os": "linux" | "darwin", "arch": "x86_64" | "aarch64", "units": [{"task", "crate": "<name>" | null, "digest": "<hex SHA-256>"}, ...]}`, at most 256 units and 256 KiB, and answers `{"results": [{"seconds", "url"} | null, ...]}` in the order asked. Each hit names how long its recording run took and a presigned URL, good for 15 minutes, that `GET`s the pass straight from B2, pinned to the object version the lookup saw, so a lookup never holds a pass in the Worker. A pass is `{"task", "crate", "seconds", "reports": [{"name": "junit.xml" | "metrics.json", "base64"}]}`, as `quest run` records it on disk; check it with `parseTaskPass`, and run the unit as a miss when it fails, so the next trusted run replaces it.
- `/tasks/upload` takes `{"repository", "repositoryId", "os", "arch", "visibility": "public" | "private", "digest", "result": <pass>}`, at most 16 MiB, stores it with its `seconds` as B2 metadata (replacing any pass under the same key), and answers `{"stored": true}`. `repositoryId` and `visibility` are the repository's GitHub id and visibility as the recording run saw them; when Kixel Quest now knows the name as another id or visibility, such as after a publish mid-run, it answers `409` and stores nothing. A producer skips uploading a pass larger than the limit, or whose task or crate name is over 200 characters, rather than fail.

Who may do what, by `Authorization`:

- A GitHub Actions OIDC token, minted for the audience `kixel.quest`, reads and records its own repository's passes from a protected `main`, `nightly`, or `release` run started by `push` or `schedule`. Any other run, such as a pull request's, a merge-queue candidate's, or a `workflow_dispatch` (whose inputs no review covered), only reads, and only a public repository's passes (`403` for a private one, whose candidates look up through the queue runner).
- The merge queue's outer runner, with `Bearer <runner token>`, reads and records any repository's passes. It holds the token outside every candidate's sandbox and records only the exit-0 outcomes it verified and watched itself. The Worker holds only the token's hex SHA-256 (`TASKS_RUNNER_TOKEN_SHA256`).
- A `quest login` token reads the passes of any repository its holder can read here, and never records one (`403`).
- Anyone reads a public repository's passes, with no credential. A private repository the caller may not read answers `404`, as one Kixel Quest does not know does.

A credential that does not check out is `401`, never read as none. A B2 outage, an unanswered connection included, is a `503` with `Retry-After`, never a miss, so a caller fails loud or retries instead of quietly running everything.

The B2 keys (`TASKS_B2_{PUBLIC,PRIVATE}_{READ,WRITE}_KEY{_ID,}`, each scoped to its bucket) and `TASKS_RUNNER_TOKEN_SHA256` are Worker secrets, which a deploy requires. Each read key (`tasks-{public,private}-read`) holds `listBuckets,listFiles,readFiles`, and each write key adds `writeFiles`. The runner token is 32 random bytes, base64url without padding, kept in Bitwarden as `tasks-runner-token`; to rotate it, set `TASKS_RUNNER_TOKEN_SHA256` to `printf %s "$token" | sha256sum | cut -d' ' -f1` and hand the runner the new token.

## Production deployment

Run `just deploy` from the workspace root only through the deploy workflow,
which runs on a fresh GitHub-hosted runner. The production GitHub Actions
environment supplies `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`,
`CLOUDFLARE_D1_DATABASE_ID`, and `CLOUDFLARE_RAW_BUCKET`. Deployment reuses
the existing Worker, D1 database, and R2 bucket. The checked-in Wrangler
config supplies local resource placeholders.

Once enabled, the [deploy workflow](../../.github/workflows/deploy.yml)
handles pushes to `main`. Each version is tagged with its commit. If a
commit would skew Durable Object RPC with a live version, the [deploy
script](scripts/deploy.ts) deploys compatible intermediate commits first and
waits for older versions to drain. The deployment token needs permission to
read Worker versions and Account Analytics in addition to deploying the
Worker and applying D1 migrations.

### First deploy from this repository

1. Keep `QUEST_DEPLOY_ENABLED` unset and pause the previous deploy workflow.
   Verify the current production Worker serves one version. Read its version
   ID and commit tag in Cloudflare and check out that exact commit in the
   previous checkout. Separately check out the tip of public `main` that you
   intend to deploy. Keep the previous checkout and its Git history private.
2. Install the locked dependencies and generate Worker types in both
   checkouts. Run `bun scripts/assets.ts` and
   `node node_modules/wrangler/bin/wrangler.js types --strict-vars=false` in
   the old Worker directory. Run `just check --all` from the public
   workspace root. Compare the generated Durable
   Object bindings and the implementations and public method signatures of
   their exported classes, accounting for workspace import paths and
   bindings configuration. Run the two-way RPC check from the public checkout.

   ```sh
   bun -e 'import { skew } from "./packages/web/scripts/skew.ts";
   const problems = await skew(process.cwd() + "/.tmp/handoff", process.argv[1], process.argv[2]);
   if (problems.length) throw new Error(problems.join("\n"));' \
     -- "$SERVING_WORKER_CHECKOUT" "$PUBLIC_CHECKOUT/packages/web"
   ```

   A skew finding or incompatible surface blocks the handoff. Repeat the
   verification if production or the tip of `main` changes before dispatch.

   In the serving checkout's `src/tokens.ts`, trace `Tokens.fresh` through
   the membership reader to the `org_memberships` update. An older access
   refresh has the same RPC signature. If the serving class lacks
   `reviewMembership`, keep the optional binding and the catch that turns an
   RPC rejection into a retryable 503 for the review uploader.
3. Set `DEPLOY_BASELINE_VERSION` and `DEPLOY_BASELINE_COMMIT` in the public
   repository's protected `production` environment to the verified Cloudflare
   version ID and full public commit SHA. Dispatch `deploy.yml` on `main`.
   Only manual runs can use those variables. If the serving version has no
   public commit tag, the deploy requires its version ID and the checked-out
   commit to match the verified pair. The deploy waits for other unknown live
   versions and checks live public commits before applying migrations.
4. Verify the successful run names the uploaded version in the smoke checks
   on both hostnames. Verify the Worker version has the public commit tag,
   the expected domains, cron, and bindings, and that a signed-in operator
   can open the factory. Clear the baseline environment variables and set
   the repository variable `QUEST_DEPLOY_ENABLED=true` for subsequent pushes.

5. Before rerunning reviews, verify that every live version serves
   `Tokens.reviewMembership`. For a version without the RPC, wait until it
   has stopped serving for at least an hour and Durable Object analytics
   show no invocations for that version in the last 15 minutes. These are
   the live-version checks in [the deploy script](scripts/deploy.ts). Then
   rerun `quest review` on any open PR whose existing review still needs to
   govern unattended merges. Earlier reviews remain in telemetry.
