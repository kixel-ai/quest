// The `quest` command line: argument parsing and output around the core. Each command's module registers its help and
// arguments, and its action imports what runs it, so a command never loads another's implementation.

import { InputError } from "@kixel-ai/quest-core/errors";
import { CommanderError } from "commander";
import { argumentBoundary } from "./commands/arguments";
import { registerCache } from "./commands/cache";
import { registerChanged } from "./commands/changed";
import { registerCheck } from "./commands/check";
import { registerCi } from "./commands/ci";
import { type Cli, createCli, HELP_COMMAND, type Output, UsageError } from "./commands/cli";
import { registerContext } from "./commands/context";
import { registerFmt } from "./commands/fmt";
import { registerGate } from "./commands/gate";
import { registerGuide } from "./commands/guide";
import { registerHook } from "./commands/hook";
import { registerImplementer } from "./commands/implementer";
import { registerInit } from "./commands/init";
import { registerIterate } from "./commands/iterate";
import { registerLoop } from "./commands/loop";
import { registerMerge } from "./commands/merge";
import { registerModels } from "./commands/models";
import { registerMv } from "./commands/mv";
import { registerNext } from "./commands/next";
import { registerPr } from "./commands/pr";
import { registerQuery } from "./commands/query";
import { registerReady } from "./commands/ready";
import { registerRecords } from "./commands/records";
import { registerRelease } from "./commands/release";
import { registerResolve } from "./commands/resolve";
import { registerReview } from "./commands/review";
import { registerRm } from "./commands/rm";
import { registerSchema } from "./commands/schema";
import { registerSetup } from "./commands/setup";
import { registerSkill } from "./commands/skill";
import { registerStart } from "./commands/start";
import { registerStatus } from "./commands/status";
import { registerTest } from "./commands/test";
import { registerUnblocked } from "./commands/unblocked";
import { registerUninstall } from "./commands/uninstall";
import { registerUpgrade } from "./commands/upgrade";
import { registerWait } from "./commands/wait";
import { registerWaiting } from "./commands/waiting";
import { registerWriter } from "./commands/writer";

/** Every command by the workflow it serves, in the order help lists them: a newcomer's first, Quest's own plumbing last. */
const GROUPS: Record<string, ((cli: Cli) => void)[]> = {
	"Setup:": [registerInit, registerSetup, registerUpgrade, registerUninstall],
	"Quest tree:": [
		registerCheck,
		registerUnblocked,
		registerWaiting,
		registerNext,
		registerStart,
		registerMv,
		registerRm,
	],
	"Pull requests & review:": [
		registerIterate,
		registerReview,
		registerReady,
		registerMerge,
		registerRelease,
		registerStatus,
		registerWait,
		registerPr,
		registerModels,
	],
	"CI & gate:": [registerGate, registerTest, registerChanged, registerFmt],
	"Reference:": [registerGuide, registerContext, registerSkill, registerSchema],
	"Telemetry & plumbing:": [
		registerQuery,
		registerRecords,
		registerImplementer,
		registerWriter,
		registerLoop,
		registerHook,
		registerResolve,
		registerCi,
		registerCache,
	],
};

/** Register every command on `cli`, each under its group's heading. */
export function registerCommands(cli: Cli): void {
	for (const [heading, commands] of Object.entries(GROUPS)) {
		cli.program.commandsGroup(heading);
		for (const register of commands) register(cli);
	}
	// Last, since each command with subcommands inherits the ungrouped one.
	cli.program.commandsGroup("Reference:").helpCommand(...HELP_COMMAND);
}

/** Run the CLI with `argv` (arguments only, no executable). Returns the exit code. */
export async function main(argv: string[], out: Output): Promise<number> {
	const cli = createCli(argv, out);
	const { outcome, program, root, warn } = cli;
	registerCommands(cli);

	// Fresh clones and worktrees get the merge driver from whichever command runs first.
	program.hook("preAction", async (_program, action) => {
		// `setup` and `hook` act on the user's settings, and every session waits on `hook`.
		if (action.parent !== program || !["init", "uninstall", "setup", "hook", "upgrade"].includes(action.name())) {
			const { heal } = await import("./quest/setup");
			heal(root());
		}
	});

	try {
		await program.parseAsync(argumentBoundary(argv), { from: "user" });
		return (await outcome.pending) ?? outcome.code;
	} catch (error) {
		if (error instanceof CommanderError) {
			// Help and version exit 0; any other parse failure is a usage error.
			return error.exitCode === 0 ? 0 : 2;
		}
		if (error instanceof UsageError || error instanceof InputError) {
			out.stderr(`error: ${error.message}\n`);
			return 2;
		}
		warn(error instanceof Error ? error.message : String(error));
		return 1;
	}
}
