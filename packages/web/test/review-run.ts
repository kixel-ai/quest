import { recordedRisk } from "@kixel-ai/quest-core/core";
import type { FakeGitHub } from "./fake-github";

/**
 * The run a writer's `quest review` posts for pull request `number` of repository `repoId`: the risk its body's `## Review`
 * record names, on the head that record names, `passed` unless `outcome` says otherwise. The body is fixture text only;
 * nothing reads its record to count the review.
 */
export function reviewRun(github: FakeGitHub, repoId: number, number: number, outcome = "passed") {
	const repo = github.repos.get(repoId);
	const pull = repo?.pulls.get(number);
	if (!repo || !pull) throw new Error(`no fake pull request ${number}`);
	const recorded = recordedRisk(pull.body ?? "");
	if (recorded === null || "malformed" in recorded) throw new Error(`#${number}'s body names no risk to post`);
	const head = recorded.head.length === 40 ? recorded.head : pull.sha;
	const base = github.mergeBaseOf(repoId, number, head);
	if (base === null) throw new Error(`${head} shares no history with #${number}'s base`);
	return {
		repository: `${repo.owner}/${repo.name}`.toLowerCase(),
		number,
		head,
		base: { ref: pull.base ?? repo.defaultBranch, sha: base },
		risk: {
			tier: recorded.tier,
			reason: recorded.reason,
			classified: recorded.classified,
			class: recorded.class,
			classifier: null,
			riskFile: recorded.riskFile,
		},
		outcome,
		rounds: [
			{
				harness: "codex",
				model: "gpt-6.1-sol",
				effort: "high",
				seat: "pick",
				session: `s-${head.slice(0, 7)}`,
				round: 1,
				score: 9,
				rationale: "Lands.",
				findings: outcome === "findings open" ? [{ path: "a", start: 1, end: 1, severity: "low", title: "Nit" }] : [],
			},
		],
	};
}
