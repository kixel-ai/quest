import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { delimiter, join } from "node:path";
import { beforeEach, expect, test, vi } from "bun:test";

import { admission, admit as realAdmit } from "../packages/cli/src/admission";
import {
	agentHeld,
	boundedLines,
	runAgent,
	runTurn,
	runner,
	savedAgySessions,
	spawnDirectory,
	strippedEnvironment,
} from "../packages/cli/src/agent";
import { readRouting } from "../packages/cli/src/routing";
import { batchArgument, programCommand, programEnvironment, signalProcess, which } from "../packages/cli/src/program";
import { type Output, main } from "../packages/cli/src/main";
import { onTestEnd, tempDir } from "./fixture";
import { type Scopes, systemdScopes } from "../packages/cli/src/supervise";
import { TrackedScopes } from "../packages/cli/src/tracked";
import { Worktrees } from "../packages/cli/src/worktree";
import { mocked, stubEnv, unstubAllEnvs, waitFor } from "./stubs";

// The process-ownership backend the registry uses on this host, whose methods the managed tests replace.
const hostScopes: Scopes = process.platform === "darwin" ? TrackedScopes.prototype : systemdScopes;

// Launches here are admitted at once, whatever the host running the tests carries, and run their turn in this
// process, so the backends a test replaces apply to it; one test runs the real detached process.
const turns: Promise<unknown>[] = [];
let running = 0;
/** Run a turn in this process, as its detached runner would, for the test's end to wait on. */
function runInProcess(...args: Parameters<typeof runTurn>): void {
	running++;
	turns.push(
		runTurn(...args)
			.catch(() => {})
			.finally(() => running--),
	);
}
beforeEach(() => {
	vi.spyOn(admission, "admit").mockResolvedValue(true);
	// The suite itself runs inside a quest gate.
	vi.spyOn(runner, "enclosed").mockReturnValue(false);
	vi.spyOn(runner, "detach").mockImplementation((run, deps) => {
		runInProcess(run, deps);
		return process.pid;
	});
	// Before test/teardown.ts removes the test's directories, which an agent still running there holds open on Windows,
	// leaking this test's turns into the next.
	onTestEnd(async () => {
		try {
			// A test that failed mid-turn leaves its agent running: signal it as `stop` signals an in-process runner,
			// which ends the agent's whole process tree, rather than wait on an agent that never exits.
			if (running > 0) process.emit("SIGTERM");
			await Promise.all(turns.splice(0));
		} finally {
			unstubAllEnvs();
			vi.restoreAllMocks();
		}
	});
});

const windows = process.platform === "win32";
/**
 * Codex runs only under Linux supervision, and Windows lacks POSIX modes and
 * unprivileged symlinks, so tests of those run on POSIX alone.
 */
const posix = test.skipIf(windows);

/** The variables a fake agent CLI logs, so a test can compare the environment it was launched with. */
const LOGGED = /^(CLAUDE|ANTHROPIC|QUEST|OP_|CODEX|ANTIGRAVITY_|AGY_)/;

/**
 * Fake agent CLIs. Each logs its argv, stdin, and the variables it was given,
 * then behaves as FAKE_MODE says.
 */
const FAKES: Record<string, string> = {
	claude: `
const fs = require("node:fs");
const argv = process.argv.slice(2);
const stdin = fs.readFileSync(0, "utf8");
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => ${LOGGED}.test(k)));
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ argv, stdin, env, cwd: process.cwd() }) + "\\n");
const at = (flag) => argv[argv.indexOf(flag) + 1];
const session = argv.includes("--resume") ? at("--resume") : at("--session-id");
const result = (fields) => console.log(JSON.stringify({ type: "result", session_id: session, ...fields }));
if (process.env.FAKE_MODE === "limited") {
	result({ is_error: true, result: "You've hit your weekly limit · resets 3pm (UTC)" });
	process.exit(1);
}
if (process.env.FAKE_MODE === "free-limited") {
	result({ is_error: true, result: "Free usage exceeded" });
	process.exit(1);
}
if (process.env.FAKE_MODE === "logged-out") {
	result({ is_error: true, result: "Not logged in · Please run /login" });
	process.exit(1);
}
if (process.env.FAKE_MODE === "limit-reply") {
	result({ is_error: false, result: "fixed the usage limit check" });
} else if (process.env.FAKE_MODE === "noisy") {
	process.stdout.write("not json\\n");
	process.stderr.write("warning\\n");
	process.exitCode = 1;
} else if (process.env.FAKE_MODE === "sleep") {
	process.on("SIGTERM", () => {
		fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ terminated: true }) + "\\n");
		process.exit(143);
	});
	setInterval(() => {}, 1000);
	// Logged and able to take SIGTERM: tell the test waiting on it (see \`sleeping\`).
	const ready = require("node:net").connect(Number(process.env.FAKE_READY), "127.0.0.1", () => ready.end());
} else {
	result({ is_error: false, result: "done", total_cost_usd: 0.25 });
}
`,
	codex: `
const fs = require("node:fs");
const argv = process.argv.slice(2);
const stdin = fs.readFileSync(0, "utf8");
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => ${LOGGED}.test(k)));
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ argv, stdin, env, cwd: process.cwd() }) + "\\n");
const event = (value) => console.log(JSON.stringify(value));
const resume = argv[1] === "resume";
if (process.env.FAKE_MODE === "late-thread") {
	// Logged: tell the test, then announce the thread only once it answers, and keep running (see \`sleeping\`).
	setInterval(() => {}, 1000);
	const ready = require("node:net").connect(Number(process.env.FAKE_READY), "127.0.0.1");
	ready.once("data", () => {
		event({ type: "thread.started", thread_id: "thread-late" });
		ready.end();
	});
	return;
}
event({ type: "thread.started", thread_id: resume ? argv[argv.length - 2] : "thread-1" });
event({ type: "turn.started" });
if (process.env.FAKE_MODE === "crash") process.kill(process.pid, "SIGKILL");
if (process.env.FAKE_MODE === "decision") {
	event({ type: "item.completed", item: { type: "agent_message", text: "Which option?" } });
	return;
}
if (process.env.FAKE_MODE === "limited") {
	event({ type: "error", message: "You've hit your usage limit. Try again at 3:15 PM." });
	event({ type: "turn.failed", error: { message: "You've hit your usage limit. Try again at 3:15 PM." } });
	process.exit(1);
}
if (process.env.FAKE_MODE === "logged-out") {
	const message = "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header";
	event({ type: "error", message: "Reconnecting... 1/5 (" + message + ")" });
	event({ type: "turn.failed", error: { message } });
	process.exit(1);
}
if (process.env.FAKE_MODE === "retried-429-stderr") {
	process.stderr.write("exceeded retry limit, last status: 429 Too Many Requests\\n");
	process.exit(1);
}
// A credential error left from an earlier attempt, beside an explicit cooldown or a bare retried 429.
if (process.env.FAKE_MODE === "cooldown-then-401") {
	const cooldown = '{"error":{"code":"model_cooldown","message":"All credentials for model m are cooling down"}}';
	event({ type: "error", message: "Reconnecting... 1/5 (unexpected status 429 Too Many Requests: " + cooldown + ")" });
	event({ type: "turn.failed", error: { message: "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header" } });
	process.exit(1);
}
if (process.env.FAKE_MODE === "cooldown-401" || process.env.FAKE_MODE === "retried-429-401") {
	process.stderr.write("unexpected status 401 Unauthorized: Missing bearer or basic authentication in header\\n");
	const message = process.env.FAKE_MODE === "cooldown-401"
		? 'unexpected status 429 Too Many Requests: {"error":{"code":"model_cooldown","message":"All credentials for model m are cooling down","reset_time":"65h14m10s"}}'
		: "exceeded retry limit, last status: 429 Too Many Requests";
	event({ type: "turn.failed", error: { message } });
	process.exit(1);
}
if (process.env.FAKE_MODE === "retried-429") {
	// A gateway or custom provider's pool sets Retry-After to its reset, which Codex sleeps through. The handler is
	// set before the event, which the parent answers with SIGTERM.
	process.on("SIGTERM", () => {
		fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ terminated: true }) + "\\n");
		process.exit(143);
	});
	fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ retried: true }) + "\\n");
	event({ type: "error", message: "Reconnecting... 1/5 (exceeded retry limit, last status: 429 Too Many Requests)" });
	setInterval(() => {}, 1000);
	// Retried and able to take SIGTERM: tell a test waiting on it (see \`sleeping\`).
	if (process.env.FAKE_READY) {
		const ready = require("node:net").connect(Number(process.env.FAKE_READY), "127.0.0.1", () => ready.end());
	}
	return;
}
if (process.env.FAKE_MODE === "reconnect") event({ type: "error", message: "Reconnecting... 1/5" });
event({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "first" } });
event({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: "final reply" } });
event({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
`,
	agy: `
const fs = require("node:fs");
const argv = process.argv.slice(2);
const raw = fs.readFileSync(0, "utf8");
const stdin = raw ? JSON.parse(raw).message.content : "";
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => ${LOGGED}.test(k)));
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ argv, stdin, env, cwd: process.cwd() }) + "\\n");
const at = (flag) => argv[argv.indexOf(flag) + 1];
const conversation = argv.includes("--resume") ? at("--resume") : "conv-1";
const event = (value) => console.log(JSON.stringify(value));
event({ event: "init", conversation_id: conversation });
if (process.env.FAKE_MODE === "limited") {
	event({ event: "result", result: { conversation_id: conversation, status: "ERROR", response: "", error: "Error 429, Message: Quota exhausted., Status: RESOURCE_EXHAUSTED" } });
	process.exit(1);
}
if (process.env.FAKE_MODE === "logged-out") {
	event({ event: "result", result: { conversation_id: conversation, status: "ERROR", response: "", error: "Please sign in to Antigravity" } });
	process.exit(1);
}
if (process.env.FAKE_MODE === "denied") {
	event({ event: "result", result: { conversation_id: conversation, status: "SUCCESS", response: "blocked", denied_actions: [{ action: "command" }] } });
	process.exit(0);
}
event({ event: "step_update", step_update: { step_index: 0, usage: { input_tokens: 600, cache_read_tokens: 400, output_tokens: 90 } } });
event({ event: "result", result: { conversation_id: conversation, status: "SUCCESS", response: "agy done" } });
`,
};

/**
 * A script on PATH: a shebang script on POSIX, and on Windows a `.cmd` shim
 * running it, as npm installs the agent CLIs there.
 */
function fake(dir: string, name: string, body: string): void {
	if (windows) {
		writeFileSync(join(dir, `${name}.js`), body);
		writeFileSync(join(dir, `${name}.cmd`), `@"${process.execPath}" "%~dp0${name}.js" %*\r\n`);
		return;
	}
	const path = join(dir, name);
	writeFileSync(path, `#!${process.execPath}\n${body}`);
	chmodSync(path, 0o755);
}

interface Setup {
	worktree: string;
	runtime: string;
	log: string;
	/** Every logged invocation of a fake agent CLI. */
	calls(): Record<string, unknown>[];
}

function setup(): Setup {
	const dir = tempDir();
	const bin = join(dir, "bin");
	mkdirSync(bin);
	for (const [name, body] of Object.entries(FAKES)) fake(bin, name, body);
	const worktree = join(dir, "repo");
	mkdirSync(worktree);
	execFileSync("git", ["-C", worktree, "init", "-q"]);
	const runtime = join(dir, "runtime");
	mkdirSync(runtime, { mode: 0o700 });
	const log = join(dir, "agent.log");
	// Only what the test sets: the caller may itself run in an agent session.
	for (const name of Object.keys(process.env)) if (LOGGED.test(name)) stubEnv(name, undefined);
	stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
	stubEnv("XDG_RUNTIME_DIR", runtime);
	stubEnv("FAKE_LOG", log);
	// The coordinating session's own harness state and credentials.
	stubEnv("CLAUDECODE", "1");
	stubEnv("CLAUDE_CODE_ENTRYPOINT", "cli");
	stubEnv("ANTHROPIC_API_KEY", "sk-session");
	stubEnv("OP_SERVICE_ACCOUNT_TOKEN", "ops-token");
	stubEnv("CODEX_THREAD_ID", "parent");
	stubEnv("CODEX_HOME", join(dir, "codex"));
	return {
		worktree,
		runtime,
		log,
		calls: () =>
			existsSync(log)
				? readFileSync(log, "utf8")
						.trim()
						.split("\n")
						.map((line) => JSON.parse(line) as Record<string, unknown>)
				: [],
	};
}

/** Real registry and release/restore lifecycle; only the process-ownership backend and CLI are fake. */
async function managed() {
	const s = setup();
	const home = join(s.runtime, "worktrees");
	stubEnv("QUEST_WORKTREE_HOME", home);
	vi.spyOn(hostScopes, "check").mockImplementation(() => {});
	vi.spyOn(hostScopes, "run").mockImplementation(
		(_unit, cwd, command, options) =>
			new Promise((resolve, reject) => {
				// A Windows `.cmd` shim runs through cmd.exe, which Node refuses to start directly.
				const run = programCommand(command[0], command.slice(1), options?.env ?? process.env);
				const child = spawn(run.file, run.args, {
					cwd,
					env: options?.env,
					stdio: ["pipe", "pipe", "pipe"],
					windowsVerbatimArguments: run.windowsVerbatimArguments,
				});
				options!.spawned!(child);
				child.once("error", reject);
				child.once("close", (code) => resolve(code ?? 1));
			}),
	);
	writeFileSync(join(s.worktree, ".gitignore"), "cache/\n.worktrees/\n");
	writeFileSync(join(s.worktree, "source"), "original");
	execFileSync("git", ["-C", s.worktree, "add", "."]);
	execFileSync("git", [
		"-C",
		s.worktree,
		"-c",
		"user.name=Fixture",
		"-c",
		"user.email=fixture@localhost",
		"commit",
		"-qm",
		"initial",
	]);
	const worktrees = new Worktrees(home);
	const record = await worktrees.create(s.worktree, "agent", 10_000_000, "HEAD", ["cache"]);
	s.worktree = record.path;
	return { ...s, worktrees, record };
}

/**
 * Set FAKE_MODE to a mode whose fake agent CLI runs until stopped, returning a promise that resolves once it has
 * logged its call (and in `retried-429`, its retry) and handles SIGTERM, by which point its launch has claimed its
 * record. The fake connects back to say so, since a wall-clock poll on a child's startup fails on a loaded host;
 * `late-thread` announces its thread only once the test writes to the resolved socket.
 */
async function sleeping(mode: "sleep" | "retried-429" | "late-thread" = "sleep"): Promise<{ ready: Promise<Socket> }> {
	const server = createServer();
	onTestEnd(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const ready = new Promise<Socket>((resolve) => server.once("connection", resolve));
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	stubEnv("FAKE_MODE", mode);
	stubEnv("FAKE_READY", String((server.address() as AddressInfo).port));
	return { ready };
}

async function quest(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
	let stdout = "";
	let stderr = "";
	const out: Output = {
		stdout: (text) => {
			stdout += text;
		},
		stderr: (text) => {
			stderr += text;
		},
	};
	const code = await main(args, out);
	return { code, stdout, stderr };
}

/**
 * Start or resume a turn as `quest(...args)` does, then wait for it, returning the wait's result; a launch that
 * ends before its session is known returns its own.
 */
async function turn(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
	const started = await quest(...args);
	if (started.code !== 0) return started;
	const worktree = args.at(args.includes("resume") ? -3 : -2)!;
	expect(started.stdout).toMatch(/^queued; `quest agent wait .+` reports its session and outcome\n$/);
	return quest("agent", "wait", worktree);
}

const launch = (harness: string) => [
	"--harness",
	harness,
	"--model",
	"opus",
	"--effort",
	"high",
	"--permission-mode",
	"auto",
];

test("the agent environment holds no session credentials or harness state", () => {
	const env = strippedEnvironment({
		PATH: "/bin",
		HOME: "/home/me",
		CLAUDECODE: "1",
		CLAUDE_CODE_SSE_PORT: "1",
		ANTHROPIC_API_KEY: "sk-session",
		ANTHROPIC_BASE_URL: "https://proxy",
		QUEST_GATE_ADMITTED: "1",
		QUEST_GATE_PRIORITY: "1",
		QUEST_GATE_STAGE: "finish",
		MBX_SCHEDULER_PRIORITY: "normal",
		OP_SERVICE_ACCOUNT_TOKEN: "t",
		OP_SESSION_me: "s",
		OPENAI_API_KEY: "o",
		CODEX_API_KEY: "c",
		CODEX_SANDBOX: "seatbelt",
		CODEX_HOME: "/home/me/.codex",
		CLAUDE_CONFIG_DIR: "/home/me/.claude-work",
		ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:1",
		ANTIGRAVITY_CSRF_TOKEN: "t",
		AGY_LLM_GATEWAY_URL: "https://gateway",
	});
	expect(env).toEqual({
		PATH: "/bin",
		HOME: "/home/me",
		CODEX_HOME: "/home/me/.codex",
		CLAUDE_CONFIG_DIR: "/home/me/.claude-work",
	});
});

test("outside a priority gate, the agent keeps its mbx priority", () => {
	expect(strippedEnvironment({ PATH: "/bin", MBX_SCHEDULER_PRIORITY: "low" })).toEqual({
		PATH: "/bin",
		MBX_SCHEDULER_PRIORITY: "low",
	});
});

test("on Windows, the agent environment drops credentials whatever their case", () => {
	const env = strippedEnvironment(
		{
			Path: "C:\\bin",
			op_service_account_token: "t",
			Anthropic_Auth_Token: "a",
			Claude_Config_Dir: "C:\\claude",
			Codex_Home: "C:\\codex",
		},
		"win32",
	);
	expect(env).toEqual({ Path: "C:\\bin", Claude_Config_Dir: "C:\\claude", Codex_Home: "C:\\codex" });
	// POSIX names are case-sensitive, so only the exact names are credentials there.
	expect(strippedEnvironment({ op_token: "t" }, "linux")).toEqual({ op_token: "t" });
});

test("start refuses max effort before launching anything", async () => {
	const args = launch("claude").map((arg) => (arg === "high" ? "max" : arg));
	const result = await turn("agent", "start", ...args, ".", "go");
	expect(result.code).toBe(2);
	expect(result.stderr).toContain("max is never run");
});

test("start runs claude with every launch setting on its own login", async () => {
	const s = setup();
	const result = await turn("agent", "start", ...launch("claude"), s.worktree, "/quest-start quest/m0/a.md");
	expect(result.code).toBe(0);
	const [call] = s.calls();
	const argv = call.argv as string[];
	const session = argv[argv.indexOf("--session-id") + 1];
	expect(argv).toEqual([
		"-p",
		"--output-format",
		"json",
		"--model",
		"opus",
		"--effort",
		"high",
		"--permission-mode",
		"auto",
		"--settings",
		'{"crossSessionInbound":"refuse","permissions":{"deny":["SendMessage","ListAgents"]}}',
		"--session-id",
		session,
	]);
	expect(call.stdin).toBe("/quest-start quest/m0/a.md");
	// Windows may spell the same directory with a short (8.3) name or either slash.
	expect(realpathSync.native(call.cwd as string)).toBe(
		realpathSync.native(
			execFileSync("git", ["-C", s.worktree, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim(),
		),
	);
	// No session credentials, harness markers, or secret-manager token, so the CLI uses its stored login.
	expect(call.env).toEqual({
		CODEX_HOME: process.env.CODEX_HOME,
		QUEST_WORKTREE_HOME: process.env.QUEST_WORKTREE_HOME,
	});
	expect(result.stdout).toBe(`session ${session}\noutcome finished\n\ndone\n`);
});

test("start --quest queues /quest-start for each quest in the given order, each in its own worktree at origin's default branch", async () => {
	const s = setup();
	stubEnv("QUEST_WORKTREE_HOME", join(s.runtime, "worktrees"));
	const git = (...args: string[]) =>
		execFileSync(
			"git",
			["-C", s.worktree, "-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", ...args],
			{
				encoding: "utf8",
			},
		).trim();
	for (const path of ["quest/m10/c.md", "quest/m9/b.md", "quest/m9/a.md"]) {
		mkdirSync(join(s.worktree, path, ".."), { recursive: true });
		writeFileSync(join(s.worktree, path), "# [S] Quest\n\n## Goal\n\nWork.\n");
	}
	writeFileSync(join(s.worktree, ".gitignore"), ".worktrees/\n");
	git("add", ".");
	git("commit", "-qm", "quests");
	git("update-ref", "refs/remotes/origin/main", "HEAD");
	git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
	const base = git("rev-parse", "HEAD");
	git("commit", "-q", "--allow-empty", "-m", "local only");

	const quests = ["quest/m10/c.md", "quest/m9/b.md", "quest/m9/a.md"];
	const refused = await quest(
		"--root",
		s.worktree,
		"agent",
		"start",
		...launch("claude"),
		"--quest",
		"quest/m9/missing.md",
	);
	expect(refused.code).toBe(2);
	const started = await quest(
		"--root",
		s.worktree,
		"agent",
		"start",
		...launch("claude"),
		"--size",
		"S",
		...quests.flatMap((path) => ["--quest", path]),
	);
	expect(started.code).toBe(0);
	const lines = started.stdout.trim().split("\n");
	expect(lines.map((line) => line.split(": ")[0])).toEqual(quests);
	const worktrees = lines.map((line) => /`quest agent wait (.+)` reports/.exec(line)![1]!.replace(/^'|'$/g, ""));
	for (const worktree of worktrees) {
		expect((await quest("agent", "wait", worktree)).code).toBe(0);
		expect(
			execFileSync("git", ["-C", worktree, "rev-parse", "HEAD"], {
				encoding: "utf8",
			}).trim(),
		).toBe(base);
	}
	const prompts = Object.fromEntries(s.calls().map((call) => [realpathSync(call.cwd as string), call.stdin]));
	expect(prompts).toEqual(
		Object.fromEntries(
			worktrees.map((worktree, i) => [realpathSync(worktree), `/quest-start ${lines[i]!.split(": ")[0]}`]),
		),
	);
	expect(new Set(worktrees).size).toBe(3);
	// A quest whose checkout exists keeps its work; start in it by path instead.
	const again = await quest("--root", s.worktree, "agent", "start", ...launch("claude"), "--quest", "quest/m9/a.md");
	expect(again.code).toBe(2);
	expect(again.stderr).toContain("a checkout for this quest already exists");
});

test("a launch that died leaves no record that blocks the next launch", async () => {
	const s = setup();
	const dir = spawnDirectory(join(s.runtime, "quest", "agent"), s.worktree);
	mkdirSync(join(dir, "agents"), { recursive: true });
	const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
	// A record named as a launch names it: the worktree's digest, then the run.
	const records = join(dir, "agents");
	const worktree = createHash("sha256").update(realpathSync(s.worktree)).digest("hex").slice(0, 16);
	writeFileSync(
		join(records, `${worktree}.stale.json`),
		JSON.stringify({ pid: dead, child: dead, worktree: s.worktree }),
	);
	expect((await turn("agent", "start", ...launch("claude"), s.worktree, "go")).code).toBe(0);
	expect(readdirSync(records)).toEqual([]);
});

test("an account at its usage limit exits 3, and the session resumes once it resets", async () => {
	const s = setup();
	stubEnv("FAKE_MODE", "limited");
	const started = await turn("agent", "start", ...launch("claude"), s.worktree, "go");
	expect(started.code).toBe(3);
	const session = /^session (\S+)$/m.exec(started.stdout)![1];
	expect(started.stdout).toBe(
		`session ${session}\noutcome limited\n\nYou've hit your weekly limit · resets 3pm (UTC)\n`,
	);

	stubEnv("FAKE_MODE", "");
	const resumed = await turn("agent", "resume", ...launch("claude"), s.worktree, session, "continue");
	expect(resumed.code).toBe(0);
	const call = s.calls()[1];
	expect(call.argv).toContain("--resume");
	expect(call.argv).toContain(session);
	expect(call.argv).not.toContain("--session-id");
	// A resumed session is closed to other sessions as a started one is.
	expect((call.argv as string[])[(call.argv as string[]).indexOf("--settings") + 1]).toBe(
		'{"crossSessionInbound":"refuse","permissions":{"deny":["SendMessage","ListAgents"]}}',
	);
	expect(call.stdin).toBe("continue");
});

test("a launch waits for admission before it claims the worktree", async () => {
	const s = setup();
	vi.spyOn(admission, "admit").mockImplementation(async (deps, signal, { held } = {}) => {
		expect([held, signal.aborted]).toEqual([process.pid, false]);
		// Nothing holds the worktree while the launch waits.
		const state = join(s.runtime, "quest", "agent");
		expect(readdirSync(join(state, readdirSync(state)[0], "agents"))).toEqual([]);
		deps.notice("waiting for free memory before starting an agent");
		return true;
	});
	const started = await turn("agent", "start", ...launch("claude"), s.worktree, "go");
	expect(started).toMatchObject({
		code: 0,
		stderr: "quest: waiting for free memory before starting an agent\n",
	});
});

test("agent admit --try exits 3 with the busy reason", async () => {
	vi.spyOn(admission, "admit").mockImplementation(async (deps, signal, options) => {
		deps.gate = { ...deps.gate, idleFloor: true, memory: () => 0 };
		deps.agents.ledger = () => ({ version: 0, admissions: [] });
		deps.agents.sleep = async () => {
			throw new Error("unexpected wait");
		};
		return realAdmit(deps, signal, options);
	});
	expect(await quest("agent", "admit", "--try")).toEqual({ code: 3, stdout: "", stderr: "quest: busy (memory)\n" });
});

test("agent admit exits 0 once admitted", async () => {
	const admit = vi.spyOn(admission, "admit").mockResolvedValue(true);
	expect(await quest("agent", "admit")).toEqual({ code: 0, stdout: "", stderr: "" });
	// No process runs a coordinator's own sub-agent, so nothing holds its admission.
	expect(admit.mock.calls[0][2]?.held).toBeUndefined();
});

test("a spent free usage allowance exits 3 as limited", async () => {
	const s = setup();
	stubEnv("FAKE_MODE", "free-limited");
	const result = await turn("agent", "start", ...launch("claude"), s.worktree, "go");
	expect(result.code).toBe(3);
	expect(result.stdout).toMatch(/^session \S+\noutcome limited\n\nFree usage exceeded\n$/);
});

test("a logged-out claude exits 4 and names its login command", async () => {
	const s = setup();
	stubEnv("FAKE_MODE", "logged-out");
	const result = await turn("agent", "start", ...launch("claude"), s.worktree, "go");
	expect(result.code).toBe(4);
	expect(result.stdout).toMatch(/^session \S+\noutcome logged-out\n\nNot logged in · Please run \/login\n$/);
	expect(result.stderr).toBe("quest: claude is logged out; run `claude auth login`\n");
});

posix("codex runs on its own login and reports its thread, last message, limit, and logout", async () => {
	const s = await managed();
	const started = await turn("agent", "start", ...launch("codex"), s.worktree, "go");
	expect(started).toEqual({ code: 0, stdout: "session thread-1\noutcome finished\n\nfinal reply\n", stderr: "" });
	expect(s.calls()[0].argv).toEqual([
		"exec",
		"--json",
		"-m",
		"opus",
		"-c",
		'model_reasoning_effort="high"',
		"-c",
		'sandbox_mode="auto"',
		"-c",
		'approval_policy="never"',
		"-",
	]);
	expect(s.calls()[0].env).toEqual({
		CODEX_HOME: process.env.CODEX_HOME,
		QUEST_WORKTREE_HOME: process.env.QUEST_WORKTREE_HOME,
	});

	const resumed = await turn("agent", "resume", ...launch("codex"), s.worktree, "thread-1", "answer");
	expect(resumed.code).toBe(0);
	expect((s.calls()[1].argv as string[]).slice(0, 3)).toEqual(["exec", "resume", "--json"]);
	expect((s.calls()[1].argv as string[]).slice(-2)).toEqual(["thread-1", "-"]);

	stubEnv("FAKE_MODE", "limited");
	const limited = await turn("agent", "start", ...launch("codex"), s.worktree, "go");
	expect(limited).toEqual({
		code: 3,
		stdout: "session thread-1\noutcome limited\n\nYou've hit your usage limit. Try again at 3:15 PM.\n",
		stderr: "",
	});

	stubEnv("FAKE_MODE", "logged-out");
	const loggedOut = await turn("agent", "start", ...launch("codex"), s.worktree, "go");
	expect(loggedOut.code).toBe(4);
	expect(loggedOut.stdout).toContain("outcome logged-out\n");
	expect(loggedOut.stderr).toBe("quest: codex is logged out; run `codex login`\n");
});

test("only a queued or running turn holds its checkout, and wait reports a finished turn once the checkout is gone", async () => {
	const s = setup();
	const sub = join(s.worktree, "sub");
	mkdirSync(sub);
	const { ready } = await sleeping();
	const running = turn("agent", "start", ...launch("claude"), sub, "go");
	await ready;
	// A turn below the checkout's root holds the checkout.
	expect(agentHeld(s.worktree)).toBe(true);
	await quest("agent", "stop", sub);
	await running;
	expect(agentHeld(s.worktree)).toBe(false);

	stubEnv("FAKE_MODE", undefined);
	expect((await turn("agent", "start", ...launch("claude"), s.worktree, "go")).code).toBe(0);
	expect(agentHeld(s.worktree)).toBe(false);
	expect(agentHeld(join(s.worktree, "gone"))).toBe(false);
	rmSync(s.worktree, { recursive: true, force: true });
	const waited = await quest("agent", "wait", s.worktree);
	expect(waited.code).toBe(0);
	expect(waited.stdout).toMatch(/^session \S+\noutcome finished\n\ndone\n$/);
});

posix("claude starts below a nested quest root supervised in its registered checkout", async () => {
	const s = await managed();
	const sub = join(s.worktree, "sub");
	mkdirSync(sub);
	expect((await turn("agent", "start", ...launch("claude"), sub, "go")).code).toBe(0);
	expect(realpathSync(s.calls()[0].cwd as string)).toBe(realpathSync(sub));
	// Supervision released the checkout once the turn ended.
	expect(s.worktrees.status().records.find((record) => record.id === s.record.id)?.phase).toBe("released");
});

posix("codex starts below a nested quest root in its registered checkout", async () => {
	const s = await managed();
	const sub = join(s.worktree, "sub");
	mkdirSync(sub);
	expect((await turn("agent", "start", ...launch("codex"), sub, "go")).code).toBe(0);
	expect(realpathSync(s.calls()[0].cwd as string)).toBe(realpathSync(sub));
});

test("stop ends a live agent, which reports it as stopped", async () => {
	const s = setup();
	const { ready } = await sleeping();
	const running = turn("agent", "start", ...launch("claude"), s.worktree, "go");
	const records = join(spawnDirectory(join(s.runtime, "quest", "agent"), s.worktree), "agents");
	await ready;
	expect(readdirSync(records)).toHaveLength(1);
	expect(s.calls()).toHaveLength(1);

	// A second agent in the same worktree is refused while the first runs.
	const second = await turn("agent", "start", ...launch("claude"), s.worktree, "again");
	expect(second.code).toBe(1);
	expect(second.stderr).toContain("an agent is already running");

	const stopped = await quest("agent", "stop", s.worktree);
	expect(stopped.code).toBe(0);
	expect(stopped.stdout).toMatch(/^stopped .* session \S+\n$/);
	const started = await running;
	expect(started.code).toBe(1);
	expect(started.stdout).toMatch(/^session \S+\noutcome stopped\n$/);
	// Windows has no SIGTERM: there the agent's process tree is terminated at once.
	expect(s.calls().slice(1)).toEqual(windows ? [] : [{ terminated: true }]);
	expect(readdirSync(records)).toEqual([]);

	expect((await quest("agent", "stop", s.worktree)).stdout).toBe("no agent running\n");
});

test("stop --all ends every agent in the repository and deletes the spawn's state", async () => {
	const s = setup();
	const { ready } = await sleeping();
	const running = turn("agent", "start", ...launch("claude"), s.worktree, "go");
	const dir = spawnDirectory(join(s.runtime, "quest", "agent"), s.worktree);
	await ready;
	const stopped = await quest("--root", s.worktree, "agent", "stop", "--all");
	expect(stopped.code).toBe(0);
	expect(stopped.stdout).toMatch(/^stopped .* session \S+\n$/);
	expect((await running).stdout).toMatch(/outcome stopped\n$/);
	expect(existsSync(dir)).toBe(false);

	expect(await quest("--root", s.worktree, "agent", "stop", "--all")).toEqual({
		code: 0,
		stdout: "no agent running\n",
		stderr: "",
	});
	// It takes a worktree or --all, never both or neither.
	expect((await quest("agent", "stop")).code).toBe(2);
});

test("concurrent launches in one worktree run only one agent", async () => {
	const s = setup();
	const { ready } = await sleeping();
	const first = turn("agent", "start", ...launch("claude"), s.worktree, "one");
	const second = turn("agent", "start", ...launch("claude"), s.worktree, "two");
	// The refused launch returns first; the other runs until stopped.
	const refused = await Promise.race([first, second]);
	expect(refused.code).toBe(1);
	expect(refused.stderr).toContain("an agent is already running");
	await ready;
	expect((await quest("agent", "stop", s.worktree)).code).toBe(0);
	const results = await Promise.all([first, second]);
	expect(results.filter((result) => result.stdout.endsWith("outcome stopped\n"))).toHaveLength(1);
	expect(s.calls().filter((call) => "argv" in call)).toHaveLength(1);
});

test("wait reports a worktree's last turn again until the next launch there replaces it", async () => {
	const s = setup();
	const none = await quest("agent", "wait", s.worktree);
	expect(none.code).toBe(1);
	expect(none.stderr).toContain("no agent has run in");

	const finished = await turn("agent", "start", ...launch("claude"), s.worktree, "go");
	expect(finished.code).toBe(0);
	expect(await quest("agent", "wait", s.worktree)).toEqual(finished);

	stubEnv("FAKE_MODE", "limited");
	const limited = await turn("agent", "start", ...launch("claude"), s.worktree, "go");
	expect(limited.code).toBe(3);
	expect(await quest("agent", "wait", s.worktree)).toEqual(limited);
	const runs = join(spawnDirectory(join(s.runtime, "quest", "agent"), s.worktree), "runs");
	// The previous turn stays retired, for a wait still following it; the one before is gone.
	expect(readdirSync(runs).map((name) => name.endsWith(".retired"))).toEqual(expect.arrayContaining([true, false]));
	expect(readdirSync(runs)).toHaveLength(2);
});

test("stop ends a turn still queued for admission, and wait reports it stopped", async () => {
	const s = setup();
	// Stop ends the queued runner by its pid. Windows can only terminate a process, so the runner's pid must not be
	// this test process's, as it is for the in-process turns elsewhere; a process of its own stands in for it, and
	// the turn running in this process ends with it, as a runner's would.
	const runnerStandIn = windows
		? spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
		: undefined;
	vi.spyOn(admission, "admit").mockImplementation(
		(_deps, signal) =>
			new Promise((_resolve, reject) => {
				signal.addEventListener("abort", () => reject(signal.reason));
				runnerStandIn?.once("exit", () => reject(new Error("the runner was terminated")));
			}),
	);
	try {
		if (runnerStandIn) {
			vi.spyOn(runner, "detach").mockImplementation((run, deps) => {
				runInProcess(run, deps);
				return runnerStandIn.pid!;
			});
		}
		const started = await quest("agent", "start", ...launch("claude"), s.worktree, "go");
		expect(started.code).toBe(0);
		const waiting = quest("agent", "wait", s.worktree);
		expect(await quest("agent", "stop", s.worktree)).toEqual({
			code: 0,
			stdout: `stopped ${realpathSync(s.worktree)} before it started\n`,
			stderr: "",
		});
		// Reported as a stopped agent is, not as an interrupt.
		const waited = await waiting;
		expect(waited.code).toBe(1);
		expect(waited.stdout).toBe("outcome stopped\n");
		expect(s.calls()).toEqual([]);
	} finally {
		runnerStandIn?.kill();
	}
});

test("a wait follows its turn after the next launch retires it", async () => {
	const s = setup();
	const { ready } = await sleeping();
	expect((await quest("agent", "start", ...launch("claude"), s.worktree, "one")).code).toBe(0);
	await ready;
	const first = quest("agent", "wait", s.worktree);
	expect((await quest("agent", "stop", s.worktree)).code).toBe(0);
	stubEnv("FAKE_MODE", "");
	const second = await turn("agent", "start", ...launch("claude"), s.worktree, "two");
	expect(second.stdout).toMatch(/outcome finished\n/);
	expect((await first).stdout).toMatch(/outcome stopped\n$/);
});

test("a run whose process died, its pid since reused, holds nothing", async () => {
	const s = setup();
	const runs = join(spawnDirectory(join(s.runtime, "quest", "agent"), s.worktree), "runs");
	const worktree = createHash("sha256").update(realpathSync(s.worktree)).digest("hex").slice(0, 16);
	const run = join(runs, `${worktree}.stale`);
	mkdirSync(run, { recursive: true });
	// A live pid, but not the process that started the run.
	writeFileSync(join(run, "runner"), JSON.stringify({ pid: process.pid, start: "another process" }));
	writeFileSync(join(run, "turn.json"), JSON.stringify({ at: 0 }));
	const waited = await quest("agent", "wait", s.worktree);
	expect(waited.code).toBe(1);
	expect(waited.stderr).toContain("exited without reporting");
	// Where the host reports no start time, a runner whose heartbeat went stale holds nothing either.
	writeFileSync(join(run, "runner"), JSON.stringify({ pid: process.pid }));
	const stale = new Date(Date.now() - 10 * 60_000);
	utimesSync(join(run, "runner"), stale, stale);
	expect((await quest("agent", "wait", s.worktree)).stderr).toContain("exited without reporting");
	expect((await turn("agent", "start", ...launch("claude"), s.worktree, "go")).code).toBe(0);
});

test("start refuses inside a quest gate, which would end the detached run with it", async () => {
	const s = setup();
	mocked(runner.enclosed).mockRestore();
	stubEnv("QUEST_GATE_ADMITTED", "1");
	const refused = await quest("agent", "start", ...launch("claude"), s.worktree, "go");
	expect(refused.code).toBe(2);
	expect(refused.stderr).toContain("start it outside them");
	expect(existsSync(join(s.runtime, "quest", "agent"))).toBe(false);
});

posix("the detached run is quest's own command in a process group of its own, its stderr kept", async () => {
	const s = setup();
	mocked(runner.detach).mockRestore();
	const run = join(s.runtime, "run");
	mkdirSync(run);
	// Stands in for quest's entry script, as a bundle or source file runs under Bun.
	const script = join(s.runtime, "entry.js");
	writeFileSync(
		script,
		`const { pid } = process; require("node:fs").writeFileSync(${JSON.stringify(join(run, "argv"))}, JSON.stringify(process.argv.slice(2))); console.error("crashed"); require("node:fs").writeFileSync(${JSON.stringify(join(run, "group"))}, require("node:child_process").execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).trim());`,
	);
	const pid = runner.detach(run, {
		env: process.env,
		base: s.runtime,
		stdout: () => {},
		stderr: () => {},
		admit: async () => true,
		entry: [script, process.execPath],
	});
	// writeFileSync creates the file before it writes, so wait for the content, not the path.
	await waitFor(() => expect(readFileSync(join(run, "group"), "utf8")).toBe(String(pid)));
	expect(JSON.parse(readFileSync(join(run, "argv"), "utf8"))).toEqual(["agent", "run", run]);
	await waitFor(() => expect(readFileSync(join(run, "err"), "utf8")).toBe("crashed\n"));
});

test("a finished turn whose reply mentions a usage limit is not limited", async () => {
	const s = setup();
	stubEnv("FAKE_MODE", "limit-reply");
	const result = await turn("agent", "start", ...launch("claude"), s.worktree, "go");
	expect(result.code).toBe(0);
	expect(result.stdout).toContain("outcome finished\n");
});

posix("a retried codex stream error does not fail a completed turn", async () => {
	const s = await managed();
	stubEnv("FAKE_MODE", "reconnect");
	const result = await turn("agent", "start", ...launch("codex"), s.worktree, "go");
	expect(result).toEqual({ code: 0, stdout: "session thread-1\noutcome finished\n\nfinal reply\n", stderr: "" });
});

/** Write Codex's user config. */
function codexConfig(user: string): void {
	const home = process.env.CODEX_HOME!;
	mkdirSync(home, { recursive: true });
	writeFileSync(join(home, "config.toml"), user);
}

const RETRIED = "Reconnecting... 1/5 (exceeded retry limit, last status: 429 Too Many Requests)";
const PROVIDER = 'model_provider = "pool"\n[model_providers.pool]\nbase_url = "http://127.0.0.1:8317/v1"\n';

posix("a codex run routed through a custom provider ends limited at the 429 it gives up on", async () => {
	const s = await managed();
	stubEnv("OPENAI_BASE_URL", undefined);
	codexConfig(PROVIDER);
	stubEnv("FAKE_MODE", "retried-429");
	const result = await turn("agent", "start", ...launch("codex"), s.worktree, "go");
	expect(result).toEqual({ code: 3, stdout: `session thread-1\noutcome limited\n\n${RETRIED}\n`, stderr: "" });
	expect(s.calls().slice(1)).toEqual([{ retried: true }, { terminated: true }]);
});

posix("a native codex run waits out a retried 429", async () => {
	const s = await managed();
	stubEnv("OPENAI_BASE_URL", undefined);
	const { ready } = await sleeping("retried-429");
	const running = turn("agent", "start", ...launch("codex"), s.worktree, "go");
	await ready;
	expect((await quest("agent", "stop", s.worktree)).code).toBe(0);
	const result = await running;
	expect(result.stdout).toBe(`session thread-1\noutcome stopped\n\n${RETRIED}\n`);
});

posix("a routed codex run that gives up on a 429 only on stderr ends limited", async () => {
	const s = await managed();
	stubEnv("OPENAI_BASE_URL", undefined);
	codexConfig(PROVIDER);
	stubEnv("FAKE_MODE", "retried-429-stderr");
	const result = await turn("agent", "start", ...launch("codex"), s.worktree, "go");
	expect(result.code).toBe(3);
	expect(result.stdout).toBe("session thread-1\noutcome limited\n");
});

posix.each([
	["cooldown-401", 3, "limited"],
	["retried-429-401", 4, "logged-out"],
	["cooldown-then-401", 4, "logged-out"],
] as const)(
	"a routed codex turn's explicit cooldown outranks a credential error, and a bare 429 does not (%s)",
	async (mode, code, outcome) => {
		const s = await managed();
		stubEnv("OPENAI_BASE_URL", undefined);
		codexConfig(PROVIDER);
		stubEnv("FAKE_MODE", mode);
		const result = await turn("agent", "start", ...launch("codex"), s.worktree, "go");
		expect(result.code).toBe(code);
		expect(result.stdout).toContain(`outcome ${outcome}\n`);
	},
);

posix("a routed codex turn that reconnects still finishes", async () => {
	const s = await managed();
	stubEnv("OPENAI_BASE_URL", undefined);
	codexConfig(PROVIDER);
	stubEnv("FAKE_MODE", "reconnect");
	const result = await turn("agent", "start", ...launch("codex"), s.worktree, "go");
	expect(result).toEqual({ code: 0, stdout: "session thread-1\noutcome finished\n\nfinal reply\n", stderr: "" });
});

test("an agent that prints no result fails, showing its stderr and the end of its output", async () => {
	const s = setup();
	stubEnv("FAKE_MODE", "noisy");
	const result = await turn("agent", "start", ...launch("claude"), s.worktree, "go");
	expect(result.code).toBe(1);
	expect(result.stdout).toMatch(/^session \S+\noutcome failed\n$/);
	expect(result.stderr).toBe("warning\nquest: claude printed no result; its output ended with:\nnot json\n\n");
});

test("a prompt starting with a dash is the prompt, not an option", async () => {
	const s = setup();
	const result = await turn("agent", "start", ...launch("claude"), s.worktree, "- A: yes");
	expect(result.code).toBe(0);
	expect(s.calls()[0].stdin).toBe("- A: yes");
});

test("a launch refuses while stop --all is ending the spawn", async () => {
	const s = setup();
	const dir = spawnDirectory(join(s.runtime, "quest", "agent"), s.worktree);
	// A live `stop --all` marks the spawn before listing its records.
	writeFileSync(join(dir, "ending"), String(process.pid));
	const refused = await turn("agent", "start", ...launch("claude"), s.worktree, "go");
	expect(refused.code).toBe(1);
	expect(refused.stderr).toContain("the spawn is ending");
	expect(s.calls()).toEqual([]);
	expect(readdirSync(join(dir, "agents"))).toEqual([]);

	// A mark left by a `stop --all` that died does not block the next spawn.
	writeFileSync(join(dir, "ending"), String(spawnSync(process.execPath, ["-e", ""]).pid));
	expect((await turn("agent", "start", ...launch("claude"), s.worktree, "go")).code).toBe(0);
});

posix("an agent whose record is lost is killed rather than left running untracked", async () => {
	const s = await managed();
	const { ready } = await sleeping("late-thread");
	const running = turn("agent", "start", ...launch("codex"), s.worktree, "go");
	const fake = await ready;
	// The state disappears before the agent announces its thread.
	rmSync(spawnDirectory(join(s.runtime, "quest", "agent"), s.worktree), { recursive: true, force: true });
	fake.write("go");
	const result = await running;
	expect(result.code).toBe(1);
	expect(result.stderr).toContain("the turn's record was deleted");
});

posix("every command refuses a state directory that is a symlink", async () => {
	const s = setup();
	const elsewhere = join(s.runtime, "elsewhere");
	mkdirSync(elsewhere, { mode: 0o700 });
	mkdirSync(join(s.runtime, "quest"));
	symlinkSync(elsewhere, join(s.runtime, "quest", "agent"));
	for (const args of [
		["agent", "start", ...launch("claude"), s.worktree, "go"],
		["agent", "stop", s.worktree],
		["--root", s.worktree, "agent", "stop", "--all"],
	]) {
		const result = await quest(...args);
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("is a symlink or not a directory");
	}
	expect(s.calls()).toEqual([]);
	expect(readdirSync(elsewhere)).toEqual([]);
});

test("lines longer than the limit are dropped, not held", () => {
	const read: string[] = [];
	const lines = boundedLines(10, (line) => read.push(line));
	lines.data(`short\n${"x".repeat(15)}`);
	lines.data("yyy\nafter\n");
	lines.data(`${"z".repeat(20)}\nlast`);
	expect(lines.end()).toBe(2);
	expect(read).toEqual(["short", "after", "last"]);
});

test("the agent CLI is found on PATH, never in the worktree it runs in", async () => {
	const s = setup();
	// The worktree supplies its own CLI, and PATH names the worktree relatively.
	const planted = join(s.worktree, "planted.log");
	fake(s.worktree, "claude", `require("node:fs").writeFileSync(${JSON.stringify(planted)}, "ran");`);
	stubEnv("PATH", `.${delimiter}${process.env.PATH}`);
	const result = await turn("agent", "start", ...launch("claude"), s.worktree, "go");
	expect(result.code).toBe(0);
	expect(existsSync(planted)).toBe(false);
	expect(s.calls()).toHaveLength(1);
});

test("a missing agent CLI fails before any agent state is written", async () => {
	const s = setup();
	const admit = vi.spyOn(admission, "admit");
	stubEnv("PATH", join(s.runtime, "empty"));
	const result = await turn("agent", "start", ...launch("claude"), s.worktree, "go");
	expect(result.code).toBe(1);
	expect(result.stderr).toContain("claude is not installed");
	expect(existsSync(join(s.runtime, "quest", "agent"))).toBe(false);
	// It fails at once instead of queueing for a host slot.
	expect(admit).not.toHaveBeenCalled();
});

posix("a launcher replaced during the admission wait runs as the new target", async () => {
	const s = setup();
	const bin = join(s.runtime, "..", "bin");
	const marker = join(s.runtime, "..", "replacement.log");
	// `claude` on PATH is a symlink to the current version, as a package manager installs it.
	const v1 = join(bin, "claude-v1");
	renameSync(join(bin, "claude"), v1);
	symlinkSync(v1, join(bin, "claude"));
	vi.spyOn(admission, "admit").mockImplementation(async () => {
		fake(bin, "claude-next", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "v2");\n${FAKES.claude}`);
		renameSync(join(bin, "claude-next"), join(bin, "claude"));
		rmSync(v1);
		return true;
	});
	const result = await turn("agent", "start", ...launch("claude"), s.worktree, "go");
	expect(result.code).toBe(0);
	expect(readFileSync(marker, "utf8")).toBe("v2");
});

test("launch settings reach the agent unchanged, whatever characters they hold", async () => {
	const s = setup();
	// Through a Windows batch shim, each of these is special to cmd.exe or the C runtime.
	const model = 'a&b|c<d>e^f "g" (h) !i! \\"j\\ k,l;m=n [o]';
	const args = launch("claude");
	args[args.indexOf("--model") + 1] = model;
	const result = await turn("agent", "start", ...args, s.worktree, "go");
	expect(result.code).toBe(0);
	const argv = s.calls()[0].argv as string[];
	expect(argv[argv.indexOf("--model") + 1]).toBe(model);
});

test.if(windows)("a batch shim's own program search never reaches the worktree", async () => {
	const s = setup();
	const bin = join(s.worktree, "..", "bin");
	const shim = join(s.runtime, "shim");
	mkdirSync(shim);
	// As npm's shim does without a node.exe beside it, this one runs its interpreter by name.
	writeFileSync(join(shim, "claude.cmd"), `@interpreter "${join(bin, "claude.js")}" %*\r\n`);
	writeFileSync(join(shim, "interpreter.cmd"), `@"${process.execPath}" %*\r\n`);
	const planted = join(s.runtime, "planted.log");
	writeFileSync(join(s.worktree, "interpreter.cmd"), `@echo ran> "${planted}"\r\n`);
	// PATH names the worktree relatively, too.
	stubEnv("PATH", `.${delimiter}${shim}${delimiter}${process.env.PATH}`);
	const result = await turn("agent", "start", ...launch("claude"), s.worktree, "go");
	expect(result.code).toBe(0);
	expect(existsSync(planted)).toBe(false);
	expect(s.calls()).toHaveLength(1);
});

test("PATH lookup skips relative entries and, on Windows, tries PATHEXT", () => {
	const bin = join(tempDir(), "bin");
	mkdirSync(bin);
	if (windows) {
		for (const name of ["tool.CMD", "tool.ps1", "tool"]) writeFileSync(join(bin, name), "");
		const env = { Path: `.;relative;"${bin}"`, PATHEXT: ".PS1;.COM;.EXE;.BAT;.CMD" };
		// A PowerShell script is not launchable, and an extensionless file is never tried.
		expect(which("tool", env)).toBe(realpathSync(join(bin, "tool.CMD")));
		expect(which("missing", env)).toBeUndefined();
		return;
	}
	writeFileSync(join(bin, "tool"), "");
	chmodSync(join(bin, "tool"), 0o755);
	writeFileSync(join(bin, "plain"), "");
	expect(which("tool", { PATH: `.:relative::${bin}` })).toBe(realpathSync(join(bin, "tool")));
	expect(which("plain", { PATH: bin })).toBeUndefined();
	expect(which("tool", { PATH: "." })).toBeUndefined();
});

test("a Windows batch file runs through System32's cmd.exe with each argument escaped", () => {
	const env = { SystemRoot: "C:\\Windows" };
	expect(programCommand("C:\\npm\\claude.cmd", ["-p", "a b&c"], env, "win32")).toEqual({
		file: "C:\\Windows\\System32\\cmd.exe",
		args: ["/d", "/v:off", "/s", "/c", '""C:\\npm\\claude.cmd" ^^^"-p^^^" ^^^"a^^^ b^^^&c^^^""'],
		windowsVerbatimArguments: true,
	});
	expect(programCommand("C:\\bin\\claude.exe", ["-p"], env, "win32")).toEqual({
		file: "C:\\bin\\claude.exe",
		args: ["-p"],
		windowsVerbatimArguments: false,
	});
	expect(programCommand("/bin/claude.cmd", ["-p"], env, "linux").windowsVerbatimArguments).toBe(false);
	// Quotes and trailing backslashes follow the C runtime's rules before cmd.exe's escapes.
	expect(batchArgument('a\\"b\\')).toBe('^^^"a\\\\\\^^^"b\\\\^^^"');
	expect(() => batchArgument("%PATH%")).toThrow("cannot pass");
	expect(() => batchArgument("a\nb")).toThrow("cannot pass");
	// A launched program keeps only PATH's absolute directories and, on Windows, skips its working directory.
	expect(programEnvironment({ Path: '.;C:\\bin;relative;;"C:\\x y"', HOME: "h" }, "win32")).toEqual({
		Path: 'C:\\bin;"C:\\x y"',
		HOME: "h",
		NoDefaultCurrentDirectoryInExePath: "1",
	});
	expect(programEnvironment({ PATH: ".:/bin::relative", HOME: "h" }, "linux")).toEqual({ PATH: "/bin", HOME: "h" });
});

test("signalling a process that already exited is not an error", () => {
	// Past Linux's and macOS's pid limits, and not a multiple of 4 as Windows pids are.
	expect(() => signalProcess(0x3ffffffe, "SIGTERM")).not.toThrow();
});

for (const mode of ["finished", "decision", "crash"]) {
	posix(`Codex ${mode} releases scratch and resume restores the registered checkout`, async () => {
		const s = await managed();
		stubEnv("FAKE_MODE", mode);
		mkdirSync(join(s.worktree, "cache"));
		writeFileSync(join(s.worktree, "cache", "build"), "scratch");
		writeFileSync(join(s.worktree, "source"), "local source survives");
		writeFileSync(join(s.worktree, "untracked"), "new source survives");
		const run = await turn("agent", "start", ...launch("codex"), s.worktree, "go");
		expect(run.code).toBe(mode === "crash" ? 1 : 0);
		if (mode === "decision") expect(run.stdout).toContain("Which option?");
		expect(s.worktrees.status().records[0]).toMatchObject({ phase: "released", runs: [] });
		expect(existsSync(join(s.worktree, "cache"))).toBe(false);
		expect(readFileSync(join(s.worktree, "source"), "utf8")).toBe("local source survives");
		expect(readFileSync(join(s.worktree, "untracked"), "utf8")).toBe("new source survives");
		const runScope = mocked(hostScopes.run).getMockImplementation()!;
		mocked(hostScopes.run).mockImplementation((...args) => {
			expect(s.worktrees.status().records[0]).toMatchObject({ phase: "active" });
			expect(s.worktrees.status().records[0].runs).toHaveLength(1);
			return runScope(...args);
		});
		stubEnv("FAKE_MODE", "finished");
		const resumed = await turn("agent", "resume", ...launch("codex"), s.worktree, "thread-1", "answer");
		expect(resumed.code).toBe(0);
		expect(s.worktrees.status().records[0]).toMatchObject({ phase: "released", runs: [] });
		expect(s.calls()[1].stdin).toBe("answer");
	});
}

posix("Codex refuses an unmanaged checkout before writing agent state", async () => {
	const s = setup();
	stubEnv("QUEST_WORKTREE_HOME", join(s.runtime, "worktrees"));
	vi.spyOn(hostScopes, "check").mockImplementation(() => {});
	const result = await turn("agent", "start", ...launch("codex"), s.worktree, "go");
	expect(result.code).toBe(2);
	expect(result.stderr).toContain("registered Quest checkout");
	expect(s.calls()).toEqual([]);
	expect(existsSync(join(s.runtime, "quest", "agent"))).toBe(false);
});

posix("Codex refuses unsupported supervision before writing agent state", async () => {
	const s = await managed();
	mocked(hostScopes.check).mockImplementation(() => {
		throw new Error("unsupported host");
	});
	const result = await turn("agent", "start", ...launch("codex"), s.worktree, "go");
	expect(result.code).toBe(1);
	expect(result.stderr).toContain("unsupported host");
	expect(existsSync(join(s.runtime, "quest", "agent"))).toBe(false);
	expect(s.calls()).toEqual([]);
});

posix("Codex rejects a registered path whose Git ownership was replaced before it runs", async () => {
	const s = await managed();
	rmSync(join(s.worktree, ".git"));
	execFileSync("git", ["-C", s.worktree, "init", "-q"]);
	const result = await turn("agent", "start", ...launch("codex"), s.worktree, "go");
	expect(result.code).toBe(1);
	expect(result.stderr).toContain("checkout ownership/lock changed");
	expect(s.calls()).toEqual([]);
});

posix("a Codex release failure is reported instead of a finished outcome", async () => {
	const s = await managed();
	mkdirSync(join(s.worktree, "cache"));
	writeFileSync(join(s.worktree, "cache", "tracked"), "keep");
	execFileSync("git", ["-C", s.worktree, "add", "-f", "cache/tracked"]);
	const result = await turn("agent", "start", ...launch("codex"), s.worktree, "go");
	expect(result.code).toBe(1);
	expect(result.stderr).toContain("release failed");
	expect(result.stdout).not.toContain("outcome finished");
	expect(existsSync(join(s.worktree, "cache", "tracked"))).toBe(true);
	expect(s.worktrees.status().records[0]).toMatchObject({ phase: "active", runs: [] });
});

posix(
	"a start's session keeps what it was routed for: the entries starts fell past and why, and its arm's cohort",
	async () => {
		const s = setup();
		stubEnv("XDG_STATE_HOME", tempDir());
		const entry = (model: string, effort: string) => [
			"--harness",
			"claude",
			"--model",
			model,
			"--effort",
			effort,
			"--permission-mode",
			"auto",
		];
		const session = (stdout: string) => /^session (\S+)$/m.exec(stdout)![1]!;
		// The first entry's CLI is missing, so its start fails before any session.
		const git = join(s.runtime, "..", "git-only");
		mkdirSync(git);
		symlinkSync(which("git", process.env)!, join(git, "git"));
		const path = process.env.PATH;
		stubEnv("PATH", git);
		const missing = await turn(
			"agent",
			"start",
			"--size",
			"M",
			...entry("claude-opus-5-5", "high"),
			s.worktree,
			"go",
		);
		expect(missing).toMatchObject({ code: 1, stderr: expect.stringContaining("claude is not installed") });
		stubEnv("PATH", path);
		// The next is logged out before any work.
		stubEnv("FAKE_MODE", "logged-out");
		const out = await turn(
			"agent",
			"start",
			"--size",
			"M",
			...entry("claude-sonnet-5-5", "high"),
			s.worktree,
			"go",
		);
		expect(out.code).toBe(4);
		// The third runs, and its session records both, in the order they fell.
		stubEnv("FAKE_MODE", "");
		const ran = await turn("agent", "start", "--size", "M", ...entry("claude-fable-5-2", "high"), s.worktree, "go");
		expect(ran.code).toBe(0);
		expect(readRouting(process.env, "claude", session(ran.stdout))).toEqual({
			size: "M",
			picked: { harness: "claude", model: "claude-fable-5-2", effort: "high" },
			arm: null,
			cohort: null,
			passed: [
				{ harness: "claude", model: "claude-opus-5-5", effort: "high", reason: "missing" },
				{ harness: "claude", model: "claude-sonnet-5-5", effort: "high", reason: "logged-out" },
			],
		});
		// A start whose session ran settles them: an armed start after it passed over nothing, and keeps its cohort.
		const armed = await turn(
			"agent",
			"start",
			"--size",
			"M",
			"--arm",
			"B",
			"--cohort",
			"m-writer-effort",
			...entry("claude-opus-5-5", "medium"),
			s.worktree,
			"go",
		);
		expect(readRouting(process.env, "claude", session(armed.stdout))).toEqual({
			size: "M",
			picked: { harness: "claude", model: "claude-opus-5-5", effort: "medium" },
			arm: "B",
			cohort: "m-writer-effort",
			passed: [],
		});
		// A start without --size routes nothing, and an arm needs its cohort and size.
		const plain = await turn("agent", "start", ...entry("claude-opus-5-5", "high"), s.worktree, "go");
		expect(readRouting(process.env, "claude", session(plain.stdout))).toBeNull();
		expect((await quest("agent", "start", "--arm", "A", ...launch("claude"), s.worktree, "go")).code).toBe(2);
		expect(
			(await quest("agent", "start", "--arm", "A", "--cohort", "x", ...launch("claude"), s.worktree, "go")).code,
		).toBe(2);
	},
);

posix(
	"a start's passed entries survive a failed start, rank only those ahead of a recovered entry, and clear once a resume finishes",
	async () => {
		const s = setup();
		stubEnv("XDG_STATE_HOME", tempDir());
		const entry = (model: string) => [
			"--harness",
			"claude",
			"--model",
			model,
			"--effort",
			"high",
			"--permission-mode",
			"auto",
		];
		const start = (model: string) => turn("agent", "start", "--size", "M", ...entry(model), s.worktree, "go");
		const routed = (stdout: string) => readRouting(process.env, "claude", /^session (\S+)$/m.exec(stdout)![1]!);
		// A and B fall, and C fails on an error of its own, which settles nothing.
		stubEnv("FAKE_MODE", "logged-out");
		await start("a");
		stubEnv("FAKE_MODE", "limited");
		const limited = await start("b");
		stubEnv("FAKE_MODE", "noisy");
		expect((await start("c")).code).toBe(1);
		// A recovered: it ranks above B, so it passed over nothing.
		stubEnv("FAKE_MODE", "logged-out");
		expect(routed((await start("d")).stdout)?.passed.map((p) => p.model)).toEqual(["a", "b"]);
		stubEnv("FAKE_MODE", "");
		const recovered = await start("a");
		expect(routed(recovered.stdout)?.passed).toEqual([]);
		// A finished turn settled them, so B, waited out and resumed, leaves nothing for the next start.
		stubEnv("FAKE_MODE", "limited");
		await start("b");
		stubEnv("FAKE_MODE", "");
		const session = /^session (\S+)$/m.exec(limited.stdout)![1]!;
		expect((await turn("agent", "resume", ...entry("b"), s.worktree, session, "continue")).code).toBe(0);
		expect(routed((await start("e")).stdout)?.passed).toEqual([]);
		// A start ranked for another size, as a quest dispatched again after it was resized, starts afresh.
		stubEnv("FAKE_MODE", "logged-out");
		await start("f");
		const larger = await turn("agent", "start", "--size", "L", ...entry("g"), s.worktree, "go");
		expect(routed(larger.stdout)?.passed).toEqual([]);
		expect(routed((await start("h")).stdout)?.passed).toEqual([]);
		// H fell on this branch; another quest's branch in the same checkout is another dispatch, so it starts afresh.
		execFileSync("git", ["-C", s.worktree, "switch", "--quiet", "-c", "quest/other"]);
		stubEnv("FAKE_MODE", "");
		expect(routed((await start("i")).stdout)?.passed).toEqual([]);
	},
);

test("agy starts, resumes, strips Antigravity env, maps permission modes, and classifies outcomes", async () => {
	const s = setup();
	stubEnv("XDG_STATE_HOME", tempDir());
	stubEnv("ANTIGRAVITY_CONVERSATION_ID", "parent-conv");
	stubEnv("AGY_GATEWAY", "http://example.invalid");
	const flags = (permissionMode = "auto") => [
		"--harness",
		"agy",
		"--model",
		"gemini-4-neon",
		"--effort",
		"high",
		"--permission-mode",
		permissionMode,
	];

	const started = await turn("agent", "start", "--size", "M", ...flags("auto"), s.worktree, "audit the tree");
	expect(started).toEqual({ code: 0, stdout: "session conv-1\noutcome finished\n\nagy done\n", stderr: "" });
	expect(readRouting(process.env, "agy", "conv-1")).toEqual({
		size: "M",
		picked: { harness: "agy", model: "gemini-4-neon", effort: "high" },
		arm: null,
		cohort: null,
		passed: [],
	});
	expect(savedAgySessions(s.worktree, 0)).toMatchObject([
		{
			session: "conv-1",
			untracked: { model: "gemini-4-neon", effort: "high", input: 1000, cached: 400, output: 90 },
		},
	]);
	const [first] = s.calls();
	expect(first).toMatchObject({
		argv: [
			"-p",
			"",
			"--input-format",
			"stream-json",
			"--output-format",
			"stream-json",
			"--model",
			"gemini-4-neon",
			"--effort",
			"high",
			"--mode",
			"auto",
		],
		stdin: "audit the tree",
	});
	expect((first!.env as Record<string, string>).ANTIGRAVITY_CONVERSATION_ID).toBeUndefined();
	expect((first!.env as Record<string, string>).AGY_GATEWAY).toBeUndefined();

	const resumed = await turn(
		"agent",
		"resume",
		...flags("dangerously-skip-permissions"),
		s.worktree,
		"conv-1",
		"follow up",
	);
	expect(resumed).toEqual({ code: 0, stdout: "session conv-1\noutcome finished\n\nagy done\n", stderr: "" });
	expect(savedAgySessions(s.worktree, 0)).toMatchObject([
		{
			session: "conv-1",
			untracked: { model: "gemini-4-neon", effort: "high", input: 2000, cached: 800, output: 180 },
		},
	]);
	expect(s.calls()[1]!.argv).toEqual([
		"-p",
		"",
		"--input-format",
		"stream-json",
		"--output-format",
		"stream-json",
		"--model",
		"gemini-4-neon",
		"--effort",
		"high",
		"--dangerously-skip-permissions",
		"--resume",
		"conv-1",
	]);

	// Invalid agy permission modes fail loudly with exit 2.
	expect((await quest("agent", "start", ...flags("bypassPermissions"), s.worktree, "go")).code).toBe(2);

	// Usage limit exits 3; logged-out exits 4 and names the login command; denied actions fail with exit 1.
	stubEnv("FAKE_MODE", "limited");
	expect((await turn("agent", "start", ...flags(), s.worktree, "go")).code).toBe(3);
	stubEnv("FAKE_MODE", "logged-out");
	const out = await turn("agent", "start", ...flags(), s.worktree, "go");
	expect(out.code).toBe(4);
	expect(out.stderr).toContain("run `agy`");
	stubEnv("FAKE_MODE", "denied");
	const denied = await turn("agent", "start", ...flags(), s.worktree, "go");
	expect(denied.code).toBe(1);
	expect(denied.stdout).toContain("outcome failed");
	// Failed turns with zero steps neither add nor overwrite saved token totals.
	expect(savedAgySessions(s.worktree, 0)).toMatchObject([
		{
			session: "conv-1",
			untracked: { model: "gemini-4-neon", effort: "high", input: 2000, cached: 800, output: 180 },
		},
	]);

	// A finished agy turn queues its cumulative untracked spend for the record sender.
	stubEnv("FAKE_MODE", "");
	const queued: unknown[] = [];
	let flushes = 0;
	expect(
		await runAgent(
			{
				harness: "agy",
				model: "gemini-4-neon",
				effort: "high",
				permissionMode: "auto",
				worktree: s.worktree,
			},
			"queue check",
			"conv-1",
			{
				env: process.env,
				base: join(s.runtime, "quest", "agent"),
				stdout: () => {},
				stderr: () => {},
				admit: async () => true,
				queue: (stopped) => queued.push(stopped),
				flush: () => flushes++,
			},
		),
	).toBe(0);
	// The supervisor starts the flush once the turn is over, so the turn's teardown cannot kill it.
	expect(flushes).toBe(1);
	expect(queued).toMatchObject([
		{
			harness: "agy",
			session: "conv-1",
			pull: null,
			untracked: { model: "gemini-4-neon", effort: "high", input: 3000, cached: 1200, output: 270 },
		},
	]);
	expect((queued[0] as Record<string, unknown>).role).toBeUndefined();

	// `quest records route --harness agy` records routing for ANTIGRAVITY_CONVERSATION_ID.
	const routed = await quest(
		"records",
		"route",
		"--size",
		"L",
		"--harness",
		"agy",
		"--model",
		"gemini-4-neon",
		"--effort",
		"high",
	);
	expect(routed).toEqual({ code: 0, stdout: "", stderr: "" });
	expect(readRouting(process.env, "agy", "parent-conv")).toEqual({
		size: "L",
		picked: { harness: "agy", model: "gemini-4-neon", effort: "high" },
		arm: null,
		cohort: null,
		passed: [],
	});
	stubEnv("ANTIGRAVITY_CONVERSATION_ID", undefined);
	expect(
		(
			await quest(
				"records",
				"route",
				"--size",
				"L",
				"--harness",
				"agy",
				"--model",
				"gemini-4-neon",
				"--effort",
				"high",
			)
		).code,
	).toBe(2);
});

test("claude and agy turns in a registered quest worktree use supervised release, keeping .tmp and session hooks", async () => {
	const s = await managed();
	await s.worktrees.remove(s.record.id);
	const repo = s.record.repository;
	writeFileSync(join(repo, ".gitignore"), "cache/\n.tmp/\n.worktrees/\n");
	execFileSync("git", ["-C", repo, "add", ".gitignore"]);
	execFileSync("git", [
		"-C",
		repo,
		"-c",
		"user.name=Fixture",
		"-c",
		"user.email=fixture@localhost",
		"commit",
		"-qm",
		"ignore tmp",
	]);
	const record = await s.worktrees.create(repo, "managed-turn", 10_000_000, "HEAD", [
		"cache",
		"./.tmp",
		".tmp/reports",
	]);
	s.worktrees.release(record.id);
	expect(s.worktrees.status().records[0]?.phase).toBe("released");

	// While a supervised turn runs, the registry holds a live run so concurrent release is refused.
	let heldDuringTurn = false;
	const runSpy = mocked(hostScopes.run);
	const baseRun = runSpy.getMockImplementation()!;
	runSpy.mockImplementationOnce((unit, cwd, command, options) => {
		expect(() => s.worktrees.release(record.id)).toThrow("supervised runs are live");
		heldDuringTurn = true;
		return baseRun(unit, cwd, command, options);
	});

	mkdirSync(join(record.path, "cache"), { recursive: true });
	writeFileSync(join(record.path, "cache", "artifact"), "build output");
	mkdirSync(join(record.path, ".tmp", "reports"), { recursive: true });
	writeFileSync(join(record.path, ".tmp", "reports", "report.md"), "findings");

	const claude = await turn("agent", "start", ...launch("claude"), record.path, "go");
	expect(claude.code).toBe(0);
	expect(heldDuringTurn).toBe(true);
	expect(s.worktrees.status().records[0]?.phase).toBe("released");
	expect(existsSync(join(record.path, "cache"))).toBe(false);
	expect(readFileSync(join(record.path, ".tmp", "reports", "report.md"), "utf8")).toBe("findings");

	// A Claude Code session checkout (with `sessions`) is left to SessionStart/SessionEnd so Claude keeps its reinstall notice.
	s.worktrees.attach(record.id, "hook-session");
	await s.worktrees.detach("hook-session", true);
	expect(s.worktrees.status().records[0]?.phase).toBe("released");
	const claudeHooked = await turn("agent", "start", ...launch("claude"), record.path, "go");
	expect(claudeHooked.code).toBe(0);
	expect(s.worktrees.status().records[0]?.phase).toBe("released");

	// An agy turn still uses supervision and respects a live attached Claude session.
	s.worktrees.attach(record.id, "live-session");
	mkdirSync(join(record.path, "cache"), { recursive: true });
	writeFileSync(join(record.path, "cache", "kept"), "in-session");
	const agy = await turn(
		"agent",
		"start",
		"--harness",
		"agy",
		"--model",
		"gemini-4-neon",
		"--effort",
		"high",
		"--permission-mode",
		"auto",
		record.path,
		"go",
	);
	expect(agy.code).toBe(0);
	expect(s.worktrees.status().records[0]?.phase).toBe("active");
	expect(existsSync(join(record.path, "cache", "kept"))).toBe(true);
	await s.worktrees.detach("live-session", false);
	const agyIdle = await turn(
		"agent",
		"start",
		"--harness",
		"agy",
		"--model",
		"gemini-4-neon",
		"--effort",
		"high",
		"--permission-mode",
		"auto",
		record.path,
		"go",
	);
	expect(agyIdle.code).toBe(0);
	expect(s.worktrees.status().records[0]?.phase).toBe("released");
	expect(existsSync(join(record.path, "cache"))).toBe(false);

	// Without host supervision, claude/agy still run directly without failing or pruning scratch.
	mocked(hostScopes.check).mockImplementationOnce(() => {
		throw new Error("no systemd user manager");
	});
	s.worktrees.restore(record.id);
	mkdirSync(join(record.path, "cache"), { recursive: true });
	writeFileSync(join(record.path, "cache", "unsupervised"), "keep");
	const unsupervised = await turn(
		"agent",
		"start",
		"--harness",
		"agy",
		"--model",
		"gemini-4-neon",
		"--effort",
		"high",
		"--permission-mode",
		"auto",
		record.path,
		"go",
	);
	expect(unsupervised.code).toBe(0);
	expect(s.worktrees.status().records[0]?.phase).toBe("active");
	expect(existsSync(join(record.path, "cache", "unsupervised"))).toBe(true);
});
