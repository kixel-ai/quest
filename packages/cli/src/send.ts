// Sending each session's record to Kixel Quest, for each repository it serves. The lifecycle hooks only queue it;
// `quest records flush` (see flush.ts) rebuilds each queued session's record, with its sub-agents', and posts them,
// keeping what failed for the next flush, and queues a sent session again once a PR opens on a branch its record could
// not name a PR for. A record replaces its earlier copy, so a resend never doubles.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, setPriority } from "node:os";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";

import {
	type BreakageRecord,
	type DecisionRecord,
	type EndedSession,
	type Finder,
	type RecordUpload,
	type Repository,
	type Routing,
	type SessionRecord,
	INGEST,
	parseDecisions,
	parseHeartbeat,
	parseUpload,
} from "@kixel-ai/quest-core/core";
import { type Untracked, unlisted, untrackedSession } from "./advise";
import { culpritOf } from "./breakage";
import {
	type BodyVersion,
	bodyHistory,
	firstSent,
	pruneFirstSent,
	sessionAnswers,
	sessionDecisions,
	sessionPosts,
	unsent,
} from "./decisions";
import { CLOCK_SKEW, type GitHubDependencies, GitHub } from "@kixel-ai/quest-core/github/client";
import { destination, isolatedFrom } from "./claims";
import { KixelQuest, Refused } from "./forge";
import { discoveryEnv } from "./git";
import { readRemote, remoteRepository } from "./github";
import { type Answer, eachLine } from "./transcript-parse";
import type { Posted } from "./posted";
import { priced } from "./records";
import { ROUTING_AGE, privateTranscript, readRouting, readStarted, saveRouting, transcriptStays } from "./routing";
import { questRoot } from "./rules";
import {
	type Pins,
	type Pull,
	type Reached,
	type Reviewed,
	type Session,
	currentNamer,
	currentNames,
	fold,
	heading,
	key,
	readPull,
	currentStarts,
	startOf,
	type StartedOf,
	ownRepositories,
	folderDestinations,
	owners,
	sessionRecords,
	unheaded,
	updatedPulls,
} from "./sessions";
import { decisionsEnabled } from "./telemetry-config";
import {
	ingestTarget,
	kixelUrl,
	notSignedIn,
	telemetryRecovery,
	telemetryToken,
	telemetryUrl,
	tokenFor,
} from "./tokens";
import { sendTranscripts, transcriptsAllowed } from "./transcripts";
import { type Target, digest, readObject, writeObject } from "./user-config";
import { version } from "./version";
import { type LoggedWait } from "./waits";

/** One queued session. */
export interface Pending {
	harness: string;
	session: string;
	/** Its transcript's first instant, epoch ms, so token-max reads all of it. */
	start: number;
	/** A fresh ID per stop, naming its own queue file, so a flush removes only the stops it sent. */
	queued: string;
	/** The Kixel Quest the hook checked a token for, which this record is sent to whatever environment the flush runs in. */
	url: string;
	/** The checkout's quest root, its `origin` on GitHub as `owner/repo`, and where its quest tree sits below the top level. */
	root: string;
	origin: string;
	/** The `owner/repo` its `origin` pushes to, when that differs from where it fetches, as a fork it pushes to does. */
	pushed?: string;
	prefix: string;
	/**
	 * For a session `quest review` started, the PR it recorded on, the branch it reviewed, and the role it played
	 * there, which a flush takes over what it infers from the session's checkout and the PR's `## Review` record.
	 */
	reviewed?: Reviewed;
	/** The version of the `quest` that queued it, whose rules its session ran under; absent from an older stop. */
	rules?: string;
	/** The tokens an agy session reported, which a flush prices itself only where token-max lists no transcript for it. */
	untracked?: Untracked;
	/**
	 * On a resend, the instant, epoch ms, its earlier upload read PRs from, so the resend reads at least as far back and
	 * names every PR that upload did.
	 */
	read?: number;
}

/** Where the records queue and what was said about it are kept. */
export function stateDirectory(env: NodeJS.ProcessEnv): string {
	return join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "quest", "records");
}

/** The marker of a Kixel Quest that refused a token, which a new token clears. */
export const refusal = (env: NodeJS.ProcessEnv, url: string, token: string) =>
	join(stateDirectory(env), "refused", digest(`${url}\0${token}`));

export function refuse(env: NodeJS.ProcessEnv, url: string, token: string): void {
	mkdirSync(join(stateDirectory(env), "refused"), { recursive: true, mode: 0o700 });
	writeFileSync(refusal(env, url, token), "");
}

/** Say `notice` the first time only, by `key`, returning it then and null after. */
function once(env: NodeJS.ProcessEnv, key: string, notice: string): string | null {
	const dir = join(stateDirectory(env), "said");
	const marker = join(dir, digest(key));
	if (existsSync(marker)) return null;
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	writeFileSync(marker, `${key}\n`);
	return notice;
}

/** The field each harness's transcript lines stamp their instant in. */
const STAMPS: Record<string, RegExp> = {
	claude: /"timestamp"\s*:\s*"([^"]+)"/,
	codex: /"timestamp"\s*:\s*"([^"]+)"/,
	agy: /"created_at"\s*:\s*"([^"]+)"/,
};

/** The first instant a `harness` transcript records, epoch ms, or null when it records none. */
function transcriptStart(harness: string, path: string): number | null {
	const stamp = STAMPS[harness];
	if (stamp === undefined) throw new Error(`quest cannot read a ${harness} transcript`);
	let found: number | null = null;
	eachLine(path, (line) => {
		const at = stamp.exec(line)?.[1];
		const ms = at === undefined ? NaN : Date.parse(at);
		if (Number.isNaN(ms)) return true;
		found = ms;
		return false;
	});
	return found;
}

/**
 * A session to queue: lifecycle hook input from Claude Code or Codex, which names its transcript, or a session
 * `quest review` started, which knows its own first instant, epoch ms, the PR, branch, and role it reviewed in, and,
 * for a seat, what it was routed for.
 */
export type Stopped = { harness: string; session: string; cwd: string } & (
	{ transcript: string } | ({ start: number; untracked?: Untracked; routing?: Routing } & Reviewed)
);

/** What `queue` did, for the hook to say. */
export interface Queued {
	/** Each notice the person has not seen yet. */
	notices: string[];
	/** Whether the session was queued. */
	queued: boolean;
}

/**
 * Queue the session's record for Kixel Quest, in a checkout that uses Quest, for the next `quest records flush`. A
 * user holding no token for it queues nothing and is told once. A flush's last failure, if the person has not seen it,
 * is said too. Quiet hooks leave these notices for the next hook whose output is visible.
 */
export function queue(stopped: Stopped, env: NodeJS.ProcessEnv = process.env, { quiet = false } = {}): Queued {
	const notices: string[] = [];
	const failure = quiet ? null : unseenFailure(env);
	if (failure) notices.push(failure);
	const root = questRoot(stopped.cwd);
	if (root === null) return { notices, queued: false };
	const said = (key: string, notice: string) => {
		const text = quiet ? null : once(env, key, notice);
		if (text) notices.push(text);
		return { notices, queued: false };
	};
	const run = (args: string[]) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8", env: discoveryEnv() });
	const remote = readRemote(root, "origin");
	const origin = remote === null ? null : remoteRepository(remote).repository;
	// A checkout off GitHub has no PRs for a record to name.
	if (origin === null) return { notices, queued: false };
	const repository = `${origin.owner}/${origin.repo}`.toLowerCase();
	const pushTarget = remote && remoteRepository(remote, true).repository;
	const pushed = pushTarget && `${pushTarget.owner}/${pushTarget.repo}`.toLowerCase();
	const target = ingestTarget(env);
	const url = telemetryUrl(env, target);
	const token = telemetryToken(url, env, url, target);
	if (token === null)
		return said(`login:${url}`, `quest: ${notSignedIn(url)}, so it sends no session records until then.`);
	// Until cutover, Kixel Quest's `/forge` decides which repositories ingest records cover, so it needs a sign-in too.
	const worker = kixelUrl(env);
	const workerToken = url === worker ? token : tokenFor(worker, env);
	if (workerToken === null)
		return said(`login:${worker}`, `quest: ${notSignedIn(worker)}, so it sends no session records until then.`);
	// Said here, once per refused token, since a flush's failure notice may be replaced before a stop reads it;
	// marked said, not repeated, when that notice was just said.
	for (const [at, held] of url === worker
		? [[url, token]]
		: [
				[worker, workerToken],
				[url, token],
			]) {
		const marker = refusal(env, at!, held!);
		if (!existsSync(marker)) continue;
		const notice = `quest: ${at} refused this host's token, so it sends no session records until ${telemetryRecovery(at!)}.`;
		if (failure?.includes(`${at} refused this host's token`)) once(env, `refused:${marker}`, notice);
		else said(`refused:${marker}`, notice);
		return { notices, queued: false };
	}
	let start: number;
	let reviewed: Reviewed | undefined;
	let untracked: Untracked | undefined;
	if ("start" in stopped) {
		start = stopped.start;
		untracked = stopped.untracked;
		reviewed = {
			pull: stopped.pull,
			branch: stopped.branch,
			...(stopped.role && { role: stopped.role }),
			...(stopped.breakerVerdict && { breakerVerdict: stopped.breakerVerdict }),
			...(stopped.privateEvidence && { privateEvidence: true }),
			...(stopped.base && { base: stopped.base }),
		};
	} else {
		const first = transcriptStart(stopped.harness, stopped.transcript);
		if (first === null) throw new Error(`${stopped.transcript} records no instant, so its session cannot be read`);
		start = first;
	}
	// The record is still sent without its routing.
	if ("routing" in stopped && stopped.routing)
		try {
			saveRouting(env, stopped.harness, stopped.session, stopped.routing);
		} catch (error) {
			if (!quiet) notices.push(`quest: cannot keep this session's routing: ${(error as Error).message}`);
		}
	enqueue(env, {
		harness: stopped.harness,
		session: stopped.session,
		start,
		queued: randomUUID(),
		url,
		root,
		origin: repository,
		...(pushed && pushed !== repository && { pushed }),
		rules: version,
		prefix: run(["rev-parse", "--show-prefix"]).stdout.trim(),
		...(reviewed && { reviewed }),
		...(untracked && { untracked }),
	});
	return { notices, queued: true };
}

/**
 * Write `pending` to the queue. Each hook writes a new file of its own, so a flush removes only the stops it read.
 * Written whole, then renamed, so a flush never reads half a file.
 */
function enqueue(env: NodeJS.ProcessEnv, pending: Pending): void {
	writeObject(join(stateDirectory(env), "pending", `${pending.queued}.json`), pending);
	requestFlush(env);
}

/** The marker asking for another records pass, which the flush holding the lock takes up (see flush.ts). */
export const flushRequest = (env: NodeJS.ProcessEnv) => join(stateDirectory(env), "flush", "requested");

/** Ask for another records pass, as every queued stop does, so none waits on an unrelated trigger. */
export function requestFlush(env: NodeJS.ProcessEnv): void {
	mkdirSync(dirname(flushRequest(env)), { recursive: true, mode: 0o700 });
	writeFileSync(flushRequest(env), "");
}

type PendingFile = Pending & { retriedRead?: boolean };

/** The last flush's failure when the person has not seen it yet, marking it seen. */
function unseenFailure(env: NodeJS.ProcessEnv): string | null {
	const path = join(stateDirectory(env), "failure");
	if (!existsSync(path)) return null;
	const text = readFileSync(path, "utf8");
	const seen = `${path}.seen`;
	if (existsSync(seen) && readFileSync(seen, "utf8") === text) return null;
	writeFileSync(seen, text);
	return `quest: ${text.trim()}`;
}

export function writeFailure(env: NodeJS.ProcessEnv, text: string): void {
	const dir = stateDirectory(env);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	writeFileSync(join(dir, "failure"), `${text}\n`);
}

/** What a records pass reads and posts with. */
export interface SendDependencies {
	env: NodeJS.ProcessEnv;
	github(): GitHubDependencies;
	/** token-max's sessions on this host since an instant, or null when it is not installed. */
	sessions(since: Date): Session[] | null;
	/** The version of the token-max that `sessions` runs, or null when it is not installed. */
	tokenMaxVersion(): string | null;
	waits(since: number): LoggedWait[];
	fetch: typeof globalThis.fetch;
	now(): number;
	/** A failing group's first wait. */
	interval: number;
}

/** A failing group's first wait, doubled on each failure after. */
export const BACKOFF_START = 60_000;

/** The outcome of one upload. */
export interface Sent {
	endpoint: string;
	repository: string;
	records: number;
	decisions: number;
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

const beatDirectory = (env: NodeJS.ProcessEnv) => join(stateDirectory(env), "heartbeat");
const beatPath = (env: NodeJS.ProcessEnv, url: string) => join(beatDirectory(env), `${digest(url)}.json`);

function readBeat(env: NodeJS.ProcessEnv, url: string): Beat {
	try {
		return JSON.parse(readFileSync(beatPath(env, url), "utf8")) as Beat;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { url, last: null, ended: [] };
		throw error;
	}
}

function writeBeat(env: NodeJS.ProcessEnv, beat: Beat): void {
	writeObject(beatPath(env, beat.url), beat);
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
		const other =
			start?.repositories.filter((name) => name !== origin && name !== pushed && name !== repository) ?? [];
		// During backoff defer ambiguous stops until the next attempt, without contacting GitHub.
		if (other.length && !resolved) continue;
		if (resolved && (await separate(resolved.client, resolved.id, other))) {
			settle(q);
			forget(env, groupId(q.pending), q.pending);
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
		[...bySession(safe).values()]
			.filter((pending) => pending.read === undefined)
			.map((pending) => ({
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
	const beat = readBeat(env, url);
	const seen = new Set(beat.ended.map(endedKey));
	writeBeat(env, { ...beat, ended: [...beat.ended, ...ended.filter((e) => !seen.has(endedKey(e)))] });
}

/**
 * Post a heartbeat to each Kixel Quest this host holds an unrefused token for, the one its environment names and every
 * one a session was queued for, once `HEARTBEAT_INTERVAL` has passed since its last: the sessions this host saw end
 * since, each named once a flush found its repository served, so a session no record matches shows a record lost,
 * and an hour with none shows the host still flushing. A heartbeat that fails stays due, keeps its sessions for the
 * next, and is left for the stop hook to say; a refused token is refused for records too.
 */
export async function heartbeat(
	deps: Pick<SendDependencies, "env" | "fetch" | "now">,
): Promise<{ endpoint: string; ended: number }[]> {
	const target = ingestTarget(deps.env);
	const urls = new Set([telemetryUrl(deps.env, target)]);
	if (existsSync(beatDirectory(deps.env)))
		for (const name of readdirSync(beatDirectory(deps.env)))
			if (name.endsWith(".json"))
				urls.add((JSON.parse(readFileSync(join(beatDirectory(deps.env), name), "utf8")) as Beat).url);
	const sent: { endpoint: string; ended: number }[] = [];
	const failures: string[] = [];
	for (const url of urls) {
		const token = telemetryToken(url, deps.env, url, target);
		if (token === null || existsSync(refusal(deps.env, url, token))) continue;
		const beat = readBeat(deps.env, url);
		if (beat.last !== null && deps.now() - beat.last < HEARTBEAT_INTERVAL) continue;
		const endpoint = `${url}/heartbeats`;
		const body = parseHeartbeat({ ended: beat.ended });
		try {
			const response = await deps.fetch(endpoint, {
				method: "POST",
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				body: JSON.stringify(body),
				redirect: "error",
			});
			if (response.status === 401 || response.status === 403) {
				if (telemetryToken(url, deps.env) !== token) continue;
				refuse(deps.env, url, token);
				// Said as a refused record upload says it, since session records stop with it.
				failures.push(
					`${url} refused this host's token (${response.status}), so it is sent no more session records until ${telemetryRecovery(url)}`,
				);
				continue;
			}
			if (url.endsWith("/ingest") && (response.status === 400 || response.status === 413)) {
				failures.push(
					`${endpoint} refused the heartbeat (${response.status}); dropped: ${(await response.text()).slice(0, 500)}`,
				);
			} else if (!response.ok)
				throw new Error(`${endpoint} answered ${response.status}: ${(await response.text()).slice(0, 500)}`);
		} catch (error) {
			failures.push(error instanceof Error ? error.message : String(error));
			continue;
		}
		// Sessions noted while it was posted wait for the next.
		const named = new Set(body.ended.map(endedKey));
		const now = readBeat(deps.env, url);
		writeBeat(deps.env, { url, last: deps.now(), ended: now.ended.filter((e) => !named.has(endedKey(e))) });
		sent.push({ endpoint, ended: body.ended.length });
	}
	if (failures.length > 0) {
		const failure = `heartbeats were not sent: ${failures.join("; ")}`;
		writeFailure(deps.env, failure);
		throw new Error(failure);
	}
	return sent;
}

/**
 * Send queued sessions and their sub-agents to their recorded destinations, draining production Worker stops to
 * configured ingest. Other ingest mismatches wait. An unserved repository or a refused credential drops its stops
 * and is reported once, except that migrated stops wait for a working ingest credential. Other failures leave the
 * stops queued, record the failure for the stop hook, and throw. Stops queued during an upload wait for the next pass.
 */
export async function sendPass(deps: SendDependencies): Promise<Sent[]> {
	const dir = stateDirectory(deps.env);
	try {
		return await sendOnce(deps, dir);
	} catch (error) {
		writeFailure(
			deps.env,
			`session record processing failed: ${error instanceof Error ? error.message : String(error)}`,
		);
		throw error;
	}
}

// A fork's own PR adds the fork, so every other group keeps the ID its saved cursor, backoff, and resends are under.
const groupId = (p: Pending) =>
	JSON.stringify([
		p.url,
		p.origin,
		p.prefix,
		...(p.reviewed?.base ? [p.reviewed.base] : []),
		...(p.pushed ? [{ pushed: p.pushed }] : []),
	]);

/** `queuedFor` is where the hook queued the stop, which a retry keeps so a moved stop still waits on a refused ingest token. */
type QueuedStop = { path: string; pending: Pending; retriedRead: boolean; queuedFor: string };

// Group by the destination recorded by the hook, before applying cutover routing.
function queuedByUrl(dir: string): Map<string, QueuedStop[]> {
	const byUrl = new Map<string, QueuedStop[]>();
	const path = join(dir, "pending");
	for (const name of readdirSync(path)) {
		if (!name.endsWith(".json")) continue;
		const file = join(path, name);
		const { retriedRead = false, ...pending } = JSON.parse(readFileSync(file, "utf8")) as PendingFile;
		const stop = { path: file, pending, retriedRead, queuedFor: pending.url };
		const stops = byUrl.get(pending.url);
		if (stops) stops.push(stop);
		else byUrl.set(pending.url, [stop]);
	}
	return byUrl;
}

interface Pass {
	sent: Sent[];
	failures: (string | { message: string; deadline: number })[];
	notes: string[];
}

// Where stops queued for `queuedFor` post: the production Worker's backlog moves to configured ingest, and `prepare`
// holds back any other mismatch.
const routeFor = (queuedFor: string, current: string) =>
	queuedFor.endsWith("/ingest") || current.endsWith("/ingest") ? current : queuedFor;

async function sendOnce(deps: SendDependencies, dir: string): Promise<Sent[]> {
	const out: Pass = { sent: [], failures: [], notes: [] };
	let due = false;
	// A failed version probe must not prevent an otherwise working sessions export.
	let installed: string | null | undefined;
	const tokenMaxVersion = () => {
		if (installed === undefined) {
			try {
				installed = deps.tokenMaxVersion();
			} catch (error) {
				out.failures.push(String(error));
				installed = null;
			}
		}
		return installed;
	};
	requeueRepriced({ ...deps, tokenMaxVersion }, out);
	const queued = queuedByUrl(dir);
	// One read of the ingest settings routes and authorizes the whole pass, so an `ingest.json` edit mid-pass cannot
	// pair one version's destination with another's token; the next pass follows the edit.
	const target = ingestTarget(deps.env);
	const current = telemetryUrl(deps.env, target);
	const prepared: Prepared[] = [];
	for (const [url, records] of queued) {
		try {
			const ready = await prepare(deps, { target, current }, url, records, out);
			if (ready) prepared.push(ready);
		} catch (error) {
			// One Kixel Quest's failure never holds back another's records.
			out.failures.push(`${url}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	// Queues routed to one destination and token, as a cutover's backlog and the new queue are, post as one: each
	// session uploads once, naming the PR either copy recorded, from the earliest cutoff. A distinct destination keeps
	// its own cutoff, since token-max prices a session from it, and only an identical one shares an export.
	const uploads = new Map<string, Prepared>();
	for (const ready of prepared) {
		const id = JSON.stringify([ready.url, ready.token]);
		const kept = uploads.get(id);
		if (!kept) {
			uploads.set(id, ready);
			continue;
		}
		const groups = new Map(kept.groups);
		for (const [group, found] of ready.groups) {
			const own = groups.get(group);
			groups.set(group, own ? { ...own, group: [...own.group, ...found.group] } : found);
		}
		uploads.set(id, {
			...kept,
			groups,
			since: Math.min(kept.since, ready.since),
			refuseAll: (...refused) => (kept.refuseAll(...refused), ready.refuseAll(...refused)),
		});
	}
	const exports = new Map<number, Session[] | null>();
	const sessions = (since: Date) => {
		if (!exports.has(since.getTime())) exports.set(since.getTime(), deps.sessions(since));
		return exports.get(since.getTime())!;
	};
	for (const ready of uploads.values()) {
		due = true;
		try {
			await sendTo({ ...deps, sessions, tokenMaxVersion }, dir, ready, out);
		} catch (error) {
			out.failures.push(`${ready.url}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	// A pass with nothing to say leaves the last failure for the stop hook, which a quiet group's backoff still owes.
	return due || out.failures.length || out.notes.length ? finish(deps, dir, out) : out.sent;
}

/** A lowercase `owner/repo` as a {@link Repository}. */
function ownerRepo(name: string): Repository {
	const [owner, repo] = name.split("/") as [string, string];
	return { owner, repo };
}

type PreparedStop = QueuedStop & { deferred: boolean };

interface Prepared {
	url: string;
	token: string;
	client: GitHub;
	/** Each group's repository, with the GitHub ID its name resolved to when its sessions' PR was found or now. */
	groups: Map<string, { repository: Repository; id: number; group: PreparedStop[] }>;
	since: number;
	failed(id: string, origin: string, error: unknown): void;
	refuseAll(status: number, at: string, repository: string, records: number): void;
}

/** Resolve one URL's upload groups and name their stops for the next heartbeat. */
async function prepare(
	deps: SendDependencies,
	{ target, current }: { target: Target | null; current: string },
	queuedFor: string,
	stops: QueuedStop[],
	out: Pass,
): Promise<Prepared | null> {
	const { sent, failures, notes } = out;
	const url = routeFor(queuedFor, current);
	const retargeted = queuedFor !== url;
	const token = telemetryToken(url, deps.env, queuedFor, target);
	if (retargeted && token === null) {
		// As when the hooks' environment sets the ingest variables but a timer's flush does not. Said every pass, so
		// the notice stays while they wait; the stop hook says each notice once.
		notes.push(
			`session records queued for ${queuedFor} wait, since this flush posts to ${url}; give every flush the same QUEST_INGEST_URL and QUEST_INGEST_TOKEN as the hooks, or set neither and use ingest.json`,
		);
		return null;
	}
	// Stops queued for this credential are dropped when it goes away. A cutover backlog waits for a working ingest token.
	if (token === null || existsSync(refusal(deps.env, url, token))) {
		if (!retargeted) for (const q of stops) settle(q);
		return null;
	}
	// Ingest passes must find these sessions when a PR opens later. Leave the pending files intact until upload.
	const queued = retargeted ? stops.map((q) => ({ ...q, pending: { ...q.pending, url } })) : stops;
	const groups = new Map<string, typeof queued>();
	for (const q of queued) {
		const id = groupId(q.pending);
		groups.set(id, [...(groups.get(id) ?? []), q]);
	}
	// A group backing off sits the pass out, so it neither reruns token-max nor widens the others' window. Its stops
	// are still named for the next heartbeat under the repository last found served for it, if that cannot change;
	// a fork's wait for its next attempt, which finds where they go.
	for (const [id, group] of groups) {
		const backoff = readBackoff(deps.env, id);
		if (backoff === null || backoff.next <= deps.now()) continue;
		const served = readServed(deps.env, id);
		if (served !== null) await noteGroup(deps.env, url, group, served);
		groups.delete(id);
	}
	const client = new GitHub(deps.github());
	const failed = (id: string, origin: string, error: unknown) => {
		const message = `${origin} to ${url}: ${error instanceof Error ? error.message : String(error)}`;
		failures.push({ message, deadline: backOff(deps, id) });
	};
	// Records name the repository PRs open on, which a fork's is not. Kixel Quest refuses a whole upload naming one it
	// does not index, so a group it does not serve is dropped without running token-max.
	const worker = url.endsWith("/ingest") && !retargeted ? kixelUrl(deps.env) : queuedFor;
	const workerToken = worker === url ? token : tokenFor(worker, deps.env);
	// Signed out of, or refused by, the Kixel Quest that decides which repositories ingest covers: dropped, as the stop
	// hook says, rather than failing every pass.
	if (workerToken === null || (worker !== url && existsSync(refusal(deps.env, worker, workerToken)))) {
		for (const q of queued) settle(q);
		return null;
	}
	const kixel = new KixelQuest(worker, workerToken, {
		env: deps.env,
		fetch: deps.fetch,
		now: deps.now,
		sleep: async () => {},
		github: deps.github,
		remedy: "its records stay queued",
	});
	/**
	 * `at`, this URL or the Kixel Quest deciding what it serves, refused its token, which every group shares: nothing
	 * more is sent. Stops moved from the production Worker wait for a new ingest credential.
	 */
	const refuseAll = (status: number, at: string, repository: string, records: number) => {
		const [held, current] =
			at === url ? [token, telemetryToken(url, deps.env)] : [workerToken, tokenFor(worker, deps.env)];
		// A token `quest login` replaced during the pass was revoked by that sign-in, so the queue waits for the new one.
		if (current !== held) return;
		// Queues posting to one destination share this refusal, and the pass says it once.
		const said = existsSync(refusal(deps.env, at, held));
		refuse(deps.env, at, held);
		if (!retargeted || at !== url) {
			for (const q of queued) {
				settle(q);
				clearBackoff(deps.env, groupId(q.pending));
			}
		}
		if (said) return;
		notes.push(
			`${at} refused this host's token (${status}), so it is sent no more session records until ${telemetryRecovery(at)}`,
		);
		if (at === url) sent.push({ endpoint: `${url}/records`, repository, records, decisions: 0, refused: true });
	};
	const resolved: Prepared["groups"] = new Map();
	for (const [id, group] of groups) {
		const { origin, pushed, prefix, reviewed } = group[0]!.pending;
		const fork = reviewed?.base;
		try {
			const [owner, repo] = origin.split("/") as [string, string];
			// A review recorded on a fork's own PR is sent on that fork, where its PR opened, by the ID it had then and
			// under the name that ID goes by now, so a rename, or another repository taking its old name, while the
			// stop waited reads the fork's own PRs.
			const current = fork && (await client.repositoryName(fork.id))?.toLowerCase();
			if (fork && !current) {
				for (const q of group) settle(q);
				clearBackoff(deps.env, id);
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
						served: served && (await kixel.serves(served)) ? served : undefined,
					});
			if (await kixel.serves(repository)) {
				if (fixed) writeServed(deps.env, id, key(repository));
				// Named as soon as its repository is known served, before anything can fail to build or send its
				// record, so a host whose records stop reaching the store still names what it saw end.
				const safe = await noteGroup(deps.env, url, group, key(repository), {
					client,
					id: repositoryId,
				});
				if (safe.length) resolved.set(id, { repository, id: repositoryId, group: safe });
				else clearBackoff(deps.env, id);
				continue;
			}
			// Dropped, not kept: an unserved repository's stops would otherwise pile up in `pending/` and cost a GitHub
			// request every pass to resolve again.
			for (const q of group) settle(q);
			clearBackoff(deps.env, id);
			const unserved = once(
				deps.env,
				`unserved:${url}:${key(repository)}`,
				`${url} does not serve ${key(repository)}, so its sessions' records are dropped on this host.`,
			);
			if (unserved !== null) notes.push(unserved);
		} catch (error) {
			if (error instanceof Refused) {
				refuseAll(error.status, worker, origin, 0);
				return null;
			}
			failed(id, origin, error);
		}
	}
	if (resolved.size === 0) return null;
	const since = Math.min(...[...resolved.values()].flatMap(({ group }) => group.map(({ pending }) => pending.start)));
	return { url, token, client, groups: resolved, since, failed, refuseAll };
}

async function sendTo(deps: SendDependencies, dir: string, ready: Prepared, out: Pass): Promise<void> {
	const { url, token, client, groups, since, failed, refuseAll } = ready;
	const { sent, notes } = out;
	let sessions: Session[] | null;
	let version: string | null;
	try {
		// Read first, so a token-max upgraded during the run only retries its incomplete sessions once more.
		version = deps.tokenMaxVersion();
		sessions = deps.sessions(new Date(since));
	} catch (error) {
		for (const [id, { group }] of groups) failed(id, group[0]!.pending.origin, error);
		return;
	}
	if (sessions === null)
		throw new Error(
			"token-max is not installed, so no record can be priced; install it with `cargo install --locked token-max`",
		);
	// A resumed review can acquire a push remote. Only reunite its copies after both routes have
	// resolved to the same repository, keeping unrelated stops under their own cursor and backoff.
	const duplicateKey = (id: number, p: Pending) =>
		JSON.stringify([id, p.origin, p.prefix, p.reviewed?.base, p.harness, p.session]);
	const pinnedGroups = new Map<string, { group: PreparedStop[] }>();
	for (const found of groups.values())
		for (const { pending } of found.group)
			if (recorded(pending)) pinnedGroups.set(duplicateKey(found.id, pending), found);
	for (const found of groups.values()) {
		found.group = found.group.filter((stop) => {
			const pinned = pinnedGroups.get(duplicateKey(found.id, stop.pending));
			if (!pinned || pinned === found) return true;
			pinned.group.push(stop);
			return false;
		});
	}
	const current = currentNamer(client, groups.values());
	const waits = deps.waits(since);
	for (const [id, { repository, id: repositoryId, group: queued }] of groups) {
		if (url.endsWith("/ingest") && existsSync(refusal(deps.env, url, token))) break;
		if (!queued.length) {
			clearBackoff(deps.env, id);
			continue;
		}
		const { origin, pushed } = queued[0]!.pending;
		try {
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
			const group: QueuedStop[] = [];
			const verified: QueuedStop[] = [];
			for (const q of queued) {
				const session = q.deferred && byId.get(`${q.pending.harness}\0${q.pending.session}`);
				if (session) {
					if (await elsewhere(destinations(session), q.pending.pushed)) {
						settle(q);
						forget(deps.env, id, q.pending);
						continue;
					}
					verified.push(q);
				}
				group.push(q);
			}
			noteStops(deps.env, url, key(repository), verified);
			if (!group.length) {
				clearBackoff(deps.env, id);
				continue;
			}
			const roots = new Set(group.map((q) => q.pending.root));
			// PRs are read from the last upload's read, if earlier, so a PR opened on a sent session's branch since
			// then is seen and the session resent. A resend reads from its earlier upload's read too, if earlier, so it
			// drops no PR that upload named.
			const read = deps.now() - CLOCK_SKEW;
			const from = Math.min(
				since,
				readCursor(deps.env, id) ?? since,
				...group.map((q) => q.pending.read ?? Number.POSITIVE_INFINITY),
			);
			const pulls: Pull[] = await updatedPulls(client, repository, from);
			const emit = new Set<Session>();
			const missing: typeof group = [];
			// Sessions token-max does not list, built from the tokens their queue entries carry.
			// Sorted by start, then session, since the queue's files are named at random and list in no set order.
			const untracked = unlisted(
				[...bySession(group).values()].flatMap((pending) =>
					pending.untracked
						? [untrackedSession({ ...pending, cwd: pending.root, untracked: pending.untracked })]
						: [],
				),
				kept,
			).sort((a, b) => {
				const [x, y] = [`${a.harness}\0${a.id}`, `${b.harness}\0${b.id}`];
				return a.start - b.start || (x < y ? -1 : x > y ? 1 : 0);
			});
			for (const s of untracked) byId.set(`${s.harness}\0${s.id}`, s);
			for (const q of group) {
				const session = byId.get(`${q.pending.harness}\0${q.pending.session}`);
				if (session) emit.add(session);
				else missing.push(q);
			}
			// A session token-max no longer lists, as when its transcript was deleted, can never be built: it is
			// dropped and said, so it does not hold back the rest of its group forever. One remembered to name a PR
			// later is dropped silently, since its first upload sent everything but that PR.
			for (const q of missing) {
				settle(q);
				if (forget(deps.env, id, q.pending)) continue;
				notes.push(
					`token-max lists no ${q.pending.harness} session ${q.pending.session} on this host, so its record was dropped`,
				);
			}
			// Pinned under the origin's current name, so a repository renamed since the review still matches its PR, and a
			// fork's own PR under the name its ID goes by now, as its PRs were read.
			const pinned = (reviewed: NonNullable<Pending["reviewed"]>) => {
				const queued = reviewed.base && `https://github.com/${reviewed.base.repository}/pull/`;
				const pull =
					queued && reviewed.pull?.toLowerCase().startsWith(queued)
						? `https://github.com/${key(repository)}/pull/${reviewed.pull.slice(queued.length)}`
						: reviewed.pull;
				return { ...reviewed, pull, origin: here };
			};
			const pins: Pins = new Map(
				[...bySession(group)].flatMap(([name, pending]) =>
					pending.reviewed ? [[name, pinned(pending.reviewed)] as const] : [],
				),
			);
			// A standalone check can postdate the last PR update, even on the first flush.
			const prefixUrl = `https://github.com/${key(repository)}/pull/`;
			const knownPulls = new Set(pulls.map((p) => p.number));
			for (const pin of pins.values()) {
				const url = pin.pull?.toLowerCase();
				if (!url?.startsWith(prefixUrl)) continue;
				const number = Number(url.slice(prefixUrl.length));
				if (!Number.isSafeInteger(number) || number <= 0 || knownPulls.has(number)) continue;
				knownPulls.add(number);
				const found = await readPull(client, repository, number);
				if (found) pulls.push(found);
			}
			// Each queued session brings its sub-agents, routed as its
			// own checkout routes it, found from the nearest folder still there: a checkout must be a queued one's, or
			// name the same origin. With no checkout left, every repository known for its folder (see `owners`)
			// must be this group's.
			const routed = async (s: Session): Promise<boolean> => {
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
				return names !== null && names.every((r) => repositories.has(r));
			};
			for (let grew = true; grew;) {
				grew = false;
				for (const s of kept) {
					const parent = s.parent === null ? undefined : byId.get(`${s.harness}\0${s.parent}`);
					if (
						s.id !== null &&
						!emit.has(s) &&
						parent !== undefined &&
						emit.has(parent) &&
						(await routed(s))
					) {
						emit.add(s);
						grew = true;
					}
				}
			}
			if (emit.size === 0) continue;
			const incomplete = incompleteTrees(emit, byId);
			const records = sessionRecords({
				repository: key(repository),
				sessions: [...kept, ...untracked],
				evidence: exported,
				pulls,
				waits,
				emit,
				since,
				pins,
				routing: (s) => (s.host === null && s.id !== null ? readRouting(deps.env, s.harness, s.id) : null),
				rulesVersion: rulesOf(bySession(group), byId),
				started,
			});
			// Kixel Quest derives breakages from each merged fix's indexed body, so the upload carries none.
			const ingest = url.endsWith("/ingest");
			const upload: RecordUpload = { repositoryId, records: [...records.values()], breakages: [] };
			const consent = () => (ingest ? decisionsEnabled(deps.env) : transcriptsAllowed(url, token, deps.env));
			const shareable = new Map(
				[...records].filter(
					([s, record]) =>
						record.role !== "breaking" &&
						!pins.get(`${s.harness}\0${s.id}`)?.privateEvidence &&
						(s.id === null || !privateTranscript(deps.env, s.harness, s.id)),
				),
			);
			const decisions = await groupDecisions({
				consented: consent(),
				env: deps.env,
				now: deps.now(),
				repository,
				client,
				records: shareable,
				pulls,
				notes,
				started,
				known,
			});
			const due = await resendsDue(deps.env, id, pulls, group, current);
			const endpoint = `${url}/records`;
			const { response, oversized, refused } = ingest
				? await postIngest(deps.fetch, endpoint, token, upload, INGEST.records.limit)
				: {
						response: await post(deps.fetch, endpoint, token, upload),
						oversized: new Set<SessionRecord>(),
						refused: undefined,
					};
			if (oversized.size > 0)
				notes.push(
					`${endpoint} takes no session record over ${INGEST.records.limit} bytes; dropped ${oversized.size}`,
				);
			if (response !== null && (response.status === 401 || response.status === 403)) {
				refuseAll(response.status, url, key(repository), upload.records.length);
				break;
			}
			if (response !== null && !response.ok)
				throw new Error(`${endpoint} answered ${response.status}: ${(await response.text()).slice(0, 500)}`);
			if (refused)
				notes.push(
					`${endpoint} refused ${refused.records.size} session records (${refused.status}); dropped: ${refused.reason}`,
				);
			if (response === null) {
				for (const q of group) settle(q);
				clearBackoff(deps.env, id);
				continue;
			}
			// A later PR on any branch resends the tree, even if this pass refused its parent's record.
			const dropped = new Set([...records].flatMap(([s, record]) => (refused?.records.has(record) ? [s] : [])));
			const droppedIds = new Set([...dropped].map((s) => `${s.harness}\0${s.id}`));
			const stored = decisions.filter((d) => !droppedIds.has(`${d.actor.harness}\0${d.session}`));
			// After the records, since Kixel Quest stores a transcript only for a session whose record it holds.
			if (!ingest)
				notes.push(
					...(await sendTranscripts({
						env: deps.env,
						fetch: deps.fetch,
						url,
						token,
						repository: key(repository),
						state: dir,
						sessions: shareable.keys(),
						acknowledged: response,
					})),
				);
			// Consent may be withdrawn, here or at the origin, after the decisions were built, so each post rechecks it.
			let posted = 0;
			if (stored.length > 0) {
				const sentDecisions = await sendDecisions(
					deps,
					`${url}/decisions`,
					token,
					key(repository),
					stored,
					consent,
				);
				if (sentDecisions.refusedToken) refuse(deps.env, url, token);
				notes.push(...sentDecisions.notes);
				posted = sentDecisions.posted;
			}
			clearBackoff(deps.env, id);
			remember(deps.env, id, {
				group,
				emit,
				byId,
				from,
				waiting: unheaded([...emit], exported, pulls, pins, started),
				records,
				version,
			});
			for (const path of due.forget) rmSync(path, { force: true });
			for (const pending of due.resend) enqueue(deps.env, { ...pending, queued: randomUUID() });
			// Only once every resend these PRs call for is queued, so a pass that fails before then reads them again.
			writeCursor(deps.env, id, read);
			const exhausted = new Set<Session>();
			for (const q of group) {
				const stop = byId.get(`${q.pending.harness}\0${q.pending.session}`);
				const unread = stop && !dropped.has(stop) && incomplete.get(stop);
				if (unread) {
					// Give the harness another pass to finish writing. Keep this per stop so a new hook event
					// always gets a fresh read, and a corrupt line cannot force resends indefinitely.
					if (!q.retriedRead) {
						writeObject(q.path, {
							...q.pending,
							url: q.queuedFor,
							read: from,
							retriedRead: true,
						} satisfies PendingFile);
						requestFlush(deps.env);
						continue;
					}
					exhausted.add(unread);
				}
				settle(q);
			}
			for (const { harness, id } of exhausted)
				notes.push(`${harness} session ${id} was sent with unreadable transcript data after a retry`);
			sent.push({
				endpoint,
				repository: key(repository),
				records: upload.records.length - (refused?.records.size ?? 0),
				decisions: posted,
				refused: false,
			});
		} catch (error) {
			failed(id, origin, error);
		}
	}
}

/** Keep legacy /records payloads compatible with older Workers. */
const legacy = ({ turns: _turns, rulesVersion: _rulesVersion, routing, ...record }: SessionRecord) => {
	if (!routing) return { ...record, routing };
	const { planAdvice: _draw, ...legacyRouting } = routing;
	return { ...record, routing: legacyRouting };
};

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
function finish(deps: SendDependencies, dir: string, { sent, failures, notes }: Pass): Sent[] {
	if (failures.length) throw new Error([...notes, failureText(failures, deps.now())].join("; "));
	if (notes.length) writeFailure(deps.env, notes.join("; "));
	else rmSync(join(dir, "failure"), { force: true });
	return sent;
}

/**
 * `text` as epoch ms when it is an ISO 8601 date and time with an explicit `Z` or offset on a real calendar day, else
 * null: `Date.parse` alone takes a bare date as UTC midnight, a time without an offset as this host's, and rolls an
 * impossible day such as February 30 into the next month.
 */
export function parseInstant(text: string): number | null {
	const match =
		/^(\d{4})-(\d\d)-(\d\d)T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/.exec(text);
	if (!match) return null;
	const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
	const date = new Date(0);
	date.setUTCFullYear(year, month - 1, day);
	if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
	const at = Date.parse(text);
	return Number.isNaN(at) ? null : at;
}

/** An incident to report, as a deploy or alert hands it to `quest records incident`. */
export interface Incident {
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
	deps: Pick<SendDependencies, "env" | "github" | "fetch">,
): Promise<BreakageRecord> {
	const root = questRoot(resolve(incident.cwd));
	if (root === null) throw new Error(`${incident.cwd} is not in a checkout that uses Quest`);
	const target = ingestTarget(deps.env);
	const url = telemetryUrl(deps.env, target);
	const token = telemetryToken(url, deps.env, url, target);
	if (token === null) throw new Error(notSignedIn(url));
	const remote = readRemote(root, "origin");
	const origin = remote === null ? null : remoteRepository(remote).repository;
	if (origin === null) throw new Error("origin is not on GitHub");
	const client = new GitHub(deps.github());
	const prefix = spawnSync("git", ["-C", root, "rev-parse", "--show-prefix"], {
		encoding: "utf8",
		env: discoveryEnv(),
	}).stdout.trim();
	const pushed = remote && remoteRepository(remote, true).repository;
	const { repository, id: repositoryId } = await destination(client, origin, prefix, { pushed: pushed ?? undefined });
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

/** The records of ingest posts refused for good, with the first refusal's status and reason. */
interface IngestRefusal {
	records: Set<SessionRecord>;
	status: number;
	reason: string;
}

/**
 * POST `upload` to the ingest `endpoint` in posts under its size limit, so a backlog an outage built up still fits;
 * returns the first failure a retry may fix, else the last stored answer, or null when every post was refused for good,
 * with the records of each refused post. A resent post replaces its sessions' rows, so a retry is safe.
 */
export async function postIngest(
	fetch: typeof globalThis.fetch,
	endpoint: string,
	token: string,
	upload: RecordUpload,
	limit: number = INGEST.records.limit,
): Promise<{ response: Response | null; oversized: Set<SessionRecord>; refused?: IngestRefusal }> {
	const empty = Buffer.byteLength(JSON.stringify({ ...upload, records: [] }));
	const oversized = new Set<SessionRecord>();
	// A post refused for good drops its own records alone, so the rest still post; any other failure stops them all for
	// a retry of the whole group.
	let refused: IngestRefusal | undefined;
	let stored: Response | null = null;
	let cursor = 0;
	let sent = false;
	do {
		const records: SessionRecord[] = [];
		let size = empty;
		while (cursor < upload.records.length) {
			const record = upload.records[cursor]!;
			const bytes = Buffer.byteLength(JSON.stringify(record));
			if (empty + bytes > limit) {
				oversized.add(record);
				cursor++;
				continue;
			}
			const added = (records.length > 0 ? 1 : 0) + bytes;
			if (size + added > limit) break;
			size += added;
			records.push(record);
			cursor++;
		}
		if (sent && records.length === 0) break;
		sent = true;
		const response = await post(fetch, endpoint, token, { ...upload, records });
		if (response.status === 400 || response.status === 413) {
			const reason = (await response.text()).slice(0, 500);
			refused ??= { records: new Set(), status: response.status, reason };
			for (const record of records) refused.records.add(record);
			continue;
		}
		await stored?.body?.cancel();
		if (!response.ok) return { response, oversized, ...(refused && { refused }) };
		stored = response;
	} while (cursor < upload.records.length);
	return { response: stored, oversized, ...(refused && { refused }) };
}

/**
 * POST `upload` to `endpoint` with `token`, after checking it is one the store's own `parseUpload` takes. The legacy
 * Worker, whose endpoint is no ingest server's, predates repository IDs and refuses fields outside its format, so it
 * is sent the upload without one and its records in that format.
 */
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
	const worker = { records: upload.records.map(legacy), breakages: upload.breakages };
	return fetch(endpoint, {
		method: "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: JSON.stringify(endpoint.endsWith(INGEST.records.path) ? upload : worker),
		// The token is Kixel Quest's alone, and a redirect that turns the POST into a GET could answer a 200
		// that settles records the endpoint never received.
		redirect: "error",
	});
}

/** What `groupDecisions` reads a group's decisions with. */
interface GroupDecisions {
	/** Whether the person opted in to transcript uploads at this origin, which decisions are read from and sent under. */
	consented: boolean;
	env: NodeJS.ProcessEnv;
	now: number;
	repository: Repository;
	client: GitHub;
	records: Map<Session, SessionRecord>;
	pulls: Pull[];
	notes: string[];
	/** Where each session started. */
	started: StartedOf;
	/** The repositories each session's checkout belongs to, as `owners` gives them. */
	known: (session: Session) => string[] | null;
}

/**
 * The decisions the sessions of `records` made, asked and unasked, each with what it was first sent with, and its
 * PR's body as it stood then, read from GitHub. A session whose transcript quest cannot read for them is sent without
 * them and reported separately, so it never holds back its records. No question's words, option labels, or entry text
 * leave this host. Without the origin's transcript consent there are none, and no PR body history is read for them.
 */
async function groupDecisions(read: GroupDecisions): Promise<DecisionRecord[]> {
	const { env, repository, records, pulls, notes, started, known } = read;
	if (!read.consented) return [];
	const name = key(repository);
	const dir = join(stateDirectory(env), "decisions");
	pruneFirstSent(dir, read.now);
	const sessions: { session: Session; record: SessionRecord; answers: Answer[]; posts: Posted[] }[] = [];
	for (const [session, record] of records) {
		try {
			const answers = sessionAnswers(session, name) ?? [];
			const posts = sessionPosts(session, name) ?? [];
			if (answers.length + posts.length === 0) continue;
			sessions.push({ session, record, answers, posts });
		} catch (error) {
			notes.push(
				`${session.harness} session ${session.id} was sent without its decisions: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	if (sessions.length === 0) return [];
	const build = (history: Map<number, BodyVersion[]>) =>
		sessions.map((each) =>
			sessionDecisions({
				repository: name,
				...each,
				pulls,
				history,
				start: startOf(each.session, started),
				known: known(each.session),
			}),
		);
	// Only a decision not yet kept needs its PR's body history, so a resend of a kept session reads none.
	const numbers = build(new Map()).flatMap((decisions) =>
		unsent(decisions, dir).flatMap((d) => (d.number === null ? [] : [d.number])),
	);
	// Read before the group's records are posted, so a failure backs the whole group off as any failed GitHub read
	// does, with nothing sent yet to send again.
	const history = numbers.length
		? await bodyHistory(read.client, repository, numbers)
		: new Map<number, BodyVersion[]>();
	return build(history).flatMap((decisions) => firstSent(decisions, dir, true));
}

/** The most a decision post carries, under Kixel Quest's 1 MB limit on one. */
const DECISION_BYTES = 900_000;

/**
 * POST `decisions` to `endpoint` with `token`, in posts under Kixel Quest's size limit, after checking its own
 * `parseDecisions` takes them, and return what to say and how many it posted; `allowed` is asked before each post, and
 * the rest are not sent once it is false. A failure that may pass, 5xx or 429, throws, so the group's
 * records and decisions are sent again after its backoff. Any other refusal drops them and is said once per
 * repository, since decisions never hold back the records already stored or refuse the token those were taken with.
 */
async function sendDecisions(
	deps: Pick<SendDependencies, "env" | "fetch">,
	endpoint: string,
	token: string,
	repository: string,
	decisions: DecisionRecord[],
	allowed: () => boolean,
): Promise<{ notes: string[]; posted: number; refusedToken?: boolean }> {
	try {
		parseDecisions({ decisions });
	} catch (error) {
		throw new Error(`this quest built decisions its own parseDecisions refuses: ${(error as Error).message}`);
	}
	const posts: DecisionRecord[][] = [[]];
	let size = 0;
	for (const d of decisions) {
		const bytes = Buffer.byteLength(JSON.stringify(d)) + 1;
		if (size + bytes > DECISION_BYTES && posts.at(-1)!.length > 0) {
			posts.push([]);
			size = 0;
		}
		posts.at(-1)!.push(d);
		size += bytes;
	}
	const said = (key: string, notice: string) => {
		const text = once(deps.env, `${key}:${endpoint}:${repository}`, notice);
		return text === null ? [] : [text];
	};
	const notes: string[] = [];
	let posted = 0;
	for (const post of posts) {
		if (!allowed()) break;
		posted += post.length;
		const response = await deps.fetch(endpoint, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ decisions: post }),
			redirect: "error",
		});
		const text = await response.text();
		const shown = text.slice(0, 500);
		if (response.status >= 500 || response.status === 429)
			throw new Error(`${endpoint} answered ${response.status}: ${shown}`);
		// A refusal of one post is a refusal of them all, as of a token or a repository, so the rest are not sent.
		if (!response.ok) {
			notes.push(
				...said(
					"decisions-refused",
					`${endpoint} refused ${repository}'s decisions (${response.status}): ${shown}`,
				),
			);
			if (response.status === 401 && endpoint.endsWith("/ingest/decisions"))
				return { notes, posted: posted - post.length, refusedToken: true };
			break;
		}
		if (endpoint.endsWith("/ingest/decisions")) continue;
		let refused: unknown;
		try {
			refused = (JSON.parse(text) as { refused?: unknown }).refused;
		} catch {}
		if (!Array.isArray(refused) || !refused.every((each) => typeof each === "string")) {
			notes.push(
				...said("decisions-answer", `${endpoint} answered a decision post without its refused list: ${shown}`),
			);
			continue;
		}
		// Kixel Quest keeps only the decisions of people who can push to their repository, so a contributor's are left
		// out every time.
		if (refused.length > 0)
			notes.push(
				...said(
					"decisions-left-out",
					`${endpoint} left out ${refused.length} decisions of ${repository}: ${refused[0]}`,
				),
			);
	}
	return { notes, posted };
}

/** The longest a failing group waits between tries. */
const MAX_BACKOFF = 6 * 3_600_000;

/** A failing group's consecutive failures and the instant it may next be tried. */
interface Backoff {
	failures: number;
	next: number;
}

const cursorPath = (env: NodeJS.ProcessEnv, id: string) => join(stateDirectory(env), "read", digest(id));

/** When group `id`'s last successful upload read its PRs, epoch ms, or null. */
function readCursor(env: NodeJS.ProcessEnv, id: string): number | null {
	const path = cursorPath(env, id);
	if (!existsSync(path)) return null;
	const at = Number(readFileSync(path, "utf8"));
	if (!Number.isFinite(at) || at <= 0) throw new Error(`${path} holds no read cursor`);
	return at;
}

/** Record group `id`'s read cursor as a bare number, written whole and renamed. */
function writeCursor(env: NodeJS.ProcessEnv, id: string, at: number): void {
	const path = cursorPath(env, id);
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	writeFileSync(`${path}.new`, String(at));
	renameSync(`${path}.new`, path);
}

const backoffPath = (env: NodeJS.ProcessEnv, id: string) => join(stateDirectory(env), "backoff", digest(id));

/** A group's backoff, or null without one. */
function readBackoff(env: NodeJS.ProcessEnv, id: string): Backoff | null {
	const path = backoffPath(env, id);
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
function backOff(deps: SendDependencies, id: string): number {
	const failures = (readBackoff(deps.env, id)?.failures ?? 0) + 1;
	const next = deps.now() + Math.min(deps.interval * 2 ** Math.min(failures - 1, 30), MAX_BACKOFF);
	writeObject(backoffPath(deps.env, id), { failures, next } satisfies Backoff);
	return next;
}

function clearBackoff(env: NodeJS.ProcessEnv, id: string): void {
	rmSync(backoffPath(env, id), { force: true });
}

/**
 * A sent session whose tree's records may yet change: the latest branch of it or a sub-agent sent with it headed no
 * PR, so it is queued again once one does, so that PR's cost and time count it; or a record in its tree was priced
 * incompletely, so it is queued again once a different token-max, whose rates may price it, is installed.
 */
interface Remembered {
	/** Its stop as last queued, with where that upload read PRs from, queued again under a new ID to resend it. */
	pending: Pending;
	/** Its transcript's files: once none is left, token-max lists it no more, so it is forgotten. */
	files: string[];
	/** Each latest branch in its tree that headed no PR when it was last sent. */
	waiting: Reached[];
	/** The token-max version that last priced a record in its tree incompletely, null if unknown. Absent once exact. */
	incomplete?: string | null;
}

/** Group `id`'s remembered sessions, a file each, so a pass reads only its own group's. */
const rememberedDir = (env: NodeJS.ProcessEnv, id: string) => join(stateDirectory(env), "remembered", digest(id));
const rememberedPath = (env: NodeJS.ProcessEnv, id: string, pending: Pending) =>
	join(rememberedDir(env, id), `${digest(`${pending.harness}\0${pending.session}`)}.json`);

/** Whether `pending` is a review stop that recorded the PR it reviewed on. */
const recorded = (pending: Pending | undefined) => (pending?.reviewed?.pull ?? null) !== null;

/** Whether `a` carries a later untracked snapshot of the same session than `b`, regardless of queue file order. */
const fresherUntracked = (a: Pending | undefined, b: Pending): boolean => {
	if (!a?.untracked || !b.untracked) return false;
	return (
		a.untracked.end > b.untracked.end ||
		(a.untracked.end === b.untracked.end &&
			a.untracked.input + a.untracked.output > b.untracked.input + b.untracked.output)
	);
};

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
 * round before that PR opened, a later untracked snapshot outlasts an earlier one, and one carrying untracked tokens
 * outlasts one carrying none, whichever is read last.
 */
function bySession(group: { pending: Pending }[]): Map<string, Pending> {
	const sessions = new Map<string, Pending>();
	for (const { pending } of group) {
		const name = `${pending.harness}\0${pending.session}`;
		const kept = sessions.get(name);
		// An agent's stop carrying the tokens it reported outlasts its harness's own stop of the same session, which
		// carries none, so the fallback survives where token-max lists no transcript.
		const untrackedOnly = kept?.untracked !== undefined && pending.untracked === undefined;
		sessions.set(
			name,
			(recorded(kept) && !recorded(pending)) || fresherUntracked(kept, pending) || untrackedOnly
				? kept!
				: pending,
		);
	}
	return sessions;
}

/**
 * Decide afresh, for each session of `group` the upload sent, whether to remember it: when the latest branch of any
 * session in the tree it was sent with, it and its sub-agents, headed no PR, or any of their records was priced
 * incompletely. The whole tree counts, since `buildRecords` passes PRs between parent and sub-agent, so a PR opening
 * on a sub-agent's branch changes its parent's record too, and a sub-agent queues no stop of its own to resend.
 */
function remember(
	env: NodeJS.ProcessEnv,
	id: string,
	sent: {
		group: { pending: Pending }[];
		emit: Set<Session>;
		byId: Map<string, Session>;
		/** Where the upload's PR read began. */
		from: number;
		waiting: Map<Session, Reached[]>;
		records: Map<Session, SessionRecord>;
		/** The token-max version that priced `records`. */
		version: string | null;
	},
): void {
	const children = new Map<string, Session[]>();
	for (const s of sent.emit) {
		if (s.parent === null) continue;
		const parent = `${s.harness}\0${s.parent}`;
		children.set(parent, [...(children.get(parent) ?? []), s]);
	}
	const roots = bySession(sent.group);
	for (const [name, pending] of roots) {
		const root = sent.byId.get(name);
		if (root === undefined || !sent.emit.has(root)) continue;
		const tree = new Set([root]);
		for (const s of tree) for (const child of children.get(`${s.harness}\0${s.id}`) ?? []) tree.add(child);
		const waiting = [
			...new Map(
				[...tree].flatMap((s) => {
					return (sent.waiting.get(s) ?? []).map((reached) => [JSON.stringify(reached), reached] as const);
				}),
			).values(),
		];
		const incomplete = [...tree].some((s) => {
			const record = sent.records.get(s);
			return record !== undefined && !priced(record);
		});
		const path = rememberedPath(env, id, pending);
		if (waiting.length === 0 && !incomplete) {
			rmSync(path, { force: true });
			continue;
		}
		writeObject(path, {
			pending: { ...pending, read: sent.from },
			files: root.files,
			waiting,
			...(incomplete && { incomplete: sent.version }),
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

/**
 * What group `id`'s remembered sessions call for once `pulls` are read: each whose PR now heads one of its waiting
 * branches, to queue again so the group's next pass rebuilds its tree, and each whose transcript is gone, to forget.
 * The group's sessions in `sent` were just rebuilt, so they are left as `remember` decides. Read before the upload, so
 * a failed lookup fails before the store has the records, not after.
 */
async function resendsDue(
	env: NodeJS.ProcessEnv,
	id: string,
	pulls: Pull[],
	sent: { pending: Pending }[],
	current: (name: string) => Promise<string>,
): Promise<{ forget: string[]; resend: Pending[] }> {
	const due = { forget: [] as string[], resend: [] as Pending[] };
	const dir = rememberedDir(env, id);
	if (!existsSync(dir)) return due;
	const fresh = new Set(sent.map((q) => rememberedPath(env, id, q.pending)));
	const heads = heading(pulls);
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		if (!name.endsWith(".json") || fresh.has(path)) continue;
		const kept = readRemembered(path);
		// A session with no transcript, as an agy advisor's, carries its own tokens, so it waits for its PR.
		if (kept.pending.untracked === undefined && !kept.files.some(transcriptStays)) due.forget.push(path);
		else {
			// A branch remembered before its repository moved names the old one, which GitHub's PRs no longer do.
			const waiting = await Promise.all(
				kept.waiting.map(async (reached) => ({
					...reached,
					repositories: [...new Set(await Promise.all(reached.repositories.map(current)))],
				})),
			);
			if (waiting.some(heads)) due.resend.push(kept.pending);
		}
	}
	return due;
}

/**
 * Queue again, once, each remembered session a token-max other than the one installed priced incompletely, so a
 * release with a model's rates prices it, for this pass to send, marked priced by the installed version so a later
 * pass under it leaves the session be. One whose transcript is gone, so token-max cannot price it again, is forgotten
 * instead. Asks token-max nothing when none is remembered so.
 */
function requeueRepriced(deps: SendDependencies, out: Pass): void {
	const dir = join(stateDirectory(deps.env), "remembered");
	if (!existsSync(dir)) return;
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
				requeue(path);
			} catch (error) {
				out.failures.push(`${path}: ${String(error)}`);
			}
		}
	}

	function requeue(path: string) {
		const kept = readRemembered(path);
		if (kept.incomplete === undefined) return;
		if (kept.pending.untracked === undefined && !kept.files.some(transcriptStays)) {
			rmSync(path, { force: true });
			return;
		}
		// Rebuilding beyond routing and wait retention can erase attribution. Older records need the raw backfill.
		if (kept.pending.start <= cutoff) {
			if (kept.waiting.length === 0) rmSync(path, { force: true });
			else {
				delete kept.incomplete;
				writeObject(path, kept);
			}
			return;
		}
		const version = deps.tokenMaxVersion();
		if (version === null || kept.incomplete === version) return;
		const queued = randomUUID();
		writeObject(join(stateDirectory(deps.env), "pending", `${queued}.json`), {
			...kept.pending,
			queued,
		} satisfies Pending);
		writeObject(path, { ...kept, incomplete: version } satisfies Remembered);
	}
}

function readRemembered(path: string): Remembered {
	const value = readObject(path) as Partial<Remembered>;
	if (
		typeof value.pending === "object" &&
		value.pending !== null &&
		Array.isArray(value.files) &&
		value.files.every((file) => typeof file === "string") &&
		Array.isArray(value.waiting) &&
		value.waiting.every(
			(each) =>
				typeof each?.name === "string" &&
				typeof each.first === "number" &&
				Array.isArray(each.repositories) &&
				each.repositories.every((r) => typeof r === "string"),
		) &&
		(value.incomplete === undefined || value.incomplete === null || typeof value.incomplete === "string")
	)
		return value as Remembered;
	throw new Error(`${path} holds no remembered session`);
}

/** Whether a checkout still holds `dir` or the nearest of its parents that exists, as `questRoot` finds it. */
function insideCheckout(dir: string): boolean {
	for (let at = dir; ; at = dirname(at)) {
		if (existsSync(join(at, ".git"))) return true;
		if (dirname(at) === at) return false;
	}
}

/** Drop a stop a flush read; a later stop of the same session has a file of its own and stays queued. */
function settle(q: { path: string }): void {
	rmSync(q.path, { force: true });
}

/** Lower this process's priority, since a flush works in the background. */
export function background(): void {
	try {
		setPriority(19);
	} catch {
		// A host that refuses only leaves it at normal priority.
	}
}
