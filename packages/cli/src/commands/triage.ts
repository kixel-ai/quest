// `quest triage`: fetch GitHub issues once, then ask a native-confined reviewer for structured recommendations.

import type { Repository } from "@kixel-ai/quest-core/forge";
import type { IssueSnapshot } from "@kixel-ai/quest-github/triage";
import { type Cli, DOCS, JsonOption, READ_EXITS, UsageError } from "./cli";

const sameRepository = (a: Repository, b: Repository) =>
	a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase();

/** Register `quest triage`. */
export function registerTriage(cli: Cli): void {
	const { forge, print, printJson, program, root } = cli;
	program
		.command("triage")
		.summary("Confined triage of external GitHub issues")
		.description(
			"Read one or more GitHub issues in a single batched forge read, then ask a native-sandboxed reviewer for " +
				"Plan, Fix, or Close recommendations. Issue bodies and comments are escaped untrusted data. The reviewer " +
				"has no network, credentials, or write access, and an external or unconfirmed author fails closed when no " +
				"native sandbox can confine a reviewer. Author access is verified before the model runs.\n\n" +
				`${READ_EXITS} Reviewer refusal, including unavailable native confinement, exits 3.\n\n${DOCS}/triage.md`,
		)
		.argument("<issue-url...>", "GitHub issue URLs")
		.addOption(
			new JsonOption(async () => (await import("../review/triage")).triageOutput, "Print structured triage results"),
		)
		.action(async (values: string[], options: { json?: boolean }) => {
			const { GitHubReader } = await import("@kixel-ai/quest-github/client");
			const { readIssueSnapshots } = await import("@kixel-ai/quest-github/triage");
			const { originRepository, requireRemote } = await import("../pr/github");
			const { upstream } = await import("../pr/claims");
			const { METADATA_TTL } = await import("@kixel-ai/quest-github/client");
			const { parseIssueUrl, runTriage, triageOutput } = await import("../review/triage");
			const { interruptible } = await import("./review-run");
			if (values.length === 0) throw new UsageError("give at least one GitHub issue URL");
			const refs = values.map(parseIssueUrl);
			const unique = new Set(refs.map((ref) => `${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}#${ref.number}`));
			if (unique.size !== refs.length) throw new UsageError("give each issue URL once");
			interruptible(cli, async (signal) => {
				const { readDeps, claimDependencies } = await forge();
				const origin = originRepository(root());
				const resolved =
					origin === null
						? null
						: await upstream(root(), requireRemote(root(), "origin"), claimDependencies(), METADATA_TTL);
				const issueRepository = resolved?.github?.repository ?? origin;
				if (issueRepository !== null && refs.some((ref) => !sameRepository(ref, issueRepository)))
					throw new UsageError(
						`all issues must belong to ${issueRepository.owner}/${issueRepository.repo}, the checkout's upstream`,
					);
				const groups = new Map<string, { repository: Repository; numbers: number[] }>();
				for (const ref of refs) {
					const key = `${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}`;
					const group = groups.get(key) ?? { repository: { owner: ref.owner, repo: ref.repo }, numbers: [] };
					group.numbers.push(ref.number);
					groups.set(key, group);
				}
				const snapshots: IssueSnapshot[] = [];
				for (const { repository, numbers } of groups.values()) {
					const github = new GitHubReader(await readDeps(repository, "fail", signal));
					const batch = await readIssueSnapshots(github, repository, numbers);
					snapshots.push(...batch);
				}
				const results = await runTriage(root(), snapshots, process.env, cli.out.transport, signal);
				if (options.json) printJson(triageOutput, { results });
				else {
					const clean = (value: string) => value.replace(/[\p{Cc}\s]+/gu, " ").trim();
					for (const result of results) {
						const evidence = result.evidence
							.map(({ file, line }) => clean(line === null ? file : `${file}:${line}`))
							.join(", ");
						print(
							`${result.action}\t${result.url}\tauthor ${result.authorAccess}\t${clean(result.rationale)}\tevidence ${evidence || "none"}${result.contentTruncated ? "\tcomments truncated" : ""}`,
						);
					}
				}
				return 0;
			});
		});
}
