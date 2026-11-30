# m2: scale

## Goal

More people, machines, operating systems, and CI capacity join Kixel Quest without a code change: a teammate in our organizations signs in with their own hosts and accounts, agents reach other platforms and each other's models through the Kixel mesh, and production dashboards feed our measurement loop. Native Linux CI runners live in [m1/ci](/quest/m1/ci/README.md).

## Plan

Decided 2026-11-10 (maintainer, `/quest-plan`, see the [questline](/quest/README.md)): ✅ after [m1](/quest/m1/README.md) turns T3 off (rejected: in the first milestones).
"I need this to scale. I need to be able to add new machines or AI providers or CI machines or repos."
Repositories, Linux hosts, and AI providers are already added without code in m0 and m1; this milestone covers the rest.

The `## Required` below holds every quest here until m1 is done.

Amended 2026-11-29 (maintainer, `/quest-plan` operator audit): ✅ dropped public onboarding and public-inbox work (`quest/m2/public-inbox.md`, `quest/m2/origin.md`, `quest/m2/mcp-skills.md` deleted) so `kixel.quest` stays focused on our internal orgs (`kixelated`, `kixel-ai`, `moq-dev`, extensible later).

## Required

- [m1: run](/quest/m1/README.md) - the hosts, jobs, loops, and prompts everything here extends
