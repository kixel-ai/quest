// Which agent session holds each PR, kept on this host with the session's process and posted to Kixel Quest, so another
// host can tell a dead hold from one that may be live. Every step is best effort: a failure leaves the owner unknown,
// and never blocks the hold.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { basename, join } from "node:path";
import { type HeldPull, type HoldEnd, type HoldEnds, type HoldOwner, INGEST, parseHolds } from "@kixel-ai/quest-core";
import { startTime } from "../sys/supervise";
import { digest, type Target, writeObject } from "../sys/user-config";
import { type QueryDependencies, query, queryConfigured } from "../telemetry/query";
import { refusal, stateDirectory } from "../telemetry/send";
import { coverage, ingestTarget } from "../telemetry/tokens";
import { type EnvSession, envSessions } from "./waits";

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

export interface OwnerDependencies {
	env: NodeJS.ProcessEnv;
	fetch: typeof fetch;
	now(): number;
}

/** Longest each request may hold up the command that took the hold. */
const TIMEOUT = 5000;

/** How long an ended session's holds are kept in case it resumes: as long as Claude Code keeps transcripts by default. */
const RESUMABLE = 30 * 86_400_000;

const directory = (env: NodeJS.ProcessEnv) => join(stateDirectory(env), "holds");

/** An ancestor of this process, nearest first, with its command line. */
export interface Ancestor {
	pid: number;
	command: string[];
}

function ancestors(): Ancestor[] {
	const found: Ancestor[] = [];
	if (process.platform === "linux") {
		const parent = (pid: number) => {
			const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
			return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
		};
		for (let pid = parent(process.pid); pid > 1; pid = parent(pid))
			found.push({ pid, command: readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0") });
		return found;
	}
	if (process.platform !== "darwin") return found;
	const ps = spawnSync("/bin/ps", ["-A", "-o", "pid=,ppid=,command="], { encoding: "utf8", maxBuffer: 1 << 26 });
	if (ps.status !== 0) return found;
	const rows = new Map(
		ps.stdout.split("\n").flatMap((line) => {
			const [, pid, parent, command] = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line) ?? [];
			return pid === undefined ? [] : [[Number(pid), { parent: Number(parent), command: command!.split(" ") }]];
		}),
	);
	for (let pid = rows.get(process.pid)?.parent; pid !== undefined && pid > 1; pid = rows.get(pid)?.parent)
		found.push({ pid, command: rows.get(pid)?.command ?? [] });
	return found;
}

/** A session, and the process that ends with it, or null where none is known to. */
export type Calling = EnvSession & { pid: number | null };

/** A Codex process that serves several sessions, or one command of a session, so its end says nothing of one session's. */
const CODEX_SERVER = /-server$|^sandbox$|^--codex-run-as/;

/**
 * The session running this command, and the process that ends with it, or null where none is known to: a shared Codex app
 * server, Antigravity, Windows, or a command no longer under its session. Claude Code names its process itself. An agent
 * one harness starts inherits the other's variables, so the nearest process says which session is calling.
 */
export function callingSession(env: NodeJS.ProcessEnv, above: Ancestor[] = ancestors()): Calling {
	const agy = env.ANTIGRAVITY_CONVERSATION_ID;
	const named = [...envSessions(env), ...(agy ? [{ harness: "agy", session: agy }] : [])];
	for (const { pid, command } of above) {
		const claude = pid === Number(env.CLAUDE_PID);
		if (!claude && basename(command[0] ?? "") !== "codex") continue;
		const session = named.find(({ harness }) => harness === (claude ? "claude" : "codex"));
		if (session === undefined) continue;
		return { ...session, pid: !claude && command.some((arg) => CODEX_SERVER.test(arg)) ? null : pid };
	}
	// A person's shell still becomes the owner, so a hold it continues never reads as its previous session's.
	return { ...(named[0] ?? { harness: "none", session: "none" }), pid: null };
}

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

/** Post `due` by repository. A server without the endpoint yet leaves them all kept for a later pass. */
async function post(due: File[], target: Target, deps: OwnerDependencies): Promise<string[]> {
	const { url, token } = target;
	if (due.length === 0 || existsSync(refusal(deps.env, `${url}/ingest`, token))) return [];
	const lines: string[] = [];
	const failures: string[] = [];
	// Only a served repository is named to the server, so a private fork's PRs stay unmentioned.
	const served = await coverage(target, deps.fetch, TIMEOUT)();
	const repositories = new Map<string, File[]>();
	for (const file of due) {
		if (!served.has(file.kept.repository)) {
			settle(file, true);
			continue;
		}
		const key = `${file.kept.repositoryId}\0${file.kept.repository}`;
		repositories.set(key, [...(repositories.get(key) ?? []), file]);
	}
	const endpoint = url + INGEST.holds.path;
	for (const group of repositories.values()) {
		const { repositoryId, repository } = group[0]!.kept;
		const response = await deps.fetch(endpoint, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify(parseHolds({ repositoryId, holds: group.map(({ kept }) => kept.owner) })),
			// The token is Kixel Quest's alone, so it follows no redirect elsewhere.
			redirect: "error",
			signal: AbortSignal.timeout(TIMEOUT),
		});
		const text = await response.text();
		if (response.status === 404) return [...lines, `${endpoint} is not served yet, so PR holds wait`];
		const refused = [400, 413, 422].includes(response.status);
		if (response.ok || refused) for (const file of group) settle(file, refused);
		if (response.ok) lines.push(`sent ${group.length} PR holds of ${repository} to ${endpoint}`);
		else failures.push(`${endpoint} answered ${response.status}${refused ? "; dropped" : ""}: ${text.slice(0, 500)}`);
	}
	if (failures.length > 0) throw new Error(failures.join("\n"));
	return lines;
}

/** Drop a posted hold no process will end, and keep any other, unless its session recorded it again meanwhile. */
function settle({ path, text, kept }: File, refused: boolean): void {
	if (read(path)?.text !== text) return;
	if (refused || kept.process === null) rmSync(path, { force: true });
	else writeObject(path, { ...kept, posted: true });
}

/** A GitHub node ID or commit SHA, none of whose characters ClickHouse reads specially. */
const KEY = /^[A-Za-z0-9_+/=-]+$/;

/**
 * Whether Kixel Quest's newest owner of each hold is gone. The hold must also be the reader's own by the forge's account
 * of who took it, not only by the sender's, since any holder of an ingest token can post itself as a hold's owner.
 */
export function holdEnds(deps: QueryDependencies, viewer: () => Promise<string>): HoldEnds {
	return async (holds) => {
		const all = (unknown: string): HoldEnd[] => holds.map(() => ({ unknown }));
		try {
			if (!queryConfigured(deps.env))
				return all("this host has no query token, so whether its session ended is unknown");
			const refs = holds
				.filter(({ key }) => KEY.test(key))
				.map(({ repositoryId, number, key }) => `(${Number(repositoryId)}, ${Number(number)}, '${key}')`);
			if (refs.length === 0) return all("its hold has no key to look up");
			const text = await query(
				`SELECT toString(repository_id) AS repository, number, key, harness, session, person, host,
	formatDateTime(gone_at, '%Y-%m-%dT%H:%i:%SZ', 'UTC') AS gone
FROM v_hold_owners WHERE (repository_id, number, key) IN (${refs.join(", ")})`,
				"json",
				deps,
			);
			let me: Promise<string> | undefined;
			const id = (repository: unknown, number: unknown, key: unknown) => [repository, number, key].join("\0");
			const owners = new Map(
				text
					.split("\n")
					.filter((line) => line !== "")
					.map((line) => JSON.parse(line) as Record<string, string | number | null>)
					.map((row) => [id(row.repository, row.number, row.key), row]),
			);
			return await Promise.all(
				holds.map(async ({ repositoryId, number, key, login }: HeldPull): Promise<HoldEnd> => {
					const row = owners.get(id(repositoryId, number, key));
					if (row === undefined) return { unknown: "no session is recorded as holding it" };
					const [harness, session, host] = [row.harness, row.session, row.host].map(String) as [string, string, string];
					const who = `${harness} session ${session} on host ${host}`;
					if (row.gone === null) return { unknown: `${who} has not been found gone` };
					me ??= viewer();
					const reader = (await me).toLowerCase();
					const mine = (name: unknown) => String(name).toLowerCase() === reader;
					if (!mine(row.person)) return { unknown: `${who} is ${row.person}'s, not yours` };
					if (login === null || !mine(login))
						return { unknown: `GitHub says ${login ?? "a deleted account"} took it, not you` };
					return { ended: { harness, session, host, at: String(row.gone) } };
				}),
			);
		} catch (error) {
			return all(`cannot read whether its session ended (${error instanceof Error ? error.message : String(error)})`);
		}
	};
}
