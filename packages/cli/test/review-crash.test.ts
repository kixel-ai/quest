// What a review leaves when a seat fails, another review runs beside it, or a signal stops it.

import { afterEach, expect } from "bun:test";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
	chmodSync,
	createReadStream,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	renameSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stubEnv, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { sessionFile } from "../src/review/state";
import { digest } from "../src/review/values";
import { alive } from "../src/sys/program";
import { acquire, unlock } from "../src/sys/state-io";
import { tempDir } from "./fixture";
import { CLIS } from "./review-clis";
import { fakes, git, quest, review, reviewed, type Setup, setup, spawned, write } from "./review-fakes";
import { onGitHub } from "./review-shared";

const PASS = JSON.stringify({ score: 10, rationale: "Ready.", findings: [] });
const bin = fileURLToPath(new URL("../src/bin.ts", import.meta.url));

afterEach(() => {
	unstubAllEnvs();
	unstubAllGlobals();
});

const store = (s: Setup) => join(s.repo, ".git", "quest", "review");
const unfinished = (s: Setup) => readdirSync(store(s)).filter((name) => name.endsWith(".seats.json"));

/** Have `harness`'s next review turn run the shell `script`, then answer as the fake would; returns the undo. */
function intercept(s: Setup, harness: "claude" | "codex", script: string, all = false): () => void {
	const path = join(s.bin, harness);
	const real = `${path}-real`;
	renameSync(path, real);
	const turn = all ? "*" : harness === "claude" ? "*--session-id*" : "exec*";
	write(s.bin, harness, `#!/bin/sh\ncase "$*" in ${turn}) ${script} ;; esac\nexec "${real}" "$@"\n`);
	execFileSync("chmod", ["755", path]);
	return () => renameSync(real, path);
}

/** Subscribe before reading so a checkpoint published on either side of startup wakes the failing seat. */
function afterCheckpoint(s: Setup) {
	return `"${process.execPath}" -e '
		const fs = require("node:fs");
		const [dir, head] = process.argv.slice(1);
		const check = () => {
			for (const name of fs.readdirSync(dir)) {
				if (name.endsWith(".seats.json") && fs.readFileSync(dir + "/" + name, "utf8").includes(head)) process.exit(0);
			}
		};
		fs.watch(dir, check);
		check();
	 ' "${store(s)}" "$(git -C "${s.repo}" rev-parse HEAD)" || exit 2`;
}

fakes.each(["claude", "codex"] as const)(
	"when %s fails after the other seat finished, only it runs again",
	async (fails) => {
		const s = spawned(setup());
		const writes = onGitHub(s.repo, [{ number: 11, body: "" }]);
		stubEnv("FAKE_REPLY", PASS);
		const other = fails === "claude" ? "codex" : "claude";
		const restore = intercept(
			s,
			fails,
			`${afterCheckpoint(s)}; echo "fatal: disk full" >&2; echo "at the end" >&2; exit 1`,
		);
		const failed = await quest("--root", s.repo, "review");
		expect(failed.code, failed.stderr).toBe(1);
		expect(failed.stderr).toContain("disk full");
		expect(failed.stdout).toBe("");
		expect(unfinished(s)).toHaveLength(1);
		expect(reviewed(s.calls(), other)).toHaveLength(1);

		restore();
		const calls = s.calls().length;
		const again = await quest("--root", s.repo, "review", "--json");
		expect(again.code, again.stderr).toBe(0);
		const { rounds } = JSON.parse(again.stdout);
		expect(rounds).toMatchObject([
			{ reviewer: "claude", round: 1, unchanged: false },
			{ reviewer: "codex", round: 1, unchanged: false },
		]);
		expect(reviewed(s.calls().slice(calls), other)).toEqual([]);
		expect(reviewed(s.calls().slice(calls), fails)).toHaveLength(1);
		expect(unfinished(s)).toEqual([]);
		// One run records both rounds.
		expect(writes.posts).toHaveLength(1);
		expect(writes.posts[0]!.runs[0]!.rounds).toHaveLength(2);
	},
);

fakes("Claude signals its sibling with a readiness byte before hanging", async () => {
	const dir = tempDir();
	const marker = join(dir, "ready");
	const unexpected = (): never => {
		throw new Error("unexpected exit");
	};
	await expect(
		CLIS.claude!({
			argv: ["--session-id", "x"],
			cwd: dir,
			stdin: "review",
			env: { FAKE_HANG_CLAUDE: marker, FAKE_LOG: dir },
			out: unexpected,
			err: unexpected,
			die: unexpected,
			exit: unexpected,
			hang: async () => {
				throw new Error("hung");
			},
		}),
	).rejects.toThrow("hung");
	expect(readFileSync(marker, "utf8")).toBe("1");
});

fakes("a seat stopped mid-turn by its sibling's failure keeps nothing, and both run again", async () => {
	const s = spawned(setup());
	onGitHub(s.repo, [{ number: 11, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	const fifo = join(s.bin, "..", "turn");
	execFileSync("mkfifo", [fifo]);
	// Claude signals its turn, then hangs, and Codex fails once it has.
	stubEnv("FAKE_HANG_CLAUDE", fifo);
	const restore = intercept(s, "codex", `[ "$(cat "${fifo}")" = 1 ] || exit 2; echo "fatal: disk full" >&2; exit 1`);
	const failed = await quest("--root", s.repo, "review");
	expect(failed.code, failed.stderr).toBe(1);
	expect(failed.stderr).toContain("disk full");
	expect(unfinished(s)).toEqual([]);
	restore();
	stubEnv("FAKE_HANG_CLAUDE", undefined);
	const calls = s.calls().length;
	const again = await quest("--root", s.repo, "review");
	expect(again.code, again.stderr).toBe(0);
	for (const harness of ["claude", "codex"] as const) expect(reviewed(s.calls().slice(calls), harness)).toHaveLength(1);
});

fakes("a checkpoint counts only for the head it read, and never under --new", async () => {
	const s = spawned(setup());
	onGitHub(s.repo, [{ number: 11, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	// Codex fails once Claude's checkpoint is for the current head: an earlier head's stays on disk until then.
	const fail = () => intercept(s, "codex", `${afterCheckpoint(s)}; exit 1`);
	const claude = async (...args: string[]) => {
		const calls = s.calls().length;
		const result = await quest("--root", s.repo, "review", ...args);
		return [result.code, reviewed(s.calls().slice(calls), "claude").length];
	};
	const restore = fail();
	expect(await claude()).toEqual([1, 1]);
	write(s.repo, "src/lib.ts", "export const x = 3;\n");
	git(s.repo, "commit", "-qam", "again");
	expect(await claude()).toEqual([1, 1]);
	expect(await claude()).toEqual([1, 0]);
	restore();
	expect(await claude("--new")).toEqual([0, 1]);
});

fakes.skipIf(process.getuid?.() === 0)(
	"a run that cannot remove its own tree still saves and records its round",
	async () => {
		const s = spawned(setup());
		const writes = onGitHub(s.repo, [{ number: 11, body: "" }]);
		stubEnv("FAKE_REPLY", PASS);
		const reviews = tempDir();
		stubEnv("QUEST_REVIEW_DIR", reviews);
		// Nothing can leave the directory once Codex's turn starts, after the last tree that a run makes there.
		const restore = intercept(s, "codex", `chmod 500 "${reviews}"`);
		try {
			const run = await quest("--root", s.repo, "review");
			expect(run.code, run.stderr).toBe(0);
			expect(run.stderr).toContain(`cannot remove ${join(reviews, "review-")}`);
			expect(writes.posts[0]!.runs[0]!.rounds).toHaveLength(2);
		} finally {
			chmodSync(reviews, 0o700);
		}
		restore();
		const calls = s.calls().length;
		const again = await quest("--root", s.repo, "review", "--json");
		expect(again.code, again.stderr).toBe(0);
		expect(JSON.parse(again.stdout).rounds).toMatchObject([{ unchanged: true }, { unchanged: true }]);
		for (const harness of ["claude", "codex"] as const) expect(reviewed(s.calls().slice(calls), harness)).toEqual([]);
	},
);

fakes("reviews of one PR take turns, the later repeating the round it waited for", async () => {
	const s = spawned(setup());
	const writes = onGitHub(s.repo, [{ number: 11, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	const fifo = join(s.bin, "..", "held");
	execFileSync("mkfifo", [fifo]);
	// The holder's turn ends only once the test has seen the other review wait.
	intercept(s, "claude", `cat "${fifo}" >/dev/null`);
	const runs = [1, 2].map(() => quest("--root", s.repo, "review", "--json"));
	let first: unknown;
	void Promise.race(runs).then((result) => {
		first = result;
	});
	// Opens once the holder's turn reads it.
	const release = await new Promise<ChildProcess>((resolve) => {
		const writer = spawn("sh", ["-c", `exec 3>"${fifo}"; echo open; read -r _`], { stdio: ["pipe", "pipe", "ignore"] });
		writer.stdout!.once("data", () => resolve(writer));
	});
	expect(reviewed(s.calls(), "claude")).toEqual([]);
	expect(first).toBeUndefined();
	release.stdin!.end("\n");
	const results = await Promise.all(runs);
	for (const { code, stderr } of results) expect(code, stderr).toBe(0);
	const unchanged = results.map(({ stdout }) =>
		JSON.parse(stdout).rounds.map((each: { unchanged: boolean }) => each.unchanged),
	);
	expect(unchanged.sort()).toEqual([
		[false, false],
		[true, true],
	]);
	for (const harness of ["claude", "codex"] as const) expect(reviewed(s.calls(), harness)).toHaveLength(1);
	expect(readdirSync(store(s)).filter((name) => name.includes(".lock"))).toEqual([]);
	expect(writes.statuses.every(({ state }) => state === "success")).toBe(true);
});

fakes("a review refuses changes made while it waited its turn, before any reviewer runs", async () => {
	const s = spawned(setup());
	onGitHub(s.repo, [{ number: 11, body: "" }]);
	mkdirSync(store(s), { recursive: true });
	const lock = `${sessionFile(join(s.repo, ".git"), "feature")}.lock`;
	const token = acquire(lock, "the review");
	let run!: Promise<unknown>;
	await new Promise<void>((resolve) => {
		const warn = (text: string) => void (text.startsWith("waiting: ") && resolve());
		run = review({ root: s.repo }, { env: process.env, queue: () => {}, warn });
		run.catch(() => {});
	});
	write(s.repo, "src/lib.ts", "edited\n");
	unlock(lock, token);
	await expect(run).rejects.toThrow("uncommitted changes");
	expect(s.calls()).toEqual([]);
});

/** Start an audit whose Codex hangs, resolving once its turn runs, with the CLI's process, its private tree, and Codex's PID. */
async function hanging(s: Setup) {
	// Any other review on this host may reap a dead snapshot in the shared directory. Outside HOME, which the sandbox hides.
	const reviews = tempDir();
	stubEnv("QUEST_REVIEW_DIR", reviews);
	const pid = join(s.bin, "..", "pid");
	const fifo = join(s.bin, "..", "ready");
	execFileSync("mkfifo", [fifo]);
	// This test launches Quest itself, so its fake CLI has no injected test transport.
	const restore = intercept(
		s,
		"codex",
		`pwd -P >"${pid}.cwd"; export FAKE_LOG="${process.env.FAKE_LOG}" FAKE_HANG="${pid}" FAKE_HANG_READY="${fifo}"`,
		true,
	);
	const { repo } = s;
	const cli = spawn(
		process.execPath,
		[
			...["--no-env-file", bin, "--root", repo, "review", "range", "--base", "main", "--head", "feature"],
			...["--seat", "codex/gpt-6.3-astra/low"],
		],
		{ stdio: ["ignore", "ignore", "pipe"] },
	);
	let stderr = "";
	cli.stderr!.on("data", (chunk) => {
		stderr += chunk;
	});
	const exited = new Promise<{ code: number | null; signal: string | null; stderr: string }>((resolve) =>
		cli.once("close", (code, signal) => resolve({ code, signal, stderr })),
	);
	const codex = await new Promise<number>((resolve) => {
		createReadStream(fifo, "utf8").once("data", (text) => resolve(Number(text)));
	});
	const dir = dirname(readFileSync(`${pid}.cwd`, "utf8").trim());
	expect(dirname(dir)).toBe(reviews);
	return { cli, codex, dir, exited: exited.finally(restore) };
}

const worktrees = (repo: string) =>
	git(repo, "worktree", "list", "--porcelain")
		.split("\n")
		.filter((line) => line.startsWith("worktree "))
		.slice(1)
		.map((line) => line.slice("worktree ".length));

fakes("SIGTERM stops the reviewer and removes its private tree before the command exits", async () => {
	const s = spawned(setup());
	const { cli, codex, dir, exited } = await hanging(s);
	expect(worktrees(s.repo)).toEqual([]);
	expect(existsSync(dir)).toBe(true);
	cli.kill("SIGTERM");
	const { code, stderr } = await exited;
	expect(code, stderr).toBe(143);
	expect(stderr).toContain("review stopped by SIGTERM");
	expect(alive(codex)).toBe(false);
	expect(worktrees(s.repo)).toEqual([]);
	expect(readdirSync(dirname(dir))).toEqual([]);
	expect(existsSync(store(s))).toBe(false);
});

fakes("a killed review's tree, refs, and lock are reaped by the next one, and a live one's are not", async () => {
	const s = spawned(setup());
	const { repo } = s;
	const { cli, codex, dir, exited } = await hanging(s);
	cli.kill("SIGKILL");
	await exited;
	process.kill(codex, "SIGKILL");
	expect(worktrees(repo)).toEqual([]);
	expect(existsSync(dir)).toBe(true);
	const namespace = process.platform === "linux" ? readlinkSync("/proc/self/ns/pid") : undefined;
	const host = (name = hostname(), ns = namespace) => digest(JSON.stringify([name, ns]));
	const keep = [
		`base/${cli.pid}`,
		`fetch/${cli.pid}-1/head`,
		`base/${host(`other-${hostname()}`)}/${cli.pid}-1`,
		`fetch/${host(hostname(), "other")}/${cli.pid}-1/base`,
		`base/${host()}/${process.pid}-1`,
	];
	const dead = [`base/${host()}/${cli.pid}-1`, `fetch/${host()}/${cli.pid}-1/head`];
	for (const ref of [...keep, ...dead]) git(repo, "update-ref", `refs/quest/${ref}`, "main");
	// A checkout of the user's own, locked for their own reason.
	const own = join(s.bin, "..", "own");
	git(repo, "worktree", "add", "-q", "--detach", "--lock", "--reason", "quest review later", own, "main");

	stubEnv("FAKE_REPLY", PASS);
	const audit = ["review", "range", "--base", "main", "--head", "feature", "--seat", "codex/gpt-6.3-astra/low"];
	const next = await quest("--root", repo, ...audit);
	expect(next.code, next.stderr).toBe(0);
	expect(readdirSync(dirname(dir))).toEqual([]);
	expect(worktrees(repo)).toEqual([own]);
	expect(git(repo, "for-each-ref", "--format=%(refname)", "refs/quest").split("\n")).toEqual(
		keep.sort().map((ref) => `refs/quest/${ref}`),
	);
	expect(existsSync(store(s))).toBe(false);
});

fakes("a 403 without a content policy passes its model over, naming the refusal without its credentials", async () => {
	const s = setup();
	onGitHub(s.repo, [{ number: 11, body: "" }]);
	stubEnv("FAKE_CODEX_REPLY", JSON.stringify({ ...JSON.parse(PASS), reviewed: true }));
	stubEnv(
		"FAKE_REVIEW_RESULT",
		JSON.stringify({
			is_error: true,
			api_error_status: 403,
			result:
				"API Error: 403 <html><style>p{}</style><p>Blocked by proxy</p> token=supersecretvalue Bearer abcdefghijklmnop</html>",
		}),
	);
	const lone = await quest("--root", s.repo, "review", "--size", "S", "--harness", "claude");
	expect(lone.code).toBe(3);
	expect(lone.stderr).toContain("Blocked by proxy token=[redacted] [redacted]");
	const fallback = await quest("--root", s.repo, "review", "--size", "S", "--json");
	expect(fallback.code, fallback.stderr).toBe(0);
	const { rounds, skipped } = JSON.parse(fallback.stdout);
	expect(rounds).toMatchObject([{ reviewer: "codex" }]);
	expect(skipped).toMatchObject([{ harness: "claude", reason: expect.stringMatching(/^forbidden \(403\)/) }]);
	expect(fallback.stdout).not.toMatch(/supersecretvalue|abcdefghijklmnop/);

	// A content policy judged the change, so no other model reads it.
	stubEnv("FAKE_REVIEW_RESULT", JSON.stringify({ api_error_status: 403, result: "Blocked by our content policy" }));
	const refused = await quest("--root", s.repo, "review", "--size", "S", "--new");
	expect(refused.code).toBe(3);
	expect(refused.stderr).toContain("claude failed: provider refused the request (403)");
});

fakes("a turn that ends with no result quotes both ends of stderr, without credentials", async () => {
	const s = spawned(setup());
	stubEnv("ANTHROPIC_AUTH_TOKEN", "gateway-credential");
	stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:4000");
	intercept(
		s,
		"claude",
		`echo "first cause gateway-credential" >&2; i=0; while [ $i -lt 40 ]; do echo "noise $i" >&2; i=$((i+1)); done; echo "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI" >&2; echo "last words" >&2; exit 2`,
	);
	const result = await quest("--root", s.repo, "review", "--harness", "claude");
	expect(result.code).toBe(1);
	expect(result.stderr).toContain(
		"claude printed no result in the review phase (exit status 2): first cause [redacted]",
	);
	expect(result.stderr).toContain("last words");
	expect(result.stderr).toContain("… 33 lines …");
	expect(result.stderr).not.toContain("wJalrXUtnFEMI");
	expect(result.stderr).not.toContain("noise 20");
	expect(result.stderr).not.toContain("gateway-credential");
});
