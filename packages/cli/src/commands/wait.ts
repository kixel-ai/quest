// `quest wait`: wait for pull request activity, landing, or held decisions.

import { setTimeout as sleep } from "node:timers/promises";
import type { WaitTarget } from "../pr/wait";
import { positiveSeconds } from "./arguments";
import { type Cli, DOCS, PR_ARGUMENT, UsageError } from "./cli";

/** Register `quest wait`. */
export function registerWait(cli: Cli): void {
	const { forge, print, program, root, settle, warn } = cli;
	program
		.command("wait")
		.summary("Wait for pull request activity, landing, or held decisions")
		.description(
			"Wait for a review, comment, reply, reaction, push, merge, close, label change, CI result, or " +
				"stopped landing on a pull request, polling every 5 minutes with no timeout by default. Your own " +
				"account's thread replies, reactions, comment edits, and labels do not count, but its new comments " +
				"and reviews do. --land instead watches queued or " +
				"auto-merging PRs, every 2 minutes, until one merges, closes, or stops landing. --decisions holds " +
				"open until stopped (SIGINT, SIGTERM, or SIGHUP) with no GitHub access, so a coordinator loop can " +
				"mark it as awaiting user action while other work runs.\n\n" +
				"Prints a line per event: time or commit SHA, type, actor, and URL. The last line ends in a cursor " +
				"to pass to --since on the next call, and a timeout prints only that cursor. --land and --decisions " +
				"print no cursor, and nothing on timeout.\n\n" +
				"Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token (not needed for --decisions). Exits 0 on activity or " +
				"signal stop, 3 on timeout, 2 for invalid arguments, and 1 for other failures.\n\n" +
				`${DOCS}/pull-requests/wait.md`,
		)
		.argument("[pr...]", PR_ARGUMENT)
		.option("--land", "Wait for queued or auto-merging PRs to merge, close, or stop landing (batched)")
		.option("--decisions", "Hold open until stopped while maintainer decisions wait in a loop")
		.option("--since <point>", "ISO timestamp, branch-tip SHA, or resume cursor (default: current head push time)")
		.option("--timeout <seconds>", "Maximum wait in seconds", positiveSeconds)
		.action(
			async (values: string[], options: { land?: boolean; decisions?: boolean; since?: string; timeout?: number }) => {
				if (options.decisions) {
					if (values.length > 0) throw new UsageError("--decisions takes no pull requests");
					if (options.land) throw new UsageError("--decisions cannot be combined with --land");
					if (options.since !== undefined) throw new UsageError("--decisions cannot be combined with --since");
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
					return;
				}
				if (values.length === 0) throw new UsageError("pass a pull request, or --decisions");
				if (!options.land && values.length > 1) throw new UsageError("pass --land to wait on multiple pull requests");
				if (options.land && options.since !== undefined) throw new UsageError("--since cannot be combined with --land");
				const { GitHubReader } = await import("@kixel-ai/quest-github/client");
				const { resolvePulls, same } = await import("../pr/claims");
				const { WaitTimeout, waitForActivity, waitForLanding } = await import("../pr/wait");
				const { logWait, pullWaitKind } = await import("../pr/waits");
				const { readDeps } = await forge();
				const started = new Date().toISOString();
				// An agent session's wait is logged for its record, named by the first activity, or by none on timeout. The wait
				// is over whether or not the log can be written.
				const log = (until: string | null): void => {
					try {
						logWait({
							kind: options.land ? "merge-queue" : pullWaitKind(until),
							start: started,
							end: new Date().toISOString(),
							until,
						});
					} catch (error) {
						warn(error instanceof Error ? error.message : String(error));
					}
				};
				const target: WaitTarget = async (deadline) => {
					const pulls = await resolvePulls(
						root(),
						values,
						async (repository) => new GitHubReader(await readDeps(repository, "wait"), deadline),
					);
					const [first] = pulls;
					return { pulls, deps: await readDeps(pulls.every((pull) => same(pull, first!)) ? first : undefined, "wait") };
				};
				const work = (options.land ? waitForLanding : waitForActivity)(target, options, { now: Date.now, sleep });
				settle(
					work.catch((error: unknown) => {
						if (error instanceof WaitTimeout) {
							if (error.cursor) print(error.cursor);
							log(null);
						}
						throw error;
					}),
					(lines) => {
						for (const line of lines) print(line);
						log(lines[0]?.split(" ")[1] ?? null);
					},
				);
			},
		);
}
