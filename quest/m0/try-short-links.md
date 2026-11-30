# [XS] Try and share short links after the Worker deploy

## Goal

Verify the short links against the live Worker and share them with Kixel Quest users.

## Waiting

- Maintainer (action): After a Worker build with short links is live, open a PR, quest, and inbox prompt from the dashboard and check their canonical links. Run `quest login` and read a PR as Markdown and JSON with its token. Share the link patterns and `/llms.txt` with Kixel Quest users.

## Required

- [Cut over the Worker deploy](/quest/m0/public-deploy-cutover.md) - the public repository must be able to deploy the Worker
