# CI & workflows

- Keep CI warm and fast: cache dependencies, builds, and test tasks across jobs and runs, reuse passing cacheable results when effective inputs (tree, platform, toolchain, base) match instead of repeating them, and treat a cold build or cache miss where a cache should hit as a bug to fix.
- Lint workflows with `actionlint` and `zizmor --offline .github`; suppress a justified finding inline with its reason rather than disabling rules broadly.
- Pin every third-party GitHub Action by full commit SHA with a `# vX.Y.Z` comment, and set `persist-credentials: false` on checkout steps.
- Keep workflow-level `permissions` read-only (`contents: read`); grant write permissions only on the narrow job that needs them, and keep write secrets in environments restricted to protected branches.
- Never run unreviewed pull request or fork code on self-hosted runners or with trusted caches or write tokens.
- Serialize cache and publish workflows with `concurrency` (`cancel-in-progress: false`) so partial uploads are never aborted mid-write.
- Give Dependabot a 7-day cooldown and ignore `nixpkgs` when the flake follows `quest/nixpkgs` so the shared build cache stays aligned.
