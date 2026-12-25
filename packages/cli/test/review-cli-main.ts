// The entry point of the script that runs a fake reviewer CLI as a process of its own.

import { readFileSync } from "node:fs";
import { CLIS } from "./review-clis";

/** Which CLI to be, set as the script is bundled. */
declare const FAKE_CLI: string;

const hang = () => new Promise<never>(() => setInterval(() => {}, 1000));
void CLIS[FAKE_CLI]!({
	argv: process.argv.slice(2),
	stdin: readFileSync(0, "utf8"),
	env: process.env,
	cwd: process.cwd(),
	out: (line) => console.log(line),
	err: (line) => console.error(line),
	exit: (code) => process.exit(code),
	die: (signal) => {
		process.kill(process.pid, signal);
		return hang();
	},
	hang,
});
