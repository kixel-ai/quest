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
	lockedAtRound: null,
	unlockedUntilRound: null,
	scores: {},
	seen: [],
};
const turn = (id: string, score: number, open = true): Attempt => ({
	level: "L",
	seats: [{ id, seat: "pick", score, open }],
	disputed: false,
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
		expect(advance(gate, third).lockedAtRound).toBe(3);
		expect(recover(start, [first, second, third]).gate.lockedAtRound).toBe(3);
	}
	const third = advance(gate, turn("c", 8));
	expect(third.lockedAtRound).toBeNull();
	expect(advance(third, turn("d", 7, false)).lockedAtRound).toBeNull();
	expect(advance(third, { ...turn("d", 7, false), handBack: true }).lockedAtRound).toBe(4);
	expect(advance(gate, { ...turn("c", 8), disputed: true }).lockedAtRound).toBe(3);
});

test("delayed history cannot authorize an unposted lock, and a replayed unlock grants two attempts", () => {
	const a = turn("a", 7),
		b = turn("b", 7),
		c = turn("c", 7),
		d = turn("d", 7);
	const locked = recover(start, [a, b]).gate;
	expect(recover(locked, [turn("old", 6), a]).gate).toEqual(locked);
	const once = recover(locked, [a, b, c]).gate;
	expect(once.lockedAtRound).toBeNull();
	expect(once.unlockedUntilRound).toBe(4);
	expect(recover(once, [a, b, c, d]).gate.lockedAtRound).toBe(4);
	expect(recover(start, [a, b, { ...c, handBack: true }]).gate.lockedAtRound).toBe(3);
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
	expect(advance(once, d).lockedAtRound).toBe(4);
	const redesign = { ...c, snapshot: { ...snapshot, locked: true, remaining: 0 } };
	const held = recover(locked, [a, b, redesign]).gate;
	expect(held.lockedAtRound).toBe(3);
	expect(recover(start, [redesign]).gate.lockedAtRound).toBe(3);
	const replay = { ...c, snapshot: { ...snapshot, remaining: 2 } };
	expect(recover(held, [replay]).gate).toMatchObject({
		lockedAtRound: null,
		unlockedUntilRound: 5,
		afkUnlocked: true,
	});
	const accepted: Attempt = { ...redesign, accepted: true };
	for (const local of [start, held]) {
		const restored = recover(local, [accepted]).gate;
		expect(restored.round).toBe(3);
		expect(restored.lockedAtRound).toBeNull();
		expect(restored.afkUnlocked).toBeUndefined();
		expect(restored.unlockedUntilRound).toBe(5);
		expect(recover(restored, [redesign]).gate).toEqual(restored);
	}
});
