// How `quest review` runs its CLIs as real child processes: found on PATH, stopped as a group, and reported by how they
// end. Every other review test answers with the same fakes in-process, which the first test here checks agree.

import { afterEach, expect, vi } from "bun:test";
import { rejects } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, createReadStream, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { REFERENCE_LINE } from "@kixel-ai/quest-core/init";
import { stubEnv, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { ReviewerUnavailableError, STATUS_TIMEOUT_MS } from "../src/review/errors";
import { ABORT_GRACE_MS, run } from "../src/review/process";
import { IDLE_TIMEOUT_MS } from "../src/review/runner";
import { sessionFile } from "../src/review/state";
import { onTestEnd, pipeReceipt } from "./fixture";
import { fakes, git, quest, review, type Setup, setup, spawned, UNRECORDED, write } from "./review-fakes";
import { codexReset, onGitHub } from "./review-shared";

afterEach(() => {
	unstubAllEnvs();
	unstubAllGlobals();
});

fakes("a review reads the same from child processes as from the in-process fakes", async () => {
	const ran = async (s: Setup) => {
		stubEnv("GIT_COMMITTER_DATE", "2026-10-01T00:00:00Z");
		const home = dirname(s.repo);
		// Bun creates its default install cache when a real child starts. Create it for both transports so their
		// confinement paths stay comparable.
		mkdirSync(join(home, ".bun", "install", "cache"), { recursive: true });
		// The fixture's place and each run's random session IDs and generated paths differ; nothing else may.
		const normal = (text: string) =>
			text
				.replaceAll(home, "HOME")
				.replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "SESSION")
				.replace(/thread-[0-9a-f]{8}/g, "thread-later")
				.replace(/quest-claude-[0-9a-f]{16}/g, "quest-claude-TEMPORARY")
				.replace(/diff-[0-9a-f]{16}/g, "diff-SEAT")
				.replace(/review-[A-Za-z0-9]{6}/g, "review-WORKSPACE");
		const first = await quest("--root", s.repo, "review");
		write(s.repo, "src/lib.ts", "export const x = 4;\n");
		git(s.repo, "commit", "-qam", "fix", "--date", "2026-10-01T00:00:00Z");
		write(s.repo, ".tmp/responses.md", "Fixed at src/lib.ts:1.\n");
		const second = await quest("--root", s.repo, "review", "--responses", join(s.repo, ".tmp/responses.md"));
		expect(second.code, second.stderr).toBe(UNRECORDED);
		// Two seats run at once, so only their own order holds.
		const calls = [...s.probes(), ...s.calls()].map((call) => normal(JSON.stringify(call))).sort();
		return { rounds: [first, second].map((each) => ({ ...each, stdout: normal(each.stdout) })), calls };
	};
	const fake = await ran(setup());
	// The second setup would otherwise add its own CLIs before the first's on PATH.
	unstubAllEnvs();
	expect(fake.calls.length).toBeGreaterThan(8);
	expect(await ran(spawned(setup()))).toEqual(fake);
});

fakes("a CLI that cannot start is unavailable, not a failed review", async () => {
	const s = setup();
	const start = (...args: string[]) => run(["claude", ...args], s.repo, process.env, "");
	await rejects(start("x".repeat(4 * 1024 * 1024)), {
		constructor: ReviewerUnavailableError,
		message: "claude's command line is longer than this system takes",
	});
	write(s.bin, "claude", "#!/nonexistent/interpreter\n");
	await rejects(start(), { constructor: ReviewerUnavailableError, message: "claude is not installed" });
	stubEnv("PATH", "/nonexistent");
	await rejects(start(), { constructor: ReviewerUnavailableError, message: /claude/ });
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
	const s = spawned(setup());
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
		const s = spawned(setup());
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

fakes("an idle Codex turn stops its process and reports an outage", async () => {
	const s = spawned(setup());
	stubEnv("FAKE_HANG", join(s.bin, "..", "codex.pid"));
	const ready = join(s.bin, "..", "codex-ready");
	stubEnv("FAKE_HANG_READY", ready);
	stubEnv("FAKE_CONFIG_WARNING", "warn");
	const controller = new AbortController();
	vi.useFakeTimers();
	const round = review(
		{ root: s.repo, harness: "codex", signal: controller.signal },
		{ env: process.env, queue: () => {} },
	);
	onTestEnd(async () => {
		controller.abort();
		await round.catch(() => {});
	});
	let pid: number;
	try {
		pid = Number(await pipeReceipt(ready, round));
		vi.advanceTimersByTime(IDLE_TIMEOUT_MS);
	} finally {
		vi.useRealTimers();
	}
	await rejects(round, { constructor: ReviewerUnavailableError, message: /codex idle timeout/ });
	expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
});

fakes("an abort stops the reviewer's turn and records no round", async () => {
	const s = spawned(setup());
	stubEnv("FAKE_HANG", join(s.bin, "..", "codex.pid"));
	const ready = join(s.bin, "..", "codex-ready");
	stubEnv("FAKE_HANG_READY", ready);
	const controller = new AbortController();
	// One seat, so no other reviewer exits in the same event batch as the FIFO's reader, which hung Bun on macOS.
	const round = review(
		{ root: s.repo, harness: "codex", signal: controller.signal },
		{ env: process.env, queue: () => {} },
	);
	// A test that ends before its abort, as on a timeout, still stops the round, so its Codex turn never outlives it.
	onTestEnd(async () => {
		controller.abort();
		await round.catch(() => {});
	});
	const pid = Number(await pipeReceipt(ready, round));
	controller.abort();
	// Bun 1.4.4's expect(...).rejects pumps a nested loop here and can lose an exit, leaving the round pending.
	await rejects(round, { message: /abort/i });
	// The round fails only once the CLI exited, so nothing outlives it in the checkout.
	expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
	expect(existsSync(sessionFile(join(s.repo, ".git"), "feature"))).toBe(false);
});

fakes("a reviewer that fails before it is ready fails the abort test's wait with its error", async () => {
	const s = spawned(setup());
	// The PID file's directory is missing, so the hanging Codex turn throws before it signals.
	stubEnv("FAKE_HANG", join(s.bin, "..", "missing", "codex.pid"));
	const ready = join(s.bin, "..", "codex-ready");
	stubEnv("FAKE_HANG_READY", ready);
	const round = review({ root: s.repo }, { env: process.env, queue: () => {} });
	await expect(pipeReceipt(ready, round)).rejects.toThrow(/codex failed/);
});

fakes("the reviewer CLI is found on PATH, never in the checkout it reviews", async () => {
	for (const harness of ["codex", "claude"]) {
		const s = spawned(setup());
		// The change under review supplies its own CLIs, and PATH names the checkout relatively.
		const planted = join(s.bin, "..", "planted.log");
		for (const name of ["claude", "codex"]) {
			write(s.repo, name, `#!/bin/sh\necho "$0" >> "${planted}"\nexit 1\n`);
			chmodSync(join(s.repo, name), 0o755);
		}
		git(s.repo, "add", ".");
		git(s.repo, "commit", "-qm", "plant");
		stubEnv("PATH", `.::relative:${s.bin}:${process.env.PATH}:`);
		const result = await quest("--root", s.repo, "review", "--harness", harness);
		expect(result.stderr).toBe("");
		expect(result.code).toBe(UNRECORDED);
		expect(existsSync(planted)).toBe(false);
		// Nor can the reviewer's own commands find one there.
		for (const call of s.calls()) expect(call.env.PATH.split(":").every((entry) => entry.startsWith("/"))).toBe(true);
	}
});

fakes("a seat cancelled by its sibling's usage limit queues no session but its own", async () => {
	const s = spawned(setup());
	write(s.repo, "AGENTS.md", `HEAD-ROOT rule\n${REFERENCE_LINE}\n`);
	git(s.repo, "commit", "-qam", "use Quest");
	onGitHub(s.repo, []);
	// Astra hits its limit after opening thread-1, once Claude's review turn is running.
	stubEnv("FAKE_FAILS", "gpt-6.3-astra");
	stubEnv("FAKE_LIMITED", "reset");
	const started = join(s.bin, "..", "claude-turn");
	execFileSync("mkfifo", [started]);
	stubEnv("FAKE_HANG_CLAUDE", started);
	const queued: { harness: string; session: string }[] = [];
	await review({ root: s.repo }, { env: process.env, queue: (session) => queued.push(session) }).catch(() => {});
	expect(queued).toContainEqual(expect.objectContaining({ harness: "codex", session: "thread-1" }));
	expect(queued).not.toContainEqual(expect.objectContaining({ harness: "claude", session: "thread-1" }));
});

fakes("a seat a sibling's TPM limit cancels never waits out that limit itself", async () => {
	const s = spawned(setup());
	// Codex exhausts its TPM retries while Claude's review turn hangs, so the limit's own retry deadline cancels Claude.
	stubEnv("FAKE_FAILS", "codex");
	stubEnv("FAKE_LIMITED", "tpm");
	const started = join(s.bin, "..", "claude-turn");
	execFileSync("mkfifo", [started]);
	stubEnv("FAKE_HANG_CLAUDE", started);
	const result = await quest("--root", s.repo, "review");
	expect(result.code).toBe(3);
	expect(result.stderr).toContain("codex hit a rate limit");
	expect(s.calls().filter((c) => c.argv[0] === "exec")).toHaveLength(4);
	// Claude's cancelled turn is never relaunched.
	expect(s.calls().filter((c) => c.argv.includes("--session-id") && !c.argv.includes("--json-schema"))).toHaveLength(1);
});

fakes.each([
	["0", "review", "exit status 0"],
	["2", "review", "exit status 2"],
	["SIGTERM", "review", "terminated by signal SIGTERM"],
	["SIGKILL", "findings", "terminated by signal SIGKILL"],
])("a Claude turn that exits %s without a result reports its %s phase and how it ended", async (how, phase, ended) => {
	const s = spawned(setup());
	stubEnv("FAKE_NO_RESULT", how);
	if (phase === "findings") stubEnv("FAKE_NO_RESULT_TURN", "findings");
	const result = await quest("--root", s.repo, "review", "--harness", "claude");
	expect(result.code).toBe(1);
	expect(result.stderr).toContain(`claude printed no result in the ${phase} phase (${ended})`);
	// Not a pass, and nothing but the diagnosis: no model output or stderr.
	expect(result.stderr).not.toContain("Found an off-by-one");
	expect(result.stderr).not.toContain("socket hang up");
});

fakes("a level L seat that cannot run is an outage that stops the other seat", async () => {
	const s = spawned(setup());
	stubEnv("FAKE_FAILS", "gpt-6.3-astra");
	stubEnv("FAKE_LIMITED", "reset");
	const astra = await quest("--root", s.repo, "review", "--size", "L");
	expect(astra.stderr).toContain(
		`error: too few level L reviewers could run: gpt-6.3-astra xhigh (codex hit its usage limit; resets ${codexReset})`,
	);
	expect(astra.code).toBe(3);
	// Opus is at its limit as the second while Sol's turn hangs: Sol is stopped, and the run fails.
	stubEnv("FAKE_FAILS", "claude-opus-5-6");
	const pid = join(s.bin, "..", "sol.pid");
	const ready = join(s.bin, "..", "sol-ready");
	execFileSync("mkfifo", [ready]);
	stubEnv("FAKE_HANG", pid);
	stubEnv("FAKE_HANG_CODEX", ready);
	const opus = await quest("--root", s.repo, "review", "--size", "L", "--new");
	expect(opus.stderr).toContain("error: too few level L reviewers could run: claude-opus-5-6 high (");
	expect(opus.code).toBe(3);
	expect(() => process.kill(Number(readFileSync(pid, "utf8")), 0)).toThrow(/ESRCH/);

	// If Sol cannot publish its marker, the review must fail and stop the waiting Claude.
	stubEnv("FAKE_HANG", join(s.bin, "..", "missing", "sol.pid"));
	const failed = await quest("--root", s.repo, "review", "--size", "L", "--new");
	expect(failed.code, failed.stderr).toBe(1);
	expect(failed.stderr).toContain("codex failed");
});
