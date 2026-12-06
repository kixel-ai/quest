# Code audit

Goal: all repository code (including scripts, recipes, flags, config keys, and routes; excluding deps and vendored/generated surfaces) earns its complexity.

Look for:
- **Dead code**: unused exports, flags, config keys, routes, and recipes (trace reads in code, not docs; give dead-code tools all real entry points).
- **Overbuilt code**: duplicate logic (search by body, not name), architectural layers or single-use abstractions/traits/generics that don't earn their cost, needless branching, and duplicate message types, starting with the largest modules.
- **Lint suppressions**: drop one at a time and re-lint across all target platforms/targets to verify each is still needed and explains why.
- **Deprecated calls**: APIs deprecated on the oldest supported toolchain/runtime.

Split large codebases across parallel subagents and verify findings before acting (some duplicates or flags are deliberate). Delete dead private code and land simplifications in this PR; public API, flag, route, or feature changes are follow-up issues with migration guidance. Record intentionally kept items in the next stub's exclusions.
