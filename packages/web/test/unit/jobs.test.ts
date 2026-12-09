import { expect, test } from "vitest";
import { failedOnItsOwn } from "../../src/jobs";

test("a job fails on its own unless its runner was killed under it or it was cancelled short of its timeout", () => {
	const cases: [string | null, string[], boolean][] = [
		["success", [], false],
		["skipped", [], false],
		[null, [], false],
		["failure", ["Process completed with exit code 1."], true],
		// Read before annotations were kept: nothing says it was killed.
		["failure", [], true],
		["timed_out", [], true],
		["failure", ["AssertionError: expected 143 to be 1", "Process completed with exit code 1."], true],
		["failure", ["Process completed with exit code 143."], false],
		["failure", ["Process completed with exit code 129."], false],
		["failure", ["Process completed with exit code 1430."], true],
		["failure", ["AssertionError: child exit code 143", "Process completed with exit code 1."], true],
		[
			"failure",
			["The runner has received a shutdown signal. This can happen when the runner service is stopped."],
			false,
		],
		["failure", ["The self-hosted runner: fedora lost communication with the server."], false],
		[
			"failure",
			["The hosted runner: GitHub Actions 3 lost communication with the server. Anything in your workflow"],
			false,
		],
		// A test's message quoting the runner's wording is no kill.
		[
			"failure",
			['AssertionError: expected "lost communication with the server"', "Process completed with exit code 1."],
			true,
		],
		["failure", ["Error: The runner has received a shutdown signal."], true],
		// Cancelled by `fail-fast` or a cancelled run, or with its runner, it says nothing of the commit.
		["cancelled", ["The operation was canceled."], false],
		["cancelled", [], false],
		// GitHub concludes a job stopped at its `timeout-minutes` as cancelled.
		["cancelled", ["The job has exceeded the maximum execution time of 1h0m0s", "The operation was canceled."], true],
	];
	for (const [conclusion, messages, failed] of cases)
		expect([conclusion, messages, failedOnItsOwn(conclusion, messages)]).toEqual([conclusion, messages, failed]);
});
