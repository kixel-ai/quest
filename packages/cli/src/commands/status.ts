// `quest status`: pull requests' current state on GitHub.

import { InputError } from "@kixel-ai/quest-core/errors";
import type { Status } from "@kixel-ai/quest-core/forge";
import { type Cli, DOCS, JsonOption, PR_ARGUMENT } from "./cli";

/** Register `quest status`. */
export function registerStatus(cli: Cli): void {
	const { forge, outcome, print, printJson, program, warn } = cli;
	program
		.command("status")
		.summary("Print pull requests' current state on GitHub")
		.description(
			"Print a pull request's head, checks, merge state, reviews, unresolved threads, holds, and what " +
				"keeps it from landing, in one call. It reports facts and does not decide whether the PR is ready. " +
				"Pass several PRs at once: they share reads and cost less quota than a call each.\n\n" +
				"Prints a record per line, its type first and any free text last, with - for a missing value; each " +
				"PR starts at its url line, and an open one ends with how long and why it is idle. --json prints one object per PR, one per line. " +
				"After the PRs, plain output may add fleet-runaway-sessions, how many recent sessions of any agent reached " +
				"the shared 7-day p98 cost and, unless coordinating, their role's 28-day one, and this-session-runaway rotate, which asks this one to hand off to a fresh session.\n\n" +
				"Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token. Exits 0 for any PR state, 2 for invalid arguments, " +
				"and 1 for other failures.\n\n" +
				`${DOCS}/pull-requests.md#read-a-pull-requests-state`,
		)
		.argument("<pr...>", PR_ARGUMENT)
		.addOption(
			new JsonOption(
				async () => (await import("@kixel-ai/quest-core/forge")).status,
				"Print a deterministic JSON object per PR",
			),
		)
		.action(async (values: string[], options: { json?: boolean }) => {
			const { status: statusShown } = await import("@kixel-ai/quest-core/forge");
			const { pullRequestStatuses } = await import("@kixel-ai/quest-github/status");
			const { currentSession } = await import("../pr/loop");
			const { runawayRotationLine, runawayStatusLine, statusLines } = await import("../pr/status");
			const { runawaySessionSignal } = await import("../telemetry/health");
			const { pulls, readDeps } = await forge();
			const current = currentSession();
			const readStatuses = async () => {
				const prs = await pulls(values);
				const groups = new Map<
					string,
					{ repo: { owner: string; repo: string }; entries: { index: number; pr: (typeof prs)[number] }[] }
				>();
				for (const [index, pr] of prs.entries()) {
					const key = `${pr.owner}/${pr.repo}`.toLowerCase();
					const group = groups.get(key) ?? { repo: { owner: pr.owner, repo: pr.repo }, entries: [] };
					group.entries.push({ index, pr });
					groups.set(key, group);
				}
				const ordered = new Array<Status>(prs.length);
				await Promise.all(
					[...groups.values()].map(async ({ repo, entries }) => {
						const results = await pullRequestStatuses(
							entries.map((entry) => entry.pr),
							await readDeps(repo),
						);
						for (const [offset, entry] of entries.entries()) ordered[entry.index] = results[offset]!;
					}),
				);
				return ordered;
			};
			outcome.pending = Promise.all([
				readStatuses(),
				!options.json ? runawaySessionSignal(process.env) : Promise.resolve(null),
			]).then(
				([found, runaway]) => {
					for (const status of found) {
						if (options.json) printJson(statusShown, status);
						else for (const line of statusLines(status)) print(line);
					}
					if (!options.json && runaway !== null && runaway.count > 0) {
						print(runawayStatusLine(runaway.count));
						if (
							current !== null &&
							runaway.sessions.some((item) => item.harness === current.harness && item.session === current.session)
						)
							print(runawayRotationLine());
					}
					return 0;
				},
				(error: unknown) => {
					warn(error instanceof Error ? error.message : String(error));
					return error instanceof InputError ? 2 : 1;
				},
			);
		});
}
