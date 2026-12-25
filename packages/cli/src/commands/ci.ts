// `quest ci`: report CI runs to the visibility server.

import { CI_STATUSES, type CiStatus } from "@kixel-ai/quest-protocol/ci";
import { Option } from "commander";
import { SERVER_URL } from "../telemetry/query";
import { INGEST_TOKEN } from "../telemetry/tokens";
import { type Cli, DOCS } from "./cli";

/** Register `quest ci`. */
export function registerCi(cli: Cli): void {
	const { out, program, settle } = cli;
	const ci = program.command("ci").summary("Report CI runs to the visibility server");
	ci.command("post")
		.summary("Post this GitHub Actions job's status, stages, and benchmark points")
		.description(
			`Post this GitHub Actions job to the server ${SERVER_URL} names, with the benchmark ` +
				"points in --report and the stages in --stages. A post replaces an earlier one of the same --job in " +
				"the run attempt.\n\n" +
				`Authenticates with the host's ingest token in ${INGEST_TOKEN} or ingest.json, else with the job's ` +
				"OIDC token, which needs id-token: write. Exits 1 when a report cannot be read or the server refuses " +
				"a post.\n\n" +
				`${DOCS}/github-actions.md#post-ci-results`,
		)
		.option("--report <dir>", "The directory quest test --report wrote")
		.option("--stages <path>", "Measured stages as JSON, JSON Lines or TSV with a header")
		.addOption(new Option("--status <status>", "How the job ended").choices(CI_STATUSES).makeOptionMandatory())
		.requiredOption("--started-at <time>", "When the job started, as an ISO 8601 time")
		.option("--ended-at <time>", "When the job ended, as an ISO 8601 time, for a later job posting it; default now")
		.requiredOption("--job <name>", "The job's name, unique within its run attempt, such as windows-X64")
		.action(
			async (options: {
				report?: string;

				stages?: string;
				status: CiStatus;
				startedAt: string;
				endedAt?: string;
				job: string;
			}) => {
				const { ciPost } = await import("../ci/ci-post");
				settle(
					ciPost(
						{
							report: options.report ?? null,
							stages: options.stages,
							status: options.status,
							startedAt: options.startedAt,
							endedAt: options.endedAt ?? null,
							job: options.job,
						},
						{ env: process.env, fetch: (url, init) => fetch(url, init), now: Date.now },
					),
					(line) => out.stdout(`${line}\n`),
				);
			},
		);
}
