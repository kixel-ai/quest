import { expect, test } from "bun:test";
import type { ReviewAttempt } from "@kixel-ai/quest-protocol/pr-state";
import { recordedStall } from "../src/review/stall";

/** The pick's turn in a run, `id` as `session:round`, with one finding, open unless `carriedTo` a later turn. */
function run(
	id: string,
	{ open = true, carriedTo = null as string | null, seat = "pick" as "pick" | "second" } = {},
): ReviewAttempt {
	const turn = `claude:${id}`;
	const finding = {
		...{ turn, finding: 1, severity: "medium" as const, file: "a.ts", line: 1, title: "t", body: "b", open },
		...{ outcome: carriedTo ? ("superseded" as const) : null, reason: null },
		carriedTo: carriedTo && `claude:${carriedTo}#1`,
	};
	return { level: "M", seats: [{ id: turn, seat, score: 5, open, findings: [finding] }], handBack: false };
}

const ROUNDS = "findings stayed open for 3 rounds in a row";
const CARRIED = "a finding stayed open through 2 more rounds";
const FOUR = "findings stayed open for 4 rounds in a row";

test("recorded attempts stall at 3 open rounds in one session or a finding carried twice", () => {
	const cases: [string, ReviewAttempt[], string | null][] = [
		["none", [], null],
		["two open rounds", [run("a:1"), run("b:2")], null],
		["three open rounds", [run("a:1"), run("b:2"), run("c:3")], ROUNDS],
		["a pass between", [run("a:1"), run("b:2", { open: false }), run("c:3"), run("d:4")], null],
		["a pass last", [run("a:1"), run("b:2"), run("c:3"), run("d:4", { open: false })], null],
		["a new session", [run("a:1"), run("b:2"), run("c:1"), run("d:2")], FOUR],
		// A session that restarts for changed rules still settles the finding it carries.
		["carried twice", [run("a:1", { carriedTo: "b:1" }), run("b:1", { carriedTo: "c:1" }), run("c:1")], CARRIED],
		["carried once", [run("a:1"), run("b:1", { carriedTo: "c:1" }), run("c:1")], ROUNDS],
	];
	expect(cases.map(([name, attempts]) => [name, recordedStall(attempts)])).toEqual(
		cases.map(([name, , stall]) => [name, stall]),
	);
});

test("an acceptance, which sorts last, is no round", () => {
	const accepted = run("c:3");
	accepted.seats[0]!.open = false;
	expect(recordedStall([run("a:1"), run("b:2"), run("c:3"), accepted])).toBe(ROUNDS);
	expect(recordedStall([run("a:1"), run("b:2"), accepted])).toBeNull();
});

test("only the latest attempts count, though a finding raised before them may be carried through both", () => {
	const three = [run("a:1"), run("b:2"), run("c:3")];
	expect([0, 2, 3, 9].map((latest) => recordedStall(three, latest))).toEqual([null, null, ROUNDS, ROUNDS]);
	const carried = [run("a:1", { carriedTo: "b:1" }), run("b:1", { carriedTo: "c:1" }), run("c:1")];
	expect([0, 1, 2].map((latest) => recordedStall(carried, latest))).toEqual([null, null, CARRIED]);
});

test("unordered replay passes and duplicate uploads do not reset or add failing attempts", () => {
	const replay = { ...run("replay:1", { open: false }), ordered: false };
	const duplicate = run("b:2");
	expect(recordedStall([run("a:1"), replay, duplicate, duplicate, run("c:3")])).toBe(ROUNDS);
});

test("alternating open seats count as one PR-level failing streak", () => {
	expect(
		recordedStall([run("a:1", { seat: "pick" }), run("b:1", { seat: "second" }), run("c:1", { seat: "pick" })]),
	).toBe(ROUNDS);
});

test("an attested passing acceptance resets the failing streak", () => {
	const accepted = { ...run("c:3"), ordered: true };
	accepted.seats[0]!.open = false;
	expect(recordedStall([run("a:1"), run("b:2"), accepted, run("d:4")])).toBeNull();
});

test("an acceptance of the round before it resets the streak and the findings carried to it", () => {
	const accepted = (id: string) => {
		const attempt = { ...run(id), ordered: true };
		attempt.seats[0]!.open = false;
		return attempt;
	};
	const three = [run("a:1"), run("b:2"), run("c:3")];
	expect(recordedStall([...three, accepted("c:3")])).toBeNull();
	expect(recordedStall([...three, accepted("c:3"), run("d:4"), run("e:5")])).toBeNull();
	expect(recordedStall([...three, accepted("c:3"), run("d:4"), run("e:5"), run("f:6")])).toBe(ROUNDS);
	const carried = [run("a:1", { carriedTo: "b:1" }), run("b:1", { carriedTo: "c:1" }), run("c:1")];
	expect(recordedStall(carried)).toBe(CARRIED);
	expect(recordedStall([...carried, accepted("c:1")])).toBeNull();
});
