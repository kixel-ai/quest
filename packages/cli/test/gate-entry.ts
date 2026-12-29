// A Quest entry for fixtures whose run gates its own tasks: they are admitted as on a host with free memory and CPUs, so the
// host's other gates never hold them, given that QUEST_GATE_PRIORITY=1 passes the slots.
import { thisHost } from "../src/ci/gate";
import { main } from "../src/main";

thisHost.memory = () => ({ total: Infinity, available: Infinity });
thisHost.pressure = () => null;
thisHost.memoryPressure = () => null;
process.exitCode = await main(process.argv.slice(2), {
	stdout: (text) => void process.stdout.write(text),
	stderr: (text) => void process.stderr.write(text),
	entry: [process.argv[1] ?? "", process.execPath],
});
