# [M] Hosts on the Kixel mesh

## Goal

A host reaches its person's AI accounts over the Kixel mesh instead of Tailscale: the person runs `kixel ai serve` on the machine that holds their logins, each of their hosts joins their personal mesh, and an account's address is a mesh name.
A person with no tailnet can then run Kixel Quest, and we use our own product for our own work.

## Plan

Decided 2026-11-10 (maintainer, `/quest-plan`): ✅ off the mesh "for now" ("it doesn't have to be via the the host service mesh as was planned recently (for now)"), which leaves this as the way back.
Only the path from a host to its person's proxy moves. Hosts keep dialing the control plane over HTTPS, since that needs no network setup at all.

The mesh side shipped in the host service (checked 2026-11-22, `/quest-run`): `kixel ai serve` (the earlier change) serves the accounts in the owner's personal mesh and admits only devices granted `ai`, and per-app local tokens (the earlier change) are how a host's jobs get a token limited to that app.
Both were planned with this quest as their consumer, so check what they shipped against what this needs when it starts. The daemon's offline half (trust sync, self-rooted meshes, LAN approval) became follow-ups there that this doesn't need.

## Required

- [AI accounts](/quest/m1/ai-accounts.md) - the account addresses this changes
- [Reviews and platform runs over the mesh](/quest/m2/capabilities.md) - joins each host to its person's mesh
