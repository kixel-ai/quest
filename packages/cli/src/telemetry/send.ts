// Sending each session's record to Kixel Quest, for each repository it serves. The lifecycle hooks only queue it (see queue.ts);
// `quest records flush` (see flush.ts) rebuilds each queued session's record, with its sub-agents', and posts them,
// keeping what failed for the next flush, and revisits sent sessions once a new token-max or catalog may price
// what its record could not. A record replaces its earlier copy, so a resend never doubles.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { setPriority } from "node:os";
import { dirname, join, resolve } from "node:path";

import type { BreakageRecord, Finder } from "@kixel-ai/quest-core/breakage";
import type { Repository } from "@kixel-ai/quest-core/forge";
import {
	type EndedSession,
	parseHeartbeat,
	parseRecord,
	parseUpload,
	type RecordUpload,
	type SessionRecord,
} from "@kixel-ai/quest-core/record";
import { GitHub, type GitHubDependencies, type GitHubReader } from "@kixel-ai/quest-github/client";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import { destination, isolatedFrom } from "../pr/claims";
import { readRemote, remoteRepository } from "../pr/github";
import type { LoggedWait } from "../pr/waits";
import { questRoot } from "../quest/rules";
import { ROUTING_AGE, readRole, readRouting, readStarted, transcriptStays } from "../review/routing";
import { discoveryEnv } from "../sys/git";
import { Interrupted } from "../sys/interrupt";
import type { EnvSession } from "../sys/session";
import { quarantine } from "../sys/state-io";
import { digest, isObject, readObject, type Target, writeObject } from "../sys/user-config";
import { culpritOf } from "./breakage";
import { fetchPrices, type PriceCatalog } from "./prices";
import {
	once,
	type Pending,
	recordBackoffPrefix,
	refusal,
	refuse,
	requestFlush,
	setAside,
	stateDirectory,
	writeFailure,
} from "./queue";
import { buildRecords, priced } from "./records";
import {
	currentNamer,
	currentNames,
	currentStarts,
	fold,
	folderDestinations,
	key,
	owners,
	ownRepositories,
	type Pins,
	readPull,
	type Session,
	startOf,
	TOKEN_MAX_TIMEOUT,
} from "./sessions";
import {
	coverage,
	FLUSH_TIMEOUT,
	ingestTarget,
	Refused,
	requireIngest,
	telemetryRecovery,
	telemetryToken,
} from "./tokens";

type Lane = "fresh" | "reprice";
type PendingFile = Pending & { retriedRead?: boolean; lane?: "fresh" };

/** What a records pass reads and posts with. */
export interface SendDependencies {
	env: NodeJS.ProcessEnv;
	github(): GitHubDependencies;
	/** Read each repository with its brokered App token when one covers it. */
	reader?: (repository: Repository) => Promise<GitHubReader>;
	/** token-max's sessions on this host since an instant, priced with `prices`, or null when it is not installed. */
	sessions(
		prices: PriceCatalog,
		since: Date,
		only?: { roots: readonly string[] },
		options?: { timeout?: number },
	): Promise<Session[] | null>;
	/** What `sessions` prices with, its token-max version and `prices`, or null when token-max is not installed. */
	pricingKey(prices: PriceCatalog): Promise<string | null>;
	waits(since: number): LoggedWait[];
	fetch: typeof globalThis.fetch;
	now(): number;
	/** A failing group's first wait. */
	interval: number;
}

/** A failing group's first wait, doubled on each failure after. */
export const BACKOFF_START = 60_000;

/** The outcome of one upload. */
interface Sent {
	endpoint: string;
	repository: string;
	records: number;
	/** The endpoint refused the upload's token. */
	refused: boolean;
}

/**
 * How long after a heartbeat the next is due: under the hour, so an hourly timer's flush sends one each time despite
 * its jitter.
 */
export const HEARTBEAT_INTERVAL = 45 * 60_000;

/** A Kixel Quest's heartbeat state: when its last heartbeat was answered, and the sessions seen ending since. */
interface Beat {
	url: string;
	last: number | null;
	ended: EndedSession[];
}

const beatDirectory = (env: NodeJS.ProcessEnv, url: string) => join(stateDirectory(env), "heartbeat", digest(url));
const beatLastPath = (env: NodeJS.ProcessEnv, url: string) => join(beatDirectory(env, url), "last.json");
const beatEndedDirectory = (env: NodeJS.ProcessEnv, url: string) => join(beatDirectory(env, url), "ended");
const beatEndedPath = (env: NodeJS.ProcessEnv, url: string, ended: EndedSession) =>
	join(beatEndedDirectory(env, url), `${digest(endedKey(ended))}.json`);

/** A file's JSON as `parse` reads it, or null when it is missing, or malformed and so moved aside with a warning in `corrupt`. */
function readBeatFile<T>(path: string, corrupt: string[], parse: (value: unknown) => T): T | null {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	try {
		return parse(JSON.parse(text));
	} catch (error) {
		corrupt.push(quarantine(path, error));
		return null;
	}
}

/** The heartbeat state for `url`, and a warning for each malformed file moved aside, so none stops the host's heartbeats. */
function readBeat(env: NodeJS.ProcessEnv, url: string): { beat: Beat; corrupt: string[] } {
	const corrupt: string[] = [];
	const last = readBeatFile(beatLastPath(env, url), corrupt, (value) => {
		if (!isObject(value) || typeof value.last !== "number" || !Number.isFinite(value.last))
			throw new Error("it holds no timestamp");
		return value.last;
	});
	const ended: { at: number; ended: EndedSession }[] = [];
	try {
		for (const name of readdirSync(beatEndedDirectory(env, url)).filter((name) => name.endsWith(".json"))) {
			const path = join(beatEndedDirectory(env, url), name);
			// noteEnded may win the unlink race after the directory was read.
			const stat = statSync(path, { throwIfNoEntry: false });
			if (stat === undefined) continue;
			const each = readBeatFile(path, corrupt, (value) => {
				const session = parseHeartbeat({ ended: [value] }).ended[0]!;
				// One under another's name would be named twice, or never removed once sent.
				if (beatEndedPath(env, url, session) !== path) throw new Error("it is not named for its session");
				return session;
			});
			if (each !== null) ended.push({ at: stat.mtimeMs, ended: each });
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	return { beat: { url, last, ended: ended.sort((a, b) => a.at - b.at).map(({ ended: each }) => each) }, corrupt };
}

function writeBeatLast(env: NodeJS.ProcessEnv, beat: Beat): void {
	if (beat.last === null) return;
	writeObject(beatLastPath(env, beat.url), { last: beat.last });
}

/**
 * Where the repository a group was last found served under is kept, so its stops are named while it backs off; only a
 * group whose destination cannot change has one, since a fork's may move to its upstream before its backoff ends.
 */
const servedPath = (env: NodeJS.ProcessEnv, id: string) => join(stateDirectory(env), "served", digest(id));

function writeServed(env: NodeJS.ProcessEnv, id: string, repository: string): void {
	mkdirSync(join(stateDirectory(env), "served"), { recursive: true, mode: 0o700 });
	writeFileSync(servedPath(env, id), repository);
}

function readServed(env: NodeJS.ProcessEnv, id: string): string | null {
	try {
		return readFileSync(servedPath(env, id), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

/** Check the original checkout before naming a stop. Its folder may now resolve to an enclosing checkout. */
async function noteGroup(
	env: NodeJS.ProcessEnv,
	url: string,
	group: QueuedStop[],
	repository: string,
	resolved?: { client: GitHub; id: number },
) {
	const safe: PreparedStop[] = [];
	for (const q of group) {
		const { origin, pushed, harness, session } = q.pending;
		const start = readStarted(env, harness, session);
		const other = start?.repositories.filter((name) => name !== origin && name !== pushed && name !== repository) ?? [];
		// During backoff defer ambiguous stops until the next attempt, without contacting GitHub.
		if (other.length && !resolved) continue;
		if (resolved && (await separate(resolved.client, resolved.id, other))) {
			drop(env, q);
			continue;
		}
		// Codex queues children directly, even when only their transcript can identify a deleted fork.
		safe.push({ ...q, deferred: harness === "codex" && start === null });
	}
	noteStops(
		env,
		url,
		repository,
		safe.filter((q) => !q.deferred),
	);
	return safe;
}

function noteStops(env: NodeJS.ProcessEnv, url: string, repository: string, safe: QueuedStop[]): void {
	noteEnded(
		env,
		url,
		[...bySession(safe.filter(({ pending }) => !pending.resent)).values()].map((pending) => ({
			repository,
			harness: pending.harness,
			session: pending.session,
		})),
	);
}

async function separate(client: GitHub, destinationId: number, names: string[]): Promise<boolean> {
	for (const name of names) if (await isolatedFrom(client, ownerRepo(name), destinationId)) return true;
	return false;
}

const endedKey = (e: EndedSession) => `${e.harness}\0${e.session}`;

/** Add `ended`, whose records go to `url`, to its next heartbeat, each session once. */
function noteEnded(env: NodeJS.ProcessEnv, url: string, ended: EndedSession[]): void {
	if (ended.length === 0) return;
	for (const each of ended) {
		if (existsSync(beatEndedPath(env, url, each))) continue;
		writeObject(beatEndedPath(env, url, each), each);
	}
}

/**
 * Post a heartbeat to the configured server after HEARTBEAT_INTERVAL, naming the sessions this host saw end
 * since, each named once a flush found its repository served, so a session no record matches shows a record lost,
 * and an hour with none shows the host still flushing. A heartbeat that fails stays due, keeps its sessions for the
 * next, and is left for the stop hook to say; a token refused with 401 is refused for records too.
 */
export async function heartbeat(
	deps: Pick<SendDependencies, "env" | "fetch" | "now">,
): Promise<{ endpoint: string; ended: number }[]> {
	const target = ingestTarget(deps.env);
	if (!target) return [];
	const url = `${target.url}/ingest`;
	const { token } = target;
	if (existsSync(refusal(deps.env, url, token))) return [];
	const { beat, corrupt } = readBeat(deps.env, url);
	if (corrupt.length) writeFailure(deps.env, corrupt.join("; "));
	if (beat.last !== null && deps.now() - beat.last < HEARTBEAT_INTERVAL) return [];
	const endpoint = `${url}/heartbeats`;
	try {
		const body = parseHeartbeat({ ended: beat.ended });
		const response = await deps.fetch(endpoint, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify(body),
			redirect: "error",
			signal: AbortSignal.timeout(FLUSH_TIMEOUT),
		});
		if (response.status === 401) {
			if (telemetryToken(url, deps.env) !== token) return [];
			refuse(deps.env, url, token);
			// Said as a refused record upload says it, since session records stop with it.
			throw new Error(
				`${url} refused this host's token (401), so it is sent no more session records until ${telemetryRecovery}`,
			);
		}
		if (!response.ok && response.status !== 400 && response.status !== 413)
			throw new Error(`${endpoint} answered ${response.status}: ${(await response.text()).slice(0, 500)}`);
		// Sessions noted while it was posted wait for the next.
		writeBeatLast(deps.env, { url, last: deps.now(), ended: [] });
		for (const each of body.ended) {
			const path = beatEndedPath(deps.env, url, each);
			try {
				const current = JSON.parse(readFileSync(path, "utf8")) as EndedSession;
				if (JSON.stringify(current) === JSON.stringify(each)) rmSync(path, { force: true });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
		if (!response.ok)
			throw new Error(
				`${endpoint} refused the heartbeat (${response.status}); dropped: ${(await response.text()).slice(0, 500)}`,
			);
		return [{ endpoint, ended: body.ended.length }];
	} catch (error) {
		const failure = [
			...corrupt,
			`heartbeats were not sent: ${error instanceof Error ? error.message : String(error)}`,
		].join("; ");
		writeFailure(deps.env, failure);
		throw new Error(failure);
	}
}

/**
 * Send queued sessions to their configured destination. Mismatched ingest queues wait. Other failures leave the
 * stops queued, record the failure for the stop hook, and throw. Stops queued during an upload wait for the next pass.
 * `log` is told each note left for the stop hook.
 */
export async function sendPass(deps: SendDependencies, log: (line: string) => void = () => {}): Promise<Sent[]> {
	const dir = stateDirectory(deps.env);
	try {
		return await sendOnce(deps, dir, log);
	} catch (error) {
		if (error instanceof Interrupted) throw error;
		writeFailure(
			deps.env,
			`session record processing failed: ${error instanceof Error ? error.message : String(error)}`,
		);
		throw error;
	}
}

// A fork's own PR adds the fork, so every other group keeps the ID its backoff and resends are under.
const groupId = (p: Pending) =>
	JSON.stringify([
		p.url,
		p.origin,
		p.prefix,
		...(p.reviewed?.base ? [p.reviewed.base] : []),
		...(p.pushed ? [{ pushed: p.pushed }] : []),
	]);

/** The sessions this host has stops queued for, as `harness\0session`. */
export function queuedSessions(env: NodeJS.ProcessEnv): Set<string> {
	const dir = stateDirectory(env);
	// A host that never flushed has no queue yet.
	if (!existsSync(join(dir, "pending"))) return new Set();
	const { byUrl, corrupt } = queuedByUrl(dir);
	if (corrupt.length) writeFailure(env, corrupt.join("; "));
	const stops = [...byUrl.values()].flat();
	return new Set(stops.map(({ pending }) => `${pending.harness}\0${pending.session}`));
}

type QueuedStop = {
	path: string;
	pending: Pending;
	lane: Lane;
	retriedRead: boolean;
	/** Historical scans read this file in place. Only a successful upload replaces it. */
	remembered?: Remembered;
	/** A resumed session can supersede an older resend still on disk. */
	superseded?: string[];
};

/** Whether a pending file's JSON holds what every stop is routed by. */
function isPending(value: unknown): value is PendingFile {
	return (
		isObject(value) &&
		["harness", "session", "queued", "url", "root", "origin", "prefix"].every(
			(name) => typeof value[name] === "string",
		) &&
		typeof value.start === "number"
	);
}

/** The queued stops by destination, moving each malformed file aside with a warning in `corrupt`. */
function queuedByUrl(dir: string): { byUrl: Map<string, QueuedStop[]>; corrupt: string[] } {
	const corrupt: string[] = [];
	const byUrl = new Map<string, QueuedStop[]>();
	const path = join(dir, "pending");
	for (const name of readdirSync(path)) {
		if (!name.endsWith(".json")) continue;
		const file = join(path, name);
		const text = readFileSync(file, "utf8");
		let value: unknown;
		try {
			value = JSON.parse(text);
			if (!isPending(value)) throw new Error("it holds no queued session");
		} catch (error) {
			corrupt.push(quarantine(file, error));
			continue;
		}
		const { retriedRead = false, lane, ...pending } = value;
		// Older resends, including their read retries, can reach back months.
		const stop: QueuedStop = {
			path: file,
			pending,
			retriedRead,
			lane: pending.resent && lane !== "fresh" ? "reprice" : "fresh",
		};
		const stops = byUrl.get(pending.url);
		if (stops) stops.push(stop);
		else byUrl.set(pending.url, [stop]);
	}
	return { byUrl, corrupt };
}

/** What a pass prices sessions with, each looked up on first use and then kept, so one pass uses one catalog. */
interface Pricing {
	catalog(): Promise<PriceCatalog>;
	/** Its {@link SendDependencies.pricingKey}, or null after reporting why it is unknown. */
	key(): Promise<string | null>;
}

/** Within a pass, a successful direct upload owns this session's attribution at its resolved destination. */
const storedKey = (repositoryId: number, harness: string, session: string) =>
	JSON.stringify([repositoryId, harness, session]);

interface Pass {
	fresh: Set<string>;
	missingTokenMax: boolean;
	sent: Sent[];
	failures: (string | { message: string; deadline: number })[];
	notes: string[];
}

async function sendOnce(deps: SendDependencies, dir: string, log: (line: string) => void): Promise<Sent[]> {
	const out: Pass = { fresh: new Set(), missingTokenMax: false, sent: [], failures: [], notes: [] };
	let due = false;
	// One read of the ingest settings routes and authorizes the whole pass, so an `ingest.json` edit mid-pass cannot
	// pair one version's destination with another's token; the next pass follows the edit.
	const target = ingestTarget(deps.env);
	const { byUrl, corrupt } = queuedByUrl(dir);
	out.notes.push(...corrupt);
	for (const url of byUrl.keys()) {
		if (target && url === `${target.url}/ingest`) continue;
		out.notes.push(
			`session records queued for ${url} wait, since this flush posts to ${target ? `${target.url}/ingest` : "no ingest server"}; give every flush the same QUEST_INGEST_URL and QUEST_INGEST_TOKEN as the hooks, or set neither and use ingest.json`,
		);
	}
	if (target) {
		const url = `${target.url}/ingest`;
		const queued = byUrl.get(url) ?? [];
		if (existsSync(refusal(deps.env, url, target.token))) {
			// Kept for the replacement token as long as the routing their records need is.
			for (const q of queued) if (deps.now() - statSync(q.path).mtimeMs > ROUTING_AGE) settle(q);
		} else {
			due = await sendLanes(deps, target, queued, out, log);
		}
	}
	// A pass with nothing to say leaves the last failure for the stop hook, which a quiet group's backoff still owes.
	return due || out.failures.length || out.notes.length ? finish(deps, dir, out, log) : out.sent;
}

async function sendLanes(
	deps: SendDependencies,
	target: Target,
	queued: QueuedStop[],
	out: Pass,
	log: (line: string) => void,
): Promise<boolean> {
	const passDeadline = deps.now() + TOKEN_MAX_TIMEOUT;
	const url = `${target.url}/ingest`;
	const { token } = target;
	const served = coverage(target, deps.fetch);
	let catalog: Promise<PriceCatalog> | undefined;
	let key: Promise<string | null> | undefined;
	const prices: Pricing = {
		catalog: () => (catalog ??= fetchPrices(deps, target, log)),
		// A failed version probe must not prevent an otherwise working sessions export.
		key: () =>
			(key ??= prices
				.catalog()
				.then(deps.pricingKey)
				.catch((error) => {
					if (error instanceof Interrupted || (error instanceof Refused && error.status === 401)) throw error;
					out.failures.push(String(error));
					return null;
				})),
	};
	let refused = false;
	const refuseAll = (repository?: string, records = 0) => {
		refused = true;
		if (telemetryToken(url, deps.env) !== token) return;
		refuse(deps.env, url, token);
		out.notes.push(
			`${url} refused this host's token (401), so it is sent no more session records until ${telemetryRecovery}`,
		);
		if (repository) out.sent.push({ endpoint: `${url}/records`, repository, records, refused: true });
	};

	// A legacy resend must not overwrite a newer stop for the same session and route after
	// the first upload. Keep its review pin, but never use its start to widen the fresh scan.
	const sessionKey = (p: Pending) => JSON.stringify([groupId(p), p.harness, p.session]);
	const fresh = queued.filter((q) => q.lane === "fresh");
	const byKey = new Map(fresh.map((q) => [sessionKey(q.pending), q]));
	const legacy = queued.filter((q) => {
		if (q.lane === "fresh") return false;
		const newer = byKey.get(sessionKey(q.pending));
		if (!newer) return true;
		if (recorded(q.pending) && !recorded(newer.pending)) newer.pending.reviewed = q.pending.reviewed;
		newer.superseded ??= [];
		newer.superseded.push(q.path);
		return false;
	});
	let due = false;
	for (const lane of ["fresh", "reprice"] as const) {
		if (refused || out.missingTokenMax || existsSync(refusal(deps.env, url, token))) break;
		let stops = fresh;
		try {
			if (lane === "reprice") {
				stops = legacy.concat(await repricedStops(deps, url, prices, queued, out));
				if (stops.length && deps.now() >= passDeadline) {
					requestFlush(deps.env);
					break;
				}
			}
			if (!stops.length) continue;
			const ready = await prepare(deps, { url, token, served, refuseAll, lane }, stops, out);
			if (ready) {
				due = true;
				await sendTo(deps, ready, prices, out, passDeadline);
			}
		} catch (error) {
			if (error instanceof Interrupted) throw error;
			if (error instanceof Refused && error.status === 401) refuseAll();
			else out.failures.push(`${url}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return due;
}

/** A lowercase `owner/repo` as a {@link Repository}. */
function ownerRepo(name: string): Repository {
	const [owner, repo] = name.split("/") as [string, string];
	return { owner, repo };
}

type PreparedStop = QueuedStop & { deferred: boolean };

interface Destination {
	url: string;
	token: string;
	lane: Lane;
	/** The repositories Kixel Quest serves. */
	served: ReturnType<typeof coverage>;
	refuseAll(repository: string, records: number): void;
}

interface Prepared extends Destination {
	client: GitHub;
	/** Each group's repository, with the GitHub ID its name resolved to when its sessions' PR was found or now. */
	groups: Map<string, { repository: Repository; id: number; group: PreparedStop[] }>;
	failed(id: string, origin: string, error: unknown): void;
}

/** Resolve one URL's upload groups and name their stops for the next heartbeat. */
async function prepare(
	deps: SendDependencies,
	to: Destination,
	queued: QueuedStop[],
	out: Pass,
): Promise<Prepared | null> {
	const { failures, notes } = out;
	const { url, lane, served: repositories, refuseAll } = to;
	const groups = new Map<string, typeof queued>();
	for (const q of queued) {
		const id = groupId(q.pending);
		const group = groups.get(id);
		if (group) group.push(q);
		else groups.set(id, [q]);
	}
	const github = deps.github();
	const client = new GitHub({
		...github,
		// The client bounds a request only by a deadline, which a flush has none of.
		fetch: ((input: string | URL | Request, init?: RequestInit) =>
			github.fetch(input, {
				...init,
				signal: init?.signal ?? AbortSignal.timeout(FLUSH_TIMEOUT),
			})) as typeof fetch,
	});
	const failed = (id: string, origin: string, error: unknown) => {
		if (error instanceof Interrupted) throw error;
		const message = `${origin} to ${url}: ${error instanceof Error ? error.message : String(error)}`;
		failures.push({ message, deadline: backOff(deps, { url, lane, id }) });
	};
	// Records name the repository PRs open on, which a fork's is not. Kixel Quest refuses a whole upload naming one it
	// does not index, so a group it does not serve is dropped without running token-max.
	const resolved: Prepared["groups"] = new Map();
	for (const [id, group] of groups) {
		const { origin, pushed, prefix, reviewed } = group[0]!.pending;
		const fork = reviewed?.base;
		try {
			if ((readBackoff(deps.env, { url, lane, id })?.next ?? 0) > deps.now()) {
				// Only first uploads owe heartbeats, and only a fixed destination can be named during backoff.
				if (lane === "fresh") {
					const served = readServed(deps.env, id);
					if (served !== null) await noteGroup(deps.env, url, group, served);
				}
				continue;
			}
			const [owner, repo] = origin.split("/") as [string, string];
			// A review recorded on a fork's own PR is sent on that fork, where its PR opened, by the ID it had then and
			// under the name that ID goes by now, so a rename, or another repository taking its old name, while the
			// stop waited reads the fork's own PRs.
			const current = fork && (await client.repositoryName(fork.id))?.toLowerCase();
			if (fork && !current) {
				for (const q of group) drop(deps.env, q);
				clearBackoff(deps.env, { url, lane, id });
				const gone = once(
					deps.env,
					`gone-fork:${url}:${fork.id}`,
					`GitHub shows no repository ${fork.id}, the fork ${fork.repository} a review was recorded on, so its sessions' records are dropped on this host.`,
				);
				if (gone !== null) notes.push(gone);
				continue;
			}
			const previous = fork ? null : readServed(deps.env, id);
			const served = previous && ownerRepo(previous);
			const {
				repository,
				id: repositoryId,
				fixed,
			} = fork && current
				? { repository: ownerRepo(current), id: fork.id, fixed: true }
				: await destination(client, { owner, repo }, prefix, {
						pushed: pushed === undefined ? undefined : ownerRepo(pushed),
						served: served && (await repositories()).has(key(served)) ? served : undefined,
						reader: deps.reader,
					});
			if ((await repositories()).has(key(repository))) {
				if (fixed) writeServed(deps.env, id, key(repository));
				// Named as soon as its repository is known served, before anything can fail to build or send its
				// record, so a host whose records stop reaching the store still names what it saw end.
				const safe = await noteGroup(deps.env, url, group, key(repository), {
					client,
					id: repositoryId,
				});
				if (safe.length) resolved.set(id, { repository, id: repositoryId, group: safe });
				else clearBackoff(deps.env, { url, lane, id });
				continue;
			}
			// Dropped, not kept: an unserved repository's stops would otherwise pile up in `pending/` and cost a GitHub
			// request every pass to resolve again.
			for (const q of group) drop(deps.env, q);
			clearBackoff(deps.env, { url, lane, id });
			const unserved = once(
				deps.env,
				`unserved:${url}:${key(repository)}`,
				`${url} does not serve ${key(repository)}, so its sessions' records are dropped on this host.`,
			);
			if (unserved !== null) notes.push(unserved);
		} catch (error) {
			if (error instanceof Refused && error.status === 401) {
				refuseAll(origin, 0);
				return null;
			}
			failed(id, origin, error);
		}
	}
	if (resolved.size === 0) return null;
	return { ...to, client, groups: resolved, failed };
}

// Allow a parent and grandparent plus a peer hop into each of the other two harnesses.
// Even a transcript chain that keeps naming fresh IDs must stop launching token-max.
const CONTEXT_ROUNDS = 4;

async function readSessions(
	deps: SendDependencies,
	group: PreparedStop[],
	since: number,
	deadline: number,
	catalog: PriceCatalog,
	waits: LoggedWait[],
): Promise<Session[] | null> {
	const requested = new Set(group.map(({ pending }) => pending.session));
	// Context and fallback reads spend the same group's share.
	const scan = (only?: { roots: readonly string[] }) => {
		const timeout = deadline - deps.now();
		if (timeout <= 0) throw new Error("token-max sessions exhausted the group's scan budget");
		return deps.sessions(catalog, new Date(since), only, { timeout });
	};
	const initial = await scan({ roots: [...requested] });
	if (initial === null) return null;
	const listed: Session[] = [];
	const selected = new Map<string, Session>();
	const name = ({ harness, session }: EnvSession) => `${harness}\0${session}`;
	const add = (rows: Session[]) => {
		for (const s of rows) {
			if (s.id !== null) {
				const key = `${s.harness}\0${s.id}`;
				if (selected.has(key)) continue;
				selected.set(key, s);
			}
			listed.push(s);
		}
	};
	add(initial);

	for (let round = 0; round < CONTEXT_ROUNDS; round++) {
		const extra = new Set<string>();
		const request = (target: EnvSession) => {
			const key = name(target);
			// --session searches all harnesses, even when it returns no matching row.
			if (requested.has(target.session) || selected.has(key)) return;
			extra.add(target.session);
		};
		for (const s of listed) if (s.parent !== null) request({ harness: s.harness, session: s.parent });
		for (const wait of waits) {
			for (const each of wait.sessions) {
				const source = selected.get(name(each));
				if (source) for (const peer of wait.sessions) request(peer);
			}
		}
		if (!extra.size) break;
		for (const id of extra) requested.add(id);
		const more = await scan({ roots: [...extra] });
		if (more === null) return null;
		add(more);
	}

	// Only a deleted checkout can require a folder-mate whose ID we don't know.
	const borrowers = new Set(
		initial.filter((s) => {
			if (s.id === null || s.cwd === null || existsSync(s.cwd)) return false;
			const parent = s.parent === null ? undefined : selected.get(`${s.harness}\0${s.parent}`);
			return (
				!(
					parent &&
					parent.cwd === s.cwd &&
					ownRepositories(parent, (h, id) => readStarted(deps.env, h, id)) !== null
				) && ownRepositories(s, (h, id) => readStarted(deps.env, h, id)) === null
			);
		}),
	);
	// Only a queued tree can emit a borrower. Context-only peers never require a full scan.
	for (const s of borrowers) {
		const parent = s.parent === null ? undefined : selected.get(`${s.harness}\0${s.parent}`);
		if (parent) borrowers.add(parent);
	}
	for (const { pending } of group) {
		const root = selected.get(name(pending));
		if (root && borrowers.has(root)) return scan();
	}
	return listed;
}

async function sendTo(
	deps: SendDependencies,
	ready: Prepared,
	prices: Pricing,
	out: Pass,
	passDeadline: number,
): Promise<void> {
	const { url, token, client, groups, lane, served, failed, refuseAll } = ready;
	const { sent, notes } = out;
	// A resumed review can acquire a push remote. Only reunite its copies after both routes have
	// resolved to the same repository, keeping unrelated stops under their own backoff.
	const duplicateKey = (id: number, p: Pending) =>
		JSON.stringify([id, p.origin, p.prefix, p.reviewed?.base, p.harness, p.session]);
	const pinnedGroups = new Map<string, { group: PreparedStop[] }>();
	for (const found of groups.values())
		for (const { pending } of found.group)
			if (recorded(pending)) pinnedGroups.set(duplicateKey(found.id, pending), found);
	for (const found of groups.values()) {
		found.group = found.group.filter((stop) => {
			// Legacy resends lack a saved repository ID. Compare only after resolving both routes.
			if (lane === "reprice" && out.fresh.has(storedKey(found.id, stop.pending.harness, stop.pending.session))) {
				drop(deps.env, stop);
				return false;
			}
			const pinned = pinnedGroups.get(duplicateKey(found.id, stop.pending));
			if (!pinned || pinned === found) return true;
			pinned.group.push(stop);
			return false;
		});
	}
	const current = currentNamer(client, groups.values(), served);
	const scans = [];
	for (const [id, found] of groups) {
		if (!found.group.length) {
			clearBackoff(deps.env, { url, lane, id });
			continue;
		}
		const since = found.group.reduce((at, q) => Math.min(at, q.pending.start), Infinity);
		scans.push({ ...found, since, groupId: id });
	}
	// Narrow windows first. Every quick scan leaves its unused time to the remaining groups.
	scans.sort((a, b) => b.since - a.since);
	for (const [index, { repository, id: repositoryId, group: queued, groupId: id, since }] of scans.entries()) {
		if (existsSync(refusal(deps.env, url, token))) break;
		const { origin, pushed, prefix, reviewed } = queued[0]!.pending;
		try {
			const catalog = await prices.catalog();
			const pricing = await prices.key();
			const waits = deps.waits(since);
			const now = deps.now();
			const remaining = passDeadline - now;
			if (remaining <= 0) {
				requestFlush(deps.env);
				break;
			}
			const deadline = now + Math.max(1, Math.floor(remaining / (scans.length - index)));
			const sessions = await readSessions(deps, queued, since, deadline, catalog, waits);
			if (sessions === null) {
				out.missingTokenMax = true;
				out.failures.push(
					"token-max is not installed, so no record can be priced; install it with `cargo install --locked token-max`",
				);
				return;
			}
			// Looked up here, so a repository GitHub fails to answer for holds back only the groups it fails for.
			const exported = await currentNames(current, sessions);
			const { kept } = fold(exported);
			const byId = new Map(kept.flatMap((s) => (s.id === null ? [] : [[`${s.harness}\0${s.id}`, s] as const])));
			const here = await current(origin);
			const repositories = new Set([here, key(repository)]);
			// A sub-agent's checkout pushing to a private fork of a public repository, other than where this group's
			// pushes, never joins it, since its work belongs to that fork alone.
			const elsewhere = (named: string[], push: string | undefined) =>
				separate(
					client,
					repositoryId,
					named.filter((name) => !repositories.has(name) && name !== push),
				);
			const started = await currentStarts(current, exported, (harness, session) =>
				readStarted(deps.env, harness, session),
			);
			const known = owners(exported, started);
			const destinations = folderDestinations(exported, started);
			const group: PreparedStop[] = [];
			const verified: QueuedStop[] = [];
			for (const q of queued) {
				const session = q.deferred && byId.get(`${q.pending.harness}\0${q.pending.session}`);
				if (session) {
					if (await elsewhere(destinations(session), q.pending.pushed)) {
						drop(deps.env, q);
						continue;
					}
					verified.push(q);
				}
				group.push(q);
			}
			noteStops(deps.env, url, key(repository), verified);
			if (!group.length) {
				clearBackoff(deps.env, { url, lane, id });
				continue;
			}
			const roots = new Set(group.map((q) => q.pending.root));
			const emit = new Set<Session>();
			const missing: typeof group = [];
			for (const q of group) {
				const session = byId.get(`${q.pending.harness}\0${q.pending.session}`);
				if (session) emit.add(session);
				else missing.push(q);
			}
			// A session token-max does not list may have stopped before its harness wrote its transcript, so it gets one
			// more pass. One still missing then, as when its transcript was deleted, can never be built: it is
			// dropped and said, so it does not hold back the rest of its group forever. One remembered to be repriced is
			// dropped silently, since its first upload sent everything but that price.
			const unlisted = new Set<QueuedStop>();
			for (const q of missing) {
				if (!q.retriedRead) {
					retryRead(deps.env, q, !q.deferred);
					unlisted.add(q);
					continue;
				}
				if (drop(deps.env, q)) continue;
				notes.push(
					`token-max lists no ${q.pending.harness} session ${q.pending.session} on this host, so its record was dropped`,
				);
			}
			// Pinned under the pushed repository's current name, so one renamed since the review still matches its PR, and a
			// fork's own PR under the name its ID goes by now.
			const pinned = async (reviewed: NonNullable<Pending["reviewed"]>, pushed: string | undefined) => {
				const queued = reviewed.base && `https://github.com/${reviewed.base.repository}/pull/`;
				const pull =
					queued && reviewed.pull?.toLowerCase().startsWith(queued)
						? `https://github.com/${key(repository)}/pull/${reviewed.pull.slice(queued.length)}`
						: reviewed.pull;
				return { ...reviewed, pull, pushed: pushed === undefined ? here : await current(pushed) };
			};
			const pins: Pins = new Map();
			for (const [name, pending] of bySession(group))
				if (pending.reviewed) pins.set(name, await pinned(pending.reviewed, pending.pushed));
			// Each queued session brings its sub-agents, routed as its
			// own checkout routes it, found from the nearest folder still there: a checkout must be a queued one's, or
			// name the same origin. With no checkout left, every repository known for its folder (see `owners`)
			// must be this group's.
			const routed = async (s: Session): Promise<boolean> => {
				// Stop at a fresh root. Its own upload already attributed the whole subtree to its rules and pin.
				if (lane === "reprice" && s.id !== null && out.fresh.has(storedKey(repositoryId, s.harness, s.id)))
					return false;
				// Repositories its own start or token-max names that are none of this group's, as for a deleted nested
				// clone of another, rule it out whatever checkout now holds its folder.
				const own = ownRepositories(s, started);
				if (own !== null && !own.some((r) => repositories.has(r))) return false;
				const start = s.host === null && s.id !== null ? started(s.harness, s.id) : null;
				// A deleted nested checkout can now resolve to its enclosing public checkout.
				if (await elsewhere(destinations(s), pushed)) return false;
				if (s.cwd !== null && insideCheckout(s.cwd)) {
					const own = questRoot(s.cwd);
					if (own === null) return false;
					if (roots.has(own)) return true;
					const remote = readRemote(own, "origin");
					const named = remote === null ? null : remoteRepository(remote).repository;
					const push = remote === null ? null : remoteRepository(remote, true).repository;
					return (
						named !== null &&
						(await current(key(named))) === here &&
						(push === null || !(await elsewhere([key(push)], pushed)))
					);
				}
				// Its own start names the origin it fetched from, as a live checkout's does, or none off GitHub.
				if (start !== null) return start.origin !== null && repositories.has(start.origin);
				const names = known(s);
				return names?.every((r) => repositories.has(r)) ?? false;
			};
			for (let grew = true; grew; ) {
				grew = false;
				for (const s of kept) {
					const parent = s.parent === null ? undefined : byId.get(`${s.harness}\0${s.parent}`);
					if (s.id !== null && !emit.has(s) && parent !== undefined && emit.has(parent) && (await routed(s))) {
						emit.add(s);
						grew = true;
					}
				}
			}
			if (emit.size === 0) {
				clearBackoff(deps.env, { url, lane, id });
				continue;
			}
			const incomplete = incompleteTrees(emit, byId);
			const records = buildRecords({
				repository: key(repository),
				sessions: kept,
				emit,
				known,
				waits,
				since,
				pins,
				routing: (s) => (s.host === null && s.id !== null ? readRouting(deps.env, s.harness, s.id) : null),
				role: (s) => (s.host === null && s.id !== null ? readRole(deps.env, s.harness, s.id) : null),
				rulesVersion: rulesOf(bySession(group), byId),
				started: (s) => startOf(s, started),
			});
			// Kixel Quest derives breakages from each merged fix's indexed body, so the upload carries none.
			const upload: RecordUpload = { repositoryId, records: [...records.values()], breakages: [] };
			const endpoint = `${url}/records`;
			const { response, refused } = await postIngest(deps.fetch, endpoint, token, upload, INGEST.records.limit);
			if (response?.status === 401) {
				refuseAll(key(repository), upload.records.length);
				break;
			}
			if (response?.status === 422) {
				// The name sent may be a day old, so what a rename or transfer refused waits for the next pass, which reads
				// where it goes live. A fork named by its ID was read live already.
				const live = reviewed?.base
					? null
					: await destination(client, ownerRepo(origin), prefix, {
							pushed: pushed === undefined ? undefined : ownerRepo(pushed),
							reader: deps.reader,
						});
				const moved = live !== null && (live.id !== repositoryId || key(live.repository) !== key(repository));
				for (const q of group) {
					const own = groupId(q.pending);
					clearBackoff(deps.env, { url, lane, id: own });
					rmSync(servedPath(deps.env, own), { force: true });
					if (moved) continue;
					drop(deps.env, q);
				}
				if (moved) {
					// Nothing else queues a pass on a host that has gone quiet.
					requestFlush(deps.env);
					continue;
				}
				const notice = once(
					deps.env,
					`refused-repository:${url}:${repositoryId}`,
					`${endpoint} refused ${key(repository)} (422), so its queued records were dropped.`,
				);
				if (notice) notes.push(notice);
				continue;
			}
			if (response !== null && !response.ok)
				throw new Error(`${endpoint} answered ${response.status}: ${(await response.text()).slice(0, 500)}`);
			for (const [record, reason] of refused) {
				const path = setAside(deps.env, `session-${digest(`${record.harness}\0${record.session}`)}`, {
					endpoint,
					reason,
					at: new Date(deps.now()).toISOString(),
					item: { ...upload, records: [record] },
				});
				notes.push(`${record.harness} session ${record.session} was not stored and moved to ${path}: ${reason}`);
			}
			const dropped = new Set([...records].flatMap(([s, record]) => (refused.has(record) ? [s] : [])));
			clearBackoff(deps.env, { url, lane, id });
			const retry = new Set<Session>();
			for (const q of group) {
				const root = byId.get(`${q.pending.harness}\0${q.pending.session}`);
				if (!root || dropped.has(root)) continue;
				if (lane === "fresh") out.fresh.add(storedKey(repositoryId, q.pending.harness, q.pending.session));
				if (q.remembered && !q.retriedRead && incomplete.has(root)) retry.add(root);
			}
			// A record the endpoint never stored has no price to correct, so it alone queues nothing again.
			const stored = new Map([...records].filter(([s]) => !dropped.has(s)));
			remember(deps.env, { repositoryId, group, emit, byId, records: stored, pricing, retry });
			const exhausted = new Set<Session>();
			for (const q of group) {
				if (unlisted.has(q)) continue;
				const stop = byId.get(`${q.pending.harness}\0${q.pending.session}`);
				const unread = stop && !dropped.has(stop) && incomplete.get(stop);
				if (unread) {
					// Give the harness another pass to finish writing. Keep this per stop so a new hook event
					// always gets a fresh read, and a corrupt line cannot force resends indefinitely.
					if (!q.retriedRead) {
						if (q.remembered) requestFlush(deps.env);
						else retryRead(deps.env, q, true);
						continue;
					}
					exhausted.add(unread);
				}
				settle(q);
			}
			for (const { harness, id } of exhausted)
				notes.push(`${harness} session ${id} was sent with unreadable transcript data after a retry`);
			if (response !== null)
				sent.push({
					endpoint,
					repository: key(repository),
					records: upload.records.length - refused.size,
					refused: false,
				});
		} catch (error) {
			if (error instanceof Refused && error.status === 401) {
				refuseAll(origin, 0);
				break;
			}
			failed(id, origin, error);
		}
	}
}

/** Keep `q` queued for one more pass, which drops what it still cannot read. */
function retryRead(env: NodeJS.ProcessEnv, q: QueuedStop, noted: boolean): void {
	if (q.remembered) writeObject(q.path, { ...q.remembered, retriedRead: true } satisfies Remembered);
	else
		writeObject(q.path, {
			...q.pending,
			...(q.lane === "fresh" && { lane: "fresh" }),
			...(noted && { resent: true }),
			retriedRead: true,
		} satisfies PendingFile);
	requestFlush(env);
}

/** Map each affected session to an incomplete transcript it brings into the upload. */
function incompleteTrees(emit: Set<Session>, byId: Map<string, Session>): Map<Session, Session> {
	const incomplete = new Map<Session, Session>();
	for (const session of emit) {
		if (incomplete.has(session)) continue;
		if (session.skippedLines === 0 && session.deferredBytes === 0) continue;
		for (
			let s: Session | undefined = session;
			s && emit.has(s) && !incomplete.has(s);
			s = s.parent === null ? undefined : byId.get(`${s.harness}\0${s.parent}`)
		)
			incomplete.set(s, session);
	}
	return incomplete;
}

function failureText(failures: Pass["failures"], now: number): string {
	return failures
		.map((failure) => {
			if (typeof failure === "string") return failure;
			const minutes = Math.max(1, Math.ceil((failure.deadline - now) / 60_000));
			return `${failure.message} (tried again by the first flush after ${minutes} minute${minutes === 1 ? "" : "s"})`;
		})
		.join("; ");
}

/** End a pass: throw its failures, else leave its notes for the stop hook to say, or clear the last failure. */
function finish(
	deps: SendDependencies,
	dir: string,
	{ sent, failures, notes }: Pass,
	log: (line: string) => void,
): Sent[] {
	if (failures.length) throw new Error([...notes, failureText(failures, deps.now())].join("; "));
	if (notes.length) writeFailure(deps.env, notes.join("; "));
	else rmSync(join(dir, "failure"), { force: true });
	for (const note of notes) log(note);
	return sent;
}

/** An incident to report, as a deploy or alert hands it to `quest records incident`. */
interface Incident {
	/** A directory in the checkout whose repository it is reported for. */
	cwd: string;
	/** The reporter's stable ID for it, such as the alert's URL; reporting the same ID again replaces it. */
	id: string;
	found: Finder;
	/** The PR that caused it, or null while unknown, which leaves it open. */
	pull: number | null;
	/** When it was found, epoch ms. */
	at: number;
}

/**
 * Post `incident` as a breakage to Kixel Quest, with the token the user paired with it, and return it. Unlike a
 * flush, it posts at once and fails loud on anything Kixel Quest does not take, refusal and an unserved repository
 * included, since a deploy or alert calls it once and nothing retries.
 */
export async function reportIncident(
	incident: Incident,
	deps: Pick<SendDependencies, "env" | "github" | "fetch" | "reader">,
): Promise<BreakageRecord> {
	const root = questRoot(resolve(incident.cwd));
	if (root === null) throw new Error(`${incident.cwd} is not in a checkout that uses Quest`);
	const { url: originUrl, token } = requireIngest(deps.env);
	const url = `${originUrl}/ingest`;
	const remote = readRemote(root, "origin");
	const origin = remote === null ? null : remoteRepository(remote).repository;
	if (origin === null) throw new Error("origin is not on GitHub");
	const client = new GitHub(deps.github());
	const prefix = spawnSync("git", ["-C", root, "rev-parse", "--show-prefix"], {
		encoding: "utf8",
		env: discoveryEnv(),
	}).stdout.trim();
	const pushed = remote && remoteRepository(remote, true).repository;
	const { repository, id: repositoryId } = await destination(client, origin, prefix, {
		pushed: pushed ?? undefined,
		reader: deps.reader,
	});
	let culprit: BreakageRecord["culprit"] = null;
	if (incident.pull !== null) {
		const found = await readPull(client, repository, incident.pull);
		if (found === null) throw new Error(`${key(repository)} has no PR #${incident.pull}`);
		culprit = culpritOf(found);
	}
	const breakage: BreakageRecord = {
		repository: key(repository),
		culprit,
		fix: null,
		incident: incident.id,
		found: incident.found,
		at: new Date(incident.at).toISOString(),
	};
	const endpoint = `${url}/records`;
	const response = await post(deps.fetch, endpoint, token, { repositoryId, records: [], breakages: [breakage] });
	if (!response.ok)
		throw new Error(`${endpoint} answered ${response.status}: ${(await response.text()).slice(0, 500)}`);
	return breakage;
}

/** Why no post of `record` could be stored: it is malformed, or over `room` bytes. Null when it fits. */
function unfit(record: SessionRecord, bytes: number, room: number): string | null {
	if (bytes > room) return `the record is ${bytes} bytes, over the ${room} a post has room for`;
	try {
		parseRecord(record);
		return null;
	} catch (error) {
		return (error as Error).message;
	}
}

/**
 * POST `upload` to the ingest `endpoint` in posts under its size limit, so a backlog an outage built up still fits. A
 * post answered 400 or 413 is split in half and tried again, down to the records refused alone, so none takes another
 * with it. Returns the first failure a retry may fix, else the last stored answer, or null when nothing was stored; and
 * why each record that will never be stored was refused, here before any post or by the endpoint. A resent post replaces
 * its sessions' rows, so a retry is safe.
 */
export async function postIngest(
	fetch: typeof globalThis.fetch,
	endpoint: string,
	token: string,
	upload: RecordUpload,
	limit: number = INGEST.records.limit,
): Promise<{ response: Response | null; refused: Map<SessionRecord, string> }> {
	const empty = Buffer.byteLength(JSON.stringify({ ...upload, records: [] }));
	const refused = new Map<SessionRecord, string>();
	const posts: SessionRecord[][] = [];
	let size = 0;
	for (const record of upload.records) {
		const bytes = Buffer.byteLength(JSON.stringify(record));
		const reason = unfit(record, bytes, limit - empty);
		if (reason !== null) {
			refused.set(record, reason);
			continue;
		}
		const last = posts.at(-1);
		if (last && size + 1 + bytes <= limit) {
			last.push(record);
			size += 1 + bytes;
		} else {
			posts.push([record]);
			size = empty + bytes;
		}
	}
	// An upload of breakages alone still posts.
	if (posts.length === 0 && (refused.size === 0 || upload.breakages.length > 0)) posts.push([]);
	let stored: Response | null = null;
	for (let records = posts.shift(); records; records = posts.shift()) {
		const response = await post(fetch, endpoint, token, { ...upload, records });
		if ((response.status === 400 || response.status === 413) && records.length > 0) {
			const reason = `${endpoint} answered ${response.status}: ${(await response.text()).slice(0, 500)}`;
			if (records.length === 1) refused.set(records[0]!, reason);
			else {
				const half = records.length >> 1;
				posts.unshift(records.slice(0, half), records.slice(half));
			}
			continue;
		}
		await stored?.body?.cancel();
		// Any other failure stops the rest, for a retry of the whole group.
		if (!response.ok) return { response, refused };
		stored = response;
	}
	return { response: stored, refused };
}

/** Validate the upload locally before posting it. */
async function post(
	fetch: typeof globalThis.fetch,
	endpoint: string,
	token: string,
	upload: RecordUpload,
): Promise<Response> {
	try {
		parseUpload(upload);
	} catch (error) {
		throw new Error(`this quest built an upload its own parseUpload refuses: ${(error as Error).message}`);
	}
	return fetch(endpoint, {
		method: "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: JSON.stringify(upload),
		signal: AbortSignal.timeout(FLUSH_TIMEOUT),
		// The token is Kixel Quest's alone, and a redirect that turns the POST into a GET could answer a 200
		// that settles records the endpoint never received.
		redirect: "error",
	});
}

/** The longest a failing group waits between tries. */
const MAX_BACKOFF = 6 * 3_600_000;

/** A failing group's consecutive failures and the instant it may next be tried. */
interface Backoff {
	failures: number;
	next: number;
}

// Prefix record backoffs by destination so a refused token releases both lanes, even for groups
// we have not visited yet. Review uploads have their own independent keys in the same directory.
type BackoffKey = string | { url: string; lane: Lane; id: string };
const backoffPath = (env: NodeJS.ProcessEnv, key: BackoffKey) =>
	join(
		stateDirectory(env),
		"backoff",
		typeof key === "string" ? digest(key) : `${recordBackoffPrefix(key.url)}${key.lane}.${digest(key.id)}`,
	);

/** A group's backoff, or null without one. */
export const readBackoff = (env: NodeJS.ProcessEnv, id: BackoffKey): Backoff | null => backoffAt(backoffPath(env, id));

/** When the first group still backing off at `now` may be tried again, epoch ms, or null when none is. */
export function nextRetry(env: NodeJS.ProcessEnv, now: number): number | null {
	const dir = join(stateDirectory(env), "backoff");
	if (!existsSync(dir)) return null;
	const later = readdirSync(dir)
		.map((name) => backoffAt(join(dir, name))?.next ?? 0)
		.filter((next) => next > now);
	return later.length > 0 ? Math.min(...later) : null;
}

function backoffAt(path: string): Backoff | null {
	const value = readObject(path);
	if (Object.keys(value).length === 0) return null;
	if (!Number.isSafeInteger(value.failures) || !Number.isFinite(value.next))
		throw new Error(`${path} holds no backoff`);
	return value as unknown as Backoff;
}

/**
 * Record another failure of group `id`, doubling its wait from one interval up to `MAX_BACKOFF`, so a rejection that
 * resending cannot fix, such as a store refusing a newer record, costs a pass a few times a day while its records
 * stay queued. Returns the backoff deadline.
 */
export function backOff(deps: Pick<SendDependencies, "env" | "now" | "interval">, id: BackoffKey): number {
	const failures = (readBackoff(deps.env, id)?.failures ?? 0) + 1;
	const next = deps.now() + Math.min(deps.interval * 2 ** Math.min(failures - 1, 30), MAX_BACKOFF);
	writeObject(backoffPath(deps.env, id), { failures, next } satisfies Backoff);
	return next;
}

export function clearBackoff(env: NodeJS.ProcessEnv, id: BackoffKey): void {
	rmSync(backoffPath(env, id), { force: true });
}

/**
 * A sent session with a record in its tree, its own or a sub-agent's sent with it, priced incompletely, so it is queued
 * again once a different token-max or price catalog, which may price it, is in use.
 */
interface Remembered {
	/** The destination that stored this copy. Absent on older entries. */
	repositoryId?: number;
	/** Its stop as last queued. */
	pending: Pending;
	/** Its transcript's files: once none is left, token-max lists it no more, so it is forgotten. */
	files: string[];
	/** The {@link SendDependencies.pricingKey} that last priced a record in its tree incompletely, null if unknown. */
	incomplete: string | null;
	/** One more read is due, even if the catalog did not change. */
	retriedRead?: boolean;
}

/** Group `id`'s remembered sessions, a file each, so a pass reads only its own group's. */
const rememberedDir = (env: NodeJS.ProcessEnv, id: string) => join(stateDirectory(env), "remembered", digest(id));
const rememberedPath = (env: NodeJS.ProcessEnv, id: string, pending: Pending) =>
	join(rememberedDir(env, id), `${digest(`${pending.harness}\0${pending.session}`)}.json`);

/** Whether `pending` is a review stop that recorded the PR it reviewed on. */
const recorded = (pending: Pending | undefined) => (pending?.reviewed?.pull ?? null) !== null;

/**
 * The version of the `quest` whose rules each session ran under: its own queued stop's, else its nearest queued
 * ancestor's, as a sub-agent queues none of its own; `unknown` when that stop recorded none or none is queued. `byId` holds the sessions by `harness\0id`.
 */
function rulesOf(stops: Map<string, Pending>, byId: Map<string, Session>): (session: Session) => string {
	return (session) => {
		// Bounded by the sessions' count, so a cycle in recorded lineage cannot loop.
		for (let at: Session | undefined = session, depth = 0; at && depth <= byId.size; depth++) {
			// The nearest queued stop decides, so one from a `quest` older than the field reads `unknown`.
			const own = at.id === null ? undefined : stops.get(`${at.harness}\0${at.id}`);
			if (own !== undefined) return own.rules ?? "unknown";
			if (at.parent === null) break;
			const parent = stops.get(`${at.harness}\0${at.parent}`);
			if (parent !== undefined) return parent.rules ?? "unknown";
			at = byId.get(`${at.harness}\0${at.parent}`);
		}
		return "unknown";
	};
}

/**
 * Each queued session's pending file, by `harness\0session`. A session that stopped twice is queued twice and either
 * copy stands for it, except that a resumed reviewer's copy naming the PR its round recorded on outlasts one from a
 * round before that PR opened, whichever is read last.
 */
function bySession(group: { pending: Pending }[]): Map<string, Pending> {
	const sessions = new Map<string, Pending>();
	for (const { pending } of group) {
		const name = `${pending.harness}\0${pending.session}`;
		const kept = sessions.get(name);
		sessions.set(name, recorded(kept) && !recorded(pending) ? kept! : pending);
	}
	return sessions;
}

/**
 * Decide afresh, for each session of `group` the upload sent, whether to remember it: when any stored record of the tree
 * it was sent with, its own and its sub-agents', was priced incompletely, since a sub-agent queues no stop of its own to
 * resend. Each stop is remembered or forgotten under its own group, which may not be the one it was reunited with.
 */
function remember(
	env: NodeJS.ProcessEnv,
	sent: {
		repositoryId: number;
		group: QueuedStop[];
		retry: Set<Session>;
		emit: Set<Session>;
		byId: Map<string, Session>;
		/** The records stored. */
		records: Map<Session, SessionRecord>;
		/** The {@link SendDependencies.pricingKey} that priced `records`. */
		pricing: string | null;
	},
): void {
	const children = new Map<string, Session[]>();
	for (const s of sent.emit) {
		if (s.parent === null) continue;
		const parent = `${s.harness}\0${s.parent}`;
		children.set(parent, [...(children.get(parent) ?? []), s]);
	}
	const winners = bySession(sent.group);
	// A merged review can have historical copies under several push remotes. Only the winning
	// stop may reprice it again, even when the upload now has an exact price.
	for (const { pending } of sent.group) {
		const name = `${pending.harness}\0${pending.session}`;
		const root = sent.byId.get(name);
		if (root && sent.emit.has(root) && groupId(winners.get(name)!) !== groupId(pending))
			forget(env, groupId(pending), pending);
	}
	for (const [name, pending] of winners) {
		const root = sent.byId.get(name);
		if (root === undefined || !sent.emit.has(root)) continue;
		const tree = new Set([root]);
		for (const s of tree) for (const child of children.get(`${s.harness}\0${s.id}`) ?? []) tree.add(child);
		const exact = [...tree].every((s) => {
			const record = sent.records.get(s);
			return record === undefined || priced(record);
		});
		const id = groupId(pending);
		const retry = sent.retry.has(root);
		if (exact && !retry) forget(env, id, pending);
		else
			writeObject(rememberedPath(env, id, pending), {
				pending,
				repositoryId: sent.repositoryId,
				files: root.files,
				incomplete: sent.pricing,
				...(retry && { retriedRead: true }),
			} satisfies Remembered);
	}
}

/** Forget `pending`'s session, returning whether it was remembered. */
function forget(env: NodeJS.ProcessEnv, id: string, pending: Pending): boolean {
	const path = rememberedPath(env, id, pending);
	if (!existsSync(path)) return false;
	rmSync(path, { force: true });
	return true;
}

/** Read historical work only after fresh uploads. A pending copy already owns its session's retry. */
async function repricedStops(
	deps: SendDependencies,
	url: string,
	prices: Pricing,
	queued: QueuedStop[],
	out: Pass,
): Promise<QueuedStop[]> {
	const dir = join(stateDirectory(deps.env), "remembered");
	if (!existsSync(dir)) return [];
	const pending = new Set(queued.map(({ pending }) => rememberedPath(deps.env, groupId(pending), pending)));
	const stops: QueuedStop[] = [];
	const cutoff = deps.now() - ROUTING_AGE;
	// A broken index entry must not stop unrelated groups from uploading.
	const entries = (path: string) => {
		try {
			return readdirSync(path, { withFileTypes: true });
		} catch (error) {
			out.failures.push(String(error));
			return [];
		}
	};
	for (const group of entries(dir)) {
		if (!group.isDirectory()) continue;
		const folder = join(dir, group.name);
		for (const file of entries(folder)) {
			if (!file.name.endsWith(".json")) continue;
			const path = join(folder, file.name);
			try {
				await consider(path);
			} catch (error) {
				if (error instanceof Interrupted) throw error;
				if (error instanceof Refused && error.status === 401) throw error;
				out.failures.push(`${path}: ${String(error)}`);
			}
		}
	}

	return stops;

	async function consider(path: string) {
		const kept = readRemembered(path);
		// Rebuilding beyond routing and wait retention can erase attribution. Older records need the raw backfill.
		if (kept === null || !kept.files.some(transcriptStays) || kept.pending.start <= cutoff) {
			rmSync(path, { force: true });
			return;
		}
		if (kept.pending.url !== url || pending.has(path)) return;
		// A resumed review may acquire a push remote. Retire its previous destination-matched copy
		// even when that copy would otherwise sit out this pass for budget, pricing or backoff.
		if (
			kept.repositoryId !== undefined &&
			out.fresh.has(storedKey(kept.repositoryId, kept.pending.harness, kept.pending.session))
		) {
			rmSync(path, { force: true });
			return;
		}
		const pricing = await prices.key();
		if (pricing === null || (!kept.retriedRead && kept.incomplete === pricing)) return;
		stops.push({
			path,
			pending: { ...kept.pending, resent: true },
			lane: "reprice",
			retriedRead: kept.retriedRead ?? false,
			remembered: kept,
		});
	}
}

/** The session remembered at `path`, or null for one an older `quest` kept only until its PR opened. */
function readRemembered(path: string): Remembered | null {
	const value = readObject(path) as Partial<Remembered>;
	if (
		!isPending(value.pending) ||
		!Array.isArray(value.files) ||
		!value.files.every((file) => typeof file === "string") ||
		(value.incomplete !== undefined && value.incomplete !== null && typeof value.incomplete !== "string")
	)
		throw new Error(`${path} holds no remembered session`);
	return value.incomplete === undefined ? null : (value as Remembered);
}

/** Whether a checkout still holds `dir` or the nearest of its parents that exists, as `questRoot` finds it. */
function insideCheckout(dir: string): boolean {
	for (let at = dir; ; at = dirname(at)) {
		if (existsSync(join(at, ".git"))) return true;
		if (dirname(at) === at) return false;
	}
}

/** Drop a stop a flush read; a later stop of the same session has a file of its own and stays queued. */
function settle(q: QueuedStop): void {
	for (const path of q.superseded ?? []) rmSync(path, { force: true });
	if (!q.remembered) rmSync(q.path, { force: true });
}

/** A permanent drop also removes any historical work for this session. */
function drop(env: NodeJS.ProcessEnv, q: QueuedStop): boolean {
	settle(q);
	return forget(env, groupId(q.pending), q.pending);
}

/** Lower this process's priority, since a flush works in the background. */
export function background(): void {
	try {
		setPriority(19);
	} catch {
		// A host that refuses only leaves it at normal priority.
	}
}
