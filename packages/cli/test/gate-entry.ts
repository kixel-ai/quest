// A Quest entry for fixtures whose run starts its own gate: `gate` admits against a ledger of the fixture's own, under
// `$XDG_STATE_HOME/ledger`, on a host with free memory, so the host's other gates
// never hold the command; every other command is the CLI's. The run starts its gates from its entry, so this override
// reaches them.
import { join } from "node:path";

import { fileHost, gate } from "../src/ci/gate";
import { tmpfsSize } from "../src/ci/gate-tmpfs";
import { main } from "../src/main";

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
	// A leading `--tmpfs <size>`, as the CLI takes it.
	const capped = argv[1] === "--tmpfs";
	process.exitCode = await gate(argv.slice(capped ? 3 : 1), { host, tmpfs: capped ? tmpfsSize(argv[2]!) : undefined });
} else {
	process.exitCode = await main(argv, {
		stdout: (text) => void process.stdout.write(text),
		stderr: (text) => void process.stderr.write(text),
		entry: [process.argv[1] ?? "", process.execPath],
	});
}
