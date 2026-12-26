# Audit a commit range

```sh
quest review range --base <sha> --head <sha> --seat <harness/model/effort> [--json]
```

One reviewer reads what the head changes from its merge base with the base, under the base's instructions and
`REVIEW.md`, in a private checkout. Both commits must already be in the clone, since nothing is fetched. No branch or
PR holds its findings: it resumes and saves no session, sets no status, and queues only the session's usage. The report names the
base, merge base, and head, then the reviewer's round, with no `record` or `next` line, and `quest schema review range` prints its
`--json` fields. It exits 0 once the reviewer finishes, whatever it found.
