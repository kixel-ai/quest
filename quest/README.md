# Quest

## Goal

Quest is a public CLI for planning and coordinating repository work through
versioned Markdown. The same workspace contains the Kixel Quest Cloudflare
Worker, which stores telemetry, indexes GitHub, and presents the operator
dashboard, inbox, and merge queue at kixel.quest. The Worker deployment is for
members of the installed organizations. GitHub remains the forge.

## Plan

Decided 2026-11-23 (maintainer, `/quest-run`): "please stop doing evals",
"we don't want to waste tokens on throw-away reviews/code". ✅ Delete
`quest eval` and every quest step that runs it (rejected: keep the command
and drop only the quests' eval steps; drop only `AGENTS.md`'s eval rule).
Reviewer routing is judged from real PRs instead: `quest usage`'s per-reviewer
findings, share fixed, and cost, and the `## Caused by` escapes it lists
against each culprit's reviewers. On 2026-11-29 the maintainer dropped the broad PR audit and historical backfill. Future audits will be scoped from the review metrics.

Decided 2026-11-22 (maintainer, `/quest-plan` in
the earlier change),
reversing both decisions below on where tooling lives: ✅ "`quest` is public.
… quest is the public binary that contributors and maintainers run that
posts metrics to kixel.quest, which is a public website and dashboard. We're
focusing on metrics first but the idea is to move spawning/workers/etc to
kixel.quest eventually" (rejected: a `kixel-quest` binary; a generic Quest
with no kixel.quest references). `records`, `eval`, `agent`, `worktree`,
`gate`, and model routing stay here, and [telemetry](/quest/m0/telemetry/README.md)
plans the posts. ✅ "Leave quest public and don't make it too extensible.
Like we should just ship the allowed models per effort level; don't fuck
around with letting repos configure any special settings": Quest ships one
order of models and efforts per quest size and nobody configures it. Claude,
Codex, then Gemini write; Codex, Gemini, then Claude review; "T-shirt size
determines model/effort, while risk determines number of reviewers"
(rejected: a user ranking within shipped lists, which deletes
`quest/m1/model-config.md`; lists per reasoning effort; Claude-only
writers). Amended 2026-11-23 (maintainer, `/quest-run` on
[kixel-ai/quest#831](https://github.com/kixel-ai/quest/pull/831#issuecomment-7111249892)):
reviewers draw from cross-vendor rungs each round instead of a fixed order.
Superseded 2026-11-25 (maintainer, on the audit of 2026-11-24's sessions,
which spent 62% on review and its rework): the risk tier seats no reviewer
when low, Sol when medium, and Sol and Opus when high, each at its size's
effort; Opus writes every size above XS, S's Sonnet arm aside while the
writer A/B runs; and no rung, shadow, or vendor
quorum runs. A high head waits for both: while either cannot run, its round
fails as an outage (rejected: review with the one left). Excepted 2026-11-28
(maintainer, `/quest-plan`): half of level `M`–`L` PRs run Sol alone while the
[second-seat ablation](/quest/m0/second-seat-ablation.md) measures what the
second seat buys (parked later on 2026-11-28 while raising the review bar:
"never lower rungs").
Narrowed 2026-11-25 (maintainer, closing
[kixel-ai/quest#898](https://github.com/kixel-ai/quest/pull/898) and
[kixel-ai/quest#891](https://github.com/kixel-ai/quest/pull/891)): ✅ "keep it
simple. Claude writes, codex+claude reviews" (rejected: Codex, then Gemini, as
fallback writers; Gemini as an opt-in reviewer). Quest runs no Antigravity.
Amended 2026-11-26 (maintainer, `/quest-plan`): ✅ Routine writes stay on Claude
and routine reviews stay on Codex+Claude, while read-only `quest advise`
runs (`gemini-4-neon` via `agy` → `gpt-6.2-astra` via
`codex` → `claude-fable-5-2` via `claude`) for stuck agents, and
the routine advisor A/B ([kixel-ai/quest#934](https://github.com/kixel-ai/quest/pull/934)) runs Claude `--advisor` writer
A/B arms across `XS`–`XL` (rejected: `opencode` for Neon; T3-only advisor;
skipping routine `--advisor` arms). Ended 2026-11-29 (maintainer): dropped the
`advisor-2026-11` writer A/B and `quest agent --advisor` (unsupported by T3
`delegate_task` and Claude native subagents, and worse on cost/hand-backs/review
sessions across 169 PRs in six repos), preferring T3 `delegate_task` for
background worktree workers.
Amended 2026-11-27 (maintainer, `/quest-plan`): ✅ Replace the `0/1/2` flat
risk-tier seating with one 7-rung `(size + risk)` reviewer ladder
(`XS=1`…`XL=5`, `low=-1`, `medium=0`, `high=+1` → rungs `0`–`6`) so every
`low` PR gets Sol (dropping `passed with no local reviewer`), `sol("low")` is
retired, and rungs `5`–`6` (`L high`, `XL med`, `XL high`) add `gemini-4-neon`
via `agy` as a 3rd reviewer reusing `quest advise`'s
read-only `agy` runner (rejected: a 15-cell 2D matrix; clamping `low`/`high`
seats; keeping `low` unreviewed; 2 reviewers max without Neon). Replaced 2026-11-28 (maintainer, `/quest-run`) by review levels `XXS`–`XXL` with cross-vendor fallthrough and a 25% first-model skip, in [kixel-ai/quest#999](https://github.com/kixel-ai/quest/pull/999); posting their [levels](/quest/m0/review-third-seat.md) remains.
Amended 2026-11-28 (maintainer, `/quest-plan` raising the bar): ✅ Raise the
decision and review bar across `quest` and `kixel.quest`: delete `afk merge`
and stop `/quest-afk` from taking unilateral decisions or merges; block
consequential choices in `## Waiting` and surface all minor local choices
inline at merge pick with no numeric caps (landed);
make writers adversarial in review and replace the fixed round-3 cap with
cross-session score-progress (judged strictly by review score, never findings
count: `>= 9/10` requires zero open `high`/`medium` findings in the verdict
parser, and one lowest-effort review round on the nit fixes completes review,
leaving the PR ready for `/quest-merge`, while any seat below `9/10` with `score <= prev` or keeping a
refuted finding open stalls) and unresolved-dispute stalling
that steps up `+1` level (ceiling `XXL`, never lowering a PR's level mid-PR,
parking [second-seat ablation](/quest/m0/second-seat-ablation.md))
([stall detection and level step-up](/quest/m0/advise-stop.md), [level escalation A/B](/quest/m0/rung-escalation-ab.md));
make `quest advise` strictly manual and offer `/quest-advice` in decision/pick
prompts (landed); and consolidate all new
calibration wire shapes into one schema PR ([kixel-ai/quest#1006](https://github.com/kixel-ai/quest/pull/1006))
so Kixel Quest pins once before ingesting structured decision/agreement telemetry
([unasked decisions](/quest/m0/telemetry/unasked-decisions.md), [dispute rulings](/quest/m0/telemetry/dispute-rulings.md)).
Amended 2026-11-28 (maintainer, `/quest-run`), replacing the 7-rung ladder
above, the 2026-11-25 rule that a head fails as an outage while either of
its seats cannot run, and the 2026-11-25 and 2026-11-26 writer and advisor
orders: ✅ A PR's
review level is its size, one step down for low risk, one up for high risk,
and one up for a stall, at most `XXL`; `XXS` and `XXL` only come from those
steps. A stall after that step, or any stall at `XXL`, hands the PR back to
the maintainer with `/quest-advice` offered, until the level-escalation A/B
shows climbing further pays. Neon and Fable run at the same effort, every Codex model one step
higher, and Neon and Fable never at low. Codex leads reviews (Grok first at `XXS`), Neon
then Fable advice, and Claude writing; every ladder's fallbacks are a plain
priority order, with models from a vendor the level already seats last on the
list rather than behind a condition. Each ladder fills
its seats from the models that can run, records each skip, and fails as an
outage only when fewer can run than the level has seats, except that a
writer at its usage limit waits; 25% of PRs skip each ladder's first model, drawn once per PR
from a hash only to give the other models samples, and readouts attribute each result to the model and effort that ran, so no arm field goes on the wire. Review levels, as seats then fallbacks in order: `XXS` Grok
`grok-4.7` `medium`, then Sol `medium`, then Opus `medium` (Grok's small
yearly allowance falling through to Sol at its usage limit); `XS` Sol `high`, then Opus `medium`; `S` Sol
`xhigh`, then Opus `high`; `M` Sol `xhigh` + Opus `medium`, then Neon
`medium`; `L` Sol `xhigh` + Opus `high`, then Neon `high`; `XL` Astra `high` +
Opus `high` + Neon `medium`, then Sol `xhigh`, then Fable
`medium`; and `XXL`, the ceiling, Astra `xhigh` + Fable
`high` + Neon `high`, then Sol `xhigh`, then Opus `xhigh`
([review levels](/quest/m0/review-third-seat.md)); advice runs Neon, then
Fable, then Astra (landed in `packages/cli/src/models.ts`); and
Opus or Sonnet writes, with Sol only where Claude can't run or the skip picks
it ([kixel-ai/quest#1012](https://github.com/kixel-ai/quest/pull/1012)) (rejected: the 0–6 rung
numbering; stepping up on every stall until `XXL`; fallbacks gated on which
vendors are missing; Grok at `XS` or as an `XS` writer; waiting on usage limits
for reviews, advice, and audits; Sol-first or Claude-only writers; a
separate `ADVICE.md` config; a skip-arm wire field).

The maintainer settled the workspace layout and internal deployment on 2026-11-29.
The CLI, protocol and GitHub reader, and Worker live in `packages/cli`,
`packages/core`, and `packages/web`. The Worker imports the same core as the
CLI. Public Nix flake consumers keep their current input and outputs.

- **Daemons, not an LLM orchestrator.** ✅ "Ideally we just automate the orchestrators, like we run quest-start on each unblocked quest when there's compute available" (rejected: one `/quest-run` session per repository; a skill now and a daemon later, the 2026-11-08 plan). An agent exists only for one job, and nothing spends tokens while no work is outstanding.
- **Two loops.** ✅ Start and complete are separate: "the complete one would get blocked on decisions needed in the web UI, while the start one would keep going until there are no unblocked quests" (rejected: one orchestrator per repository doing both).
- **Its own database; GitHub is not the UI.** ✅ "We do not need Github to be the primary UI. Github only exists for free code review tools, CI, and user PRs/issues" (rejected: GitHub is the store, the 2026-11-08 decision, under which nothing could count quests by state or show a decision without an agent session reading for it). The database holds what GitHub cannot (jobs, prompts and answers, the queue, hosts, usage) and an index of what GitHub and the quest trees hold, which a reconcile can rebuild.
- **Cloudflare.** ✅ One TypeScript Worker with D1 and Durable Objects (rejected: a daemon on the NixOS host with SQLite behind a tunnel; a daemon on a rented VPS). Webhooks land on it directly and the inbox works from a phone through a home outage. The Worker merges repositories through GitHub's API and shares protocol types directly with the `quest` CLI in the monorepo.
- **Prompts replace T3, not a chat.** ✅ "I think we also replace T3. 'decisions' like quest-plan or quest-unblock or quest-complete need to work on the UI. So we might as well have a way to type them out, without a full chat interface. The UI would just be the prompts like this one, a message plus some multiple choice options (plus a box for custom)" (rejected: interactive sessions staying in T3 or a terminal; a full chat interface).
- **Merges are clicks; a person's own decisions land themselves.** ✅ "I still want to click on merge because it gives me insight into what is being done", and "any decisions I make should auto-merge. I guess whatever is running quest-plan should automatically quest-merge after making the PR" (rejected: merging PRs with no user-facing change without a click, picked and withdrawn in the same session; one batched card per repository; dependency bumps merging themselves). Kixel Quest never applies Quest's standing pick. Amended 2026-11-12 (maintainer, /quest-plan in kixel-ai/quest, [kixel-ai/quest#688](https://github.com/kixel-ai/quest/pull/688)): quest pin bumps are the exception and land without a click once their `quest check` passes.
- **Low-risk merges are earned; the factory reports on itself.** ✅ Decided 2026-11-13 (maintainer, `/quest-plan` in kixel-ai/quest, [kixel-ai/quest#711](https://github.com/kixel-ai/quest/pull/711)), amending the line above: development runs as a benchmark whose records Kixel Quest stores and distills on its stats pages with a [daily digest](/quest/m1/digest.md), and a PR whose diff is low risk lands without a tap once its class of change has earned it, the maintainer widening and narrowing the classes (rejected: every low-risk PR from day one; every merge stays a tap; a breaker that narrows a class on its own).
- **2026-11-29 operator reset (maintainer, `/quest-plan` full audit).** Reverses the 2026-11-22/23/27 public-site and hosted-forge decisions:
  - **Internal orgs only:** ✅ restrict `kixel.quest` to `kixelated`, `kixel-ai`, and `moq-dev` (extensible later) and delete anonymous browsing, per-user GitHub visibility mirroring, and `m2/public-inbox` (internal only; rejected: keeping public access). ✅ Keep `nix.kixel.quest` and `POST /mbx/credentials` isolated behind their hostname/OIDC routes in this Worker (rejected: splitting into a second Worker).
  - **Drop hosted Git forge and deduplicate GitHub API traffic:** ✅ stay on GitHub and delete the Cloudflare Artifacts forge, runner, diff viewer, `m2/origin`, `m0/upstream-artifacts`, and `m0/forge/` quests (rejected: keeping hosted forge for internal repos; keeping full hybrid forge), and protect GitHub API quota by proxying `quest` and agent `gh` API traffic through `kixel.quest` with index-first reads, ETag/304 + singleflight coalescing, GraphQL read dedup, and write invalidation ([GitHub proxy](/quest/m0/github-proxy.md); rejected: deferring proxying to `m1`; relying only on existing `/forge` reads).
  - **Short links and agent instructions:** ✅ drop org prefixes via unique collision-checked repo slugs and serve GitHub PR numbers at `https://kixel.quest/<repo>/<number>` (plus `/<repo>/q/<quest>` and `/p/<id>`) with content-negotiated Markdown/JSON, inline `## Agent Instructions`, and `/llms.txt` (rejected: `k<n>` identity; building an MCP server alongside short URLs; CLI-only). Deleted `quest/m2/mcp-skills.md`.
  - **Cut heavy auto-filers and TimeSplit:** ✅ keep raw R2 metric/JUnit ingestion plus simple summary views, delete the bottlenecks auto-filer (17 SQLite triggers) and in-worker GitHub-branch bisector, and drop the LLM `TimeSplit` 16-category classifier in favor of deterministic wait/gate/shell/tool timers (drop auto-filers; rejected: keeping bottlenecks/bisector in background; deleting all CI metrics; keeping TimeSplit).
  - **Distilled operator flow and stats:** ✅ make `/` a fast decision-first triage deck ([operator inbox flow](/quest/m0/operator-inbox-flow.md)), persist every human decision/tap in R2 alongside `POST /decisions` to measure human-vs-AI convergence and reviewer ROI ([operator decisions and convergence](/quest/m0/insight/operator-decisions-and-convergence.md)), and collect host CPU/memory/disk/shell-CPU trends ([host resource telemetry](/quest/m0/insight/host-resource-telemetry.md)).
- **Its own merge queue.** ✅ "We should probably stop using Github's merge queue feature though, moving it out of nixos and into something owned by kixel code primarily for visibility."
- **Each person's own hosts and accounts.** ✅ "The runners should be my hosts on my tailscale using my proxy. Other employees will have their own hosts, let's drop the ability to share them for now" (rejected: relaying model traffic through the control plane; a `claude setup-token` token stored in the app; API keys only; teammates sharing runners, the 2026-11-08 decision).
- **GitHub App sign-in, and the control plane forwards.** ✅ A person signs in through a GitHub App, the control plane holds and refreshes their token, and their jobs' GitHub traffic goes through a forwarder limited to the job's repository (rejected: the token in each job's environment; `gh` credentials proxied from the person's own machine, the 2026-11-08 plan, which stalls their jobs whenever that machine is off).
- **Host connectivity.** Hosts dial out to the control plane and reach their owner's model proxy over their private network.
- **Unified Nix-backed CI and shared Backblaze B2 caches.** Decided 2026-11-26 (maintainer, `/quest-plan`, see [shared Nix cache](/quest/m0/nix-cache.md) and [CI epic](/quest/m1/ci/README.md)), amended 2026-12-01 (maintainer, `/quest-plan` of the release and nightly CI redesign): ✅ opting into Kixel Quest requires Nix (`flake.nix`) and a root `quest.toml` for CI and lifecycle stages, keeping `justfile` for interactive local dev menus (rejected: task specs inside `flake.nix`, which the Worker cannot evaluate; dropping `justfile` for dev menus). ✅ `quest fmt` defaults to fast `treefmt` on `$PATH` via `quest.lib` (overridable by `tasks.fmt`). ✅ Stack three Backblaze B2 cache layers (with Cloudflare Bandwidth Alliance egress) with strict public/private isolation: `nix.kixel.quest` (aliasing `the legacy cache hostname`), shared `mbx` Rust cache, and content-addressed task/test skipping with Cargo crate closure hashing (rejected: Cloudflare R2; per-org Nix caches; Attic/Cachix). ✅ Every repository uses `main` (dev/slop playground, fast `gate` merge queue) + `stable` (renamed from `release`, thorough `release-gate` merge queue), landing through the kixel.quest merge queue with zero PR CI; a passing warm coalesced nightly on `main` refreshes one open `main -> stable` Promotion PR (manual maintainer merge, gated on zero unresolved `quest/m0/flaky/` skips), libraries run stock `release-plz` on `stable` with a bump-only fast path, and an automated low-risk `stable -> main` merge-commit PR syncs version bumps and `CHANGELOG.md` back. `quest host` runs merge queue candidates (`main` and `stable`) and private repositories' async work and deploy sandboxes; public repositories run warm coalesced nightlies, weekly suites, releases, deploys, npm OIDC, and read-only outside-contributor checks on GitHub-hosted runners.
- **Milestones.** ✅ m0 sees, decides, and merges while agents still start from T3; m1 runs the work and turns T3 off; m2 scales to more internal teammates, machines, and operating systems (rejected: everything needed to turn T3 off in m0; running first and showing later).

Kept from 2026-11-08: hosts are trusted, with no sandbox per job and one build cache per host; Claude Code and Codex run through `quest agent`; subscription logins are used as an accepted risk to the account; and spend caps live in each provider's console.

Prior art to read before designing:

- kix, the hosted service kixel-ai/quest built and deleted in [kixel-ai/quest#575](https://github.com/kixel-ai/quest/pull/575) because it never ran on a real repository. Its tree is at commit `19c6602e` there: `cloudflare/` (a Hono Worker, D1 migrations for jobs, questions, the inbox, and runners, one Durable Object) and `src/runner/`. Carry its schema shapes and its runner protocol; rebuild its auth and its publishing as the App.
- [OpenAI Symphony](https://github.com/openai/symphony/blob/main/SPEC.md): a daemon that reconciles and then dispatches one agent per work item, with stall timeouts, and the rule that a run must not stall waiting for user input.
- [Claude Code self-hosted environments](https://code.claude.com/docs/en/self-hosted-environments): runners that only dial out, and a short lease each report renews.
- [bors](https://github.com/rust-lang/bors): test the merge result on a staging branch, then fast-forward the base to it.
