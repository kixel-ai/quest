import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { LoggedWait } from "../pr/waits";
import { readStarted } from "../review/routing";
import type { EnvSession } from "../sys/session";
import type { PreparedStop } from "./destinations";
import type { PriceCatalog } from "./prices";
import type { QueuedStop } from "./repricing";
import type { SendDependencies } from "./send";
import { ownRepositories, type Session } from "./sessions";

// Allow a parent and grandparent plus a peer hop into each of the other two harnesses.
// Even a transcript chain that keeps naming fresh IDs must stop launching token-max.
const CONTEXT_ROUNDS = 4;

export async function readSessions(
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

/** Map each affected session to an incomplete transcript it brings into the upload. */
export function incompleteTrees(emit: Set<Session>, byId: Map<string, Session>): Map<Session, Session> {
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

/**
 * The version of the `quest` whose rules each session ran under: its own queued stop's, else its nearest queued
 * ancestor's, as a sub-agent queues none of its own; `unknown` when that stop recorded none or none is queued. `byId` holds the sessions by `harness\0id`.
 */
export function rulesOf(stops: Map<string, QueuedStop>, byId: Map<string, Session>): (session: Session) => string {
	return (session) => {
		// Bounded by the sessions' count, so a cycle in recorded lineage cannot loop.
		for (let at: Session | undefined = session, depth = 0; at && depth <= byId.size; depth++) {
			// The nearest queued stop decides, so one from a `quest` older than the field reads `unknown`.
			const own = at.id === null ? undefined : stops.get(`${at.harness}\0${at.id}`);
			if (own !== undefined) return own.pending.rules ?? "unknown";
			if (at.parent === null) break;
			const parent = stops.get(`${at.harness}\0${at.parent}`);
			if (parent !== undefined) return parent.pending.rules ?? "unknown";
			at = byId.get(`${at.harness}\0${at.parent}`);
		}
		return "unknown";
	};
}

/** Whether a checkout still holds `dir` or the nearest of its parents that exists, as `questRoot` finds it. */
export function insideCheckout(dir: string): boolean {
	for (let at = dir; ; at = dirname(at)) {
		if (existsSync(join(at, ".git"))) return true;
		if (dirname(at) === at) return false;
	}
}
