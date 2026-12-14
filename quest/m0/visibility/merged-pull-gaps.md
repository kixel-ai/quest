# [M] Reconcile missing merge records against GitHub at cutover

## Goal

The [December 12 audit](https://github.com/kixel-ai/quest/pull/1892) found 83 GitHub merges missing from `v_pulls`' merged set during December 6–8 UTC. Verify that each affected PR has its GitHub merge time and no stale open entry after the final import. Comparing the two databases alone misses omissions they share.

## Plan

- Compare the public repositories' GitHub merged PRs from December 6 through 8 UTC with `v_pulls` by repository and number. Include [a stale open row](https://github.com/kixel-ai/quest/pull/1612) and [a missing row](https://github.com/kixel-ai/quest/pull/1650). Run the same comparison privately for host configuration. Recheck the counts before doing any repair.
- Trace mismatches through the webhook events and imported snapshots. Use the existing importer or delivery replay for confirmed gaps, retaining newer state. If an event was present but lost in selection, fix the selection and cover it with the observed ordering as a fixture. Check that replay twice leaves one merged PR and its expected attribution.
- Coordinate with the final import before its source is retired. Keep this a bounded verification of the affected window. No periodic repository scan.

**December 12 checkpoint** ([draft](https://github.com/kixel-ai/quest/pull/1954)). Of 221 GitHub merges in moq-dev/moq, 62 were absent and 13 open. Of 144 in kixel-ai/quest, three were absent and four open. The private comparison accounted for the remaining gap. All 83 lacked a `pull_request/closed` event. The open rows were older than GitHub’s merged snapshots. Two already had queue landings, so checking only `v_open_prs` missed them. The provisional import’s latest public merges were at 07:17 and 07:18 UTC December 8. Some gaps predate both, so check the frozen repository logs even if totals match.

Reproduce before and after import with `QUEST_QUERY_TOKEN` configured. Run separately for each repository, keeping private results local. Enumerate GitHub’s merged connection in descending update order through the start of the window, since search missed a known merge in the audit. Compare every key, including those absent from ClickHouse.

```sh
python3 - kixel-ai/quest <<'PYTHON'
import datetime, json, re, subprocess, sys
repo = sys.argv[1]
if not re.fullmatch(r"[a-z0-9-]+/[a-z0-9_.-]+", repo):
    sys.exit("expected lowercase owner/repo")
owner, name = repo.split("/")
def read(*args):
    return subprocess.check_output(args, text=True)
query = """query($owner:String!, $name:String!, $cursor:String) {
  repository(owner:$owner, name:$name) {
    databaseId
    pullRequests(states:MERGED, first:100, after:$cursor, orderBy:{field:UPDATED_AT,direction:DESC}) {
      nodes { number mergedAt updatedAt headRefOid }
      pageInfo { hasNextPage endCursor }
    }
  }
}"""
expected, cursor = {}, []
while True:
    page = json.loads(read("gh", "api", "graphql", "-f", "query="+query,
        "-f", "owner="+owner, "-f", "name="+name, *cursor))["data"]["repository"]
    pulls = page["pullRequests"]
    for pr in pulls["nodes"]:
        if "2026-12-06" <= pr["mergedAt"] < "2026-12-09":
            expected[pr["number"]] = pr
    if not pulls["pageInfo"]["hasNextPage"] or pulls["nodes"][-1]["updatedAt"] < "2026-12-06":
        break
    cursor = ["-f", "cursor="+pulls["pageInfo"]["endCursor"]]
if not expected:
    sys.exit("empty GitHub window")
numbers = ",".join(str(int(n)) for n in expected)
where = f"repository = '{repo}' AND number IN ({numbers})"
sql = f"SELECT repository_id, number, state, head_sha, toUnixTimestamp64Milli(merged_at) AS ms FROM v_pulls WHERE {where}"
actual = {}
for line in read("bun", "run", "--silent", "quest", "query", "--format", "json", sql).splitlines():
    row = json.loads(line)
    actual.setdefault(row["number"], []).append(row)
opens = read("bun", "run", "--silent", "quest", "query", "--format", "json",
    f"SELECT number FROM v_open_prs WHERE {where}")
bad = {json.loads(line)["number"] for line in opens.splitlines()}
for n, pr in expected.items():
    ms = int(datetime.datetime.fromisoformat(pr["mergedAt"].replace("Z", "+00:00")).timestamp()) * 1000
    rows = actual.get(n, [])
    if (len(rows) != 1 or int(rows[0]["repository_id"]) != page["databaseId"]
            or rows[0]["state"] != "merged" or int(rows[0]["ms"] or 0) != ms
            or rows[0]["head_sha"] != pr["headRefOid"]):
        bad.add(n)
print(len(expected), "merges, mismatches", sorted(bad))
sys.exit(bool(bad))
PYTHON
```

For remaining gaps, verify each REST pull’s base repository ID, number, merge time, author and head. Replay the confirmed `closed-pull` entries through `backfill` with a collecting sink. Insert only its `pulls` rows. Never run a partial mirror through the production sink, which also removes imported data. Check the affected keys in `v_open_prs` and verify author, quest and size after replay.

## Waiting

- Visibility operations: restore the designated importer’s access (ClickHouse rejected its login on December 12). Verify the account and grants on the visibility host before replay.
- Worker cutover: run the comparison after the frozen production import and before decommissioning. Record the result in both PRs.

## Related

- [Retire the Worker](/quest/m0/visibility/retire-cf-worker.md) - compares the frozen source and destination totals
