# [S] Add append-only decision settlement for unpicked choices on plan and import PRs

## Goal

Add an explicit, append-only decision-settlement transition in `quest pr decide`, `@kixel-ai/quest-core/pr-body`, and `@kixel-ai/quest-core/pr-policy` so authorized `Orchestrator:` (on `[repo] decisions = "orchestrator"` bases) and `Maintainer:` entries clear the specific `Agent:`, `AFK:`, or unexempt `Orchestrator:` `## Decisions` entries they supersede on `quest-plan/*` and `quest-import/*` PRs without mutating decision history or weakening `AFK (unsure)` human-only gates.

Non-goals: removing `--settle-afk` before deployed `packages/land` and `packages/server` roll out the updated `afkUnsure()` reader, editing `packages/cli/assets/skills/run.md` in the same PR (expand-contract for fleet-skewed CLI flags), or relaxing `settledQuest()` path-naming requirements.

## Plan

Decided 2026-12-31 (orchestrator, `/quest-import` triage of [kixel-ai/quest#3040](https://github.com/kixel-ai/quest/issues/3040)): ✅ introduce content-addressed citation IDs and explicit append-only `[settles <id>]` transitions in `pr-body.ts`, `pr-policy.ts`, and `quest pr decide --settle`, keeping `--settle-afk` intact during rollout and updating `run.md` in a follow-up issue (rejected: in-place relabeling via `--settle --index <n>`, which mutates audit history and uses fragile array indices under concurrent edits; rejecting `- Agent:` at PR creation/edit time, which blocks legitimate draft recording before review; and dropping `- Agent:` from `hasUnpickedDecision`, which silently weakens plan-PR oversight).

- **Append-only stable citation IDs and settlement parsing (`packages/core/src/pr-body.ts:258-300,415-435,596-600,760-776,925-955`):**
  - Assign every `DecisionItem` returned by `decisions(body)` (and `decisionCitations(body)`) a deterministic short `id`: an 8-lowercase-hex SHA-256 prefix (`createHash("sha256")`, matching `packages/core/src/experiments.ts`) over `${by ?? ""}\0${normalizedText}` where `normalizedText = text.trim().replace(/\s+/g, " ")`. Disambiguate identical `(by, normalizedText)` duplicates (and any hash collision) deterministically in document order with `-2`, `-3`, ... suffixes so reordering unrelated entries preserves IDs while identical duplicate entries never share one ID.
  - Parse explicit settlement citations `[settles <id>]` (case-insensitive `settles`, optional colon, supporting repeated or comma-separated `<id>` tokens matching `[0-9a-f]{8}(?:-[1-9]\d*)?` in visible non-struck-through text while ignoring code fences, blockquotes, and HTML comments via the existing mdast AST parser) on `Orchestrator:` and `Maintainer:` items, exposing `settles: ReadonlySet<string>` alongside `id`.
  - Keep `## Decisions` strictly append-only so full provenance and `validatePrBodyWrite` immutability (`pr-body.ts:596-600`) remain unchanged.
  - Update `afkUnsure(body)` (`pr-body.ts:299`) to exclude `afk-unsure` items explicitly settled by a `Maintainer:` `[settles <id>]` entry (never `Orchestrator:` or malformed/unknown authors), keeping `packages/land/src/land.ts:13,90` and `packages/server/src/shared/webhook.ts:3,80,121` consistent once deployed.
- **Per-entry settlement in `hasUnpickedDecision()` (`packages/core/src/pr-policy.ts:330-339,695-700,886-887`):**
  - Keep the existing blocking set (`agent`, `afk`, `afk-unsure`, and unexempt `orchestrator` on maintainer-decides bases—do not newly block `by === null` or `advisor`, which do not block today and would cause an unresolvable `decide: unsettled_choices` loop on orchestrator bases since `triage` routes `unsettled_choices` to `decide` at `pr-policy.ts:886-887`).
  - Clear an unpicked entry only when an authorized settling entry explicitly cites its exact `id` (never self-settling and never transitively):
    - `agent`, `afk`: settled by `maintainer` always, or by `orchestrator` when `orchestrator === true` (`[repo] decisions = "orchestrator"`).
    - unexempt `orchestrator` (on maintainer-decides bases where the entry does not cite a flagged `## Review` location under `reviewOrch`): settled **only** by `maintainer`.
    - `afk-unsure`: **never** settled by `orchestrator`—remains strictly `maintainer`-only (with `QUEST_USER_ASKED=1`).
  - Fail closed on malformed/unknown settling authors (`by === null`, e.g., `- Maintainers: [settles <id>]`, `- Orchestrators: [settles <id>]`, or struck-through entries never settle anything), unmatched, malformed, or ambiguous IDs (settle nothing), duplicate identical unpicked entries (each `-2`/`-3` copy requires its own settlement), and unrelated later `Agent:` / `AFK:` additions.
  - Leave `settledQuest()` (`packages/cli/src/pr/routine.ts:127-146`) intact so each sized quest path still requires a `Maintainer:`, `Triage:`, or (on orchestrator bases) `Orchestrator:` entry naming it.
- **CLI and hook gate (`packages/cli/src/commands/pr/decide.ts:13-89`, `packages/cli/src/pr/writes.ts:154-184`, `packages/cli/src/quest/rules.ts:641-653`):**
  - Add `quest pr decide <pr> --settle [id] --by orchestrator|maintainer [--text <reason>] [--comment]` (defaulting `--by` to `maintainer` when `--settle` is set; rejecting other `--by` values and rejecting combinations with `--settle-afk` or `--index` as exit 2 `UsageError`).
  - Without `<id>`, exit 3 without writing and list unsettled entries with their stable IDs, original author labels, and text (matching `--settle-afk` listing semantics).
  - With `<id>`, apply a new `PrBodyOp` (`{ op: "settleDecision", id, by, text }`) via `GitHubWrites.patch` → `patchBody` (`packages/cli/src/pr/body.ts:90-148`) for concurrent-edit safety, and include `settleDecision` text in `#closingGuard` (`packages/cli/src/pr/writes.ts:169-184`):
    - Refuse unauthorized `--by` (such as `--by orchestrator` targeting `afk-unsure` or `orchestrator`) and unmatched/ambiguous IDs with exit 3 (`Refusal`).
    - Act idempotently (no write, exit 0, printing the existing settling line) when `<id>` is already settled by an authorized decider (`maintainer` always; `orchestrator` or `maintainer` for `--by orchestrator`).
    - Otherwise append `- <Decider>: [settles <id>] <reason>`, defaulting `<reason>` to `confirmed` when `--text` is omitted (avoiding copying raw target text that could inject closing keywords or `path:line` review citations).
  - Keep `--settle-afk --index <n>` working unchanged for `AFK (unsure):` so deployed `packages/land`, `packages/server`, and `/quest-back` experience zero version skew (expand-contract per `AGENTS.md`).
  - Update `questLandPick()` in `packages/cli/src/quest/rules.ts:641-653` so `--settle` with an ID and `--by maintainer` (or defaulting to `maintainer`) requires `QUEST_USER_ASKED=1` (failing closed when a non-flag token follows `--settle`), while `--settle` listing without an ID and `--settle <id> --by orchestrator` do not.
- **Docs, fleet skill skew, and maintainer approval:**
  - Update `docs/pull-requests/pr.md:84-90` and `docs/pull-requests/own.md:154-160` to document `--settle [id]` and append-only settlement semantics.
  - Do **not** edit `packages/cli/assets/skills/run.md` in the implementing PR (fleet-skewed CLI flags in skills follow expand-contract per `AGENTS.md`, and PR `#3000` also edits `run.md`); file a follow-up GitHub issue in the PR's `## Follow-ups` to switch `run.md` to `--settle` once the CLI flag rolls out.
  - Editing `packages/core/src/pr-policy.ts` and `packages/cli/src/quest/rules.ts` matches `INSTRUCTIONS` in `packages/core/src/paths.ts:132-145`, triggering `agent_rules`; the implementing PR will require a maintainer `--pick`.
- **Proof & verification:**
  - Add unit and `fast-check` property tests across `packages/core/test/pr-body.test.ts`, `packages/core/test/pr-policy.test.ts`, `packages/core/test/pr-policy-model.test.ts`, `packages/cli/test/forge-writes.test.ts`, `packages/cli/test/rules.test.ts`, and `packages/cli/test/next-decide.test.ts` covering:
    - `Agent:` then `Orchestrator:` settlement on orchestrator vs maintainer bases (plus non-transitivity when an unauthorized `Orchestrator:` entry is later settled by `Maintainer:`);
    - multiple independent choices (settling one keeps the rest blocked), `AFK:` on plan/import PRs, and unrelated later `Agent:`/`AFK:` additions re-blocking;
    - `AFK (unsure):` rejected for `--by orchestrator`, accepted for `QUEST_USER_ASKED=1 --by maintainer`, and `--settle-afk` backward compatibility;
    - already-settled idempotency, duplicate settlement citations, duplicate identical unpicked entries (`<hex>` vs `<hex>-2`), body reordering, concurrent `patchBody` edits, malformed/unknown settling authors (`by === null` never settles an unpicked entry, while unlabeled bullets do not block orchestrator bases), and plan vs non-plan branches;
    - `pr-policy-model.test.ts` invariant: whenever `triage` returns `action: "decide"` with `unsettled_choices`, every unpicked entry is settleable by `--by orchestrator`;
    - `questLandPick()` hook rules for `--settle` listing, `--settle <id> --by orchestrator`, and `--settle <id>` defaulting/set to `maintainer`.
  - Run `just gate`.

## Closes

- [kixel-ai/quest#3040](https://github.com/kixel-ai/quest/issues/3040) - add append-only decision settlement for unpicked choices on plan and import PRs

## Related

- [Close PR policy, landing recovery, and body governance gate bypasses](/quest/m0/close-pr-policy-and-land-recovery-gates.md) - also updates `pr-policy.ts` and `pr-body.ts` governance checks
- [Fix PR workflow, fleet placement, body rollback, takeover, and next/checks bugs](/quest/m0/fix-pr-flow-fleet-and-takeover-bugs.md) - fixes `patchBody` conflict rollback in `packages/cli/src/pr/body.ts`
