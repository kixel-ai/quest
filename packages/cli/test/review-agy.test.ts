// What `quest review` asks of Antigravity, its backup reviewer, and of every reviewer's status check: a turn that reads
// only its own export, and an outage named once the CLI cannot be confined or never answers.

import { afterEach, expect, test, vi } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	createReadStream,
	mkdirSync,
	readFileSync,
	realpathSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { stubEnv, unstubAllEnvs } from "@kixel-ai/quest-test-support/stubs";
import { ReviewerUnavailableError, STATUS_TIMEOUT_MS } from "../src/review/errors";
import { agyEnvironment } from "../src/review/harnesses/agy";
import { ABORT_GRACE_MS } from "../src/review/process";
import { review } from "../src/review/review";
import { beside } from "../src/review/sandbox";
import { agyToken } from "../src/review/seatbelt";
import type { Started } from "../src/review/types";
import { untrackedSession } from "../src/telemetry/untracked";
import { tempDir } from "./fixture";
import { agyFakes, caseInsensitive, fakes, type Setup, setup } from "./review-fakes";

afterEach(() => {
	unstubAllEnvs();
});

/** Review `s` with Antigravity alone, recording what was queued. */
async function reviewed(s: Setup, options: { harness?: "claude"; signal?: AbortSignal } = {}) {
	const queued: Started[] = [];
	const outcome = await review(
		{ root: s.repo, harness: "agy", fresh: true, ...options },
		{ env: process.env, queue: (session) => queued.push(session) },
	).catch((error: unknown) => error as Error);
	return { outcome, queued };
}

/** The turns agy ran, status checks aside. */
const turns = (s: Setup) => s.calls().filter((call) => call.argv.includes("--agent"));

agyFakes("agy reviews read-only from a private export, and its tokens are kept and queued", async () => {
	const s = setup();
	stubEnv("ANTIGRAVITY_CONVERSATION_ID", "outer");
	const { outcome, queued } = await reviewed(s);
	expect(outcome).toMatchObject({ rounds: [{ reviewer: "agy" }] });
	expect(turns(s)).toHaveLength(1);
	const [turn] = turns(s);
	expect(turn!.argv).toEqual(
		expect.arrayContaining(["--agent", "quest-reviewer", "--dangerously-skip-permissions", "--disable-slash-commands"]),
	);
	// The coordinating session's Antigravity variables never reach it.
	expect(turn!.env.ANTIGRAVITY_CONVERSATION_ID).toBeUndefined();
	expect(turn!.cwd.startsWith(s.repo)).toBe(false);
	const files = turn!.workspace!;
	expect(files["head/src/lib.ts"]).toBe("export const x = 2;\n");
	expect(files["diff-1.diff"]).toContain("+export const x = 2;");
	// The reply's schema lies in the turn's directory, the only one Seatbelt lets agy read on macOS.
	const schema = turn!.argv[turn!.argv.indexOf("--json-schema") + 1]!;
	expect(schema).toBe(join(dirname(turn!.cwd), "schema.json"));
	expect(JSON.parse(files["schema.json"]!).required).toContain("findings");
	const rules = JSON.parse(files["settings.json"]!).permissions.deny as string[];
	expect(rules).toEqual(expect.arrayContaining(["command(*)", "write_file(*)", "read_url(*)", "mcp(*)"]));
	// The base's instructions, not the head's, and REVIEW.md reach the reviewer.
	expect(files[".agents/agents/quest-reviewer.md"] ?? files["workspace/.agents/agents/quest-reviewer.md"]).toContain(
		"BASE-ROOT rule",
	);
	expect(turn!.stdin).toContain("BASE-REVIEW rule");
	expect(queued).toMatchObject([
		{
			harness: "agy",
			session: "conversation-1",
			branch: "feature",
			untracked: { model: "gemini-4-neon", input: 1000, cached: 400, output: 90 },
		},
	]);
});

// agy 1.6.1 resolves a rule's path, so a rule naming Fedora's `/run/host`, a link to `/`, denied every read.
test.skipIf(process.platform === "win32")(
	"agy's read rules leave out a link back to the turn's directory or its parents, and keep every other",
	() => {
		const base = realpathSync(tempDir());
		const root = join(base, "agent", "review");
		mkdirSync(join(root, "head"), { recursive: true });
		mkdirSync(join(base, "store"));
		// Resolved without opening it, since an open can block forever, as macOS's `/home` does under a LaunchAgent.
		writeFileSync(join(root, "sealed"), "", { mode: 0 });
		const links = {
			parent: "..",
			filesystem: "/",
			self: "agent/review",
			inside: "agent/review/head",
			sealed: "agent/review/sealed",
			chain: "parent",
			elsewhere: "store",
			dangling: "missing",
			loop: "loop",
		};
		for (const [name, target] of Object.entries(links)) symlinkSync(target, join(base, name));
		const rules = beside(root).filter((path) => dirname(path) === base);
		expect(rules).toEqual(["dangling", "elsewhere", "loop", "store"].map((name) => join(base, name)));
		// A path that may appear later is judged alike.
		const later = [join(base, "parent"), join(base, "login")];
		expect(beside(root, later)).toContain(join(base, "login"));
		expect(beside(root, later)).not.toContain(join(base, "parent"));
	},
);

agyFakes("agy offline, too old, or on a host that cannot confine it, is an outage without a turn", async () => {
	const s = setup();
	stubEnv("FAKE_OFFLINE", "1");
	expect((await reviewed(s)).outcome).toBeInstanceOf(ReviewerUnavailableError);
	stubEnv("FAKE_OFFLINE", undefined);
	// An agy older than 1.5.18 reads a `file://` URI past its read rules.
	stubEnv("FAKE_AGY_VERSION", "1.5.17");
	expect((await reviewed(s)).outcome).toBeInstanceOf(ReviewerUnavailableError);
	stubEnv("FAKE_AGY_VERSION", undefined);
	// A workspace inside a repository would load that repository's agent configuration.
	const inside = join(s.repo, ".tmp", "run");
	mkdirSync(inside, { recursive: true, mode: 0o700 });
	stubEnv("XDG_RUNTIME_DIR", inside);
	expect((await reviewed(s)).outcome).toBeInstanceOf(ReviewerUnavailableError);
	expect(turns(s)).toHaveLength(0);
});

test.if(!["win32", "darwin"].includes(process.platform) && caseInsensitive)(
	"agy is refused where it cannot be confined, as on a case-insensitive volume",
	async () => {
		const s = setup();
		expect((await reviewed(s)).outcome).toMatchObject({ harness: "agy", reason: "not supported" });
	},
);

test.if(process.platform === "darwin")(
	"on macOS agy runs under Seatbelt, which refuses a login kept in a file and starts no other program",
	async () => {
		const s = setup();
		// Seatbelt confines the status check too, which starts the fake script's interpreter, so the check fails
		// rather than the volume's case refusing agy.
		expect((await reviewed(s)).outcome).toMatchObject({ harness: "agy", reason: "unavailable" });
		expect(s.calls().filter((call) => call.argv[0] === "models")).toHaveLength(0);
		// agy must read a login kept in a file, which its file tool could then read under another spelling.
		const token = agyToken(process.env.HOME!);
		mkdirSync(dirname(token), { recursive: true });
		writeFileSync(token, "token\n");
		expect((await reviewed(s)).outcome).toMatchObject({ harness: "agy", reason: "not supported" });
		expect(turns(s)).toHaveLength(0);
	},
);

agyFakes("an agy turn cut off mid-stream fails and keeps what it spent", async () => {
	const s = setup();
	stubEnv("FAKE_CUT", "1");
	const { outcome, queued } = await reviewed(s);
	expect(outcome).toBeInstanceOf(Error);
	expect(queued[0]).toMatchObject({
		harness: "agy",
		session: "conversation-1",
		untracked: { input: 300, cached: 0, output: 20 },
	});
});

agyFakes.each([
	["0", "exit status 0"],
	["3", "exit status 3"],
	["SIGKILL", "terminated by signal SIGKILL"],
])("an agy turn that exits %s without a result reports how it ended", async (how, ended) => {
	const s = setup();
	stubEnv("FAKE_NO_RESULT", how);
	const { outcome } = await reviewed(s);
	expect((outcome as Error).message).toMatch(new RegExp(`agy printed no result.*\\(${ended}\\)`));
});

test("agyEnvironment strips SSH markers on Linux only when keyring is unlocked and no token file exists", () => {
	const home = tempDir();
	const sshEnv: NodeJS.ProcessEnv = {
		HOME: home,
		DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
		SSH_CONNECTION: "100.64.0.1 12345 100.64.0.2 22",
		SSH_CLIENT: "100.64.0.1 12345 22",
		SSH_TTY: "/dev/pts/0",
		SSH_AUTH_SOCK: "/tmp/agent.sock",
	};

	const stripped = agyEnvironment(sshEnv, "linux", () => true);
	expect(stripped.SSH_CONNECTION).toBeUndefined();
	expect(stripped.SSH_CLIENT).toBeUndefined();
	expect(stripped.SSH_TTY).toBeUndefined();
	expect(stripped.SSH_AUTH_SOCK).toBe("/tmp/agent.sock");
	expect(stripped.DBUS_SESSION_BUS_ADDRESS).toBe(sshEnv.DBUS_SESSION_BUS_ADDRESS);

	// Locked or absent keyring keeps SSH markers untouched (prevents headless hangs/prompts).
	expect(agyEnvironment(sshEnv, "linux", () => false)).toBe(sshEnv);

	// Non-SSH sessions skip probing the keyring altogether.
	const probe = vi.fn(() => true);
	const localEnv = { HOME: home, DBUS_SESSION_BUS_ADDRESS: sshEnv.DBUS_SESSION_BUS_ADDRESS };
	expect(agyEnvironment(localEnv, "linux", probe)).toBe(localEnv);
	expect(probe).not.toHaveBeenCalled();

	// Non-Linux platforms keep SSH markers untouched.
	expect(agyEnvironment(sshEnv, "darwin", () => true)).toBe(sshEnv);
	expect(agyEnvironment(sshEnv, "win32", () => true)).toBe(sshEnv);

	// Linux without a D-Bus session keeps SSH markers untouched.
	const noDbus = { ...sshEnv, DBUS_SESSION_BUS_ADDRESS: "" };
	expect(agyEnvironment(noDbus, "linux", () => true)).toBe(noDbus);

	// Linux with a file-based token keeps SSH markers without probing the keyring.
	const token = agyToken(home);
	mkdirSync(dirname(token), { recursive: true });
	writeFileSync(token, "token\n");
	expect(agyEnvironment(sshEnv, "linux", probe)).toBe(sshEnv);
	expect(probe).not.toHaveBeenCalled();
});

agyFakes(
	"on Linux over SSH with an unlocked keyring and no token file, agy receives no SSH_* session markers",
	async () => {
		const s = setup();
		const busctl = join(s.bin, "busctl");
		writeFileSync(busctl, "#!/bin/sh\necho 'b false'\n");
		chmodSync(busctl, 0o755);
		stubEnv("DBUS_SESSION_BUS_ADDRESS", "unix:path=/run/user/1000/bus");
		stubEnv("SSH_CONNECTION", "100.64.0.1 12345 100.64.0.2 22");
		stubEnv("SSH_CLIENT", "100.64.0.1 12345 22");
		stubEnv("SSH_TTY", "/dev/pts/0");
		await reviewed(s);
		expect(turns(s).length).toBeGreaterThan(0);
		for (const { env } of turns(s))
			for (const marker of ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"]) expect(env[marker]).toBeUndefined();
	},
);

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
		running = reviewed(s, { harness: "claude" });
		await started;
		vi.advanceTimersByTime(STATUS_TIMEOUT_MS);
	} finally {
		vi.useRealTimers();
	}
	const { outcome } = await running;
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
		const running = reviewed(s, { harness: "claude", signal: interrupted.signal });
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
			expect(((await running).outcome as Error).message).toBe("interrupted");
		} finally {
			process.kill(escaped, "SIGKILL");
		}
	},
);

test("an untracked session is sent at token-max's captured price, or unpriced and incomplete without one", () => {
	const at = { harness: "agy", session: "conv", cwd: "/w", start: 1 };
	const reported = { model: "gemini-4-neon", effort: "high", input: 1000, cached: 400, output: 90, end: 9 };
	expect(untrackedSession({ ...at, untracked: reported })).toMatchObject({
		start: 1,
		end: 9,
		models: [{ model: "gemini-4-neon", input: 600, cacheRead: 400, output: 90, cost: 0, complete: false }],
		cost: 0,
		complete: false,
	});
	// A CLI that counts cached tokens apart from its input never makes a negative count.
	expect(untrackedSession({ ...at, untracked: { ...reported, input: 5, cached: 9 } }).models[0]!.input).toBe(0);
	const captured = {
		start: 3,
		end: 7,
		models: [
			{
				model: "gemini-4-neon",
				effort: "high",
				input: 1200,
				cacheWrite: 0,
				cacheRead: 500,
				output: 95,
				cost: 2,
				complete: true,
			},
		],
		cost: 2,
		complete: true,
		catalogRevision: "rev",
	};
	expect(untrackedSession({ ...at, untracked: { ...reported, captured } })).toMatchObject(captured);
});
