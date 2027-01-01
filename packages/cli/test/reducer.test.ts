// Exercise whole logs, independently counting one finding as it changes hands across the two seats.
import { expect, test } from "bun:test";
import { SIZES, type Size } from "@kixel-ai/quest-core/doc";
import type { ReviewAttempt } from "@kixel-ai/quest-protocol/pr-state";
import { tempDir } from "@kixel-ai/quest-test-support/teardown";
import * as fc from "fast-check";
import { localOpens, type RoundRecord, reduceRounds } from "../src/review/reducer";
import { requireAcceptanceSeats } from "../src/review/review";
import { recordedStall, stalled, turnOf } from "../src/review/stall";
import { openStore, parseState } from "../src/review/state";
import { type Finding, openCount, type SeatId } from "../src/review/types";
import { finish, pick, pull, second } from "./review-log";

const finding: Finding = { file: "f", line: 2, severity: "high", title: "Wrong row", body: "One off" };
const level = fc.constantFrom(...SIZES);
const reset = { kind: "reset", at: 2, droppedTurns: ["agy:foreign:1"] } as const;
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
	expect(afterReset.streak.map(({ at }) => at)).toEqual([1, 3]);
	expect(stalled(afterReset.streak)).toBeNull();
	expect(reduceRounds([...afterReset.records, clean]).streak).toEqual([]);
});

test("an acceptance answers earlier failing rounds", () => {
	const state = reduceRounds([finish(1, pick, "M", { findings: [finding] }), accept("M")]);
	expect(state.streak).toEqual([]);
	expect(state.acceptedAt).toBe(2);
	expect(stalled(state.streak)).toBeNull();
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
	expect(state.streak.map(({ at }) => at)).toEqual([4]);
	expect(stalled(state.streak)).toBeNull();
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
	expect(state.streak).toEqual([]);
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

test("malformed and incomplete logs name the recovery option", () => {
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

/** A finding a model run raised or another host left, whoever's round holds it now. */
interface Issue {
	/** The turn and place its latest round gave it. */
	id: string;
	finding: Finding;
	raiser: SeatId;
	holder: SeatId;
	state: "open" | "fixed" | "refuted" | "dropped";
}

interface Track extends SeatId {
	session: string;
	round: number;
	head: string;
	clean: boolean;
}

/** What a PR's review should hold, kept by plain bookkeeping instead of by folding its log. */
interface Model {
	issues: Issue[];
	tracks: Track[];
	level: number;
	head: number;
	/** The issues each run in a row left open, since the last pass or acceptance. */
	streak: Set<Issue>[];
	/** Every run as Kixel Quest records it, and whether those are all there were. */
	recorded: ReviewAttempt[];
	complete: boolean;
	turns: Set<string>;
	/** Whether the log's last record completes a run nobody has accepted. */
	acceptable: boolean;
	accepted: boolean;
}

interface Real {
	log: RoundRecord[];
}

const open = ({ issues }: Model) => issues.filter(({ state }) => state === "open");
const sides: SeatId[] = [pick, { reviewer: "codex" }, second, { reviewer: "claude", seat: "second" }];
const same = (a: SeatId, b: SeatId) => a.reviewer === b.reviewer && a.seat === b.seat;

/** Why `model`'s rounds stall, counting its `latest`, by comparing what each left open instead of following carries. */
function oracle({ streak }: Model, latest = streak.length): string | null {
	const counted = Math.min(latest, streak.length);
	const [last, before, first] = [streak.at(-1), streak.at(-2), streak.at(-3)];
	if (counted >= 2 && [...(last ?? [])].some((issue) => before!.has(issue) && first?.has(issue)))
		return "a finding stayed open through 2 more rounds";
	return counted >= 3 ? `findings stayed open for ${counted} rounds in a row` : null;
}

/** What must hold of the log after every step. */
function check(model: Model, { log }: Real) {
	const state = reduceRounds(log);
	// Reading a saved log back says the same, and saving that again writes the same bytes, which `continuedFrom` digests.
	const loaded = parseState(JSON.parse(JSON.stringify(log)));
	expect(loaded).toEqual(state);
	const text = JSON.stringify(loaded.records);
	expect(JSON.stringify(parseState(JSON.parse(text)).records)).toBe(text);
	expect(state.floor.level).toBe(SIZES[model.level]!);
	expect([...model.turns].filter((turn) => !state.turns.has(turn))).toEqual([]);

	// Each open finding has one number, and each number one finding.
	const opens = localOpens(state.sessions);
	expect(opens.map(({ number }) => number)).toEqual(opens.map((_, i) => i + 1));
	expect(opens.map(({ id }) => id).sort()).toEqual(
		open(model)
			.map(({ id }) => id)
			.sort(),
	);
	// A finding counts once, for the seat that raised it, as open, fixed, or refuted.
	for (const seat of sides) {
		const own = model.issues.filter(({ raiser, state }) => same(raiser, seat) && state !== "dropped");
		const tally = state.tallies.find((each) => same(each, seat));
		const count = (test: (issue: Issue) => boolean) => own.filter(test).length;
		expect({ ...tally?.findings, fixed: tally?.fixed ?? 0, refuted: tally?.refuted ?? 0 }).toEqual({
			...(tally && {
				high: count(({ finding }) => finding.severity === "high"),
				medium: count(({ finding }) => finding.severity === "medium"),
				low: 0,
			}),
			fixed: count(({ state }) => state === "fixed"),
			refuted: count(({ state }) => state === "refuted"),
		});
		expect(tally ? openCount(tally) : 0).toBe(count(({ state }) => state === "open"));
	}
	// Any count of the latest rounds, as since a writer's comment, reads the same here and from the forge.
	const since = [undefined, ...Array(model.streak.length + 2).keys()];
	const stalls = since.map((latest) => oracle(model, latest));
	expect(since.map((latest) => stalled(state.streak, latest))).toEqual(stalls);
	if (model.complete) expect(since.map((latest) => recordedStall(model.recorded, latest))).toEqual(stalls);
}

interface RunPlan {
	level: Size;
	push: boolean;
	fresh: boolean;
	alone: boolean;
	spare: boolean;
	pick: number;
	second: number;
	/** Whether each seat starts a new session, and repeats its clean round where it can. */
	restart: boolean[];
	repeat: boolean[];
	/** What becomes of each open finding, in turn: settled by either seat, or carried by one. */
	fates: { fate: "fixed" | "refuted" | "open"; by: number; severity: "high" | "medium" }[];
	raises: ("high" | "medium")[][];
	/** Which open findings another host settled first, and how many it left. */
	foreign: { settles: boolean[]; adds: number; holder: number } | null;
}

/** A run of `quest review`: its reset or other hosts' changes, then a round or repeat of each seat. */
class Run implements fc.Command<Model, Real> {
	constructor(readonly plan: RunPlan) {}
	check = () => true;

	run(model: Model, real: Real) {
		const { plan } = this;
		const { log } = real;
		const at = log.length + 1;
		if (plan.push) model.head++;
		const head = `head${model.head}`;
		if (log.length === 0) {
			// Nothing to reset or settle yet.
		} else if (plan.fresh) {
			log.push({ kind: "reset", at, droppedTurns: [`agy:dropped-${at}:1`] });
			model.turns.add(`agy:dropped-${at}:1`);
			for (const issue of open(model)) issue.state = "dropped";
			model.tracks = [];
		} else if (plan.foreign) this.settleElsewhere(model, real, at);

		const lead = sides[plan.pick]!;
		// A lone reviewer runs only while no other holds a finding.
		const alone = plan.alone && open(model).every(({ holder }) => same(holder, lead));
		const other = sides[2 + plan.second]!;
		const spared = !alone && plan.spare ? model.tracks.find(({ seat }) => seat !== undefined) : undefined;
		const seats = alone || spared ? [lead] : [lead, other];

		const opens = this.numbered(model, log);
		const fates = opens.map((_, i) => plan.fates[i % plan.fates.length]!);
		const plans = seats.map((seat, i) => ({
			seat,
			track: model.tracks.find((each) => same(each, seat)),
			raises: plan.raises[i]!,
			settles: fates.flatMap(({ by }, n) => (by % seats.length === i ? [n] : [])),
			restart: plan.restart[i]!,
			repeat: plan.repeat[i]!,
		}));
		const done = plans.map(({ seat, track, raises, settles, restart, repeat }, i) => {
			const common = {
				at,
				level: plan.level,
				pull,
				alone,
				...(i === 0 &&
					spared && { unneeded: { harness: spared.reviewer, seat: spared.seat!, model: "m", effort: "e" } }),
			};
			if (repeat && track?.clean && track.head === head && settles.length === 0) {
				const base = { ref: "main", sha: "base" };
				const stamp = { ...seat, head, base, size: plan.level, sizeFrom: "--size" };
				log.push({ kind: "stamp", ...common, replay: false, round: stamp });
				return { track, issues: [] as Issue[], fresh: false };
			}
			const next: Track =
				track && !restart
					? { ...track, round: track.round + 1, head, clean: true }
					: { ...seat, session: `s${at}-${i}`, round: 1, head, clean: true };
			const turn = `${next.reviewer}:${next.session}:${next.round}`;
			const credit = (raiser: SeatId) => (same(raiser, seat) ? {} : { raised: raiser });
			const findings: Finding[] = [];
			const kept: Issue[] = [];
			const earlier = settles.map((n) => {
				const [issue, { fate, severity }] = [opens[n]!, fates[n]!];
				const was = { ...issue.finding, ...credit(issue.raiser), number: n + 1, disposition: fate, reason: "Seen." };
				if (fate === "open") {
					issue.finding = { ...issue.finding, severity };
					findings.push({ ...issue.finding, ...credit(issue.raiser), carries: n + 1 });
					this.carry(model, issue.id, `${turn}#${findings.length}`);
					Object.assign(issue, { id: `${turn}#${findings.length}`, holder: seat });
					kept.push(issue);
				} else issue.state = fate;
				return was;
			});
			for (const severity of raises) {
				const raised = { ...finding, severity, title: `Issue ${model.issues.length}` };
				findings.push(raised);
				const issue: Issue = {
					id: `${turn}#${findings.length}`,
					finding: raised,
					raiser: seat,
					holder: seat,
					state: "open",
				};
				model.issues.push(issue);
				kept.push(issue);
			}
			next.clean = findings.length === 0;
			model.turns.add(turn);
			log.push({
				...finish(at, seat, plan.level, {
					head,
					session: next.session,
					round: next.round,
					findings,
					earlier: { findings: earlier },
				}),
				...common,
			});
			return { track: next, issues: kept, fresh: true };
		});

		model.level = Math.max(model.level, SIZES.indexOf(plan.level));
		model.tracks = [
			...done.map(({ track }) => track),
			...(alone ? model.tracks.filter((each) => !same(each, lead)) : spared ? [spared] : []),
		];
		model.acceptable = open(model).length > 0;
		model.accepted = false;
		if (!done.some(({ fresh }) => fresh)) return check(model, real);
		const left = new Set(done.flatMap(({ issues }) => issues));
		model.streak = left.size > 0 ? [...model.streak, left] : [];
		model.recorded.push({
			level: plan.level,
			handBack: false,
			ordered: true,
			seats: done.map(({ track, issues }) => {
				const turn = `${track.reviewer}:${track.session}:${track.round}`;
				return {
					id: turn,
					seat: track.seat ?? "pick",
					score: 5,
					open: issues.length > 0,
					findings: issues.map(({ id, finding }) => ({
						...{ turn, finding: Number(id.split("#")[1]), severity: finding.severity, file: "f", line: 1 },
						...{ title: finding.title, body: "b", open: true, outcome: null, reason: null, carriedTo: null },
					})),
				};
			}),
		});
		check(model, real);
	}

	/** The open issues by the numbers the next round answers. */
	private numbered(model: Model, log: RoundRecord[]): Issue[] {
		const issues = open(model);
		if (issues.length === 0) return [];
		const elsewhere = log.at(-1)!.kind === "externalSettled" ? (log.at(-1) as External) : undefined;
		const local = localOpens(reduceRounds(elsewhere ? log.slice(0, -1) : log).sessions);
		const names = [
			...local.filter(({ number }) => !elsewhere?.settled.includes(number)).map(({ id }) => id),
			...(elsewhere?.added ?? []).map(({ copy }) => `${copy.harness}:${copy.session}:${copy.round}#${copy.finding}`),
		];
		return names.map((name) => issues.find(({ id }) => id === name)!);
	}

	private settleElsewhere(model: Model, { log }: Real, at: number) {
		const { settles, adds, holder } = this.plan.foreign!;
		const local = localOpens(reduceRounds(log).sessions);
		const settled = local.filter((_, i) => settles[i % settles.length]).map(({ number }) => number);
		if (settled.length === 0 && adds === 0) return;
		for (const number of settled) model.issues.find(({ id }) => id === local[number - 1]!.id)!.state = "dropped";
		const seat = sides[holder]!;
		const ref = { harness: seat.reviewer, session: `foreign-${at}`, round: 1 };
		const added = Array.from({ length: adds }, (_, i) => ({
			holder: seat,
			finding: { ...finding, title: `Foreign ${at}.${i}` },
			copy: { ...pull, ...ref, finding: i + 1 },
		}));
		for (const { copy, finding } of added)
			model.issues.push({
				id: `${turnOf(ref)}#${copy.finding}`,
				finding,
				raiser: seat,
				holder: seat,
				state: "open",
			});
		if (adds > 0) model.turns.add(turnOf(ref));
		log.push({ kind: "externalSettled", at, settled, added });
		// The forge now holds a run this host did not make.
		model.complete = false;
		if (open(model).length === 0) model.streak = [];
	}

	private carry({ recorded }: Model, from: string, to: string) {
		for (const each of recorded.flatMap(({ seats }) => seats).flatMap(({ findings }) => findings))
			if (`${each.turn}#${each.finding}` === from) each.carriedTo = to;
	}

	toString = () => `run ${JSON.stringify(this.plan)}`;
}
type External = Extract<RoundRecord, { kind: "externalSettled" }>;

/** A head whose diff is unchanged, which repeats every seat's clean round. */
class Replay implements fc.Command<Model, Real> {
	check = (model: Model) => model.tracks.length > 0 && model.tracks.every(({ clean }) => clean);
	run(model: Model, real: Real) {
		const [lead, ...rest] = model.tracks.filter(
			({ seat }, i, all) => all.findIndex((each) => each.seat === seat) === i,
		);
		if (lead!.seat !== undefined) return;
		const at = real.log.length + 1;
		const size = SIZES[model.level]!;
		for (const { reviewer, seat, head } of [lead!, ...rest]) {
			const round = { reviewer, seat, head, base: { ref: "main", sha: "base" }, size, sizeFrom: "--size" };
			real.log.push({ kind: "stamp", at, level: size, pull, alone: false, replay: true, round });
		}
		model.tracks = [lead!, ...rest];
		check(model, real);
	}
	toString = () => "replay";
}

class Accept implements fc.Command<Model, Real> {
	check = (model: Model) => model.acceptable && !model.accepted;
	run(model: Model, real: Real) {
		const seats = model.tracks.map(({ reviewer, seat }) => ({ reviewer, seat }));
		const size = SIZES[model.level]!;
		real.log.push({ ...(accept(size) as Extract<RoundRecord, { kind: "accept" }>), at: real.log.length + 1, seats });
		model.streak = [];
		model.accepted = true;
		const last = model.recorded.at(-1);
		if (last) model.recorded.push({ ...last, seats: last.seats.map((seat) => ({ ...seat, open: false })) });
		check(model, real);
	}
	toString = () => "accept";
}

/** What `commitReview` appends once the forge holds the run. */
class Posted implements fc.Command<Model, Real> {
	check = (model: Model) => model.tracks.length > 0;
	run(model: Model, real: Real) {
		const sessions = model.tracks.map(({ session }) => session);
		real.log.push({ kind: "posted", at: real.log.length + 1, pull, sessions });
		expect(reduceRounds(real.log).pending).toEqual([]);
		check(model, real);
	}
	toString = () => "posted";
}

const severities = fc.constantFrom("high", "medium");
const runs = fc
	.record({
		level,
		push: fc.boolean(),
		fresh: fc.constantFrom(false, false, false, true),
		alone: fc.constantFrom(false, false, true),
		spare: fc.constantFrom(false, false, true),
		pick: fc.constantFrom(0, 0, 0, 1),
		second: fc.constantFrom(0, 0, 0, 1),
		restart: fc.array(fc.boolean(), { minLength: 2, maxLength: 2 }),
		repeat: fc.array(fc.boolean(), { minLength: 2, maxLength: 2 }),
		fates: fc.array(
			fc.record({
				fate: fc.constantFrom("open", "open", "fixed", "refuted"),
				by: fc.nat({ max: 1 }),
				severity: severities,
			}),
			{ minLength: 1, maxLength: 4 },
		),
		raises: fc.array(fc.array(severities, { maxLength: 2 }), { minLength: 2, maxLength: 2 }),
		foreign: fc.option(
			fc.record({
				settles: fc.array(fc.boolean(), { minLength: 1, maxLength: 3 }),
				adds: fc.nat({ max: 2 }),
				holder: fc.nat({ max: 3 }),
			}),
			{ freq: 4 },
		),
	})
	.map((plan) => new Run(plan as RunPlan));

test("any history of runs keeps its findings, floor, and stall consistent, here and as the forge records it", () => {
	const commands = fc.commands(
		[runs, runs, runs, fc.constant(new Accept()), fc.constant(new Posted()), fc.constant(new Replay())],
		{
			maxCommands: 16,
			size: "+1",
		},
	);
	fc.assert(
		fc.property(commands, (steps) => {
			const model: Model = {
				...{ issues: [], tracks: [], level: 0, head: 0, streak: [], recorded: [], complete: true },
				...{ turns: new Set<string>(), acceptable: false, accepted: false },
			};
			const real: Real = { log: [] };
			fc.modelRun(() => ({ model, real }), steps);
		}),
		{ numRuns: 400 },
	);
});
