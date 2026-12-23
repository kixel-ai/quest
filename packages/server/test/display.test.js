import { expect, test } from "bun:test";
import { parseRoute, routeHash } from "../dashboards/ui/display.js";

test("dashboard hashes round trip and default to a safe view", () => {
	for (const hash of [
		"#attention",
		"#projects",
		"#projects/org/dotted.name",
		"#models/spend",
		"#models/quality",
		"#models/health",
		"#system/ci",
		"#system/alerts",
		"#system/caches",
		"#system/fleet",
		"#system/sources",
	]) {
		expect(routeHash(parseRoute(hash))).toBe(hash);
	}
	expect(parseRoute("")).toEqual({ page: "attention" });
	expect(parseRoute("#projects/org/repo")).toEqual({
		page: "projects",
		repo: "org/repo",
	});
	expect(parseRoute("#projects/org/repo/ci")).toEqual({
		page: "projects",
		repo: "org/repo",
	});
	for (const hash of ["#projects/bad", "#projects/org/%2F", "#projects/org/repo/ci/extra"]) {
		expect(parseRoute(hash)).toEqual({ page: "projects" });
	}
	expect(parseRoute("#models/experiments")).toEqual({
		page: "models",
		tab: "health",
	});
	expect(parseRoute("#models/nope")).toEqual({
		page: "models",
		tab: "spend",
	});
	expect(parseRoute("#system")).toEqual({ page: "system", tab: "ci" });
	expect(parseRoute("#__proto__")).toEqual({ page: "attention" });
});
