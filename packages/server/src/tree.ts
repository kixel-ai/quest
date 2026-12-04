import {
	ancestors,
	dateOf,
	entries,
	gates,
	ready,
	isEpic,
	isQuest,
	parse,
	parked,
	size,
	waits,
} from "@kixel-ai/quest-core/core";
import { type Connection, insert } from "./clickhouse";
import type { Identity } from "./repositories";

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
	const afterSchedules = new Set(ready(docs, "9999-12-31"));
	const rows = docs.map((doc) => {
		const family = [doc, ...ancestors(docs, doc.path)];
		// An undated entry holds its quest forever, as `pending` reads it, so `ready` below already blocks it.
		const dates = family.flatMap((d) => entries(d, "Scheduled").flatMap((e) => dateOf(e) ?? []));
		const scheduled_until = dates.sort().at(-1) ?? null;
		const waiting = waits(doc).map((w) => w.text);
		const epic = isEpic(docs, doc);
		const state_after_schedule = parked(docs, doc)
			? "parked"
			: !afterSchedules.has(doc.path)
				? "blocked"
				: waiting.length
					? "waiting"
					: "ready";
		const state =
			state_after_schedule === "parked"
				? "parked"
				: scheduled_until && scheduled_until > today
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
			requires: gates(docs, doc),
			waits: waiting,
			claimed: state === "claimed",
			claim_url: state === "claimed" ? claims.get(doc.path) : null,
		};
	});
	if (rows.length) await insert(db, "quest_snapshots", rows);
	await insert(db, "quest_trees", [{ repository, repository_id, commit, pushed_at, quests: rows.length }]);
}
