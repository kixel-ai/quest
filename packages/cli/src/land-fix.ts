// Untrusted agent side. The host wrapper supplies only a model endpoint and its client key; the agent holds no
// GitHub credential, and the daemon posts the comments it writes into its result.
import { spawn, spawnSync } from "node:child_process";
import { constants, closeSync, existsSync, fstatSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import prompt from "../../../assets/land-fix.md";
import { discoveryEnv } from "./git";
import { programEnvironment, requireProgram } from "./program";

export class FixerAgentError extends Error {
	constructor(readonly exitCode: number) {
		super(`fixer agent exited ${exitCode}`);
	}
}

/** Claude Code's built-in plugin that injects the checkout's AGENTS.md as instructions, which the fixer must not load. */
const AGENTS_PLUGIN = "cc-plugin-agents-md@builtin";

/**
 * The model and plugins Claude Code's `init` event names, read from its `stream-json` stdout. Only system
 * events before the first conversation event count: anything the PRs' code prints arrives inside those.
 */
class Init {
	model?: string;
	plugins: string[] = [];
	private decoder = new StringDecoder("utf8");
	private carry = "";
	private done = false;

	read(chunk: Buffer): void {
		if (this.done) return;
		const lines = (this.carry + this.decoder.write(chunk)).split("\n");
		this.carry = lines.pop()!;
		// An init line runs to a few kilobytes; one this long is no event, and a truncated one would not parse.
		if (this.carry.length > 1_000_000) this.done = true;
		for (const line of lines) {
			let event: unknown;
			try {
				event = JSON.parse(line);
			} catch {
				continue; // A wrapper's own output before the agent starts.
			}
			if (!event || typeof event !== "object") continue; // A wrapper's own output, too.
			if ((event as { type?: unknown }).type !== "system") {
				this.done = true;
				return;
			}
			const { subtype, model, plugins } = event as { subtype?: unknown; model?: unknown; plugins?: unknown };
			if (subtype !== "init") continue;
			if (typeof model === "string" && /^[a-zA-Z0-9._/-]{1,100}$/.test(model)) this.model = model;
			if (Array.isArray(plugins))
				// Builds name a plugin by `name` and `path` or by `source`, so every one counts.
				this.plugins = plugins.flatMap((plugin) =>
					plugin && typeof plugin === "object"
						? [plugin.name, plugin.source, plugin.path].filter((v): v is string => typeof v === "string")
						: [],
				);
			this.done = true;
			return;
		}
	}
}

export const FIX_RESULT = "quest-land-result.json";
/**
 * The repository's known flaky tests, which a daemon may write in the checkout's `.git` before a round,
 * where no commit can carry it: a JSON array of `KnownFlaky`.
 */
export const FLAKY_INPUT = "quest-land-flaky.json";

/** A test the fixer judged flaky before, by the `failure` it named, with the `merge_group` jobs that showed it. */
export interface KnownFlaky {
	failure: string;
	/** The follow-up quest quest land watch adds when it is disabled, for the skip's reason to name. */
	quest: string;
	jobs: string[];
}

/**
 * The input a daemon writes in the checkout's `.git` to make the run a `[land.generated]` pass instead of an agent's:
 * the base's `paths` and `command`, which run on the `generate` branch, the daemon's merge, with no agent.
 */
export const GENERATE_INPUT = "quest-land-generate.json";
/** The branch a generate pass starts at and commits its regeneration on. */
export const GENERATE_BRANCH = "generate";
/** The identity a generate pass's result carries. An agent's never can: the payload stamps its own on those. */
export const GENERATOR = "quest land generate";
/** How the watcher signs the base merges it makes itself, with no model. */
export const MERGER = "quest land watch";
/** Whether the mechanical fix signed `by` ran a model: the watcher's own base merge and a generate pass run none. */
export const ranModel = (by: string): boolean => by !== MERGER && by !== GENERATOR;

/** A regular file of at most 100 KB, never through a link. */
function readBounded(path: string, what: string): string {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > 100_000) throw new Error(`${what} must be a regular file under 100 KB`);
		return readFileSync(fd, "utf8");
	} finally {
		closeSync(fd);
	}
}

export function readFixResult(root: string): string {
	return readBounded(join(root, FIX_RESULT), "fixer result");
}

/** The known flaky tests the daemon left in `root`'s `.git`, if any, as the agent's input lists them. */
export function knownFlaky(root: string): KnownFlaky[] {
	const path = join(root, ".git", FLAKY_INPUT);
	if (!existsSync(path)) return [];
	const value = json(readBounded(path, "known flaky tests"));
	if (
		!Array.isArray(value) ||
		!value.every(
			(item) =>
				item &&
				typeof item.failure === "string" &&
				typeof item.quest === "string" &&
				Array.isArray(item.jobs) &&
				item.jobs.every((job: unknown) => typeof job === "string"),
		)
	)
		throw new Error("invalid known flaky tests");
	return value as KnownFlaky[];
}
/** The longest Markdown comment a result may ask the daemon to post on its PR. */
export const COMMENT_LIMIT = 4000;
/** The longest failure signature a result keeps, short enough to quote in a handback; a longer one is truncated. */
const FAILURE_LIMIT = 200;
/** How much of a rejected value an error quotes. */
const QUOTE_LIMIT = 60;

/**
 * Why a PR requeued unchanged failed with no fault of its own: a test that comes and goes (`flaky`), a
 * failure the base shows alone (`base`), or the runner's environment, such as a missing tool or a full disk.
 */
export const CAUSES = ["flaky", "base", "environment"] as const;
export type Cause = (typeof CAUSES)[number];

/**
 * `failure` as signatures are compared: without backticks or quotes, with whitespace collapsed, so one
 * test named with and without quoting is still one test.
 */
export const signature = (failure: string) => failure.replace(/[`'"]/g, "").replace(/\s+/g, " ").trim();

/**
 * The fixer's verdict on one PR. `blame` names a PR whose own change caused the failure; a blamed PR
 * is fixed or handed back, never requeued. A handback's `log` cites the failure log's lines, first
 * to last, that show the failure, which its comment quotes. `failure` names the failing test or step,
 * the signature the stop rules compare across a pick's rounds. A requeue of the PR's own failure names
 * its `cause`. A flaky one names its test by `failure`, or, for a known flaky test, by that entry's
 * `quest`, so a reworded name never splits one test's record. Only a known one may carry `disable`:
 * the tip of the fixer's `disable` branch, a commit on the base that skips the test and adds its
 * follow-up quest, which the daemon opens as a PR of its own.
 */
export type FixResult = {
	agent?: string;
	model?: string;
	effort?: string;
	blame?: boolean;
	comment?: string;
	failure?: string;
} & (
	| { number: number; action: "requeue"; reason: string; cause?: Cause; quest?: string; disable?: string }
	| { number: number; action: "fixed"; head: string; reason: string }
	| { number: number; action: "handback"; diagnosis: string; recommendation: string; log?: [number, number] }
);

function json(text: string): unknown {
	if (text.length > 100_000) throw new Error("fixer result exceeds 100 KB");
	try {
		return JSON.parse(text);
	} catch {
		throw new Error("fixer result is not valid JSON");
	}
}

/** The value as JSON, cut to `QUOTE_LIMIT` characters so an error never echoes a whole log line. */
const quote = (value: unknown) => {
	const clip = (text: string) => {
		const chars = [...text];
		return chars.length > QUOTE_LIMIT ? `${chars.slice(0, QUOTE_LIMIT).join("")}…` : text;
	};
	return typeof value === "string" ? JSON.stringify(clip(value)) : clip(JSON.stringify(value));
};

/** Why a `failure` is unusable, or undefined. Checks the raw value, since `signature()` would hide newlines and tabs. */
function failureRejection(failure: unknown): string | undefined {
	if (typeof failure !== "string") return "must be a string";
	if (/[\u0000-\u001f\u007f]/.test(failure)) return "must not contain control characters, newlines included";
	if (!signature(failure)) return "must not be empty";
}

/** Reject extra fields, multiline reasons, and oversized values in one PR's result entry. */
function validate(item: any, known: KnownFlaky[]): void {
	const fields =
		item.action === "fixed"
			? ["number", "action", "head", "reason"]
			: item.action === "requeue"
				? ["number", "action", "reason"]
				: item.action === "handback"
					? ["number", "action", "diagnosis", "recommendation"]
					: [];
	const metadata = ["agent", "model", "effort"].filter((key) => key in item);
	if (metadata.some((key) => typeof item[key] !== "string" || !/^[a-zA-Z0-9 ._/-]{1,100}$/.test(item[key])))
		throw new Error("invalid fixer identity");
	if ("blame" in item) {
		if (typeof item.blame !== "boolean") throw new Error("invalid fixer blame");
		if (item.blame && item.action === "requeue") throw new Error("a blamed PR must be fixed or handed back");
		metadata.push("blame");
	}
	if ("log" in item) {
		const log = item.log;
		if (
			item.action !== "handback" ||
			!Array.isArray(log) ||
			log.length !== 2 ||
			!log.every((line) => Number.isSafeInteger(line) && line >= 1) ||
			log[0] > log[1]
		)
			throw new Error("invalid fixer log lines");
		metadata.push("log");
	}
	if ("failure" in item) {
		// Over-long values are not rejected: `parseFixResult` truncates them after normalizing.
		const reason = failureRejection(item.failure);
		if (reason) throw new Error(`invalid fixer failure ${quote(item.failure)}: ${reason}`);
		metadata.push("failure");
	}
	if ("cause" in item) {
		if (item.action !== "requeue" || !CAUSES.includes(item.cause)) throw new Error("invalid fixer cause");
		metadata.push("cause");
	}
	if ("quest" in item) {
		if (item.cause !== "flaky" || !known.some((test) => test.quest === item.quest))
			throw new Error("invalid fixer quest: not a known flaky test's");
		metadata.push("quest");
	}
	if (item.cause === "flaky" && !("quest" in item) && !("failure" in item))
		throw new Error("a flaky requeue must name its test");
	if ("disable" in item) {
		if (!("quest" in item) || typeof item.disable !== "string" || !/^[a-f0-9]{40}$/.test(item.disable))
			throw new Error("invalid fixer disable");
		metadata.push("disable");
	}
	// One optional Markdown comment per PR: multiline, but no other control characters.
	if ("comment" in item) {
		if (
			typeof item.comment !== "string" ||
			!item.comment.trim() ||
			item.comment.length > COMMENT_LIMIT ||
			/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(item.comment)
		)
			throw new Error("invalid fixer comment");
		metadata.push("comment");
	}
	if (
		fields.length === 0 ||
		Object.keys(item).length !== fields.length + metadata.length ||
		fields.some((key) => !(key in item))
	)
		throw new Error("invalid fixer action or fields");
	for (const key of fields.filter((key) => key !== "number")) {
		if (
			typeof item[key] !== "string" ||
			!item[key].trim() ||
			item[key].length > 4000 ||
			/[\u0000-\u001f\u007f]/.test(item[key])
		)
			throw new Error(`invalid fixer ${key}`);
	}
	if (item.action === "fixed" && !/^[a-f0-9]{40}$/.test(item.head)) throw new Error("invalid fixer head");
}

/** Reject extra fields, duplicate/missing PRs, multiline reasons, oversized comments, and oversized output. */
export function parseFixResult(text: string, numbers: number[], known: KnownFlaky[]): FixResult[] {
	const value = json(text);
	if (!Array.isArray(value) || value.length !== numbers.length)
		throw new Error("fixer must return every PR exactly once");
	const seen = new Set<number>();
	for (const item of value) {
		if (!item || typeof item !== "object" || !numbers.includes(item.number) || seen.has(item.number))
			throw new Error("invalid or duplicate fixer PR");
		seen.add(item.number);
		validate(item, known);
		// Whole characters, so a cut never splits a surrogate pair.
		if ("failure" in item) item.failure = [...signature(item.failure)].slice(0, FAILURE_LIMIT).join("").trimEnd();
	}
	return value as FixResult[];
}

/** The efforts the fixer may run Claude Code at: every one but `max`, which no quest agent runs. */
export const EFFORTS = ["low", "medium", "high", "xhigh"];
/**
 * The variable a daemon sets for its fixer wrapper to pass on as `quest land fix --effort`, since the
 * wrapper's arguments are only the failure log and the PR numbers.
 */
export const EFFORT_VARIABLE = "QUEST_LAND_FIXER_EFFORT";

export async function fix(
	root: string,
	log: string,
	numbers: number[],
	agent = "claude",
	args?: string[],
	model?: string,
	effort = "medium",
): Promise<void> {
	if (!EFFORTS.includes(effort)) throw new Error(`fix effort must be one of ${EFFORTS.join(", ")}`);
	if (
		numbers.length === 0 ||
		numbers.some((number) => !Number.isSafeInteger(number) || number <= 0) ||
		new Set(numbers).size !== numbers.length
	)
		throw new Error("fix needs one or more distinct positive PR numbers");
	const generate = generateInput(root);
	if (generate) return regenerate(root, numbers, generate);
	if (!args && (!process.env.ANTHROPIC_BASE_URL || !process.env.ANTHROPIC_API_KEY))
		throw new Error("fix needs ANTHROPIC_BASE_URL and ANTHROPIC_API_KEY from the container wrapper");
	readFileSync(log); // Fail before starting an agent when the wrapper did not expose the log.
	const flaky = knownFlaky(root);
	// The daemon pinned each PR's head on its pr-<n> branch; name it so the agent need not look it up.
	const prs = numbers.map((number) => {
		const ref = `pr-${number}`;
		const head = spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${ref}^{commit}`], {
			cwd: root,
			encoding: "utf8",
			env: discoveryEnv(),
		}).stdout.trim();
		if (!/^[a-f0-9]{40,64}$/.test(head)) throw new Error(`fix needs a ${ref} branch`);
		return `- #${number}: branch ${ref} at ${head}`;
	});
	// The agent runs in the PRs' checkout, so neither it nor its commands are found there: a name is
	// looked up in PATH's absolute directories, and a path is resolved here rather than in the checkout.
	const program = agent.includes("/") ? resolve(agent) : requireProgram(agent, process.env);
	rmSync(join(root, FIX_RESULT), { force: true });
	const env: NodeJS.ProcessEnv = {
		...programEnvironment({ PATH: process.env.PATH }),
		HOME: process.env.HOME,
		LANG: "C.UTF-8",
		// The proxy's client key is the only credential, sent as an API key: --bare never reads a stored login.
		ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
		ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
		// The container reaches only the proxy and the dependency hosts, so no telemetry or update checks.
		CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
		// The wrapper's container is the sandbox; without this Claude Code refuses to skip permissions as root.
		IS_SANDBOX: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_TERMINAL_PROMPT: "0",
	};
	// --bare and no setting sources load no CLAUDE.md, hook, plugin, or settings from HOME or the checkout,
	// --strict-mcp-config no MCP server, and the disabled built-in no AGENTS.md, so the base's tree reaches
	// the agent only as files it reads. The prompt goes in the system prompt, above the data in rank.
	const argv = args ?? [
		"-p",
		"--bare",
		"--setting-sources",
		"",
		"--settings",
		JSON.stringify({ enabledPlugins: { [AGENTS_PLUGIN]: false } }),
		"--append-system-prompt",
		prompt,
		"--strict-mcp-config",
		"--disable-slash-commands",
		"--no-session-persistence",
		"--dangerously-skip-permissions",
		"--tools",
		"Bash,Read,Edit,Write,Glob,Grep",
		// Only the stream names the model before the agent's own output.
		"--output-format",
		"stream-json",
		"--verbose",
		"--effort",
		effort,
		...(model ? ["--model", model] : []),
	];
	const init = new Init();
	await new Promise<void>((done, reject) => {
		// Relay the agent's output through pipes of its own rather than letting it inherit ours. Once Bun writes
		// to a pipe it marks that pipe non-blocking, and an inheriting child shares the flag: an agent then fails
		// with EAGAIN as soon as one command's output outruns the host's reader.
		const child = spawn(program, argv, { cwd: root, env, stdio: ["pipe", "pipe", "pipe"] });
		child.stdout.pipe(process.stdout, { end: false });
		child.stderr.pipe(process.stderr, { end: false });
		let refused: Error | undefined;
		child.stdout.on("data", (chunk: Buffer) => {
			init.read(chunk);
			// Fail loud rather than let a renamed or re-enabled built-in feed the agent the checkout's instructions.
			if (!refused && init.plugins.some((plugin) => /agents-md/i.test(plugin))) {
				refused = new Error("fixer agent loaded a plugin that injects the checkout's AGENTS.md");
				child.kill("SIGTERM");
			}
		});
		child.once("error", reject);
		child.stdin.on("error", () => {});
		const data = `Failure log: ${JSON.stringify(log)}\nPRs:\n${prs.join("\n")}\n${flaky.length ? `Known flaky tests: ${JSON.stringify(flaky)}\n` : ""}`;
		// A replaced command has no system prompt of its own, so it reads the prompt first.
		child.stdin.end(args ? `${prompt}\n\n${data}` : data);
		child.once("close", (code) =>
			refused ? reject(refused) : code === 0 ? done() : reject(new FixerAgentError(code ?? 1)),
		);
	});
	const results = parseFixResult(readFixResult(root), numbers, flaky);
	const index = argv.findIndex((arg) => arg === "-m" || arg === "--model");
	const named = index >= 0 ? argv[index + 1] : argv.find((arg) => arg.startsWith("--model="))?.slice(8);
	const identity = {
		agent: basename(agent),
		// The init event names the model an alias such as `opus` resolved to.
		model: init.model ?? named ?? "unknown",
		// Replaced arguments may run the agent at any effort.
		effort: args ? "unknown" : effort,
	};
	const result = JSON.stringify(results.map((item) => ({ ...item, ...identity })));
	parseFixResult(result, numbers, flaky);
	writeFileSync(join(root, FIX_RESULT), result);
}

/** The `[land.generated]` pass the daemon asked for in `root`'s `.git`, if any. */
function generateInput(root: string): { paths: string[]; command: string[] } | null {
	const path = join(root, ".git", GENERATE_INPUT);
	if (!existsSync(path)) return null;
	let value: unknown;
	try {
		value = JSON.parse(readBounded(path, "generate input"));
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
		throw new Error("generate input is not valid JSON");
	}
	// As the manifest reads them: named paths, and an argv whose program is named, though an argument may be empty.
	const strings = (list: unknown): list is [string, ...string[]] =>
		Array.isArray(list) && list.length > 0 && list.every((item) => typeof item === "string");
	const { paths, command } = (value ?? {}) as { paths?: unknown; command?: unknown };
	if (
		typeof value !== "object" ||
		!strings(paths) ||
		paths.includes("") ||
		!strings(command) ||
		command[0].trim() === ""
	)
		throw new Error("invalid generate input");
	return value as { paths: string[]; command: string[] };
}

/**
 * Relay a `[land.generated]` command's output to ours until it exits, failing unless it exits 0. It reads Bun's retained
 * exit rather than a `close` event, which a child exiting during spawn can emit before a listener is attached.
 */
export async function relayGenerator(
	child: { exited: Promise<number>; signalCode: NodeJS.Signals | null; stdout: ReadableStream; stderr: ReadableStream },
	out: NodeJS.WritableStream = process.stdout,
	err: NodeJS.WritableStream = process.stderr,
) {
	const [code] = await Promise.all([
		child.exited,
		pipeline(child.stdout, out, { end: false }),
		pipeline(child.stderr, err, { end: false }),
	]);
	if (code !== 0)
		throw new Error(`the [land.generated] command exited ${child.signalCode ? `on ${child.signalCode}` : code}`);
}

/**
 * Run the base's `[land.generated]` command on the daemon's merge with no agent and commit the declared paths on the
 * `generate` branch, even unchanged, so the daemon always gets a commit to compare. The daemon checks the tree and
 * writes the commit it publishes itself, so nothing here is trusted: the command runs the PR's code.
 */
async function regenerate(root: string, numbers: number[], input: { paths: string[]; command: string[] }) {
	if (numbers.length !== 1) throw new Error("a generate pass regenerates one PR");
	const git = (...args: string[]) => {
		const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
			cwd: root,
			encoding: "utf8",
			env: discoveryEnv(),
		});
		if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
		return result.stdout.trim();
	};
	rmSync(join(root, FIX_RESULT), { force: true });
	git("checkout", "--quiet", "--force", GENERATE_BRANCH, "--");
	// It runs no model, so its environment leaves out the model key, though the sandbox, as in any round, still holds it.
	const env = { ...process.env };
	delete env.ANTHROPIC_API_KEY;
	delete env.ANTHROPIC_BASE_URL;
	const [name, ...args] = input.command as [string, ...string[]];
	const program = name.includes("/") ? resolve(root, name) : requireProgram(name, env);
	// Piped rather than inherited, as the agent's output is, so the command cannot mark our pipes non-blocking.
	// A multi-call program, such as nix-shell, a link to nix, picks what it runs by the name it was called by.
	const child = Bun.spawn([program, ...args], {
		argv0: name,
		cwd: root,
		env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		windowsHide: true,
	});
	await relayGenerator(child);
	// A declared path the command left absent, with nothing tracked there, is no pathspec Git accepts.
	const present = input.paths.filter((path) => existsSync(join(root, path)) || git("ls-files", "--", path) !== "");
	if (present.length) git("add", "--all", "--", ...present);
	const head = git("commit-tree", git("write-tree"), "-p", "HEAD", "-m", "quest land: regenerate");
	git("update-ref", `refs/heads/${GENERATE_BRANCH}`, head);
	const result = JSON.stringify([
		{ number: numbers[0], action: "fixed", head, reason: "regenerated the declared files", agent: GENERATOR },
	]);
	parseFixResult(result, numbers, []);
	writeFileSync(join(root, FIX_RESULT), result);
}
