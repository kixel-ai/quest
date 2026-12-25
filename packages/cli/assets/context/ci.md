# CI & workflows

- Keep workflows read-only (`contents: read`), grant write permissions/secrets only on protected-branch jobs, pin actions by full SHA (`# vX.Y.Z`) with `persist-credentials: false`, and never run unreviewed PR/fork code on self-hosted runners or trusted caches.
- Lint with `actionlint` and `zizmor --offline .github`; serialize cache/publish workflows with `concurrency` (`cancel-in-progress: false`); treat unexpected cache misses as bugs.
