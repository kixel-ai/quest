// Preparing a reviewer's CLI, with its login, route, and environment, and running one turn of it.

import { rmSync } from "node:fs";
import { join } from "node:path";
import { save } from "../sys/state-io";
import { localQuotaLimit, recordObservedLimit } from "../telemetry/provider-quota";
import type { Captured } from "./advise";
import type { CodexRoute } from "./codex-route";
import {
	ProviderRefusal,
	ReviewerUnavailableError,
	ReviewFailure,
	ReviewLimitError,
	STATUS_TIMEOUT_MS,
	StatusTimeoutError,
	TransientReviewFailure,
	UnreviewedError,
} from "./errors";
import { unreadDiffs, withoutHooks } from "./export";
import { type HarnessName, strippedEnvironment } from "./harness";
import { CLIS } from "./harnesses";
import { agyEnvironment } from "./harnesses/agy";
import { windowsSandbox } from "./harnesses/codex";
import type { Asker, Reader, Reply, Turn } from "./harnesses/types";
import { ended, installed, run, TAIL, workspace } from "./process";
import type { Usage } from "./types";
import { digest, names, set } from "./values";

/** All-zero usage carries no measurement. */
export const reported = (usage: Omit<Usage, "turn"> | undefined): usage is Omit<Usage, "turn"> =>
	usage !== undefined && usage.input + usage.output > 0;

/** The reviewer CLI with the environment it runs in and the error for a login the API rejects. */
export interface Cli {
	harness: HarnessName;
	reviewer: Asker;
	env: NodeJS.ProcessEnv;
	/** Thrown when a turn fails on authentication, as a logged-out status check fails. */
	unauthorized: string;
	/** The gateway or provider that each Codex turn carries, if any. */
	codexRoute?: CodexRoute;
	/** Stops the review's CLI turns. */
	signal?: AbortSignal;
	/** Clock used for local quota checks and observed-limit timestamps. */
	now?: () => number;
	/** The session a failed or cancelled turn had already opened, which spent tokens before it ended. */
	failed?: string;
	/** What that failed turn reported spending before it ended, where its CLI reports it. */
	failedUsage?: Reply["usage"];
	failedCaptured?: Captured;
}

/** The stored login the status check read, so a session running with another profile can tell. */
function profile(reviewer: Asker, env: NodeJS.ProcessEnv): string {
	if (reviewer.profile === undefined) return "";
	const dir = env[reviewer.profile];
	return dir ? ` to the profile ${reviewer.profile}=${dir}` : ` to its default profile (${reviewer.profile} is unset)`;
}

/** The variables among `names` that `env` sets, with their values. */
const pick = (env: NodeJS.ProcessEnv, names: string[]) =>
	Object.fromEntries(names.filter((name) => env[name] !== undefined).map((name) => [name, env[name]]));

/**
 * Prepare the reviewer: the user's environment minus `STRIPPED`, so the CLI
 * uses its stored login, as any launched agent does, plus the variables that
 * connect it to its model, so it reaches it the way the user's own CLI does.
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
	harness: HarnessName,
	cwd: string,
	userEnv: NodeJS.ProcessEnv,
	signal?: AbortSignal,
	model?: string,
	now: () => number = Date.now,
): Promise<Cli> {
	userEnv = withoutHooks(userEnv);
	const reviewer = CLIS[harness];
	// A CLI that is not installed passes the seat on as missing, whatever route or sandbox it would take.
	installed(reviewer.status[0]!, userEnv);
	// Skip an exhausted local agy account before spawning status checks or sandboxed turns.
	if (harness === "agy" && model !== undefined) {
		const limited = localQuotaLimit(harness, model, userEnv, now());
		if (limited !== null) throw new ReviewLimitError(harness, limited.until, model);
	}
	if (process.platform === "win32" && harness === "codex") await windowsSandbox(userEnv, signal);
	// A host-managed provider's route and credentials bill the review through the host, so it runs on the stored login.
	const managed = reviewer.managed?.(userEnv) ?? false;
	const env = managed ? strippedEnvironment(userEnv) : userEnv;
	const bare = reviewer.bareGateway?.(env);
	if (bare) throw new ReviewerUnavailableError(harness, "gateway without credential", bare);
	const codexRoute = reviewer.codexRoute?.(env, cwd);
	const { gateway, provider } = codexRoute ?? {};
	const routes = gateway ? [gateway.name] : (reviewer.routes?.(env) ?? []);
	if (provider?.key !== undefined && !set(env[provider.key]))
		throw new ReviewerUnavailableError(
			harness,
			"logged out",
			`${harness}'s ${provider.name} reads its key from ${provider.key}, which is unset`,
		);
	const baseConnected = {
		...strippedEnvironment(env),
		...pick(env, reviewer.connection),
		...pick(env, provider?.credentials ?? []),
	};
	const connected = harness === "agy" ? agyEnvironment(baseConnected) : baseConnected;
	const through = routes.length > 0 ? ` through ${names(routes)}` : provider ? ` through ${provider.name}` : "";
	const host = managed ? ", ignoring the host-managed provider's route" : "";
	const loggedOut = `${harness} is not logged in${profile(reviewer, env)}${through}${host}; run \`${reviewer.login}\``;
	const loggedIn = async (env: NodeJS.ProcessEnv) => {
		const dir = reviewer.isolated ? workspace({}, env, harness) : cwd;
		let printed = "";
		const reader: Reader = {
			line: (line) => {
				printed = `${printed}${line}\n`.slice(-TAIL);
			},
			reply: () => ({}),
		};
		try {
			// A host that cannot run the CLI is that, whatever its login.
			reviewer.supported?.(dir, env);
			// A check that never answers, as one whose CLI waits on a stalled server, passes the question on, while the
			// caller's own abort still stops the run.
			const sandbox = reviewer.sandbox?.(dir, env);
			const probe = new AbortController();
			const timer = setTimeout(
				() => probe.abort(new StatusTimeoutError(harness, reviewer.status, STATUS_TIMEOUT_MS)),
				STATUS_TIMEOUT_MS,
			);
			let exit: Awaited<ReturnType<typeof run>>;
			try {
				exit = await run(reviewer.status, dir, { ...env, ...sandbox?.env }, "", {
					reader,
					signal: signal === undefined ? probe.signal : AbortSignal.any([signal, probe.signal]),
					sandbox: sandbox?.profile,
				});
			} finally {
				clearTimeout(timer);
			}
			const { code, stderr } = exit;
			const output = `${printed}${stderr}`.trim();
			// A remote check that failed for another reason than the login, as on a network error, is no logout, but
			// still leaves this CLI unable to answer, so the question passes on.
			if (code !== 0 && reviewer.remoteStatus && !reviewer.unauthorized.test(output))
				throw new ReviewerUnavailableError(
					harness,
					"unavailable",
					`\`${reviewer.status.join(" ")}\` failed: ${output || ended(exit)}`,
				);
			return code === 0;
		} finally {
			if (dir !== cwd) rmSync(dir, { recursive: true, force: true });
		}
	};
	const credentials = [...reviewer.credentials, ...(routes.length > 0 ? reviewer.routeCredentials : [])].filter(
		(name) => set(env[name]),
	);
	const withCredentials = { ...connected, ...pick(env, credentials) };
	const rejected = `${harness} rejected ${names(credentials)}${through}; replace it, or run \`${reviewer.login}\``;
	const carried = { ...(codexRoute && { codexRoute }), now };
	if (provider && !provider.login)
		return {
			harness,
			reviewer,
			env: connected,
			unauthorized: `${harness} was refused by ${provider.name}; fix that provider's credential`,
			signal,
			...carried,
		};
	if (routes.length > 0) {
		// Codex's status check ignores CODEX_API_KEY and checks CODEX_ACCESS_TOKEN with OpenAI.
		if (!gateway && !(await loggedIn(withCredentials)))
			throw new ReviewerUnavailableError(harness, "logged out", loggedOut);
		return {
			harness,
			reviewer,
			env: withCredentials,
			unauthorized: credentials.length > 0 ? rejected : loggedOut,
			signal,
			...carried,
		};
	}
	if (await loggedIn(connected)) {
		const ignored =
			credentials.length > 0 ? `; quest review strips ${names(credentials)} while a stored login exists` : "";
		return { harness, reviewer, env: connected, unauthorized: `${loggedOut}${ignored}`, signal, ...carried };
	}
	if (credentials.length === 0) throw new ReviewerUnavailableError(harness, "logged out", loggedOut);
	return { harness, reviewer, env: withCredentials, unauthorized: rejected, signal, ...carried };
}

/**
 * The environment `quest review` runs `harness`'s CLI in. A caller launching Codex must also pass the flags for
 * any resolved gateway or custom provider, since its credentials are scoped to that route.
 */
export async function reviewerEnvironment(
	harness: HarnessName,
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<NodeJS.ProcessEnv> {
	return (await prepare(harness, cwd, env)).env;
}

/** Run one reviewer turn on `model`, failing on any error it reports, and as logged out on an authentication error. */
export async function turn(cli: Cli, call: Turn, cwd: string, model: string, phase: string): Promise<Reply> {
	const reader = cli.reviewer.reader(cli.codexRoute);
	const capture = async (session: string | undefined): Promise<Captured | undefined> => {
		if (cli.harness !== "agy" || call.antigravityDir === undefined || session === undefined) return undefined;
		try {
			const { runTokenMax } = await import("../telemetry/sessions");
			const found = runTokenMax(
				new Date((cli.now ?? Date.now)() - 24 * 60 * 60 * 1000),
				{ harness: "agy", session },
				{ antigravityDir: call.antigravityDir },
			)?.filter((each) => each.id !== null);
			const root = found?.find((each) => each.id === session);
			return root === undefined
				? undefined
				: {
						start: root.start,
						end: root.end,
						models: root.models,
						cost: root.cost,
						complete: root.complete,
						...(root.catalogRevision !== undefined && { catalogRevision: root.catalogRevision }),
					};
		} catch {
			return undefined;
		}
	};
	// Stderr diagnostics are not progress. Even a chatty CLI must eventually finish.
	const deadline = new AbortController();
	const signal = cli.signal ? AbortSignal.any([cli.signal, deadline.signal]) : deadline.signal;
	const expire = (reason: string) =>
		deadline.abort(new ReviewerUnavailableError(cli.harness, reason, `${cli.harness} ${reason} in the ${phase} phase`));
	const idle = setTimeout(() => expire("idle timeout after 10 minutes"), 10 * 60_000);
	const limit = setTimeout(() => expire("turn timeout after 20 minutes"), 20 * 60_000);
	try {
		let ran: Awaited<ReturnType<typeof run>>;
		try {
			const at = call.workspace?.cwd ?? cwd;
			ran = await run(call.argv, at, { ...cli.env, ...call.env }, call.stdin, {
				reader: {
					...reader,
					line(line) {
						idle.refresh();
						return reader.line(line);
					},
				},
				signal,
				sandbox: call.sandbox,
			});
		} catch (error) {
			// A cancelled or timed-out turn may have spent tokens in the session it opened.
			if (signal.aborted) {
				const cut = reader.reply(1, "");
				cli.failed = cut.session;
				cli.failedUsage = cut.usage;
				cli.failedCaptured = await capture(cut.session);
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
		reply.captured = await capture(reply.session);
		// Some CLIs report provider failures as ordinary messages on successful exits.
		const message = reply.text?.trim() ?? "";
		if (API_ERROR.test(message) || LOGIN_ERROR.test(message) || POLICY.test(message)) reply.error ??= message;
		if (code !== 0 || reply.error !== undefined) {
			const error = failure(cli, call, model, reply, stderr, ran, phase);
			if (error instanceof ReviewLimitError && cli.harness === "agy" && error.until !== null) {
				try {
					recordObservedLimit(cli.harness, model, error.until, cli.env, (cli.now ?? Date.now)());
				} catch {
					// Best-effort cache: never mask the limit error that drives failover.
				}
			}
			// A rejected login spent nothing; a limit or any other failure may have.
			const rejected = error instanceof ReviewerUnavailableError && error.reason === "login rejected";
			if (reply.session !== undefined && !rejected) {
				cli.failed = reply.session;
				cli.failedUsage = reply.usage;
				cli.failedCaptured = reply.captured;
			}
			throw error;
		}
		const missed = unreadDiffs(call, reply);
		if (missed.length > 0) {
			if (reply.session !== undefined) {
				cli.failed = reply.session;
				cli.failedUsage = reply.usage;
				cli.failedCaptured = reply.captured;
			}
			throw new UnreviewedError("reviewed=false", `${model} could not read ${missed.join(", ")}`);
		}
		return reply;
	} finally {
		if (call.workspace && !call.workspace.keep) rmSync(call.workspace.dir, { recursive: true, force: true });
	}
}

// Match provider diagnostics, not a finding that quotes one from the diff.
const API_ERROR =
	/^(?:API Error:|Unknown (?:slash )?command:|Error (?:running|executing) (?:slash command|\/code-review))/i;
const LOGIN_ERROR =
	/^(?:Failed to authenticate|Invalid API key|Not logged in|Please run \/login|OAuth token revoked|Login expired|401 Unauthorized|Authentication failed|Please sign in)/i;
const POLICY =
	/^(?:(?:API Error:|Error|HTTP|unexpected status)\s*403\b|403 Forbidden|permission_denied|content[_ -]policy[_ -]violation|(?:request|prompt) (?:was )?blocked by (?:the )?content policy)/i;
const PROCESS_CRASH = /\b(?:panic(?:ked)?|segmentation fault|uncaught exception|fatal error)\b/i;

const limitError = (harness: HarnessName, model: string, limited: NonNullable<Reply["limited"]>) =>
	new ReviewLimitError(harness, limited.until, model, limited.retry ?? null, limited.kind);

/** Why a turn failed: a policy refusal, logged out, at its usage limit, or the CLI's own error. */
function failure(
	cli: Cli,
	call: Turn,
	model: string,
	reply: Reply,
	stderr: string,
	exit: Awaited<ReturnType<typeof run>>,
	phase: string,
): Error {
	// A revoked login can also return 403. Only the current error can distinguish it from a refusal.
	if (LOGIN_ERROR.test(reply.error ?? ""))
		return new ReviewerUnavailableError(cli.harness, "login rejected", cli.unauthorized);
	if (reply.status === 403 || POLICY.test(reply.error?.trim() ?? ""))
		return new ProviderRefusal(
			`${cli.harness} failed: provider refused the request${reply.status === 403 || reply.error?.includes("403") ? " (403)" : ""}`,
		);
	// A login can expire or be revoked while the status check still passes. A CLI may report it
	// only on stderr, behind a reader's fallback error such as "claude printed no result".
	// An API's 401 confirms it; a matching message does not outweigh a limit that outranks it, as a proxy's
	// cooldown whose output also carries an earlier "401 Unauthorized".
	if (reply.status === 401) return new ReviewerUnavailableError(cli.harness, "login rejected", cli.unauthorized);
	if (reply.limited?.outranksLogin) return limitError(cli.harness, model, reply.limited);
	if (cli.reviewer.unauthorized.test(`${reply.error ?? ""}\n${stderr}`))
		return new ReviewerUnavailableError(cli.harness, "login rejected", cli.unauthorized);
	if (reply.limited) return limitError(cli.harness, model, reply.limited);
	const interrupted =
		exit.forwarded ||
		(typeof exit.signal === "string" && ["SIGINT", "SIGTERM", "SIGHUP", "SIGKILL"].includes(exit.signal));
	// A sibling may have cancelled this process while its output was being collected. Keep that failure out of retries.
	if (cli.signal?.aborted) return new ReviewFailure(`${cli.harness} cancelled during the ${phase} phase`);
	// Neither stderr nor model output, which may hold credentials, only how the CLI ended and where.
	if (reply.noResult) {
		const message = `${call.argv[0]} printed no result in the ${phase} phase (${ended(exit)})`;
		return interrupted ? new ReviewFailure(message) : new TransientReviewFailure(message);
	}
	if (interrupted) return new ReviewFailure(`${cli.harness} was interrupted during the ${phase} phase`);
	const detail = reply.error ?? stderr.trim().split("\n").slice(-5).join("\n");
	const message = `${call.argv[0]} failed${detail ? `: ${detail}` : ` with ${ended(exit)}`}`;
	if (reply.error !== undefined && cli.reviewer.unreachable?.test(reply.error))
		return new ReviewerUnavailableError(cli.harness, "unreachable", message);
	return reply.error === undefined && (stderr.trim() === "" || PROCESS_CRASH.test(stderr))
		? new TransientReviewFailure(`${cli.harness} failed (${ended(exit)})`, message)
		: new ReviewFailure(`${cli.harness} failed (${ended(exit)})`, message);
}

/**
 * Write `schema` in `dir` for a CLI's `--output-schema` to read, and return its path. The clone's worktrees share
 * `dir`, and another `quest` release may be reviewing there at once with a schema of its own, so the file is named
 * by its content: no run rewrites the file another reads.
 */
export function saveSchema(dir: string, schema: object): string {
	const path = join(dir, `schema-${digest(JSON.stringify(schema))}.json`);
	save(path, schema);
	return path;
}
