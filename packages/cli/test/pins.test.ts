// Which heads a clone keeps from Git's garbage collection, and when it lets one go.

import { expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GitHubReader } from "@kixel-ai/quest-github/client";
import * as fc from "fast-check";
import { pinOf, prunePins } from "../src/review/pins";
import { closedPulls } from "../src/review/record";
import type { RoundRecord } from "../src/review/reducer";
import { parseState } from "../src/review/state";
import type { PostedOn } from "../src/review/types";
import { initRepository } from "./fixture";
import { git } from "./review-fakes";
import { finish, pick, pull, second } from "./review-log";

const PULLS: PostedOn[] = [
	{ repository: "acme/widget", number: 1 },
	{ repository: "acme/widget", number: 12 },
	{ repository: "acme/wid.get.lock", number: 1 },
];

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
					return pulls.filter((pull) => closed.some((each) => pinOf(each, "") === pinOf(pull, "")));
				});
				const goes = pins.filter(({ pull, head }) => closed.includes(pull) && !needed.includes(heads[head]!));
				const gone = new Set(goes.map(({ pull, head }) => pinOf(pull, heads[head]!)));
				const kept = new Set([
					legacy,
					...pins.map(({ pull, head }) => pinOf(pull, heads[head]!)).filter((each) => !gone.has(each)),
					...(latest && !goes.some(({ pull, head }) => pull.number === latest.number && head === latest.head)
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
		return pulls;
	});
	expect(refs()).toEqual(before);
	rmSync(join(reviews, "state.v3.json"));
	// The PR reopened with another head, which its own ref now names.
	await prunePins(repo, common, async (pulls) => {
		git(repo, "update-ref", "refs/quest/pr/1", heads[1]!);
		return pulls;
	});
	expect(refs()).toEqual(["refs/quest/pr/1"]);
	expect(git(repo, "rev-parse", "refs/quest/pr/1")).toBe(heads[1]!);
});

test("only a PR GitHub calls closed or merged is closed, and one it cannot show costs only its own repository", async () => {
	const states: Record<string, Record<string, string>> = {
		"acme/widget": { 1: "MERGED", 12: "OPEN" },
		"acme/wid.get.lock": { 1: "CLOSED" },
	};
	let down = false;
	const warnings: string[] = [];
	const reader = async () =>
		new GitHubReader({
			...{ readToken: "token", quota: "wait" as const, now: Date.now, sleep: async () => {}, warn: () => {} },
			fetch: async (_, init) => {
				if (down) return new Response("", { status: 502 });
				const { query, variables } = JSON.parse(String(init?.body));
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
	const closed = (pulls: PostedOn[]) =>
		closedPulls(pulls, { reader, warn: (text: string) => warnings.push(text) } as unknown as Parameters<
			typeof closedPulls
		>[1]);
	expect(await closed(PULLS)).toEqual([PULLS[0]!, PULLS[2]!]);
	expect(warnings).toEqual([]);
	// A deleted fork, and a PR number its repository lacks.
	const gone = { repository: "gone/widget", number: 1 };
	expect(await closed([gone, ...PULLS])).toEqual([PULLS[0]!, PULLS[2]!]);
	expect(await closed([...PULLS, { repository: "acme/widget", number: 99 }])).toEqual([PULLS[2]!]);
	expect(warnings).toEqual([
		expect.stringContaining("cannot read gone/widget"),
		expect.stringContaining("acme/widget#99 is not a pull request"),
	]);
	down = true;
	await expect(closed(PULLS)).rejects.toThrow("HTTP 502");
});
