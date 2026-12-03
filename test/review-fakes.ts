// The fake Codex and Claude Code CLIs and the fixture clone the review tests run them in.
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "bun:test";

import { type Output, main } from "../packages/cli/src/main";
import { grokUnconfinable, sessionFile } from "../packages/cli/src/review";
import { tempDir } from "./fixture";
import { writeTokens } from "./kixel-fakes";
import { stubEnv } from "./stubs";

/** The Kixel Quest every review run posts to, signed in by `setup`. */
export const KIXEL = "https://kixel.example";

/** The fake CLIs are shebang scripts found on a POSIX PATH, which Windows cannot run. */
export const fakes = test.skipIf(process.platform === "win32");

/** Whether the temporary directory matches names case-insensitively, as macOS's default volume does. */
export const caseInsensitive = existsSync(realpathSync(tmpdir()).toUpperCase());

/** A fake-CLI test that runs agy, which quest refuses where names match case-insensitively. */
export const agyFakes = test.skipIf(process.platform === "win32" || caseInsensitive);

/** A fake-CLI test that runs grok, which quest refuses where it cannot be confined. */
export const grokFakes = test.skipIf(grokUnconfinable() !== undefined || caseInsensitive);

export const FINDING = {
	file: "src/lib.ts",
	line: 2,
	severity: "high",
	title: "Off by one",
	body: "average([3]) is 0.",
};

export const CODEX_LOGGED_OUT =
	"codex is not logged in to its default profile (CODEX_HOME is unset); run `codex login`";
export const CLAUDE_LOGGED_OUT =
	"claude is not logged in to its default profile (CLAUDE_CONFIG_DIR is unset); run `claude auth login`";

/**
 * The findings turn's reply, `reply`: FAKE_REPLY, or one finding. A JSON reply without `earlier` settles
 * each earlier finding the prompt numbers as FAKE_DISPOSITION says, `fixed` by default, and a finding without
 * `carries` carries the next one kept open.
 */
const REPLY = `
const listed = /<earlier-findings>\\n([\\s\\S]*?)\\n<\\/earlier-findings>/.exec(stdin)?.[1] ?? "";
const earlier = [...listed.matchAll(/^(\\d+)\\. /gm)].map((m) => ({
	finding: Number(m[1]),
	disposition: process.env.FAKE_DISPOSITION ?? "fixed",
	reason: "Checked against the head.",
}));
let reply = process.env.FAKE_REPLY ?? JSON.stringify({ score: 8, rationale: "Lands once the off-by-one is fixed.", findings: [${JSON.stringify(FINDING)}] });
try {
	const parsed = JSON.parse(reply);
	if (parsed && typeof parsed === "object" && !("earlier" in parsed)) reply = JSON.stringify({ ...parsed, earlier });
	// Each finding above low carries the next earlier one kept open, in order; the rest are new.
	const final = JSON.parse(reply);
	const kept = (Array.isArray(final.earlier) ? final.earlier : []).filter((each) => each.disposition === "open").map((each) => each.finding);
	const carry = (f) => ("carries" in f ? f : { ...f, carries: f.severity === "low" ? null : (kept.shift() ?? null) });
	if (earlier.length > 0 && Array.isArray(final.findings)) reply = JSON.stringify({ ...final, findings: final.findings.map(carry) });
	if (parsed && typeof parsed === "object" && !("recommendation" in parsed)) reply = JSON.stringify({ ...JSON.parse(reply), recommendation: null });
} catch {}
`;

/**
 * A one-turn question's reply: FAKE_ASK, as an advisor's, else the classifier's, FAKE_RISK, or low (one-seat level S
 * on DEFAULT_SIZE M).
 */
const RISK_REPLY = `(process.env.FAKE_ASK ?? JSON.stringify(process.env.FAKE_RISK ? JSON.parse(process.env.FAKE_RISK) : { tier: "low", reason: "It changes what the library returns." }))`;

/**
 * Records one call as its own file in FAKE_LOG, a directory, renamed into place
 * once whole, named by its microsecond start so the files sort in call order. A
 * fake the review aborts can die mid-write, and a partial line in one shared
 * log would break the reader.
 */
const LOG = `
const logged = (call) => {
	const name = Math.round((performance.timeOrigin + performance.now()) * 1000).toString() + "-" + process.pid;
	const file = require("node:path").join(process.env.FAKE_LOG, name);
	fs.writeFileSync(file + ".tmp", JSON.stringify(call));
	fs.renameSync(file + ".tmp", file + ".json");
};
`;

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
 * gives up on a 429, then sleeps through a routed pool's Retry-After. FAKE_UNREACHABLE has Codex's provider refuse
 * connections, failing the turn once its retries are bounded. FAKE_CLASSIFY fails
 * the classifier's turn of each `<harness>-rejected` or `<harness>-limited` it
 * lists, the same way. FAKE_FAILS limits FAKE_LOGGED_OUT, FAKE_REJECTED, and
 * FAKE_LIMITED to the harnesses and models it lists, comma-separated, so one
 * reviewer fails while the next runs. FAKE_QUOTED fails Claude Code's findings
 * turn with a reply that only quotes a limit's message. FAKE_REPLY replaces the
 * findings reply. FAKE_HANG_CLAUDE and FAKE_HANG_CODEX name FIFOs that a hanging reviewer signals on before its
 * peer reports a limit. FAKE_HANG saves the first Codex attempt's PID and lets later turns run. With both Codex
 * flags set, Claude also signals on the .waiting FIFO so its findings turn arrives before Codex publishes readiness.
 */
export const FAKES: Record<string, string> = {
	claude: `
const fs = require("node:fs");${LOG}
const argv = process.argv.slice(2);
const stdin = fs.readFileSync(0, "utf8");
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(CLAUDE|CODEX|ANTHROPIC|FAKE_HOST|PATH$)/.test(k)));
// The directory --add-dir lets it read, as it stood.
const extra = argv.includes("--add-dir") ? argv[argv.indexOf("--add-dir") + 1] : undefined;
const readable = extra && Object.fromEntries(fs.readdirSync(extra).map((name) => [name, fs.readFileSync(require("node:path").join(extra, name), "utf8")]));
const promptFile = argv[argv.indexOf("--append-system-prompt-file") + 1];
const instructions = argv.includes("--append-system-prompt-file") ? fs.readFileSync(promptFile, "utf8") : undefined;
logged({ argv, stdin, env, cwd: process.cwd(), readable, instructions });
// FAKE_FAILS limits the FAKE_* failures to the harnesses and models it lists.
const model = argv.includes("--model") ? argv[argv.indexOf("--model") + 1] : argv.includes("-m") ? argv[argv.indexOf("-m") + 1] : undefined;
const only = process.env.FAKE_FAILS?.split(",");
const fake = (name) => (!only || only.includes("claude") || only.includes(model) ? process.env[name] : undefined);
const credential = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"].some((k) => process.env[k]);
const provider = Object.entries(process.env).some(([k, v]) => k.startsWith("CLAUDE_CODE_USE_") && v === "1");
const loggedIn = !fake("FAKE_LOGGED_OUT") || credential || provider;
if (argv[0] === "auth") process.exit(loggedIn ? 0 : 1);
const at = (flag) => argv[argv.indexOf(flag) + 1];
if (process.env.FAKE_HANG_CLAUDE && argv.includes("--session-id") && !argv.includes("--json-schema")) {
	fs.writeFileSync(process.env.FAKE_HANG_CLAUDE, "");
	setInterval(() => {}, 1000);
	return;
}
const result = (fields) => console.log(JSON.stringify({ type: "result", is_error: false, ...fields }));
const rejected = fake("FAKE_REJECTED") ?? (loggedIn ? undefined : "status");
if (rejected) {
	const session_id = at("--session-id") ?? at("--resume");
	if (rejected === "status") {
		result({ session_id, is_error: true, api_error_status: 401, result: "Failed to authenticate. API Error: 401 Invalid bearer token" });
	} else if (rejected === "stderr") {
		console.error("Login expired · Please run /login");
	} else {
		result({ session_id, is_error: true, result: "OAuth token revoked · Please run /login" });
	}
	process.exit(1);
}
// A turn that fails without the CLI's error, its reply only quoting a limit's message.
if (process.env.FAKE_QUOTED && argv.includes("--resume")) {
	result({ session_id: at("--resume"), result: "The diff prints: You've hit your weekly limit · resets Nov 5, 3pm (UTC)" });
	process.exit(1);
}
// The limit hits the findings turn, after the review turn passed.
if (fake("FAKE_LIMITED") && argv.includes("--resume")) {
	const ready = process.env.FAKE_HANG_CODEX;
	if (ready) {
		if (process.env.FAKE_HANG) fs.writeFileSync(ready + ".waiting", "");
		fs.readFileSync(ready);
	}
	if (fake("FAKE_LIMITED") !== "unknown") {
		console.log(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1900000000 } }));
	}
	result({ session_id: at("--resume"), is_error: true, result: "You've hit your weekly limit · resets Nov 5, 3pm (UTC)" });
	process.exit(1);
}
const usage = { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 };
const failing = (process.env.FAKE_CLASSIFY ?? "").split(",");
if (argv.includes("--session-id") && argv.includes("--json-schema")) {
	if (failing.includes("claude-rejected")) {
		result({ session_id: at("--session-id"), is_error: true, api_error_status: 401, result: "Failed to authenticate. API Error: 401 Invalid bearer token" });
		process.exit(1);
	}
	if (failing.includes("claude-limited")) {
		console.log(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1900000000 } }));
		result({ session_id: at("--session-id"), is_error: true, result: "You've hit your weekly limit · resets Nov 5, 3pm (UTC)" });
		process.exit(1);
	}
	const reply = failing.includes("claude-unusable") ? JSON.stringify({ tier: "huge", reason: "x" }) : ${RISK_REPLY};
	result({
		session_id: at("--session-id"),
		result: reply,
		structured_output: JSON.parse(reply),
		usage: { ...usage, input_tokens: 40, output_tokens: 3 },
	});
} else if (argv.includes("--session-id")) {
	result({
		session_id: at("--session-id"),
		result: "Found an off-by-one.",
		usage,
		modelUsage: {
			"claude-small": { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
			"claude-big": { inputTokens: 10, outputTokens: 50, cacheReadInputTokens: 0, cacheCreationInputTokens: 90 },
		},
	});
} else {
	${REPLY}
	result({
		session_id: at("--resume"),
		result: reply,
		structured_output: process.env.FAKE_REPLY ? undefined : JSON.parse(reply),
		usage: { ...usage, input_tokens: 5, cache_read_input_tokens: 80, cache_creation_input_tokens: 15, output_tokens: 7 },
		modelUsage: { "claude-big": { inputTokens: 15, outputTokens: 57 } },
	});
}
`,
	codex: `
const fs = require("node:fs");${LOG}
const argv = process.argv.slice(2);
const stdin = fs.readFileSync(0, "utf8");
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(CLAUDE|CODEX|ANTHROPIC|FAKE_HOST|PATH$)/.test(k)));
logged({ argv, stdin, env, cwd: process.cwd() });
// FAKE_FAILS limits the FAKE_* failures to the harnesses and models it lists.
const model = argv.includes("--model") ? argv[argv.indexOf("--model") + 1] : argv.includes("-m") ? argv[argv.indexOf("-m") + 1] : undefined;
const only = process.env.FAKE_FAILS?.split(",");
const fake = (name) => (!only || only.includes("codex") || only.includes(model) ? process.env[name] : undefined);
if (argv[0] === "login") process.exit(fake("FAKE_LOGGED_OUT") && !process.env.CODEX_ACCESS_TOKEN ? 1 : 0);
// Windows' sandbox check: FAKE_SANDBOX "broken" cannot start a command, as in a non-interactive session, and "open"
// runs it unconfined; otherwise it starts and denies every write.
if (argv[0] === "sandbox") {
	const command = argv.slice(argv.indexOf("--") + 1);
	if (process.env.FAKE_SANDBOX === "broken") process.exit(3);
	if (process.env.FAKE_SANDBOX === "open")
		process.exit(require("node:child_process").spawnSync(command[0], command.slice(1), { stdio: "inherit" }).status);
	process.exit(command.at(-1) === "exit 0" ? 0 : 1);
}
const event = (value) => console.log(JSON.stringify(value));
const pid = process.env.FAKE_HANG;
const ready = process.env.FAKE_HANG_CODEX;
if (pid ? !fs.existsSync(pid) : ready) {
	if (pid) {
		if (ready) fs.readFileSync(ready + ".waiting");
		// It takes a while to exit when asked to, as a CLI saving its session does.
		process.on("SIGTERM", () => setTimeout(() => process.exit(143), 300));
		fs.writeFileSync(pid, String(process.pid));
	}
	if (ready) {
		event({ type: "thread.started", thread_id: "thread-1" });
		fs.writeFileSync(ready, "");
	}
	setInterval(() => {}, 1000);
	return;
}
// A custom provider authenticates itself, as with its own auth command, whatever the stored login.
const custom = argv.some((arg) => arg.startsWith("model_provider="));
const loggedIn = !fake("FAKE_LOGGED_OUT") || process.env.CODEX_API_KEY || process.env.CODEX_ACCESS_TOKEN || custom;
const rejected = fake("FAKE_REJECTED") ?? (loggedIn ? undefined : "turn");
if (rejected === "turn") {
	const message = "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://api.openai.com/v1/responses";
	event({ type: "thread.started", thread_id: "thread-1" });
	event({ type: "error", message: "Reconnecting... 1/5 (" + message + ")" });
	event({ type: "turn.failed", error: { message } });
	process.exit(1);
}
if (rejected) {
	console.error("Error: Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.");
	process.exit(1);
}
if (fake("FAKE_UNREACHABLE")) {
	event({ type: "thread.started", thread_id: "thread-1" });
	event({ type: "error", message: "Reconnecting... 1/5 (Connection failed: error sending request)" });
	// Codex reconnects forever unless its retries are bounded.
	if (!argv.includes("features.unbounded_connection_retries=false")) setInterval(() => {}, 1000);
	else {
		event({ type: "turn.failed", error: { message: "Connection failed: error sending request" } });
		process.exit(1);
	}
	return;
}
if (fake("FAKE_LIMITED")) {
	// A read of the FIFO blocks until Claude's review turn is running, with nothing to poll.
	if (process.env.FAKE_HANG_CLAUDE) fs.readFileSync(process.env.FAKE_HANG_CLAUDE);
	const message = fake("FAKE_LIMITED") === "retried"
		? "exceeded retry limit, last status: 429 Too Many Requests"
		: fake("FAKE_LIMITED") === "unknown"
		? "You've hit your usage limit."
		: "You've hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 5th, 2026 3:15 PM.";
	event({ type: "thread.started", thread_id: "thread-1" });
	if (fake("FAKE_LIMITED") === "retried") {
		event({ type: "error", message: "Reconnecting... 1/5 (" + message + ")" });
		// A gateway or custom provider's pool sets Retry-After to its reset, which Codex sleeps through.
		if (argv.some((arg) => /^(openai_base_url|model_provider)=/.test(arg))) setInterval(() => {}, 1000);
		else {
			event({ type: "turn.failed", error: { message } });
			process.exit(1);
		}
		return;
	}
	event({ type: "error", message });
	event({ type: "turn.failed", error: { message } });
	process.exit(1);
}
const message = (text) => event({ type: "item.completed", item: { type: "agent_message", text } });
const zero = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 };
if (argv[1] === "review") {
	event({ type: "thread.started", thread_id: "thread-1" });
	message("Found an off-by-one.");
	event({ type: "turn.completed", usage: zero });
} else if (argv[1] !== "resume") {
	event({ type: "thread.started", thread_id: "thread-classify" });
	const failing = (process.env.FAKE_CLASSIFY ?? "").split(",");
	if (failing.includes("codex-rejected")) {
		event({ type: "turn.failed", error: { message: "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header" } });
		process.exit(1);
	}
	if (failing.includes("codex-limited")) {
		const message = "You've hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 5th, 2026 3:15 PM.";
		event({ type: "turn.failed", error: { message } });
		process.exit(1);
	}
	message(failing.includes("codex-unusable") ? "not JSON" : ${RISK_REPLY});
	event({ type: "turn.completed", usage: { input_tokens: 40, cached_input_tokens: 0, output_tokens: 3 } });
} else {
	event({ type: "thread.started", thread_id: argv[argv.length - 2] });
	message("Checking the findings.");
	${REPLY}
	message(reply);
	event({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 80, output_tokens: 7 } });
}
`,
	// Antigravity's print mode, which quest runs for one-turn questions and third-seat reviews: the prompt is one
	// stream-json line on stdin, and the turn's directory is logged as it stood, since quest removes it after the turn.
	// A turn without --json-schema is a review's first, and one that resumes a conversation with it reports the review.
	agy: `
const fs = require("node:fs");
const path = require("node:path");${LOG}
const argv = process.argv.slice(2);
// FAKE_AGY_VERSION stands for an install too old for quest to confine.
if (argv[0] === "--version") {
	console.log(process.env.FAKE_AGY_VERSION ?? "1.5.18");
	process.exit(0);
}
const raw = fs.readFileSync(0, "utf8");
const stdin = raw ? JSON.parse(raw).message.content : "";
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(CLAUDE|CODEX|ANTHROPIC|ANTIGRAVITY|AGY|FAKE_HOST|PATH$)/.test(k)));
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
	entry.isDirectory() ? walk(path.join(dir, entry.name)).map((name) => entry.name + "/" + name) : [entry.name]);
const workspace = argv[0] === "models" ? null : Object.fromEntries(walk("..").map((name) => [name, fs.readFileSync(path.join("..", name), "utf8")]));
logged({ argv, stdin, env, cwd: process.cwd(), workspace });
const model = argv.includes("--model") ? argv[argv.indexOf("--model") + 1] : undefined;
const only = process.env.FAKE_FAILS?.split(",");
const fake = (name) => (!only || only.includes("agy") || only.includes(model) ? process.env[name] : undefined);
if (argv[0] === "models") {
	if (fake("FAKE_OFFLINE")) {
		console.log("Error: dial tcp: connection refused");
		process.exit(1);
	}
	if (fake("FAKE_LOGGED_OUT")) {
		console.log("Error: Please sign in to view available models. Launch the CLI without arguments to sign in.");
		process.exit(1);
	}
	console.log("gemini-4-neon-high\tGemini 4 Neon (High)");
	process.exit(0);
}
const at = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
const conversation = at("--conversation") ?? (at("--json-schema") ? "conversation-ask" : "conversation-review");
const event = (value) => console.log(JSON.stringify(value));
const result = (fields, ...steps) => {
	for (const [index, step] of steps.entries())
		event({ event: "step_update", step_update: { conversation_id: conversation, step_index: index + 1, state: "DONE", usage: step } });
	event({ event: "result", result: { conversation_id: conversation, status: "SUCCESS", response: "", ...fields } });
};
const fail = (error) => {
	result({ status: "ERROR", error });
	console.error("error: " + error);
	process.exit(1);
};
event({ event: "init", conversation_id: conversation });
if (fake("FAKE_REJECTED")) fail("authentication failed or timed out");
// FAKE_DENY ends a first turn on a denied read, as agy's print mode does, and lets a resumed one through; "always"
// denies the resumed one too.
if (fake("FAKE_DENY") && (fake("FAKE_DENY") === "always" || !at("--conversation"))) {
	result({ denied_actions: [{ action: "read_file(/etc/hosts)" }] }, { input_tokens: 100, output_tokens: 5, cache_read_tokens: 0 });
	process.exit(0);
}
if (fake("FAKE_LIMITED")) fail("Error 429, Message: Quota exhausted., Status: RESOURCE_EXHAUSTED, Details: [map[metadata:map[quotaResetTimeStamp:2030-03-17T17:46:40Z] reason:QUOTA_EXHAUSTED]]");
// A turn cut off after one model step, as by a dropped connection.
if (fake("FAKE_CUT")) {
	event({ event: "step_update", step_update: { conversation_id: conversation, step_index: 1, state: "DONE", usage: { input_tokens: 300, output_tokens: 20, cache_read_tokens: 0 } } });
	process.exit(1);
}
if (!at("--json-schema")) {
	result({ response: "Found an off-by-one." }, { input_tokens: 500, output_tokens: 60, cache_read_tokens: 0 });
} else if (at("--conversation")) {
	${REPLY}
	let structured;
	try { structured = JSON.parse(reply); } catch {}
	result({ response: reply + "\\n", structured_output: structured }, { input_tokens: 700, output_tokens: 30, cache_read_tokens: 500 });
} else {
	const reply = ${RISK_REPLY};
	result({ response: reply + "\\n", structured_output: JSON.parse(reply) }, { input_tokens: 600, output_tokens: 90, cache_read_tokens: 400 });
}
`,
	// Grok Build's headless JSON: one object once the turn ends, or an error object on a failed one. Its status check
	// exits 0 logged out too, saying so. Each turn runs in its session's own directory, which is logged as it stood.
	grok: `
const fs = require("node:fs");
const path = require("node:path");${LOG}
const argv = process.argv.slice(2);
const at = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
const stdin = at("--prompt-file") ? fs.readFileSync(at("--prompt-file"), "utf8") : "";
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(CLAUDE|CODEX|ANTHROPIC|GROK|XAI|FAKE_HOST|PATH$)/.test(k)));
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
	entry.isDirectory() ? walk(path.join(dir, entry.name)).map((name) => entry.name + "/" + name) : [entry.name]);
const workspace = argv[0] === "models" ? null : Object.fromEntries(walk(".").map((name) => [name, fs.readFileSync(name, "utf8")]));
logged({ argv, stdin, env, cwd: process.cwd(), workspace });
const model = argv.includes("--model") ? argv[argv.indexOf("--model") + 1] : undefined;
const only = process.env.FAKE_FAILS?.split(",");
const fake = (name) => (!only || only.includes("grok") || only.includes(model) ? process.env[name] : undefined);
if (argv[0] === "models") {
	console.log(fake("FAKE_LOGGED_OUT") ? "You are not authenticated." : "You are logged in with grok.com.");
	console.log("\\nDefault model: grok-4.7");
	process.exit(0);
}
const session = at("--resume") ?? at("--session-id");
const out = (value) => console.log(JSON.stringify(value, null, 2));
const usage = (input, cached, output) => ({ input_tokens: input, cache_read_input_tokens: cached, cache_creation_input_tokens: 0, output_tokens: output, reasoning_tokens: 0, total_tokens: input + cached + output });
const fail = (message) => {
	out({ type: "error", message, cwd: process.cwd() });
	console.error("Error: " + message);
	process.exit(1);
};
if (fake("FAKE_REJECTED")) fail("Your session has expired. Run \`grok login\` to sign in again.");
if (fake("FAKE_LIMITED")) fail("You've hit the credit limit for your plan.");
if (fake("FAKE_UNCONFINED")) console.error("warning: sandbox could not be applied: Landlock is not supported by this kernel");
const result = (text, tokens, structured) => out({ text, stopReason: "end_turn", sessionId: session, cwd: process.cwd(), usage: tokens, num_turns: 1, ...(structured && { structuredOutput: structured }) });
if (!at("--json-schema")) {
	result("Found an off-by-one.", usage(400, 100, 60));
} else if (at("--resume")) {
	${REPLY}
	let structured;
	try { structured = JSON.parse(reply); } catch {}
	result(reply, usage(200, 500, 30), structured);
} else {
	const reply = ${RISK_REPLY};
	result(reply, usage(200, 400, 90), JSON.parse(reply));
}
`,
};

export const git = (dir: string, ...args: string[]) =>
	execFileSync("git", ["-C", dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", ...args], {
		encoding: "utf8",
	}).trim();

export function write(dir: string, path: string, text: string) {
	mkdirSync(join(dir, path, ".."), { recursive: true });
	writeFileSync(join(dir, path), text);
}

export interface Setup {
	repo: string;
	bin: string;
	/** Every logged invocation of the fake Codex and Claude Code. */
	calls(): Call[];
}

export interface Call {
	argv: string[];
	stdin: string;
	env: Record<string, string>;
	cwd: string;
	/** The instructions Claude read from its prompt file. */
	instructions?: string;
	/** The files of the directory a Claude Code turn was let read beside the checkout, as they stood. */
	readable?: Record<string, string> | undefined;
	/** The files of an Antigravity turn's directory, beside and in its working directory, as it ran. */
	workspace?: Record<string, string> | null;
}

/** Credentials and routes the running session may hold, cleared so each test sets its own. */
const HOST_CREDENTIALS = [
	"ANTHROPIC_API_KEY",
	"ANTHROPIC_AUTH_TOKEN",
	"ANTHROPIC_AWS_API_KEY",
	"ANTHROPIC_BASE_URL",
	"ANTHROPIC_CUSTOM_HEADERS",
	"ANTHROPIC_FOUNDRY_API_KEY",
	"ANTHROPIC_FOUNDRY_AUTH_TOKEN",
	"CLAUDE_CODE_OAUTH_TOKEN",
	"CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST",
	...["BEDROCK", "VERTEX", "FOUNDRY", "MANTLE", "ANTHROPIC_AWS", "ANTHROPIC_GOOGLE_CLOUD"].map(
		(provider) => `CLAUDE_CODE_USE_${provider}`,
	),
	"CODEX_API_KEY",
	"CODEX_ACCESS_TOKEN",
	"CODEX_CA_CERTIFICATE",
	"XAI_API_KEY",
];

/**
 * The non-agent tools quest and the tests run, found on the host's PATH once as the tests load, before any test
 * narrows it.
 */
const TOOLS = (
	process.platform === "win32" ? [] : ["git", process.platform === "darwin" ? "lockf" : "flock", "mkfifo", "true"]
).map((name) => {
	return [name, execFileSync("which", [name], { encoding: "utf8" }).trim()] as const;
});

/**
 * A clone whose origin's main holds instructions and review rules, checked out
 * on a branch that edits its own AGENTS.md and a file in `src/`.
 */
export function setup(
	host: "CLAUDECODE" | "CODEX_THREAD_ID" | null = "CLAUDECODE",
	instructions = "BASE-ROOT rule\n",
): Setup {
	const dir = tempDir();
	const bin = join(dir, "bin");
	mkdirSync(bin);
	if (process.platform !== "win32")
		for (const [name, body] of Object.entries(FAKES)) {
			writeFileSync(join(bin, name), `#!${process.execPath}\n${body}`);
			chmodSync(join(bin, name), 0o755);
		}
	const origin = join(dir, "origin.git");
	execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
	const repo = join(dir, "repo");
	execFileSync("git", ["init", "-q", "-b", "main", repo]);
	write(repo, "AGENTS.md", instructions);
	write(repo, "src/AGENTS.md", "BASE-SRC rule\n");
	write(repo, "docs/AGENTS.md", "BASE-DOCS rule\n");
	write(repo, "REVIEW.md", "BASE-REVIEW rule\n");
	write(repo, "src/lib.ts", "export const x = 1;\n");
	write(repo, ".gitignore", ".tmp/\n");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "base");
	git(repo, "remote", "add", "origin", origin);
	git(repo, "push", "-q", "origin", "main");
	git(repo, "checkout", "-qb", "feature");
	write(repo, "AGENTS.md", "HEAD-ROOT rule\n");
	write(repo, "src/lib.ts", "export const x = 2;\n");
	git(repo, "commit", "-qam", "change");

	const log = join(dir, "calls");
	mkdirSync(log);
	stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
	stubEnv("FAKE_LOG", log);
	// A home of its own, so the host's CLI configs, such as Codex's default provider, never reach a review.
	stubEnv("HOME", dir);
	// The session's own profile would change the logged-out errors.
	const unset = [
		...HOST_CREDENTIALS,
		"CLAUDECODE",
		"CODEX_THREAD_ID",
		"CLAUDE_CONFIG_DIR",
		"CODEX_HOME",
		"GROK_HOME",
		"OPENAI_BASE_URL",
	];
	for (const name of [
		...unset,
		"FAKE_LOGGED_OUT",
		"FAKE_REJECTED",
		"FAKE_LIMITED",
		"FAKE_FAILS",
		"FAKE_QUOTED",
		"FAKE_HANG",
		"FAKE_HANG_CODEX",
		"FAKE_DISPOSITION",
		"FAKE_RISK",
		"FAKE_CLASSIFY",
		"FAKE_ASK",
		"FAKE_OFFLINE",
		"FAKE_CUT",
		"FAKE_DENY",
		"FAKE_UNCONFINED",
		"ANTIGRAVITY_CONVERSATION_ID",
	]) {
		stubEnv(name, undefined);
	}
	// Every run that records posts to Kixel Quest, so the host is signed in.
	const config = join(dir, "config");
	stubEnv("XDG_CONFIG_HOME", config);
	stubEnv("QUEST_KIXEL_URL", KIXEL);
	stubEnv("QUEST_FORGE", undefined);
	writeTokens({ XDG_CONFIG_HOME: config }, { [KIXEL]: "secret" });
	if (host === "CLAUDECODE") stubEnv("CLAUDECODE", "1");
	if (host === "CODEX_THREAD_ID") stubEnv("CODEX_THREAD_ID", "parent");
	// Only whole calls: a fake's unfinished write stays a .tmp file.
	const read = (path: string) =>
		readdirSync(path)
			.filter((name) => name.endsWith(".json"))
			.sort()
			.map((name) => JSON.parse(readFileSync(join(path, name), "utf8")));
	return { repo, bin, calls: () => read(log) };
}

/** Put only the non-agent tools and the named fake CLIs on `PATH`, so no other agent CLI is found. */
export function only(s: Setup, ...names: string[]): void {
	const dir = tempDir();
	for (const [name, path] of TOOLS) symlinkSync(path, join(dir, name));
	for (const name of names) symlinkSync(join(s.bin, name), join(dir, name));
	stubEnv("PATH", dir);
}

/** Delete a fake CLI and leave only the others and the non-agent tools on `PATH`, so no installed one answers for it. */
export function without(s: Setup, name: string): void {
	rmSync(join(s.bin, name));
	only(s, ...readdirSync(s.bin));
}

/**
 * Classify `s`'s head with the fakes as they stand and keep only that classification, which a later round on the same
 * head reuses, so a test of how the reviewers' CLIs run sees no classifier turn and no earlier round.
 */
export async function classified(s: Setup): Promise<void> {
	const first = await quest("--root", s.repo, "review");
	if (first.code !== 0) throw new Error(first.stderr);
	const path = sessionFile(join(s.repo, ".git"), "feature");
	const { branch, classified, floor } = JSON.parse(readFileSync(path, "utf8"));
	writeFileSync(path, JSON.stringify({ branch, sessions: [], tallies: [], classified, floor }));
	const log = join(s.bin, "..", "calls");
	for (const name of readdirSync(log)) rmSync(join(log, name));
}

/** The effort a Codex or Claude Code turn runs at, or null for a status check. */
export function effortOf(call: Call): string | null {
	const flag = call.argv.indexOf("--effort");
	if (flag >= 0) return call.argv[flag + 1]!;
	const setting = call.argv.find((arg) => arg.startsWith("model_reasoning_effort="));
	return setting ? JSON.parse(setting.slice("model_reasoning_effort=".length)) : null;
}

/** The turns at `effort`, so two seats on the same CLI read apart. */
export const at = (calls: Call[], effort: string) => calls.filter((call) => effortOf(call) === effort);

export const quest = (...args: string[]) => questFrom(undefined, ...args);

/** Run the CLI as the quest executing from `entry`, as `bin.ts` reports it. */
export async function questFrom(
	entry: string[] | undefined,
	...args: string[]
): Promise<{ code: number; stdout: string; stderr: string }> {
	let stdout = "";
	let stderr = "";
	const out: Output = {
		stdout: (text) => {
			stdout += text;
		},
		stderr: (text) => {
			stderr += text;
		},
		entry,
	};
	const code = await main(args, out);
	return { code, stdout, stderr };
}
