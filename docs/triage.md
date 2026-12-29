# Issue triage

`quest triage` reads GitHub issues before starting a reviewer and returns a recommendation for each issue. It is intended for issue reports whose author is external to the repository or whose access cannot be confirmed.

```sh
quest triage https://github.com/kixel-ai/quest/issues/123
quest triage --json https://github.com/kixel-ai/quest/issues/123 https://github.com/kixel-ai/quest/issues/456
```

The command accepts distinct issue URLs belonging to the checkout's upstream
repository. It reads issue metadata, the body, up to the first 100 comments
(bounded to 60,000 characters), and the author's repository access in batched
forge requests. Issue bodies larger than 100,000 characters are refused, and
the result marks an issue when comments were truncated.

After the forge reads finish, `quest triage` passes escaped issue JSON as
untrusted data to the `M` review ladder's `claude` model
([Routing](routing.md#configure-a-hosts-models)), confined by Quest's native
read-only, offline reviewer sandbox with credentials and write access withheld.
If no `claude` reviewer is configured or it cannot provide native confinement
(for example on Windows), triage fails closed with exit code 3. The reviewer
must return one recommendation for every requested issue.

Recommendations are `Plan`, `Fix`, or `Close`. Each includes a rationale and optional repository-relative `file` and `line` evidence. Quest verifies that evidence stays inside the clean checkout and points to existing lines before printing it.

Use `quest schema triage` for the JSON Schema of `--json` output. The structured result includes the verified author access, an untrusted-content marker, whether comments were truncated, and whether the reviewer was sandboxed.

External or unconfirmed-author recommendations remain queued for `/quest-back` when `/quest-afk` is active. Reviewer-written findings and decision prose are held for a maintainer's manual pick on contributor pull requests.
