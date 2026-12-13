// `quest agent`: start, resume, wait for, and stop headless agents on the user's logged-in account.
//
// One command owns what a spawn would otherwise script again each time: it
// strips the coordinating session's harness variables and credentials, so the
// agent runs on its CLI's own login, and reads the agent's session, reply, and
// outcome. Its own arguments name the harness, worktree, model, effort, and
// permission mode, so a permission classifier reading the call sees the whole
// launch. The turn runs in a detached quest process, so it outlives the command
// that started it: a harness ends a background command after a fixed time, such
// as Claude Code's two hours, and a turn can take longer.
import { type ChildProcess, type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	closeSync,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { constants, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import {
	type Arm,
	type Size,
	type PassedReason,
	type Routing,
	isQuest,
	normalize,
	questBranch,
} from "@kixel-ai/quest-core/core";
import { type AdmissionOptions, admission, processAdmission } from "./admission";
import { processStart } from "./gate";
import { GitError, discoveryEnv, git } from "./git";
import { cancelled, interrupts } from "./interrupt";
import { codexRouted } from "./codex-route";
import { AGY_LIMIT, LIMIT, RETRIED_429 } from "./limit";
import { alive, programCommand, programEnvironment, requireProgram, signalProcess, questExecutable } from "./program";
import { questScope } from "./supervise";
import { saveRouting } from "./routing";
import { MARKER } from "./tracked";
import {
	Busy,
	WORKSPACE,
	Worktrees,
	acquire,
	branchCheckout,
	canonical,
	derivedDefaults,
	mainCheckout,
	save,
	unlock,
	waiting,
	worktreeHome,
	worktreePath,
} from "./worktree";

/** The CLIs that review PRs and run `quest`'s ranked lists. */
export const REVIEW_HARNESSES = ["claude", "codex", "agy"] as const;
export type ReviewHarness = (typeof REVIEW_HARNESSES)[number];

/** The agent CLIs `quest agent` and `quest`'s ranked lists run. */
export const HARNESSES = REVIEW_HARNESSES;
export type HarnessName = ReviewHarness;

/** Everything a launch names on its command line. */
export interface Launch {
	harness: HarnessName;
	model: string;
	effort: string;
	/** Claude Code's `--permission-mode`, Codex's sandbox mode, or Antigravity's `--mode` / `dangerously-skip-permissions`. */
	permissionMode: string;
	worktree: string;
	/** What a start was routed for, which the new session's record carries; absent for a launch no ranking chose. */
	routing?: Routed;
}

/** What a start names of its routing: the size whose list ranked its entry, and its writer A/B arm and cohort. */
export interface Routed {
	size: Size;
	arm: Arm | null;
	cohort: string | null;
}

/** Token counts one `agy` turn reported, counted only where token-max lists no transcript for its session. */
export interface TurnUsage {
	/** Every input token, cached ones included. */
	input: number;
	cached: number;
	output: number;
}

/** One `agy` agent session saved under `<git-common-dir>/quest/agent-agy/`, for `quest usage` and a records flush. */
export interface SavedAgySession {
	session: string;
	cwd: string;
	start: number;
	branch: string | null;
	untracked: TurnUsage & { model: string; effort: string; end: number };
}

/** What an agent run reports when its process exits. */
export interface Result {
	session?: string;
	reply?: string;
	/** Per-turn token counts when the CLI reports them on stdout, as `agy` does. */
	usage?: TurnUsage;
	/** The CLI reported its account's usage limit or credit spent. */
	limited: boolean;
	/**
	 * The CLI reported its login or credential missing or rejected. Codex's reader leaves it unset when the provider
	 * explicitly reported its usage limit or cooldown, which a credential error's pattern elsewhere in the output does
	 * not outweigh.
	 */
	unauthorized: boolean;
	/** The agent reported an error, whatever its exit status. */
	failed: boolean;
}

export type Outcome = "finished" | "failed" | "limited" | "logged-out" | "stopped";

/**
 * Exit statuses: a finished agent exits 0, one at its account's usage limit 3,
 * a logged-out CLI 4, and anything else 1, so a spawn can skip a harness that
 * cannot run.
 */
const EXIT: Record<Outcome, number> = { finished: 0, failed: 1, limited: 3, "logged-out": 4, stopped: 1 };

/** How a CLI's login is restored, and the errors it fails a turn with once the login is gone. */
export interface Login {
	/** The command the user logs in with. */
	command: string;
	/** Matches the CLI's error for a login or credential the API rejected: missing, expired, revoked, or invalid. */
	unauthorized: RegExp;
}

export const LOGINS = {
	// Such as "Not logged in · Please run /login", "Failed to authenticate. API Error: 401 ...",
	// "Invalid API key · ...", or "Login expired · Please run /login".
	claude: {
		command: "claude auth login",
		unauthorized: /API Error: 401|Failed to authenticate|Invalid API key|Please run \/login/,
	},
	// Such as "unexpected status 401 Unauthorized: ..." or "Your access token could not be refreshed
	// because your refresh token was revoked. Please log out and sign in again."
	codex: { command: "codex login", unauthorized: /\b401 Unauthorized\b|sign in again/ },
	// Such as "authentication failed or timed out", once a sign-in it cannot open times out.
	agy: {
		command: "agy",
		unauthorized: /authentication failed or timed out|not logged into Antigravity|Please sign in/,
	},
} as const satisfies Record<HarnessName, Login>;

/** How one agent CLI is launched and read. The prompt always arrives on stdin. */
interface Harness {
	/** Argv for a new session, given a session id to assign where the CLI accepts one. */
	start(launch: Launch, session: string): string[];
	resume(launch: Launch, session: string): string[];
	/** Encode `prompt` for stdin; omitted when the CLI reads raw text. */
	stdin?(prompt: string): string;
	/**
	 * A reader for one run's stdout, fed line by line so a long run is never held in memory. `routed` says whether
	 * the run goes through a gateway or custom provider, if known.
	 */
	reader(routed?: boolean): Reader;
}

interface Reader {
	/** Read one line of stdout, returning the session id if the line announces it, and whether it settles the run. */
	line(line: string): { session?: string; end?: true };
	/** The run's result, given the tail of its stderr. */
	result(stderr: string): Result;
}

function json(line: string): Record<string, unknown> | undefined {
	try {
		const value: unknown = JSON.parse(line);
		return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

const text = (value: unknown) => (typeof value === "string" ? value : undefined);

/** `claude -p --output-format json` prints one result object when the turn ends. */
const claude: Harness = {
	start: (launch, session) => [...claudeFlags(launch), "--session-id", session],
	resume: (launch, session) => [...claudeFlags(launch), "--resume", session],
	reader() {
		let result: Record<string, unknown> | undefined;
		return {
			// The session id is assigned at start, so it is known before any output.
			line(line) {
				const value = json(line);
				if (value?.type === "result") result = value;
				return {};
			},
			result(stderr) {
				const reply = text(result?.result);
				const failure = `${reply ?? ""}\n${stderr}`;
				return {
					session: text(result?.session_id),
					reply,
					limited: LIMIT.test(failure),
					unauthorized: result?.api_error_status === 401 || LOGINS.claude.unauthorized.test(failure),
					failed: result === undefined || result.is_error === true,
				};
			},
		};
	},
};

/**
 * Refuse messages from the person's other Claude Code sessions, and deny the tools to list or send them, so no
 * other session steers an agent and it cannot steer them. `--settings` outranks user settings; only managed
 * settings, or a `refuse` in project or local settings, override it. Needs Claude Code 2.1.224 or later; checked
 * against 2.1.330. A shell can still write to another session's inbox socket: that session closing it is its own setting.
 */
const CLOSED_SESSIONS = JSON.stringify({
	crossSessionInbound: "refuse",
	permissions: { deny: ["SendMessage", "ListAgents"] },
});

function claudeFlags(launch: Launch): string[] {
	return [
		"claude",
		"-p",
		"--output-format",
		"json",
		"--model",
		launch.model,
		"--effort",
		launch.effort,
		"--permission-mode",
		launch.permissionMode,
		"--settings",
		CLOSED_SESSIONS,
	];
}

/** `codex exec --json` streams JSONL events: the thread id first, the reply in the last agent message. */
const codex: Harness = {
	start: (launch) => ["codex", "exec", "--json", ...codexFlags(launch), "-"],
	resume: (launch, session) => ["codex", "exec", "resume", "--json", ...codexFlags(launch), session, "-"],
	reader(routed) {
		let session: string | undefined;
		let reply: string | undefined;
		let error: string | undefined;
		let turnFailed = false;
		let quota = false;
		let throttled = false;
		let unauthorized = false;
		return {
			line(line) {
				const event = json(line);
				if (event === undefined) return {};
				const item = event.item as Record<string, unknown> | undefined;
				if (event.type === "item.completed" && item?.type === "agent_message") reply = text(item.text) ?? reply;
				// Codex also reports retryable stream errors, such as reconnects, as `error`
				// events and keeps the turn going, so only `turn.failed` fails it.
				if (event.type === "turn.failed" || event.type === "error") {
					const failure = event.error as Record<string, unknown> | undefined;
					error = text(failure?.message) ?? text(event.message) ?? "";
					quota ||= LIMIT.test(error);
					unauthorized ||= LOGINS.codex.unauthorized.test(error);
					turnFailed ||= event.type === "turn.failed";
					// Behind a gateway or provider, the first 429 Codex gives up on is the pool's limit, and Codex would next
					// sleep through the pool's Retry-After, which CLIProxyAPI sets to the reset, days away.
					if (routed && RETRIED_429.test(error)) {
						throttled = true;
						turnFailed = true;
						return { end: true };
					}
				}
				if (event.type !== "thread.started") return {};
				session = text(event.thread_id) ?? session;
				return { session };
			},
			result: (stderr) => {
				// A provider's explicit usage limit or cooldown outranks a "401 Unauthorized" elsewhere in the output,
				// as a proxy's 429 may carry; a bare retried 429 does not. The last error settles it first: a limit there,
				// even one quoting a 401, else a credential refusal there, before any earlier attempt's message.
				const last = error ?? "";
				const limit = quota || LIMIT.test(stderr);
				const explicit = LIMIT.test(last) || (limit && !LOGINS.codex.unauthorized.test(last));
				return {
					session,
					// A turn that failed before replying reports why, as `claude -p` does.
					reply: reply ?? error,
					limited: limit || throttled || (routed === true && RETRIED_429.test(stderr)),
					unauthorized: !explicit && (unauthorized || LOGINS.codex.unauthorized.test(stderr)),
					failed: turnFailed || reply === undefined,
				};
			},
		};
	},
};

/** Codex takes effort and sandbox as TOML config values, so only plain words pass. */
function codexFlags(launch: Launch): string[] {
	for (const [name, value] of [
		["effort", launch.effort],
		["permission mode", launch.permissionMode],
	]) {
		if (!/^[\w.-]+$/.test(value)) throw new AgentInputError(`${name} must be a plain word for codex`);
	}
	return [
		"-m",
		launch.model,
		"-c",
		`model_reasoning_effort="${launch.effort}"`,
		"-c",
		`sandbox_mode="${launch.permissionMode}"`,
		"-c",
		'approval_policy="never"',
	];
}

/** The execution modes `agy --mode` accepts, beside `dangerously-skip-permissions`. */
const AGY_MODES = ["accept-edits", "auto", "plan"] as const;

/** `agy -p --input-format stream-json --output-format stream-json` streams events: `init` names the conversation, `step_update` reports usage, `result` ends it. */
const agy: Harness = {
	start: (launch) => agyFlags(launch),
	resume: (launch, session) => [...agyFlags(launch), "--resume", session],
	stdin: (prompt) => `${JSON.stringify({ event: "user", message: { role: "user", content: prompt } })}\n`,
	reader() {
		let session: string | undefined;
		let result: Record<string, unknown> | undefined;
		const steps = new Map<unknown, Record<string, unknown>>();
		const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
		return {
			line(line) {
				const event = json(line);
				if (event === undefined) return {};
				if (event.event === "init") {
					session = text(event.conversation_id) ?? session;
					return { session };
				}
				if (event.event === "result" && typeof event.result === "object" && event.result !== null) {
					result = event.result as Record<string, unknown>;
				}
				const step =
					typeof event.step_update === "object" && event.step_update !== null
						? (event.step_update as Record<string, unknown>)
						: undefined;
				if (step && typeof step.usage === "object" && step.usage !== null) {
					steps.set(step.step_index, step.usage as Record<string, unknown>);
				}
				return {};
			},
			result(stderr) {
				const error = text(result?.error);
				const response = text(result?.response);
				const denied = Array.isArray(result?.denied_actions) && result.denied_actions.length > 0;
				const failure = `${error ?? ""}\n${stderr}`;
				const ok = result !== undefined && result.status === "SUCCESS" && !denied;
				const sum = (key: string) => [...steps.values()].reduce((total, u) => total + count(u[key]), 0);
				const cached = sum("cache_read_tokens");
				// Its input tokens leave out the cached ones; its output tokens include thinking.
				const usage: TurnUsage | undefined =
					steps.size > 0
						? { input: sum("input_tokens") + cached, cached, output: sum("output_tokens") }
						: undefined;
				return {
					session: text(result?.conversation_id) || session,
					reply: ok ? response : (error ?? (response || undefined)),
					...(usage && { usage }),
					limited: AGY_LIMIT.test(failure) || LIMIT.test(failure),
					unauthorized: LOGINS.agy.unauthorized.test(failure),
					failed: !ok,
				};
			},
		};
	},
};

function agyFlags(launch: Launch): string[] {
	const mode =
		launch.permissionMode === "dangerously-skip-permissions"
			? ["--dangerously-skip-permissions"]
			: (AGY_MODES as readonly string[]).includes(launch.permissionMode)
				? ["--mode", launch.permissionMode]
				: undefined;
	if (mode === undefined)
		throw new AgentInputError(
			`permission mode for agy must be one of ${AGY_MODES.join(", ")}, or dangerously-skip-permissions`,
		);
	return [
		"agy",
		"-p",
		"",
		"--input-format",
		"stream-json",
		"--output-format",
		"stream-json",
		"--model",
		launch.model,
		"--effort",
		launch.effort,
		...mode,
	];
}

const HARNESS: Record<HarnessName, Harness> = { claude, codex, agy };

/** A mistake in the arguments or environment, reported as a usage error. */
export class AgentInputError extends Error {}

/**
 * Variables an agent must not inherit: the coordinating session's harness
 * state and credentials, and secret-manager tokens. Without them the agent
 * runs on its CLI's own login rather than as the session's sub-session.
 * A launch from inside a `quest gate` command does not admit the agent's own
 * expensive commands or give them a land check's priority, so the gate's marks
 * are dropped too, with the mbx priority a priority gate sets. Each CLI keeps the
 * user's configuration directory. An Antigravity session hands its commands its
 * language server's address and token, which would put a launched `agy` in that
 * session, and `AGY_` variables route `agy` to a gateway or another account.
 */
const STRIPPED = [
	/^CLAUDE(?!_CONFIG_DIR$)/,
	/^ANTHROPIC/,
	/^CODEX_(?!HOME$)/,
	/^OPENAI_API_KEY$/,
	/^ANTIGRAVITY_/,
	/^AGY_/,
	/^OP_/,
	/^QUEST_GATE_(ADMITTED|PRIORITY|STAGE)$/,
];

/**
 * The user's environment minus `STRIPPED`, for an agent on its CLI's own
 * login. Windows matches variable names case-insensitively, so there
 * `Op_Service_Account_Token` is stripped too.
 */
export function strippedEnvironment(
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
	const normalized = (name: string) => (platform === "win32" ? name.toUpperCase() : name);
	// Inside a priority gate, mbx's priority is the gate's, not the agent's.
	const priority = Object.entries(env).some(
		([name, value]) => normalized(name) === "QUEST_GATE_PRIORITY" && value === "1",
	);
	const stripped = (name: string) =>
		STRIPPED.some((pattern) => pattern.test(normalized(name))) ||
		(priority && normalized(name) === "MBX_SCHEDULER_PRIORITY");
	return Object.fromEntries(Object.entries(env).filter(([name]) => !stripped(name)));
}

/**
 * Per-user state that should not outlive the login: the runtime directory
 * where one exists, otherwise a user-only directory in the per-user (macOS,
 * Windows) or shared (Linux) temporary directory.
 */
export function agentDirectory(env = process.env): string {
	if (env.XDG_RUNTIME_DIR) return join(env.XDG_RUNTIME_DIR, "quest", "agent");
	const uid = process.getuid?.();
	return join(tmpdir(), uid === undefined ? "quest-agent" : `quest-agent-${uid}`);
}

/**
 * Create `dir` readable only by this user, refusing a symlink or a directory
 * someone else owns, either of which another user could control.
 */
export function privateDirectory(dir: string): string {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const stat = lstatSync(dir);
	if (!stat.isDirectory()) throw new Error(`${dir} is a symlink or not a directory`);
	const uid = process.getuid?.();
	if (uid !== undefined) {
		if (stat.uid !== uid) throw new Error(`${dir} belongs to another user`);
		if ((stat.mode & 0o077) !== 0) chmodSync(dir, 0o700);
	}
	return dir;
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 16);

/**
 * One spawn's state: every worktree of a repository shares its agent records.
 * Every command reaches it through here, so each one checks that the state is
 * private before trusting the records in it.
 */
export function spawnDirectory(base: string, worktree: string): string {
	let common: string;
	try {
		common = git(worktree, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
	} catch {
		throw new AgentInputError(`${worktree} is not inside a Git repository`);
	}
	const dir = privateDirectory(join(privateDirectory(base), digest(realpathSync(common))));
	privateDirectory(join(dir, "agents"));
	return dir;
}

function load<T>(path: string): T | undefined {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as T;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

/** A live agent, recorded so `stop` can find it by worktree. */
interface Running {
	/** The `quest agent` process that reports the agent's result. */
	pid: number;
	/** The agent CLI process; unset until it spawns. */
	child?: number;
	worktree: string;
	session?: string;
}

/**
 * Each launch writes only its own record, named for its worktree and run, so
 * no two processes update one file. `stop` asks a run to report itself stopped
 * by creating the record's stop file.
 */
const stopPath = (record: string) => record.replace(/\.json$/, ".stop");

/** The records in `dir`, or only those for `worktree`. */
function records(dir: string, worktree?: string): string[] {
	const agents = join(dir, "agents");
	const prefix = worktree === undefined ? "" : `${digest(worktree)}.`;
	try {
		return readdirSync(agents)
			.filter((name) => name.startsWith(prefix) && name.endsWith(".json"))
			.map((name) => join(agents, name));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

/** Whether `record` belongs to a live launch; a dead launch's record and stop file are removed. */
function live(record: string): Running | undefined {
	const running = load<Running>(record);
	if (running !== undefined && alive(running.pid)) return running;
	rmSync(stopPath(record), { force: true });
	rmSync(record, { force: true });
	return undefined;
}

/**
 * Claim `worktree` for this launch. It records itself before looking for
 * other launches, so of two concurrent launches at least one sees the other
 * and refuses; neither ever runs alongside the other.
 */
function claim(dir: string, worktree: string): string {
	const record = join(dir, "agents", `${digest(worktree)}.${randomUUID()}.json`);
	save(record, { pid: process.pid, worktree } satisfies Running);
	// `stop --all` marks the spawn as ending before it lists the records, so a
	// launch it does not list sees the mark here and never starts.
	const ending = load<number>(endingPath(dir));
	if (ending !== undefined && alive(ending)) {
		rmSync(record, { force: true });
		throw new Error("the spawn is ending; `quest agent stop --all` is running");
	}
	if (records(dir, worktree).some((other) => other !== record && live(other) !== undefined)) {
		rmSync(record, { force: true });
		throw new Error(`an agent is already running in ${worktree}; stop it with \`quest agent stop\``);
	}
	return record;
}

/** Holds the pid of a running `stop --all`. */
const endingPath = (dir: string) => join(dir, "ending");

export interface AgentDependencies {
	env: NodeJS.ProcessEnv;
	/** The state directory, normally `agentDirectory()`. */
	base: string;
	stdout(text: string): void;
	stderr(text: string): void;
	/** Claim one slot, returning false if a non-blocking attempt finds the host busy. */
	admit(signal: AbortSignal, notice: (text: string) => void, options: AdmissionOptions): Promise<boolean>;
	/** Whether a stop ended the launch before its agent started; a detached run checks its run directory. */
	cancelled?(): boolean;
	/** The files the running quest executes from, as `Output.entry` names them, for the detached run. */
	entry?: string[];
	/** Queues an untracked `agy` agent session for a records flush; must not throw. */
	queue?(session: {
		harness: "agy";
		session: string;
		cwd: string;
		start: number;
		pull: null;
		branch: string;
		untracked: SavedAgySession["untracked"];
	}): void;
	/** Starts a records flush if one is requested, as a hook's may have been killed with the turn; must not throw. */
	flush?(): void;
}

export const processDependencies = (
	out: Pick<AgentDependencies, "stdout" | "stderr">,
	entry?: string[],
	queue?: AgentDependencies["queue"],
	flush?: AgentDependencies["flush"],
): AgentDependencies => ({
	env: process.env,
	base: agentDirectory(),
	entry,
	...(queue && { queue }),
	...(flush && { flush }),
	...out,
	// A launch strips the gate's marks from the agent's environment (see `strippedEnvironment`), so its builds
	// run in a scope of their own; a standalone `admit` is for a sub-agent that inherits this process's.
	admit: (signal, notice, options) =>
		admission.admit(
			processAdmission(options.held === undefined ? process.env : strippedEnvironment(process.env), notice),
			signal,
			options,
		),
});

/**
 * Admit one agent before it starts, for `quest agent admit` and every launch. Returns undefined once
 * admitted, 3 if busy, or the signal's exit status when interrupted while waiting.
 */
export async function admitAgent(deps: AgentDependencies, options: AdmissionOptions): Promise<number | undefined> {
	const cancel = interrupts();
	try {
		const admitted = await deps.admit(cancel.signal, (text) => deps.stderr(`quest: ${text}\n`), options);
		return admitted ? undefined : 3;
	} catch (error) {
		if (cancel.signal.aborted) return cancelled(cancel.signal);
		throw error;
	} finally {
		cancel.close();
	}
}

/** How much of an agent's output is kept for diagnostics; the rest is read as it streams. */
const TAIL = 64 * 1024;
const tail = (value: string) => (value.length > TAIL ? value.slice(-TAIL) : value);

/** The longest line of agent output read; a longer one is dropped rather than held. */
export const LINE_LIMIT = 16 * 1024 * 1024;

/**
 * Split a stream into lines for `read`, dropping any line longer than `limit`
 * instead of holding it. `end` returns how many lines were dropped.
 */
export function boundedLines(limit: number, read: (line: string) => void) {
	let line = "";
	let dropping = false;
	let dropped = 0;
	return {
		data(chunk: string) {
			const lines = (line + chunk).split("\n");
			line = lines.pop()!;
			for (const complete of lines) {
				if (dropping) dropping = false;
				else if (complete.length > limit) dropped++;
				else read(complete);
			}
			if (line.length > limit) {
				if (!dropping) dropped++;
				dropping = true;
				line = "";
			}
		},
		end(): number {
			if (!dropping) read(line);
			return dropped;
		},
	};
}

/**
 * Check a launch before any agent state is written: its options, worktree, the Codex checkout's ownership and
 * supervision, and the agent CLI, found on PATH, never in the worktree. Returns what running it needs.
 */
async function prepare(launch: Launch, session: string | undefined, deps: AgentDependencies) {
	let worktree: string;
	try {
		worktree = realpathSync(launch.worktree);
		if (!statSync(worktree).isDirectory()) throw new Error();
	} catch {
		throw new AgentInputError(`${launch.worktree} is not a directory`);
	}
	const checkouts = launch.harness === "codex" ? new Worktrees(worktreeHome(deps.env)) : undefined;
	let checkout: string | undefined;
	if (checkouts) {
		checkouts.check();
		const root = checkoutRoot(worktree);
		// Another checkout's creation holds the registry briefly, as a `--quest` batch does between its turns.
		checkout = root === undefined ? undefined : (await waiting(() => checkouts.registered(root)))?.id;
		if (checkout === undefined)
			throw new AgentInputError(
				`Codex requires a registered Quest checkout; create it with \`quest worktree create\`: ${worktree}`,
			);
	}
	const harness = HARNESS[launch.harness];
	const id = session ?? randomUUID();
	const [name, ...args] = session === undefined ? harness.start(launch, id) : harness.resume(launch, id);
	try {
		requireProgram(name!, deps.env);
	} catch (error) {
		if (session === undefined) passOver(launch, worktree, deps, "missing");
		throw error;
	}
	return { worktree, checkouts, checkout, id, name: name!, args };
}

/**
 * The canonical top level of the Git checkout holding `worktree`, which a launch below a nested quest root works
 * inside; undefined outside any checkout.
 */
function checkoutRoot(worktree: string): string | undefined {
	try {
		return canonical(git(worktree, ["rev-parse", "--show-toplevel"]));
	} catch (error) {
		if (error instanceof GitError) return undefined;
		throw error;
	}
}

/**
 * Where the entries a worktree's starts fell past wait for the start that runs: each routed start whose CLI was missing,
 * or whose session was logged out or at its usage limit, in the order they fell, cleared once a turn there finishes.
 */
const passedPath = (deps: AgentDependencies, worktree: string) =>
	join(spawnDirectory(deps.base, worktree), "passed", `${digest(worktree)}.json`);

type Passed = Routing["passed"][number];

/** The branch `worktree` has checked out, or null when its HEAD is detached. */
function branchOf(worktree: string): string | null {
	try {
		return git(worktree, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
	} catch {
		return null;
	}
}

/** Where a clone keeps `agy` agent sessions' token usage, under its common Git directory. */
const agySessionsDir = (root: string) =>
	join(git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]), "quest", "agent-agy");

/** Record or accumulate one `agy` turn's token spend for `session` in `worktree`. */
function recordAgySession(
	worktree: string,
	launch: Launch,
	session: string,
	start: number,
	end: number,
	usage: TurnUsage | undefined,
): SavedAgySession {
	const dir = agySessionsDir(worktree);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const path = join(dir, `${digest(session)}.json`);
	const prior = load<SavedAgySession>(path);
	const branch = branchOf(worktree) ?? prior?.branch ?? null;
	const kept: SavedAgySession = {
		session,
		cwd: prior?.cwd ?? worktree,
		start: prior?.start ?? start,
		branch,
		untracked: {
			model: launch.model,
			effort: launch.effort,
			input: (prior?.untracked.input ?? 0) + (usage?.input ?? 0),
			cached: (prior?.untracked.cached ?? 0) + (usage?.cached ?? 0),
			output: (prior?.untracked.output ?? 0) + (usage?.output ?? 0),
			end: Math.max(prior?.untracked.end ?? start, end),
		},
	};
	save(path, kept);
	return kept;
}

/** The `agy` agent sessions saved in the clone at `root` that ended since `since`, epoch ms. */
export function savedAgySessions(root: string, since: number): SavedAgySession[] {
	const dir = agySessionsDir(root);
	let names: string[];
	try {
		names = readdirSync(dir).filter((name) => name.endsWith(".json"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const found: SavedAgySession[] = [];
	for (const name of names) {
		const kept = load<SavedAgySession>(join(dir, name));
		if (kept && kept.untracked.end >= since) found.push(kept);
	}
	return found;
}

/**
 * The entries routed starts of `size` in `worktree`'s current branch fell past, or none: a start ranked for another
 * size, as a quest dispatched again after it was resized, follows another ranking, and a start on another branch,
 * as another quest in a reused checkout, is another dispatch, so each starts afresh. The branch is read when an entry
 * falls, so a session that claimed its quest before falling leaves it to the next start on that claim.
 */
function passedOver(deps: AgentDependencies, worktree: string, size: Size): Passed[] {
	const kept = load<{ size: Size; branch: string | null; passed: Passed[] }>(passedPath(deps, worktree));
	return kept?.size === size && kept.branch === branchOf(worktree) ? kept.passed : [];
}

/** Record that a routed start in `worktree` fell past its entry, for `reason`. */
function passOver(launch: Launch, worktree: string, deps: AgentDependencies, reason: PassedReason): void {
	if (launch.routing === undefined) return;
	const path = passedPath(deps, worktree);
	const entry = { harness: launch.harness, model: launch.model, effort: launch.effort };
	// An entry that falls again keeps its first place in the ranking's order, with its latest reason.
	const fell = passedOver(deps, worktree, launch.routing.size);
	const at = fell.findIndex((each) => sameRouted(each, entry));
	const kept =
		at === -1 ? [...fell, { ...entry, reason }] : fell.map((each, i) => (i === at ? { ...entry, reason } : each));
	mkdirSync(join(spawnDirectory(deps.base, worktree), "passed"), { recursive: true, mode: 0o700 });
	save(path, { size: launch.routing.size, branch: branchOf(worktree), passed: kept });
}

const sameRouted = (a: Omit<Passed, "reason">, b: Omit<Passed, "reason">) =>
	a.harness === b.harness && a.model === b.model && a.effort === b.effort;

/**
 * The routing of a start's new session: its entry, and those starts in its worktree fell past before it. Starts fall
 * down a ranking in order, so when its own entry fell before, only the entries that fell ahead of it rank above it.
 */
function routingOf(launch: Launch & { routing: Routed }, worktree: string, deps: AgentDependencies): Routing {
	const picked = { harness: launch.harness, model: launch.model, effort: launch.effort };
	const fell = passedOver(deps, worktree, launch.routing.size);
	const at = fell.findIndex((each) => sameRouted(each, picked));
	return { ...launch.routing, picked, passed: at === -1 ? fell : fell.slice(0, at) };
}

/**
 * Run one agent turn in the foreground, once the host can carry it
 * (see `admitAgent`): a new session with `prompt`, or
 * `session` resumed with it. Prints the session id as soon as it is known,
 * then the outcome and final reply. Returns the exit status.
 */
export async function runAgent(
	launch: Launch,
	prompt: string,
	session: string | undefined,
	deps: AgentDependencies,
): Promise<number> {
	const { worktree, checkouts, checkout, id, name, args } = await prepare(launch, session, deps);
	const harness = HARNESS[launch.harness];
	const dir = spawnDirectory(deps.base, worktree);
	// Waited out before the worktree is claimed, so a queued launch holds nothing.
	const refused = await admitAgent(deps, { held: process.pid });
	if (refused !== undefined) return refused;
	// Found again once admitted: `which` returns the file PATH named, which a launcher update during a long wait
	// may have replaced.
	const program = requireProgram(name, deps.env);
	const command = checkouts ? undefined : programCommand(program, args, deps.env);

	const reader = harness.reader(launch.harness === "codex" ? codexRouted(deps.env, codexFlags(launch)) : undefined);
	// Claude Code takes the id this command assigns; Codex announces its own.
	const known = launch.harness === "claude" ? id : session;
	const record = claim(dir, worktree);
	// A stop that found the launch queued for admission ends it here, before the agent starts.
	if (deps.cancelled?.()) {
		rmSync(record, { force: true });
		deps.stdout("outcome stopped\n");
		return EXIT.stopped;
	}
	const state: Running = { pid: process.pid, worktree };

	let child: ChildProcess | undefined;
	// On Windows the agent may run under a batch shim, so its whole tree is ended.
	const terminate = (signal: NodeJS.Signals) => {
		if (process.platform !== "win32") child?.kill(signal);
		else if (child?.pid !== undefined) {
			try {
				signalProcess(child.pid, signal, deps.env);
			} catch (error) {
				deps.stderr(`quest: ${(error as Error).message}\n`);
			}
		}
	};
	// An agent whose record cannot be saved, for example because `stop --all`
	// deleted the state, could not be stopped, so it is killed.
	let lost: unknown;
	let dropped = 0;
	const update = () => {
		try {
			save(record, state);
		} catch (error) {
			lost ??= error;
			terminate("SIGKILL");
		}
	};
	const routing =
		session === undefined && launch.routing
			? routingOf({ ...launch, routing: launch.routing }, worktree, deps)
			: undefined;
	const announce = (value: string | undefined) => {
		if (value === undefined || value === state.session) return;
		state.session = value;
		update();
		deps.stdout(`session ${value}\n`);
		// Its record is still sent without it, so the agent keeps running.
		if (routing !== undefined)
			try {
				saveRouting(deps.env, launch.harness, value, routing);
			} catch (error) {
				deps.stderr(`quest: cannot keep this session's routing: ${(error as Error).message}\n`);
			}
	};

	// A line that settles the run stops the agent as `stop` does, killing it after the grace period.
	let killing: ReturnType<typeof setTimeout> | undefined;
	const settle = () => {
		if (killing !== undefined) return;
		terminate("SIGTERM");
		killing = setTimeout(() => terminate("SIGKILL"), STOP_GRACE_MS);
	};

	const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
	let interrupted = 0;
	const forward = (signal: (typeof signals)[number]) => {
		interrupted ||= 128 + constants.signals[signal];
		terminate(signal);
	};
	const handlers = signals.map((name) => [name, () => forward(name)] as const);
	for (const [name, handler] of handlers) process.on(name, handler);
	const startedAt = Date.now();
	try {
		let managed: { worktrees: Worktrees; id: string; keep?: readonly string[] } | undefined =
			checkouts !== undefined ? { worktrees: checkouts, id: checkout! } : undefined;
		const root = checkoutRoot(worktree);
		if (managed === undefined && root !== undefined && worktreePath(root, deps.env) !== null) {
			const worktrees = new Worktrees(worktreeHome(deps.env));
			let canSupervise = false;
			try {
				worktrees.check();
				canSupervise = true;
			} catch {
				// Hosts without worktree supervision run claude/agy directly without automatic pruning.
			}
			if (canSupervise) {
				const owned = await waiting(() => worktrees.registered(root));
				// Leave Claude Code session checkouts to SessionStart/SessionEnd so hooks keep the reinstall notice.
				if (owned && !(launch.harness === "claude" && owned.sessions !== undefined)) {
					managed = { worktrees, id: owned.id, keep: [WORKSPACE] };
				}
			}
		}
		let supervised: Promise<{ code: number; failure?: string }> | undefined;
		const { code, stdout, stderr } = await new Promise<{ code: number; stdout: string; stderr: string }>(
			(resolve, reject) => {
				const connect = (agent: ChildProcessWithoutNullStreams) => {
					child = agent;
					state.child = agent.pid;
					update();
					announce(known);
					let out = "";
					let err = "";
					const lines = boundedLines(LINE_LIMIT, (line) => {
						const read = reader.line(line);
						announce(read.session);
						if (read.end) settle();
					});
					agent.stdout.setEncoding("utf8").on("data", (chunk: string) => {
						out = tail(out + chunk);
						lines.data(chunk);
					});
					agent.stdout.once("end", () => {
						dropped = lines.end();
					});
					agent.stderr.setEncoding("utf8").on("data", (chunk: string) => {
						err = tail(err + chunk);
						deps.stderr(chunk);
					});
					agent.stdin.on("error", () => {}); // An agent that exits early closes its stdin.
					agent.stdin.end(harness.stdin ? harness.stdin(prompt) : prompt);
					agent.once("error", (error: NodeJS.ErrnoException) =>
						reject(error.code === "ENOENT" ? new Error(`${name} is not installed`) : error),
					);
					agent.once("close", (status, signal) =>
						resolve({
							code: status ?? (signal ? 128 + constants.signals[signal] : 1),
							stdout: out,
							stderr: err,
						}),
					);
				};
				// The agent works in its own checkout, so a location inherited from a Git hook would name the wrong one.
				const env = discoveryEnv(programEnvironment(strippedEnvironment(deps.env)));
				if (managed !== undefined) {
					supervised = managed.worktrees.run(managed.id, [program, ...args], {
						env,
						spawned: connect,
						keep: managed.keep,
						directory: worktree,
					});
					supervised.catch(reject);
				} else {
					connect(
						spawn(command!.file, command!.args, {
							cwd: worktree,
							env,
							stdio: ["pipe", "pipe", "pipe"],
							windowsVerbatimArguments: command!.windowsVerbatimArguments,
						}),
					);
				}
			},
		);
		const released = await supervised;
		if (released?.failure) throw new Error(released.failure);
		if (lost !== undefined) throw lost;
		const exitCode = released?.code ?? code;
		const result = reader.result(stderr);
		announce(result.session);
		// A finished turn is never limited or logged out, even if its reply mentions either.
		const outcome: Outcome =
			interrupted || existsSync(stopPath(record))
				? "stopped"
				: exitCode === 0 && !result.failed
					? "finished"
					: result.unauthorized
						? "logged-out"
						: result.limited
							? "limited"
							: "failed";
		if (
			launch.harness === "agy" &&
			state.session !== undefined &&
			(result.usage !== undefined || outcome === "finished")
		) {
			try {
				const kept = recordAgySession(worktree, launch, state.session, startedAt, Date.now(), result.usage);
				if (kept.branch !== null) {
					deps.queue?.({
						harness: "agy",
						session: kept.session,
						cwd: kept.cwd,
						start: kept.start,
						pull: null,
						branch: kept.branch,
						untracked: kept.untracked,
					});
				}
			} catch (error) {
				deps.stderr(`quest: cannot keep agy session usage: ${(error as Error).message}\n`);
			}
		}
		// From outside the turn's process scope, whose teardown kills a flush its hooks started while it waited out
		// the interval between passes.
		deps.flush?.();
		if (dropped > 0) {
			deps.stderr(`quest: dropped ${dropped} line(s) of ${name} output over ${LINE_LIMIT} characters\n`);
		}
		if (outcome === "failed" && result.reply === undefined && stdout.trim() !== "") {
			deps.stderr(`quest: ${name} printed no result; its output ended with:\n${stdout}\n`);
		}
		if (outcome === "logged-out")
			deps.stderr(`quest: ${name} is logged out; run \`${LOGINS[launch.harness].command}\`\n`);
		// A routed start that could not run passes its entry to the next start in the worktree. Any turn there that
		// finishes, a resume included, settles them; a failed or stopped one leaves them for the start that follows.
		if (routing !== undefined && (outcome === "logged-out" || outcome === "limited"))
			passOver(launch, worktree, deps, outcome);
		if (outcome === "finished") rmSync(passedPath(deps, worktree), { force: true });
		deps.stdout(`outcome ${outcome}\n`);
		if (result.reply !== undefined) deps.stdout(`\n${result.reply}\n`);
		return interrupted || EXIT[outcome];
	} finally {
		clearTimeout(killing);
		for (const [name, handler] of handlers) process.off(name, handler);
		rmSync(stopPath(record), { force: true });
		rmSync(record, { force: true });
	}
}

/** How long a stopped agent has to exit before it is killed. */
export const STOP_GRACE_MS = 10_000;

/** Stop the agent running in `worktree`, waiting until its `quest agent` process has reported. */
export async function stopAgent(worktree: string, deps: AgentDependencies): Promise<void> {
	let path: string;
	try {
		path = realpathSync(worktree);
	} catch {
		throw new AgentInputError(`${worktree} is not a directory`);
	}
	const dir = spawnDirectory(deps.base, path);
	let stopped = false;
	for (const record of records(dir, path)) stopped = (await stopRecord(record, deps)) || stopped;
	stopped = (await stopRuns(dir, path, deps)) || stopped;
	if (!stopped) deps.stdout("no agent running\n");
}

/**
 * Stop the runs of `worktree`, or of every worktree, still running once their agents stopped: a run whose agent
 * reported is only saving its exit, and one queued for admission ends when signalled. Returns whether any was queued.
 */
async function stopRuns(dir: string, worktree: string | undefined, deps: AgentDependencies): Promise<boolean> {
	let queued = false;
	for (const run of runs(dir, worktree)) {
		const runner = load<Runner>(join(run, "runner"));
		if (runner === undefined || runState(run) !== "running") continue;
		// Names this stop, so a wait that sees the runner die first leaves the outcome to it.
		save(join(run, "stop"), runnerOf(process.pid));
		// A run whose agent already reported has printed its outcome and only saves its exit.
		if (!read(join(run, "out")).includes("outcome ")) {
			queued = true;
			signalProcess(runner.pid, "SIGTERM", deps.env);
			deps.stdout(`stopped ${load<Turn>(join(run, "turn.json"))?.launch.worktree ?? run} before it started\n`);
		}
		const deadline = Date.now() + STOP_GRACE_MS;
		let killed = false;
		while (runState(run) === "running") {
			if (!killed && Date.now() > deadline) {
				signalProcess(runner.pid, "SIGKILL", deps.env);
				killed = true;
			}
			await sleep(POLL_MS);
		}
		// A runner killed before it saved its exit, as Windows ends every signalled process at once, is recorded here.
		if (runState(run) === "lost") {
			if (!read(join(run, "out")).includes("outcome ")) appendFileSync(join(run, "out"), "outcome stopped\n");
			save(join(run, "exit"), EXIT.stopped);
		}
	}
	return queued;
}

/** Stop the launch that wrote `record`, returning false if it is no longer running. */
async function stopRecord(record: string, deps: AgentDependencies): Promise<boolean> {
	let running = live(record);
	// A launch records its agent's pid just after claiming the worktree.
	while (running !== undefined && running.child === undefined) {
		await sleep(100);
		running = live(record);
	}
	if (running?.child === undefined) return false;
	writeFileSync(stopPath(record), "");
	const { pid, worktree } = running;
	const child = running.child;
	// Signal the agent CLI, never the reporting process, which then prints the
	// stopped outcome and removes its record.
	const signal = (name: NodeJS.Signals) => signalProcess(child, name, deps.env);
	signal("SIGTERM");
	const deadline = Date.now() + STOP_GRACE_MS;
	let killed = false;
	let session = running.session;
	for (let current: Running | undefined = running; current !== undefined && alive(pid); current = load(record)) {
		session = current.session ?? session;
		if (!killed && Date.now() > deadline) {
			signal("SIGKILL");
			killed = true;
		}
		await sleep(100);
	}
	live(record);
	deps.stdout(`stopped ${worktree}${session ? ` session ${session}` : ""}\n`);
	return true;
}

/** End the spawn for the repository holding `root`: stop every agent, then delete its state. */
export async function stopAll(root: string, deps: AgentDependencies): Promise<void> {
	const dir = spawnDirectory(deps.base, root);
	save(endingPath(dir), process.pid);
	let stopped = false;
	for (const record of records(dir)) stopped = (await stopRecord(record, deps)) || stopped;
	stopped = (await stopRuns(dir, undefined, deps)) || stopped;
	await waitersRead(dir);
	rmSync(dir, { recursive: true, force: true });
	if (!stopped) deps.stdout("no agent running\n");
}

/**
 * Wait until no live `quest agent wait` still follows a run in `dir`, so each reads the outcome before the run is
 * deleted. A wait polls, so it can be a poll behind the exit; one stuck longer than the stop grace loses the run.
 */
async function waitersRead(dir: string): Promise<void> {
	const deadline = Date.now() + STOP_GRACE_MS;
	const following = (path: string) => {
		try {
			const waiter = load<Runner>(path);
			return (
				waiter !== undefined &&
				alive(waiter.pid) &&
				(waiter.start === undefined || processStart(waiter.pid) === waiter.start)
			);
		} catch (error) {
			// Windows can fail a read of a file its wait is removing; one gone since has finished.
			if (existsSync(path)) throw error;
			return false;
		}
	};
	// A launch may retire a run between the listing and the check, carrying its waiters along, so both names count.
	const followed = (run: string) =>
		[run, `${run}${RETIRED}`].some((path) =>
			entries(path).some(
				(name) => name.startsWith(WAITER) && name.endsWith(".json") && following(join(path, name)),
			),
		);
	const listed = () => [...runs(dir), ...runs(dir, undefined, true).map((run) => run.slice(0, -RETIRED.length))];
	while (listed().some(followed) && Date.now() < deadline) await sleep(POLL_MS);
}

/** The names in `dir`, or none once it is gone. */
function entries(dir: string): string[] {
	try {
		return readdirSync(dir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

/** The prefix of the file each `quest agent wait` keeps in the run it follows, naming its process. */
const WAITER = "wait.";

/** What a detached run reads: the launch, its prompt or message, the session it resumes, and when it was started. */
interface Turn {
	launch: Launch;
	prompt: string;
	session?: string;
	at: number;
}

/** The process running a turn, with its start time where the host reports one, so a reused pid never passes for it. */
interface Runner {
	pid: number;
	start?: string;
}

const runnerOf = (pid: number): Runner => ({ pid, start: processStart(pid) });

/**
 * Where the host reports no start time, as on Windows, a runner touches its `runner` file this often, so a pid
 * reused after it died without saving its exit stops passing for it once the file goes stale.
 */
const HEARTBEAT_MS = 15_000;
const STALE_MS = 4 * HEARTBEAT_MS;

/** Whether `runner`, saved at `path`, still runs; `checked` skips the start time a caller already compared. */
function lives(runner: Runner, path: string, checked = false): boolean {
	if (!alive(runner.pid)) return false;
	if (runner.start !== undefined) return checked || processStart(runner.pid) === runner.start;
	try {
		return Date.now() - statSync(path).mtimeMs < STALE_MS;
	} catch {
		return false;
	}
}

/** How often wait and stop look at a detached run, as stop looks at a record. */
const POLL_MS = 100;

/** The suffix of a worktree's previous run, kept so a wait already following it still reads its outcome. */
const RETIRED = ".retired";

/**
 * The run directories of `worktree`, or of every worktree: each start or resume keeps one, named for its worktree
 * and run, holding `turn.json`, the `runner` running it, its `out` and `err`, and its `exit` status once it ends.
 * The next start or resume in the worktree retires it, replacing the run retired before.
 */
function runs(dir: string, worktree?: string, retired = false): string[] {
	const parent = join(dir, "runs");
	const prefix = worktree === undefined ? "" : `${digest(worktree)}.`;
	try {
		return readdirSync(parent)
			.filter((name) => !name.startsWith(".") && name.startsWith(prefix) && name.endsWith(RETIRED) === retired)
			.map((name) => join(parent, name));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

/** A run's exit status once it ended, `running` while its runner lives, else `lost`. */
function runState(run: string): { code: number } | "running" | "lost" {
	const exit = () => load<number>(join(run, "exit"));
	const code = exit();
	if (code !== undefined) return { code };
	const runner = load<Runner>(join(run, "runner"));
	if (runner !== undefined && lives(runner, join(run, "runner"))) return "running";
	// The run may have ended between the two reads.
	const late = exit();
	return late === undefined ? "lost" : { code: late };
}

const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");

/** The last `TAIL` characters of a run's stderr, which may have grown through a long turn, read without the rest. */
function stderrTail(path: string): string {
	const fd = openSync(path, "r");
	try {
		const size = fstatSync(fd).size;
		const buffer = Buffer.alloc(Math.min(size, TAIL));
		readSync(fd, buffer, 0, buffer.length, size - buffer.length);
		const text = buffer.toString("utf8");
		return size > TAIL ? `quest: earlier agent stderr dropped\n${text.slice(text.indexOf("\n") + 1)}` : text;
	} finally {
		closeSync(fd);
	}
}

/** `value` as one shell word. */
const shellWord = (value: string) => (/^[\w./:@%+=-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`);

/** The process that runs a turn detached, held in an object so a test can replace it. */
export const runner = {
	/** Whether a quest gate or worktree run holds this process: it ends every process in its scope with its command. */
	enclosed: (env: NodeJS.ProcessEnv) =>
		env.QUEST_GATE_ADMITTED === "1" ||
		// macOS tracks a worktree run's processes by the variable they inherit, Linux by its scope.
		Boolean(env[MARKER]) ||
		(process.platform === "linux" && questScope() !== undefined),
	/** Start `quest agent run <run>` in a process of its own, returning its pid. */
	detach(run: string, deps: AgentDependencies): number {
		const self = questExecutable(deps.entry ?? [process.argv[1] ?? "", process.execPath]);
		// The run's own failures, such as a crash, land beside the agent's stderr.
		const err = openSync(join(run, "err"), "a", 0o600);
		try {
			const child = spawn(self[0]!, [...self.slice(1), "agent", "run", run], {
				detached: true,
				stdio: ["ignore", "ignore", err],
				windowsHide: true,
			});
			child.once("error", () => {}); // Reported below: a process that never started has no pid.
			if (child.pid === undefined) throw new Error(`cannot start ${self[0]} to run the agent`);
			child.unref();
			return child.pid;
		} finally {
			closeSync(err);
		}
	},
};

/**
 * Queue an agent turn, as `runAgent` runs it, in a detached process that outlives this one, and return at once:
 * `waitAgent` reports the session and outcome. A launch that cannot run is refused before anything is written.
 */
export async function startAgent(
	launch: Launch,
	prompt: string,
	session: string | undefined,
	deps: AgentDependencies,
): Promise<number> {
	if (runner.enclosed(deps.env))
		throw new AgentInputError(
			"a quest gate or worktree run around this command would end the agent with it; start it outside them",
		);
	// The run checks again once admitted.
	const { worktree } = await prepare(launch, session, deps);
	const dir = spawnDirectory(deps.base, worktree);
	const parent = privateDirectory(join(dir, "runs"));
	const release = reserve(parent, worktree);
	try {
		queue(parent, dir, worktree, launch, prompt, session, deps);
	} finally {
		release();
	}
	deps.stdout(`queued; \`quest agent wait ${shellWord(launch.worktree)}\` reports its session and outcome\n`);
	return 0;
}

/**
 * Whether a `quest agent` turn is queued or running in `checkout` or below it. A finished turn holds nothing:
 * `agent wait` reads its record even once the checkout is gone.
 */
export function agentHeld(checkout: string, env: NodeJS.ProcessEnv = process.env): boolean {
	// A checkout that is gone holds nothing, so pruning drops its record.
	if (!existsSync(checkout)) return false;
	const root = realpathSync(checkout);
	let dir: string;
	try {
		dir = spawnDirectory(agentDirectory(env), root);
	} catch (error) {
		if (error instanceof AgentInputError) return false;
		throw error;
	}
	return runs(dir).some((run) => {
		const at = load<Turn>(join(run, "turn.json"))?.launch.worktree;
		return at !== undefined && (at === root || at.startsWith(root + sep)) && runState(run) === "running";
	});
}

/** The canonical path a removed directory had: its nearest existing ancestor resolved, with the rest appended. */
function gonePath(path: string): string {
	const absolute = resolve(path);
	const parent = dirname(absolute);
	if (parent === absolute) return absolute;
	return join(existsSync(parent) ? realpathSync(parent) : gonePath(parent), basename(absolute));
}

/** How each harness invokes an installed skill in a prompt. */
const SKILL_PREFIX: Record<HarnessName, string> = { claude: "/", codex: "$", agy: "/" };

/**
 * Queue `/quest-start <quest>` for each quest in the given order, each in its own quest worktree checked out at
 * origin's default branch as last fetched, so a coordinator dispatches a batch with one command. Every path is
 * checked at that revision, and refused when its checkout already exists, before any worktree is made; below a
 * nested quest root each agent starts at the same place. The first creation or start that fails stops the batch, leaving the turns
 * already queued running. Worktree creation enforces the free-disk floor, pruning when short, and each queued
 * turn waits for host admission.
 */
export async function startQuests(
	launch: Omit<Launch, "worktree">,
	quests: string[],
	root: string,
	worktrees: Worktrees,
	deps: AgentDependencies,
): Promise<number> {
	if (runner.enclosed(deps.env))
		throw new AgentInputError(
			"a quest gate or worktree run around this command would end the agent with it; start it outside them",
		);
	const paths = [...new Set(quests.map((quest) => normalize(quest)))];
	const main = mainCheckout(root);
	let ref: string;
	try {
		ref = git(main, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/HEAD^{commit}"]);
	} catch {
		throw new AgentInputError("origin has no default branch fetched; run `git remote set-head origin --auto`");
	}
	// A quest tree below the repository root is found at the same place in each new checkout.
	const prefix = git(root, ["rev-parse", "--show-prefix"]);
	const checkouts = paths.map((path) => {
		let type = "";
		try {
			type = git(main, ["cat-file", "-t", `${ref}:${prefix}${path}`]);
		} catch {
			// Missing at the revision the checkouts start from.
		}
		if (!path.startsWith("quest/") || !isQuest(path) || type !== "blob")
			throw new AgentInputError(`not a quest file at origin's default branch: ${prefix}${path}`);
		return { path, name: branchCheckout(questBranch(path)) };
	});
	for (const { name } of checkouts)
		if (await waiting(() => worktrees.registered(join(main, ".worktrees", name))))
			throw new AgentInputError(
				`a checkout for this quest already exists at ${join(main, ".worktrees", name)}; start in it with <worktree> <prompt>, or remove it first`,
			);
	const { reserve, scratch } = derivedDefaults(main);
	for (const { path, name } of checkouts) {
		const created = await worktrees.create(main, name, reserve, ref, scratch);
		deps.stdout(`${path}: `);
		const worktree = join(created.path, prefix);
		await startAgent(
			{ ...launch, worktree },
			`${SKILL_PREFIX[launch.harness]}quest-start ${path}`,
			undefined,
			deps,
		);
	}
	return 0;
}

/**
 * Hold the worktree's launch lock in `parent` until the returned release, so of two concurrent starts only one
 * queues a turn. It is the worktree registry's lock, which reclaims a dead holder's lock without ever removing a
 * later holder's.
 */
function reserve(parent: string, worktree: string): () => void {
	const lock = join(parent, `.${digest(worktree)}.lock`);
	let token: string;
	try {
		token = acquire(lock, "agent launch");
	} catch (error) {
		if (error instanceof Busy) throw new Error(`an agent is already starting in ${worktree}`);
		throw error;
	}
	return () => unlock(lock, token);
}

/** Retire the worktree's last run and queue the turn, under the launch lock. */
function queue(
	parent: string,
	dir: string,
	worktree: string,
	launch: Launch,
	prompt: string,
	session: string | undefined,
	deps: AgentDependencies,
): void {
	const previous = runs(dir, worktree);
	if (previous.some((run) => runState(run) === "running"))
		throw new Error(`an agent is already running in ${worktree}; stop it with \`quest agent stop\``);
	for (const old of runs(dir, worktree, true)) rmSync(old, { recursive: true, force: true });
	for (const run of previous) renameSync(run, `${run}${RETIRED}`);
	// Built under a name no listing matches, so no run is ever seen without a live runner: this process holds it
	// until the detached one takes over.
	const staging = join(parent, `.${randomUUID()}`);
	mkdirSync(staging, { mode: 0o700 });
	save(join(staging, "runner"), runnerOf(process.pid));
	save(join(staging, "turn.json"), {
		launch: { ...launch, worktree },
		prompt,
		session,
		at: Date.now(),
	} satisfies Turn);
	const run = join(parent, `${digest(worktree)}.${randomUUID()}`);
	renameSync(staging, run);
	save(join(run, "runner"), runnerOf(runner.detach(run, deps)));
}

/** Run the turn a start or resume left in `run`, recording its output and exit status there. */
export async function runTurn(run: string, deps: AgentDependencies): Promise<number> {
	const turn = load<Turn>(join(run, "turn.json"));
	if (turn === undefined) throw new Error(`${run} holds no agent turn`);
	// Only `stop --all` deletes the run, and then nothing reads it: a write that fails is dropped rather than
	// crashing this process before it stops the agent. Its exit status cannot be saved either, so wait reports
	// the run lost.
	const append = (file: string) => (text: string) => {
		try {
			appendFileSync(join(run, file), text, { mode: 0o600 });
		} catch {}
	};
	const recorded: AgentDependencies = {
		...deps,
		stdout: append("out"),
		stderr: append("err"),
		// Stopped, or deleted by `stop --all` while queued: either way nothing would collect the turn.
		cancelled: () => existsSync(join(run, "stop")) || !existsSync(join(run, "turn.json")),
	};
	// Stop signals the run however far it got: admission and the agent's turn handle the signal, and between them
	// the stop file ends the launch, so a signal never kills the run before it saves its exit.
	const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
	const ignore = () => {};
	for (const name of signals) process.on(name, ignore);
	const self = join(run, "runner");
	const heartbeat =
		processStart(process.pid) === undefined
			? setInterval(() => {
					try {
						const now = new Date();
						utimesSync(self, now, now);
					} catch {}
				}, HEARTBEAT_MS).unref()
			: undefined;
	try {
		let code: number;
		try {
			code = await runAgent(turn.launch, turn.prompt, turn.session, recorded);
		} catch (error) {
			const input = error instanceof AgentInputError;
			recorded.stderr(
				`${input ? "error" : "quest"}: ${error instanceof Error ? error.message : String(error)}\n`,
			);
			code = input ? 2 : 1;
		}
		// A stop that ended the turn while queued for admission reports it as one that ended its agent does.
		if (recorded.cancelled!() && !read(join(run, "out")).includes("outcome ")) {
			recorded.stdout("outcome stopped\n");
			code = EXIT.stopped;
		}
		save(join(run, "exit"), code);
		return code;
	} finally {
		clearInterval(heartbeat);
		for (const name of signals) process.off(name, ignore);
	}
}

/** The newest of `runs` by when each was started; a start that raced another can leave two. */
function newest(found: string[]): string | undefined {
	return found.map((run) => ({ run, at: load<Turn>(join(run, "turn.json"))?.at ?? 0 })).sort((a, b) => b.at - a.at)[0]
		?.run;
}

/**
 * Wait until the last turn started in `worktree` ends, then print its output as `runAgent` does, after its stderr,
 * and return its exit status. Ending the wait leaves the agent running, and waiting again reports the same turn.
 * The wait follows the turn it found even once a newer launch retires it.
 */
export async function waitAgent(worktree: string, deps: AgentDependencies): Promise<number> {
	let found: string | undefined;
	let path: string;
	if (existsSync(worktree)) {
		path = realpathSync(worktree);
		found = newest(runs(spawnDirectory(deps.base, path), path));
	} else {
		// A pruned checkout's finished turn is still recorded, under its repository's spawn directory.
		path = gonePath(worktree);
		// The same ownership checks as the checkout's own spawn directory, so another user's records are never read.
		const base = privateDirectory(deps.base);
		const spawns = readdirSync(base, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => privateDirectory(join(base, entry.name)));
		found = newest(spawns.flatMap((dir) => runs(dir, path)));
		if (found === undefined) throw new AgentInputError(`${worktree} is not a directory`);
	}
	if (found === undefined) throw new Error(`no agent has run in ${path}`);
	// Reads a file of the turn wherever it is, as a newer launch may retire it between reads: the run's own path
	// first, then its retired one, which a rename only ever moves it to. Undefined when the turn has no such file.
	const attempt = <T>(name: string, use: (path: string) => T): T | undefined => {
		for (const run of [found, `${found}${RETIRED}`]) {
			try {
				return use(join(run, name));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
		if (!existsSync(found) && !existsSync(`${found}${RETIRED}`))
			throw new Error("the turn's record was deleted, as by `quest agent stop --all`");
		return undefined;
	};
	const json = <T>(path: string) => JSON.parse(readFileSync(path, "utf8")) as T;
	const exit = () => attempt("exit", json<number>);
	const report = (code: number | undefined) => {
		deps.stderr(attempt("err", stderrTail) ?? "");
		if (code === undefined) throw new Error("the agent's run exited without reporting");
		deps.stdout(attempt("out", (path) => readFileSync(path, "utf8")) ?? "");
		return code;
	};
	// A runner is checked against its start time when the wait first sees it, as start hands the run from itself
	// to the detached process; polling then reads only whether its pid lives.
	let bound: { runner: Runner; live: boolean } | undefined;
	// Registers this wait, so `stop --all` deletes the run only once the wait has read its outcome.
	const waiter = `${WAITER}${randomUUID()}.json`;
	attempt(waiter, (path) => save(path, runnerOf(process.pid)));
	try {
		return await follow();
	} finally {
		for (const run of [found, `${found}${RETIRED}`]) {
			try {
				rmSync(join(run, waiter), { force: true });
			} catch (error) {
				// Windows refuses to remove a file `stop --all` is reading; it then sees this process gone instead.
				if (!["EPERM", "EBUSY", "EFAULT"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
			}
		}
	}
	async function follow(): Promise<number> {
		for (;;) {
			const code = exit();
			if (code !== undefined) return report(code);
			const current = attempt("runner", (path) => ({ runner: json<Runner>(path), path }));
			if (current !== undefined && current.runner.pid !== bound?.runner.pid)
				bound = { runner: current.runner, live: lives(current.runner, current.path) };
			const running =
				bound !== undefined && current !== undefined && bound.live && lives(bound.runner, current.path, true);
			if (!running) {
				const ended = exit();
				if (ended !== undefined) return report(ended);
				// Start may have handed the run to the detached runner since the read, or a stop may still be recording
				// the outcome of a runner it killed: either way the turn is not lost yet.
				const latest = attempt("runner", json<Runner>);
				const stopper = attempt("stop", (path) => ({ stopper: json<Runner>(path), path }));
				const handed = latest !== undefined && latest.pid !== bound?.runner.pid;
				if (!handed && !(stopper !== undefined && lives(stopper.stopper, stopper.path))) return report(exit());
			}
			await sleep(POLL_MS);
		}
	}
}
