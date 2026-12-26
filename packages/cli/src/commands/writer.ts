// `quest writer`: the writer A/B entry an iterate runs.

import type { PullRequest } from "@kixel-ai/quest-core/forge";
import { SIZES, type Size } from "@kixel-ai/quest-protocol/constants";
import { Argument } from "commander";
import { INGEST_TOKEN, INGEST_URL } from "../telemetry/variables";
import { type Cli, DOCS, JsonOption, PR_ARGUMENT } from "./cli";

/** Register `quest writer`. */
export function registerWriter(cli: Cli): void {
	const { forge, print, printJson, program, settle } = cli;
	program
		.command("writer")
		.summary("Print the writer A/B arm entry an iterate of an armed PR runs, as Kixel Quest records it")
		.description(
			"Print the entry an iterate of <pr> runs when the PR's writer ran a writer A/B cohort that still " +
				"runs, as Kixel Quest records it. Fails when none did; run the first entry of quest models <size> " +
				"that can run then.\n\n" +
				`Reads the server ${INGEST_URL} names with the token in ${INGEST_TOKEN}, or both from ` +
				"$XDG_CONFIG_HOME/quest/ingest.json when neither is set. Prints harness, model, effort, arm, and cohort, tab-separated. Uses GH_TOKEN, GITHUB_TOKEN, " +
				"or gh auth token.\n\n" +
				`${DOCS}/routing.md`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.addArgument(new Argument("<size>", "The iterate's size").choices(SIZES))
		.addOption(new JsonOption(async () => (await import("../pr/writers")).iterateOutput, "Print one JSON object"))
		.action(async (value: string, _size: Size, options: { json?: boolean }) => {
			const { GitHub } = await import("@kixel-ai/quest-github/client");
			const { currentRepository } = await import("../pr/claims");
			const { iterateEntry, iterateOutput, readPullWriters } = await import("../pr/writers");
			const { claimDependencies, pulls } = await forge();
			const work = (async () => {
				const [pull] = (await pulls([value])) as [PullRequest];
				const { id } = await currentRepository(new GitHub(claimDependencies().github()), pull);
				const writers = await readPullWriters({ repositoryId: id, number: pull.number }, { env: process.env, fetch });
				if (writers === null)
					throw new Error(`Kixel Quest records no writer for ${pull.owner}/${pull.repo}#${pull.number}`);
				return iterateEntry(writers);
			})();
			settle(work, (entry) => {
				if (options.json) printJson(iterateOutput, entry);
				else print([entry.harness, entry.model, entry.effort, entry.arm, entry.cohort].join("\t"));
			});
		});
}
