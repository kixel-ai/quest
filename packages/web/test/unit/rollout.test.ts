import { expect, test } from "vitest";
import { commit, type Deployment, lastGood, live, next, settled, type Version } from "../../scripts/rollout";

const HOLD = 60 * 60_000;
const NOW = 10 * HOLD;
const at = (minutesAgo: number, ...versions: string[]): Deployment => ({ at: NOW - minutesAgo * 60_000, versions });

test("a version stays live an hour past its successor, and while it handles invocations", () => {
	// d serves; c stopped 10 minutes ago, b 30, a 70.
	const deployments = [at(10, "d"), at(30, "c"), at(70, "b"), at(200, "a")];
	expect(live(deployments, new Set(), NOW, HOLD)).toEqual(new Set(["d", "c", "b"]));
	expect(live(deployments, new Set(["a"]), NOW, HOLD)).toEqual(new Set(["d", "c", "b", "a"]));
});

test("a version stops serving when the next deployment begins, not when its own began", () => {
	// c began 100 minutes ago but served until d, 20 minutes ago.
	expect(live([at(20, "d"), at(100, "c")], new Set(), NOW, HOLD)).toEqual(new Set(["d", "c"]));
	expect(live([at(61, "d"), at(100, "c")], new Set(), NOW, HOLD)).toEqual(new Set(["d"]));
});

test("a gradual deployment keeps every version it serves", () => {
	expect(live([at(5, "b", "a")], new Set(), NOW, HOLD)).toEqual(new Set(["a", "b"]));
});

test("a deployment list that may hide a live version is an error", () => {
	const many = Array.from({ length: 100 }, (_, i) => at(i / 2 + 1, `v${i}`));
	expect(() => live(many, new Set(), NOW, HOLD)).toThrow("older ones may still hold objects");
	expect(live([...many.slice(0, 99), at(90, "old")], new Set(), NOW, HOLD).has("old")).toBe(true);
	expect(() => live([], new Set(), NOW, HOLD)).toThrow("no deployment");
});

const v = (number: number, trigger: string, tag?: string): Version => ({ id: `v${number}`, number, tag, trigger });

test("a version runs its tag's commit, and a secret change keeps the commit before it", () => {
	const versions = [
		v(1, "upload"),
		v(2, "version_upload", "aaa"),
		v(3, "secret"),
		v(4, "secret"),
		v(5, "version_upload", "bbb"),
	];
	expect(commit(versions, "v2")).toBe("aaa");
	expect(commit(versions, "v4")).toBe("aaa");
	expect(commit(versions, "v5")).toBe("bbb");
});

test("a version from before tagging, or uploaded untagged after, has no commit", () => {
	const versions = [
		v(1, "upload"),
		v(2, "secret"),
		v(3, "version_upload", "aaa"),
		v(4, "version_upload"),
		v(5, "secret"),
	];
	expect(commit(versions, "v1")).toBeNull();
	expect(commit(versions, "v2")).toBeNull();
	expect(commit(versions, "v4")).toBeNull();
	expect(commit(versions, "v5")).toBeNull();
	expect(() => commit(versions, "nope")).toThrow("not in the Worker's version list");
});

test("the newest versions settle a live version's commit only down to the version it takes its tag from", () => {
	const versions = [
		v(1, "upload"),
		v(2, "version_upload", "aaa"),
		v(3, "secret"),
		v(4, "secret"),
		v(5, "version_upload", "bbb"),
		v(6, "version_upload"),
		v(7, "secret"),
	];
	const newest = (n: number) => versions.slice(versions.length - n);
	// v4 rotated a secret, so it runs v2's commit, two versions further back.
	expect(settled(newest(3), ["v5", "v4"])).toBe(false);
	expect(settled(newest(4), ["v5", "v4"])).toBe(false);
	expect(settled(newest(6), ["v5", "v4"])).toBe(true);
	for (const id of ["v4", "v5"]) expect(commit(newest(6), id)).toBe(commit(versions, id));
	// v7 rotated a secret over v6, uploaded without a tag: its commit is unknown once v6 is read.
	expect(settled(newest(1), ["v7"])).toBe(false);
	expect(settled(newest(3), ["v7"])).toBe(true);
	expect(commit(newest(3), "v7")).toBeNull();
	// Without a tag among them, they cannot tell an unknown commit from a deploy before tagging began.
	expect(settled(newest(2), ["v7"])).toBe(false);
	expect(settled([v(1, "upload")], ["v1"])).toBe(false);
	expect(settled(newest(7), ["v9"])).toBe(false);
});

test("the last commit before the first that skews", async () => {
	const chain = ["c0", "c1", "c2", "c3", "c4", "c5"];
	for (let first = 1; first < chain.length; first++) {
		const skews = async (c: string) => chain.indexOf(c) >= first;
		expect(await lastGood(chain, skews)).toBe(first - 1);
	}
	expect(await lastGood(["only"], async () => true)).toBe(0);
});

/** Commits that skew with an older one: `bad` lists "old>new" pairs, each meaning new skews with old. */
const skewing = (...bad: string[]) => {
	return { skews: async (old: string, now: string) => bad.includes(`${old}>${now}`) };
};

test("a target that skews with no live commit deploys at once", async () => {
	const { skews } = skewing();
	const trees = { live: ["a", "b"], current: "b", target: "d", after: ["c", "d"] };
	expect(await next(trees, skews)).toEqual({ deploy: "d", wait: [] });
});

test("redeploying the serving commit waits for an incompatible older version", async () => {
	const trees = { live: ["a", "b"], current: "b", target: "b", after: [] };
	expect(await next(trees, skewing("a>b").skews)).toEqual({ deploy: undefined, wait: ["a"] });
});

test("a target that skews with the version being replaced deploys the commit before first, then waits for it", async () => {
	// c adds a method d calls; both landed after b.
	const { skews } = skewing("b>d", "b>e");
	const trees = { live: ["b"], current: "b", target: "e", after: ["c", "d", "e"] };
	expect(await next(trees, skews)).toEqual({ deploy: "c", wait: ["b"] });
});

test("with several live versions it waits for the ones the first skewing commit skews with", async () => {
	const { skews } = skewing("a>c", "a>d");
	const trees = { live: ["a", "b"], current: "b", target: "d", after: ["c", "d"] };
	// c itself skews with a, which still runs objects: nothing deploys until a leaves.
	expect(await next(trees, skews)).toEqual({ deploy: undefined, wait: ["a"] });
});

test("a commit that skews with the version production serves is the change's own fault", async () => {
	const { skews } = skewing("b>c");
	await expect(next({ live: ["b"], current: "b", target: "c", after: ["c"] }, skews)).rejects.toThrow(
		"skews on its own",
	);
});

test("production rolled back behind a live version cannot be split", async () => {
	// Production went back from b to a; d calls what b added.
	const trees = { live: ["a", "b"], current: "a", target: "d", after: null };
	await expect(next(trees, skewing("a>d").skews)).rejects.toThrow("rolled back");
	expect(await next(trees, skewing().skews)).toEqual({
		deploy: "d",
		wait: [],
	});
});
