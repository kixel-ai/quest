import { blockers, type Doc, hosts, isEpic, requires, size, waits } from "@kixel-ai/quest-core/core";
import * as cards from "./cards";
import type { Db, Statement } from "./store";

// A repository's quest tree as the index holds it.

/** A read of a default branch's quest tree. */
export interface Read {
	docs: Doc[];
	/** Each document's text, by path. */
	texts: Map<string, string>;
	/** The quests a branch or open pull request claims, each with its pull request's URL, or null for a bare branch. */
	claims: Record<string, string | null>;
	/** The calendar day its `## Scheduled` dates are compared against. */
	today: string;
	/** Whether the index read this repository's tree before, so the quests new to this read were seen appearing. */
	observed: boolean;
}

/**
 * The statements on repository `id`'s index `db` that replace its quest rows with `read`'s, and keep each document's
 * history.
 */
export function rows(db: Db, id: number, read: Read, now: number): Statement[] {
	const { docs, texts, claims, today } = read;
	const insert = db.prepare(
		`INSERT INTO quests (repository_id, path, title, size, kind, state, requires, waits, hosts, claimed, claim_url,
			goal, plan)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	);
	const ready = new Set(docs.filter((doc) => blockers(docs, doc, today).length === 0).map((doc) => doc.path));
	return [
		db.prepare("DELETE FROM quests WHERE repository_id = ?").bind(id),
		...docs.map((doc) =>
			insert.bind(
				id,
				doc.path,
				doc.title?.text ?? null,
				size(doc),
				isEpic(docs, doc) ? "epic" : "quest",
				ready.has(doc.path) ? "ready" : "blocked",
				JSON.stringify(requires(docs, doc)),
				JSON.stringify(waits(doc).map(({ party, text }) => ({ party, text }))),
				JSON.stringify(hosts(doc)),
				doc.path in claims ? 1 : 0,
				claims[doc.path] ?? null,
				cards.excerpt(texts.get(doc.path) ?? "", "Goal"),
				cards.excerpt(texts.get(doc.path) ?? "", "Plan"),
			),
		),
		...history(db, id, { paths: docs.map((doc) => doc.path), ready: [...ready], observed: read.observed }, now),
	];
}

/**
 * The statements that keep each quest document's history as a read of its tree finds it: a path that left is gone, a
 * new one is seen, observed unless this is the repository's first read, and one first found ready is ready from now on.
 */
function history(
	db: Db,
	repositoryId: number,
	{ paths, ready, observed }: { paths: string[]; ready: string[]; observed: boolean },
	now: number,
): Statement[] {
	return [
		db
			.prepare(
				`UPDATE quest_history SET gone_at = ?3 WHERE repository_id = ?1 AND gone_at IS NULL
			AND path NOT IN (SELECT value FROM json_each(?2))`,
			)
			.bind(repositoryId, JSON.stringify(paths), now),
		db
			.prepare(
				`INSERT INTO quest_history (repository_id, path, seen_at, observed) SELECT ?1, value, ?3, ?4 FROM json_each(?2)
			WHERE NOT EXISTS (SELECT 1 FROM quest_history h WHERE h.repository_id = ?1 AND h.path = value AND h.gone_at IS NULL)`,
			)
			.bind(repositoryId, JSON.stringify(paths), now, observed ? 1 : 0),
		db
			.prepare(
				`UPDATE quest_history SET ready_at = ?3 WHERE repository_id = ?1 AND gone_at IS NULL AND ready_at IS NULL
			AND path IN (SELECT value FROM json_each(?2))`,
			)
			.bind(repositoryId, JSON.stringify(ready), now),
	];
}
