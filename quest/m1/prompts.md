# [L] Agent prompts

## Goal

Any job can ask its person a question, and it arrives in the inbox as a prompt like every other: the context to answer it, the options, a recommendation, and a box for an answer of their own.
The agent's turn ends with its questions; it never sits waiting on a person.
When the answer arrives while the session's prompt cache is still warm, the same session resumes on the same host with the answer.
Otherwise a fresh agent starts from the session's written summary and the answer.
Merge cards gain a brief written by an agent that read the diff: what changes for users, what could go wrong, and its recommendation among merge, skip, and delete.

## Plan

Decided 2026-11-10 (maintainer, `/quest-plan`): ✅ "When there's a decision to be made (quest is blocked) we run an agent to present the options and a recommendation", and ✅ "reusing an agent while the cache is active is also a good idea, because it avoid paying for context.md again. So maybe the decision making agents are relatively long-lived" (rejected: an agent that stays alive until answered; always starting fresh).
Amended 2026-11-23 (maintainer, `/quest-plan`, operator UI epic): ✅ `"Explain it first"` and an inline `"Ask"` input on any merge card or prompt resume the warm host agent session (or start a fresh one from its written summary when cold) and render the concise answer inline right on that card, never a scrollable chat transcript (rejected: running an LLM inside the Worker in m0; forcing ad-hoc questions into separate typed requests). Structured agent prompts plug directly into the multiple-choice buttons and Focus triage deck of `/inbox` (`PromptCard` and `Deck` in `src/ui/inbox.tsx`).

The arithmetic behind the resume rule, from [Anthropic's pricing](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) and [Claude Code's defaults](https://code.claude.com/docs/en/prompt-caching) as read on 2026-11-10: a cached read costs a tenth of input or less, and a write costs 1.25 times input for five minutes or twice for an hour. Claude Code keeps a session's cache an hour on a subscription and five minutes on an API key, and the cache belongs to one machine and directory.
So resuming a context of size C costs about 0.1 C warm and 1.25 to 2 C cold.
The maintainer's median answer took 2.9 minutes and nine in ten came inside 18, so most answers will find a warm session; all 46 orchestrator resumes after an hour rewrote the whole context.

- Take the cache lifetime from the account's kind, never a constant shared by all.
- How a question leaves a headless harness: Claude Code offers `AskUserQuestion` through a permission host, and Codex's app-server sends `tool/requestUserInput`. Extend `quest agent` so a turn can end with structured questions and resume with their answers; that change is kixel-ai/quest's, planned there when this quest starts.
- The structured prompt is the record. An agent that hands a draft back still writes `## Waiting` in the PR body for clients outside Kixel Quest, and the inbox shows one prompt for the two, not two.
- An answered prompt is written back as the m0 inbox does, so the PR's history shows the decision whichever agent applies it.
- The brief is the review job's own result, cached by head, rather than one more agent per PR: `/quest-review` already has a second model read the whole diff.
- A question on a PR from an author without write access goes to the repository's maintainer, and no job runs that PR's code (`quest context`).

Tests: with a stub harness, a turn that ends with two questions shows two prompts and no running agent; an answer inside the cache lifetime resumes the same session on the same host; one after it starts a fresh job whose brief holds the summary and the answer; a five-minute account and a one-hour account differ only in that lifetime; and a reviewed PR's merge card shows the brief for its current head.

## Required

- [Jobs](/quest/m1/jobs.md) - the agents that ask, end, and resume
