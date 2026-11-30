# [L] AI accounts

## Goal

Each person's hosts use only that person's AI accounts, through a proxy on the person's own tailnet.
On a host, `quest account add` names an account: a provider and the address of the person's proxy, such as their CLIProxyAPI holding a Claude or ChatGPT login or a provider's API key.
Each job on the host has Claude Code and Codex pointed at that address, so no provider login or key sits on a machine that only runs jobs.
An accounts page shows each of the signed-in person's accounts, its state, the hosts configured to use it, and totals token usage by account, repository, and PR.
For each Claude and Codex subscription, ChatGPT logins included, it shows the quota left in the 5-hour and weekly windows and when each resets; for each Anthropic Console organization behind an API key, its spend this billing period.
When an account refuses for a plan or credit limit, the control plane stops starting jobs on it until the reset the refusal names and falls to the next model in `quest`'s shipped routing.
Adding a provider is adding an account.

## Plan

Decided 2026-11-10 (maintainer, `/quest-plan`): ✅ "We want to keep using personal auth. So I need to use my own claude accounts with a proxy", and "the runners should be my hosts on my tailscale using my proxy" (rejected: relaying model traffic through the control plane, an estimated 10 GB a day at the current volume; a `claude setup-token` token stored in the app and sent to hosts; API keys only).
Neither Anthropic nor OpenAI offers a sign-in a third-party web app may use for a subscription, so the login has to live with a program on a machine the person controls.

Decided 2026-11-11 (maintainer, `/quest-plan`, asked for "quota usage remaining, and API spend remaining, for all claude accounts on the tailnet" and which computer uses which account):

- **Planned here only.** ✅ No interim dashboard elsewhere; this page and [hosts](/quest/m1/host.md) are where it lands (rejected: a quota command in host configuration plus an off-the-shelf utilization dashboard now, retired when these ship; building hosts and accounts as this repository's first slice, ahead of m0's dashboard and inbox).
- **Stays in m1.** ✅ It arrives with the jobs that consume these accounts (rejected: m0, which would reverse m0's "see, decide, merge" and pull sign-in, the host install, and the proxy link ahead of the inbox).
- **Claude and Codex.** ✅ Both providers' subscription windows (rejected: Claude only).
- **Spend only for API keys.** ✅ No Anthropic API reports the remaining prepaid credit balance, so the page shows this period's spend per Console organization and links to Console billing for the balance (rejected: a remaining estimate from a configured grant minus spend, which needs each grant's amount and expiry kept current by hand; a Console link alone).
- **Hosts per account.** ✅ Each account lists the hosts configured to use it, which the hosts already report (rejected: no host mapping). This answers which machine uses which account, since no host holds a login of its own.

Kept from the host service's 2026-11-02 and 2026-11-08 decisions:

- **CLIProxyAPI, not a replacement.** It already holds the provider logins and serves them as Claude and OpenAI-compatible APIs, and host configuration runs it on the desktop (`docs/claude-proxy.md`). One proxy per person is also the only refresher of their logins, which matters because Claude and Codex refresh tokens are single-use.
- **Subscriptions as an accepted risk.** Anthropic's [legal page](https://code.claude.com/docs/en/legal-and-compliance) says developers "may not collect, store, or intermediate Claude.ai credentials" and that plan limits "assume ordinary, individual usage"; OpenAI's [CI guidance](https://learn.chatgpt.com/docs/auth/ci-cd-auth) says not to share one `auth.json` across concurrent jobs. The risk the maintainer accepted is a ban of the account; an API key carries none.
- **Spend caps live in the provider consoles**, not in a factory budget.

Guidance:

- The control plane never sees a provider credential or the proxy's client key. The key stays in the host's own config, on a machine its person owns, and the host reports only each account's name, provider, and state.
- Point each tool with its own setting: Claude Code's `ANTHROPIC_BASE_URL`, and a model provider `base_url` for Codex.
- Read a limit from what `quest agent` reports (exit 3) rather than parsing provider errors again.
- Usage comes from the record store (`src/records.ts`), which each host's `quest` fills as its sessions end; group a person's records by the account a session ran on once hosts report it.
- Quota is polled by the host that runs the person's proxy, through CLIProxyAPI's management `api-call`, which substitutes `$TOKEN$` itself, so no token leaves that host and the management key never leaves it either. host configuration' `bin/claude-proxy-quota.py` does this every five minutes today; carry its rules over:
  - Claude's window comes from the undocumented `GET https://api.anthropic.com/api/oauth/usage` with `anthropic-beta: oauth-2025-04-20`, returning `five_hour` and `seven_day` as `utilization` and `resets_at`. It is rate-limited and often omits `five_hour`, so poll it no more often than that and parse it leniently.
  - An expired or malformed window is unknown, never assumed replenished, and a stale snapshot shows as stale.
  - One email can hold several plans, such as a personal Max and a Team seat, and CLIProxyAPI keeps one login per organization. Label an account by its organization from `GET /api/oauth/profile` whenever that is not the personal default (`<email>'s Organization`), as in `luke@the identity domain (MoQ)`.
  - Codex's windows come from the ChatGPT login's own usage endpoint; confirm which one before coding (CodexBar reads one), and the same rules apply.
- API spend comes from Anthropic's [Usage and Cost Analytics API](https://platform.claude.com/docs/en/manage-claude/usage-cost-analytics-api), which needs an Admin key per Console organization, kept on the proxy host beside the other credentials, and lags four to 24 hours, so show the data-through time. host configuration' `bin/claude-api-status.py` pages through it and splits 31-day windows.
- [Hosts on the Kixel mesh](/quest/m2/mesh.md) later replaces the tailnet address.

Tests: with a stub proxy on the host's network, a job's Claude Code and Codex requests reach it, and a host that only runs jobs holds no provider credential; an account whose proxy is unreachable shows as down and takes no jobs; a limit refusal stops new jobs on that account until its reset and the next job uses the next model; usage totals match the stub's counts; quota from a stub usage endpoint shows per account with its resets, an expired window shows unknown, and two plans of one email show under distinct labels; and no token or management key appears in anything the host sends.

## Required

- [Jobs](/quest/m1/jobs.md) - the agents these accounts serve
