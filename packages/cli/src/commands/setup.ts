import { type Cli, DOCS } from "./cli";

/** Register `quest setup`. */
export function registerSetup(cli: Cli): void {
	const { print, program, settle, withQuestions } = cli;
	// Report each agent's hooks; for Codex, whether it trusts them.
	const setupStatus = async (): Promise<boolean> => {
		const { codexHooks, describe, listHooks } = await import("../quest/codex-hooks");
		const { hookState, targets } = await import("../quest/hooks/settings");
		const { version } = await import("../sys/version");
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
		.action(async (options: Parameters<typeof import("../telemetry/telemetry-config").setupTelemetry>[0]) => {
			const { setup, targets } = await import("../quest/hooks/settings");
			const { setupTelemetry } = await import("../telemetry/telemetry-config");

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
		.action(async () => {
			const { setup, targets } = await import("../quest/hooks/settings");

			for (const target of targets()) for (const line of setup(target, { remove: true })) print(line);
		});
}
