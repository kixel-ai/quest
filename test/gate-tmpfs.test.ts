import { expect, test } from "bun:test";
import { type ChildProcessByStdio, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readlinkSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { admit, alive, fileHost, type Host, RAMP_MS } from "../packages/cli/src/ci/gate";
import { fileRuns, runsDirectory } from "../packages/cli/src/ci/gate-runs";
import { privateTmpfs, tmpfsSize } from "../packages/cli/src/ci/gate-tmpfs";
import { argumentBoundary } from "../packages/cli/src/commands/arguments";
import { tempDir } from "./fixture";

const GiB = 2 ** 30;
const MiB = 2 ** 20;
const linux = process.platform === "linux";

test("a tmpfs size takes binary units, and anything else fails", () => {
	expect(tmpfsSize("4096")).toBe(4096);
	expect(tmpfsSize("512M")).toBe(512 * MiB);
	expect(tmpfsSize("8g")).toBe(8 * GiB);
	for (const bad of ["", "0", "1.5G", "-1M", "8GB", "1P"]) expect(() => tmpfsSize(bad)).toThrow();
});

test("a private tmpfs fails loudly off Linux", () => {
	expect(() => privateTmpfs(MiB, "darwin")).toThrow("--tmpfs needs Linux");
});

test("gate consumes its own --tmpfs value before the command", () => {
	expect(argumentBoundary(["gate", "--tmpfs", "1M", "ls", "--tmpfs", "2M"])).toEqual([
		"gate",
		"--tmpfs",
		"1M",
		"--",
		"ls",
		"--tmpfs",
		"2M",
	]);
	expect(argumentBoundary(["gate", "--tmpfs=1M", "ls"])).toEqual(["gate", "--tmpfs=1M", "--", "ls"]);
});

/** A real ledger with the memory, filled tmpfs, and clock the test sets; any wait rejects with its reason. */
function testHost(state: { now: number; memory: number; filled: Record<string, number> }): Host {
	return {
		...fileHost(tempDir(), () => state.now),
		memory: () => state.memory,
		idleFloor: true,
		cpuPressure: () => null,
		pressure: () => 0,
		tmpfsUsed: (group) => state.filled[group] ?? 0,
		sleep: async () => {
			throw new Error("waited");
		},
	};
}

/** Whether a caller starts at once, else what it waited on. */
async function atOnce(host: Host, options: Parameters<typeof admit>[3]): Promise<string> {
	let reason = "";
	try {
		await admit({ cpu: 8, memory: 16 * GiB }, host, new AbortController().signal, {
			...options,
			waiting: (wait) => (reason = wait.reason),
		});
		return "started";
	} catch (error) {
		if ((error as Error).message !== "waited") throw error;
		return reason;
	}
}

test("a tmpfs cap adds to the memory charge, and stays claimed until filled", async () => {
	const state = {
		now: 0,
		memory: 10 * GiB,
		filled: {} as Record<string, number>,
	};
	const host = testHost(state);
	const group = "quest-gate-a.scope";
	expect(
		await atOnce(host, {
			charge: { cpu: 1, memory: GiB },
			tmpfs: 4 * GiB,
			group,
		}),
	).toBe("started");
	const ledger = host.ledger();
	const entry = ledger.admissions[0]!;
	expect(entry).toMatchObject({ memory: 5 * GiB, tmpfs: 4 * GiB, group });

	// Past its ramp, the command has filled 1 GiB, which available memory already shows; the other 3 GiB stay claimed.
	state.now = RAMP_MS + 1;
	// Simulate hold's refresh so the admission stays live on Windows, where process start times are unknown.
	expect(host.publish(ledger, [{ ...entry, seen: state.now }])).toBe(true);
	state.filled[group] = GiB;
	const big = { charge: { cpu: 1, memory: 8 * GiB } };
	expect(await atOnce(host, big)).toBe("memory");
	// Once full, its pages count once, in available memory, and nothing more is claimed.
	state.filled[group] = 4 * GiB;
	expect(await atOnce(host, big)).toBe("started");
});

test("an idle queue's head has its recorded peak cut to one command's memory, but never its tmpfs cap", async () => {
	const state = { now: 0, memory: 7 * GiB, filled: {} };
	// One command's memory on 16 GiB is 4 GiB, so the head needs 4 GiB plus its 4 GiB cap.
	const options = {
		charge: { cpu: 1, memory: 64 * GiB },
		tmpfs: 4 * GiB,
		group: "quest-gate-b.scope",
	};
	expect(await atOnce(testHost(state), options)).toBe("memory");
	state.memory = 8 * GiB;
	expect(await atOnce(testHost(state), options)).toBe("started");
});

test("a tmpfs cap that leaves less than one command's memory fails before admission", async () => {
	const host = testHost({ now: 0, memory: Infinity, filled: {} });
	// One command's memory on 16 GiB is 4 GiB, so an idle head with a 13 GiB cap would need 17 GiB and never start.
	await expect(atOnce(host, { tmpfs: 13 * GiB })).rejects.toThrow("leaves less than one command's");
	expect(host.ledger().admissions).toEqual([]);
	expect(await atOnce(host, { tmpfs: 12 * GiB })).toBe("started");
});

const entry = fileURLToPath(new URL("gate-entry.ts", import.meta.url));

/**
 * An outermost gate, or a nested one if `nested`, admitted against a ledger of its own under `state`, which also holds
 * its run cache, running `script` in `sh`, optionally on a tmpfs.
 */
function gated(
	script: string,
	tmpfs?: string,
	state = tempDir(),
	nested = false,
): ChildProcessByStdio<Writable, Readable, Readable> {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		XDG_STATE_HOME: state,
		XDG_CACHE_HOME: state,
	};
	delete env.QUEST_UNITS;
	if (nested) env.QUEST_GATE_ADMITTED = "1";
	else delete env.QUEST_GATE_ADMITTED;
	delete env.QUEST_GATE_PRIORITY;
	delete env.QUEST_GATE_TMPFS;
	const options = tmpfs === undefined ? [] : ["--tmpfs", tmpfs];
	return spawn(process.execPath, ["--no-env-file", entry, "gate", ...options, "/bin/sh", "-c", script], {
		env,
		stdio: ["pipe", "pipe", "pipe"],
	});
}

/** The gate's exit status, stdout, and stderr. */
async function finished(child: ChildProcessByStdio<Writable, Readable, Readable>) {
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => (stdout += chunk));
	child.stderr.on("data", (chunk) => (stderr += chunk));
	const [code, signal] = await once(child, "close");
	return { code: code ?? signal, stdout, stderr };
}

/** The first line `child` prints. */
async function firstLine(child: ChildProcessByStdio<Writable, Readable, Readable>): Promise<string> {
	const lines = createInterface({ input: child.stdout });
	const [line] = await once(lines, "line");
	lines.close();
	return line as string;
}

const uid = process.getuid?.();
const gid = process.getgid?.();

test.if(linux)("a gated command runs on its own tmpfs of the cap as the caller", async () => {
	const script =
		'T=$QUEST_GATE_TMPFS; touch "$T/f" && id -u && id -g && stat -f -c %T "$T" && ' +
		'stat -c "%u %g %a" "$T" && stat -c "%u %g" "$T/f" && df -B1 --output=size "$T" | tail -n 1 | tr -d " " && echo "$T"';
	const { code, stdout, stderr } = await finished(gated(script, "1M"));
	expect(code, stderr).toBe(0);
	const lines = stdout.trim().split("\n");
	expect(lines.slice(0, -1)).toEqual([`${uid}`, `${gid}`, "tmpfs", `${uid} ${gid} 700`, `${uid} ${gid}`, `${MiB}`]);
	// The directory the tmpfs was mounted over is gone with it.
	expect(existsSync(lines.at(-1)!)).toBe(false);
});

test.if(linux)("a command filling its tmpfs gets ENOSPC without touching another's", async () => {
	const fifo = join(tempDir(), "go");
	execFileSync("mkfifo", [fifo]);
	const other = gated(
		`T=$QUEST_GATE_TMPFS; head -c ${MiB / 2} /dev/zero >"$T/b" && echo ready && read _ <"${fifo}" && ` +
			'ls -A "$T" && stat -c %s "$T/b"',
		"1M",
	);
	const otherDone = finished(other);
	expect(await firstLine(other)).toBe("ready");
	const full = await finished(
		gated(`head -c ${2 * MiB} /dev/zero >"$QUEST_GATE_TMPFS/a"; e=$?; ls -A "$QUEST_GATE_TMPFS"; exit $e`, "1M"),
	);
	expect(full.code).not.toBe(0);
	expect(full.stderr).toContain("No space left on device");
	expect(full.stdout.trim()).toBe("a");
	// Opening the FIFO blocks until the other command reads it, which it already waits to do.
	await writeFile(fifo, "\n");
	const { code, stdout, stderr } = await otherDone;
	expect(code, stderr).toBe(0);
	expect(stdout.trim().split("\n").slice(-2)).toEqual(["b", `${MiB / 2}`]);
});

/** Whether process `pid` still runs in mount namespace `ns`, which only the gated command's processes hold. */
const holds = (pid: number, ns: string) => {
	try {
		return alive(pid) && readlinkSync(`/proc/${pid}/ns/mnt`) === ns;
	} catch {
		return false;
	}
};

for (const how of ["exits", "is cancelled"] as const)
	test.if(linux)(`a command that ${how} leaves no process holding its tmpfs, nor its directory`, async () => {
		// A descendant left behind would keep the namespace, and with it the tmpfs and its memory.
		const end = how === "exits" ? "exit 0" : "wait";
		const child = gated(
			`head -c ${MiB / 2} /dev/zero >"$QUEST_GATE_TMPFS/x"; sleep 1000 & ` +
				`echo "$! $(readlink /proc/$!/ns/mnt) $QUEST_GATE_TMPFS"; ${end}`,
			"1M",
		);
		const done = finished(child);
		const [pid, ns, path] = (await firstLine(child)).split(" ");
		if (how === "is cancelled") child.kill("SIGTERM");
		const { code, stderr } = await done;
		expect(code, stderr).toBe(how === "exits" ? 0 : 143);
		expect(ns).not.toBe(readlinkSync("/proc/self/ns/mnt"));
		expect(holds(Number(pid), ns!)).toBe(false);
		expect(existsSync(path!)).toBe(false);
	});

test.if(linux)("a command not opted in runs in the caller's namespace without a tmpfs", async () => {
	const { code, stdout, stderr } = await finished(
		// biome-ignore lint/suspicious/noTemplateCurlyInString: a shell expansion
		gated('echo "${QUEST_GATE_TMPFS-unset} $(readlink /proc/self/ns/mnt) $(id -u)"'),
	);
	expect(code, stderr).toBe(0);
	expect(stdout.trim()).toBe(`unset ${readlinkSync("/proc/self/ns/mnt")} ${uid}`);
});

test.if(linux)("a run on a tmpfs records its peak without the tmpfs pages its cap already charges", async () => {
	// Held past a working-set sample, so a scope owner records a sampled peak.
	const script = `head -c ${48 * MiB} /dev/zero >"$QUEST_GATE_TMPFS/x" && sleep 1`;
	const state = tempDir();
	const { code, stderr } = await finished(gated(script, "64M", state));
	expect(code, stderr).toBe(0);
	const runs = fileRuns(runsDirectory({ XDG_CACHE_HOME: state }));
	const [run] = runs.read({
		command: ["/bin/sh", "-c", script],
		cwd: process.cwd(),
		units: undefined,
	});
	expect(run).toBeDefined();
	expect(run!.memory).toBeLessThan(32 * MiB);
});

test("a nested gate refuses --tmpfs before mounting, since no admission charges its cap", async () => {
	const { code, stdout, stderr } = await finished(gated("echo ran", "1M", tempDir(), true));
	expect(code).toBe(1);
	expect(stdout).toBe("");
	expect(stderr).toContain("--tmpfs needs an outermost gate");
});

test.if(linux)("a run on a tmpfs leaves out no more shared memory than its cap", async () => {
	// `shmem` also counts `/dev/shm`, which is not the tmpfs and which the cap does not charge.
	const shm = `/dev/shm/quest-gate-test-${process.pid}-${Date.now()}`;
	const script = `head -c ${48 * MiB} /dev/zero >"${shm}" && sleep 1; e=$?; rm -f "${shm}"; exit $e`;
	const state = tempDir();
	const { code, stderr } = await finished(gated(script, "1M", state));
	expect(code, stderr).toBe(0);
	const [run] = fileRuns(runsDirectory({ XDG_CACHE_HOME: state })).read({
		command: ["/bin/sh", "-c", script],
		cwd: process.cwd(),
		units: undefined,
	});
	expect(run).toBeDefined();
	expect(run!.memory).toBeGreaterThan(40 * MiB);
});
