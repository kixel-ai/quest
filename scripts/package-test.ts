// Run one package's Bun tests with the worker budget quest test gives it, when present.
import { spawn } from "node:child_process";

const [target, ...args] = process.argv.slice(2);
if (target === undefined) throw new Error("usage: package-test.ts <package> [bun test args...]");
const workers = process.env.QUEST_WORKERS;
const forwarded = args.map((arg) => (arg === "--parallel" && workers !== undefined ? `--parallel=${workers}` : arg));
const child = spawn(
	process.execPath,
	[
		"test",
		...(workers !== undefined && !forwarded.some((arg) => arg.startsWith("--parallel"))
			? [`--parallel=${workers}`]
			: []),
		target,
		...forwarded,
	],
	{
		stdio: "inherit",
	},
);
child.once("error", (error) => {
	throw error;
});
child.once("close", (code) => process.exit(code ?? 1));
