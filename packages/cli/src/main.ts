// The `quest` command line: argument parsing and output around the core.

import { InputError } from "@kixel-ai/quest-core";
import { type Command, CommanderError } from "commander";
import { registerContext, registerGuide, registerHook, registerSkill } from "./commands/agent";
import { argumentBoundary } from "./commands/arguments";
import { registerCache, registerCi, registerFmt, registerGate, registerTest } from "./commands/ci";
import { type Cli, createCli, type Output, UsageError } from "./commands/cli";
import { registerInit, registerSetup, registerUninstall, registerUpgrade } from "./commands/install";
import {
	registerAdvisories,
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
	registerMv,
	registerNext,
	registerResolve,
	registerRm,
	registerStart,
	registerUnblocked,
	registerWaiting,
} from "./commands/quest";
import { registerAdvise, registerModels, registerReview } from "./commands/review";
import {
	registerHostMetrics,
	registerImplementer,
	registerQuery,
	registerRecords,
	registerWriter,
} from "./commands/telemetry";
import { attributeGitHubRequests } from "./pr/github-requests";
import { heal } from "./quest/setup";

/** Every command, in the order help lists them. */
const COMMANDS: ((cli: Cli) => void)[] = [
	registerGate,
	registerTest,
	registerFmt,
	registerCache,
	registerCheck,
	registerUpgrade,
	registerUnblocked,
	registerWaiting,
	registerNext,
	registerStart,
	registerWait,
	registerStatus,
	registerIterate,
	registerReady,
	registerMerge,
	registerRelease,
	registerAdvisories,
	registerPr,
	registerModels,
	registerImplementer,
	registerWriter,
	registerHostMetrics,
	registerQuery,
	registerCi,
	registerRecords,
	registerReview,
	registerAdvise,
	registerMv,
	registerRm,
	registerResolve,
	registerGuide,
	registerContext,
	registerSkill,
	registerSetup,
	registerHook,
	registerInit,
	registerUninstall,
];

/** Run the CLI with `argv` (arguments only, no executable). Returns the exit code. */
export function main(argv: string[], out: Output): number | Promise<number> {
	const cli = createCli(argv, out);
	const { outcome, program, root, warn } = cli;
	for (const register of COMMANDS) register(cli);

	// Fresh clones and worktrees get the merge driver from whichever command runs first.
	program.hook("preAction", (_program, action) => {
		const names: string[] = [];
		for (let c: Command | null = action; c && c !== program; c = c.parent) names.unshift(c.name());
		attributeGitHubRequests(names.join(" "));
		// `setup` and `hook` act on the user's settings, and every session waits on `hook`.
		if (
			action.parent !== program ||
			!["init", "uninstall", "setup", "hook", "host-metrics", "upgrade"].includes(action.name())
		)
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
