// Exercise whole logs, independently counting one finding as it changes hands across the two seats.
import { expect, test } from "bun:test";
import { SIZES, type Size } from "@kixel-ai/quest-core/doc";
import { tempDir } from "@kixel-ai/quest-test-support/teardown";
import * as fc from "fast-check";
import { localOpens, type RoundRecord, reduceRounds } from "../src/review/reducer";
import { requireAcceptanceSeats } from "../src/review/review";
import { reducedStall } from "../src/review/stall";
import { openStore, parseState } from "../src/review/state";
import { type Finding, openCount, type Round, type SeatId } from "../src/review/types";

const pick = { reviewer: "claude" } as const;
const second = { reviewer: "codex", seat: "second" } as const;
const pull = { repository: "o/r", number: 11 };
const given = { instructions: "i", rules: null, body: null };
const finding: Finding = { file: "f", line: 2, severity: "high", title: "Wrong row", body: "One off" };
const level = fc.constantFrom(...SIZES);
const reset = { kind: "reset", at: 2, droppedTurns: ["agy:foreign:1"] } as const;
type Finished = Extract<RoundRecord, { kind: "round" }>;

function finish(at: number, seat: SeatId, level: Size, fields: Partial<Round> = {}): Finished {
	return {
		kind: "round",
		at,
		started: at - 1,
		given,
		level,
		pull,
		alone: false,
		mergeBase: "base",
		round: {
			...seat,
			model: "model",
			effort: "high",
			head: "head",
			branch: "topic",
			base: { ref: "main", sha: "base" },
			size: level,
			sizeFrom: "--size",
			score: 6,
			rationale: "Checked.",
			recommendation: null,
			round: 1,
			session: `${seat.reviewer}-${at}`,
			findings: [],
			notes: [],
			usage: [],
			unchanged: false,
			earlier: null,
			...fields,
		},
	};
}

const accept = (level: Size): RoundRecord => ({
	kind: "accept",
	at: 2,
	head: "head",
	mergeBase: "base",
	level,
	pull,
	reason: "Ship.",
	acceptedBy: "maintainer",
	seats: [pick, second],
});

test("rounds and resets preserve the highest level, even after stamping a clean seat or dropping foreign turns", () => {
	fc.assert(
		fc.property(fc.array(fc.tuple(level, fc.boolean()), { minLength: 1 }), (steps) => {
			const log: RoundRecord[] = [];
			let high = 0;
			for (const [size, fresh] of steps) {
				high = Math.max(high, SIZES.indexOf(size));
				const at = log.length + 1;
				if (fresh) log.push({ ...reset, at, droppedTurns: [`codex:foreign:${at}`] });
				if (fresh || !log.length)
					log.push(finish(at, pick, size, { askFirst: ["pivot"], decisions: [findingDecision] }));
				else
					log.push({
						kind: "stamp",
						at,
						level: size,
						pull,
						alone: false,
						replay: false,
						round: { ...pick, head: "head", base: { ref: "main", sha: "base" }, size, sizeFrom: "--size" },
					});
				const encoded = JSON.stringify(log);
				const state = reduceRounds(log);
				expect(state.floor.level).toBe(SIZES[high]!);
				expect(state.askFirst).toEqual(["pivot"]);
				expect(state.decisions).toHaveLength(1);
				if (fresh) expect(state.turns.has(`codex:foreign:${at}`)).toBe(true);
				expect(parseState(JSON.parse(encoded)).floor).toEqual(state.floor);
				expect(JSON.stringify(log)).toBe(encoded);
			}
		}),
	);
});

test("failing rounds survive resets and reviewer changes, then clear on a clean run", () => {
	const first = finish(1, pick, "M", { findings: [finding] });
	const replacement = finish(3, { reviewer: "codex" }, "M", { findings: [finding] });
	const clean = finish(4, { reviewer: "codex" }, "M", {
		round: 2,
		earlier: { findings: [{ ...finding, number: 1, disposition: "fixed", reason: "Resolved." }] },
	});
	const afterReset = reduceRounds([first, { ...reset, at: 2, droppedTurns: [] }, replacement]);
	expect(afterReset.failedAt).toEqual([1, 3]);
	expect(reducedStall(afterReset)).toBeNull();
	expect(reduceRounds([...afterReset.records, clean]).failedAt).toEqual([]);
});

test("an acceptance answers earlier failing rounds", () => {
	const state = reduceRounds([finish(1, pick, "M", { findings: [finding] }), accept("M")]);
	expect(state.failedAt).toEqual([1]);
	expect(state.acceptedAt).toBe(2);
	expect(reducedStall(state)).toBeNull();
});

test("an external pass resets local failing rounds", () => {
	const first = finish(1, pick, "M", { findings: [finding] });
	const second = finish(2, pick, "M", {
		round: 2,
		findings: [finding],
		earlier: { findings: [{ ...finding, number: 1, disposition: "open", reason: "Still open." }] },
	});
	const third = finish(4, pick, "M", { round: 3, findings: [finding] });
	const state = reduceRounds([first, second, { kind: "externalSettled", at: 3, settled: [1], added: [] }, third]);
	expect(state.failedAt).toEqual([4]);
	expect(reducedStall(state)).toBeNull();
});

test("a complete lone S pass resets failing rounds", () => {
	const first = finish(1, pick, "S", { findings: [finding] });
	const second = finish(2, pick, "S", {
		round: 2,
		findings: [finding],
		earlier: { findings: [{ ...finding, number: 1, disposition: "open", reason: "Still open." }] },
	});
	const clean = {
		...finish(3, pick, "S", {
			round: 3,
			earlier: { findings: [{ ...finding, number: 1, disposition: "fixed", reason: "Resolved." }] },
		}),
		alone: true,
	};
	const state = reduceRounds([first, second, clean]);
	expect(state.failedAt).toEqual([]);
});

const findingDecision = { file: "f", line: 2, title: "Choice", body: "Which row?" };

test("a carried copy stays credited to the original seat and security findings never enter skip history", () => {
	fc.assert(
		fc.property(
			fc.boolean(),
			fc.boolean(),
			fc.array(fc.boolean(), { minLength: 1 }),
			fc.constantFrom("fixed", "refuted", "reset"),
			(security, accepted, posts, disposition) => {
				const issue = security ? { ...finding, title: " Security pass: unexpected execution" } : finding;
				const a = finish(1, pick, "M");
				const b = finish(1, second, "M", { findings: [issue] });
				const log: RoundRecord[] = [
					a,
					b,
					{ kind: "posted", at: 1, pull, sessions: [a.round.session, b.round.session] },
				];
				if (accepted) log.push(accept("M"));
				let holder = b.round.session;
				let previous: Finding = { ...issue, raised: second };
				for (const [i, posted] of posts.entries()) {
					const carried = { ...previous, carries: 1 };
					const c = finish(i + 3, pick, "M", {
						round: i + 2,
						findings: [carried],
						earlier: { findings: [{ ...previous, number: 1, disposition: "open", reason: "Still open." }] },
					});
					c.unneeded = { harness: second.reviewer, seat: second.seat, model: "model", effort: "high" };
					log.push(c);
					if (posted) {
						holder = c.round.session;
						log.push({ kind: "posted", at: c.at, pull, sessions: [holder] });
					}
					const state = parseState(log);
					expect(state.tallies.map(openCount)).toEqual([0, 1]);
					expect(localOpens(state.sessions).map(({ copy }) => copy?.session)).toEqual([holder]);
					previous = carried;
				}
				const at = posts.length + 3;
				if (disposition === "reset") log.push({ ...reset, at, droppedTurns: [] }, finish(at, pick, "M"));
				else
					log.push(
						finish(at, pick, "M", {
							round: posts.length + 2,
							earlier: { findings: [{ ...previous, number: 1, disposition, reason: "Resolved." }] },
						}),
					);
				const state = parseState(log);
				expect(state.tallies.map(openCount)).toEqual([0, 0]);
				expect(state.tallies[1]).toMatchObject({
					...second,
					fixed: Number(disposition === "fixed"),
					refuted: Number(disposition === "refuted"),
				});
				expect(state.history).toHaveLength(!security && (accepted || disposition === "refuted") ? 1 : 0);
				expect(state.pending.at(-1)?.session).toBe(holder);
			},
		),
	);
});

test("running the pick alone cannot use the old second seat to accept findings", () => {
	fc.assert(
		fc.property(level, fc.boolean(), (size, repeat) => {
			const first = finish(1, pick, size);
			const log: RoundRecord[] = [first, finish(1, second, size)];
			if (repeat)
				log.push({
					kind: "stamp",
					at: 2,
					level: size,
					alone: true,
					replay: false,
					round: { ...pick, head: "head", base: first.round.base, size, sizeFrom: "--size" },
				});
			else log.push({ ...finish(2, pick, size, { round: 2, findings: [finding] }), alone: true });
			const { sessions } = parseState(log);
			expect(sessions).toHaveLength(2);
			expect(() => requireAcceptanceSeats(sessions, size, 2, undefined, "retry")).toThrow("without --harness");
		}),
	);
});

test("reopening after a checkpoint or an unattested acceptance keeps the prior log until a complete reset", async () => {
	await fc.assert(
		fc.asyncProperty(level, fc.boolean(), async (size, secondFirst) => {
			const common = tempDir();
			const open = () => openStore(common, "topic", pull, { isolated: true });
			const old = [finish(1, pick, size), finish(1, second, size, { findings: [finding] })];
			const replacement = [finish(3, pick, size), finish(3, second, size)];
			const store = await open();
			try {
				store.savePending({ state: reduceRounds(old) });
				store.savePending({ accepted: "Ship.", state: reduceRounds([...old, accept(size)]) });
				const { round, started, at } = replacement[Number(secondFirst)]!;
				store.checkpoints.keep("seat", { round, started, at });
			} finally {
				store.release();
			}
			const resumed = await open();
			try {
				expect(resumed.saved?.records).toEqual(old);
				expect(localOpens(resumed.saved!.sessions)).toHaveLength(1);
				expect(resumed.checkpoints.find("seat")?.round).toEqual(replacement[Number(secondFirst)]!.round);
				resumed.savePending({ state: reduceRounds([...old, { ...reset, droppedTurns: [] }, ...replacement]) });
			} finally {
				resumed.release();
			}
			const committed = await open();
			try {
				expect(committed.saved!.records.map(({ kind }) => kind)).toEqual(["round", "round", "reset", "round", "round"]);
				expect(committed.checkpoints.find("seat")).toBeUndefined();
				expect(localOpens(committed.saved!.sessions)).toEqual([]);
			} finally {
				committed.release();
			}
		}),
	);
});

test("legacy, malformed and incomplete logs name the recovery option", () => {
	const first = finish(1, pick, "S");
	for (const value of [
		null,
		{},
		[],
		{ sessions: [], tallies: [] },
		[reset],
		[first, reset],
		[{ ...first, given: null }],
		[{ ...first, round: { ...first.round, round: 2 } }],
		[finish(1, second, "M")],
	])
		expect(() => parseState(value)).toThrow("--new");
});
