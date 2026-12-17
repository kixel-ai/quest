# Queue handback latency

The [retirement change](https://github.com/kixel-ai/quest/pull/1978) landed at
00:54 UTC on December 14, 2026. At 01:07 UTC the live Quest watcher still ran
`quest land watch --fixer` after a 00:59 UTC restart. The
[00:56 handback](https://github.com/kixel-ai/quest/pull/2048#issuecomment-7684049619)
and [01:05 automatic requeue](https://github.com/kixel-ai/quest/pull/2050)
are both legacy traffic. Neither merge time nor a restart establishes rollout.

## Baseline

In the 24 hours ending 2026-12-14 01:07 UTC, kixel-ai/quest had ten old
fixer handbacks on ten distinct PRs and **zero** new watcher handbacks.
Times are seconds from the bot's handback comment, shown as observed count
and median / nearest-rank p90. With these samples p90 is the maximum.

| Handback reason | Total | Pickup | Requeue | Merge |
| --- | ---: | ---: | ---: | ---: |
| failed_checks | 2 | 2 (2326.5 / 4295) | 2 (3432.5 / 6113) | 1 (8557 / 8557) |
| merge_conflict | 3 | 2 (769 / 1370) | 3 (583 / 1936) | 2 (1895.5 / 2989) |
| unreviewed | 5 | 5 (6044 / 6907) | 5 (7830 / 23231) | 4 (10351 / 11698) |

Pickup means the first new `quest:active` label before requeue. It can miss
work or include a decision hold. [One conflict](https://github.com/kixel-ai/quest/pull/2011)
requeued in 83 seconds without that label. Each column excludes its own
missing values. All ten requeued, seven merged and three remained open at
cutoff, one per cause. [One review](https://github.com/kixel-ai/quest/pull/1979)
went through draft and maintainer decisions before requeue, so elapsed time
includes decision waits. These are PR outcomes, not proof of a continuous pick.

## Reproduce

Run with Python 3.9+ and authenticated GitHub CLI. Use UTC second boundaries
(start exclusive, stop inclusive). The query joins bot handback markers to
GitHub queue and PR timeline events. It ignores removal notices, notes,
holds and automatic requeues as starting points. Each row prints PR, watcher
pick timestamp, producer, reason, comment time and the three delays.
Stop attribution at close, another handback or cutoff.

```sh
python3 - kixel-ai/quest 2026-12-13T01:07:00Z 2026-12-14T01:07:00Z <<'PY'
import json, re, subprocess, sys
from collections import defaultdict
from datetime import datetime
from math import ceil
from statistics import median

repo, start, stop = sys.argv[1:]
def api(path):
    pages = subprocess.check_output(["gh", "api", "--paginate", "--slurp",
        f"repos/{repo}/issues/{path}per_page=100"])
    return [item for page in json.loads(pages) for item in page]

def handback(comment):
    if comment["user"]["login"] == "moq-bot[bot]":
        return re.search(r"<!-- (quest land fixer|quest-land): (\S+) handback [^\n]*? -->\n"
                         r"<!-- quest land: (\w+) -->\n\n\(written by [^\n]+\)\s*$", comment["body"])

groups = defaultdict(list)
prs = {c["issue_url"].split("/")[-1] for c in api(f"comments?since={start}&")
       if start < c["created_at"] <= stop and handback(c)}
for pr in sorted(prs, key=int):
    events = [e for e in api(f"{pr}/timeline?") if start < (e.get("created_at") or "") <= stop]
    for i, e in enumerate(events):
        if e["event"] != "commented" or not (match := handback(e)):
            continue
        watcher, pick, cause = match.groups()
        times = {}
        for later in events[i+1:]:
            kind = later["event"]
            if kind == "closed" or (kind == "commented" and handback(later)):
                break
            if kind == "labeled" and later["label"]["name"] == "quest:active" and "requeue" not in times:
                kind = "pickup"
            # GitHub's queue logs added_to_merge_queue and merged; quest-land
            # requeues on any auto-merge method and lands with a bot comment.
            if kind == "added_to_merge_queue" or re.fullmatch(r"auto_\w+_enabled", kind):
                kind = "requeue"
            if kind == "commented" and later["user"]["login"] == "moq-bot[bot]" and later["body"].startswith("Landed on "):
                kind = "merged"
            if kind in ("pickup", "requeue", "merged"):
                delta = datetime.fromisoformat(later["created_at"].removesuffix("Z")) - datetime.fromisoformat(e["created_at"].removesuffix("Z"))
                times.setdefault(kind, int(delta.total_seconds()))
        row = [times.get(k) for k in ("pickup", "requeue", "merged")]
        print(pr, pick, watcher, cause, e["created_at"], *row)
        groups[watcher, cause].append(row)

def stats(column):
    values = sorted(v for v in column if v is not None)
    n = len(values)
    return (n, median(values), values[ceil(.9*n)-1]) if n else (0, None, None)

for key, rows in sorted(groups.items()):
    print(repo, *key, len(rows), *map(stats, zip(*rows)))
PY
```

## After activation

Standalone `quest-land` without the fixer went live on kixel-ai/quest at
2026-12-15 06:44:02 UTC; the fixer proxy stopped a minute earlier. From then
to 2026-12-17 20:45 UTC there were three `quest-land` handbacks on three
distinct PRs and **zero** legacy fixer handbacks. All three landed. Rerun
the query above with `2026-12-15T06:44:02Z 2026-12-17T20:45:00Z`.

| Handback reason | Total | Pickup | Requeue | Merge |
| --- | ---: | ---: | ---: | ---: |
| failed_checks | 1 | 0 | 1 (184 / 184) | 1 (386 / 386) |
| merge_conflict | 2 | 2 (92 / 119) | 2 (474.5 / 652) | 2 (695.5 / 868) |
| unreviewed | 0 | | | |

Against the baseline merge_conflict rows, median pickup went from 769 to
92 seconds, requeue from 583 to 474.5 and merge from 1895.5 to 695.5. The
failed_checks row requeued in 184 seconds against 3432.5 and landed in 386
against 8557. No unreviewed handback occurred, so that cause has no
post-activation comparison. Baseline handbacks were not split by
coordinator activity, so part of the drop may come from a coordinator
session running at the time rather than from dispatch. Two or three samples
per cause give direction, not a reliable tail.

## Coordinator activity

Match sessions to PRs and time with `quest query` on kixel.quest:

```sh
quest query "select number, role, host, session, start, end from v_session_pulls
  where repository = 'kixel-ai/quest' and number in (2159, 2161, 2173)
  and end >= '2026-12-16 00:00:00' order by number, start"
quest query "select role, branch, pulls, start, end from v_sessions
  where repository = 'kixel-ai/quest'
  and ((start <= '2026-12-16 22:50:00' and end >= '2026-12-16 22:24:00')
    or (start <= '2026-12-17 06:40:00' and end >= '2026-12-17 06:30:00'))
  order by start"
```

| PR | Cause | Recorded coordinator | Pickup | Requeue | Attribution |
| --- | --- | --- | ---: | ---: | --- |
| [#2161](https://github.com/kixel-ai/quest/pull/2161) | merge_conflict | `quest-run`, 21:18–23:38 UTC | 65 | 297 | coordinator hold, repair session unrecorded |
| [#2159](https://github.com/kixel-ai/quest/pull/2159) | merge_conflict | `quest-run`, 21:18–23:38 UTC | 119 | 652 | coordinator hold, repair session unrecorded |
| [#2173](https://github.com/kixel-ai/quest/pull/2173) | failed_checks | none | none | 184 | unknown |

Two handbacks arrived during a recorded coordinator session. Each PR got a
`quest:active` hold within two minutes, but no iterating session for either
PR is recorded after its handback. The repair ran inside the coordinator or
in a child session that was not recorded. One handback arrived with no
recorded coordinator; the only session active then was `/quest-merge` for
another PR. It reported a queue build failure with no deterministic repair
and got no pickup. Auto-merge was re-enabled 184 seconds later with no
hold, and the retry landed. That points to a transient failure retried by
an unknown actor, not an automated repair round.

## Result

Three PRs landed and none are unresolved. None was handed back a second
time, so no pick was observed exhausting both rounds. At most two automated
rounds are attributable to a coordinator, and neither had its repair
session recorded. The third requeue's attribution is unknown. The one
handback with no coordinator running got no pickup, so the idle-period
pickup gap remains open. There is not yet enough evidence to recommend
unattended dispatch. That needs more handbacks that arrive with no
coordinator running, recorded repair sessions, and an unreviewed sample.

Public events do not identify a coordinator's loaded rules or who authorized
a retry. Repeated queue entries alone mix watcher retries with fresh picks.
