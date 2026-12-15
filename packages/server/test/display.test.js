import { expect, test } from "bun:test";
import {
	bytes,
	formatMsText,
	parseRoute,
	plural,
	routeHash,
	scatter,
	sortMilestones,
} from "../dashboards/ui/display.js";

test("an XY chart leaves out a cell missing either value instead of plotting it at zero", () => {
	const points = [
		{ label: "measured", x: 4, y: 12.5 },
		{ label: "young", x: 3, y: null },
		{ label: "unpriced", x: null, y: 0 },
		{ label: "thin", x: "2", y: "0", faint: true },
	];
	const svg = scatter(points);
	expect(svg.match(/<circle /g)).toHaveLength(2);
	expect(svg).toContain("measured");
	expect(svg).toContain("thin");
	expect(svg).not.toContain("young");
	expect(svg).not.toContain("unpriced");
	expect(scatter([{ label: "young", x: 3, y: null }])).toContain("No cell has both values yet.");
});

test("format measurements and singular counts without inventing missing values", () => {
	expect(bytes(null)).toBe("—");
	expect(bytes(0)).toBe("0 B");
	expect(bytes(1536)).toBe("1.5 KiB");
	expect(bytes(2 ** 40)).toBe("1 TiB");
	expect(plural(0, "wait")).toBe("0 waits");
	expect(plural(1, "requirement")).toBe("1 requirement");
	expect(plural(2, "wait")).toBe("2 waits");
	expect(formatMsText("waits 10920000 ms (review 999 ms · gate 1000ms)")).toBe(
		"waits 3h 2m (review 999 ms · gate 1s)",
	);
	expect(formatMsText("benchmark 0.1500 ms / 1500 ms")).toBe("benchmark 0.1500 ms / 1s");
	expect(formatMsText("missing")).toBe("missing");
});

test("milestone order matches Quest for versions, numeric runs and ties", async () => {
	const { comparePaths } = await import("@kixel-ai/quest-core/core");
	const names = ["m10", "m9", "m09", "backlog", "0.23.0", "0.22.x", "0.22.10", "0.22.2", "m1", "M1", ""];
	expect(names.toSorted(sortMilestones)).toEqual(names.toSorted(comparePaths));
});

test("dashboard hashes round trip and default to a safe view", () => {
	for (const hash of [
		"#attention",
		"#projects",
		"#projects/org/dotted.name/quests",
		"#projects/a/b/queue",
		"#projects/a/b/ci",
		"#models/spend",
		"#models/quality",
		"#system/fleet",
		"#system/commands",
	]) {
		expect(routeHash(parseRoute(hash))).toBe(hash);
	}
	expect(parseRoute("")).toEqual({ page: "attention" });
	expect(parseRoute("#projects/org/repo")).toEqual({
		page: "projects",
		repo: "org/repo",
		tab: "quests",
	});
	expect(parseRoute("#projects/org/repo/queue")).toEqual({
		page: "projects",
		repo: "org/repo",
		tab: "queue",
	});
	for (const hash of [
		"#projects/bad",
		"#projects/org/%2F",
		"#projects/org/repo/nope",
		"#projects/org/repo/ci/extra",
	]) {
		expect(parseRoute(hash)).toEqual({ page: "projects" });
	}
	expect(parseRoute("#models/nope")).toEqual({
		page: "models",
		tab: "summary",
	});
	expect(parseRoute("#system")).toEqual({ page: "system", tab: "fleet" });
	expect(parseRoute("#__proto__")).toEqual({ page: "attention" });
});
