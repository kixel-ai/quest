# Code audit

Goal: all repository code (including scripts, recipes, flags, config keys, and routes; excluding deps and vendored/generated surfaces) earns its complexity.

Look for:
- **Dead code**: unused exports, flags, config keys, routes, and recipes (trace reads in code, not docs; give dead-code tools all real entry points).
- **Overbuilt code**: duplicate logic (search by body, not name), architectural layers or single-use abstractions/traits/generics that don't earn their cost, needless branching, and duplicate message types, starting with the largest modules.
- **Lint suppressions**: drop one at a time and re-lint across all target platforms/targets to verify each is still needed and explains why.
- **Comments**: keep non-obvious whys, external/vendor/protocol constraints, public API docs, and issue/RFC links. Treat workaround justifications and comments explaining confusing internal code as refactor signals (reshape the code until the comment is unneeded), and encode constraint comments (`do not remove`, `keep in sync`) in types, lints, or tests.
- **Deprecations**: calls to APIs deprecated on the oldest supported toolchain/runtime, and the repository's own deprecated public APIs due for removal at the next semver break.

Split large codebases across parallel subagents and verify findings before acting (some duplicates or flags are deliberate). Delete dead private code and land simplifications in this PR; remove the repository's deprecated public APIs unless its release policy forbids breaking changes (marking the PR `!` with migration notes), or file untracked removals as follow-up issues for the next semver break; other public API, flag, route, or feature changes are follow-up issues with migration guidance. Record intentionally kept items in the next stub's exclusions.
