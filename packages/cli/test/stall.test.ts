import { expect, test } from "bun:test";
import type { ReducedState } from "../src/review/reducer";
import { reducedStall } from "../src/review/stall";

const state = (failedAt: number[], acceptedAt?: number) => ({ failedAt, acceptedAt }) as ReducedState;

test("reduced stall counts retained failing rounds only after the answer", () => {
	expect(reducedStall(state([1, 2, 3]))).toBe("findings stayed open for 3 rounds in a row");
	expect(reducedStall(state([1, 2, 3], 2))).toBeNull();
});
