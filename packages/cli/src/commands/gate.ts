// `quest gate`: run a CPU-heavy command, or admit an agent, once the host has room.

import { gateBoundary, questCommand } from "@kixel-ai/quest-core/wrappers";
import { Option } from "commander";
import { gateTimeout } from "./arguments";
import { type Cli, DOCS, UsageError } from "./cli";

/** Register `quest gate`. */
export function registerGate(cli: Cli): void {
	const { argv, outcome, outputs, printJson, program, settle, warn } = cli;
	const probeOutput = async () => (await import("../ci/probe")).hostProbeOutput;
	outputs.set("gate status", probeOutput);
	outputs.set("gate admit --probe", probeOutput);
	program
		.command("gate")
		.summary("Run a CPU-heavy command or admit an agent")
		.description(
			"Run a CPU-heavy command once this host has a free slot, enough available memory, and no CPU saturation, " +
				"passing through its streams and exit status, then stop everything it left running. The host's CPUs and memory set " +
				"the slots and the memory floor, with nothing to configure. Gate by CPU, not run time: leave model " +
				"calls such as quest review, servers, and formatters out. A nested gate runs at once.\n\n" +
				"`quest gate admit` waits for room to dispatch one subagent; --try exits 3 when busy instead, and " +
				"--probe prints host capacity and reviewer readiness as JSON without reserving. `quest gate status` " +
				"is `quest gate admit --probe`, whose fields `quest schema gate status` prints. `quest gate -- <command>` runs an executable named admit or status.\n\n" +
				"Over SSH, gate the remote command last on its own non-pty connection: `ssh -S none host 'cd <dir> " +
				"&& exec quest gate <command>'`, without exec in cmd.exe or PowerShell.\n\n" +
				"QUEST_GATE_PRIORITY=1 puts a check that lands PRs past the queue, waiting only for memory.\n\n" +
				"Exits with the command's status, 124 at the deadline, or 128 plus the signal's number once " +
				"cancelled.\n\n" +
				`${DOCS}/gate.md`,
		)
		.option(
			"--timeout <duration>",
			"Time from admission, such as 90m, 2h, or 250ms (default: 55m; none for a nested gate)",
			gateTimeout,
		)
		.option("--try", "With admit, exit 3 when busy instead of waiting")
		.addOption(new Option("--probe", "With admit, print capacity JSON without reserving").conflicts("try"))
		.argument("<command>", "Executable to run, admit to wait for room for a subagent, or status")
		.argument("[args...]", "Arguments forwarded verbatim")
		.action(async (command: string, args: string[], options: { timeout?: number; try?: boolean; probe?: boolean }) => {
			if (gateBoundary(questCommand(argv), 1) === null) {
				const status = command === "status";
				if (status && (args.length || Object.keys(options).length))
					throw new UsageError("gate status takes no arguments; it prints what gate admit --probe does");
				if (args.length || options.timeout !== undefined)
					throw new UsageError("gate admit accepts only --try or --probe");
				if (status || options.probe) {
					const { hostProbe, hostProbeOutput } = await import("../ci/probe");
					settle(hostProbe(process.env), (probe) => printJson(hostProbeOutput, probe));
					return;
				}
				const { admission, processAdmission } = await import("../ci/admission");
				const { cancelled, interrupts } = await import("../sys/interrupt");
				const deps = processAdmission(process.env, warn);
				const cancel = interrupts();
				outcome.pending = admission
					.admit(deps, cancel.signal, { tryOnly: options.try })
					.then(
						(admitted) => (admitted ? 0 : 3),
						(error: unknown) => {
							if (cancel.signal.aborted) return cancelled(cancel.signal);
							warn(error instanceof Error ? error.message : String(error));
							return 1;
						},
					)
					.finally(cancel.close);
				return;
			}
			if (options.probe) throw new UsageError("--probe requires gate admit");
			if (options.try) throw new UsageError("--try requires gate admit");
			const { gate } = await import("../ci/gate");
			outcome.pending = gate([command, ...args], options).catch((error: unknown) => {
				warn(error instanceof Error ? error.message : String(error));
				return 1;
			});
		});
}
