// `quest records incident`: report a breakage a deploy or alert found.

import { FINDERS, type Finder } from "@kixel-ai/quest-protocol/constants";
import { type Command, Option } from "commander";
import { parseInstant, positiveInteger } from "../arguments";
import { type Cli, DOCS, UsageError } from "../cli";

/** Register `quest records incident` on `parent`. */
export function registerIncident(cli: Cli, parent: Command): void {
	const { forge, print, root, settle } = cli;
	parent
		.command("incident")
		.summary("Report a breakage a deploy or alert found, open until its culprit is named")
		.argument("<id>", "A stable ID for the incident, such as the alert's URL; a later report with it replaces this one")
		.description(
			"Post one breakage to Kixel Quest at once, without retrying. Without --pr the incident stays open; " +
				"report the same ID again with --pr, or name it as (incident <id>) on the fix's ## Caused by line " +
				"before it merges, to close it on its culprit.\n\n" +
				"Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token. Exits 0 when Kixel Quest took it, 2 for invalid " +
				"arguments, and 1 for other failures, refusal included.\n\n" +
				`${DOCS}/telemetry/incidents.md`,
		)
		.addOption(new Option("--found <by>", "Who or what found it").choices(FINDERS).makeOptionMandatory())
		.option("--pr <number>", "The PR that caused it", positiveInteger("--pr"))
		.option("--at <instant>", "When it was found, as an ISO 8601 date and time with a Z or offset (default: now)")
		.action(async (id: string, options: { found: Finder; pr?: number; at?: string }) => {
			if (/[\r\n]/.test(id) || id.trim() === "") throw new UsageError("the incident ID must be one non-empty line");
			const { reportIncident } = await import("../../telemetry/send");
			const at = options.at === undefined ? Date.now() : parseInstant(options.at);
			if (at === null)
				throw new UsageError(
					`--at ${options.at} is not an ISO 8601 date and time with a Z or offset, on a real calendar day`,
				);
			const { github, readDeps } = await forge();
			const { GitHubReader } = await import("@kixel-ai/quest-github/client");
			settle(
				reportIncident(
					{ cwd: root(), id, found: options.found, pull: options.pr ?? null, at },
					{
						env: process.env,
						github,
						fetch: globalThis.fetch,
						reader: async (repository) => new GitHubReader(await readDeps(repository)),
					},
				),
				(breakage) =>
					print(
						`reported ${breakage.incident} ${breakage.culprit ? `against #${breakage.culprit.number}` : "open, its culprit unknown"}`,
					),
			);
		});
}
