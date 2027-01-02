import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stubEnv } from "@kixel-ai/quest-test-support/stubs";
import { COMMAND_CPUS, COMMAND_MEMORY, type Host, type Pressure } from "../src/ci/gate";
import { type Lease, LeaseLedger, type LeaseRequest } from "../src/ci/lease-ledger";
import type { Cancellation } from "../src/sys/interrupt";
import { currentOwner } from "../src/sys/supervise";
import { onTestEnd, tempDir } from "./fixture";

export const GiB = 2 ** 30;

export const bin = fileURLToPath(new URL("../src/bin.ts", import.meta.url));

// Bun reads the checkout's config only from its working directory, which Just changes.
export const config = `--config=${fileURLToPath(new URL("../../../bunfig.toml", import.meta.url))}`;

export const quote = (word: string) => JSON.stringify(word);

/** CPU stalls that hold a command. */
export const STALLED: Pressure = { avg10: 50, avg60: 50 };

/** A host with room for `commands` ordinary commands, and memory and CPU pressure the test sets. */
export function testHost({ commands = 2, available = Infinity, idleFloor = true, cpu = null as Pressure | null } = {}) {
	const memory = () => ({ total: 64 * GiB, available: host.available });
	const host = { cpuBudget: commands * COMMAND_CPUS, idleFloor, available, cpu, memory, pressure: () => host.cpu };
	return host satisfies Host;
}

/** A ledger in a state directory of its own, with the clock given. */
export function testLedger(
	now?: () => number,
	state = tempDir(),
	options: Omit<NonNullable<ConstructorParameters<typeof LeaseLedger>[0]>, "env" | "now"> = {},
): LeaseLedger {
	// An owner with a start time, so a clock the test moves expires no lease for want of a refresh on any host.
	const own = currentOwner();
	const owner = { ...own, start: own.start ?? "1" };
	const ledger = new LeaseLedger({ owner, ...options, env: { XDG_STATE_HOME: state }, now });
	onTestEnd(async () => ledger.close());
	return ledger;
}

/** The state directory `ledger` is in. */
export const stateOf = (ledger: LeaseLedger) => resolve(dirname(ledger.path), "../..");

/** An ordinary command's request, as `gate` makes it. */
export const request = (fields: Partial<LeaseRequest> = {}): LeaseRequest => ({
	unit: null,
	priority: false,
	light: false,
	cpus: COMMAND_CPUS,
	predictedBytes: COMMAND_MEMORY,
	parentId: null,
	...fields,
});

/** Take a lease that waits, whatever room there is. */
export const queue = (ledger: LeaseLedger, fields?: Partial<LeaseRequest>): string =>
	ledger.enqueue(request(fields), () => ({ wait: true })).id;

/** Start a waiting lease, whatever room there is. */
export const start = (ledger: LeaseLedger, id: string, inheritsParent = false): void =>
	void ledger.poll(id, () => ({ backfilled: false, inheritsParent }));

/** Take a lease that runs. */
export function hold(ledger: LeaseLedger, fields?: Partial<LeaseRequest>): string {
	const id = queue(ledger, fields);
	start(ledger, id);
	return id;
}

/**
 * The environment of a command inside a gate, which a gate it runs starts on at once, however busy the host: this process
 * holds the enclosing lease, in `state`'s ledger.
 */
export function admittedEnv(state = tempDir()): { XDG_STATE_HOME: string; QUEST_GATE_LEASE: string } {
	const ledger = testLedger(undefined, state);
	const id = hold(ledger);
	return { XDG_STATE_HOME: state, QUEST_GATE_LEASE: id };
}

/** Put this process inside a gate (see `admittedEnv`). */
export function admitted(): void {
	for (const [name, value] of Object.entries(admittedEnv())) stubEnv(name, value);
}

/** A command's lease as `schedule` reads it: running once given `admittedAt`, else waiting. */
export const lease = (seq: number, fields: Partial<Lease> = {}): Lease => ({
	...request(),
	id: String(seq),
	seq,
	kind: "command",
	state: fields.admittedAt === undefined ? "queued" : "running",
	host: "host",
	bootId: null,
	pid: 1,
	pidStart: "1",
	backfilled: false,
	inheritsParent: false,
	currentRssBytes: 0,
	createdAt: 0,
	admittedAt: null,
	refreshedAt: 0,
	reapStartedAt: null,
	...fields,
});

/** Whether this host's file modes bind the user running the tests, which root ignores. */
export const REFUSES = process.platform === "linux" && process.getuid?.() !== 0;

/** A state directory that refuses writes, as a sandbox's does. */
export function unwritable(): string {
	const state = tempDir();
	chmodSync(state, 0o500);
	onTestEnd(async () => chmodSync(state, 0o700));
	return state;
}

export const ids = (ledger: LeaseLedger) => ledger.leases().map(({ id }) => id);

/** Leaves the gate under test outermost, admitted in a ledger of its own, whatever runs the tests. */
export function outermost() {
	stubEnv("QUEST_GATE_LEASE", undefined);
	stubEnv("QUEST_GATE_CPUS", undefined);
	stubEnv("QUEST_GATE_ADMIT_LEASE", undefined);
	stubEnv("QUEST_GATE_PRIORITY", undefined);
	stubEnv("QUEST_GATE_BOUNDED", undefined);
	stubEnv("XDG_STATE_HOME", tempDir());
}

export function cancellation(): { stop: AbortController; kill: AbortController; cancel: Cancellation } {
	const stop = new AbortController();
	const kill = new AbortController();
	return { stop, kill, cancel: { signal: stop.signal, kill: kill.signal } };
}

/** Gone, or a zombie its new parent has not reaped yet: either way it runs no code. */
export function stopped(pid: number): boolean {
	const ps = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
	return ps.status !== 0 || ps.stdout.trim().startsWith("Z");
}

/** Polls until done; the test's wall bound catches a wait that never ends. */
export async function until(done: () => boolean) {
	while (!done()) await new Promise((resolve) => setTimeout(resolve, 25));
}

/** A command that starts a descendant which outlives it unless owned, recording its PID. */
export function descendant(dir: string, rest: string, { leave = false } = {}) {
	const pid = join(dir, "descendant");
	// A descendant that leaves its process group starts a new session, as a daemon would.
	const start = leave
		? `${JSON.stringify(process.execPath)} -e "const c = require('node:child_process').spawn('sleep', ['1000'], { detached: true, stdio: 'ignore' }); c.unref(); process.stdout.write(String(c.pid))"`
		: "sleep 1000 & echo $!";
	return {
		command: ["/bin/sh", "-c", `${start} > ${JSON.stringify(pid)}; ${rest}`],
		pid: () => Number(readFileSync(pid, "utf8")),
	};
}

export type Run = (command: string[], env: NodeJS.ProcessEnv, cancel: Cancellation) => Promise<number>;

/** Just runs `recipe` in `dir`, from a justfile holding only that recipe. */
export function just(dir: string, recipe: string): string[] {
	const justfile = join(dir, "justfile");
	writeFileSync(justfile, `phase:\n    ${recipe}\n`);
	return ["just", "--justfile", justfile, "--working-directory", dir, "phase"];
}

/**
 * A check's phase: Just runs a Bash script that traps SIGTERM and SIGHUP, which runs `leaf` under
 * GNU time. Bash runs a trap only once its foreground command ends, and GNU time dies on either
 * signal without forwarding it, so only a signal delivered to every layer reaches the leaf.
 */
export function phase(dir: string, leaf: string): string[] {
	const script = join(dir, "phase.sh");
	writeFileSync(
		script,
		`trap 'exit 143' TERM\ntrap 'exit 129' HUP\ncommand time -o /dev/null ${quote(process.execPath)} ${quote(leaf)}\n`,
	);
	return just(dir, `bash ${quote(script)}`);
}

export function running(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** A Bun command that starts a detached descendant, records its PID, then runs `rest`. */
export function detached(dir: string, rest: string) {
	const pid = join(dir, "descendant");
	const start =
		"const c = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], " +
		"{ detached: true, stdio: 'ignore' }); c.unref(); " +
		`require('node:fs').writeFileSync(${JSON.stringify(pid)}, String(c.pid)); `;
	return {
		command: [process.execPath, "-e", start + rest],
		pid: () => Number(readFileSync(pid, "utf8")),
	};
}
