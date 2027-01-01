import { existsSync, rmSync } from "node:fs";
import type { RecordUpload } from "@kixel-ai/quest-core/record";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import { destination } from "../pr/claims";
import { readRemote, remoteRepository } from "../pr/github";
import { questRoot } from "../quest/rules";
import { readRole, readRouting, readStarted } from "../review/routing";
import { digest } from "../sys/user-config";
import { clearBackoff } from "./backoff";
import { incompleteTrees, insideCheckout, readSessions, rulesOf } from "./context-scan";
import type { Prepared, PreparedStop } from "./destinations";
import { noteStops, ownerRepo, separate, servedPath } from "./heartbeat";
import { once, type Pending, refusal, requestFlush, setAside } from "./queue";
import { buildRecords } from "./records";
import { bySession, drop, type QueuedStop, recorded, remember, retryRead, settle, storedKey } from "./repricing";
import type { Pass, Pricing, SendDependencies } from "./send";
import {
	currentNamer,
	currentNames,
	currentStarts,
	fold,
	folderDestinations,
	key,
	owners,
	ownRepositories,
	type Pins,
	type Session,
	startOf,
} from "./sessions";
import { Refused } from "./tokens";
import { postIngest } from "./uploader";

export async function sendTo(
	deps: SendDependencies,
	ready: Prepared,
	prices: Pricing,
	out: Pass,
	passDeadline: number,
): Promise<void> {
	const { url, token, client, groups, lane, served, failed, refuseAll } = ready;
	const { sent, notes } = out;
	// A resumed review can acquire a push remote. Only reunite its copies after both routes have
	// resolved to the same repository, keeping unrelated stops under their own backoff.
	const duplicateKey = (id: number, p: Pending) =>
		JSON.stringify([id, p.origin, p.prefix, p.reviewed?.base, p.harness, p.session]);
	const pinnedGroups = new Map<string, { group: PreparedStop[] }>();
	for (const found of groups.values())
		for (const { pending } of found.group)
			if (recorded(pending)) pinnedGroups.set(duplicateKey(found.id, pending), found);
	for (const found of groups.values()) {
		found.group = found.group.filter((stop) => {
			// Legacy resends lack a saved repository ID. Compare only after resolving both routes.
			if (lane === "reprice" && out.fresh.has(storedKey(found.id, stop.pending.harness, stop.pending.session))) {
				drop(deps.env, stop);
				return false;
			}
			const pinned = pinnedGroups.get(duplicateKey(found.id, stop.pending));
			if (!pinned || pinned === found) return true;
			pinned.group.push(stop);
			return false;
		});
	}
	const current = currentNamer(client, groups.values(), served);
	const scans = [];
	for (const [id, found] of groups) {
		if (!found.group.length) {
			clearBackoff(deps.env, { url, lane, id });
			continue;
		}
		const since = found.group.reduce((at, q) => Math.min(at, q.pending.start), Infinity);
		scans.push({ ...found, since, groupId: id });
	}
	// Narrow windows first. Every quick scan leaves its unused time to the remaining groups.
	scans.sort((a, b) => b.since - a.since);
	for (const [index, { repository, id: repositoryId, group: queued, groupId: id, since }] of scans.entries()) {
		if (existsSync(refusal(deps.env, url, token))) break;
		const { origin, pushed, prefix, reviewed } = queued[0]!.pending;
		try {
			const catalog = await prices.catalog();
			const pricing = await prices.key();
			const waits = deps.waits(since);
			const now = deps.now();
			const remaining = passDeadline - now;
			if (remaining <= 0) {
				requestFlush(deps.env);
				break;
			}
			const deadline = now + Math.max(1, Math.floor(remaining / (scans.length - index)));
			const sessions = await readSessions(deps, queued, since, deadline, catalog, waits);
			if (sessions === null) {
				out.missingTokenMax = true;
				out.failures.push(
					"token-max is not installed, so no record can be priced; install it with `cargo install --locked token-max`",
				);
				return;
			}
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
			const group: PreparedStop[] = [];
			const verified: QueuedStop[] = [];
			for (const q of queued) {
				const session = q.deferred && byId.get(`${q.pending.harness}\0${q.pending.session}`);
				if (session) {
					if (await elsewhere(destinations(session), q.pending.pushed)) {
						drop(deps.env, q);
						continue;
					}
					verified.push(q);
				}
				group.push(q);
			}
			noteStops(deps.env, url, key(repository), verified);
			if (!group.length) {
				clearBackoff(deps.env, { url, lane, id });
				continue;
			}
			const roots = new Set(group.map((q) => q.pending.root));
			const emit = new Set<Session>();
			const missing: typeof group = [];
			for (const q of group) {
				const session = byId.get(`${q.pending.harness}\0${q.pending.session}`);
				if (session) emit.add(session);
				else missing.push(q);
			}
			// A session token-max does not list may have stopped before its harness wrote its transcript, so it gets one
			// more pass. One still missing then, as when its transcript was deleted, can never be built: it is
			// dropped and said, so it does not hold back the rest of its group forever. One remembered to be repriced is
			// dropped silently, since its first upload sent everything but that price.
			const unlisted = new Set<QueuedStop>();
			for (const q of missing) {
				if (!q.retriedRead) {
					retryRead(deps.env, q, !q.deferred);
					unlisted.add(q);
					continue;
				}
				if (drop(deps.env, q)) continue;
				notes.push(
					`token-max lists no ${q.pending.harness} session ${q.pending.session} on this host, so its record was dropped`,
				);
			}
			// Pinned under the pushed repository's current name, so one renamed since the review still matches its PR, and a
			// fork's own PR under the name its ID goes by now.
			const pinned = async (reviewed: NonNullable<Pending["reviewed"]>, pushed: string | undefined) => {
				const queued = reviewed.base && `https://github.com/${reviewed.base.repository}/pull/`;
				const pull =
					queued && reviewed.pull?.toLowerCase().startsWith(queued)
						? `https://github.com/${key(repository)}/pull/${reviewed.pull.slice(queued.length)}`
						: reviewed.pull;
				return { ...reviewed, pull, pushed: pushed === undefined ? here : await current(pushed) };
			};
			const pins: Pins = new Map();
			const winners = bySession(group);
			for (const [name, { pending }] of winners)
				if (pending.reviewed) pins.set(name, await pinned(pending.reviewed, pending.pushed));
			// Each queued session brings its sub-agents, routed as its
			// own checkout routes it, found from the nearest folder still there: a checkout must be a queued one's, or
			// name the same origin. With no checkout left, every repository known for its folder (see `owners`)
			// must be this group's.
			const routed = async (s: Session): Promise<boolean> => {
				// Stop at a fresh root. Its own upload already attributed the whole subtree to its rules and pin.
				if (lane === "reprice" && s.id !== null && out.fresh.has(storedKey(repositoryId, s.harness, s.id)))
					return false;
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
				clearBackoff(deps.env, { url, lane, id });
				continue;
			}
			const incomplete = incompleteTrees(emit, byId);
			const records = buildRecords({
				repository: key(repository),
				sessions: kept,
				emit,
				known,
				waits,
				since,
				pins,
				routing: (s) => (s.host === null && s.id !== null ? readRouting(deps.env, s.harness, s.id) : null),
				role: (s) => (s.host === null && s.id !== null ? readRole(deps.env, s.harness, s.id) : null),
				rulesVersion: rulesOf(winners, byId),
				started: (s) => startOf(s, started),
			});
			// Kixel Quest derives breakages from each merged fix's indexed body, so the upload carries none.
			const upload: RecordUpload = { repositoryId, records: [...records.values()], breakages: [] };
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
							reader: deps.reader,
						});
				const moved = live !== null && (live.id !== repositoryId || key(live.repository) !== key(repository));
				for (const q of group) {
					const own = q.groupId;
					clearBackoff(deps.env, { url, lane, id: own });
					rmSync(servedPath(deps.env, own), { force: true });
					if (moved) continue;
					drop(deps.env, q);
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
			const dropped = new Set([...records].flatMap(([s, record]) => (refused.has(record) ? [s] : [])));
			clearBackoff(deps.env, { url, lane, id });
			const retry = new Set<Session>();
			for (const q of group) {
				const root = byId.get(`${q.pending.harness}\0${q.pending.session}`);
				if (!root || dropped.has(root)) continue;
				if (lane === "fresh") out.fresh.add(storedKey(repositoryId, q.pending.harness, q.pending.session));
				if (q.remembered && !q.retriedRead && incomplete.has(root)) retry.add(root);
			}
			// A record the endpoint never stored has no price to correct, so it alone queues nothing again.
			const stored = new Map([...records].filter(([s]) => !dropped.has(s)));
			remember(deps.env, { repositoryId, group, emit, byId, records: stored, pricing, retry });
			const exhausted = new Set<Session>();
			for (const q of group) {
				if (unlisted.has(q)) continue;
				const stop = byId.get(`${q.pending.harness}\0${q.pending.session}`);
				const unread = stop && !dropped.has(stop) && incomplete.get(stop);
				if (unread) {
					// Give the harness another pass to finish writing. Keep this per stop so a new hook event
					// always gets a fresh read, and a corrupt line cannot force resends indefinitely.
					if (!q.retriedRead) {
						if (q.remembered) requestFlush(deps.env);
						else retryRead(deps.env, q, true);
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
			if (error instanceof Refused && error.status === 401) {
				refuseAll(origin, 0);
				break;
			}
			failed(id, origin, error);
		}
	}
}
