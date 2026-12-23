import { expect, test } from "bun:test";
import {
	type Attempt,
	advance,
	type Checkpoint,
	type PastFinding,
	type PastRun,
	recover,
	settle,
	snapshot,
	thirdFailure,
	unlock,
} from "../packages/cli/src/review/progress";
import { verdict } from "../packages/cli/src/review/verdict";
import { FINDING } from "./review-fakes";

test("only notes may accompany a score of nine or higher", () => {
	const parse = (score: number, severity?: string) =>
		verdict(
			{
				structured: {
					reviewed: true,
					score,
					rationale: "Checked.",
					recommendation: null,
					findings: severity ? [{ ...FINDING, severity }] : [],
				},
			},
			0,
		);
	for (const severity of ["medium", "high"])
		for (const score of [9, 10]) expect(() => parse(score, severity)).toThrow("above low");
	expect(parse(8).findings).toEqual([]);
	expect(parse(9, "low").findings).toHaveLength(1);
});

const start: Checkpoint = {
	round: 0,
	lockedTurns: [],
	answered: [],
	afkTurns: [],
	unlockedUntilRound: null,
	scores: {},
	seen: [],
	runs: [],
};
const turn = (id: string, score: number, open = true): Attempt => ({
	level: "L",
	seats: [{ id, seat: "pick", score, open }],
	handBack: false,
});

test("progress merges local and posted turns exactly once, with an independent level floor", () => {
	const first = { ...turn("a", 5), level: "XL" as const };
	const second = turn("b", 7);
	const local = advance(start, first);
	const { gate, floor } = recover(local, [first, second]);
	expect(floor).toBe("XL");
	expect(gate.round).toBe(2);
	for (const score of [6, 7]) {
		const third = turn("c", score);
		expect(advance(gate, third).lockedTurns).toEqual(["c"]);
		expect(recover(start, [first, second, third]).gate.lockedTurns).toEqual(["c"]);
	}
	const third = advance(gate, turn("c", 8));
	expect(third.lockedTurns).toBeEmpty();
	const clean = advance(third, turn("d", 10, false));
	expect(clean.lockedTurns).toBeEmpty();
	expect(advance(clean, turn("e", 7)).lockedTurns).toBeEmpty();
	expect(advance(third, { ...turn("d", 7, false), handBack: true }).lockedTurns).toEqual(["d"]);
});

test("delayed history cannot authorize an unposted lock, and a replayed unlock grants two attempts", () => {
	const a = turn("a", 7),
		b = turn("b", 7),
		c = turn("c", 7),
		d = turn("d", 7);
	const locked = recover(start, [a, b]).gate;
	expect(recover(locked, [turn("old", 6), a]).gate).toEqual({ ...locked, runs: expect.anything() });
	expect(recover(locked, [a, b, c]).gate.lockedTurns).toEqual(["b", "c"]);
	const resumed = {
		...c,
		snapshot: { round: 3, locked: false, remaining: 1, afkUnlocked: false, scores: { pick: 7 }, answered: ["b"] },
	};
	const once = recover(locked, [a, b, resumed]).gate;
	expect(once.lockedTurns).toBeEmpty();
	expect(once.unlockedUntilRound).toBe(4);
	expect(recover(once, [a, b, resumed, d]).gate.lockedTurns).toEqual(["d"]);
	expect(recover(start, [a, b, { ...c, handBack: true }]).gate.lockedTurns).toEqual(["b", "c"]);
});

test("posted snapshots retain an AFK window, immediate redesign lock and attested acceptance across hosts", () => {
	const a = turn("a", 7),
		b = turn("b", 7),
		c = turn("c", 7),
		d = turn("d", 7);
	const locked = recover(start, [a, b]).gate;
	const snapshot = { round: 3, locked: false, remaining: 1, afkUnlocked: true, answered: ["b"], scores: { pick: 7 } };
	const resumed = { ...c, snapshot };
	const once = recover(start, [a, b, resumed]).gate;
	expect(once.afkTurns).toEqual(["b"]);
	expect(once.unlockedUntilRound).toBe(4);
	expect(advance(once, d).lockedTurns).toEqual(["d"]);
	const redesign = { ...c, snapshot: { ...snapshot, locked: true, remaining: 0 } };
	const held = recover(locked, [a, b, redesign]).gate;
	expect(held.lockedTurns).toEqual(["c"]);
	expect(recover(start, [redesign]).gate.lockedTurns).toEqual(["c"]);
	const replay = { ...c, snapshot: { ...snapshot, remaining: 2, answered: ["b", "c"] } };
	expect(recover(held, [replay]).gate).toMatchObject({
		lockedTurns: [],
		unlockedUntilRound: 5,
		afkTurns: ["b", "c"],
	});
	const accepted: Attempt = { ...redesign, accepted: true };
	for (const local of [start, held]) {
		const restored = recover(local, [accepted]).gate;
		expect(restored.round).toBe(3);
		expect(restored.lockedTurns).toBeEmpty();
		expect(restored.afkTurns).toBeEmpty();
		expect(restored.unlockedUntilRound).toBe(5);
		expect(recover(restored, [redesign]).gate).toEqual(restored);
	}
});

test("equal round locks follow their own turns even when answers arrive out of order", () => {
	const snapshot = { round: 1, locked: true, remaining: 0, afkUnlocked: false, scores: { pick: 5 } };
	const a = { ...turn("a", 5), snapshot };
	const b = { ...turn("b", 5), snapshot };
	const answer = { ...a, accepted: true as const };
	const local = advance(start, turn("local", 8));
	for (const from of [start, local]) {
		for (const posted of [
			[answer, b],
			[a, b, answer],
			[b, answer, a],
		]) {
			const held = recover(from, posted).gate;
			expect(held.lockedTurns).toEqual(["b"]);
			const resumed = recover(held, [{ ...b, accepted: true }]).gate;
			expect(resumed.unlockedUntilRound).toBe(3);
			expect(recover(resumed, [a, b]).gate).toEqual(resumed);
		}
	}
});

test("a same-round replay cannot lose an AFK unlock", () => {
	const snapshot = { round: 1, locked: true, remaining: 0, afkUnlocked: false, scores: { pick: 5 } };
	const a = { ...turn("a", 5), snapshot };
	const spent = { ...a, snapshot: { ...snapshot, afkUnlocked: true } };
	expect(recover(start, [a, spent]).gate.afkTurns).toEqual(["a"]);
});

test("an independent improving round cannot clear a concurrent hand-back in either arrival order", () => {
	const snapshot = { round: 1, locked: true, remaining: 0, afkUnlocked: true, scores: { pick: 5 } };
	const held = { ...turn("a", 5), snapshot };
	const improved = {
		...turn("b", 7),
		snapshot: { ...snapshot, round: 2, locked: false, afkUnlocked: false, scores: { pick: 7 } },
	};
	for (const [first, second] of [
		[held, improved],
		[improved, held],
	] as const) {
		const local = recover(start, [first]).gate;
		const merged = recover(local, [second]).gate;
		expect(merged.lockedTurns).toEqual(["a"]);
		expect(merged.afkTurns).toEqual(["a"]);
		expect(merged.round).toBe(2);
		expect(merged.scores).toEqual({ pick: 7 });
		expect(recover(merged, [held, improved]).gate).toEqual(merged);
	}
});

function* permutations<T>(items: T[]): Generator<T[]> {
	if (!items.length) yield [];
	for (const [i, item] of items.entries())
		for (const rest of permutations(items.filter((_, j) => j !== i))) yield [item, ...rest];
}

test("late concurrent approvals answer exactly their turns and never slide the window", () => {
	const held = (id: string): Attempt => ({
		...turn(id, 6),
		snapshot: { round: 1, locked: true, remaining: 0, afkUnlocked: false, scores: { pick: 6 } },
	});
	const a = held("a"),
		b = held("b");
	const approved = (id: string, answer: string, afkUnlocked: boolean): Attempt => ({
		...turn(id, 6),
		snapshot: { ...a.snapshot!, round: 2, locked: false, remaining: 1, afkUnlocked, answered: [answer] },
	});
	const afk = approved("c", "a", true);
	const user = approved("d", "b", false);
	const handBack = { ...afk, snapshot: { ...afk.snapshot!, locked: true, remaining: 0 } };
	for (const [continuation, locks] of [
		[afk, ["b"]],
		[handBack, ["b", "c"]],
	] as const) {
		for (const order of permutations([a, b, continuation])) {
			const gate = order.reduce((gate, run) => recover(gate, [run]).gate, start);
			expect(gate.lockedTurns).toEqual(locks);
			expect(snapshot(gate).answered).toEqual(["a"]);
			expect(snapshot(gate).afkUnlocked).toBe(true);
		}
	}
	for (const order of permutations([a, b, afk, user])) {
		const gate = order.reduce((gate, run) => recover(gate, [run]).gate, start);
		expect(gate.lockedTurns).toEqual([]);
		expect(snapshot(gate)).toMatchObject({ remaining: 1, afkUnlocked: true, answered: ["a", "b"] });
		const stopped = advance(gate, turn("e", 6));
		expect(recover(stopped, order).gate.lockedTurns).toEqual(["e"]);
	}
});

test("a later user unlock supersedes old AFK use even when its evidence arrives first", () => {
	const locked = { round: 2, locked: true, afkUnlocked: true, remaining: 0, answered: ["a"], scores: { pick: 6 } };
	const b = { ...turn("b", 6), snapshot: locked };
	const c = {
		...turn("c", 6),
		snapshot: { ...locked, round: 3, locked: false, afkUnlocked: false, remaining: 1, answered: ["a", "b"] },
	};
	for (const order of permutations([b, c])) {
		const { gate } = recover(start, order);
		expect(gate.lockedTurns).toEqual([]);
		expect(snapshot(gate)).toEqual(c.snapshot);
	}
});

test("a stalled retry locks the same panel locally and remotely without relocking answered seats", () => {
	const pick = turn("codex:pick:1", 5);
	const before = advance(start, {
		...pick,
		seats: [...pick.seats, { id: "claude:other:1", seat: "second", score: 6, open: true }],
	});
	const retry: Attempt = {
		...pick,
		seats: [...pick.seats, { id: "claude:other:2", seat: "second", score: 6, open: true }],
	};
	const local = advance(before, retry);
	const remote = recover(start, [{ ...retry, snapshot: snapshot(local) }]).gate;
	expect(local.lockedTurns).toEqual(remote.lockedTurns);
	const resumed = unlock(local, true);
	expect(snapshot(resumed).answered).toEqual(["claude:other:2", "codex:pick:1"]);
	expect(snapshot(resumed, ["codex:pick:1"]).answered).toEqual(["claude:other:2"]);
	expect(
		recover(start, [
			{ ...retry, snapshot: snapshot(resumed) },
			{ ...retry, snapshot: snapshot(local) },
		]).gate.lockedTurns,
	).toBeEmpty();
});

const finding = (turn: string, more: Partial<PastFinding> = {}): PastFinding => ({
	turn,
	finding: 1,
	severity: "medium",
	file: "a.ts",
	line: 1,
	title: turn,
	body: "",
	open: true,
	outcome: null,
	reason: null,
	carriedTo: null,
	...more,
});
const failed = (turn: string, more: Partial<PastFinding> = {}): PastRun => ({
	turns: [turn, `${turn}-second`],
	findings: [finding(turn, more)],
});
const passedRun = (turn: string): PastRun => ({ turns: [turn, `${turn}-second`], findings: [] });

test("only the first two-seat run with three failures is the third", () => {
	expect(thirdFailure([])).toBe(false);
	expect(thirdFailure([failed("a"), failed("b")])).toBe(false);
	expect(thirdFailure([failed("a"), passedRun("b"), failed("c")])).toBe(false);
	expect(thirdFailure([failed("a"), passedRun("b"), failed("c"), failed("d")])).toBe(true);
	expect(thirdFailure([failed("a"), failed("b"), failed("c"), passedRun("d")])).toBe(false);
	expect(thirdFailure([failed("a"), failed("b"), failed("c"), failed("d")])).toBe(false);
	// A lone reviewer's run counts but runs no advisor, so the next pair's does.
	const lone = { ...failed("c"), turns: ["c"] };
	expect(thirdFailure([failed("a"), failed("b"), lone])).toBe(false);
	expect(thirdFailure([failed("a"), failed("b"), lone, passedRun("d"), failed("e")])).toBe(true);
	// A finding dismissed in its own run never failed it; a fixed or deferred one did.
	expect(thirdFailure([failed("a", { open: false }), failed("b"), failed("c")])).toBe(false);
	for (const outcome of ["fixed", "deferred", "superseded"] as const)
		expect(thirdFailure([failed("a", { outcome }), failed("b"), failed("c")])).toBe(true);
});

test("a refutation accepted later follows carried findings and never fires the advisor twice", () => {
	const refuted = { outcome: "refuted" as const };
	expect(thirdFailure([failed("a", refuted), failed("b"), failed("c")])).toBe(false);
	const carried = [
		failed("a", { outcome: "superseded", carriedTo: "b#1" }),
		failed("b", { outcome: "refuted" }),
		failed("c"),
		failed("d"),
	];
	expect(thirdFailure(carried.slice(0, 3))).toBe(false);
	expect(thirdFailure(carried)).toBe(false);
	expect(thirdFailure([...carried, failed("e")])).toBe(true);
	// The third run fired before its own finding was refuted, so the fourth stays quiet.
	expect(thirdFailure([failed("a"), failed("b"), failed("c", refuted), failed("d")])).toBe(false);
	// So did one whose carried finding the tiebreaker dismissed while another stayed open.
	const dismissed = [
		failed("a"),
		failed("b", { outcome: "superseded", carriedTo: "c#2" }),
		{ ...failed("c"), findings: [finding("c"), finding("c", { finding: 2, open: false, ...refuted })] },
	];
	expect(thirdFailure(dismissed)).toBe(true);
	expect(thirdFailure([...dismissed, failed("d")])).toBe(false);
	// A cycle in posted outcomes ends.
	expect(thirdFailure([failed("a", { outcome: "superseded", carriedTo: "a#1" })])).toBe(false);
});

test("runs merge across hosts once, keeping the outcome any copy knows", () => {
	const post = (id: string, more: Partial<PastFinding> = {}): Attempt => ({
		level: "M",
		handBack: false,
		seats: [
			{ id, seat: "pick", score: 5, open: true, findings: [finding(id, more)] },
			{ id: `${id}-second`, seat: "second", score: 5, open: false, findings: [] },
		],
	});
	const local = { ...start, runs: [failed("a", { outcome: "superseded", carriedTo: null })] };
	const { runs } = recover(local, [post("a", { outcome: "refuted" }), post("b"), post("b")]).gate;
	expect(runs.map((run) => [run.turns, run.findings.map((f) => f.outcome)])).toEqual([
		[["a", "a-second"], ["refuted"]],
		[["b", "b-second"], [null]],
	]);
	// An unread outcome cannot undo a known one.
	expect(recover({ ...start, runs }, [post("a")]).gate.runs).toEqual(runs);
	expect(
		settle(runs, [{ turn: "b", finding: 1, outcome: "fixed", reason: "x", carriedTo: null }])[1]!.findings[0],
	).toMatchObject({
		outcome: "fixed",
		reason: "x",
	});
});
