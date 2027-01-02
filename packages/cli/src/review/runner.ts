// Preparing a reviewer's CLI, with its login, route, and environment, and running one turn of it.

import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { nativeRealpath } from "../sys/path";
import { withoutHooks } from "./base";
import type { CodexRoute } from "./codex-route";
import { brief, edges, redacted } from "./diagnostic";
import {
	ModelForbiddenError,
	ProviderRefusal,
	ReviewerUnavailableError,
	ReviewFailure,
	ReviewLimitError,
	STATUS_TIMEOUT_MS,
	StatusTimeoutError,
	TransientReviewFailure,
	UnreviewedError,
} from "./errors";
import { codexEnvironment, type ReviewHarness, strippedEnvironment } from "./harness";
import { REVIEWERS } from "./harnesses";
import { codexSandbox } from "./harnesses/codex";
import type { Reply, Reviewer, Turn } from "./harnesses/types";
import { ended, installed, run, type Transport } from "./process";
import { discard } from "./scratch";
import type { Usage } from "./types";
import { names, set } from "./values";

/** All-zero usage carries no measurement. */
export const reported = (usage: Omit<Usage, "turn"> | undefined): usage is Omit<Usage, "turn"> =>
	usage !== undefined && usage.input + usage.output > 0;

/** The reviewer CLI with the environment it runs in and the error for a login the API rejects. */
export interface Cli {
	harness: ReviewHarness;
	reviewer: Reviewer;
	env: NodeJS.ProcessEnv;
	/** Thrown when a turn fails on authentication, as a logged-out status check fails. */
	unauthorized: string;
	/** The gateway or provider that each Codex turn carries, if any. */
	codexRoute?: CodexRoute;
	/** Runs the CLI's turns. */
	transport: Transport;
	/** Stops the review's CLI turns. */
	signal?: AbortSignal;
	/** The session a failed or cancelled turn had already opened, which spent tokens before it ended. */
	failed?: string;
	/** What that failed turn reported spending before it ended, where its CLI reports it. */
	failedUsage?: Reply["usage"];
}

/** The stored login the status check read, so a session running with another profile can tell. */
function profile(reviewer: Reviewer, env: NodeJS.ProcessEnv): string {
	if (reviewer.profile === undefined) return "";
	const dir = env[reviewer.profile];
	return dir ? ` to the profile ${reviewer.profile}=${dir}` : ` to its default profile (${reviewer.profile} is unset)`;
}

/** The variables among `names` that `env` sets, with their values. */
const pick = (env: NodeJS.ProcessEnv, names: string[]) =>
	Object.fromEntries(names.filter((name) => env[name] !== undefined).map((name) => [name, env[name]]));

/**
 * Codex starts with an allowlist and Claude with the stripped agent environment.
 * Each keeps its stored login and the variables that connect it to its model.
 * A CLI with no stored login, or one sent to a gateway or another provider,
 * also keeps the credentials it would read from the environment. Otherwise a
 * shell's API key never overrides a stored subscription login, so a review is
 * billed as the user's own CLI sessions are. A gateway with no credential of
 * its own would receive the stored login, so it is refused before the CLI runs.
 * For Codex, a gateway judges the credential on the first turn because the
 * status check never asks it. A custom provider carries its own credential
 * variables and skips the status check when it never sends the stored login.
 */
export async function prepare(
	harness: ReviewHarness,
	cwd: string,
	userEnv: NodeJS.ProcessEnv,
	{
		signal,
		transport = run,
		contributor = false,
		parent = [],
	}: {
		signal?: AbortSignal;
		transport?: Transport;
		contributor?: boolean | object | null;
		/** The caller's checkout and Git directory, which hold the change under review as `cwd` does. */
		parent?: readonly string[];
	} = {},
): Promise<Cli> {
	userEnv = withoutHooks(userEnv);
	const reviewer = REVIEWERS[harness];
	// A CLI that is not installed passes the seat on as missing, whatever route or sandbox it would take.
	const executable = installed(reviewer.status[0]!, userEnv);
	if (harness === "codex") await codexSandbox(transport, userEnv, executable, signal);
	// A host-managed provider's route and credentials bill the review through the host, so it runs on the stored login.
	const managed = reviewer.managed?.(userEnv) ?? false;
	const env = managed ? strippedEnvironment(userEnv) : userEnv;
	const bare = reviewer.bareGateway?.(env);
	if (bare) throw new ReviewerUnavailableError(harness, "gateway without credential", bare);
	const codexRoute = reviewer.codexRoute?.(env, [cwd, ...parent]);
	const { gateway, provider } = codexRoute ?? {};
	const routes = gateway ? [gateway.name] : (reviewer.routes?.(env) ?? []);
	if (provider?.key !== undefined && !set(env[provider.key]))
		throw new ReviewerUnavailableError(
			harness,
			"logged out",
			`${harness}'s ${provider.name} reads its key from ${provider.key}, which is unset`,
		);
	const inherited = harness === "codex" ? codexEnvironment(env, provider?.credentials ?? []) : strippedEnvironment(env);
	const connected = {
		...inherited,
		...pick(env, reviewer.connection),
		...pick(env, provider?.credentials ?? []),
	};
	const through = routes.length > 0 ? ` through ${names(routes)}` : provider ? ` through ${provider.name}` : "";
	const host = managed ? ", ignoring the host-managed provider's route" : "";
	const loggedOut = `${harness} is not logged in${profile(reviewer, env)}${through}${host}; run \`${reviewer.login}\``;
	const loggedIn = async (env: NodeJS.ProcessEnv) => {
		// A check that never answers, as one whose CLI waits on a stalled server, passes the question on, while the
		// caller's own abort still stops the run.
		const probe = new AbortController();
		const timer = setTimeout(
			() => probe.abort(new StatusTimeoutError(harness, reviewer.status, STATUS_TIMEOUT_MS)),
			STATUS_TIMEOUT_MS,
		);
		const bounded = signal === undefined ? probe.signal : AbortSignal.any([signal, probe.signal]);
		try {
			// A host that cannot run the CLI is that, whatever its login.
			await reviewer.supported?.(
				transport,
				cwd,
				env,
				bounded,
				contributor === true || (typeof contributor === "object" && contributor !== null),
			);
			return (await transport(reviewer.status, cwd, env, "", { signal: bounded })).code === 0;
		} finally {
			clearTimeout(timer);
		}
	};
	const credentials = [...reviewer.credentials, ...(routes.length > 0 ? reviewer.routeCredentials : [])].filter(
		(name) => set(env[name]),
	);
	const withCredentials = { ...connected, ...pick(env, credentials) };
	const rejected = `${harness} rejected ${names(credentials)}${through}; replace it, or run \`${reviewer.login}\``;
	const shared = { harness, reviewer, transport, signal, ...(codexRoute && { codexRoute }) };
	if (provider && !provider.login)
		return {
			...shared,
			env: connected,
			unauthorized: `${harness} was refused by ${provider.name}; fix that provider's credential`,
		};
	if (routes.length > 0) {
		// Codex's status check ignores CODEX_API_KEY and checks CODEX_ACCESS_TOKEN with OpenAI.
		if (!gateway && !(await loggedIn(withCredentials)))
			throw new ReviewerUnavailableError(harness, "logged out", loggedOut);
		return { ...shared, env: withCredentials, unauthorized: credentials.length > 0 ? rejected : loggedOut };
	}
	if (await loggedIn(connected)) {
		const ignored =
			credentials.length > 0 ? `; quest review strips ${names(credentials)} while a stored login exists` : "";
		return { ...shared, env: connected, unauthorized: `${loggedOut}${ignored}` };
	}
	if (credentials.length === 0) throw new ReviewerUnavailableError(harness, "logged out", loggedOut);
	return { ...shared, env: withCredentials, unauthorized: rejected };
}

/** How long a turn may print no event. */
export const IDLE_TIMEOUT_MS = 10 * 60_000;

/**
 * How long a turn may run while it keeps printing events. It only stops a runaway, before the 55 minutes that agents'
 * foreground commands get. On 2026-12-26, healthy `xhigh` turns finished as late as 19.7 minutes, and a 20-minute limit
 * cut off 17 more that never paused for 4 minutes.
 */
export const TURN_TIMEOUT_MS = 45 * 60_000;

/** `path` as a filesystem path, which a reviewer's read tool may give as a `file:` URI. */
function filePath(path: string): string {
	if (!path.startsWith("file:")) return path;
	try {
		return fileURLToPath(path);
	} catch {
		return path;
	}
}

function canonicalPath(path: string): string {
	try {
		return nativeRealpath(path);
	} catch {
		return path;
	}
}

/**
 * The tracked diff files `call` was given that `reply` reports it tried to read and never could, labeled relative to
 * `call.readable` when set, however the reads spelled their paths.
 */
export function unreadDiffs(call: Turn, reply: Reply, cwd = process.cwd()): string[] {
	if (!call.diffs?.length) return [];
	const anchor = call.workspace?.cwd ?? cwd;
	const base = call.readable !== undefined ? canonicalPath(resolve(anchor, call.readable)) : undefined;
	const read = new Map<string, boolean>();
	for (const each of reply.reads ?? []) {
		const target = canonicalPath(resolve(anchor, filePath(each.path)));
		read.set(target, read.get(target) === true || each.read);
	}
	const missed: string[] = [];
	for (const file of call.diffs) {
		const target = canonicalPath(resolve(anchor, file));
		if (read.get(target) === false)
			missed.push(base !== undefined ? relative(base, target).replaceAll("\\", "/") : file);
	}
	return missed;
}

/** Run one reviewer turn on `model`, failing on any error it reports, and as logged out on an authentication error. */
export async function turn(cli: Cli, call: Turn, cwd: string, model: string, phase: string): Promise<Reply> {
	const reader = cli.reviewer.reader(cli.codexRoute);
	// Stderr diagnostics are not progress. The idle limit ends a hung CLI, and the turn limit one that never finishes.
	const deadline = new AbortController();
	const signal = cli.signal ? AbortSignal.any([cli.signal, deadline.signal]) : deadline.signal;
	const expire = (reason: string) =>
		deadline.abort(new ReviewerUnavailableError(cli.harness, reason, `${cli.harness} ${reason} in the ${phase} phase`));
	const idle = setTimeout(() => expire(`idle timeout after ${IDLE_TIMEOUT_MS / 60_000} minutes`), IDLE_TIMEOUT_MS);
	const limit = setTimeout(() => expire(`turn timeout after ${TURN_TIMEOUT_MS / 60_000} minutes`), TURN_TIMEOUT_MS);
	try {
		let ran: Awaited<ReturnType<Transport>>;
		try {
			const at = call.workspace?.cwd ?? cwd;
			ran = await cli.transport(call.argv, at, { ...cli.env, ...call.env }, call.stdin, {
				reader: {
					...reader,
					line(line) {
						idle.refresh();
						return reader.line(line);
					},
				},
				signal,
			});
		} catch (error) {
			// A cancelled or timed-out turn may have spent tokens in the session it opened.
			if (signal.aborted) {
				const cut = reader.reply(1, "");
				cli.failed = cut.session;
				cli.failedUsage = cut.usage;
			}
			throw error;
		} finally {
			clearTimeout(idle);
			clearTimeout(limit);
		}
		// Codex warns before starting an untrusted turn. Its suggestion to persist trust is never a remedy.
		const stderr =
			cli.harness === "codex"
				? ran.stderr.replace(/^warning: Untrusted project-local configuration is disabled\..*$/gm, "")
				: ran.stderr;
		// A CLI ended by a signal has no exit code, and fails.
		const code = ran.code ?? 1;
		const reply = reader.reply(code, stderr);
		// Some CLIs report provider failures as ordinary messages on successful exits.
		const message = reply.text?.trim() ?? "";
		if (API_ERROR.test(message) || LOGIN_ERROR.test(message) || POLICY.test(message) || FORBIDDEN.test(message))
			reply.error ??= message;
		if (code !== 0 || reply.error !== undefined || reply.unsupported !== undefined) {
			const error = failure(cli, call, model, reply, stderr, ran, phase);
			// A rejected login spent nothing; a limit or any other failure may have.
			const rejected = error instanceof ReviewerUnavailableError && error.reason === "login rejected";
			if (reply.session !== undefined && !rejected) {
				cli.failed = reply.session;
				cli.failedUsage = reply.usage;
			}
			throw error;
		}
		const missed = unreadDiffs(call, reply, cwd);
		if (missed.length > 0) {
			if (reply.session !== undefined) {
				cli.failed = reply.session;
				cli.failedUsage = reply.usage;
			}
			throw new UnreviewedError("reviewed=false", `${model} could not read ${missed.join(", ")}`);
		}
		return reply;
	} finally {
		if (call.workspace) discard(call.workspace.dir);
	}
}

// Match provider diagnostics, not a finding that quotes one from the diff.
const API_ERROR =
	/^(?:API Error:|Unknown (?:slash )?command:|Error (?:running|executing) (?:slash command|\/code-review))/i;
const LOGIN_ERROR =
	/^(?:Failed to authenticate|Invalid API key|Not logged in|Please run \/login|OAuth token revoked|Login expired|401 Unauthorized|Authentication failed|Please sign in)/i;
const POLICY = /^(?:content[_ -]policy[_ -]violation|(?:request|prompt) (?:was )?blocked by (?:the )?content policy)/i;
const FORBIDDEN = /^(?:(?:API Error:|Error|HTTP|unexpected status)\s*403\b|403 Forbidden|permission_denied)/i;
/** What tells a provider's own refusal from the 403 of a proxy, a gateway, or an account without the model. */
const POLICY_BODY = /content[_ -]?(?:policy|filter)|(?:usage|safety|acceptable use) polic/i;
const PROCESS_CRASH = /\b(?:panic(?:ked)?|segmentation fault|uncaught exception|fatal error)\b/i;

const limitError = (harness: ReviewHarness, model: string, limited: NonNullable<Reply["limited"]>) =>
	new ReviewLimitError(harness, limited.until, model, limited.retry ?? null, limited.kind);

/** Why a turn failed: a policy refusal, logged out, at its usage limit, or the CLI's own error. */
function failure(
	cli: Cli,
	call: Turn,
	model: string,
	reply: Reply,
	stderr: string,
	exit: Awaited<ReturnType<Transport>>,
	phase: string,
): Error {
	if (reply.unsupported !== undefined)
		return new ReviewerUnavailableError(cli.harness, "not supported", reply.unsupported);
	// A revoked login can also return 403. Only the current error can distinguish it from a refusal.
	if (LOGIN_ERROR.test(reply.error ?? ""))
		return new ReviewerUnavailableError(cli.harness, "login rejected", cli.unauthorized);
	const own = reply.error?.trim() ?? "";
	const forbidden = reply.status === 403 || FORBIDDEN.test(own);
	const quoted = brief(redacted(own, cli.env));
	if (POLICY.test(own) || (forbidden && POLICY_BODY.test(own)))
		return new ProviderRefusal(
			`${cli.harness} failed: provider refused the request${forbidden ? " (403)" : ""}`,
			`${cli.harness} failed: provider refused the request${forbidden ? " (403)" : ""}: ${quoted}`,
		);
	// A login can expire or be revoked while the status check still passes. A CLI may report it
	// only on stderr, behind a reader's fallback error such as "claude printed no result".
	// An API's 401 confirms it; a matching message does not outweigh a limit that outranks it, as a proxy's
	// cooldown whose output also carries an earlier "401 Unauthorized".
	if (reply.status === 401) return new ReviewerUnavailableError(cli.harness, "login rejected", cli.unauthorized);
	if (reply.limited?.outranksLogin) return limitError(cli.harness, model, reply.limited);
	if (forbidden && !reply.limited) return new ModelForbiddenError(cli.harness, model, quoted);
	if (cli.reviewer.unauthorized.test(`${reply.error ?? ""}\n${stderr}`))
		return new ReviewerUnavailableError(cli.harness, "login rejected", cli.unauthorized);
	if (reply.limited) return limitError(cli.harness, model, reply.limited);
	const interrupted =
		exit.forwarded ||
		(typeof exit.signal === "string" && ["SIGINT", "SIGTERM", "SIGHUP", "SIGKILL"].includes(exit.signal));
	// A sibling may have cancelled this process while its output was being collected. Keep that failure out of retries.
	if (cli.signal?.aborted) return new ReviewFailure(`${cli.harness} cancelled during the ${phase} phase`);
	const said = redacted(edges(stderr), cli.env);
	// The summary is shared, so it says only how the CLI ended and where.
	if (reply.noResult) {
		const summary = `${call.argv[0]} printed no result in the ${phase} phase (${ended(exit)})`;
		const message = said ? `${summary}: ${said}` : summary;
		return interrupted ? new ReviewFailure(summary, message) : new TransientReviewFailure(summary, message);
	}
	if (interrupted) return new ReviewFailure(`${cli.harness} was interrupted during the ${phase} phase`);
	const detail = reply.error === undefined ? said : redacted(reply.error, cli.env);
	const message = `${call.argv[0]} failed${detail ? `: ${detail}` : ` with ${ended(exit)}`}`;
	if (reply.error !== undefined && cli.reviewer.unreachable?.test(reply.error))
		return new ReviewerUnavailableError(cli.harness, "unreachable", message);
	return reply.error === undefined && (stderr.trim() === "" || PROCESS_CRASH.test(stderr))
		? new TransientReviewFailure(`${cli.harness} failed (${ended(exit)})`, message)
		: new ReviewFailure(`${cli.harness} failed (${ended(exit)})`, message);
}
