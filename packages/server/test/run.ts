// Runs `bun test` with the arguments given, its files sharing one ClickHouse server through test/clickhouse.ts's
// sharedClickHouse: Bun loads each file afresh, so they would otherwise start one each.
//
// bun packages/server/test/run.ts --parallel=6 packages/server

import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";

import { parallelArgs } from "@kixel-ai/quest-test-support/workers";
import { POOL_SLOTS, POOL_URL, startClickHouse } from "./clickhouse";

const args = parallelArgs(process.argv.slice(2), process.env.QUEST_WORKERS);
let tests: ChildProcess | undefined;
let signalled: NodeJS.Signals | undefined;
// Stop the tests and fall through to the cleanup below, even when signalled before they start.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
	process.on(signal, () => {
		signalled ??= signal;
		tests?.kill(signal);
	});

let code = 1;
const server = await startClickHouse();
const slots = mkdtempSync(join(tmpdir(), "quest-clickhouse-slots-"));
try {
	if (signalled === undefined) {
		const child = spawn(process.execPath, ["test", ...args], {
			stdio: "inherit",
			env: { ...process.env, [POOL_URL]: server.admin.url, [POOL_SLOTS]: slots },
		});
		tests = child;
		code = await new Promise<number>((resolve, reject) => {
			child.once("error", reject);
			// A signalled child has no code: fail the run.
			child.once("close", (status) => resolve(status ?? 1));
		});
	}
} finally {
	await server.stop();
	rmSync(slots, { recursive: true, force: true });
}
process.exit(signalled === undefined ? code : 128 + constants.signals[signalled]);
