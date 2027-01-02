// `quest gate` itself: its deadline, logs, arguments, and what it reads of processes and repeated failures.

import { afterEach, describe, expect, mock, test, vi } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { getPriority, hostname } from "node:os";
import { join } from "node:path";
import { Refusal } from "@kixel-ai/quest-core/errors";
import { parseHostLogEntry } from "@kixel-ai/quest-core/host-metrics";
import { GATE_OPTIONS } from "@kixel-ai/quest-core/wrappers";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { repeated, worktree } from "../src/ci/failures";
import {
	COMMAND_CPUS,
	COMMAND_MEMORY,
	cgroupMemory,
	gate,
	type Host,
	LIGHT_CPUS,
	LIGHT_MEMORY,
	linuxHostMemory,
	linuxMemory,
} from "../src/ci/gate";
import type { Lease } from "../src/ci/lease-ledger";
import { MemoryProfile } from "../src/ci/memory-profile";
import { argumentBoundary } from "../src/commands/arguments";
import { createCli } from "../src/commands/cli";
import { registerGate } from "../src/commands/gate";
import { main } from "../src/main";
import { processStart } from "../src/pr/hold-owners";
import { readWaits } from "../src/pr/waits";
import { canceller, type GroupProbe, signalGroup, statProcess } from "../src/sys/interrupt";
import * as supervision from "../src/sys/supervise";
import { alive, CANCEL_GRACE, job, supervise } from "../src/sys/supervise";
import { created, pipeReceipt, run, tempDir } from "./fixture";
import {
	admitted,
	admittedEnv,
	bin,
	cancellation,
	config,
	detached,
	GiB,
	hold,
	ids,
	outermost,
	queue,
	quote,
	REFUSES,
	type Run,
	running,
	STALLED,
	start,
	stopped,
	testHost,
	testLedger,
	until,
	unwritable,
} from "./gate-shared";

afterEach(() => {
	unstubAllEnvs();
	unstubAllGlobals();
});

const HOUR = 3_600_000;

const meminfo = (totalGiB: number, availableGiB: number, swapGiB: number, swapFreeGiB: number) =>
	[
		`MemTotal: ${totalGiB * 2 ** 20} kB`,
		`MemAvailable: ${availableGiB * 2 ** 20} kB`,
		`SwapTotal: ${swapGiB * 2 ** 20} kB`,
		`SwapFree: ${swapFreeGiB * 2 ** 20} kB`,
	].join("\n");

test("Linux's swap clamp leaves headroom on high-RAM hosts", () => {
	expect(linuxMemory(meminfo(256, 50, 4, 0))).toBe(50 * 2 ** 30);
	expect(linuxMemory(meminfo(32, 6, 4, 0))).toBe(0);
	expect(linuxMemory(meminfo(256, 50, 4, 2))).toBe(50 * 2 ** 30);
});

/** Keeps timers of these delays from firing on their own, so the test fires them in the order it checks. */
function holdTimers(...delays: number[]) {
	const held = new Map<number, () => void>();
	const arm = globalThis.setTimeout;
	const hold = (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
		if (delay === undefined || !delays.includes(delay)) return arm(callback, delay, ...args);
		held.set(delay, () => callback(...args));
		return arm(() => {}, 0);
	};
	stubGlobal("setTimeout", hold);
	return {
		armed: (delay: number) => held.has(delay),
		fire: (delay: number) => {
			const callback = held.get(delay);
			if (callback === undefined) throw new Error(`no timer of ${delay} ms is armed`);
			callback();
		},
	};
}

test("a nested gate runs at once and keeps the exact exit status", async () => {
	// A gated recipe that calls another one must not wait for admission twice.
	admitted();
	expect(await gate([process.execPath, "-e", "process.exit(23)"])).toBe(23);
});

test("a priority gate schedules mbx at normal priority unless the command sets its own", async () => {
	admitted();
	stubEnv("QUEST_GATE_PRIORITY", undefined);
	stubEnv("MBX_SCHEDULER_PRIORITY", undefined);
	const exits = "process.exit({ normal: 3, low: 4 }[process.env.MBX_SCHEDULER_PRIORITY] ?? 5)";
	expect(await gate([process.execPath, "-e", exits])).toBe(5);
	stubEnv("QUEST_GATE_PRIORITY", "1");
	expect(await gate([process.execPath, "-e", exits])).toBe(3);
	stubEnv("MBX_SCHEDULER_PRIORITY", "low");
	expect(await gate([process.execPath, "-e", exits])).toBe(4);
});

// Bun 1.4.2 marked the gate's own piped output O_NONBLOCK, a flag its command shares, and uv
// aborts on the EAGAIN that follows (astral-sh/uv#22170). Bun 1.4.4 clears it before spawning.
test.if(process.platform === "linux")("a gated command's piped output blocks", () => {
	const O_NONBLOCK = 0o4000;
	const fds = ["/proc/self/fdinfo/1", "/proc/self/fdinfo/2"];
	const result = spawnSync(process.execPath, [config, bin, "gate", "--", "grep", "-h", "^flags:", ...fds], {
		env: { ...process.env, ...admittedEnv() },
		stdio: ["ignore", "pipe", "pipe"],
		encoding: "utf8",
	});
	expect(result.status, result.stderr).toBe(0);
	const flags = result.stdout
		.trim()
		.split("\n")
		.map((line) => parseInt(line.split(/\s+/)[1]!, 8));
	expect(flags).toHaveLength(2);
	for (const flag of flags) expect(flag & O_NONBLOCK).toBe(0);
});

describe.skipIf(process.platform === "win32")("a gate's own cancellation", () => {
	test("at its deadline, stops a descendant that ignores SIGTERM once its grace ends", async () => {
		admitted();
		const ready = join(tempDir(), "ready");
		const started = pipeReceipt(ready);
		const leaf = `sh -c 'trap "" TERM; echo $$ > "$0"; sleep 1000; sleep 1000' ${quote(ready)} & wait`;
		const timers = holdTimers(HOUR, CANCEL_GRACE);
		const out = { stdout: () => {}, stderr: () => {} };
		const result = main(["gate", "--timeout", "1h", "/bin/sh", "-c", leaf], out);
		const pid = Number(await started);
		expect(Number.isInteger(pid) && pid > 0).toBe(true);
		expect(timers.armed(CANCEL_GRACE)).toBe(false);
		timers.fire(HOUR);
		expect(stopped(pid)).toBe(false);
		timers.fire(CANCEL_GRACE);
		expect(await result).toBe(124);
		expect(stopped(pid)).toBe(true);
	});

	test("once its parent exits, stops the command", async () => {
		const dir = tempDir();
		const ready = join(dir, "ready");
		const started = pipeReceipt(ready);
		const leaf = ["/bin/sh", "-c", `echo $$ > ${quote(ready)}; exec sleep 1000`];
		const script = `require("node:child_process").spawn(process.execPath, ${JSON.stringify([config, bin, "gate", ...leaf])}, { stdio: "inherit" });`;
		const parent = spawn(process.execPath, ["-e", script], {
			env: { ...process.env, ...admittedEnv() },
			stdio: "inherit",
		});
		const pid = Number(await started);
		parent.kill("SIGKILL");
		await until(() => stopped(pid));
	});
});

// Linux reports a /proc read that races a process's exit as ESRCH rather than ENOENT, so fail
// one process's stat read with either code, without timing. Bun applies a module mock to the modules that
// already imported `node:fs`, which a spy on its exports does not reach.
const racing: { read?: { path: string; code: string } } = {};

const realFs = { ...fs };

mock.module("node:fs", () => ({
	...realFs,
	default: realFs,
	readFileSync: (...args: Parameters<typeof realFs.readFileSync>) => {
		if (racing.read && args[0] === racing.read.path)
			throw Object.assign(new Error(`${racing.read.code}: no such process, read`), { code: racing.read.code });
		return realFs.readFileSync(...args);
	},
}));

describe.if(process.platform === "linux")("a process that exits while its stat is read", () => {
	const pid = 4242;
	const identity = { host: hostname(), pid, start: "1" };
	afterEach(() => {
		racing.read = undefined;
	});

	test.each(["ENOENT", "ESRCH"])("reads as gone when the stat read fails with %s", (code) => {
		racing.read = { path: `/proc/${pid}/stat`, code };
		expect(processStart(pid)).toBeUndefined();
		expect(alive(identity)).toBe(false);
	});

	test("surfaces any other read error", () => {
		racing.read = { path: `/proc/${pid}/stat`, code: "EACCES" };
		expect(() => processStart(pid)).toThrow("EACCES");
		expect(() => alive(identity)).toThrow("EACCES");
	});
});

describe("the Windows job stub", () => {
	test("passes the exact exit status and restores the caller's environment", async () => {
		const script =
			"process.exit(process.env.BUN_BE_BUN === process.env.EXPECTED && !('QUEST_GATE_JOB' in process.env) ? 7 : 1)";
		const env: NodeJS.ProcessEnv = { ...process.env, EXPECTED: "keep" };
		delete env.BUN_BE_BUN;
		const command = [process.execPath, "-e", script];
		expect(await job(command, { ...env, BUN_BE_BUN: "keep" }, cancellation().cancel)).toBe(7);
		const unset = "process.exit(process.env.BUN_BE_BUN === undefined ? 7 : 1)";
		expect(await job([process.execPath, "-e", unset], env, cancellation().cancel)).toBe(7);
	});

	test("passes the command's arguments as running it directly would", async () => {
		// Compared with a direct spawn, since Bun's process.argv for a script passed with -e differs on Windows.
		const dir = tempDir();
		const args = ["a b", 'say "hi"', "back\\slash\\", ""];
		const script = "require('node:fs').writeFileSync(process.env.OUT, JSON.stringify(process.argv.slice(1)))";
		const argv = async (run: Run, out: string) => {
			const env = { ...process.env, OUT: join(dir, out) };
			expect(await run([process.execPath, "-e", script, ...args], env, cancellation().cancel)).toBe(0);
			return JSON.parse(readFileSync(env.OUT, "utf8"));
		};
		const expected = await argv(
			async ([file, ...rest], env) => spawnSync(file!, rest, { env, stdio: "inherit" }).status!,
			"direct",
		);
		if (process.platform !== "win32") expect(expected).toEqual(args);
		expect(await argv(job, "job")).toEqual(expected);
	});

	test("sets variables for the command alone last, over the caller's and its own", async () => {
		const script = "process.exit(process.env.BUN_BE_BUN === 'child' && process.env.PATH === 'child-path' ? 7 : 1)";
		const command = [process.execPath, "-e", script];
		const childEnv = { BUN_BE_BUN: "child", PATH: "child-path" };
		const env = { ...process.env, BUN_BE_BUN: "caller" };
		expect(await job(command, env, cancellation().cancel, {}, undefined, childEnv)).toBe(7);
		// Without the stub to set them, they are refused rather than dropped.
		if (process.platform === "win32")
			expect(await supervise(command, env, cancellation().cancel, { childEnv })).toBe(7);
		else await expect(supervise(command, env, cancellation().cancel, { childEnv })).rejects.toThrow("only for Windows");
	});

	test("reports a command that cannot start as a shell would", async () => {
		expect(await job([join(tempDir(), "missing")], process.env, cancellation().cancel)).toBe(127);
	});

	test("hands the command the caller's environment, not the working directory's .env files", async () => {
		// The stub runs as Bun in the command's directory, where Bun would load `.env` files by default.
		const dir = tempDir();
		for (const file of [".env", ".env.development", ".env.local"]) writeFileSync(join(dir, file), "LEAK=1\n");
		const out = join(dir, "env.json");
		const script = "require('node:fs').writeFileSync(process.env.OUT, JSON.stringify(process.env))";
		const env = { ...process.env, OUT: out, CALLER: "kept" };
		const cwd = process.cwd();
		process.chdir(dir);
		try {
			// The command is Bun too, so it must not load them either.
			const command = [process.execPath, "--no-env-file", "-e", script];
			expect(await job(command, env, cancellation().cancel)).toBe(0);
		} finally {
			process.chdir(cwd);
		}
		const seen = JSON.parse(readFileSync(out, "utf8"));
		expect(seen.CALLER).toBe("kept");
		expect(seen).not.toHaveProperty("LEAK");
	});
});

test("the checkout's Bun config hands a gated command no .env files from its directory", () => {
	// `bun run quest` reads bunfig.toml, which turns Bun's `.env` loading off. The built CLIs opt out
	// in their shebang and compile flags, which scripts/release/lifecycle-check.sh covers.
	const dir = tempDir();
	for (const file of [".env", ".env.development", ".env.local"]) writeFileSync(join(dir, file), "LEAK=1\n");
	const script = "process.stdout.write(JSON.stringify(process.env))";
	const result = spawnSync(process.execPath, [config, bin, "gate", process.execPath, "--no-env-file", "-e", script], {
		cwd: dir,
		encoding: "utf8",
		env: { ...process.env, ...admittedEnv(), CALLER: "kept" },
	});
	expect(result.status, result.stderr).toBe(0);
	const seen = JSON.parse(result.stdout);
	expect(seen.CALLER).toBe("kept");
	expect(seen).not.toHaveProperty("LEAK");
});

describe.if(process.platform === "win32")("a job object", () => {
	test("keeps the exact exit status and stops a detached descendant", async () => {
		const { command, pid } = detached(tempDir(), "process.exit(7);");
		expect(await job(command, process.env, cancellation().cancel)).toBe(7);
		await until(() => !running(pid()));
	});

	test("killing stops the command and a detached descendant", async () => {
		const dir = tempDir();
		const ready = join(dir, "ready");
		const { command, pid } = detached(
			dir,
			`require('node:fs').writeFileSync(${JSON.stringify(ready)}, ''); setInterval(() => {}, 1000);`,
		);
		const { kill, cancel } = cancellation();
		const result = job(command, process.env, cancel);
		await created(ready);
		kill.abort();
		expect(await result).not.toBe(0);
		await until(() => !running(pid()));
	});

	test("a deadline stops the command and a detached descendant, while a console's Ctrl-C is left to reach them", async () => {
		const dir = tempDir();
		const ready = join(dir, "ready");
		const { command, pid } = detached(
			dir,
			`require('node:fs').writeFileSync(${JSON.stringify(ready)}, ''); setInterval(() => {}, 1000);`,
		);
		const { stop, cancel } = cancellation();
		const result = job(command, process.env, cancel);
		await created(ready);
		stop.abort(Symbol("deadline"));
		expect(await result).toBe(143);
		await until(() => !running(pid()));
	});
});

test("a process reads from its stat line, unless it is a zombie", () => {
	const process = { pid: 42, parent: 1, group: 7, session: 42, name: "a ) b" };
	expect(statProcess("42 (a ) b) S 1 7 42 34816 42 4194560")).toEqual(process);
	expect(statProcess("42 (a ) b) Z 1 7 42 34816 42 4194560")).toBeUndefined();
});

test("a group probe treats macOS EPERM as stopped only once no live member remains", () => {
	const probe = (platform: NodeJS.Platform, code: string, ...groups: number[]): GroupProbe => ({
		platform,
		kill: () => {
			throw Object.assign(new Error(code), { code });
		},
		processes: () => groups.map((group) => ({ pid: 1, parent: 1, group, session: 0, name: "sh" })),
	});
	expect(signalGroup(42, 0, { ...probe("darwin", ""), kill: () => {} })).toBe(true);
	expect(signalGroup(42, 0, probe("darwin", "ESRCH"))).toBe(false);
	expect(signalGroup(42, "SIGKILL", probe("darwin", "EPERM", 420))).toBe(false);
	expect(() => signalGroup(42, 0, probe("darwin", "EPERM", 420, 42))).toThrow("EPERM");
	expect(() => signalGroup(42, 0, probe("linux", "EPERM"))).toThrow("EPERM");
	expect(() => signalGroup(42, 0, probe("darwin", "EINVAL"))).toThrow("EINVAL");
});

test("the gated command keeps its own flags, even ones Quest also parses", () => {
	expect(argumentBoundary(["gate", "bun", "--help", "--root", "x"])).toEqual([
		"gate",
		"--",
		"bun",
		"--help",
		"--root",
		"x",
	]);
	expect(argumentBoundary(["--root", "r", "gate", "ls"])).toEqual(["--root", "r", "gate", "--", "ls"]);
	expect(argumentBoundary(["gate", "--help"])).toEqual(["gate", "--help"]);
	expect(argumentBoundary(["check"])).toEqual(["check"]);
	// Quest's own global options may also follow the subcommand.
	expect(argumentBoundary(["gate", "--root", "r", "ls"])).toEqual(["gate", "--root", "r", "--", "ls"]);
	expect(argumentBoundary(["gate", "--root=r", "ls"])).toEqual(["gate", "--root=r", "--", "ls"]);
	expect(argumentBoundary(["gate", "--version"])).toEqual(["gate", "--version"]);
	// A flag after the executable is the command's.
	expect(argumentBoundary(["gate", "ls", "--host"])).toEqual(["gate", "--", "ls", "--host"]);
});

test("every option gate registers is read past to find its command, which may be named admit", () => {
	const cli = createCli([], { stdout: () => {}, stderr: () => {} });
	registerGate(cli);
	const { options } = cli.program.commands[0]!;
	expect(options.map((option) => option.long)).toEqual(Object.keys(GATE_OPTIONS).map((name) => `--${name}`));
	for (const { long, required } of options) {
		expect(required).toBe(true);
		for (const given of [[long!, "1"], [`${long}=1`]])
			expect(argumentBoundary(["gate", ...given, "admit", long!])).toEqual(["gate", ...given, "--", "admit", long!]);
	}
});

test("global options after gate keep working", async () => {
	expect((await run("gate", "--version")).stdout).toMatch(/^quest /);
	admitted();
	const out = { stdout: () => {}, stderr: () => {} };
	expect(await main(["gate", "--root", ".", process.execPath, "-e", "process.exit(5)"], out)).toBe(5);
});

test("gate has command help and requires an executable", async () => {
	expect((await run("gate", "--help")).stdout).toContain("Arguments forwarded verbatim");
	expect((await run("gate")).code).toBe(2);
});

test("gate accepts a deadline before the command and passes its own 124 through", async () => {
	expect(argumentBoundary(["gate", "--timeout", "1m", "echo", "--timeout"])).toEqual([
		"gate",
		"--timeout",
		"1m",
		"--",
		"echo",
		"--timeout",
	]);
	expect(argumentBoundary(["gate", "--tail", "50", "cargo", "test", "-p", "foo"])).toEqual([
		"gate",
		"--tail",
		"50",
		"--",
		"cargo",
		"test",
		"-p",
		"foo",
	]);
	expect(argumentBoundary(["gate", "--tail=25", "git", "push", "--force"])).toEqual([
		"gate",
		"--tail=25",
		"--",
		"git",
		"push",
		"--force",
	]);
	expect((await run("gate", "--timeout=0s", "echo")).code).toBe(2);
	admitted();
	expect(await gate([process.execPath, "-e", "process.exit(124)"])).toBe(124);
	expect(await gate([process.execPath, "-e", "setInterval(() => {}, 1000)"], { timeout: 20 })).toBe(124);
});

test("gate rejects unknown options before the executable and forwards flags after it", async () => {
	const result = await run("gate", "--host", process.execPath, "-e", "process.exit(0)");
	expect(result.code).toBe(2);
	expect(result.stderr).toContain("unknown option '--host'");
	expect(argumentBoundary(["gate", "--unknown", "ls"])).toEqual(["gate", "--unknown", "ls"]);
	expect(argumentBoundary(["gate", "--", "-command"])).toEqual(["gate", "--", "-command"]);
});

test.skipIf(process.platform === "win32")(
	"in an agent session, an outermost run logs its command and waits, with its deadline from admission",
	async () => {
		outermost();
		stubEnv("CLAUDE_CODE_SESSION_ID", "s1");
		const timers = holdTimers(HOUR);
		// Whether the deadline ran at each look for free memory, which the third to decide finds.
		const armed: boolean[] = [];
		const host = testHost();
		host.memory = () => {
			armed.push(timers.armed(HOUR));
			return { total: 64 * GiB, available: armed.length < 4 ? 0 : Infinity };
		};
		const ledger = testLedger(undefined, process.env.XDG_STATE_HOME);
		const before = Date.now();
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			expect(await gate(["just", "--version"], { host, timeout: HOUR })).toBe(0);
			expect(armed).toEqual(armed.map(() => false));
			expect(armed.length).toBeGreaterThan(3);
			expect(timers.armed(HOUR)).toBe(true);
			expect(stderr.mock.calls.map(([text]) => text)).toEqual([
				"quest gate: waiting for free memory (0 waiting ahead, 0 running)\n",
			]);
		} finally {
			stderr.mockRestore();
		}
		expect(ids(ledger)).toEqual([]);
		const [logged, ...rest] = readWaits(before);
		expect(rest).toEqual([]);
		if (logged?.kind !== "gate") throw new Error("expected a gate line");
		expect(logged).toMatchObject({
			command: "just",
			sessions: [{ harness: "claude", session: "s1" }],
			directory: process.cwd(),
			waited: { load: 0, queue: 0 },
		});
		expect(logged.cpu === null || typeof logged.cpu === "number").toBe(true);
		expect(logged.waited!.memory).toBeGreaterThan(0);
		const times = [before, Date.parse(logged.start), Date.parse(logged.admitted!), Date.parse(logged.end)];
		expect(times).toEqual([...times].sort((a, b) => a - b));
	},
);

test.each([
	["fewer lines than printed", 2, "b\nc\n"],
	["more lines than printed", 9, "a\nb\nc\n"],
])("--tail prints the last lines of both streams once the command ends, with its status: %s", (_, lines, printed) => {
	const script = "console.log('a'); console.error('b'); console.log('c'); process.exitCode = 7";
	const env = { ...process.env, ...admittedEnv() };
	const args = [config, bin, "gate", "--tail", String(lines), process.execPath, "-e", script];
	const { status, stdout, stderr } = spawnSync(process.execPath, args, { encoding: "utf8", env });
	expect([status, stdout, stderr]).toEqual([7, printed, ""]);
});

/** Runs a gate with `options` on `host`, returning what its command's lease reserved and what the gate said. */
async function reserves(
	options: { cpus?: number; memory?: number },
	host: Host = testHost({ commands: 8 }),
	command = [process.execPath, "-e", "0"],
	heavy?: () => Promise<void>,
) {
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	let held: Lease[] = [];
	const run = {
		cwd: process.cwd(),
		env: process.env,
		cancel: canceller(),
		output: () => {},
		say: (text: string) => void process.stderr.write(text),
		admitted: () => {
			held = testLedger(undefined, process.env.XDG_STATE_HOME).leases();
			return {};
		},
		tree: () => null,
		heavy,
	};
	try {
		expect(await gate(command, { ...options, host, run })).toBe(0);
		return { held, said: stderr.mock.calls.map(([text]) => text) };
	} finally {
		stderr.mockRestore();
	}
}

test("a gate reserves what its command declares, a light one's share for little memory, else an ordinary one's", async () => {
	outermost();
	const reserved = async (options: Parameters<typeof reserves>[0]) => {
		const { held, said } = await reserves(options);
		expect(said).toEqual([]);
		expect(held).toHaveLength(1);
		const { cpus, predictedBytes, light, state } = held[0]!;
		expect(state).toBe("running");
		return [cpus, predictedBytes, light];
	};
	expect(await reserved({})).toEqual([COMMAND_CPUS, COMMAND_MEMORY, false]);
	expect(await reserved({ memory: LIGHT_MEMORY })).toEqual([LIGHT_CPUS, LIGHT_MEMORY, true]);
	expect(await reserved({ memory: LIGHT_MEMORY + 1 })).toEqual([COMMAND_CPUS, LIGHT_MEMORY + 1, false]);
	expect(await reserved({ memory: LIGHT_MEMORY, cpus: 2 })).toEqual([2, LIGHT_MEMORY, false]);
	expect(await reserved({ cpus: 1 })).toEqual([1, COMMAND_MEMORY, false]);
});

test("a gate refuses an explicit memory declaration above usable host memory before touching leases, profiles, or logs", async () => {
	const { logs } = hostMetricsConfig(true);
	stubEnv("CLAUDE_CODE_SESSION_ID", "session");
	const state = process.env.XDG_STATE_HOME!;
	const host = testHost({ available: 64 * GiB });
	let heavyCalled = false;
	const runOptions = {
		cwd: process.cwd(),
		env: process.env,
		cancel: canceller(),
		output: () => {},
		say: () => {},
		admitted: () => ({}),
		tree: () => null,
		heavy: async () => {
			heavyCalled = true;
		},
	};
	const failed = await gate([process.execPath, "-e", "0"], { host, memory: 100 * GiB, run: runOptions }).catch(
		(error: unknown) => error,
	);
	expect(failed).toBeInstanceOf(Refusal);
	expect((failed as Error).message).toContain("100 GiB");
	expect((failed as Error).message).toContain("64 GiB");
	expect((failed as Error).message).toContain("lower the declared memory or run on a host with more usable memory");
	expect((failed as Error).message).not.toContain("cgroup");
	expect(heavyCalled).toBe(false);
	expect(existsSync(join(state, "quest", "gate"))).toBe(false);
	expect(existsSync(join(state, "quest", "waits"))).toBe(false);
	expect(existsSync(logs)).toBe(false);

	// Exact boundary succeeds, and host.memory() is read only once during sizing.
	let memoryReads = 0;
	const counted: Host = {
		...testHost({ commands: 2, available: 64 * GiB }),
		memory: () => {
			memoryReads++;
			return { total: 64 * GiB, available: 64 * GiB };
		},
	};
	const { held } = await reserves({ memory: 64 * GiB }, counted);
	expect(held).toMatchObject([{ predictedBytes: 64 * GiB }]);
	// Once for sizing (reused from the upfront check) and once inside admit()'s host sample.
	expect(memoryReads).toBe(2);

	// Near-boundary declarations (< 0.05 GiB, < 1 MiB, 1 byte, and above zero) never print identical rounded numbers.
	const MiB = 2 ** 20;
	const KiB = 2 ** 10;
	for (const [declared, total] of [
		[16 * GiB, 16 * GiB - 30 * MiB],
		[16 * GiB, 16 * GiB - 4 * MiB],
		[16 * GiB, 16 * GiB - 100 * KiB],
		[16 * GiB, 16 * GiB - 1],
		[1, 0],
	] as const) {
		const tight: Host = { ...testHost(), memory: () => ({ total, available: total }) };
		const err = await gate([process.execPath, "-e", "0"], { host: tight, memory: declared }).catch(
			(error: unknown) => error,
		);
		expect(err).toBeInstanceOf(Refusal);
		const match = /declares ([^ ]+ [A-Za-z]+) of memory, but this host has ([^ ]+ [A-Za-z]+) usable/.exec(
			(err as Error).message,
		);
		expect(match, (err as Error).message).not.toBeNull();
		expect(match![1]).not.toBe(match![2]);
	}

	// Does not upgrade or consume QUEST_GATE_ADMIT_LEASE, and refuses nested gates without mutating QUEST_GATE_LEASE.
	outermost();
	const ledger = testLedger(undefined, process.env.XDG_STATE_HOME);
	const admittedAgent = ledger.claimAgent({ cpus: 4, predictedBytes: COMMAND_MEMORY }, () => null);
	if (!("id" in admittedAgent)) throw new Error("expected agent lease");
	stubEnv("QUEST_GATE_ADMIT_LEASE", admittedAgent.id);
	await expect(gate([process.execPath, "-e", "0"], { host, memory: 100 * GiB })).rejects.toBeInstanceOf(Refusal);
	expect(ledger.leases()).toMatchObject([{ id: admittedAgent.id, kind: "agent", state: "pending" }]);
	ledger.release(admittedAgent.id);

	const outer = hold(ledger, { cpus: 4, predictedBytes: COMMAND_MEMORY });
	stubEnv("QUEST_GATE_ADMIT_LEASE", undefined);
	stubEnv("QUEST_GATE_LEASE", outer);
	await expect(gate([process.execPath, "-e", "0"], { host, memory: 100 * GiB })).rejects.toBeInstanceOf(Refusal);
	expect(ledger.leases()).toMatchObject([
		{ id: outer, kind: "command", state: "running", predictedBytes: COMMAND_MEMORY },
	]);

	// Standalone CLI exits 3 and creates no state.
	outermost();
	const cliState = process.env.XDG_STATE_HOME!;
	const cli = spawnSync(process.execPath, [config, bin, "gate", "--memory", "1000000G", process.execPath, "-e", "0"], {
		encoding: "utf8",
		env: { ...process.env, XDG_STATE_HOME: cliState },
	});
	expect(cli.status).toBe(3);
	expect(cli.stderr).toContain("declares");
	expect(cli.stderr).toContain("lower the declared memory or run on a host with more usable memory");
	expect(existsSync(join(cliState, "quest", "gate"))).toBe(false);
});

test("a gate names a Linux cgroup cap in oversized memory refusals and omits it when uncapped", async () => {
	outermost();
	const root = tempDir();
	const writeCgroup = (high: string, max: string) => {
		const slice = join(root, "user", "background.slice");
		mkdirSync(slice, { recursive: true });
		writeFileSync(join(slice, "memory.high"), `${high}\n`);
		writeFileSync(join(slice, "memory.max"), `${max}\n`);
		writeFileSync(join(slice, "memory.current"), `${4 * GiB}\n`);
		writeFileSync(join(slice, "memory.stat"), `anon ${4 * GiB}\nactive_file 0\ninactive_file 0\n`);
	};
	writeCgroup(String(32 * GiB), "max");
	const capped = linuxHostMemory(
		64 * GiB,
		40 * GiB,
		cgroupMemory(root, "user", () => "/caller"),
	);
	expect(capped).toEqual({ total: 32 * GiB, available: 28 * GiB, capped: true });
	const cgroupHost: Host = { ...testHost(), memory: () => capped };
	const err = await gate([process.execPath, "-e", "0"], { host: cgroupHost, memory: 45 * GiB }).catch(
		(error: unknown) => error,
	);
	expect(err).toBeInstanceOf(Refusal);
	expect((err as Error).message).toContain("45 GiB");
	expect((err as Error).message).toContain("32 GiB");
	expect((err as Error).message).toContain("memory.high/memory.max");

	writeCgroup("max", "max");
	const uncapped = linuxHostMemory(
		64 * GiB,
		40 * GiB,
		cgroupMemory(root, "user", () => "/caller"),
	);
	expect(uncapped).toEqual({ total: 64 * GiB, available: 40 * GiB });
	const plainHost: Host = { ...testHost(), memory: () => uncapped };
	const plainErr = await gate([process.execPath, "-e", "0"], { host: plainHost, memory: 100 * GiB }).catch(
		(error: unknown) => error,
	);
	expect(plainErr).toBeInstanceOf(Refusal);
	expect((plainErr as Error).message).not.toContain("cgroup");
});

test("a gate still warns and clamps oversized CPUs when memory fits or is undeclared", async () => {
	outermost();
	const fitting = await reserves({ cpus: 12, memory: 10 * GiB }, testHost({ available: 11 * GiB }));
	expect(fitting.held).toMatchObject([{ cpus: 8, predictedBytes: 10 * GiB }]);
	expect(fitting.said).toEqual([
		"quest gate: this command reserves 12 CPUs, but the host has 8, so it reserves them all",
	]);
	const undeclared = await reserves({ cpus: 12 }, testHost({ available: 11 * GiB }));
	expect(undeclared.held).toMatchObject([{ cpus: 8, predictedBytes: COMMAND_MEMORY }]);
	expect(undeclared.said).toEqual([
		"quest gate: this command reserves 12 CPUs, but the host has 8, so it reserves them all",
	]);
});

test("a learned peak above usable memory still clamps to the host without refusal", async () => {
	outermost();
	const state = process.env.XDG_STATE_HOME!;
	const command = [process.execPath, "-e", "0"];
	const profile = new MemoryProfile({ XDG_STATE_HOME: state }, process.cwd(), command);
	profile.record(80 * GiB, 0, COMMAND_MEMORY);
	expect(profile.prediction(64 * GiB)).toBe(64 * GiB);
	profile.close();

	const scope = vi.spyOn(supervision, "scopeUnit").mockReturnValue(join(state, "learned.scope"));
	const runSpy = vi.spyOn(supervision, "supervise").mockResolvedValue(0);
	try {
		const { held, said } = await reserves({}, testHost({ available: 64 * GiB }), command);
		expect(held).toMatchObject([{ predictedBytes: 64 * GiB }]);
		expect(said).toEqual([]);
	} finally {
		runSpy.mockRestore();
		scope.mockRestore();
	}
});

// The stubs are shell scripts, which Windows cannot start by name.
describe.skipIf(process.platform === "win32")("Quest's own subcommands that need no outer reservation", () => {
	const notice = (sub: string) =>
		sub === "test"
			? "quest gate: running `quest test` ungated (each task gates itself)"
			: `quest gate: running \`quest ${sub}\` ungated (not CPU-bound)`;

	/** Puts programs running `script` first on PATH, for a gate standing alone. */
	function stubs(script: string) {
		outermost();
		const dir = tempDir();
		for (const name of ["quest", "bun", "cargo", "just"]) {
			writeFileSync(join(dir, name), `#!/bin/sh\n${script}\n`);
			chmodSync(join(dir, name), 0o755);
		}
		stubEnv("PATH", `${dir}:${process.env.PATH}`);
	}
	/** Whether the gate kept any state: a ledger, memory profile, wait log, or failure count. */
	const kept = () => existsSync(join(process.env.XDG_STATE_HOME!, "quest"));

	test.each([
		["review", ["quest", "review", "--size", "S"]],
		["check", ["quest", "check"]],
		["check", ["quest", "--root", "elsewhere", "check", "--fix"]],
		["check", ["bun", "run", "--silent", "quest", "check"]],
		["check", ["env", "A=b", "quest", "check"]],
		["wait", ["quest", "wait", "pr", "1"]],
		["test", ["quest", "test", "check"]],
		["test", ["bun", "run", "--silent", "quest", "--root", "elsewhere", "test", "--all"]],
	])("run `quest %s` without admission, a log, or any state: %j", (sub, command) => {
		stubs('echo "$@"; echo last; exit 7');
		stubEnv("CLAUDE_CODE_SESSION_ID", "session");
		const attempt = () =>
			spawnSync(process.execPath, [config, bin, "gate", "--tail", "1", ...command], { encoding: "utf8" });
		for (const { status, stdout, stderr } of [attempt(), attempt()])
			expect([status, stdout, stderr]).toEqual([7, "last\n", `${notice(sub)}\n`]);
		expect(kept()).toBe(false);
	});

	test("still reserve what the caller declares, as does everything else", async () => {
		stubs("exit 0");
		const check = ["quest", "check"];
		expect(await reserves({}, undefined, check)).toEqual({ held: [], said: [notice("check")] });
		expect((await reserves({ cpus: 2 }, undefined, check)).held).toMatchObject([{ cpus: 2 }]);
		expect((await reserves({ memory: GiB }, undefined, check)).held).toMatchObject([{ predictedBytes: GiB }]);
		expect((await reserves({ cpus: 2 }, undefined, ["quest", "test"])).held).toMatchObject([{ cpus: 2 }]);
		for (const command of [
			["cargo", "test"],
			["cargo", "check"],
			["just", "gate"],
			["bun", "test"],
			["bun", "run", "check"],
			["quest"],
			["sh", "-c", "quest check && cargo test"],
		]) {
			const { held, said } = await reserves({}, undefined, command);
			expect([command, held.length, said]).toEqual([command, 1, []]);
		}
	});

	test("pass only the enclosing program alongside its lease, even for a known recipe", async () => {
		stubs('test -n "$QUEST_GATE_LEASE" && test "$QUEST_GATE_COMMAND" = just');
		stubEnv("QUEST_GATE_COMMAND", "git");
		for (const recipe of ["check", "test", "gate"])
			expect(await gate(["env", "A=b", "just", recipe], { host: testHost() })).toBe(0);
	});

	test("quest test has no outer default deadline but still stops at an explicit one", async () => {
		// Force the nice(1) path. Only the inner task gates should lower their priority.
		stubEnv("QUEST_GATE_SCOPE", join(tempDir(), "absent.scope"));
		stubs(
			`exec ${quote(process.execPath)} -e 'process.exit(require("node:os").getPriority() === ${getPriority()} ? 3 : 4)'`,
		);
		const standard = 55 * 60_000;
		const timers = holdTimers(standard, HOUR);
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			expect(await gate(["quest", "test"])).toBe(3);
			expect(timers.armed(standard)).toBe(false);
			const ready = join(tempDir(), "ready");
			stubs(`echo $$ > ${quote(ready)}; exec sleep 1000`);
			const started = pipeReceipt(ready);
			const result = main(["gate", "--timeout", "1h", "quest", "test"], { stdout: () => {}, stderr: () => {} });
			await started;
			timers.fire(HOUR);
			expect(await result).toBe(124);
			expect(kept()).toBe(false);
		} finally {
			stderr.mockRestore();
		}
	});

	test("only an explicit deadline on quest test tells its tasks that the run is bounded", async () => {
		stubs('test "$QUEST_GATE_BOUNDED" = 1 && exit 3; exit 4');
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			expect(await gate(["quest", "test"], { timeout: HOUR })).toBe(3);
			expect(await gate(["quest", "test"])).toBe(4);
			expect(await gate(["quest", "check"], { timeout: HOUR })).toBe(4);
		} finally {
			stderr.mockRestore();
		}
	});

	test("stop at an explicit deadline, or the default one unless nested", async () => {
		stubs("exec sleep 1000");
		const standard = 55 * 60_000;
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			expect(await gate(["quest", "wait"], { timeout: 20 })).toBe(124);
			const timers = holdTimers(standard);
			const waiting = gate(["quest", "wait"]);
			timers.fire(standard);
			expect(await waiting).toBe(124);
			unstubAllGlobals();

			stubs("exit 3");
			admitted();
			const nested = holdTimers(standard);
			expect(await gate(["quest", "check"])).toBe(3);
			expect(nested.armed(standard)).toBe(false);
		} finally {
			stderr.mockRestore();
		}
	});

	test.each(["wait", "test"])("stop quest %s once the gate's parent exits", async (sub) => {
		const ready = join(tempDir(), "ready");
		stubs(`echo $$ > ${quote(ready)}; exec sleep 1000`);
		const started = pipeReceipt(ready);
		const args = JSON.stringify([config, bin, "gate", "quest", sub]);
		const script = `require("node:child_process").spawn(process.execPath, ${args}, { stdio: "ignore" });`;
		const parent = spawn(process.execPath, ["-e", script], { stdio: "ignore" });
		const pid = Number(await started);
		parent.kill("SIGKILL");
		await until(() => stopped(pid));
		expect(kept()).toBe(false);
	});
});

test("an admitted agent's first gate takes its lease over, and a second beside it holds its own", async () => {
	outermost();
	const ledger = testLedger(undefined, process.env.XDG_STATE_HOME);
	const claimed = ledger.claimAgent({ cpus: 4, predictedBytes: 1 }, () => null);
	if (!("id" in claimed)) throw new Error("expected a lease");
	const other = ledger.claimAgent({ cpus: 4, predictedBytes: 1 }, () => null);
	stubEnv("QUEST_GATE_ADMIT_LEASE", claimed.id);
	const { held } = await reserves({});
	expect(held).toHaveLength(2);
	expect(held[0]).toMatchObject({ id: claimed.id, seq: 1, kind: "command", state: "running", cpus: COMMAND_CPUS });
	expect(held[1]).toMatchObject({ ...other, kind: "agent", state: "pending" });
	const again = (await reserves({})).held;
	expect(again.map(({ kind }) => kind)).toEqual(["agent", "command"]);
	expect(again[1]!.id).toStartWith("cmd-");
});

test("a gate tells its command its lease, and one whose enclosing lease is gone stands alone", async () => {
	outermost();
	stubEnv("QUEST_GATE_LEASE", "cmd-gone");
	const { held } = await reserves({});
	expect(held).toMatchObject([{ parentId: null, inheritsParent: false }]);
	const env = join(tempDir(), "lease");
	const script = `require("node:fs").writeFileSync(${JSON.stringify(env)}, process.env.QUEST_GATE_LEASE)`;
	expect(await gate([process.execPath, "-e", script], { host: testHost() })).toBe(0);
	expect(readFileSync(env, "utf8")).toMatch(/^cmd-[0-9a-f-]{36}$/);
	admitted();
	const nested = (await reserves({ cpus: 6 })).held;
	expect(nested).toMatchObject([
		{ id: process.env.QUEST_GATE_LEASE, cpus: 4 },
		{ parentId: process.env.QUEST_GATE_LEASE, inheritsParent: true, cpus: 6 },
	]);
});

test("a gate exports QUEST_GATE_CPUS for outermost, nested, sibling, and ungated runs", async () => {
	const dir = tempDir();
	const out = join(dir, "cpus");
	const capture = `require("node:fs").writeFileSync(${JSON.stringify(out)}, process.env.QUEST_GATE_CPUS ?? "unset")`;
	const readCpus = async (options: Parameters<typeof gate>[1]) => {
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			expect(await gate([process.execPath, "-e", capture], options)).toBe(0);
			return readFileSync(out, "utf8");
		} finally {
			stderr.mockRestore();
		}
	};

	// Outermost: default, light, explicit, clamped to host budget, and overwriting stale caller env.
	outermost();
	stubEnv("QUEST_GATE_CPUS", "99");
	expect(await readCpus({ host: testHost() })).toBe(String(COMMAND_CPUS));
	expect(await readCpus({ host: testHost(), memory: LIGHT_MEMORY })).toBe(String(LIGHT_CPUS));
	expect(await readCpus({ host: testHost(), cpus: 6 })).toBe("6");
	expect(await readCpus({ host: testHost({ commands: 2 }), cpus: 12 })).toBe("8");

	// Nested inheriting parent: keeps a larger outer reservation and raises a smaller one, clamped to host budget.
	outermost();
	const ledger = testLedger(undefined, process.env.XDG_STATE_HOME);
	const largeOuter = hold(ledger, { cpus: 12 });
	stubEnv("QUEST_GATE_LEASE", largeOuter);
	stubEnv("QUEST_GATE_CPUS", "99");
	expect(await readCpus({ host: testHost({ commands: 4 }) })).toBe("12");
	expect(await readCpus({ host: testHost({ commands: 2 }) })).toBe("8");

	const smallOuter = hold(ledger, { cpus: 4 });
	stubEnv("QUEST_GATE_LEASE", smallOuter);
	expect(await readCpus({ host: testHost({ commands: 4 }), cpus: 8 })).toBe("8");

	// Multi-level nested inheritance keeps the max across the enclosing chain.
	const middle = queue(ledger, { parentId: largeOuter, cpus: 4 });
	start(ledger, middle, true);
	stubEnv("QUEST_GATE_LEASE", middle);
	expect(await readCpus({ host: testHost({ commands: 4 }), cpus: 6 })).toBe("12");

	// Concurrent sibling nested gate (inheritsParent=false) gets its own reservation, not the parent's.
	ledger.release(smallOuter);
	stubEnv("QUEST_GATE_LEASE", largeOuter);
	stubEnv("QUEST_GATE_CPUS", "12");
	expect(await readCpus({ host: testHost({ commands: 4 }) })).toBe(String(COMMAND_CPUS));
	expect(await readCpus({ host: testHost({ commands: 5 }), cpus: 6 })).toBe("6");

	// Ungated subcommand acquires no lease and passes through any enclosing QUEST_GATE_CPUS untouched.
	writeFileSync(
		join(dir, "package.json"),
		JSON.stringify({ scripts: { quest: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(capture)}` } }),
	);
	const readUngated = async (cpus?: string) => {
		outermost();
		stubEnv("QUEST_GATE_CPUS", cpus);
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			const code = await gate([process.execPath, "run", "--silent", "quest", "check"], {
				run: {
					cwd: dir,
					env: process.env,
					cancel: canceller(),
					output: () => {},
					say: (text) => void process.stderr.write(text),
					admitted: () => ({}),
					tree: () => null,
				},
			});
			expect(code).toBe(0);
			return readFileSync(out, "utf8");
		} finally {
			stderr.mockRestore();
		}
	};
	expect(await readUngated(undefined)).toBe("unset");
	expect(await readUngated("12")).toBe("12");
});

test("gate refuses reservations that are not positive counts and sizes", async () => {
	for (const cpus of ["0", "-1", "1.5", "many", ""]) expect((await run("gate", `--cpus=${cpus}`, "echo")).code).toBe(2);
	for (const memory of ["4", "0G", "-1G", "4g", "4 G", "1PB", "0.1K0", ""]) {
		const { code, stderr } = await run("gate", `--memory=${memory}`, "echo");
		expect([memory, code]).toEqual([memory, 2]);
		expect(stderr).toContain("expected a positive size with a unit");
	}
});

test("a gate held by CPU pressure says so and logs the wait", async () => {
	const { logs } = hostMetricsConfig(true);
	const host = testHost({ cpu: STALLED });
	const ledger = testLedger(undefined, process.env.XDG_STATE_HOME);
	hold(ledger);
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => {
		host.cpu = null;
		return true;
	});
	try {
		expect(await gate([process.execPath, "-e", "0"], { host })).toBe(0);
		expect(stderr.mock.calls.map(([text]) => text)).toEqual([
			"quest gate: waiting for CPU pressure to ease (0 waiting ahead, 1 running)\n",
		]);
	} finally {
		stderr.mockRestore();
	}
	const [logged] = hostRuns(logs);
	if (logged?.kind !== "gate") throw new Error("expected a gate run");
	expect(logged.waited!.load).toBeGreaterThan(0);
	expect(logged).toMatchObject({ waitReason: "load", waited: { memory: 0, queue: 0 } });
});

test("a gate logs its start once its turn in the run's heavy queue comes", async () => {
	const { logs } = hostMetricsConfig(true);
	const asked = Date.now();
	let turn = asked;
	const heavy = async () => {
		while (turn === asked) {
			await new Promise<void>((resolve) => setImmediate(resolve));
			turn = Date.now();
		}
	};
	await reserves({}, undefined, undefined, heavy);
	expect(turn).toBeGreaterThan(asked);
	const [logged] = hostRuns(logs);
	if (logged?.kind !== "gate") throw new Error("expected a gate run");
	expect(Date.parse(logged.start)).toBeGreaterThanOrEqual(turn);
});

/** Isolate both the recording location and consent from the developer's configuration. */
function hostMetricsConfig(enabled: boolean) {
	outermost();
	const home = tempDir();
	mkdirSync(join(home, "quest"));
	writeFileSync(join(home, "quest", "config.json"), JSON.stringify({ telemetry: { hostMetrics: enabled } }));
	stubEnv("XDG_CONFIG_HOME", home);
	stubEnv("XDG_STATE_HOME", home);
	for (const name of ["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "CI", "GITHUB_ACTIONS", "GITHUB_EVENT_NAME"])
		stubEnv(name, undefined);
	for (const name of ["QUEST_LAND_BASE", "QUEST_GATE_CONTEXT", "QUEST_RUN_TASK"]) stubEnv(name, undefined);
	return { home, logs: join(home, "quest", "host-runs") };
}

/** The gate runs `logs` holds, each as the host metrics upload reads it. */
const hostRuns = (logs: string) =>
	readFileSync(join(logs, readdirSync(logs)[0]!), "utf8")
		.trim()
		.split(/\n+/)
		.map((line) => parseHostLogEntry(JSON.parse(line), Date.now()));

test.each([true, false])("an outermost gate logs its run for upload only with hostMetrics=%s", async (enabled) => {
	const { logs } = hostMetricsConfig(enabled);
	expect(await gate([process.execPath, "-e", "process.exit(7)"], { host: testHost() })).toBe(7);
	if (!enabled) return expect(existsSync(logs)).toBe(false);
	expect(hostRuns(logs)).toEqual([
		expect.objectContaining({
			kind: "gate",
			context: "manual",
			exit: 7,
			cancelled: false,
			admitted: expect.any(String),
			waitReason: null,
			waited: { load: 0, queue: 0, memory: 0 },
			recipe: null,
			ioReadBytes: null,
			ioWriteBytes: null,
		}),
	]);
	const [metrics] = hostRuns(logs);
	if (metrics?.kind !== "gate") throw new Error("expected a gate run");
	expect(metrics.cpuMs === null || typeof metrics.cpuMs === "number").toBe(true);
	expect(metrics.peakMemBytes === null || typeof metrics.peakMemBytes === "number").toBe(true);
});

test("a gate that fails before admission logs its wait, and fails itself", async () => {
	const { logs } = hostMetricsConfig(true);
	const host = testHost();
	let reads = 0;
	host.memory = () => {
		if (++reads > 2) throw new Error("unreadable");
		return { total: 64 * GiB, available: 0 };
	};
	await expect(gate(["true"], { host })).rejects.toThrow("unreadable");
	const [logged] = hostRuns(logs);
	expect(logged).toMatchObject({ admitted: null, exit: 1, waitReason: "memory" });
	expect(ids(testLedger(undefined, process.env.XDG_STATE_HOME))).toEqual([]);
});

test.each([false, true])("opting out mid-run discards its readings even if re-enabled: %s", async (reenter) => {
	const { home, logs } = hostMetricsConfig(true);
	const host = testHost();
	const path = join(home, "quest", "config.json");
	const command = [
		process.execPath,
		"-e",
		`const { writeFileSync, renameSync } = require("node:fs");
		const path = ${JSON.stringify(path)};
		writeFileSync(path + ".new", '{"telemetry":{"hostMetrics":false}}');
		renameSync(path + ".new", path);
		if (${reenter}) {
			writeFileSync(path + ".new", '{"telemetry":{"hostMetrics":true}}');
			renameSync(path + ".new", path);
		}`,
	];
	expect(await gate(command, { host })).toBe(0);
	expect(existsSync(logs)).toBe(false);
});

test("automatic metrics errors preserve the command's outcome", async () => {
	const { home, logs } = hostMetricsConfig(true);
	const host = testHost();
	const command = [process.execPath, "-e", "process.exit(7)"];
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	try {
		writeFileSync(logs, "not a directory");
		expect(await gate(command, { host })).toBe(7);
		expect(stderr).toHaveBeenCalledWith(expect.stringContaining("host metrics: cannot log"));
		writeFileSync(join(home, "quest", "config.json"), "{");
		expect(await gate(command, { host })).toBe(7);
		expect(stderr).toHaveBeenCalledWith(expect.stringContaining("is not JSON"));
	} finally {
		stderr.mockRestore();
	}
});

describe("a command that keeps failing", () => {
	/** A checkout with one commit, and state of its own. */
	function checkout() {
		outermost();
		for (const name of ["CI", "GITHUB_ACTIONS", "GITHUB_EVENT_NAME", "QUEST_LAND_BASE", "QUEST_GATE_CONTEXT"])
			stubEnv(name, undefined);
		const dir = tempDir();
		const git = (...args: string[]) => {
			const config = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
			const { status, stdout } = spawnSync("git", ["-C", dir, ...config, ...args], { encoding: "utf8" });
			expect(status).toBe(0);
			return stdout.trim();
		};
		git("init", "-q");
		writeFileSync(join(dir, "a"), "1");
		git("add", "a");
		git("commit", "-qm", "a");
		return { dir, git };
	}

	test("identifies the checkout's content, whether or not it is committed, without touching it", () => {
		const { dir, git } = checkout();
		expect(worktree(dir)).toBe(git("rev-parse", "HEAD^{tree}"));
		writeFileSync(join(dir, "a"), "2");
		writeFileSync(join(dir, "new"), "1");
		const [before, objects] = [git("status", "--porcelain"), git("count-objects")];
		const changed = worktree(dir);
		expect(git("status", "--porcelain")).toBe(before);
		expect(git("count-objects")).toBe(objects);
		git("add", "-A");
		git("commit", "-qm", "b");
		expect(changed).toBe(git("rev-parse", "HEAD^{tree}"));
		expect(worktree(dir)).toBe(changed);
		expect(worktree(tempDir())).toBeNull();
	});

	test("sees an edit that keeps the size and time the index recorded", () => {
		const { dir, git } = checkout();
		// Git compares the change time too, which a test cannot set.
		git("config", "core.trustctime", "false");
		const write = (text: string) => {
			writeFileSync(join(dir, "a"), text);
			utimesSync(join(dir, "a"), 1000, 1000);
		};
		write("2");
		git("add", "a");
		utimesSync(join(dir, ".git", "index"), 1000, 1000);
		const before = worktree(dir);
		write("3");
		expect(worktree(dir)).not.toBe(before);
	});

	test("notes each unchanged retry, every third same exit, and nothing after a success", async () => {
		stubEnv("XDG_STATE_HOME", tempDir());
		const command = ["cargo", "test", "secret"];
		const fail = (tree: string | null, exit = 1, directory = "/w", argv = command) =>
			repeated(argv, directory, tree, exit);
		expect(await fail("A")).toBeUndefined();
		// Another directory or command counts on its own.
		expect(await fail("A", 1, "/other")).toBeUndefined();
		expect(await fail("A", 1, "/w", ["cargo", "test"])).toBeUndefined();
		expect(await fail("A", 2)).toContain("failed 2 times in a row with no change");
		expect(await fail("B", 2)).toBeUndefined();
		expect(await fail("C", 2)).toContain("failed 3 times in a row with exit status 2");
		expect(await fail("D", 2)).toBeUndefined();
		expect(await fail("D", 0)).toBeUndefined();
		expect(await fail("D", 2)).toBeUndefined();
		// `quest test` tells a task's units apart by their environment alone.
		for (const unit of ["one", "two"]) {
			stubEnv("QUEST_UNITS", unit);
			expect(await fail("D", 2)).toBeUndefined();
		}
		stubEnv("QUEST_UNITS", undefined);
		// Outside a checkout nothing shows whether anything changed.
		for (const notice of [undefined, undefined, expect.stringContaining("exit status")])
			expect(await fail(null, 1, "/plain")).toEqual(notice);
		const log = readFileSync(join(process.env.XDG_STATE_HOME!, "quest", "gate", "failures.json"), "utf8");
		expect(log).not.toContain("secret");
	});

	test.if(REFUSES)("counts under TMPDIR where the state directory cannot be written", async () => {
		stubEnv("TMPDIR", tempDir());
		stubEnv("XDG_STATE_HOME", unwritable());
		expect(await repeated(["x"], "/w", "A", 1)).toBeUndefined();
		expect(await repeated(["x"], "/w", "A", 1)).toContain("failed 2 times");
	});

	test("concurrent failures all count", async () => {
		stubEnv("XDG_STATE_HOME", tempDir());
		await Promise.all(Array.from({ length: 8 }, () => repeated(["x"], "/w", "A", 1)));
		expect(await repeated(["x"], "/w", "A", 1)).toContain("failed 9 times");
	});

	test("a second SIGKILL in a row, or one after another failure without a change, names memory", async () => {
		stubEnv("XDG_STATE_HOME", tempDir());
		const fail = (tree: string, exit: number) => repeated(["x"], "/w", tree, exit);
		const oom = expect.stringContaining("likely for running out of memory");
		expect(await fail("A", 137)).toBeUndefined();
		expect(await fail("B", 137)).toEqual(oom);
		expect(await fail("C", 137)).toEqual(oom);
		expect(await fail("C", 1)).toContain("failed 2 times in a row with no change");
		expect(await fail("C", 137)).toEqual(oom);
		expect(await fail("C", 0)).toBeUndefined();
		expect(await fail("C", 137)).toBeUndefined();
	});

	test("the gate prints the notice across processes, keeps the exit status, and stays quiet in CI", () => {
		const { dir } = checkout();
		const attempt = (env: NodeJS.ProcessEnv = {}) =>
			spawnSync(process.execPath, [config, bin, "gate", process.execPath, "-e", "process.exit(7)"], {
				cwd: dir,
				encoding: "utf8",
				env: { ...process.env, ...env },
			});
		const [first, ci, second] = [attempt(), attempt({ CI: "true" }), attempt()];
		expect([first.status, ci.status, second.status]).toEqual([7, 7, 7]);
		expect(first.stderr + ci.stderr).not.toContain("in a row");
		expect(second.stderr).toContain("quest gate: this command has failed 2 times in a row with no change");
		writeFileSync(join(dir, "a"), "2");
		expect(attempt().stderr).toContain("failed 3 times in a row with exit status 7");
		writeFileSync(join(process.env.XDG_STATE_HOME!, "quest", "gate", "failures.json"), "{");
		const broken = attempt();
		expect(broken.status).toBe(7);
		expect(broken.stderr).toContain("cannot track repeated failures");
	});
});
