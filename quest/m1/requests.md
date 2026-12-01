# [M] Typed requests

## Goal

A person types a request in the app, picks a repository, and gets prompts back: `/quest-plan`, `/quest-audit`, `/quest-grill`, any other skill, or plain words.
It runs as a job on one of their hosts; its questions arrive as prompts in a thread for that request, and its final summary ends the thread.
There is no transcript to scroll and nothing to type but the request and each prompt's own answer.
A PR the request opens that only records what the person decided in its prompts, changing nothing outside `quest/`, queues itself once it is reviewed and green.
With this, nothing the maintainer does needs T3.

## Plan

Decided 2026-11-10 (maintainer, `/quest-plan`): ✅ "I think we also replace T3. 'decisions' like quest-plan or quest-unblock or quest-complete need to work on the UI. So we might as well have a way to type them out, without a full chat interface. The UI would just be the prompts like this one, a message plus some multiple choice options (plus a box for custom)" (rejected: interactive sessions staying in T3 or a terminal; a chat interface).
And ✅ "whatever is running quest-plan should automatically quest-merge after making the PR" (rejected: a merge card for a plan the person just dictated).

- `/quest-complete` needs no request: the inbox and the [complete loop](/quest/m1/complete.md) are that skill, always on. Typing it still works.
- An interview asks in rounds, so the session resumes on each round's answers under [agent prompts](/quest/m1/prompts.md)' rule, warm when the person is answering and fresh when they come back later.
- What lets the PR land itself is a fact in the database, that it came from this request and its prompts, plus a diff confined to `quest/`. A request that also changed code lands like any other PR: on a merge card (`src/cards.ts`), or on its own when it is low and its base's low paths cover it (`src/risk.ts`).
- It is still reviewed first: an agent wrote it, so `/quest-review` runs before it queues.
- A request's thread shows what the session is doing in one line (its latest checkpoint), since the maintainer typed "what's the status?" into T3 orchestrators 17 times in three days.
- Reuse the Tailwind design system, multiple-choice prompt cards, and Focus/mobile triage ergonomics of the operator UI (`src/ui/`), keeping code and full agent transcripts hidden unless the user explicitly expands or asks a question.

Tests: with a stub harness and a fake GitHub, a typed `/quest-plan` asks two rounds of prompts in one thread and ends with its summary; its quest-only PR queues itself after review; the same request ending in a PR that touches code gets a merge card instead; a request typed for a repository the person cannot write to is refused; and the thread shows the latest checkpoint while the job runs.

## Required

- [Agent prompts](/quest/m1/prompts.md) - how a session asks and resumes
