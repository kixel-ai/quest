import { spawnSync } from "node:child_process";
import {
	CATALOG_REVISION,
	type Repository,
	type Routing,
	type SessionRecord,
	UNPRICED_CODE,
} from "@kixel-ai/quest-core";
import {
	type GitHub,
	type GitHubReader,
	link,
	type ObjectValue,
	object,
	repositoryPath,
} from "@kixel-ai/quest-github/client";
import { githubRepository } from "../pr/github";
import type { LoggedWait } from "../pr/waits";
import { reviewSessions } from "../review/record";
import type { Started } from "../review/routing";
import { catalogDigest, catalogFile } from "./prices";
import { buildRecords, coordinates, reachedBranches, sessionFacts } from "./records";
import type { TranscriptFacts } from "./transcript";

/** A session's tokens, and their cost at the model's API list price, which subscriptions do not bill. */
export interface Tokens {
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

/** token-max's price of a session, kept past its transcript. */
export type Captured = Pick<Session, "start" | "end" | "models" | "cost" | "complete" | "catalogRevision">;

/** The price token-max gave `session`, to keep once its transcript is gone. */
export const priceOf = ({ start, end, models, cost, complete, catalogRevision }: Session): Captured => ({
	start,
	end,
	models,
	cost,
	complete,
	...(catalogRevision !== undefined && { catalogRevision }),
});

type SessionStart = Started & { copied?: true };

/** Where a session started, looked up for the given host, defaulting to this host. */
export type StartedOf = (harness: string, session: string, host?: string | null) => SessionStart | null;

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

/** The version `token-max --version` prints, whose release fixes its pricing rules, or null when it is not installed. */
function tokenMaxVersion(): string | null {
	const result = spawnSync("token-max", ["--version"], { encoding: "utf8" });
	if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(`token-max --version exited ${result.status}: ${result.stderr.trim()}`);
	const version = result.stdout.trim();
	if (version === "") throw new Error("token-max --version printed no version");
	return version;
}

/** What prices sessions here, token-max's version and Quest's catalog digest, or null when token-max is not installed. */
export function pricingKey(): string | null {
	const version = tokenMaxVersion();
	return version === null ? null : `${version} ${catalogDigest()}`;
}

/** Minimum token-max release for targeted session reads and how to install it. */
export const TOKEN_MAX_SESSION_INSTALL = "token-max 0.2.0 or newer with `cargo install --locked token-max`";

/** Read one local session, selected trees across Quest harnesses or the full window. Null if token-max is absent. */
export function runTokenMax(
	since: Date,
	only?: { harness: string; session: string } | { roots: readonly string[] },
	options?: { antigravityDir?: string; descendants?: boolean },
): Session[] | null {
	const args = ["sessions", "--prices-file", catalogFile(process.env), "--since", since.toISOString()];
	if (only && "roots" in only) {
		for (const name of TOKEN_MAX_HARNESSES.keys()) args.push("--harness", name);
		for (const root of only.roots) args.push("--session", root);
	} else if (only) {
		const harness = [...TOKEN_MAX_HARNESSES].find(([, quest]) => quest === only.harness)?.[0] ?? only.harness;
		args.push("--harness", harness, "--session", only.session);
	}
	if ((only && "roots" in only) || options?.descendants) args.push("--descendants");
	if (options?.antigravityDir) args.push("--antigravity-dir", options.antigravityDir);
	const result = spawnSync("token-max", args, { encoding: "utf8", maxBuffer: 1 << 30 });
	if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
	if (result.error) throw result.error;
	// token-max prints its error as one JSON object, naming the host that failed.
	if (result.status !== 0) {
		const upgrade = only ? `; if it rejects --session, install ${TOKEN_MAX_SESSION_INSTALL}` : "";
		throw new Error(`token-max sessions exited ${result.status}: ${result.stderr.trim()}${upgrade}`);
	}
	return parseSessions(result.stdout);
}

/**
 * The harnesses quest reads from `token-max sessions`, by token-max's name, as quest names them. Any harness filter
 * passed to token-max must take its names from here, so it never drops one quest counts.
 */
export const TOKEN_MAX_HARNESSES: ReadonlyMap<string, string> = new Map([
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
 * repository to name.
 */
export function currentNamer(
	client: GitHubReader,
	resolved: Iterable<{ repository: Repository }>,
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
			now = client.currentName({ owner, repo }).then((current) => current ?? name);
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
	url: string;
	branch: string;
	/** The head repository, lowercased as `owner/repo`, or null once a fork's is deleted. */
	repository: string | null;
	state: "open" | "merged" | "closed";
	created: number;
	closed: number | null;
	body: string;
}

/** `repository` as lowercase `owner/repo`. */
export const key = (repository: Repository) => `${repository.owner}/${repository.repo}`.toLowerCase();

function pull(row: ObjectValue): Pull {
	const head = row.head as ObjectValue;
	// Only the head names the branch: a fork's PR may share a branch name with its base, as `main` often does.
	const name = (head?.repo as ObjectValue | null)?.full_name;
	return {
		number: Number(row.number),
		url: String(row.html_url),
		branch: String(head?.ref),
		repository: typeof name === "string" ? name.toLowerCase() : null,
		state: row.merged_at ? "merged" : row.state === "open" ? "open" : "closed",
		created: Date.parse(String(row.created_at)),
		closed: typeof row.closed_at === "string" ? Date.parse(row.closed_at) : null,
		body: typeof row.body === "string" ? row.body : "",
	};
}

/** The PRs of `repository` updated since `since`, newest update first, read until the listing passes it. */
export async function updatedPulls(client: GitHub, repository: Repository, since: number): Promise<Pull[]> {
	const pulls: Pull[] = [];
	let next: string | undefined =
		`${repositoryPath(repository)}/pulls?state=all&sort=updated&direction=desc&per_page=100`;
	while (next) {
		const page = await client.list(next);
		for (const row of page.rows) {
			if (Date.parse(String(row.updated_at)) < since) return pulls;
			pulls.push(pull(row));
		}
		next = link(page.response, "next");
	}
	return pulls;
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

/** `pulls` by head branch, oldest first, as {@link headed} takes them. */
function byBranch(pulls: Pull[]): Map<string, Pull[]> {
	const branches = new Map<string, Pull[]>();
	for (const each of [...pulls].sort((a, b) => a.created - b.created))
		branches.set(each.branch, [...(branches.get(each.branch) ?? []), each]);
	return branches;
}

/** A branch a session reached at `first`, epoch ms, in one of `repositories`, as matching it to a PR needs. */
export interface Reached {
	name: string;
	first: number;
	repositories: string[];
}

/**
 * The PR `reached` heads: the oldest still open when the session reached the branch and headed from one of its
 * repositories, or null when none is, or when such PRs come from several repositories, since a checkout with remotes
 * for both a fork and its upstream cannot tell which one's branch it was on.
 */
function headed(branches: Map<string, Pull[]>, reached: Reached): Pull | null {
	const open = (branches.get(reached.name) ?? []).filter(
		(each) =>
			(each.closed === null || each.closed >= reached.first) &&
			each.repository !== null &&
			reached.repositories.includes(each.repository),
	);
	if (new Set(open.map((each) => each.repository)).size > 1) return null;
	return open[0] ?? null;
}

/** Whether some PR among `pulls` heads a branch, by the rule that attributes a session's own PR. */
export function heading(pulls: Pull[]): (reached: Reached) => boolean {
	const branches = byBranch(pulls);
	return (reached) => headed(branches, reached) !== null;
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
 * The PR `quest review` or `quest advise` recorded a session it started on, by URL so a same-numbered
 * PR in another repository never claims it, or null when it recorded on none; its branch; and, when fixed by the
 * command, its role.
 */
export interface Reviewed {
	pull: string | null;
	/** The fork when `pull` is its own PR, whose sessions are sent there rather than upstream. */
	base?: Fork;
	branch: string;
	role?: "reviewing" | "advising" | "breaking";
	breakerVerdict?: SessionRecord["breakerVerdict"];
	/** The breaker and its advisor keep all evidence local. */
	privateEvidence?: true;
}

/** The sessions `quest review` and `quest advise` started, by `harness\0id`, with the repository of the checkout that queued each. */
export type Pins = Map<string, Reviewed & { origin: string }>;

const pinOf = (session: Session, pins: Pins | undefined) =>
	session.id === null ? undefined : pins?.get(`${session.harness}\0${session.id}`);

/**
 * Branch `name`, reached at `first`, epoch ms, in each of `known` to try in order: those the session fetched from, then
 * the fork origin it pushes to, which counts only where none headed from the repository a Codex log recorded does, as
 * a branch of the same name may be the upstream's.
 */
function inRepositories(
	session: Session,
	known: string[],
	start: Started | null,
	name: string,
	first: number,
): Reached[] {
	const pushed = pushedTo(session, start);
	const fetched = known.filter((r) => !pushed.includes(r));
	return [
		{ name, first, repositories: fetched },
		...(pushed.length > 0 ? [{ name, first, repositories: pushed }] : []),
	];
}

/**
 * The PR branch `name`, reached at `first`, headed for `session` at `at`, epoch ms, by the repositories and preference
 * {@link attribute} uses among the PRs opened by `at` and still open at `first`, so an answer after the PR merges
 * still names it; or null when none did or the session's repositories `known` are unknown, since a branch name alone
 * may be another fork's. A closed PR is skipped once another from its repository and branch opened after it closed
 * and by `at`, since a session reusing the branch for the rest of the work answers for the replacement.
 */
export function headedAt(
	pulls: Pull[],
	session: Session,
	known: string[] | null,
	start: Started | null,
	name: string,
	first: number,
	at: number,
): Pull | null {
	if (known === null) return null;
	const opened = pulls.filter((each) => each.created <= at);
	const replaced = (pull: Pull) =>
		pull.closed !== null &&
		opened.some(
			(each) =>
				each.branch === pull.branch &&
				each.repository !== null &&
				each.repository === pull.repository &&
				each.created > (pull.closed ?? 0),
		);
	const branches = byBranch(opened.filter((each) => !replaced(each)));
	for (const reached of inRepositories(session, known, start, name, first)) {
		const found = headed(branches, reached);
		if (found) return found;
	}
	return null;
}

/**
 * The branches a session reached, latest first, as matching it to a PR tries them, each as the repositories to try it
 * in, in order: for a review that recorded on no PR, its pinned branch in its checkout's repository, so a PR opening on
 * it later counts but a stranger fork's of the same name, which the review skipped, does not; then each its transcript
 * named, which count only where its repository is known, since another repository may use the same branch name; then
 * the one it started on, in the repositories its checkout had then.
 */
function reaches(session: Session, known: string[] | null, pins: Pins | undefined, start: Started | null): Reached[][] {
	const pin = pinOf(session, pins);
	const pinned: Reached[][] =
		pin && pin.pull === null ? [[{ name: pin.branch, first: session.start, repositories: [pin.origin] }]] : [];
	// A kept start names repositories, so `known` is null only for a session with none.
	if (known === null) return pinned;
	const at = (name: string, first: number) => inRepositories(session, known, start, name, first);
	const began = start?.branch == null ? [] : [at(start.branch, session.start)];
	const seen = reachedBranches(session, start);
	return [...pinned, ...seen.map((b) => at(b.name, b.first)), ...began];
}

/**
 * The PR each session's own branch heads: for a review, the PR it recorded on; else the one {@link headed} finds for
 * the first branch {@link reaches} gives that heads one. `evidence` holds every exported copy, folded ones included,
 * since a dropped copy may be the only one naming its directory's repository.
 */
function attribute(
	sessions: Session[],
	evidence: Session[],
	pulls: Pull[],
	pins?: Pins,
	started?: StartedOf,
): { own: Map<Session, Pull>; known: (session: Session) => string[] | null } {
	const branches = byBranch(pulls);
	const own = new Map<Session, Pull>();
	const owned = owners(evidence, started);
	for (const session of sessions) {
		const url = pinOf(session, pins)?.pull?.toLowerCase();
		const recorded = url === undefined ? undefined : pulls.find((each) => each.url.toLowerCase() === url);
		if (recorded) {
			own.set(session, recorded);
			continue;
		}
		for (const reached of reaches(session, owned(session), pins, startOf(session, started)).flat()) {
			const found = headed(branches, reached);
			if (found) {
				own.set(session, found);
				break;
			}
		}
	}
	return { own, known: owned };
}

/**
 * Each of `sessions` whose latest branch, its pinned one first, heads no PR among `pulls`, by the rule
 * {@link attribute} uses, with that branch and the one it started on when that heads none either, so a PR that opens
 * on either later can be noticed. One whose branch heads only a fork's PR still waits on the repositories its log
 * recorded, whose PR would win. A review that recorded on a PR, a session whose repository is unknown and that has
 * no pin, or one that named no branch has none to wait for.
 */
export function unheaded(
	sessions: Session[],
	evidence: Session[],
	pulls: Pull[],
	pins?: Pins,
	started?: StartedOf,
): Map<Session, Reached[]> {
	const branches = byBranch(pulls);
	const owned = owners(evidence, started);
	const waiting = new Map<Session, Reached[]>();
	for (const session of sessions) {
		if ((pinOf(session, pins)?.pull ?? null) !== null) continue;
		const start = startOf(session, started);
		const tried = reaches(session, owned(session), pins, start);
		// Those of a branch's repositories tried before the first heading a PR, as one opening there would win.
		const ahead = (each: Reached[]) => {
			const at = each.findIndex((reached) => headed(branches, reached) !== null);
			return at === -1 ? each : each.slice(0, at);
		};
		const latest = tried[0];
		if (latest === undefined) continue;
		const pending = ahead(latest);
		// The start's branch, tried last, when it is not the latest too and the latest heads none.
		const began =
			pending.length === latest.length && start?.branch != null && tried.length > 1 ? ahead(tried.at(-1)!) : [];
		if (pending.length + began.length > 0) waiting.set(session, [...pending, ...began]);
	}
	return waiting;
}

/** A unique command target from a checkout known to belong to this repository alone. */
export function commandPull(repository: string, facts: TranscriptFacts | null): number | undefined {
	if (!facts || coordinates(facts)) return;
	const refs = facts.prRefs;
	const numbers = new Set<number>();
	for (const ref of refs) {
		const prefix = `https://github.com/${repository}/pull/`;
		const number = Number(ref.startsWith(prefix) ? ref.slice(prefix.length) : ref);
		if (!Number.isSafeInteger(number) || number <= 0) return;
		numbers.add(number);
	}
	return numbers.size === 1 ? [...numbers][0] : undefined;
}

/** What `sessionRecords` builds from. */
export interface RecordSources {
	/** Transcript facts already read to fetch older PRs. */
	factsOf?: ReturnType<typeof sessionFacts>;
	/** The base repository as lowercase `owner/repo`. */
	repository: string;
	/** The sessions to attribute, each once. */
	sessions: Session[];
	/** Every exported copy, folded ones included, for the repositories each directory belongs to. */
	evidence: Session[];
	/** The repository's PRs in the window. */
	pulls: Pull[];
	/** The waits logged on this host. */
	waits: LoggedWait[];
	/** The sessions to build records for; by default, those on a PR. */
	emit?: Set<Session>;
	/** The window's start, epoch ms. */
	since: number;
	/** The sessions `quest review` started, whose branch and role stand over what is inferred. */
	pins?: Pins;
	/** What `quest` routed a session for, as the host that ran it kept it, or null. */
	routing?: (session: Session) => Routing | null;
	/** The version of the `quest` whose rules a session ran under; by default, `unknown`. */
	rulesVersion?: (session: Session) => string;
	/** Where a session started on the host that exported it, or null. */
	started?: StartedOf;
}

/** Attribute sessions to PRs and identify reviewers from their review records. */
export function sessionRecords(sources: RecordSources): Map<Session, SessionRecord> {
	const { repository, sessions, evidence, pulls, waits, emit, since, pins, routing, rulesVersion, started } = sources;
	// Only a body's reviewer sessions are read, so no PR author can stop every session's record with a body this
	// version cannot parse.
	const reviewers = new Set(pulls.flatMap((pull) => reviewSessions(pull.body)));
	const { own, known } = attribute(sessions, evidence, pulls, pins, started);
	const factsOf = sources.factsOf ?? sessionFacts();
	const commandOwn = new Map<Session, Pull>();
	for (const s of emit ?? sessions) {
		if (s.harness !== "codex" || own.has(s) || pinOf(s, pins)) continue;
		const names = known(s);
		if (names?.length !== 1 || names[0] !== repository) continue;
		const number = commandPull(repository, factsOf(s));
		if (number === undefined) continue;
		const found = pulls.find((p) => p.number === number);
		if (found) commandOwn.set(s, found);
	}
	return buildRecords({
		repository,
		sessions,
		own,
		commandOwn,
		known,
		factsOf,
		pins,
		reviewers,
		waits,
		emit,
		since,
		routing,
		rulesVersion,
		started: (s) => startOf(s, started),
	});
}
