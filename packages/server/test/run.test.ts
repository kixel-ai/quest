import { expect, test } from "bun:test";
import { parallelArgs } from "@kixel-ai/quest-test-support/workers";

test("the server and e2e suites keep their lower limit or take the assigned worker budget", () => {
	const args = ["--parallel=6", "--timeout", "300000", "packages/server"];
	expect(parallelArgs(args, "2")).toEqual(["--parallel=2", "--timeout", "300000", "packages/server"]);
	expect(parallelArgs(args, "10")).toEqual(args);
	expect(parallelArgs(args, undefined)).toEqual(args);
	expect(parallelArgs(["--parallel=5", "tests/e2e/"], "1")).toEqual(["--parallel=1", "tests/e2e/"]);
	expect(parallelArgs(["packages/server", "--parallel"], "3")).toEqual(["packages/server", "--parallel=3"]);
	expect(parallelArgs(["packages/server"], "3")).toEqual(["--parallel=3", "packages/server"]);
	for (const bad of ["", "0", "-1", "1.5", "2x"])
		expect(() => parallelArgs(args, bad)).toThrow("QUEST_WORKERS must be a positive integer");
});
