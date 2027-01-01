// A coordinator's durable state: the checkpoint `quest loop` keeps in the clone's common Git directory, so a fresh
// session on any worktree of it can resume the loop manually.

import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { InputError, Refusal } from "@kixel-ai/quest-core/errors";
import { type Infer, parse, s } from "@kixel-ai/quest-protocol/schema";
import { git } from "../sys/git";
import { type Calling, callingSession, type EnvSession } from "../sys/session";
import { acquire, save, unlock, waiting } from "../sys/state-io";
import { gone, sessionProcess } from "./hold-owners";

/** What a coordinator saves, whole, on each `quest loop --save`. */
const loopState = s.object({
	/** The loop skill now in effect and its arguments, such as `/quest-yolo m0`, with any `--exclude` selectors; `afk` alone says whether the user is away. */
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
function refuseOthers(kept: Checkpoint | null, by: EnvSession | null): void {
	if (kept === null || (by && owns(kept, by)) || (kept.owner?.process && gone(kept.owner.process))) return;
	const who = kept.owner === null ? "was handed off" : `belongs to ${kept.owner.harness} session ${kept.owner.session}`;
	throw new Refusal(
		`this clone's loop (${kept.command}, saved ${kept.savedAt}) ${who}; only --take, once the user or that session hands it over, continues it here`,
	);
}

/** Check the same ownership as a save, without taking or changing the checkpoint. */
export function loopGuard(root: string): () => ReadonlySet<string> {
	const path = loopPath(root);
	const by = currentSession();
	return () => {
		const kept = readCheckpoint(path);
		refuseOthers(kept, by);
		return new Set(kept?.delegates.map(({ target }) => target));
	};
}

/** Private loop state, also available before the first --save. Keep --save and handoff from
 * overwriting an active wait. A fresh plan retires completed targets, including after a crash. */
const spillPath = (path: string) => join(dirname(path), "loop-spill.json");

export async function spillWaits(root: string, targets: ReadonlySet<string>, now = Date.now) {
	const by = currentSession();
	const update = (edit: (starts: Map<string, number>) => void) =>
		change(root, (kept, path) => {
			refuseOthers(kept, by);
			const file = spillPath(path);
			let starts = new Map<string, number>();
			try {
				const value = parse(s.record(s.string(), s.whole), JSON.parse(readFileSync(file, "utf8")), file);
				starts = new Map(Object.entries(value));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			const size = starts.size;
			edit(starts);
			if (size !== starts.size) {
				if (starts.size) save(file, Object.fromEntries(starts));
				else rmSync(file, { force: true });
			}
			return starts;
		});
	let starts = await update((entries) => {
		for (const target of entries.keys()) if (!targets.has(target)) entries.delete(target);
	});
	return {
		waitedMs(target: string) {
			const start = starts.get(target);
			return start === undefined ? 0 : Math.abs(now() - start);
		},
		async begin(target: string) {
			if (starts.has(target)) return;
			const start = now();
			starts = await update((entries) => {
				if (!entries.has(target)) entries.set(target, start);
			});
		},
		async finish(target: string) {
			if (starts.has(target)) starts = await update((entries) => entries.delete(target));
		},
	};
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
		save(path, { ...state, owner, savedAt } satisfies Checkpoint);
	});
}

/** Make `by` the checkpoint's session, so the one it replaces can no longer save, and return it. */
export function takeLoop(root: string, by: Calling): Promise<Checkpoint> {
	return change(root, (kept, path) => {
		if (kept === null) throw new Refusal("this clone keeps no loop checkpoint to take");
		const taken = { ...kept, owner: ownership(by) };
		save(path, taken);
		return taken;
	});
}

/** Delete the checkpoint of a loop that ended. */
export function clearLoop(root: string, by: Calling): Promise<void> {
	return change(root, (kept, path) => {
		refuseOthers(kept, by);
		rmSync(spillPath(path), { force: true });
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
