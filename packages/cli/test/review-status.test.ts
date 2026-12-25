// What `quest review` does with a status check that never answers: an outage, or the caller's own interrupt.

import { afterEach, expect, vi } from "bun:test";
import { execFileSync } from "node:child_process";
import { createReadStream, readFileSync } from "node:fs";
import { join } from "node:path";
import { stubEnv, unstubAllEnvs } from "@kixel-ai/quest-test-support/stubs";
import { ReviewerUnavailableError, STATUS_TIMEOUT_MS } from "../src/review/errors";
import { ABORT_GRACE_MS } from "../src/review/process";
import { review } from "../src/review/review";
import { fakes, type Setup, setup } from "./review-fakes";

afterEach(() => {
	unstubAllEnvs();
});

/** Review `s` with Claude alone. */
function reviewed(s: Setup, signal?: AbortSignal) {
	return review(
		{ root: s.repo, harness: "claude", fresh: true, ...(signal && { signal }) },
		{ env: process.env, queue: () => {} },
	).catch((error: unknown) => error as Error);
}

/** Hang Claude's status check, resolving `started` once its descendant holds the FIFO and `gone` once every holder exits. */
function hangStatus(s: Setup) {
	const fifo = join(s.bin, "..", "hang");
	execFileSync("mkfifo", [fifo]);
	stubEnv("FAKE_HANG_STATUS", fifo);
	stubEnv("FAKE_FAILS", "claude");
	const reader = createReadStream(fifo);
	const started = new Promise<void>((done) => reader.once("open", () => done()));
	const gone = new Promise<void>((done) => reader.once("close", () => done()));
	reader.resume();
	return { started, gone };
}

fakes("a status check that never answers counts its model unavailable, stopping what it started", async () => {
	const s = setup();
	const { started, gone } = hangStatus(s);
	// The probe's deadline runs on a mocked clock, set before the check starts it.
	vi.useFakeTimers();
	let running: ReturnType<typeof reviewed>;
	try {
		running = reviewed(s);
		await started;
		vi.advanceTimersByTime(STATUS_TIMEOUT_MS);
	} finally {
		vi.useRealTimers();
	}
	const outcome = await running;
	expect(outcome).toBeInstanceOf(ReviewerUnavailableError);
	expect((outcome as Error).message).toContain(
		`\`claude auth status\` did not finish within ${STATUS_TIMEOUT_MS / 1000}s`,
	);
	// The descendant holding the check's pipes went with it.
	await gone;
});

fakes(
	"an interrupted status check returns once its grace period ends, even with a pipe held outside its group",
	async () => {
		const s = setup();
		const { started } = hangStatus(s);
		stubEnv("FAKE_ESCAPE", "1");
		const interrupted = new AbortController();
		const running = reviewed(s, interrupted.signal);
		await started;
		const escaped = Number(readFileSync(`${process.env.FAKE_HANG_STATUS}.pid`, "utf8"));
		// PID 0 would signal the test runner's own process group.
		expect(escaped).toBeGreaterThan(0);
		try {
			// The grace period runs on a mocked clock, and the escaped process still holds the pipes when it ends.
			vi.useFakeTimers();
			try {
				interrupted.abort(new Error("interrupted"));
				vi.advanceTimersByTime(ABORT_GRACE_MS);
			} finally {
				vi.useRealTimers();
			}
			expect(((await running) as Error).message).toBe("interrupted");
		} finally {
			process.kill(escaped, "SIGKILL");
		}
	},
);
