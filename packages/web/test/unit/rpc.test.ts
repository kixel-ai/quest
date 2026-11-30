import { expect, test } from "vitest";
import { bound, rebind } from "../../scripts/rpc";

const ENV = [
	'\tREPOSITORY: DurableObjectNamespace<import("./src/index").Repository>;',
	"\tQUEUE: DurableObjectNamespace /* Queue */;",
	"\tFRESH: DurableObjectNamespace /* Fresh */;",
	"\tDB: D1Database;",
	'\tmainModule: typeof import("./src/index");',
].join("\n");

test("the classes a generated env binds, typed or named", () => {
	expect(bound(ENV)).toEqual(new Set(["Repository", "Queue", "Fresh"]));
});

test("each binding, typed by its class or named in a comment, takes the other tree's class", () => {
	const trees = { callers: "/new", objects: "/old" };
	expect(rebind(ENV, trees, new Set(["Repository", "Queue"]), "own").split("\n")).toEqual([
		'\tREPOSITORY: DurableObjectNamespace<import("/old/src/index").Repository>;',
		'\tQUEUE: DurableObjectNamespace<import("/old/src/index").Queue>;',
		// New to the callers: no object runs an older version of it.
		'\tFRESH: DurableObjectNamespace<import("/new/src/index").Fresh>;',
		"\tDB: D1Database;",
		// The rest stays the callers', at a path that resolves from the scratch directory.
		'\tmainModule: typeof import("/new/src/index");',
	]);
	// Gone from the objects: every call the callers make on it fails.
	expect(rebind(ENV, trees, new Set(["Repository", "Queue"]), "none")).toContain(
		"\tFRESH: DurableObjectNamespace<undefined>;",
	);
});
