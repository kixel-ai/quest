import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Repository } from "@kixel-ai/quest-core/forge";
import { type EndedSession, parseHeartbeat } from "@kixel-ai/quest-core/record";
import type { GitHub } from "@kixel-ai/quest-github/client";
import { isolatedFrom } from "../pr/claims";
import { readStarted } from "../review/routing";
import { quarantine } from "../sys/state-io";
import { digest, isObject, writeObject } from "../sys/user-config";
import type { PreparedStop } from "./destinations";
import { refusal, refuse, stateDirectory, writeFailure } from "./queue";
import { bySession, drop, type QueuedStop } from "./repricing";
import type { SendDependencies } from "./send";
import { FLUSH_TIMEOUT, ingestTarget, telemetryRecovery, telemetryToken } from "./tokens";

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
export const servedPath = (env: NodeJS.ProcessEnv, id: string) => join(stateDirectory(env), "served", digest(id));

export function writeServed(env: NodeJS.ProcessEnv, id: string, repository: string): void {
	mkdirSync(join(stateDirectory(env), "served"), { recursive: true, mode: 0o700 });
	writeFileSync(servedPath(env, id), repository);
}

export function readServed(env: NodeJS.ProcessEnv, id: string): string | null {
	try {
		return readFileSync(servedPath(env, id), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

/** Check the original checkout before naming a stop. Its folder may now resolve to an enclosing checkout. */
export async function noteGroup(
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

export function noteStops(env: NodeJS.ProcessEnv, url: string, repository: string, safe: QueuedStop[]): void {
	noteEnded(
		env,
		url,
		[...bySession(safe.filter(({ pending }) => !pending.resent)).values()].map(({ pending }) => ({
			repository,
			harness: pending.harness,
			session: pending.session,
		})),
	);
}

export async function separate(client: GitHub, destinationId: number, names: string[]): Promise<boolean> {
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

/** A lowercase `owner/repo` as a {@link Repository}. */
export function ownerRepo(name: string): Repository {
	const [owner, repo] = name.split("/") as [string, string];
	return { owner, repo };
}
