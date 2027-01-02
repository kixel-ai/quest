import { readFileSync, writeSync } from "node:fs";
import { Option } from "commander";
import { nonEmpty } from "./arguments";
import { type Cli, DOCS, UsageError } from "./cli";

/** Register `quest admit`. */
export function registerAdmit(cli: Cli): void {
	const { out, outputs, print, printJson, program, settle, warn } = cli;
	outputs.set("admit --probe", async () => (await import("../ci/probe")).hostProbeOutput);
	outputs.set("admit --rank", async () => (await import("../pr/fleet")).fleet);
	program
		.command("admit")
		.summary("Wait for room on this host to dispatch one subagent")
		.description(
			"Wait for CPU pressure to ease, and free CPUs and memory for one more agent, then claim " +
				"that room for 5 minutes, about as long as an agent takes to start its first build. Each success " +
				"admits one dispatch. Waits without a deadline, naming on stderr what holds it. Admission also pauses while a command has been queued for 10 seconds.\n\n" +
				"Keep the launching shell alive. Use your harness's background command instead of & or nohup. " +
				"Parent exit after startup or a detected SSH disconnect cancels the wait (143) and releases " +
				"an undelivered claim. A parent already gone at startup cannot be detected.\n\n" +
				"--print-lease prints the claimed lease's ID. Set it as QUEST_GATE_ADMIT_LEASE in the agent's " +
				"environment, and its first quest gate takes the claim over instead of counting beside it.\n\n" +
				"--probe claims nothing and prints a JSON snapshot of the host's platform, capacity, provider quota, " +
				"reviewer readiness, and review ladders. Its ready and reason say whether an agent fits. It exits 0 " +
				"even when none does, and fails on an invalid models.json. On an interactive Windows desktop session, " +
				"add --publish to refresh the session-native Codex sandbox readiness record that OpenSSH probes read.\n\n" +
				"--rank reads {hosts, work} as JSON and prints {ranked, excluded} as quest next --hosts does. " +
				"Use --probe for each host and a dispatch from quest next --json for work. readOnlyReview: true beside them ranks a " +
				"dispatch_review as quest next --review-hosts does.\n\n" +
				"Exits 0 once admitted, 3 when --try finds the host busy, 2 for invalid arguments, 128 plus the " +
				"signal's number once cancelled, and 1 for other failures.\n\n" +
				`${DOCS}/gate.md#admit-agents`,
		)
		.option("--try", "Exit 3 when busy instead of waiting")
		.option("--print-lease", "Print the claimed lease's ID once admitted")
		.addOption(
			new Option("--probe", "Print host capacity as JSON without claiming room").conflicts(["try", "printLease"]),
		)
		.addOption(
			new Option(
				"--publish",
				"Publish interactive Windows session readiness for SSH probes (requires --probe)",
			).conflicts(["try", "printLease", "rank"]),
		)
		.addOption(
			new Option("--rank <file>", "Rank hosts for one dispatch from this JSON (- for stdin)")
				.argParser(nonEmpty)
				.conflicts(["try", "probe", "printLease", "publish"]),
		)
		.action(
			async (options: { try?: boolean; printLease?: boolean; probe?: boolean; publish?: boolean; rank?: string }) => {
				const { admission, processAdmission } = await import("../ci/admission");
				const { hostProbe, hostProbeOutput } = await import("../ci/probe");
				const { fleet, rankWork } = await import("../pr/fleet");
				const { cancelled, interrupts } = await import("../sys/interrupt");

				if (options.publish && !options.probe) throw new UsageError("--publish requires --probe");
				if (options.rank !== undefined) {
					printJson(fleet, rankWork(readFileSync(options.rank === "-" ? 0 : options.rank, "utf8")));
					return;
				}
				if (options.probe) {
					settle(hostProbe(process.env, { publish: options.publish, warn }), (probe) =>
						printJson(hostProbeOutput, probe),
					);
					return;
				}
				const { watchCaller } = await import("../sys/admit-caller");
				const cancel = interrupts();
				async function dispatch() {
					const disconnected = (error: unknown) =>
						["EPIPE", "ECONNRESET"].includes((error as NodeJS.ErrnoException)?.code ?? "");
					function brokenNotice(error: NodeJS.ErrnoException) {
						if (!disconnected(error)) throw error;
						if (caller.stderr) cancel.stop("SIGTERM");
					}
					const deps = processAdmission(process.env, (text) => {
						try {
							if (out.entry) writeSync(2, `quest: ${text}\n`);
							else warn(text);
						} catch (error) {
							brokenNotice(error as NodeJS.ErrnoException);
						}
					});
					const caller = watchCaller(cancel, !!options.try);
					deps.checkCaller = caller.check;
					// Cleanup and metrics may also warn after the peer has closed stderr.
					process.stderr.on("error", brokenNotice);
					try {
						const lease = await admission.admit(deps, cancel.signal, { tryOnly: options.try });
						if (lease === false) {
							cancel.signal.throwIfAborted();
							return 3;
						}
						try {
							// Reporting a wait can yield after the claim. Check again just before delivery.
							caller.check();
							if (options.printLease) {
								// The usual stdout stream tolerates EPIPE. A lease needs a checked write.
								if (!out.entry) print(lease);
								else if (process.stdout.destroyed || writeSync(1, `${lease}\n`) !== lease.length + 1)
									throw new Error("could not deliver admission lease");
							}
							return 0;
						} catch (error) {
							deps.ledger.release(lease);
							if (!cancel.signal.aborted && !disconnected(error))
								deps.notice(`cannot deliver admission lease: ${String(error)}`);
							cancel.stop("SIGTERM");
							return cancelled(cancel.signal);
						}
					} catch (error) {
						if (cancel.signal.aborted) return cancelled(cancel.signal);
						throw error;
					} finally {
						process.stderr.off("error", brokenNotice);
						caller.close();
						deps.ledger.close();
					}
				}
				settle(dispatch().finally(cancel.close), (code) => code);
			},
		);
}
