// Repository identity and admission: which GitHub repository ID went by which name when, and which repositories the
// App holds under an internal owner. Signed deliveries record both as they happen; a sweep at boot and hourly seeds
// them from the App's own listing, which also corrects a membership delivery GitHub never retried.

import { array, object, string, type ObjectValue } from "@kixel-ai/quest-core/github/client";
import { type Connection, insert, rows } from "./clickhouse";

/** A GitHub ID from a signed payload or the App's listing. */
function id(value: unknown): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
		throw new Error("invalid GitHub response: expected an ID");
	return value;
}

/** The ID and lowercase `owner/repo` of a payload's repository object. */
export function identity(repository: unknown): { id: number; name: string } {
	const repo = object(repository);
	return { id: id(repo.id), name: string(repo.full_name).toLowerCase() };
}

/** A repository_names row: `repository`'s name at `at`, as `source` evidenced it. */
export function observation(repository: { id: number; name: string }, at: string, source: string) {
	return { repository_id: repository.id, name: repository.name, at, source };
}

/** The repositories a membership payload lists, recorded as named now. */
function listed(value: unknown) {
	return array(value).map(identity);
}

/** Record the identity and App membership a `repository`, `installation` or `installation_repositories` delivery carries. */
export async function membershipEvent(
	db: Connection,
	event: string,
	payload: ObjectValue,
	owners: string[],
	now: number,
) {
	const at = new Date(now).toISOString();
	if (event === "repository") {
		const repository = identity(payload.repository);
		// The payload's repository is as the event left it, so its last update is when it took this name.
		const since = string(object(payload.repository).updated_at);
		const names = [observation(repository, since, `repository.${String(payload.action)}`)];
		const changes = payload.changes == null ? null : object(payload.changes);
		const [owner, name] = repository.name.split("/") as [string, string];
		let previous: string | null = null;
		if (payload.action === "renamed" && changes)
			previous = `${owner}/${string(object(object(changes.repository).name).from)}`;
		if (payload.action === "transferred" && changes) {
			const from = object(object(changes.owner).from);
			previous = `${string(object(from.user ?? from.organization).login)}/${name}`;
		}
		// The old name was the repository's until just before it changed.
		if (previous !== null)
			names.push(
				observation(
					{ id: repository.id, name: previous.toLowerCase() },
					new Date(Date.parse(since) - 1).toISOString(),
					`repository.${String(payload.action)}`,
				),
			);
		await insert(db, "repository_names", names);
		return;
	}
	const installation = object(payload.installation);
	const internal = owners.includes(string(object(installation.account).login).toLowerCase());
	const changes: { repositories: unknown; added: boolean }[] = [];
	if (event === "installation_repositories") {
		changes.push({ repositories: payload.repositories_added, added: true });
		changes.push({ repositories: payload.repositories_removed, added: false });
	} else if (event === "installation") {
		const action = String(payload.action);
		// Other actions change neither the repositories nor whether the installation can read them.
		if (["created", "unsuspend", "new_permissions_accepted"].includes(action))
			changes.push({ repositories: payload.repositories ?? [], added: true });
		else if (["deleted", "suspend"].includes(action))
			changes.push({ repositories: payload.repositories ?? [], added: false });
	}
	const members = changes.flatMap(({ repositories, added }) =>
		listed(repositories).map((repository) => ({ repository, added })),
	);
	if (members.length === 0) return;
	await insert(
		db,
		"repository_names",
		members.map(({ repository }) => observation(repository, at, event)),
	);
	await insert(
		db,
		"app_repositories",
		members.map(({ repository, added }) => ({
			repository_id: repository.id,
			installation: id(installation.id),
			admitted: added && internal,
			at,
		})),
	);
}

/** The App's own view of its installations and their repositories. */
export interface Listing {
	installations(): Promise<ObjectValue[]>;
	repositories(installation: number): Promise<ObjectValue[]>;
}

/**
 * Record every repository the App holds under an internal owner, and remove every admission the listing no longer
 * shows, such as one whose removal GitHub never redelivered.
 */
export async function seed(db: Connection, listing: Listing, owners: string[], now: number) {
	const at = new Date(now).toISOString();
	const names = [];
	const members = [];
	for (const installation of await listing.installations()) {
		const account = string(object(installation.account).login).toLowerCase();
		// A suspended installation can read nothing, and one under another owner is never admitted.
		if (!owners.includes(account) || installation.suspended_at != null) continue;
		const installationId = id(installation.id);
		for (const repository of listed(await listing.repositories(installationId))) {
			names.push(observation(repository, at, "seed"));
			members.push({ repository_id: repository.id, installation: installationId, admitted: true, at });
		}
	}
	const held = new Set(members.map((m) => `${m.repository_id}/${m.installation}`));
	const admitted = await rows<{ repository_id: string; installation: string }>(
		db,
		"SELECT repository_id, installation FROM app_repositories FINAL WHERE admitted",
		{ output_format_json_quote_64bit_integers: "0" },
	);
	for (const row of admitted)
		if (!held.has(`${row.repository_id}/${row.installation}`))
			members.push({
				repository_id: Number(row.repository_id),
				installation: Number(row.installation),
				admitted: false,
				at,
			});
	if (names.length > 0) await insert(db, "repository_names", names);
	if (members.length > 0) await insert(db, "app_repositories", members);
}

/** Seed on boot and each hour thereafter, logging a failed sweep for the next to retry. */
export function tracking(db: Connection, listing: Listing, owners: string[]) {
	async function sweep() {
		try {
			await seed(db, listing, owners, Date.now());
		} catch (error) {
			console.error("seeding the App's repositories failed", error);
		} finally {
			setTimeout(sweep, 3_600_000);
		}
	}
	void sweep();
}
