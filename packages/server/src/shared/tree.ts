import { dateOf, entries, isQuest, parse, size, treeIndex } from "@kixel-ai/quest-core/doc";
import { ready } from "@kixel-ai/quest-core/ready";
import { standingWaits, type Wait, waits } from "@kixel-ai/quest-core/waiting";
import { type Connection, insert } from "./clickhouse";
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

/** Publish a complete snapshot of `repository`'s tree only after every document has been stored. */
export async function writeTree(
	db: Connection,
	{ name: repository, id: repository_id }: Identity,
	commit: string,
	pushed_at: string,
	files: ReadonlyMap<string, string>,
	claims: ReadonlyMap<string, string | null>,
) {
	const docs = [...files]
		.filter(([path]) => path.startsWith("quest/") && isQuest(path))
		.map(([path, body]) => parse(path, body));
	const today = pushed_at.slice(0, 10);
	const index = treeIndex(docs);
	const afterSchedules = new Set(ready(docs, "9999-12-31"));
	const rows = docs.map((doc) => {
		const family = [doc, ...index.ancestors(doc.path)];
		// An undated entry holds its quest forever, as `pending` reads it, so `ready` below already blocks it.
		const dates = family.flatMap((d) => entries(d, "Scheduled").flatMap((e) => dateOf(e) ?? []));
		const scheduled_until = dates.sort().at(-1) ?? null;
		const epic = index.isEpic(doc);
		const state_after_schedule = !afterSchedules.has(doc.path)
			? "blocked"
			: standingWaits(index, doc).length
				? "waiting"
				: "ready";
		const state =
			scheduled_until && scheduled_until > today
				? "scheduled"
				: state_after_schedule !== "blocked" && claims.has(doc.path)
					? "claimed"
					: state_after_schedule;
		return {
			repository,
			repository_id,
			commit,
			pushed_at,
			path: doc.path,
			milestone: doc.path.split("/").length > 2 ? doc.path.split("/")[1] : "",
			title: doc.title?.text ?? doc.path,
			size: size(doc),
			kind: epic ? "epic" : "quest",
			state,
			state_after_schedule,
			scheduled_until,
			requires: [...index.gates(doc)],
			waits: [],
			wait_items: waits(doc).map(waitItem),
			claimed: state === "claimed",
			claim_url: state === "claimed" ? claims.get(doc.path) : null,
		};
	});
	if (rows.length) await insert(db, "quest_snapshots", rows);
	await insert(db, "quest_trees", [{ repository, repository_id, commit, pushed_at, quests: rows.length }]);
}
