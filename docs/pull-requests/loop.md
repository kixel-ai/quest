# Hand a loop to a fresh session

`quest loop` keeps what a fresh session needs to manually resume a coordinator
loop in `quest/loop.json` under the clone's common Git directory, which every
worktree shares:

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
`/quest-finish` once winding down, with any `--exclude` selectors its rounds pass, and never holds `afk`; `environment` names a delegate's T3 Code
environment when it runs on another machine, and `afk` is when `/quest-afk`
started. Quest adds the `owner` session and `savedAt`; `quest schema loop` prints every field. Each clone keeps one loop:
the first session to save owns it, and `--save` and `--clear` from any other exit
3 until it runs `--take`, after which the session it replaced is refused instead.
An owner whose process is proven ended refuses no one. Codex's app server,
Antigravity, and Windows show no such process, so there a stale loop needs `--take`.

`/quest-run` saves after each round so a fresh session can take over manually
with `/quest-run resume` (or `/quest-yolo resume`).
