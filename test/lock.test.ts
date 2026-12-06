import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";

import { lockFile } from "../packages/cli/src/lock";
import { waitFor } from "./stubs";

test("a lock refuses a second holder until released, and a killed holder leaves none behind", async () => {
	const dir = mkdtempSync(join(tmpdir(), "quest-lock-"));
	try {
		const path = join(dir, "branch '100%'.lock");
		const release = await lockFile(path);
		expect(release).not.toBeNull();
		expect(await lockFile(path)).toBeNull();
		await release!();
		// Released means free at once, not once the holder gets around to exiting.
		const again = await lockFile(path);
		expect(again).not.toBeNull();
		await again!();
		// A holder killed by SIGKILL runs no cleanup; the kernel drops its lock once its locker sees our pipe close.
		const holder = spawn(
			process.execPath,
			[
				"-e",
				`const { lockFile } = await import(${JSON.stringify(join(import.meta.dirname, "../packages/cli/src/lock.ts"))}); await lockFile(${JSON.stringify(path)}); console.log("held"); setInterval(() => {}, 1e6);`,
			],
			{ stdio: ["ignore", "pipe", "inherit"] },
		);
		const exited = new Promise<void>((done) =>
			holder.once("close", () => done()),
		);
		try {
			await new Promise<void>((done, reject) => {
				holder.stdout.once("data", () => done());
				holder.once("error", reject);
				holder.once("close", (code) =>
					reject(
						new Error(`the holder exited without acquiring its lock: ${code}`),
					),
				);
			});
			expect(await lockFile(path)).toBeNull();
		} finally {
			holder.kill("SIGKILL");
			await exited;
		}
		if (process.platform === "win32") {
			// The exclusive Windows handle has no blocking acquisition API.
			await waitFor(
				async () => {
					const after = await lockFile(path);
					expect(after).not.toBeNull();
					await after!();
				},
				{ timeout: 10_000 },
			);
		} else {
			const [tool, ...flags] =
				process.platform === "darwin"
					? ["lockf", "-k", "-t", "10"]
					: ["flock", "--timeout", "10"];
			expect(spawnSync(tool!, [...flags, path, "true"]).status).toBe(0);
			const after = await lockFile(path);
			expect(after).not.toBeNull();
			await after!();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
