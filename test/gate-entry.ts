// A Quest entry for fixtures whose run starts its own gate: `gate` admits against a ledger of the fixture's own, under
// `$XDG_STATE_HOME/ledger`, on a host with measured idle CPUs and free memory, so the host's other gates and load
// never hold the command; every other command is the CLI's. The run starts its gates from its entry, so this override
// reaches them.
import { join } from "node:path";

import { fileHost, gate } from "../packages/cli/src/gate";
import { main } from "../packages/cli/src/main";

const argv = process.argv.slice(2);
if (argv[0] === "gate") {
	const state = process.env.XDG_STATE_HOME;
	if (state === undefined)
		throw new Error("gate-entry needs XDG_STATE_HOME for its ledger");
	const host = {
		...fileHost(join(state, "ledger")),
		load: () => 0,
		memory: () => Infinity,
	};
	const metricsOut = argv[1] === "--metrics-out" ? argv[2] : undefined;
	process.exitCode = await gate(argv.slice(metricsOut === undefined ? 1 : 3), {
		host,
		metricsOut,
	});
} else {
	process.exitCode = await main(argv, {
		stdout: (text) => void process.stdout.write(text),
		stderr: (text) => void process.stderr.write(text),
		entry: [process.argv[1] ?? "", process.execPath],
	});
}
