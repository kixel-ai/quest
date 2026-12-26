// The limits on one reviewer turn, with its clock mocked and its CLI answered in-process.

import { expect, test, vi } from "bun:test";
import { ReviewerUnavailableError } from "../src/review/errors";
import type { Transport } from "../src/review/process";
import { type Cli, IDLE_TIMEOUT_MS, TURN_TIMEOUT_MS, turn } from "../src/review/runner";

/** Run a turn whose CLI prints an event every `every` ms and exits after `length` ms. */
async function timed(every: number, length: number) {
	const transport: Transport = (_argv, _cwd, _env, _stdin, options) =>
		new Promise((done, fail) => {
			const events = setInterval(() => options?.reader?.line("{}"), every);
			const exit = setTimeout(() => {
				clearInterval(events);
				done({ code: 0, signal: null, stderr: "", forwarded: false });
			}, length);
			const signal = options?.signal;
			signal?.addEventListener("abort", () => {
				clearInterval(events);
				clearTimeout(exit);
				fail(signal.reason);
			});
		});
	const reviewer = { reader: () => ({ line: () => {}, reply: () => ({ text: "done" }) }) };
	const cli = { harness: "codex", reviewer, env: {}, unauthorized: "logged out", transport } as unknown as Cli;
	vi.useFakeTimers();
	try {
		const running = turn(cli, { argv: ["codex"], env: {}, stdin: "" }, ".", "gpt-6.3-astra", "findings").catch(
			(error: unknown) => error,
		);
		// Step through the events, since each one moves the idle limit.
		for (let at = 0; at < length; at += every) vi.advanceTimersByTime(Math.min(every, length - at));
		return await running;
	} finally {
		vi.useRealTimers();
	}
}

const MINUTE = 60_000;

test("a turn that keeps printing events runs until its turn limit", async () => {
	expect(await timed(MINUTE, TURN_TIMEOUT_MS - MINUTE)).toEqual({ text: "done" });

	const runaway = await timed(MINUTE, TURN_TIMEOUT_MS + MINUTE);
	expect(runaway).toBeInstanceOf(ReviewerUnavailableError);
	expect((runaway as Error).message).toBe("codex turn timeout after 45 minutes in the findings phase");
});

test("a turn that stops printing events ends at its idle limit", async () => {
	const hung = await timed(IDLE_TIMEOUT_MS + MINUTE, IDLE_TIMEOUT_MS + MINUTE);
	expect(hung).toBeInstanceOf(ReviewerUnavailableError);
	expect((hung as Error).message).toBe("codex idle timeout after 10 minutes in the findings phase");
});
