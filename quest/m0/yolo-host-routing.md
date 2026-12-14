# [M] Route /quest-yolo by OS/arch/Nix compatibility and gate capacity

## Goal

Give `/quest-yolo` a structured OS/arch/Nix compatibility filter (extending `## Hosts`) and a daemon-free `quest gate` capacity probe (RAM headroom, pending agents, and gate CPU backlog) so it routes work across heterogeneous Linux, macOS, and non-Nix Windows hosts without overloading constrained workstations.

Non-goals: depending on the optional host-metrics daemon or ClickHouse/MoQ telemetry (settled in [live-hosts/README.md](/quest/m1/live-hosts/README.md)), inferring portability for quests with missing or ambiguous constraints, or hardcoding private host names or host-specific placement policies in `kixel-ai/quest` (those remain in host configuration).

## Plan

Decided 2026-12-13 (maintainer, `/quest-import` for [#1988](https://github.com/kixel-ai/quest/issues/1988)):

- ✅ Add both a daemon-free `quest gate` capacity probe (respecting [live-hosts/README.md](/quest/m1/live-hosts/README.md)'s settled rule not to depend on the optional host-metrics daemon) AND extend the `## Hosts` schema for OS/arch/Nix compatibility filtering, updating `assets/skills/yolo.md` to hard-filter compatible hosts and rank by headroom/backlog plus placement rules before `quest gate admit --try` (rejected: keeping `## Hosts` OS-only; rejected: ClickHouse/MoQ host telemetry; rejected: close as sufficiently addressed).
- ✅ Support heterogeneous host classes including high-RAM `x86_64`/`aarch64` Linux hosts, `aarch64` macOS hosts, and non-Nix `x86_64` Windows hosts alongside constrained Linux workstations; keep all rules and docs here generic by role and capabilities (OS, arch, RAM, Nix availability), never private host names.

Implementation guidance:

- **Extend `## Hosts` schema (`packages/core/src/core/doc.ts`, `packages/core/src/core/rules.ts`, `packages/cli/src/main.ts`, `assets/AGENTS.md`)**:
  - Extend `## Hosts` parsing, `quest check` validation, and `quest unblocked --json` output to express OS (`linux`, `macos`, `windows`), architecture (`x86_64`, `aarch64`), and Nix (`nix`) compatibility constraints while keeping existing OS-only entries (such as `- linux - why`) valid and keeping `## Hosts` omitted for portable quests that run on any OS/arch without Nix.
  - Update `assets/AGENTS.md` (`## Format`) and `README.md` `--help` docs to match the extended schema.
- **Daemon-free `quest gate` capacity probe (`packages/cli/src/admission.ts`, `packages/cli/src/gate.ts`, `packages/cli/src/main.ts`)**:
  - Add a read-only, non-reserving JSON probe (reusing `usableMemory()`, `pendingAgents()`, `hostLimits()`, and `backlogged()` directly without starting or discovering any daemon) reporting host OS, architecture, Nix availability, usable RAM headroom after pending agents, pending agent count, gate CPU budget and running/queued backlog, and current admission readiness / busy reason.
  - Keep `quest gate admit --try` as the authoritative admission step at dispatch time so simultaneous placements cannot race past the probe.
- **Update `/quest-yolo` (`assets/skills/yolo.md`, `test/skills.test.ts`)**:
  - Hard-filter candidate hosts against the quest's structured `## Hosts` constraints (OS, arch, Nix) and required `models` before ranking; treat missing or failed probes as unknown (never as idle/infinite headroom) and retain the conservative fallback concurrency cap when remote probing/admission is unavailable.
  - Rank compatible hosts by repo/user placement rules and live capacity headroom (RAM headroom after pending agents, no gate CPU backlog, lower active load) before running `quest gate admit --try` on the selected host.
- **Tests**: cover extended `## Hosts` parsing/validation and `quest unblocked --json`, `quest gate` capacity probe JSON output under memory pressure / pending agents / CPU backlog, and `test/skills.test.ts` (including Claude Code's inline skill limit).

## Closes

- [#1988](https://github.com/kixel-ai/quest/issues/1988)

## Related

- [Live host metrics over MoQ](/quest/m1/live-hosts/README.md) - settled rule that CLI admission and routing never depend on the optional host-metrics daemon
- Downstream host-placement plans in `kixel-ai/dotfiles` (`quest/m0/windows-first-class/agent-placement-and-ssh.md` and `quest/m0/static-fleet-rebalance.md`)
