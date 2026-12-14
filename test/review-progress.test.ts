import { expect, test } from "bun:test";
import { verdict } from "../packages/cli/src/review";
import { type Attempt, advance, type Checkpoint, recover } from "../packages/cli/src/review-progress";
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
	unlockedUntilRound: null,
	scores: {},
	seen: [],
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
	expect(recover(locked, [turn("old", 6), a]).gate).toEqual(locked);
	const once = recover(locked, [a, b, c]).gate;
	expect(once.lockedTurns).toBeEmpty();
	expect(once.unlockedUntilRound).toBe(4);
	expect(recover(once, [a, b, c, d]).gate.lockedTurns).toEqual(["d"]);
	expect(recover(start, [a, b, { ...c, handBack: true }]).gate.lockedTurns).toEqual(["c"]);
});

test("posted snapshots retain an AFK window, immediate redesign lock and attested acceptance across hosts", () => {
	const a = turn("a", 7),
		b = turn("b", 7),
		c = turn("c", 7),
		d = turn("d", 7);
	const locked = recover(start, [a, b]).gate;
	const snapshot = { round: 3, locked: false, remaining: 1, afkUnlocked: true, scores: { pick: 7 } };
	const resumed = { ...c, snapshot };
	const once = recover(start, [a, b, resumed]).gate;
	expect(once.afkUnlocked).toBe(true);
	expect(once.unlockedUntilRound).toBe(4);
	expect(advance(once, d).lockedTurns).toEqual(["d"]);
	const redesign = { ...c, snapshot: { ...snapshot, locked: true, remaining: 0 } };
	const held = recover(locked, [a, b, redesign]).gate;
	expect(held.lockedTurns).toEqual(["c"]);
	expect(recover(start, [redesign]).gate.lockedTurns).toEqual(["c"]);
	const replay = { ...c, snapshot: { ...snapshot, remaining: 2 } };
	expect(recover(held, [replay]).gate).toMatchObject({
		lockedTurns: [],
		unlockedUntilRound: 5,
		afkUnlocked: true,
	});
	const accepted: Attempt = { ...redesign, accepted: true };
	for (const local of [start, held]) {
		const restored = recover(local, [accepted]).gate;
		expect(restored.round).toBe(3);
		expect(restored.lockedTurns).toBeEmpty();
		expect(restored.afkUnlocked).toBeUndefined();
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
	expect(recover(start, [a, spent]).gate.afkUnlocked).toBe(true);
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
		expect(merged.afkUnlocked).toBe(true);
		expect(merged.round).toBe(2);
		expect(merged.scores).toEqual({ pick: 7 });
		expect(recover(merged, [held, improved]).gate).toEqual(merged);
	}
});
