import { describe, expect, test } from "vitest";
import { type Held, type Proc, adopt, parse } from "../src/cli/tracked";

const proc = (pid: number, ppid: number, pgid: number, extra: Partial<Proc> = {}): Proc => ({
	pid,
	ppid,
	pgid,
	start: `start-${pid}`,
	zombie: false,
	...extra,
});

/** A run rooted at process 10, which shares the supervisor's group 1. */
const rooted = (): Held => ({ processes: new Map([[10, "start-10"]]), groups: new Set() });

const pids = (procs: Proc[]) => procs.map((p) => p.pid).sort((a, b) => a - b);

describe("parse", () => {
	test("keeps this user's processes and the start time's spaces", () => {
		const output = [
			"  501   10     1    10 Ss   Sat Nov 28 19:36:26 2026",
			"    0   11     1    11 S    Sat Nov 28 19:36:27 2026",
			"  501   12    10    10 Z    Sat Nov 28 19:36:28 2026",
			"",
		].join("\n");
		expect(parse(output, 501)).toEqual([
			{ pid: 10, ppid: 1, pgid: 10, start: "Sat Nov 28 19:36:26 2026", zombie: false },
			{ pid: 12, ppid: 10, pgid: 10, start: "Sat Nov 28 19:36:28 2026", zombie: true },
		]);
	});
});

describe("adopt", () => {
	test("holds descendants listed before their parents, and none of the supervisor's group", () => {
		const held = rooted();
		const procs = [proc(30, 20, 1), proc(20, 10, 1), proc(10, 5, 1), proc(5, 1, 1), proc(40, 1, 1)];
		expect(pids(adopt(held, procs))).toEqual([10, 20, 30]);
		expect([...held.groups]).toEqual([]);
	});

	test("keeps holding a session leader once orphaned, and adopts its group's orphans", () => {
		const held = rooted();
		// A tool command leads a session of its own and forks a child into it.
		adopt(held, [proc(10, 5, 1), proc(20, 10, 20), proc(21, 20, 20)]);
		expect([...held.groups]).toEqual([20]);
		// The command and the root exit; the child is orphaned, and a grandchild it forked later is too.
		expect(pids(adopt(held, [proc(21, 1, 20), proc(22, 1, 20)]))).toEqual([21, 22]);
	});

	test("forgets an exited process whose PID was reused", () => {
		const held = rooted();
		adopt(held, [proc(10, 5, 1), proc(20, 10, 1)]);
		expect(adopt(held, [proc(20, 1, 1, { start: "later" }), proc(30, 20, 1)])).toEqual([]);
		expect(held.processes.size).toBe(0);
	});

	test("forgets a group once nothing belongs to it, so a later group with that ID is not held", () => {
		const held = rooted();
		adopt(held, [proc(10, 5, 1), proc(20, 10, 20)]);
		expect(adopt(held, [proc(10, 5, 1)])).toHaveLength(1);
		expect([...held.groups]).toEqual([]);
		expect(pids(adopt(held, [proc(10, 5, 1), proc(20, 1, 20, { start: "later" })]))).toEqual([10]);
	});

	test("keeps a group while only a zombie belongs to it, but never counts a zombie as running", () => {
		const held = rooted();
		adopt(held, [proc(10, 5, 1), proc(20, 10, 20)]);
		expect(pids(adopt(held, [proc(10, 5, 1), proc(20, 10, 20, { zombie: true })]))).toEqual([10]);
		expect([...held.groups]).toEqual([20]);
	});
});
