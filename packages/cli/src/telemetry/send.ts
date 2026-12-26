// Sending each session's record to Kixel Quest, for each repository it serves. The lifecycle hooks only queue it;
// `quest records flush` (see flush.ts) rebuilds each queued session's record, with its sub-agents', and posts them,
// keeping what failed for the next flush, and queues a sent session again once a PR opens on a branch its record could
// not name a PR for. A record replaces its earlier copy, so a resend never doubles.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, setPriority } from "node:os";
import { dirname, join, resolve } from "node:path";

import type { BreakageRecord, Finder } from "@kixel-ai/quest-core/breakage";
import type { Repository } from "@kixel-ai/quest-core/forge";
import {
	type EndedSession,
	parseHeartbeat,
	parseRecord,
	parseUpload,
	type RecordUpload,
	type Routing,
	type SessionRecord,
} from "@kixel-ai/quest-core/record";
import { CLOCK_SKEW, GitHub, type GitHubDependencies } from "@kixel-ai/quest-github/client";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import { destination, isolatedFrom } from "../pr/claims";
import { readRemote, remoteRepository } from "../pr/github";
import type { LoggedWait } from "../pr/waits";
import { questRoot } from "../quest/rules";
import { ROUTING_AGE, readRole, readRouting, readStarted, saveRouting, transcriptStays } from "../review/routing";
import { discoveryEnv } from "../sys/git";
import type { EnvSession } from "../sys/session";
import { quarantine, saveText } from "../sys/state-io";
import { digest, isObject, readObject, type Target, writeObject } from "../sys/user-config";
import { version } from "../sys/version";
import { culpritOf } from "./breakage";
import { priced } from "./records";
import { eachLine } from "./session-logs";
import {
	currentNamer,
	currentNames,
	currentStarts,
	fold,
	folderDestinations,
	heading,
	key,
	owners,
	ownRepositories,
	type Pins,
	type Pull,
	type Reached,
	type Reviewed,
	readPull,
	type Session,
	sessionRecords,
	unheaded,
	updatedPulls,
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

/** One queued session. */
export interface Pending {
	harness: string;
	session: string;
	/** Its transcript's first instant, epoch ms, so token-max reads all of it. */
	start: number;
	/** A fresh ID per stop, naming its own queue file, so a flush removes only the stops it sent. */
	queued: string;
	/** The ingest destination the hook queued this record for. */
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
export function transcriptStart(harness: string, path: string): number | null {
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
type Stopped = { harness: string; session: string; cwd: string } & (
	| { transcript: string }
	| ({ start: number; routing?: Routing } & Reviewed)
);

/** What `queue` did, for the hook to say. */
interface Queued {
	/** Each notice the person has not seen yet. */
	notices: string[];
	/** Whether the session was queued. */
	queued: boolean;
}

/**
 * Queue the session's record for Kixel Quest, in a checkout that uses Quest, for the next `quest records flush`. A
 * host without an ingest token queues nothing. A flush's last failure, if the person has not seen it,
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
	if (!target) return { notices, queued: false };
	const url = `${target.url}/ingest`;
	// Said here, once per refused token, since a flush's failure notice may be replaced before a stop reads it;
	// marked said, not repeated, when that notice was just said.
	const marker = refusal(env, url, target.token);
	if (existsSync(marker)) {
		const notice = `quest: ${url} refused this host's token, so it sends no session records until ${telemetryRecovery}.`;
		if (failure?.includes(`${url} refused this host's token`)) once(env, `refused:${marker}`, notice);
		else said(`refused:${marker}`, notice);
		return { notices, queued: false };
	}
	let start: number;
	let reviewed: Reviewed | undefined;
	if ("start" in stopped) {
		start = stopped.start;
		reviewed = {
			pull: stopped.pull,
			branch: stopped.branch,
			...(stopped.role && { role: stopped.role }),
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
	});
	return { notices, queued: true };
}

/**
 * Write `pending` to the queue. Each hook writes a new file of its own, so a flush removes only the stops it read.
 * Written whole, then renamed, so a flush never reads half a file.
 */
export function enqueue(env: NodeJS.ProcessEnv, pending: Pending): void {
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

/**
 * Keep `item`, which `endpoint` will never take, with the `reason` under `quarantine/`, in place of an earlier copy named
 * `name`. Nothing sends it again. Returns its file.
 */
export function setAside(
	env: NodeJS.ProcessEnv,
	name: string,
	refused: { endpoint: string; reason: string; at: string; item: object },
): string {
	const path = join(stateDirectory(env), "quarantine", `${name}.json`);
	writeObject(path, refused);
	return path;
}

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
	sessions(since: Date, only?: { roots: readonly string[] }): Session[] | null;
	/** What `sessions` prices with, its token-max version and price catalog, or null when token-max is not installed. */
	pricingKey(): string | null;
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
		const other = start?.repositories.filter((name) => name !== origin && name !== pushed && name !== repository) ?? [];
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
	const beat = readBeat(deps.env, url);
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
		const named = new Set(body.ended.map(endedKey));
		const now = readBeat(deps.env, url);
		writeBeat(deps.env, { url, last: deps.now(), ended: now.ended.filter((e) => !named.has(endedKey(e))) });
		if (!response.ok)
			throw new Error(
				`${endpoint} refused the heartbeat (${response.status}); dropped: ${(await response.text()).slice(0, 500)}`,
			);
		return [{ endpoint, ended: body.ended.length }];
	} catch (error) {
		const failure = `heartbeats were not sent: ${error instanceof Error ? error.message : String(error)}`;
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

type QueuedStop = { path: string; pending: Pending; retriedRead: boolean };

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
		const { retriedRead = false, ...pending } = value;
		const stop = { path: file, pending, retriedRead };
		const stops = byUrl.get(pending.url);
		if (stops) stops.push(stop);
		else byUrl.set(pending.url, [stop]);
	}
	return { byUrl, corrupt };
}

interface Pass {
	sent: Sent[];
	failures: (string | { message: string; deadline: number })[];
	notes: string[];
}

async function sendOnce(deps: SendDependencies, dir: string, log: (line: string) => void): Promise<Sent[]> {
	const out: Pass = { sent: [], failures: [], notes: [] };
	let due = false;
	// A failed pricing probe must not prevent an otherwise working sessions export.
	let installed: string | null | undefined;
	const pricingKey = () => {
		if (installed === undefined) {
			try {
				installed = deps.pricingKey();
			} catch (error) {
				out.failures.push(String(error));
				installed = null;
			}
		}
		return installed;
	};
	requeueRepriced({ ...deps, pricingKey }, out);
	const { byUrl: queued, corrupt } = queuedByUrl(dir);
	out.notes.push(...corrupt);
	// One read of the ingest settings routes and authorizes the whole pass, so an `ingest.json` edit mid-pass cannot
	// pair one version's destination with another's token; the next pass follows the edit.
	const target = ingestTarget(deps.env);
	for (const [url, records] of queued) {
		try {
			if (!target || url !== `${target.url}/ingest`) {
				out.notes.push(
					`session records queued for ${url} wait, since this flush posts to ${target ? `${target.url}/ingest` : "no ingest server"}; give every flush the same QUEST_INGEST_URL and QUEST_INGEST_TOKEN as the hooks, or set neither and use ingest.json`,
				);
				continue;
			}
			const ready = await prepare(deps, target, records, out);
			if (ready) {
				due = true;
				await sendTo({ ...deps, pricingKey }, ready, out);
			}
		} catch (error) {
			out.failures.push(`${url}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	// A pass with nothing to say leaves the last failure for the stop hook, which a quiet group's backoff still owes.
	return due || out.failures.length || out.notes.length ? finish(deps, dir, out, log) : out.sent;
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
	/** The repositories Kixel Quest serves. */
	served: ReturnType<typeof coverage>;
	failed(id: string, origin: string, error: unknown): void;
	refuseAll(repository: string, records: number): void;
}

/** Resolve one URL's upload groups and name their stops for the next heartbeat. */
async function prepare(
	deps: SendDependencies,
	target: Target,
	queued: QueuedStop[],
	out: Pass,
): Promise<Prepared | null> {
	const { sent, failures, notes } = out;
	const url = `${target.url}/ingest`;
	const { token } = target;
	if (existsSync(refusal(deps.env, url, token))) {
		// Kept for the token that replaces the refused one, as long as the routing their records need is.
		for (const q of queued) if (deps.now() - statSync(q.path).mtimeMs > ROUTING_AGE) settle(q);
		return null;
	}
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
		const message = `${origin} to ${url}: ${error instanceof Error ? error.message : String(error)}`;
		failures.push({ message, deadline: backOff(deps, id) });
	};
	// Records name the repository PRs open on, which a fork's is not. Kixel Quest refuses a whole upload naming one it
	// does not index, so a group it does not serve is dropped without running token-max.
	const repositories = coverage(target, deps.fetch);
	const refuseAll = (repository: string, records: number) => {
		if (telemetryToken(url, deps.env) !== token) return;
		refuse(deps.env, url, token);
		// Kept, and tried as soon as the token changes.
		for (const id of new Set(queued.map((q) => groupId(q.pending)))) clearBackoff(deps.env, id);
		notes.push(
			`${url} refused this host's token (401), so it is sent no more session records until ${telemetryRecovery}`,
		);
		sent.push({ endpoint: `${url}/records`, repository, records, refused: true });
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
						served: served && (await repositories()).has(key(served)) ? served : undefined,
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
			if (error instanceof Refused && error.status === 401) {
				refuseAll(origin, 0);
				return null;
			}
			failed(id, origin, error);
		}
	}
	if (resolved.size === 0) return null;
	const since = Math.min(...[...resolved.values()].flatMap(({ group }) => group.map(({ pending }) => pending.start)));
	return { url, token, client, groups: resolved, since, served: repositories, failed, refuseAll };
}

async function sendTo(deps: SendDependencies, ready: Prepared, out: Pass): Promise<void> {
	const { url, token, client, groups, since, served, failed, refuseAll } = ready;
	const { sent, notes } = out;
	const waits = deps.waits(since);
	let sessions: Session[] | null;
	let pricing: string | null;
	try {
		// Read first, so a token-max or Quest upgraded during the run only retries its incomplete sessions once more.
		pricing = deps.pricingKey();
		const roots = [
			...new Set([...groups.values()].flatMap(({ group }) => group.map(({ pending }) => pending.session))),
		];
		sessions = deps.sessions(new Date(since), { roots });
		const selected = new Set((sessions ?? []).flatMap((s) => (s.id === null ? [] : [`${s.harness}\0${s.id}`])));
		// Attribution can depend on an ancestor, another session in the same folder, or
		// a later-starting session named by the same wait in another harness.
		const included = ({ harness, session }: EnvSession) => selected.has(`${harness}\0${session}`);
		if (
			sessions?.some(
				(s) =>
					(s.parent !== null && !selected.has(`${s.harness}\0${s.parent}`)) ||
					(s.cwd !== null && ownRepositories(s, (h, id) => readStarted(deps.env, h, id)) === null),
			) ||
			waits.some((w) => w.sessions.some(included) && !w.sessions.every(included))
		)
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
	const current = currentNamer(client, groups.values(), served);
	for (const [id, { repository, id: repositoryId, group: queued }] of groups) {
		if (existsSync(refusal(deps.env, url, token))) break;
		if (!queued.length) {
			clearBackoff(deps.env, id);
			continue;
		}
		const { origin, pushed, prefix, reviewed } = queued[0]!.pending;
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
			for (const q of group) {
				const session = byId.get(`${q.pending.harness}\0${q.pending.session}`);
				if (session) emit.add(session);
				else missing.push(q);
			}
			// A session token-max does not list may have stopped before its harness wrote its transcript, so it gets one
			// more pass. One still missing then, as when its transcript was deleted, can never be built: it is
			// dropped and said, so it does not hold back the rest of its group forever. One remembered to name a PR
			// later is dropped silently, since its first upload sent everything but that PR.
			const unlisted = new Set<QueuedStop>();
			for (const q of missing) {
				if (!q.retriedRead) {
					retryRead(deps.env, q);
					unlisted.add(q);
					continue;
				}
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
				clearBackoff(deps.env, id);
				continue;
			}
			const incomplete = incompleteTrees(emit, byId);
			const records = sessionRecords({
				repository: key(repository),
				sessions: kept,
				evidence: exported,
				pulls,
				waits,
				emit,
				since,
				pins,
				routing: (s) => (s.host === null && s.id !== null ? readRouting(deps.env, s.harness, s.id) : null),
				role: (s) => (s.host === null && s.id !== null ? readRole(deps.env, s.harness, s.id) : null),
				rulesVersion: rulesOf(bySession(group), byId),
				started,
			});
			// Kixel Quest derives breakages from each merged fix's indexed body, so the upload carries none.
			const upload: RecordUpload = { repositoryId, records: [...records.values()], breakages: [] };
			const due = await resendsDue(deps.env, id, pulls, group, current);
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
						});
				const moved = live !== null && (live.id !== repositoryId || key(live.repository) !== key(repository));
				for (const q of group) {
					const own = groupId(q.pending);
					clearBackoff(deps.env, own);
					rmSync(servedPath(deps.env, own), { force: true });
					if (moved) continue;
					settle(q);
					forget(deps.env, own, q.pending);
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
			// A later PR on any branch resends the tree, even if this pass refused its parent's record.
			const dropped = new Set([...records].flatMap(([s, record]) => (refused.has(record) ? [s] : [])));
			clearBackoff(deps.env, id);
			remember(deps.env, id, {
				group,
				emit,
				byId,
				from,
				waiting: unheaded([...emit], exported, pulls, pins, started),
				records,
				pricing,
			});
			for (const path of due.forget) rmSync(path, { force: true });
			for (const pending of due.resend) enqueue(deps.env, { ...pending, queued: randomUUID() });
			// Only once every resend these PRs call for is queued, so a pass that fails before then reads them again, as
			// does one that stored nothing.
			if (response !== null) writeCursor(deps.env, id, read);
			const exhausted = new Set<Session>();
			for (const q of group) {
				if (unlisted.has(q)) continue;
				const stop = byId.get(`${q.pending.harness}\0${q.pending.session}`);
				const unread = stop && !dropped.has(stop) && incomplete.get(stop);
				if (unread) {
					// Give the harness another pass to finish writing. Keep this per stop so a new hook event
					// always gets a fresh read, and a corrupt line cannot force resends indefinitely.
					if (!q.retriedRead) {
						retryRead(deps.env, q, { read: from });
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
			failed(id, origin, error);
		}
	}
}

/** Keep `q` queued for one more pass, which drops what it still cannot read. */
function retryRead(env: NodeJS.ProcessEnv, q: QueuedStop, resent: Pick<Pending, "read"> = {}): void {
	writeObject(q.path, { ...q.pending, ...resent, retriedRead: true } satisfies PendingFile);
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
	deps: Pick<SendDependencies, "env" | "github" | "fetch">,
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
	saveText(path, String(at));
}

const backoffPath = (env: NodeJS.ProcessEnv, id: string) => join(stateDirectory(env), "backoff", digest(id));

/** A group's backoff, or null without one. */
export const readBackoff = (env: NodeJS.ProcessEnv, id: string): Backoff | null => backoffAt(backoffPath(env, id));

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
export function backOff(deps: Pick<SendDependencies, "env" | "now" | "interval">, id: string): number {
	const failures = (readBackoff(deps.env, id)?.failures ?? 0) + 1;
	const next = deps.now() + Math.min(deps.interval * 2 ** Math.min(failures - 1, 30), MAX_BACKOFF);
	writeObject(backoffPath(deps.env, id), { failures, next } satisfies Backoff);
	return next;
}

export function clearBackoff(env: NodeJS.ProcessEnv, id: string): void {
	rmSync(backoffPath(env, id), { force: true });
}

/**
 * A sent session whose tree's records may yet change: the latest branch of it or a sub-agent sent with it headed no
 * PR, so it is queued again once one does, so that PR's cost and time count it; or a record in its tree was priced
 * incompletely, so it is queued again once a different token-max or price catalog, which may price it, is installed.
 */
interface Remembered {
	/** Its stop as last queued, with where that upload read PRs from, queued again under a new ID to resend it. */
	pending: Pending;
	/** Its transcript's files: once none is left, token-max lists it no more, so it is forgotten. */
	files: string[];
	/** Each latest branch in its tree that headed no PR when it was last sent. */
	waiting: Reached[];
	/** The {@link SendDependencies.pricingKey} that last priced a record in its tree incompletely, null if unknown. Absent once exact. */
	incomplete?: string | null;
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
			...(incomplete && { incomplete: sent.pricing }),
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
		if (!kept.files.some(transcriptStays)) due.forget.push(path);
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
 * Queue again, once, each remembered session priced incompletely by a token-max or catalog other than the one installed,
 * so a release with a model's rates prices it, for this pass to send, marked priced by the installed ones so a later
 * pass under them leaves the session be. One whose transcript is gone, so token-max cannot price it again, is forgotten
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
		if (!kept.files.some(transcriptStays)) {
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
		const pricing = deps.pricingKey();
		if (pricing === null || kept.incomplete === pricing) return;
		const queued = randomUUID();
		writeObject(join(stateDirectory(deps.env), "pending", `${queued}.json`), {
			...kept.pending,
			queued,
		} satisfies Pending);
		writeObject(path, { ...kept, incomplete: pricing } satisfies Remembered);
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
				each.repositories.every((r) => typeof r === "string") &&
				(each.pull === undefined || typeof each.pull === "string"),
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
