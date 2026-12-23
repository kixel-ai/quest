// The commands that install, configure, upgrade, and remove Quest.

import { codexHooks, describe, describeObservation, listHooks, probe, probeOk } from "../quest/codex-hooks";
import { hookState, setup, targets } from "../quest/hooks";
import { init, uninstall } from "../quest/setup";
import { installation, upgrade } from "../sys/upgrade";
import { version } from "../sys/version";
import { setupTelemetry } from "../telemetry/telemetry-config";
import { skipRoot } from "./arguments";
import { type Cli, DOCS, UsageError } from "./cli";

/** Register `quest upgrade`. */
export function registerUpgrade(cli: Cli): void {
	const { argv, out, print, program, settle } = cli;
	// Let upgrade own --version <tag> without changing global option parsing for other commands.
	if (argv[skipRoot(argv, 0)] === "upgrade") program.enablePositionalOptions();
	program
		.command("upgrade")
		.description("Update a standalone Quest installation from verified GitHub Releases")
		.option("--version <tag>", "Select a release tag (default: latest)")
		.option("--check", "Report the target version and flag downgrades without installing")
		.action((options: { version?: string; check?: boolean }) => {
			settle(upgrade(options, installation(out.entry ?? [process.argv[1], process.execPath])), print);
		});
}

type SetupOptions = Parameters<typeof setupTelemetry>[0] & {
	remove?: boolean;
	status?: boolean;
	probe?: boolean;
};

/** Register `quest setup`. */
export function registerSetup(cli: Cli): void {
	const { print, program, settle, withQuestions } = cli;
	// Report each agent's hooks; for Codex, whether it trusts them, and with `probe`, whether they ran in a fresh turn.
	const setupStatus = async (wantProbe: boolean): Promise<boolean> => {
		let ok = true;
		const found = targets();
		const codex = found.find((target) => target.kind === "codex");
		if (wantProbe && codex === undefined)
			throw new UsageError("--probe needs Codex's home directory ($CODEX_HOME, else ~/.codex)");
		for (const target of found) {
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
		if (wantProbe && codex !== undefined) {
			const observed = await probe(process.env, codex.path);
			print(`Codex probe: ${describeObservation("SessionStart", observed.sessionStart)}`);
			print(`Codex probe: ${describeObservation("PreToolUse", observed.preToolUse)}`);
			if (!probeOk(observed)) ok = false;
		}
		return ok;
	};
	program
		.command("setup")
		.summary("Configure your own Claude Code, Codex, and Antigravity settings for quest work")
		.description(
			"Configure your own Claude Code, Codex, and Antigravity settings for quest work, touching no " +
				"repository: hooks that load quest context, block calls that break its checked rules, and record " +
				"sessions, and Claude Code's Bash timeouts. Keeps every other setting and prints each change. Rerun " +
				"it after upgrading, and trust Codex's hooks through /hooks when it asks. `quest` must be on the " +
				"PATH the agent starts with.\n\n" +
				"Decision uploads (--decisions) and host metrics (--host-metrics: gated runs, admission waits, and " +
				"cache savings) are off until you enable them; on a terminal, setup asks about unset host metrics. " +
				"The hooks send session records whenever an ingest server and token are configured, whatever these " +
				"are set to.\n\n" +
				"--status exits 1 unless every hook is current, trusted, and, with --probe, ran.\n\n" +
				`${DOCS}/agents.md#configure-your-agent`,
		)
		.option("--decisions", "Enable decision record uploads to the ingest server on this host")
		.option("--no-decisions", "Disable decision record uploads to the ingest server on this host")
		.option("--host-metrics", "Enable host metrics on this host")
		.option("--no-host-metrics", "Disable host metrics and delete their pending local data")
		.option("--reconfigure", "On a terminal, ask about telemetry preferences again")
		.option("--remove", "Remove Quest's hooks, and each timeout while it still holds Quest's value")
		.option(
			"--status",
			"Change nothing; report whether each agent has Quest's current hooks, and whether Codex trusts them",
		)
		.option(
			"--probe",
			"With --status, run one short Codex turn and report whether its SessionStart and PreToolUse hooks ran",
		)
		.action((options: SetupOptions) => {
			if (options.probe && !options.status) throw new UsageError("--probe needs --status");
			if (options.status) {
				const { status: _, probe: wantProbe, ...rest } = options;
				if (Object.values(rest).some((value) => value !== undefined))
					throw new UsageError("--status changes nothing; give it no other option but --probe");
				return settle(setupStatus(wantProbe === true), (ok) => (ok ? 0 : 1));
			}
			const hooks = () => {
				for (const target of targets()) {
					const changes = setup(target, options);
					for (const line of changes) print(line);
					if (target.kind === "codex" && changes.length > 0 && !options.remove)
						print(`${target.path}: review and trust Quest's hooks with /hooks in Codex`);
				}
			};
			if (options.remove) return hooks();
			// Telemetry goes first, so a malformed settings file cannot keep an opt-out from taking effect.
			settle(
				withQuestions((ask) =>
					setupTelemetry(options, {
						env: process.env,
						ask: process.stdin.isTTY ? ask : undefined,
						say: print,
					}),
				).then(hooks),
				() => {},
			);
		});
}

/** Register `quest init`. */
export function registerInit(cli: Cli): void {
	const { print, program, root, theme } = cli;
	program
		.command("init")
		.description("Install skill stubs, a quest root, agent pointers, and the merge driver")
		.action(() => {
			const changes = init(root());
			for (const line of theme ? theme.init(changes) : changes) print(line);
		});
}

/** Register `quest uninstall`. */
export function registerUninstall(cli: Cli): void {
	const { print, program, root, theme } = cli;
	program
		.command("uninstall")
		.description("Remove Quest stubs, markers, and the merge driver installed by `quest init`")
		.action(() => {
			const changes = uninstall(root());
			for (const line of theme ? theme.uninstall(changes) : changes) print(line);
		});
}
