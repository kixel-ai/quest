import { GitHubReader } from "@kixel-ai/quest-github/client";
import { resolvePulls, same } from "../pr/claims";
import { type WaitTarget, WaitTimeout } from "../pr/wait";
import { logWait, type pullWaitKind } from "../pr/waits";
import type { Cli } from "./cli";

export function watchActivity(cli: Cli) {
	const { print, root, settle, warn } = cli;
	/** Watch the PRs `values` name with `poll`, logging the wait as `kind` reads the activity that ended it. */
	const watch = async (
		values: string[],
		poll: (target: WaitTarget) => Promise<string[]>,
		kind: (until: string | null) => ReturnType<typeof pullWaitKind>,
	) => {
		const { readDeps } = await cli.forge();
		const started = new Date().toISOString();
		// An agent session's wait is logged for its record, named by the first activity, or by none on timeout.
		const log = (until: string | null): void => {
			try {
				logWait({ kind: kind(until), start: started, end: new Date().toISOString(), until });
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
		settle(
			poll(target).catch((error: unknown) => {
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
	};
	return watch;
}
