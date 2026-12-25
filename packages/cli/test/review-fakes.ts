import { test } from "bun:test";
// The fake Codex and Claude Code CLIs and the fixture clone the review tests run them in.
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { stubEnv } from "@kixel-ai/quest-test-support/stubs";
import type { Output } from "../src/commands/cli";
import { main } from "../src/main";
import { flushReviews } from "../src/review/queue";
import { tempDir } from "./fixture";
import { configureIngest } from "./kixel-fakes";

/** The Kixel Quest every review run posts to, signed in by `setup`. */
export const KIXEL = "https://kixel.example";

/** The fake CLIs are shebang scripts found on a POSIX PATH, which Windows cannot run. */
export const fakes = test.skipIf(process.platform === "win32");

/** Whether the temporary directory matches names case-insensitively, as macOS's default volume does. */
export const caseInsensitive = existsSync(realpathSync(tmpdir()).toUpperCase());

/**
 * A fake-CLI test that runs agy, which quest refuses where names match case-insensitively, and on macOS runs under
 * Seatbelt, which starts no fake script.
 */
export const agyFakes = test.skipIf(process.platform === "win32" || process.platform === "darwin" || caseInsensitive);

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
 * `carries` carries the next one kept open; those it leaves out are restated as listed, and one the prompt says the
 * reviewer already holds open is left out. One without `securityPass` reports it as its findings' titles say.
 */
const REPLY = `
const listed = /<earlier-findings>\\n([\\s\\S]*?)\\n<\\/earlier-findings>/.exec(stdin)?.[1] ?? "";
const earlier = [...listed.matchAll(/^(\\d+)\\. /gm)].map((m) => ({
	finding: Number(m[1]),
	disposition: process.env.FAKE_DISPOSITION ?? "fixed",
	refutation: JSON.parse(process.env.FAKE_REFUTATIONS ?? "{}")[m[1]] ?? null,
	reason: "Checked against the head.",
}));
let reply = (stdin.includes("<validation-error>") ? process.env.FAKE_REPAIR : undefined) ?? process.env.FAKE_REPLY ?? JSON.stringify({ score: 8, rationale: "Lands once the off-by-one is fixed.", findings: [${JSON.stringify(FINDING)}] });
try {
	const parsed = JSON.parse(reply);
	if (parsed && typeof parsed === "object" && !("earlier" in parsed)) reply = JSON.stringify({ ...parsed, earlier });
	// Each finding above low carries the next earlier one kept open, in order; the rest are new.
	const final = { ...(typeof sent === "undefined" && { reviewed: true }), ...JSON.parse(reply) };
	reply = JSON.stringify(final);
	const kept = (Array.isArray(final.earlier) ? final.earlier : []).filter((each) => each.disposition === "open").map((each) => each.finding);
	const carry = (f) => ("carries" in f ? f : { ...f, carries: f.severity === "low" ? null : (kept.shift() ?? null) });
	if (Array.isArray(final.findings)) {
		const own = /<own-findings>\\n([\\s\\S]*?)\\n<\\/own-findings>/.exec(stdin)?.[1].split("\\n") ?? [];
		const findings = final.findings.filter((f) => !own.some((line) => line.endsWith(" " + f.title)));
		if (earlier.length > 0) {
			final.findings = findings.map(carry);
			// The earlier ones kept open that the reply leaves out, as the prompt listed them.
			const told = [...listed.matchAll(/^(\\d+)\\. (\\w+) (PR body|\\S+?)(?::(\\d+))? (.*)\\n {2}(.*)$/gm)];
			if (!("earlier" in parsed))
				for (const [, n, severity, file, line, title, body] of told.filter((each) => kept.includes(Number(each[1]))))
					final.findings.push({ file, line: line ? Number(line) : null, severity, title, body, carries: Number(n) });
		} else final.findings = findings;
		reply = JSON.stringify(final);
	}
	if (Array.isArray(final.findings) && !("securityPass" in final)) reply = JSON.stringify({ ...JSON.parse(reply), securityPass: final.findings.some((f) => /^security pass:/i.test(f.title)) ? "failed" : "clear" });
	if (parsed && typeof parsed === "object" && !("recommendation" in parsed)) reply = JSON.stringify({ ...JSON.parse(reply), recommendation: null });
	const { rulings } = judged();
	if (rulings.length > 0 && parsed && typeof parsed === "object" && !("rulings" in parsed)) reply = JSON.stringify({ ...JSON.parse(reply), rulings });
} catch {}
`;

/** The ids a prompt lists between `<tag>` and `</tag>`, as `[A1]` opens each finding. */
const IDS = (tag: string) =>
	`(stdin.includes("<${tag}>\\n") ? [...stdin.split("<${tag}>\\n")[1].split("</${tag}>")[0].matchAll(/^\\[(\\w+)\\]/gm)].map((m) => m[1]) : [])`;

/**
 * The second reviewer's judgments: `agree` with each finding the prompt lists, or the verdict FAKE_CROSS, a JSON object,
 * names for its id. A repair turn, whose prompt lists none, answers for the last turn's.
 */
const JUDGED = `
const judged = () => {
	const file = require("node:path").join(process.env.FAKE_LOG, "judged");
	const ids = ${IDS("peer-findings")};
	if (ids.length > 0) fs.writeFileSync(file, JSON.stringify(ids));
	const asked = ids.length > 0 ? ids : stdin.includes("<validation-error>") && stdin.includes('"rulings"') ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
	return { rulings: asked.map((id) => ({ id, verdict: JSON.parse(process.env.FAKE_CROSS ?? "{}")[id] ?? "agree", reason: "Checked src/lib.ts:2." })) };
};
`;
/** Whether the turn, whose schema requires `required`, only judges another reviewer's findings. */
const JUDGES = `(required.length === 1 && required[0] === "rulings" && !stdin.includes("<disputed-findings>\\n"))`;

const DISPUTE_REPLY = `(() => { const t = JSON.parse(process.env.FAKE_TIEBREAK ?? "{}"); return JSON.stringify({ rulings: ${IDS("disputed-findings")}.map((id) => ({ id, verdict: t.verdict ?? "dismiss", irreversible: t.irreversible ?? false, reason: "The refutation holds at src/lib.ts:2." })) }); })()`;

/**
 * A tiebreaker-advisor's reply: each disputed finding dismissed as reversible with verdict `keep`, or as FAKE_TIEBREAK,
 * a JSON object of `verdict`, `irreversible`, `adviceVerdict`, `recommendation`, `rationale`, `approaches`, and
 * `steps`, says.
 */
const TIEBREAK_REPLY = `(() => { const t = JSON.parse(process.env.FAKE_TIEBREAK ?? "{}"); const third = stdin.includes("<earlier-runs>\\n"); const rec = t.recommendation ?? "Keep current design"; const approaches = t.approaches ?? [{ name: rec, summary: "Recommended path.", tradeoffs: "Low churn." }, { name: "Alternative", summary: "Other path.", tradeoffs: "Higher churn." }]; return JSON.stringify({ rulings: ${IDS("disputed-findings")}.map((id) => ({ id, verdict: t.verdict ?? "dismiss", irreversible: t.irreversible ?? false, reason: "The refutation holds at src/lib.ts:2." })), approaches, recommendation: rec, verdict: t.adviceVerdict ?? (third ? "continue" : "keep"), test: third ? (t.test ?? "average([1, 2]) returns 1.5") : null, rationale: t.rationale ?? "The current design fits the goal.", steps: t.steps ?? ["Keep the current implementation."] }); })()`;

/**
 * A one-turn question's reply: a checkpoint tiebreaker-advisor's, or a ruling-only tiebreaker's, by the sections its prompt lists; else FAKE_ASK, as an advisor's.
 */
const ASK_REPLY = `((stdin.includes("<commits>\\n") && (stdin.includes("<disputed-findings>\\n") || stdin.includes("<agreed-findings>\\n"))) ? ${TIEBREAK_REPLY} : stdin.includes("<disputed-findings>\\n") ? ${DISPUTE_REPLY} : process.env.FAKE_ASK ?? "{}")`;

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
 * gives up on a 429, then sleeps through a routed pool's Retry-After, and `retried-reset` names its UTC reset;
 * `capacity` fails after retrying a model at capacity; its `tpm` fails each turn on a TPM rate limit
 * that lifts in 0.05s, `tpm-once` only the first, and `tpm-retried` after Codex's own retry. Antigravity's `individual` fails on a subscription's quota, and `throttle` on a throttle lifting in 0.05s. FAKE_UNREACHABLE has Codex's provider refuse
 * connections, failing the turn once its retries are bounded. FAKE_FAILS limits FAKE_LOGGED_OUT, FAKE_REJECTED, and
 * FAKE_LIMITED to the harnesses and models it lists, comma-separated, so one
 * reviewer fails while the next runs. FAKE_QUOTED fails Claude Code's findings
 * turn with a reply that only quotes a limit's message. FAKE_REPLY replaces the
 * findings reply, FAKE_CODEX_REPLY Codex's alone, and FAKE_REPAIR the reply to a schema repair turn. FAKE_CROSS_CRASH crashes Claude Code's turn that judges Codex's findings. FAKE_HANG_CLAUDE and FAKE_HANG_CODEX name FIFOs that a hanging reviewer signals on before its
 * peer reports a limit. FAKE_HANG_STATUS hangs Codex's status check. FAKE_HANG saves the first Codex attempt's PID and lets later turns run; FAKE_HANG_READY names a
 * FIFO that attempt then writes its PID to, once its SIGTERM handler is installed. Opening the Codex FIFO pairs the two turns before the PID write,
 * even when that write fails.
 */
export const FAKES: Record<string, string> = {
	claude: `
const fs = require("node:fs");${LOG}
const argv = process.argv.slice(2);
const stdin = fs.readFileSync(0, "utf8");
// The sandbox check, which no test counts as a call: FAKE_NO_SANDBOX says why the host has none.
if (argv.includes("-p") && stdin === "") {
	console.error(process.env.FAKE_NO_SANDBOX ? "Error: sandbox required but unavailable: " + process.env.FAKE_NO_SANDBOX : "Error: Input must be provided");
	process.exit(1);
}
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(CLAUDE|CODEX|ANTHROPIC|FAKE_HOST|PATH$)/.test(k)));
// The directory --add-dir lets it read, as it stood.
const extra = argv.includes("--add-dir") ? argv[argv.indexOf("--add-dir") + 1] : undefined;
const readable = extra && Object.fromEntries(fs.readdirSync(extra).map((name) => [name, fs.readFileSync(require("node:path").join(extra, name), "utf8")]));
const promptFile = argv[argv.indexOf("--append-system-prompt-file") + 1];
const instructions = argv.includes("--append-system-prompt-file") ? fs.readFileSync(promptFile, "utf8") : undefined;
// The checkout's src/lib.ts, so a test sees which head the turn read.
const lib = fs.existsSync("src/lib.ts") ? fs.readFileSync("src/lib.ts", "utf8") : undefined;
logged({ argv, stdin, env, cwd: process.cwd(), readable, instructions, lib });
// FAKE_FAILS limits the FAKE_* failures to the harnesses, models, model:effort, or model:tiebreak pairs it lists.
const model = argv.includes("--model") ? argv[argv.indexOf("--model") + 1] : argv.includes("-m") ? argv[argv.indexOf("-m") + 1] : undefined;
const effort = argv.includes("--effort") ? argv[argv.indexOf("--effort") + 1] : undefined;
const tiebreak = stdin.includes("<disputed-findings>\\n") || stdin.includes("<agreed-findings>\\n");
const only = process.env.FAKE_FAILS?.split(",");
const fake = (name) => (!only || only.includes("claude") || only.includes(model) || (effort && only.includes(model + ":" + effort)) || (tiebreak && only.includes(model + ":tiebreak")) ? process.env[name] : undefined);
const credential = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"].some((k) => process.env[k]);
const provider = Object.entries(process.env).some(([k, v]) => k.startsWith("CLAUDE_CODE_USE_") && v === "1");
const loggedIn = !fake("FAKE_LOGGED_OUT") || credential || provider;
if (argv[0] === "auth" && fake("FAKE_HANG_STATUS")) {
	const hold = 'const [fifo, escape] = process.argv.slice(1); const fs = require("node:fs"); if (escape) fs.writeFileSync(fifo + ".pid", String(process.pid)); fs.openSync(fifo, "w"); setInterval(() => {}, 1000);';
	require("node:child_process").spawn(process.execPath, ["-e", hold, fake("FAKE_HANG_STATUS"), process.env.FAKE_ESCAPE ?? ""], { stdio: "inherit", detached: !!process.env.FAKE_ESCAPE });
	setInterval(() => {}, 1000);
	return;
}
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
const required = argv.includes("--json-schema") ? (JSON.parse(at("--json-schema")).required ?? []) : [];
const findingsTurn = argv.includes("--resume") || required.includes("findings");
${JUDGED}
const sessionId = argv.includes("--resume") ? at("--resume") : at("--session-id");
// A turn that prints an event and ends with no result: FAKE_NO_RESULT is an exit status, or a signal's name.
const endsWithoutResult = () => {
	const how = fake("FAKE_NO_RESULT");
	if (how === undefined) return;
	if (/^SIG/.test(how)) process.kill(process.pid, how);
	else process.exit(Number(how));
};
// FAKE_NO_RESULT_TURN limits it to the findings turn. FAKE_NO_RESULT_ONCE makes only the first matching process fail.
const noResultOnce = fake("FAKE_NO_RESULT_ONCE");
if (fake("FAKE_NO_RESULT") && (findingsTurn || !process.env.FAKE_NO_RESULT_TURN) && (!noResultOnce || !fs.existsSync(noResultOnce))) {
	if (noResultOnce) fs.writeFileSync(noResultOnce, "failed");
	console.log(JSON.stringify({ type: "system", session_id: sessionId }));
	endsWithoutResult();
}
// A turn that fails without the CLI's error, its reply only quoting a limit's message.
if (process.env.FAKE_QUOTED && findingsTurn) {
	result({ session_id: sessionId, result: "The diff prints: You've hit your weekly limit · resets Nov 5, 3pm (UTC)" });
	process.exit(1);
}
// The limit hits the findings turn, after the review turn passed, or the first beside a hanging Codex, whose findings
// the findings turn would wait for.
if (fake("FAKE_LIMITED") && (findingsTurn || process.env.FAKE_HANG_CODEX)) {
	const ready = process.env.FAKE_HANG_CODEX;
	if (ready) {
		// EOF without a ready byte means Codex failed before publishing its PID. Wait for cancellation.
		const fd = fs.openSync(ready, "r");
		const received = fs.readSync(fd, Buffer.alloc(1), 0, 1, null);
		fs.closeSync(fd);
		if (!received) {
			setInterval(() => {}, 1000);
			return;
		}
	}
	if (fake("FAKE_LIMITED") !== "unknown") {
		console.log(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1900000000 } }));
	}
	result({ session_id: sessionId, is_error: true, result: "You've hit your weekly limit · resets Nov 5, 3pm (UTC)" });
	process.exit(1);
}
// A judging turn that crashes without a login or limit error, as on a dropped connection.
if (process.env.FAKE_CROSS_CRASH && stdin.includes("<peer-findings>")) {
	console.error("socket hang up");
	process.exit(1);
}
const usage = { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 };
if (argv.includes("--resume") && ${JUDGES}) {
	const reply = process.env.FAKE_JUDGE ?? JSON.stringify(judged());
	result({ session_id: sessionId, result: reply, usage: { ...usage, input_tokens: 40, output_tokens: 3 } });
} else if (argv.includes("--session-id") && argv.includes("--json-schema") && !findingsTurn) {
	const reply = ${ASK_REPLY};
	result({
		session_id: at("--session-id"),
		result: reply,
		structured_output: JSON.parse(reply),
		usage: { ...usage, input_tokens: 40, output_tokens: 3 },
	});
} else if (argv.includes("--session-id") && !argv.includes("--json-schema")) {
	result({
		session_id: at("--session-id"),
		result: "Found an off-by-one.",
		...JSON.parse(process.env.FAKE_REVIEW_RESULT ?? "{}"),
		usage,
		modelUsage: {
			"claude-small": { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
			"claude-big": { inputTokens: 10, outputTokens: 50, cacheReadInputTokens: 0, cacheCreationInputTokens: 90 },
		},
	});
} else {
	${REPLY}
	result({
		session_id: sessionId,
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
// FAKE_FAILS limits the FAKE_* failures to the harnesses, models, or model:effort pairs it lists.
const model = argv.includes("--model") ? argv[argv.indexOf("--model") + 1] : argv.includes("-m") ? argv[argv.indexOf("-m") + 1] : undefined;
const effort = argv.find((arg) => arg.startsWith("model_reasoning_effort="))?.split("=")[1]?.replace(/^"|"$/g, "");
const only = process.env.FAKE_FAILS?.split(",");
const fake = (name) => (!only || only.includes("codex") || only.includes(model) || (effort && only.includes(model + ":" + effort)) ? process.env[name] : undefined);
// FAKE_HANG_STATUS names a FIFO that a descendant holds open, sharing the status check's pipes, while the check hangs.
if (argv[0] === "login" && fake("FAKE_HANG_STATUS")) {
	// FAKE_ESCAPE has it leave the check's process group, saving its PID beside the FIFO before opening it, so the PID
	// is there once the FIFO's reader sees it open.
	const hold = 'const [fifo, escape] = process.argv.slice(1); const fs = require("node:fs"); if (escape) fs.writeFileSync(fifo + ".pid", String(process.pid)); fs.openSync(fifo, "w"); setInterval(() => {}, 1000);';
	require("node:child_process").spawn(process.execPath, ["-e", hold, fake("FAKE_HANG_STATUS"), process.env.FAKE_ESCAPE ?? ""], { stdio: "inherit", detached: !!process.env.FAKE_ESCAPE });
	setInterval(() => {}, 1000);
	return;
}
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
if (process.env.FAKE_CONFIG_WARNING) {
	console.error("warning: Untrusted project-local configuration is disabled. Run codex exec --trust to allow project configuration and MCP servers for this and future chats in the project.");
	if (process.env.FAKE_CONFIG_WARNING === "exit") process.exit(1);
}
const pid = process.env.FAKE_HANG;
const ready = process.env.FAKE_HANG_CODEX;
if (pid ? !fs.existsSync(pid) : ready && !fake("FAKE_LIMITED")) {
	// Opening the FIFO waits for Claude's findings turn. Signal readiness only after the
	// handler and marker are in place, without relying on an empty write followed by EOF.
	const fd = ready ? fs.openSync(ready, "w") : undefined;
	if (pid) {
		fs.writeFileSync(pid, String(process.pid));
		const published = process.env.FAKE_HANG_READY;
		// A FIFO open blocks until its reader arrives. Keep SIGTERM's default action until then.
		const receipt = published ? fs.openSync(published, "w") : undefined;
		process.on("SIGTERM", () => setTimeout(() => process.exit(143), 300));
		if (receipt !== undefined) {
			fs.writeSync(receipt, String(process.pid));
			fs.closeSync(receipt);
		}
	}
	if (fd !== undefined) {
		event({ type: "thread.started", thread_id: "thread-1" });
		fs.writeSync(fd, "1");
		fs.closeSync(fd);
	}
	setInterval(() => {}, 1000);
	return;
}
// A custom provider authenticates itself, as with its own auth command, whatever the stored login.
const custom = argv.some((arg) => arg.startsWith("model_provider="));
const loggedIn = !fake("FAKE_LOGGED_OUT") || process.env.CODEX_API_KEY || process.env.CODEX_ACCESS_TOKEN || custom;
const rejected = fake("FAKE_REJECTED") ?? (loggedIn ? undefined : "turn");
// An earlier attempt's cooldown left on stderr, which the turn's own credential refusal outranks.
if (rejected === "after-cooldown") console.error('{"error":{"code":"model_cooldown","message":"All credentials for model ' + model + ' are cooling down","reset_time":"1h"}}');
if (rejected === "turn" || rejected === "after-cooldown") {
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
// A shared org's TPM limit, lifting in a fraction of a second: "tpm" every turn, "tpm-once" only the first.
const tpmMarker = require("node:path").join(process.env.FAKE_LOG, "tpm-once");
if (fake("FAKE_LIMITED") === "tpm" || fake("FAKE_LIMITED") === "tpm-retried" || (fake("FAKE_LIMITED") === "tpm-once" && !fs.existsSync(tpmMarker))) {
	if (fake("FAKE_LIMITED") === "tpm-once") fs.writeFileSync(tpmMarker, "");
	if (fake("FAKE_LIMITED") === "tpm-once" && ready) {
		const fd = fs.openSync(ready, "w");
		fs.writeSync(fd, "1");
		fs.closeSync(fd);
	}
	const launches = require("node:path").join(process.env.FAKE_LOG, "tpm-launches");
	fs.appendFileSync(launches, "1");
	// The first launch fails only once Claude's review turn is running, so the limit cancels it mid-turn.
	if (process.env.FAKE_HANG_CLAUDE && fs.readFileSync(launches, "utf8").length === 1) fs.readFileSync(process.env.FAKE_HANG_CLAUDE);
	if (fake("FAKE_STDERR_401")) console.error("unexpected status 401 Unauthorized: Missing bearer or basic authentication in header");
	const message = "rate limit exceeded: Rate limit reached for " + model + " in organization org-1 on tokens per min (TPM): Limit 30000, Used 29500, Requested 1200. Please try again in 0.05s. Visit https://platform.openai.com/account/rate-limits to learn more.";
	event({ type: "thread.started", thread_id: "thread-1" });
	if (fake("FAKE_LIMITED") === "tpm-retried") event({ type: "error", message: "Reconnecting... 1/5 (" + message + ")" });
	// Like every failure, Codex reports it as a terminal error event too.
	event({ type: "error", message });
	event({ type: "turn.failed", error: { message } });
	process.exit(1);
}
if (fake("FAKE_LIMITED") && fake("FAKE_LIMITED") !== "tpm-once") {
	// A read of the FIFO blocks until Claude's review turn is running, with nothing to poll.
	if (process.env.FAKE_HANG_CLAUDE) fs.readFileSync(process.env.FAKE_HANG_CLAUDE);
	// An earlier attempt's credential error left in the output, which an explicit limit outranks and a bare 429 does not.
	if (fake("FAKE_STDERR_401")) console.error("unexpected status 401 Unauthorized: Missing bearer or basic authentication in header");
	// Redacted from real Codex turns that failed after #2187.
	const message = fake("FAKE_LIMITED") === "retried"
		? "exceeded retry limit, last status: 429 Too Many Requests"
		: fake("FAKE_LIMITED") === "retried-reset"
		? "exceeded retry limit, last status: 429 Too Many Requests. Try again at 2026-12-18 11:17:51 UTC."
		: fake("FAKE_LIMITED") === "capacity"
		? "Selected model is at capacity. Please try a different model."
		: fake("FAKE_LIMITED") === "cooldown"
		? 'unexpected status 429 Too Many Requests: {"error":{"code":"model_cooldown","last_upstream_error":"usage_limit_reached: The usage limit has been reached","message":"All credentials for model ' + model + ' are cooling down","reset_time":"65h14m10s"}}'
		: fake("FAKE_LIMITED") === "unknown"
		? "You've hit your usage limit."
		: "You've hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 5th, 2026 3:15 PM.";
	event({ type: "thread.started", thread_id: "thread-1" });
	if (fake("FAKE_LIMITED") === "retried" || fake("FAKE_LIMITED") === "retried-reset") {
		if (fake("FAKE_STDERR_401") === "before-message") event({ type: "item.completed", item: { type: "agent_message", text: "Checking." } });
		event({ type: "error", message: "Reconnecting... 1/5 (" + message + ")" });
		// A gateway or custom provider's pool sets Retry-After to its reset, which Codex sleeps through.
		if (argv.some((arg) => /^(openai_base_url|model_provider)=/.test(arg))) setInterval(() => {}, 1000);
		else {
			event({ type: "turn.failed", error: { message } });
			process.exit(1);
		}
		return;
	}
	// Codex retries a model at capacity before it gives up on the turn.
	if (fake("FAKE_LIMITED") === "capacity") event({ type: "error", message: "Reconnecting... 1/5 (" + message + ")" });
	event({ type: "error", message });
	event({ type: "turn.failed", error: { message } });
	process.exit(1);
}
const message = (text) => event({ type: "item.completed", item: { type: "agent_message", text } });
const zero = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 };
const schemaPath = argv.includes("--output-schema") ? argv[argv.indexOf("--output-schema") + 1] : undefined;
const required = schemaPath === undefined ? [] : (JSON.parse(fs.readFileSync(schemaPath, "utf8")).required ?? []);
const findingsTurn = argv[1] === "resume" || required.includes("findings");
${JUDGED}
if (argv[1] === "resume" && ${JUDGES}) {
	event({ type: "thread.started", thread_id: argv.at(-2) });
	message(JSON.stringify(judged()));
	event({ type: "turn.completed", usage: { input_tokens: 40, cached_input_tokens: 0, output_tokens: 3 } });
} else if (argv[1] === "review") {
	// Native review reports only the parent ID. Its child reads the diff and returns a summary.
	event({ type: "thread.started", thread_id: "parent" });
	message(JSON.stringify({ findings: [], overall_correctness: "patch is correct" }));
	event({ type: "turn.completed", usage: zero });
} else if (!findingsTurn) {
	const threadId = stdin.startsWith("The branch is now at ") ? "thread-" + require("node:crypto").randomUUID().slice(0, 8) : stdin.includes("<disputed-findings>\\n") || stdin.includes("<agreed-findings>\\n") ? "thread-tiebreak" : "thread-ask";
	event({ type: "thread.started", thread_id: threadId });
	message(${ASK_REPLY});
	event({ type: "turn.completed", usage: { input_tokens: 40, cached_input_tokens: 0, output_tokens: 3 } });
} else {
	// The test's first findings session has a fixed ID, and each later one its own.
	const first = require("node:path").join(process.env.FAKE_LOG, "thread-1");
	const threadId = argv[1] === "resume" ? process.env.FAKE_REPAIR_SESSION ?? argv.at(-2)
		: stdin.startsWith("The branch is now at ") || fs.existsSync(first) ? "thread-" + require("node:crypto").randomUUID().slice(0, 8) : "thread-1";
	fs.writeFileSync(first, "");
	event({ type: "thread.started", thread_id: threadId });
	message("Checking the findings.");
	if (process.env.FAKE_CODEX_REPLY) var sent = (process.env.FAKE_REPLY = process.env.FAKE_REPAIR = process.env.FAKE_CODEX_REPLY);
	${REPLY}
	message(threadId === "parent" ? JSON.stringify({ reviewed: false, score: 9, rationale: "No reads.", findings: [] }) : reply);
	event({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 80, output_tokens: 7 } });
}
`,
	// Antigravity's print mode, which quest runs for one-turn questions: the prompt is one stream-json line on stdin,
	// and the turn's directory is logged as it stood, since quest removes it after the turn.
	agy: `
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");${LOG}
const argv = process.argv.slice(2);
// FAKE_AGY_VERSION stands for an install too old for quest to confine.
if (argv[0] === "--version") {
	console.log(process.env.FAKE_AGY_VERSION ?? "1.5.18");
	process.exit(0);
}
const raw = fs.readFileSync(0, "utf8");
const stdin = raw ? JSON.parse(raw).message.content : "";
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(CLAUDE|CODEX|ANTHROPIC|ANTIGRAVITY|AGY|SSH_|FAKE_HOST|PATH$)/.test(k)));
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
const schemaPath = argv.includes("--json-schema") ? argv[argv.indexOf("--json-schema") + 1] : undefined;
const required = schemaPath === undefined ? [] : (JSON.parse(fs.readFileSync(schemaPath, "utf8")).required ?? []);
const findingsTurn = required.includes("findings");
${JUDGED}
const resumeAt = argv.indexOf("--resume");
const conversation = resumeAt >= 0
	? process.env.FAKE_REPAIR_SESSION ?? argv[resumeAt + 1]
	: findingsTurn
		? "conversation-1"
		: "conversation-ask";
const event = (value) => console.log(JSON.stringify(value));
const result = (fields, ...steps) => {
	const dir = path.dirname(process.cwd());
	const reads = process.env.FAKE_AGY_READS ? JSON.parse(process.env.FAKE_AGY_READS) : [];
	let stepIndex = 1;
	for (const read of reads) {
		const target = path.isAbsolute(read.path) ? read.path : path.join(dir, read.path);
		event({
			event: "step_update",
			step_update: {
				conversation_id: conversation,
				step_index: stepIndex++,
				tool_name: "read_file",
				state: read.state,
				tool_info: { parameters: { Path: read.uri ? pathToFileURL(target).href : target } },
			},
		});
	}
	for (const step of steps)
		event({ event: "step_update", step_update: { conversation_id: conversation, step_index: stepIndex++, state: "DONE", usage: step } });
	event({ event: "result", result: { conversation_id: conversation, status: "SUCCESS", response: "", ...fields } });
};
const fail = (error) => {
	result({ status: "ERROR", error });
	console.error("error: " + error);
	process.exit(1);
};
event({ event: "init", conversation_id: conversation });
if (fake("FAKE_REJECTED")) fail("authentication failed or timed out");
// Antigravity alone crashes before its result, whatever FAKE_FAILS names.
if (process.env.FAKE_AGY_CRASH) process.exit(1);
if (fake("FAKE_LIMITED") === "throttle") fail("Error 429, Message: Resource has been exhausted., Status: RESOURCE_EXHAUSTED, Details: [map[retryDelay:0.05s]]");
if (fake("FAKE_LIMITED") === "individual") fail("Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 54h23m13s.");
if (fake("FAKE_LIMITED")) fail("Error 429, Message: Quota exhausted., Status: RESOURCE_EXHAUSTED, Details: [map[metadata:map[quotaResetTimeStamp:2030-03-17T17:46:40Z] reason:QUOTA_EXHAUSTED]]");
// A turn that prints an event and ends with no result: FAKE_NO_RESULT is an exit status, or a signal's name.
const endsWithoutResult = () => {
	const how = fake("FAKE_NO_RESULT");
	if (how === undefined) return;
	if (/^SIG/.test(how)) process.kill(process.pid, how);
	else process.exit(Number(how));
};
const noResultOnce = fake("FAKE_NO_RESULT_ONCE");
if (fake("FAKE_NO_RESULT") && (!noResultOnce || !fs.existsSync(noResultOnce))) {
	if (noResultOnce) fs.writeFileSync(noResultOnce, "failed");
	endsWithoutResult();
}
// A turn cut off after one model step, as by a dropped connection.
if (fake("FAKE_CUT")) {
	event({ event: "step_update", step_update: { conversation_id: conversation, step_index: 1, state: "DONE", usage: { input_tokens: 300, output_tokens: 20, cache_read_tokens: 0 } } });
	process.exit(1);
}
if (resumeAt >= 0 && ${JUDGES}) {
	const reply = JSON.stringify(judged());
	result({ response: reply + "\\n", structured_output: JSON.parse(reply) }, { input_tokens: 600, output_tokens: 90, cache_read_tokens: 400 });
} else if (findingsTurn) {
	${REPLY}
	const out = stdin.includes("<validation-error>") ? reply : (process.env.FAKE_AGY_REPLY ?? reply);
	result({ response: out + "\\n", structured_output: JSON.parse(out) }, { input_tokens: 600, output_tokens: 90, cache_read_tokens: 400 });
} else {
	const reply = ${ASK_REPLY};
	result({ response: reply + "\\n", structured_output: JSON.parse(reply) }, { input_tokens: 600, output_tokens: 90, cache_read_tokens: 400 });
}
`,
};

/** Without Git's background maintenance, whose lock file comes and goes while a test lists files. */
export const git = (dir: string, ...args: string[]) =>
	execFileSync(
		"git",
		[
			...["-C", dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@localhost"],
			...["-c", "maintenance.auto=false", ...args],
		],
		{ encoding: "utf8" },
	).trim();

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
	/** The checkout's `src/lib.ts` as a Claude Code turn read it, if any. */
	lib?: string;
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
];

/**
 * The non-agent tools quest and the tests run, found on the host's PATH once as the tests load, before any test
 * narrows it.
 */
const TOOLS = (
	process.platform === "win32"
		? []
		: ["git", process.platform === "darwin" ? "lockf" : "flock", "mkfifo", "cat", "true"]
).map((name) => {
	return [name, execFileSync("which", [name], { encoding: "utf8" }).trim()] as const;
});

/**
 * A clone whose origin's main holds instructions and review rules, checked out
 * on a branch that edits a file in `src/`.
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
		"FAKE_HANG_CLAUDE",
		"FAKE_HANG_CODEX",
		"FAKE_HANG_READY",
		"FAKE_CONFIG_WARNING",
		"FAKE_DISPOSITION",
		"FAKE_REFUTATIONS",
		"FAKE_ASK",
		"FAKE_OFFLINE",
		"FAKE_CUT",
		"FAKE_NO_RESULT_ONCE",
		"FAKE_AGY_CRASH",
		"FAKE_CROSS",
		"FAKE_TIEBREAK",
		"FAKE_CROSS_CRASH",
		"FAKE_JUDGE",
		"ANTIGRAVITY_CONVERSATION_ID",
		"QUEST_PROVIDER_QUOTA_PATH",
	]) {
		stubEnv(name, undefined);
	}
	const config = join(dir, "config");
	stubEnv("XDG_CONFIG_HOME", config);
	stubEnv("XDG_STATE_HOME", config);
	configureIngest({ XDG_CONFIG_HOME: config }, KIXEL);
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

/** The effort a Codex or Claude Code turn runs at, or null for a status check. */
export function effortOf(call: Call): string | null {
	const flag = call.argv.indexOf("--effort");
	if (flag >= 0) return call.argv[flag + 1]!;
	const setting = call.argv.find((arg) => arg.startsWith("model_reasoning_effort="));
	return setting ? JSON.parse(setting.slice("model_reasoning_effort=".length)) : null;
}

/** Whether a turn only judges another reviewer's findings, after a review whose own turn already reported. */
export const judges = (call: Call) => call.stdin.startsWith("Another reviewer's findings");

/** The review turns at `effort` (optionally for one harness), leaving out those that only judge. */
export const at = (calls: Call[], effort: string, harness?: "codex" | "claude") =>
	calls.filter(
		(call) =>
			effortOf(call) === effort && !judges(call) && (!harness || (call.argv[0] === "exec") === (harness === "codex")),
	);

export const quest = async (...args: string[]) => {
	const result = await questFrom(undefined, ...args);
	if (
		args.includes("review") &&
		process.env.XDG_STATE_HOME &&
		process.env.XDG_STATE_HOME === process.env.XDG_CONFIG_HOME
	)
		await flushReviews({ env: process.env, fetch, now: Date.now });
	return result;
};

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

/** Run the CLI as `quest` does, prefixed with `<name>=1`. */
async function prefixed(name: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
	const before = process.env[name];
	process.env[name] = "1";
	try {
		return await quest(...args);
	} finally {
		if (before === undefined) delete process.env[name];
		else process.env[name] = before;
	}
}

/** Run the CLI prefixed with `QUEST_USER_ASKED=1`, as the user's own pick attests a checkpoint or acceptance. */
export const asked = (...args: string[]) => prefixed("QUEST_USER_ASKED", args);

/** Run the CLI prefixed with `QUEST_AFK_UNLOCK=1`, as an unattended `/quest-afk` session unlocks a checkpoint. */
export const afk = (...args: string[]) => prefixed("QUEST_AFK_UNLOCK", args);
