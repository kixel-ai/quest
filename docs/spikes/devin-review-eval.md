# Devin models as `quest review` reviewers

Can the models Devin serves through the CLIProxyAPI gateway review Quest PRs as well as the current Codex seat, either as a cheaper third-party reviewer or as overflow capacity for `gpt-6.2-sol`?
Measured 2026-12-09 by replaying historical Round 1 heads at `d442c19`.

**Result:** Devin's `gpt-6-2-sol` mirror reviews like direct `gpt-6.2-sol` (7/9 vs 8/9 major defects, no invalid findings), so it is usable overflow capacity. None of `swe-2`, `kimi-k3-1-pro`, `glm-5-3`, `deepseek-v4-pro`, or `grok-4-7` is worth a review seat: each caught at most 1 of 9 major defects. A writer eval on XS quests was skipped for them.

## Setup

- **Code under test:** `review()` from `packages/cli/src/review.ts` at `d442c19`, called directly with `harness: "codex"`, the model under test, `fresh: true`, and `own: true`, and with no posting, records, or session queue, so nothing reached GitHub or Kixel Quest. Codex CLI 0.175.0 routed every model through the gateway's Responses API.
- **Replay:** each run checked out a historical PR's Round 1 `head` detached in a throwaway shared clone, with `origin/main` set to that round's `mergeBase`.
- **Corpus (13 PRs):** 10 XS/S/M PRs whose Round 1 raised 27 findings between the `gpt-6.2-sol` and `claude-opus-5-5` seats, plus 3 that both seats passed clean:
  - XS: [#1572](https://github.com/kixel-ai/quest/pull/1572), [#1577](https://github.com/kixel-ai/quest/pull/1577) (clean), [#1580](https://github.com/kixel-ai/quest/pull/1580), [#1582](https://github.com/kixel-ai/quest/pull/1582), [#1597](https://github.com/kixel-ai/quest/pull/1597) (clean), [#1613](https://github.com/kixel-ai/quest/pull/1613)
  - S: [#1559](https://github.com/kixel-ai/quest/pull/1559), [#1565](https://github.com/kixel-ai/quest/pull/1565), [#1578](https://github.com/kixel-ai/quest/pull/1578)
  - M: [#1574](https://github.com/kixel-ai/quest/pull/1574), [#1594](https://github.com/kixel-ai/quest/pull/1594), [#1617](https://github.com/kixel-ai/quest/pull/1617), [#1651](https://github.com/kixel-ai/quest/pull/1651) (clean)
- **Models (7 arms, 91 runs):** `gpt-6.2-sol` direct (baseline), `devin/gpt-6-2-sol` (mirror check), and the Devin-only `devin/swe-2`, `devin/kimi-k3-1-pro`, `devin/glm-5-3`, `devin/deepseek-v4-pro`, `devin/grok-4-7`, each at the Codex seat's effort for the PR's size (XS medium, S high, M xhigh), eight runs at a time.
- **Grading:** four Opus judges, blind to which model wrote what, graded each historical and replayed finding against the code at `head` as `major` (blocks merge), `minor`, or `invalid`, merging duplicates into one issue slug. Recall counts distinct major issues out of the union every source found.
- **Eval-only patch:** the Devin backend ignores Codex's `--output-schema`, so its models never saw the reply schema, fenced their JSON, and named fields freely; `quest review` rejected every reply. All arms ran with a patch that appends the schema to the prompt and accepts fenced JSON.

## Results

| Model | Major found (of 9) | Major | Minor | Invalid | Failed runs | Median / p90 / max s (successful runs) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Historical Round 1 (Sol + Opus) | **8** | 11 | 16 | 0 | - | - |
| `gpt-6.2-sol` | **8** | 8 | 13 | 0 | 0 | 100 / 280 / 311 |
| `devin/gpt-6-2-sol` | **7** | 7 | 16 | 0 | 0 | 97 / 246 / 257 |
| `devin/deepseek-v4-pro` | 1 | 1 | 3 | 0 | 2 | 1274 / 2866 / 3075 |
| `devin/grok-4-7` | 1 | 1 | 4 | 9 | 0 | 178 / 807 / 985 |
| `devin/swe-2` | 1 | 1 | 0 | 0 | 0 | 273 / 595 / 701 |
| `devin/kimi-k3-1-pro` | 0 | 0 | 4 | 1 | 0 | 38 / 56 / 70 |
| `devin/glm-5-3` | 0 | 0 | 0 | 0 | 0 | 55 / 1023 / 1226 |

Who caught each major defect:

| PR | Defect | Caught by |
| --- | --- | --- |
| #1574 | shell fallback for binary files aborts the merge | Sol, Devin Sol |
| #1578 | OIDC retry concatenates response bodies and leaks the key | historical, Sol, Devin Sol |
| #1578 | README Nix example bypasses the mbx shim | historical, Sol, Devin Sol |
| #1578 | Windows `jq` CRLF breaks OIDC | historical |
| #1594 | agy schema file outside the sandbox | historical, Sol, Devin Sol, SWE-2 |
| #1594 | agy state readable via case swap | historical, Sol |
| #1613 | keep-close gate skips iterate dispatch | historical, Sol, Devin Sol, DeepSeek |
| #1617 | relink requeues without verifying the failure resolved | historical, Sol, Devin Sol, Grok |
| #1617 | relink signature ignores the base | historical, Sol, Devin Sol |

- **The mirror matches.** Devin's Sol found the same defects as direct Sol but one, at the same latency and tool use (6-37 tool calls per review), with no invalid findings. With 9 defects, the one-defect gap is noise.
- **The Devin-only models miss real defects while approving.** SWE-2 passed #1578 at score 10 with three major defects open. Grok reported the most, but 9 of its 14 findings were invalid. Kimi finished every review within 70 s and found no major defect.
- **Some loop in Codex.** DeepSeek took a median 21 minutes and failed twice: a gateway usage limit after an hour on #1565, and a crash after 70 minutes and 1,821 tool calls on the clean #1577. GLM made 320-670 tool calls on some S and M PRs, yet on others finished in 7 s with 2 tool calls and once rationalized "No findings were reported in the completed review record", reporting nothing on all 13 PRs. Part of their result may be the Codex harness rather than the model, but SWE-2, DeepSeek, and Grok did investigate and still missed the defects.
- **Clean PRs:** no model raised a major finding on #1577, #1597, or #1651.

## Limitations

- Every arm ran through Codex; Devin's Claude and Gemini mirrors through Claude Code or agy were not tested, as a capacity rather than quality question.
- Devin usage was not priced: the gateway reports tokens, but Devin's plan does not bill per token.
- The historical row is graded on the same footing but ran older review prompts; the direct `gpt-6.2-sol` arm is the like-for-like baseline.

## Using a Devin model in `quest review`

Running any Devin model, the Sol mirror included, needs the reply schema in the prompt and tolerance for fenced JSON, since the gateway does not enforce `--output-schema`. That loosens the reply parser's fail-loud contract, so it waits on a maintainer decision rather than landing with this report.

## Reproduce

The scripts, jobs, eval patch, per-run results, blind grading packets, verdicts, and model key are in [`docs/spikes/devin-review-eval/` at 0e94d28](https://github.com/kixel-ai/quest/tree/0e94d28180bb547cac9306c9ad930ecbbfb50b0d/docs/spikes/devin-review-eval), which this report's PR keeps reachable. Apply `eval.diff`, set `QUEST_SOURCE` to a clone holding the historical commits, run `all.sh` to replay into `.tmp/devin-eval/out` (then grade it afresh). `python3 score.py` recomputes the verdict and recall columns from the archived `grade/` verdicts; latency and tool calls come from `runs.tsv`, which includes the failed runs.
