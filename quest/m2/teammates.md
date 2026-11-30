# [M] Teammates

## Goal

A second person signs in, adds their own hosts and AI accounts, and picks the repositories they serve.
Work on a repository is spread across the hosts of everyone serving it; each job runs on its person's accounts and pushes as them; each prompt reaches the person it belongs to; and usage is totalled for each person.
No one's job ever runs on another person's host or account.

## Plan

Decided 2026-11-10 (maintainer, `/quest-plan`): ✅ "Other employees should be able to join and have any auth/billing/etc attributed to them", and "other employees will have their own hosts, let's drop the ability to share them for now" (rejected: teammates sharing runners, the 2026-11-08 decision, made because a co-founder who travels cannot run many worktrees on a laptop).
That co-founder still needs a machine that stays on. A host has one owner, so they must approve a borrowed machine under their own sign-in.

Settle before coding and record here, each with a recommendation:

- Who gets a ready quest when several people serve its repository. Recommended: the host with the most room, among people ordered by fewest running jobs, so one person's limit does not idle the repository.
- Who gets a prompt. Recommended: an agent's question goes to the job's person, and a merge card to everyone who may merge in that repository, answered by whoever taps first.
- Whose name a merge carries. Recommended: the person who tapped.
- What a person may see of another's jobs, hosts, and usage. Recommended: jobs and PRs in repositories they share; never another's accounts.

Tests: with two people, two hosts each, and one shared repository, ready quests spread across both people's hosts; a job's PR is authored by its host's owner; an agent's question reaches only its person; a merge card reaches both and one tap clears it for both; with one person at their limit the other's hosts take the work; and neither sees the other's accounts.
