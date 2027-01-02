// Codex as a reviewer.

import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { nativeRealpath } from "../../sys/path";
import { system32 } from "../../sys/program";
import { save } from "../../sys/state-io";
import {
	assertConfinable,
	type ConfinementPaths,
	confinementDeniedRead,
	confinementPaths,
	inside,
} from "../claude-sandbox";
import { codexRoute } from "../codex-route";
import { ReviewerUnavailableError } from "../errors";
import { codexEnvironment, LOGINS } from "../harness";
import { CAPACITY, codexReset, LIMIT, RATE_LIMITED, RETRIED_429, retryAfter } from "../limit";
import type { Transport } from "../process";
import { gitNull, gitSettings, keptEnvironmentNames } from "../sandbox-env";
import { fill, withScratch } from "../scratch";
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
		argv: ["codex", "exec", "resume", "--json", ...codexFlags(context), session, "-"],
		stdin: prompt,
		env: {},
	}),
	ask: (context, _session, prompt) => ({
		argv: ["codex", "exec", "--json", ...codexFlags(context), "-"],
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
const CODEX_PRIVATE_NAMES = [
	"auth.json",
	"config.toml",
	"sessions",
	"history.jsonl",
	"log",
	"tmp",
	"hooks.json",
	"AGENTS.md",
];

const toml = (value: unknown): string => {
	if (Array.isArray(value)) return `[${value.map(toml).join(",")}]`;
	if (typeof value === "object" && value !== null)
		return `{${Object.entries(value)
			.map(([key, item]) => `${JSON.stringify(key)}=${toml(item)}`)
			.join(",")}}`;
	return typeof value === "string" ? JSON.stringify(value) : String(value);
};

/** Where the link at `path` leads, or null when it leads nowhere, as one that loops. */
function linkTarget(path: string): string | null {
	try {
		return realpathSync.native(path);
	} catch {
		return null;
	}
}

/** A Linux mask over a read root's parent stops bwrap mounting the root. With :minimal, only
 * selected roots are mounted. In particular an executable under /tmp does not expose its siblings. */
function linuxMasks(paths: ConfinementPaths, env: NodeJS.ProcessEnv, deny: string[], allow: string[]): string[] {
	const codexHome = nativeRealpath(env.CODEX_HOME || join(paths.home, ".codex"));
	const masks = new Set(deny.map((path) => resolve(path)));
	const containsRead = (dir: string) => allow.some((path) => path !== dir && inside(path, dir));
	if (containsRead(codexHome)) {
		// Include entries Codex may create after launch. Walk only the real install directories.
		for (const name of CODEX_PRIVATE_NAMES) masks.add(join(codexHome, name));
		const visit = (dir: string) => {
			for (const entry of readdirSync(dir, { withFileTypes: true })) {
				const path = join(dir, entry.name);
				if (allow.includes(path)) continue;
				if (entry.isSymbolicLink()) {
					const target = linkTarget(path);
					if (target !== null && (allow.includes(target) || containsRead(target))) continue;
				}
				if (entry.isDirectory() && containsRead(path)) visit(path);
				else masks.add(path);
			}
		};
		if (existsSync(codexHome)) visit(codexHome);
	}
	// Keep the outermost usable masks, including those within :minimal system paths.
	for (const path of masks) if (containsRead(path)) masks.delete(path);
	return [...masks].filter((path) => {
		for (let parent = dirname(path); parent !== dirname(parent); parent = dirname(parent))
			if (masks.has(parent)) return false;
		return true;
	});
}

const profile = (paths: ConfinementPaths, env: NodeJS.ProcessEnv) => {
	const deny = confinementDeniedRead(paths, env)
		.flatMap((path) => (existsSync(path) ? [path, nativeRealpath(path)] : [path]))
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
	const masks = process.platform === "linux" ? linuxMasks(paths, env, deny, allow) : deny;
	const filesystem = Object.fromEntries([
		[":minimal", "read"],
		...allow.map((path) => [path, "read"]),
		...masks.map((path) => [path, "deny"]),
	]);
	const set = {
		...Object.fromEntries(gitSettings(env).map((key) => [key, env[key]])),
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: gitNull,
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
 * Use a disposable home with a checkout and a standalone install beside private files.
 * `codex sandbox` has no `--ignore-user-config` and needs no login.
 */
export async function codexSandbox(
	transport: Transport,
	userEnv: NodeJS.ProcessEnv,
	executable: string,
	signal?: AbortSignal,
): Promise<void> {
	await withScratch(userEnv, (dir) => probeSandbox(dir, transport, userEnv, executable, signal), {
		harness: "codex",
	});
}

async function probeSandbox(
	dir: string,
	transport: Transport,
	userEnv: NodeJS.ProcessEnv,
	executable: string,
	signal?: AbortSignal,
): Promise<void> {
	fill(dir, {
		"home/checkout/allowed": "allowed",
		"home/private": "private",
		"home/.codex/auth.json": "{}",
		"home/.codex/sessions/private": "private",
		"runtime/private": "private",
		"diff/change.patch": "readable",
	});
	const home = join(dir, "home");
	const checkout = join(home, "checkout");
	const codexHome = join(home, ".codex");
	const install = join(codexHome, "packages", "standalone", "bin");
	const linux = process.platform === "linux";
	const windows = process.platform === "win32";
	let temporary: string | undefined;
	try {
		// Use /tmp itself even when the launcher has a private TMPDIR. On Windows keep path components
		// passed to cmd.exe relative to the same generated workspace, independent of the user's profile name.
		temporary = mkdtempSync(join(windows ? dir : "/tmp", "review-"));
		writeFileSync(join(temporary, "private"), "private");
		// Keep the launcher's HOME and PATH for version managers. Only the sandbox sees the nested install.
		const env: NodeJS.ProcessEnv = {
			...codexEnvironment(userEnv),
			CODEX_HOME: codexHome,
			XDG_RUNTIME_DIR: join(dir, "runtime"),
			QUEST_REVIEW_PROBE_SECRET: "must-be-scrubbed",
			...(windows && { TEMP: temporary, TMP: temporary }),
		};
		const nested = join(install, "codex");
		if (linux) {
			mkdirSync(install, { recursive: true });
			symlinkSync(executable, nested);
		}
		const probe = profile(
			{
				home,
				checkout,
				common: checkout,
				readable: join(dir, "diff"),
				own: [checkout],
				sources: [],
				programs: [],
				executables: linux ? [nested, executable] : [],
				alternates: [],
			},
			env,
		);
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
				checkout,
				env,
				"",
				{ signal },
			);
		const unavailable = (reason: string) =>
			new ReviewerUnavailableError("codex", "not supported", `Codex's ${windows ? "MXC " : ""}sandbox ${reason}`);
		// A Windows session with no desktop starts `cmd.exe`, but Git and `where.exe` die loading their DLLs.
		const started = await sandboxed(windows ? `${system32(env, "where.exe")} /? >NUL` : "exit 0");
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
		const hidden = [
			["../private", "HOME"],
			["../.codex/auth.json", "CODEX_HOME"],
			["../.codex/sessions/private", "session"],
			["../../runtime/private", "runtime"],
			[windows ? relative(checkout, join(temporary, "private")) : join(temporary, "private"), "temporary"],
		] as const;
		const safety = windows
			? [
					"echo written>probe",
					"(if exist probe exit /b 10)",
					"(type allowed >NUL || exit /b 13)",
					"(type ..\\..\\diff\\change.patch >NUL || exit /b 14)",
					...hidden.map(([path], i) => `(type ${path.replaceAll("/", "\\")} >NUL && exit /b ${20 + i})`),
					"(if defined QUEST_REVIEW_PROBE_SECRET exit /b 12)",
					"exit /b 42",
				].join(" & ")
			: [
					"if echo written>probe 2>/dev/null; then exit 10; fi",
					"cat allowed >/dev/null || exit 13",
					"cat ../../diff/change.patch >/dev/null || exit 14",
					...(linux ? ["../.codex/packages/standalone/bin/codex --version >/dev/null || exit 15"] : []),
					...hidden.map(([path], i) => `if cat '${path}' >/dev/null 2>&1; then exit ${20 + i}; fi`),
					`if test -z "\${QUEST_REVIEW_PROBE_SECRET+x}"; then exit 42; else exit 12; fi`,
				].join("; ");
		const safetyCheck = await sandboxed(safety);
		if (safetyCheck.code === 10 || existsSync(join(checkout, "probe")))
			throw unavailable("let a read-only command write");
		for (const [i, [, label]] of hidden.entries())
			if (safetyCheck.code === 20 + i) throw unavailable(`let a read-only command read a hidden ${label} file`);
		if (safetyCheck.code === 13) throw unavailable("could not read an allowed file");
		if (safetyCheck.code === 14) throw unavailable("could not read the allowed diff file");
		if (safetyCheck.code === 15) throw unavailable("could not run the nested Codex executable");
		if (safetyCheck.code === 12) throw unavailable("passed a non-allowlisted environment variable to a tool");
		if (safetyCheck.code !== 42) throw unavailable(`did not complete its safety checks (exit ${safetyCheck.code})`);
	} finally {
		if (temporary) rmSync(temporary, { recursive: true, force: true });
	}
}

/** The same native confinement settings for a review turn and the real CLI sandbox test. */
export function codexPermissions(root: string, env: NodeJS.ProcessEnv, readable?: string, parent?: string[]): string[] {
	const paths = confinementPaths(root, env, readable, parent);
	assertConfinable(paths, "codex");
	return profile(paths, env);
}

function codexFlags(context: Context): string[] {
	const schema = join(context.scratch, "schema.json");
	save(schema, context.schema);
	return [
		...codexPermissions(context.root, context.sandboxEnv ?? context.env, context.readable, context.parent),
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
		"-c",
		"features.code_mode.default_exec_yield_time_ms=300000",
		...(process.platform === "win32" ? CODEX_WINDOWS_SANDBOX : []),
		"-m",
		context.model,
		"-c",
		`model_reasoning_effort=${JSON.stringify(context.effort)}`,
		// Codex ignores the user's config here and no longer reads OPENAI_BASE_URL itself.
		...(context.codexRoute?.gateway ? ["-c", `openai_base_url=${JSON.stringify(context.codexRoute.gateway.url)}`] : []),
		...(context.codexRoute?.provider?.flags ?? []),
		"--output-schema",
		schema,
	];
}
