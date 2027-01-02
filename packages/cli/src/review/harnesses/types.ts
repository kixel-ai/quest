// What a review needs of an agent CLI, which each harness here provides.

import type { CodexRoute } from "../codex-route";
import type { LimitKind } from "../errors";
import type { Transport } from "../process";
import type { Usage } from "../types";

/** What a turn needs to build its command line. */
export interface Context {
	/**
	 * The merge base of `HEAD` with the base's tip, so every turn reviews only
	 * the branch's own change, never the base's newer commits.
	 */
	mergeBase: string;
	/** The checkout at the reviewed head. */
	root: string;
	/** Checkout and Git common directory hidden from this snapshot. */
	parent?: string[];
	/** The seat's private directory outside the checkout, where each turn keeps its workspace. */
	scratch: string;
	/** The review rules and the base's agent instructions, given in place of the checkout's. */
	instructions: string;
	model: string;
	effort: string;
	/** The reply's schema. */
	schema: object;
	/** The environment the reviewer's CLI runs in. */
	env: NodeJS.ProcessEnv;
	sandboxEnv?: NodeJS.ProcessEnv;
	/** The gateway or provider that each Codex turn carries, if any. */
	codexRoute?: CodexRoute;
	/** A directory outside the checkout that Claude may also read, such as one holding a diff too large for the prompt. */
	readable?: string;
	/** Every diff file written under `readable` for this round (main patches and any companion escaped patches). */
	diffs?: string[];
	/**
	 * Whether the change's author can push to the base, so Claude may run any command its sandbox confines. Otherwise,
	 * as for a contributor's PR or an author nobody looked up, it runs only those Claude Code judges read-only.
	 */
	trusted?: boolean;
}

/** One command line of a CLI, and what it runs with. */
export interface Turn {
	argv: string[];
	stdin: string;
	env: NodeJS.ProcessEnv;
	/**
	 * A private directory outside any repository, removed once the turn ends, and the directory the turn runs in
	 * instead of the checkout.
	 */
	workspace?: { dir: string; cwd: string };
	/** The directory holding this round's diff files, used to label unread diff failures. */
	readable?: string;
	/** The diff files written for this round, checked against harnesses that report `read_file` outcomes. */
	diffs?: string[];
}

/** What a turn's output says once its CLI exits. */
export interface Reply {
	session?: string;
	/** The reply's text: the review, or the schema's JSON. */
	text?: string;
	/** The parsed reply, when the CLI enforced the schema itself. */
	structured?: unknown;
	usage?: Omit<Usage, "turn">;
	error?: string;
	/** Why this host cannot run the CLI as quest confines it, found only when the turn started. */
	unsupported?: string;
	/** The API's HTTP status when the turn failed on an API error, if the CLI reports one. */
	status?: number;
	/** The CLI ended without the final result event, so `error` is only the reader's fallback, not the CLI's own. */
	noResult?: true;
	/**
	 * The CLI reported the account's usage limit, which resets at `until` if it named it; read only on a failed turn.
	 * A limit that `outranksLogin`, as Codex's explicit usage limit or cooldown whose own error is no credential refusal,
	 * wins over a credential error's pattern elsewhere in the output; any other limit, as a bare retried 429, does not.
	 */
	limited?: { until: number | null; outranksLogin: boolean; retry?: number; kind?: LimitKind };
	/** Each file read the turn finished, by the path as the CLI gave it, where the CLI reports its reads, as agy does. */
	reads?: { path: string; read: boolean }[];
}

/** Reads one turn's output as it streams. */
export interface Reader {
	/** Read one line of stdout, returning `"end"` once it settles the turn, so the CLI is stopped rather than waited on. */
	line(line: string): "end" | undefined;
	/** The turn's reply once the CLI exited with `code`, given the tail of its stderr. */
	reply(code: number, stderr: string): Reply;
}

/** A reviewer's CLI. */
export interface Reviewer {
	/** Exits non-zero when the CLI is logged out. */
	status: string[];
	/** Throws when this host or install cannot run the CLI as quest confines it, given the directory its status check runs in. */
	supported?(
		transport: Transport,
		dir: string,
		env: NodeJS.ProcessEnv,
		signal?: AbortSignal,
		contributor?: boolean,
	): Promise<void>;
	/** How the user logs in. */
	login: string;
	/** The variable naming the configuration directory, and so the stored login, the status check reads, if any. */
	profile?: string;
	/**
	 * Credentials the CLI reads from the environment, passed when it has no
	 * stored login or a route is set, since a route's credential is meant for it.
	 */
	credentials: string[];
	/**
	 * Credentials only a gateway or provider reads, passed only while a route is
	 * set, so an unused provider key never reaches the reviewer.
	 */
	routeCredentials: string[];
	/**
	 * Variables that set how the CLI reaches its model: a gateway, a cloud
	 * provider and its settings, headers, or a CA certificate. They always pass,
	 * so the review goes where the user's own CLI sessions do.
	 */
	connection: string[];
	/** The variables in `env` that send the CLI's requests to a gateway or another provider. */
	routes?(env: NodeJS.ProcessEnv): string[];
	/**
	 * Codex's route from the environment or user config, which its turns carry past `--ignore-user-config`.
	 */
	codexRoute?(env: NodeJS.ProcessEnv, roots: readonly string[]): CodexRoute | undefined;
	/** Whether the host session manages the CLI's provider, so the routes and credentials in `env` are the host's. */
	managed?(env: NodeJS.ProcessEnv): boolean;
	/** The error for a gateway in `env` with no credential of its own, to which the CLI would send its stored login. */
	bareGateway?(env: NodeJS.ProcessEnv): string | undefined;
	/** Matches the CLI's error for a login or credential the API rejected: expired, revoked, or invalid. */
	unauthorized: RegExp;
	/** Matches the CLI's terminal error for a provider it gave up connecting to, which rules out its every model. */
	unreachable?: RegExp;
	/** A new session's one turn, which replies in the schema. */
	ask(context: Context, session: string, prompt: string): Turn;
	/** A reader for one turn on `route`, the gateway or provider a Codex turn carries. */
	reader(route?: CodexRoute): Reader;
	/** A native review that needs a separate reporting turn in the same session. */
	review?(context: Context, session: string, prompt: string): Turn;
	resume(context: Context, session: string, prompt: string): Turn;
}
