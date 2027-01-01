import { dateOf, entries, isQuest, parse, size, treeIndex } from "@kixel-ai/quest-core/doc";
import { ready } from "@kixel-ai/quest-core/ready";
import { standingWaits, type Wait, waits } from "@kixel-ai/quest-core/waiting";
import { type Connection, insert, rows } from "./clickhouse";
import type { Identity } from "./repositories";

/** Encode a parsed wait as a ClickHouse named tuple, keeping decision choices together. */
export function waitItem(wait: Wait) {
	return {
		party: wait.party,
		kind: wait.kind,
		pc: wait.kind !== "decision" && !!wait.pc,
		text: wait.text,
		choices: wait.kind === "decision" ? JSON.stringify(wait.choices) : "[]",
	};
}

/** A quest or epic as a main push left it. */
export interface QuestState {
	path: string;
	milestone: string;
	title: string;
	size: string | null;
	kind: "quest" | "epic";
	/** With its claims at the push, for the day's counts. */
	state: string;
	state_after_schedule: string;
	scheduled_until: string | null;
	requires: string[];
	/** Its waits as text, which a push from before `wait_items` recorded instead. */
	waits: string[];
	wait_items: ReturnType<typeof waitItem>[];
}

/** The UTC day of an instant. One without a zone, as ClickHouse prints it, is UTC already. */
const utcDay = (at: string) =>
	new Date(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(at) ? at : `${at.replace(" ", "T")}Z`).toISOString().slice(0, 10);

/** Store `repository`'s tree at a main push, each quest in the state `claims` and the push's day give it. */
export async function writeTree(
	db: Connection,
	repository: Identity,
	commit: string,
	pushed_at: string,
	files: ReadonlyMap<string, string>,
	claims: ReadonlyMap<string, string | null>,
) {
	const docs = [...files]
		.filter(([path]) => path.startsWith("quest/") && isQuest(path))
		.map(([path, body]) => parse(path, body));
	const today = utcDay(pushed_at);
	const index = treeIndex(docs);
	const afterSchedules = new Set(ready(docs, "9999-12-31"));
	const quests = docs.map((doc): QuestState => {
		const family = [doc, ...index.ancestors(doc.path)];
		// An undated entry holds its quest forever, as `pending` reads it, so `ready` below already blocks it.
		const dates = family.flatMap((d) => entries(d, "Scheduled").flatMap((e) => dateOf(e) ?? []));
		const scheduled_until = dates.sort().at(-1) ?? null;
		const state_after_schedule = !afterSchedules.has(doc.path)
			? "blocked"
			: standingWaits(index, doc).length
				? "waiting"
				: "ready";
		return {
			path: doc.path,
			milestone: doc.path.split("/").length > 2 ? doc.path.split("/")[1]! : "",
			title: doc.title?.text ?? doc.path,
			size: size(doc),
			kind: index.isEpic(doc) ? "epic" : "quest",
			state:
				scheduled_until && scheduled_until > today
					? "scheduled"
					: state_after_schedule !== "blocked" && claims.has(doc.path)
						? "claimed"
						: state_after_schedule,
			state_after_schedule,
			scheduled_until,
			requires: [...index.gates(doc)],
			waits: [],
			wait_items: waits(doc).map(waitItem),
		};
	});
	await storeTree(db, repository, commit, pushed_at, quests);
}

/** What `quest_changes` records of a quest. */
type Recorded = Pick<QuestState, "path" | "milestone" | "title" | "size" | "kind">;
const recorded = ({ path, milestone, title, size, kind }: Recorded): Recorded => ({
	path,
	milestone,
	title,
	size,
	kind,
});

/** What `quest_current` records of a quest: all but the state its claims gave it, which v_quests reads live. */
const current = ({ state: _, ...quest }: QuestState): Omit<QuestState, "state"> => ({
	...recorded(quest),
	state_after_schedule: quest.state_after_schedule,
	scheduled_until: quest.scheduled_until,
	requires: quest.requires,
	waits: quest.waits,
	wait_items: quest.wait_items,
});

/** The rows that turn the quests `from` into `to`: each one new or different in `to`, and a tombstone for each it lacks. */
function changes<T extends { path: string }>(from: readonly T[], to: readonly T[]): (T & { deleted: boolean })[] {
	const before = new Map(from.map((quest) => [quest.path, JSON.stringify(quest)]));
	const kept = new Set(to.map(({ path }) => path));
	return [
		...to.filter((quest) => before.get(quest.path) !== JSON.stringify(quest)).map((q) => ({ ...q, deleted: false })),
		...from.filter(({ path }) => !kept.has(path)).map((quest) => ({ ...quest, deleted: true })),
	];
}

/** The last write to each repository, which the next one waits for: the initial seed and the queue may both write. */
const writing = new Map<string, Promise<void>>();

/**
 * Store the whole tree of quests `repository` holds after a main push, as what it changed. Its `quest_trees` row goes
 * last, so a failed write leaves the push to be written again, whole.
 *
 * Pushes may arrive in any order and more than once. Every state is compared with what the store says it was at that
 * instant, so a repeat changes nothing, and one that follows an interrupted write repairs it.
 */
export async function storeTree(
	db: Connection,
	repository: Pick<Identity, "id" | "name">,
	commit: string,
	pushed_at: string,
	quests: readonly QuestState[],
): Promise<void> {
	const key = JSON.stringify([db.url, db.database, repository.id || repository.name]);
	const write = (writing.get(key) ?? Promise.resolve())
		.catch(() => {})
		.then(() => store(db, repository, commit, pushed_at, quests));
	writing.set(key, write);
	try {
		await write;
	} finally {
		if (writing.get(key) === write) writing.delete(key);
	}
}

async function store(
	db: Connection,
	{ id: repository_id, name: repository }: Pick<Identity, "id" | "name">,
	commit: string,
	pushed_at: string,
	quests: readonly QuestState[],
): Promise<void> {
	const self = { repository_id, unresolved: repository_id === 0 ? repository : "" };
	const WHERE = "repository_id = {id:UInt64} AND unresolved = {unresolved:String}";
	const read = <T>(sql: string, at = pushed_at, params: Record<string, string> = {}) =>
		rows<T>(db, `WITH parseDateTime64BestEffort({at:String}, 3, 'UTC') AS instant ${sql}`, {
			param_id: String(repository_id),
			param_unresolved: self.unresolved,
			param_at: at,
			...params,
			output_format_json_quote_64bit_integers: "0",
		});
	const asOf = (at: string) =>
		read<Recorded>(
			`SELECT path, was.1 AS milestone, was.2 AS title, was.3 AS size, was.4 AS kind FROM (
				SELECT path, argMax((milestone, title, size, kind, deleted), (pushed_at, ingested_at)) AS was
				FROM quest_changes FINAL WHERE ${WHERE} AND pushed_at <= instant GROUP BY path
			) WHERE NOT was.5`,
			at,
		);
	const trees = await read<{ commit: string; at: string; same_day: boolean }>(
		`SELECT commit, toString(pushed_at) AS at, toDate(pushed_at) = toDate(instant) AS same_day
		FROM (SELECT *, if(repository_id = 0, repository, '') AS unresolved FROM quest_trees FINAL)
		WHERE ${WHERE} AND pushed_at > instant ORDER BY pushed_at, ingested_at DESC LIMIT 1`,
	);
	const next = trees[0];
	const tree = quests.map(recorded);
	// The next tree may differ from this one where it did not from the last. Those rows go first: they are true with or
	// without this push's, which a repeat after a failure must not find missing beside them.
	if (next !== undefined) {
		const stored = new Set(
			(
				await read<{ path: string }>(
					`SELECT path FROM quest_changes FINAL WHERE ${WHERE} AND pushed_at = instant AND commit = {commit:String}`,
					next.at,
					{ param_commit: next.commit },
				)
			).map(({ path }) => path),
		);
		const later = changes(tree, await asOf(next.at)).filter(({ path }) => !stored.has(path));
		if (later.length > 0)
			await insert(
				db,
				"quest_changes",
				later.map((quest) => ({ ...self, ...quest, commit: next.commit, pushed_at: next.at })),
			);
	}
	const changed = changes(await asOf(pushed_at), tree);
	if (changed.length > 0)
		await insert(
			db,
			"quest_changes",
			changed.map((quest) => ({ ...self, ...quest, commit, pushed_at })),
		);
	// Only a day's last push counts for it, and only the last of all is current.
	if (!next?.same_day) {
		const counts = new Map<string, { quests: number; ready: number; claimed: number }>();
		// A milestone the day's earlier pushes had and this one lacks counts 0.
		for (const { milestone } of await read<{ milestone: string }>(
			`SELECT milestone FROM quest_daily_counts FINAL WHERE ${WHERE} AND day = toDate(instant)`,
		))
			counts.set(milestone, { quests: 0, ready: 0, claimed: 0 });
		for (const { kind, milestone, state } of quests) {
			if (kind !== "quest") continue;
			const count = counts.get(milestone) ?? { quests: 0, ready: 0, claimed: 0 };
			count.quests++;
			if (state === "ready" || state === "claimed") count[state]++;
			counts.set(milestone, count);
		}
		const day = utcDay(pushed_at);
		if (counts.size > 0)
			await insert(
				db,
				"quest_daily_counts",
				[...counts].map(([milestone, count]) => ({ ...self, milestone, day, ...count, pushed_at })),
			);
	}
	if (next === undefined) {
		const stored = await read<Omit<QuestState, "state">>(
			`SELECT path, milestone, title, size, kind, state_after_schedule, scheduled_until, requires, waits, wait_items
			FROM quest_current FINAL WHERE ${WHERE} AND NOT deleted`,
		);
		const moved = changes(stored, quests.map(current));
		if (moved.length > 0)
			await insert(
				db,
				"quest_current",
				moved.map((quest) => ({ ...self, ...quest, pushed_at })),
			);
	}
	await insert(db, "quest_trees", [{ repository, repository_id, commit, pushed_at, quests: quests.length }]);
}
