import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { SessionRecord } from "@kixel-ai/quest-core/record";
import { ROUTING_AGE, transcriptStays } from "../review/routing";
import { Interrupted } from "../sys/interrupt";
import { quarantine } from "../sys/state-io";
import { digest, isObject, readObject, writeObject } from "../sys/user-config";
import type { Lane } from "./backoff";
import { type Pending, requestFlush, stateDirectory } from "./queue";
import { priced } from "./records";
import type { Pass, Pricing, SendDependencies } from "./send";
import type { Session } from "./sessions";
import { Refused } from "./tokens";

type PendingFile = Pending & { retriedRead?: boolean; lane?: "fresh" };

// A fork's own PR adds the fork, so every other group keeps the ID its backoff and resends are under.
const groupId = (p: Pending) =>
	JSON.stringify([
		p.url,
		p.origin,
		p.prefix,
		...(p.reviewed?.base ? [p.reviewed.base] : []),
		...(p.pushed ? [{ pushed: p.pushed }] : []),
	]);

export type QueuedStop = {
	/** Original retry and repricing key, even when reunited with a pinned stop in another group. */
	readonly groupId: string;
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
export function queuedByUrl(dir: string): { byUrl: Map<string, QueuedStop[]>; corrupt: string[] } {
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
			groupId: groupId(pending),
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

/** Within a pass, a successful direct upload owns this session's attribution at its resolved destination. */
export const storedKey = (repositoryId: number, harness: string, session: string) =>
	JSON.stringify([repositoryId, harness, session]);

/** Keep `q` queued for one more pass, which drops what it still cannot read. */
export function retryRead(env: NodeJS.ProcessEnv, q: QueuedStop, noted: boolean): void {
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

const rememberedPath = (env: NodeJS.ProcessEnv, { groupId: id, pending }: QueuedStop) =>
	join(rememberedDir(env, id), `${digest(`${pending.harness}\0${pending.session}`)}.json`);

/** Whether `pending` is a review stop that recorded the PR it reviewed on. */
export const recorded = (pending: Pending | undefined) => (pending?.reviewed?.pull ?? null) !== null;

/**
 * Each queued session's pending file, by `harness\0session`. A session that stopped twice is queued twice and either
 * copy stands for it, except that a resumed reviewer's copy naming the PR its round recorded on outlasts one from a
 * round before that PR opened, whichever is read last.
 */
export function bySession(group: QueuedStop[]): Map<string, QueuedStop> {
	const sessions = new Map<string, QueuedStop>();
	for (const stop of group) {
		const { pending } = stop;
		const name = `${pending.harness}\0${pending.session}`;
		const kept = sessions.get(name);
		if (!recorded(kept?.pending) || recorded(pending)) sessions.set(name, stop);
	}
	return sessions;
}

/**
 * Decide afresh, for each session of `group` the upload sent, whether to remember it: when any stored record of the tree
 * it was sent with, its own and its sub-agents', was priced incompletely, since a sub-agent queues no stop of its own to
 * resend. Each stop is remembered or forgotten under its own group, which may not be the one it was reunited with.
 */
export function remember(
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
	for (const stop of sent.group) {
		const { pending } = stop;
		const name = `${pending.harness}\0${pending.session}`;
		const root = sent.byId.get(name);
		if (root && sent.emit.has(root) && winners.get(name)!.groupId !== stop.groupId) forget(env, stop);
	}
	for (const [name, stop] of winners) {
		const root = sent.byId.get(name);
		if (root === undefined || !sent.emit.has(root)) continue;
		const tree = new Set([root]);
		for (const s of tree) for (const child of children.get(`${s.harness}\0${s.id}`) ?? []) tree.add(child);
		const exact = [...tree].every((s) => {
			const record = sent.records.get(s);
			return record === undefined || priced(record);
		});
		const { pending } = stop;
		const retry = sent.retry.has(root);
		if (exact && !retry) forget(env, stop);
		else
			writeObject(rememberedPath(env, stop), {
				pending,
				repositoryId: sent.repositoryId,
				files: root.files,
				incomplete: sent.pricing,
				...(retry && { retriedRead: true }),
			} satisfies Remembered);
	}
}

/** Forget `stop`'s session, returning whether it was remembered. */
function forget(env: NodeJS.ProcessEnv, stop: QueuedStop): boolean {
	const path = rememberedPath(env, stop);
	if (!existsSync(path)) return false;
	rmSync(path, { force: true });
	return true;
}

/** Read historical work only after fresh uploads. A pending copy already owns its session's retry. */
export async function repricedStops(
	deps: SendDependencies,
	url: string,
	prices: Pricing,
	queued: QueuedStop[],
	out: Pass,
): Promise<QueuedStop[]> {
	const dir = join(stateDirectory(deps.env), "remembered");
	if (!existsSync(dir)) return [];
	const pending = new Set(queued.map((stop) => rememberedPath(deps.env, stop)));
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
			groupId: groupId(kept.pending),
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

/** Drop a stop a flush read; a later stop of the same session has a file of its own and stays queued. */
export function settle(q: QueuedStop): void {
	for (const path of q.superseded ?? []) rmSync(path, { force: true });
	if (!q.remembered) rmSync(q.path, { force: true });
}

/** A permanent drop also removes any historical work for this session. */
export function drop(env: NodeJS.ProcessEnv, q: QueuedStop): boolean {
	settle(q);
	return forget(env, q);
}
