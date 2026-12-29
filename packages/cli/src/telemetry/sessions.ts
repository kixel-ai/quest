import type { Repository } from "@kixel-ai/quest-core/forge";
import { CATALOG_REVISION, UNPRICED_CODE } from "@kixel-ai/quest-core/record";
import {
	type GitHub,
	type GitHubReader,
	type ObjectValue,
	object,
	repositoryPath,
} from "@kixel-ai/quest-github/client";
import { githubRepository } from "../pr/github";
import type { Started } from "../review/routing";
import { Interrupted, interrupts, requested } from "../sys/interrupt";
import { directProgram, pathProgram } from "../sys/program";
import { CANCEL_GRACE, supervise } from "../sys/supervise";
import type { PriceCatalog } from "./prices";
import type { Coverage } from "./tokens";

/** A session's tokens, and their cost at the model's API list price, which subscriptions do not bill. */
interface Tokens {
	input: number;
	cacheWrite: number;
	cacheRead: number;
	output: number;
	cost: number;
	/** False when the cost is a lower bound: a request went unpriced or a transcript line was unreadable. */
	complete: boolean;
}

/** One model and effort's spend in a session; token-max names neither when the transcript does not. */
export type Spent = {
	model: string | null;
	effort: string | null;
	/** Distinct reasons token-max could not price a request, first seen first; absent when none. */
	unpricedCodes?: string[];
} & Tokens;

/** One session as `token-max sessions` exports and prices it. */
export interface Session {
	/** The `--ssh` destination it was read on, or null for this host. */
	host: string | null;
	harness: string;
	/** The harness's own ID, as `quest review` records it; null when the transcript names none. */
	id: string | null;
	/** The ID of the session that spawned it, as a sub-agent's or a Codex review's parent; null for a top session. */
	parent: string | null;
	review: boolean;
	cwd: string | null;
	/** The GitHub repositories, as lowercase `owner/repo`, its host resolved for it; null when it could not. */
	repositories: string[] | null;
	/** Whether its transcript recorded `repositories`, as Codex does when a session starts, rather than its checkout now. */
	recorded?: boolean;
	/** Each branch it named, with the first and last time, in epoch milliseconds. */
	branches: { name: string; first: number; last: number }[];
	/** Epoch milliseconds of its first and last request in the window. */
	start: number;
	end: number;
	models: Spent[];
	/** Digest of the price catalog and rules that priced it; absent from exporters before token-max 0.2.0. */
	catalogRevision?: string;
	cost: number;
	/** False when its cost is a lower bound: a request went unpriced, or a line was unreadable or unfinished. */
	complete: boolean;
	/** Transcript lines token-max could not read, which its cost leaves out. */
	skippedLines: number;
	/** Bytes of unfinished trailing lines its snapshot left out, which a writer may finish before quest looks. */
	deferredBytes: number;
	/** Its transcript files, on its host. */
	files: string[];
}

type SessionStart = Started & { copied?: true };

/** Where a session started, looked up for the given host, defaulting to this host. */
type StartedOf = (harness: string, session: string, host?: string | null) => SessionStart | null;

/** Where `session` started, when one of its exporting hosts kept it. */
export const startOf = (session: Session, started: StartedOf | undefined): SessionStart | null =>
	session.id === null ? null : (started?.(session.harness, session.id, session.host) ?? null);

/**
 * Each session's start on its own host, or the start its copies agree on when that host kept none.
 * The starts are read once, with each repository named as {@link currentNames} names token-max's.
 */
export async function currentStarts(
	current: (name: string) => Promise<string>,
	sessions: Session[],
	read: StartedOf,
): Promise<StartedOf> {
	const id = (harness: string, session: string) => JSON.stringify([harness, session]);
	const starts = new Map<string, Map<string | null, Started | null>>();
	for (const session of sessions) {
		if (session.id === null) continue;
		const key = id(session.harness, session.id);
		const copies = starts.get(key) ?? new Map<string | null, Started | null>();
		if (copies.has(session.host)) continue;
		starts.set(key, copies);
		const start = read(session.harness, session.id, session.host);
		if (start === null) {
			copies.set(session.host, null);
			continue;
		}
		const repositories = [...new Set(await Promise.all(start.repositories.map(current)))];
		const origin = start.origin === null ? null : await current(start.origin);
		copies.set(session.host, { ...start, origin, repositories });
	}
	const where = ({ origin, repositories, branch, branches }: Started) =>
		JSON.stringify([origin, [...repositories].sort(), branch, branches ?? []]);
	return (harness, session, host = null) => {
		const copies = starts.get(id(harness, session));
		if (copies === undefined) return null;
		const own = copies.get(host);
		if (own !== null || copies.size === 1) return own ?? null;
		const [other, ...rest] = [...copies.values()].filter((start) => start !== null);
		if (other === undefined) return null;
		const recorded = where(other);
		return rest.every((start) => where(start) === recorded) ? { ...other, copied: true } : null;
	};
}

/**
 * The repositories a session's own start adds to those its transcript recorded: a Codex log records the repository
 * origin fetches from, so when that is the start's origin, the start's others are the forks origin pushes to.
 */
const pushedTo = (session: Session, start: Started | null): string[] => {
	const recorded = session.recorded ? (session.repositories ?? []) : [];
	return start?.origin != null && recorded.includes(start.origin)
		? start.repositories.filter((r) => !recorded.includes(r))
		: [];
};

/**
 * The repositories named for `session` itself, without another session's in its folder: those its transcript
 * recorded with any its start's origin pushed to, else its own start's, else those token-max resolved from its
 * checkout now.
 */
export const ownRepositories = (session: Session, started?: StartedOf): string[] | null => {
	const resolved = session.repositories?.length ? session.repositories : null;
	const start = startOf(session, started);
	return session.recorded && resolved ? [...resolved, ...pushedTo(session, start)] : (start?.repositories ?? resolved);
};

/**
 * The repositories `session` fetched from, as another session in its folder may borrow them: those its transcript
 * recorded, else its own start's origin, else those token-max resolved from its checkout now. A fork origin pushes to
 * stays its own, since a borrower naming both the upstream and the fork would match and route as neither.
 */
const fetchedFrom = (session: Session, started?: StartedOf): string[] | null => {
	const resolved = session.repositories?.length ? session.repositories : null;
	if (session.recorded && resolved) return resolved;
	const start = startOf(session, started);
	// A copied transcript can name a folder on another host that has nothing to do with this one.
	if (start === null || start.copied) return resolved;
	return start.origin === null ? null : [start.origin];
};

/** The timeout for the cheap token-max probe, grounded by the systemd probe bound. */
export const TOKEN_MAX_VERSION_TIMEOUT = 10_000;

/** The default timeout for a token-max transcript scan, below the 15-minute records interval. */
export const TOKEN_MAX_TIMEOUT = 10 * 60_000;

const MAX_TOKEN_MAX_OUTPUT = 1 << 30;
const TIMED_OUT = Symbol("token-max timeout");

interface TokenMaxOptions {
	timeout?: number;
}

/** Run token-max asynchronously, forwarding cancellation and reaping its complete process tree. */
async function tokenMax(args: string[], label: string, timeout: number): Promise<string | null> {
	const executable = pathProgram("token-max", process.env);
	if (executable === undefined) return null;
	const program = directProgram(executable, args, process.env);
	const cancel = interrupts();
	let deadline: ReturnType<typeof setTimeout> | undefined;
	let grace: ReturnType<typeof setTimeout> | undefined;
	let outputError: Error | undefined;
	const stdoutChunks: Buffer[] = [];
	const stderrChunks: Buffer[] = [];
	let outputBytes = 0;
	const reads: Promise<void>[] = [];
	const capture = (stream: NodeJS.ReadableStream, target: "stdout" | "stderr") => {
		reads.push(
			(async () => {
				try {
					for await (const chunk of stream as AsyncIterable<Buffer | string>) {
						const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
						if (target === "stdout") stdoutChunks.push(bytes);
						else stderrChunks.push(bytes);
						outputBytes += bytes.byteLength;
						if (outputBytes > MAX_TOKEN_MAX_OUTPUT && outputError === undefined) {
							outputError = new Error(`${label} produced more than ${MAX_TOKEN_MAX_OUTPUT} bytes`);
							cancel.force();
						}
					}
				} catch (error) {
					outputError ??= error instanceof Error ? error : new Error(String(error));
					cancel.force();
				}
			})(),
		);
	};
	const onCancel = () => {
		grace ??= setTimeout(() => cancel.force(), CANCEL_GRACE);
	};
	cancel.signal.addEventListener("abort", onCancel, { once: true });
	deadline = setTimeout(() => cancel.stop(TIMED_OUT), timeout);
	let status: number | undefined;
	let failure: unknown;
	try {
		try {
			status = await supervise([program.file, ...program.args], program.env, cancel, {
				nested: true,
				output: (out, err) => {
					capture(out, "stdout");
					capture(err, "stderr");
				},
			});
		} catch (error) {
			failure = error;
		}
		await Promise.all(reads);
	} finally {
		if (deadline !== undefined) clearTimeout(deadline);
		if (grace !== undefined) clearTimeout(grace);
		cancel.signal.removeEventListener("abort", onCancel);
		cancel.close();
	}
	if (cancel.signal.aborted) {
		if (cancel.signal.reason === TIMED_OUT)
			throw new Error(`${label} timed out after ${timeout / 1000}s`, { cause: failure });
		throw new Interrupted(requested(cancel.signal));
	}
	if (outputError !== undefined) throw outputError;
	if (failure !== undefined) throw failure;
	const stdout = Buffer.concat(stdoutChunks);
	const stderr = Buffer.concat(stderrChunks);
	if (status !== 0) throw new Error(`${label} exited ${status}: ${stderr.toString("utf8").trim()}`);
	return stdout.toString("utf8");
}

/** The version `token-max --version` prints, whose release fixes its pricing rules, or null when it is not installed. */
export async function tokenMaxVersion(options: TokenMaxOptions = {}): Promise<string | null> {
	const text = await tokenMax(["--version"], "token-max --version", options.timeout ?? TOKEN_MAX_VERSION_TIMEOUT);
	if (text === null) return null;
	const version = text.trim();
	if (version === "") throw new Error("token-max --version printed no version");
	return version;
}

/** What prices sessions with `prices` here, token-max's version and its digest, or null when token-max is not installed. */
export async function pricingKey(prices: PriceCatalog, options: TokenMaxOptions = {}): Promise<string | null> {
	const version = await tokenMaxVersion(options);
	return version === null ? null : `${version} ${prices.digest}`;
}

/** Minimum token-max release for targeted session reads and how to install it. */
const TOKEN_MAX_SESSION_INSTALL = "token-max 0.2.0 or newer with `cargo install --locked token-max`";

/**
 * Read one local session, selected trees across Quest harnesses or the full window, priced with `prices`. Null if
 * token-max is absent.
 */
export function runTokenMax(
	prices: PriceCatalog,
	since: Date,
	only?: { harness: string; session: string } | { roots: readonly string[] },
	options?: { descendants?: boolean; timeout?: number },
): Promise<Session[] | null> {
	const args = ["sessions", "--prices-file", prices.path, "--since", since.toISOString()];
	if (only && "roots" in only) {
		for (const name of TOKEN_MAX_HARNESSES.keys()) args.push("--harness", name);
		for (const root of only.roots) args.push("--session", root);
	} else if (only) {
		const harness = [...TOKEN_MAX_HARNESSES].find(([, quest]) => quest === only.harness)?.[0] ?? only.harness;
		args.push("--harness", harness, "--session", only.session);
	}
	if ((only && "roots" in only) || options?.descendants) args.push("--descendants");
	return tokenMax(args, "token-max sessions", options?.timeout ?? TOKEN_MAX_TIMEOUT).then(
		(text) => (text === null ? null : parseSessions(text)),
		(error: unknown) => {
			if (only && error instanceof Error && /^token-max sessions exited \d+:/.test(error.message))
				throw new Error(`${error.message}; if it rejects --session, install ${TOKEN_MAX_SESSION_INSTALL}`, {
					cause: error,
				});
			throw error;
		},
	);
}

/**
 * The harnesses quest reads from `token-max sessions`, by token-max's name, as quest names them. Any harness filter
 * passed to token-max must take its names from here, so it never drops one quest counts.
 */
const TOKEN_MAX_HARNESSES: ReadonlyMap<string, string> = new Map([
	["claude", "claude"],
	["codex", "codex"],
	["antigravity", "agy"],
]);

/**
 * The Claude Code, Codex, and Antigravity sessions `token-max sessions` printed, one JSON object per line, failing on
 * any field it lacks.
 */
export function parseSessions(text: string): Session[] {
	const fail = (what: string): never => {
		throw new Error(`token-max printed a session without ${what}`);
	};
	const count = (value: unknown, what: string): number =>
		typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fail(what);
	const word = (value: unknown, what: string): string =>
		typeof value === "string" && value !== "" ? value : fail(what);
	const optional = (value: unknown, what: string): string | null => (value === null ? null : word(value, what));
	const flag = (value: unknown, what: string): boolean => (typeof value === "boolean" ? value : fail(what));
	const matching = (value: unknown, format: RegExp, what: string): string =>
		typeof value === "string" && format.test(value) ? value : fail(what);
	// Optional fields older exporters omit; present, they must be what a record upload accepts.
	const codes = (value: unknown): { unpricedCodes?: string[] } => {
		if (value === undefined) return {};
		const list = Array.isArray(value) ? value : fail("an unpriced code list");
		const unique = list.map((code) => matching(code, UNPRICED_CODE, "a snake_case unpriced code"));
		return new Set(unique).size === unique.length ? { unpricedCodes: unique } : fail("distinct unpriced codes");
	};
	const time = (value: unknown, what: string): number => {
		const at = Date.parse(word(value, what));
		return Number.isNaN(at) ? fail(what) : at;
	};
	return text
		.split("\n")
		.filter((line) => line !== "")
		.flatMap((line) => {
			const row = JSON.parse(line) as Record<string, unknown> | null;
			if (row === null || typeof row !== "object") return fail("a JSON object");
			const harness = TOKEN_MAX_HARNESSES.get(word(row.harness, "a harness"));
			if (harness === undefined) return [];
			const repositories = row.repositories;
			if (repositories !== null && !Array.isArray(repositories)) fail("a repository list");
			const branches = Array.isArray(row.branches) ? row.branches : fail("a branch list");
			const models = Array.isArray(row.models) ? row.models : fail("a model list");
			// A session's unreadable or unfinished lines may hide any model's requests, so each model's cost is then
			// a lower bound too, though token-max marks only the session.
			const complete = flag(row.complete, "its completeness");
			return [
				{
					host: optional(row.host, "a host"),
					harness,
					id: optional(row.session, "a session ID"),
					parent: optional(row.parent, "a parent"),
					review: flag(row.review, "a review mark"),
					cwd: optional(row.cwd, "a directory"),
					// A repository that is not on GitHub can head no PR here, so only GitHub's count.
					recorded:
						row.repositoriesSource === undefined ||
						row.repositoriesSource === null ||
						row.repositoriesSource === "checkout"
							? false
							: row.repositoriesSource === "recorded"
								? true
								: fail("a known repository source"),
					repositories:
						repositories === null
							? null
							: (repositories as unknown[]).flatMap((url) => {
									const named = githubRepository(word(url, "a repository URL"));
									return named ? [key(named)] : [];
								}),
					branches: branches.map((b: Record<string, unknown>) => ({
						name: word(b?.name, "a branch name"),
						first: time(b.first, "a branch's first time"),
						last: time(b.last, "a branch's last time"),
					})),
					start: time(row.start, "a start"),
					end: time(row.end, "an end"),
					models: models.map((m: Record<string, unknown>) => ({
						model: optional(m?.model, "a model"),
						effort: optional(m.effort, "an effort"),
						input: count(m.inputTokens, "an input token count"),
						cacheWrite: count(m.cacheWriteTokens, "a cache write token count"),
						cacheRead: count(m.cacheReadTokens, "a cache read token count"),
						output: count(m.outputTokens, "an output token count"),
						cost: count(m.costUsd, "a model's cost"),
						complete: flag(m.complete, "a model's completeness") && complete,
						...codes(m.unpricedCodes),
					})),
					...(row.catalogRevision === undefined
						? {}
						: {
								catalogRevision: matching(row.catalogRevision, CATALOG_REVISION, "a 16-hex catalog revision"),
							}),
					cost: count(row.costUsd, "a cost"),
					complete,
					skippedLines: count(row.skippedLines, "a skipped line count"),
					deferredBytes: count(row.deferredBytes, "a deferred byte count"),
					files: (Array.isArray(row.files) ? row.files : fail("a file list")).map((f: unknown) => word(f, "a file")),
				},
			];
		});
}

/**
 * A lookup of the lowercase `owner/repo` that GitHub serves under `name` now, asking once per distinct name through
 * `client`, its failure too, so the lookup fails fast for every caller. A name GitHub no longer serves at all stays as recorded, since a deleted checkout's sessions have no other
 * repository to name. A name not among `served` is asked for live, as a cached one may predate its rename.
 */
export function currentNamer(
	client: GitHubReader,
	resolved: Iterable<{ repository: Repository }>,
	served: () => Promise<Coverage>,
): (name: string) => Promise<string> {
	const asked = new Map<string, Promise<string>>();
	// Upload destinations already have a canonical name and ID, including forks resolved by ID.
	for (const { repository } of resolved) {
		const name = key(repository);
		asked.set(name, Promise.resolve(name));
	}
	return (name) => {
		let now = asked.get(name);
		if (now === undefined) {
			const [owner, repo] = name.split("/") as [string, string];
			now = (async () => {
				const current = await client.currentName({ owner, repo });
				if (current === null || (await served()).names.has(current)) return current ?? name;
				return (await client.currentName({ owner, repo }, { live: true })) ?? name;
			})();
			asked.set(name, now);
		}
		return now;
	};
}

/**
 * `sessions` with each repository named as `current` says it is now, so a transfer or rename strips no PR of the
 * sessions that worked on it before.
 */
export async function currentNames(
	current: (name: string) => Promise<string>,
	sessions: Session[],
): Promise<Session[]> {
	const now = new Map<string, string>();
	for (const name of new Set(sessions.flatMap((session) => session.repositories ?? [])))
		now.set(name, await current(name));
	return sessions.map((session) =>
		session.repositories === null
			? session
			: { ...session, repositories: [...new Set(session.repositories.map((name) => now.get(name)!))] },
	);
}

/**
 * Each session once, keeping its costliest copy where several hosts hold it, as when history was copied between
 * them, since counting every copy would inflate the cost per PR. Returns the copies it left out too.
 */
export function fold(sessions: Session[]): { kept: Session[]; dropped: Session[] } {
	const best = new Map<string, Session>();
	const dropped: Session[] = [];
	const id = (session: Session) => JSON.stringify([session.harness, session.id]);
	for (const session of sessions) {
		if (session.id === null) continue;
		const other = best.get(id(session));
		if (other === undefined) best.set(id(session), session);
		else if (session.cost > other.cost) {
			dropped.push(other);
			best.set(id(session), session);
		} else dropped.push(session);
	}
	const kept = sessions.filter((session) => session.id === null || best.get(id(session)) === session);
	return { kept, dropped };
}

/** A PR as Quest reads it from GitHub. */
export interface Pull {
	number: number;
	state: "open" | "merged" | "closed";
	closed: number | null;
	body: string;
}

/** `repository` as lowercase `owner/repo`. */
export const key = (repository: Repository) => `${repository.owner}/${repository.repo}`.toLowerCase();

function pull(row: ObjectValue): Pull {
	return {
		number: Number(row.number),
		state: row.merged_at ? "merged" : row.state === "open" ? "open" : "closed",
		closed: typeof row.closed_at === "string" ? Date.parse(row.closed_at) : null,
		body: typeof row.body === "string" ? row.body : "",
	};
}

/** PR `number` of `repository`, or null when GitHub returns 404. */
export async function readPull(client: GitHub, repository: Repository, number: number): Promise<Pull | null> {
	const response = await client.request(`${repositoryPath(repository)}/pulls/${number}`, { allow: [404] });
	return response.ok ? pull(object(await response.json())) : null;
}

const where = (session: Session) => JSON.stringify([session.host, session.cwd]);

/** Saved targets constrain borrowing even though only fetch origins can attribute a borrower to a PR. */
export function folderDestinations(sessions: Session[], started: StartedOf): (session: Session) => string[] {
	const targets = (s: Session) => [
		...(startOf(s, started)?.repositories ?? []),
		...(s.recorded ? (s.repositories ?? []) : []),
	];
	const folders = new Map<string, Set<string>>();
	for (const s of sessions) {
		if (s.cwd === null || startOf(s, started)?.copied) continue;
		const names = folders.get(where(s)) ?? new Set<string>();
		for (const name of targets(s)) names.add(name);
		folders.set(where(s), names);
	}
	return (s) => {
		const own = targets(s);
		return own.length || s.cwd === null || ownRepositories(s, started) !== null
			? own
			: [...(folders.get(where(s)) ?? [])];
	};
}

/**
 * Which repositories the directory `cwd` on `host` belongs to: the session's own ({@link ownRepositories}), else those
 * another session in that exact directory on the same host fetched from ({@link fetchedFrom}), as after the checkout
 * is deleted; null when nothing tells, since a branch name alone may be another repository's. A directory above it
 * never tells, since a nested clone may be another repository's.
 */
export function owners(sessions: Session[], started?: StartedOf): (session: Session) => string[] | null {
	const own = (session: Session) => ownRepositories(session, started);
	const known = new Map<string, Set<string>>();
	for (const session of sessions) {
		const names = fetchedFrom(session, started);
		if (session.cwd !== null && names !== null) {
			const all = known.get(where(session)) ?? new Set();
			for (const name of names) all.add(name);
			known.set(where(session), all);
		}
	}
	return (session) => {
		const names = own(session) ?? (session.cwd === null ? undefined : known.get(where(session)));
		return names ? [...names] : null;
	};
}

/**
 * A fork as lowercase `owner/repo` and its GitHub ID, resolved when its PR was found, so its sessions stay its own if
 * another repository takes the name before they are sent.
 */
export interface Fork {
	repository: string;
	id: number;
}

/**
 * The PR `quest review` recorded a session it started on, by URL so a same-numbered
 * PR in another repository never claims it, or null when it recorded on none; its branch; and, when fixed by the
 * command, its role.
 */
export interface Reviewed {
	pull: string | null;
	/** The fork when `pull` is its own PR, whose sessions are sent there rather than upstream. */
	base?: Fork;
	branch: string;
	role?: "reviewing" | "advising";
}

/**
 * The sessions `quest review` started, by `harness\0id`, with the repository the checkout that queued each pushes to, as
 * lowercase `owner/repo`.
 */
export type Pins = Map<string, Reviewed & { pushed: string }>;
