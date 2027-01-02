// Which heads a clone keeps from Git's garbage collection, and when it lets one go.

import { expect, setSystemTime, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GitHubReader } from "@kixel-ai/quest-github/client";
import * as fc from "fast-check";
import { pinOf, prunePins } from "../src/review/pins";
import { pullStates } from "../src/review/record";
import type { RoundRecord } from "../src/review/reducer";
import { parseState } from "../src/review/state";
import { type PostedOn, type PullState, pullKey } from "../src/review/types";
import { initRepository, onTestEnd } from "./fixture";
import { git } from "./review-fakes";
import { finish, pick, pull, second } from "./review-log";

const PULLS: PostedOn[] = [
	{ repository: "acme/widget", number: 1 },
	{ repository: "acme/widget", number: 12 },
	{ repository: "acme/wid.get.lock", number: 1 },
];

const answers = (pulls: PostedOn[], state: (pull: PostedOn) => PullState) =>
	new Map(pulls.map((pull) => [pullKey(pull), state(pull)]));

/** A repository with `count` commits, no branch holding any but the last. */
function clone(count: number) {
	const repo = initRepository();
	const heads = Array.from({ length: count }, (_, i) => {
		git(repo, "commit", "-q", "--allow-empty", "-m", `head ${i}`);
		return git(repo, "rev-parse", "HEAD");
	});
	const common = join(repo, ".git");
	const reviews = join(common, "quest", "review");
	mkdirSync(reviews, { recursive: true });
	const refs = () => git(repo, "for-each-ref", "--format=%(refname)", "refs/quest").split("\n").filter(Boolean).sort();
	return { repo, heads, common, reviews, refs };
}

const { repo, heads, common, reviews, refs } = clone(4);

/**
 * A run over a head, under `--new` if `fresh`, whose second seat reads it too, keeps its verdict on an older one, or
 * goes. Its acceptance may then carry to the head `moved`, which no session read.
 */
type Run = { head: number; second: "reads" | "keeps" | "goes"; fresh: boolean; moved: number | null };

/** The log that `runs` save, and the heads its next round would diff against. */
function log(runs: Run[]): { records: RoundRecord[]; needs: string[] } {
	const records: RoundRecord[] = [];
	let floor = "";
	// The head and round number of each seat's session.
	let seats: { pick?: [string, number]; second?: [string, number] } = {};
	for (const { head, second: other, fresh, moved } of runs) {
		if (fresh && records.length > 0) {
			seats = {};
			records.push({ kind: "reset", at: records.length + 1, droppedTurns: [] });
		}
		const at = records.length + 1;
		floor = heads[head]!;
		const next = (was?: [string, number]): [string, number] => [floor, (was?.[1] ?? 0) + 1];
		const reads = other === "reads" ? next(seats.second) : undefined;
		seats = { pick: next(seats.pick), second: other === "keeps" ? seats.second : reads };
		const alone = other === "keeps";
		records.push({ ...finish(at, pick, "M", { head: floor, round: seats.pick![1] }), alone });
		if (reads) records.push(finish(at + 1, second, "M", { head: floor, round: reads[1] }));
		if (moved === null) continue;
		records.push({
			...{ kind: "accept", at: at + 2, level: "M", pull, seats: [pick], reason: "Ship.", acceptedBy: "maintainer" },
			...{ head: floor, mergeBase: "base", moved: { head: heads[moved]!, mergeBase: "base" } },
		});
		floor = heads[moved]!;
	}
	return { records, needs: [floor, ...Object.values(seats).flatMap((seat) => (seat ? [seat[0]] : []))] };
}

test("a pin goes only once its PR closed, and only for a head no next round would diff against", async () => {
	// Exercise mixed-version clones during the SHA-only grace window, independent of wall time.
	setSystemTime(new Date("2027-01-02T00:00:00Z"));
	onTestEnd(async () => void setSystemTime());
	const head = fc.nat({ max: heads.length - 1 });
	const run = fc.record({
		head,
		second: fc.constantFrom("reads", "keeps", "goes"),
		fresh: fc.boolean(),
		moved: fc.option(head),
	});
	const saved = fc.oneof(
		fc.array(run, { minLength: 1, maxLength: 6 }).map((runs) => {
			const { records, needs } = log(runs);
			// A log the reducer refuses would keep every head it names, and prove nothing.
			expect(() => parseState(records)).not.toThrow();
			return { name: "v3.json", needs, value: records as unknown };
		}),
		// What holds no log this release reads counts whole: an unfinished run's checkpoints, or another release's state.
		fc.tuple(fc.constantFrom("json", "v2.json", "v3.seats.json", "v4.json"), head).map(([name, head]) => ({
			name,
			needs: [heads[head]!],
			value: { other: { round: { head: heads[head] } } } as unknown,
		})),
	);
	await fc.assert(
		fc.asyncProperty(
			fc.array(fc.record({ pull: fc.constantFrom(...PULLS), head }), { maxLength: 10 }),
			fc.subarray(PULLS),
			fc.array(saved, { maxLength: 2 }),
			fc.option(fc.record({ number: fc.constantFrom(1, 12), head })),
			async (pins, closed, files, latest) => {
				for (const old of refs()) git(repo, "update-ref", "-d", old);
				rmSync(reviews, { recursive: true });
				mkdirSync(reviews);
				for (const { pull, head } of pins) git(repo, "update-ref", pinOf(pull, heads[head]!), heads[head]!);
				// An earlier release's pin names no PR, so nothing says it closed.
				const legacy = `refs/quest/reviewed/${heads[0]}`;
				git(repo, "update-ref", legacy, heads[0]!);
				if (latest) git(repo, "update-ref", `refs/quest/pr/${latest.number}`, heads[latest.head]!);
				for (const [i, { name, value }] of files.entries())
					writeFileSync(join(reviews, `${i}.${name}`), JSON.stringify(value));
				const needed = files.flatMap(({ needs }) => needs);

				const asked: PostedOn[] = [];
				await prunePins(repo, common, async (pulls) => {
					asked.push(...pulls);
					return answers(pulls, (pull) =>
						closed.some((each) => pinOf(each, "") === pinOf(pull, "")) ? "CLOSED" : "OPEN",
					);
				});
				const goes = pins.filter(({ pull, head }) => closed.includes(pull) && !needed.includes(heads[head]!));
				const gone = new Set(goes.map(({ pull, head }) => pinOf(pull, heads[head]!)));
				const matching =
					latest && pins.filter(({ pull, head }) => pull.number === latest.number && head === latest.head);
				const kept = new Set([
					legacy,
					...pins.map(({ pull, head }) => pinOf(pull, heads[head]!)).filter((each) => !gone.has(each)),
					...(latest && (!matching?.length || matching.some((pin) => !goes.includes(pin)))
						? [`refs/quest/pr/${latest.number}`]
						: []),
				]);
				expect(refs()).toEqual([...kept].sort());
				// The forge is asked once about each PR, and only where the answer matters.
				const open = pins.filter(({ head }) => !needed.includes(heads[head]!)).map(({ pull }) => pinOf(pull, ""));
				expect(asked.map((pull) => pinOf(pull, "")).sort()).toEqual([...new Set(open)].sort());
			},
		),
		{ numRuns: 40 },
	);
});

test("a forge that cannot answer, a head saved meanwhile, and a pin moved meanwhile delete nothing", async () => {
	const { repo, heads, common, reviews, refs } = clone(2);
	const [pull] = PULLS as [PostedOn];
	git(repo, "update-ref", pinOf(pull, heads[0]!), heads[0]!);
	git(repo, "update-ref", "refs/quest/pr/1", heads[0]!);
	const before = refs();
	await expect(
		prunePins(repo, common, async () => {
			throw new Error("GitHub HTTP 502");
		}),
	).rejects.toThrow("502");
	expect(refs()).toEqual(before);
	await prunePins(repo, common, async (pulls) => {
		writeFileSync(join(reviews, "state.v3.json"), JSON.stringify([finish(1, pick, "M", { head: heads[0] })]));
		return answers(pulls, () => "CLOSED");
	});
	expect(refs()).toEqual(before);
	rmSync(join(reviews, "state.v3.json"));
	// The PR reopened with another head, which its own ref now names.
	await prunePins(repo, common, async (pulls) => {
		git(repo, "update-ref", "refs/quest/pr/1", heads[1]!);
		git(repo, "update-ref", pinOf(pull, heads[1]!), heads[1]!);
		return answers(pulls, () => "CLOSED");
	});
	expect(refs()).toEqual(["refs/quest/pr/1", pinOf(pull, heads[1]!)]);
	expect(git(repo, "rev-parse", "refs/quest/pr/1")).toBe(heads[1]!);
});

test("a concurrent cleanup removing the first pin does not strand the rest", async () => {
	const { repo, common, heads, refs } = clone(2);
	for (const head of heads) git(repo, "update-ref", pinOf(PULLS[0]!, head), head);
	await prunePins(repo, common, async (pulls) => {
		git(repo, "update-ref", "-d", refs()[0]!);
		return answers(pulls, () => "MERGED");
	});
	expect(refs()).toEqual([]);
});

test("GitHub distinguishes a merge from a closure and distinguishes explicit missing answers from partial reads", async () => {
	const states: Record<string, Record<string, string>> = {
		"acme/widget": { 1: "MERGED", 12: "OPEN" },
		"acme/wid.get.lock": { 1: "CLOSED" },
	};
	let down = false;
	let secondDown = false;
	let reply: unknown;
	const warnings: string[] = [];
	const reader = async () =>
		new GitHubReader({
			...{ readToken: "token", quota: "wait" as const, now: Date.now, sleep: async () => {}, warn: () => {} },
			fetch: async (_, init) => {
				if (down) return new Response("", { status: 502 });
				const { query, variables } = JSON.parse(String(init?.body));
				if (secondDown && variables.repo === "wid.get.lock") return new Response("", { status: 502 });
				if (reply) return Response.json(reply);
				if (variables.owner === "gone") return Response.json({ data: { repository: null } });
				const repository = Object.fromEntries(
					[...query.matchAll(/p(\d+): pullRequest/g)].map(([, number]) => {
						const state = states[`${variables.owner}/${variables.repo}`]?.[number!];
						return [`p${number}`, state === undefined ? null : { state }];
					}),
				);
				return Response.json({ data: { repository } });
			},
		});
	const read = (pulls: PostedOn[]) =>
		pullStates(pulls, { reader, warn: (text: string) => warnings.push(text) } as unknown as Parameters<
			typeof pullStates
		>[1]);
	const expected = answers(PULLS, (pull) => states[pull.repository]![pull.number] as PullState);
	expect(await read(PULLS)).toEqual(expected);
	expect(warnings).toEqual([]);
	// A deleted fork, and a PR number its repository lacks.
	const gone = { repository: "gone/widget", number: 1 };
	expect(await read([gone, ...PULLS])).toEqual(new Map([...expected, [pullKey(gone), "MISSING"]]));
	const absent = { repository: "acme/widget", number: 99 };
	expect(await read([...PULLS, absent])).toEqual(new Map([...expected, [pullKey(absent), "MISSING"]]));
	expect(warnings).toEqual([]);
	reply = { data: { repository: null }, errors: [{ type: "NOT_FOUND", path: ["repository"] }] };
	expect(await read([gone])).toEqual(answers([gone], () => "MISSING"));
	reply = { data: { repository: { p99: null } }, errors: [{ type: "NOT_FOUND", path: ["repository", "p99"] }] };
	expect(await read([absent])).toEqual(answers([absent], () => "MISSING"));
	for (const partial of [
		{ data: {} },
		{ data: { repository: {} } },
		{ data: { repository: { p1: null } } },
		{ errors: [{ type: "NOT_FOUND" }] },
		{ data: { repository: null }, errors: [{ type: "FORBIDDEN" }] },
		{ data: { repository: null }, errors: [{ type: "NOT_FOUND" }, { type: "INTERNAL" }] },
	]) {
		reply = partial;
		expect(await read(PULLS.slice(0, 2))).toEqual(new Map());
	}
	expect(warnings).toHaveLength(6);
	reply = undefined;
	secondDown = true;
	expect(await read(PULLS)).toEqual(answers(PULLS.slice(0, 2), (p) => expected.get(pullKey(p))!));
	expect(warnings.at(-1)).toContain("HTTP 502");
	down = true;
	await expect(read(PULLS)).rejects.toThrow("HTTP 502");
});
