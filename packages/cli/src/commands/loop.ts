// `quest loop`: a coordinator's state, kept across sessions.

import { readFileSync } from "node:fs";
import { InputError } from "@kixel-ai/quest-core/errors";
import { Option } from "commander";
import { type Cli, DOCS, UsageError } from "./cli";

/** Register `quest loop`. */
export function registerLoop(cli: Cli): void {
	const { outputs, print, program, root, settle } = cli;
	outputs.set("loop", async () => (await import("../pr/loop")).loopOutput);
	program
		.command("loop")
		.summary("Keep a coordinator's state for a compacted or fresh session to continue")
		.description(
			"Print the checkpoint of this clone's coordinator loop as JSON, or null without one. It is kept in " +
				".git/quest/loop.json, which every worktree shares, and `quest schema loop` prints its fields.\n\n" +
				"--save replaces it with the object on stdin, which has exactly these fields: command (the loop skill now in effect, " +
				'such as "/quest-yolo m0" or, once winding down, "/quest-finish", without afk), delegates (running threads, as {thread, environment, target}, environment null when ' +
				"local), decisions (strings awaiting the user), picks (URLs of PRs whose merge pick stands), afk (when " +
				"/quest-afk started, or null), and retries (consecutive failures by PR or quest).\n\n" +
				"The session that first saves owns the loop until it clears it or its process is proven ended. --save " +
				"--hand-off leaves the loop for the next --take, which makes that session the owner and prints the " +
				"state; the session it replaces can then save no more. Take it only when handed over.\n\n" +
				"Exits 0 when done, 3 when the loop is another session's or there is none to take, 2 for invalid " +
				"arguments or state, and 1 for other failures.\n\n" +
				`${DOCS}/pull-requests/loop.md`,
		)
		.addOption(new Option("--save", "Replace the state with the JSON on stdin").conflicts(["take", "clear"]))
		.option("--hand-off", "With --save, leave the loop for a fresh session to --take")
		.addOption(new Option("--take", "Continue another session's loop as this one").conflicts("clear"))
		.option("--clear", "Delete the state of a loop that ended")
		.action(async (options: { save?: boolean; handOff?: boolean; take?: boolean; clear?: boolean }) => {
			if (options.handOff && !options.save) throw new UsageError("--hand-off needs --save");
			const { clearLoop, currentSession, parseLoop, readLoop, saveLoop, takeLoop } = await import("../pr/loop");
			settle(
				(async () => {
					if (!options.save && !options.take && !options.clear) return readLoop(root());
					const session = currentSession();
					if (session === null)
						throw new InputError("only an agent session can own the loop, and this command runs under none");
					if (options.take) return takeLoop(root(), session);
					if (options.save)
						await saveLoop(root(), session, parseLoop(readFileSync(0, "utf8")), { handOff: options.handOff });
					else await clearLoop(root(), session);
					return undefined;
				})(),
				(kept) => {
					if (kept !== undefined) print(JSON.stringify(kept, null, 2));
				},
			);
		});
}
