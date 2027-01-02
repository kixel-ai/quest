// The fake Codex, Claude Code, and Antigravity CLIs. The review tests answer with them in-process (review-fakes.ts), and the tests of
// real child processes run the same code bundled into a script (review-cli-main.ts), so it imports only Node's modules.

import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	existsSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

/** One invocation of a fake CLI, in its own process or in the test's. */
export interface Invocation {
	argv: string[];
	stdin: string;
	env: NodeJS.ProcessEnv;
	cwd: string;
	/** Print a line to stdout. */
	out(line: string): void;
	/** Print a line to stderr. */
	err(line: string): void;
	exit(code: number): never;
	/** End as `signal` ends a process. */
	die(signal: NodeJS.Signals): Promise<never>;
	/** Run until stopped. */
	hang(): Promise<never>;
}

const FINDING = {
	file: "src/lib.ts",
	line: 2,
	severity: "high",
	title: "Off by one",
	body: "average([3]) is 0.",
};

export { FINDING };

interface ReplyFinding {
	title: string;
	severity: string;
	carries?: number | null;
	[field: string]: unknown;
}

/** A findings reply, whose fields a test's FAKE_REPLY may leave out or break. */
interface FindingsReply {
	earlier?: unknown;
	findings?: unknown;
	[field: string]: unknown;
}

/**
 * The findings turn's reply: FAKE_REPLY, or one finding. A JSON reply without `earlier` settles each earlier finding
 * the prompt numbers as FAKE_DISPOSITION says, `fixed` by default, and a finding without `carries` carries the next one
 * kept open; those it leaves out are restated as listed, and one the prompt says the reviewer already holds open is left
 * out. One without `securityPass` reports it as its findings' titles say. `sent` is a reply given verbatim, which must
 * itself say it reviewed the change.
 */
function findingsReply(stdin: string, env: NodeJS.ProcessEnv, sent?: string): string {
	const listed = /<earlier-findings>\n([\s\S]*?)\n<\/earlier-findings>/.exec(stdin)?.[1] ?? "";
	const earlier = [...listed.matchAll(/^(\d+)\. /gm)].map((match) => ({
		finding: Number(match[1]),
		disposition: env.FAKE_DISPOSITION ?? "fixed",
		reason: "Checked against the head.",
	}));
	const repair = stdin.includes("<validation-error>") ? env.FAKE_REPAIR : undefined;
	const reply =
		sent ??
		repair ??
		env.FAKE_REPLY ??
		JSON.stringify({ score: 8, rationale: "Lands once the off-by-one is fixed.", findings: [FINDING] });
	let parsed: FindingsReply;
	try {
		parsed = JSON.parse(reply);
	} catch {
		return reply;
	}
	// Only an object can take the fields a test left out; any other JSON is the malformed reply it is.
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return reply;
	const final: FindingsReply = { ...(sent === undefined && { reviewed: true }), ...parsed };
	if (!("earlier" in parsed)) final.earlier = earlier;
	// Each finding above low carries the next earlier one kept open, in order; the rest are new.
	const kept = (Array.isArray(final.earlier) ? final.earlier : [])
		.filter((each) => each.disposition === "open")
		.map((each) => each.finding);
	if (Array.isArray(final.findings)) {
		const own = /<own-findings>\n([\s\S]*?)\n<\/own-findings>/.exec(stdin)?.[1]?.split("\n") ?? [];
		let findings = (final.findings as ReplyFinding[]).filter(
			(finding) => !own.some((line) => line.endsWith(` ${finding.title}`)),
		);
		if (earlier.length > 0) {
			findings = findings.map((finding) =>
				"carries" in finding
					? finding
					: { ...finding, carries: finding.severity === "low" ? null : (kept.shift() ?? null) },
			);
			// The earlier ones kept open that the reply leaves out, as the prompt listed them.
			const told = [...listed.matchAll(/^(\d+)\. (\w+) (PR body|\S+?)(?::(\d+))? (.*)\n {2}(.*)$/gm)];
			if (!("earlier" in parsed))
				for (const [, n, severity, file, line, title, body] of told)
					if (kept.includes(Number(n)))
						findings.push({
							file,
							line: line ? Number(line) : null,
							severity: severity!,
							title: title!,
							body,
							carries: Number(n),
						});
		}
		final.findings = findings;
		if (!("securityPass" in final))
			final.securityPass = findings.some(({ title }) => /^security pass:/i.test(title)) ? "failed" : "clear";
	}
	if (!("recommendation" in parsed)) final.recommendation = null;
	return JSON.stringify(final);
}

let logged = 0;
/**
 * Records one call as its own file in FAKE_LOG, a directory, renamed into place once whole, named by its microsecond
 * start, process, and place in it so the files sort in call order. A fake the review aborts can die mid-write, and a
 * partial line in one shared log would break the reader.
 */
function log(env: NodeJS.ProcessEnv, call: object): void {
	const start = Math.round((performance.timeOrigin + performance.now()) * 1000);
	const file = join(env.FAKE_LOG!, `${start}-${String(++logged).padStart(6, "0")}-${process.pid}`);
	writeFileSync(`${file}.tmp`, JSON.stringify(call));
	renameSync(`${file}.tmp`, `${file}.json`);
}

/** The variables a test may check that the CLI was given. */
const shown = (env: NodeJS.ProcessEnv) =>
	Object.fromEntries(
		Object.entries(env).filter(([name]) =>
			/^(CLAUDE|CODEX|ANTHROPIC|AGY|ANTIGRAVITY|FAKE_HOST|PATH$|HOME$)/.test(name),
		),
	);

/** The model `argv` names. */
const modelOf = (argv: string[]) => {
	const flag = ["--model", "-m"].find((name) => argv.includes(name));
	return flag && argv[argv.indexOf(flag) + 1];
};

/** Reads a FAKE_* failure, which FAKE_FAILS limits to the harnesses, models, or model:effort pairs it lists. */
function failures(harness: string, { argv, env }: Invocation, effort: string | undefined) {
	const model = modelOf(argv);
	const only = env.FAKE_FAILS?.split(",");
	const applies =
		!only || [harness, model, effort && `${model}:${effort}`].some((name) => name !== undefined && only.includes(name));
	return (name: string) => (applies ? env[name] : undefined);
}

/**
 * Hang a status check beside a descendant that shares its pipes and holds the FIFO `fifo` open. FAKE_ESCAPE has the
 * descendant leave the check's process group, saving its PID beside the FIFO before opening it, so the PID is there once
 * the FIFO's reader sees it open.
 */
function hangStatus(call: Invocation, fifo: string): Promise<never> {
	const hold =
		'const [fifo, escape] = process.argv.slice(1); const fs = require("node:fs"); ' +
		'if (escape) fs.writeFileSync(fifo + ".pid", String(process.pid)); fs.openSync(fifo, "w"); setInterval(() => {}, 1000);';
	const apart = call.env.FAKE_ESCAPE;
	spawn(process.execPath, ["-e", hold, fifo, apart ?? ""], { stdio: "inherit", detached: !!apart });
	return call.hang();
}

async function claude(call: Invocation): Promise<void> {
	const { argv, stdin, env, cwd, exit } = call;
	// The sandbox check, which no test counts as a call: FAKE_NO_SANDBOX says why the host has none.
	if (argv.includes("-p") && stdin === "") {
		call.err(
			env.FAKE_NO_SANDBOX
				? `Error: sandbox required but unavailable: ${env.FAKE_NO_SANDBOX}`
				: "Error: Input must be provided",
		);
		exit(1);
	}
	const at = (flag: string) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
	// The directory --add-dir lets it read, as it stood.
	const extra = at("--add-dir");
	const readable =
		extra &&
		Object.fromEntries(
			readdirSync(extra, { recursive: true, withFileTypes: true })
				.filter((entry) => entry.isFile())
				.map((entry) => {
					const path = join(entry.parentPath, entry.name);
					return [path.slice(extra.length + 1), readFileSync(path, "utf8")];
				}),
		);
	const promptFile = at("--append-system-prompt-file");
	const instructions = promptFile && readFileSync(promptFile, "utf8");
	// Only this flag reaches the sub-agent that runs `/code-review`.
	if (promptFile && at("--append-subagent-system-prompt-file") !== promptFile) {
		call.err("the review's sub-agent was given no instructions");
		exit(2);
	}
	// The checkout's src/lib.ts, so a test sees which head the turn read.
	const source = join(cwd, "src/lib.ts");
	const lib = existsSync(source) ? readFileSync(source, "utf8") : undefined;
	log(env, { argv, stdin, env: shown(env), cwd, readable, instructions, lib });
	const fake = failures("claude", call, at("--effort"));
	const credential = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"].some((name) => env[name]);
	const provider = Object.entries(env).some(([name, value]) => name.startsWith("CLAUDE_CODE_USE_") && value === "1");
	const loggedIn = !fake("FAKE_LOGGED_OUT") || credential || provider;
	const hung = fake("FAKE_HANG_STATUS");
	if (argv[0] === "auth" && hung) await hangStatus(call, hung);
	if (argv[0] === "auth") exit(loggedIn ? 0 : 1);
	if (env.FAKE_HANG_CLAUDE && argv.includes("--session-id") && !argv.includes("--json-schema")) {
		const fd = openSync(env.FAKE_HANG_CLAUDE, "w");
		writeSync(fd, "1");
		closeSync(fd);
		await call.hang();
	}
	const session_id = at("--resume") ?? at("--session-id");
	const event = (value: object) => call.out(JSON.stringify(value));
	const result = (fields: object) => event({ type: "result", is_error: false, session_id, ...fields });
	const rejected = fake("FAKE_REJECTED") ?? (loggedIn ? undefined : "status");
	if (rejected) {
		if (rejected === "status")
			result({
				is_error: true,
				api_error_status: 401,
				result: "Failed to authenticate. API Error: 401 Invalid bearer token",
			});
		else if (rejected === "stderr") call.err("Login expired · Please run /login");
		else result({ is_error: true, result: "OAuth token revoked · Please run /login" });
		exit(1);
	}
	const schema = at("--json-schema");
	const required: string[] = schema === undefined ? [] : (JSON.parse(schema).required ?? []);
	const findingsTurn = argv.includes("--resume") || required.includes("findings");
	// A turn that prints an event and ends with no result: FAKE_NO_RESULT is an exit status, or a signal's name.
	// FAKE_NO_RESULT_TURN limits it to the findings turn. FAKE_NO_RESULT_ONCE makes only the first matching process fail.
	const noResult = fake("FAKE_NO_RESULT");
	const once = fake("FAKE_NO_RESULT_ONCE");
	if (noResult && (findingsTurn || !env.FAKE_NO_RESULT_TURN) && (!once || !existsSync(once))) {
		if (once) writeFileSync(once, "failed");
		event({ type: "system", session_id });
		if (/^SIG/.test(noResult)) await call.die(noResult as NodeJS.Signals);
		exit(Number(noResult));
	}
	// The limit hits the findings turn, after the review turn passed, or the first beside a hanging Codex, whose findings
	// the findings turn would wait for.
	const limited = fake("FAKE_LIMITED");
	const ready = env.FAKE_HANG_CODEX;
	if (limited && (findingsTurn || ready)) {
		if (ready) {
			// EOF without a ready byte means Codex failed before publishing its PID. Wait for cancellation.
			const fd = openSync(ready, "r");
			const received = readSync(fd, Buffer.alloc(1), 0, 1, null);
			closeSync(fd);
			if (!received) await call.hang();
		}
		if (limited !== "unknown")
			event({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1900000000 } });
		result({ is_error: true, result: "You've hit your weekly limit · resets Nov 5, 3pm (UTC)" });
		exit(1);
	}
	const usage = { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 };
	if (argv.includes("--session-id") && schema === undefined) {
		result({
			result: "Found an off-by-one.",
			...JSON.parse(env.FAKE_REVIEW_RESULT ?? "{}"),
			usage,
			modelUsage: {
				"claude-small": { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
				"claude-big": { inputTokens: 10, outputTokens: 50, cacheReadInputTokens: 0, cacheCreationInputTokens: 90 },
			},
		});
		return;
	}
	const reply = findingsReply(stdin, env);
	result({
		result: reply,
		structured_output: env.FAKE_REPLY ? undefined : JSON.parse(reply),
		usage: {
			...usage,
			input_tokens: 5,
			cache_read_input_tokens: 80,
			cache_creation_input_tokens: 15,
			output_tokens: 7,
		},
		modelUsage: { "claude-big": { inputTokens: 15, outputTokens: 57 } },
	});
}

async function codex(call: Invocation): Promise<void> {
	const { argv, stdin, env, cwd, exit } = call;
	const developer = argv.find((arg) => arg.startsWith("developer_instructions="));
	const instructions = developer && JSON.parse(developer.slice("developer_instructions=".length));
	const schema = argv.includes("--output-schema")
		? readFileSync(argv[argv.indexOf("--output-schema") + 1]!, "utf8")
		: undefined;
	log(env, { argv, stdin, env: shown(env), cwd, instructions, schema });
	const effort = argv
		.find((arg) => arg.startsWith("model_reasoning_effort="))
		?.split("=")[1]
		?.replace(/^"|"$/g, "");
	const fake = failures("codex", call, effort);
	const hung = fake("FAKE_HANG_STATUS");
	if (argv[0] === "login" && hung) await hangStatus(call, hung);
	if (argv[0] === "login") exit(fake("FAKE_LOGGED_OUT") && !env.CODEX_ACCESS_TOKEN ? 1 : 0);
	// The sandbox check: FAKE_SANDBOX "broken" cannot start a command, as in a non-interactive session, and "open"
	// runs it unconfined; otherwise it starts and denies every write.
	if (argv[0] === "sandbox") {
		const [file, ...args] = argv.slice(argv.indexOf("--") + 1);
		if (env.FAKE_SANDBOX === "broken") exit(3);
		if (env.FAKE_SANDBOX === "open") exit(spawnSync(file!, args, { cwd, env, stdio: "ignore" }).status!);
		const command = args.at(-1);
		if (command === "exit 0" || command?.endsWith("where.exe /? >NUL")) exit(0);
		if (env.FAKE_SANDBOX === "incomplete") exit(0);
		if (env.FAKE_SANDBOX === "readable") exit(20);
		if (env.FAKE_SANDBOX === "runtime") exit(23);
		if (env.FAKE_SANDBOX === "temporary") exit(24);
		if (env.FAKE_SANDBOX === "host-tmp") exit(25);
		if (env.FAKE_SANDBOX === "leaky") exit(12);
		exit(command?.includes("QUEST_REVIEW_PROBE_SECRET") && /exit (?:\/b )?42/.test(command) ? 42 : 1);
	}
	const event = (value: object) => call.out(JSON.stringify(value));
	if (env.FAKE_CONFIG_WARNING) {
		call.err(
			"warning: Untrusted project-local configuration is disabled. Run codex exec --trust to allow project configuration and MCP servers for this and future chats in the project.",
		);
		if (env.FAKE_CONFIG_WARNING === "exit") exit(1);
	}
	const pid = env.FAKE_HANG;
	const ready = env.FAKE_HANG_CODEX;
	const limited = fake("FAKE_LIMITED");
	if (pid ? !existsSync(pid) : ready && !limited) {
		// Opening the FIFO waits for Claude's findings turn. Signal readiness only after the
		// handler and marker are in place, without relying on an empty write followed by EOF.
		const fd = ready ? openSync(ready, "w") : undefined;
		if (pid) {
			writeFileSync(pid, String(process.pid));
			const published = env.FAKE_HANG_READY;
			// A FIFO open blocks until its reader arrives. Keep SIGTERM's default action until then.
			const receipt = published ? openSync(published, "w") : undefined;
			process.on("SIGTERM", () => setTimeout(() => process.exit(143), 300));
			if (receipt !== undefined) {
				writeSync(receipt, String(process.pid));
				closeSync(receipt);
			}
		}
		if (fd !== undefined) {
			event({ type: "thread.started", thread_id: "thread-1" });
			writeSync(fd, "1");
			closeSync(fd);
		}
		await call.hang();
	}
	/** Fail the turn on `message`, after `retry` if Codex reports one. */
	const failed = (message: string, retry?: string): never => {
		if (retry !== undefined) event({ type: "error", message: retry });
		event({ type: "turn.failed", error: { message } });
		return exit(1);
	};
	const started = (thread_id = "thread-1") => event({ type: "thread.started", thread_id });
	// A custom provider authenticates itself, as with its own auth command, whatever the stored login.
	const custom = argv.some((arg) => arg.startsWith("model_provider="));
	const loggedIn = !fake("FAKE_LOGGED_OUT") || env.CODEX_API_KEY || env.CODEX_ACCESS_TOKEN || custom;
	const rejected = fake("FAKE_REJECTED") ?? (loggedIn ? undefined : "turn");
	const unauthorized = "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header";
	if (rejected === "turn") {
		started();
		const message = `${unauthorized}, url: https://api.openai.com/v1/responses`;
		failed(message, `Reconnecting... 1/5 (${message})`);
	}
	if (rejected) {
		call.err(
			"Error: Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.",
		);
		exit(1);
	}
	if (fake("FAKE_UNREACHABLE")) {
		const message = "Connection failed: error sending request";
		started();
		event({ type: "error", message: `Reconnecting... 1/5 (${message})` });
		// Codex reconnects forever unless its retries are bounded.
		if (!argv.includes("features.unbounded_connection_retries=false")) await call.hang();
		failed(message);
	}
	// A shared org's TPM limit, lifting in a fraction of a second: "tpm" every turn, "tpm-once" only the first.
	const marker = join(env.FAKE_LOG!, "tpm-once");
	if (limited === "tpm" || (limited === "tpm-once" && !existsSync(marker))) {
		if (limited === "tpm-once") writeFileSync(marker, "");
		const launches = join(env.FAKE_LOG!, "tpm-launches");
		appendFileSync(launches, "1");
		// The first launch fails only once Claude's review turn is running, so the limit cancels it mid-turn.
		if (env.FAKE_HANG_CLAUDE && readFileSync(launches, "utf8").length === 1) readFileSync(env.FAKE_HANG_CLAUDE);
		if (fake("FAKE_STDERR_401")) call.err(unauthorized);
		const message = `rate limit exceeded: Rate limit reached for ${modelOf(argv)} in organization org-1 on tokens per min (TPM): Limit 30000, Used 29500, Requested 1200. Please try again in 0.05s. Visit https://platform.openai.com/account/rate-limits to learn more.`;
		started();
		// Like every failure, Codex reports it as a terminal error event too.
		failed(message, message);
	}
	if (limited && limited !== "tpm-once") {
		// A read of the FIFO blocks until Claude's review turn is running, with nothing to poll.
		if (env.FAKE_HANG_CLAUDE) readFileSync(env.FAKE_HANG_CLAUDE);
		// An earlier attempt's credential error left in the output, which an explicit limit outranks and a bare 429 does not.
		if (fake("FAKE_STDERR_401")) call.err(unauthorized);
		started();
		// Redacted from real Codex turns that failed after #2187.
		if (limited === "retried" || limited === "retried-reset") {
			const again = limited === "retried" ? "" : ". Try again at 2026-12-18 11:17:51 UTC.";
			const message = `exceeded retry limit, last status: 429 Too Many Requests${again}`;
			if (fake("FAKE_STDERR_401") === "before-message")
				event({ type: "item.completed", item: { type: "agent_message", text: "Checking." } });
			event({ type: "error", message: `Reconnecting... 1/5 (${message})` });
			// A gateway or custom provider's pool sets Retry-After to its reset, which Codex sleeps through.
			if (argv.some((arg) => /^(openai_base_url|model_provider)=/.test(arg))) await call.hang();
			failed(message);
		}
		const message =
			limited === "unknown"
				? "You've hit your usage limit."
				: "You've hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 5th, 2026 3:15 PM.";
		failed(message, message);
	}
	const message = (text: string) => event({ type: "item.completed", item: { type: "agent_message", text } });
	if (argv[1] === "review") {
		// Native review reports only the parent ID. Its child reads the diff and returns a summary.
		started("parent");
		message(JSON.stringify({ findings: [], overall_correctness: "patch is correct" }));
		event({ type: "turn.completed", usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 } });
		return;
	}
	// The test's first findings session has a fixed ID, and each later one its own.
	const first = join(env.FAKE_LOG!, "thread-1");
	const later = stdin.startsWith("The branch is now at ") || existsSync(first);
	const thread =
		argv[1] === "resume"
			? (env.FAKE_REPAIR_SESSION ?? argv.at(-2)!)
			: later
				? `thread-${randomUUID().slice(0, 8)}`
				: "thread-1";
	writeFileSync(first, "");
	started(thread);
	message("Checking the findings.");
	message(
		thread === "parent"
			? JSON.stringify({ reviewed: false, score: 9, rationale: "No reads.", findings: [] })
			: findingsReply(stdin, env, env.FAKE_CODEX_REPLY || undefined),
	);
	event({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 80, output_tokens: 7 } });
}

/**
 * Antigravity's print mode: the prompt is one stream-json line on stdin, and the turn's workspace is logged as it stood,
 * since quest removes it after the turn. It is signed out, and logs nothing, unless FAKE_AGY is set.
 */
async function agy(call: Invocation): Promise<void> {
	const { argv, env, cwd, exit } = call;
	if (argv[0] === "--version") {
		call.out(env.FAKE_AGY_VERSION ?? "1.6.1");
		return;
	}
	const fake = failures("agy", call, argv[argv.indexOf("--effort") + 1]);
	const loggedIn = env.FAKE_AGY && !fake("FAKE_LOGGED_OUT");
	if (argv[0] === "login") exit(loggedIn ? 0 : 1);
	const stdin: string = JSON.parse(call.stdin).message.content;
	const files = readdirSync(cwd, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
	const workspace = Object.fromEntries(
		files.map((entry) => {
			const path = join(entry.parentPath, entry.name);
			return [path.slice(cwd.length + 1), readFileSync(path, "utf8")];
		}),
	);
	log(env, { argv, stdin, env: shown(env), cwd, workspace });
	const resumed = argv.indexOf("--resume");
	const conversation_id = resumed < 0 ? "conversation-1" : argv[resumed + 1];
	const event = (value: object) => call.out(JSON.stringify(value));
	const result = (fields: object) =>
		event({ event: "result", result: { conversation_id, status: "SUCCESS", response: "", ...fields } });
	const failed = (error: string): never => {
		result({ status: "ERROR", error });
		call.err(`error: ${error}`);
		return exit(1);
	};
	event({ event: "init", conversation_id });
	if (!loggedIn || fake("FAKE_REJECTED")) failed("authentication failed or timed out");
	if (fake("FAKE_LIMITED"))
		failed(
			"Error 429, Message: Quota exhausted., Status: RESOURCE_EXHAUSTED, Details: [map[metadata:map[quotaResetTimeStamp:2030-03-17T17:46:40Z] reason:QUOTA_EXHAUSTED]]",
		);
	// A read no rule allows ends the turn as a success with no reply.
	if (env.FAKE_AGY_DENIED) {
		result({ denied_actions: [{ action: "read_file" }] });
		return;
	}
	const usage = { input_tokens: 600, output_tokens: 90, cache_read_tokens: 400 };
	const diffDir = join(cwd, "..", "diff");
	const reads: { path: string; state: "DONE" | "ERROR"; uri?: boolean; relative?: boolean }[] = env.FAKE_AGY_READS
		? JSON.parse(env.FAKE_AGY_READS)
		: [];
	let stepIndex = 1;
	for (const read of reads) {
		const target = read.relative ? read.path : isAbsolute(read.path) ? read.path : join(diffDir, read.path);
		event({
			event: "step_update",
			step_update: {
				conversation_id,
				step_index: stepIndex++,
				tool_name: "read_file",
				state: read.state,
				tool_info: { parameters: { Path: read.uri ? pathToFileURL(target).href : target } },
			},
		});
	}
	// A step's update repeats as it streams.
	for (const state of ["ACTIVE", "DONE"])
		event({ event: "step_update", step_update: { conversation_id, step_index: stepIndex, state, usage } });
	const reply = findingsReply(stdin, env);
	result({ response: reply, structured_output: env.FAKE_REPLY ? undefined : JSON.parse(reply) });
}

/**
 * Fake reviewer CLIs. Each logs its argv, stdin, and the variables it was
 * given, then answers as the FAKE_* variables say. FAKE_LOGGED_OUT removes the
 * stored login, so only a credential variable the real CLI reads, or Claude
 * Code's switch to a cloud provider, authenticates; like the real ones,
 * `claude auth status` counts such a variable, and `codex login status` counts
 * CODEX_ACCESS_TOKEN but not CODEX_API_KEY, and a Codex turn sent to a custom
 * `model_provider` needs no login. FAKE_REJECTED has the API
 * reject the login in each turn with the real CLI's error, in the style it
 * names. FAKE_LIMITED fails a turn on the account's usage limit with the real
 * CLI's error, naming its reset unless set to `unknown`; Codex's `retried`
 * gives up on a 429, then sleeps through a routed pool's Retry-After, and `retried-reset` names its UTC reset;
 * its `tpm` fails each turn on a TPM rate limit that lifts in 0.05s, `tpm-once` only the first. FAKE_UNREACHABLE has
 * Codex's provider refuse connections, failing the turn once its retries are bounded. FAKE_FAILS limits these to the
 * harnesses and models it lists, comma-separated, so one reviewer fails while the next runs. FAKE_REPLY replaces the
 * findings reply, FAKE_CODEX_REPLY Codex's alone, and FAKE_REPAIR the reply to a schema repair turn. Antigravity is signed
 * out unless FAKE_AGY is set, so it backs up only the tests that ask for it.
 *
 * The FAKE_HANG variables synchronize with other processes, so only a CLI run as one (review-fakes.ts's `spawned`)
 * takes them. FAKE_HANG_CLAUDE and FAKE_HANG_CODEX name FIFOs that a hanging reviewer signals on before its peer reports
 * a limit. FAKE_HANG_STATUS hangs the status check. FAKE_HANG saves the first Codex attempt's PID and lets later turns
 * run; FAKE_HANG_READY names a FIFO that attempt then writes its PID to, once its SIGTERM handler is installed. Opening
 * the Codex FIFO pairs the two turns before the PID write, even when that write fails.
 */
export const CLIS: Record<string, (call: Invocation) => Promise<void>> = { claude, codex, agy };
