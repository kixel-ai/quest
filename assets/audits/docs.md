# Documentation audit

Goal: all repository docs outside `quest/` (guides, READMEs, runbooks, docs site, comments, snippets, export doc comments; agent instructions belong to `instructions`) match the code.

Look for:
- **Stale claims**: check untouched pages claim by claim against code, especially tables/lists of packages, features, platforms, or options (point to source instead of repeating counts/lists).
- **Broken examples**: verify CLI commands with `--help`, option/property names, and snippet builds.
- **Broken links**: verify local targets and external URLs (use GET with a browser user agent, not HEAD; check package registries via API).
- **Undocumented exports**: run missing-docs lints where builds don't enforce them.
- **Parity**: feature or doc drift across languages/bindings.

Check deployed systems and external services read-only. Fix errors in this PR and record the audited commit as the next stub's baseline.
