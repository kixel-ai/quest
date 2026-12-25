// Codex as a reviewer.

import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { system32 } from "../../sys/program";
import { codexRoute } from "../codex-route";
import { ReviewerUnavailableError } from "../errors";
import { LOGINS, strippedEnvironment } from "../harness";
import { CAPACITY, codexReset, LIMIT, RATE_LIMITED, RETRIED_429, retryAfter } from "../limit";
import { run, workspace } from "../process";
import type { Usage } from "../types";
import { count, json, record, text } from "../values";
import type { Context, Reply, Reviewer } from "./types";

/**
 * Codex runs in its read-only sandbox and never asks for approval, ignoring
 * execpolicy rules that could allow a command past it. It skips the user's
 * config, keeping its login and its custom default provider: that config's project trust would load the
 * checkout's `.codex/config.toml`, whose MCP servers run outside the sandbox
 * before the review starts, even in a worktree of a trusted clone. Codex
 * intends the flag to skip that trust (openai/codex#49333). A zero project-doc
 * budget keeps the checkout's AGENTS.md out, and the base's instructions
 * arrive as developer instructions instead. The skills catalog stays out too.
 * Codex still loads `$CODEX_HOME/AGENTS.md`, with no setting to skip it, and a
 * separate home would split the login's refresh token, so the instructions
 * tell the reviewer to disregard it.
 */
export const codex: Reviewer = {
	status: ["codex", "login", "status"],
	login: LOGINS.codex.command,
	profile: "CODEX_HOME",
	// `codex exec` reads CODEX_API_KEY, though `codex login status` does not count it; it ignores OPENAI_API_KEY.
	// CODEX_ACCESS_TOKEN is an agent identity token, which both read.
	credentials: ["CODEX_API_KEY", "CODEX_ACCESS_TOKEN"],
	routeCredentials: [],
	// A gateway that intercepts TLS needs its CA.
	connection: ["CODEX_CA_CERTIFICATE"],
	codexRoute,
	unauthorized: LOGINS.codex.unauthorized,
	unreachable: /^Connection failed: /,
	// `exec review` runs in a child but reports the parent thread ID, so resuming it loses the reads.
	// Use `ask` for the whole review, with the schema in the very turn that reads the diff.
	resume: (context, session, prompt) => ({
		argv: [
			"codex",
			"exec",
			"resume",
			"--json",
			...codexFlags(context),
			"--output-schema",
			context.schemaFile,
			session,
			"-",
		],
		stdin: prompt,
		env: {},
	}),
	ask: (context, _session, prompt) => ({
		argv: ["codex", "exec", "--json", ...codexFlags(context), "--output-schema", context.schemaFile, "-"],
		stdin: prompt,
		env: {},
	}),
	reader(route) {
		let session: string | undefined;
		let reply: string | undefined;
		let usage: Omit<Usage, "turn"> | undefined;
		let error: string | undefined;
		// Codex already retried a failure it announced with a "Reconnecting... 1/5 (...)" `error` event, unlike the
		// terminal `error` event it sends with the turn's failure.
		let retried = false;
		return {
			line(line) {
				const event = json(line);
				if (event === undefined) return;
				if (event.type === "error" && /^Reconnecting\.\.\. \d+\/\d+/.test(text(event.message) ?? "")) retried = true;
				const item = record(event.item);
				if (event.type === "thread.started") session = text(event.thread_id) ?? session;
				// A turn may narrate before its last message, which holds the answer.
				if (event.type === "item.completed" && item?.type === "agent_message") reply = text(item.text) ?? reply;
				if (event.type === "turn.completed") {
					const reported = record(event.usage) ?? {};
					usage = {
						input: count(reported.input_tokens),
						cached: count(reported.cached_input_tokens),
						output: count(reported.output_tokens),
					};
				}
				// Codex reports retryable stream errors as `error` events and keeps going.
				if (event.type === "turn.failed") error = text(record(event.error)?.message) ?? "the turn failed";
				// Behind a gateway or provider, the first 429 Codex gives up on is the pool's limit, and Codex would next
				// sleep through the pool's Retry-After, which CLIProxyAPI sets to the reset, days away.
				const message = event.type === "error" ? text(event.message) : undefined;
				if (route !== undefined && message !== undefined && RETRIED_429.test(message)) {
					error = message;
					return "end";
				}
			},
			reply(_code, stderr) {
				const own = error ?? "";
				const failure = `${own}\n${stderr}`;
				// The turn's own error settles it first: a limit or rate limit there, even one quoting a 401, else a
				// credential refusal there, before any earlier attempt's message left on stderr.
				const now = new Date();
				const rate = RATE_LIMITED.test(own) && !LIMIT.test(own);
				const explicit = LIMIT.test(own) || rate;
				// Only a rate limit, never a usage limit or cooldown, that Codex gave up on at once may run again.
				const retry = rate && !retried ? retryAfter(own, now) : null;
				// Codex already retried a model at capacity, which names no reset and leaves other models free.
				const limited: Reply["limited"] =
					explicit || LIMIT.test(failure)
						? {
								until: codexReset(own, now) ?? retryAfter(own, now) ?? codexReset(stderr, now),
								outranksLogin: explicit || !LOGINS.codex.unauthorized.test(own),
								...(retry !== null && { retry }),
								kind: rate ? "rate" : "usage",
							}
						: CAPACITY.test(own)
							? { until: null, outranksLogin: true, kind: "capacity" }
							: route !== undefined && RETRIED_429.test(failure)
								? {
										until: codexReset(own, now),
										// A model message proves the gateway accepted this login despite startup 401s.
										outranksLogin: reply !== undefined && RETRIED_429.test(own),
										kind: "retried",
									}
								: undefined;
				return { session, text: reply, usage, error, limited };
			},
		};
	},
};

/**
 * What turns off every Codex tool that reaches past the reply, for a question about data alone: the read-only
 * sandbox still lets a shell read any file, and the rest reach the web or start other agents.
 */
const CODEX_NO_TOOLS = [
	...[
		"shell_tool",
		"unified_exec",
		"multi_agent",
		"image_generation",
		"browser_use",
		"computer_use",
		"goals",
		"view_image",
	].flatMap((feature) => ["-c", `features.${feature}=false`]),
	"-c",
	'web_search="disabled"',
	// Such a question runs outside any checkout, which Codex otherwise refuses.
	"--skip-git-repo-check",
];

/**
 * Codex's Windows sandbox backend: Microsoft's MXC, the only one that keeps a turn read-only and offline without device
 * setup. Ignoring the user config also drops its own pick, so every turn names it.
 */
const CODEX_WINDOWS_SANDBOX = ["-c", 'windows.sandbox="mxc"', "-c", "windows.allow_mxc=true"];

/**
 * Throws unless Codex's sandbox can start a command on this host and denies it a write: Windows' MXC cannot start one in
 * a non-interactive session, such as over SSH, nor Linux's where user namespaces are off, and every tool call a review
 * makes would fail instead. `codex sandbox` has no `--ignore-user-config`, so it runs on an empty home, needing no login,
 * and the review's stripped environment.
 */
export async function codexSandbox(userEnv: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<void> {
	const dir = workspace({ "home/.keep": "" }, userEnv, "codex");
	const env = { ...strippedEnvironment(userEnv), CODEX_HOME: join(dir, "home") };
	const windows = process.platform === "win32";
	try {
		const sandboxed = (command: string) =>
			run(
				[
					"codex",
					"sandbox",
					"-c",
					'sandbox_mode="read-only"',
					...(windows ? CODEX_WINDOWS_SANDBOX : []),
					"--",
					...(windows ? [system32(env, "cmd.exe"), "/d", "/c"] : ["/bin/sh", "-c"]),
					command,
				],
				dir,
				env,
				"",
				{ signal },
			);
		const unavailable = (reason: string) =>
			new ReviewerUnavailableError("codex", "not supported", `Codex's ${windows ? "MXC " : ""}sandbox ${reason}`);
		const started = await sandboxed("exit 0");
		if (started.code !== 0) {
			const code = (started.code ?? 1) >>> 0;
			const shown = code > 0xffff ? `0x${code.toString(16).toUpperCase()}` : String(code);
			const said = started.stderr.trim();
			throw unavailable(
				`could not start a command (exit ${shown}${said ? `: ${said}` : ""})${
					windows ? ", as in a non-interactive session such as over SSH, or with a Codex too old for it" : ""
				}`,
			);
		}
		await sandboxed("echo written>probe");
		if (existsSync(join(dir, "probe"))) throw unavailable("let a read-only command write");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Codex takes model settings as TOML values; a JSON string is a valid TOML string. */
export function codexFlags(context: Context): string[] {
	return [
		"-c",
		'sandbox_mode="read-only"',
		"-c",
		'approval_policy="never"',
		"--ignore-rules",
		"--ignore-user-config",
		"-c",
		"project_doc_max_bytes=0",
		"-c",
		"skills.include_instructions=false",
		"-c",
		`developer_instructions=${JSON.stringify(context.instructions)}`,
		// The user's connected apps, such as mail or a forge with write access, are no reviewer's business, and a
		// change under review could ask for them.
		"-c",
		"features.apps=false",
		// Codex otherwise reconnects to an unreachable provider forever; the provider's own retry budget ends the
		// turn with its connection error, which reports the seat as out.
		"-c",
		"features.unbounded_connection_retries=false",
		// Allow long blocking waits inside Codex unified exec instead of short empty-stdin polling loops.
		"-c",
		"background_terminal_max_timeout=300000",
		...(context.tools === "" ? CODEX_NO_TOOLS : []),
		...(process.platform === "win32" ? CODEX_WINDOWS_SANDBOX : []),
		"-m",
		context.model,
		"-c",
		`model_reasoning_effort=${JSON.stringify(context.effort)}`,
		// Codex ignores the user's config here and no longer reads OPENAI_BASE_URL itself.
		...(context.codexRoute?.gateway ? ["-c", `openai_base_url=${JSON.stringify(context.codexRoute.gateway.url)}`] : []),
		...(context.codexRoute?.provider?.flags ?? []),
	];
}
