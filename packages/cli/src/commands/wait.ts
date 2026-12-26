import { setTimeout as sleep } from "node:timers/promises";
import { Option } from "commander";
import { gateTimeout } from "./arguments";
import { type Cli, DOCS, PR_ARGUMENT } from "./cli";

/** Register `quest wait`. */
export function registerWait(cli: Cli): void {
	const { program, settle } = cli;
	const wait = program
		.command("wait")
		.summary("Wait for pull request activity, landing, or held decisions")
		.description(
			"Wait for a pull request's activity, for queued pull requests to land, or while maintainer decisions " +
				"are held. There is no deadline without --timeout.\n\n" +
				"Exits 0 on activity or a signal that stops decisions, 3 on timeout, 2 for invalid arguments, and 1 " +
				"for other failures.\n\n" +
				`${DOCS}/pull-requests.md#wait-for-pull-request-activity`,
		);
	const timeout = () =>
		new Option("--timeout <duration>", "Maximum wait, such as 90s, 10m, or 2h (a bare number is seconds)").argParser(
			gateTimeout,
		);
	wait
		.command("pr")
		.summary("Wait for activity on a pull request")
		.description(
			"Wait for a review, comment, reply, reaction, push, merge, close, label change, CI result, or " +
				"stopped landing on a pull request, polling every 5 minutes. Your own account's thread replies, " +
				"reactions, comment edits, and labels do not count, but its new comments and reviews do.\n\n" +
				"Prints a line per event: time or commit SHA, type, actor, and URL. The last line ends in a cursor " +
				"to pass to --since on the next call, and a timeout prints only that cursor.\n\n" +
				"Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token. Exits 0 on activity, 3 on timeout, 2 for invalid " +
				"arguments, and 1 for other failures.\n\n" +
				`${DOCS}/pull-requests.md#wait-for-pull-request-activity`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.option("--since <point>", "ISO timestamp, branch-tip SHA, or resume cursor (default: current head push time)")
		.addOption(timeout())
		.action(async (value: string, options: { since?: string; timeout?: number }) => {
			const { waitForActivity } = await import("../pr/wait");
			const { pullWaitKind } = await import("../pr/waits");
			const { watchActivity } = await import("./watch");
			const watch = watchActivity(cli);

			return watch([value], (target) => waitForActivity(target, options, { now: Date.now, sleep }), pullWaitKind);
		});
	wait
		.command("land")
		.summary("Wait for a queued pull request to land or stop landing")
		.description(
			"Watch queued or auto-merging pull requests, polling them together every 2 minutes, until one merges, " +
				"closes, or stops landing.\n\n" +
				"Prints a line per pull request that settled or stopped: time or commit SHA, type, actor, and URL, " +
				"with no cursor, and nothing on timeout.\n\n" +
				"Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token. Exits 0 once one settles or stops, 3 on timeout, 2 " +
				"for invalid arguments, and 1 for other failures.\n\n" +
				`${DOCS}/pull-requests.md#wait-for-pull-request-activity`,
		)
		.argument("<pr...>", PR_ARGUMENT)
		.addOption(timeout())
		.action(async (values: string[], options: { timeout?: number }) => {
			const { waitForLanding } = await import("../pr/wait");
			const { watchActivity } = await import("./watch");
			const watch = watchActivity(cli);

			return watch(
				values,
				(target) => waitForLanding(target, options, { now: Date.now, sleep }),
				() => "merge-queue",
			);
		});
	wait
		.command("decisions")
		.summary("Hold open while maintainer decisions wait")
		.description(
			"Hold open until stopped (SIGINT, SIGTERM, or SIGHUP) with no GitHub access, so a coordinator loop can " +
				"mark it as awaiting user action while other work runs. Prints nothing.\n\n" +
				"Exits 0 when stopped, 3 on timeout, 2 for invalid arguments, and 1 for other failures.\n\n" +
				`${DOCS}/pull-requests.md#wait-for-pull-request-activity`,
		)
		.addOption(timeout())
		.action(async (options: { timeout?: number }) => {
			const { waitForDecisions } = await import("../pr/wait");
			const { interrupts } = await import("../sys/interrupt");

			const stop = interrupts();
			settle(
				waitForDecisions(
					options,
					{ now: Date.now, sleep: (ms) => sleep(ms, undefined, { signal: stop.signal }) },
					stop.signal,
				).finally(() => stop.close()),
				() => undefined,
			);
		});
}
