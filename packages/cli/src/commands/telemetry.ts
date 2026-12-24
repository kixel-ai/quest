// The commands that identify a session, record it, and query what was recorded.

import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import {
	FINDERS,
	type Finder,
	InputError,
	QUERY_FORMATS,
	type QueryFormat,
	SIZES,
	type Size,
} from "@kixel-ai/quest-core";
import { GitHub } from "@kixel-ai/quest-github/client";
import { Argument, InvalidArgumentError, Option } from "commander";
import { currentRepository } from "../pr/claims";
import { pullRequest } from "../pr/github";
import { readWaits } from "../pr/waits";
import { iterateEntry, readPullWriters } from "../pr/writers";
import { unrouted } from "../quest/codex-hooks";
import { saveRouting } from "../review/routing";
import { lockFile } from "../sys/lock";
import { removeSender } from "../sys/service";
import { type FlushDependencies, flush, RECORDS_INTERVAL } from "../telemetry/flush";
import { implementerLine, invokingSession, sessionWriter } from "../telemetry/implementer";
import { QUERY_TOKEN, query, SCHEMA_SQL, SERVER_URL } from "../telemetry/query";
import { resendLines, resendMissing } from "../telemetry/resend";
import { type RouteOptions, routeCommand, routeOptions } from "../telemetry/route-command";
import { BACKOFF_START, background, parseInstant, reportIncident, requestFlush } from "../telemetry/send";
import { pricingKey, runTokenMax } from "../telemetry/sessions";
import { nonEmpty, positiveInteger } from "./arguments";
import { type Cli, DOCS, PR_ARGUMENT, UsageError } from "./cli";

/** Register `quest implementer`. */
export function registerImplementer(cli: Cli): void {
	const { print, program } = cli;
	program
		.command("implementer")
		.summary("Print the running agent session's Implementer line, read from its transcript")
		.description(
			"Print the `Implementer: <harness>, <model>, <effort>` line of the running agent session, naming the " +
				"model and effort with the most spend in its transcript, or in Antigravity its routed entry. In Claude Code, run it as a standalone call " +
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
	const { claimDependencies, print, program, root, settle } = cli;
	program
		.command("writer")
		.summary("Print the writer A/B arm entry an iterate of an armed PR runs, as Kixel Quest records it")
		.description(
			"Print the entry an iterate of <pr> runs when the PR's writer ran a writer A/B cohort that still " +
				"runs, as Kixel Quest records it. Fails when none did; run the first entry of quest models <size> " +
				"that can run then.\n\n" +
				`Reads the server ${SERVER_URL} names with the read-only token in ${QUERY_TOKEN}, as quest query ` +
				"does. Prints harness, model, effort, arm, and cohort, tab-separated. Uses GH_TOKEN, GITHUB_TOKEN, " +
				"or gh auth token.\n\n" +
				`${DOCS}/routing.md`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.addArgument(new Argument("<size>", "The iterate's size").choices(SIZES))
		.option("--json", "Print one JSON object")
		.action((value: string, _size: Size, options: { json?: boolean }) => {
			const pull = pullRequest(value, root());
			const work = currentRepository(new GitHub(claimDependencies().github()), pull)
				.then(({ repository, id }) =>
					readPullWriters(
						{ repository: `${repository.owner}/${repository.repo}`, repositoryId: id, number: pull.number },
						{ env: process.env, fetch },
					),
				)
				.then((writers) => {
					if (writers === null)
						throw new Error(`Kixel Quest records no writer for ${pull.owner}/${pull.repo}#${pull.number}`);
					return iterateEntry(writers);
				});
			settle(work, (entry) => {
				if (options.json) print(JSON.stringify(entry));
				else print([entry.harness, entry.model, entry.effort, entry.arm, entry.cohort].join("\t"));
			});
		});
}

/** Register `quest host-metrics`. */
export function registerHostMetrics(cli: Cli): void {
	const { program, settle } = cli;
	program
		.command("host-metrics <config>")
		.description("Publish live host snapshots over MoQ until interrupted, using a host JSON config")
		.action((config: string) => {
			settle(
				import("../telemetry/host/publish").then(({ publish }) => publish(config)),
				() => {},
			);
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

/** Register `quest records`. */
export function registerRecords(cli: Cli): void {
	const { flushRecords, github, print, program, root, settle, warn } = cli;
	const recordsCommand = program.command("records").summary("Send agent sessions' records to Kixel Quest");
	routeCommand(recordsCommand.command("route"))
		.addOption(new Option("--claude-session <id>").argParser(nonEmpty).hideHelp())
		.action((options: RouteOptions & { claudeSession?: string }) => {
			if (options.harness === "codex") {
				// Quest's trusted Codex hook rewrites this call, so reaching here means Codex skipped or never ran it.
				settle(
					unrouted(process.env, process.cwd()).then((reason) => {
						throw new InputError(`Quest's Codex PreToolUse hook did not intercept this routing call: ${reason}`);
					}),
					() => {},
				);
				return;
			}
			if (options.harness === "agy") {
				const conversation = process.env.ANTIGRAVITY_CONVERSATION_ID;
				if (!conversation) throw new UsageError("the environment names no agy conversation");
				saveRouting(process.env, "agy", conversation, routeOptions(options));
				return;
			}
			if (!process.env.CLAUDE_CODE_SESSION_ID) throw new UsageError("the environment names no claude session");
			if (!options.claudeSession)
				throw new UsageError("run the routing command as a standalone Bash call with the Quest hook installed");
			saveRouting(process.env, "claude", options.claudeSession, routeOptions(options));
		});
	recordsCommand
		.command("flush")
		.summary(
			"Send queued reviews, session records, heartbeats, quota, and host metrics, passing until nothing asks for another",
		)
		.description(
			"Send queued session records, review runs, merge picks, heartbeats, quota, and opted-in decisions " +
				"and host metrics to the ingest server. Quest's hooks, quest review, and quest advise start one in " +
				"the background, so run it by hand only to look into a failure, or from an hourly timer on a host " +
				"that should report while no agent runs.\n\n" +
				`One scheduler runs per user, with passes at least ${RECORDS_INTERVAL / 60_000} minutes apart. ` +
				"Outages stay queued and back off up to six hours; uploads the server rejects are dropped.\n\n" +
				"Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token. Exits 1 when any step failed.\n\n" +
				`${DOCS}/telemetry.md#session-records`,
		)
		.option(
			"--reprice-incomplete",
			"First price again the incomplete records the ingest server stores for this host's transcripts",
		)
		.option(
			"--since <date>",
			"The first local date to price again (default: all), or, with --resend-missing, to look from, as YYYY-MM-DD",
			(value) => {
				if (parseInstant(`${value}T00:00:00Z`) === null) throw new InvalidArgumentError("a date must be YYYY-MM-DD");
				return new Date(`${value}T00:00:00`).getTime();
			},
		)
		.option(
			"--resend-missing <owner/repo>",
			"First queue this host's sessions of the repository since --since that the ingest server never stored; repeatable",
			(value: string, all: string[] = []) => {
				if (!/^[\w.-]+\/[\w.-]+$/.test(value)) throw new InvalidArgumentError("a repository must be owner/repo");
				return [...all, value.toLowerCase()];
			},
		)
		.option("--dry-run", "With --resend-missing, print what it would send, and queue and send nothing")
		.option("--detach", "Request a flush and start the background scheduler, returning at once")
		.action(
			(options: {
				repriceIncomplete?: boolean;
				since?: number;
				resendMissing?: string[];
				dryRun?: boolean;
				detach?: boolean;
			}) => {
				if (
					options.detach &&
					(options.repriceIncomplete || options.resendMissing || options.since !== undefined || options.dryRun)
				)
					throw new UsageError("--detach cannot be combined with backfill flags");
				if (options.detach) {
					requestFlush(process.env);
					flushRecords();
					return;
				}
			if (options.repriceIncomplete && options.resendMissing)
				throw new UsageError("--reprice-incomplete and --resend-missing are separate backfills; run one at a time");
			if (options.since !== undefined && !options.repriceIncomplete && !options.resendMissing)
				throw new UsageError("--since only applies with --reprice-incomplete or --resend-missing");
			if (options.resendMissing && options.since === undefined) throw new UsageError("--resend-missing needs --since");
			if (options.dryRun && !options.resendMissing)
				throw new UsageError("--dry-run only applies with --resend-missing");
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
			const resend = options.resendMissing && {
				repositories: options.resendMissing,
				since: options.since!,
			};
			if (resend && options.dryRun) {
				settle(resendMissing(deps, resend, { dryRun: true }), (report) => {
					for (const line of resendLines(report, true)) log(line);
					return 0;
				});
				return;
			}
			const backfill = options.repriceIncomplete
				? { reprice: { since: options.since ?? null }, followUp: flushRecords }
				: resend && { resend, followUp: flushRecords };
			settle(flush(deps, log, backfill), (ok) => (ok ? 0 : 1));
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
