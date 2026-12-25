// The `quest` command line: argument parsing and output around the core.

import { InputError } from "@kixel-ai/quest-core/forge";
import { CommanderError } from "commander";
import { registerContext, registerGuide, registerHook, registerSkill } from "./commands/agent";
import { argumentBoundary } from "./commands/arguments";
import { registerCache, registerChanged, registerCi, registerFmt, registerGate, registerTest } from "./commands/ci";
import { type Cli, createCli, HELP_COMMAND, type Output, UsageError } from "./commands/cli";
import { registerInit, registerSetup, registerUninstall, registerUpgrade } from "./commands/install";
import {
	registerIterate,
	registerMerge,
	registerPr,
	registerReady,
	registerRelease,
	registerStatus,
	registerWait,
} from "./commands/pr";
import {
	registerCheck,
	registerLoop,
	registerMv,
	registerNext,
	registerResolve,
	registerRm,
	registerStart,
	registerUnblocked,
	registerWaiting,
} from "./commands/quest";
import { registerModels, registerReview } from "./commands/review";
import { registerSchema } from "./commands/schema";
import { registerImplementer, registerQuery, registerRecords, registerWriter } from "./commands/telemetry";
import { heal } from "./quest/setup";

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
export function main(argv: string[], out: Output): number | Promise<number> {
	const cli = createCli(argv, out);
	const { outcome, program, root, warn } = cli;
	registerCommands(cli);

	// Fresh clones and worktrees get the merge driver from whichever command runs first.
	program.hook("preAction", (_program, action) => {
		// `setup` and `hook` act on the user's settings, and every session waits on `hook`.
		if (action.parent !== program || !["init", "uninstall", "setup", "hook", "upgrade"].includes(action.name()))
			heal(root());
	});

	try {
		program.parse(argumentBoundary(argv), { from: "user" });
		return outcome.pending ?? outcome.code;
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
