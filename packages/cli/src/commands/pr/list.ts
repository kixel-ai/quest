// `quest pr list`: the upstream's open PRs and the paths each changes.

import { InputError } from "@kixel-ai/quest-core/errors";
import { s } from "@kixel-ai/quest-protocol/schema";
import type { Command } from "commander";
import { type Cli, JsonOption, READ_EXITS } from "../cli";

/** What `quest pr list --json` prints: each open PR and the paths it changes. */
const listOutput = async () => s.array((await import("@kixel-ai/quest-core/forge")).pullFiles);

/** Register `quest pr list` on `parent`. */
export function registerList(cli: Cli, parent: Command): void {
	const { forge, print, printJson, root, settle } = cli;
	parent
		.command("list")
		.summary("List the upstream's open PRs with every path each changes")
		.description(
			"List the upstream's open PRs with every path each changes, one `file <url> <path>` line per path, " +
				"so a grep for a path names the PRs changing it. --json adds each PR's draft, merge, hold, and " +
				`review state, and since when and why it is idle. Fails rather than list incompletely.\n\n${READ_EXITS}`,
		)
		.addOption(new JsonOption(listOutput, "Print a deterministic JSON array"))
		.action(async (options: { json?: boolean }) => {
			const { METADATA_TTL } = await import("@kixel-ai/quest-github/client");
			const { openPullFiles } = await import("@kixel-ai/quest-github/files");
			const { upstream } = await import("../../pr/claims");
			const { requireRemote } = await import("../../pr/github");
			const { pullFileLines } = await import("../../pr/status");
			const { claimDependencies } = await forge();
			const output = await listOutput();
			settle(
				(async () => {
					const deps = claimDependencies();
					const up = await upstream(root(), requireRemote(root(), "origin"), deps, METADATA_TTL);
					if (up.github === null) throw new InputError("origin does not name a github.com repository");
					// Verifies a search, so it reads GitHub itself, directly.
					return openPullFiles(await deps.reader(up.github.repository), up.github.repository);
				})(),
				(found) => {
					if (options.json) printJson(output, found);
					else for (const line of pullFileLines(found)) print(line);
				},
			);
		});
}
