import { array, object, string, type ObjectValue } from "@kixel-ai/quest-core/github/client";
import { type Connection, insert } from "./clickhouse";
import { identity } from "./repositories";

function issue(row: ObjectValue) {
	return {
		number: row.number,
		title: string(row.title),
		labels: array(row.labels).map((label) => string(object(label).name).toLowerCase()),
	};
}

/** Atomically publish one complete open-issue listing. GitHub includes PRs on this endpoint. */
export function seedIssues(db: Connection, repository_id: number, began: string, listing: ObjectValue[]) {
	return insert(db, "issue_seeds", [
		{ repository_id, began, issues: listing.filter((row) => !row.pull_request).map(issue) },
	]);
}

/** Apply an issues delivery by immutable repository ID, including both sides of a transfer. */
export async function issueEvent(db: Connection, payload: ObjectValue) {
	const source = identity(payload.repository);
	const row = object(payload.issue);
	const transfer = payload.action === "transferred";
	const changes = [
		{
			repository_id: source.id,
			...issue(row),
			open: !transfer && payload.action !== "deleted" && row.state === "open",
			updated_at: string(row.updated_at),
		},
	];
	if (transfer) {
		const change = object(payload.changes);
		const next = object(change.new_issue);
		changes.push({
			repository_id: identity(change.new_repository).id,
			...issue(next),
			open: next.state === "open",
			updated_at: string(next.updated_at),
		});
	}
	await insert(db, "issue_updates", changes);
}
