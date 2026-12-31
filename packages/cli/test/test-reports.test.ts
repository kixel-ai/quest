import { expect, test } from "bun:test";
import { join } from "node:path";
import { declared, reportDir } from "../src/ci/test-reports";

test("reports declare only configured outputs", () => {
	expect(declared({ junit: "reports/junit.xml", metrics: null })).toEqual([
		{ path: "reports/junit.xml", name: "junit.xml" },
	]);
});

test("report paths separate workspace units", () => {
	expect(
		reportDir("out", {
			task: { name: "tests", junit: null, metrics: null, workspace: "js" },
			member: { name: "@scope/a" },
		}),
	).toBe(join("out", "tests", "%40scope%2Fa"));
});
