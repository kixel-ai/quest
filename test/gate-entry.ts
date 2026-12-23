// A Quest entry for fixtures whose run starts its own gate: `gate` admits against a ledger of the fixture's own, under
// `$XDG_STATE_HOME/ledger`, on a host with free memory, so the host's other gates
// never hold the command; every other command is the CLI's. The run starts its gates from its entry, so this override
// reaches them.
import { join } from "node:path";

import { fileHost, gate } from "../packages/cli/src/ci/gate";
import { tmpfsSize } from "../packages/cli/src/ci/gate-tmpfs";
import { main } from "../packages/cli/src/main";

const argv = process.argv.slice(2);
if (argv[0] === "gate") {
	const state = process.env.XDG_STATE_HOME;
	if (state === undefined) throw new Error("gate-entry needs XDG_STATE_HOME for its ledger");
	const host = {
		...fileHost(join(state, "ledger")),
		memory: () => Infinity,
		cpuPressure: () => null,
		pressure: () => 0,
	};
	// Leading `--metrics-out <path>` and `--tmpfs <size>`, as the CLI takes them.
	const options: { host: typeof host; metricsOut?: string; tmpfs?: number } = { host };
	let index = 1;
	for (; ; index += 2) {
		if (argv[index] === "--metrics-out") options.metricsOut = argv[index + 1];
		else if (argv[index] === "--tmpfs") options.tmpfs = tmpfsSize(argv[index + 1]!);
		else break;
	}
	process.exitCode = await gate(argv.slice(index), options);
} else {
	process.exitCode = await main(argv, {
		stdout: (text) => void process.stdout.write(text),
		stderr: (text) => void process.stderr.write(text),
		entry: [process.argv[1] ?? "", process.execPath],
	});
}
