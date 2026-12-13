import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The CLIs that review PRs; Antigravity never reviews. */
export const REVIEW_HARNESSES = ["claude", "codex"] as const;
export type ReviewHarness = (typeof REVIEW_HARNESSES)[number];

/** The CLIs on Quest's ranked lists. */
export const HARNESSES = [...REVIEW_HARNESSES, "agy"] as const;
export type HarnessName = (typeof HARNESSES)[number];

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
