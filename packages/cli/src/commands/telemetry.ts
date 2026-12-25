// The commands that identify a session, record it, and query what was recorded.

import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { FINDERS, type Finder } from "@kixel-ai/quest-core/breakage";
import { SIZES, type Size } from "@kixel-ai/quest-core/doc";
import { InputError, type PullRequest } from "@kixel-ai/quest-core/forge";
import { GitHub } from "@kixel-ai/quest-github/client";
import { currentRepository } from "@kixel-ai/quest-local/pr/claims";
import { INGEST_TOKEN, INGEST_URL, SERVER_URL } from "@kixel-ai/quest-local/sys/ingest-target";
import { lockFile } from "@kixel-ai/quest-local/sys/lock";
import { QUERY_FORMATS, type QueryFormat } from "@kixel-ai/quest-protocol/query";
import { Argument, Option } from "commander";
import { readWaits } from "../pr/waits";
import { iterateEntry, iterateOutput, readPullWriters } from "../pr/writers";
import { removeSender } from "../sys/service";
import { envSession, envSessions } from "../sys/session";
import { type FlushDependencies, flush, RECORDS_INTERVAL, schedule } from "../telemetry/flush";
import { implementerLine, invokingSession, sessionWriter } from "../telemetry/implementer";
import { QUERY_TOKEN, query, SCHEMA_SQL } from "../telemetry/query";
import { namedHarness, type RouteOptions, routeCommand, routeOptions, saveRoute } from "../telemetry/route-command";
import { BACKOFF_START, background, parseInstant, reportIncident } from "../telemetry/send";
import { pricingKey, runTokenMax } from "../telemetry/sessions";
import { nonEmpty, positiveInteger } from "./arguments";
import { type Cli, DOCS, JsonOption, PR_ARGUMENT, UsageError } from "./cli";

/** Register `quest implementer`. */
export function registerImplementer(cli: Cli): void {
	const { print, program } = cli;
	program
		.command("implementer")
		.summary("Print the running agent session's Implementer line, read from its transcript")
		.description(
			"Print the `Implementer: <harness>, <model>, <effort>` line of the running agent session, naming the " +
				"model and effort with the most spend in its transcript, or in Antigravity its routed entry. In Claude Code, run it outside any `sh -c` script " +
				"with quest setup's hook installed. Fails outside an agent session, without token-max, or when the " +
				"session cannot be told apart.\n\n" +
				`${DOCS}/routing.md`,
		)
		.addOption(new Option("--claude-session <id>").argParser(nonEmpty).hideHelp())
		.action((options: { claudeSession?: string }) => {
			const writer = sessionWriter(invokingSession(process.env, options.claudeSession), {
				env: process.env,
				home: homedir(),
				sessions: runTokenMax,
			});
			print(implementerLine(writer));
		});
}

/** Register `quest writer`. */
export function registerWriter(cli: Cli): void {
	const { claimDependencies, print, printJson, program, pulls, settle } = cli;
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
		.addOption(new JsonOption(iterateOutput, "Print one JSON object"))
		.action((value: string, _size: Size, options: { json?: boolean }) => {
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

/** Register `quest query`. */
export function registerQuery(cli: Cli): void {
	const { out, program, settle } = cli;
	program
		.command("query")
		.summary("Run read-only SQL against Kixel Quest's ClickHouse telemetry, spend, and quest/PR state")
		.description(
			`Run one read-only SQL statement on the server ${SERVER_URL} names, with the read-only token in ` +
				`${QUERY_TOKEN}, or with both from $XDG_CONFIG_HOME/quest/query.json when ${QUERY_TOKEN} is unset. ` +
				"Start from the curated v_* views, which --schema lists before the raw tables. Queries stop at 10 " +
				"seconds or 100,000 rows.\n\n" +
				"Exits 0 when done, 2 for invalid arguments, and 1 for other failures, such as a missing token or a " +
				"statement the server refuses.\n\n" +
				`${DOCS}/telemetry.md#querying-telemetry`,
		)
		.argument("[sql]", "The SQL statement, or - to read it from stdin")
		.option("--schema", "Print the tables and views and their columns instead of running SQL")
		.addOption(
			new Option("--format <format>", "Output format: tab-separated with a header row, JSON lines, or a Markdown table")
				.choices(QUERY_FORMATS)
				.default("tsv"),
		)
		.action((sql: string | undefined, options: { schema?: boolean; format: QueryFormat }) => {
			if (options.schema === true && sql !== undefined) throw new UsageError("give either SQL or --schema, not both");
			if (options.schema !== true && sql === undefined)
				throw new UsageError("give the SQL to run, - for stdin, or --schema");
			const statement = options.schema === true ? SCHEMA_SQL : sql === "-" ? readFileSync(0, "utf8") : sql!;
			settle(query(statement, options.format, { env: process.env, fetch: globalThis.fetch }), (output) => {
				out.stdout(output.endsWith("\n") || output === "" ? output : `${output}\n`);
			});
		});
}

/**
 * The harness of the session a routing call runs in: Claude Code's when its hook named the session, else the only one
 * the environment names. A session one harness starts inherits the other's variable, so among several the call's own
 * `given` harness decides.
 */
function runningHarness(env: NodeJS.ProcessEnv, claudeSession: string | undefined, given: string | undefined): string {
	if (claudeSession) return "claude";
	const named = envSessions(env).map(({ harness }) => harness);
	if (named.length === 1) return named[0]!;
	// A Codex call its hook missed fails either way, and naming the hook says more than the environment.
	if (given !== undefined && (named.includes(given) || given === "codex")) return given;
	throw new UsageError(
		named.length === 0
			? "the environment names no agent session"
			: `the environment names sessions of ${named.join(" and ")}, so which is calling cannot be told; route with --harness or --entry`,
	);
}

/** Register `quest records`. */
export function registerRecords(cli: Cli): void {
	const { github, print, program, root, settle, warn } = cli;
	const recordsCommand = program.command("records").summary("Send agent sessions' records to Kixel Quest");
	routeCommand(recordsCommand.command("route"))
		.addOption(new Option("--claude-session <id>").argParser(nonEmpty).hideHelp())
		.action((options: RouteOptions & { claudeSession?: string }) => {
			const given = namedHarness(options);
			const harness = runningHarness(process.env, options.claudeSession, given);
			const route = routeOptions(options, harness);
			if (harness === "codex") {
				// Quest's trusted Codex hook rewrites this call, so reaching here means Codex skipped or never ran it.
				throw new InputError(
					"Quest's Codex PreToolUse hook did not intercept this routing call; check it with `quest setup --status` " +
						"and trust it with /hooks in Codex, then run the command alone in its own Bash call with literal arguments",
				);
			}
			if (harness === "agy") {
				saveRoute(process.env, "agy", envSession(process.env, "agy")!, route);
				return;
			}
			if (!options.claudeSession)
				throw new UsageError(
					"run the routing command in a Bash call, outside any `sh -c` script, with the Quest hook installed",
				);
			saveRoute(process.env, "claude", options.claudeSession, route);
		});
	recordsCommand
		.command("flush")
		.summary("Send queued reviews, session records, heartbeats, and host metrics once, if a pass is due")
		.description(
			"Send queued session records, review runs, merge picks, heartbeats, and opted-in host metrics " +
				"to the ingest server. Quest's hooks and quest review start one in " +
				"the background, so run it by hand only to look into a failure, or from an hourly timer on a host " +
				"that should report while no agent runs.\n\n" +
				`Passes start at least ${RECORDS_INTERVAL / 60_000} minutes apart. This makes at most one: when one is ` +
				"running or started more recently, it says so, leaves the queue for a later flush, and exits 0. " +
				"Outages stay queued and back off up to six hours; uploads the server rejects are dropped.\n\n" +
				"Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token. Exits 1 when any step failed.\n\n" +
				`${DOCS}/telemetry.md#session-records`,
		)
		.addOption(
			new Option(
				"--schedule",
				"Pass until nothing asks for another, as the flush Quest starts in the background does",
			).hideHelp(),
		)
		.action((options: { schedule?: boolean }) => {
			background();
			const log = (line: string) => print(`${new Date().toISOString()} ${line}`);
			const deps: FlushDependencies = {
				env: process.env,
				github,
				sessions: runTokenMax,
				pricingKey,
				waits: (since) => readWaits(since),
				fetch: globalThis.fetch,
				now: Date.now,
				interval: BACKOFF_START,
				host: hostname(),
				lock: lockFile,
				sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
			};
			settle((options.schedule ? schedule : flush)(deps, log), (ok) => (ok ? 0 : 1));
		});
	recordsCommand
		.command("install")
		.summary("Deprecated: remove the resident record sender an older quest installed; use quest records flush")
		.description(
			"Stop and remove the resident record sender older quest versions installed; hooks now start quest " +
				"records flush. Queued records stay. Exits 0 when the sender was removed or absent, and 1 when " +
				"removing it failed. This command goes away in a later release.",
		)
		.action(() => {
			warn("quest records install is deprecated and only removes the old sender; hooks run quest records flush");
			const path = removeSender({
				platform: process.platform,
				env: process.env,
				uid: process.getuid?.() ?? 0,
				run: (command, args) => {
					execFileSync(command, args, { stdio: ["ignore", "inherit", "inherit"] });
				},
				read: (command, args) => {
					const { status, error, signal, stdout } = spawnSync(command, args, {
						encoding: "utf8",
						stdio: ["ignore", "pipe", "ignore"],
					});
					if (error) throw error;
					if (status === null) throw new Error(`${command} ${args.join(" ")} ended by signal ${signal}`);
					return status === 0 ? stdout : null;
				},
			});
			print(path ? `removed ${path}` : "no record sender service is installed");
		});
	recordsCommand
		.command("incident")
		.summary("Report a breakage a deploy or alert found, open until its culprit is named")
		.argument("<id>", "A stable ID for the incident, such as the alert's URL; a later report with it replaces this one")
		.description(
			"Post one breakage to Kixel Quest at once, without retrying. Without --pr the incident stays open; " +
				"report the same ID again with --pr, or name it as (incident <id>) on the fix's ## Caused by line " +
				"before it merges, to close it on its culprit.\n\n" +
				"Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token. Exits 0 when Kixel Quest took it, 2 for invalid " +
				"arguments, and 1 for other failures, refusal included.\n\n" +
				`${DOCS}/telemetry.md#session-records`,
		)
		.addOption(new Option("--found <by>", "Who or what found it").choices(FINDERS).makeOptionMandatory())
		.option("--pr <number>", "The PR that caused it", positiveInteger("--pr"))
		.option("--at <instant>", "When it was found, as an ISO 8601 date and time with a Z or offset (default: now)")
		.action((id: string, options: { found: Finder; pr?: number; at?: string }) => {
			if (/[\r\n]/.test(id) || id.trim() === "") throw new UsageError("the incident ID must be one non-empty line");
			const at = options.at === undefined ? Date.now() : parseInstant(options.at);
			if (at === null)
				throw new UsageError(
					`--at ${options.at} is not an ISO 8601 date and time with a Z or offset, on a real calendar day`,
				);
			settle(
				reportIncident(
					{ cwd: root(), id, found: options.found, pull: options.pr ?? null, at },
					{ env: process.env, github, fetch: globalThis.fetch },
				),
				(breakage) =>
					print(
						`reported ${breakage.incident} ${breakage.culprit ? `against #${breakage.culprit.number}` : "open, its culprit unknown"}`,
					),
			);
		});
}
