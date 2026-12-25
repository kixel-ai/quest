import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stubEnv, waitFor } from "@kixel-ai/quest-test-support/stubs";
import { tempDir } from "@kixel-ai/quest-test-support/teardown";
import { lockFile } from "../src/sys/lock";
import { pathExecutable } from "../src/sys/program";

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
				`const { lockFile } = await import(${JSON.stringify(join(import.meta.dirname, "../src/sys/lock.ts"))}); await lockFile(${JSON.stringify(path)}); console.log("held"); setInterval(() => {}, 1e6);`,
			],
			{ stdio: ["ignore", "pipe", "inherit"] },
		);
		const exited = new Promise<void>((done) => holder.once("close", () => done()));
		try {
			await new Promise<void>((done, reject) => {
				holder.stdout.once("data", () => done());
				holder.once("error", reject);
				holder.once("close", (code) => reject(new Error(`the holder exited without acquiring its lock: ${code}`)));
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
				process.platform === "darwin" ? ["lockf", "-k", "-t", "10"] : ["flock", "--timeout", "10"];
			expect(spawnSync(tool!, [...flags, path, "true"]).status).toBe(0);
			const after = await lockFile(path);
			expect(after).not.toBeNull();
			await after!();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// Any host's /bin/sh may run Bash outside POSIX mode, as NixOS-WSL's wrapper does, so the holder's shell must not see
// the startup files a caller's BASH_ENV or ENV names. A locker on PATH records what the holder inherits.
test.skipIf(process.platform === "win32")(
	"a lock's holder inherits none of the caller's variables but PATH",
	async () => {
		const dir = tempDir();
		const tool = process.platform === "darwin" ? "lockf" : "flock";
		const real = pathExecutable(tool, process.env, process.platform);
		if (real === undefined) throw new Error(`${tool} is not installed`);
		const seen = join(dir, "env");
		writeFileSync(join(dir, tool), `#!/bin/sh\nenv > '${seen}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
		stubEnv("PATH", `${dir}:${process.env.PATH}`);
		stubEnv("BASH_ENV", join(dir, "startup"));
		stubEnv("ENV", join(dir, "startup"));
		stubEnv("QUEST_LOCK_CALLER", "caller");
		const release = await lockFile(join(dir, "held.lock"));
		await release!();
		const names = readFileSync(seen, "utf8")
			.split("\n")
			.map((line) => line.split("=", 1)[0]);
		expect(names).toContain("PATH");
		for (const name of ["BASH_ENV", "ENV", "QUEST_LOCK_CALLER"]) expect(names).not.toContain(name);
	},
);
