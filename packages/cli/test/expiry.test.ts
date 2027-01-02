// Real stores and Git refs in disposable clones. Only the answers from the forge are simulated.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { pinOf, prunePins } from "../src/review/pins";
import type { RoundRecord } from "../src/review/reducer";
import { openStore, sessionPath } from "../src/review/state";
import { type PostedOn, type PullState, pullKey } from "../src/review/types";
import { acquire, save, unlock } from "../src/sys/state-io";
import { initRepository } from "./fixture";
import { git } from "./review-fakes";
import { finish, pick } from "./review-log";

const pull = (number: number): PostedOn => ({ repository: "acme/widget", number });
const merged = (pulls: PostedOn[]) => new Map(pulls.map((p) => [pullKey(p), "MERGED" as const]));

function fixture() {
	const root = initRepository();
	git(root, "commit", "--allow-empty", "-qm", "head");
	const head = git(root, "rev-parse", "HEAD");
	const common = join(root, ".git");
	const dir = join(common, "quest", "review");
	mkdirSync(dir, { recursive: true });
	const path = (number: number, own = false) => sessionPath(common, pullKey(pull(number)), own);
	const last = (name: string, own = false) => `${sessionPath(common, name, own)}.last`;
	const log = (number: number, prior: RoundRecord[] = [], own = false) => {
		const records = [...prior, { ...finish(number, pick, "S", { head }), pull: pull(number) }];
		save(path(number, own), records);
		return records;
	};
	const pin = (number: number) => {
		const ref = pinOf(pull(number), head);
		git(root, "update-ref", ref, head);
		return () => git(root, "for-each-ref", "--format=%(refname)", ref) === ref;
	};
	return { root, common, dir, head, path, last, log, pin };
}

test("a later cleanup expires the merged log, dead pointer and pin together, but keeps a closed PR resumable", async () => {
	const { root, common, path, last, log, pin } = fixture();
	log(1);
	save(last("gone"), pullKey(pull(1)));
	const pinned = pin(1);
	for (const state of ["OPEN", "CLOSED", "MERGED"] as const) {
		await prunePins(root, common, async (asked) => {
			expect(asked).toEqual([pull(1)]);
			return new Map([[pullKey(pull(1)), state]]);
		});
		expect([existsSync(path(1)), existsSync(last("gone")), pinned()]).toEqual(Array(3).fill(state !== "MERGED"));
		if (state === "CLOSED") {
			const replacement = await openStore(common, "gone", pull(2), { isolated: false });
			replacement.release();
			expect(replacement.saved?.floor.pull).toEqual(pull(1));
		}
	}
});

test("live local and upstream pointers protect their own logs and the full chain of predecessors", async () => {
	const { root, common, path, last, log, pin } = fixture();
	const pinned = pin(1);
	log(3, log(2, log(1)));
	log(3, [], true);
	log(4, [], true);
	save(last("main"), pullKey(pull(3)));
	save(last("upstream", true), pullKey(pull(4)));
	git(root, "config", "branch.main.merge", "refs/heads/upstream");
	await prunePins(root, common, async (asked) => {
		expect(asked).toEqual([pull(3)]);
		return merged(asked);
	});
	expect(existsSync(path(3, true))).toBe(false);
	for (const file of [path(1), path(2), path(3), path(4, true), last("main"), last("upstream", true)])
		expect(existsSync(file)).toBe(true);
	expect(pinned()).toBe(true);
	rmSync(last("main"));
	git(root, "config", "--unset", "branch.main.merge");
	await prunePins(root, common, async (asked) => merged(asked));
	for (const file of [path(1), path(2), path(3), path(4, true), last("upstream", true)])
		expect(existsSync(file)).toBe(false);
	expect(pinned()).toBe(false);
});

test("a lock held before or taken during the lookup protects a log and its predecessors without blocking unrelated expiry", async () => {
	const { root, common, path, log } = fixture();
	log(2, log(1));
	log(4, log(3));
	log(5);
	log(6);
	const foreign = `${path(6)}.lock`;
	mkdirSync(foreign);
	save(join(foreign, "foreign.json"), { host: `other-${hostname()}`, pid: process.pid });
	const first = await openStore(common, "topic", pull(2), { isolated: true });
	let second: typeof first | undefined;
	try {
		await prunePins(root, common, async (asked) => {
			expect(asked.map((p) => p.number).sort()).toEqual([3, 4, 5]);
			second = await openStore(common, "other", pull(4), { isolated: true });
			return merged(asked);
		});
		expect([1, 2, 3, 4, 5, 6].map((n) => existsSync(path(n)))).toEqual([true, true, true, true, false, true]);
	} finally {
		first.release();
		second?.release();
	}
});

test("a new log, pointer or continuation saved while the forge answers survives the pass", async () => {
	const { root, common, path, last, log } = fixture();
	const first = log(1);
	log(2);
	log(3);
	await prunePins(root, common, async (asked) => {
		log(4, first);
		save(last("main"), pullKey(pull(2)));
		log(3, first);
		return merged(asked);
	});
	for (const n of [1, 2, 3, 4]) expect(existsSync(path(n))).toBe(true);
});

test("a branch still opening its last PR protects the pointer and log even after the branch disappears", async () => {
	const { root, common, path, last, log } = fixture();
	log(1);
	save(last("gone"), pullKey(pull(1)));
	const lock = `${sessionPath(common, "gone")}.lock`;
	let token: string | undefined;
	try {
		await prunePins(root, common, async (asked) => {
			token = acquire(lock, "checkout");
			return merged(asked);
		});
		expect(existsSync(path(1))).toBe(true);
		expect(existsSync(last("gone"))).toBe(true);
	} finally {
		if (token) unlock(lock, token);
	}
});

function age(path: string, value = "{") {
	writeFileSync(path, value);
	utimesSync(path, 0, 0);
}

test("a failed or incomplete batch keeps every file, including stale legacy state, and all pins they need", async () => {
	const { root, common, dir, path, log, pin } = fixture();
	log(1);
	log(2);
	const pinned = pin(1);
	age(path(1).replace(".v3.", ".v2."));
	const before = readdirSync(dir);
	await expect(
		prunePins(root, common, async () => {
			throw new Error("offline");
		}),
	).rejects.toThrow("offline");
	expect(readdirSync(dir)).toEqual(before);
	expect(pinned()).toBe(true);
	await prunePins(root, common, async () => merged([pull(1)]));
	expect(readdirSync(dir)).toEqual(before);
	expect(pinned()).toBe(true);
});

test("an inaccessible fork cannot keep an unrelated closed PR's unused pins", async () => {
	const { root, common, path, log } = fixture();
	log(1);
	log(2);
	git(root, "commit", "--allow-empty", "-qm", "unneeded");
	const unused = git(root, "rev-parse", "HEAD");
	const fork = { repository: "gone/widget", number: 1 };
	for (const p of [pull(1), pull(3), fork]) git(root, "update-ref", pinOf(p, unused), unused);
	await prunePins(root, common, async (asked) => {
		expect(asked).toContainEqual(fork);
		return new Map([...merged([pull(1), pull(2)]), [pullKey(pull(3)), "CLOSED" as const]]);
	});
	expect(existsSync(path(1)) && existsSync(path(2))).toBe(true);
	expect(git(root, "for-each-ref", "--format=%(refname)", "refs/quest/reviewed")).toBe(pinOf(fork, unused));
});

test("a dead owner's lock and an unreadable pointer don't strand a merged log, its checkpoints or its pin", async () => {
	const { root, common, path, log, last, pin, head } = fixture();
	log(1);
	const pinned = pin(1);
	const lock = `${path(1)}.lock`;
	mkdirSync(lock);
	const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
	expect(exited.status).toBe(0);
	save(join(lock, "abandoned.json"), { host: hostname(), pid: exited.pid });
	writeFileSync(last("corrupt"), "{");
	const shown = path(1).replace(/\.json$/, ".shown");
	const seats = path(1).replace(/\.json$/, ".seats.json");
	save(seats, { seat: { round: { head } } });
	writeFileSync(shown, "digest");
	await prunePins(root, common, async (asked) => merged(asked));
	for (const file of [lock, path(1), shown, seats]) expect(existsSync(file)).toBe(false);
	expect(existsSync(last("corrupt"))).toBe(true);
	expect(pinned()).toBe(false);
});

test("SHA-only pins require a readable expiring owner's merged answer and no other claim to the head", async () => {
	for (const source of ["snapshot", "log", "mismatched", "mentioned", "ambiguous", "needed", "closed", "open"]) {
		const { root, common, head, path } = fixture();
		const ref = `refs/quest/reviewed/${head}`;
		git(root, "update-ref", ref, head);
		const old = (n: number) => path(n).replace(".v3.", ".v2.");
		const history = (n: number) => JSON.stringify([{ ...finish(n, pick, "M", { head }), pull: pull(n) }]);
		if (source === "snapshot") age(path(1).replace(".v3.", "."), JSON.stringify({ floor: { head, pull: pull(1) } }));
		else if (source === "mentioned")
			age(old(1), JSON.stringify([{ ...finish(1, pick, "M"), pull: pull(1), mergeBase: head }]));
		else age(old(1), history(source === "mismatched" ? 2 : 1));
		if (source === "ambiguous") age(old(2), history(2));
		if (source === "needed") save(path(2).replace(".json", ".seats.json"), { head });
		await prunePins(root, common, async (asked) => {
			expect(asked).toEqual([pull(1)]);
			if (source === "closed" || source === "open")
				return new Map([[pullKey(pull(1)), source === "closed" ? "CLOSED" : "OPEN"]]);
			return merged(asked);
		});
		expect(git(root, "for-each-ref", "--format=%(refname)", ref), source).toBe(
			source === "snapshot" || source === "log" ? "" : ref,
		);
	}
});

test("a snapshot owns each seat's older heads unless a replacement made their PR ambiguous", async () => {
	for (const continuedFrom of [undefined, "previous"]) {
		const { root, common, path, head } = fixture();
		const another = (message: string) => {
			git(root, "commit", "--allow-empty", "-qm", message);
			return git(root, "rev-parse", "HEAD");
		};
		const last = another("second seat");
		const floor = another("latest");
		const ref = (sha: string) => `refs/quest/reviewed/${sha}`;
		for (const sha of [head, last, floor]) git(root, "update-ref", ref(sha), sha);
		const snapshot = {
			floor: { head: floor, pull: pull(1) },
			continuedFrom,
			sessions: [{ rounds: [{ head }], last: { head: last } }],
		};
		age(path(1).replace(".v3.", "."), JSON.stringify(snapshot));
		await prunePins(root, common, async (asked) => merged(asked));
		expect(git(root, "for-each-ref", "--format=%(refname)", "refs/quest/reviewed")).toBe(
			continuedFrom ? [ref(head), ref(last)].sort().join("\n") : "",
		);
	}
});

test("only aged, unlocked pre-v3 logs and pointers expire, releasing their pins in this pass", async () => {
	const { root, common, dir, path, head, pin } = fixture();
	const base = path(1).replace(".v3.json", "");
	const pinned = pin(1);
	const old = [".json", ".json.last", ".v2.json", ".v2.json.last"];
	for (const suffix of old) age(base + suffix);
	age(`${base}.json`, JSON.stringify({ head }));
	for (const suffix of [".v2.seats.json", ".v3.json", ".v4.json", ".seats.json"]) age(base + suffix);
	save(path(2).replace(".v3.", ".v2."), {});
	age(join(dir, "other.json"));
	const lock = `${base}.v2.json.lock`;
	const token = acquire(lock, "fixture");
	try {
		await prunePins(root, common, async (asked) => merged(asked));
		expect(old.map((suffix) => existsSync(base + suffix))).toEqual([false, false, true, true]);
		expect(pinned()).toBe(false);
	} finally {
		unlock(lock, token);
	}
	await prunePins(root, common, async () => {
		throw new Error("no PRs to look up");
	});
	expect(old.some((suffix) => existsSync(base + suffix))).toBe(false);
	expect(readdirSync(dir)).toHaveLength(6);
});

test("expiry matches reachability in random graphs of PR replacements, locks and branch pointers", async () => {
	const { root, common, dir, path, last, log } = fixture();
	const size = 9;
	for (let n = 1; n <= size; n++) git(root, "branch", `topic-${n}`);
	const graph = fc.array(
		fc.record({
			parent: fc.nat({ max: size }),
			state: fc.constantFrom<PullState>("MERGED", "MERGED", "MERGED", "CLOSED", "OPEN"),
			locked: fc.boolean(),
			branch: fc.constantFrom("live", "gone", "none"),
		}),
		{ minLength: 1, maxLength: size },
	);
	await fc.assert(
		fc.asyncProperty(graph, async (nodes) => {
			rmSync(dir, { recursive: true });
			mkdirSync(dir);
			const records: RoundRecord[][] = [[]];
			const wanted = new Set<number>();
			const locks = new Map<string, string>();
			try {
				for (const [index, node] of nodes.entries()) {
					const n = index + 1;
					const parent = node.parent % n;
					records[n] = log(n, records[parent]);
					if (node.branch !== "none") save(last(node.branch === "live" ? `topic-${n}` : `gone-${n}`), pullKey(pull(n)));
					if (node.locked) {
						const lock = `${path(n)}.lock`;
						locks.set(lock, acquire(lock, "fixture"));
					}
					// Independent oracle: every PR in the literal history of a surviving leaf is needed.
					if (node.locked || node.branch === "live" || node.state !== "MERGED") {
						for (const record of records[n]!) if (record.kind === "round") wanted.add(record.pull!.number);
					}
				}
				await prunePins(
					root,
					common,
					async (asked) => new Map(asked.map((p) => [pullKey(p), nodes[p.number - 1]!.state])),
				);
				for (const [index, node] of nodes.entries()) {
					const n = index + 1;
					expect(existsSync(path(n))).toBe(wanted.has(n));
					if (node.branch !== "none")
						expect(existsSync(last(node.branch === "live" ? `topic-${n}` : `gone-${n}`))).toBe(wanted.has(n));
				}
			} finally {
				for (const [lock, token] of locks) unlock(lock, token);
			}
		}),
	);
});
