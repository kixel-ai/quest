// nix/node-modules-hook.sh, which quest's dev shell runs on entry to install node_modules for bun.lock, against a
// stub `bun` that logs each install and lays down what a real one would.

import { expect, test } from "bun:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { tempDir } from "../packages/test-support/src/teardown";

// The hook and the stubs are shell scripts.
const posix = process.platform !== "win32";
const HOOK = fileURLToPath(new URL("../nix/node-modules-hook.sh", import.meta.url));

/**
 * A quest checkout with no node_modules, and a PATH directory whose `bun` logs and installs, or fails on $BUN_FAIL, or
 * offline on $BUN_UNCACHED.
 */
function setup() {
	const root = tempDir();
	writeFileSync(join(root, "bun.lock"), "{ lock: 1 }\n");
	mkdirSync(join(root, "packages/cli/src"), { recursive: true });
	writeFileSync(join(root, "packages/cli/src/bin.ts"), "");
	const bin = tempDir();
	const log = join(bin, "log");
	writeFileSync(
		join(bin, "bun"),
		[
			"#!/bin/sh",
			`echo "$* in $PWD" >> '${log}'`,
			'if [ -n "$BUN_FAIL" ]; then exit 1; fi',
			// A cache missing some package, which only the network fills.
			'case "$*" in *--offline*) if [ -n "$BUN_UNCACHED" ]; then exit 1; fi ;; esac',
			"mkdir -p node_modules/commander",
			// Bun's progress, which must not reach the hook's stdout.
			"echo installed",
		].join("\n"),
		{ mode: 0o755 },
	);
	const env = { PATH: `${bin}:${process.env.PATH}`, QUEST_DEV_SHELL: root };
	return {
		root,
		bin,
		env,
		installs: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
	};
}

/** Source the hook as a dev shell entry does, reporting its status and any variable it leaks. */
const enter = (env: Record<string, string>, cwd: string) =>
	spawnSync("bash", ["-c", `. '${HOOK}'; echo "status $?"; set | grep '^quest_nm' || true`], {
		cwd,
		env,
		encoding: "utf8",
	});

test.if(posix)("installs once for each bun.lock, keeping stdout clean and leaking no variables", () => {
	const { root, env, installs } = setup();
	const first = enter(env, join(root, "packages"));
	expect(first.stdout).toBe("status 0\n");
	expect(first.stderr).toContain("installed");
	expect(installs()).toEqual([`install --frozen-lockfile --offline in ${root}`]);

	// The same lock: no install.
	expect(enter(env, root).stdout).toBe("status 0\n");
	expect(installs()).toHaveLength(1);

	// A new lock, or node_modules gone, installs again.
	writeFileSync(join(root, "bun.lock"), "{ lock: 2 }\n");
	enter(env, root);
	expect(installs()).toHaveLength(2);
	rmSync(join(root, "node_modules/commander"), { recursive: true });
	enter(env, root);
	expect(installs()).toHaveLength(3);
	enter(env, root);
	expect(installs()).toHaveLength(3);
});

test.if(posix)("a failed install warns without failing the shell and retries on the next entry", () => {
	const { root, env, installs } = setup();
	const failed = enter({ ...env, BUN_FAIL: "1" }, root);
	expect(failed.stdout).toBe("status 0\n");
	expect(failed.stderr).toContain("bun install --frozen-lockfile failed");
	expect(existsSync(join(root, "node_modules/.quest-bun.lock"))).toBe(false);
	expect(installs()).toEqual([
		`install --frozen-lockfile --offline in ${root}`,
		`install --frozen-lockfile in ${root}`,
	]);
	enter(env, root);
	expect(installs()).toHaveLength(3);
	enter(env, root);
	expect(installs()).toHaveLength(3);
});

test.if(posix)("a new lock drops the packages it no longer names, and a failed install keeps the old ones", () => {
	const { root, env } = setup();
	const stale = join(root, "node_modules/stale");
	const old = join(root, ".tmp/node_modules.old");
	enter(env, root);
	mkdirSync(stale);
	writeFileSync(join(root, "bun.lock"), "{ lock: 2 }\n");

	expect(enter({ ...env, BUN_FAIL: "1" }, root).stdout).toBe("status 0\n");
	expect(existsSync(stale)).toBe(true);
	expect(existsSync(join(root, "node_modules/commander"))).toBe(true);
	expect(readFileSync(join(root, "node_modules/.quest-bun.lock"), "utf8")).toBe("{ lock: 1 }\n");
	expect(existsSync(old)).toBe(false);

	enter(env, root);
	expect(existsSync(stale)).toBe(false);
	expect(existsSync(join(root, "node_modules/commander"))).toBe(true);
	expect(existsSync(old)).toBe(false);
});

test.if(posix)("an install killed midway still leaves the old packages to restore", () => {
	const { root, env } = setup();
	enter(env, root);
	const old = join(root, ".tmp/node_modules.old");
	// What the kill leaves: the whole tree aside, and part of a new one with no recorded lock.
	renameSync(join(root, "node_modules"), old);
	mkdirSync(join(root, "node_modules/partial"), { recursive: true });
	writeFileSync(join(root, "bun.lock"), "{ lock: 2 }\n");
	enter({ ...env, BUN_FAIL: "1" }, root);
	expect(readdirSync(join(root, "node_modules")).sort()).toEqual([".quest-bun.lock", "commander"]);
	expect(existsSync(old)).toBe(false);
});

test.if(posix)("an install Bun's cache cannot complete falls back to the network", () => {
	const { root, env, installs } = setup();
	expect(enter({ ...env, BUN_UNCACHED: "1" }, root).stdout).toBe("status 0\n");
	expect(installs()).toEqual([
		`install --frozen-lockfile --offline in ${root}`,
		`install --frozen-lockfile in ${root}`,
	]);
	enter(env, root);
	expect(installs()).toHaveLength(2);
});

test.if(posix)("leaves a checkout that is not quest's, or no checkout, alone", () => {
	const { root, env, installs } = setup();
	rmSync(join(root, "packages"), { recursive: true });
	expect(enter(env, root).stdout).toBe("status 0\n");
	const { QUEST_DEV_SHELL: _, ...outside } = env;
	expect(enter(outside, root).stdout).toBe("status 0\n");
	expect(installs()).toEqual([]);
});

test.if(posix)("concurrent entries install once", async () => {
	const { root, bin, env, installs } = setup();
	// A `flock` that reports each entry reaching the lock, so both are known to contend before it is released.
	const waits = join(bin, "waits");
	execFileSync("mkfifo", [waits]);
	const flock = execFileSync("sh", ["-c", "command -v flock"], { encoding: "utf8" }).trim();
	writeFileSync(join(bin, "flock"), `#!/bin/sh\necho wait > '${waits}'\nexec '${flock}' "$@"\n`, { mode: 0o755 });

	mkdirSync(join(root, ".tmp"));
	const holder = spawn(flock, [join(root, ".tmp/node-modules.lock"), "sh", "-c", "echo held; cat >/dev/null"], {
		stdio: ["pipe", "pipe", "inherit"],
	});
	await new Promise((resolve) => holder.stdout.once("data", resolve));

	const entries = [0, 1].map(
		() =>
			new Promise<number | null>((resolve) =>
				spawn("bash", ["-c", `. '${HOOK}'`], { cwd: root, env, stdio: "ignore" }).on("exit", resolve),
			),
	);
	// Held open for writing too, so the first entry's close is no end of input.
	expect(execFileSync("sh", ["-c", `exec 3<>'${waits}'; head -n 2 <&3`], { encoding: "utf8" })).toBe("wait\nwait\n");
	holder.stdin.end();
	expect(await Promise.all(entries)).toEqual([0, 0]);
	expect(installs()).toHaveLength(1);
});
