// The `quest` command line: argument parsing and output around the core.

import { CommanderError } from "commander";
import { registerAdmit } from "./commands/admit";
import { argumentBoundary } from "./commands/arguments";
import { registerAudit } from "./commands/audit";
import { registerCache } from "./commands/cache";
import { registerChanged } from "./commands/changed";
import { registerCheck } from "./commands/check";
import { registerCi } from "./commands/ci";
import { type Cli, createCli, HELP_COMMAND, type Output } from "./commands/cli";
import { registerContext } from "./commands/context";
import { registerFmt } from "./commands/fmt";
import { registerGate } from "./commands/gate";
import { registerGuide } from "./commands/guide";
import { registerHook } from "./commands/hook";
import { registerInit } from "./commands/init";
import { registerIssues } from "./commands/issues";
import { registerLoop } from "./commands/loop";
import { registerModels } from "./commands/models";
import { registerMv } from "./commands/mv";
import { registerNext } from "./commands/next";
import { registerPr } from "./commands/pr";
import { registerQuery } from "./commands/query";
import { registerRecords } from "./commands/records";
import { registerResolve } from "./commands/resolve";
import { registerReview } from "./commands/review";
import { registerRm } from "./commands/rm";
import { registerSchema } from "./commands/schema";
import { registerSetup } from "./commands/setup";
import { registerSkill } from "./commands/skill";
import { registerStart } from "./commands/start";
import { registerTakeover } from "./commands/takeover";
import { registerTest } from "./commands/test";
import { registerTriage } from "./commands/triage";
import { registerUnblocked } from "./commands/unblocked";
import { registerUninstall } from "./commands/uninstall";
import { registerUpgrade } from "./commands/upgrade";
import { registerVision } from "./commands/vision";
import { registerWait } from "./commands/wait";
import { registerWaiting } from "./commands/waiting";
import { closeSqliteCaches } from "./sys/sqlite-caches";

/** Every command by the workflow it serves, in the order help lists them: a newcomer's first, Quest's own plumbing last. */
const GROUPS: Record<string, ((cli: Cli) => void)[]> = {
	"Setup:": [registerInit, registerSetup, registerUpgrade, registerUninstall],
	"Quest tree:": [
		registerCheck,
		registerIssues,
		registerUnblocked,
		registerWaiting,
		registerNext,
		registerTriage,
		registerStart,
		registerMv,
		registerRm,
	],
	"Pull requests & review:": [
		registerReview,
		registerAudit,
		registerWait,
		registerTakeover,
		registerPr,
		registerModels,
	],
	"CI & gate:": [registerAdmit, registerGate, registerTest, registerChanged, registerFmt],
	"Reference:": [registerGuide, registerContext, registerVision, registerSkill, registerSchema],
	"Telemetry & plumbing:": [
		registerQuery,
		registerRecords,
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

// Concurrent in-process commands share the same SQLite connections.
let activeCalls = 0;

/** Run the CLI with `argv` (arguments only, no executable). Returns the exit code. */
export async function main(argv: string[], out: Output): Promise<number> {
	activeCalls++;
	try {
		return await run(argv, out);
	} finally {
		if (--activeCalls === 0) closeSqliteCaches();
	}
}

async function run(argv: string[], out: Output): Promise<number> {
	const cli = createCli(argv, out);
	const { asJson, fail, outcome, program, root } = cli;
	registerCommands(cli);

	// Fresh clones and worktrees get the merge driver from whichever command runs first.
	program.hook("preAction", async (_program, action) => {
		let command = action;
		while (command.parent && command.parent !== program) command = command.parent;
		// `setup` and `hook` act on the user's settings, and every session waits on `hook`.
		if (!["init", "uninstall", "setup", "hook", "upgrade"].includes(command.name())) {
			const { heal } = await import("./quest/setup");
			heal(root());
		}
		if (
			process.platform === "win32" &&
			out.entry !== undefined &&
			!["admit", "upgrade", "uninstall"].includes(command.name())
		) {
			const { maybeRefreshWindowsReadiness } = await import("./review/windows-readiness");
			maybeRefreshWindowsReadiness(process.env, out.entry);
		}
	});

	try {
		await program.parseAsync(argumentBoundary(argv), { from: "user" });
		return (await outcome.pending) ?? outcome.code;
	} catch (error) {
		if (error instanceof CommanderError) {
			// Help and version exit 0; any other parse failure is a usage error.
			if (error.exitCode === 0) return 0;
			// Commander already printed it in words.
			return asJson() ? fail(error) : 2;
		}
		return fail(error);
	}
}
