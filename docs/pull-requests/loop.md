# Hand a loop to a fresh session

A compaction summarizes a session's loaded rules and earlier rounds away, so a
coordinator that has compacted should continue in a fresh session. `quest hook`
counts each Claude Code and Codex session's compactions on this host, under
`$XDG_STATE_HOME/quest/compactions`, and `quest next` then lists `rotate` first.
It also does once the loop's owner has run it for 60 minutes or 25 saved rounds,
before a long context makes every turn expensive.

`quest loop` keeps what the fresh session needs in `quest/loop.json` under the
clone's common Git directory, which every worktree shares:

```sh
quest loop                    # print it, or null
quest loop --save             # replace it with the JSON on stdin
quest loop --save --hand-off  # and leave it for a fresh session
quest loop --take             # continue the loop in this session, and print it
quest loop --clear            # delete it once the loop ends
```

```json
{
  "command": "/quest-yolo m0",
  "delegates": [
    { "thread": "0f2c", "environment": null, "target": "https://github.com/OWNER/REPO/pull/128" }
  ],
  "decisions": ["https://github.com/OWNER/REPO/pull/131: which cache backend?"],
  "picks": ["https://github.com/OWNER/REPO/pull/126"],
  "afk": null,
  "retries": { "quest/m0/export.md": 1 }
}
```

`--save` takes exactly these fields. `command` is the loop skill now in effect,
`/quest-finish` once winding down, and never holds `afk`; `environment` names a delegate's T3 Code
environment when it runs on another machine, and `afk` is when `/quest-afk`
started. Quest adds the `owner` session and `savedAt`, and since that session first saved
or took the loop, its `startedAt` and saved `rounds`; `quest schema loop` prints every field. Each clone keeps one loop:
the first session to save owns it, and `--save` and `--clear` from any other exit
3 until it runs `--take`, after which the session it replaced is refused instead.
An owner whose process is proven ended refuses no one. Codex's app server,
Antigravity, and Windows show no such process, so there a stale loop needs `--take`.

`/quest-run` saves after each round. On `rotate` it hands off, starts a fresh
session with `/quest-run resume`, which takes the loop, and forwards it whatever
still reports to the old one. Under `/quest-afk`, or where the harness cannot
start and message a session, it keeps running. Claude Code's `Stop` hook then shows
you the resume command while you attend the session, unless `/quest-afk` is on, a
delegate was running at the last save, or a background task still runs. Codex lists
no background tasks to its hooks, so there the coordinator gives you the command.
