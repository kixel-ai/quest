// Queueing a session's record for Kixel Quest, which the lifecycle hooks do as each session stops. `quest records flush`
// sends what is queued (see send.ts), so this loads none of the sender.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import type { Routing } from "@kixel-ai/quest-core/record";
import { readRemote, remoteRepository } from "../pr/github";
import { questRoot } from "../quest/rules";
import { saveRouting } from "../review/routing";
import { discoveryEnv } from "../sys/git";
import { digest, writeObject } from "../sys/user-config";
import { version } from "../sys/version";
import { eachLine } from "./session-logs";
import type { Reviewed } from "./sessions";
import { ingestTarget, telemetryRecovery } from "./tokens";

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
	/** The session was already noted for a heartbeat, even if its transcript was not yet readable. */
	resent?: true;
}

/** Where the records queue and what was said about it are kept. */
export function stateDirectory(env: NodeJS.ProcessEnv): string {
	return join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "quest", "records");
}

/** The marker of a Kixel Quest that refused a token, which a new token clears. */
export const refusal = (env: NodeJS.ProcessEnv, url: string, token: string) =>
	join(stateDirectory(env), "refused", digest(`${url}\0${token}`));

/** Record backoffs for one destination share a prefix so any token refusal can release both lanes. */
export const recordBackoffPrefix = (url: string) => `${digest(url)}.`;

export function refuse(env: NodeJS.ProcessEnv, url: string, token: string): void {
	mkdirSync(join(stateDirectory(env), "refused"), { recursive: true, mode: 0o700 });
	writeFileSync(refusal(env, url, token), "");
	const dir = join(stateDirectory(env), "backoff");
	if (!existsSync(dir)) return;
	const prefix = recordBackoffPrefix(url);
	for (const name of readdirSync(dir)) if (name.startsWith(prefix)) rmSync(join(dir, name), { force: true });
}

/** Say `notice` the first time only, by `key`, returning it then and null after. */
export function once(env: NodeJS.ProcessEnv, key: string, notice: string): string | null {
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

/** A stopped session's transcript does not exist. It reads as the `ENOENT` it wraps. */
export class TranscriptNotFoundError extends Error {
	readonly code = "ENOENT";
	constructor(
		readonly path: string,
		cause: Error,
	) {
		super(cause.message, { cause });
		this.name = "TranscriptNotFoundError";
	}
}

/**
 * The first instant a `harness` transcript records, epoch ms, or null when it records none. Throws
 * `TranscriptNotFoundError` when there is no file at `path`.
 */
export function transcriptStart(harness: string, path: string): number | null {
	const stamp = STAMPS[harness];
	if (stamp === undefined) throw new Error(`quest cannot read a ${harness} transcript`);
	let found: number | null = null;
	try {
		eachLine(path, (line) => {
			const at = stamp.exec(line)?.[1];
			const ms = at === undefined ? NaN : Date.parse(at);
			if (Number.isNaN(ms)) return true;
			found = ms;
			return false;
		});
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		throw new TranscriptNotFoundError(path, error as Error);
	}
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
export function queue(
	stopped: Stopped,
	env: NodeJS.ProcessEnv = process.env,
	{ quiet = false, entry }: { quiet?: boolean; entry?: string[] } = {},
): Queued {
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
			saveRouting(env, stopped.harness, stopped.session, stopped.routing, undefined, entry);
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
