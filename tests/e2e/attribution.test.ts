// v_session_attribution names each session's PRs and role from what a host sends, which has read no PR. Over random PRs and
// session trees it must agree with a second statement of the rules, the matcher below, which sees the sessions themselves.

import { beforeAll, expect, test } from "bun:test";
import type { Started } from "@kixel-ai/quest-cli/review/routing";
import { buildRecords } from "@kixel-ai/quest-cli/telemetry/records";
import type { Pins, Session } from "@kixel-ai/quest-cli/telemetry/sessions";
import { PLANNING } from "@kixel-ai/quest-core/pr-policy";
import type { Role } from "@kixel-ai/quest-core/record";
import { type Connection, insert, rows } from "@kixel-ai/quest-server/shared/clickhouse";
import { attributeSessions, sharedClickHouse } from "@kixel-ai/quest-server/test/clickhouse";
import { iso, pull as pullRow, repositoryId, session as sessionRow } from "@kixel-ai/quest-server/test/seed";

const WORLDS = 1000;
const HOUR = 3_600_000;
const EPOCH = Date.parse("2026-11-01T00:00:00Z");
const BRANCHES = ["quest/m0/a", "quest/m0/b", "fix", "quest-plan/c", "quest-import/d"];

let db: Connection;
beforeAll(async () => {
	({ db } = await sharedClickHouse());
});

/** A seeded generator, so a failing world is the same on every run. */
function random(seed: number) {
	let state = seed;
	const next = () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
	};
	const below = (n: number) => Math.floor(next() * n);
	return { below, chance: (p: number) => next() < p, pick: <T>(from: readonly T[]): T => from[below(from.length)]! };
}

interface Pull {
	number: number;
	url: string;
	branch: string;
	/** The head repository, or null once a fork's is deleted. */
	repository: string | null;
	created: number;
	closed: number | null;
}

/** One repository's PRs and one host's sessions on it, with what `quest` kept of them. */
function world(seed: number) {
	const { below, chance, pick } = random(seed);
	const base = `world/w${seed}`;
	const fork = `fork/w${seed}`;
	const at = (hours: number) => EPOCH + hours * HOUR;
	const pulls: Pull[] = Array.from({ length: below(6) }, (_, i) => {
		// Distinct instants, so which PR opened first never ties.
		const created = at(below(40)) + i;
		const closed = chance(0.5) ? created + (1 + below(20)) * HOUR : null;
		return {
			number: i + 1,
			url: `https://github.com/${base}/pull/${i + 1}`,
			branch: pick(BRANCHES),
			repository: pick([base, base, fork, null]),
			created,
			closed,
		};
	});
	const known = pick([[base], [base, fork]]);
	// Reported lineage may loop. The matcher then takes a review for a review of itself, so no world has both.
	const loops = chance(0.2);
	const pins: Pins = new Map();
	const roles = new Map<string, Role>();
	const starts = new Map<string, Started>();
	const reviewed = new Set<number>();
	const sessions = Array.from({ length: 1 + below(7) }, (_, i): Session => {
		const id = `w${seed}-s${i}`;
		const start = at(below(50)) + i;
		const span = 1 + below(20);
		const names = BRANCHES.filter(() => chance(0.3));
		const branches = names.map((name, n) => {
			const first = start + below(span) * HOUR;
			// Distinct last instants, since neither side says which of two branches left together came last.
			return { name, first, last: first + below(span) * HOUR + n + 1 };
		});
		const parent = !chance(0.6) ? null : loops ? below(7) : i > 0 ? below(i) : null;
		// A review under another keeps its own PR on the server and not in the matcher, so none is.
		const nested = parent !== null && reviewed.has(parent);
		if (nested) reviewed.add(i);
		else if (!loops && chance(0.2)) {
			reviewed.add(i);
			const target = pulls.length > 0 && chance(0.7) ? pick(pulls) : null;
			pins.set(`claude\0${id}`, {
				pull: target?.url ?? null,
				branch: target?.branch ?? pick(BRANCHES),
				role: pick(["reviewing", "advising"]),
				pushed: pick(known),
			});
		} else if (chance(0.2)) roles.set(id, pick(["coordinating", "implementing", "planning"]));
		// A hold taken, on the branch of the PR it names.
		if (pulls.length > 0 && chance(0.2)) {
			const held = pick(pulls);
			if (!names.includes(held.branch)) {
				const first = start + below(span) * HOUR;
				starts.set(id, {
					origin: base,
					repositories: known,
					branch: chance(0.5) ? pick(BRANCHES) : null,
					branches: [{ name: held.branch, first, last: first + HOUR + 999, pull: held.url }],
				});
			}
		}
		return {
			host: "box",
			harness: "claude",
			id,
			parent: parent === null ? null : `w${seed}-s${parent}`,
			review: false,
			cwd: "/work",
			repositories: known,
			branches,
			start,
			end: start + span * HOUR,
			models: [],
			cost: 0,
			complete: true,
			skippedLines: 0,
			deferredBytes: 0,
			files: [],
		};
	});
	return { base, pulls, sessions, known, loops, pins, roles, starts };
}

type World = ReturnType<typeof world>;

/** What the server should make of each session of `world`, by the rules sessions.sql states. */
function matched({ pulls, sessions, known, pins, roles, starts }: World) {
	const byId = new Map(sessions.map((s) => [s.id, s]));
	const parentOf = (s: Session) => (s.parent === null ? undefined : byId.get(s.parent));
	const pinOf = (s: Session) => pins.get(`claude\0${s.id}`);
	/** The oldest PR heading `branch` still open at `first`, unless such PRs come from several of `repositories`. */
	const headed = (branch: string, first: number, repositories: string[]) => {
		const open = pulls
			.filter((p) => p.branch === branch && (p.closed === null || p.closed >= first))
			.filter((p) => p.repository !== null && repositories.includes(p.repository))
			.sort((a, b) => a.created - b.created);
		return new Set(open.map((p) => p.repository)).size === 1 ? open[0] : undefined;
	};
	const branches = (s: Session) =>
		[...s.branches, ...(starts.get(s.id!)?.branches ?? [])].sort((a, b) => b.last - a.last);
	const own = new Map<Session, Pull>();
	for (const s of sessions) {
		const pin = pinOf(s);
		const began = starts.get(s.id!)?.branch;
		const tried = [
			() => pulls.find((p) => p.url === pin?.pull),
			() => (pin && pin.pull === null ? headed(pin.branch, s.start, [pin.pushed]) : undefined),
			...branches(s)
				.filter((b) => pin?.pull !== null || b.name !== pin?.branch)
				.map((b) => () => {
					const taken = "pull" in b ? b.pull : undefined;
					return taken ? pulls.find((p) => p.url === taken) : headed(b.name, b.first, known);
				}),
			() => (began && (pin?.pull !== null || began !== pin?.branch) ? headed(began, s.start, known) : undefined),
		];
		for (const attempt of tried) {
			const found = attempt();
			if (!found) continue;
			own.set(s, found);
			break;
		}
	}
	const inReview = (s: Session, depth = 0): boolean => {
		const parent = parentOf(s);
		if (!parent || depth >= sessions.length) return false;
		return pinOf(parent) !== undefined || inReview(parent, depth + 1);
	};
	// A session under a review keeps the review's target whatever its own checkout heads.
	const ownOf = (s: Session) => (inReview(s) ? undefined : own.get(s));
	const below = (s: Session, seen = new Set<Session>()): Pull[] => {
		seen.add(s);
		return sessions
			.filter((child) => parentOf(child) === s && !seen.has(child))
			.flatMap((child) => [...[ownOf(child) ?? []].flat(), ...below(child, seen)]);
	};
	const pullsOf = (s: Session, depth = 0): Pull[] => {
		const mine = ownOf(s);
		if (mine) return [mine];
		const found = below(s);
		if (found.length > 0) return [...new Set(found)];
		const parent = parentOf(s);
		return parent && depth < sessions.length ? pullsOf(parent, depth + 1) : [];
	};
	const roleOf = (s: Session, depth = 0): Role => {
		const explicit = pinOf(s)?.role ?? roles.get(s.id!);
		if (explicit) return explicit;
		const parent = parentOf(s);
		if (parent && depth < sessions.length) {
			const inherited = roleOf(parent, depth + 1);
			if (inherited !== "coordinating") return inherited;
		}
		const mine = ownOf(s);
		const branch = mine?.branch ?? branches(s)[0]?.name ?? starts.get(s.id!)?.branch;
		if (branch && PLANNING.test(branch)) return "planning";
		if (mine) return s.start < mine.created ? "implementing" : "iterating";
		if (branch?.startsWith("quest/")) return "implementing";
		return below(s).length > 0 ? "coordinating" : "interactive";
	};
	return sessions.map((s) => ({
		session: s,
		pulls: pullsOf(s)
			.map((p) => p.number)
			.sort((a, b) => a - b),
		role: roleOf(s),
	}));
}

/** The rows the server stores for the records a host builds of `world`. */
function sent({ base, sessions, known, pins, roles, starts }: World): Record<string, unknown>[] {
	const records = buildRecords({
		repository: base,
		sessions,
		emit: new Set(sessions),
		known: () => known,
		waits: [],
		since: 0,
		pins,
		role: (s) => roles.get(s.id!) ?? null,
		started: (s) => starts.get(s.id!) ?? null,
	});
	return [...records].map(([s, r]) =>
		sessionRow({
			repository: r.repository,
			session: r.session,
			parent: r.parent,
			host: s.host,
			start: r.start,
			end: r.end,
			branch: r.branch,
			pulls: r.pulls,
			reached_branches: r.reachedBranches!.map(({ headRepository, ...b }) => ({
				...b,
				head_repository: headRepository,
			})),
			role: r.role,
			role_explicit: r.roleExplicit,
		}),
	);
}

test(`${WORLDS} random session trees resolve to the PRs and roles the matcher gives them`, async () => {
	const worlds = Array.from({ length: WORLDS }, (_, seed) => world(seed));
	const instant = (ms: number | null) => (ms === null ? null : iso(ms));
	await insert(
		db,
		"pulls",
		worlds.flatMap(({ base, pulls }) =>
			pulls.map((p) =>
				pullRow({
					repository: base,
					number: p.number,
					state: p.closed === null ? "open" : "closed",
					head_ref: p.branch,
					head_repository: p.repository ?? "",
					head_repository_id: p.repository === null ? 0 : repositoryId(p.repository),
					opened_at: iso(p.created),
					closed_at: instant(p.closed),
				}),
			),
		),
	);
	await insert(db, "sessions", worlds.flatMap(sent));
	await attributeSessions(db);
	const found = new Map(
		(
			await rows<{ session: string; pulls: number[]; role: string }>(
				db,
				`SELECT s.session AS session, if(empty(s.pulls), a.pulls, s.pulls) AS pulls, if(a.role = '', s.role, a.role) AS role
					FROM sessions AS s FINAL LEFT JOIN session_attribution AS a USING (harness, session)`,
			)
		).map(({ session, pulls, role }) => [session, { pulls, role }]),
	);
	const seen = { own: 0, several: 0, roles: new Set<string>() };
	for (const each of worlds) {
		for (const { session: s, pulls, role } of matched(each)) {
			const resolved = found.get(s.id!)!;
			expect([s.id, resolved.pulls]).toEqual([s.id, pulls]);
			// In a loop, whose parent's role comes first depends on where each side cuts it.
			if (!each.loops) expect([s.id, resolved.role]).toEqual([s.id, role]);
			if (pulls.length === 1) seen.own++;
			if (pulls.length > 1) seen.several++;
			seen.roles.add(role);
		}
	}
	// The worlds reach every case worth comparing.
	expect(seen.own).toBeGreaterThan(WORLDS / 2);
	expect(seen.several).toBeGreaterThan(WORLDS / 50);
	expect([...seen.roles].sort()).toEqual([
		"advising",
		"coordinating",
		"implementing",
		"interactive",
		"iterating",
		"planning",
		"reviewing",
	]);
});
