import { GATE_OPTIONS, gateBoundary, questCommand } from "@kixel-ai/quest-core/wrappers";
import { byteSize, gateTimeout, positiveInteger } from "./arguments";
import { type Cli, DOCS, UsageError } from "./cli";

/** How each of `quest gate`'s options reads its value. */
const GATE_PARSERS: Record<keyof typeof GATE_OPTIONS, (value: string) => unknown> = {
	timeout: gateTimeout,
	cpus: positiveInteger("cpus"),
	memory: byteSize,
	tail: positiveInteger("tail"),
};

/** Register `quest gate`. */
export function registerGate(cli: Cli): void {
	const { argv, outputs, printJson, program, settle } = cli;
	outputs.set("gate status", async () => (await import("../ci/probe")).hostProbeOutput);
	const registered = program
		.command("gate")
		.summary("Run a CPU-heavy command once this host has room")
		.description(
			"Run a CPU-heavy command once this host has free CPUs, enough available memory, and no CPU saturation, passing through " +
				"its streams and exit status, then stop everything it left running. Defaults are 4 CPUs and up to 4 GiB " +
				"of memory. A learned peak can raise the memory. Set either explicitly with --cpus or --memory. Gate by CPU, " +
				"not run time: leave model calls such as quest review, servers, and formatters out. Inside another " +
				"gate, one command at a time runs on that gate's reservation, at once, and any beside it waits for " +
				"room of its own or for its turn.\n\n" +
				"`quest gate status` prints what `quest admit --probe` does. `quest gate -- status` runs an " +
				"executable named status.\n\n" +
				"Over SSH, gate the remote command last on its own non-pty connection: `ssh -S none host 'cd <dir> " +
				"&& exec quest gate <command>'`, without exec in cmd.exe or PowerShell.\n\n" +
				"QUEST_GATE_CPUS is set inside the admitted command to its effective reserved CPU count; expand it " +
				"inside the command (e.g. `quest gate --cpus 8 sh -c 'make -j\"$QUEST_GATE_CPUS\"'`). " +
				"QUEST_GATE_PRIORITY=1 puts a check that lands PRs past the queue, waiting only for memory.\n\n" +
				"Exits with the command's status, 3 when --memory exceeds the host's usable memory, 124 at the " +
				"deadline, or 128 plus the signal's number once cancelled.\n\n" +
				`${DOCS}/gate.md`,
		)
		.argument("<command>", "Executable to run, or status")
		.argument("[args...]", "Arguments forwarded verbatim")
		.action(
			async (
				command: string,
				args: string[],
				options: { timeout?: number; cpus?: number; memory?: number; tail?: number },
			) => {
				const { gate } = await import("../ci/gate");
				const { hostProbe, hostProbeOutput } = await import("../ci/probe");

				if (gateBoundary(questCommand(argv), 1) === null) {
					if (args.length || Object.keys(options).length)
						throw new UsageError("gate status takes no arguments; it prints what quest admit --probe does");
					settle(hostProbe(process.env), (probe) => printJson(hostProbeOutput, probe));
					return;
				}
				settle(gate([command, ...args], options), (code) => code);
			},
		);
	for (const [name, { value, description }] of Object.entries(GATE_OPTIONS))
		registered.option(`--${name} <${value}>`, description, GATE_PARSERS[name as keyof typeof GATE_OPTIONS]);
}
