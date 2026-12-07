import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { type Held, type Proc, type System, Tree, adopt, parse } from "../packages/cli/src/tracked";
import { tempDir } from "./fixture";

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

describe("adopt by the run's mark", () => {
	const mark = "QUEST_WORKTREE_RUN=run-1";

	test("reads the mark only in environments, and holds an unwatched orphan that carries it", () => {
		const output = [
			"  501   10     5     1 S    Sat Nov 28 19:36:26 2026 /bin/sh -c x QUEST_WORKTREE_RUN=run-1",
			"  501   30     1    20 S    Sat Nov 28 19:36:27 2026 server --port 1 HOME=/ QUEST_WORKTREE_RUN=run-1",
			"  501   40     1    40 S    Sat Nov 28 19:36:28 2026 server QUEST_WORKTREE_RUN=run-10",
			"  501   50     1    50 S    Sat Nov 28 19:36:29 2026 grep QUEST_WORKTREE_RUN=run-1",
			"  501   60     1    60 S    Sat Nov 28 19:36:30 2026 server QUEST_WORKTREE_RUN=run-1",
		].join("\n");
		// Process 60 executed another program between the two snapshots, so its environment is unknown.
		const args = [
			"10 /bin/sh -c x",
			"30 server --port 1",
			"40 server",
			"50 grep QUEST_WORKTREE_RUN=run-1",
			"60 sh",
		];
		const procs = parse(output, 501, args.join("\n"));
		expect(procs.map((p) => p.environment)).toEqual([
			["QUEST_WORKTREE_RUN=run-1"],
			["HOME=/", "QUEST_WORKTREE_RUN=run-1"],
			["QUEST_WORKTREE_RUN=run-10"],
			[],
			[],
		]);
		const held: Held = { processes: new Map(), groups: new Set() };
		expect(pids(adopt(held, procs, mark))).toEqual([10, 30]);
	});

	test("an unwatched tree drops a saved group no held process still belongs to", () => {
		// The supervisor saved group 20; after a crash its members exited and an unrelated group took the ID.
		const held: Held = { processes: new Map([[20, "start-20"]]), groups: new Set([20]) };
		const procs = [proc(20, 1, 20, { start: "later" }), proc(21, 20, 20, { start: "later" })];
		expect(adopt(held, procs, mark, true)).toEqual([]);
		expect([...held.groups]).toEqual([]);
	});

	test("an unwatched tree keeps a saved group a held process still belongs to", () => {
		const held: Held = { processes: new Map([[21, "start-21"]]), groups: new Set([20]) };
		expect(pids(adopt(held, [proc(21, 1, 20), proc(22, 1, 20)], mark, true))).toEqual([21, 22]);
	});
});

describe("Tree.kill", () => {
	const unit = "run-1";
	const mark = `QUEST_WORKTREE_RUN=${unit}`;

	test("stops and kills a descendant adopted only while draining, as one executing during the first reads", async () => {
		// The root shell (10) forked 30 and exited. While the stop passes read 30's environment, it was
		// mid-execve, so its arguments differed between the two `ps` calls and it showed no mark; its
		// parent was gone, so nothing held it. The drain's first read shows its mark.
		const signals: [number, NodeJS.Signals][] = [];
		let reads = 0;
		let alive = true;
		const system: System = {
			async snapshot() {
				reads += 1;
				if (reads > 50) throw new Error("kill waited on a process it never signalled");
				if (!alive) return [];
				return [proc(30, 1, 1, { environment: reads === 1 ? [] : [mark] })];
			},
			send(pid, name) {
				signals.push([pid, name]);
				if (name === "SIGKILL") alive = false;
			},
		};
		const tree = new Tree(join(tempDir(), "tree.json"), unit, { system });
		tree.held.processes.set(10, "start-10");
		await tree.kill();
		expect(signals).toEqual([
			[30, "SIGSTOP"],
			[30, "SIGKILL"],
		]);
	});

	test("waits for killed processes to exit without signalling them again", async () => {
		const signals: [number, NodeJS.Signals][] = [];
		let reads = 0;
		const system: System = {
			async snapshot() {
				reads += 1;
				// Still listed for a few reads after its SIGKILL, as the kernel tears it down.
				return reads <= 5 ? [proc(10, 5, 1)] : [];
			},
			send: (pid, name) => signals.push([pid, name]),
		};
		const tree = new Tree(join(tempDir(), "tree.json"), unit, { system });
		tree.held.processes.set(10, "start-10");
		await tree.kill();
		expect(signals).toEqual([
			[10, "SIGSTOP"],
			[10, "SIGKILL"],
		]);
		expect(reads).toBe(6);
	});
});
