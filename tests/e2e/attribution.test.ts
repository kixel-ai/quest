// v_session_attribution resolves on the server what the CLI's own matcher does on a host that has read the repository's
// PRs, so over random PRs and session trees each must name the same PRs and roles.

import { beforeAll, expect, test } from "bun:test";
import type { Started } from "@kixel-ai/quest-cli/review/routing";
import { type Pins, type Pull, type Session, sessionRecords } from "@kixel-ai/quest-cli/telemetry/sessions";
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

/** One repository's PRs and one host's sessions on it, with what `quest` kept of them. */
function world(seed: number) {
	const { below, chance, pick } = random(seed);
	const base = `world/w${seed}`;
	const fork = `fork/w${seed}`;
	const at = (hours: number) => EPOCH + hours * HOUR;
	const pulls: Pull[] = Array.from({ length: below(6) }, (_, i) => {
		// Distinct instants, since the host orders PRs opened together as GitHub listed them.
		const created = at(below(40)) + i;
		const closed = chance(0.5) ? created + (1 + below(20)) * HOUR : null;
		return {
			number: i + 1,
			url: `https://github.com/${base}/pull/${i + 1}`,
			branch: pick(BRANCHES),
			repository: pick([base, base, fork, null]),
			state: closed === null ? "open" : "closed",
			created,
			closed,
			body: "",
		};
	});
	const known = pick([[base], [base, fork]]);
	// The PRs its sessions could have recorded. The host keeps a sub-agent out of an inherited PR whose head its checkout
	// lacks, where the server asks only for the same base.
	const recordable = pulls.filter((p) => p.repository !== null && known.includes(p.repository));
	// Reported lineage may loop. The host then takes a review for a review of itself, so no world has both.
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
		// A review under another keeps what it recorded here and not on the host, so none is.
		const nested = parent !== null && reviewed.has(parent);
		if (nested) reviewed.add(i);
		else if (!loops && chance(0.2)) {
			reviewed.add(i);
			const target = recordable.length > 0 && chance(0.7) ? pick(recordable) : null;
			pins.set(`claude\0${id}`, {
				pull: target?.url ?? null,
				branch: target?.branch ?? pick(BRANCHES),
				role: pick(["reviewing", "advising"]),
				origin: base,
			});
		} else if (chance(0.2)) roles.set(id, pick(["coordinating", "implementing", "planning"]));
		// A hold taken, on the branch of the PR it names.
		if (recordable.length > 0 && chance(0.2)) {
			const held = pick(recordable);
			if (!names.includes(held.branch)) {
				const first = start + below(span) * HOUR;
				starts.set(id, {
					origin: base,
					repositories: known,
					branch: null,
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

/** `s` as a host that read no PRs sends it. */
function sent({ base, known, pins, roles, starts }: World, s: Session): Record<string, unknown> {
	const pin = pins.get(`claude\0${s.id}`);
	const number = (url: string) => Number(url.split("/").at(-1));
	const reach = (name: string, first: number, last: number, repositories: string[], pull: number | null = null) =>
		repositories.map((head_repository) => ({ name, first: iso(first), last: iso(last), head_repository, pull }));
	const held = starts.get(s.id!)?.branches ?? [];
	const role = pin?.role ?? roles.get(s.id!);
	const last = [...s.branches, ...held].sort((a, b) => b.last - a.last)[0];
	return sessionRow({
		repository: base,
		session: s.id,
		parent: s.parent,
		host: s.host,
		start: iso(s.start),
		end: iso(s.end),
		branch: pin?.branch ?? last?.name ?? null,
		pulls: pin?.pull ? [number(pin.pull)] : [],
		reached_branches: [
			// Tried before any other, and only in the checkout it was started from.
			...(pin && pin.pull === null ? reach(pin.branch, s.start, s.end + 1000 * HOUR, [pin.origin]) : []),
			...s.branches.flatMap((b) => reach(b.name, b.first, b.last, known)),
			...held.flatMap((b) => reach(b.name, b.first, b.last, known.slice(0, 1), number(b.pull!))),
		],
		role: role ?? "interactive",
		role_explicit: role !== undefined,
	});
}

test(`${WORLDS} random session trees resolve to the PRs and roles the host's matcher gives them`, async () => {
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
					state: p.state,
					head_ref: p.branch,
					head_repository: p.repository ?? "",
					head_repository_id: p.repository === null ? 0 : repositoryId(p.repository),
					opened_at: iso(p.created),
					closed_at: instant(p.closed),
				}),
			),
		),
	);
	await insert(
		db,
		"sessions",
		worlds.flatMap((w) => w.sessions.map((s) => sent(w, s))),
	);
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
	for (const { base, pulls, sessions, loops, pins, roles, starts } of worlds) {
		const expected = sessionRecords({
			repository: base,
			sessions,
			evidence: sessions,
			pulls,
			waits: [],
			emit: new Set(sessions),
			since: 0,
			pins,
			role: (s) => roles.get(s.id!) ?? null,
			started: (_, id) => starts.get(id) ?? null,
		});
		for (const [s, record] of expected) {
			const { pulls: numbers, role } = found.get(s.id!)!;
			expect([s.id, numbers]).toEqual([s.id, [...record.pulls].sort((a, b) => a - b)]);
			// In a loop, whose parent's role comes first depends on where each side cuts it.
			if (!loops) expect([s.id, role]).toEqual([s.id, record.role]);
			if (record.pulls.length === 1) seen.own++;
			if (record.pulls.length > 1) seen.several++;
			seen.roles.add(record.role);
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
