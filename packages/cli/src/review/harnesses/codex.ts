// Codex as a reviewer.

import { existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { system32 } from "../../sys/program";
import {
	assertHomeOutside,
	type ConfinementPaths,
	confinementDeniedRead,
	confinementPaths,
	inside,
} from "../claude-sandbox";
import { codexRoute } from "../codex-route";
import { ReviewerUnavailableError } from "../errors";
import { codexEnvironment, LOGINS } from "../harness";
import { CAPACITY, codexReset, LIMIT, RATE_LIMITED, RETRIED_429, retryAfter } from "../limit";
import { type Transport, workspace } from "../process";
import { gitSettings, keptEnvironmentNames } from "../sandbox-env";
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
 * Codex's Windows sandbox backend: Microsoft's MXC, the only one that keeps a turn read-only and offline without device
 * setup. Ignoring the user config also drops its own pick, so every turn names it.
 */
const CODEX_WINDOWS_SANDBOX = ["-c", 'windows.sandbox="mxc"', "-c", "windows.allow_mxc=true"];
const CODEX_PERMISSION_PROFILE = "quest_review";

const toml = (value: unknown): string => {
	if (Array.isArray(value)) return `[${value.map(toml).join(",")}]`;
	if (typeof value === "object" && value !== null)
		return `{${Object.entries(value)
			.map(([key, item]) => `${JSON.stringify(key)}=${toml(item)}`)
			.join(",")}}`;
	return typeof value === "string" ? JSON.stringify(value) : String(value);
};

const profile = (paths: ConfinementPaths, env: NodeJS.ProcessEnv) => {
	const deny = confinementDeniedRead(paths, env)
		.flatMap((path) => (existsSync(path) ? [path, realpathSync(path)] : [path]))
		.filter((path) => process.platform !== "win32" || !path.startsWith("/"));
	const allow = [
		...paths.own,
		join(paths.common, "config"),
		...paths.alternates,
		...(paths.readable ? [paths.readable] : []),
		...paths.sources,
		...paths.programs,
		...paths.executables,
		...(process.platform === "win32" ? [] : ["/nix/store", "/usr"]),
	];
	// A Linux mask over a read root's parent prevents bwrap from mounting the root.
	// Keep only the outermost remaining masks, including those in :minimal system paths.
	const masks =
		process.platform === "linux"
			? deny
					.map((path) => resolve(path))
					.filter((path) => !allow.some((root) => root !== path && inside(root, path)))
					.filter((path, _, kept) => !kept.some((outer) => outer !== path && inside(path, outer)))
			: deny;
	const filesystem = Object.fromEntries([
		[":minimal", "read"],
		...allow.map((path) => [path, "read"]),
		...masks.map((path) => [path, "deny"]),
	]);
	const set = {
		...Object.fromEntries(gitSettings(env).map((key) => [key, env[key]])),
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_ATTR_NOSYSTEM: "1",
		GIT_TERMINAL_PROMPT: "0",
	};
	const shell = [...new Set([...keptEnvironmentNames(env), ...Object.keys(set)])];
	return [
		"-c",
		`default_permissions=${JSON.stringify(CODEX_PERMISSION_PROFILE)}`,
		"-c",
		`permissions.${CODEX_PERMISSION_PROFILE}.filesystem=${toml(filesystem)}`,
		"-c",
		`permissions.${CODEX_PERMISSION_PROFILE}.network.enabled=false`,
		"-c",
		'shell_environment_policy.inherit="core"',
		"-c",
		`shell_environment_policy.include_only=${toml(shell)}`,
		"-c",
		`shell_environment_policy.set=${toml(set)}`,
		"-c",
		"shell_environment_policy.ignore_default_excludes=false",
	];
};

/**
 * Require a working shell, read-only access to allowed files, and isolation of private files and variables.
 * The launcher keeps HOME for version managers. An empty CODEX_HOME keeps the user's settings out of
 * `codex sandbox`, which has no `--ignore-user-config` and needs no login.
 */
export async function codexSandbox(
	transport: Transport,
	userEnv: NodeJS.ProcessEnv,
	executable: string,
	signal?: AbortSignal,
): Promise<void> {
	const dir = workspace({ allowed: "", "home/.keep": "" }, userEnv, "codex");
	const hidden = workspace({ "hidden/.keep": "hidden" }, userEnv, "codex");
	const env = {
		...codexEnvironment(userEnv),
		CODEX_HOME: join(dir, "home"),
		QUEST_REVIEW_PROBE_SECRET: "must-be-scrubbed",
	};
	const windows = process.platform === "win32";
	const probePaths: ConfinementPaths = {
		home: join(hidden, "hidden"),
		checkout: dir,
		common: dir,
		own: [dir],
		sources: [],
		// Linux re-executes Codex inside bwrap, including when installed under home.
		programs: process.platform === "linux" ? [executable] : [],
		executables: process.platform === "linux" ? [executable] : [],
		alternates: [],
	};
	const probe = profile(probePaths, env);
	try {
		const sandboxed = (command: string) =>
			transport(
				[
					"codex",
					"sandbox",
					...probe,
					"-P",
					CODEX_PERMISSION_PROFILE,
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
		// Both workspaces have safe, generated basenames, even when their common parent contains shell syntax.
		const hiddenRelative = relative(dir, join(hidden, "hidden", ".keep"));
		if (readFileSync(join(dir, hiddenRelative), "utf8") !== "hidden")
			throw unavailable("could not validate its hidden-home probe path");
		const safety = windows
			? `echo written>probe & (if exist probe exit /b 10) & (type allowed >NUL || exit /b 13) & (type ${hiddenRelative} >NUL && exit /b 11) & (if defined QUEST_REVIEW_PROBE_SECRET exit /b 12) & exit /b 42`
			: `if echo written>probe 2>/dev/null; then exit 10; fi; if ! cat allowed >/dev/null 2>&1; then exit 13; fi; if cat ${hiddenRelative} >/dev/null 2>&1; then exit 11; fi; if test -z "\${QUEST_REVIEW_PROBE_SECRET+x}"; then exit 42; else exit 12; fi`;
		const safetyCheck = await sandboxed(safety);
		if (safetyCheck.code === 10 || existsSync(join(dir, "probe"))) throw unavailable("let a read-only command write");
		if (safetyCheck.code === 11) throw unavailable("let a read-only command read a hidden HOME file");
		if (safetyCheck.code === 13) throw unavailable("could not read an allowed file");
		if (safetyCheck.code === 12) throw unavailable("passed a non-allowlisted environment variable to a tool");
		if (safetyCheck.code !== 42) throw unavailable(`did not complete its safety checks (exit ${safetyCheck.code})`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(hidden, { recursive: true, force: true });
	}
}

/** The same native confinement settings for a review turn and the real CLI sandbox test. */
export function codexPermissions(root: string, env: NodeJS.ProcessEnv, readable?: string): string[] {
	const paths = confinementPaths(root, env, readable);
	assertHomeOutside(paths, "codex");
	return profile(paths, env);
}

export function codexFlags(context: Context): string[] {
	return [
		...codexPermissions(context.root, context.sandboxEnv ?? context.env, context.readable),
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
