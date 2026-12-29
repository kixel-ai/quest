// Run one package's Bun tests with the worker budget quest test gives it, when present.
import { spawn } from "node:child_process";
import { parallelArgs } from "../packages/test-support/src/workers";

const args = process.argv.slice(2);
if (args.length === 0) throw new Error("usage: package-test.ts <package> [bun test args...]");
const child = spawn(process.execPath, ["test", ...parallelArgs(args, process.env.QUEST_WORKERS)], { stdio: "inherit" });
child.once("error", (error) => {
	throw error;
});
child.once("close", (code) => process.exit(code ?? 1));
