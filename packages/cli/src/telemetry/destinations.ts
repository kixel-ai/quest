import type { Repository } from "@kixel-ai/quest-core/forge";
import { GitHub } from "@kixel-ai/quest-github/client";
import { destination } from "../pr/claims";
import { Interrupted } from "../sys/interrupt";
import { backOff, clearBackoff, type Lane, readBackoff } from "./backoff";
import { noteGroup, ownerRepo, readServed, writeServed } from "./heartbeat";
import { once } from "./queue";
import { drop, type QueuedStop } from "./repricing";
import type { Pass, SendDependencies } from "./send";
import { key } from "./sessions";
import { type coverage, FLUSH_TIMEOUT, Refused } from "./tokens";

export type PreparedStop = QueuedStop & { deferred: boolean };

interface Destination {
	url: string;
	token: string;
	lane: Lane;
	/** The repositories Kixel Quest serves. */
	served: ReturnType<typeof coverage>;
	refuseAll(repository: string, records: number): void;
}

export interface Prepared extends Destination {
	client: GitHub;
	/** Each group's repository, with the GitHub ID its name resolved to when its sessions' PR was found or now. */
	groups: Map<string, { repository: Repository; id: number; group: PreparedStop[] }>;
	failed(id: string, origin: string, error: unknown): void;
}

/** Resolve one URL's upload groups and name their stops for the next heartbeat. */
export async function prepare(
	deps: SendDependencies,
	to: Destination,
	queued: QueuedStop[],
	out: Pass,
): Promise<Prepared | null> {
	const { failures, notes } = out;
	const { url, lane, served: repositories, refuseAll } = to;
	const groups = new Map<string, typeof queued>();
	for (const q of queued) {
		const id = q.groupId;
		const group = groups.get(id);
		if (group) group.push(q);
		else groups.set(id, [q]);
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
		if (error instanceof Interrupted) throw error;
		const message = `${origin} to ${url}: ${error instanceof Error ? error.message : String(error)}`;
		failures.push({ message, deadline: backOff(deps, { url, lane, id }) });
	};
	// Records name the repository PRs open on, which a fork's is not. Kixel Quest refuses a whole upload naming one it
	// does not index, so a group it does not serve is dropped without running token-max.
	const resolved: Prepared["groups"] = new Map();
	for (const [id, group] of groups) {
		const { origin, pushed, prefix, reviewed } = group[0]!.pending;
		const fork = reviewed?.base;
		try {
			if ((readBackoff(deps.env, { url, lane, id })?.next ?? 0) > deps.now()) {
				// Only first uploads owe heartbeats, and only a fixed destination can be named during backoff.
				if (lane === "fresh") {
					const served = readServed(deps.env, id);
					if (served !== null) await noteGroup(deps.env, url, group, served);
				}
				continue;
			}
			const [owner, repo] = origin.split("/") as [string, string];
			// A review recorded on a fork's own PR is sent on that fork, where its PR opened, by the ID it had then and
			// under the name that ID goes by now, so a rename, or another repository taking its old name, while the
			// stop waited reads the fork's own PRs.
			const current = fork && (await client.repositoryName(fork.id))?.toLowerCase();
			if (fork && !current) {
				for (const q of group) drop(deps.env, q);
				clearBackoff(deps.env, { url, lane, id });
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
						reader: deps.reader,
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
				else clearBackoff(deps.env, { url, lane, id });
				continue;
			}
			// Dropped, not kept: an unserved repository's stops would otherwise pile up in `pending/` and cost a GitHub
			// request every pass to resolve again.
			for (const q of group) drop(deps.env, q);
			clearBackoff(deps.env, { url, lane, id });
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
	return { ...to, client, groups: resolved, failed };
}
