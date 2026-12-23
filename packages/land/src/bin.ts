import { resolve } from "node:path";
import { remoteRepository, requireRemote } from "@kixel-ai/quest-cli/pr/github";
import { Command, InvalidArgumentError, Option } from "commander";
import { type CandidateCheck, parseCandidateCheck } from "./land";
import { type WatchOptions, watch } from "./land-watch";

const program = new Command("quest-land")
	.exitOverride((error) => {
		process.exit(error.exitCode === 0 ? 0 : 2);
	})
	.description("Watch GitHub’s merge queue or run the batch-and-bisect queue on one base.")
	.option("--root <path>", "Repository checkout", ".")
	.option("--base <branch>", "Base branch (default: repository default)")
	.addOption(
		new Option("--method <method>", "On the own queue, land each PR as a squash commit or a merge commit")
			.choices(["squash", "merge"])
			.default("squash"),
	)
	.option(
		"--batch-size <count>",
		"On the own queue, the most picks one candidate builds and lands together; above 1 only with --method squash (default: 8 with --method squash, 1 with --method merge)",
		positiveInteger("batch-size"),
	)
	.option(
		"--timeout <minutes>",
		"On the own queue, fail a candidate still building after this long",
		positiveInteger("timeout"),
		60,
	)
	.option(
		"--state <path>",
		"Private daemon state directory (default: <owner>-<repo>@<base> under $STATE_DIRECTORY or the XDG state home)",
	)
	.requiredOption("--app-id <id>", "GitHub App id")
	.option("--generator <path>", "Credential-free sandbox executable for the base’s [land.generated] command")
	.option(
		"--alert-url <url>",
		"Post a JSON alert here for each PR dropped unrepaired and each red or regressed landing's quest filed, with the bearer token in $QUEST_ALERT_TOKEN or the alert-token systemd credential",
	)
	.option("--refuse-forks", "Eject forks before sending builds to a private runner")
	.option(
		"--candidate-check <context>",
		'On the own queue, a required check context produced only on the candidate branch, omitted from PR-head admission while still required on the candidate tip; pin an app with "<context> (from app <id|any>)" when ambiguous (repeatable)',
		(value: string, previous: CandidateCheck[]) => {
			try {
				return [...previous, parseCandidateCheck(value)];
			} catch (error) {
				throw new InvalidArgumentError(error instanceof Error ? error.message : String(error));
			}
		},
		[],
	)
	.action(
		async (
			given: Omit<WatchOptions, "batchSize" | "candidateChecks"> & {
				root: string;
				batchSize?: number;
				candidateCheck: CandidateCheck[];
			},
		) => {
			if (given.batchSize !== undefined && given.batchSize > 1 && given.method === "merge")
				program.error("error: --batch-size above 1 needs --method squash", { exitCode: 2 });
			const root = resolve(given.root);
			const { repository } = remoteRepository(requireRemote(root, "origin"));
			if (!repository) throw new Error("origin must name a github.com repository");
			const { candidateCheck, ...rest } = given;
			await watch(
				root,
				repository,
				{
					...rest,
					batchSize: given.batchSize ?? (given.method === "squash" ? 8 : 1),
					...(candidateCheck.length ? { candidateChecks: candidateCheck } : {}),
				},
				(line) => console.error(line),
			);
		},
	);
try {
	await program.parseAsync();
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}

/** Parses a positive, safe integer option named `name`. */
function positiveInteger(name: string): (value: string) => number {
	return (value) => {
		const count = Number(value);
		if (!/^\d+$/.test(value) || !Number.isSafeInteger(count) || count <= 0) {
			throw new InvalidArgumentError(`${name} must be a positive safe integer`);
		}
		return count;
	};
}
