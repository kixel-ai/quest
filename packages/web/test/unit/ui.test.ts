import { expect, test } from "vitest";
import { Bar, type Better, Delta } from "../../src/ui/kit";

test("a delta is green the good way, red the bad, and gray when neither or unmoved", () => {
	const tone = (now: number, before: number, better: Better) =>
		String(Delta({ now, before, better })).match(/border-(\w+)-line|border-line /)?.[0];
	expect([tone(3, 2, "up"), tone(1, 2, "up"), tone(3, 2, "down"), tone(3, 2, "neither"), tone(2, 2, "up")]).toEqual([
		"border-success-line",
		"border-danger-line",
		"border-danger-line",
		"border-line ",
		"border-line ",
	]);
	const text = (now: number, before: number) =>
		String(Delta({ now, before, better: "neither" })).replace(/<[^>]+>/g, "");
	expect([text(2, 2), text(5, 0), text(1001, 1000), text(999, 1000), text(150, 100)]).toEqual([
		"same",
		"▲ new",
		"▲ +&lt;1%",
		"▼ −&lt;1%",
		"▲ +50%",
	]);
	expect(Delta({ now: 0, before: 0, better: "up" })).toBeNull();
});

test("a bar's segments never overrun it, whatever their values", () => {
	const widths = (values: number[], max?: number) =>
		[
			...String(
				Bar({ segments: values.map((value) => ({ value, tone: "info", label: "x" })), max, label: "x" }),
			).matchAll(/<rect x="([\d.]+)" width="([\d.]+)"/g),
		].map((m) => [Number(m[1]), Number(m[2])]);
	expect(widths([1, 3])).toEqual([
		[0, 250],
		[250, 750],
	]);
	// A maximum under the sum is the sum, and what is not a positive finite amount draws nothing.
	expect(widths([2, 2], 1)).toEqual([
		[0, 500],
		[500, 500],
	]);
	expect(widths([Number.NaN, -1, Number.POSITIVE_INFINITY, 1], 4)).toEqual([
		[0, 0],
		[0, 0],
		[0, 0],
		[0, 250],
	]);
	expect(widths([0, 0])).toEqual([
		[0, 0],
		[0, 0],
	]);
});
