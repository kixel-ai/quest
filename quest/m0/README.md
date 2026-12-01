# m0: visibility, metrics, and CI

## Goal

`kixel.quest` runs as a fast, self-hosted ClickHouse visibility and metrics layer behind Cloudflare Tunnel + Cloudflare Access, visualizing quests, milestones, cost, model/review quality, escaped bugs and follow-ups, CI health, `quest land` queue throughput, and host/quota telemetry, while `quest query` lets agents run standalone read-only SQL directly against curated views. Stateless Backblaze B2 build caches (`nix.kixel.quest`, `mbx`, `tasks`) run in a dedicated Cloudflare Worker with zero D1 or Durable Objects, agents continue running via T3Code + `quest` skills, and the merge queue runs on the self-hosted CI/land host via `quest land`.

## Plan

Amended 2026-12-01 (maintainer, `/quest-plan`, see [visibility epic](/quest/m0/visibility/README.md)): superseded the earlier Cloudflare D1/DO operator-inbox and Worker merge-queue scope in favor of ClickHouse visibility on the self-hosted NixOS server, a standalone stateless B2 cache Worker, push-first telemetry/webhooks with near-zero GitHub API spend, and `quest land` staying on the CI host.

The public CLI continues to serve repository workflows, CI (`quest.toml`), and telemetry pushes in the same workspace.
