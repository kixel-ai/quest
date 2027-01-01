// Exercise whole logs, independently counting one finding as it changes hands across the two seats.
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SIZES, type Size } from "@kixel-ai/quest-core/doc";
import { tempDir } from "@kixel-ai/quest-test-support/teardown";
import * as fc from "fast-check";
import { turnOf } from "../src/review/hydrate";
import { importLegacy } from "../src/review/legacy";
import { localOpens, type RoundRecord, reduceRounds } from "../src/review/reducer";
import { requireAcceptanceSeats } from "../src/review/review";
import { reducedStall } from "../src/review/stall";
import { openStore, parseState, sessionFile } from "../src/review/state";
import { type Finding, openCount, type Round, type SeatId } from "../src/review/types";
import { digest } from "../src/review/values";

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

function oldState(records: readonly RoundRecord[]) {
	const state = reduceRounds(records);
	const rounds = records.filter((record): record is Finished => record.kind === "round");
	const turns = new Set(state.turns);
	for (const session of state.sessions)
		turns.delete(turnOf({ harness: session.reviewer, session: session.last.session, round: session.last.round }));
	return {
		continuedFrom: state.continuedFrom,
		sessions: state.sessions.map((session) => ({
			reviewer: session.reviewer,
			...(session.seat && { seat: session.seat }),
			session: session.last.session,
			started: session.at - 1,
			rounds: rounds
				.filter((record) => record.round.reviewer === session.reviewer && record.round.seat === session.seat)
				.map((record) => ({
					head: record.round.head,
					mergeBase: record.mergeBase,
					level: record.level,
					score: record.round.score,
					at: record.at,
					findings: record.round.findings,
					...(record.alone && { alone: true }),
				})),
			last: session.last,
			...(session.unneeded && { unneeded: session.unneeded }),
			...(session.posted && { posted: session.posted }),
			...(session.held && { held: session.held }),
			given: session.given,
		})),
		tallies: state.tallies,
		history: state.history,
		floor: state.floor,
		turns: [...turns],
		pending: state.pending,
		runSeat: state.runSeat,
		decisions: state.decisions,
		askFirst: state.askFirst,
		acceptedAt: state.acceptedAt,
		failedAt: state.failedAt,
	};
}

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

test("imports an older multi-round object without losing carries or branch decisions", () => {
	const first = finish(1, pick, "M", {
		findings: [finding],
		decisions: [{ file: "f", line: 2, title: "Choice", body: "Which row?" }],
		askFirst: ["pivot"],
	});
	const secondRound = finish(2, pick, "M", {
		round: 2,
		findings: [{ ...finding, carries: 1 }],
		earlier: { head: "head", findings: [{ ...finding, number: 1, disposition: "open", reason: "Still open." }] },
		askFirst: ["pivot"],
	});
	const old = oldState([first, secondRound]);
	old.history = [{ ...finding, disposition: "refuted", reason: "Recorded before this review." }];
	old.floor = { ...old.floor, level: "XXL" as never };
	const imported = importLegacy(old);
	const loaded = parseState([imported]);
	expect(loaded.floor.level).toBe("XL");
	expect(loaded.sessions[0]!.last.findings[0]!.carries).toBe(1);
	expect(loaded.turns.has(turnOf({ harness: "claude", session: secondRound.round.session, round: 2 }))).toBe(true);
	expect(loaded.history).toHaveLength(1);
	expect(loaded.decisions).toHaveLength(1);
	expect(loaded.askFirst).toEqual(["pivot"]);

	const next = finish(3, pick, "M", {
		round: 3,
		earlier: { head: "head", findings: [{ ...finding, number: 1, disposition: "fixed", reason: "Resolved." }] },
	});
	const resumed = parseState([imported, next]);
	expect(resumed.sessions[0]!.last.round).toBe(3);
	expect(resumed.sessions[0]!.last.findings).toEqual([]);
	expect(resumed.askFirst).toEqual(["pivot"]);
	expect(() => parseState([imported, { ...next, round: { ...next.round, round: 4 } }])).toThrow("invalid round number");
});

test("legacy relieved sessions stay relieved and retain the level that seated their latest round", () => {
	const first = finish(1, pick, "M", { findings: [finding] });
	const old = oldState([first]);
	old.sessions[0]!.rounds[0]!.findings = [];
	old.sessions[0]!.last = { ...old.sessions[0]!.last, size: "S", findings: [finding] };
	const state = parseState([importLegacy(old)]);
	expect(state.sessions[0]!.relieved).toBe(true);
	expect(state.sessions[0]!.level).toBe("M");
	expect(localOpens(state.sessions)).toEqual([]);
});

test("legacy unchanged rounds and retired floor sizes are normalized at import", () => {
	const clean = finish(1, pick, "S");
	for (const [retired, current] of [
		["XXS", "XS"],
		["XXL", "XL"],
	] as const) {
		const old = oldState([clean]);
		old.sessions[0]!.last = { ...old.sessions[0]!.last, unchanged: true };
		old.floor = { ...old.floor, level: retired as never };
		const state = parseState([importLegacy(old)]);
		expect(state.floor.level).toBe(current);
		expect(state.sessions[0]!.last.unchanged).toBe(true);
	}
});

test("reads old objects and lists read-only, then writes only the versioned log", async () => {
	for (const stored of ["object", "list"] as const) {
		const common = tempDir();
		const directory = join(common, "quest", "review");
		const oldPath = join(directory, `${digest("topic")}.json`);
		const first = finish(1, pick, "S");
		const old = oldState([first]);
		const value = stored === "object" ? old : [first];
		mkdirSync(directory, { recursive: true });
		writeFileSync(oldPath, `${JSON.stringify(value, null, 4)}\n`);
		const before = readFileSync(oldPath, "utf8");
		const store = await openStore(common, "topic", undefined, { isolated: true });
		try {
			expect(store.saved?.records).toEqual(stored === "object" ? [importLegacy(old)] : [first]);
			store.savePending({ state: reduceRounds([...(store.saved?.records ?? []), finish(2, pick, "S", { round: 2 })]) });
		} finally {
			store.release();
		}
		expect(readFileSync(oldPath, "utf8")).toBe(before);
		expect(
			JSON.parse(readFileSync(join(directory, `${digest(`pr:${pull.repository}#${pull.number}`)}.v2.json`), "utf8")),
		).toBeArray();
		writeFileSync(oldPath, "not the old file anymore");
		const v2 = await openStore(common, "topic", pull, { isolated: true });
		try {
			expect(v2.saved?.records.length).toBe(2);
		} finally {
			v2.release();
		}
	}
});

test("legacy records are only valid at index zero and a second-seat-only object remains readable", () => {
	const first = finish(1, pick, "S");
	const old = oldState([first]);
	const onlySecond = {
		...old,
		sessions: old.sessions.map((session) => ({ ...session, seat: "second" as const })),
		tallies: old.tallies.map((tally) => ({ ...tally, seat: "second" as const })),
	};
	const imported = importLegacy(onlySecond);
	expect(parseState([imported]).sessions[0]!.seat).toBe("second");
	expect(() => parseState([first, imported])).toThrow("legacy state must be the first record");
});

test("the legacy branch-to-PR .last pointer is imported without crossing versioned side files", async () => {
	const common = tempDir();
	const directory = join(common, "quest", "review");
	const branch = "topic";
	const key = `pr:${pull.repository}#${pull.number}`;
	const localOld = join(directory, `${digest(branch)}.json`);
	const pullOld = join(directory, `${digest(key)}.json`);
	const localLastOld = `${localOld}.last`;
	const old = oldState([finish(1, pick, "S")]);
	const text = `${JSON.stringify(old, null, 2)}\n`;
	mkdirSync(directory, { recursive: true });
	writeFileSync(localOld, text);
	writeFileSync(pullOld, text);
	writeFileSync(localLastOld, `${JSON.stringify(key)}\n`);
	const store = await openStore(common, branch, pull, { isolated: false });
	try {
		expect(store.saved?.floor.pull).toEqual(pull);
		store.savePending({ state: reduceRounds([...(store.saved?.records ?? []), finish(2, pick, "S", { round: 2 })]) });
	} finally {
		store.release();
	}
	expect(readFileSync(localOld, "utf8")).toBe(text);
	expect(readFileSync(pullOld, "utf8")).toBe(text);
	expect(JSON.parse(readFileSync(`${join(directory, `${digest(branch)}.v2.json`)}.last`, "utf8"))).toBe(key);
	expect(JSON.parse(readFileSync(join(directory, `${digest(key)}.v2.json`), "utf8"))).toBeArray();
	writeFileSync(join(directory, `${digest(branch)}.v2.json`), "[]\n");
	rmSync(`${join(directory, `${digest(branch)}.v2.json`)}.last`, { force: true });
	expect(sessionFile(common, branch)).toBe(join(directory, `${digest(branch)}.v2.json`));
});

test("a versioned branch pointer prevents a stale legacy branch file from winning", async () => {
	const common = tempDir();
	const directory = join(common, "quest", "review");
	const branch = "topic";
	const key = `pr:${pull.repository}#${pull.number}`;
	const local = join(directory, `${digest(branch)}.v2.json`);
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, `${digest(branch)}.json`), `${JSON.stringify(oldState([finish(1, pick, "S")]))}\n`);
	writeFileSync(`${local}.last`, `${JSON.stringify(key)}\n`);
	const store = await openStore(common, branch, undefined, { isolated: false });
	try {
		expect(store.saved).toBeUndefined();
	} finally {
		store.release();
	}
});

test("legacy continuation hashes match an exact imported object", async () => {
	const common = tempDir();
	const directory = join(common, "quest", "review");
	const branch = "topic";
	const oldPull = `pr:${pull.repository}#${pull.number}`;
	const newPull = { repository: pull.repository, number: pull.number + 1 };
	const exact = {
		...oldState([finish(1, pick, "S")]),
		floor: { ...oldState([finish(1, pick, "S")]).floor, pull: newPull },
	};
	const candidate = { ...oldState([finish(1, pick, "S")]), continuedFrom: digest(JSON.stringify(exact)) };
	mkdirSync(directory, { recursive: true });
	writeFileSync(`${join(directory, `${digest(branch)}.v2.json`)}.last`, `${JSON.stringify(oldPull)}\n`);
	writeFileSync(join(directory, `${digest(oldPull)}.v2.json`), JSON.stringify([importLegacy(candidate)]));
	writeFileSync(
		join(directory, `${digest(`pr:${newPull.repository}#${newPull.number}`)}.v2.json`),
		JSON.stringify([importLegacy(exact)]),
	);
	const store = await openStore(common, branch, newPull, { isolated: false });
	try {
		expect(store.saved?.continuedFrom).toBe(candidate.continuedFrom);
	} finally {
		store.release();
	}
});

test("a replacement PR waits for a review of the PR it continues, then reads what that left", async () => {
	const common = tempDir();
	const branch = "topic";
	const newPull = { repository: pull.repository, number: pull.number + 1 };
	const open = (on: typeof pull, isolated: boolean, warn?: (text: string) => void) =>
		openStore(common, branch, on, { isolated, ...(warn && { warn }) });
	const first = await open(pull, false);
	first.savePending({ state: reduceRounds([finish(1, pick, "S")]) });
	first.release();
	const prior = await open(pull, true);
	let replacement!: ReturnType<typeof open>;
	const outcome = await new Promise((resolve) => {
		replacement = open(newPull, false, () => resolve("waits"));
		replacement.then(() => resolve("read"), resolve);
	});
	expect(outcome).toBe("waits");
	prior.savePending({ state: reduceRounds([...prior.saved!.records, finish(2, pick, "S", { round: 2 })]) });
	prior.release();
	const store = await replacement;
	try {
		expect(store.saved?.records).toHaveLength(2);
	} finally {
		store.release();
	}
});

test("corrupt legacy files fail loudly and --new marks them unreadable", async () => {
	const common = tempDir();
	const directory = join(common, "quest", "review");
	const oldPath = join(directory, `${digest("topic")}.json`);
	mkdirSync(directory, { recursive: true });
	writeFileSync(oldPath, '{"sessions":');
	await expect(openStore(common, "topic", undefined, { isolated: true })).rejects.toThrow("not JSON");
	const reset = await openStore(common, "topic", undefined, { isolated: true, fresh: true });
	try {
		expect(reset.unreadable).toBe(true);
	} finally {
		reset.release();
	}
});
