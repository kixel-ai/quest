# Issue triage

`quest triage` reads GitHub issues before starting a reviewer and returns a recommendation for each issue. It is intended for issue reports whose author is external to the repository or whose access cannot be confirmed.

```sh
quest triage https://github.com/kixel-ai/quest/issues/123
quest triage --json https://github.com/kixel-ai/quest/issues/123 https://github.com/kixel-ai/quest/issues/456
```

The command accepts issue URLs only. It reads issue metadata, the body, comments, and the author's repository access in batched forge requests. Issue bodies larger than 100,000 characters are refused. Comment text is bounded and the result marks an issue when comments were truncated.

The reviewer receives escaped issue JSON as untrusted data after the forge reads finish. Its tools run through Quest's native read-only, offline reviewer confinement with credentials and write access withheld. If no available reviewer seat can provide that confinement, triage fails closed. The reviewer must return one recommendation for every requested issue.

Recommendations are `Plan`, `Fix`, or `Close`. Each includes a rationale and optional repository-relative `file` and `line` evidence. Quest verifies that evidence stays inside the clean checkout and points to existing lines before printing it.

Use `quest schema triage` for the JSON Schema of `--json` output. The structured result includes the verified author access, an untrusted-content marker, whether comments were truncated, and whether the reviewer was sandboxed.

External or unconfirmed-author recommendations remain queued for `/quest-back` when `/quest-afk` is active. Reviewer-written findings and decision prose are held for a maintainer's manual pick on contributor pull requests.
