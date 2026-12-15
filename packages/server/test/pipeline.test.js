import { expect, test } from "bun:test";
import { classifyPulls, queueCovered } from "../dashboards/ui/pipeline.js";

const pr = { r: "org/repo", base: "main", n: 5, head_sha: "abc", d: false, auto_merge: false, merge_queue: false };
const event = { r: pr.r, base: pr.base, n: 5, candidate: "abc", s: "testing", x: 5 };
const poll = { r: pr.r, base: pr.base, members: [5], testing: [false], x: 6 };
const fresh = (x) => x >= 4;
test("a fresh empty poll means zero, absence or stale evidence leaves coverage unknown", () => {
	const read = (polls) => {
		const pulls = classifyPulls([pr], [event], polls, fresh);
		return [pulls[0].s, queueCovered(pulls, polls, fresh)];
	};
	expect(read([])).toEqual(["merging", false]);
	expect(read([{ ...poll, x: 2 }])).toEqual(["merging", false]);
	expect(read([{ ...poll, members: [] }])).toEqual(["pr", true]);
	expect(read([poll])).toEqual(["merging", true]);
	expect(read([{ ...poll, members: [5, 6] }])).toEqual(["merging", false]);
});
test("drafts, different heads and old events cannot put a PR into the queue", () => {
	for (const change of [{ candidate: "other" }, { x: 2 }, { base: "other" }, { r: "other/repo" }, { n: 6 }])
		expect(classifyPulls([pr], [{ ...event, ...change }], [], fresh)[0].s).toBe("pr");
	const dropped = { ...event, s: "dropped", x: 7 };
	const pulls = classifyPulls([pr], [dropped, event], [poll], fresh);
	expect(pulls[0]).toMatchObject({ s: "pr", dropped: true });
	expect(queueCovered(pulls, [poll], fresh)).toBe(false);
	expect(classifyPulls([{ ...pr, d: true }], [event], [poll], fresh)[0]).toMatchObject({ s: "draft", last: null });
});

test("GitHub membership survives an empty Quest poll, but draft always wins", () => {
	const empty = { ...poll, members: [] };
	for (const flags of [{ auto_merge: true }, { merge_queue: true }, { auto_merge: true, merge_queue: true }]) {
		const open = { ...pr, ...flags };
		const result = classifyPulls([open, { ...open, d: true }], [{ ...event, s: "dropped" }], [empty], fresh);
		expect(result.map((p) => p.s)).toEqual(["merging", "draft"]);
		expect(result[0].dropped).toBe(false);
		expect(classifyPulls([open], [event], [{ ...poll, testing: [true] }], fresh)[0].last.s).toBe("testing");
		expect(classifyPulls([open], [event], [], fresh)[0]).toMatchObject({ last: event, inferred: false });
		expect(queueCovered(result, [empty], fresh)).toBe(true);
	}
});

test("a current-head drop survives the sampled history window", () => {
	const [result] = classifyPulls([{ ...pr, dropped_at: 1, drop_reason: "conflict" }], [], [], fresh);
	expect(result).toMatchObject({ dropped: true, drop_reason: "conflict" });
});
