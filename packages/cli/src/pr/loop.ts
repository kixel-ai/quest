// A coordinator's durable state: the checkpoint `quest loop` keeps in the clone's common Git directory, so a compacted
// or fresh session on any worktree of it can continue the loop, and the compactions `quest hook` counts per session on
// this host. A compaction summarizes the loaded rules and earlier rounds away, so one is what asks a coordinator to rotate.

import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { InputError, Refusal } from "@kixel-ai/quest-core/forge";
import { git } from "@kixel-ai/quest-local/sys/git";
import { type Infer, s } from "@kixel-ai/quest-protocol/schema";
import { type Calling, callingSession, type EnvSession } from "../sys/session";
import { acquire, save, unlock, waiting } from "../sys/state-io";
import { gone, sessionProcess } from "./hold-owners";
import { appendLog, logDays, logDirectory, readDays } from "./waits";

/** What a coordinator saves, whole, on each `quest loop --save`. */
const loopState = s.object({
	/** The loop skill now in effect and its arguments, such as `/quest-yolo m0`; `afk` alone says whether the user is away. */
	command: s.string(),
	/** The delegated threads still running, each with its T3 environment (null when local) and the PR or quest it works on. */
	delegates: s.array(s.object({ thread: s.string(), environment: s.nullable(s.string()), target: s.string() })),
	/** The decisions waiting on the user, each naming its PR or quest. */
	decisions: s.array(s.string()),
	/** The PRs whose merge pick still stands. */
	picks: s.array(s.string()),
	/** When `/quest-afk` started, or null while the user is here. */
	afk: s.nullable(s.string()),
	/** Consecutive failures by PR or quest. */
	retries: s.record(s.string(), s.whole),
});

export type LoopState = Infer<typeof loopState>;

/** The state as kept. */
const checkpoint = s.object({
	...loopState.shape,
	/** The session running the loop, with its process when one ends with it, or null once handed off and until taken. */
	owner: s.nullable(
		s.object({
			harness: s.string(),
			session: s.string(),
			process: s.nullable(
				s.object({ host: s.string(), pid: s.ordinal, start: s.string(), namespace: s.nullable(s.string()) }),
			),
		}),
	),
	savedAt: s.instant,
	/** When the owner first saved or took the loop, and how many times it has saved it, one a round. */
	startedAt: s.instant,
	rounds: s.whole,
});

type Checkpoint = Infer<typeof checkpoint>;

/** What `quest loop` prints: the checkpoint, or null when no loop keeps one. */
export const loopOutput = s.nullable(checkpoint);

/** The agent session running this command, or null when a person is. */
export function currentSession(env: NodeJS.ProcessEnv = process.env): Calling | null {
	const session = callingSession(env);
	return session.harness === "none" ? null : session;
}

const owns = (kept: Checkpoint, by: EnvSession) =>
	kept.owner?.harness === by.harness && kept.owner.session === by.session;

const ownership = ({ harness, session, pid }: Calling) => ({
	harness,
	session,
	process: pid === null ? null : sessionProcess(pid),
});

const loopPath = (root: string) =>
	join(git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]), "quest", "loop.json");

/** The clone's checkpoint, or null when no loop keeps one. */
export function readLoop(root: string): Checkpoint | null {
	return readCheckpoint(loopPath(root));
}

function readCheckpoint(path: string): Checkpoint | null {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as Checkpoint;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw new Error(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/** Read, then change, the checkpoint as one step, so a replaced coordinator never overwrites its successor's. */
async function change<T>(root: string, action: (kept: Checkpoint | null, path: string) => T): Promise<T> {
	const path = loopPath(root);
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const lock = `${path}.lock`;
	return waiting(() => {
		const token = acquire(lock, "the loop checkpoint");
		try {
			return action(readCheckpoint(path), path);
		} finally {
			unlock(lock, token);
		}
	});
}

/** Refuse to replace a checkpoint that another session, unless proven ended, runs or is about to take. */
function refuseOthers(kept: Checkpoint | null, by: EnvSession): void {
	if (kept === null || owns(kept, by) || (kept.owner?.process && gone(kept.owner.process))) return;
	const who = kept.owner === null ? "was handed off" : `belongs to ${kept.owner.harness} session ${kept.owner.session}`;
	throw new Refusal(
		`this clone's loop (${kept.command}, saved ${kept.savedAt}) ${who}; only --take, once the user or that session hands it over, continues it here`,
	);
}

/** Replace the checkpoint with `state`. With `handOff`, no session owns it until one takes it. */
export function saveLoop(
	root: string,
	by: Calling,
	state: LoopState,
	{ handOff = false, now = Date.now() } = {},
): Promise<void> {
	return change(root, (kept, path) => {
		refuseOthers(kept, by);
		const owner = handOff ? null : ownership(by);
		const savedAt = new Date(now).toISOString();
		const { startedAt, rounds } = kept !== null && owns(kept, by) ? kept : { startedAt: savedAt, rounds: 0 };
		save(path, { ...state, owner, savedAt, startedAt, rounds: rounds + 1 } satisfies Checkpoint);
	});
}

/** Make `by` the checkpoint's session, so the one it replaces can no longer save, and return it. */
export function takeLoop(root: string, by: Calling, now = Date.now()): Promise<Checkpoint> {
	return change(root, (kept, path) => {
		if (kept === null) throw new Refusal("this clone keeps no loop checkpoint to take");
		const taken = { ...kept, owner: ownership(by), startedAt: new Date(now).toISOString(), rounds: 0 };
		save(path, taken);
		return taken;
	});
}

/** Delete the checkpoint of a loop that ended. */
export function clearLoop(root: string, by: Calling): Promise<void> {
	return change(root, (kept, path) => {
		refuseOthers(kept, by);
		rmSync(path, { force: true });
	});
}

/** Read the JSON an agent gives `quest loop --save`, naming what is wrong with it. */
export function parseLoop(text: string): LoopState {
	let value: Record<string, unknown>;
	try {
		value = JSON.parse(text) as Record<string, unknown>;
	} catch (error) {
		throw new InputError(`--save needs JSON on stdin: ${error instanceof Error ? error.message : String(error)}`);
	}
	const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
	const strings = (v: unknown) => Array.isArray(v) && v.every((each) => typeof each === "string");
	const exact = (v: Record<string, unknown>, keys: string[]) =>
		Object.keys(v).sort().join() === [...keys].sort().join();
	const fields: Record<keyof LoopState, [valid: (v: unknown) => boolean, wanted: string]> = {
		command: [
			(v) => typeof v === "string" && /^[/$]quest-[a-z]+(?: [^\r\n]*)?$/.test(v) && !/ afk\b/.test(v),
			"the loop's /quest-* command without afk, which has its own field",
		],
		delegates: [
			(v) =>
				Array.isArray(v) &&
				v.every(
					(each) =>
						record(each) &&
						exact(each, ["thread", "environment", "target"]) &&
						typeof each.thread === "string" &&
						typeof each.target === "string" &&
						(each.environment === null || typeof each.environment === "string"),
				),
			"a list of {thread, environment, target}, environment null when local",
		],
		decisions: [strings, "a list of strings"],
		picks: [strings, "a list of PR URLs"],
		afk: [(v) => v === null || (typeof v === "string" && !Number.isNaN(Date.parse(v))), "null or a start timestamp"],
		retries: [
			(v) => record(v) && Object.values(v).every((each) => Number.isInteger(each) && (each as number) >= 0),
			"an object of counts by PR or quest",
		],
	};
	if (!record(value) || !exact(value, Object.keys(fields)))
		throw new InputError(`--save needs an object with exactly ${Object.keys(fields).join(", ")}`);
	for (const [name, [valid, wanted]] of Object.entries(fields))
		if (!valid(value[name])) throw new InputError(`--save needs ${name} to be ${wanted}`);
	return value as unknown as LoopState;
}

const compactionsDirectory = (env: NodeJS.ProcessEnv) => logDirectory("compactions", env);

/** Count one compaction of the session. */
export function logCompaction(env: NodeJS.ProcessEnv, { harness, session }: EnvSession, now = Date.now()): void {
	appendLog(compactionsDirectory(env), { harness, session }, now, "compaction");
}

/** How many times the session has compacted. */
export function compactions(env: NodeJS.ProcessEnv, { harness, session }: EnvSession): number {
	const dir = compactionsDirectory(env);
	const parse = (line: string): EnvSession | null => {
		try {
			const value = JSON.parse(line) as Partial<EnvSession> | null;
			return typeof value?.harness === "string" && typeof value.session === "string" ? (value as EnvSession) : null;
		} catch {
			return null;
		}
	};
	return readDays(dir, logDays(dir), parse, "a compaction").filter(
		(each) => each.harness === harness && each.session === session,
	).length;
}

/** The checkpoint of a coordinator that has compacted, and how often, or null for any other session. */
export function compactedLoop(
	root: string,
	env: NodeJS.ProcessEnv,
	session: EnvSession,
): { count: number; kept: Checkpoint } | null {
	const count = compactions(env, session);
	if (count === 0) return null;
	const kept = readLoop(root);
	return kept !== null && owns(kept, session) ? { count, kept } : null;
}

/** How long, and for how many rounds, one session runs a loop before handing it off, by maintainer decision. */
const LOOP_MINUTES = 60;
const LOOP_ROUNDS = 25;

/** The checkpoint of a coordinator that has run its loop past the budget, and for how long, or null for any other session. */
export function spentLoop(
	root: string,
	session: EnvSession,
	now = Date.now(),
): { spent: string; kept: Checkpoint } | null {
	const kept = readLoop(root);
	if (kept === null || !owns(kept, session)) return null;
	const minutes = Math.floor((now - Date.parse(kept.startedAt)) / 60_000);
	if (minutes < LOOP_MINUTES && kept.rounds < LOOP_ROUNDS) return null;
	return { spent: `${minutes} minutes, ${kept.rounds} rounds`, kept };
}

/** The command a fresh session runs to continue `kept`. */
export const resumeCommand = (kept: LoopState) => `${kept.command.split(" ")[0]} resume`;
