import { type Cli, DOCS } from "./cli";

/** Register `quest setup`. */
export function registerSetup(cli: Cli): void {
	const { print, program, settle, warn, withQuestions } = cli;
	const discover = async () => {
		const { targets } = await import("../quest/hooks/settings");
		const { codexPathDiagnostic, which } = await import("../sys/program");
		if (which("quest", process.env) === undefined)
			warn("quest is not on PATH. Add it to the PATH your agent uses so hooks can run.");
		const codexPath = codexPathDiagnostic(process.env);
		if (codexPath !== undefined) warn(codexPath.message);
		const found = targets();
		if (found.length === 0) print("No agents found. Start claude, codex, or agy, then run `quest setup`.");
		return found;
	};
	// Report each agent's hooks and, when the CLI is available, Codex's trust.
	const setupStatus = async (): Promise<boolean> => {
		const { codexHooks, describe, listHooks } = await import("../quest/codex-hooks");
		const { hookState } = await import("../quest/hooks/settings");
		const { which, whyMissing } = await import("../sys/program");
		const { version } = await import("../sys/version");
		const found = await discover();
		let ok = found.length > 0;
		for (const target of found) {
			if (target.kind === "codex" && which("codex", process.env) !== undefined) {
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
			if (state === "current" && target.kind === "codex")
				print(
					`Codex hooks are installed in ${target.path}, but their trust is unverified: ${whyMissing("codex", process.env)}. Run /hooks in Codex.`,
				);
			else if (state === "current") print(`${target.name}: ${target.path} holds Quest's hooks`);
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
				"enable them. With an ingest server configured, terminal setup asks for your preference once. " +
				"The hooks send session records " +
				"whenever an ingest server and token are configured, whatever this is set to.\n\n" +
				`${DOCS}/agents.md#configure-your-agent`,
		)
		.option("--host-metrics", "Enable host metrics on this host")
		.option("--no-host-metrics", "Disable host metrics and delete their pending local data")
		.option("--reconfigure", "On a terminal, ask about telemetry preferences again")
		.action(async (options: Parameters<typeof import("../telemetry/telemetry-config").setupTelemetry>[0]) => {
			const { setup } = await import("../quest/hooks/settings");
			const { setupTelemetry } = await import("../telemetry/telemetry-config");

			// Telemetry goes first, so a malformed settings file cannot keep an opt-out from taking effect.
			settle(
				withQuestions((ask) =>
					setupTelemetry(options, {
						env: process.env,
						ask: process.stdin.isTTY ? ask : undefined,
						say: print,
					}),
				).then(async () => {
					for (const target of await discover()) {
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
			"Check the hooks of each detected agent without changing them. When codex is found, also check whether " +
				"it trusts them. Otherwise, verify trust with /hooks in Codex.\n\n" +
				"Exits 0 if all checks pass, or 1 if any fail or no agent is detected.",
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
