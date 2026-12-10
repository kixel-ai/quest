# Agent instructions audit

Goal: every file agents load from this repo (`AGENTS.md`/`CLAUDE.md` at all depths, `CONTRIBUTING.md`, `REVIEW.md`, skills and descriptions, path-scoped rules, hook context, and code-injected prompts) is concise, consistent, aligned with current harness/model guidance, and effective.
Report machine-level or upstream-shipped files (e.g. `quest`'s rules/stubs) as follow-ups (issues when another repository owns them). Don't turn new mistakes into rules or change model selection here.

Gather first (since last baseline date, or past month):
- **Models & harnesses** from PR `## Models`, Kixel Quest review rounds, and `## Review` records.
- **Official guidance**: verify and read [Claude memory](https://code.claude.com/docs/en/memory), [Claude best practices](https://code.claude.com/docs/en/best-practices), [Claude skills](https://code.claude.com/docs/en/skills), [Claude prompting](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-prompting-best-practices) and model pages, [Codex AGENTS.md](https://learn.chatgpt.com/docs/agent-configuration/agents-md), [Codex skills](https://learn.chatgpt.com/docs/build-skills), [Codex prompting](https://learn.chatgpt.com/docs/prompting), [the newest GPT model](https://developers.openai.com/api/docs/guides/latest-model), [Agent Skills](https://agentskills.io/specification), [agents.md](https://agents.md), plus current pages for any other harness/model observed.
- **Evidence**: review findings and `## Caused by` from `quest usage --since` / Kixel Quest / PR bodies / `quest/review/` records, plus this repo's user corrections (`quest messages --since`, never `--all`) and session transcripts across hosts. Read no other repo's data and never quote verbatim (give counts and paraphrase).

Look for:
- Harness load budgets (Codex `project_doc_max_bytes` / skill-list cap, Claude Code file size / skill-description / inline & compaction skill caps), files a harness fails to load, contradictions, duplicates, and broken commands/flags/paths/links.
- Rules ignored, misread, or unused in evidence; gaps against current official guidance.
- Recurring rules without structural enforcement: replace mechanically enforceable prose with architecture, types, tests, or lints whose message names the fix, and delete the replaced prose rather than keeping both.
- `RISK.md` coverage: instruction files should be rated at least medium.

Split large audits across parallel subagents. Cut, consolidate, and rewrite in this PR (adding a rule only when cutting/merging won't fix a finding): for mechanical or routine trims and consolidations, `/quest-review` and the PR pick prompt (which shows exact wording for rule edits) serve as the user agreement `quest context` requires, without listing each edit under `## Waiting`; leave every unresolved consequential choice (such as dropping a requirement or picking between competing designs) under `## Waiting`. If the repository has too few agent instructions to warrant recurring runs, propose adding `instructions` to `## Skipped audits` under `## Waiting`; once approved, add the skip entry and retire the stub with `quest rm` without creating a successor. Record the cutoff date/commit, hosts read (and unnamed-dir drop counts), measured sizes per harness, guidance read dates, and kept-rule justifications in the next stub.
