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
