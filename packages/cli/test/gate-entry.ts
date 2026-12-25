// A Quest entry for fixtures whose run starts its own gate: `gate` admits its command on a host with free slots,
// memory, and CPUs, so the host's other gates never hold it; every other command is the CLI's. The run starts its gates from its
// entry, so this override reaches them.
import { gate, thisHost } from "../src/ci/gate";
import { main } from "../src/main";

const argv = process.argv.slice(2);
if (argv[0] === "gate") {
	const memory = () => ({ total: Infinity, available: Infinity });
	const host = { slots: thisHost.slots, idleFloor: true, memory, pressure: () => null };
	process.exitCode = await gate(argv.slice(1), { host });
} else {
	process.exitCode = await main(argv, {
		stdout: (text) => void process.stdout.write(text),
		stderr: (text) => void process.stderr.write(text),
		entry: [process.argv[1] ?? "", process.execPath],
	});
}
