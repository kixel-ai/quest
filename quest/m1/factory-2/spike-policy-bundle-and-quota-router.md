# [S] Spike signed dynamic policy bundle and quota shadow-price simulator

## Goal

Validate whether separating learned routing policy from the host-installed `quest` binary cuts realized `$200/mo` subscription spend and 429 outages without degrading escaped-bug rates, through a zero-LLM 30-day ClickHouse simulator and a read-only signed `/policy/bundle` schema prototype (`docs/spikes/policy-bundle-and-quota-router.md`):

1. **Signed bundle schema & trust boundary prototype:** define a versioned `PolicyBundle` schema in `packages/protocol` (or spike prototype) strictly restricted to **routing ladders, effort rungs, live quota shadow prices, NNLS-fitted subscription multipliers, and experiment arm shares** — explicitly unable to weaken security passes, protected paths, `CODEOWNERS`, or `Ask first` gates. Prototype Ed25519 signature verification against a CLI-pinned public key with instant offline fallback to baked defaults (preserving zero-server OSS usage and zero per-repo human configuration).
2. **Offline 30-day quota shadow-price simulator:** replay 30 days of `v_subscription_quota`, `v_sessions`, `v_pr_cost`, `v_escaped_bugs`, and [subscription-weights.ts](/packages/server/scripts/subscription-weights.ts) NNLS fits in ClickHouse (scheduled once 30 full days of quota samples exist after 2026-12-13) to compare static ladders ([models.ts](/packages/cli/src/review/models.ts)) against continuous Lagrange shadow-price routing ($\lambda_p(t)$ derived from pool `used_percent` vs time-to-`resets_at`) over deterministic context features `(repo, language/path_class, quest_role, 30d_file_escape_prior)`.
3. **Constrained optimization bar:** enforce a hard safety floor of **zero modeled rise in high-severity escapes** and **`<=0.5 pp` overall 7-day escape delta** while minimizing realized subscription-$ and 429 outage hours.
4. **Read-only deliverable:** publish `docs/spikes/policy-bundle-and-quota-router.md` with replay tables, NNLS stability diagnostics across pools, and a go/no-go recommendation. Keep live CLI routing untouched and do not amend [2026-12-01-clickhouse-visibility.md](/docs/decisions/2026-12-01-clickhouse-visibility.md) or [2026-11-22-fixed-model-ladder.md](/docs/decisions/2026-11-22-fixed-model-ladder.md) until kill criteria pass and the maintainer picks rollout.

**Kill criteria:** abort the dynamic policy plane if simulated realized subscription-$ savings are `<15%` AND 429 outage-hour reduction is `<30%`, OR if NNLS pool fits remain flagged `thin`/`collinear` on `>40%` of primary models over 28 days.

Non-goals: mutating live `quest models` / `quest next` routing, adding per-repo user-editable model config, weakening any security or `Ask first` gate, or replacing baked CLI defaults for offline/OSS users.

## Plan

Decided 2026-12-26 (maintainer, `/quest-plan` of Software Factory 2.0 spikes):

- ✅ Run an offline 30-day ClickHouse simulator plus read-only `/policy/bundle` schema prototype first, with zero live routing mutation and no `2026-12-01` / `2026-11-22` amendment until kill criteria pass (rejected: amending `2026-12-01` immediately for a live opt-in rollout; dropping the dynamic policy plane outright).
- ✅ Restrict bundle scope strictly to routing, efforts, quota shadow prices, and experiment shares (never security passes, protected paths, or `Ask first`), authenticated by Ed25519 signature verification against a CLI-pinned public key with offline fallback to baked defaults (rejected: relying on `QUEST_INGEST_TOKEN` transport auth alone; allowing bundles to alter review seat minimums or `Ask first` thresholds).
- ✅ Optimize under a hard safety floor — zero modeled rise in high-severity escapes and `<=0.5 pp` overall 7-day escape delta — while minimizing realized subscription-$ and 429 outage hours (rejected: unconstrained scalar loss trading off escapes against spend; pure quota-smoothing with fixed quality tiers).

Implementation guidance:

1. **Data extraction & NNLS stability audit (`quest query`):**
   - Run [subscription-weights.ts](/packages/server/scripts/subscription-weights.ts) over rolling 14-day and 28-day windows and record which primary models (`claude-opus-5-6`, `gpt-6.3-astra`, `gemini-4-neon`) produce clean vs `sparse`/`collinear`/`pinned` weights compared against the hardcoded map in [spend.sql](/packages/server/migrations/views/spend.sql).
   - Pull 30 days of `v_subscription_quota`, `ui_writer_pulls`, `ui_reviewer_pulls`, `v_escaped_bugs`, and `passed` fallback/429 events from `sessions.raw` (pure ClickHouse queries, zero LLM spend).
2. **Shadow-price routing simulator:**
   - Implement a deterministic offline replay script (with unit tests on synthetic quota/escape traces) that steps through the 30-day session timeline, computes per-pool shadow prices $\lambda_p(t)$ from remaining weekly/5-hour quota vs time-to-reset, and evaluates contextual routing candidates against the hard escape safety floor.
   - Report sensitivity to bundle TTL (e.g., 5 min vs 15 min) and offline-fallback staleness.
3. **Signed bundle schema & verification test:**
   - Prototype the signed `PolicyBundle` envelope (version, `policy_rev`, `issued_at`, `expires_at`, Ed25519 signature, strict schema refusing unknown/security-gate fields) with deterministic tests covering valid verification, expired bundle fallback to baked defaults, tampered payload rejection, and unknown-field rejection.
4. **Deliverable:**
   - Commit `docs/spikes/policy-bundle-and-quota-router.md` plus clean, tested replay/schema code (removing throwaway scratch code if no-go).

## Scheduled

- 2027-01-12 - wait for 30 full days of `v_subscription_quota` samples since quota sampling shipped on 2026-12-13 (and a full 28-day NNLS window)

## Related

- [Software Factory 2.0 spikes](/quest/m1/factory-2/README.md) - parent epic
- [Spike orthogonal mSPRT sequential experiment backtest](/quest/m1/factory-2/spike-sequential-experiments.md) - supplies dynamic experiment arm shares for the policy bundle if both pass
- [Model check](/quest/m1/model-check.md) - current manual milestone audit of static ladders and multipliers
