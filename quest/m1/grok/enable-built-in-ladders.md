# [S] Enroll Grok 5 in built-in writer and review fallback ladders

## Goal

Add `grok` (`grok-5-beta`) to Quest's built-in `WRITERS` and `REVIEWS` fallback ladders in `packages/cli/src/review/models.ts` (without starting a built-in A/B yet) and add Grok 5 tracking to `quest/m1/model-check.md`, so hosts with `grok` configured can fail over to Grok 5 automatically and steer additional traffic via host `models.json`.

## Plan

- **Built-in ladders (`packages/cli/src/review/models.ts`)**:
  - Define `const grok = (effort: string): ReviewModel => ({ harness: "grok", model: "grok-5-beta", effort });`.
  - Append Grok 5 as a fallback behind Astra in `WRITERS` (`XS`: `grok("medium")`, `S`–`XL`: `grok("high")`), leaving Opus 5.6 first and Astra second.
  - Insert Grok 5 in `REVIEWS` behind Opus and Astra and ahead of Neon (`XS`–`L`: `grok("medium")`, `XL`: `grok("high")`, keeping `seats` unchanged: 1 on `XS`/`S`, 2 on `M`–`XL`), so hosts without `grok` pass over it cleanly and hosts with `grok` gain a faster/cheaper failover seat before Neon.
  - Leave `ADVICE` unchanged (`neon` then `opus`, never `codex`), keep `WRITER_EXPERIMENTS` empty, and leave `REVIEW_OPUS_XHIGH` undisturbed.
- **Model check & docs (`quest/m1/model-check.md`, `docs/routing.md`, `packages/cli/test/models.test.ts`)**:
  - Add `grok-5-beta` to `quest/m1/model-check.md`'s tracked vendor pins and check-first notes (bump `grok-5-beta` to `grok-5` on GA, recheck Priors' preliminary `45.50x` X Ultra multiplier, and evaluate whether host-steered PR outcomes warrant a built-in writer/reviewer A/B).
  - Update `packages/cli/test/models.test.ts` and `docs/routing.md` for the new built-in fallback entries.
  - Run `just fast` and `just gate`.

## Required

- [Grok reviewer harness](/quest/m1/grok/reviewer-harness.md)
- [Grok server pricing and multipliers](/quest/m1/grok/server-pricing-and-multipliers.md)
- [Grok token-max pin and telemetry](/quest/m1/grok/token-max-pin-and-telemetry.md)

## Related

- [Model check](/quest/m1/model-check.md) - owns the GA pin bump (`grok-5-beta` to `grok-5`) and multiplier audit
