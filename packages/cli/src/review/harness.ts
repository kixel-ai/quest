import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { gitSettings, keptEnvironmentNames } from "./sandbox-env";

/** The CLIs that review PRs. */
export const REVIEW_HARNESSES = ["claude", "codex", "agy"] as const;
export type ReviewHarness = (typeof REVIEW_HARNESSES)[number];

/** The CLIs that run interactive sessions, every one of which also reviews. */
export const HARNESSES = REVIEW_HARNESSES;
export type HarnessName = ReviewHarness;

/** How a CLI's login is restored, and the errors it fails a turn with once the login is gone. */
interface Login {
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
	// Such as "authentication failed or timed out", which it ends a headless turn with.
	agy: {
		command: "agy login",
		unauthorized: /authentication (?:required|failed or timed out)|not logged into Antigravity|Please sign in/,
	},
} as const satisfies Record<ReviewHarness, Login>;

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
	/^QUEST_GATE_(LEASE|COMMAND|ADMIT_LEASE|BOUNDED|PRIORITY|SCOPE|NESTING|CPUS)$/,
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
 * Codex's CLI may use its configured route and provider. Tool subprocesses
 * get a narrower environment from the permission profile's shell policy.
 */
export function codexEnvironment(
	env: NodeJS.ProcessEnv,
	extra: readonly string[] = [],
	platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
	const allowed = new Set([
		"CODEX_HOME",
		"CODEX_CA_CERTIFICATE",
		"OPENAI_BASE_URL",
		"OPENAI_ORGANIZATION",
		"OPENAI_PROJECT",
		"HTTP_PROXY",
		"HTTPS_PROXY",
		"ALL_PROXY",
		"NO_PROXY",
		"http_proxy",
		"https_proxy",
		"all_proxy",
		"no_proxy",
		"SSL_CERT_FILE",
		"SSL_CERT_DIR",
		...gitSettings(env),
		...extra,
	]);
	const normalized = (name: string) => (platform === "win32" ? name.toUpperCase() : name);
	const names = new Set([...allowed].map(normalized));
	const kept = new Set(keptEnvironmentNames(env, platform).map(normalized));
	return Object.fromEntries(
		Object.entries(env).filter(([name]) => kept.has(normalized(name)) || names.has(normalized(name))),
	);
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

/** bwrap cannot mount a checkout or patch beneath a masked /tmp or XDG_RUNTIME_DIR. */
export const linuxReviewDirectory =
	process.platform === "linux" ? join("/var/tmp", `quest-review-${process.getuid!()}`) : undefined;

/** The directory `QUEST_REVIEW_DIR` names in place of the shared one, whose dead snapshots any review may reap. */
export function reviewDirectoryOverride(env: NodeJS.ProcessEnv): string | undefined {
	const dir = env.QUEST_REVIEW_DIR;
	if (dir !== undefined && !isAbsolute(dir))
		throw new Error(`QUEST_REVIEW_DIR must be an absolute path: ${JSON.stringify(dir)}`);
	return dir;
}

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
