import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stubEnv } from "@kixel-ai/quest-test-support/stubs";
import { type Host, Line, type Pressure } from "../src/ci/gate";
import type { Cancellation } from "../src/sys/interrupt";
import { onTestEnd, tempDir } from "./fixture";

export const GiB = 2 ** 30;

export const bin = fileURLToPath(new URL("../src/bin.ts", import.meta.url));

// Bun reads the checkout's config only from its working directory, which the shell wrapper preserves.
export const config = `--config=${fileURLToPath(new URL("../../../bunfig.toml", import.meta.url))}`;

export const quote = (word: string) => JSON.stringify(word);

/** CPU stalls that hold a command. */
export const STALLED: Pressure = { avg10: 50, avg60: 50 };

/** A host with room for `slots` commands, and memory and CPU pressure the test sets. */
export function testHost({ slots = 2, available = Infinity, idleFloor = true, cpu = null as Pressure | null } = {}) {
	const memory = () => ({ total: 64 * GiB, available: host.available });
	const host = { slots, idleFloor, available, cpu, memory, pressure: () => host.cpu };
	return host satisfies Host;
}

/** A line in a state directory of its own, with the clock given. */
export const testLine = (now?: () => number, state = tempDir()) =>
	new Line("commands", { env: { XDG_STATE_HOME: state }, now });

/** Whether this host's file modes bind the user running the tests, which root ignores. */
export const REFUSES = process.platform === "linux" && process.getuid?.() !== 0;

/** A state directory that refuses writes, as a sandbox's does. */
export function unwritable(): string {
	const state = tempDir();
	chmodSync(state, 0o500);
	onTestEnd(async () => chmodSync(state, 0o700));
	return state;
}

export const numbers = (line: Line) => line.tickets().map(({ number }) => number);

/** Leaves the gate under test outermost, admitted in a line of its own, whatever runs the tests. */
export function outermost() {
	stubEnv("QUEST_GATE_ADMITTED", undefined);
	stubEnv("QUEST_GATE_PRIORITY", undefined);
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
export function just(dir: string, recipe: string): [string, ...string[]] {
	const justfile = join(dir, "justfile");
	writeFileSync(justfile, `phase:\n    ${recipe}\n`);
	return ["just", "--justfile", justfile, "--working-directory", dir, "phase"];
}

/** Runs a shell recipe in `dir` from a temporary script. */
export function shell(dir: string, recipe: string): string[] {
	const script = join(dir, "recipe.sh");
	writeFileSync(
		script,
		`#!/bin/sh
set -eu
${recipe}
`,
		{ mode: 0o755 },
	);
	return [script];
}

/**
 * A check's phase: the shell wrapper runs a Bash script that traps SIGTERM and SIGHUP, which runs `leaf` under
 * GNU time. Bash runs a trap only once its foreground command ends, and GNU time dies on either
 * signal without forwarding it, so only a signal delivered to every layer reaches the leaf.
 */
export function phase(dir: string, leaf: string): string[] {
	const script = join(dir, "phase.sh");
	writeFileSync(
		script,
		`trap 'exit 143' TERM\ntrap 'exit 129' HUP\ncommand time -o /dev/null ${quote(process.execPath)} ${quote(leaf)}\n`,
	);
	return shell(dir, `bash ${quote(script)}`);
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
