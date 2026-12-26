# Read a failure

Exit codes mean the same for every command but those that pass on another
program's status (`quest gate` and `quest fmt`) or answer git (`quest resolve`):

| Code | Meaning |
| --- | --- |
| 0 | Done |
| 1 | It failed, or found a problem, as `quest check` does |
| 2 | Invalid arguments or input |
| 3 | Refused, such as a claimed quest or held PR, or a wait timed out |

A failed `--json` command prints one more line on stderr, its last, after any
warnings, and keeps stdout to what `quest schema <command>` describes:

```json
{"error":{"code":"rate_limited","category":"outage","retryable":true,"message":"...","retryAfterSeconds":90}}
```

`category` is `usage`, `refusal`, `domain_finding` (what quest judged is at fault,
such as an invalid tree), `auth`, `outage`, `timeout`, or `failure`. `retryable` says the
same command may succeed later unchanged. `credentialSource` names the credential
GitHub refused, `partialState` what the command did or printed before it failed,
and `recovery` what to do. `quest schema error` prints the fields.
