# Publish live host metrics

Run `quest host-metrics /etc/quest/host.json` in the foreground on an opted-in
host. Stop with Ctrl-C. Only this command starts the publisher. It needs no
checkout or Quest login. It has no role in gate admission, CI or the durable
records configured by `quest setup`.

## Create the project and grants

Create an account token with **Manage all projects** in
[API tokens](https://kixel.ai/settings/tokens). On a trusted machine with
Bash, curl and jq, create a project, a signing key and two one-day grants.

```bash
umask 077
read -rsp 'API token: ' KIXEL_TOKEN
api() {
  curl -sS --fail-with-body "https://api.kixel.ai/v1/$1" --json "$2" \
    -H @<(printf 'Authorization: Bearer %s' "$KIXEL_TOKEN")
}
mint() { api "projects/$PID/keys/$KID/token" "$1" | jq -er .token; }

PID=$(api projects '{"name":"quest-hosts"}' | jq -er .id)
KID=$(api "projects/$PID/keys" '{"algorithm":"ES384","label":"Quest hosts"}' | jq -er .id)
mint '{"publish":["hosts/build"],"expiresIn":86400}' > publish.jwt
mint '{"subscribe":["hosts/build"],"expiresIn":86400}' > read.jwt
echo "PID=$PID KID=$KID relay=https://cdn.kixel.ai/$PID"
```

Use the printed relay URL wherever this guide shows
`https://cdn.kixel.ai/example`. A new project is private, so leave its public
access off. Copy only `publish.jwt` to the publishing host and only
`read.jwt` to the reader. The API token stays off both. To rotate, mint again
with the same `PID` and `KID`.

## Configure the publisher

Only `host`, `relay` and `grant` are required.
Use absolute paths, HTTPS (loopback HTTP works for local services), and
public-safe aliases for the host and each resource. The command rejects
unknown fields. Here is a complete example.

```json
{
  "host": "build",
  "relay": "https://cdn.kixel.ai/example",
  "grant": "/run/quest/publish.jwt",
  "intervalMs": 5000,
  "node": "http://127.0.0.1:9100/metrics",
  "cache": "http://127.0.0.1:9090/metrics",
  "cgroup": "/sys/fs/cgroup/ci.slice",
  "mounts": [{"id":"data","path":"/data","floorBytes":10737418240}],
  "services": [{"id":"worker","unit":"worker.service"}],
  "disks": [{"id":"storage","device":"sda"}],
  "interfaces": [{"id":"lan","device":"eth0"}]
}
```

The grant file contains a raw signed JWT. On Unix it must belong to the
service user with mode 0400 or 0600. If you sign it yourself, set `root` to
the project ID, `publish` to only `["hosts/build"]` (signers may spell it
`hosts/build/**`, which means the same) and `exp` to Unix seconds. The
publisher checks these claims locally and the relay verifies the signature. Replace the file atomically to rotate.
The publisher checks every second and at expiry, disconnects on loss and
waits for a valid grant. Change other settings by restarting.

- Each tick (default interval five seconds) reads configured Prometheus text
  endpoints. Node exporter supplies CPU, memory, pressure, file systems,
  device bytes and systemd failed state. Set `"check":true` on a mount or
  service to use existing textfile checks exclusively. Match by the configured
  `id` label. Expose `quest_service_failed` or `quest_mount_present` as 0/1,
  with `quest_mount_total_bytes`, `quest_mount_free_bytes` for present mounts
  and optional `quest_mount_floor_bytes` overriding the configured floor.
  Absent checks are unchecked. A missing mount is distinct from zero free bytes.
- Omit `node` for native CPU and configured mount checks, Linux and macOS
  memory, and Linux pressure. Device counters then report unavailable and
  services unchecked. Only the optional aggregate Linux cgroup measures CI.
- The cache endpoint supplies `mbx_cache_action_hits_total` and
  `mbx_cache_action_misses_total`. Divide hit deltas by total lookup deltas
  only within an epoch and with a positive denominator. An empty interval
  has unknown hit rate. Local hits can bypass this server entirely.

## View private host broadcasts

Set `QUEST_HOST_DASHBOARD` on the Access-protected server to JSON like this.

```json
{
  "relay": "https://cdn.kixel.ai/example",
  "key": "/run/quest/viewers.jwk",
  "viewers": { "viewer@example.org": ["build"] },
  "intervalMs": 5000
}
```

Use an owner-only project HS256 signing JWK with a key ID, limited to
subscriptions on the listed host paths. Keep it separate from publisher and
`QUEST_HOST_HISTORY` grants. Match the publisher interval. The verified Access
email selects the permitted hosts, including for recorded snapshots. The page
renews a five-minute grant and opens a WebSocket directly to the project
while Attention or System → Fleet is visible.

History shows the latest sample per minute from the past two hours plus
recent live observations. Gaps and stale readings use three recording and
publisher intervals respectively. Free space is the least free measured
mount. Attention flags CPU or memory changes of 30 percentage points or more
between adjacent readings. Hourly records and sender heartbeats are separate.

## Read one snapshot

Give a separate reader the subscribe-only `read.jwt` minted above.
Run this as a Bun script at the checkout root with dependencies installed.
The publisher serves complete state on the timed `snapshot` track over
MoQ Lite 07 on WebSocket. Each reader can skip directly to the newest frame.
Start the publisher first; until it connects the read fails as `unroutable`.

```ts
import { readFileSync } from "node:fs";
import { Connection, Origin, Path } from "@moq/net";
import { Snapshot } from "@moq/json";
import { parseHostSnapshot } from "./packages/protocol/src/host";

console.debug = console.error; // Bun prints debug lines to stdout.

const scope = Path.from("hosts/build");
const origin = new Origin.Producer();
const session = await Connection.connect({
  url: new URL("https://cdn.kixel.ai/example"),
  versions: ["moq-lite-07"],
  tokens: [readFileSync("/run/quest/read.jwt", "utf8").trim()],
  consume: origin,
});
const request = origin.request(scope);
// Fail instead of waiting when the relay refuses the grant.
void session.closed.then(() => request.close());
try {
  const broadcast = await request.broadcast();
  const reader = new Snapshot.Consumer({ track: broadcast.track("snapshot") });
  try {
    const frame = await reader.latest();
    if (frame) console.log(JSON.stringify(parseHostSnapshot(frame.value, scope), null, 2));
  } finally {
    reader.close();
    broadcast.close();
  }
} finally {
  request.close();
  session.abort();
  origin.close();
}
```

Version 1 identifies a producer by `startedAt` and `incarnation`. Its
`sample` increases across reconnects. Times are Unix milliseconds. Key
each source by kind and id. An error retains the last observation with
its original `observedAt`, if any. Deduplicate on that time. Compare
cumulative seconds, device bytes or lookup counts only between observations
in the same epoch. Memory, core counts, mount readings and checks are point
samples. The [fixture](../packages/protocol/test/host.json) shows these states.
