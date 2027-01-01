// Every saved-review file a run reads or writes is one its store holds the lock of.

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "@kixel-ai/quest-test-support/teardown";
import * as fc from "fast-check";
import { ReviewInputError } from "../src/review/errors";
import { type RoundRecord, reduceRounds } from "../src/review/reducer";
import { openStore } from "../src/review/state";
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

const on = fc.constantFrom(undefined, P, Q);
/** Each kind of file a clone may hold, with the PR its state or pointer names; an earlier release wrote the plain ones. */
const clone = fc.record({
	v2: fc.option(fc.constantFrom(undefined, P, Q)),
	old: fc.option(on),
	last: fc.option(fc.constantFrom(P, Q)),
	oldLast: fc.option(fc.constantFrom(P, Q)),
	p: fc.boolean(),
	pOld: fc.boolean(),
	q: fc.boolean(),
	qOld: fc.boolean(),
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
	if (held.v2 !== null) put(BRANCH, ".v2.json", log(at++, held.v2));
	if (held.old !== null) put(BRANCH, ".json", log(at++, held.old));
	if (held.last !== null) put(BRANCH, ".v2.json.last", key(held.last));
	if (held.oldLast !== null) put(BRANCH, ".json.last", key(held.oldLast));
	if (held.p) put(key(P), ".v2.json", log(at++, P));
	if (held.pOld) put(key(P), ".json", log(at++, P));
	if (held.q) put(key(Q), ".v2.json", log(at++, Q));
	if (held.qOld) put(key(Q), ".json", log(at++, Q));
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

test("a branch whose saved state names a PR saves that PR's rounds under its lock, over none later", async () => {
	const { common, dir } = saved({
		...{ v2: null, old: Q, last: null, oldLast: null },
		...{ p: false, pOld: false, q: true, qOld: false },
	});
	const store = await openStore(common, BRANCH, undefined, { isolated: true });
	try {
		expect(locked(dir)).toEqual(new Set([BRANCH, key(Q)]));
		// The PR's own file is a later release's, so its rounds are the ones to continue.
		expect(store.saved?.records).toMatchObject([{ round: { session: "s-2" } }]);
	} finally {
		store.release();
	}
	expect(existsSync(join(dir, `${digest(key(Q))}.v2.json`))).toBe(true);
});
