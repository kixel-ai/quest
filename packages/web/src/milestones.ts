import type * as raw from "./raw";

// Each repository's open quests over time. The index keeps only today's tree, so the first reconcile of each UTC day
// logs the tree's quests as a `quests` entry of the repository's raw log, and `quest_days` counts them by milestone,
// state, and size. A milestone's projection is the straight line through its last weeks of counts.

/** The SQL of quest `q`'s state, as the home page counts it. */
export const QUEST_STATE = `CASE WHEN q.claimed = 1 THEN 'claimed' WHEN q.state = 'blocked' THEN 'blocked'
	WHEN q.waits <> '[]' THEN 'waiting' ELSE 'ready' END`;

/** A quest's state as the home page counts it, furthest along first. */
export const STATES = ["claimed", "waiting", "ready", "blocked"] as const;
export type State = (typeof STATES)[number];

/** One open quest, as the day's first read of the tree found it. */
export interface Quest {
	path: string;
	size: string | null;
	state: State;
}

/** The entry logging a repository's open quests as a UTC day began. */
export interface QuestsEntry extends raw.Entry {
	kind: "quests";
	context: null;
	/** Its open quests, and every milestone the tree holds, so one with none open counts zero rather than nothing. */
	body: { quests: Quest[]; milestones: string[] };
}

/** Whether a tree path is a milestone's own README, as `quest/m0/README.md`. */
export const isMilestone = (path: string) => /^quest\/[^/]+\/README\.md$/.test(path);

const DAY = 24 * 60 * 60 * 1000;

/** The UTC day of epoch ms `at`, as `2030-03-04`. */
export const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10);

/** The milestone a quest's path is under: the directory under `quest/`, or empty for one directly in it. */
export function milestoneOf(path: string): string {
	const parts = path.split("/");
	return parts.length > 2 ? (parts[1] as string) : "";
}

/**
 * How many quests fall in each milestone, state, and size, as `quest_days` keeps them, with a row of none, its state
 * and size empty, for each of `milestones` and the quests outside any, so a day's every milestone has a row.
 */
export function counts(
	quests: Quest[],
	milestones: string[],
): { milestone: string; state: State | ""; size: string; quests: number }[] {
	const found = new Map<string, { milestone: string; state: State | ""; size: string; quests: number }>();
	for (const milestone of new Set(["", ...milestones]))
		found.set(JSON.stringify([milestone, "", ""]), { milestone, state: "", size: "", quests: 0 });
	for (const q of quests) {
		const row = { milestone: milestoneOf(q.path), state: q.state, size: q.size ?? "" };
		const key = JSON.stringify([row.milestone, row.state, row.size]);
		const had = found.get(key);
		if (had) had.quests++;
		else found.set(key, { ...row, quests: 1 });
	}
	return [...found.values()];
}

/** The statements writing an entry's day into `quest_days`, replacing what an earlier entry that day wrote. */
export function statements(env: Env, shadow: string, repositoryId: number, entry: QuestsEntry): D1PreparedStatement[] {
	const day = dayOf(entry.at);
	const rows = counts(entry.body.quests, entry.body.milestones).map((c) => [c.milestone, c.state, c.size, c.quests]);
	return [
		env.DB.prepare(`DELETE FROM ${shadow}quest_days WHERE repository_id = ? AND day = ?`).bind(repositoryId, day),
		env.DB.prepare(
			`INSERT INTO ${shadow}quest_days (repository_id, day, milestone, state, size, quests)
			SELECT ?1, ?2, value ->> 0, value ->> 1, value ->> 2, value ->> 3 FROM json_each(?3)`,
		).bind(repositoryId, day, JSON.stringify(rows)),
	];
}

/** How many days of counts a projection fits its line through. */
export const RATE_DAYS = 14;

/** When a milestone is projected to have no open quests, and the rate that says so. */
export interface Projection {
	/** Open quests a day, positive while it shrinks. */
	perDay: number;
	/** How many days of counts the rate is fit through. */
	days: number;
	/** Epoch ms it reaches none at that rate; null while it is not shrinking, or with too few days to say. */
	done: number | null;
}

/**
 * The least-squares rate through a milestone's counts of the last `RATE_DAYS` days before `now`, each at its instant,
 * and when it reaches none at that rate; null with fewer than two counts to fit.
 */
export function project(points: { at: number; open: number }[], now: number): Projection | null {
	const recent = points.filter((p) => p.at > now - RATE_DAYS * DAY && p.at <= now);
	if (recent.length < 2) return null;
	const mx = recent.reduce((s, p) => s + p.at, 0) / recent.length;
	const my = recent.reduce((s, p) => s + p.open, 0) / recent.length;
	let num = 0;
	let den = 0;
	for (const p of recent) {
		num += (p.at - mx) * (p.open - my);
		den += (p.at - mx) ** 2;
	}
	if (den === 0) return null;
	const perDay = (-num / den) * DAY;
	const days = new Set(recent.map((p) => dayOf(p.at))).size;
	const last = recent.reduce((a, b) => (b.at > a.at ? b : a));
	return { perDay, days, done: perDay > 0 ? last.at + (last.open / perDay) * DAY : null };
}
