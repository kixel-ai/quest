// Every saved-review file a run reads or writes is one its store holds the lock of.

import { expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "@kixel-ai/quest-test-support/teardown";
import * as fc from "fast-check";
import { ReviewInputError } from "../src/review/errors";
import { type RoundRecord, reduceRounds } from "../src/review/reducer";
import { openStore, parseState } from "../src/review/state";
import type { PostedOn } from "../src/review/types";
import { digest } from "../src/review/values";

const BRANCH = "topic";
const P: PostedOn = { repository: "o/r", number: 1 };
const Q: PostedOn = { repository: "o/r", number: 2 };
const key = ({ repository, number }: PostedOn) => `pr:${repository}#${number}`;
/** The branch's and each PR's files begin with their own digest. */
const names = new Map([BRANCH, key(P), key(Q)].map((each) => [digest(each), each]));

const log = (at: number, pull: PostedOn | undefined): RoundRecord[] => [
	{
		...{ kind: "round", at, started: at - 1, level: "S", pull, alone: false, mergeBase: "base" },
		given: { instructions: "i", rules: null, body: null },
		round: {
			...{ reviewer: "claude", model: "m", effort: "high", head: "head", branch: BRANCH },
			...{ base: { ref: "main", sha: "base" }, size: "S", sizeFrom: "--size", score: 9, rationale: "Checked." },
			...{ recommendation: null, round: 1, session: `s-${at}`, findings: [], notes: [], usage: [] },
			...{ unchanged: false, earlier: null },
		},
	},
];

/** Each kind of file a clone may hold, and the PR the branch's pointer names. A PR's state is only ever in its own file. */
const clone = fc.record({
	branch: fc.boolean(),
	last: fc.option(fc.constantFrom(P, Q)),
	p: fc.boolean(),
	q: fc.boolean(),
});
const target = fc.record({ pull: fc.constantFrom(undefined, P), isolated: fc.boolean() });

/** Write `held`'s files in a new clone, and say which it has. */
function saved(held: typeof clone extends fc.Arbitrary<infer T> ? T : never) {
	const common = tempDir();
	const dir = join(common, "quest", "review");
	mkdirSync(dir, { recursive: true });
	let at = 1;
	const put = (owner: string, suffix: string, value: unknown) =>
		writeFileSync(join(dir, `${digest(owner)}${suffix}`), JSON.stringify(value));
	if (held.branch) put(BRANCH, ".v3.json", log(at++, undefined));
	if (held.last !== null) put(BRANCH, ".v3.json.last", key(held.last));
	if (held.p) put(key(P), ".v3.json", log(at++, P));
	if (held.q) put(key(Q), ".v3.json", log(at++, Q));
	return { common, dir };
}

const owner = (name: string) => names.get(name.split(".")[0]!)!;
const files = (dir: string) =>
	new Map(
		readdirSync(dir)
			.filter((name) => !name.includes(".lock"))
			.map((name) => [name, readFileSync(join(dir, name), "utf8")]),
	);
/** The branch and PRs whose lock is taken in `dir`. */
const locked = (dir: string) =>
	new Set(readdirSync(dir).flatMap((name) => (name.endsWith(".lock") ? [owner(name)] : [])));

test("a store holds the lock of every file it reads, saves, or removes", async () => {
	await fc.assert(
		fc.asyncProperty(clone, target, fc.boolean(), async (held, { pull, isolated }, posts) => {
			const { common, dir } = saved(held);
			const open = (fresh: boolean) => openStore(common, BRANCH, pull, { isolated, fresh });
			const store = await open(false);
			const locks = locked(dir);
			try {
				const before = files(dir);
				const changed = () => {
					const after = files(dir);
					return [...new Set([...before.keys(), ...after.keys()])].filter(
						(name) => before.get(name) !== after.get(name),
					);
				};
				const kept = log(50, pull)[0] as Extract<RoundRecord, { kind: "round" }>;
				store.checkpoints.keep("seat", { round: kept.round, started: 49, at: 50 });
				const state = reduceRounds([...(store.saved?.records ?? []), ...log(99, pull)]);
				store.savePending({ state });
				if (posts) store.markCommitted({ result: { state, rounds: [] }, at: pull ?? null });
				expect(changed().length).toBeGreaterThan(0);
				expect(changed().filter((name) => !locks.has(owner(name)))).toEqual([]);
				// A PR's rounds stay out of the branch's file, as `clone` assumes of every one it starts from.
				for (const [name, text] of files(dir)) {
					if (!/^[0-9a-f]+\.v3\.json$/.test(name)) continue;
					const { floor } = parseState(JSON.parse(text));
					expect(floor.pull ? key(floor.pull) : BRANCH).toBe(owner(name));
				}

				// The next run of the same target reads what this one saved.
				store.release();
				expect(locked(dir).size).toBe(0);
				const again = await open(false);
				const { records } = again.saved!;
				again.release();
				expect(records.slice(0, state.records.length)).toEqual(
					JSON.parse(JSON.stringify(state.records)) as RoundRecord[],
				);
			} finally {
				store.release();
			}
		}),
		{ numRuns: 200 },
	);
});

test("a store reads no file it does not hold the lock of", async () => {
	await fc.assert(
		fc.asyncProperty(clone, target, async (held, { pull, isolated }) => {
			const { common, dir } = saved(held);
			const store = await openStore(common, BRANCH, pull, { isolated });
			const locks = locked(dir);
			store.release();
			// A file it reads stops it once corrupt.
			for (const [name, text] of files(dir)) {
				writeFileSync(join(dir, name), "{");
				const read = await openStore(common, BRANCH, pull, { isolated }).then(
					(opened) => opened.release(),
					(error: unknown) => error,
				);
				writeFileSync(join(dir, name), text);
				if (read === undefined) continue;
				expect(read).toBeInstanceOf(ReviewInputError);
				expect(locks.has(owner(name)), `read ${name} of ${owner(name)}`).toBe(true);
			}
		}),
		{ numRuns: 200 },
	);
});

test("stores that open at once all get their turn", async () => {
	await fc.assert(
		fc.asyncProperty(clone, fc.array(target, { minLength: 2, maxLength: 4 }), async (held, targets) => {
			const { common, dir } = saved(held);
			await Promise.all(
				targets.map(async ({ pull, isolated }) => {
					const store = await openStore(common, BRANCH, pull, { isolated });
					await Promise.resolve();
					store.release();
				}),
			);
			expect(locked(dir).size).toBe(0);
		}),
		{ numRuns: 20 },
	);
});

/** What #3017 saved of a review that began before #2996: the older object as the log's first record. */
const imported = {
	kind: "legacy",
	legacyDigest: "digest",
	floor: { level: "S", head: "head" },
	sessions: [],
	tallies: [],
};
/** Every format an earlier release saved a branch's or a PR's state in, by the suffix it used. */
const earlier = fc.record({
	".json": fc.option(fc.constantFrom<unknown>({ sessions: [], tallies: [] }, log(1, P), "{")),
	".json.last": fc.option(fc.constantFrom<unknown>(key(P), key(Q))),
	".v2.json": fc.option(fc.constantFrom<unknown>([imported], [imported, ...log(2, P)], log(3, P), "{")),
	".v2.json.last": fc.option(fc.constantFrom<unknown>(key(P), key(Q))),
	".v2.seats.json": fc.option(fc.constant<unknown>({ seat: {} })),
});

test("what an earlier release saved is neither read, refused, nor touched, and the review starts its own log", async () => {
	await fc.assert(
		fc.asyncProperty(earlier, earlier, target, async (branch, own, { pull, isolated }) => {
			const common = tempDir();
			const dir = join(common, "quest", "review");
			mkdirSync(dir, { recursive: true });
			for (const [owner, held] of [
				[BRANCH, branch],
				[key(P), own],
			] as const)
				for (const [suffix, value] of Object.entries(held))
					if (value !== null)
						writeFileSync(join(dir, `${digest(owner)}${suffix}`), value === "{" ? "{" : JSON.stringify(value));
			const before = files(dir);
			const open = () => openStore(common, BRANCH, pull, { isolated });
			const store = await open();
			try {
				expect(store.saved).toBeUndefined();
				expect(store.unreadable).toBe(false);
				expect(store.checkpoints.find("seat")).toBeUndefined();
				store.savePending({ state: reduceRounds(log(99, pull)) });
			} finally {
				store.release();
			}
			const after = files(dir);
			for (const [name, text] of before) expect(after.get(name)).toBe(text);
			expect([...after.keys()].filter((name) => !before.has(name))).toContain(
				`${digest(pull ? key(pull) : BRANCH)}.v3.json`,
			);
			const again = await open();
			again.release();
			expect(again.saved?.records).toHaveLength(1);
		}),
		{ numRuns: 200 },
	);
});
