// Real stores and Git refs in disposable clones. Only the answers from the forge are simulated.
import { expect, setSystemTime, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { pinOf, prunePins } from "../src/review/pins";
import type { RoundRecord } from "../src/review/reducer";
import { openStore, parseState, sessionPath } from "../src/review/state";
import { type PostedOn, type PullState, pullKey } from "../src/review/types";
import * as stateIO from "../src/sys/state-io";
import { acquire, save, unlock } from "../src/sys/state-io";
import { initRepository, onTestEnd } from "./fixture";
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
		if (own) mkdirSync(join(dir, "own"), { recursive: true });
		const records = [...prior, { ...finish(number, pick, "S", { head }), pull: pull(number) }];
		save(path(number, own), records);
		return records;
	};
	const pin = (number: number, target = head) => {
		const ref = pinOf(pull(number), target);
		git(root, "update-ref", ref, target);
		return () => git(root, "for-each-ref", "--format=%(refname)", ref) === ref;
	};
	return { root, common, dir, head, path, last, log, pin };
}

function missingFixture() {
	const f = fixture();
	const clock = (n: number) => `${f.path(n)}.missing.v1.json`;
	const clocks = () =>
		Object.fromEntries(
			readdirSync(f.dir)
				.filter((name) => name.endsWith(".missing.v1.json"))
				.map((name) => {
					const { key, since } = JSON.parse(readFileSync(join(f.dir, name), "utf8"));
					return [key, since];
				}),
		);
	const day = (n: number) => setSystemTime(Date.UTC(2027, 0, 2 + n));
	onTestEnd(async () => void setSystemTime());
	const check = (n: number, state: PullState = "MISSING") => {
		day(n);
		return prunePins(f.root, f.common, async (asked) => new Map(asked.map((p) => [pullKey(p), state])));
	};
	return { ...f, day, check, clocks, clock, clockFile: clock(1) };
}

function foreignLock(lock: string) {
	mkdirSync(lock, { recursive: true });
	save(join(lock, "foreign.json"), { host: `other-${hostname()}`, pid: process.pid });
}

test("another host cleaning one PR cannot interrupt opening or saving a different PR", async () => {
	const { common, path, log, check, pin } = missingFixture();
	const pinned = pin(1);
	const records = log(2);
	const store = await openStore(common, "topic", pull(2), { isolated: true });
	// Model the foreign cleanup's critical section, including the previous clone-wide lock.
	foreignLock(`${path(1)}.lock`);
	foreignLock(join(common, "quest", "review-missing.v1.json.lock"));
	try {
		store.savePending({ state: parseState(records) });
		expect(existsSync(path(2))).toBe(true);
		const other = await openStore(common, "other", pull(3), { isolated: true });
		other.release();
		await check(0, "MERGED");
		expect(pinned()).toBe(true);
	} finally {
		store.release();
	}
});

test("a review holds off same-PR pin cleanup and clears both clocks before its first save", async () => {
	const { root, common, last, log, pin, check, clocks } = missingFixture();
	log(1, [], true);
	git(root, "commit", "--allow-empty", "-qm", "other head");
	const pinned = pin(2, git(root, "rev-parse", "HEAD"));
	await check(0);
	expect(Object.keys(clocks())).toHaveLength(2);
	save(last("topic", true), pullKey(pull(1)));
	const store = await openStore(common, "topic", pull(2), { isolated: false, own: true });
	try {
		expect(store.saved?.floor.pull).toEqual(pull(1));
		expect(clocks()).toEqual({});
		await check(15, "CLOSED");
		expect(pinned()).toBe(true);
	} finally {
		store.release();
	}
	await check(16, "CLOSED");
	expect(pinned()).toBe(false);
});

test("a review saved between log expiry and ref deletion keeps the pin it just claimed", async () => {
	const { root, common, path, log, pin } = fixture();
	log(1);
	const pinned = pin(1);
	const original = stateIO.unlock;
	let saved = false;
	const interleave = spyOn(stateIO, "unlock").mockImplementation((lock, token) => {
		original(lock, token);
		if (!saved && lock === `${path(1)}.lock` && !existsSync(path(1))) {
			saved = true;
			log(1);
		}
	});
	try {
		await prunePins(root, common, async (asked) => merged(asked));
		expect(saved).toBe(true);
		expect(pinned()).toBe(true);
	} finally {
		interleave.mockRestore();
	}
});

test("a pin with no log reclaims a dead owner's lock in every layout", async () => {
	const { common, path, pin, check } = missingFixture();
	const pinned = pin(1);
	const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
	expect(exited.status).toBe(0);
	for (const file of [path(1), path(1, true), sessionPath(common, `own:${pullKey(pull(1))}`)]) {
		const lock = `${file}.lock`;
		mkdirSync(lock, { recursive: true });
		save(join(lock, "dead.json"), { host: hostname(), pid: exited.pid });
	}
	await check(0);
	await check(14);
	expect(pinned()).toBe(false);
});

test("a foreign lock protects a pin without a log and skips only its PR", async () => {
	const { path, pin, check } = missingFixture();
	const locked = pin(1);
	const free = pin(2);
	foreignLock(`${path(1, true)}.lock`);
	await check(0, "MERGED");
	expect([locked(), free()]).toEqual([true, false]);
});

test("cleanup removes a leftover PR clock even with no logs or refs to query", async () => {
	const { clock, check } = missingFixture();
	save(clock(1), { key: pullKey(pull(1)), since: Date.UTC(2027, 0, 1) });
	await check(1);
	expect(existsSync(clock(1))).toBe(false);
});

test("a missing PR keeps both logs and a pin for 13 days and retires them after 14", async () => {
	const { log, path, pin, check, clocks } = missingFixture();
	log(1);
	log(1, [], true);
	const pinned = pin(1);
	await check(0);
	await check(13);
	expect([existsSync(path(1)), existsSync(path(1, true)), pinned()]).toEqual([true, true, true]);
	await check(14);
	expect([existsSync(path(1)), existsSync(path(1, true)), pinned()]).toEqual([false, false, false]);
	expect(clocks()).toEqual({});
});

test("a pin without a log starts aging only on a definite missing answer and outages never advance it", async () => {
	const { root, common, pin, day, check, clocks } = missingFixture();
	const pinned = pin(1);
	const outage = async (n: number) => {
		day(n);
		await expect(
			prunePins(root, common, async () => {
				throw new Error("offline");
			}),
		).rejects.toThrow("offline");
		await prunePins(root, common, async () => new Map());
	};
	await outage(0);
	expect(clocks()).toEqual({});
	await check(16);
	expect(pinned()).toBe(true);
	const first = clocks();
	expect(first).toEqual({ [pullKey(pull(1))]: Date.now() });
	await outage(31);
	expect(clocks()).toEqual(first);
	expect(pinned()).toBe(true);
	await check(32);
	expect(pinned()).toBe(false);
	expect(clocks()).toEqual({});
});

test("a readable PR resets its clock and so does a new saved review", async () => {
	const { common, log, path, check, clocks } = missingFixture();
	const records = log(1);
	await check(0);
	expect(clocks()).toEqual({ [pullKey(pull(1))]: Date.now() });
	await check(13, "CLOSED");
	expect(clocks()).toEqual({});
	await check(15);
	expect(clocks()).toEqual({ [pullKey(pull(1))]: Date.now() });
	expect(existsSync(path(1))).toBe(true);
	const store = await openStore(common, "feature", pull(1), { isolated: true });
	try {
		store.savePending({ state: parseState(records) });
	} finally {
		store.release();
	}
	expect(clocks()).toEqual({});
	await check(31);
	expect(existsSync(path(1))).toBe(true);
	await check(32, "MERGED");
	expect(existsSync(path(1))).toBe(false);
	expect(clocks()).toEqual({});
});

test("a corrupt or malformed clock never authorizes retirement", async () => {
	const { pin, check, clocks, clockFile } = missingFixture();
	const pinned = pin(1);
	for (const [i, text] of [
		"{",
		JSON.stringify({ key: pullKey(pull(1)), since: -1 }),
		JSON.stringify({ key: pullKey(pull(1)), since: "0" }),
		JSON.stringify({ key: pullKey(pull(2)), since: 1 }),
	].entries()) {
		writeFileSync(clockFile, text);
		await check(15 * i);
		expect(pinned()).toBe(true);
		expect(clocks()).toEqual({ [pullKey(pull(1))]: Date.now() });
	}
});

test("overlapping cleanups preserve both clocks and cannot overwrite a readable reset", async () => {
	const { root, common, log, path, day, check, clocks } = missingFixture();
	log(1);
	log(2);
	const one = pullKey(pull(1)),
		two = pullKey(pull(2));
	const missing = (key: string) => new Map([[key, "MISSING" as const]]);
	day(0);
	await prunePins(root, common, async () => {
		await prunePins(root, common, async () => missing(two));
		return missing(one);
	});
	expect(clocks()).toEqual({ [one]: Date.now(), [two]: Date.now() });
	day(15);
	await prunePins(root, common, async () => {
		await prunePins(root, common, async () => new Map([[one, "OPEN" as const]]));
		return missing(one);
	});
	expect(existsSync(path(1))).toBe(true);
	await check(16);
	expect([1, 2].map((n) => existsSync(path(n)))).toEqual([true, false]);
	rmSync(path(1));
	await check(17);
	expect(clocks()).toEqual({});
});

test("a readable answer clears even a clock started while the lookup was in flight", async () => {
	const { root, common, log, check, clocks } = missingFixture();
	log(1);
	await prunePins(root, common, async () => {
		await check(0);
		expect(Object.keys(clocks())).toHaveLength(1);
		return new Map([[pullKey(pull(1)), "OPEN"]]);
	});
	expect(clocks()).toEqual({});
});

test("a new review during a missing lookup invalidates its earlier clock even before saving", async () => {
	const { root, common, log, path, day, check, clocks } = missingFixture();
	log(1);
	await check(0);
	day(15);
	await prunePins(root, common, async () => {
		const store = await openStore(common, "feature", pull(1), { isolated: true });
		store.release();
		return new Map([[pullKey(pull(1)), "MISSING"]]);
	});
	expect(clocks()).toEqual({});
	expect(existsSync(path(1))).toBe(true);
});

test("live, locked and continued logs survive the missing grace period", async () => {
	const { log, path, last, check } = missingFixture();
	log(2, log(1));
	log(3);
	await check(0);
	save(last("main"), pullKey(pull(2)));
	const lock = `${path(3)}.lock`;
	const token = acquire(lock, "review");
	try {
		await check(16);
		expect([1, 2, 3].map((n) => existsSync(path(n)))).toEqual([true, true, true]);
	} finally {
		unlock(lock, token);
	}
	rmSync(last("main"));
	await check(17);
	expect([1, 2, 3].map((n) => existsSync(path(n)))).toEqual([false, false, false]);
});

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

test("an outage changes nothing and a partial answer keeps the unanswered PR and its chain", async () => {
	const { root, common, dir, path, log, pin } = fixture();
	log(2, log(1));
	log(3);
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
	await prunePins(root, common, async () => merged([pull(1), pull(3)]));
	expect([1, 2, 3].map((n) => existsSync(path(n)))).toEqual([true, true, false]);
	expect(pinned()).toBe(true);
});

test("an inaccessible fork cannot block merged logs or unrelated unused pins", async () => {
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
	expect([existsSync(path(1)), existsSync(path(2))]).toEqual([false, false]);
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

test("a SHA-only pin expires two weeks after #3103, only once no saved file needs it", async () => {
	const { root, common, head, path } = fixture();
	const ref = `refs/quest/reviewed/${head}`;
	git(root, "update-ref", ref, head);
	onTestEnd(async () => void setSystemTime());
	const check = async (when: string) => {
		setSystemTime(new Date(when));
		await prunePins(root, common, async () => {
			throw new Error("no owner lookup");
		});
		return git(root, "for-each-ref", "--format=%(refname)", ref);
	};
	expect(await check("2027-01-15T18:10:37Z")).toBe(ref);
	const checkpoint = path(1).replace(".json", ".seats.json");
	save(checkpoint, { head });
	expect(await check("2027-01-15T18:10:39Z")).toBe(ref);
	rmSync(checkpoint);
	expect(await check("2027-01-15T18:10:39Z")).toBe("");
});

test("each namespace keeps its own live pointer and sweeps dead orphans", async () => {
	const { root, common, path, last, log } = fixture();
	log(1);
	log(1, [], true);
	save(last("main", true), pullKey(pull(1)));
	save(last("gone"), pullKey(pull(1)));
	for (const own of [false, true]) save(last("missing", own), pullKey(pull(2)));
	await prunePins(root, common, async (asked) => merged(asked));
	expect([false, true].map((own) => existsSync(last("missing", own)))).toEqual([false, false]);
	expect([path(1), last("gone"), path(1, true), last("main", true)].map((p) => existsSync(p))).toEqual([
		false,
		false,
		true,
		true,
	]);
});

test("a locked dead pointer never follows the other namespace's expiring log", async () => {
	const { root, common, path, last, log } = fixture();
	log(1);
	log(1, [], true);
	for (const own of [false, true]) save(last("gone", own), pullKey(pull(1)));
	const lock = `${sessionPath(common, "gone", true)}.lock`;
	const token = acquire(lock, "checkout");
	try {
		await prunePins(root, common, async (asked) => merged(asked));
		expect([path(1), last("gone"), path(1, true), last("gone", true)].map((p) => existsSync(p))).toEqual([
			false,
			false,
			true,
			true,
		]);
	} finally {
		unlock(lock, token);
	}
});

test("old flat own logs expire by age while a closed PR's current logs stay resumable", async () => {
	const { root, common, log, pin, path } = fixture();
	const old = sessionPath(common, `own:${pullKey(pull(1))}`);
	const records = log(1, [], true);
	rmSync(path(1, true));
	save(old, records);
	const pinned = pin(1);
	await prunePins(root, common, async (asked) => merged(asked));
	expect([existsSync(old), pinned()]).toEqual([true, true]);
	utimesSync(old, 0, 0);
	const closed = async (asked: PostedOn[]) => new Map(asked.map((p) => [pullKey(p), "CLOSED" as const]));
	const lock = `${old}.lock`;
	const token = acquire(lock, "old build");
	try {
		await prunePins(root, common, closed);
		expect([existsSync(old), pinned()]).toEqual([true, true]);
	} finally {
		unlock(lock, token);
	}
	await prunePins(root, common, closed);
	expect([existsSync(old), pinned()]).toEqual([false, false]);
	log(1, [], true);
	await prunePins(root, common, closed);
	expect(existsSync(path(1, true))).toBe(true);
});

test("a merged pin and its aged flat own log expire together under the same lock", async () => {
	const { root, common, path, log, pin } = fixture();
	const old = sessionPath(common, `own:${pullKey(pull(1))}`);
	const records = log(1, [], true);
	rmSync(path(1, true));
	age(old, JSON.stringify(records));
	const pinned = pin(1);
	await prunePins(root, common, async (asked) => merged(asked));
	expect([existsSync(old), pinned()]).toEqual([false, false]);
});

test("a second repo's unresolved pin protects the shared PR ref at the same head", async () => {
	const { root, common, head, pin } = fixture();
	const at = "refs/quest/pr/1";
	const fork = pinOf({ repository: "elsewhere/widget", number: 1 }, head);
	const pinned = pin(1);
	for (const ref of [at, fork]) git(root, "update-ref", ref, head);
	await prunePins(root, common, async () => merged([pull(1)]));
	expect(pinned()).toBe(false);
	expect(git(root, "for-each-ref", "--format=%(refname)", at)).toBe(at);
});

test("a fresh checkpoint written during lookup keeps a merged log and pin", async () => {
	const { root, common, head, pin, path, log } = fixture();
	log(1);
	const pinned = pin(1);
	const seats = path(1).replace(".json", ".seats.json");
	await prunePins(root, common, async (asked) => {
		save(seats, { head });
		return merged(asked);
	});
	expect([existsSync(seats), existsSync(path(1)), pinned()]).toEqual([true, true, true]);
});

test("a pre-move branch-only own log ages out without affecting the current branch", async () => {
	const { root, common, head } = fixture();
	const old = sessionPath(common, "own:topic");
	const current = sessionPath(common, "topic");
	for (const path of [old, current])
		age(path, JSON.stringify([{ ...finish(1, pick, "M", { head }), pull: undefined }]));
	await prunePins(root, common, async () => new Map());
	expect([existsSync(old), existsSync(current)]).toEqual([false, true]);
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
	expect(readdirSync(dir).sort()).toEqual(
		[
			...[".v2.seats.json", ".v3.json", ".v4.json", ".seats.json"].map((suffix) => base.slice(dir.length + 1) + suffix),
			path(2)
				.slice(dir.length + 1)
				.replace(".v3.", ".v2."),
			"other.json",
			"own",
		].sort(),
	);
	expect(readdirSync(join(dir, "own"))).toEqual([]);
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
