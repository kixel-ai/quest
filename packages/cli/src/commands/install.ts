// The commands that install, configure, upgrade, and remove Quest.

import { codexHooks, describe, listHooks } from "../quest/codex-hooks";
import { hookState, setup, targets } from "../quest/hooks/settings";
import { init, uninstall } from "../quest/setup";
import { installation, upgrade } from "../sys/upgrade";
import { version } from "../sys/version";
import { setupTelemetry } from "../telemetry/telemetry-config";
import { skipRoot } from "./arguments";
import { type Cli, DOCS } from "./cli";

/** Register `quest upgrade`. */
export function registerUpgrade(cli: Cli): void {
	const { argv, out, print, program, settle } = cli;
	// Let upgrade own --version <tag> without changing global option parsing for other commands.
	if (argv[skipRoot(argv, 0)] === "upgrade") program.enablePositionalOptions();
	program
		.command("upgrade")
		.summary("Update a standalone Quest installation from verified GitHub Releases")
		.description(
			"Replace the running standalone quest binary with a GitHub release, the latest unless --version names one, " +
				"after checking the archive against the release's SHA256SUMS. A Nix or mise install, or a source checkout, " +
				"is refused with how to update it instead. Rerun quest init and quest setup afterwards.\n\n" +
				"Prints one line: the release installed and where, that it is already up to date, or with --check the " +
				"current and target versions, marked available or (downgrade).\n\n" +
				"Exits 0 when done, whatever --check finds, 2 for invalid arguments, and 1 for other failures, such as an " +
				"install another tool manages or a failed download or checksum.\n\n" +
				`${DOCS}/getting-started.md#update-or-remove-it`,
		)
		.option("--version <tag>", "Select a release tag (default: latest)")
		.option("--check", "Report the target version and flag downgrades without installing")
		.action((options: { version?: string; check?: boolean }) => {
			settle(upgrade(options, installation(out.entry ?? [process.argv[1], process.execPath])), print);
		});
}

/** Register `quest setup`. */
export function registerSetup(cli: Cli): void {
	const { print, program, settle, withQuestions } = cli;
	// Report each agent's hooks; for Codex, whether it trusts them.
	const setupStatus = async (): Promise<boolean> => {
		let ok = true;
		for (const target of targets()) {
			if (target.kind === "codex") {
				const hooks = await codexHooks(target, () => listHooks(process.env, process.cwd()));
				print(`${target.name}: ${describe(hooks)}`);
				if (hooks.kind !== "trusted") ok = false;
				continue;
			}
			let state: ReturnType<typeof hookState>;
			try {
				state = hookState(target);
			} catch (error) {
				print(`${target.name}: ${error instanceof Error ? error.message : String(error)}`);
				ok = false;
				continue;
			}
			if (state === "current") print(`${target.name}: ${target.path} holds Quest's hooks`);
			else {
				print(
					`${target.name}: ${target.path} ${state === "missing" ? "lacks Quest's hooks" : `holds Quest hooks other than quest ${version} installs`}; run \`quest setup\``,
				);
				ok = false;
			}
		}
		return ok;
	};
	const command = program
		.command("setup")
		.summary("Configure your own Claude Code, Codex, and Antigravity settings for quest work")
		.description(
			"Configure your own Claude Code, Codex, and Antigravity settings for quest work, touching no " +
				"repository. With no subcommand it runs install, and takes install's options: --host-metrics, " +
				"--no-host-metrics, and --reconfigure.\n\n" +
				`${DOCS}/agents.md#configure-your-agent`,
		);
	command
		.command("install", { isDefault: true })
		.summary("Install or update Quest's hooks and timeouts")
		.description(
			"Install hooks that load quest context, block calls that break its checked rules, and record " +
				"sessions, and Claude Code's Bash timeouts. Keeps every other setting and prints each change. Rerun " +
				"it after upgrading, and trust Codex's hooks through /hooks when it asks. `quest` must be on the " +
				"PATH the agent starts with.\n\n" +
				"Host metrics (--host-metrics: gated runs and admission waits) are off until you " +
				"enable them; on a terminal, setup asks when they are unset. The hooks send session records " +
				"whenever an ingest server and token are configured, whatever this is set to.\n\n" +
				`${DOCS}/agents.md#configure-your-agent`,
		)
		.option("--host-metrics", "Enable host metrics on this host")
		.option("--no-host-metrics", "Disable host metrics and delete their pending local data")
		.option("--reconfigure", "On a terminal, ask about telemetry preferences again")
		.action((options: Parameters<typeof setupTelemetry>[0]) => {
			// Telemetry goes first, so a malformed settings file cannot keep an opt-out from taking effect.
			settle(
				withQuestions((ask) =>
					setupTelemetry(options, {
						env: process.env,
						ask: process.stdin.isTTY ? ask : undefined,
						say: print,
					}),
				).then(() => {
					for (const target of targets()) {
						const changes = setup(target);
						for (const line of changes) print(line);
						if (target.kind === "codex" && changes.length > 0)
							print(`${target.path}: review and trust Quest's hooks with /hooks in Codex`);
					}
				}),
				() => {},
			);
		});
	command
		.command("status")
		.summary("Report whether each agent has Quest's current hooks")
		.description(
			"Report whether each agent has Quest's current hooks, and whether Codex trusts them, changing " +
				"nothing.\n\nExits 0 when every hook is current and, in Codex, trusted, and 1 otherwise.",
		)
		.action(() => settle(setupStatus(), (ok) => (ok ? 0 : 1)));
	command
		.command("remove")
		.summary("Remove Quest's hooks and timeouts")
		.description(
			"Remove Quest's hooks, and each timeout while it still holds Quest's value. Keeps every other setting " +
				"and the telemetry preferences, and prints each change.",
		)
		.action(() => {
			for (const target of targets()) for (const line of setup(target, { remove: true })) print(line);
		});
}

/** Register `quest init`. */
export function registerInit(cli: Cli): void {
	const { print, program, root } = cli;
	program
		.command("init")
		.summary("Install skill stubs, a quest root, agent pointers, and the merge driver")
		.description(
			"Install Quest in the repository at --root: a stub per skill under .claude/skills/ and .agents/skills/, " +
				"quest/README.md when missing, a `Quests: ` line in AGENTS.md (or CLAUDE.md when only that exists), a " +
				"merge=quest line in .gitattributes, and the merge.quest driver in the clone's git config. It is safe to " +
				"rerun, as after an upgrade: it refreshes the stubs nobody edited and removes those of retired skills. Your " +
				"agent's own settings are quest setup's.\n\n" +
				"Prints each path it changed, one per line, and nothing when all is current.\n\n" +
				"Exits 0 when done, 2 for invalid arguments, and 1 for other failures, such as a conflicting path, which it " +
				"names before changing anything.\n\n" +
				`${DOCS}/getting-started.md#set-it-up`,
		)
		.action(() => {
			for (const line of init(root())) print(line);
		});
}

/** Register `quest uninstall`. */
export function registerUninstall(cli: Cli): void {
	const { print, program, root } = cli;
	program
		.command("uninstall")
		.summary("Remove Quest stubs, markers, and the merge driver installed by `quest init`")
		.description(
			"Remove what quest init installed in the repository at --root: the skill stubs nobody edited, the agent " +
				"pointer lines, the .gitattributes line, and the merge driver. It never deletes the quest/ tree, the quest " +
				"binary, or the agent hooks, which quest setup remove takes out.\n\n" +
				"Prints each path it changed, one per line, and nothing when none is left.\n\n" +
				"Exits 0 when done, 2 for invalid arguments, and 1 for other failures.\n\n" +
				`${DOCS}/getting-started.md#update-or-remove-it`,
		)
		.action(() => {
			for (const line of uninstall(root())) print(line);
		});
}
