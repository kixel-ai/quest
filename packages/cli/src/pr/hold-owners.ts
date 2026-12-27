// Which agent session holds each PR, kept on this host with the session's process and posted to Kixel Quest, so another
// host can tell a dead hold from one that may be live. Every step is best effort: a failure leaves the owner unknown,
// and never blocks the hold.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { basename, join } from "node:path";
import type { HeldPull, HoldEnd, HoldEnds } from "@kixel-ai/quest-core/hold";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import { type HoldOwner, parseHolds } from "@kixel-ai/quest-protocol/ingest/holds";
import { type HoldState, PR_STATE_REFS } from "@kixel-ai/quest-protocol/pr-state";
import { type Calling, callingSession } from "../sys/session";
import { startTime } from "../sys/supervise";
import { digest, type Target, writeObject } from "../sys/user-config";
import { type PrStateDependencies, prState } from "../telemetry/pr-state";
import { refusal, setAside, stateDirectory, writeFailure } from "../telemetry/queue";
import { coverage, ingestTarget } from "../telemetry/tokens";

/** Whether a process with this ID exists on the host. A reused ID reads as alive. */
function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM: it exists, but belongs to another user.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * When a process started, so that a reused process ID never passes for the one recorded: on Linux
 * the boot's ID and the start time in clock ticks since boot, on macOS the start date `ps` reports
 * in UTC, whatever the caller's time zone and locale. Undefined once the process is gone, and on
 * Windows, which offers neither cheaply.
 */
export function processStart(pid: number): string | undefined {
	if (process.platform === "linux") {
		try {
			return `${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()} ${startTime(pid)}`;
		} catch (error) {
			if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
			throw error;
		}
	}
	if (process.platform !== "darwin") return undefined;
	const ps = spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
		encoding: "utf8",
		env: { TZ: "UTC", LC_ALL: "C" },
	});
	return (ps.status === 0 && ps.stdout.trim()) || undefined;
}

/** A session's own process, identified so that neither a reused process ID nor a reboot passes for it. */
export interface SessionProcess {
	/** Another host's process is unknown here, as on a shared home directory. */
	host: string;
	pid: number;
	start: string;
	/** On Linux, the PID namespace its ID counts in, since a sandbox or container cannot see the host's processes. */
	namespace: string | null;
}

/** A hold this host's session took: what to post, and the process that says when the session is gone. */
export interface Kept {
	/** The ingest origin it goes to. */
	url: string;
	repository: string;
	repositoryId: number;
	owner: HoldOwner;
	/** Null when no process ends with the session, so the hold stays unknown. */
	process: SessionProcess | null;
	posted: boolean;
}

/** The hold a session took or continued. */
export interface TakenHold {
	/** `owner/repo`. */
	repository: string;
	repositoryId: number;
	number: number;
	/** The label's timeline event ID, or the claim commit's SHA for a starter hold. */
	key: string;
}

interface OwnerDependencies {
	env: NodeJS.ProcessEnv;
	fetch: typeof fetch;
	now(): number;
}

/** Longest each request may hold up the command that took the hold. */
const TIMEOUT = 5000;

/** How long an ended session's holds are kept in case it resumes: as long as Claude Code keeps transcripts by default. */
const RESUMABLE = 30 * 86_400_000;

const directory = (env: NodeJS.ProcessEnv) => join(stateDirectory(env), "holds");

const namespace = () => (process.platform === "linux" ? readlinkSync("/proc/self/ns/pid") : null);

export function sessionProcess(pid: number): SessionProcess | null {
	const start = processStart(pid);
	return start === undefined ? null : { host: hostname(), pid, start, namespace: namespace() };
}

/** Whether `session`'s process is proven gone. Anything this process cannot see for itself is not. */
export function gone(session: SessionProcess): boolean {
	if (session.host !== hostname()) return false;
	if (process.platform === "linux") {
		const boot = (start: string | undefined) => start?.split(" ")[0];
		// No process outlives its boot, whatever now has its ID or namespace.
		if (boot(processStart(process.pid)) !== boot(session.start)) return true;
		if (namespace() !== session.namespace) return false;
	}
	if (!alive(session.pid)) return true;
	const start = processStart(session.pid);
	// Undefined when it just exited or cannot be read, which the next pass settles.
	return start !== undefined && start !== session.start;
}

interface File {
	path: string;
	text: string;
	kept: Kept;
}

function files(env: NodeJS.ProcessEnv): File[] {
	const dir = directory(env);
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((name) => name.endsWith(".json"))
		.flatMap((name) => {
			const file = read(join(dir, name));
			return file === null ? [] : [file];
		});
}

function read(path: string): File | null {
	try {
		const text = readFileSync(path, "utf8");
		return { path, text, kept: JSON.parse(text) as Kept };
	} catch (error) {
		// Released or settled by another process since it was listed.
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

/**
 * Record the calling session as the owner of `hold`, and post it. `handOff` records it without its process, so the hold
 * stays unknown until the worker it goes to records itself. What cannot be posted now waits for `quest records flush`.
 */
export async function recordHold(
	hold: TakenHold,
	deps: OwnerDependencies,
	{ handOff = false, session = callingSession(deps.env) } = {},
): Promise<void> {
	const target = ingestTarget(deps.env);
	if (target === null) return;
	const { repository, repositoryId, number, key } = hold;
	const { harness, session: id, pid } = session;
	const path = join(directory(deps.env), `${digest(JSON.stringify([key, harness, id]))}.json`);
	const kept: Kept = {
		url: target.url,
		repository: repository.toLowerCase(),
		repositoryId,
		owner: { number, key, harness, session: id, at: new Date(deps.now()).toISOString(), goneAt: null },
		process: handOff || pid === null ? null : sessionProcess(pid),
		posted: false,
	};
	writeObject(path, kept);
	await post([read(path)!], target, deps).catch(() => []);
}

/**
 * Record `calling` as the owner again of each hold it had under an earlier process, as when its harness resumes it, so a
 * session at work never stays reported gone.
 */
export async function resumeHolds({ harness, session, pid }: Calling, deps: OwnerDependencies): Promise<void> {
	const target = ingestTarget(deps.env);
	if (target === null) return;
	const current = pid === null ? null : sessionProcess(pid);
	const resumed: File[] = [];
	for (const { path, kept } of files(deps.env)) {
		const { owner, process: earlier } = kept;
		if (kept.url !== target.url || owner.harness !== harness || owner.session !== session) continue;
		// Handed off to another session, or the same process starting over, as on /clear or compaction.
		if (earlier === null || (earlier.pid === current?.pid && earlier.start === current.start)) continue;
		// Never before its end, which would leave it gone, even after the clock stepped back.
		const at = new Date(Math.max(deps.now(), Date.parse(owner.goneAt ?? owner.at) + 1)).toISOString();
		writeObject(path, { ...kept, owner: { ...owner, at, goneAt: null }, process: current, posted: false });
		resumed.push(read(path)!);
	}
	await post(resumed, target, deps).catch(() => []);
}

/** Forget who holds `key` on this host, once it is released. */
export function forgetHold(env: NodeJS.ProcessEnv, key: string): void {
	for (const { path, kept } of files(env)) if (kept.owner.key === key) rmSync(path, { force: true });
}

/** Report each kept hold whose session's process is gone, and post what an earlier attempt could not. */
export async function flushHolds(deps: OwnerDependencies): Promise<string[]> {
	const target = ingestTarget(deps.env);
	if (target === null) return [];
	const due: File[] = [];
	for (const { path, text, kept } of files(deps.env)) {
		const { goneAt } = kept.owner;
		if (kept.url !== target.url || (goneAt !== null && deps.now() - Date.parse(goneAt) > RESUMABLE)) {
			rmSync(path, { force: true });
			continue;
		}
		if (goneAt === null && kept.process !== null && gone(kept.process)) {
			// Never before it was taken, which the server refuses, even after the clock stepped back.
			const at = Math.max(deps.now(), Date.parse(kept.owner.at));
			due.push({ path, text, kept: { ...kept, owner: { ...kept.owner, goneAt: new Date(at).toISOString() } } });
		} else if (!kept.posted) due.push({ path, text, kept });
	}
	return post(due, target, deps);
}

/**
 * Post `due` by repository. A refused post is split in half and tried again, down to the holds refused alone, which are
 * set aside, so none takes another with it. A 404, as from a server without the endpoint yet, keeps that repository's for
 * a later pass.
 */
async function post(due: File[], target: Target, deps: OwnerDependencies): Promise<string[]> {
	const { url, token } = target;
	if (due.length === 0 || existsSync(refusal(deps.env, `${url}/ingest`, token))) return [];
	const lines: string[] = [];
	const failures: string[] = [];
	const refused: string[] = [];
	// Only a served repository is named to the server, so a private fork's PRs stay unmentioned.
	const served = await coverage(target, deps.fetch, TIMEOUT)();
	const repositories = new Map<string, File[]>();
	for (const file of due) {
		// Unknown while GitHub cannot say, so it waits for a later pass.
		if (!served.complete && !served.names.has(file.kept.repository)) continue;
		if (!served.has(file.kept.repository)) {
			drop(file);
			continue;
		}
		const key = `${file.kept.repositoryId}\0${file.kept.repository}`;
		repositories.set(key, [...(repositories.get(key) ?? []), file]);
	}
	const endpoint = url + INGEST.holds.path;
	const refuse = (file: File, reason: string) => {
		if (!current(file)) return;
		const path = setAside(deps.env, `hold-${basename(file.path, ".json")}`, {
			endpoint,
			reason,
			at: new Date(deps.now()).toISOString(),
			item: file.kept,
		});
		rmSync(file.path, { force: true });
		const { number, session } = file.kept.owner;
		const failure = `session ${session}'s hold on ${file.kept.repository}#${number} was not stored and moved to ${path}: ${reason}`;
		failures.push(failure);
		refused.push(failure);
		// Said by the next stop too, since the command that took the hold ignores it.
		writeFailure(deps.env, refused.join("; "));
	};
	for (const group of repositories.values()) {
		const { repositoryId, repository } = group[0]!.kept;
		const body = (files: File[]) => parseHolds({ repositoryId, holds: files.map(({ kept }) => kept.owner) });
		const fit = group.filter((file) => {
			try {
				body([file]);
				return true;
			} catch (error) {
				refuse(file, (error as Error).message);
				return false;
			}
		});
		let sent = 0;
		const posts = fit.length > 0 ? [fit] : [];
		for (let files = posts.shift(); files; files = posts.shift()) {
			const response = await deps.fetch(endpoint, {
				method: "POST",
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				body: JSON.stringify(body(files)),
				// The token is Kixel Quest's alone, so it follows no redirect elsewhere.
				redirect: "error",
				signal: AbortSignal.timeout(TIMEOUT),
			});
			const text = await response.text();
			if (response.ok) {
				for (const file of files) settle(file);
				sent += files.length;
				continue;
			}
			if (response.status === 404) {
				lines.push(`${endpoint} is not served yet for ${repository}, so its PR holds wait`);
				break;
			}
			const reason = `${endpoint} answered ${response.status}: ${text.slice(0, 500)}`;
			if (![400, 413, 422].includes(response.status)) {
				failures.push(reason);
				break;
			}
			if (files.length === 1) refuse(files[0]!, reason);
			else {
				const half = files.length >> 1;
				posts.unshift(files.slice(0, half), files.slice(half));
			}
		}
		if (sent > 0) lines.push(`sent ${sent} PR holds of ${repository} to ${endpoint}`);
	}
	if (failures.length > 0) throw new Error(failures.join("\n"));
	return lines;
}

/** Whether no session recorded the hold again since it was read. */
const current = ({ path, text }: File) => read(path)?.text === text;

function drop(file: File): void {
	if (current(file)) rmSync(file.path, { force: true });
}

/** Drop a posted hold no process will end, and keep any other, unless its session recorded it again meanwhile. */
function settle(file: File): void {
	if (file.kept.process === null) drop(file);
	else if (current(file)) writeObject(file.path, { ...file.kept, posted: true });
}

/**
 * Whether Kixel Quest's newest owner of each hold is gone. The hold must also be the reader's own by the forge's account
 * of who took it, not only by the sender's, since a verified writer's ingest token can still claim another person's
 * hold owner.
 */
export function holdEnds(deps: PrStateDependencies, viewer: () => Promise<string>): HoldEnds {
	const settled = async (found: HoldState, login: string | null): Promise<HoldEnd> => {
		if (found.state === "unrecorded") return { unknown: "no session is recorded as holding it" };
		const { harness, session, host, person } = found.owner;
		const who = `${harness} session ${session} on host ${host}`;
		// Never associate another account's telemetry with the person who took the hold.
		const recorded = login?.toLowerCase() === person.toLowerCase() ? { session } : {};
		if (found.state === "unknown") return { unknown: `${who} has not been found gone`, ...recorded };
		const another = { unknown: `${who} is ${person}'s, not yours`, ...recorded };
		if (found.state !== "ended") return another;
		const reader = (await viewer()).toLowerCase();
		if (person.toLowerCase() !== reader) return another;
		if (login?.toLowerCase() !== reader)
			return { unknown: `GitHub says ${login ?? "a deleted account"} took it, not you` };
		return { ended: { harness, session, host, at: found.goneAt } };
	};
	/** Look up `held`, all in one repository. */
	const look = async (held: HeldPull[]): Promise<HoldEnd[]> => {
		try {
			if (ingestTarget(deps.env) === null)
				return held.map(() => ({ unknown: "this host has no ingest token, so whether its session ended is unknown" }));
			const holds = held.map(({ repositoryId, number, key }) => ({ repositoryId, number, key }));
			const states = (await prState({ holds }, deps)).holds;
			return await Promise.all(held.map(({ login }, i) => settled(states[i]!, login)));
		} catch (error) {
			const why = error instanceof Error ? error.message : String(error);
			return held.map(() => ({ unknown: `cannot read whether its session ended (${why})` }));
		}
	};
	return async (holds) => {
		// The server refuses a request whole over one repository it does not answer for, so each is asked about alone.
		const batches: HeldPull[][] = [];
		for (const id of new Set(holds.map(({ repositoryId }) => repositoryId))) {
			const held = holds.filter(({ repositoryId }) => repositoryId === id);
			for (let i = 0; i < held.length; i += PR_STATE_REFS) batches.push(held.slice(i, i + PR_STATE_REFS));
		}
		const ends = new Map<HeldPull, HoldEnd>();
		await Promise.all(
			batches.map(async (batch) => {
				for (const [i, end] of (await look(batch)).entries()) ends.set(batch[i]!, end);
			}),
		);
		return holds.map((held) => ends.get(held)!);
	};
}
