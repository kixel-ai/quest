import type { Api } from "./github";
import type { Pull } from "./repository";
import type { Db } from "./store";

// How one of the control plane's own pull requests left, for whatever opened it to settle what it carried.

/** An own pull request as the index holds it, beside its queue entry at the head it was recorded at, if any. */
export interface Row {
	number: number;
	/** The head it was recorded at, the only one the queue lands. */
	head: string;
	/** Whether the index holds it open, and at what head. */
	open: number;
	head_sha: string | null;
	/** Its queue entry's state at `head`, and why the queue dropped it. */
	state: string | null;
	reason: string | null;
	detail: string | null;
}

/** The columns of {@link Row} the index holds, for an own pull request `o` and its index row `u`. */
export const COLUMNS = "o.head, u.number IS NOT NULL AS open, u.head_sha";

/** Its queue entry at the head it was recorded at, and the commit that landed it, if one did. */
export type Entry = Pick<Row, "state" | "reason" | "detail"> & { landed: string | null };

/**
 * Each of repository `id`'s own pull requests `rows`, as its index holds them, with its queue entry on `base` at the
 * head it was recorded at, read from the repository's database `db`.
 */
export async function queued<T extends { number: number; head: string }>(
	db: Db,
	id: number,
	base: string,
	rows: T[],
): Promise<(T & Entry)[]> {
	if (rows.length === 0) return [];
	const { results } = await db
		.prepare(
			`SELECT number, head, state, reason, detail, commit_sha FROM queue_entries
			WHERE repository_id = ? AND base = ? AND number IN (SELECT value FROM json_each(?))`,
		)
		.bind(id, base, JSON.stringify(rows.map((row) => row.number)))
		.all<{
			number: number;
			head: string;
			state: string;
			reason: string | null;
			detail: string | null;
			commit_sha: string | null;
		}>();
	const entries = new Map(results.map((entry) => [`${entry.number} ${entry.head}`, entry]));
	return rows.map((row) => {
		const entry = entries.get(`${row.number} ${row.head}`);
		return {
			...row,
			state: entry?.state ?? null,
			reason: entry?.reason ?? null,
			detail: entry?.detail ?? null,
			landed: entry?.state === "landed" ? (entry.commit_sha ?? null) : null,
		};
	});
}

/**
 * How it left, or that it is still open at its head. `moved` and `dropped` leave it open for whoever pushed to it, or
 * closed by the queue's drop; `merged` is GitHub's word, at whatever head and base, for its opener to judge.
 */
export type Left =
	| { kind: "open" }
	| { kind: "landed" }
	| { kind: "merged"; pull: Pull }
	| { kind: "moved"; head: string }
	| { kind: "conflict" }
	| { kind: "dropped"; detail: string }
	| { kind: "closed" };

/**
 * How the own pull request `row` left. One the queue dropped closes, since nothing lands it now, unless someone merged
 * it meanwhile or pushed to it since, whose work is left open for them.
 */
export async function left(client: () => Promise<Api>, path: string, row: Row): Promise<Left> {
	if (row.state === "landed") return { kind: "landed" };
	const url = `${path}/pulls/${row.number}`;
	if (row.state === "dropped") {
		const pull = await close(await client(), path, row.number, row.head);
		if (pull.state === "open") return { kind: "moved", head: pull.head.sha };
		if (pull.merged_at !== null) return { kind: "merged", pull };
		// A drop for a conflict says only that the base moved under a mechanical edit, which can be written again.
		return row.reason === "merge_conflict" ? { kind: "conflict" } : { kind: "dropped", detail: row.detail ?? "" };
	}
	if (row.open && row.head_sha === row.head) return { kind: "open" };
	// The index may lag GitHub: a head pushed to and put back, or a merge, since its last read. Pushed to since it
	// opened, as by GitHub's Update branch, it is no longer only what the control plane wrote.
	const pull = await (await client()).get<Pull>(url);
	if (pull.state === "open")
		return pull.head.sha === row.head ? { kind: "open" } : { kind: "moved", head: pull.head.sha };
	return pull.merged_at === null ? { kind: "closed" } : { kind: "merged", pull };
}

/**
 * Closes own pull request `number` while it is still open at `head`, the only head the control plane vouches for, and
 * answers with it as GitHub then holds it. A push between the read and the close is someone's work, so it opens again
 * for them.
 */
export async function close(api: Api, path: string, number: number, head: string): Promise<Pull> {
	const url = `${path}/pulls/${number}`;
	let pull = await api.get<Pull>(url);
	if (pull.state !== "open" || pull.head.sha !== head) return pull;
	await api.send("PATCH", url, { state: "closed" });
	pull = await api.get<Pull>(url);
	if (pull.merged_at === null && pull.head.sha !== head) {
		await api.send("PATCH", url, { state: "open" });
		pull = { ...pull, state: "open" };
	}
	return pull;
}
