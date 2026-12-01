# [XS] Try and share short links after the Worker deploy

## Goal

Verify the short links against the live Worker and share them with Kixel Quest users.

## Plan

Decided 2026-12-01 (maintainer, /quest-run): ✅ a Worker build with short links is live. The [deploy run](https://github.com/kixel-ai/quest/actions/runs/46542164536) from public `main` at `8fea777a0a85ee9e702162d7f85e708ce0cc7985` applied `0042_short_links.sql` and made Worker version `beb49741-6525-47f4-8643-bd97586daa62` serve at 2026-12-01 00:07:47Z, and https://kixel.quest/llms.txt lists the short URLs. The public repository deploys the Worker, so this quest no longer requires the cutover, whose remaining steps are archiving the previous repository.

## Waiting

- Maintainer (action): Open a PR, quest, and inbox prompt from the dashboard and check their canonical links. Run `quest login` and read a PR as Markdown and JSON with its token. Share the link patterns and `/llms.txt` with Kixel Quest users.
