# Adopt pstack engineering practices

## Goal

Adopt high-signal engineering, verification, and measurement practices inspired by `pstack` (`cursor/plugins/pstack`) across Quest's shipped context, audits, and existing skills, targeting our highest-volume escape classes (stale-dependent contracts, races and missed transitions, and unvetted performance numbers) while keeping `assets/CONTEXT.md` well under Claude Code's 10,000-character hook cap.

Non-goals: synthetic evals or blinded prose ablation (settled in [Quest](/quest/README.md)), per-user or per-repository model configuration, a `/poteto-mode`-style mega-router, 24 leaf principle skills, standalone personal/dotfiles skills, or new standalone `/quest-*` skills.

## Related

- [Mistake audit](/quest/m1/mistake-audit.md) - weekly escape baseline showing 102/416 stale-dependent contract escapes and 92 races across five repositories, plus 27 missed transitions and 8 hot-path perf escapes in moq-dev/moq alone
- [Audit agent instructions](/quest/m1/audit-instructions.md) - recurring audit of `assets/` and harness budgets
- [Audit invariants](/quest/m1/audit-invariants.md) - recurring invariants audit across repositories
